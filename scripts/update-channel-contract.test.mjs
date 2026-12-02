import { test } from 'node:test'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import { releaseIdentity, compareVersions, completeManifest, advanceMetadata, PLATFORMS, verifyUpdaterSignature } from './update-channel-contract.mjs'
import { configureDesktopRelease } from './desktop-release-identity.mjs'
import { publishRelease, findRelease, githubClient } from './rename-release-assets.js'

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
function releaseFixture(version, draft = true, repository = 'processone/fluux-messenger') {
  const data = new Map()
  const assets = []
  for (const suffix of Object.values(PLATFORMS)) {
    const name = `Fluux-Messenger_${version}${suffix}`
    for (const [assetName, bytes] of [[name, packageBytes], [`${name}.sig`, Buffer.from(signed(packageBytes, version))]]) {
      const id = assets.length + 1
      const url = `https://api.github.com/repos/${repository}/releases/assets/${id}`
      assets.push({id, name:assetName, size:bytes.length, url})
      data.set(url, bytes)
    }
  }
  return {release:{id:42, tag_name:`v${version}`, body:packageBytes.toString(), created_at:'2026-12-02T00:00:00Z', draft, assets, upload_url:`https://uploads.github.com/repos/${repository}/releases/42/assets{?name,label}`}, data}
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
  const manifest = await completeManifest(release.tag_name, release, async asset => data.get(asset.url), encodedKey, 'processone/fluux-messenger')
  assert.equal(Object.keys(manifest.platforms).length,5)
  assert.equal(manifest.platforms['windows-x86_64'].url, 'https://github.com/processone/fluux-messenger/releases/download/v0.16.0-beta.5/Fluux-Messenger_0.16.0-beta.5_Windows_x64.msi')
  assert.equal(manifest.notes, packageBytes.toString())
  verifyUpdaterSignature(packageBytes, signed(packageBytes), encodedKey)
  assert.throws(() => verifyUpdaterSignature(packageBytes, Buffer.from(signed(packageBytes), 'base64').toString('utf8'), encodedKey), /Base64/)
  assert.throws(() => verifyUpdaterSignature(Buffer.concat([packageBytes,Buffer.from('changed')]),signed(packageBytes),encodedKey), /Invalid updater signature/)
  assert.throws(() => verifyUpdaterSignature(packageBytes, signed(packageBytes, '0.16.0-beta.4'), encodedKey, '0.16.0-beta.5'), /Signed version mismatch/)
  for (const asset of release.assets) {
    await assert.rejects(completeManifest(release.tag_name,{...release, assets:release.assets.filter(a => a.id !== asset.id)},async a => data.get(a.url),encodedKey,'processone/fluux-messenger'), /Incomplete updater pair/)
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
  assert.equal('stable' in state, false)
  assert.equal(advanceMetadata(state,manifest('0.21.0-alpha.1')),state)
  state = advanceMetadata(state,manifest('0.20.0'))
  assert.equal(state.beta.version,'0.20.0')
  const paused = advanceMetadata({...state, paused:true,beta:null},manifest('0.21.0-beta.1'))
  assert.equal(paused.beta,null)
  assert.equal(paused.watermark,'0.21.0-beta.1')
  assert.throws(() => advanceMetadata({...state,packages:{'0.20.63':'0.20.0-beta.1'}},manifest('0.20.0')), /already assigned/)
})

