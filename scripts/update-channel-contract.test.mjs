import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseIdentity, compareVersions, completeManifest, advanceMetadata, PLATFORMS, verifyUpdaterSignature } from './update-channel-contract.mjs'
import { configureDesktopRelease } from './desktop-release-identity.mjs'
import { publishRelease } from './rename-release-assets.js'

// Accepted channel plan: use the shipped preview sequence and both installer families.
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const keyId = Buffer.from('fluuxlab')
const rawKey = publicKey.export({format:'der', type:'spki'}).subarray(-32)
const encodedKey = Buffer.from(`untrusted comment: disposable updater key\n${Buffer.concat([Buffer.from('Ed'), keyId, rawKey]).toString('base64')}\n`).toString('base64')
const packageBytes = readFileSync(new URL('../RELEASE_NOTES.md', import.meta.url))
function signed(bytes, version = '0.16.0-beta.5') {
  const signature = sign(null, createHash('sha512').update(bytes).digest(), privateKey)
  const comment = `timestamp:1796169600\tversion:${version}`
  return Buffer.from(`untrusted comment: disposable candidate\n${Buffer.concat([Buffer.from('ED'),keyId,signature]).toString('base64')}\ntrusted comment: ${comment}\n${sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey).toString('base64')}\n`).toString('base64')
}
function releaseFixture(version, draft = true) {
  const data = new Map()
  const assets = []
  for (const suffix of Object.values(PLATFORMS)) {
    const name = `Fluux-Messenger_${version}${suffix}`
    for (const [assetName, bytes] of [[name, packageBytes], [`${name}.sig`, Buffer.from(signed(packageBytes, version))]]) {
      const id = assets.length + 1
      const url = `https://api.github.com/repos/processone/fluux-messenger/releases/assets/${id}`
      assets.push({id, name:assetName, size:bytes.length, url})
      data.set(url, bytes)
    }
  }
  return {release:{id:42, tag_name:`v${version}`, body:packageBytes.toString(), created_at:'2026-12-02T00:00:00Z', draft, assets, upload_url:'https://uploads.github.com/repos/processone/fluux-messenger/releases/42/assets{?name,label}'}, data}
}

test('approved Windows slots order successive historical previews, RC and final', () => {
  assert.equal(releaseIdentity('v0.16.0-beta.4').windows, '0.16.4')
  assert.equal(releaseIdentity('v0.16.0-beta.5').windows, '0.16.5')
  assert.equal(releaseIdentity('v0.16.0-rc.1').windows, '0.16.32')
  assert.equal(releaseIdentity('v0.16.0').windows, '0.16.63')
  assert.equal(releaseIdentity('v0.19.1').windows, '0.19.127')
  assert.equal(compareVersions('0.16.0-beta.10','0.16.0-beta.5'), 1)
  assert.equal(compareVersions('0.16.0','0.16.0-rc.31'), 1)
  for (const tag of ['v0.16.0-beta.32','v0.16.0-rc.32','v0.16.1024','v256.0.0','v0.16.0-redo','v0.16.0+build','v00.16.0']) assert.throws(() => releaseIdentity(tag))
})

test('Desktop build config preserves identities while mapping both Windows installers', () => {
  const root = mkdtempSync(join(tmpdir(), 'fluux-channel-'))
  try {
    mkdirSync(join(root, 'apps/fluux/src-tauri'),{recursive:true})
    const original = JSON.parse(readFileSync(new URL('../apps/fluux/src-tauri/tauri.conf.json',import.meta.url)))
    const file = join(root, 'apps/fluux/src-tauri/tauri.conf.json')
    writeFileSync(file, JSON.stringify(original))
    configureDesktopRelease(root, 'v0.16.0-beta.5','win32')
    const windows = JSON.parse(readFileSync(file))
    assert.equal(windows.version, '0.16.5')
    assert.equal(windows.bundle.windows.wix.version, '0.16.5')
    assert.equal(windows.identifier, original.identifier)
    assert.equal(windows.bundle.windows.wix.upgradeCode, original.bundle.windows.wix.upgradeCode)
    assert.equal(windows.plugins.updater.pubkey, original.plugins.updater.pubkey)
    configureDesktopRelease(root, 'v0.16.0-beta.5','darwin')
    const mac = JSON.parse(readFileSync(file))
    assert.equal(mac.version, '0.16.0')
    assert.equal(mac.bundle.macOS.bundleVersion, '0.16.0')
  } finally { rmSync(root,{recursive:true,force:true}) }
})

