import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readDiscovery, discoverProjects, selectProjects, executionPlan } from './branch-pilot.mjs'

const selector = fileURLToPath(new URL('./branch-pilot.mjs', import.meta.url))
const recorder = fileURLToPath(new URL('./branch-pilot-record.mjs', import.meta.url))
const discovery = readDiscovery()
const projects = discoverProjects(discovery)
// The real Linux skip is fixture data, not a request to run the macOS GPU-termination journey.
const linuxReportFixture = { skip: process.platform !== 'linux' }

async function isolated(run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fluux-pilot-record-test-'))
  try { await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function record(dir, scope, command) {
  const env = { ...process.env, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') }
  if (command) env.PILOT_RESULT = command.status === 0 ? 'success' : 'failure'
  const result = spawnSync(process.execPath, [recorder, scope], { cwd: dir, encoding: 'utf8', env })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(readFileSync(path.join(dir, scope === 'selection' ? 'pilot-selection-result.json' : 'pilot-result.json'), 'utf8'))
}

test('missing and truncated discovery output retain an incomplete result without reusing the selection record', () => isolated(dir => {
  assert.equal(record(dir, 'selection').outcome, 'incomplete')
  assert.equal(existsSync(path.join(dir, 'pilot-result.json')), false)
  writeFileSync(path.join(dir, 'pilot-selection.json'), '')
  const result = record(dir, 'webkit')
  assert.equal(result.outcome, 'incomplete')
  assert.ok(result.problems.length > 0)
}))

test('a real single-engine selection records the other engine and exact comparison base', () => isolated(dir => {
  const base = spawnSync('git', ['merge-base', 'origin/main', 'HEAD'], { encoding: 'utf8' })
  assert.equal(base.status, 0, base.stderr)
  const cached = path.join(dir, 'discovery.json')
  writeFileSync(cached, JSON.stringify(discovery))
  const result = spawnSync(process.execPath, [selector, '--engine=webkit', `--output=${path.join(dir, 'pilot-selection.json')}`], {
    input: 'e2e/scroll-native-pan.ts\0', encoding: 'utf8', env: { ...process.env, PILOT_BASE: base.stdout.trim(), PILOT_DISCOVERY: cached },
  })
  assert.equal(result.status, 0, result.stderr)
  const actual = record(dir, 'webkit')
  assert.equal(actual.outcome, 'not-applicable')
  assert.deepEqual(actual.projects, [])
  assert.equal(actual.mergeBase, base.stdout.trim())
}))

test('listing actual browser tests is not evidence that any test passed', () => isolated(async dir => {
  const selected = await selectProjects(['e2e/webkit-gpu-termination.ts'], projects)
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  writeFileSync(path.join(dir, 'pilot-tests.json'), JSON.stringify(discovery.listings[0]))
  const actual = record(dir, 'webkit')
  assert.equal(actual.outcome, 'incomplete')
  assert.equal(actual.counts.passed, 0)
}))

test('fatal worker startup is incomplete rather than an assertion failure', () => isolated(async dir => {
  const selected = await selectProjects(['e2e/modal-keyboard.ts'], projects)
  const plan = { status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'chromium') }
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify(plan))
  const inject = path.join(dir, 'worker-startup.mjs')
  writeFileSync(inject, `export default class { onBegin() { process.env.NODE_OPTIONS = ${JSON.stringify(`--require=${path.join(dir, 'missing-worker-preload.cjs')}`)} } }`)
  const config = path.join(dir, 'playwright.config.mjs')
  writeFileSync(config, `export default ${JSON.stringify({
    outputDir: path.join(dir, 'test-results'), testDir: path.resolve('e2e'), testMatch: 'modal-keyboard.ts', workers: 1, retries: 0,
    projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
    reporter: [['json', { outputFile: path.join(dir, 'pilot-modal-keyboard-tests.json') }], [inject]],
  })}`)
  const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', config], { encoding: 'utf8', timeout: 30_000 })
  assert.notEqual(result.status, 0)
  const actual = record(dir, 'chromium', result)
  assert.equal(actual.outcome, 'incomplete')
  assert.equal(actual.counts.failed, 0)
  assert.equal(actual.counts.errors, true)
}))

test('all-skipped coverage requires a successful runner, including report publication', linuxReportFixture, () => isolated(async dir => {
  const selected = await selectProjects(['e2e/webkit-gpu-termination.ts'], projects)
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  const publisher = path.join(dir, 'publisher.mjs')
  writeFileSync(publisher, `export default class { onEnd() { if (process.env.PILOT_TEST_PUBLICATION_FAIL === '1') return { status: 'failed' } } }`)
  const config = path.join(dir, 'playwright.config.mjs')
  writeFileSync(config, `export default ${JSON.stringify({
    outputDir: path.join(dir, 'test-results'), testDir: path.resolve('e2e'), testMatch: 'webkit-gpu-termination.ts', workers: 1, retries: 0,
    projects: [{ name: 'gpu-termination-webkit', use: { browserName: 'webkit' } }],
    reporter: [['json', { outputFile: path.join(dir, 'pilot-tests.json') }], [publisher]],
  })}`)
  for (const publicationFails of [false, true]) {
    const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', config], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, PILOT_TEST_PUBLICATION_FAIL: publicationFails ? '1' : '0' },
    })
    assert.equal(result.status, publicationFails ? 1 : 0, result.stderr)
    const actual = record(dir, 'webkit', result)
    assert.equal(actual.counts.passed, 0)
    assert.ok(actual.counts.skipped > 0)
    assert.equal(actual.outcome, publicationFails ? 'incomplete' : 'all-skipped')
  }
}))

