import { appendFileSync, closeSync, createReadStream, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertTaggedReleaseNotes, checkedReleaseSource, productionClient, readTaggedReleaseNotes } from './release-production.mjs'
import { publishProductionRelease } from './rename-release-assets.js'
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

function preparedBinding(selected, env) {
  return digest(Buffer.from(JSON.stringify([env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT,
    selected.map(({ manifest }) => manifest).sort((a,b) => a.producer.localeCompare(b.producer))])))
}

async function prepareReleaseArtifacts(root, output, env, {
  verifyAndroid = (path, context) => verifyAndroidCandidate(unsignedAndroidApk(context.ANDROID_UNSIGNED_INPUT, context), path, context),
  unzip = (args, options) => execFileSync('unzip', args, options),
  enrollment, tagRulesetId,
} = {}) {
  const { reader, source } = await publisherReader(env, enrollment, tagRulesetId)
  if (await reader.slimDraft()) {
    const release = await reader.ownedRelease()
    if (release?.draft !== true) throw new Error('Owned draft required for producer preparation')
    assertTaggedReleaseNotes(release, readTaggedReleaseNotes(env), env.RELEASE_TAG, reader.repository)
    await reader.assertTransitionCapacity()
  }
  const archives = await bindProducerArchives(reader, env)
  if (env.PRODUCER_ARCHIVE_BINDING !== archiveBinding(archives)) throw new Error('Producer archive binding changed since download')
  const selected = await selectStagedArtifacts(root, output, archives, env, source, unzip)
  const android = selected.find(artifact => artifact.manifest.producer === 'android-arm64')
  if (android) {
    const [apk] = android.manifest.files
    if (String(android.manifest.runAttempt) !== env.ANDROID_SIGN_ATTEMPT || apk.sha256 !== env.ANDROID_SIGNED_SHA256) {
      throw new Error('Signed Android artifact binding mismatch')
    }
    await verifyAndroid(join(android.filesRoot, apk.name), env)
  }
  return preparedBinding(selected, env)
}

async function sendPreparedReleaseArtifacts(output, binding, env, {
  enrollment, tagRulesetId, publish = publishProductionRelease,
} = {}) {
  const { reader, source } = await publisherReader(env, enrollment, tagRulesetId)
  directory(output)
  const selected = readdirSync(output).map(name => readStagedArtifact(join(output, name), env, source))
  if (preparedBinding(selected, env) !== binding) throw new Error('Verified producer staging changed before upload')
  const slim = await reader.slimDraft()
  if (slim) {
    if ((await reader.ownedRelease())?.draft === false) return false
    await reader.beginSlimUploads()
    for (const artifact of selected) {
      const files = releaseAssets(artifact.manifest.producer, env.RELEASE_TAG, env.GITHUB_REPOSITORY)
      for (const file of artifact.manifest.files) {
        const { finalName } = files.find(item => item.name === file.name)
        await reader.uploadOwned(finalName, readStagedBytes(artifact, file))
      }
    }
    await publish(reader, env.RELEASE_TAG, env)
    return true
  }
  if (!await assertReusableRelease(reader, selected)) return false
  // Every remaining send still requires a new protected claim; preflight cannot authorize a legacy write.
  for (const artifact of selected) {
    const client = productionClient(artifact.manifest.producer, env, source, enrollment)
    for (const file of artifact.manifest.files) await client.uploadOwned(file.name, readStagedBytes(artifact, file))
  }
  return false
}

export async function uploadReleaseArtifacts(root, env = process.env, options) {
  const output = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'fluux-producer-'))
  try {
    const binding = await prepareReleaseArtifacts(root, output, env, options)
    return await sendPreparedReleaseArtifacts(output, binding, env, options)
  } finally { rmSync(output, { recursive:true, force:true }) }
}

export function readStagedBytes(artifact, file) {
  const bytes = readFileSync(join(artifact.filesRoot, file.name))
  if (bytes.length !== file.size || digest(bytes) !== file.sha256) throw new Error('Staged artifact changed before upload')
  return bytes
}

async function selectStagedArtifacts(root, output, archives, env, source, unzip) {
  directory(root)
  if (readdirSync(root).sort().join('\n') !== archives.map(archive => archive.name).sort().join('\n')) {
    throw new Error('Bound producer artifact missing or unexpected')
  }
  const selected = []
  for (const { name, producer, attempt, id, digest: expectedDigest, size } of archives) {
    const expected = ['manifest.json', ...releaseAssets(producer, env.RELEASE_TAG, env.GITHUB_REPOSITORY).map(file => `files/${file.name}`)]
    const destination = await extractBoundArchive(root, output, {name, id, digest:expectedDigest, size}, expected, unzip)
    const artifact = readStagedArtifact(destination, env, source)
    if (artifact.manifest.producer !== producer || artifact.manifest.runAttempt !== attempt) {
      throw new Error('Artifact manifest does not match the bound producer execution')
    }
    selected.push(artifact)
  }
  return selected
}

