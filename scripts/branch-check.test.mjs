import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const YAML = createRequire(require.resolve('patch-package/package.json'))('yaml')
const { jobs } = YAML.parse(readFileSync('.github/workflows/branch-check.yml', 'utf8'))
const join = jobs['javascript-result']
const [gate] = join.steps
// The flags of the classifier's one active invocation in a workflow's changes job.
// Comment lines are skipped, so a commented-out command cannot pass for the real one.
function classifierFlags(file) {
  const steps = YAML.parse(readFileSync(file, 'utf8')).jobs.changes.steps.filter(step => step.id === 'classify')
  assert.equal(steps.length, 1, `${file}: one classify step`)
  const invocations = steps[0].run.split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => /^scripts\/ci-changed-scopes\.sh((?: --[a-z-]+)*) </.exec(line))
    .filter(Boolean)
  assert.equal(invocations.length, 1, `${file}: one active classifier invocation`)
  return invocations[0][1].trim().split(' ').filter(Boolean)
}

// The flags the branch check and the batch full suite pass; these cases route paths the way each one does.
const branchFlags = classifierFlags('.github/workflows/branch-check.yml')
const batchFlags = classifierFlags('.github/workflows/ci.yml')

test('The branch check classifies with the branch-check mode', () => {
  assert.deepEqual(branchFlags, ['--branch-check'], 'the changes job must pass --branch-check to the classifier')
})

test('The batch full suite classifies without the branch-check mode', () => {
  assert.deepEqual(batchFlags, [], 'ci.yml must keep the fail-safe for batch pull requests')
})