test('publisher integration keeps drafts private until verified and advances feed with a guarded single commit', async () => {
  const repository = 'disposable-owner/desktop-updater-proof'
  const {release,data} = releaseFixture('0.20.0-beta.5',true,repository)
  const state = {bridge:'0.19.0', watermark:'0.19.0', beta:null}
  const writes = []
  const client = async (path, method = 'GET', body) => {
    if (method !== 'GET') writes.push({path,method,body})
    if (data.has(path)) return data.get(path)
    if (path === '/releases?per_page=100&page=1') return [release]
    if (path === '/releases/42') return release
    if (path === '/releases/latest') return {tag_name:'v0.19.0'}
    if (path === '/git/ref/heads/desktop-update-metadata') return {object:{sha:'parent'}}
    if (path === '/contents/state.json?ref=parent') return {content:Buffer.from(JSON.stringify(state)).toString('base64')}
    if (path === '/git/commits/parent') return {tree:{sha:'base-tree'}}
    if (path === '/git/trees') return {sha:'new-tree'}
    if (path === '/git/commits') return {sha:'new-commit'}
    return {}
  }
  await publishRelease(client,release.tag_name,{repository,publicKey:encodedKey,channelsEnabled:true})
  const publication = writes.find(w => w.path === '/releases/42')
  assert.deepEqual(publication.body,{draft:false, prerelease:true,make_latest:'false'})
  const tree = writes.find(w => w.path === '/git/trees').body.tree
  const feed = JSON.parse(tree.find(f => f.path === 'beta.json').content)
  assert.equal(feed.version,'0.20.0-beta.5')
  assert.equal(feed.platforms['darwin-aarch64'].url, `https://github.com/${repository}/releases/download/v0.20.0-beta.5/Fluux-Messenger_0.20.0-beta.5_macOS_arm64.app.tar.gz`)
  assert.equal(JSON.parse(tree.find(f => f.path === 'state.json').content).watermark,'0.20.0-beta.5')
  assert.deepEqual(writes.at(-1),{path:'/git/refs/heads/desktop-update-metadata',method:'PATCH',body:{sha:'new-commit',force:false}})
  assert.ok(writes.findIndex(w => w.path === '/releases/42') < writes.findIndex(w => w.path === '/git/trees'))
  release.assets.pop()
  writes.length = 0
  await assert.rejects(publishRelease(client,release.tag_name,{repository,publicKey:encodedKey,channelsEnabled:true}), /Incomplete updater pair/)
  assert.equal(writes.length,0)
})

test('draft discovery uses an authenticated release ID and rejects a mismatched read', async () => {
  const {release} = releaseFixture('0.20.0-beta.5')
  const client = async path => path.startsWith('/releases?') ? [release] : release
  assert.equal((await findRelease(client,release.tag_name)).id,42)
  await assert.rejects(findRelease(async path => path.startsWith('/releases?') ? [release] : {...release,tag_name:'v0.19.0'}, release.tag_name), /tag mismatch/)
  assert.equal(await findRelease(async () => [],release.tag_name),null)
})

test('publisher transport rejects 404 for every mutation and required read', async t => {
  t.mock.method(globalThis,'fetch',async () => new Response('',{status:404}))
  const client = githubClient('disposable-test-token', 'processone/fluux-messenger')
  for (const method of ['POST','PATCH','DELETE']) {
    await assert.rejects(client('/releases/42',method,undefined,false,true), /Release request failed/)
  }
  await assert.rejects(client('/releases/42'), /GET 404/)
  assert.equal(await client('/releases/latest','GET',undefined,false,true),null)
})

