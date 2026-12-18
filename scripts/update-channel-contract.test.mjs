import { test, after } from 'node:test'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { releaseIdentity, compareVersions, completeManifest, releaseAssets, advanceMetadata, PLATFORMS, verifyUpdaterSignature } from './update-channel-contract.mjs'
import { configureDesktopRelease } from './desktop-release-identity.mjs'
import { publishRelease, findRelease, githubClient } from './rename-release-assets.js'
import { createReleaseDraft } from './create-release-draft.mjs'
import { createDisposableSigner } from './fixtures/updater-signer.mjs'

// Use the shipped signer so fixture generation cannot repeat the verifier's hash choice.
const signer = createDisposableSigner()
after(() => signer.close())
const encodedKey = signer.publicKey
// Use an excerpt from 0.19.1-beta.2 so signed drafts do not inherit the current release's unsigned warning.
const fixtureNotes = `### Fixed

- Desktop: after you press Update Now, Tab stays inside the update dialog while the update downloads and when Restart Now appears
`
const packageBytes = Buffer.from(fixtureNotes)
const signed = (bytes, version = '0.16.0-beta.5') => signer.sign(bytes, version)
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
  return {release:{id:42, tag_name:`v${version}`, body:fixtureNotes, created_at:'2026-12-02T00:00:00Z', draft, assets, upload_url:`https://uploads.github.com/repos/${repository}/releases/42/assets{?name,label}`}, data}
}

function addFixtureAsset(release, data, name, bytes) {
  const id = Math.max(0, ...release.assets.map(asset => asset.id)) + 1
  const url = release.upload_url.replace(/uploads\.github\.com(.*)\/releases\/.*$/, `api.github.com$1/releases/assets/${id}`)
  release.assets.push({id, name, size:bytes.length, url})
  data.set(url, bytes)
}

function uploadFixture(client, release, data) {
  return async (name, bytes) => {
    await client(release.upload_url.replace('{?name,label}', `?name=${encodeURIComponent(name)}`), 'POST', bytes)
    addFixtureAsset(release, data, name, bytes)
  }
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
  assert.equal(manifest.notes, fixtureNotes)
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

test('publisher ordering verifies pairs before publication and uses one guarded metadata move', async () => {
  const repository = 'disposable-owner/desktop-updater-proof'
  const {release,data} = releaseFixture('0.20.0-beta.5',true,repository)
  addFixtureAsset(release, data, 'Fluux-Messenger_0.20.0-beta.5_Android_arm64.apk', packageBytes)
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
  // Receipt/inventory enforcement belongs to the real-client production integration tests.
  client.verifyInventory = async (release, {onVerified} = {}) => {
    for (const asset of release.assets) onVerified?.(asset, data.get(asset.url))
  }
  client.ownedRelease = async () => release
  client.uploadOwned = uploadFixture(client, release, data)
  const options = {repository, publicKey:encodedKey, channelsEnabled:true, windowsInstallerSigning:'authenticode'}
  await publishRelease(client,release.tag_name,options)
  const publication = writes.find(w => w.path === '/releases/42')
  assert.deepEqual(publication.body,{draft:false, prerelease:true,make_latest:'false'})
  const tree = writes.find(w => w.path === '/git/trees').body.tree
  const feed = JSON.parse(tree.find(f => f.path === 'beta.json').content)
  assert.equal(feed.version,'0.20.0-beta.5')
  assert.equal(feed.platforms['darwin-aarch64'].url, `https://github.com/${repository}/releases/download/v0.20.0-beta.5/Fluux-Messenger_0.20.0-beta.5_macOS_arm64.app.tar.gz`)
  assert.equal(JSON.parse(tree.find(f => f.path === 'state.json').content).watermark,'0.20.0-beta.5')
  assert.deepEqual(writes.at(-1),{path:'/git/refs/heads/desktop-update-metadata',method:'PATCH',body:{sha:'new-commit',force:false}})
  assert.ok(writes.findIndex(w => w.path === '/releases/42') < writes.findIndex(w => w.path === '/git/trees'))
  assert.equal(Object.keys(feed.platforms).some(platform => platform.includes('android')), false)
  assert.equal(release.assets.some(asset => asset.name === 'latest.json'), false)
  const missing = release.assets.findIndex(asset => asset.name.endsWith('_Windows_x64-setup.exe.sig'))
  release.assets.splice(missing, 1)
  writes.length = 0
  await assert.rejects(publishRelease(client,release.tag_name,options), /Incomplete updater pair/)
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
    await assert.rejects(client('/releases/42',method,undefined,false,true), /Journal-backed release writer required/)
  }
  await assert.rejects(client('/releases/42'), /Release read failed: 404/)
  assert.equal(await client('/releases/latest','GET',undefined,false,true),null)
})

