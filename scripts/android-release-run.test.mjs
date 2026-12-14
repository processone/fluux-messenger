import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertAndroidReleaseRef, assertReviewedReleaseWorkflow, assertUnsignedAndroidArtifact, offlineAndroidRequest, unsignedAndroidApk } from './android-release-run.mjs'
import { releaseAssets } from './update-channel-contract.mjs'

const source = '9df23a0a0da81ea9d6488c39046f9003e4feddae'
const workflow = 'c6d4beb5de66ecd77116f06b2d990941e2ecc5b2'
const tagRef = 'refs/tags/v0.19.1'
const mainRef = 'refs/heads/main'
const annotated = '547af98a03ebee97d801d75c07dccdad254a3a6e'
const repository = 'disposable-owner/fluux-release-proof'
const tagRulesetId = 471813
const base = { RELEASE_TAG:'v0.19.1', GITHUB_REPOSITORY:repository, GITHUB_REF_PROTECTED:'true',
  GITHUB_EVENT_NAME:'workflow_dispatch', GITHUB_REF:mainRef, GITHUB_WORKFLOW_REF:`${repository}/.github/workflows/release.yml@${mainRef}`,
  GITHUB_WORKFLOW_SHA:workflow }

// Intent: the approved Android plan requires a protected live release tag, independently of dispatch's protected main ref.
test('dispatch supports different workflow and tagged source commits but rejects missing, moved and unprotected tags', async () => {
  const rules = { id:tagRulesetId, source_type:'Repository', source:repository, target:'tag', enforcement:'active',
    conditions:{ref_name:{include:['refs/tags/v*'],exclude:[]}},rules:[{type:'creation'},{type:'update'},{type:'deletion'}] }
  const responses = new Map([
    [`/rulesets/${tagRulesetId}?includes_parents=false`, rules],
    ['/git/ref/tags/v0.19.1', {ref:tagRef,object:{type:'tag',sha:annotated}}],
    [`/git/tags/${annotated}`, {sha:annotated,object:{type:'commit',sha:source}}],
    ['/branches/main', {name:'main',protected:true,commit:{sha:workflow}}],
  ])
  const read = async path => {
    if (!responses.has(path)) throw new Error('GitHub read failed: 404')
    return responses.get(path)
  }
  await assert.doesNotReject(assertAndroidReleaseRef(read, base, source, tagRulesetId))
  await assert.rejects(assertAndroidReleaseRef(read, base, workflow, tagRulesetId), /tag source changed/)
  await assert.rejects(assertAndroidReleaseRef(read, {...base,GITHUB_REF_PROTECTED:'false'}, source, tagRulesetId), /Unapproved/)
  await assert.rejects(assertAndroidReleaseRef(read, {...base,RELEASE_TAG:'v0.19.1-alpha.32'}, source, tagRulesetId))
  const push = {...base,GITHUB_EVENT_NAME:'push',GITHUB_REF:tagRef,GITHUB_WORKFLOW_REF:`${repository}/.github/workflows/release.yml@${tagRef}`,
    GITHUB_WORKFLOW_SHA:source}
  const comparison = `/compare/${source}...${workflow}?per_page=1`
  responses.set(comparison, {status:'ahead',merge_base_commit:{sha:source}})
  await assert.doesNotReject(assertAndroidReleaseRef(read, push, source, tagRulesetId))
  responses.set(comparison, {status:'diverged',merge_base_commit:{sha:annotated}})
  await assert.rejects(assertAndroidReleaseRef(read, push, source, tagRulesetId), /not part of reviewed main/)
  rules.rules.pop()
  await assert.rejects(assertAndroidReleaseRef(read, base, source, tagRulesetId), /tag protection/)
  rules.rules.push({type:'deletion'})
  responses.delete('/git/ref/tags/v0.19.1')
  await assert.rejects(assertAndroidReleaseRef(read, base, source, tagRulesetId), /404/)
})

// Intent: metadata continuation retains reviewed-workflow authority without enrolling a legacy tag in Android signing.
test('metadata continuation requires protected reviewed main, not Android enrollment or tag-push authority', async () => {
  const legacy = {...base, RELEASE_TAG:'v0.19.1-alpha.32'}
  const head = {name:'main',protected:true,commit:{sha:workflow}}
  const read = async path => {
    assert.equal(path, '/branches/main')
    return head
  }
  await assert.doesNotReject(assertReviewedReleaseWorkflow(read, legacy))
  await assert.rejects(assertReviewedReleaseWorkflow(read, {...legacy,GITHUB_EVENT_NAME:'push'}), /Unapproved/)
  await assert.rejects(assertReviewedReleaseWorkflow(read, {...legacy,GITHUB_REF_PROTECTED:'false'}), /Unapproved/)
  head.protected = false
  await assert.rejects(assertReviewedReleaseWorkflow(read, legacy), /main ref unavailable or unprotected/)
})

