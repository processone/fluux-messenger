import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedReleaseSource, githubClient } from './release-production.mjs'
import { releaseIdentity } from './update-channel-contract.mjs'
import POLICY from './android-release-policy.json' with { type: 'json' }

export const BUILD_ANDROID_JOB = 'Build Android ARM64 release'
const PYTHON = fileURLToPath(new URL('./android-release.py', import.meta.url))
const OID = /^[a-f0-9]{40}$/
const SHA256 = /^[a-f0-9]{64}$/
const ID = /^[1-9][0-9]*$/
const APK_LIMIT = 256 * 1024 * 1024

export async function assertReviewedReleaseWorkflow(client, env, taggedSource) {
  const workflow = `${env.GITHUB_REPOSITORY}/.github/workflows/release.yml@`
  const dispatch = env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main'
  const tagPush = OID.test(taggedSource) && env.GITHUB_EVENT_NAME === 'push'
    && env.GITHUB_REF === `refs/tags/${env.RELEASE_TAG}` && env.GITHUB_WORKFLOW_SHA === taggedSource
  if (!OID.test(env.GITHUB_WORKFLOW_SHA) || env.GITHUB_REF_PROTECTED !== 'true' || !(dispatch || tagPush)
      || env.GITHUB_WORKFLOW_REF !== workflow + env.GITHUB_REF) throw new Error('Unapproved release workflow ref')
  const head = await client('/branches/main')
  if (head.name !== 'main' || head.protected !== true || !OID.test(head.commit?.sha)) throw new Error('Reviewed main ref unavailable or unprotected')
  if (head.commit.sha !== env.GITHUB_WORKFLOW_SHA) {
    const comparison = await client(`/compare/${env.GITHUB_WORKFLOW_SHA}...${head.commit.sha}?per_page=1`)
    if (comparison.status !== 'ahead' || comparison.merge_base_commit?.sha !== env.GITHUB_WORKFLOW_SHA) {
      throw new Error('Release workflow is not part of reviewed main')
    }
  }
}

export async function assertProtectedReleaseRef(client, env, source, tagRulesetId = POLICY.tagRulesetId) {
  const tag = env.RELEASE_TAG
  releaseIdentity(tag)
  if (!Number.isSafeInteger(tagRulesetId) || tagRulesetId < 1) throw new Error('Release tag ruleset is not enrolled')
  if (!OID.test(source)) throw new Error('Invalid release source')
  await assertReviewedReleaseWorkflow(client, env, source)
  const ref = `refs/tags/${tag}`
  // The rules API exposes effective branch rules, not effective tag rules. Require a reviewed repository-local tag ruleset.
  const ruleset = await client(`/rulesets/${tagRulesetId}?includes_parents=false`)
  const condition = ruleset.conditions?.ref_name
  if (ruleset.id !== tagRulesetId || ruleset.source_type !== 'Repository' || ruleset.source !== env.GITHUB_REPOSITORY
      || ruleset.target !== 'tag' || ruleset.enforcement !== 'active'
      || !Array.isArray(condition?.include) || !condition.include.some(glob => glob === 'refs/tags/v*' || glob === ref)
      || !Array.isArray(condition.exclude) || condition.exclude.length !== 0
      || !['creation', 'update', 'deletion'].every(type => ruleset.rules?.some(rule => rule.type === type))) {
    throw new Error('Release tag protection is missing or changed')
  }
  const live = await client(`/git/ref/tags/${tag}`)
  if (live.ref !== ref) throw new Error('Release tag lookup mismatch')
  let object = live.object
  for (let depth = 0; object?.type === 'tag' && depth < 8; depth++) {
    if (!OID.test(object.sha)) throw new Error('Invalid annotated release tag')
    const annotated = await client(`/git/tags/${object.sha}`)
    if (annotated.sha !== object.sha) throw new Error('Release tag object mismatch')
    object = annotated.object
  }
  if (object?.type !== 'commit' || object.sha !== source) throw new Error('Release tag source changed')
}

export async function assertAndroidReleaseRef(client, env, source, tagRulesetId) {
  releaseIdentity(env.RELEASE_TAG)
  execFileSync('python3', ['-B', PYTHON, 'version', env.RELEASE_TAG], { stdio: ['ignore', 'ignore', 'inherit'] })
  await assertProtectedReleaseRef(client, env, source, tagRulesetId)
}

