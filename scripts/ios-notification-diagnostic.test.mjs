import { swiftModuleCache } from './native-tests/NotificationSwiftModules.mjs'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

test('widget current observations stay closed, bounded and separate from history', { skip: process.platform !== 'darwin' }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-widget-diagnostic-'))
  try {
    const binary = join(scratch, 'widget-diagnostic')
    execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-module-cache-path', swiftModuleCache(scratch),
      'apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationPreviews/PreviewTrace.swift',
      'apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationPreviews/PreviewResult.swift',
      'apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationPreviews/WidgetDiagnostic.swift',
      'scripts/native-tests/WidgetDiagnosticContextTests.swift', '-lsqlite3', '-o', binary], { timeout: 120000 })
    const output = execFileSync(binary, [], { encoding: 'utf8', timeout: 30000 })
    assert.match(output, /passed/)
    console.log(output.trim())
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

// Longer than the binaries' 120 s burst allowance plus their other writes on a busy disk, so a burst that
// cannot finish fails with its own message.
const binaryTimeout = 240000

function runDiagnosticBinary(binary) {
  const config = JSON.parse(readFileSync('apps/fluux/src-tauri/tauri.conf.json', 'utf8'))
  const output = execFileSync(binary, [`${config.version} (test)`], { encoding: 'utf8', timeout: binaryTimeout })
  assert.match(output, /passed/)
  // Only the burst summary: the contention binary also prints its whole diagnostic export.
  console.log(output.split('\n').filter(line => line.endsWith('attempts as unavailable')).join('\n'))
}

test('FLM-31 content-free local diagnostic lifecycle', { skip: process.platform !== 'darwin' }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-diagnostic-'))
  try {
    const binary = join(scratch, 'diagnostic')
    execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-module-cache-path', swiftModuleCache(scratch),
      'apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationPreviews/PreviewTrace.swift',
      'apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationPreviews/PreviewResult.swift',
      'scripts/native-tests/NotificationDiagnosticBurst.swift', 'scripts/native-tests/NotificationDiagnosticTests.swift', '-lsqlite3', '-o', binary], { timeout: 120000 })
    runDiagnosticBinary(binary)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('FLM-41 diagnostic lock recovery and cross-process writers', { skip: process.platform !== 'darwin' }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fluux-diagnostic-contention-'))
  try {
    const binary = join(scratch, 'contention')
    execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-module-cache-path', swiftModuleCache(scratch),
      'apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationPreviews/PreviewTrace.swift',
      'apps/fluux/src-tauri/plugins/push/ios/Sources/NotificationPreviews/PreviewResult.swift',
      'scripts/native-tests/NotificationDiagnosticBurst.swift', 'scripts/native-tests/NotificationDiagnosticContentionTests.swift', '-lsqlite3', '-o', binary], { timeout: 120000 })
    runDiagnosticBinary(binary)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
