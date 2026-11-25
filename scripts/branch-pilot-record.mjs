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

export function testCounts(report, scope) {
  if (!report) return null
  if (scope === 'omemo') {
    if (!Number.isInteger(report.numPassedTests) || !Number.isInteger(report.numFailedTests) || !Number.isInteger(report.numPendingTests)) return null
    return { passed: report.numPassedTests, failed: report.numFailedTests, skipped: report.numPendingTests, errors: report.success === false && report.numFailedTests === 0 }
  }
  const counts = { passed: 0, failed: 0, skipped: 0, errors: !!report.errors?.length }
  function visit(suite) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const result = test.results?.at(-1)
        if (result?.status === 'passed') counts.passed++
        else if (['failed', 'timedOut'].includes(result?.status) && result.workerIndex >= 0) counts.failed++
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

export function makeRecord(scope, env = process.env) {
  const selectionFile = scope === 'selection' || scope === 'omemo' ? 'pilot-scope.json' : 'pilot-selection.json'
  const selection = readJson(selectionFile)
  const plan = selection.value
  const inputs = selectionFile === 'pilot-scope.json' ? plan : readJson('pilot-scope.json').value
  const projects = Array.isArray(plan?.projects) && plan.projects.every(project => typeof project === 'string') ? plan.projects : []
  const reportFiles = scope === 'selection' ? [] : scope === 'omemo' ? ['pilot-tests.json'] : (plan?.runs ?? []).map(run => run.report)
  const reports = reportFiles.map(readJson)
  const readings = reports.map(report => testCounts(report.value, scope))
  const counts = readings.length ? readings.reduce((total, reading) => ({
    passed: total.passed + (reading?.passed ?? 0), failed: total.failed + (reading?.failed ?? 0),
    skipped: total.skipped + (reading?.skipped ?? 0), errors: total.errors || !reading || reading.errors,
  }), { passed: 0, failed: 0, skipped: 0, errors: false }) : null
  let outcome = 'incomplete'
  if (plan?.status === 'complete') {
    if (scope === 'selection') outcome = 'selected'
    else if (scope !== 'omemo' && Array.isArray(plan.projects) && plan.projects.length === 0) outcome = 'not-applicable'
    else if (counts && !counts.errors && env.PILOT_RESULT === 'success' && counts.passed > 0 && counts.failed === 0) outcome = 'passed'
    else if (counts?.failed > 0) outcome = 'failed'
    else if (counts && !counts.errors && env.PILOT_RESULT === 'success' && counts.passed === 0 && counts.failed === 0 && counts.skipped > 0) outcome = 'all-skipped'
  }
  return {
    version: plan?.head ?? inputs?.head ?? env.GITHUB_SHA ?? null,
    mergeBase: plan?.mergeBase ?? inputs?.mergeBase ?? env.PILOT_BASE ?? null,
    run: env.GITHUB_RUN_ID ?? null,
    attempt: env.GITHUB_RUN_ATTEMPT ?? null,
    scope, outcome, counts,
    started: env.PILOT_STARTED ?? null,
    finished: new Date().toISOString(),
    projects,
    files: plan?.files ?? inputs?.files ?? [],
    problems: [selection.error, plan?.error, ...reports.map(report => report.error)].filter(Boolean),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const record = makeRecord(process.argv[2])
  const output = record.scope === 'selection' ? 'pilot-selection-result.json' : 'pilot-result.json'
  writeFileSync(output, `${JSON.stringify(record, null, 2)}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Branch pilot: ${record.scope}\n\nResult: **${record.outcome}**. Only an executed test pass counts as passing coverage.\n\nThe pilot artifact retains selection, comparison base and test counts. Missing artifacts or timed-out jobs count as incomplete.\n`)
  }
  console.log(JSON.stringify(record))
}
