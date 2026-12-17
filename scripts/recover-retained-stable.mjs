import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertProtectedReleaseRef, assertUnsignedAndroidArtifact, unsignedAndroidApk, verifyAndroidCandidate } from './android-release-run.mjs'
import { bindProducerArchives } from './release-producer-archives.mjs'
import { checkedReleaseSource, githubClient, productionClient, readTaggedReleaseNotes } from './release-production.mjs'
import { effectiveDraftClaim } from './release-write-transport.mjs'
import { extractBoundArchive, readStagedArtifact, readStagedBytes } from './upload-release-artifacts.mjs'
import { PLATFORMS, releaseAssets, unsignedWindowsReleaseNotes, verifyUpdaterSignature } from './update-channel-contract.mjs'
import { publishRelease } from './rename-release-assets.js'
import enrollment from './release-ledger-enrollment.json' with { type: 'json' }
import policy from './retained-stable-policy.json' with { type: 'json' }

const tag = 'v0.19.1'
const version = tag.slice(1)
const repository = enrollment.repository
const repositoryId = String(enrollment.repositoryId)
const workflow = '.github/workflows/release.yml'
const workflowRef = `${repository}/${workflow}@`
const original = {
  GITHUB_REPOSITORY:repository, GITHUB_REPOSITORY_ID:repositoryId, RELEASE_TAG:tag,
  GITHUB_RUN_ID:policy.originalRun, GITHUB_RUN_ATTEMPT:'1', GITHUB_EVENT_NAME:'push',
  GITHUB_REF:`refs/tags/${tag}`, GITHUB_WORKFLOW_REF:`${workflowRef}refs/tags/${tag}`, GITHUB_WORKFLOW_SHA:policy.source,
  ANDROID_BUILD_ATTEMPT:'1', ANDROID_UNSIGNED_ARTIFACT_ID:String(policy.unsigned.id),
  ANDROID_UNSIGNED_ARCHIVE_DIGEST:policy.unsigned.sha256, ANDROID_UNSIGNED_SHA256:policy.unsigned.apkSha256,
}
const originPath = `/actions/runs/${policy.originalRun}`
const unsignedName = `android-unsigned-${policy.originalRun}-1`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = message => { throw new Error(message) }

export function assertStableRecoveryDispatch(env) {
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REPOSITORY_ID !== repositoryId
      || env.GITHUB_JOB !== 'rename-assets' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.RELEASE_TAG !== tag
      || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_REF_PROTECTED !== 'true' || env.GITHUB_WORKFLOW_REF !== `${workflowRef}refs/heads/main`
      || env.GITHUB_RUN_ATTEMPT !== '1' || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID)
      || [policy.originalRun, policy.recoveryRun].includes(env.GITHUB_RUN_ID)
      || !/^[a-f0-9]{40}$/.test(env.GITHUB_WORKFLOW_SHA) || env.GITHUB_WORKFLOW_SHA === policy.source
      || env.RETAINED_STABLE_WRITER !== env.GITHUB_WORKFLOW_SHA || env.REPLACE_DELETED_BETA_DRAFT !== 'false'
      || env.DESKTOP_UPDATE_METADATA_CONTINUATION !== 'false' || env.DESKTOP_UPDATE_METADATA_WRITER !== ''
      || env.DESKTOP_UPDATE_CHANNELS_ENABLED !== 'true' || env.DESKTOP_UPDATE_BRIDGE_VERSION !== version
      || env.DESKTOP_UPDATE_BETA_FIRST_TAG !== '') fail('Stable recovery requires the exact protected-main writer dispatch and Stable bridge settings')
}

function matchesRun(row, env, branch, status) {
  return String(row.id) === env.GITHUB_RUN_ID && row.run_attempt === Number(env.GITHUB_RUN_ATTEMPT)
    && row.head_sha === env.GITHUB_WORKFLOW_SHA && row.head_branch === branch && row.event === env.GITHUB_EVENT_NAME
    && row.path === workflow && row.workflow_id === policy.workflowId && row.status === status
    && String(row.repository?.id) === repositoryId && String(row.head_repository?.id) === repositoryId
}

