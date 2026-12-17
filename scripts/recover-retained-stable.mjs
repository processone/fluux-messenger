import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertProtectedReleaseRef, assertUnsignedAndroidArtifact, unsignedAndroidApk, verifyAndroidCandidate } from './android-release-run.mjs'
import { bindProducerArchives } from './release-producer-archives.mjs'
import { checkedReleaseSource, githubClient, productionClient, readTaggedReleaseNotes } from './release-production.mjs'
import { effectiveDraftClaim } from './release-write-transport.mjs'
import { readStagedArtifact, readStagedBytes } from './upload-release-artifacts.mjs'
import { PLATFORMS, releaseAssets, verifyUpdaterSignature } from './update-channel-contract.mjs'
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
const releasePath = `/repos/${repository}/releases/${policy.draftId}`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = message => { throw new Error(message) }

export function assertStableRecoveryDispatch(env) {
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REPOSITORY_ID !== repositoryId
      || env.GITHUB_JOB !== 'rename-assets' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.RELEASE_TAG !== tag
      || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_REF_PROTECTED !== 'true' || env.GITHUB_WORKFLOW_REF !== `${workflowRef}refs/heads/main`
      || env.GITHUB_RUN_ATTEMPT !== '1' || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID) || env.GITHUB_RUN_ID === policy.originalRun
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
  for (const {producer, id, digest, jobId} of archives) {
    const expected = policy.archives[producer]
    if (expected?.id !== id || `sha256:${expected.sha256}` !== digest || expected.jobId !== jobId) {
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
  return [...archives, {name:unsignedName, id:policy.unsigned.id}]
}

function extractArchives(root, work, archives) {
  const names = archives.map(({name}) => name).sort()
  if (readdirSync(root).sort().join('\n') !== names.join('\n')) fail('Retained Stable ZIP directories changed')
  for (const {name, producer} of archives) {
    const dir = join(root, name)
    if (!lstatSync(dir).isDirectory()) fail('Invalid retained Stable ZIP directory')
    const members = readdirSync(dir)
    if (members.length !== 1) fail('Expected exactly one retained Stable ZIP per directory')
    const zip = join(dir, members[0])
    const stat = lstatSync(zip)
    const expected = producer ? policy.archives[producer] : policy.unsigned
    if (!stat.isFile() || stat.size !== expected.size || sha256(readFileSync(zip)) !== expected.sha256) {
      fail(`Retained Stable ZIP bytes changed: ${name}`)
    }
    // Extract only the pinned archive bytes, never an unverified ZIP supplied by a download step.
    execFileSync('unzip', ['-q', '-n', zip, '-d', join(work, name)], {stdio:['ignore', 'ignore', 'inherit'], timeout:60_000})
  }
  return archives.filter(({producer}) => producer).map(({name, producer}) => {
    const artifact = readStagedArtifact(join(work, name), original, policy.source)
    if (artifact.manifest.producer !== producer) fail(`Retained Stable producer partition changed: ${name}`)
    return artifact
  })
}

function originalClaim(record, producer, job) {
  const {scope, workflow:writer} = record
  return String(scope.repositoryId) === repositoryId && scope.source === policy.source && scope.tag === tag
    && scope.runId === original.GITHUB_RUN_ID && scope.runAttempt === 1 && scope.producer === producer
    && writer.sha === original.GITHUB_WORKFLOW_SHA && writer.ref === original.GITHUB_WORKFLOW_REF && writer.job === job
}

export async function assertStableRecoveryLedger(client) {
  // The unmodified production reader must agree on REST and GraphQL before it returns this snapshot.
  const {headOid, sequence} = await client.verifiedLedger()
  if (headOid !== policy.ledgerHead || sequence !== policy.ledgerSequence) fail('Retained Stable ledger head changed')
  const claims = await client.records()
  const creator = effectiveDraftClaim(claims)
  if (claims.length !== Object.keys(policy.uploads).length + 1 || creator?.receipt?.id !== policy.draftId
      || creator.receipt.kind !== 'release' || !originalClaim(creator.record, 'creator', 'create-release')) {
    fail('Retained Stable draft receipts changed')
  }
  return claims
}

export async function missingStableUploads(client, selected, notes) {
  const claims = await assertStableRecoveryLedger(client)
  const draft = await client.ownedRelease()
  if (draft?.id !== policy.draftId || draft.tag_name !== tag || draft.target_commitish !== 'main' || draft.draft !== true
      || draft.prerelease !== false || draft.published_at !== null || draft.name !== `Fluux Messenger ${tag}` || draft.body !== notes
      || draft.assets.length !== Object.keys(policy.uploads).length) fail('Retained Stable draft changed')
  const missing = [], reused = new Set()
  for (const artifact of selected) {
    for (const file of artifact.manifest.files) {
      if (!Object.hasOwn(policy.uploads, file.name)) {
        missing.push({artifact, file})
        continue
      }
      const id = policy.uploads[file.name]
      const upload = claims.find(claim => claim.receipt?.kind === 'asset' && claim.receipt.id === id)
      const asset = draft.assets.find(asset => asset.id === id)
      if (reused.has(id) || !upload || !originalClaim(upload.record, artifact.manifest.producer, 'rename-assets')
          || upload.record.request.method !== 'POST' || upload.record.request.host !== 'uploads.github.com'
          || upload.record.request.path !== `${releasePath}/assets?name=${encodeURIComponent(file.name)}`
          || upload.record.request.bytes !== file.size || upload.record.request.bodySha256 !== file.sha256
          || asset?.name !== file.name || asset.state !== 'uploaded' || asset.size !== file.size || asset.digest !== `sha256:${file.sha256}`
          || !(await client(asset.url, 'GET', undefined, true)).equals(readStagedBytes(artifact, file))) {
        fail(`Retained Stable upload or receipt changed: ${file.name}`)
      }
      reused.add(id)
    }
  }
  if (reused.size !== Object.keys(policy.uploads).length) fail('Retained Stable upload set incomplete')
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
  const metadata = await reader('/git/ref/heads/desktop-update-metadata')
  const stable = await reader('/releases/latest')
  if (metadata.ref !== 'refs/heads/desktop-update-metadata' || metadata.object?.type !== 'commit'
      || metadata.object.sha !== policy.metadataHead || stable.id !== policy.stableId || stable.tag_name !== 'v0.19.0'
      || stable.draft !== false || stable.prerelease !== false) fail('Stable or metadata baseline changed')
}

async function main(mode, root, env) {
  assertStableRecoveryDispatch(env)
  if (checkedReleaseSource(env) !== policy.source
      || checkedReleaseSource({...env, RELEASE_SOURCE_DIRECTORY:'.'}) !== env.GITHUB_WORKFLOW_SHA) fail('Stable recovery checkout changed')
  const reader = githubClient(env.GITHUB_TOKEN, repository)
  await verifyHostedContext(reader, env)
  const archives = await bindStableRecoveryArchives(reader)
  const publisher = productionClient('publisher', env, policy.source)
  if (mode === 'bind') {
    await assertStableRecoveryLedger(publisher)
    appendFileSync(env.GITHUB_OUTPUT, `archive_ids=${archives.map(({id}) => id).join(',')}\noriginal_run=${policy.originalRun}\n`)
    return
  }
  if (mode !== 'publish' || !root) fail('Expected bind or publish with a retained Stable ZIP directory')
  const work = mkdtempSync(join(env.RUNNER_TEMP, 'retained-stable-'))
  try {
    const selected = extractArchives(resolve(root), work, archives)
    const android = selected.find(({manifest}) => manifest.producer === 'android-arm64')
    verifyAndroidCandidate(unsignedAndroidApk(join(work, unsignedName), original), join(android.filesRoot, android.manifest.files[0].name), env)
    const notes = readTaggedReleaseNotes(env)
    const publicKey = JSON.parse(readFileSync(join(env.RELEASE_SOURCE_DIRECTORY, 'apps/fluux/src-tauri/tauri.conf.json'), 'utf8')).plugins.updater.pubkey
    verifyUpdaterFiles(selected, publicKey)
    const missing = await missingStableUploads(publisher, selected, notes)
    await verifyHostedContext(reader, env)
    await assertStableRecoveryLedger(publisher)
    console.log(`Verified ${selected.length} retained producer archives, the unsigned Android input and four updater pairs; ${missing.length} assets remain to upload.`)
    for (const {artifact, file} of missing) {
      const producer = productionClient(artifact.manifest.producer, env, policy.source)
      await producer.uploadOwned(file.name, readStagedBytes(artifact, file))
    }
    await verifyHostedContext(reader, env)
    await publishRelease(publisher, tag, {repository, publicKey, taggedNotes:notes,
      windowsInstallerSigning:'unsigned', channelsEnabled:true, bridgeVersion:version})
  } finally {
    rmSync(work, {recursive:true, force:true})
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv[2], process.argv[3], process.env) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
