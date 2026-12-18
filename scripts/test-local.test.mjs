import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { verifyLocalDemo } from '../e2e/harness/verifyLocalDemo.ts'
import { checkRequirement, collectChanges, createPlan, executePlan, main, parseArgs, parseDiff, root } from './test-local.mjs'

// Intent: FLM-36 option B, requested for faster local iteration without omitting
// SDK consumers, native contracts, renamed/deleted files or explicit failure paths.
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
// These path lists come from git diff --name-only <commit>^ <commit> and work in shallow clones too.
const realChanges = JSON.parse(readFileSync(resolve(root, 'scripts/fixtures/local-test-changes.json'), 'utf8'))
const accessibility = realChanges['089f1239']
const photos = realChanges['dfb8d446']
const entries = paths => paths.map(path => ({ path, status: 'M' }))
const ids = plan => plan.steps.map(step => step.id)
const planFor = paths => createPlan(entries(paths))

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'fluux-test-local-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (path, content = readFileSync(resolve(root, 'apps/fluux/src/i18n/locales/fr.json'))) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), content)
  }
  git(cwd, 'init', '-q')
  git(cwd, 'config', 'user.name', 'Local policy test')
  git(cwd, 'config', 'user.email', 'local-policy@example.invalid')
  git(cwd, 'config', 'commit.gpgsign', 'false')
  git(cwd, 'config', 'core.hooksPath', join(cwd, 'no-hooks'))
  write('apps/fluux/src/i18n/locales/fr.json')
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', 'test: initialize local policy fixture')
  return { cwd, write }
}

test('collector includes index, working tree, untracked and branch paths with spaces', t => {
  const { cwd, write } = fixture(t)
  const base = git(cwd, 'rev-parse', 'HEAD').trim()
  write('apps/fluux/src/i18n/locales/en.json', readFileSync(resolve(root, 'apps/fluux/src/i18n/locales/en.json')))
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', 'test: add branch translation')
  const feature = git(cwd, 'symbolic-ref', '--short', 'HEAD').trim()
  git(cwd, 'checkout', '-qb', 'upstream-local', base)
  write('README.md', readFileSync(resolve(root, 'README.md')))
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', 'test: advance the comparison branch')
  git(cwd, 'checkout', '-q', feature)
  write('staged translation.json')
  git(cwd, 'add', '.')
  write('apps/fluux/src/i18n/locales/fr.json', readFileSync(resolve(root, 'apps/fluux/src/i18n/locales/en.json')))
  write('new translation with spaces.json')
  assert.deepEqual(collectChanges({ cwd }).map(c => c.path).sort(), [
    'apps/fluux/src/i18n/locales/fr.json', 'new translation with spaces.json', 'staged translation.json',
  ].sort())
  const branch = collectChanges({ cwd, base: 'upstream-local' })
  assert.equal(branch.length, 4)
  assert.ok(!branch.some(c => c.path === 'README.md'), 'use the merge-base, not the comparison branch tip')
  assert.ok(branch.some(c => c.path.endsWith('/en.json')))
  // The working copy can undo an indexed edit; both transitions still belong to the scope.
  git(cwd, 'add', 'apps/fluux/src/i18n/locales/fr.json')
  write('apps/fluux/src/i18n/locales/fr.json')
  assert.equal(collectChanges({ cwd }).filter(c => c.path.endsWith('/fr.json')).length, 1)
  assert.throws(() => collectChanges({ cwd, base: 'missing-reference' }), /Git collection failed/)
  assert.throws(() => collectChanges({ cwd, base, paths: ['README.md'] }), /either/)
})

test('collector preserves rename endpoints, deleted paths, tabs and newlines', t => {
  const { cwd, write } = fixture(t)
  const old = 'apps/fluux/src/i18n/locales/fr.json'
  const destination = 'renamed translation\twith newline\n.json'
  renameSync(join(cwd, old), join(cwd, destination))
  git(cwd, 'add', '-A')
  const changed = collectChanges({ cwd })
  assert.deepEqual(changed.map(c => c.path).sort(), [old, destination].sort())
  assert.ok(changed.every(c => c.status === 'R'))
  git(cwd, 'commit', '-qm', 'test: rename translation')
  unlinkSync(join(cwd, destination))
  assert.deepEqual(collectChanges({ cwd }), [{ path: destination, status: 'D' }])
  write('new.json')
  assert.throws(() => collectChanges({ cwd, paths: ['../outside.ts'] }), /outside/)
  assert.throws(() => parseDiff('R100\0old\0'), /Incomplete/)
})

