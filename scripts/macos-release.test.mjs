import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { assertProfileCovers, decodeProfile, validateProfile, validateCommunicationConfig } from '../apps/fluux/scripts/macos-communication-profile.mjs'
import { shareSettings } from '../apps/fluux/scripts/tauri-macos-share.mjs'
import { designatedRequirement, embeddedComponents, extractArchive, verifyApp, launchEnvironment, launchForTenSeconds } from './verify-macos-release.mjs'

const root = resolve('apps/fluux/src-tauri')
const profilePath = join(root, 'macos/net.processone.fluux.provisionprofile')
const release = JSON.parse(readFileSync(join(root, 'tauri.release-macos.conf.json')))
const base = JSON.parse(readFileSync(join(root, 'tauri.conf.json')))
const env = { APPLE_TEAM_ID: '8L55BDM864' }
const macTest = (name, fn) => test(name, { skip: process.platform !== 'darwin' }, fn)
const supplied = () => decodeProfile(profilePath)

// Intent: accepted #1386 profile gate. All adverse cases mutate real profile readings.
macTest('#1386 public production profile and mapped configuration pass without signing', () => {
  const config = { ...base, ...release }
  const profile = validateProfile(supplied())
  validateCommunicationConfig(config, shareSettings(config, env), root)
  console.log(JSON.stringify({ name: profile.Name, platform: profile.Platform, team: profile.TeamIdentifier,
    app: profile.Entitlements['com.apple.application-identifier'], expires: profile.ExpirationDate, allMacs: profile.ProvisionsAllDevices }))
})
macTest('#1386 generator rejects missing mapping/team; ordinary builds remain unaffected; enabled Dev rejects production profile', () => {
  const config = { ...base, ...release }
  assert.throws(() => validateCommunicationConfig({ ...config, bundle: {} }, shareSettings(config, env), root), /mapping/)
  assert.throws(() => validateCommunicationConfig(config, shareSettings(config, {}), root), /known Apple team/)
  assert.throws(() => validateCommunicationConfig(config, shareSettings(config, { APPLE_TEAM_ID: 'ABCDE12345' }), root), /team/)
  for (const identifier of [base.identifier, `${base.identifier}.dev`]) {
    const ordinary = { ...base, identifier }
    validateCommunicationConfig(ordinary, shareSettings(ordinary, {}), root)
  }
  const dev = { ...config, identifier: `${base.identifier}.dev` }
  assert.throws(() => validateCommunicationConfig(dev, shareSettings(dev, env), root), /application/)
})
for (const [name, mutate, error] of [
  ['wrong app', p => { p.Entitlements['com.apple.application-identifier'] += '.dev' }, /application/],
  ['wrong team', p => { p.TeamIdentifier = ['ABCDE12345'] }, /team/],
  ['wrong team entitlement', p => { p.Entitlements['com.apple.developer.team-identifier'] = 'ABCDE12345' }, /team/],
  ['communication missing', p => { delete p.Entitlements['com.apple.developer.usernotifications.communication'] }, /capability/],
  ['not all devices', p => { p.ProvisionsAllDevices = false }, /Developer ID/],
  ['device list', p => { p.ProvisionedDevices = [] }, /device list/],
  ['iOS profile', p => { p.Platform = ['iOS'] }, /Developer ID/],
  ['expired', p => { p.ExpirationDate = new Date().toISOString() }, /five years/],
  ['no certificates', p => { p.DeveloperCertificates = [] }, /certificates/],
]) macTest(`#1386 profile rejects ${name}`, () => {
  const profile = supplied(); mutate(profile)
  assert.throws(() => validateProfile(profile), error)
})

macTest('#1386 signed entitlements and signing certificate must be covered by actual profile', () => {
  const p = supplied()
  const entitlements = structuredClone(p.Entitlements)
  const cert = Buffer.from(p.DeveloperCertificates[0], 'base64')
  assertProfileCovers(p, entitlements, cert)
  assert.throws(() => assertProfileCovers(p, entitlements, Buffer.from('not the signer')), /certificate/)
  entitlements['com.apple.application-identifier'] += '.dev'
  assert.throws(() => assertProfileCovers(p, entitlements, cert), /not covered/)
})

