import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readDiscovery, discoverProjects, executionPlan, runBrowserGroup, runBrowserGroups } from './branch-pilot.mjs'

const selector = fileURLToPath(new URL('./branch-pilot.mjs', import.meta.url))
const recorder = fileURLToPath(new URL('./branch-pilot-record.mjs', import.meta.url))
const discovery = readDiscovery()
const inventory = JSON.parse(readFileSync(new URL('./fixtures/branch-pilot-projects.json', import.meta.url), 'utf8'))
const projects = discoverProjects(inventory)

async function isolated(run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fluux-pilot-record-test-'))
  try { await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function record(dir, scope, command) {
  const env = { ...process.env, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') }
  delete env.PILOT_EXPECTED_HEAD
  delete env.PILOT_CHECKOUT_HEAD
  delete env.PILOT_SCOPE_FILE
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

// Detached runs must retain attribution before either checkout or plan download succeeds.
test('all detached scopes retain expected identity without inventing a verified checkout', () => isolated(dir => {
  for (const scope of ['selection', 'omemo', 'chromium', 'webkit']) {
    const env = { ...process.env, GITHUB_SHA: inventory.source, PILOT_EXPECTED_HEAD: discovery.head, PILOT_CHECKOUT_HEAD: '', GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') }
    delete env.PILOT_SCOPE_FILE
    function invoke() {
      const command = spawnSync(process.execPath, [recorder, scope], { cwd: dir, encoding: 'utf8', env })
      assert.equal(command.status, 0, command.stderr)
      return JSON.parse(command.stdout)
    }
    const missing = invoke()
    assert.equal(missing.version, discovery.head)
    assert.equal(missing.checkoutVersion, null)
    assert.equal(missing.outcome, 'incomplete')
    const file = scope === 'selection' || scope === 'omemo' ? 'pilot-scope.json' : 'pilot-selection.json'
    writeFileSync(path.join(dir, file), JSON.stringify({ status: 'complete', head: inventory.source, projects: [] }))
    env.PILOT_CHECKOUT_HEAD = discovery.head
    const mismatched = invoke()
    assert.equal(mismatched.version, discovery.head)
    assert.equal(mismatched.checkoutVersion, discovery.head)
    assert.equal(mismatched.outcome, 'incomplete')
    rmSync(path.join(dir, file))
  }
}))

test('a captured single-engine selection records the other engine and exact comparison base', () => isolated(dir => {
  const base = spawnSync('git', ['merge-base', 'origin/main', 'HEAD'], { encoding: 'utf8' })
  assert.equal(base.status, 0, base.stderr)
  const cached = path.join(dir, 'discovery.json')
  const singleEngine = inventory.projects.filter(project => project.id === 'scroll-native-pan-chromium')
  assert.equal(singleEngine.length, 1)
  writeFileSync(cached, JSON.stringify({ head: discovery.head, projects: singleEngine }))
  const result = spawnSync(process.execPath, [selector, '--engine=webkit', `--output=${path.join(dir, 'pilot-selection.json')}`], {
    input: singleEngine[0].roots[0] + '\0', encoding: 'utf8', env: { ...process.env, PILOT_BASE: base.stdout.trim(), PILOT_DISCOVERY: cached },
  })
  assert.equal(result.status, 0, result.stderr)
  const actual = record(dir, 'webkit')
  assert.equal(actual.outcome, 'not-applicable')
  assert.deepEqual(actual.projects, [])
  assert.equal(actual.mergeBase, base.stdout.trim())
}))

// Exact-base evaluation must not credit a writable plan against different protected upstream inputs.
test('downstream browser coverage requires the protected comparison base and retains its file list', () => isolated(dir => {
  const base = spawnSync('git', ['merge-base', 'origin/main', 'HEAD'], { encoding: 'utf8' })
  assert.equal(base.status, 0, base.stderr)
  const changed = spawnSync('git', ['diff', '--name-only', '-z', base.stdout.trim(), 'HEAD'], { encoding: 'utf8' })
  assert.equal(changed.status, 0, changed.stderr)
  const scopeFile = path.join(dir, 'upstream.json')
  const classified = spawnSync(process.execPath, [selector, '--classify', '--output=' + scopeFile], { input: changed.stdout, encoding: 'utf8', env: { ...process.env, PILOT_BASE: base.stdout.trim() } })
  assert.equal(classified.status, 0, classified.stderr)
  const upstream = JSON.parse(readFileSync(scopeFile, 'utf8'))
  const plan = { status: 'complete', head: upstream.head, mergeBase: upstream.mergeBase, files: [], ...executionPlan(['modal-keyboard-webkit'], projects, 'webkit') }
  const passed = runReport(dir, 'pilot-modal-keyboard-tests.json', engineFixture(dir, 'webkit'))
  assert.equal(passed.status, 0, passed.stderr)
  const env = { ...process.env, PILOT_SCOPE_FILE: scopeFile, PILOT_RESULT: 'success', PILOT_EXPECTED_HEAD: upstream.head, PILOT_CHECKOUT_HEAD: upstream.head, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') }
  function invoke() {
    writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify(plan))
    const result = spawnSync(process.execPath, [recorder, 'webkit'], { cwd: dir, encoding: 'utf8', env })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const matched = invoke()
  assert.equal(matched.outcome, 'passed')
  assert.deepEqual(matched.files, upstream.files)
  assert.equal(matched.mergeBase, base.stdout.trim())
  plan.mergeBase = upstream.mergeBase === upstream.head ? inventory.source : upstream.head
  assert.notEqual(plan.mergeBase, upstream.mergeBase)
  const mismatch = invoke()
  assert.equal(mismatch.outcome, 'incomplete')
  assert.ok(mismatch.projectOutcomes.every(project => project.outcome === 'incomplete'))
  assert.equal(mismatch.mergeBase, upstream.mergeBase)
  assert.deepEqual(mismatch.files, upstream.files)
  rmSync(scopeFile)
  const missing = invoke()
  assert.equal(missing.outcome, 'incomplete')
  assert.equal(missing.mergeBase, null)
  assert.deepEqual(missing.files, [])
}))

test('listing actual browser tests is not evidence that any test passed', () => isolated(async dir => {
  const selected = ['gpu-termination-webkit']
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  writeFileSync(path.join(dir, 'pilot-tests.json'), JSON.stringify(discovery.listings[0]))
  const actual = record(dir, 'webkit')
  assert.equal(actual.outcome, 'incomplete')
  assert.equal(actual.counts.passed, 0)
}))

test('fatal worker startup is incomplete rather than an assertion failure', () => isolated(async dir => {
  const selected = ['modal-keyboard-chromium', 'modal-keyboard-webkit']
  const plan = { status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'chromium') }
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify(plan))
  engineFixture(dir, 'chromium')
  const inject = path.join(dir, 'worker-startup.mjs')
  writeFileSync(inject, `export default class { onBegin() { process.env.NODE_OPTIONS = ${JSON.stringify(`--require=${path.join(dir, 'missing-worker-preload.cjs')}`)} } }`)
  const config = path.join(dir, 'playwright.config.mjs')
  writeFileSync(config, `export default ${JSON.stringify({
    outputDir: path.join(dir, 'test-results'), testDir: dir, testMatch: 'engine.test.mjs', workers: 1, retries: 0,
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

test('all-skipped coverage requires a successful runner, including report publication', () => isolated(async dir => {
  const selected = ['gpu-termination-webkit']
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  skippedFixture(dir)
  const publisher = path.join(dir, 'publisher.mjs')
  writeFileSync(publisher, `export default class { onEnd() { if (process.env.PILOT_TEST_PUBLICATION_FAIL === '1') return { status: 'failed' } } }`)
  const config = path.join(dir, 'playwright.config.mjs')
  writeFileSync(config, `export default ${JSON.stringify({
    outputDir: path.join(dir, 'test-results'), testDir: dir, testMatch: 'skipped.test.mjs', workers: 1, retries: 0,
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

function runReport(dir, report, project, limits) {
  const config = path.join(dir, 'playwright.config.mjs')
  writeFileSync(config, `export default ${JSON.stringify({
    // Attribution fixtures must finish passing peers after a sibling assertion fails.
    outputDir: path.join(dir, 'test-results'), workers: 1, retries: 0, maxFailures: 0,
    projects: Array.isArray(project) ? project : [project], reporter: [['json', { outputFile: path.join(dir, report) }]],
  })}`)
  const selected = Array.isArray(project) ? project : [project]
  return runBrowserGroup({ config, projects: selected.map(project => project.name), report: path.join(dir, report), html: path.join(dir, 'html') }, { stdio: 'pipe', timeout: 30_000, env: { ...process.env, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') }, ...limits })
}

function engineFixture(dir, expected) {
  const file = path.join(dir, 'engine.test.mjs')
  writeFileSync(file, `import { test, expect } from ${JSON.stringify(pathToFileURL(path.resolve('node_modules/@playwright/test/index.mjs')).href)}; test('configured engine contract', async ({ browserName }) => { expect(browserName).toBe(${JSON.stringify(expected)}) })`)
  return { name: 'webkit', testDir: dir, testMatch: 'engine.test.mjs', use: { browserName: 'webkit' } }
}

function pageFixture(dir) {
  writeFileSync(path.join(dir, 'page.test.mjs'), `import { test, expect } from ${JSON.stringify(pathToFileURL(path.resolve('node_modules/@playwright/test/index.mjs')).href)}; test('browser fixture', async ({ page }) => { expect(page.isClosed()).toBe(false) })`)
  return { name: 'webkit', testDir: dir, testMatch: 'page.test.mjs' }
}

function skippedFixture(dir) {
  writeFileSync(path.join(dir, 'skipped.test.mjs'), `import { test } from ${JSON.stringify(pathToFileURL(path.resolve('node_modules/@playwright/test/index.mjs')).href)}; test.skip('platform-inapplicable case', () => {})`)
  return { name: 'gpu-termination-webkit', testDir: dir, testMatch: 'skipped.test.mjs', use: { browserName: 'webkit' } }
}

test('browser-launch failures are incomplete but executed assertion failures remain failures', () => isolated(async dir => {
  const selected = ['modal-keyboard-chromium', 'modal-keyboard-webkit']
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  const launch = runReport(dir, 'pilot-modal-keyboard-tests.json', {
    ...pageFixture(dir),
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

test('per-project reports preserve executed, failed and skipped coverage', () => isolated(async dir => {
  const selected = ['gpu-termination-webkit', 'modal-keyboard-webkit']
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  const gpu = runReport(dir, 'pilot-tests.json', skippedFixture(dir))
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

  const sharedReportSelection = ['harness-navigate-room-webkit', 'gpu-termination-webkit']
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(sharedReportSelection, projects, 'webkit') }))
  const shared = runReport(dir, 'pilot-tests.json', [
    skippedFixture(dir),
    { ...engineFixture(dir, 'webkit'), name: 'harness-navigate-room-webkit' },
  ])
  assert.equal(shared.status, 0, shared.stderr)
  const sameReport = record(dir, 'webkit', shared)
  assert.equal(sameReport.outcome, 'passed')
  assert.equal(sameReport.projectOutcomes.find(project => project.id === 'gpu-termination-webkit').outcome, 'all-skipped')
  assert.equal(sameReport.projectOutcomes.find(project => project.id === 'gpu-termination-webkit').counts.passed, 0)
  assert.equal(sameReport.projectOutcomes.find(project => project.id === 'harness-navigate-room-webkit').outcome, 'passed')
  assert.equal(sameReport.projectOutcomes.find(project => project.id === 'harness-navigate-room-webkit').counts.passed, 1)
  const failed = runReport(dir, 'pilot-tests.json', [
    skippedFixture(dir),
    { ...engineFixture(dir, 'chromium'), name: 'harness-navigate-room-webkit' },
  ])
  assert.equal(failed.status, 1, failed.stderr)
  const incomplete = record(dir, 'webkit', failed)
  assert.equal(incomplete.outcome, 'failed')
  assert.equal(incomplete.projectOutcomes.find(project => project.id === 'gpu-termination-webkit').outcome, 'incomplete')
  assert.equal(incomplete.projectOutcomes.find(project => project.id === 'gpu-termination-webkit').counts.passed, 0)
}))

test('each invocation retains its completed project results when its sibling fails', () => isolated(async dir => {
  const selected = ['harness-navigate-room-webkit', 'modal-keyboard-webkit']
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(selected, projects, 'webkit') }))
  for (const failing of ['invariant', 'keyboard']) {
    const invariant = runReport(dir, 'pilot-tests.json', { ...engineFixture(dir, failing === 'invariant' ? 'chromium' : 'webkit'), name: 'harness-navigate-room-webkit' })
    assert.equal(invariant.status, failing === 'invariant' ? 1 : 0, invariant.stderr)
    const keyboard = runReport(dir, 'pilot-modal-keyboard-tests.json', engineFixture(dir, failing === 'keyboard' ? 'chromium' : 'webkit'))
    assert.equal(keyboard.status, failing === 'keyboard' ? 1 : 0, keyboard.stderr)
    const actual = record(dir, 'webkit', failing === 'invariant' ? invariant : keyboard)
    assert.equal(actual.outcome, 'failed')
    const first = actual.projectOutcomes.find(project => project.id === 'harness-navigate-room-webkit')
    const second = actual.projectOutcomes.find(project => project.id === 'modal-keyboard-webkit')
    assert.equal(first.outcome, failing === 'invariant' ? 'failed' : 'passed')
    assert.equal(second.outcome, failing === 'keyboard' ? 'failed' : 'passed')
    assert.equal(first.completion.exitCode, invariant.status)
    assert.equal(second.completion.exitCode, keyboard.status)
  }
  const pair = [...projects.values()].filter(project => project.config === 'e2e/playwright.e2e.config.ts' && project.engine === 'webkit' && project.roots.length).slice(0, 2)
  assert.equal(pair.length, 2)
  const sameInvocation = pair.map(project => project.id)
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(sameInvocation, projects, 'webkit') }))
  const failingDir = path.join(dir, 'failing')
  const passingDir = path.join(dir, 'passing')
  mkdirSync(failingDir)
  mkdirSync(passingDir)
  const combined = runReport(dir, 'pilot-tests.json', [
    { ...engineFixture(failingDir, 'chromium'), name: pair[0].name },
    { ...engineFixture(passingDir, 'webkit'), name: pair[1].name },
  ])
  assert.equal(combined.status, 1, combined.stderr)
  const actual = record(dir, 'webkit', combined)
  assert.equal(actual.outcome, 'failed')
  assert.equal(actual.projectOutcomes.find(project => project.id === pair[0].id).outcome, 'failed')
  assert.equal(actual.projectOutcomes.find(project => project.id === pair[1].id).outcome, 'passed')
  const incomplete = JSON.parse(readFileSync(path.join(dir, 'pilot-selection.json'), 'utf8'))
  incomplete.status = 'incomplete'
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify(incomplete))
  const uncredited = record(dir, 'webkit', combined)
  assert.equal(uncredited.outcome, 'incomplete')
  assert.ok(uncredited.projectOutcomes.every(project => project.outcome === 'incomplete'))
}))

test('a rerun clears every selected group before setup or an earlier spawn can fail', () => isolated(async dir => {
  const options = { stdio: 'pipe', timeout: 30_000, env: { ...process.env, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') } }
  const plan = ids => ({ status: 'complete', head: discovery.head, ...executionPlan(ids, projects, 'webkit') })
  const keyboardPlan = plan(['modal-keyboard-webkit'])
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify(keyboardPlan))
  const passed = runReport(dir, 'pilot-modal-keyboard-tests.json', engineFixture(dir, 'webkit'))
  assert.equal(passed.status, 0, passed.stderr)
  assert.equal(record(dir, 'webkit', passed).projectOutcomes[0].outcome, 'passed')
  const bin = path.join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nexit 1\n')
  chmodSync(path.join(bin, 'npm'), 0o755)
  const localGroups = value => value.runs.map(group => ({ ...group, report: path.join(dir, group.report), html: path.join(dir, 'html') }))
  const setup = runBrowserGroups(localGroups(keyboardPlan), { ...options, env: { ...options.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } })
  assert.equal(setup, 1)
  assert.equal(existsSync(path.join(dir, 'pilot-modal-keyboard-tests.json')), false)
  const incomplete = record(dir, 'webkit')
  assert.equal(incomplete.outcome, 'incomplete')
  assert.equal(incomplete.projectOutcomes[0].outcome, 'incomplete')
  assert.equal(incomplete.projectOutcomes[0].completion, null)

  const both = plan(['harness-navigate-room-webkit', 'modal-keyboard-webkit'])
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify(both))
  for (const group of both.runs) {
    const seeded = runReport(dir, group.report, { ...engineFixture(dir, 'webkit'), name: group.projects[0] })
    assert.equal(seeded.status, 0, seeded.stderr)
  }
  assert.ok(record(dir, 'webkit', passed).projectOutcomes.every(project => project.outcome === 'passed'))
  const executable = process.execPath
  // A missing executable exercises the OS failure without starting either application server.
  try {
    Object.defineProperty(process, 'execPath', { value: path.join(dir, 'absent-node') })
    assert.throws(() => runBrowserGroups(localGroups(both), options), { code: 'ENOENT' })
  } finally { Object.defineProperty(process, 'execPath', { value: executable }) }
  const unstarted = record(dir, 'webkit')
  assert.equal(unstarted.outcome, 'incomplete')
  assert.ok(unstarted.projectOutcomes.every(project => project.outcome === 'incomplete'))
  assert.equal(unstarted.projectOutcomes.find(project => project.id === 'modal-keyboard-webkit').completion, null)
}))

// The pilot splits WebKit over two jobs to fit its feedback budget (docs/BRANCH_PILOT.md).
test('shards run the selection once between them and claim no coverage for tests held by the other', () => isolated(dir => {
  const names = ['harness-navigate-room-webkit', 'gpu-termination-webkit']
  const fixtures = names.map(name => ({ ...engineFixture(dir, 'webkit'), name }))
  const select = ids => writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan(ids, projects, 'webkit') }))
  select(names)
  const ran = ['1/2', '2/2'].map(shard => {
    const command = runReport(dir, 'pilot-tests.json', fixtures, { shard })
    assert.equal(command.status, 0, command.stderr)
    const actual = record(dir, 'webkit', command)
    assert.equal(actual.shard, shard)
    assert.equal(actual.outcome, 'passed')
    assert.equal(actual.counts.passed, 1)
    assert.deepEqual(actual.projectOutcomes.map(project => project.outcome).sort(), ['other-shard', 'passed'])
    return actual.projectOutcomes.find(project => project.outcome === 'passed').id
  })
  assert.deepEqual(ran.sort(), [...names].sort())
  select([names[0]])
  const spare = runReport(dir, 'pilot-tests.json', fixtures[0], { shard: '2/2' })
  assert.equal(spare.status, 0, spare.stderr)
  const none = record(dir, 'webkit', spare)
  assert.equal(none.outcome, 'not-applicable')
  assert.equal(none.projectOutcomes[0].outcome, 'other-shard')
}))

// Browser feedback must arrive within the budget, keeping what already ran (docs/BRANCH_PILOT.md).
test('the feedback deadline stops a run, keeps its executed tests and never records a pass', () => isolated(dir => {
  const name = 'harness-navigate-room-webkit'
  writeFileSync(path.join(dir, 'pilot-selection.json'), JSON.stringify({ status: 'complete', head: discovery.head, ...executionPlan([name], projects, 'webkit') }))
  writeFileSync(path.join(dir, 'slow.test.mjs'), `import { test } from ${JSON.stringify(pathToFileURL(path.resolve('node_modules/@playwright/test/index.mjs')).href)}; test('finishes in time', () => {}); test('outlasts the deadline', () => new Promise(resolve => setTimeout(resolve, 60_000)))`)
  const fixture = { name, testDir: dir, testMatch: 'slow.test.mjs', use: { browserName: 'webkit' } }
  const stopped = runReport(dir, 'pilot-tests.json', fixture, { deadline: Date.now() + 8_000 })
  assert.equal(stopped.status, 1, stopped.stderr)
  const partial = record(dir, 'webkit', stopped)
  assert.equal(partial.counts.passed, 1)
  assert.equal(partial.outcome, 'incomplete')
  assert.equal(partial.projectOutcomes[0].outcome, 'incomplete')
  assert.equal(partial.projectOutcomes[0].completion.deadlineReached, true)
  assert.ok(partial.problems.includes('Browser tests stopped at the feedback deadline'))
}))

// The workflow hands the runner the light run's start; past the budget no browser may start.
test('the runner command starts no browser once the light run is older than the browser job backstop', () => isolated(dir => {
  const planFile = path.join(dir, 'plan.json')
  const plan = { status: 'complete', head: discovery.head, ...executionPlan(['harness-navigate-room-webkit'], projects, 'webkit') }
  plan.runs[0].report = path.join(dir, 'pilot-tests.json')
  writeFileSync(planFile, JSON.stringify(plan))
  const started = new Date(Date.now() - 14 * 60_000).toISOString()
  const command = spawnSync(process.execPath, [selector, '--run', `--plan=${planFile}`, '--shard=1/2', `--light-started=${started}`], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(command.status, 1, command.stderr)
  assert.equal(existsSync(plan.runs[0].report), false)
  const completion = JSON.parse(readFileSync(`${plan.runs[0].report}.completion.json`, 'utf8'))
  assert.equal(completion.deadlineReached, true)
  assert.equal(completion.shard, '1/2')
  assert.equal(completion.exitCode, null)
}))
