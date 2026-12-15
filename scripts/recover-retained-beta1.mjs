import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertProtectedReleaseRef } from './android-release-run.mjs'
import { checkedReleaseSource, githubClient, productionClient, readTaggedReleaseNotes } from './release-production.mjs'
import { assertRetainedBeta1StableFeed, DELETED_BETA_DRAFT as pin, effectiveDraftClaim, RETAINED_BETA1_JOB } from './release-write-transport.mjs'
import { readStagedArtifact, readStagedBytes, selectStagedArtifacts } from './upload-release-artifacts.mjs'
import { releaseAssets, releaseProducers, PLATFORMS, verifyUpdaterSignature } from './update-channel-contract.mjs'
import { publishRelease } from './rename-release-assets.js'
import policy from './retained-beta1-policy.json' with { type: 'json' }
import enrollment from './release-ledger-enrollment.json' with { type: 'json' }

const OID = /^[a-f0-9]{40}$/
const workflowPath = '.github/workflows/release.yml'
const workflowRef = `${pin.repository}/${workflowPath}@refs/heads/main`
const producers = releaseProducers(pin.tag, pin.repository)
const archiveName = producer => `release-${policy.originalRun}-${policy.attempt}-${producer}`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = message => { throw new Error(message) }

export function assertRetainedDispatch(env) {
  if (env.GITHUB_REPOSITORY !== pin.repository || env.GITHUB_REPOSITORY_ID !== String(enrollment.repositoryId)
      || env.RELEASE_TAG !== pin.tag || env.GITHUB_JOB !== RETAINED_BETA1_JOB
      || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main'
      || env.GITHUB_REF_PROTECTED !== 'true' || env.GITHUB_WORKFLOW_REF !== workflowRef
      || env.GITHUB_RUN_ATTEMPT !== '1' || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID || '')
      || [policy.originalRun, policy.priorRecoveryRun].includes(env.GITHUB_RUN_ID) || !OID.test(env.GITHUB_WORKFLOW_SHA || '')
      || env.RETAINED_BETA1_WRITER !== env.GITHUB_WORKFLOW_SHA
      || [policy.originalWriter, policy.priorRecoveryWriter].includes(env.GITHUB_WORKFLOW_SHA)
      || env.REPLACE_DELETED_BETA_DRAFT !== 'false' || env.DESKTOP_UPDATE_METADATA_CONTINUATION !== 'false'
      || env.DESKTOP_UPDATE_CHANNELS_ENABLED !== 'true' || env.DESKTOP_UPDATE_BETA_FIRST_TAG !== pin.tag
      || env.DESKTOP_UPDATE_BRIDGE_VERSION !== '' || env.WINDOWS_INSTALLER_SIGNING !== 'unsigned') {
    fail('Retained Beta 1 requires the exact protected-main publisher dispatch without replacement or continuation')
  }
}

function releaseRun(run, id, attempt, sha) {
  return String(run?.id) === id && run.run_attempt === attempt && run.head_sha === sha && run.head_branch === 'main'
    && run.workflow_id === policy.workflowId && run.path === workflowPath && run.event === 'workflow_dispatch'
    && run.repository?.id === enrollment.repositoryId && run.head_repository?.id === enrollment.repositoryId
}

export async function bindRetainedArchives(client, now = Date.now()) {
  const original = `/actions/runs/${policy.originalRun}`
  for (const [path, attempt] of [[`${original}/attempts/${policy.attempt}`, policy.attempt], [original, 2]]) {
    const run = await client(path)
    if (!releaseRun(run, policy.originalRun, attempt, policy.originalWriter)
        || run.status !== 'completed' || run.conclusion !== 'failure') fail('Original release run changed')
  }
  const hosted = await client(`${original}/attempts/${policy.attempt}/jobs?per_page=100`)
  const listed = await client(`${original}/artifacts?per_page=100`)
  if (hosted.total_count !== 12 || hosted.jobs?.length !== 12 || new Set(hosted.jobs.map(job => job.id)).size !== 12) {
    fail('Original producer jobs missing or ambiguous')
  }
  if (listed.total_count !== 9 || listed.artifacts?.length !== 9 || new Set(listed.artifacts.map(item => item.id)).size !== 9) {
    fail('Retained archive count changed')
  }
  const jobs = []
  for (const [producer, owner] of Object.entries(producers)) {
    const expected = policy.archives[producer]
    const matchingJobs = hosted.jobs.filter(job => job.name === owner.name)
    const job = matchingJobs[0]
    if (matchingJobs.length !== 1 || job.id !== expected.jobId || String(job.run_id) !== policy.originalRun
        || job.run_attempt !== policy.attempt || job.head_sha !== policy.originalWriter
        || job.status !== 'completed' || job.conclusion !== 'success') fail(`Original producer job changed: ${producer}`)
    jobs.push(job)
    const matchingArchives = listed.artifacts.filter(item => item.name === archiveName(producer))
    const archive = matchingArchives[0]
    if (matchingArchives.length !== 1 || archive.id !== expected.id || archive.digest !== `sha256:${expected.sha256}`
        || archive.size_in_bytes !== expected.size || archive.expired !== false || !(Date.parse(archive.expires_at) > now)
        || String(archive.workflow_run?.id) !== policy.originalRun || archive.workflow_run.head_sha !== policy.originalWriter
        || archive.workflow_run.head_branch !== 'main' || archive.workflow_run.repository_id !== enrollment.repositoryId
        || archive.workflow_run.head_repository_id !== enrollment.repositoryId) fail(`Retained archive changed or expired: ${producer}`)
  }
  return jobs
}

