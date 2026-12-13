import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const native = 'apps/fluux/src-tauri'
const app = `${native}/Cargo.toml`
const nse = `${native}/nse-openpgp/Cargo.toml`

function defaultFeatures(platform) {
  const settings = name => JSON.parse(readFileSync(`${native}/${name}`, 'utf8'))
  const base = settings('tauri.conf.json')
  const overlay = settings(`tauri.${platform}.conf.json`)
  // Tauri replaces feature arrays when merging a platform configuration.
  return overlay.build?.features ?? base.build?.features ?? []
}

function linkedVersions(manifest, target, features) {
  const tree = execFileSync('cargo', ['tree', '--locked', '--manifest-path', manifest,
    '--target', target, '--edges', 'normal', '--prefix', 'none',
    ...(features.length ? ['--features', features.join(',')] : [])], { encoding: 'utf8' })
  const versions = new Map()
  for (const [, name, version] of tree.matchAll(/^(aws-lc-rs|aws-lc-sys|rustls|ring) v(\S+)/gm)) {
    if (!versions.has(name)) versions.set(name, new Set())
    versions.get(name).add(version)
  }
  return Object.fromEntries([...versions].map(([name, values]) => [name, [...values].sort()]))
}

// FLM-1529: check the effective locked target graphs, including the separate
// extension manifest that is not covered by the app's Cargo feature unification.
test('mobile Dev excludes AWS-LC and opted-in ARM64 candidates use the locked provider', () => {
  const { packages: [extension] } = JSON.parse(execFileSync('cargo', [
    'metadata', '--locked', '--no-deps', '--format-version', '1', '--manifest-path', nse,
  ], { encoding: 'utf8' }))
  const rustlsPin = extension.dependencies.find(({ name }) => name === 'rustls')?.req ?? ''
  // The extension manifest owns the exact pin; both lockfiles must resolve it.
  assert.match(rustlsPin, /^=\d+\.\d+\.\d+$/, 'notification extension must pin rustls exactly')
  const expected = { ring: ['0.17.14'], rustls: [rustlsPin.slice(1)] }
  const ios = defaultFeatures('ios')
  const android = defaultFeatures('android')
  for (const [manifest, target, baseline, candidate] of [
    [app, 'aarch64-apple-ios', ios, 'ios-level3-qualified'],
    [app, 'aarch64-apple-ios-sim', ios, 'ios-level3-qualified'],
    [nse, 'aarch64-apple-ios', [], 'level3-qualified'],
    [app, 'aarch64-linux-android', android, 'android-level3-qualified'],
  ]) {
    const build = `${manifest} (${target})`
    assert.deepEqual(linkedVersions(manifest, target, baseline), expected, `${build} defaults`)
    assert.deepEqual(linkedVersions(manifest, target, [...baseline, candidate]), {
      ...expected, 'aws-lc-rs': ['1.19.0'], 'aws-lc-sys': ['0.47.0'],
    }, `${build} candidate`)
  }
})