test('real accessibility change selects app imports, changed tests, languages and native wording, not SDK', () => {
  const plan = planFor(accessibility)
  assert.ok(ids(plan).includes('related:app'))
  assert.ok(!ids(plan).some(id => /sdk/i.test(id)))
  const selection = plan.steps.find(step => step.id === 'related:app')
  const changedTest = accessibility.find(path => path.endsWith('.test.tsx'))
  assert.ok(selection.direct.includes(resolve(root, changedTest)))
  assert.ok(selection.direct.includes(resolve(root, 'apps/fluux/src/i18n/i18n.test.ts')))
  const wording = plan.steps.find(step => step.args.includes('scripts/ios-notification-previews.test.mjs'))
  assert.ok(wording.args.includes('--test-name-pattern'))
})

// Rust embeds these SDK constants through build.rs, so deletion and rename
// endpoints need the native consumer as well as the existing SDK consumers.
test('SDK timeout source selects the Rust build-script consumer', () => {
  for (const path of [
    'packages/fluux-sdk/src/core/modules/Connection.ts',
    'apps/fluux/src/App.tsx',
  ]) {
    assert.deepEqual(planFor([path]).steps.filter(step => step.command === 'cargo'), [], path)
  }
  const path = 'packages/fluux-sdk/src/core/modules/connectionTimeouts.ts'
  for (const status of ['M', 'D', 'R']) {
    const plan = createPlan([{ path, status }])
    const cargo = plan.steps.filter(step => step.command === 'cargo')
    assert.deepEqual(cargo.map(step => step.args), [
      ['test', '--locked', '--manifest-path', 'apps/fluux/src-tauri/Cargo.toml'],
    ])
    for (const id of ['full:sdk', 'full:app', 'test:platform']) assert.ok(ids(plan).includes(id))
  }
})

test('real photo change keeps native suites and configuration/permission fallback', () => {
  const plan = planFor(photos)
  for (const id of ['test:ios-photos', 'test:ios-share', 'test:ios-extensions', 'test:ios-project', 'test:ios-generated-files', 'test:platform', 'full:app', 'full:sdk', 'check:tls-build']) {
    assert.ok(ids(plan).includes(id), id)
  }
  assert.ok(plan.steps.some(step => step.command === 'cargo' && step.args.includes('tauri-plugin-share-inbox')))
  assert.ok(plan.steps.some(step => step.command === 'cargo' && step.args.includes('production-tls')))
  assert.ok(!plan.steps.some(step => step.args.includes('test:parallel')))
  const permission = photos.find(path => path.includes('/permissions/') && path.endsWith('.md'))
  assert.ok(ids(planFor([permission])).includes('full:app'), 'generated permission documentation is not ordinary prose')
})

test('a changed test alone is planned and executed directly, without production discovery', () => {
  const path = accessibility.find(path => path.endsWith('.test.tsx'))
  const plan = planFor([path])
  const selection = plan.steps.find(step => step.kind === 'related')
  assert.deepEqual(selection.sources, [])
  assert.ok(selection.args.includes('run'))
  assert.ok(!selection.args.includes('related'))
  const calls = []
  executePlan(plan, { invoke(command, args, cwd, capture) { assert.ok(!capture); calls.push(args) } })
  assert.ok(calls.some(args => args.includes(resolve(root, path))))
})

test('ordinary SDK sources select both workspaces with the same absolute path and rebuild dist first', () => {
  const source = 'packages/fluux-sdk/src/utils/xmppUri.ts'
  const plan = planFor([source])
  assert.ok(ids(plan).includes('build:sdk') && ids(plan).indexOf('build:sdk') < ids(plan).indexOf('related:sdk'))
  assert.ok(!ids(plan).includes('build:omemo'))
  const selections = plan.steps.filter(step => step.kind === 'related')
  assert.deepEqual(selections.map(step => step.workspace), ['sdk', 'app'])
  for (const step of selections) assert.deepEqual(step.sources, [resolve(root, source)])
})