export function retainedArchiveIds() {
  return Object.keys(producers).map(producer => policy.archives[producer].id).join(',')
}

export function selectRetainedFiles(root, output, jobs) {
  const names = Object.keys(producers).map(archiveName).sort()
  if (readdirSync(root).sort().join('\n') !== names.join('\n')) fail('Unexpected retained archive directories')
  const env = { GITHUB_REPOSITORY:pin.repository, GITHUB_REPOSITORY_ID:String(enrollment.repositoryId), RELEASE_TAG:pin.tag,
    GITHUB_RUN_ID:policy.originalRun, GITHUB_RUN_ATTEMPT:String(policy.attempt), GITHUB_WORKFLOW_REF:workflowRef,
    GITHUB_WORKFLOW_SHA:policy.originalWriter }
  const candidates = Object.keys(producers).map(producer => {
    const folder = join(root, archiveName(producer))
    if (!lstatSync(folder).isDirectory()) fail('Invalid retained archive directory')
    const members = readdirSync(folder)
    if (members.length !== 1) fail('Expected one retained ZIP per producer')
    const zip = join(folder, members[0])
    const stat = lstatSync(zip)
    const expected = policy.archives[producer]
    if (!stat.isFile() || stat.size !== expected.size || sha256(readFileSync(zip)) !== expected.sha256) {
      fail(`Retained ZIP digest mismatch: ${producer}`)
    }
    const dest = join(output, archiveName(producer))
    mkdirSync(dest)
    // Extract only after checking the exact immutable ZIP, not the digest supplied by the download action.
    execFileSync('unzip', ['-q', '-n', zip, '-d', dest], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 60_000 })
    const artifact = readStagedArtifact(dest, env, pin.source)
    if (artifact.manifest.producer !== producer || artifact.manifest.runAttempt !== policy.attempt) fail('Retained manifest partition or attempt mismatch')
    return artifact
  })
  return selectStagedArtifacts(candidates, jobs, env)
}

const releasePath = `/repos/${pin.repository}/releases/${policy.draftId}`
function matchesReceiptScope(record, producer, job, runId, writer) {
  return record.scope.repositoryId === enrollment.repositoryId && record.scope.tag === pin.tag && record.scope.source === pin.source
    && record.scope.runId === runId && record.scope.runAttempt === policy.attempt && record.scope.producer === producer
    && record.workflow.sha === writer && record.workflow.ref === workflowRef && record.workflow.job === job
}
const originalReceipt = (record, producer, job) => matchesReceiptScope(record, producer, job, policy.originalRun, policy.originalWriter)
const recoveryReceipt = (record, producer) => matchesReceiptScope(record, producer, RETAINED_BETA1_JOB, policy.priorRecoveryRun, policy.priorRecoveryWriter)

