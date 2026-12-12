import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPlan } from './test-local.mjs'

// The approved shared policy crate must run its own tests as well as native consumer tests.
test('TLS policy and proxy changes select the independent policy suite and both native providers', () => {
  const policy = 'apps/fluux/src-tauri/tls-trust-policy/Cargo.toml'
  const app = 'apps/fluux/src-tauri/Cargo.toml'
  for (const path of [policy, 'apps/fluux/src-tauri/tls-trust-policy/src/lib.rs', 'apps/fluux/src-tauri/src/xmpp_proxy/trust.rs']) {
    const plan = createPlan([{ path, status: 'M' }])
    const cargo = plan.steps.filter(step => step.command === 'cargo').map(step => step.args)
    assert.ok(cargo.some(args => args.join(' ') === `test --locked --manifest-path ${policy}`))
    assert.ok(cargo.some(args => args.join(' ') === `test --locked --manifest-path ${app}`))
    assert.ok(cargo.some(args => args.join(' ') === `test --locked --manifest-path ${app} --features production-tls`))
    assert.ok(plan.steps.some(step => step.id === 'test:platform'))
    assert.ok(plan.steps.some(step => step.id === 'check:tls-build'))
    if (path.startsWith('apps/fluux/src-tauri/tls-trust-policy/')) {
      assert.ok(cargo.some(args => args.join(' ') === `test --locked --manifest-path ${policy} --features mobile-hybrid`))
      assert.ok(cargo.some(args => args.join(' ') === 'test --locked --manifest-path apps/fluux/src-tauri/nse-openpgp/Cargo.toml --features level3-qualified'))
      assert.ok(plan.steps.some(step => step.args.includes('scripts/mobile-hybrid-config.test.mjs')))
      for (const id of ['full:sdk', 'full:app', 'test:tauri-features', 'test:ios-project', 'test:ios-generated-files']) {
        assert.ok(plan.steps.some(step => step.id === id), `Missing native configuration gate: ${id}`)
      }
    }
  }
})

// FLM-1529: check the owning tests for isolated changes to the foreground,
// app-linked helper, OpenSSL oracle or the provider-graph check itself.
test('mobile hybrid consumers and the oracle select their own checks', () => {
  const native = 'apps/fluux/src-tauri'
  const plan = path => createPlan([{ path, status: 'M' }]).steps
  for (const path of [`${native}/src/xmpp_proxy/minimum.rs`, `${native}/src/ios/notification_previews.rs`]) {
    assert.ok(plan(path).some(step => step.args.includes('mobile-hybrid')))
    assert.ok(plan(path).some(step => step.args.includes('level3-qualified')))
  }
  for (const path of ['scripts/native-tests/linux-gui/cancel/xmpp-fixture.c', `${native}/nse-openpgp/src/xmpp/openssl_fixture.rs`, `${native}/src/ios/notification_previews.rs`]) {
    const fixture = plan(path).find(step => step.requires === 'openssl-xmpp-fixture')
    assert.ok(fixture?.args.includes('openssl_mobile_hybrid_xmpp'))
    assert.ok(fixture.args.includes('--ignored'))
  }
  const graph = 'scripts/mobile-hybrid-config.test.mjs'
  assert.ok(plan(graph).some(step => step.args.includes(graph)))
  assert.ok(plan(graph).every(step => step.command !== 'cargo'))
})

// The routing-policy script already runs the selector test; a changed test must not select itself again.
test('a selector-test edit runs through the policy suite exactly once', () => {
  const path = 'scripts/test-tls-policy-selection.test.mjs'
  const plan = createPlan([{ path, status: 'M' }])
  assert.equal(plan.steps.filter(step => step.id === 'test:local:policy').length, 1)
  assert.equal(plan.steps.filter(step => step.command === 'node' && step.args.includes(path)).length, 0)
})

// FLM-1001's approved plan: the app and the independently built iOS extension must
// resolve one policy crate, so neither can keep a private level list.
test('the app and the notification extension depend on the same policy crate', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve, dirname } = await import('node:path')
  const root = 'apps/fluux/src-tauri'
  const crate = resolve(root, 'tls-trust-policy')
  for (const manifest of [`${root}/Cargo.toml`, `${root}/nse-openpgp/Cargo.toml`]) {
    const line = readFileSync(manifest, 'utf8').split('\n').find(row => row.startsWith('tls-trust-policy ='))
    assert.ok(line, `${manifest} must depend on tls-trust-policy`)
    assert.equal(resolve(dirname(manifest), line.match(/path = "([^"]+)"/)[1]), crate)
    const lock = readFileSync(manifest.replace('Cargo.toml', 'Cargo.lock'), 'utf8')
    assert.match(lock, /name = "tls-trust-policy"\nversion = "[^"]+"\n(?!source)/)
  }
})
