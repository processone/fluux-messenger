import { appendFileSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedReleaseSource, productionClient } from './release-production.mjs'
import { archiveBinding, bindProducerArchives } from './release-producer-archives.mjs'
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

async function publisherReader(env, enrollment, tagRulesetId) {
  if (env.DESKTOP_UPDATE_METADATA_CONTINUATION === 'true') throw new Error('Metadata continuation cannot upload release artifacts')
  if (env.GITHUB_JOB !== 'rename-assets') throw new Error('Producer uploads require the ordinary release publisher')
  assertWindowsInstallerSigning(env.RELEASE_TAG, env.GITHUB_REPOSITORY, env.WINDOWS_INSTALLER_SIGNING)
  const source = checkedReleaseSource(env)
  if (source !== env.RELEASE_COMMIT) throw new Error('Release source does not match the creator output')
  const reader = productionClient('publisher', env, source, enrollment)
  await assertProtectedReleaseRef(reader, env, source, tagRulesetId)
  return { reader, source }
}

export async function uploadReleaseArtifacts(root, env = process.env, {
  verifyAndroid = (path, context) => verifyAndroidCandidate(unsignedAndroidApk(context.ANDROID_UNSIGNED_INPUT, context), path, context),
  enrollment, tagRulesetId,
} = {}) {
  const { reader, source } = await publisherReader(env, enrollment, tagRulesetId)
  const archives = await bindProducerArchives(reader, env)
  if (env.PRODUCER_ARCHIVE_BINDING !== archiveBinding(archives)) throw new Error('Producer archive binding changed since download')
  const selected = selectStagedArtifacts(root, archives, env, source)
  const android = selected.find(artifact => artifact.manifest.producer === 'android-arm64')
  if (android) {
    const [apk] = android.manifest.files
    if (String(android.manifest.runAttempt) !== env.ANDROID_SIGN_ATTEMPT || apk.sha256 !== env.ANDROID_SIGNED_SHA256) {
      throw new Error('Signed Android artifact binding mismatch')
    }
    await verifyAndroid(join(android.filesRoot, apk.name), env)
  }
  await assertReusableDraft(reader, selected)
  // Every remaining send still requires a new protected claim; preflight cannot authorize a write.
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

function selectStagedArtifacts(root, archives, env, source) {
  directory(root)
  if (readdirSync(root).sort().join('\n') !== archives.map(archive => archive.name).sort().join('\n')) {
    throw new Error('Bound producer artifact missing or unexpected')
  }
  return archives.map(({ name, producer, attempt }) => {
    const artifact = readStagedArtifact(join(root, name), env, source)
    if (artifact.manifest.producer !== producer || artifact.manifest.runAttempt !== attempt) {
      throw new Error('Artifact manifest does not match the bound producer execution')
    }
    return artifact
  })
}

async function assertReusableDraft(reader, selected) {
  // A fresh protected read stops even if a lost write response left matching bytes visible on the draft.
  await reader.verifiedLedger()
  const draft = await reader.ownedRelease()
  if (draft?.draft !== true) throw new Error('Owned draft required for producer uploads')
  const files = new Map(selected.flatMap(({ manifest }) => manifest.files.map(file => [file.name, { ...file, producer: manifest.producer }])))
  const records = await reader.records()
  const seen = new Set()
  for (const { record, receipt } of records) {
    if (record.request.host !== 'uploads.github.com' || record.scope.producer === 'publisher') continue
    const name = new URL(`https://uploads.github.com${record.request.path}`).searchParams.get('name')
    const file = files.get(name)
    if (!file || seen.has(name) || record.scope.producer !== file.producer || record.request.bodySha256 !== file.sha256
        || record.request.bytes !== file.size || !draft.assets.some(asset => asset.id === receipt.id)) {
      throw new Error(`Owned producer asset does not match staged bytes: ${name}`)
    }
    seen.add(name)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const env = process.env
    if (process.argv[2] === 'bind') {
      const { reader } = await publisherReader(env)
      const archives = await bindProducerArchives(reader, env)
      for (const archive of archives) console.log(`${archive.producer}: attempt ${archive.attempt}, job ${archive.jobId}, archive ${archive.id}`)
      appendFileSync(env.GITHUB_OUTPUT, `archive_ids=${archives.map(({ id }) => id).join(',')}\narchive_binding=${archiveBinding(archives)}\n`)
    } else await uploadReleaseArtifacts(resolve(process.argv[2]), env)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