test('shared SDK, exports, auth, persistence and connection changes retain full consumers and package contracts', () => {
  for (const path of ['packages/fluux-sdk/src/index.ts', 'packages/fluux-sdk/src/stores/chatStore.ts', 'packages/fluux-sdk/src/core/modules/Connection.ts', 'packages/fluux-sdk/src/cache/index.ts', 'packages/fluux-sdk/src/core/saslPlainUtf8.ts']) {
    const plan = planFor([path])
    for (const id of ['full:app', 'full:sdk', 'test:platform', 'test:package --workspace=@fluux/sdk']) assert.ok(ids(plan).includes(id), `${path}: ${id}`)
  }
})

test('Rust owners, plugins, NSE and TLS select whole crate suites and consumers', () => {
  const rust = planFor(['apps/fluux/src-tauri/src/xmpp_proxy/mod.rs'])
  assert.ok(rust.steps.some(step => step.command === 'cargo' && step.args.includes('production-tls')))
  assert.ok(ids(rust).includes('test:platform'))
  const plugin = planFor(['apps/fluux/src-tauri/plugins/share-inbox/src/inbox.rs'])
  assert.ok(plugin.steps.some(step => step.args.includes('tauri-plugin-share-inbox')))
  assert.ok(plugin.steps.some(step => step.command === 'cargo' && !step.args.includes('-p')))
  const nse = planFor(['apps/fluux/src-tauri/nse-openpgp/src/lib.rs'])
  assert.ok(nse.steps.some(step => step.args.includes('apps/fluux/src-tauri/nse-openpgp/Cargo.toml')))
  assert.ok(ids(nse).includes('test:ios-notifications'))
})

test('Swift and native test fixtures route to their runtime owner rather than Vitest alone', () => {
  for (const path of ['apps/fluux/src-tauri/plugins/share-inbox/ios/Sources/PhotoPreparation.swift', 'scripts/native-tests/PhotoPreparationTests.swift', 'scripts/ios-photo-reduction.test.mjs']) {
    assert.ok(ids(planFor([path])).includes('test:ios-photos'))
  }
  for (const path of ['apps/fluux/src-tauri/mobile/ios/ShareViewController.swift', 'scripts/native-tests/ios-share/ShareUITests.swift', 'scripts/native-tests/SharedURLTests.swift']) {
    const sharePlan = planFor([path])
    assert.ok(ids(sharePlan).includes('test:ios-share'))
    assert.ok(sharePlan.steps.some(step => step.args.includes('scripts/macos-share.test.mjs')))
  }
  for (const path of ['apps/fluux/src-tauri/mobile/ios/NotificationService.swift', 'scripts/native-tests/PreviewTokenTests.swift', 'scripts/native-tests/preview-identity-fixtures.json', 'tests/fixtures/notification-content.json', 'scripts/ios-notification-diagnostic.test.mjs']) {
    assert.ok(ids(planFor([path])).includes('test:ios-notifications'))
  }
  for (const path of ['apps/fluux/src-tauri/plugins/ios-feedback/ios/Sources/HingeLayout.swift', 'scripts/native-tests/HingeLayoutTests.swift', 'scripts/ios-hinge-layout.test.mjs']) {
    assert.ok(ids(planFor([path])).includes('test:ios-hinge'))
  }
  // Widget and push extension files run the simulator widget lab.
  for (const path of ['apps/fluux/src-tauri/mobile/ios/Widgets/UnreadWidgetView.swift', 'apps/fluux/src-tauri/plugins/widgets/ios/Sources/UnreadList.swift',
    'apps/fluux/src-tauri/mobile/ios/NotificationService.swift', 'apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationAvatars/SharedBadge.swift',
    'scripts/native-tests/ios-widgets/WidgetsUITests.swift']) {
    assert.ok(ids(planFor([path])).includes('test:ios-widgets'), path)
  }
  // The lab's own files run the lab and platform contracts, not the full gate.
  for (const path of ['scripts/native-tests/ios-widgets/Host.swift', 'scripts/native-tests/ios-widgets/README.md']) {
    const lab = planFor([path])
    assert.ok(ids(lab).includes('test:ios-widgets'), path)
    assert.ok(!ids(lab).includes('full:app') && !ids(lab).includes('full:sdk'), path)
  }
  assert.throws(() => checkRequirement('widgets', root, {}, 'darwin'), /FLUUX_WIDGETS_RESULTS/)
  const sidebar = planFor(['scripts/native-tests/ios-sidebar/Tests/SidebarTests.swift'])
  const sidebarSuite = sidebar.steps.find(step => step.id === 'ios-sidebar')
  assert.deepEqual(sidebarSuite?.args, ['scripts/native-tests/ios-sidebar/matrix.sh'])
  assert.equal(sidebarSuite?.requires, 'sidebar')
  assert.ok(ids(sidebar).includes('build:sdk') && ids(sidebar).includes('build:omemo'))
  assert.ok(!ids(sidebar).includes('full:app') && !ids(sidebar).includes('full:sdk'))
  assert.throws(() => checkRequirement('sidebar', root, {}, 'darwin'), /FLUUX_SIDEBAR_RESULTS/)
  for (const file of ['ConversationList.tsx', 'RoomsList.tsx', 'SidebarListMenu.tsx',
    'SidebarTouchAlternateActivation.test.tsx', 'useIosSidebarTouchRelease.test.tsx']) {
    const portable = planFor([`apps/fluux/src/components/sidebar-components/${file}`])
    assert.ok(ids(portable).includes('related:app'), file)
    assert.ok(portable.steps.every(step => !step.requires), file)
  }
  assert.ok(ids(planFor(['apps/fluux/src/components/sidebar-components/useIosSidebarTouchRelease.ts'])).includes('ios-sidebar'))
  const diagnostic = planFor(['scripts/native-tests/ios-diagnostic/UITests.swift'])
  assert.ok(ids(diagnostic).includes('test:ios-diagnostic'))
  assert.ok(ids(diagnostic).includes('test:ios-notifications'))
})