// Intent: the approved repair reconciles receipted names without replacing or deleting draft assets.
test('draft rerun verifies pairs and completes an interrupted rename without deletion', async () => {
  const {release,data} = releaseFixture('0.20.0-beta.5')
  addFixtureAsset(release, data, 'Fluux-Messenger_0.20.0-beta.5_Android_arm64.apk', packageBytes)
  const target = release.assets.find(asset => asset.name.endsWith('_macOS_x64.app.tar.gz'))
  const finalName = target.name
  target.name = 'Fluux.Messenger_0.20.0_x64.app.tar.gz'
  const writes = []
  const client = async (path, method = 'GET', body) => {
    if (method === 'GET') {
      if (data.has(path)) return data.get(path)
      if (path === '/releases/latest') return {tag_name:'v0.19.0'}
    }
    writes.push({path,method,body})
    if (method === 'PATCH' && path.startsWith('/releases/assets/')) Object.assign(release.assets.find(asset => path === `/releases/assets/${asset.id}`),body)
    if (method === 'PATCH' && path === '/releases/42') Object.assign(release,body)
    return {}
  }
  // Receipt/inventory enforcement belongs to the real-client production integration tests.
  client.verifyInventory = async (release, {onVerified} = {}) => {
    for (const asset of release.assets) onVerified?.(asset, data.get(asset.url))
  }
  client.ownedRelease = async () => release
  client.uploadOwned = uploadFixture(client, release, data)
  const options = {repository:'processone/fluux-messenger', publicKey:encodedKey, windowsInstallerSigning:'authenticode'}
  const original = data.get(target.url)
  data.set(target.url,Buffer.from('interrupted corrupt package'))
  await assert.rejects(publishRelease(client,release.tag_name,options), /Invalid updater signature/)
  assert.equal(writes.length,0)
  data.set(target.url,original)
  release.assets.push({...target, id:101, name:finalName})
  await assert.rejects(publishRelease(client,release.tag_name,options), /Conflicting release asset names/)
  assert.equal(writes.length,0)
  release.assets.pop()
  await publishRelease(client,release.tag_name,options)
  assert.equal(target.name, finalName)
  assert.deepEqual(writes.filter(write => write.path.startsWith('/releases/assets/')),
    [{path:`/releases/assets/${target.id}`, method:'PATCH', body:{name:finalName}}])
  assert.equal(writes.some(write => write.method === 'DELETE'),false)
  assert.equal(release.draft,false)
})

