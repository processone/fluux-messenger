#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getNewName } from './release-asset-names.mjs'
import { isBetaFirstTag, isProductionBetaFirstTag, verifyBetaFirstLatest, verifyBetaFirstState } from './beta-first-publisher.mjs'
import { productionClient, githubClient, assertMetadataContinuation, assertTaggedReleaseNotes, readTaggedReleaseNotes } from './release-production.mjs'
export { githubClient }
import { releaseIdentity, releaseAssets, compareVersions, completeManifest, advanceMetadata, workflowRepository, repositoryUrl, assertWindowsInstallerSigning, releasePublicationPayload, unsignedWindowsReleaseNotes, withoutUnsignedWindowsNotice, METADATA_BRANCH, PLATFORMS } from './update-channel-contract.mjs'

export async function findRelease(client, tag) {
  for (let page = 1; ; page++) {
    const releases = await client(`/releases?per_page=100&page=${page}`)
    const match = releases.find(release => release.tag_name === tag)
    if (match) {
      const release = await client(`/releases/${match.id}`)
      if (release.tag_name !== tag) throw new Error('Release tag mismatch')
      return release
    }
    if (releases.length < 100) return null
  }
}

async function upload(client, release, name, bytes) {
  return client.uploadOwned(name, bytes)
}

async function metadataPlan(client, manifest, {bridgeVersion, parent, betaFirst}) {
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  const readMetadata = async name => {
    const file = await client(`/contents/${name}?ref=${parent}`)
    return Buffer.from(file.content, 'base64').toString('utf8')
  }
  const currentBytes = await readMetadata('state.json')
  const current = JSON.parse(currentBytes)
  if (betaFirst) {
    const feedBytes = await readMetadata('beta.json')
    await verifyBetaFirstState(client, manifest.version, current, JSON.parse(feedBytes),
      {parent, stateDigest:digest(currentBytes), betaDigest:digest(feedBytes)})
  }
  const next = advanceMetadata(current, manifest, bridgeVersion, {betaFirst})
  const identity = releaseIdentity(`v${manifest.version}`)
  if (identity.kind !== 'stable' && identity.kind !== 'alpha' && !next.bridge && !betaFirst) throw new Error('Stable bridge must publish before Beta activation')
  const state = JSON.stringify(next, null, 2) + '\n'
  const beta = JSON.stringify(next.paused || !next.beta ? {version:'0.0.0', platforms:{}} : next.beta, null, 2) + '\n'
  return { changed: JSON.stringify(current) !== JSON.stringify(next), state, beta,
    disposition: {mode:'advance', parent, bridgeVersion:bridgeVersion || null, stateDigest:digest(state), betaDigest:digest(beta)} }
}