function classify(paths) {
  const result = spawnSync('bash', ['scripts/ci-changed-scopes.sh', ...branchFlags], {
    input: paths.join('\n'), encoding: 'utf8',
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  const emitted = Object.fromEntries(result.stdout.trim().split('\n').map(line => line.split('=')))
  return Object.fromEntries(Object.entries(jobs.changes.outputs).map(([name, expression]) => {
    const binding = /^\$\{\{ steps\.classify\.outputs\.([a-z_]+) \}\}$/.exec(expression)
    assert.ok(binding && jobs.changes.steps.some(step => step.id === 'classify'), `Unwired scope: ${expression}`)
    return [name, emitted[binding[1]]]
  }))
}

function selected(condition, outputs) {
  if (condition === undefined) return true
  // Fail on unfamiliar syntax instead of treating a workflow guard as optional.
  return condition.split(' || ').map(term => {
    const binding = /^needs\.changes\.outputs\.([a-z_]+) == 'true'$/.exec(term)
    assert.ok(binding && Object.hasOwn(outputs, binding[1]), `Unwired guard: ${term}`)
    return outputs[binding[1]] === 'true'
  }).includes(true)
}

function check(needs) {
  const env = Object.fromEntries(Object.entries(gate.env).map(([name, expression]) => {
    const binding = /^\$\{\{ needs\.([a-z]+)\.(result|outputs\.([a-z_]+)) \}\}$/.exec(expression)
    assert.ok(binding && join.needs.includes(binding[1]), `Unwired result: ${expression}`)
    const dependency = needs[binding[1]]
    return [name, (binding[3] ? dependency?.outputs?.[binding[3]] : dependency?.result) ?? '']
  }))
  const result = spawnSync(gate.shell, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', gate.run], {
    env: { ...process.env, ...env }, encoding: 'utf8',
  })
  assert.ifError(result.error)
  return result
}

test('The workflow joins both peers at the exact candidate commit even when one skips', () => {
  assert.deepEqual(new Set(join.needs), new Set(['changes', 'light', 'app']))
  assert.equal(join.if, 'always()')
  assert.equal(gate.if, undefined, 'The join must evaluate the result on every invocation')
  assert.ok([undefined, false].includes(join['continue-on-error']), 'A rejected result must fail the join job')
  assert.ok([undefined, false].includes(gate['continue-on-error']), 'A rejected result must fail the join step')
  for (const id of ['light', 'app']) {
    const job = jobs[id]
    assert.equal(job.needs, 'changes')
    assert.notEqual(job['continue-on-error'], true)
    const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'))
    assert.equal(checkout.with.ref, '${{ github.sha }}')
  }
})

test('Branch paths route app tests and updater contracts independently, and require selected jobs', t => {
  const message = 'apps/fluux/src/components/conversation/MessageBubble.tsx'
  const native = 'apps/fluux/src-tauri/src/ios/notification_previews.rs'
  const updater = 'apps/fluux/src-tauri/src/update_channels.rs'
  const cases = [
    ['ordinary app', [message], true, false],
    ['changelog entry only', ['apps/fluux/src/data/changelog.ts'], true, false],
    ['ordinary SDK', ['packages/fluux-sdk/src/core/XMPPClient.ts'], true, false],
    ['ordinary mixed', [message, native], true, false],
    ['ordinary Rust', [native], false, false],
    ['docs only', ['docs/BRANCH_PILOT.md'], false, false],
    ['iPhone test scripts only', ['scripts/ios-privacy-cover.test.mjs', 'scripts/native-tests/PrivacyCoverTests.swift', 'scripts/apns-test.mjs'], false, false],
    ['iPhone test script with native updater', ['scripts/ios-privacy-cover.test.mjs', updater], false, true],
    ['iPhone test script in a subfolder', ['scripts/native-tests/ios-share/Sender.swift'], true, true],
    ['native updater only', [updater], false, true],
    ['release TLS fixture', ['apps/fluux/src-tauri/nse-openpgp/tests/fixtures/ca.pem'], false, true],
    ['native updater mixed with app', [message, updater], true, true],
    ['release identity', ['apps/fluux/desktop-release.json'], true, true],
    ['workflow', ['.github/workflows/branch-check.yml'], true, true],
    ['shared dependency lock', ['package-lock.json'], true, true],
    ['unknown to the classifier', ['services/gateway/main.go'], true, true],
    ['empty diff', [], true, true],
  ]
  for (const [label, paths, js, updates] of cases) {
    const outputs = classify(paths)
    assert.equal(selected(jobs.light.if, outputs), js, label)
    assert.equal(selected(jobs.app.if, outputs), js || updates, label)
    const commands = (js || updates ? jobs.app.steps : [])
      .filter(step => step.run?.startsWith('npm run test:') && selected(step.if, outputs))
      .map(step => {
        assert.ok([undefined, false].includes(step['continue-on-error']), label)
        return step.run
      })
    assert.deepEqual(commands, [
      ...(updates ? ['npm run test:desktop-updates'] : []),
      ...(js ? ['npm run test:run --workspace=@xmpp/fluux'] : []),
    ], label)

    const needs = {
      changes: { result: 'success', outputs },
      light: { result: js ? 'success' : 'skipped' },
      app: { result: js || updates ? 'success' : 'skipped' },
    }
    const green = check(needs)
    assert.equal(green.status, 0, `${label}: ${green.stderr}`)
    const required = [...(js ? ['light'] : []), ...(js || updates ? ['app'] : [])]
    for (const id of required) {
      for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
        const rejected = check({ ...needs, [id]: result ? { result } : undefined })
        assert.equal(rejected.status, 1, `${label}: ${id} ${result ?? 'missing'}`)
        assert.match(rejected.stderr, js ? /Both JavaScript checks must succeed/ : /Desktop update contracts must succeed/)
      }
    }
    t.diagnostic(`${label}: ${commands.join('; ') || 'no app or updater commands'}; ${required.join(' and ') || 'neither peer'} required`)
  }
})

test('The branch join rejects failed, malformed or missing classification', () => {
  for (const changes of [
    { result: 'failure', outputs: { js: 'false', desktop_updates: 'false' } },
    { result: 'success', outputs: { js: 'false' } },
    { result: 'success', outputs: { js: 'false', desktop_updates: 'FALSE' } },
    { result: 'success', outputs: { desktop_updates: 'false' } },
    undefined,
  ]) {
    const rejected = check({ changes })
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /scope was not determined successfully/)
  }
})