export async function bindStableRecoveryArchives(reader, now = Date.now()) {
  for (const [path, attempt] of [[`${originPath}/attempts/1`, '1'], [originPath, '2']]) {
    const row = await reader(path)
    if (!matchesRun(row, {...original, GITHUB_RUN_ATTEMPT:attempt}, tag, 'completed') || row.conclusion !== 'failure') {
      fail('Original Stable Release run changed')
    }
  }
  const archives = await bindProducerArchives(async path => {
    const row = await reader(path)
    if (path === `${originPath}/artifacts?per_page=100&page=1`
        && row.total_count !== Object.keys(policy.archives).length + 1) fail('Original Stable archive set changed')
    return row
  }, original, now)
  for (const {producer, id, digest, jobId, size} of archives) {
    const expected = policy.archives[producer]
    if (expected?.id !== id || `sha256:${expected.sha256}` !== digest || expected.jobId !== jobId || size !== expected.size) {
      fail(`Original Stable archive binding changed: ${producer}`)
    }
  }
  const unsignedPath = `/actions/artifacts/${policy.unsigned.id}`
  await assertUnsignedAndroidArtifact(async path => {
    const row = await reader(path)
    if (path === unsignedPath && (row.size_in_bytes !== policy.unsigned.size || !(Date.parse(row.expires_at) > now)
        || row.workflow_run?.head_branch !== tag || String(row.workflow_run?.head_repository_id) !== repositoryId)) {
      fail('Retained unsigned Android ZIP changed or expired')
    }
    return row
  }, original)
  return [...archives, {name:unsignedName, id:policy.unsigned.id, digest:`sha256:${policy.unsigned.sha256}`, size:policy.unsigned.size}]
}

async function extractArchives(root, work, archives, origin, unzip) {
  const names = archives.map(({name}) => name).sort()
  if (readdirSync(root).sort().join('\n') !== names.join('\n')) fail('Retained Stable ZIP directories changed')
  const selected = []
  for (const archive of archives) {
    const expected = archive.producer
      ? ['manifest.json', ...releaseAssets(archive.producer, tag, repository).map(file => `files/${file.name}`)]
      : ['unsigned.apk']
    const dest = await extractBoundArchive(root, work, archive, expected, unzip)
    if (!archive.producer) continue
    const artifact = readStagedArtifact(dest, origin, origin.GITHUB_WORKFLOW_SHA)
    if (artifact.manifest.producer !== archive.producer) fail(`Retained Stable producer partition changed: ${archive.name}`)
    selected.push(artifact)
  }
  return selected
}

function matchesReceipt(claim, pin, origin, {run, sha, ref, job, kind, host, path}) {
  if (!claim) return false
  const {scope, workflow:writer, request} = claim.record
  return claim.reservationCommitOid === pin.reservation && claim.commitOid === pin.claim && claim.receiptCommitOid === pin.receipt
    && claim.receipt?.id === pin.id && claim.receipt.kind === kind
    && String(scope.repositoryId) === origin.GITHUB_REPOSITORY_ID && scope.source === origin.GITHUB_WORKFLOW_SHA && scope.tag === tag
    && scope.runId === run && scope.runAttempt === 1 && scope.producer === pin.producer
    && writer.sha === sha && writer.ref === ref && writer.job === job
    && request.host === host && request.method === 'POST' && request.path === path
}

function pinnedUploads(pins) {
  return {...pins.originalUploads, ...pins.recoveryUploads}
}

export async function assertStableRecoveryLedger(client, pins = policy, origin = original) {
  const {headOid, sequence, claims} = await client.verifiedLedger()
  if (headOid !== pins.ledgerHead || sequence !== pins.ledgerSequence) fail('Retained Stable ledger head changed')
  const sameRelease = claims.filter(({record}) => record.scope.tag === tag)
  const originalWriter = {run:origin.GITHUB_RUN_ID, sha:origin.GITHUB_WORKFLOW_SHA, ref:origin.GITHUB_WORKFLOW_REF}
  const recoveryWriter = {run:pins.recoveryRun, sha:pins.recoveryWriter, ref:`${workflowRef}refs/heads/main`}
  const releasePath = `/repos/${repository}/releases`
  if (sameRelease.length !== Object.keys(pinnedUploads(pins)).length + 1 || pins.creator.id !== pins.draftId
      || !matchesReceipt(effectiveDraftClaim(sameRelease), pins.creator, origin,
        {...originalWriter, job:'create-release', kind:'release', host:'api.github.com', path:releasePath})) {
    fail('Retained Stable draft receipts changed')
  }
  for (const [uploads, writer] of [[pins.originalUploads, originalWriter], [pins.recoveryUploads, recoveryWriter]]) {
    for (const [name, pin] of Object.entries(uploads)) {
      const claim = sameRelease.find(({receipt}) => receipt?.kind === 'asset' && receipt.id === pin.id)
      if (!matchesReceipt(claim, pin, origin, {...writer, job:'rename-assets', kind:'asset', host:'uploads.github.com',
        path:`${releasePath}/${pins.draftId}/assets?name=${encodeURIComponent(name)}`})) fail(`Retained Stable receipt changed: ${name}`)
    }
  }
  return sameRelease
}

