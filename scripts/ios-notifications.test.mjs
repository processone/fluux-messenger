import { swiftModuleCache } from './native-tests/NotificationSwiftModules.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

function compileNotificationTests(scratch, main, ios = false, realEngine = false) {
  const binary = join(scratch, ios ? 'notification-test.dylib' : 'notification-test')
  const target = ios ? ['-emit-library', '-sdk', execFileSync('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], { encoding: 'utf8', timeout: 60000 }).trim(),
    '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios15.0-simulator`] : []
  execFileSync('xcrun', ['swiftc', '-swift-version', '5',
    ...target,
    '-module-cache-path', swiftModuleCache(scratch, ios),
    fileURLToPath(new URL('../apps/fluux/src-tauri/mobile/ios/NotificationService.swift', import.meta.url)),
    ...['SharedNotificationStore.swift', 'SharedBadge.swift', 'NotificationPresentation.swift', 'ConversationDestination.swift', 'NotificationSoundSettings.swift'].map(name =>
      fileURLToPath(new URL(`../apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationAvatars/${name}`, import.meta.url))),
    ...['ShareSuggestions.swift', 'DocumentChannel.swift'].map(name =>
      fileURLToPath(new URL(`../apps/fluux/src-tauri/plugins/push/ios/Sources/${name}`, import.meta.url))),
    ...['UnreadList.swift', 'WidgetPublication.swift'].map(name =>
      fileURLToPath(new URL(`../apps/fluux/src-tauri/plugins/widgets/ios/Sources/${name}`, import.meta.url))),
    ...['PreviewKeychain.swift', 'PreviewDelivery.swift', 'PreviewLedger.swift', 'PreviewResult.swift', 'PreviewTrace.swift', 'WidgetDiagnostic.swift'].map(name =>
      fileURLToPath(new URL(`../apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationPreviews/${name}`, import.meta.url))),
    fileURLToPath(new URL(realEngine ? '../apps/fluux/src-tauri/mobile/ios/NotificationPreviewEngine.swift' : './native-tests/NotificationPreviewEngineStub.swift', import.meta.url)),
    fileURLToPath(new URL(`./native-tests/${main}`, import.meta.url)),
    '-lsqlite3', '-o', binary], { timeout: 120000 })
  return binary
}

test('iOS local tap fixtures match the locked notification plugin payload', { skip: process.platform !== 'darwin' }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-local-tap-'))
  try {
    // Cargo downloads missing locked sources and resolves custom CARGO_HOME,
    // registries and source replacements; a prefilled registry/src is not required.
    const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1', '--manifest-path',
      fileURLToPath(new URL('../apps/fluux/src-tauri/Cargo.toml', import.meta.url))], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 240000,
    }))
    const notification = metadata.packages.find(pkg => pkg.name === 'tauri-plugin-notification')
    assert.ok(notification, 'The app must resolve a notification plugin')
    const plugin = join(dirname(notification.manifest_path), 'ios', 'Sources')
    execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-emit-module', '-emit-library', '-static', '-module-name', 'Tauri',
      fileURLToPath(new URL('./native-tests/NotificationTap/Tauri.swift', import.meta.url)), '-emit-module-path', join(scratch, 'Tauri.swiftmodule'), '-o', join(scratch, 'libTauri.a')], { timeout: 120000 })
    // Only the plugin's data declarations are needed on macOS; its UIKit host
    // runs separately in the unsigned NotificationTap simulator fixture.
    const host = readFileSync(join(plugin, 'NotificationPlugin.swift'), 'utf8')
    writeFileSync(join(scratch, 'NotificationTypes.swift'), 'import Foundation\n' + host.slice(host.indexOf('enum ScheduleEveryKind:'), host.indexOf('struct RemoveActiveNotification:')))
    const binary = join(scratch, 'tap-tests')
    execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-I', scratch, '-L', scratch, '-lTauri', '-module-cache-path', swiftModuleCache(scratch),
      join(scratch, 'NotificationTypes.swift'), join(plugin, 'Notification.swift'), join(plugin, 'NotificationHandler.swift'), join(plugin, 'NotificationManager.swift'),
      fileURLToPath(new URL('./native-tests/NotificationTapPayloadTests.swift', import.meta.url)), '-o', binary], { timeout: 120000 })
    const output = execFileSync(binary, [fileURLToPath(new URL('./native-tests/NotificationTap/payloads.json', import.meta.url))], { encoding: 'utf8', timeout: 60000 })
    assert.match(output, /payload contract passed/)
    console.log(output.trim())
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('native tap runner preserves rerun evidence and reports the failed log', { skip: process.platform !== 'darwin' }, () => {
  // FLM-106 I1: exercise the real runner without starting a simulator or build.
  // The build stand-in reproduces xcodebuild's existing-result-bundle refusal.
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-tap-runner-'))
  try {
    const bin = join(scratch, 'bin')
    const results = join(scratch, 'results with spaces')
    mkdirSync(bin)
    for (const [name, body] of Object.entries({
      xcodegen: 'exit 0',
      xcrun: 'if [[ "$1 $2" == "simctl create" ]]; then echo fixture-simulator; fi',
      xcodebuild: `while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-resultBundlePath" ]]; then bundle="$2"; break; fi
  shift
done
if [[ -e "$bundle" ]]; then echo 'Existing result bundle' >&2; exit 65; fi
mkdir -p "$bundle"
echo "Build evidence: $bundle"
if [[ "\${FLUUX_TAP_TEST_BUILD_FAIL:-0}" == 1 ]]; then echo 'Build failed' >&2; exit 65; fi`,
    })) {
      const path = join(bin, name)
      writeFileSync(path, `#!/bin/bash\nset -euo pipefail\n${body}\n`)
      chmodSync(path, 0o755)
    }
    const run = (fail = false) => spawnSync('bash', [fileURLToPath(new URL('./native-tests/NotificationTap/run.sh', import.meta.url))], {
      encoding: 'utf8', timeout: 240000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FLUUX_TAP_RESULTS: results, FLUUX_TAP_TEST_BUILD_FAIL: fail ? '1' : '0' },
    })
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = run()
      assert.equal(result.status, 0, result.stderr || result.error?.message)
    }
    const runs = readdirSync(results)
    assert.equal(runs.length, 2)
    const previousLogs = runs.map(name => readFileSync(join(results, name, 'native-taps.log'), 'utf8'))
    const failed = run(true)
    assert.equal(failed.status, 65, failed.stderr || failed.error?.message)
    const failedRun = readdirSync(results).find(name => !runs.includes(name))
    assert.ok(failedRun)
    const log = join(results, failedRun, 'native-taps.log')
    assert.ok(failed.stderr.includes(log), failed.stderr)
    assert.match(readFileSync(log, 'utf8'), /Build failed/)
    assert.deepEqual(runs.map(name => readFileSync(join(results, name, 'native-taps.log'), 'utf8')), previousLogs)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('iOS notification conversation grouping', { skip: process.platform !== 'darwin' }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-notification-test-'))
  try {
    const binary = compileNotificationTests(scratch, 'NotificationServiceTests.swift')
    for (const scenario of ['room-first', 'room-participants', 'signed-out', 'account-guard', 'filtering', 'stalled-mirror-cleanup', 'widget-reload', 'uncovered-body', 'skip-journal', 'transport-export', 'account-switch', 'server-plaintext', 'direct', 'room', 'existing', 'missing', 'mirror', 'intents', 'suggestion-launch', 'conversations', 'muc-nick', 'quiet-room', 'mentions-only']) {
      await t.test(scenario, () => {
        const output = execFileSync(binary, scenario === 'mentions-only' ? [scenario, fileURLToPath(new URL('../tests/fixtures/mention-detection.json', import.meta.url))] : [scenario], { timeout: 60000 }).toString()
        assert.match(output, /passed/)
        if (scenario === 'room-first') console.log(output.trim())
      })
    }
    // Type-check the iOS-only group-image assertions without launching a simulator or installed app.
    compileNotificationTests(scratch, 'NotificationServiceTests.swift', true)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('iOS unread widget list follows the badge and holds no message text', { skip: process.platform !== 'darwin' }, async (t) => {
  // Intent: the widget lists the conversations the badge counts; a push adds its conversation by the
  // badge's rule; signing out empties the list (FLM-414 accepted plan, piece 1).
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-unread-widget-'))
  try {
    const binary = compileNotificationTests(scratch, 'UnreadListTests.swift')
    for (const scenario of ['badge-write-observations', 'round-trip', 'no-message-text', 'push-adds-row', 'push-events', 'write-failure', 'room-rule', 'other-account', 'cap', 'app-file-authority', 'membership-reconcile', 'read-wins', 'labels-follow-entry-date', 'mismatched-owner', 'midnights', 'clear-wins', 'clear']) {
      await t.test(scenario, () => {
        const output = execFileSync(binary, [scenario], { timeout: 60000 }).toString()
        assert.match(output, /passed/)
        if (scenario === 'app-file-authority' || scenario === 'membership-reconcile') console.log(output.trim())
      })
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('iOS widget push decisions reach the bounded content-free export', { skip: process.platform !== 'darwin' }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-widget-diagnostic-'))
  try {
    const binary = compileNotificationTests(scratch, 'NotificationWidgetDiagnosticTests.swift')
    for (const scenario of ['success', 'already-listed', 'account-mismatch', 'not-counted', 'badge-unavailable', 'list-unavailable', 'diagnostic-unavailable', 'app-read-clear', 'app-read-still-listed', 'app-publication-guards', 'app-read-current', 'app-read-queued', 'badge-other-account', 'badge-legacy', 'both-owners-differ', 'count-mismatch', 'push-reconciles-read-row', 'already-counted-missing-row', 'already-counted-stale-row', 'already-counted-current', 'already-counted-list-owner-mismatch']) {
      await t.test(scenario, () => {
        const result = spawnSync(binary, [scenario], { encoding: 'utf8', timeout: 60000 })
        assert.equal(result.status, 0, result.error?.message ?? `${result.stdout}\n${result.stderr}`)
        const output = result.stdout
        assert.match(output, /passed|notification delivered/)
        if (scenario === 'success' || scenario === 'app-read-clear' || scenario === 'app-read-still-listed' || scenario === 'app-read-current' || scenario === 'app-read-queued' || scenario === 'count-mismatch' || scenario === 'push-reconciles-read-row' || scenario === 'already-counted-stale-row') console.log(output.trim())
      })
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('notification extension FAST token store', { skip: process.platform !== 'darwin' }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-token-test-'))
  try {
    assert.match(execFileSync(compileNotificationTests(scratch, 'PreviewTokenTests.swift'), [], { timeout: 60000 }).toString(), /passed/)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('notification extension serializes FAST sign-ins without a keychain', { skip: process.platform !== 'darwin' }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-signin-test-'))
  try {
    const binary = compileNotificationTests(scratch, 'NotificationPreviewEngineTests.swift', false, true)
    const output = execFileSync(binary, { encoding: 'utf8', timeout: 30000 })
    assert.match(output, /passed/)
    assert.match(output, /retired snapshot: engine gate stopped authentication/)
    console.log(output.trim())
    compileNotificationTests(scratch, 'NotificationPreviewEngineTests.swift', true, true)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('shared notification content contract on native iOS paths', { skip: process.platform !== 'darwin' }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-content-test-'))
  try {
    const corpus = JSON.parse(readFileSync(new URL('../tests/fixtures/notification-content.json', import.meta.url), 'utf8'))
    const frenchWords = JSON.parse(readFileSync(new URL('../apps/fluux/src/i18n/locales/fr.json', import.meta.url), 'utf8')).notificationPreview
    for (const fixture of corpus.cases) {
      if (fixture.ios?.words) assert.deepEqual(fixture.ios.words, frenchWords, `${fixture.id}: app wording must come from its translation source`)
    }
    const binary = compileNotificationTests(scratch, 'NotificationContentTests.swift')
    const output = execFileSync(binary, [fileURLToPath(new URL('../tests/fixtures/notification-content.json', import.meta.url))], { encoding: 'utf8', timeout: 60000 })
    assert.match(output, /passed/)
    console.log(output.trim())
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