test('draft rerun verifies replacement pairs before reconciling interrupted names', async () => {
  const {release,data} = releaseFixture('0.20.0-beta.5')
  const canonical = release.assets[0]
  const raw = {...canonical,id:101,name:'Fluux.Messenger_0.20.0_x64.app.tar.gz',url:canonical.url+'/rerun'}
  const target = release.assets.find(a => a.name.endsWith('_macOS_x64.app.tar.gz'))
  data.set(raw.url,data.get(target.url))
  const legacyRaw = {...raw,id:102,name:'Fluux.Messenger_x64.app.tar.gz',url:raw.url+'/legacy'}
  data.set(legacyRaw.url,data.get(target.url))
  release.assets.push(legacyRaw,raw)
  const writes = []
  const client = async (path,method = 'GET',body) => {
    if (method === 'GET') {
      if (data.has(path)) return data.get(path)
      if (path.startsWith('/releases?')) return [release]
      if (path === '/releases/42') return release
      if (path === '/releases/latest') return {tag_name:'v0.19.0'}
    }
    writes.push({path,method,body})
    if (method === 'DELETE') release.assets = release.assets.filter(a => path !== `/releases/assets/${a.id}`)
    if (method === 'PATCH' && path.startsWith('/releases/assets/')) Object.assign(release.assets.find(a => path === `/releases/assets/${a.id}`),body)
    return {}
  }
  const original = data.get(raw.url)
  data.set(raw.url,Buffer.from('interrupted corrupt package'))
  await assert.rejects(publishRelease(client,release.tag_name,{repository:'processone/fluux-messenger',publicKey:encodedKey}), /Invalid updater signature/)
  assert.equal(writes.length,0)
  data.set(raw.url,original)
  await publishRelease(client,release.tag_name,{repository:'processone/fluux-messenger',publicKey:encodedKey})
  assert.equal(release.assets.filter(a => a.name === target.name).length,1)
  assert.equal(release.assets.find(a => a.name === target.name).id,101)
  assert.equal(release.assets.some(a => a.id === legacyRaw.id),false)
  assert.ok(writes.some(w => w.method === 'DELETE' && w.path === `/releases/assets/${target.id}`))
  assert.ok(writes.some(w => w.path === '/releases/42' && w.body.draft === false))
})

// Approved draft-first plan: uploader inputs and the final job gate share this configuration owner.
test('release upload configuration remains draft-only and the actual final condition blocks a failed platform', () => {
  const require = createRequire(import.meta.url)
  const {parse} = createRequire(require.resolve('patch-package/package.json'))('yaml')
  const workflow = parse(readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8'))
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps) {
      if (step.uses?.startsWith('softprops/action-gh-release@')) assert.equal(step.with.draft,true,step.name)
      if (step.uses?.startsWith('tauri-apps/tauri-action@') && (step.with.tagName || step.with.releaseId)) assert.equal(step.with.releaseDraft,true,step.name)
    }
  }
  const final = workflow.jobs['rename-assets']
  const condition = final.if.replaceAll('always()', 'true').replace(/needs\.([a-z-]+)/g, (_,job) => `needs['${job}']`)
  const allowed = new Function('needs', `return (${condition})`)
  const needs = Object.fromEntries(final.needs.map(job => [job,{result:'success'}]))
  needs['create-release'].outputs = {already_published:'false'}
  assert.equal(allowed(needs),true)
  for (const job of final.needs.filter(job => job !== 'create-release')) {
    needs[job].result = 'failure'
    assert.equal(allowed(needs),false,job)
    needs[job].result = 'success'
  }
  needs['create-release'].result = 'failure'
  assert.equal(allowed(needs),false)
})


