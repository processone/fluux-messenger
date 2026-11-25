import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

const selection = existsSync('pilot-selection.json') ? JSON.parse(readFileSync('pilot-selection.json', 'utf8')) : null
const outcome = process.env.PILOT_RESULT
const record = {
  version: process.env.GITHUB_SHA,
  run: process.env.GITHUB_RUN_ID,
  attempt: process.env.GITHUB_RUN_ATTEMPT,
  scope: process.argv[2],
  outcome: selection?.projects.length === 0 ? 'not-applicable' : outcome === 'success' ? 'passed' : outcome === 'failure' ? 'failed' : 'incomplete',
  started: process.env.PILOT_STARTED,
  finished: new Date().toISOString(),
  projects: selection?.projects ?? [],
  files: selection?.files ?? [],
}
writeFileSync('pilot-result.json', `${JSON.stringify(record, null, 2)}\n`)
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Advisory branch pilot: ${record.scope}\n\nResult: **${record.outcome}**. This does not replace or block the light or full batch checks.\n\nProject selection and run identity are retained in the pilot artifact. Missing artifacts or timed-out jobs count as incomplete, never passed.\n`)
}
console.log(JSON.stringify(record))