test('keyboard geometry and its native callers select the Mac predicate test', () => {
  const pure = ['apps/fluux/src-tauri/plugins/ios-feedback/ios/Sources/KeyboardLayout.swift',
    'scripts/native-tests/KeyboardLayoutTests.swift', 'scripts/ios-keyboard-layout.test.mjs']
  const callers = ['apps/fluux/src-tauri/plugins/ios-feedback/ios/Sources/KeyboardReporter.swift',
    'apps/fluux/src-tauri/plugins/ios-feedback/ios/Sources/IOSFeedbackPlugin.swift']
  for (const path of [...pure, ...callers]) {
    const plan = planFor([path])
    const geometry = plan.steps.find(step => step.args.includes('scripts/ios-keyboard-layout.test.mjs'))
    assert.ok(geometry, path)
    assert.equal(geometry.command, 'node')
    assert.equal(geometry.requires, 'mac')
    assert.ok(ids(plan).includes('test:platform'), path)
    assert.equal(ids(plan).includes('full:app'), callers.includes(path), path)
    if (callers.includes(path)) assert.ok(ids(plan).includes('test:ios-project'), path)
  }
})

test('deleted, renamed, setup, configs and unknown files widen explicitly; known prose does not', () => {
  const source = accessibility.find(path => path.endsWith('Settings.tsx'))
  for (const status of ['D', 'R']) assert.ok(ids(createPlan([{ path: source, status }])).includes('full:app'))
  for (const path of ['apps/fluux/vitest.config.ts', 'apps/fluux/vite.config.ts', 'tsconfig.base.json', 'package-lock.json', 'patches/@xmpp+sasl-plain+0.14.0.patch', 'unrecognised-runtime-file.dat']) {
    const plan = planFor([path])
    assert.ok(ids(plan).includes('full:app'), path)
    assert.ok(ids(plan).includes('full:sdk'), path)
  }
  assert.ok(ids(planFor(['apps/fluux/src/test-setup.ts'])).includes('full:app'))
  const docs = planFor(['docs/DEVELOPER.md', 'CONTRIBUTING.md'])
  assert.equal(docs.steps.length, 0)
  assert.ok(docs.notes.every(note => note.startsWith('Documentation only:')))
})

