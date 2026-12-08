import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

function readJson(file) {
  try {
    return { value: JSON.parse(readFileSync(file, 'utf8')) }
  } catch (error) {
    return { error: `${file}: ${error.message}` }
  }
}

export function testCounts(report, scope, projectName) {
  if (!report) return null
  if (scope === 'omemo') {
    if (!Number.isInteger(report.numPassedTests) || !Number.isInteger(report.numFailedTests) || !Number.isInteger(report.numPendingTests)) return null
    return { passed: report.numPassedTests, failed: report.numFailedTests, skipped: report.numPendingTests, errors: report.success === false && report.numFailedTests === 0 }
  }
  const counts = { passed: 0, failed: 0, skipped: 0, errors: !!report.errors?.length }
  function visit(suite) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        if (projectName !== undefined && test.projectName !== projectName) continue
        const result = test.results?.at(-1)
        // Playwright assigns a worker before browser fixtures; launch failure does not mean the test body ran.
        const launchFailure = [result?.error, ...(result?.errors ?? [])].some(error => /^(?:Error:\s*)?browserType\.launch(?:PersistentContext)?:/.test(error?.message ?? ''))
        if (result?.status === 'passed') counts.passed++
        else if (['failed', 'timedOut'].includes(result?.status) && result.workerIndex >= 0 && !launchFailure) counts.failed++
        else if (result?.status === 'skipped') counts.skipped++
        else counts.errors = true
      }
    }
    for (const child of suite.suites ?? []) visit(child)
  }
  if (!Array.isArray(report.suites)) return null
  report.suites.forEach(visit)
  return counts
}

function resultOutcome(counts, status) {
  if (counts && !counts.errors && status === 'success' && counts.passed > 0 && counts.failed === 0) return 'passed'
  if (counts?.failed > 0) return 'failed'
  if (counts && !counts.errors && status === 'success' && counts.passed === 0 && counts.failed === 0 && counts.skipped > 0) return 'all-skipped'
  return 'incomplete'
}

