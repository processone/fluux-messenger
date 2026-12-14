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

function baselineProviders() {
  const { packages: [extension] } = JSON.parse(execFileSync('cargo', [
    'metadata', '--locked', '--no-deps', '--format-version', '1', '--manifest-path', nse,
  ], { encoding: 'utf8' }))
  const rustlsPin = extension.dependencies.find(({ name }) => name === 'rustls')?.req ?? ''
  // The extension manifest owns the exact pin; both lockfiles must resolve it.
  assert.match(rustlsPin, /^=\d+\.\d+\.\d+$/, 'notification extension must pin rustls exactly')
  return { ring: ['0.17.14'], rustls: [rustlsPin.slice(1)] }
}

function lockedAwsLcProviders() {
  const lock = readFileSync(`${native}/Cargo.lock`, 'utf8')
  // One reference for both manifests lets lock maintenance update the pair
  // without allowing the standalone extension to resolve a different version.
  return Object.fromEntries(['aws-lc-rs', 'aws-lc-sys'].map(name => {
    const entry = new RegExp(`^\\[\\[package\\]\\]\\r?\\nname = "${name}"\\r?\\nversion = "([^"]+)"$`, 'gm')
    const versions = [...lock.matchAll(entry)].map(([, version]) => version)
    assert.equal(versions.length, 1, `app lockfile must contain exactly one ${name}`)
    return [name, versions]
  }))
}

const ios = defaultFeatures('ios')
const android = defaultFeatures('android')
const mobileBuilds = [
  [app, 'aarch64-apple-ios', ios, 'ios-level3-qualified'],
  [app, 'aarch64-apple-ios-sim', ios, 'ios-level3-qualified'],
  [nse, 'aarch64-apple-ios', [], 'level3-qualified'],
  [app, 'aarch64-linux-android', android, 'android-level3-qualified'],
]

// Contract: docs/MOBILE_HYBRID_QUALIFICATION.md#locked-build-checks.
test('default mobile graphs contain only ring and the pinned rustls', () => {
  const expected = baselineProviders()
  for (const [manifest, target, baseline] of mobileBuilds) {
    assert.deepEqual(linkedVersions(manifest, target, baseline), expected, `${manifest} (${target}) defaults`)
  }
})

test('qualified mobile graphs agree on the locked providers', () => {
  const expected = { ...baselineProviders(), ...lockedAwsLcProviders() }
  for (const [manifest, target, baseline, candidate] of mobileBuilds) {
    assert.deepEqual(linkedVersions(manifest, target, [...baseline, candidate]), expected, `${manifest} (${target}) candidate`)
  }
})
