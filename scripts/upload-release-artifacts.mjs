import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedReleaseSource, productionClient } from './release-production.mjs'
import { assertWindowsInstallerSigning, releaseAssets, releaseProducers, workflowRepository } from './update-channel-contract.mjs'
import { assertProtectedReleaseRef, unsignedAndroidApk, verifyAndroidCandidate } from './android-release-run.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
function keys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== [...expected].sort().join(',')) throw new Error('Artifact manifest shape invalid')
}
function directory(path) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Artifact directory invalid')
}
function regular(path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Artifact file invalid')
  return stat
}

export function readStagedArtifact(folder, env, source) {
  directory(folder)
  if (readdirSync(folder).sort().join(',') !== 'files,manifest.json') throw new Error('Artifact contents unexpected')
  const manifestPath = join(folder, 'manifest.json')
  if (regular(manifestPath).size > 65536) throw new Error('Artifact manifest too large')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  keys(manifest, ['schema', 'repository', 'repositoryId', 'tag', 'source', 'producer', 'job', 'runId', 'runAttempt', 'workflowRef', 'workflowSha', 'files'])
  const producers = releaseProducers(env.RELEASE_TAG, env.GITHUB_REPOSITORY)
  const owner = Object.hasOwn(producers, manifest.producer) && producers[manifest.producer]
  if (manifest.schema !== 1 || !owner || manifest.repository !== workflowRepository(env.GITHUB_REPOSITORY)
      || String(manifest.repositoryId) !== env.GITHUB_REPOSITORY_ID || manifest.tag !== env.RELEASE_TAG
      || manifest.source !== source || manifest.runId !== env.GITHUB_RUN_ID || manifest.job !== owner.job
      || !Number.isSafeInteger(manifest.runAttempt) || manifest.runAttempt < 1 || manifest.runAttempt > Number(env.GITHUB_RUN_ATTEMPT)
      || manifest.workflowRef !== env.GITHUB_WORKFLOW_REF || manifest.workflowSha !== env.GITHUB_WORKFLOW_SHA) throw new Error('Artifact provenance mismatch')
  const expected = releaseAssets(manifest.producer, manifest.tag, env.GITHUB_REPOSITORY)
  const names = expected.map(file => file.name).sort()
  if (!Array.isArray(manifest.files) || manifest.files.length !== names.length
      || manifest.files.map(file => file.name).sort().join('\n') !== names.join('\n')) throw new Error('Artifact producer partition mismatch')
  const filesRoot = join(folder, 'files')
  directory(filesRoot)
  if (readdirSync(filesRoot).sort().join('\n') !== names.join('\n')) throw new Error('Artifact files missing or unexpected')
  for (const file of manifest.files) {
    keys(file, ['name', 'size', 'sha256'])
    const path = join(filesRoot, file.name)
    const stat = regular(path)
    if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > 2_147_483_648 || stat.size !== file.size
        || !/^[a-f0-9]{64}$/.test(file.sha256) || digest(readFileSync(path)) !== file.sha256) throw new Error('Artifact bytes mismatch')
  }
  return { manifest, filesRoot }
}

async function successfulJobs(client, env) {
  const jobs = []
  for (let page = 1; page <= 20; page++) {
    const response = await client(`/actions/runs/${env.GITHUB_RUN_ID}/jobs?filter=all&per_page=100&page=${page}`)
    if (!Array.isArray(response.jobs) || response.jobs.length > 100) throw new Error('Workflow job evidence invalid')
    jobs.push(...response.jobs)
    if (response.jobs.length < 100) return jobs.filter(job => String(job.run_id) === env.GITHUB_RUN_ID && job.status === 'completed' && job.conclusion === 'success')
  }
  throw new Error('Workflow job evidence exceeds bound')
}

export async function uploadReleaseArtifacts(root, env = process.env, {
  verifyAndroid = (path, context) => verifyAndroidCandidate(unsignedAndroidApk(context.ANDROID_UNSIGNED_INPUT, context), path, context),
  enrollment, tagRulesetId,
} = {}) {
  if (env.DESKTOP_UPDATE_METADATA_CONTINUATION === 'true') throw new Error('Metadata continuation cannot upload release artifacts')
  assertWindowsInstallerSigning(env.RELEASE_TAG, env.GITHUB_REPOSITORY, env.WINDOWS_INSTALLER_SIGNING)
  directory(root)
  const source = checkedReleaseSource(env)
  if (source !== env.RELEASE_COMMIT) throw new Error('Release source does not match the creator output')
  const reader = productionClient('publisher', env, source, enrollment)
  await assertProtectedReleaseRef(reader, env, source, tagRulesetId)
  const jobs = await successfulJobs(reader, env)
  const candidates = []
  for (const name of readdirSync(root)) {
    const artifact = readStagedArtifact(join(root, name), env, source)
    if (name !== `release-${artifact.manifest.runId}-${artifact.manifest.runAttempt}-${artifact.manifest.producer}`) throw new Error('Artifact name mismatch')
    candidates.push(artifact)
  }
  const selected = selectStagedArtifacts(candidates, jobs, env)
  const android = selected.find(artifact => artifact.manifest.producer === 'android-arm64')
  if (android) {
    const [apk] = android.manifest.files
    if (String(android.manifest.runAttempt) !== env.ANDROID_SIGN_ATTEMPT || apk.sha256 !== env.ANDROID_SIGNED_SHA256) {
      throw new Error('Signed Android artifact binding mismatch')
    }
    await verifyAndroid(join(android.filesRoot, apk.name), env)
    const priorApk = (await reader.records()).find(({record}) => record.scope.producer === 'android-arm64'
      && record.request.host === 'uploads.github.com')
    if (priorApk && (priorApk.record.request.bodySha256 !== apk.sha256 || priorApk.record.request.bytes !== apk.size)) {
      throw new Error('Owned Android APK bytes changed')
    }
  }
  // Validate every producer before the first release upload; only the final job owns the sequential release-write path.
  for (const artifact of selected) {
    const client = productionClient(artifact.manifest.producer, env, source, enrollment)
    for (const file of artifact.manifest.files) await client.uploadOwned(file.name, readStagedBytes(artifact, file))
  }
}

export function readStagedBytes(artifact, file) {
  const bytes = readFileSync(join(artifact.filesRoot, file.name))
  if (bytes.length !== file.size || digest(bytes) !== file.sha256) throw new Error('Staged artifact changed before upload')
  return bytes
}

export function selectStagedArtifacts(candidates, jobs, env) {
  const selected = []
  for (const [producer, owner] of Object.entries(releaseProducers(env.RELEASE_TAG, env.GITHUB_REPOSITORY))) {
    const completed = jobs.filter(job => job.name === owner.name && job.head_sha === env.GITHUB_WORKFLOW_SHA)
    if (!completed.length || completed.some(job => !Number.isSafeInteger(job.run_attempt) || job.run_attempt < 1)) throw new Error('Successful producer job missing')
    const latestAttempt = Math.max(...completed.map(job => job.run_attempt))
    if (producer === 'android-arm64') {
      const current = completed.filter(job => job.run_attempt === latestAttempt)
      if (current.length !== 1 || !Number.isSafeInteger(current[0].id) || current[0].id < 1) throw new Error('Successful Android signing job ambiguous')
    }
    const matches = candidates.filter(artifact => artifact.manifest.producer === producer && artifact.manifest.runAttempt === latestAttempt)
    if (matches.length !== 1) throw new Error('Successful producer artifact missing or ambiguous')
    selected.push(matches[0])
  }
  return selected
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await uploadReleaseArtifacts(resolve(process.argv[2])) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