export function apkSha256(path) {
  const file = lstatSync(path)
  if (!file.isFile() || file.size < 1 || file.size > APK_LIMIT) throw new Error('Android APK is not a supported regular file')
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function binding(env) {
  const { ANDROID_BUILD_ATTEMPT: attempt, ANDROID_UNSIGNED_ARTIFACT_ID: id, ANDROID_UNSIGNED_ARCHIVE_DIGEST: archive,
    ANDROID_UNSIGNED_SHA256: sha } = env
  if (!ID.test(id) || !ID.test(attempt) || !ID.test(env.GITHUB_RUN_ATTEMPT) || !ID.test(env.GITHUB_RUN_ID)
      || Number(attempt) > Number(env.GITHUB_RUN_ATTEMPT) || !SHA256.test(archive) || !SHA256.test(sha)) {
    throw new Error('Unsigned Android artifact binding missing or invalid')
  }
  return { attempt: Number(attempt), id, archive, sha }
}

export async function assertUnsignedAndroidArtifact(client, env) {
  const { attempt, id, archive } = binding(env)
  let job
  for (let page = 1; page <= 10; page++) {
    const result = await client(`/actions/runs/${env.GITHUB_RUN_ID}/attempts/${attempt}/jobs?per_page=100&page=${page}`)
    if (!Array.isArray(result.jobs) || result.jobs.length > 100) throw new Error('Android build job evidence invalid')
    for (const candidate of result.jobs.filter(entry => entry.name === BUILD_ANDROID_JOB)) {
      if (job || !Number.isSafeInteger(candidate.id) || candidate.id < 1 || String(candidate.run_id) !== env.GITHUB_RUN_ID
          || candidate.run_attempt !== attempt || candidate.head_sha !== env.GITHUB_WORKFLOW_SHA
          || candidate.status !== 'completed' || candidate.conclusion !== 'success') throw new Error('Android build job ambiguous or unsuccessful')
      job = candidate
    }
    if (result.jobs.length < 100) break
    if (page === 10) throw new Error('Android build job evidence exceeds bound')
  }
  if (!job) throw new Error('Successful Android build job missing')
  const artifact = await client(`/actions/artifacts/${id}`)
  if (String(artifact.id) !== id || artifact.name !== `android-unsigned-${env.GITHUB_RUN_ID}-${attempt}`
      || artifact.expired !== false || artifact.digest !== `sha256:${archive}`
      || String(artifact.workflow_run?.id) !== env.GITHUB_RUN_ID || String(artifact.workflow_run?.repository_id) !== env.GITHUB_REPOSITORY_ID
      || artifact.workflow_run?.head_sha !== env.GITHUB_WORKFLOW_SHA) throw new Error('Unsigned Android artifact provenance mismatch')
  console.log(`Android build job ${job.id}, attempt ${attempt}, artifact ${id}, archive sha256:${archive}`)
}

export function unsignedAndroidApk(directory, env) {
  const { sha } = binding(env)
  if (!lstatSync(directory).isDirectory() || readdirSync(directory).join(',') !== 'unsigned.apk') throw new Error('Unsigned Android artifact contents invalid')
  const path = join(directory, 'unsigned.apk')
  if (apkSha256(path) !== sha) throw new Error('Unsigned Android APK digest mismatch')
  return path
}

export function verifyAndroidCandidate(unsigned, signed, env) {
  const pin = POLICY.certificateSha256
  if (!SHA256.test(pin)) throw new Error('Android release certificate is not enrolled')
  if (!env.ANDROID_HOME) throw new Error('Android Build Tools unavailable')
  apkSha256(signed)
  execFileSync('python3', ['-B', PYTHON, 'verify', join(env.ANDROID_HOME, 'build-tools', '36.0.0'), env.RELEASE_TAG,
    unsigned, signed, pin], { stdio: ['ignore', 'inherit', 'inherit'], env: { PATH: env.PATH, JAVA_HOME: env.JAVA_HOME || '' } })
}

export function offlineAndroidRequest(env, policy = POLICY) {
  const { id, sha } = binding(env)
  const base = new URL(policy.offlineHandoffBaseUrl || 'about:blank')
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || !base.pathname.endsWith('/')
      || !ID.test(env.GITHUB_REPOSITORY_ID)) throw new Error('Android offline handoff is not enrolled')
  return new URL(`${env.GITHUB_REPOSITORY_ID}/${env.GITHUB_RUN_ID}/${id}/${sha}/signed.apk`, base)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env
  try {
    const [command, ...args] = process.argv.slice(2)
    switch (command) {
      case 'tag': {
        const source = checkedReleaseSource(env)
        if (source !== args[0]) throw new Error('Android release source does not match the creator output')
        await assertAndroidReleaseRef(githubClient(env.GITHUB_TOKEN), env, source)
        break
      }
      case 'metadata-ref':
        await assertReviewedReleaseWorkflow(githubClient(env.GITHUB_TOKEN), env)
        break
      case 'unsigned-binding':
        await assertUnsignedAndroidArtifact(githubClient(env.GITHUB_TOKEN), env)
        break
      case 'hash':
        appendFileSync(env.GITHUB_OUTPUT, `sha256=${apkSha256(args[0])}\nattempt=${env.GITHUB_RUN_ATTEMPT}\n`)
        break
      case 'signing-context':
        unsignedAndroidApk(args[0], env)
        if (!SHA256.test(POLICY.certificateSha256)) throw new Error('Android release certificate is not enrolled')
        appendFileSync(env.GITHUB_OUTPUT, `pin=${POLICY.certificateSha256}\n`)
        break
      case 'verify':
        verifyAndroidCandidate(unsignedAndroidApk(args[0], env), args[1], env)
        break
      case 'offline-url':
        process.stdout.write(offlineAndroidRequest(env).href)
        break
      default: throw new Error('Unrecognized Android release command')
    }
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