// Intent: a signer rerun can use its retained build attempt but must not take another run's unsigned bytes.
test('unsigned admission joins exact build-attempt and artifact records and checks extracted bytes', async t => {
  // Opaque bytes from the real release notes exercise the transport hash, not APK format or signatures.
  const bytes = readFileSync(new URL('../RELEASE_NOTES.md', import.meta.url))
  const sha = createHash('sha256').update(bytes).digest('hex')
  const archive = 'b0f967117ac2e9a06bc7e83f11dbbd9d50f62a4dc3e85120c2777b356f3c4351'
  const env = {...base,GITHUB_REPOSITORY_ID:'697437881',GITHUB_RUN_ID:'27427941065',GITHUB_RUN_ATTEMPT:'2',
    ANDROID_BUILD_ATTEMPT:'1',ANDROID_UNSIGNED_ARTIFACT_ID:'7412794185',ANDROID_UNSIGNED_ARCHIVE_DIGEST:archive,ANDROID_UNSIGNED_SHA256:sha}
  const job = {id:85662909136,run_id:27427941065,run_attempt:1,head_sha:workflow,name:'Build Android ARM64 release',status:'completed',conclusion:'success'}
  const artifact = {id:7412794185,name:'android-unsigned-27427941065-1',expired:false,digest:`sha256:${archive}`,
    workflow_run:{id:27427941065,repository_id:697437881,head_sha:workflow}}
  const read = async path => {
    if (path === '/actions/runs/27427941065/attempts/1/jobs?per_page=100&page=1') return {jobs:[job]}
    if (path === '/actions/artifacts/7412794185') return artifact
    throw new Error('Unexpected artifact or job selection')
  }
  await assert.doesNotReject(assertUnsignedAndroidArtifact(read, env))
  artifact.workflow_run.id++
  await assert.rejects(assertUnsignedAndroidArtifact(read, env), /artifact provenance mismatch/)
  artifact.workflow_run.id--
  artifact.expired = true
  await assert.rejects(assertUnsignedAndroidArtifact(read, env), /artifact provenance mismatch/)
  artifact.expired = false
  job.run_attempt++
  await assert.rejects(assertUnsignedAndroidArtifact(read, env), /ambiguous or unsuccessful/)

  const directory = mkdtempSync(join(tmpdir(), 'fluux-android-input-'))
  t.after(() => rmSync(directory, { recursive:true, force:true }))
  const apk = join(directory, 'unsigned.apk')
  writeFileSync(apk, bytes)
  assert.equal(unsignedAndroidApk(directory, env), apk)
  writeFileSync(apk, Buffer.concat([bytes, Buffer.from('\n')]))
  assert.throws(() => unsignedAndroidApk(directory, env), /APK digest mismatch/)
  writeFileSync(join(directory, 'manifest.json'), '{}')
  assert.throws(() => unsignedAndroidApk(directory, env), /contents invalid/)

  const policy = {offlineHandoffBaseUrl:'https://handoff.example.invalid/android/'}
  assert.equal(offlineAndroidRequest(env, policy).href, `https://handoff.example.invalid/android/697437881/27427941065/7412794185/${sha}/signed.apk`)
  assert.throws(() => offlineAndroidRequest(env, {offlineHandoffBaseUrl:'http://handoff.example.invalid/android/'}), /not enrolled/)
})

// Intent: keep one versioned APK on all required channels; FLM-1645 limits the exception to production.
test('Android partition keeps the full version in the single public filename', () => {
  for (const [tag, name] of [
    ['v0.19.1', 'Fluux-Messenger_0.19.1_Android_arm64.apk'],
    ['v0.19.1-alpha.1', 'Fluux-Messenger_0.19.1-alpha.1_Android_arm64.apk'],
    ['v0.19.1-beta.1', 'Fluux-Messenger_0.19.1-beta.1_Android_arm64.apk'],
    ['v0.19.1-beta.2', 'Fluux-Messenger_0.19.1-beta.2_Android_arm64.apk'],
    ['v0.19.1-rc.3', 'Fluux-Messenger_0.19.1-rc.3_Android_arm64.apk'],
  ]) assert.deepEqual(releaseAssets('android-arm64', tag, repository), [{name, finalName:name}])
  assert.deepEqual(releaseAssets('android-arm64', 'v0.19.1-beta.1', 'processone/fluux-messenger'), [])
})
