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
      for (const id of ['full:sdk', 'full:app', 'test:tauri-features', 'test:ios-project', 'test:ios-generated-files']) {
        assert.ok(plan.steps.some(step => step.id === id), `Missing native configuration gate: ${id}`)
      }
    }
  }
})

// The routing-policy script already runs the selector test; a changed test must not select itself again.
test('a selector-test edit runs through the policy suite exactly once', () => {
  const path = 'scripts/test-tls-policy-selection.test.mjs'
  const plan = createPlan([{ path, status: 'M' }])
  assert.equal(plan.steps.filter(step => step.id === 'test:local:policy').length, 1)
  assert.equal(plan.steps.filter(step => step.command === 'node' && step.args.includes(path)).length, 0)
})