export async function extractBoundArchive(root, output, {name, id, digest:expectedDigest, size}, expected,
  unzip = (args, options) => execFileSync('unzip', args, options)) {
  const folder = join(root, name)
  directory(folder)
  const members = readdirSync(folder)
  if (members.length !== 1) throw new Error(`Bound producer ZIP missing or unexpected: ${id}`)
  const zip = join(folder, members[0])
  if (regular(zip).size !== size) throw new Error(`Bound producer ZIP size mismatch: ${id}`)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(zip)) hash.update(chunk)
  if (`sha256:${hash.digest('hex')}` !== expectedDigest) throw new Error(`Bound producer ZIP digest mismatch: ${id}`)

  const entries = unzip(['-Z1', zip], { encoding: 'utf8', timeout: 60_000, maxBuffer: 65_536 })
    .replace(/\r?\n$/, '').split(/\r?\n/)
  const files = expected.some(member => member.startsWith('files/')) ? entries.filter(entry => entry !== 'files/') : entries
  if (entries.length - files.length > 1 || files.sort().join('\n') !== expected.slice().sort().join('\n')) {
    throw new Error(`Bound producer ZIP members unexpected: ${id}`)
  }
  const destination = join(output, name)
  mkdirSync(destination)
  if (expected.some(member => member.startsWith('files/'))) mkdirSync(join(destination, 'files'))
  // Stream only expected members to files we opened, never to paths or links selected by the ZIP.
  for (const member of expected) {
    const fd = openSync(join(destination, member), 'wx')
    try { unzip(['-p', zip, member], { stdio: ['ignore', fd, 'inherit'], timeout: 120_000 }) }
    finally { closeSync(fd) }
  }
  return destination
}

async function assertReusableRelease(reader, selected) {
  // A fresh protected read stops even if a lost write response left matching bytes visible on the release.
  await reader.verifiedLedger()
  const release = await reader.ownedRelease()
  if (typeof release?.draft !== 'boolean') throw new Error('Owned release required for producer uploads')
  const files = new Map(selected.flatMap(({ manifest }) => manifest.files.map(file => [file.name, { ...file, producer: manifest.producer }])))
  const records = await reader.records()
  const seen = new Set()
  for (const { record, receipt } of records) {
    if (record.request.host !== 'uploads.github.com' || record.scope.producer === 'publisher') continue
    const name = new URL(`https://uploads.github.com${record.request.path}`).searchParams.get('name')
    const file = files.get(name)
    const asset = release.assets.find(item => item.id === receipt.id)
    if (!file || seen.has(name) || record.scope.producer !== file.producer || record.request.bodySha256 !== file.sha256
        || record.request.bytes !== file.size || !asset) {
      throw new Error(`Owned producer asset does not match staged bytes: ${name}`)
    }
    if (!release.draft) {
      const bytes = await reader(asset.url, 'GET', undefined, true)
      if (bytes.length !== file.size || digest(bytes) !== file.sha256) throw new Error(`Owned producer asset readback mismatch: ${name}`)
    }
    seen.add(name)
  }
  // The creator's output may still say draft on a publisher-only rerun, after publication has its own receipt.
  if (!release.draft && seen.size !== files.size) throw new Error('Published release is missing a producer receipt')
  return release.draft
}

export async function runUploadCommand([command, input, output], env = process.env, options = {}) {
  const writeOutput = value => appendFileSync(env.GITHUB_OUTPUT, `${value}\n`)
  if (command === 'inspect') {
    const reader = productionClient('publisher', env, checkedReleaseSource(env), options.enrollment)
    if (await reader.slimDraft() && (await reader.ownedRelease())?.draft === false) writeOutput('slim_published=true')
  } else if (command === 'bind') {
    const { reader } = await publisherReader(env, options.enrollment, options.tagRulesetId)
    const archives = await bindProducerArchives(reader, env)
    for (const archive of archives) console.log(`${archive.producer}: attempt ${archive.attempt}, job ${archive.jobId}, archive ${archive.id}`)
    writeOutput(`archive_ids=${archives.map(({ id }) => id).join(',')}\narchive_binding=${archiveBinding(archives)}`)
  } else if (command === 'prepare') {
    mkdirSync(output, {mode:0o700})
    try { writeOutput(`staging_binding=${await prepareReleaseArtifacts(input, output, env, options)}`) }
    catch (error) { rmSync(output, {recursive:true, force:true}); throw error }
  } else if (command === 'send') {
    if (await sendPreparedReleaseArtifacts(input, env.PRODUCER_STAGING_BINDING, env, options)) writeOutput('published_in_upload_step=true')
  } else throw new Error('Unknown release upload command')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runUploadCommand(process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