export async function publishRelease(client, tag, {
  publicKey, bridgeVersion, channelsEnabled = false, betaFirstTag, resumeMetadata = false,
  repository = workflowRepository(), taggedNotes, windowsInstallerSigning, expectedMetadataParent,
} = {}) {
  repository = workflowRepository(repository)
  if (client.repository && client.repository !== repository) throw new Error('Repository destination mismatch')
  const identity = releaseIdentity(tag)
  const betaFirst = isProductionBetaFirstTag(repository, tag)
  let release = await client.ownedRelease()
  assertMetadataContinuation(release, resumeMetadata)
  if (!release) throw new Error('Release draft not found')
  const slim = Boolean(await client.slimDraft?.())
  if (release.draft) assertWindowsInstallerSigning(tag, repository, windowsInstallerSigning)
  const warnUnsignedWindows = release.draft && windowsInstallerSigning === 'unsigned'
  const notes = release.draft && typeof release.body === 'string'
    ? (warnUnsignedWindows ? unsignedWindowsReleaseNotes(release.body) : withoutUnsignedWindowsNotice(release.body))
    : release.body
  const bindNotes = slim && release.draft || warnUnsignedWindows || notes !== release.body
  if (betaFirst || bindNotes) assertTaggedReleaseNotes(release, taggedNotes, tag, repository)
  repositoryUrl(release.upload_url.replace('{?name,label}', ''), repository, 'uploads.github.com')
  for (const asset of release.assets) repositoryUrl(asset.url, repository)
  const updaterNames = new Set(Object.values(PLATFORMS).flatMap(suffix => {
    const name = `Fluux-Messenger_${identity.version}${suffix}`
    return [name, `${name}.sig`]
  }))
  const verifiedBytes = new Map(), checksums = new Map()
  await client.verifyInventory(release, {canonical:!release.draft, publisher:!release.draft, onVerified(asset, bytes) {
    const name = getNewName(asset.name, identity.version) || asset.name
    checksums.set(asset.id, createHash('sha512').update(bytes).digest('hex'))
    if (updaterNames.has(name)) verifiedBytes.set(asset.id, bytes)
  }})
  const canonicalRelease = {...release, body:notes, assets:release.assets.map(asset => ({...asset, name:getNewName(asset.name, identity.version) || asset.name}))}
  const manifest = await completeManifest(tag, canonicalRelease, asset => {
    const bytes = verifiedBytes.get(asset.id)
    if (!bytes) throw new Error('Verified updater bytes missing')
    return bytes
  }, publicKey, repository)
  verifiedBytes.clear()
  if (release.draft && !slim) {
    const assets = new Map()
    for (const asset of release.assets) {
      const name = getNewName(asset.name, identity.version) || asset.name
      if (assets.has(name)) throw new Error('Conflicting release asset names')
      assets.set(name, asset)
    }
    for (const [name, asset] of assets) {
      if (name !== asset.name) await client(`/releases/assets/${asset.id}`, 'PATCH', {name})
    }
    release = await client.ownedRelease()
  }
  let plan
  if (!release.draft) {
    const records = await client.records()
    const published = records.find(claim => claim.record.request.method === 'PATCH' && claim.record.request.path === `/repos/${repository}/releases/${release.id}`)
    const disposition = published?.record.request.publication
    if (!disposition) throw new Error('Publication metadata disposition missing')
    // A normal published rerun is read-only, even if activation variables changed after publication.
    if (!resumeMetadata || disposition.mode === 'none') return manifest
    if (records.some(claim => claim.record.request.method === 'PATCH' && claim.record.request.path === `/repos/${repository}/git/refs/heads/${METADATA_BRANCH}`)) return manifest
    if (betaFirst && (disposition.bridgeVersion !== null || (await client(`/git/ref/heads/${METADATA_BRANCH}`)).object.sha !== disposition.parent)) {
      throw new Error('Beta-first continuation does not match the recorded metadata parent or scope')
    }
    plan = await metadataPlan(client, manifest, {...disposition, betaFirst})
    if (Object.keys(plan.disposition).some(key => plan.disposition[key] !== disposition[key])) throw new Error('Publication metadata disposition changed')
    if (betaFirst) verifyBetaFirstLatest(await client('/releases/latest', 'GET', undefined, false, true))
  } else {
    const lines = release.assets.filter(asset => !['latest.json', 'SHA512SUMS'].includes(asset.name)).sort((a,b) => a.name.localeCompare(b.name))
      .map(asset => {
        const digest = checksums.get(asset.id)
        if (!digest) throw new Error('Verified checksum missing')
        return `${digest}  ${asset.name}`
      })
    const sums = Buffer.from(lines.join('\n') + '\n')
    await upload(client, release, 'SHA512SUMS', sums)
    if (identity.kind === 'stable') await upload(client, release, 'latest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'))
    release = await client.ownedRelease()
    const [{finalName: apkName} = {}] = releaseAssets('android-arm64', tag, repository)
    let apkDigest, deliveredSums
    await client.verifyInventory(release, {canonical:true, publisher:true, onVerified(asset, bytes) {
      if (asset.name === apkName) apkDigest = createHash('sha512').update(bytes).digest('hex')
      if (asset.name === 'SHA512SUMS') deliveredSums = bytes
    }})
    if (!deliveredSums?.equals(sums)) throw new Error('Release checksum readback mismatch')
    if (apkName && (!apkDigest
        || deliveredSums.toString().split('\n').filter(line => line.endsWith(`  ${apkName}`)).join('\n') !== `${apkDigest}  ${apkName}`)) {
      throw new Error('Android APK checksum readback mismatch')
    }
    if (!betaFirst && isBetaFirstTag(tag) && betaFirstTag === tag) {
      throw new Error('Beta-first activation is restricted to the production repository')
    }
    if (betaFirst && (!channelsEnabled || betaFirstTag !== tag || bridgeVersion)) {
      throw new Error('Beta-first requires exact tag enablement without a configured bridge')
    }
    if (channelsEnabled) {
      const branch = await client(`/git/ref/heads/${METADATA_BRANCH}`, 'GET', undefined, false, true)
      if (!branch) throw new Error('Initialize empty channel metadata during the separately authorized activation step')
      if (expectedMetadataParent !== undefined && branch.object.sha !== expectedMetadataParent) throw new Error('Recovery metadata parent changed')
      plan = await metadataPlan(client, manifest, {bridgeVersion, betaFirst, parent:branch.object.sha})
      if (betaFirst && (await client(`/git/ref/heads/${METADATA_BRANCH}`)).object.sha !== plan.disposition.parent) {
        throw new Error('Beta-first metadata parent changed before publication')
      }
      if (!plan.changed) plan = undefined
    }
    const latest = await client('/releases/latest', 'GET', undefined, false, true)
    if (betaFirst) verifyBetaFirstLatest(latest)
    const newerStable = identity.kind === 'stable' && (!latest || compareVersions(identity.version, releaseIdentity(latest.tag_name).version) >= 0)
    if (betaFirst || bindNotes) {
      const current = await client.ownedRelease()
      if (current?.draft !== true || current.id !== release.id) throw new Error('Owned release draft changed before publication')
      assertTaggedReleaseNotes(current, taggedNotes, tag, repository)
    }
    const payload = releasePublicationPayload(identity.kind !== 'stable', newerStable, bindNotes ? notes : undefined)
    const disposition = plan?.disposition || {mode:'none'}
    if (slim) await client.publishSlimRelease(release, payload, disposition)
    else await client(`/releases/${release.id}`, 'PATCH', payload, false, false, disposition)
  }
  if (!plan) return manifest
  const branch = await client(`/git/ref/heads/${METADATA_BRANCH}`)
  if (branch.object.sha !== plan.disposition.parent) throw new Error('Metadata parent changed; continuation held')
  const parent = await client(`/git/commits/${plan.disposition.parent}`)
  const prepare = slim ? client.prepareSlimMetadata : (kind, body) => client(`/git/${kind}`, 'POST', body)
  const tree = await prepare('trees', {base_tree:parent.tree.sha, tree:[
    {path:'state.json', mode:'100644', type:'blob', content:plan.state},
    {path:'beta.json', mode:'100644', type:'blob', content:plan.beta},
  ]})
  const commit = await prepare('commits', {message:'chore(updates): advance verified desktop channel metadata', tree:tree.sha, parents:[plan.disposition.parent]})
  await client(`/git/refs/heads/${METADATA_BRANCH}`, 'PATCH', {sha:commit.sha, force:false})
  return manifest
}

export function publishProductionRelease(client, tag, env = process.env) {
  const publicKey = JSON.parse(readFileSync('apps/fluux/src-tauri/tauri.conf.json', 'utf8')).plugins.updater.pubkey
  const windowsInstallerSigning = env.WINDOWS_INSTALLER_SIGNING
  return publishRelease(client, tag, {
    publicKey, repository:client.repository, bridgeVersion:env.DESKTOP_UPDATE_BRIDGE_VERSION,
    channelsEnabled:env.DESKTOP_UPDATE_CHANNELS_ENABLED === 'true',
    betaFirstTag:env.DESKTOP_UPDATE_BETA_FIRST_TAG,
    resumeMetadata:env.DESKTOP_UPDATE_METADATA_CONTINUATION === 'true',
    taggedNotes: isProductionBetaFirstTag(client.repository, tag) || ['unsigned', 'authenticode'].includes(windowsInstallerSigning)
      ? readTaggedReleaseNotes(env) : undefined,
    windowsInstallerSigning,
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  publishProductionRelease(productionClient('publisher'), process.argv[2])
    .catch(error => { console.error(error.message); process.exitCode = 1 })
}
