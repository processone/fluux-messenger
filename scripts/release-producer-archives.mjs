import { releaseProducers } from './update-channel-contract.mjs'

const positiveId = value => Number.isSafeInteger(value) && value > 0
const fail = message => { throw new Error(message) }
const workflowPath = '.github/workflows/release.yml'
const mainUploadStep = 'Keep producer artifacts for the final writer'
const androidUploadStep = 'Keep the signed Android producer partition'

function time(value) {
  const instant = Date.parse(value)
  if (!Number.isFinite(instant) || new Date(instant).toISOString().replace('.000Z', 'Z') !== value) {
    fail('Invalid producer evidence timestamp')
  }
  return instant
}

async function list(client, path, field) {
  const rows = []
  const ids = new Set()
  let total
  for (let page = 1; page <= 20; page++) {
    const result = await client(`${path}?per_page=100&page=${page}`)
    total ??= result.total_count
    const values = result[field]
    if (!Number.isSafeInteger(total) || total < 0 || total > 2000 || result.total_count !== total
        || !Array.isArray(values) || values.length !== Math.min(100, total - rows.length)) {
      fail(`Incomplete producer ${field} evidence`)
    }
    for (const row of values) {
      if (!positiveId(row?.id) || ids.has(row.id)) fail(`Ambiguous producer ${field} evidence`)
      ids.add(row.id)
      rows.push(row)
    }
    if (rows.length === total) return rows
  }
  fail(`Producer ${field} evidence exceeds bound`)
}

function execution(jobs, name, uploadName, attempt, env) {
  const matches = jobs.filter(job => job.name === name)
  if (matches.length !== 1) fail(`Producer job missing or ambiguous: ${name}`)
  const [job] = matches
  if (String(job.run_id) !== env.GITHUB_RUN_ID || job.run_attempt !== attempt || job.head_sha !== env.GITHUB_WORKFLOW_SHA
      || job.status !== 'completed' || job.conclusion !== 'success') fail(`Successful producer job missing: ${name}`)
  const steps = job.steps?.filter(step => step.name === uploadName)
  if (steps?.length !== 1 || !positiveId(steps[0].number) || steps[0].status !== 'completed' || steps[0].conclusion !== 'success') {
    fail(`Successful producer upload step missing or ambiguous: ${name}`)
  }
  const [step] = steps
  const started = time(job.started_at)
  const completed = time(job.completed_at)
  const uploadStarted = time(step.started_at)
  const uploadCompleted = time(step.completed_at)
  if (started > uploadStarted || uploadStarted > uploadCompleted || uploadCompleted > completed) {
    fail(`Producer execution times disagree: ${name}`)
  }
  return { jobId: job.id, started, completed, uploadStarted, uploadCompleted, uploadStep: step.number }
}

export async function bindProducerArchives(client, env, now = Date.now()) {
  const attempt = Number(env.GITHUB_RUN_ATTEMPT)
  const repositoryId = Number(env.GITHUB_REPOSITORY_ID)
  const ref = env.GITHUB_REF?.match(/^refs\/(?:heads|tags)\/(.+)$/)?.[1]
  if (!positiveId(attempt) || attempt > 20 || String(attempt) !== env.GITHUB_RUN_ATTEMPT || !positiveId(repositoryId)
      || !positiveId(Number(env.GITHUB_RUN_ID)) || !ref) fail('Invalid producer workflow context')
  const run = `/actions/runs/${env.GITHUB_RUN_ID}`
  const attempts = []
  for (let n = 1; n <= attempt; n++) {
    const row = await client(`${run}/attempts/${n}`)
    if (String(row.id) !== env.GITHUB_RUN_ID || row.run_attempt !== n || row.head_sha !== env.GITHUB_WORKFLOW_SHA
        || row.head_branch !== ref || row.event !== env.GITHUB_EVENT_NAME || row.path !== workflowPath
        || row.repository?.id !== repositoryId || row.head_repository?.id !== repositoryId
        || (n < attempt ? row.status !== 'completed' : !['in_progress', 'completed'].includes(row.status))) {
      fail('Producer workflow attempt identity mismatch')
    }
    const started = time(row.run_started_at)
    if (n > 1 && started <= attempts.at(-1)) fail('Producer workflow attempt times overlap')
    attempts.push(started)
  }
  const byAttempt = new Map()
  const jobs = async n => {
    if (!byAttempt.has(n)) byAttempt.set(n, await list(client, `${run}/attempts/${n}/jobs`, 'jobs'))
    return byAttempt.get(n)
  }
  const archives = await list(client, `${run}/artifacts`, 'artifacts')
  const selected = []
  for (const [producer, { name }] of Object.entries(releaseProducers(env.RELEASE_TAG, env.GITHUB_REPOSITORY))) {
    const uploadName = producer === 'android-arm64' ? androidUploadStep : mainUploadStep
    const current = execution(await jobs(attempt), name, uploadName, attempt, env)
    // GitHub copies producer rows with new job IDs on publisher-only reruns, but preserves execution times.
    const origin = attempts.findLastIndex(started => started <= current.started) + 1
    if (!origin || current.completed >= (attempts[origin] ?? Infinity)) fail(`Producer execution crosses attempt boundary: ${name}`)
    const original = origin === attempt ? current : execution(await jobs(origin), name, uploadName, origin, env)
    for (let n = origin + 1; n <= attempt; n++) {
      const carried = n === attempt ? current : execution(await jobs(n), name, uploadName, n, env)
      if (['started', 'completed', 'uploadStarted', 'uploadCompleted', 'uploadStep'].some(key => carried[key] !== original[key])) {
        fail(`Original producer execution does not match carry-over: ${name}`)
      }
    }
    const prefix = `release-${env.GITHUB_RUN_ID}-`
    const suffix = `-${producer}`
    const archiveName = `${prefix}${origin}${suffix}`
    for (const { name: observed } of archives) {
      if (typeof observed !== 'string') fail('Producer archive name invalid')
      if (!observed.startsWith(prefix) || !observed.endsWith(suffix)) continue
      const label = observed.slice(prefix.length, -suffix.length)
      if (/^[1-9][0-9]*$/.test(label) && Number(label) > origin) {
        fail(`Newer producer archive contradicts effective execution: ${observed}`)
      }
    }
    const matches = archives.filter(item => item.name === archiveName)
    if (matches.length !== 1) fail(`Producer archive missing or ambiguous: ${archiveName}`)
    const [archive] = matches
    const hosted = archive.workflow_run
    if (archive.expired !== false || time(archive.expires_at) <= now || !positiveId(archive.size_in_bytes)
        || !/^sha256:[a-f0-9]{64}$/.test(archive.digest) || String(hosted?.id) !== env.GITHUB_RUN_ID
        || hosted.head_sha !== env.GITHUB_WORKFLOW_SHA || hosted.head_branch !== ref
        || hosted.repository_id !== repositoryId || hosted.head_repository_id !== repositoryId) {
      fail(`Producer archive identity mismatch or expired: ${archiveName}`)
    }
    const created = time(archive.created_at)
    // The artifact service can record creation after the upload step's timestamp, but not after the job ended.
    if (created < original.uploadStarted || created > original.completed) fail(`Producer archive is outside its upload job: ${archiveName}`)
    selected.push({ producer, attempt: origin, jobId: original.jobId, name: archiveName, id: archive.id,
      digest: archive.digest, size: archive.size_in_bytes })
  }
  return selected
}

export function archiveBinding(archives) {
  return JSON.stringify(archives.map(({ producer, attempt, jobId, id, digest, size }) => [producer, attempt, jobId, id, digest, size]))
}
