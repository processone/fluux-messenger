#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getNewName } from './release-asset-names.mjs'
import { releaseIdentity, compareVersions, completeManifest, advanceMetadata, REPOSITORY, METADATA_BRANCH } from './update-channel-contract.mjs'

export function githubClient(token) {
  return async (path, method = 'GET', body, binary = false) => {
    const url = path.startsWith('https://') ? path : `https://api.github.com/repos/${REPOSITORY}${path}`
    const headers = {Authorization: `Bearer ${token}`, Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'}
    if (body !== undefined) headers['Content-Type'] = Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json'
    const response = await fetch(url, {method, headers, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body), signal: AbortSignal.timeout(120000)})
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`Release request failed: ${method} ${response.status}`)
    if (binary) return Buffer.from(await response.arrayBuffer())
    return response.status === 204 ? null : response.json()
  }
}

async function upload(client, release, name, bytes) {
  const existing = release.assets.find(a => a.name === name)
  if (existing) {
    const previous = await client(existing.url, 'GET', undefined, true)
    if (previous.equals(bytes)) return
    if (!release.draft) throw new Error(`Published asset changed: ${name}`)
    await client(`/releases/assets/${existing.id}`, 'DELETE')
  }
  await client(release.upload_url.replace('{?name,label}', `?name=${encodeURIComponent(name)}`), 'POST', bytes)
}

export async function publishRelease(client, tag, {publicKey, bridgeVersion, channelsEnabled = false} = {}) {
  const identity = releaseIdentity(tag)
  let release = await client(`/releases/tags/${tag}`)
  if (!release) throw new Error('Release draft not found')
  const latest = await client('/releases/latest')
  const newerStable = identity.kind === 'stable' && (!latest || compareVersions(identity.version, releaseIdentity(latest.tag_name).version) >= 0)
  if (release.draft) {
    for (const asset of release.assets) {
      const name = getNewName(asset.name, identity.version)
      if (!name || name === asset.name) continue
      if (release.assets.some(a => a.name === name)) throw new Error(`Conflicting asset: ${name}`)
      await client(`/releases/assets/${asset.id}`, 'PATCH', {name})
    }
    release = await client(`/releases/tags/${tag}`)
  }
  const manifest = await completeManifest(tag, release, asset => client(asset.url, 'GET', undefined, true), publicKey)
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
  publishRelease(githubClient(process.env.GITHUB_TOKEN), process.argv[2], {
    publicKey, bridgeVersion: process.env.DESKTOP_UPDATE_BRIDGE_VERSION,
    channelsEnabled: process.env.DESKTOP_UPDATE_CHANNELS_ENABLED === 'true',
  }).catch(error => { console.error(error.message); process.exitCode = 1 })
}