test('workflow-scoped transport and draft creation reject cross-repository writes', async t => {
  const repository = 'disposable-owner/desktop-updater-proof'
  const requests = []
  t.mock.method(globalThis,'fetch',async (url,options) => {
    requests.push({url,method:options.method})
    return new Response(JSON.stringify(options.method === 'GET' ? [] : {id:42}),{status:200})
  })
  const client = githubClient('disposable-test-token',repository)
  await client('/releases','POST',{draft:true})
  assert.equal(requests[0].url,`https://api.github.com/repos/${repository}/releases`)
  for (const url of ['https://api.github.com/repos/processone/fluux-messenger/releases/42','https://uploads.github.com/repos/processone/fluux-messenger/releases/42/assets']) {
    await assert.rejects(client(url,'POST',Buffer.from('disposable')), /destination mismatch/)
  }
  assert.equal(requests.length,1)
  const root = mkdtempSync(join(tmpdir(),'fluux-draft-destination-'))
  const previous = {...process.env}
  try {
    Object.assign(process.env,{GITHUB_REPOSITORY:repository,RELEASE_TAG:'v0.20.0-beta.5',GITHUB_OUTPUT:join(root,'outputs'),GITHUB_TOKEN:'disposable-test-token'})
    await import('./create-release-draft.mjs?destination-test')
    assert.equal(requests.at(-1).method,'POST')
    assert.equal(requests.at(-1).url,`https://api.github.com/repos/${repository}/releases`)
  } finally {
    for (const name of ['GITHUB_REPOSITORY','RELEASE_TAG','GITHUB_OUTPUT','GITHUB_TOKEN']) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
    rmSync(root,{recursive:true,force:true})
  }
  const {release} = releaseFixture('0.20.0-beta.5')
  const writes = []
  const mismatched = async (path,method = 'GET') => {
    if (method !== 'GET') writes.push(path)
    return path.startsWith('/releases?') ? [release] : release
  }
  await assert.rejects(publishRelease(mismatched,release.tag_name,{repository,publicKey:encodedKey}), /destination mismatch/)
  assert.deepEqual(writes,[])
})

// The executable fixtures rely on POSIX shebangs; the other release contracts are portable.
test('actual Mac download and re-sign recipe uploads each architecture-qualified signature', {skip: !['darwin', 'linux'].includes(process.platform)}, () => {
  const require = createRequire(import.meta.url)
  const {parse} = createRequire(require.resolve('patch-package/package.json'))('yaml')
  const workflow = parse(readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8'))
  const steps = workflow.jobs['build-macos'].steps
  const download = steps.find(step => step.name === 'Download signed macOS update archive')
  const bind = steps.find(step => step.name === 'Bind updater signature to full Desktop version')
  const fixture = resolve('RELEASE_NOTES.md')
  for (const [arch,target] of [['aarch64','aarch64-apple-darwin'],['x64','x86_64-apple-darwin']]) {
    const root = mkdtempSync(join(tmpdir(),'fluux-mac-resign-'))
    try {
      const record = join(root,'uploads.jsonl')
      const rawDirectory = join(root,'apps/fluux/src-tauri/target',target,'release/bundle/macos')
      mkdirSync(rawDirectory,{recursive:true})
      writeFileSync(join(rawDirectory,'Fluux Messenger.app.tar.gz'),packageBytes)
      writeFileSync(join(root,'node'),`#!${process.execPath}
const fs=require('node:fs');const file=process.argv.at(-1);fs.readFileSync(file);fs.writeFileSync(file+'.sig','disposable signature');`,{mode:0o755})
      writeFileSync(join(root,'gh'),`#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');const a=process.argv.slice(2);if(a[1]==='download'){fs.copyFileSync(process.env.PACKAGE_FIXTURE,path.join(a[a.indexOf('--dir')+1],process.env.UPLOADED_ARCHIVE));}else if(a[1]==='upload'){fs.readFileSync(a[3]);fs.appendFileSync(process.env.RECORDED,JSON.stringify(a[3])+'\\n');}else process.exit(1);`,{mode:0o755})
      const expected = `Fluux.Messenger_0.16.0_${arch}.app.tar.gz.sig`
      execFileSync('/bin/bash',['-e','-c',download.run+'\n'+bind.run],{cwd:root,env:{...process.env,PATH:`${root}:${process.env.PATH}`,RELEASE_TAG:'v0.16.0-beta.5',ASSET_ARCH:arch,BUILD_TARGET:target,DOWNLOAD_DIR:join(root,'download'),PACKAGE_FIXTURE:fixture,UPLOADED_ARCHIVE:expected.slice(0,-4),RECORDED:record}})
      const uploads = readFileSync(record,'utf8').trim().split('\n').map(line => basename(JSON.parse(line)))
      assert.deepEqual(uploads,[expected])
    } finally { rmSync(root,{recursive:true,force:true}) }
  }
})