// Intent: #1386 exact archive verifier. Signed-command readings are stand-ins;
// this exercises rejection/ordering, NOT actual signing, stapling or app launch.
async function verifierFixture(body) {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-verifier-test-'))
  try {
    const app = join(scratch, 'Fluux.app')
    mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
    const info = { CFBundleIdentifier: base.identifier, CFBundleExecutable: 'fluux', FluuxCommunication: true, NSUserActivityTypes: ['INSendMessageIntent'] }
    const infoPath = join(app, 'Contents/Info.plist')
    const saveInfo = () => execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', infoPath, '--', '-'], { input: JSON.stringify(info) })
    saveInfo()
    const profile = supplied()
    const group = '8L55BDM864.net.processone.fluux.share'
    const entitlements = Object.fromEntries(['com.apple.application-identifier', 'com.apple.developer.team-identifier', 'com.apple.developer.usernotifications.communication'].map(k => [k, profile.Entitlements[k]]))
    entitlements['com.apple.security.application-groups'] = [group]
    // Embedded components as the published 0.18.3 archive holds them; readings below mirror its codesign output.
    const components = {}
    for (const component of embeddedComponents) {
      const path = join(app, 'Contents', component.path)
      const record = { path, arch: 'arm64', team: '8L55BDM864', authority: 'Developer ID Application: ProcessOne (8L55BDM864)',
        flags: 'flags=0x10000(runtime)', identifier: component.identifier,
        entitlements: component.extension ? { 'com.apple.security.app-sandbox': true, 'com.apple.security.application-groups': [group] } : {} }
      if (component.extension) {
        mkdirSync(join(path, 'Contents/MacOS'), { recursive: true })
        execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', join(path, 'Contents/Info.plist'), '--', '-'], { input: JSON.stringify({ CFBundleIdentifier: component.identifier, CFBundleExecutable: component.executable }) })
        writeFileSync(join(path, 'Contents/MacOS', component.executable), 'executable fixture')
      } else {
        mkdirSync(join(app, 'Contents/Frameworks'), { recursive: true })
        writeFileSync(path, 'library fixture')
      }
      components[component.path] = record
    }
    const owner = target => Object.values(components).find(record => target === record.path || target.startsWith(`${record.path}/`))
    let launches = 0
    const calls = []
    const invoke = (command, args) => {
      calls.push([command, ...args])
      const target = args[args.length - 1]
      const component = owner(target)
      let stdout = '', stderr = ''
      if (command.endsWith('/lipo')) stdout = component ? component.arch : 'arm64'
      if (args.includes('--entitlements')) stdout = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], { input: JSON.stringify(component ? component.entitlements : entitlements) })
      if (component && args.includes('--verbose=2') && args.includes('--display')) {
        stderr = [`Identifier=${component.identifier}`, `CodeDirectory v=20500 size=1256 ${component.flags} hashes=28+7 location=embedded`,
          ...(component.authority ? [`Authority=${component.authority}`, 'Authority=Developer ID Certification Authority', 'Timestamp=16 Nov 2026 at 18:03:19'] : ['Signature=adhoc']),
          `TeamIdentifier=${component.team}`].join('\n')
      }
      const certificateOption = args.find(arg => arg.startsWith('--extract-certificates='))
      if (certificateOption) writeFileSync(`${certificateOption.slice('--extract-certificates='.length)}0`, Buffer.from(profile.DeveloperCertificates[0], 'base64'))
      if (args.includes('--requirements')) stdout = `designated => ${designatedRequirement}`
      return { stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) }
    }
    const options = { arch: 'arm64', scratch, allowLaunch: true, invoke, decode: () => profile, launch: async () => { launches++ } }
    await body({ app, info, saveInfo, profile, entitlements, components, options, calls, launches: () => launches })
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}
macTest('#1386 verifier checks signature, profile and stapling before launch', () => verifierFixture(async f => {
  assert.deepEqual(await verifyApp(f.app, f.options), { launched: true })
  assert.equal(f.launches(), 1)
  assert.ok(f.calls.some(call => call.includes('--strict')))
  assert.ok(f.calls.some(call => call.includes('stapler') && call.includes('validate')))
}))
for (const failure of ['signature', 'entitlement', 'certificate', 'requirement', 'staple', 'activity', 'architecture', 'early-exit']) {
  macTest(`#1386 verifier fails closed on ${failure}`, () => verifierFixture(async f => {
    const invoke = f.options.invoke
    f.options.invoke = (command, args) => {
      if ((failure === 'signature' && args.includes('--verify')) || (failure === 'staple' && args.includes('stapler'))) throw new Error(`${failure} failed`)
      if (failure === 'requirement' && args.includes('--requirements')) return { stdout: Buffer.from('designated => identifier "other"'), stderr: '' }
      const result = invoke(command, args)
      const certificateOption = args.find(arg => arg.startsWith('--extract-certificates='))
      if (failure === 'certificate' && certificateOption) writeFileSync(`${certificateOption.slice('--extract-certificates='.length)}0`, 'wrong certificate')
      return result
    }
    if (failure === 'entitlement') delete f.entitlements['com.apple.developer.usernotifications.communication']
    if (failure === 'activity') { f.info.NSUserActivityTypes = []; f.saveInfo() }
    if (failure === 'architecture') f.options.arch = 'x86_64'
    if (failure === 'early-exit') f.options.launch = async () => { throw new Error('App stopped before ten seconds') }
    await assert.rejects(verifyApp(f.app, f.options))
    assert.equal(f.launches(), 0)
  }))
}
macTest('verifier checks every embedded widget and share component', () => verifierFixture(async f => {
  await verifyApp(f.app, f.options)
  for (const component of embeddedComponents) {
    const path = join(f.app, 'Contents', component.path)
    assert.ok(f.calls.some(call => call[0].endsWith('/codesign') && call.includes('--verify') && call.includes('--strict') && call.at(-1) === path), component.path)
    assert.ok(f.calls.some(call => call[0].endsWith('/lipo') && call.at(-1).startsWith(path)), component.path)
  }
}))
const componentFailures = [
  ['missing widget extension', f => rmSync(f.components['PlugIns/FluuxWidgets.appex'].path, { recursive: true }), /FluuxWidgets\.appex/],
  ['missing share extension', f => rmSync(f.components['PlugIns/FluuxShare.appex'].path, { recursive: true }), /FluuxShare\.appex/],
  ['missing widget library', f => rmSync(f.components['Frameworks/libFluuxWidgets.dylib'].path), /libFluuxWidgets/],
  ['widget built for the other architecture', f => { f.components['PlugIns/FluuxWidgets.appex'].arch = 'x86_64' }, /architecture/],
  ['ad-hoc signed widget', f => { f.components['PlugIns/FluuxWidgets.appex'].authority = null }, /Developer ID/],
  ['library signed by another team', f => { f.components['Frameworks/libFluuxWidgets.dylib'].team = 'ABCDE12345' }, /team/],
  ['widget without hardened runtime', f => { f.components['PlugIns/FluuxWidgets.appex'].flags = 'flags=0x0(none)' }, /hardened runtime/],
  ['widget with an unexpected identifier', f => { f.components['PlugIns/FluuxWidgets.appex'].identifier = 'net.processone.fluux.dev.widgets' }, /identifier/],
  ['unsandboxed widget', f => { delete f.components['PlugIns/FluuxWidgets.appex'].entitlements['com.apple.security.app-sandbox'] }, /sandbox/],
  ['widget in another App Group', f => { f.components['PlugIns/FluuxWidgets.appex'].entitlements['com.apple.security.application-groups'] = ['8L55BDM864.net.processone.fluux.dev.share'] }, /App Group/],
  ['share extension without App Group', f => { delete f.components['PlugIns/FluuxShare.appex'].entitlements['com.apple.security.application-groups'] }, /App Group/],
]
for (const [name, mutate, error] of componentFailures) {
  macTest(`verifier fails closed on ${name}`, () => verifierFixture(async f => {
    mutate(f)
    await assert.rejects(verifyApp(f.app, f.options), error)
    assert.equal(f.launches(), 0)
  }))
}
macTest('#1386 archive-only mode never launches an app against personal keychains', () => verifierFixture(async f => {
  f.options.allowLaunch = false
  assert.deepEqual(await verifyApp(f.app, f.options), { launched: false })
  assert.equal(f.launches(), 0)
  assert.ok(!f.calls.some(call => call[0].endsWith('/arch')))
}))
macTest('#1386 unsupported architecture is explicitly unproven, not a launch pass', () => verifierFixture(async f => {
  const invoke = f.options.invoke
  f.options.invoke = (command, args) => command.endsWith('/arch') ? { unsupported: true } : invoke(command, args)
  assert.deepEqual(await verifyApp(f.app, f.options), { launched: false })
  assert.equal(f.launches(), 0)
}))
test('#1386 child environment contains only the explicit non-secret allowlist', () => {
  const env = launchEnvironment('/scratch/home')
  assert.deepEqual(Object.keys(env).sort(), ['CFFIXED_USER_HOME', 'HOME', 'LANG', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'].sort())
  assert.equal('GH_TOKEN' in env, false)
  assert.equal('APPLE_CERTIFICATE' in env, false)
})
macTest('#1386 launch guard rejects a real process that exits early without launching Fluux', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-launch-test-'))
  try { await assert.rejects(launchForTenSeconds('/usr/bin/true', scratch), /before ten seconds/) }
  finally { rmSync(scratch, { recursive: true, force: true }) }
})
macTest('#1386 ten-second guard observes a real disposable process and stops it', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-survival-test-'))
  try {
    const executable = join(scratch, 'survival-fixture')
    // A stand-in process proves the guard's timing, home isolation and cleanup, not signed Fluux launch.
    writeFileSync(executable, '#!/bin/sh\ntest -z "${FLUUX_RELEASE_TEST_CREDENTIAL+x}" || exit 73\nprintf "%s" "$HOME" > "$HOME/observed-home"\nprintf "%s" "$$" > "$HOME/pid"\nexec /bin/sleep 60\n', { mode: 0o755 })
    assert.equal('FLUUX_RELEASE_TEST_CREDENTIAL' in process.env, false)
    process.env.FLUUX_RELEASE_TEST_CREDENTIAL = 'stand-in-not-a-real-credential'
    const start = performance.now()
    try { await launchForTenSeconds(executable, scratch) }
    finally { delete process.env.FLUUX_RELEASE_TEST_CREDENTIAL }
    assert.ok(performance.now() - start >= 10_000)
    assert.equal(readFileSync(join(scratch, 'observed-home'), 'utf8'), scratch)
    const pid = Number(readFileSync(join(scratch, 'pid'), 'utf8'))
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
macTest('#1386 launch guard rejects a missing executable', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-missing-executable-'))
  try { await assert.rejects(launchForTenSeconds(join(scratch, 'missing'), scratch), /ENOENT/) }
  finally { rmSync(scratch, { recursive: true, force: true }) }
})
macTest('#1386 archive extraction preserves the app and rejects path traversal', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-archive-test-'))
  try {
    const archive = join(scratch, 'app.tar.gz'); const out = join(scratch, 'out'); mkdirSync(out)
    execFileSync('/usr/bin/python3', ['-c', "import tarfile,sys; t=tarfile.open(sys.argv[1],'w:gz'); i=tarfile.TarInfo('Fluux.app'); i.type=tarfile.DIRTYPE; t.addfile(i); t.close()", archive])
    assert.equal(extractArchive(archive, out), join(out, 'Fluux.app'))
    execFileSync('/usr/bin/python3', ['-c', "import tarfile,sys; t=tarfile.open(sys.argv[1],'w:gz'); t.addfile(tarfile.TarInfo('../outside')); t.close()", archive])
    assert.throws(() => extractArchive(archive, out), /Unsafe archive path/)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

// Use patch-package's existing YAML dependency; no added runtime/test package.
const { createRequire } = await import('node:module')
const require = createRequire(import.meta.url)
const { parse } = createRequire(require.resolve('patch-package/package.json'))('yaml')
const workflow = parse(readFileSync('.github/workflows/release.yml', 'utf8'))
const expression = (value, matrix) => typeof value === 'string' && value.startsWith('${{')
  ? Function('matrix', `return (${value.slice(3, -2)})`)(matrix) : value

// Intent: local finalization must reject missing/ambiguous archives and keep the launch gate mandatory.
// update-channel-contract.test.mjs owns the positive signer/verifier argument wiring.
test('#1386 local release recipe rejects archive ambiguity without a release credential', () => {
  const job = workflow.jobs['build-macos']
  const buildIndex = job.steps.findIndex(step => step.uses?.startsWith('tauri-apps/tauri-action@'))
  const verificationIndex = job.steps.findIndex(step => step.name === 'Bind and verify the local macOS update archive')
  assert.ok(verificationIndex > buildIndex)
  const verification = job.steps[verificationIndex]
  assert.notEqual(verification['continue-on-error'], true)
  assert.equal(verification.env.GH_TOKEN, undefined)
  assert.equal(job.permissions.contents, 'read')
  assert.ok(workflow.jobs['rename-assets'].needs.includes('build-macos'))
  assert.ok(workflow.jobs['rename-assets'].needs.includes('build-windows'))
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-release-workflow-'))
  try {
    const recorder = join(scratch, 'verification.jsonl')
    writeFileSync(join(scratch, 'node'), `#!${process.execPath}\nconst fs=require('node:fs');if(process.env.GH_TOKEN)process.exit(10);const args=process.argv.slice(2);fs.readFileSync(args[1]);fs.appendFileSync(process.env.RECORDED,JSON.stringify(args)+'\\n');if(args[0]==='scripts/verify-macos-release.mjs')process.exit(Number(process.env.VERIFIER_STATUS));`, { mode: 0o755 })
    const { spawnSync } = require('node:child_process')
    for (const matrix of job.strategy.matrix.include) {
      for (const [count, status] of [[1, 0], [1, 1], [0, 0], [2, 0]]) {
        const directory = join(scratch, `${matrix.arch}-${count}-${status}`)
        mkdirSync(directory)
        const names = ['Fluux Messenger.app.tar.gz', 'Fluux Messenger previous.app.tar.gz'].slice(0, count)
        for (const name of names) writeFileSync(join(directory, name), readFileSync('RELEASE_NOTES.md'))
        const env = { PATH: `${scratch}:/usr/bin:/bin`, UPDATE_DIR: directory, RECORDED: recorder, VERIFIER_STATUS: String(status) }
        rmSync(recorder, { force: true })
        const checked = spawnSync('/bin/bash', ['-e', '-c', verification.run], { env: { ...env, MACH_ARCH: expression(verification.env.MACH_ARCH, matrix) }, encoding: 'utf8' })
        assert.equal(checked.status, count === 1 ? status : 1, checked.stderr)
        if (count !== 1) assert.equal(require('node:fs').existsSync(recorder), false)

      }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('#1386 publication forwards its tag to the verified publisher; macOS overlay is exclusive', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-publication-workflow-'))
  try {
    const record = join(scratch, 'args.json')
    writeFileSync(join(scratch, 'node'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.RECORDED,JSON.stringify(process.argv.slice(2)));`, { mode: 0o755 })
    const publication = workflow.jobs['rename-assets'].steps.find(step => step.name === 'Verify complete artifacts and publish channels')
    const { spawnSync } = require('node:child_process')
    for (const [tag, prerelease] of [['v0.18.2', 'false'], ['v0.18.2-beta.1', 'true']]) {
      const command = publication.run.replaceAll('${{ env.RELEASE_TAG }}', tag).replaceAll('${{ needs.create-release.outputs.is_prerelease }}', prerelease)
      const run = spawnSync('/bin/bash', ['-e', '-c', command], { env: { ...process.env, PATH: `${scratch}:${process.env.PATH}`, RECORDED: record, RELEASE_TAG:tag }, encoding: 'utf8' })
      assert.equal(run.status, 0, run.stderr)
      const args = JSON.parse(readFileSync(record))
      assert.deepEqual(args, ['scripts/rename-release-assets.js', tag])
      console.log(`Actual publication-selection shell: ${tag} => ${args.join(' ')}`)
    }
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps) if (step.uses?.startsWith('tauri-apps/tauri-action@')) {
        const args = step.with.args || ''
        assert.equal(args.includes('--config src-tauri/tauri.release-macos.conf.json'), name === 'build-macos')
      }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('public reference archive checksum rejects different bytes before extraction or signature reads', () => {
  const native = parse(readFileSync('.github/workflows/platform-native.yml', 'utf8'))
  const probe = native.jobs.macos.steps.find(step => step.name === 'Read the public reference release signature without signing')
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-signature-checksum-'))
  try {
    const marker = join(scratch, 'node-called')
    // A real plist in place of the expected archive models a successful but wrong download.
    writeFileSync(join(scratch, 'curl'), `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);fs.copyFileSync(process.env.WRONG_DOWNLOAD,a[a.indexOf('--output')+1]);`, { mode: 0o755 })
    writeFileSync(join(scratch, 'node'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.CALLED,'unexpected extraction');`, { mode: 0o755 })
    const { spawnSync } = require('node:child_process')
    const result = spawnSync('/bin/bash', ['-e', '-c', probe.run], { env: { PATH: `${scratch}:/usr/bin:/bin`, WRONG_DOWNLOAD: resolve('apps/fluux/src-tauri/Info.plist'), CALLED: marker }, encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.equal(require('node:fs').existsSync(marker), false)
    assert.match(result.stderr, /checksum.*(match|FAILED)|computed checksum/i)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

// Intent: finish notarization, stapling and Gatekeeper assessment locally before staging any disk image.
// This executes shell ordering and failure propagation, never Apple's service or a real signing identity.
test('release finalizes each local disk image before staging and propagates every failure', () => {
  const job = workflow.jobs['build-macos']
  const index = name => job.steps.findIndex(step => step.name === name)
  const [verification, notarization, staging] = ['Bind and verify the local macOS update archive',
    'Notarize and staple the local macOS disk image', 'Stage verified release artifacts'].map(index)
  assert.ok(verification >= 0 && notarization > verification && staging > notarization)
  const notarizeStep = job.steps[notarization]
  assert.equal(notarizeStep.env.GH_TOKEN, undefined)
  for (const key of ['APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID']) assert.equal(notarizeStep.env[key], `\${{ secrets.${key} }}`)
  assert.notEqual(notarizeStep['continue-on-error'], true)
  assert.ok(workflow.jobs['rename-assets'].needs.includes('build-macos'))
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-dmg-notarization-'))
  try {
    const log = join(scratch, 'calls.log')
    writeFileSync(join(scratch, 'xcrun'), `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);fs.appendFileSync(process.env.LOG,JSON.stringify(['xcrun',...a])+'\\n');if(process.env.GH_TOKEN)process.exit(8);if(a[0]==='notarytool'){if(a[a.indexOf('--apple-id')+1]!==process.env.APPLE_ID)process.exit(9);process.stdout.write(JSON.stringify({id:'fixture',status:process.env.NOTARY_STATUS}))}if(a[0]==='stapler'&&process.env.STAPLE_STATUS)process.exit(Number(process.env.STAPLE_STATUS))`, { mode: 0o755 })
    writeFileSync(join(scratch, 'spctl'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.LOG,JSON.stringify(['spctl',...process.argv.slice(2)])+'\\n');process.exit(Number(process.env.SPCTL_STATUS||0))`, { mode: 0o755 })
    const { spawnSync } = require('node:child_process')
    const image = 'Fluux Messenger_0.18.4_aarch64.dmg'
    for (const [label, images, notary, staple, spctl, accepted] of [
      ['accepted', [image], 'Accepted', '', '0', true],
      ['rejected by notary service', [image], 'Invalid', '', '0', false],
      ['staple fails', [image], 'Accepted', '65', '0', false],
      ['Gatekeeper rejects', [image], 'Accepted', '', '3', false],
      ['no disk image', [], 'Accepted', '', '0', false],
      ['two disk images', [image, image.replace('0.18.4', '0.18.3')], 'Accepted', '', '0', false],
    ]) {
      const directory = join(scratch, label.replaceAll(' ', '-'))
      mkdirSync(directory)
      for (const name of images) writeFileSync(join(directory,name), readFileSync('RELEASE_NOTES.md'))
      rmSync(log, { force: true })
      const result = spawnSync('/bin/bash', ['-e', '-c', notarizeStep.run], { env: {
        PATH: `${scratch}:/usr/bin:/bin`, LOG: log, NOTARY_STATUS: notary, STAPLE_STATUS: staple,
        SPCTL_STATUS: spctl, DMG_DIR: directory, APPLE_ID: 'fixture@example.com',
        APPLE_PASSWORD: 'fixture-password', APPLE_TEAM_ID: '8L55BDM864',
      }, encoding:'utf8' })
      const calls = require('node:fs').existsSync(log) ? readFileSync(log,'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
      if (!accepted) {
        assert.notEqual(result.status,0,label)
        if (images.length !== 1) assert.deepEqual(calls,[])
        if (notary !== 'Accepted') assert.ok(!calls.some(call => call[1] === 'stapler'))
        continue
      }
      assert.equal(result.status,0,result.stderr)
      assert.deepEqual(calls.map(call => call[0] === 'xcrun' ? `${call[1]} ${call[2]}` : call[0]),
        ['notarytool submit', 'stapler staple', 'stapler validate', 'spctl'])
      assert.ok(calls.at(-1).includes(join(directory,image)))
      assert.ok(calls.at(-1).includes('context:primary-signature'))
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