export async function missingStableUploads(client, selected, notes, pins = policy, origin = original) {
  const claims = await assertStableRecoveryLedger(client, pins, origin)
  const uploads = pinnedUploads(pins)
  const draft = await client.ownedRelease()
  if (draft?.id !== pins.draftId || draft.tag_name !== tag || draft.target_commitish !== 'main' || draft.draft !== true
      || draft.prerelease !== false || draft.published_at !== null || draft.name !== `Fluux Messenger ${tag}` || draft.body !== notes
      || draft.assets.length !== Object.keys(uploads).length) fail('Retained Stable draft changed')
  const missing = [], reused = new Set()
  for (const artifact of selected) {
    for (const file of artifact.manifest.files) {
      if (!Object.hasOwn(uploads, file.name)) {
        missing.push({artifact, file})
        continue
      }
      const {id, producer} = uploads[file.name]
      const upload = claims.find(claim => claim.receipt?.kind === 'asset' && claim.receipt.id === id)
      const asset = draft.assets.find(asset => asset.id === id)
      if (reused.has(id) || producer !== artifact.manifest.producer
          || upload.record.request.bytes !== file.size || upload.record.request.bodySha256 !== file.sha256
          || asset?.name !== file.name || asset.state !== 'uploaded' || asset.size !== file.size || asset.digest !== `sha256:${file.sha256}`
          || !(await client(asset.url, 'GET', undefined, true)).equals(readStagedBytes(artifact, file))) {
        fail(`Retained Stable upload or receipt changed: ${file.name}`)
      }
      reused.add(id)
    }
  }
  if (reused.size !== Object.keys(uploads).length) fail('Retained Stable upload set incomplete')
  return missing
}

function verifyUpdaterFiles(selected, publicKey) {
  const files = new Map(selected.flatMap(artifact => releaseAssets(artifact.manifest.producer, tag, repository).map(({name, finalName}) =>
    [finalName, {artifact, file:artifact.manifest.files.find(file => file.name === name)}])))
  const read = name => {
    const {artifact, file} = files.get(name)
    return readStagedBytes(artifact, file)
  }
  for (const suffix of Object.values(PLATFORMS)) {
    const name = `Fluux-Messenger_${version}${suffix}`
    verifyUpdaterSignature(read(name), read(`${name}.sig`).toString('utf8'), publicKey, version)
  }
}

async function verifyHostedContext(reader, env) {
  await assertProtectedReleaseRef(reader, env, policy.source)
  const tagRef = await reader(`/git/ref/tags/${tag}`)
  if (tagRef.object?.type !== 'tag' || tagRef.object.sha !== policy.tagObject) fail('Retained Stable tag object changed')
  const main = await reader('/branches/main')
  if (main.name !== 'main' || main.protected !== true || main.commit?.sha !== env.GITHUB_WORKFLOW_SHA) {
    fail('Stable recovery writer is not the exact protected main tip')
  }
  const row = await reader(`/actions/runs/${env.GITHUB_RUN_ID}`)
  if (!matchesRun(row, env, 'main', 'in_progress')) fail('Stable recovery run identity changed')
}

async function verifyReleaseBaselines(reader, pins, published = false) {
  const metadata = await reader('/git/ref/heads/desktop-update-metadata')
  if (metadata.ref !== 'refs/heads/desktop-update-metadata' || metadata.object?.type !== 'commit'
      || metadata.object.sha !== pins.metadataHead) fail('Stable metadata baseline changed')
  if (!published) {
    const stable = await reader('/releases/latest')
    if (stable.id !== pins.stableId || stable.tag_name !== 'v0.19.0' || stable.draft !== false || stable.prerelease !== false) {
      fail('Stable latest baseline changed')
    }
  }
}