test('OpenPGP package sources select its own suite and the app consumers, fixtures add Rust and the browser journey', () => {
  const source = planFor(['packages/openpgp-plugin/src/backupPassphrase.ts'])
  assert.ok(ids(source).includes('test:run --workspace=@fluux/openpgp-plugin'))
  assert.ok(ids(source).includes('full:app'))
  assert.ok(!ids(source).includes('full:sdk'))
  const test = planFor(['packages/openpgp-plugin/src/backupPassphrase.test.ts'])
  assert.ok(ids(test).includes('test:run --workspace=@fluux/openpgp-plugin'))
  assert.ok(!ids(test).includes('full:app'))
  const fixture = planFor(['packages/openpgp-plugin/src/fixtures/sequoia_meta.json'])
  assert.ok(ids(fixture).some(id => id.startsWith('cargo:')))
  assert.ok(ids(fixture).includes('test:e2e'))
  assert.ok(ids(planFor(['packages/openpgp-plugin/package.json'])).includes('typecheck'))
  // A removed package file is never a documentation or unknown-path fallback to the whole gate.
  assert.ok(!ids(createPlan([{ path: 'packages/openpgp-plugin/src/armorDetect.ts', status: 'D' }])).includes('build'))
})

// Intent: an OMEMO library or plugin change runs its owning Vitest suite locally, as CI does,
// after the builds the plugin suite resolves, and keeps the broad gate its paths selected before.
test('OMEMO package paths add their own suites after both builds and keep the broad gate', () => {
  const library = 'test:run --workspace=@fluux/omemo'
  const plugin = 'test:run --workspace=@fluux/omemo-plugin'
  const cases = [
    ['packages/omemo/src/primitives/curve.ts', [library, plugin]],
    ['packages/omemo/src/primitives/curve.test.ts', [library, plugin]],
    ['packages/omemo/package.json', [library, plugin]],
    ['packages/omemo-plugin/src/OmemoPlugin.ts', [plugin]],
    ['packages/omemo-plugin/src/pep.test.ts', [plugin]],
    ['packages/omemo-plugin/tsconfig.json', [plugin]],
  ]
  for (const [path, suites] of cases) {
    for (const status of ['M', 'D']) {
      const order = ids(createPlan([{ path, status }]))
      assert.deepEqual(order.filter(id => id.includes('@fluux/omemo')), suites, `${status} ${path}`)
      for (const suite of suites) {
        for (const build of ['build:sdk', 'build:omemo']) assert.ok(order.includes(build) && order.indexOf(build) < order.indexOf(suite), `${status} ${path}: ${build} before ${suite}`)
      }
      for (const id of ['full:sdk', 'full:app', 'typecheck', 'build']) assert.ok(order.includes(id), `${status} ${path}: ${id}`)
    }
  }
  // The argument arrays executePlan actually starts, in order, not the plan's ids or explanations.
  // A darwin host admits the Mac-only checks of the native route; the recorder starts nothing.
  const started = path => {
    const calls = []
    executePlan(planFor([path]), { host: 'darwin', invoke(command, args) { calls.push([command, ...args]) }, write() {} })
    return calls
  }
  const sdkBuild = ['npm', 'run', 'build:sdk']
  const omemoBuild = ['npm', 'run', 'build', '--workspace=@fluux/omemo']
  const librarySuite = ['npm', 'run', 'test:run', '--workspace=@fluux/omemo']
  const pluginSuite = ['npm', 'run', 'test:run', '--workspace=@fluux/omemo-plugin']
  // The unanchored native filename rule ends routing early with no typecheck to schedule the
  // builds, so the OMEMO files it matches rely on the plugin suite's own build prerequisites.
  const libraryNative = 'packages/omemo/src/interop/macos/CommunicationNotification.m'
  const pluginNative = 'packages/omemo-plugin/src/interop/fixtures/macos/CommunicationNotification.m'
  for (const [path, expected] of [
    ['packages/omemo/src/primitives/curve.ts', [sdkBuild, omemoBuild, librarySuite, pluginSuite]],
    ['packages/omemo-plugin/src/OmemoPlugin.ts', [sdkBuild, omemoBuild, pluginSuite]],
    [libraryNative, [sdkBuild, omemoBuild, librarySuite, pluginSuite]],
    [pluginNative, [sdkBuild, omemoBuild, pluginSuite]],
  ]) {
    const calls = started(path)
    assert.deepEqual(calls.filter(call => expected.some(command => isDeepStrictEqual(call, command))), expected, path)
  }
  for (const path of [libraryNative, pluginNative]) {
    const native = ids(planFor([path]))
    assert.ok(native.includes('node:scripts/macos-communication.test.mjs:') && native.includes('test:platform'), path)
  }
  for (const path of ['apps/fluux/src/App.tsx', 'packages/fluux-sdk/src/utils/xmppUri.ts', 'packages/openpgp-plugin/src/backupPassphrase.ts', 'scripts/test-local.mjs']) {
    assert.ok(!ids(planFor([path])).some(id => id.includes('@fluux/omemo')), path)
  }
})

