#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getNewName } from './release-asset-names.mjs'
import { productionClient, githubClient } from './release-production.mjs'
export { githubClient }
import { releaseIdentity, compareVersions, completeManifest, advanceMetadata, workflowRepository, repositoryUrl, METADATA_BRANCH } from './update-channel-contract.mjs'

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

export async function publishRelease(client, tag, {publicKey, bridgeVersion, channelsEnabled = false, repository = workflowRepository()} = {}) {
  repository = workflowRepository(repository)
  if (client.repository && client.repository !== repository) throw new Error('Repository destination mismatch')
  const identity = releaseIdentity(tag)
  let release = await client.ownedRelease()
  if (!release) throw new Error('Release draft not found')
  repositoryUrl(release.upload_url.replace('{?name,label}', ''), repository, 'uploads.github.com')
  for (const asset of release.assets) repositoryUrl(asset.url, repository)
  const latest = await client('/releases/latest', 'GET', undefined, false, true)
  const newerStable = identity.kind === 'stable' && (!latest || compareVersions(identity.version, releaseIdentity(latest.tag_name).version) >= 0)
  if (release.draft) {
    const assets = new Map()
    for (const asset of release.assets) {
      const name = getNewName(asset.name, identity.version) || asset.name
      if (assets.has(name)) throw new Error('Conflicting release asset names')
      assets.set(name, asset)
    }
    // Verify complete signed pairs before any mutation; ownership was checked against journal receipts first.
    await completeManifest(tag, { ...release, assets: [...assets].map(([name, asset]) => ({ ...asset, name })) }, asset => client(asset.url, 'GET', undefined, true), publicKey, repository)
    for (const [name, asset] of assets) {
      if (name !== asset.name) await client(`/releases/assets/${asset.id}`, 'PATCH', {name})
    }
    release = await client.ownedRelease()
  }
  const manifest = await completeManifest(tag, release, asset => client(asset.url, 'GET', undefined, true), publicKey, repository)
  const checksums = []
  for (const asset of release.assets.filter(a => !['latest.json', 'SHA512SUMS'].includes(a.name)).sort((a,b) => a.name.localeCompare(b.name))) {
    const bytes = await client(asset.url, 'GET', undefined, true)
    checksums.push(`${createHash('sha512').update(bytes).digest('hex')}  ${asset.name}`)
  }
  await upload(client, release, 'SHA512SUMS', Buffer.from(checksums.join('\n') + '\n'))
  if (identity.kind === 'stable') await upload(client, release, 'latest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'))

  let branch, current, next
  if (channelsEnabled) {
    branch = await client(`/git/ref/heads/${METADATA_BRANCH}`)
    if (!branch) throw new Error('Initialize empty channel metadata during the separately authorized activation step')
    const file = await client(`/contents/state.json?ref=${branch.object.sha}`)
    current = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
    next = advanceMetadata(current, manifest, bridgeVersion)
    if (identity.kind !== 'stable' && identity.kind !== 'alpha' && !next.bridge) throw new Error('Stable bridge must publish before Beta activation')
  }
  if (release.draft) await client(`/releases/${release.id}`, 'PATCH', {
    draft: false, prerelease: identity.kind !== 'stable', make_latest: newerStable ? 'true' : 'false',
  })
  if (!next || JSON.stringify(current) === JSON.stringify(next)) return manifest
  // Both state and public feed share one non-forced branch move; a competing writer fails closed.
  const parent = await client(`/git/commits/${branch.object.sha}`)
  const tree = await client('/git/trees', 'POST', {base_tree: parent.tree.sha, tree: [
    {path:'state.json', mode:'100644', type:'blob', content:JSON.stringify(next, null, 2) + '\n'},
    {path:'beta.json', mode:'100644', type:'blob', content:JSON.stringify(next.paused || !next.beta ? {version:'0.0.0', platforms:{}} : next.beta, null, 2) + '\n'},
  ]})
  const commit = await client('/git/commits', 'POST', {message:'chore(updates): advance verified desktop channel metadata', tree:tree.sha, parents:[branch.object.sha]})
  await client(`/git/refs/heads/${METADATA_BRANCH}`, 'PATCH', {sha:commit.sha, force:false})
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const publicKey = JSON.parse(readFileSync('apps/fluux/src-tauri/tauri.conf.json', 'utf8')).plugins.updater.pubkey
  publishRelease(productionClient('publisher'), process.argv[2], {
    publicKey, bridgeVersion: process.env.DESKTOP_UPDATE_BRIDGE_VERSION,
    channelsEnabled: process.env.DESKTOP_UPDATE_CHANNELS_ENABLED === 'true',
  }).catch(error => { console.error(error.message); process.exitCode = 1 })
}
