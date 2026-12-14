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

function classify(paths) {
  const result = spawnSync('bash', ['scripts/ci-changed-scopes.sh'], {
    input: paths.join('\n'), encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const output = /^\$\{\{ steps\.([a-z]+)\.outputs\.([a-z]+) \}\}$/.exec(jobs.changes.outputs.js)
  assert.ok(output && jobs.changes.steps.some(step => step.id === output[1]), 'JavaScript scope must come from the classifier step')
  return Object.fromEntries(result.stdout.trim().split('\n').map(line => line.split('=')))[output[2]]
}

function check(needs) {
  const env = Object.fromEntries(Object.entries(gate.env).map(([name, expression]) => {
    const binding = /^\$\{\{ needs\.([a-z]+)\.(result|outputs\.js) \}\}$/.exec(expression)
    assert.ok(binding && join.needs.includes(binding[1]), `Unwired result: ${expression}`)
    return [name, needs[binding[1]]?.[binding[2]] ?? '']
  }))
  const result = spawnSync(gate.shell, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', gate.run], {
    env: { ...process.env, ...env }, encoding: 'utf8',
  })
  assert.ifError(result.error)
  return result
}

// The approved light split requires both peers on the same JavaScript scope and revision.
test('The workflow joins both exact-commit JavaScript peers even when one skips', () => {
  assert.deepEqual(new Set(join.needs), new Set(['changes', 'light', 'app']))
  assert.equal(join.if, 'always()')
  assert.equal(gate.if, undefined, 'The join must evaluate the result on every invocation')
  assert.ok([undefined, false].includes(join['continue-on-error']), 'A rejected result must fail the join job')
  assert.ok([undefined, false].includes(gate['continue-on-error']), 'A rejected result must fail the join step')
  for (const id of ['light', 'app']) {
    const job = jobs[id]
    assert.equal(job.needs, 'changes')
    assert.equal(job.if, "needs.changes.outputs.js == 'true'")
    assert.notEqual(job['continue-on-error'], true)
    const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'))
    assert.equal(checkout.with.ref, '${{ github.sha }}')
  }
})

// The approved light split preserves scope routing and refuses incomplete selected coverage.
test('The branch join admits only complete JavaScript coverage when selected', t => {
  const cases = [
    ['JavaScript', ['apps/fluux/src/App.tsx'], true],
    ['mixed', ['apps/fluux/src/App.tsx', 'apps/fluux/src-tauri/src/lib.rs'], true],
    ['Rust only', ['apps/fluux/src-tauri/src/lib.rs'], false],
    ['docs only', ['docs/BRANCH_PILOT.md'], false],
    ['unknown to the classifier', ['scripts/select-icon-variant.mjs'], true],
    ['empty diff', [], true],
  ]
  for (const [label, paths, required] of cases) {
    const scoped = { result: 'success', 'outputs.js': classify(paths) }
    const peer = { result: required ? 'success' : 'skipped' }
    const needs = { changes: scoped, light: peer, app: peer }
    const green = check(needs)
    assert.equal(green.status, 0, `${label}: ${green.stderr}`)
    if (required) {
      for (const id of ['light', 'app']) {
        for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
          const rejected = check({ ...needs, [id]: result ? { result } : undefined })
          assert.equal(rejected.status, 1, `${label}: ${id} ${result ?? 'missing'}`)
          assert.match(rejected.stderr, /Both JavaScript checks must succeed/)
        }
      }
    }
    t.diagnostic(`${label}: ${required ? 'both successes admitted; either failed, cancelled, skipped or missing peer rejected' : 'both skips admitted'}`)
  }
  for (const changes of [{ result: 'failure', 'outputs.js': 'false' }, { result: 'success' }, undefined]) {
    const rejected = check({ changes })
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /scope was not determined successfully/)
  }
  t.diagnostic('Failed or missing classification rejected')
})