// Approved draft-first plan: uploader inputs and the final job gate share this configuration owner.
test('release upload configuration remains draft-only and the actual final condition blocks a failed platform', () => {
  const require = createRequire(import.meta.url)
  const {parse} = createRequire(require.resolve('patch-package/package.json'))('yaml')
  const workflow = parse(readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8'))
  const writers = Object.entries(workflow.jobs).filter(([,job]) => job.permissions?.contents === 'write')
  assert.deepEqual(writers.map(([name]) => name), ['create-release','rename-assets','recover-beta1-publisher'])
  assert.equal(workflow.env.DESKTOP_UPDATE_METADATA_CONTINUATION, "${{ inputs.resume_metadata && 'true' || 'false' }}")
  const creator = workflow.jobs['create-release']
  assert.equal(creator.steps.find(step => step.id === 'check_prerelease').run, 'node scripts/create-release-draft.mjs')
  const producers = Object.entries(workflow.jobs).filter(([,job]) => job.needs === 'create-release')
  assert.deepEqual(producers.map(([name]) => name), ['build-macos','build-windows','build-linux','build-linux-rpm','build-web','build-android'])
  const signerJob = workflow.jobs['sign-android']
  assert.deepEqual(signerJob.needs, ['create-release','build-android'])
  assert.deepEqual(signerJob.permissions, {contents:'read',actions:'read'})
  const protectedSecrets = {
    ANDROID_RELEASE_KEYSTORE_BASE64: 'ANDROID_KEYSTORE_BASE64',
    ANDROID_RELEASE_KEYSTORE_PASSWORD: 'FLUUX_ANDROID_KEYSTORE_PASSWORD',
    ANDROID_RELEASE_KEY_PASSWORD: 'FLUUX_ANDROID_KEY_PASSWORD',
    ANDROID_OFFLINE_HANDOFF_READ_TOKEN: 'HANDOFF_TOKEN',
  }
  const bindings = env => Object.entries(env || {}).filter(([key, value]) => Object.values(protectedSecrets).includes(key)
    || Object.keys(protectedSecrets).some(secret => key === secret || /\bsecrets\b/.test(value) && String(value).includes(secret)))
  assert.deepEqual(bindings(workflow.env), [], 'Protected Android secrets must not reach the workflow environment')
  for (const [job, config] of Object.entries(workflow.jobs)) {
    assert.deepEqual(bindings(config.env), [], `Protected Android secrets must not reach the ${job} job environment`)
  }
  const exposures = Object.entries(workflow.jobs).flatMap(([job, {steps}]) => steps.flatMap(step =>
    bindings(step.env).map(([key, value]) => [job, step.name, key, value])))
  assert.deepEqual(exposures, [
    ['sign-android','Receive the custodian-signed APK','HANDOFF_TOKEN','${{ secrets.ANDROID_OFFLINE_HANDOFF_READ_TOKEN }}'],
    ['sign-android','Align and sign with the protected Android key','ANDROID_KEYSTORE_BASE64','${{ secrets.ANDROID_RELEASE_KEYSTORE_BASE64 }}'],
    ['sign-android','Align and sign with the protected Android key','FLUUX_ANDROID_KEYSTORE_PASSWORD','${{ secrets.ANDROID_RELEASE_KEYSTORE_PASSWORD }}'],
    ['sign-android','Align and sign with the protected Android key','FLUUX_ANDROID_KEY_PASSWORD','${{ secrets.ANDROID_RELEASE_KEY_PASSWORD }}'],
  ])
  const androidJobs = ['build-android', 'sign-android']
  const conditionWithNeeds = expression => {
    const evaluate = new Function('needs', 'github', 'inputs', 'env', 'steps', `return (${expression.replaceAll('always()', 'true').replace(/needs\.([a-z-]+)/g, (_,job) => `needs['${job}']`)})`)
    return (needs, github = {event_name:'push'}, inputs = {recovery_writer:''}, env = {RETAINED_STABLE_WRITER:''},
      steps = {inspect_release:{outputs:{}},upload_producers:{outputs:{}}}) => evaluate(needs, github, inputs, env, steps)
  }
  const createNeeds = (alreadyPublished, androidRequired) => ({'create-release':{outputs:{already_published:alreadyPublished,android_required:androidRequired}}})
  for (const [name,job] of [...producers, ['sign-android', signerJob]]) {
    const allowed = conditionWithNeeds(job.if)
    assert.equal(allowed(createNeeds('true','true')),false,name)
    assert.equal(allowed(createNeeds('false','true')),true,name)
    assert.equal(allowed(createNeeds('false','false')),!androidJobs.includes(name),name)
  }
  const writeTokenCommands = {
    'create-release': ['node scripts/create-release-draft.mjs'],
    'rename-assets': [
      'node scripts/upload-release-artifacts.mjs inspect',
      'node scripts/android-release-run.mjs tag "$RELEASE_COMMIT"\nnode scripts/android-release-run.mjs unsigned-binding\nprintf \'ANDROID_UNSIGNED_INPUT=%s/fluux-unsigned\\n\' "$RUNNER_TEMP" >> "$GITHUB_ENV"',
      'node scripts/upload-release-artifacts.mjs bind',
      'node scripts/upload-release-artifacts.mjs prepare "$RUNNER_TEMP/fluux-producer-inputs" "$RUNNER_TEMP/fluux-producer-staging"',
      'node scripts/upload-release-artifacts.mjs send "$RUNNER_TEMP/fluux-producer-staging"',
      'node scripts/android-release-run.mjs metadata-ref',
      'node scripts/rename-release-assets.js "$RELEASE_TAG"',
      'node scripts/recover-retained-stable.mjs bind',
      'node scripts/recover-retained-stable.mjs publish "$RUNNER_TEMP/retained-stable-zips"',
    ],
    'recover-beta1-publisher': [
      'node scripts/recover-retained-beta1.mjs bind',
      'node scripts/recover-retained-beta1.mjs publish "$RUNNER_TEMP/retained-beta1-zips"',
    ],
  }
  for (const [name,job] of writers) {
    const checkouts = job.steps.filter(step => step.uses?.startsWith('actions/checkout@'))
    assert.equal(checkouts[0].with.ref,'${{ github.workflow_sha }}')
    assert.equal(checkouts[0].with['persist-credentials'],false)
    assert.equal(checkouts[1].with.path,'release-source')
    assert.equal(checkouts[1].with.ref, name === 'recover-beta1-publisher'
      ? '69131711cb1caa58ab98c96c1607f4fce625b73b' : 'refs/tags/${{ env.RELEASE_TAG }}')
    assert.equal(checkouts[1].with['persist-credentials'],false)
    assert.equal(job.env.RELEASE_SOURCE_DIRECTORY,'release-source')
    const guard = job.steps.findIndex(step => step.name === 'Verify the reviewed writer checkout')
    const commands = job.steps.filter(step => step.env?.GITHUB_TOKEN)
    const tokenSteps = job.steps.filter(step => step.env?.GITHUB_TOKEN || step.with?.['github-token'])
    assert.ok(guard > job.steps.indexOf(checkouts[0]))
    assert.deepEqual(commands.map(step => step.run.trim()), writeTokenCommands[name])
    for (const step of tokenSteps) assert.ok(job.steps.indexOf(step) > guard && job.steps.indexOf(step) > job.steps.indexOf(checkouts[1]))
  }
  for (const [name,job] of Object.entries(workflow.jobs).filter(([name]) => name.startsWith('build-'))) {
    assert.equal(job.permissions.contents,'read',name)
    for (const step of job.steps.filter(step => step.uses?.startsWith('tauri-apps/tauri-action@'))) {
      assert.equal(step.with.releaseId,undefined)
      assert.equal(step.with.tagName,undefined)
      assert.equal(step.env.GITHUB_TOKEN,undefined)
    }
  }
  const final = workflow.jobs['rename-assets']
  // FLM-1807: the download must consume the read-only binder's IDs, and both steps must remain draft-only.
  const bind = final.steps.find(step => step.id === 'bind_producers')
  const download = final.steps.find(step => step.name === 'Read only the bound producer artifacts')
  const upload = final.steps.find(step => step.id === 'upload_producers')
  const prepare = final.steps.find(step => step.id === 'prepare_producers')
  const inspect = final.steps.find(step => step.id === 'inspect_release')
  const outputs = {archive_ids:'17139906197', archive_binding:JSON.stringify([
    ['windows',1,154472852233,17139906197,'sha256:93f8607fe72da9867b80063b0ad064c02f8e5423a81ca77ce16b84a738bbe75c',19567843],
  ])}
  const staging = 'e8b44b8bc53aa02be86ec00aad4118b4882646acaff8a034d1e00f662c29cb19a'
  const evaluate = expression => new Function('steps', 'github', `return (${expression.slice(4, -3)})`)(
    {[bind.id]:{outputs},[prepare.id]:{outputs:{staging_binding:staging}}}, {run_id:'50100589781'})
  assert.equal(evaluate(download.with['artifact-ids']), outputs.archive_ids)
  assert.equal(evaluate(download.with['run-id']), '50100589781')
  assert.equal(evaluate(prepare.env.PRODUCER_ARCHIVE_BINDING), outputs.archive_binding)
  assert.equal(evaluate(upload.env.PRODUCER_STAGING_BINDING), staging)
  assert.equal(download.with['skip-decompress'], true)
  assert.equal(download.with['digest-mismatch'], 'error')
  assert.equal(download.with.pattern, undefined)
  const order = [inspect, bind, download, prepare, upload].map(step => final.steps.indexOf(step))
  assert.deepEqual(order, [...new Set(order)].sort((a,b) => a - b))
  const published = {inspect_release:{outputs:{slim_published:'true'}},upload_producers:{outputs:{}}}
  for (const step of [bind, download, prepare, upload]) {
    assert.equal(conditionWithNeeds(step.if)(createNeeds('true','true')), false, step.name)
    assert.equal(conditionWithNeeds(step.if)(createNeeds('false','true')), true, step.name)
    assert.equal(conditionWithNeeds(step.if)(createNeeds('false','true'), undefined, undefined, undefined, published), false, step.name)
  }
  const finalRead = final.steps.find(step => step.run === 'node scripts/rename-release-assets.js "$RELEASE_TAG"')
  assert.equal(conditionWithNeeds(finalRead.if)(createNeeds('false','true'), undefined, undefined, undefined, published), true)
  const continuation = final.steps.find(step => step.run === 'node scripts/android-release-run.mjs metadata-ref')
  const continuationSelected = conditionWithNeeds(continuation.if)
  assert.equal(continuationSelected({}, undefined, undefined, {RETAINED_STABLE_WRITER:'', DESKTOP_UPDATE_METADATA_CONTINUATION:'true'}), true)
  assert.equal(continuationSelected({}, undefined, undefined, {RETAINED_STABLE_WRITER:'', DESKTOP_UPDATE_METADATA_CONTINUATION:'false'}), false)
  const allowed = conditionWithNeeds(final.if)
  const needs = Object.fromEntries(final.needs.map(job => [job,{result:'success'}]))
  needs['create-release'].outputs = createNeeds('false','true')['create-release'].outputs
  assert.equal(allowed(needs),true)
  assert.equal(allowed(needs,{event_name:'workflow_dispatch'},{recovery_writer:'not-empty'}),false)
  for (const job of final.needs.filter(job => job !== 'create-release')) {
    needs[job].result = 'failure'
    assert.equal(allowed(needs),false,job)
    needs[job].result = 'success'
  }
  for (const job of androidJobs) {
    needs[job].result = 'skipped'
    assert.equal(allowed(needs),false,job)
  }
  // FLM-1374: only the creator's explicit desktop-only decision may satisfy the skipped APK jobs.
  needs['create-release'].outputs = createNeeds('false','false')['create-release'].outputs
  assert.equal(allowed(needs),true)
  for (const job of final.needs.filter(job => job !== 'create-release')) {
    const prior = needs[job].result
    needs[job].result = 'failure'
    assert.equal(allowed(needs),false,job)
    needs[job].result = prior
  }
  delete needs['create-release'].outputs.android_required
  assert.equal(allowed(needs),false)
  for (const step of final.steps.filter(step => step.name?.includes('unsigned') || step.name === 'Set up Android tools for the ordinary publisher')) {
    const enabled = conditionWithNeeds(step.if)
    assert.equal(enabled(createNeeds('false','false')),false,step.name)
    assert.equal(enabled(createNeeds('false','true')),true,step.name)
  }
  needs['create-release'].outputs = {already_published:'true'}
  assert.equal(allowed(needs),true)
  needs['create-release'].result = 'failure'
  assert.equal(allowed(needs),false)
})


test('workflow-scoped transport and draft creation reject cross-repository writes', async t => {
  const repository = 'disposable-owner/desktop-updater-proof'
  const requests = []
  t.mock.method(globalThis,'fetch',async (url,options) => {
    requests.push({url,method:options.method || 'GET'})
    return new Response(JSON.stringify((!options.method || options.method === 'GET') ? [] : {id:42}),{status:200})
  })
  const client = githubClient('disposable-test-token',repository)
  await client('/releases')
  assert.equal(requests[0].url,`https://api.github.com/repos/${repository}/releases`)
  for (const url of ['https://api.github.com/repos/processone/fluux-messenger/releases/42','https://uploads.github.com/repos/processone/fluux-messenger/releases/42/assets']) {
    await assert.rejects(client(url,'POST',Buffer.from('disposable')), /destination mismatch/)
  }
  assert.equal(requests.length,1)
  await assert.rejects(client('/releases','POST',{draft:true}), /Journal-backed release writer required/)
  const creation = []
  const draftClient = async (path, method = 'GET', body) => {
    if (method === 'GET') return []
    creation.push({path, method, body})
    return {id:42, ...body}
  }
  draftClient.ownedRelease = async () => null
  const created = await createReleaseDraft(draftClient, 'v0.20.0-beta.5', fixtureNotes)
  assert.equal(created.releaseId,42)
  assert.equal(creation.length,1)
  assert.equal(creation[0].path,'/releases')
  assert.equal(creation[0].body.draft,true)
  const {release} = releaseFixture('0.20.0-beta.5')
  const writes = []
  const mismatched = async (path,method = 'GET') => {
    if (method !== 'GET') writes.push(path)
    return path.startsWith('/releases?') ? [release] : release
  }
  mismatched.ownedRelease = async () => release
  await assert.rejects(publishRelease(mismatched,release.tag_name,{
    repository, publicKey:encodedKey, windowsInstallerSigning:'authenticode',
  }), /destination mismatch/)
  assert.deepEqual(writes,[])
})

// Intent: finalization uses the actual local archive and preserves the architecture-specific launch gate.
// This executes shell wiring only; it does not qualify signatures, notarization or native launch.
test('actual local Mac recipe passes one archive to the signer and architecture verifier', {skip: !['darwin', 'linux'].includes(process.platform)}, () => {
  const require = createRequire(import.meta.url)
  const {parse} = createRequire(require.resolve('patch-package/package.json'))('yaml')
  const workflow = parse(readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8'))
  const bind = workflow.jobs['build-macos'].steps.find(step => step.name === 'Bind and verify the local macOS update archive')
  for (const [arch,target] of [['arm64','aarch64-apple-darwin'],['x86_64','x86_64-apple-darwin']]) {
    const root = mkdtempSync(join(tmpdir(),'fluux-mac-local-'))
    try {
      const record = join(root,'calls.jsonl')
      const rawDirectory = join(root,'apps/fluux/src-tauri/target',target,'release/bundle/macos')
      mkdirSync(rawDirectory,{recursive:true})
      const archive = join(rawDirectory,'Fluux Messenger.app.tar.gz')
      writeFileSync(archive,packageBytes)
      writeFileSync(join(root,'node'),`#!${process.execPath}
const fs=require('node:fs');const args=process.argv.slice(2);fs.readFileSync(args[1]);fs.appendFileSync(process.env.RECORDED,JSON.stringify(args)+'\\n');`,{mode:0o755})
      execFileSync('/bin/bash',['-e','-c',bind.run],{cwd:root,env:{PATH:`${root}:${process.env.PATH}`,MACH_ARCH:arch,UPDATE_DIR:rawDirectory,RECORDED:record}})
      const calls = readFileSync(record,'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(calls, [
        ['scripts/sign-desktop-updater.mjs', archive],
        ['scripts/verify-macos-release.mjs', archive, arch, '--launch'],
      ])
    } finally { rmSync(root,{recursive:true,force:true}) }
  }
})

// Intent: the channel plan preserves existing Linux prerelease download URLs.
test('Linux preview archives and Flatpaks keep the prior names on both architectures', () => {
  for (const suffix of ['alpha.1','beta.1','rc.1']) {
    assert.deepEqual(releaseAssets('linux-x86_64',`v0.20.0-${suffix}`).map(asset => asset.finalName), [
      `fluux-messenger-0.20.0-${suffix}-linux-x86_64.tar.gz`,
      `Fluux-Messenger_0.20.0-${suffix}_Linux_x64.deb`,
      `fluux-messenger-0.20.0-${suffix}-linux-x86_64.flatpak`,
    ])
    assert.deepEqual(releaseAssets('linux-aarch64',`v0.20.0-${suffix}`).map(asset => asset.finalName), [
      `fluux-messenger-0.20.0-${suffix}-linux-aarch64.tar.gz`,
      `Fluux-Messenger_0.20.0-${suffix}_Linux_arm64.deb`,
      `fluux-messenger-0.20.0-${suffix}-linux-aarch64.flatpak`,
    ])
  }
})