function runReport(dir, report, project) {
  const config = path.join(dir, 'playwright.config.mjs')
  writeFileSync(config, `export default ${JSON.stringify({
    outputDir: path.join(dir, 'test-results'), workers: 1, retries: 0, maxFailures: 1,
    projects: Array.isArray(project) ? project : [project], reporter: [['json', { outputFile: path.join(dir, report) }]],
  })}`)
  return spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', config], { encoding: 'utf8', timeout: 30_000 })
}

function engineFixture(dir, expected) {
  const file = path.join(dir, 'engine.test.mjs')
  writeFileSync(file, `import { test, expect } from ${JSON.stringify(pathToFileURL(path.resolve('node_modules/@playwright/test/index.mjs')).href)}; test('configured engine contract', async ({ browserName }) => { expect(browserName).toBe(${JSON.stringify(expected)}) })`)
  return { name: 'webkit', testDir: dir, testMatch: 'engine.test.mjs', use: { browserName: 'webkit' } }
}

test('browser-launch failures are incomplete but executed assertion failures remain failures', () => isolated(async dir => {
  const selected = await selectProjects(['e2e/modal-keyboard.ts'], projects)
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  const launch = runReport(dir, 'pilot-modal-keyboard-tests.json', {
    name: 'webkit', testDir: path.resolve('e2e'), testMatch: 'modal-keyboard.ts',
    use: { browserName: 'webkit', launchOptions: { executablePath: path.join(dir, 'absent-browser') } },
  })
  assert.equal(launch.status, 1, launch.stderr)
  const missing = record(dir, 'webkit', launch)
  assert.equal(missing.outcome, 'incomplete')
  assert.equal(missing.counts.failed, 0)
  assert.equal(missing.projectOutcomes[0].outcome, 'incomplete')
  const assertion = runReport(dir, 'pilot-modal-keyboard-tests.json', engineFixture(dir, 'chromium'))
  assert.equal(assertion.status, 1, assertion.stderr)
  const failed = record(dir, 'webkit', assertion)
  assert.equal(failed.outcome, 'failed')
  assert.equal(failed.counts.failed, 1)
  assert.equal(failed.projectOutcomes[0].outcome, 'failed')
}))

test('a job pass retains the skipped and executed outcomes of its selected projects', linuxReportFixture, () => isolated(async dir => {
  const selected = await selectProjects(['apps/fluux/src/hooks/useModalViewport.ts', 'e2e/webkit-gpu-termination.ts'], projects)
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  const gpu = runReport(dir, 'pilot-tests.json', {
    name: 'gpu-termination-webkit', testDir: path.resolve('e2e'), testMatch: 'webkit-gpu-termination.ts', use: { browserName: 'webkit' },
  })
  assert.equal(gpu.status, 0, gpu.stderr)
  const keyboard = runReport(dir, 'pilot-modal-keyboard-tests.json', engineFixture(dir, 'webkit'))
  assert.equal(keyboard.status, 0, keyboard.stderr)
  const actual = record(dir, 'webkit', keyboard)
  assert.equal(actual.outcome, 'passed')
  const skipped = actual.projectOutcomes.find(project => project.id === 'gpu-termination-webkit')
  assert.equal(skipped.outcome, 'all-skipped')
  assert.equal(skipped.counts.passed, 0)
  assert.ok(skipped.counts.skipped > 0)
  const executed = actual.projectOutcomes.find(project => project.id === 'modal-keyboard-webkit')
  assert.equal(executed.outcome, 'passed')
  assert.equal(executed.counts.passed, 1)
  assert.equal(executed.counts.skipped, 0)

  const sharedReportSelection = await selectProjects(['e2e/harness-navigate-room.ts', 'e2e/webkit-gpu-termination.ts'], projects)
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(sharedReportSelection, projects, 'webkit') }))
  const shared = runReport(dir, 'pilot-tests.json', [
    { name: 'gpu-termination-webkit', testDir: path.resolve('e2e'), testMatch: 'webkit-gpu-termination.ts', use: { browserName: 'webkit' } },
    { ...engineFixture(dir, 'webkit'), name: 'harness-navigate-room-webkit' },
  ])
  assert.equal(shared.status, 0, shared.stderr)
  const sameReport = record(dir, 'webkit', shared)
  assert.equal(sameReport.outcome, 'passed')
  assert.equal(sameReport.projectOutcomes.find(project => project.id === 'gpu-termination-webkit').outcome, 'all-skipped')
  assert.equal(sameReport.projectOutcomes.find(project => project.id === 'gpu-termination-webkit').counts.passed, 0)
  assert.equal(sameReport.projectOutcomes.find(project => project.id === 'harness-navigate-room-webkit').outcome, 'passed')
  assert.equal(sameReport.projectOutcomes.find(project => project.id === 'harness-navigate-room-webkit').counts.passed, 1)
}))