function stableWriteFence(token, pins, notes) {
  const releasePath = `/repos/${repository}/releases/${pins.draftId}`
  return {
    head: pins.ledgerHead,
    sequence: pins.ledgerSequence,
    async check(intent, claims, readTimeout) {
      const reader = githubClient(token, repository, {readTimeout})
      const completed = claims.filter(({record, receipt}) => receipt && record.scope.tag === tag)
      const published = completed.some(({record}) => record.request.path === releasePath && record.request.method === 'PATCH')
      if (intent.path === releasePath && intent.method === 'PATCH'
          && (intent.publication?.parent !== pins.metadataHead || intent.publication?.bridgeVersion !== version)) {
        fail('Stable recovery publication plan changed')
      }
      await verifyReleaseBaselines(reader, pins, published)
      const release = await reader(`/releases/${pins.draftId}`)
      const uploads = completed.filter(({record}) => record.request.host === 'uploads.github.com')
      if (release.id !== pins.draftId || release.tag_name !== tag || release.target_commitish !== 'main'
          || release.name !== `Fluux Messenger ${tag}` || release.prerelease !== false || release.draft !== !published
          || (published ? !Number.isFinite(Date.parse(release.published_at)) : release.published_at !== null)
          || release.body !== (published ? unsignedWindowsReleaseNotes(notes) : notes)
          || release.assets.length !== uploads.length || new Set(release.assets.map(({id}) => id)).size !== uploads.length) {
        fail('Retained Stable draft changed before a write')
      }
      for (const {record, receipt} of uploads) {
        const path = `/repos/${repository}/releases/assets/${receipt.id}`
        const originalName = new URL(`https://${record.request.host}${record.request.path}`).searchParams.get('name')
        const rename = completed.some(({record}) => record.request.method === 'PATCH' && record.request.path === path)
        const name = rename ? releaseAssets(record.scope.producer, tag, repository).find(asset => asset.name === originalName)?.finalName : originalName
        const asset = release.assets.find(({id}) => id === receipt.id)
        if (asset?.name !== name || asset.url !== `https://api.github.com${path}` || asset.size !== record.request.bytes
            || asset.state !== 'uploaded' || asset.digest !== `sha256:${record.request.bodySha256}`) {
          fail(`Retained Stable asset changed before a write: ${originalName}`)
        }
      }
    },
  }
}

export async function recoverStableDraft(root, archives, env, {
  pins = policy, origin = original, ledgerEnrollment = enrollment, notes, publicKey,
  verifyAndroid = verifyAndroidCandidate, unzip,
}) {
  const fence = stableWriteFence(env.GITHUB_TOKEN, pins, notes)
  const clientFor = producer => productionClient(producer, env, origin.GITHUB_WORKFLOW_SHA, ledgerEnrollment, undefined, fence)
  const publisher = clientFor('publisher')
  const work = mkdtempSync(join(env.RUNNER_TEMP, 'retained-stable-'))
  try {
    const selected = await extractArchives(resolve(root), work, archives, origin, unzip)
    const android = selected.find(({manifest}) => manifest.producer === 'android-arm64')
    const unsigned = archives.find(({producer}) => !producer)
    await verifyAndroid(unsignedAndroidApk(join(work, unsigned.name), origin), join(android.filesRoot, android.manifest.files[0].name), env)
    verifyUpdaterFiles(selected, publicKey)
    const missing = await missingStableUploads(publisher, selected, notes, pins, origin)
    console.log(`Verified ${selected.length} retained producer archives, the unsigned Android input and four updater pairs; ${missing.length} assets remain to upload.`)
    for (const {artifact, file} of missing) {
      await clientFor(artifact.manifest.producer).uploadOwned(file.name, readStagedBytes(artifact, file))
    }
    return await publishRelease(publisher, tag, {repository, publicKey, taggedNotes:notes,
      windowsInstallerSigning:'unsigned', channelsEnabled:true, bridgeVersion:version, expectedMetadataParent:pins.metadataHead})
  } finally {
    rmSync(work, {recursive:true, force:true})
  }
}

async function main(mode, root, env) {
  assertStableRecoveryDispatch(env)
  if (checkedReleaseSource(env) !== policy.source
      || checkedReleaseSource({...env, RELEASE_SOURCE_DIRECTORY:'.'}) !== env.GITHUB_WORKFLOW_SHA) fail('Stable recovery checkout changed')
  const reader = githubClient(env.GITHUB_TOKEN, repository)
  await verifyHostedContext(reader, env)
  await verifyReleaseBaselines(reader, policy)
  const archives = await bindStableRecoveryArchives(reader)
  if (mode === 'bind') {
    const fence = stableWriteFence(env.GITHUB_TOKEN, policy)
    await assertStableRecoveryLedger(productionClient('publisher', env, policy.source, enrollment, undefined, fence))
    appendFileSync(env.GITHUB_OUTPUT, `archive_ids=${archives.map(({id}) => id).join(',')}\noriginal_run=${policy.originalRun}\n`)
    return
  }
  if (mode !== 'publish' || !root) fail('Expected bind or publish with a retained Stable ZIP directory')
  const notes = readTaggedReleaseNotes(env)
  const publicKey = JSON.parse(readFileSync(join(env.RELEASE_SOURCE_DIRECTORY, 'apps/fluux/src-tauri/tauri.conf.json'), 'utf8')).plugins.updater.pubkey
  await recoverStableDraft(root, archives, env, {notes, publicKey})
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv[2], process.argv[3], process.env) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