export function makeRecord(scope, env = process.env) {
  const inputFile = env.PILOT_SCOPE_FILE || 'pilot-scope.json'
  const selectionFile = scope === 'selection' || scope === 'omemo' ? inputFile : 'pilot-selection.json'
  const selection = readJson(selectionFile)
  const plan = selection.value
  const inputs = selectionFile === inputFile ? plan : readJson(inputFile).value
  const projects = Array.isArray(plan?.projects) && plan.projects.every(project => typeof project === 'string') ? plan.projects : []
  const reportFiles = scope === 'selection' ? [] : scope === 'omemo' ? ['pilot-tests.json'] : (plan?.runs ?? []).map(run => run.report)
  const reports = reportFiles.map(readJson)
  const readings = reports.map(report => testCounts(report.value, scope))
  const completions = scope === 'omemo' ? [] : reportFiles.map(file => readJson(`${file}.completion.json`))
  const counts = readings.length ? readings.reduce((total, reading) => ({
    passed: total.passed + (reading?.passed ?? 0), failed: total.failed + (reading?.failed ?? 0),
    skipped: total.skipped + (reading?.skipped ?? 0), errors: total.errors || !reading || reading.errors,
  }), { passed: 0, failed: 0, skipped: 0, errors: false }) : null
  // A shard holds only part of the selection, so a project without tests here ran in another one.
  const shard = completions.find(completion => completion.value?.shard)?.value.shard ?? null
  const empty = counts => !!counts && !counts.errors && counts.passed + counts.failed + counts.skipped === 0
  const projectOutcomes = projects.map(id => {
    const browser = (Array.isArray(plan?.browsers) ? plan.browsers : []).find(browser => browser.id === id) ?? { id }
    const run = plan.runs?.find(run => run.config === browser.config)
    const index = reportFiles.indexOf(run?.report)
    const report = reports[index]
    const completion = completions[index]?.value
    const finished = typeof completion?.head === 'string' && completion.head === plan.head && Number.isInteger(completion.exitCode) && !completion.signal && !completion.error
    const status = finished && completion.exitCode === 0 ? 'success' : 'failure'
    const counts = typeof browser.name === 'string' && run ? testCounts(report?.value, scope, browser.name) : null
    let outcome = plan.status === 'complete' && finished ? resultOutcome(counts, status) : 'incomplete'
    // Assertion failures elsewhere in a completed invocation do not undo this project's own coverage.
    const failedElsewhere = finished && completion.exitCode === 1 && readings[index]?.failed > 0 && !readings[index]?.errors
    if (plan.status === 'complete' && failedElsewhere && counts?.passed > 0 && counts.failed === 0 && !counts.errors) outcome = 'passed'
    if (plan.status === 'complete' && finished && completion.shard && (completion.exitCode === 0 || failedElsewhere) && empty(counts)) outcome = 'other-shard'
    return { ...browser, counts, completion: completion ?? null, outcome }
  })
  let outcome = 'incomplete'
  if (plan?.status === 'complete') {
    if (scope === 'selection') outcome = 'selected'
    else if (scope !== 'omemo' && Array.isArray(plan.projects) && plan.projects.length === 0) outcome = 'not-applicable'
    else if (shard && env.PILOT_RESULT === 'success' && empty(counts) && completions.every(completion => completion.value?.exitCode === 0)) outcome = 'not-applicable'
    else outcome = resultOutcome(counts, env.PILOT_RESULT)
  }
  const expected = env.PILOT_EXPECTED_HEAD
  const checkoutVersion = env.PILOT_CHECKOUT_HEAD || null
  const identityProblems = []
  const protectedInputs = scope !== 'selection' && Boolean(env.PILOT_SCOPE_FILE)
  const comparisonMatches = !protectedInputs || (inputs?.status === 'complete' && typeof inputs.mergeBase === 'string' && plan?.mergeBase === inputs.mergeBase)
  const selectionMatches = !expected || [plan, inputs].every(value => !value || value.head === expected)
  if (expected && checkoutVersion !== expected) identityProblems.push('Expected candidate checkout was not verified')
  if (!selectionMatches) identityProblems.push('Selection belongs to a different candidate')
  if (!comparisonMatches) identityProblems.push('Selection comparison base does not match protected upstream inputs')
  if (identityProblems.length) {
    outcome = 'incomplete'
    for (const project of projectOutcomes) project.outcome = 'incomplete'
  }
  return {
    version: expected ?? plan?.head ?? inputs?.head ?? env.GITHUB_SHA ?? null,
    checkoutVersion,
    mergeBase: selectionMatches ? (protectedInputs ? inputs?.mergeBase ?? null : plan?.mergeBase ?? inputs?.mergeBase ?? env.PILOT_BASE ?? null) : null,
    run: env.GITHUB_RUN_ID ?? null,
    attempt: env.GITHUB_RUN_ATTEMPT ?? null,
    scope, shard, outcome, counts, projectOutcomes,
    started: env.PILOT_STARTED ?? null,
    finished: new Date().toISOString(),
    projects,
    files: protectedInputs ? inputs?.files ?? [] : plan?.files ?? inputs?.files ?? [],
    problems: [...identityProblems, ...(completions.some(completion => completion.value?.deadlineReached) ? ['Browser tests stopped at the feedback deadline'] : []), selection.error, plan?.error, ...reports.map(report => report.error), ...completions.map(completion => completion.error)].filter(Boolean),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const record = makeRecord(process.argv[2])
  const output = record.scope === 'selection' ? 'pilot-selection-result.json' : 'pilot-result.json'
  writeFileSync(output, `${JSON.stringify(record, null, 2)}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    const coverage = record.projectOutcomes.map(project => `| ${project.id} | ${project.outcome} | ${project.counts?.passed ?? 0} | ${project.counts?.failed ?? 0} | ${project.counts?.skipped ?? 0} |`).join('\n')
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Branch pilot: ${record.scope}${record.shard ? ` (shard ${record.shard})` : ''}\n\nResult: **${record.outcome}**. Only an executed test pass counts as passing coverage.\n\nThe pilot artifact retains selection, comparison base and test counts. Missing artifacts or timed-out jobs count as incomplete.\n${coverage ? `\n| Selected project | Outcome | Passed | Failed | Skipped |\n| --- | --- | --- | --- | --- |\n${coverage}\n` : ''}`)
  }
  console.log(JSON.stringify(record))
}