test('a root lockfile change starts the OMEMO and OpenPGP package suites after both builds', () => {
  const calls = []
  // A darwin host admits the Mac-only checks of the native route; the recorder starts nothing.
  executePlan(planFor(['package-lock.json']), { host: 'darwin', invoke(command, args) { calls.push([command, ...args]) }, write() {} })
  const started = command => calls.findIndex(call => isDeepStrictEqual(call, command))
  const suites = ['@fluux/omemo', '@fluux/omemo-plugin', '@fluux/openpgp-plugin'].map(name => ['npm', 'run', 'test:run', `--workspace=${name}`])
  for (const suite of suites) assert.equal(calls.filter(call => isDeepStrictEqual(call, suite)).length, 1, suite.join(' '))
  for (const build of [['npm', 'run', 'build:sdk'], ['npm', 'run', 'build', '--workspace=@fluux/omemo']]) {
    assert.ok(started(build) >= 0 && started(build) < started(suites[1]), `${build.join(' ')} before the OMEMO plugin suite`)
  }
})

// Intent: a fresh install, with no compiled workspace output, can run the broad gate and
// every other selection that type-checks without missing @fluux/sdk or @fluux/omemo declarations.
test('selections that type-check build the SDK and OMEMO library first; an ordinary app change builds neither', () => {
  for (const path of ['scripts/test-local.mjs', 'packages/openpgp-plugin/tsconfig.json', 'apps/fluux/tsconfig.json']) {
    const order = ids(planFor([path]))
    const typecheck = order.indexOf('typecheck')
    assert.ok(typecheck > 0, path)
    for (const id of ['build:sdk', 'build:omemo']) assert.ok(order.includes(id) && order.indexOf(id) < typecheck, `${path}: ${id}`)
  }
  const omemo = planFor(['packages/openpgp-plugin/tsconfig.json']).steps.find(step => step.id === 'build:omemo')
  assert.deepEqual([omemo.command, ...omemo.args], ['npm', 'run', 'build', '--workspace=@fluux/omemo'])
  assert.ok(!ids(planFor(accessibility)).some(id => id.startsWith('build')))
})

test('--list prints commands/reasons and cannot invoke a build, discovery or test child', t => {
  const { cwd, write } = fixture(t)
  write('package.json', readFileSync(resolve(root, 'package.json')))
  const output = []
  main(['--list', 'package.json'], { cwd, write: line => output.push(line), invoke() { assert.fail('dry run invoked a child') } })
  assert.ok(output.some(line => line.includes('cargo test --locked')))
  assert.ok(output.some(line => line.includes('Why:')))
  assert.throws(() => parseArgs(['--base']), /reference/)
  assert.throws(() => parseArgs(['--typo']), /Unknown/)
})

// A release build removes the demo even when a preview remains ready on its port.
test('a combined release and browser selection launches a prebuilt demo after the release build', () => {
  const release = 'apps/fluux/src/index.css'
  const browser = 'e2e/harness-boot-readiness.ts'
  const commands = paths => {
    const calls = []
    executePlan(planFor(paths), {
      invoke(command, args, _cwd, _capture, env) {
        if (command === 'npm' && args.length === 2 && ['build', 'build:e2e', 'test:e2e'].includes(args[1])) {
          calls.push([args[1], env])
        }
      },
    })
    return calls
  }
  const combined = [
    ['build', undefined],
    ['build:e2e', undefined],
    ['test:e2e', { FLUUX_E2E_PREBUILT_DEMO: '1', FLUUX_E2E_DEV_SERVER: '0' }],
  ]
  assert.deepEqual(commands([release, browser]), combined)
  assert.deepEqual(commands([browser, release]), combined)
  assert.deepEqual(commands([release]), [['build', undefined]])
  assert.deepEqual(commands([browser]), [['test:e2e', undefined]])
})

