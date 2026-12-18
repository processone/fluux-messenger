#!/usr/bin/env node
// Local iteration policy: dependency selection plus explicit cross-language contracts.
// CI keeps its own full-family gates; this command never changes their scope.
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const app = 'apps/fluux'
const sdk = 'packages/fluux-sdk'
const native = `${app}/src-tauri`
const openpgpPlugin = 'packages/openpgp-plugin'
const omemo = 'packages/omemo'
const omemoPlugin = 'packages/omemo-plugin'
const omemoLibrarySuite = 'test:run --workspace=@fluux/omemo'
const omemoPluginSuite = 'test:run --workspace=@fluux/omemo-plugin'
const openpgpPluginSuite = 'test:run --workspace=@fluux/openpgp-plugin'
const mainManifest = `${native}/Cargo.toml`
const nseManifest = `${native}/nse-openpgp/Cargo.toml`
const tlsPolicyManifest = `${native}/tls-trust-policy/Cargo.toml`
const workspaces = { app: '@xmpp/fluux', sdk: '@fluux/sdk' }

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (result.error || result.status !== 0) throw new Error(`Git collection failed: ${result.error?.message ?? result.stderr.trim()}`)
  return result.stdout
}

export function parseDiff(text) {
  const fields = text.split('\0')
  const entries = []
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++]
    const path = fields[i++]
    if (!status || path === undefined) throw new Error('Incomplete Git change record')
    if (/^[RC]/.test(status)) {
      const destination = fields[i++]
      if (!destination) throw new Error('Incomplete Git rename record')
      entries.push({ path, status: 'R' }, { path: destination, status: 'R' })
    } else {
      entries.push({ path, status: status[0] })
    }
  }
  return entries
}