export async function preflightRetainedDraft(client, selected, notes) {
  const {headOid, sequence, claims} = await client.verifiedLedger()
  const knownCount = Object.keys(policy.uploads).length
  if (headOid !== policy.ledgerHead || sequence !== policy.ledgerSequence
      || claims.length !== knownCount + Object.keys(policy.renames).length + 2 || claims.some(claim => !claim.receipt)) {
    fail('Retained draft ledger head, sequence or complete claim count changed')
  }
  const replacement = effectiveDraftClaim(claims)
  if (replacement?.receipt?.id !== policy.draftId || replacement.record.sequence !== 5
      || replacement.record.request.replaces !== pin.receiptOid || !originalReceipt(replacement.record, 'creator', 'create-release')) {
    fail('Retained draft replacement receipt changed')
  }
  const draft = await client.ownedRelease()
  if (draft?.id !== policy.draftId || draft.tag_name !== pin.tag || draft.target_commitish !== 'main'
      || draft.draft !== true || draft.prerelease !== true || draft.published_at !== null
      || draft.name !== `Fluux Messenger ${pin.tag}` || draft.body !== notes || draft.assets.length !== knownCount
      || new Set(draft.assets.map(asset => asset.id)).size !== knownCount) fail('Retained draft state changed')
  const reused = new Set()
  for (const artifact of selected) {
    const {producer} = artifact.manifest
    for (const file of artifact.manifest.files) {
      const expected = Object.hasOwn(policy.uploads, file.name) && policy.uploads[file.name]
      if (!expected || reused.has(file.name)) fail(`Unexpected retained producer file: ${file.name}`)
      const upload = claims.find(claim => claim.receipt.kind === 'asset' && claim.receipt.id === expected.id
        && claim.record.request.method === 'POST' && claim.record.request.host === 'uploads.github.com')
      const scopeMatches = upload && (originalReceipt(upload.record, producer, 'rename-assets') || recoveryReceipt(upload.record, producer))
      const assetPath = `/repos/${pin.repository}/releases/assets/${expected.id}`
      const renameSequence = policy.renames[expected.id]
      const rename = claims.find(claim => claim.record.request.path === assetPath && claim.record.request.method === 'PATCH')
      const expectedName = renameSequence
        ? releaseAssets(producer, pin.tag, pin.repository).find(asset => asset.name === file.name)?.finalName : file.name
      if (renameSequence) {
        if (!expectedName || !rename || !recoveryReceipt(rename.record, 'publisher')
            || rename.record.sequence + 2 !== renameSequence || rename.receipt.id !== expected.id
            || rename.record.request.host !== 'api.github.com'
            || rename.record.request.bodySha256 !== sha256(Buffer.from(JSON.stringify({name:expectedName})))) {
          fail(`Retained rename receipt changed: ${file.name}`)
        }
      } else if (rename) fail(`Unexpected rename receipt: ${file.name}`)
      const asset = draft.assets.find(asset => asset.id === expected.id)
      if (!scopeMatches || upload.record.sequence + 2 !== expected.receiptSequence
          || upload.record.request.path !== `${releasePath}/assets?name=${encodeURIComponent(file.name)}`
          || upload.record.request.bytes !== file.size || upload.record.request.bodySha256 !== file.sha256
          || asset?.name !== expectedName || asset.state !== 'uploaded' || asset.size !== file.size || asset.digest !== `sha256:${file.sha256}`
          || asset.url !== `https://api.github.com${assetPath}`) fail(`Retained upload receipt or asset changed: ${file.name}`)
      if (!(await client(asset.url, 'GET', undefined, true)).equals(readStagedBytes(artifact, file))) {
        fail(`Retained upload bytes changed: ${file.name}`)
      }
      reused.add(file.name)
    }
  }
  if (reused.size !== knownCount) fail('Retained upload set incomplete')
  return reused.size
}

export function verifyRetainedUpdaterFiles(selected, publicKey) {
  const files = new Map()
  for (const artifact of selected) {
    const expected = releaseAssets(artifact.manifest.producer, pin.tag, pin.repository)
    for (const file of artifact.manifest.files) {
      const name = expected.find(asset => asset.name === file.name).finalName
      if (files.has(name)) fail('Retained asset names are ambiguous')
      files.set(name, {artifact, file})
    }
  }
  const read = name => {
    const match = files.get(name)
    if (!match) fail(`Retained updater asset missing: ${name}`)
    return readStagedBytes(match.artifact, match.file)
  }
  const version = pin.tag.slice(1)
  for (const suffix of Object.values(PLATFORMS)) {
    const name = `Fluux-Messenger_${version}${suffix}`
    verifyUpdaterSignature(read(name), read(`${name}.sig`).toString('utf8'), publicKey, version)
  }
}

