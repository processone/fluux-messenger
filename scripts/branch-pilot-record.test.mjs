import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const selector = fileURLToPath(new URL('./branch-pilot.mjs', import.meta.url))
const recorder = fileURLToPath(new URL('./branch-pilot-record.mjs', import.meta.url))

function isolated(run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fluux-pilot-record-test-'))
  try { run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function record(dir, scope) {
  const result = spawnSync(process.execPath, [recorder, scope], { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(readFileSync(path.join(dir, 'pilot-result.json'), 'utf8'))
}

test('missing and truncated discovery output retain an incomplete result', () => isolated(dir => {
  assert.equal(record(dir, 'selection').outcome, 'incomplete')
  writeFileSync(path.join(dir, 'pilot-selection.json'), '')
  const result = record(dir, 'webkit')
  assert.equal(result.outcome, 'incomplete')
  assert.ok(result.problems.length > 0)
}))

test('a real single-engine selection records the other engine and exact comparison base', () => isolated(dir => {
  const base = spawnSync('git', ['merge-base', 'origin/main', 'HEAD'], { encoding: 'utf8' })
  assert.equal(base.status, 0, base.stderr)
  const result = spawnSync(process.execPath, [selector, '--engine=webkit', `--output=${path.join(dir, 'pilot-selection.json')}`], {
    input: 'e2e/scroll-native-pan.ts\0', encoding: 'utf8', env: { ...process.env, PILOT_BASE: base.stdout.trim() },
  })
  assert.equal(result.status, 0, result.stderr)
  const actual = record(dir, 'webkit')
  assert.equal(actual.outcome, 'not-applicable')
  assert.deepEqual(actual.projects, [])
  assert.equal(actual.mergeBase, base.stdout.trim())
}))

test('listing actual browser tests is not evidence that any test passed', () => isolated(dir => {
  const selection = spawnSync(process.execPath, [selector, '--engine=webkit', `--output=${path.join(dir, 'pilot-selection.json')}`], {
    input: 'e2e/webkit-gpu-termination.ts\0', encoding: 'utf8',
  })
  assert.equal(selection.status, 0, selection.stderr)
  const listed = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config=e2e/playwright.e2e.config.ts', '--project=gpu-termination-webkit', '--list', '--reporter=json'], {
    env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(dir, 'pilot-tests.json') }, encoding: 'utf8',
  })
  assert.equal(listed.status, 0, listed.stderr)
  const actual = record(dir, 'webkit')
  assert.equal(actual.outcome, 'incomplete')
  assert.equal(actual.counts.passed, 0)
}))