export function collectChanges({ cwd = root, base, paths = [] } = {}) {
  if (base && paths.length) throw new Error('Use either --base or explicit paths, not both')
  const entries = []
  if (paths.length) {
    for (const path of paths) {
      const absolute = resolve(cwd, path)
      const local = relative(cwd, absolute).split(sep).join('/')
      if (!local || local === '..' || local.startsWith('../')) throw new Error(`Path outside the project: ${path}`)
      entries.push({ path: local, status: existsSync(absolute) ? 'M' : 'D' })
    }
  } else {
    if (base) {
      const ancestor = git(cwd, ['merge-base', base, 'HEAD']).trim()
      entries.push(...parseDiff(git(cwd, ['diff', '--name-status', '-z', '--find-renames', ancestor, 'HEAD', '--'])))
    }
    // Separate index and working tree diffs preserve both sides even if one undoes the other.
    entries.push(...parseDiff(git(cwd, ['diff', '--cached', '--name-status', '-z', '--find-renames', 'HEAD', '--'])))
    entries.push(...parseDiff(git(cwd, ['diff', '--name-status', '-z', '--find-renames', '--'])))
    entries.push(...git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
      .map(path => ({ path, status: 'A' })))
  }
  const merged = new Map()
  for (const entry of entries) {
    const previous = merged.get(entry.path)
    if (!previous || !['D', 'R'].includes(previous.status)) merged.set(entry.path, entry)
  }
  return [...merged.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export function parseArgs(args) {
  const options = { paths: [], list: false }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') { options.paths.push(...args.slice(i + 1)); break }
    if (args[i] === '--list') options.list = true
    else if (args[i] === '--help' || args[i] === '-h') options.help = true
    else if (args[i] === '--base') {
      if (options.base || !args[i + 1] || args[i + 1].startsWith('-')) throw new Error('--base needs one Git reference')
      options.base = args[++i]
    } else if (args[i].startsWith('-')) throw new Error(`Unknown option: ${args[i]}`)
    else options.paths.push(args[i])
  }
  return options
}

export function createPlan(changes, cwd = root) {
  const steps = new Map()
  const notes = new Set()
  const full = new Set()
  const related = { app: new Set(), sdk: new Set() }
  const direct = { app: new Set(), sdk: new Set() }
  const add = (id, command, args, reason, extra = {}) => {
    if (!steps.has(id)) steps.set(id, { id, command, args, reasons: [], ...extra })
    const step = steps.get(id)
    if (!step.reasons.includes(reason)) step.reasons.push(reason)
  }
  const npm = (name, reason, extra = {}) => add(name, 'npm', ['run', name], reason, extra)
  const nodeTest = (path, reason, args = [], extra = {}) => add(`node:${path}:${args.join(' ')}`, 'node', ['--test', '--test-concurrency=1', ...args, path], reason, extra)
  const fullJs = reason => {
    full.add('sdk'); full.add('app')
    npm('test:tauri-features', reason)
    npm('test:platform-policy', reason)
  }
  const gate = reason => {
    fullJs(reason)
    npm('typecheck', reason)
    npm('build', reason)
    notes.add('Unknown or cross-cutting scope: review native/browser qualification in docs/PLATFORM_REGRESSIONS.md; npm test does not cover every native suite.')
  }
  const cargo = (manifest, reason, pkg, feature = '') => add(`cargo:${manifest}:${pkg ?? ''}:${feature}`, 'cargo',
    ['test', '--locked', '--manifest-path', manifest, ...(pkg ? ['-p', pkg] : []), ...(feature ? ['--features', feature] : [])], reason)
  const mobileHybrid = reason => {
    cargo(tlsPolicyManifest, reason, undefined, 'mobile-hybrid')
    cargo(nseManifest, reason, undefined, 'level3-qualified')
    nodeTest('scripts/mobile-hybrid-config.test.mjs', reason)
  }
  const hybridFixture = reason => add('cargo:mobile-hybrid-xmpp-fixture', 'cargo',
    ['test', '--locked', '--manifest-path', nseManifest, '--features', 'level3-qualified',
      'openssl_mobile_hybrid_xmpp', '--', '--ignored', '--nocapture'], reason, { requires: 'openssl-xmpp-fixture' })
  const platform = reason => {
    npm('test:platform', reason)
    notes.add('Platform contracts use mocks. Native changes still require the relevant unsigned build and isolated application/device scenario; this command never signs or installs an app on a physical device.')
  }
  const iosGeneration = reason => {
    npm('test:ios-project', reason)
    npm('test:ios-generated-files', reason)
    npm('test:ios-extensions', reason, { requires: 'mac' })
  }
  const communication = reason => {
    nodeTest('scripts/macos-communication.test.mjs', reason)
    nodeTest('scripts/macos-release.test.mjs', reason)
    nodeTest('scripts/macos-dev-communication.test.mjs', reason)
    npm('check:tls-build', reason)
    add('cargo:communication-test', 'cargo', ['test', '--locked', '--manifest-path', mainManifest,
      '--features', 'macos-communication'], reason, { requires: 'mac' })
  }
  const nativeConfig = reason => {
    cargo(tlsPolicyManifest, reason)
    mobileHybrid(reason)
    communication(reason)
    fullJs(reason); platform(reason)
    cargo(mainManifest, reason)
    cargo(mainManifest, reason, undefined, 'production-tls')
    npm('test:tauri-features', reason)
    npm('check:tls-build', reason)
    iosGeneration(reason)
    notes.add('Native configuration changed: review macOS/Windows/Linux and mobile build requirements; host tests alone do not qualify other operating systems.')
  }
  const notification = reason => npm('test:ios-notifications', reason, { requires: 'mac' })
  const photos = reason => npm('test:ios-photos', reason, { requires: 'photos' })
  const share = reason => {
    npm('test:ios-extensions', reason, { requires: 'mac' })
    npm('test:ios-share', reason, { requires: 'share' })
    nodeTest('scripts/macos-share.test.mjs', reason)
  }
  // The simulator widget lab: iOS widget and push-extension files, and the lab itself.
  const widgetLab = reason => npm('test:ios-widgets', reason, { requires: 'widgets' })
  const packageContract = reason => {
    npm('test:node --workspace=@fluux/sdk', reason)
    npm('test:package --workspace=@fluux/sdk', reason)
  }

  const sidebarLab = reason => {
    add('ios-sidebar', 'bash', ['scripts/native-tests/ios-sidebar/matrix.sh'], reason, { requires: 'sidebar' })
    platform(reason)
  }

  for (const { path, status } of changes) {
    const reason = `${status} ${path}`
    // Before every rule that can end a path's routing early, such as the unanchored native
    // filename rule below. The OMEMO packages add their own suites and still reach the rules
    // their paths selected before, including the broad gate. The plugin consumes the library,
    // so a library change runs both suites.
    if (path.startsWith(`${omemo}/`)) npm(omemoLibrarySuite, reason)
    if (path.startsWith(`${omemo}/`) || path.startsWith(`${omemoPlugin}/`)) npm(omemoPluginSuite, reason)
    if (path === 'scripts/test-tls-policy-selection.test.mjs') { gate(reason); continue }
    if (/macos\/CommunicationNotification\.[mh]$|scripts\/(macos-communication\.test\.mjs|native-tests\/MacCommunicationTests\.m)$/.test(path)) {
      communication(reason)
      platform(reason)
      continue
    }
    // The native widget shares views/models and the avatar reader with iOS. Keep both owners'
    // checks when those files change, rather than treating a macOS compile as iOS qualification.
    if (path === `${app}/scripts/tauri-macos-widgets.mjs` || path === `${app}/scripts/tauri-macos-share.mjs`
        || path.startsWith(`${native}/plugins/widgets/`) || path.startsWith(`${native}/mobile/ios/Widgets/`)
        || path.endsWith('/SharedNotificationStore.swift') || path === `${native}/tauri.macos.conf.json`
        || path === 'scripts/native-tests/MacWidgetsTests.swift' || path === 'scripts/native-tests/MacWidgetLoaderLink.m') {
      nodeTest('scripts/macos-widgets-policy.test.mjs', reason)
      nodeTest('scripts/macos-widgets.test.mjs', reason, [], { requires: 'mac' })
    }
    if (path.startsWith(`${native}/mobile/ios/Widgets/`) || path === `${native}/plugins/widgets/ios/Sources/UnreadList.swift`
        || path === `${native}/mobile/ios/NotificationService.swift` || path === 'scripts/native-tests/NotificationPreviewEngineStub.swift'
        || path === `${native}/plugins/push/ios/Sources/ShareSuggestions.swift`
        || path.startsWith(`${native}/plugins/push/ios/Sources/NotificationAvatars/`)
        || path.startsWith(`${native}/plugins/push/ios/Sources/NotificationPreviews/`)) {
      widgetLab(reason)
    }
    // The lab's own files run the lab and its platform contracts, like ios-share and ios-diagnostic.
    if (path.startsWith('scripts/native-tests/ios-widgets/')) {
      widgetLab(reason); platform(reason); continue
    }
    if (path.startsWith('scripts/native-tests/ios-sidebar/')) {
      sidebarLab(reason)
      continue
    }
    if (/\/sidebar-components\/useIosSidebarTouchRelease\.ts$/.test(path)
        || path === `${app}/scripts/ios-simulator-archive.mjs` || path === `${app}/scripts/tauri-ios-simulator.mjs`) sidebarLab(reason)
    const removed = status === 'D' || status === 'R'
    // The OpenPGP package has its own suite and the app consumes it from source, so its files
    // select the package tests plus the app family; its golden key files are also read by Rust.
    if (path.startsWith(`${openpgpPlugin}/`)) {
      npm(openpgpPluginSuite, reason)
      if (removed || !/\.test\.ts$/.test(path)) full.add('app')
      if (path.startsWith(`${openpgpPlugin}/src/fixtures/`)) {
        cargo(mainManifest, reason)
        npm('test:e2e', reason)
      }
      if (!/\.(ts|tsx)$/.test(path) || /\/(vitest|tsup|eslint)\.config\.|\/tsconfig/.test(path)) npm('typecheck', reason)
      continue
    }
    // Only known documentation roots are exempt, never generated permission references.
    if (/^(docs\/.*\.(md|png|jpg|svg)|README\.md|CONTRIBUTING\.md|CHANGELOG\.md|RELEASE_NOTES\.md|LICENSE)$/.test(path)) {
      notes.add(`Documentation only: ${path}`)
      continue
    }
    if (removed) {
      if (path.startsWith(`${sdk}/`)) fullJs(`Deletion/rename: ${path}`)
      else if (path.startsWith(`${app}/src/`)) full.add('app')
      else gate(`Deletion/rename: ${path}`)
    }
    if (/^(package(-lock)?\.json|patches\/|\.github\/|tsconfig|\.cargo\/|scripts\/test-(local(?:-related)?(?:\.test)?\.mjs|affected\.sh))/.test(path)) {
      // The root lockfile pins the versions the packages' own dependencies resolve to, such as
      // @noble/curves and openpgp, so a lockfile-only update can change what their suites test.
      if (path === 'package-lock.json') {
        npm(omemoLibrarySuite, reason); npm(omemoPluginSuite, reason); npm(openpgpPluginSuite, reason)
      }
      gate(reason)
      nodeTest('scripts/test-local-related.test.mjs', reason)
      if (/^(package|patches\/)/.test(path)) { packageContract(reason); nativeConfig(reason) }
      if (path.startsWith('.cargo/')) nativeConfig(reason)
      continue
    }
    if (path === 'scripts/mobile-hybrid-config.test.mjs') {
      nodeTest(path, reason)
      continue
    }
    if (path === 'scripts/native-tests/linux-gui/cancel/xmpp-fixture.c' ||
        path === `${native}/nse-openpgp/src/xmpp/openssl_fixture.rs`) {
      hybridFixture(reason)
      if (!path.startsWith(`${native}/`)) continue
    }
    if (path === 'scripts/macos-signature-read.test.mjs' || path === 'scripts/verify-macos-release.mjs') {
      nodeTest('scripts/macos-signature-read.test.mjs', reason, [], { requires: 'macos-reference' })
    }
    if (path === `${app}/scripts/tauri-build.sh` || path === `${app}/scripts/tauri-install.sh`) {
      communication(reason)
      gate(reason)
      continue
    }
    if (path === `${app}/scripts/macos-communication-profile.mjs` || path === 'scripts/verify-macos-release.mjs'
        || path === 'scripts/macos-signature-read.test.mjs'
        || path === `${app}/scripts/tauri-dev-communication.mjs`
        || path === 'scripts/macos-dev-communication.test.mjs'
        || path === 'scripts/macos-release.test.mjs' || path === `${native}/macos/net.processone.fluux.provisionprofile`) {
      communication(reason)
      continue
    }
    if (path === `${app}/scripts/tauri-macos-share.mjs`) {
      share(reason)
      npm('check:tls-build', reason)
      continue
    }
    if (path === 'tests/platform/matrix.json' || path.startsWith('tests/platform/')) {
      platform(reason); continue
    }
    if (path === 'tests/fixtures/notification-content.json') {
      notification(reason); fullJs(reason); continue
    }
    if (path.startsWith(`${app}/src/i18n/locales/`) && path.endsWith('.json')) {
      direct.app.add(`${app}/src/i18n/i18n.test.ts`)
      nodeTest('scripts/ios-notification-previews.test.mjs', reason, ['--test-name-pattern', '^native notification wording matches every i18n locale$'])
      continue
    }
    const workspace = path.startsWith(`${sdk}/src/`) || path.startsWith(`${sdk}/examples/`) ? 'sdk'
      : path.startsWith(`${app}/src/`) || path.startsWith(`${app}/scripts/`) ? 'app' : undefined
    if (workspace && /\.(ts|tsx)$/.test(path)) {
      if (workspace === 'sdk') {
        // build.rs generates Rust timeout constants from this SDK source.
        if (path === `${sdk}/src/core/modules/connectionTimeouts.ts`) cargo(mainManifest, reason)
        related.sdk.add(path); related.app.add(path)
        if (/(\/src\/(index|[^/]+\/index)\.ts$|\/src\/(core|stores|cache|crypto)\/|sasl|auth|connection|persist|openpgp|omemo)/i.test(path)) {
          fullJs(reason)
          platform(reason)
          packageContract(reason)
        }
      } else related.app.add(path)
      if (/\.test\.tsx?$/.test(path)) direct[workspace].add(path)
      if (/(\/platform\/|tauri|native|reconnectIntent)/i.test(path)) platform(reason)
      if (!removed && /test-setup|\/src\/(stores|services|crypto|anomaly)\/|\/src\/main\.tsx?$|encrypt|openpgp|omemo|persist|session|auth|login|keychain|secret|identity|connection/i.test(path)) {
        if (workspace === 'sdk') fullJs(reason)
        else full.add('app')
      }
      continue
    }
    if (path.startsWith(`${native}/tls-trust-policy/`)) {
      nativeConfig(reason)
      continue
    }
    if (path.startsWith(`${native}/nse-openpgp/`)) {
      cargo(nseManifest, reason)
      cargo(mainManifest, reason)
      notification(reason); platform(reason)
      mobileHybrid(reason)
      if (/Cargo\.(toml|lock)$|build\.rs$|\/\.cargo\//.test(path)) nativeConfig(reason)
      continue
    }
    const plugin = path.match(new RegExp(`^${native}/plugins/([^/]+)/`))?.[1]
    if (path.startsWith(`${native}/`) && /\.rs$/.test(path)) {
      if (plugin) cargo(mainManifest, reason, `tauri-plugin-${plugin}`)
      if (plugin === 'push') notification(reason)
      // Consumers are deliberately retained: the selector cannot infer an IPC signature change.
      cargo(mainManifest, reason)
      if (['macos.rs', 'mod.rs', 'backend.rs'].some(name => path === `${native}/src/notifications/${name}`)) communication(reason)
      platform(reason)
      if (/build\.rs$/.test(path)) nativeConfig(reason)
      if (/tls|xmpp_proxy/.test(path)) { cargo(tlsPolicyManifest, reason); cargo(mainManifest, reason, undefined, 'production-tls'); npm('check:tls-build', reason) }
      if (path.startsWith(`${native}/src/xmpp_proxy/`) || path === `${native}/src/tls.rs` ||
          path === `${native}/src/ios/notification_previews.rs`) mobileHybrid(reason)
      if (path === `${native}/src/ios/notification_previews.rs`) hybridFixture(reason)
      if (/openpgp|crypto|keychain|identity|session|auth/i.test(path)) fullJs(reason)
      continue
    }
    if (path.startsWith(`${native}/`) && /Cargo\.(toml|lock)$|\/build\.rs$|\/\.cargo\/|\/permissions\/|\/capabilities\/|\/gen\/|\/tauri\.[^/]*json$/.test(path)) {
      if (plugin) cargo(mainManifest, reason, `tauri-plugin-${plugin}`)
      nativeConfig(reason)
      continue
    }
    if (/PhotoPreparation\.swift$|ShareInboxPlugin\.swift$|scripts\/ios-photo-reduction\.test\.mjs$|scripts\/native-tests\/PhotoPreparationTests\.swift$/.test(path)) {
      photos(reason); platform(reason); continue
    }
    if (/HingeLayout\.swift$|scripts\/ios-hinge-layout\.test\.mjs$|scripts\/native-tests\/HingeLayoutTests\.swift$/.test(path)) {
      npm('test:ios-hinge', reason, { requires: 'mac' }); platform(reason); continue
    }
    if (/KeyboardLayout\.swift$|KeyboardReporter\.swift$|IOSFeedbackPlugin\.swift$|scripts\/ios-keyboard-layout\.test\.mjs$|scripts\/native-tests\/KeyboardLayoutTests\.swift$/.test(path)) {
      nodeTest('scripts/ios-keyboard-layout.test.mjs', reason, [], { requires: 'mac' })
      platform(reason)
      // Reporter and plugin wiring still need the existing native generation/build fallback.
      if (!/KeyboardReporter\.swift$|IOSFeedbackPlugin\.swift$/.test(path)) continue
    }
    if (/ShareViewController\.swift$|scripts\/native-tests\/(ios-share\/|SharedURLTests\.swift$)|scripts\/(macos-share|ios-extension-identifiers|ios-share-schemes)\.test\.mjs$/.test(path)) {
      share(reason); platform(reason); continue
    }
    if (path.startsWith('scripts/native-tests/ios-diagnostic/')) {
      npm('test:ios-diagnostic', reason, { requires: 'diagnostic' })
      notification(reason); platform(reason); continue
    }
    if (path.startsWith(`${native}/plugins/push/`) || path.startsWith(`${native}/plugins/widgets/ios/`) || /Notification(Service|PreviewEngine)\.swift$|scripts\/ios-(notifications|notification-previews|notification-diagnostic|quick-wins|app-intents)\.test\.mjs$|scripts\/native-tests\/(Notification|Preview|UnreadList|IOSQuickWins|IOSAppIntents|preview-identity|sdk-ts-loader)/.test(path)) {
      notification(reason); platform(reason); continue
    }
    if (/mobile-share-resources\.mjs$/.test(path)) {
      iosGeneration(reason); photos(reason); share(reason)
      notification(reason)
      nodeTest('scripts/android-prepare.test.mjs', reason)
      continue
    }
    if (/ios|IOS/.test(path) && (path.startsWith(`${native}/`) || path.startsWith(`${app}/scripts/`) || path.startsWith('scripts/'))) {
      if (/\/(?:build|check)-notification-preview(?:-tls)?\.sh$/.test(path) ||
          path === `${native}/mobile/ios/project.yml`) mobileHybrid(reason)
      iosGeneration(reason)
      gate(reason)
      notes.add(`Review additional native behavior tests (including privacy/device steps if applicable): ${path}`)
      if (/\.test\.mjs$/.test(path) && !/privacy-cover/.test(path)) nodeTest(path, reason)
      continue
    }
    if (/^(apps\/fluux|packages\/fluux-sdk)\/(package(-lock)?\.json|.*config.*|tsconfig.*)/.test(path)) {
      fullJs(reason)
      npm('typecheck', reason); npm('build', reason)
      if (path.endsWith('package.json')) { packageContract(reason); nativeConfig(reason) }
      continue
    }
    if (path.startsWith('e2e/')) {
      npm('test:e2e', reason)
      continue
    }
    if (path === 'scripts/native-tests/windows-gui/job.test.mjs' || path === 'scripts/native-tests/windows-gui/OwnedJob.cs') {
      nodeTest('scripts/native-tests/windows-gui/job.test.mjs', reason, [], { requires: 'windows' })
      gate(reason)
      continue
    }
    if (path.startsWith('scripts/') && /\.test\.mjs$/.test(path)) nodeTest(path, reason)
    gate(reason)
    if (path.startsWith(`${native}/`) || path.startsWith('.cargo/')) nativeConfig(reason)
  }

  // SDK examples consume dist, including during graph discovery. Rebuild before selecting.
  // The plugin and app type checks resolve @fluux/sdk, and the OMEMO plugin's type check and
  // suite resolve @fluux/sdk and @fluux/omemo, through compiled output a fresh install lacks.
  const typecheck = steps.has('typecheck')
  const omemoSuite = steps.has(omemoPluginSuite)
  const needsSdk = typecheck || omemoSuite || full.has('sdk') || related.sdk.size || steps.has('test:platform') || [...steps.keys()].some(key => key.startsWith('test:package') || key.startsWith('test:node'))
  const result = []
  if (steps.size || full.size || related.app.size || related.sdk.size || direct.app.size || direct.sdk.size) {
    result.push({ id: 'test:local:policy', command: 'npm', args: ['run', 'test:local:policy'], reasons: ['Validate the routing policy before selecting tests'] })
  }
  if (needsSdk) result.push({ id: 'build:sdk', command: 'npm', args: ['run', 'build:sdk'], reasons: ['SDK examples and package consumers require fresh dist'] })
  if (typecheck || omemoSuite || steps.has('ios-sidebar')) result.push({ id: 'build:omemo', command: 'npm', args: ['run', 'build', '--workspace=@fluux/omemo'], reasons: [
    ...(typecheck ? ['The OMEMO plugin type check resolves @fluux/omemo through its compiled declarations'] : []),
    ...(omemoSuite ? ['The OMEMO plugin suite resolves @fluux/omemo through its compiled output'] : []),
    ...(steps.has('ios-sidebar') ? ['The simulator app build resolves compiled OMEMO declarations'] : []),
  ] })
  for (const name of ['sdk', 'app']) {
    const sources = [...related[name]].filter(path => !/\.test\.tsx?$/.test(path)).map(path => resolve(cwd, path))
    const directPaths = [...direct[name]].map(path => resolve(cwd, path))
    if (full.has(name)) result.push({ id: `full:${name}`, command: 'npm', args: ['run', 'test:run', '-w', workspaces[name]], reasons: ['Conservative full-family fallback', ...changes.filter(c => (name === 'app' ? c.path.startsWith(app) : c.path.startsWith(sdk))).map(c => `${c.status} ${c.path}`)] })
    else if (related[name].size || direct[name].size) result.push({ id: `related:${name}`, kind: 'related', workspace: name,
      sources, direct: directPaths, command: 'npm',
      args: sources.length ? ['exec', '-w', workspaces[name], '--', 'vitest', 'related', ...sources, '--run']
        : ['exec', '-w', workspaces[name], '--', 'vitest', 'run', ...directPaths],
      reasons: ['Related imports plus changed tests; empty production selection widens to the full workspace'] })
  }
  const browser = steps.get('test:e2e')
  if (steps.has('build') && browser) {
    // The release build replaces dist even if Playwright can reuse a running preview.
    steps.delete(browser.id)
    npm('build:e2e', 'Rebuild and check the bundled demo after the release build replaces it')
    steps.set(browser.id, {
      ...browser,
      env: { FLUUX_E2E_PREBUILT_DEMO: '1', FLUUX_E2E_DEV_SERVER: '0' },
      reasons: [...browser.reasons, 'Verify that the preview serves the freshly built demo before starting workers'],
    })
  }
  // Workspace scripts with arguments use separate argv entries, never a shell command.
  for (const step of steps.values()) {
    if (step.id.includes(' --workspace=')) step.args = ['run', ...step.id.split(' ')]
    result.push(step)
  }
  if (related.app.size || related.sdk.size || direct.app.size || direct.sdk.size) notes.add('Also run typecheck in each changed workspace (and API consumers), and the relevant build/browser/native checks; targeted tests do not replace them.')
  return { steps: result, notes: [...notes] }
}

function quote(text) { return /^[\w./:@=+-]+$/.test(text) ? text : JSON.stringify(text) }
export function printPlan(plan, write = console.log) {
  if (!plan.steps.length) write('No tests selected: no code changes, or only explicitly identified documentation.')
  for (const step of plan.steps) {
    write(`\n${[step.command, ...step.args].map(quote).join(' ')}`)
    for (const reason of step.reasons) write(`  Why: ${reason}`)
    if (step.env) write(`  Environment: ${Object.entries(step.env).map(([name, value]) => `${name}=${value}`).join(' ')}`)
    if (step.kind === 'related') {
      write('  Discover tests first; include changed tests explicitly; explain and widen an empty production selection.')
      if (step.sources.length && step.direct.length) write(`  Also retain: ${['npm', 'exec', '-w', workspaces[step.workspace], '--', 'vitest', 'run', ...step.direct].map(quote).join(' ')}`)
    }
    if (step.requires) write(`  Required evidence: ${step.requires}; unavailable tools/fixtures fail rather than pass as a skip.`)
  }
  for (const note of plan.notes) write(`Note: ${note}`)
}

function run(command, args, cwd, capture = false, overrides) {
  // npm exposes its script entry point, avoiding a shell (and .cmd quoting on Windows).
  const executable = command === 'npm' && process.env.npm_execpath ? process.execPath : command
  const argv = executable !== command ? [process.env.npm_execpath, ...args] : args
  const result = spawnSync(executable, argv, {
    cwd, env: overrides ? { ...process.env, ...overrides } : undefined,
    encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.error?.message ?? result.signal})${capture ? `\n${result.stderr}\n${result.stdout}` : ''}`)
  return result.stdout
}

export function checkRequirement(requirement, cwd, env = process.env, host = process.platform) {
  if (!requirement) return
  if (requirement === 'windows') {
    if (host !== 'win32') throw new Error('Missing native evidence: this check requires Windows Node and Windows PowerShell; run it in a Windows-local checkout, not under WSL or macOS Node')
    return
  }
  if (requirement === 'openssl-xmpp-fixture') {
    const executable = env.FLUUX_XMPP_FIXTURE
    if (!executable || !isAbsolute(executable) || !existsSync(executable) || !statSync(executable).isFile()) {
      throw new Error('Set FLUUX_XMPP_FIXTURE to the compiled OpenSSL XMPP fixture; see docs/MOBILE_HYBRID_QUALIFICATION.md')
    }
    return
  }
  if (host !== 'darwin') throw new Error(`Missing native evidence: ${requirement} requires macOS/Xcode; do not count a skipped native test as passing`)
  if (requirement === 'macos-reference') {
    const app = env.FLUUX_MACOS_REFERENCE_APP
    if (!app || !isAbsolute(app) || !existsSync(app) || !statSync(app).isDirectory()
        || !existsSync(resolve(app, 'Contents/Info.plist'))) {
      throw new Error('Missing public signature evidence: set FLUUX_MACOS_REFERENCE_APP to an absolute extracted public 0.18.1 app path before running the local gate')
    }
  }
  if (requirement === 'photos' && (!env.FLUUX_PHOTO_FIXTURES || !existsSync(env.FLUUX_PHOTO_FIXTURES) || !statSync(env.FLUUX_PHOTO_FIXTURES).isDirectory())) {
    throw new Error('Missing photo evidence: set FLUUX_PHOTO_FIXTURES to real JPEG/HEIC fixtures; a skipped test is not validation')
  }
  if (['share', 'diagnostic', 'widgets', 'sidebar'].includes(requirement)) {
    const variable = { share: 'FLUUX_SHARE_RESULTS', diagnostic: 'FLUUX_DIAGNOSTIC_RESULTS', widgets: 'FLUUX_WIDGETS_RESULTS', sidebar: 'FLUUX_SIDEBAR_RESULTS' }[requirement]
    const destination = env[variable]
    if (!destination || !isAbsolute(destination)) throw new Error(`Set ${variable} to an absolute output directory outside the project`)
    // Resolve existing ancestors, so a symlink cannot redirect evidence into the project.
    let ancestor = resolve(destination)
    while (!existsSync(ancestor)) ancestor = dirname(ancestor)
    const output = resolve(realpathSync(ancestor), relative(ancestor, resolve(destination)))
    const local = relative(realpathSync(cwd), output)
    if (!local || (!local.startsWith(`..${sep}`) && local !== '..' && !isAbsolute(local))) throw new Error(`${variable} must be outside the project`)
    if (requirement === 'sidebar') {
      if (!existsSync(output) || !statSync(output).isDirectory()) throw new Error(`${variable} must be an existing directory`)
      const check = spawnSync('bash', ['scripts/native-tests/ios-sidebar/matrix.sh', '--check'], { cwd, env, encoding: 'utf8' })
      if (check.status !== 0) throw new Error(`Missing native sidebar prerequisites: ${check.stderr?.trim() || check.error?.message || check.signal}`)
    }
  }
}

export function executePlan(plan, { cwd = root, invoke = run, write = console.log, env = process.env, host = process.platform } = {}) {
  // Check known fixture gaps before any expensive work starts.
  for (const step of plan.steps) checkRequirement(step.requires, cwd, env, host)
  for (const step of plan.steps) {
    if (step.kind !== 'related') { invoke(step.command, step.args, cwd, false, step.env); continue }
    const ws = workspaces[step.workspace]
    let selected = []
    if (step.sources.length) {
      const text = invoke('node', [resolve(cwd, 'scripts/test-local-related.mjs'), resolve(cwd, step.workspace === 'app' ? app : sdk), ...step.sources], cwd, true)
      try { selected = JSON.parse(text) } catch { throw new Error(`Could not read Vitest selection for ${ws}: ${text}`) }
      if (!Array.isArray(selected) || selected.some(path => typeof path !== 'string')) throw new Error(`Invalid Vitest selection for ${ws}`)
      if (!selected.length) {
        write(`No related tests found for production sources in ${ws}; widening to the full workspace.`)
        invoke('npm', ['run', 'test:run', '-w', ws], cwd)
        continue
      }
      write(`Selected ${selected.length} related files in ${ws}:\n${selected.join('\n')}`)
      invoke('npm', ['exec', '-w', ws, '--', 'vitest', 'related', ...step.sources, '--run'], cwd)
    }
    const direct = step.direct.filter(path => !selected.includes(path))
    if (direct.length) invoke('npm', ['exec', '-w', ws, '--', 'vitest', 'run', ...direct], cwd)
  }
}

export function main(args = process.argv.slice(2), { cwd = root, invoke = run, write = console.log } = {}) {
  const options = parseArgs(args)
  if (options.help) {
    console.log('Usage: npm run test:local -- [--list] [--base <ref> | <path> ...]\nDefault: staged, unstaged and untracked paths. --base adds branch changes since the merge-base.\n--list prints commands and reasons without builds or test discovery. Run from the project root.')
    return
  }
  const changes = collectChanges({ ...options, cwd })
  write(`Local test plan: ${changes.length} changed path(s). Suites run sequentially; coordinate other heavy jobs before executing.`)
  const plan = createPlan(changes, cwd)
  printPlan(plan, write)
  if (!options.list) executePlan(plan, { cwd, invoke, write })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}
