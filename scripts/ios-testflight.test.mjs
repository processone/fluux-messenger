import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { recordProjectInputs } from '../apps/fluux/scripts/ios-project-freshness.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const stubs = {
  git: `case "$1" in status) printf '%s' "$DIRTY" ;; rev-parse) printf 'abc1234' ;; esac`,
  npm: ':',
  // Records the build number it was given and leaves the archive Tauri builds.
  tauri: `printf '%s' "$*" | sed -n 's/.*"bundleVersion":"\\([0-9]*\\)".*/\\1/p' > "$STATE/version"
[ -n "$BUILD_FAILS" ] && exit 1
mkdir -p "$ARCHIVE_APP/PlugIns/FluuxNotification.appex" "$ARCHIVE_APP/PlugIns/FluuxShare.appex" "$ARCHIVE_APP/PlugIns/FluuxWidgets.appex"`,
  // Exports the archive to the IPA the script uploads.
  xcodebuild: 'mkdir -p "$IPA_DIR" && : > "$IPA_DIR/Fluux.ipa"',
  unzip: 'mkdir -p "$4/Payload/Fluux.app/PlugIns/FluuxNotification.appex" "$4/Payload/Fluux.app/PlugIns/FluuxShare.appex" "$4/Payload/Fluux.app/PlugIns/FluuxWidgets.appex"',
  // Reads answer by key; the last argument is the Info.plist being read.
  plutil: `[ "$1" = -replace ] && exit 0
case "$2" in
  CFBundleIdentifier) printf '%s' "$BUNDLE_ID" ;;
  CFBundleVersion) cat "$STATE/version" ;;
  CFBundleShortVersionString) case "$6" in *.appex/*) printf '%s' "$EXTENSION_VERSION" ;; *) printf '0.17.4' ;; esac ;;
  ITSAppUsesNonExemptEncryption) printf '%s' "$EXEMPT" ;;
  FluuxPreviewKeychainGroup) printf '%s' "$KEYCHAIN_GROUP" ;;
  Entitlements) [ -n "$NO_FILTERING_PROFILE" ] && printf '{}' || printf '{"com.apple.developer.usernotifications.filtering":true}' ;;
esac`,
  // The embedded profile's contents come from the plutil stub; only the command must succeed.
  security: ':',
  codesign: `if [ "$1" = -dvv ]; then printf 'Authority=%s\\nTeamIdentifier=%s\\n' "$AUTHORITY" "$TEAM_ID" >&2; exit 0; fi
[ "$1" = --force ] && exit 0
printf '<dict><key>aps-environment</key>\\n<string>%s</string><key>com.apple.security.application-groups</key><array><string>%s</string></array><key>keychain-access-groups</key><array><string>%s</string></array>' "$APS" "$APP_GROUP" "$KEYCHAIN_GROUP"
[ -n "$NO_FILTERING_SIGNATURE" ] || printf '<key>com.apple.developer.usernotifications.filtering</key><true/>'
printf '</dict>'`,
  xcrun: ':',
}

