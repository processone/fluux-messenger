import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'

const app = 'apps/fluux/src-tauri/Cargo.toml'
const nse = 'apps/fluux/src-tauri/nse-openpgp/Cargo.toml'

function linkedVersions(manifest, target, features) {
  const tree = execFileSync('cargo', ['tree', '--locked', '--manifest-path', manifest,
    '--target', target, '--edges', 'normal', '--prefix', 'none',
    ...(features ? ['--features', features] : [])], { encoding: 'utf8' })
  return Object.fromEntries([...tree.matchAll(/^(aws-lc-rs|aws-lc-sys|rustls|ring) v([\d.]+)/gm)]
    .map(([, name, version]) => [name, version]))
}

// FLM-1529: check the effective locked target graphs, including the separate
// extension manifest that is not covered by the app's Cargo feature unification.
test('mobile Dev excludes AWS-LC and opted-in ARM64 candidates use the locked provider', () => {
  for (const [manifest, target, baseline, candidate] of [
    [app, 'aarch64-apple-ios', 'mobile-minimum-qualified', 'ios-level3-qualified'],
    [app, 'aarch64-apple-ios-sim', 'mobile-minimum-qualified', 'ios-level3-qualified'],
    [nse, 'aarch64-apple-ios', '', 'level3-qualified'],
    [app, 'aarch64-linux-android', 'mobile-minimum-qualified', 'android-level3-qualified'],
  ]) {
    assert.deepEqual(linkedVersions(manifest, target, baseline), { ring: '0.17.14', rustls: '0.23.48' })
    assert.deepEqual(linkedVersions(manifest, target, [baseline, candidate].filter(Boolean).join(',')), {
      ring: '0.17.14', rustls: '0.23.48', 'aws-lc-rs': '1.19.0', 'aws-lc-sys': '0.47.0',
    })
  }
})