export async function verifyPublicBaselines(client) {
  const metadata = await client('/git/ref/heads/desktop-update-metadata')
  const stable = await client('/releases/latest')
  if (metadata.ref !== 'refs/heads/desktop-update-metadata' || metadata.object?.type !== 'commit'
      || metadata.object.sha !== pin.metadataHead || stable.id !== pin.stableId || stable.tag_name !== pin.stableTag
      || stable.draft !== false || stable.prerelease !== false) fail('Stable release or Beta metadata ref changed')
  const urls = {
    state:`https://raw.githubusercontent.com/${pin.repository}/desktop-update-metadata/state.json`,
    beta:`https://raw.githubusercontent.com/${pin.repository}/desktop-update-metadata/beta.json`,
  }
  for (const [name, url] of Object.entries(urls)) {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok || sha256(Buffer.from(await response.arrayBuffer())) !== policy.feeds[name]) fail(`Public ${name} metadata changed`)
  }
  await assertRetainedBeta1StableFeed()
}

export async function publishRetainedBeta1(env, reader, selected, taggedNotes, publicKey) {
  assertRetainedDispatch(env)
  verifyRetainedUpdaterFiles(selected, publicKey)
  const fence = {head:policy.ledgerHead, previousHead:policy.ledgerPreviousHead}
  const publisher = productionClient('publisher', env, pin.source, enrollment, fence)
  const reused = await preflightRetainedDraft(publisher, selected, taggedNotes)
  await verifyPublicBaselines(reader)
  console.log(`Verified ${selected.length} retained archives, ${reused} existing assets and four updater signatures; no producer uploads remain.`)
  return publishRelease(publisher, pin.tag, {
    repository:publisher.repository, publicKey, channelsEnabled:true, betaFirstTag:pin.tag, taggedNotes, windowsInstallerSigning:'unsigned',
  })
}

async function verifyHostedContext(reader, env) {
  await assertProtectedReleaseRef(reader, env, pin.source)
  const liveTag = await reader(`/git/ref/tags/${pin.tag}`)
  if (liveTag.ref !== `refs/tags/${pin.tag}` || liveTag.object?.type !== 'tag' || liveTag.object.sha !== pin.tagObject) fail('Annotated release tag changed')
  const main = await reader('/branches/main')
  if (main.name !== 'main' || main.protected !== true || main.commit?.sha !== env.GITHUB_WORKFLOW_SHA) fail('Recovery writer is not the exact protected main tip')
  const compare = await reader(`/compare/${policy.priorRecoveryWriter}...${env.GITHUB_WORKFLOW_SHA}?per_page=1`)
  if (compare.status !== 'ahead' || compare.merge_base_commit?.sha !== policy.priorRecoveryWriter) fail('Previous recovery writer is not an ancestor of the continuation')
  const run = await reader(`/actions/runs/${env.GITHUB_RUN_ID}`)
  if (!releaseRun(run, env.GITHUB_RUN_ID, 1, env.GITHUB_WORKFLOW_SHA) || run.status !== 'in_progress') fail('Recovery dispatch identity changed')
  await verifyPublicBaselines(reader)
}

async function main(mode, root, env) {
  assertRetainedDispatch(env)
  if (checkedReleaseSource(env) !== pin.source
      || checkedReleaseSource({...env, RELEASE_SOURCE_DIRECTORY:'.'}) !== env.GITHUB_WORKFLOW_SHA) fail('Recovery checkout does not match the reviewed writer and source')
  const reader = githubClient(env.GITHUB_TOKEN, pin.repository)
  await verifyHostedContext(reader, env)
  const jobs = await bindRetainedArchives(reader)
  if (mode === 'bind') {
    appendFileSync(env.GITHUB_OUTPUT, `archive_ids=${retainedArchiveIds()}\noriginal_run=${policy.originalRun}\n`)
    return
  }
  if (mode !== 'publish' || !root) fail('Expected bind or publish with a retained archive directory')
  const output = mkdtempSync(join(env.RUNNER_TEMP, 'retained-beta1-'))
  try {
    const selected = selectRetainedFiles(resolve(root), output, jobs)
    const taggedNotes = readTaggedReleaseNotes(env)
    const publicKey = JSON.parse(readFileSync(join(env.RELEASE_SOURCE_DIRECTORY, 'apps/fluux/src-tauri/tauri.conf.json'), 'utf8')).plugins.updater.pubkey
    await publishRetainedBeta1(env, reader, selected, taggedNotes, publicKey)
  } finally {
    rmSync(output, {recursive:true, force:true})
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv[2], process.argv[3], process.env) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