test('demo verification rejects a missing fixture even when the page and bundle match', async t => {
  const dist = mkdtempSync(join(tmpdir(), 'fluux-demo-verification-'))
  t.after(() => rmSync(dist, { recursive: true, force: true }))
  const demo = readFileSync(join(root, 'apps/fluux/demo.html'))
  const index = readFileSync(join(root, 'apps/fluux/index.html'))
  const css = readFileSync(join(root, 'apps/fluux/src/index.css'))
  const screenshot = readFileSync(join(root, 'apps/fluux/public/demo/screenshot-chat-dark.png'))
  mkdirSync(join(dist, 'assets'))
  mkdirSync(join(dist, 'demo'))
  writeFileSync(join(dist, 'index.html'), index)
  writeFileSync(join(dist, 'demo.html'), demo)
  writeFileSync(join(dist, 'assets/index.css'), css)
  writeFileSync(join(dist, 'demo/screenshot-chat-dark.png'), screenshot)
  const server = createServer((request, response) => {
    response.end(request.url === '/demo.html' ? demo : request.url === '/assets/index.css' ? css : index)
  }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  await assert.rejects(verifyLocalDemo(`http://127.0.0.1:${server.address().port}`, dist),
    /build:e2e .*\/demo\/screenshot-chat-dark\.png does not match the freshly built demo/)
})

test('empty production selection widens, invalid selection and child failures stop execution', () => {
  const plan = planFor(['apps/fluux/src/utils/photoReduction.ts'])
  const calls = []
  const output = []
  executePlan(plan, { invoke(command, args) { calls.push([command, ...args]); return '[]' }, write: line => output.push(line) })
  assert.ok(calls.some(call => call.includes('test:run')))
  assert.ok(output.some(line => line.includes('widening')))
  assert.throws(() => executePlan(plan, { invoke() { return 'not json' } }), /Could not read/)
  assert.throws(() => executePlan(plan, { invoke() { return '[{}]' } }), /Invalid/)
  let children = 0
  assert.throws(() => executePlan(plan, { invoke() { children++; throw new Error('child failed') } }), /child failed/)
  assert.equal(children, 1)
})

test('nonempty selections run related tests and explicitly retain changed test files', () => {
  const plan = planFor(accessibility)
  const calls = []
  const unrelated = resolve(root, 'apps/fluux/src/components/ChatView.test.tsx')
  executePlan(plan, { invoke(command, args) { calls.push([command, ...args]); return JSON.stringify([unrelated]) }, write() {} })
  assert.ok(calls.some(call => call.includes('related') && call.includes('--run')))
  assert.ok(calls.some(call => call.includes(resolve(root, 'apps/fluux/src/i18n/i18n.test.ts')) && call.includes('run')))
})

test('native fixture gaps fail before work, including symlinked share output inside the project', t => {
  const { cwd } = fixture(t)
  const plan = planFor(['scripts/native-tests/PhotoPreparationTests.swift'])
  assert.throws(() => executePlan(plan, { env: {}, host: 'darwin', invoke() { assert.fail('work started before fixture check') } }), /FLUUX_PHOTO_FIXTURES/)
  assert.throws(() => checkRequirement('mac', cwd, {}, 'linux'), /skipped/)
  assert.throws(() => checkRequirement('share', cwd, { FLUUX_SHARE_RESULTS: cwd }, 'darwin'), /outside/)
  assert.throws(() => checkRequirement('diagnostic', cwd, {}, 'darwin'), /FLUUX_DIAGNOSTIC_RESULTS/)
  assert.throws(() => checkRequirement('diagnostic', cwd, { FLUUX_DIAGNOSTIC_RESULTS: cwd }, 'darwin'), /outside/)
  const link = join(cwd, 'result-link')
  symlinkSync(cwd, link, 'dir')
  assert.throws(() => checkRequirement('share', cwd, { FLUUX_SHARE_RESULTS: join(link, 'results') }, 'darwin'), /outside/)
})

test('real child exit codes fail the runner rather than reaching a later step', () => {
  const plan = { steps: [
    { command: process.execPath, args: ['-e', 'process.exit(23)'] },
    { command: process.execPath, args: ['-e', 'throw new Error("must not run")'] },
  ] }
  assert.throws(() => executePlan(plan), /failed \(23\)/)
})

test('CLI propagates Git errors rather than claiming no tests are needed', () => {
  const result = spawnSync(process.execPath, [resolve(root, 'scripts/test-local.mjs'), '--list', '--base', 'missing-local-test-reference'], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Git collection failed/)
  assert.doesNotMatch(result.stdout, /No tests selected/)
})

test('issue #1386 native communication changes select executable contract tests', () => {
  for (const path of ['apps/fluux/src-tauri/macos/CommunicationNotification.m', 'apps/fluux/src-tauri/macos/CommunicationNotification.h', 'scripts/native-tests/MacCommunicationTests.m',
    'apps/fluux/src-tauri/src/notifications/macos.rs', 'apps/fluux/src-tauri/src/notifications/mod.rs', 'apps/fluux/src-tauri/src/notifications/backend.rs']) {
    const plan = planFor([path])
    assert.ok(plan.steps.some(step => step.args.includes('scripts/macos-communication.test.mjs')))
    assert.ok(plan.steps.some(step => step.command === 'cargo' && step.args.includes('macos-communication')))
    assert.ok(ids(plan).includes('test:platform'))
  }
})


test('Platform-specific notification edits do not require macOS communication contracts', () => {
  for (const name of ['linux.rs', 'windows.rs', 'settings_pane.rs']) {
    const plan = planFor([`apps/fluux/src-tauri/src/notifications/${name}`])
    assert.ok(plan.steps.some(step => step.command === 'cargo'))
    assert.ok(ids(plan).includes('test:platform'))
    assert.ok(!plan.steps.some(step => step.requires === 'mac'))
    assert.ok(!plan.steps.some(step => step.args.includes('macos-communication')))
  }
})


test('FLM-105 W1: macOS metadata generator changes retain share and configuration contracts', () => {
  const plan = planFor(['apps/fluux/scripts/tauri-macos-share.mjs'])
  for (const id of ['test:ios-extensions', 'test:ios-share', 'check:tls-build']) assert.ok(ids(plan).includes(id), id)
  assert.ok(plan.steps.some(step => step.args.includes('scripts/macos-share.test.mjs')))
})

// #1386: profile and verifier changes must select their behavior checks.
test('macOS release profile and verifier changes select executable release tests', () => {
  for (const path of ['apps/fluux/scripts/macos-communication-profile.mjs',
    'apps/fluux/src-tauri/macos/net.processone.fluux.provisionprofile', 'scripts/verify-macos-release.mjs',
    'apps/fluux/scripts/tauri-dev-communication.mjs', 'scripts/macos-dev-communication.test.mjs',
    'apps/fluux/scripts/tauri-build.sh', 'apps/fluux/scripts/tauri-install.sh']) {
    const plan = planFor([path])
    assert.ok(plan.steps.some(step => step.args.includes('scripts/macos-release.test.mjs')))
    // Accepted Dev plan: common validator changes must retain Dev rejection checks.
    assert.ok(plan.steps.some(step => step.args.includes('scripts/macos-dev-communication.test.mjs')))
    if (path.endsWith('/tauri-build.sh') || path.endsWith('/tauri-install.sh')) {
      for (const id of ['full:sdk', 'full:app', 'typecheck', 'build']) assert.ok(ids(plan).includes(id), id)
    }
    if (path === 'scripts/verify-macos-release.mjs') {
      assert.ok(plan.steps.some(step => step.args.includes('scripts/macos-signature-read.test.mjs') && step.requires === 'macos-reference'))
    }
  }
})

// #1386: fail before any work when the explicit public-signature fixture is missing.
test('public signature fixture requirement fails before children and accepts an extracted app', t => {
  const { cwd, write } = fixture(t)
  const plan = planFor(['scripts/verify-macos-release.mjs'])
  assert.throws(() => executePlan(plan, { cwd, env: {}, host: 'darwin', invoke() { assert.fail('work started before public fixture preflight') } }), /FLUUX_MACOS_REFERENCE_APP/)
  assert.throws(() => checkRequirement('macos-reference', cwd, { FLUUX_MACOS_REFERENCE_APP: 'relative.app' }, 'darwin'), /absolute/)
  assert.throws(() => checkRequirement('macos-reference', cwd, { FLUUX_MACOS_REFERENCE_APP: cwd }, 'darwin'), /FLUUX_MACOS_REFERENCE_APP/)
  write('Reference.app/Contents/Info.plist', readFileSync(resolve(root, 'apps/fluux/src-tauri/Info.plist')))
  let children = 0
  executePlan(plan, { cwd, env: { FLUUX_MACOS_REFERENCE_APP: join(cwd, 'Reference.app') }, host: 'darwin', invoke() { children++ }, write() {} })
  assert.ok(children > 0)
})