test('complete metadata verifies real Ed25519 signatures and all four package pairs', async () => {
  const {release,data} = releaseFixture('0.16.0-beta.5')
  const manifest = await completeManifest(release.tag_name, release, async asset => data.get(asset.url), encodedKey)
  assert.equal(Object.keys(manifest.platforms).length,5)
  assert.equal(manifest.platforms['windows-x86_64'].url, 'https://github.com/processone/fluux-messenger/releases/download/v0.16.0-beta.5/Fluux-Messenger_0.16.0-beta.5_Windows_x64.msi')
  assert.equal(manifest.notes, packageBytes.toString())
  verifyUpdaterSignature(packageBytes, signed(packageBytes), encodedKey)
  assert.throws(() => verifyUpdaterSignature(Buffer.concat([packageBytes,Buffer.from('changed')]),signed(packageBytes),encodedKey), /Invalid updater signature/)
  assert.throws(() => verifyUpdaterSignature(packageBytes, signed(packageBytes, '0.16.0-beta.4'), encodedKey, '0.16.0-beta.5'), /Signed version mismatch/)
  for (const asset of release.assets) {
    await assert.rejects(completeManifest(release.tag_name,{...release, assets:release.assets.filter(a => a.id !== asset.id)},async a => data.get(a.url),encodedKey), /Incomplete updater pair/)
  }
})

test('include-stable policy guards bridge, older parallel runs, Alpha, reruns and pause', () => {
  const manifest = version => ({version, notes:'Tag-specific release notes', platforms:{}})
  const empty = {paused:false, beta:null}
  const beforeBridge = advanceMetadata(empty,manifest('0.19.0-beta.1'))
  assert.equal(beforeBridge.beta,null)
  let state = advanceMetadata(empty,manifest('0.19.0'),'0.19.0')
  assert.equal(state.beta.version,'0.19.0')
  state = advanceMetadata(state,manifest('0.20.0-beta.4'))
  state = advanceMetadata(state,manifest('0.20.0-beta.5'))
  assert.deepEqual(advanceMetadata(state,manifest('0.20.0-beta.5')),state)
  assert.throws(() => advanceMetadata(state,{...manifest('0.20.0-beta.5'), notes:'Changed'}), /Repeated publication/)
  state = advanceMetadata(state,manifest('0.19.1'))
  assert.equal(state.beta.version,'0.20.0-beta.5')
  assert.equal(state.stable.version,'0.19.1')
  assert.equal(advanceMetadata(state,manifest('0.21.0-alpha.1')),state)
  state = advanceMetadata(state,manifest('0.20.0'))
  assert.equal(state.beta.version,'0.20.0')
  const paused = advanceMetadata({...state, paused:true,beta:null},manifest('0.21.0-beta.1'))
  assert.equal(paused.beta,null)
  assert.equal(paused.watermark,'0.21.0-beta.1')
  assert.throws(() => advanceMetadata({...state,packages:{'0.20.63':'0.20.0-beta.1'}},manifest('0.20.0')), /already assigned/)
})

test('publisher integration keeps drafts private until verified and advances feed with a guarded single commit', async () => {
  const {release,data} = releaseFixture('0.20.0-beta.5')
  const state = {bridge:'0.19.0', stable:{version:'0.19.0'}, watermark:'0.19.0', beta:null}
  const writes = []
  const client = async (path, method = 'GET', body) => {
    if (method !== 'GET') writes.push({path,method,body})
    if (data.has(path)) return data.get(path)
    if (path === '/releases/tags/v0.20.0-beta.5') return release
    if (path === '/releases/latest') return {tag_name:'v0.19.0'}
    if (path === '/git/ref/heads/desktop-update-metadata') return {object:{sha:'parent'}}
    if (path === '/contents/state.json?ref=parent') return {content:Buffer.from(JSON.stringify(state)).toString('base64')}
    if (path === '/git/commits/parent') return {tree:{sha:'base-tree'}}
    if (path === '/git/trees') return {sha:'new-tree'}
    if (path === '/git/commits') return {sha:'new-commit'}
    return {}
  }
  await publishRelease(client,release.tag_name,{publicKey:encodedKey,channelsEnabled:true})
  const publication = writes.find(w => w.path === '/releases/42')
  assert.deepEqual(publication.body,{draft:false, prerelease:true,make_latest:'false'})
  const tree = writes.find(w => w.path === '/git/trees').body.tree
  assert.equal(JSON.parse(tree.find(f => f.path === 'beta.json').content).version,'0.20.0-beta.5')
  assert.equal(JSON.parse(tree.find(f => f.path === 'state.json').content).watermark,'0.20.0-beta.5')
  assert.deepEqual(writes.at(-1),{path:'/git/refs/heads/desktop-update-metadata',method:'PATCH',body:{sha:'new-commit',force:false}})
  assert.ok(writes.findIndex(w => w.path === '/releases/42') < writes.findIndex(w => w.path === '/git/trees'))
  release.assets.pop()
  writes.length = 0
  await assert.rejects(publishRelease(client,release.tag_name,{publicKey:encodedKey,channelsEnabled:true}), /Incomplete updater pair/)
  assert.equal(writes.length,0)
})