function fixture(t, overrides = {}) {
  const root = mkdtempSync(resolve(repo, '.ios-testflight-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = resolve(root, 'apps/fluux')
  const bin = resolve(root, 'bin')
  mkdirSync(resolve(app, 'scripts'), { recursive: true })
  mkdirSync(bin)
  cpSync(resolve(repo, 'apps/fluux/scripts/tauri-ios-testflight.mjs'), resolve(app, 'scripts/tauri-ios-testflight.mjs'))
  cpSync(resolve(repo, 'apps/fluux/scripts/ios-generated-files.mjs'), resolve(app, 'scripts/ios-generated-files.mjs'))
  cpSync(resolve(repo, 'apps/fluux/scripts/ios-project-freshness.mjs'), resolve(app, 'scripts/ios-project-freshness.mjs'))
  mkdirSync(resolve(app, 'src-tauri/gen/apple/fluux.xcodeproj'), { recursive: true })
  writeFileSync(resolve(app, 'src-tauri/gen/apple/fluux.xcodeproj/project.pbxproj'), 'generated fixture')
  for (const target of ['fluux_iOS', 'FluuxNotification', 'FluuxShare', 'FluuxWidgets']) {
    mkdirSync(resolve(app, 'src-tauri/gen/apple', target))
    writeFileSync(resolve(app, 'src-tauri/gen/apple', target, `${target}.entitlements`),
      '<dict><key>aps-environment</key><string>development</string></dict>')
  }
  recordProjectInputs(app)
  const log = resolve(root, 'commands.log')
  for (const [command, body] of Object.entries(stubs)) {
    writeFileSync(resolve(bin, command), `#!/bin/sh\nprintf '%s\\n' '${command} '"$*" >> "$COMMAND_LOG"\n${body}\n`, { mode: 0o755 })
  }
  const key = resolve(root, 'AuthKey_KEYID.p8')
  writeFileSync(key, 'not a real key')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    COMMAND_LOG: log,
    STATE: root,
    IPA_DIR: resolve(app, 'src-tauri/gen/apple/build/arm64'),
    ARCHIVE_APP: resolve(app, 'src-tauri/gen/apple/build/fluux_iOS.xcarchive/Products/Applications/Fluux.app'),
    APPLE_DEVELOPMENT_TEAM: 'TESTTEAM',
    APPLE_API_KEY: 'KEYID',
    APPLE_API_ISSUER: 'ISSUER',
    APPLE_API_KEY_PATH: key,
    BUNDLE_ID: 'net.processone.fluux',
    EXEMPT: 'false',
    APS: 'production',
    AUTHORITY: 'Apple Distribution: ProcessOne (TESTTEAM)',
    TEAM_ID: 'TESTTEAM',
    APP_GROUP: 'group.net.processone.fluux.share',
    KEYCHAIN_GROUP: 'TESTTEAM.net.processone.fluux.notification-preview',
    EXTENSION_VERSION: '0.17.4',
    DIRTY: '',
    BUILD_FAILS: '',
    ...overrides,
  }
  const invoke = (args = []) => spawnSync(process.execPath, [resolve(app, 'scripts/tauri-ios-testflight.mjs'), ...args], { env, encoding: 'utf8' })
  const commands = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
  return { invoke, commands, key }
}

test('builds a timestamped App Store Connect IPA and uploads it with the API key', (t) => {
  const { invoke, commands, key } = fixture(t)
  const before = new Date().toISOString().replace(/\D/g, '').slice(0, 12)
  const result = invoke()
  assert.equal(result.status, 0, result.stderr)

  const build = commands().find((line) => line.startsWith('tauri '))
  assert.match(build, /^tauri ios build --target aarch64 --archive-only --ci --config /)
  const exported = commands().findIndex((line) => line.startsWith('xcodebuild -exportArchive '))
  assert.ok(exported !== -1 && exported < commands().findIndex((line) => line.startsWith('xcrun ')), 'exports before uploading')
  const version = build.match(/"bundleVersion":"(\d+)"/)[1]
  assert.equal(version.length, 12)
  assert.ok(version >= before)
  assert.ok(commands().includes(`xcrun altool --upload-app -f ${resolve(dirname(key), 'apps/fluux/src-tauri/gen/apple/build/arm64/Fluux.ipa')} -t ios --api-key KEYID --api-issuer ISSUER --p8-file-path ${key}`))
  assert.match(result.stdout, /version 0\.17\.4 \(\d{12}\), commit abc1234/)
})

// Apple drops a push only when the signed extension and its profile carry the entitlement; without it
// the push still shows, so the script must refuse before uploading a build that cannot filter.
for (const [label, overrides] of [['signature', { NO_FILTERING_SIGNATURE: '1' }], ['embedded profile', { NO_FILTERING_PROFILE: '1' }]]) {
  test(`refuses an IPA whose notification extension ${label} lacks the filtering entitlement`, (t) => {
    const { invoke, commands } = fixture(t, overrides)
    const result = invoke()
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /FluuxNotification\.appex lacks com\.apple\.developer\.usernotifications\.filtering/)
    assert.ok(!commands().some((line) => line.startsWith('xcrun altool')), 'nothing is uploaded')
  })
}

test('builds without uploading on request', (t) => {
  const { invoke, commands } = fixture(t)
  const result = invoke(['--no-upload'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!commands().some((line) => line.startsWith('xcrun')))
  assert.match(result.stdout, /Skipped upload/)
})

test('requires the App Store Connect credentials', (t) => {
  const { invoke, commands } = fixture(t, { APPLE_API_ISSUER: '' })
  const result = invoke()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Set APPLE_API_ISSUER/)
  assert.deepEqual(commands(), [])
})

test('requires the API key file to exist', (t) => {
  const { invoke } = fixture(t, { APPLE_API_KEY_PATH: '/nonexistent/AuthKey.p8' })
  const result = invoke()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /APPLE_API_KEY_PATH/)
})

test('refuses to build from uncommitted changes', (t) => {
  const { invoke, commands } = fixture(t, { DIRTY: ' M src/main.tsx' })
  const result = invoke()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Commit or discard local changes/)
  assert.ok(!commands().some((line) => line.startsWith('tauri')))
})

test('rejects unknown arguments', (t) => {
  const { invoke } = fixture(t)
  const result = invoke(['--upload-now'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Usage/)
})

for (const [name, overrides, message] of [
  ['an unexpected bundle ID', { BUNDLE_ID: 'net.processone.fluux.demo' }, /unexpected bundle ID/],
  ['a missing export compliance declaration', { EXEMPT: '' }, /export compliance/],
  ['development push signing', { APS: 'development' }, /production push/],
  ['a placeholder signature', { AUTHORITY: 'Apple Distribution: Tauri (unset)', TEAM_ID: 'unset' }, /Apple Distribution certificate of team TESTTEAM/],
  ['a development signature', { AUTHORITY: 'Apple Development: Someone (ABC)' }, /Apple Distribution certificate/],
  ['a missing app group', { APP_GROUP: 'group.net.processone.other' }, /app group/],
  ['another notification keychain group', { KEYCHAIN_GROUP: 'OTHERTEAM.net.processone.fluux.notification-preview' }, /keychain group/],
  ['an extension version that differs from the app', { EXTENSION_VERSION: '0.17.3' }, /FluuxNotification\.appex has version 0\.17\.3, not the app's 0\.17\.4/],
]) {
  test(`refuses to upload an IPA with ${name}`, (t) => {
    const { invoke, commands } = fixture(t, overrides)
    const result = invoke()
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, message)
    assert.ok(!commands().some((line) => line.startsWith('xcrun')))
  })
}

test('stops when the build fails', (t) => {
  const { invoke, commands } = fixture(t, { BUILD_FAILS: '1' })
  const result = invoke()
  assert.notEqual(result.status, 0)
  assert.ok(!commands().some((line) => line.startsWith('unzip') || line.startsWith('xcrun')))
})
