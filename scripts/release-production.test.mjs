import { test } from 'node:test'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, appendFileSync, existsSync, copyFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { releaseLedgerProvider } from './fixtures/release-ledger-provider.mjs'
import { portableArchive, runnerArchive } from './fixtures/publisher-archive.mjs'
import { releaseWriteIntent } from './release-write-transport.mjs'
import { productionClient } from './release-production.mjs'
import { createReleaseDraft } from './create-release-draft.mjs'
import { completeManifest, releaseAssets, releaseIdentity } from './update-channel-contract.mjs'
import { stageReleaseArtifacts } from './stage-release-artifacts.mjs'
import { readStagedArtifact, runUploadCommand, uploadReleaseArtifacts } from './upload-release-artifacts.mjs'
import { archiveBinding, bindProducerArchives } from './release-producer-archives.mjs'
import { getNewName } from './release-asset-names.mjs'
import { publishRelease } from './rename-release-assets.js'
import { assertStableRecoveryDispatch, assertStableRecoveryLedger, bindStableRecoveryArchives, missingStableUploads, recoverStableDraft } from './recover-retained-stable.mjs'
import { verifyBetaFirstState } from './beta-first-publisher.mjs'
import { createDisposableSigner } from './fixtures/updater-signer.mjs'
import deletedDraftHistory from './fixtures/deleted-beta-draft-receipt.json' with { type: 'json' }
import stableRerun from './fixtures/stable-publisher-rerun-hosted.json' with { type: 'json' }

// These are opaque transport bytes, not qualified native installers or signatures.
const fixtureBytes = readFileSync(new URL('../apps/fluux/src-tauri/nse-openpgp/tests/fixtures/ca.pem', import.meta.url))
// Intent: the approved release plan adds Android to the existing nine producer partitions.
const required = {
  creator:{job:'create-release',name:'Create Release',files:['fluux-messenger-0.19.1-source.tar.gz']},
  'macos-aarch64':{job:'build-macos',name:'Build macOS (aarch64)',files:['Fluux.Messenger_0.19.1_aarch64.dmg','Fluux.Messenger_0.19.1_aarch64.app.tar.gz','Fluux.Messenger_0.19.1_aarch64.app.tar.gz.sig']},
  'macos-x86_64':{job:'build-macos',name:'Build macOS (x86_64)',files:['Fluux.Messenger_0.19.1_x64.dmg','Fluux.Messenger_0.19.1_x64.app.tar.gz','Fluux.Messenger_0.19.1_x64.app.tar.gz.sig']},
  windows:{job:'build-windows',name:'Build Windows',files:['Fluux.Messenger_0.19.127_x64-setup.exe','Fluux.Messenger_0.19.127_x64-setup.exe.sig','Fluux.Messenger_0.19.127_x64_en-US.msi','Fluux.Messenger_0.19.127_x64_en-US.msi.sig']},
  'linux-aarch64':{job:'build-linux',name:'Build Linux (aarch64)',files:['Fluux-Messenger_0.19.1_Linux_arm64.tar.gz','Fluux-Messenger_0.19.1_Linux_arm64.deb','Fluux-Messenger_0.19.1_Linux_arm64.flatpak']},
  'linux-x86_64':{job:'build-linux',name:'Build Linux (x86_64)',files:['Fluux-Messenger_0.19.1_Linux_x64.tar.gz','Fluux-Messenger_0.19.1_Linux_x64.deb','Fluux-Messenger_0.19.1_Linux_x64.flatpak']},
  'rpm-aarch64':{job:'build-linux-rpm',name:'Build Linux RPM (aarch64)',files:['Fluux-Messenger_0.19.1_Linux_arm64.rpm']},
  'rpm-x86_64':{job:'build-linux-rpm',name:'Build Linux RPM (x86_64)',files:['Fluux-Messenger_0.19.1_Linux_x64.rpm']},
  web:{job:'build-web',name:'Build Web Static Assets',files:['fluux-messenger-0.19.1-web.zip']},
  'android-arm64':{job:'sign-android',name:'Sign Android ARM64 release',files:['Fluux-Messenger_0.19.1_Android_arm64.apk']},
}
const apkName = required['android-arm64'].files[0]
const notes = 'Stable release with channel selection.'
const betaNotes = 'First opt-in desktop Beta with channel selection.'
const windowsWarning = '**Windows installer warning:** The MSI and NSIS installers are not Authenticode-signed. Windows will show an unsigned-publisher warning. Fluux still verifies Tauri updater signatures for both installers.'
const betaNotesWithWarning = `${betaNotes}\n\n${windowsWarning}\n`
const stableNotesWithLinks = `## What's New in v0.19.1\n\n### Fixed\n\n- ${notes}\n\n---\n[Full Changelog](https://github.com/processone/fluux-messenger/blob/main/CHANGELOG.md)\n`
function releaseWorkflow() {
  const require = createRequire(import.meta.url)
  const {parse} = createRequire(require.resolve('patch-package/package.json'))('yaml')
  return parse(readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8'))
}
function evaluateBinding(binding, scope, context) {
  const match = /^\$\{\{ (.+) \}\}$/.exec(binding)
  assert.ok(match, binding)
  const expression = match[1].replace(/\.([a-z]+(?:-[a-z]+)+)/g, (_, key) => `[${JSON.stringify(key)}]`)
  return new Function(scope, `return (${expression})`)(context)
}
function metadataDispatchEnv(writer) {
  const {env} = releaseWorkflow()
  const inputs = {resume_metadata:true, metadata_writer:writer}
  return Object.fromEntries(['DESKTOP_UPDATE_METADATA_CONTINUATION','DESKTOP_UPDATE_METADATA_WRITER'].map(key =>
    [key,evaluateBinding(env[key], 'inputs', inputs)]))
}
function creatorJobOutputs(workflow, output) {
  const outputs = Object.fromEntries(readFileSync(output, 'utf8').trimEnd().split('\n').map(line => line.split('=')))
  return Object.fromEntries(Object.entries(workflow.jobs['create-release'].outputs).map(([name,binding]) =>
    [name,evaluateBinding(binding, 'steps', {check_prerelease:{outputs}})]))
}
function selectedWindowsSteps(workflow, outputs) {
  return workflow.jobs['build-windows'].steps.filter(step => !step.if || evaluateBinding(
    '${{ ' + step.if.replace('always()', 'true') + ' }}', 'needs', {'create-release':{outputs}}))
}
function completedWindowsSigning(workflow, build) {
  const steps = {[build.id]:{outcome:'success'}}
  for (const id of ['unsigned_windows', 'signed_windows']) steps[id] ??= {outcome:'skipped'}
  const installer_signing = evaluateBinding(workflow.jobs['build-windows'].outputs.installer_signing, 'steps', steps)
  const binding = workflow.jobs['rename-assets'].env.WINDOWS_INSTALLER_SIGNING
  return evaluateBinding(binding, 'needs', {'build-windows':{outputs:{installer_signing}}})
}
const protectedOptions = provider => ({enrollment:provider.enrollment, tagRulesetId:provider.tagRulesetId})
// Release writers run only on Ubuntu, as the writer guard test asserts. Windows has no /bin/bash, and Git for Windows'
// MSYS gpgv refuses any keyring path containing ':' (a drive letter), so writer-only checks skip there.
const ubuntuWriterOnly = process.platform === 'win32' ? 'Release writers run only on Ubuntu' : false
function context(provider, job = 'create-release', scope) {
  const args = provider.argumentsFor(scope)
  return { PATH: process.env.PATH, GITHUB_REPOSITORY: args.enrollment.repository,
    GITHUB_REPOSITORY_ID: String(args.enrollment.repositoryId), RELEASE_TAG: args.scope.tag,
    GITHUB_RUN_ID: args.scope.runId, GITHUB_RUN_ATTEMPT: String(args.scope.runAttempt),
    GITHUB_WORKFLOW_REF: args.workflow.ref, GITHUB_WORKFLOW_SHA: args.workflow.sha,
    GITHUB_JOB: job, GITHUB_TOKEN: args.token, RELEASE_COMMIT:args.scope.source,
    GITHUB_EVENT_NAME:'push', GITHUB_REF:`refs/tags/${args.scope.tag}`, GITHUB_REF_PROTECTED:'true' }
}
const client = (provider, producer = 'creator', job = 'create-release') => productionClient(producer, context(provider, job), provider.scope.source, provider.enrollment)
async function create(provider) { return createReleaseDraft(client(provider), provider.scope.tag, notes) }
const attempts = provider => provider.observed.releaseRequests.length

function actionResponses(rows) {
  const run = `/actions/runs/${rows['run-1'].id}`
  return new Map([
    [`${run}/attempts/1`, rows['run-1']], [`${run}/attempts/2`, rows['run-2']],
    [`${run}/attempts/1/jobs?per_page=100&page=1`, rows['jobs-1']],
    [`${run}/attempts/2/jobs?per_page=100&page=1`, rows['jobs-2']],
    [`${run}/artifacts?per_page=100&page=1`, rows.artifacts],
  ])
}

function replayPublisherActions(provider, env, {android = true, archiveTool} = {}) {
  const rows = structuredClone(stableRerun)
  const run = { id:Number(env.GITHUB_RUN_ID), head_sha:env.GITHUB_WORKFLOW_SHA, head_branch:env.RELEASE_TAG,
    repository:{id:provider.enrollment.repositoryId}, head_repository:{id:provider.enrollment.repositoryId} }
  Object.assign(rows['run-1'], run)
  Object.assign(rows['run-2'], run)
  for (const { jobs } of [rows['jobs-1'], rows['jobs-2']]) {
    for (const job of jobs) Object.assign(job, {run_id:run.id, head_sha:run.head_sha})
  }
  const producers = Object.keys(required).filter(producer => producer !== 'android-arm64' || android)
  const prefix = `release-${stableRerun['run-1'].id}-1-`
  const archives = producers.map(producer => rows.artifacts.artifacts.find(artifact => artifact.name === prefix + producer))
  for (const [index, artifact] of archives.entries()) {
    Object.assign(artifact, {name:`release-${run.id}-1-${producers[index]}`, expires_at:'2099-12-24T00:00:00Z',
      workflow_run:{id:run.id, head_sha:run.head_sha, head_branch:run.head_branch,
        repository_id:run.repository.id, head_repository_id:run.head_repository.id}})
  }
  rows.artifacts = {artifacts:archives, total_count:archives.length}
  provider.observed.actions = actionResponses(rows)
  if (archiveTool) {
    for (const archive of archives) {
      const root = join(provider.scratch, 'release-staged', archive.name)
      const zip = archiveTool.create(root)
      archive.size_in_bytes = zip.length
      archive.digest = `sha256:${createHash('sha256').update(zip).digest('hex')}`
      provider.observed.actions.set(`/actions/artifacts/${archive.id}/zip`, zip)
    }
  }
}

async function downloadPublisherArchives(provider, env, {android = true, archiveTool = portableArchive} = {}) {
  replayPublisherActions(provider, env, {android, archiveTool})
  const reader = client(provider, 'publisher', 'rename-assets')
  const selected = await bindProducerArchives(reader, env)
  const root = join(provider.scratch, 'release-inputs')
  rmSync(root, {recursive:true, force:true})
  for (const {id, name} of selected) {
    const dir = join(root, name)
    mkdirSync(dir, {recursive:true})
    // The pinned download action uses this name when the blob response has no Content-Disposition.
    writeFileSync(join(dir, 'artifact'), await reader(`/actions/artifacts/${id}/zip`, 'GET', undefined, true))
  }
  return archiveBinding(selected)
}

function stagePublisherFiles(provider, bytesFor, {android = true} = {}) {
  mkdirSync('release-staged')
  for (const [producer, {job, files}] of Object.entries(required)) {
    if (!android && producer === 'android-arm64') continue
    const directory = join('producer-input', producer)
    mkdirSync(directory, {recursive:true})
    const paths = files.map(name => {
      const path = join(directory, name)
      writeFileSync(path, bytesFor(name))
      return path
    })
    const env = context(provider, job)
    stageReleaseArtifacts(producer, paths, env)
    renameSync(join('release-stage', producer), join('release-staged', `release-${env.GITHUB_RUN_ID}-1-${producer}`))
  }
}

async function assertPublishedNotesDriftRejected(provider, publisher, options, changedNotes) {
  const {tag} = provider.scope
  const release = provider.observed.release
  const previous = release.body
  const writes = provider.observed.writeAttempts.length
  const metadata = provider.metadataHead
  release.body = changedNotes
  try {
    await assert.rejects(createReleaseDraft(client(provider), tag, options.taggedNotes), /notes do not match publication receipt/)
    await assert.rejects(publishRelease(publisher, tag, options), /notes do not match publication receipt/)
    assert.equal(provider.observed.writeAttempts.length, writes)
    assert.equal(provider.metadataHead, metadata)
    assert.equal(release.body, changedNotes)
  } finally { release.body = previous }
}

// Intent: the production creator resumes only its acknowledged release ID, never a matching listing.
test('actual production creator returns its owned draft and reruns without another mutation', async t => {
  const provider = await releaseLedgerProvider(t)
  const created = await create(provider)
  assert.equal(created.releaseId, 463729693)
  assert.equal(created.alreadyPublished, false)
  assert.equal(attempts(provider), 1)
  assert.deepEqual(await create(provider), created)
  assert.equal(attempts(provider), 1)
  assert.equal(provider.observed.ledgerAppends.length, 3)
})

// Intent: the reviewed dispatch input must reach the actual draft command without authorizing other mutations.
test('Deleted Beta draft: workflow opt-in reaches the creator command and exports the new ID', {
  skip: ubuntuWriterOnly || (process.platform !== 'linux' && spawnSync('gpgv', ['--version']).status !== 0 ? 'GnuPG required for the captured signatures' : false),
}, async t => {
  const { scope: { tag, source }, request } = JSON.parse(deletedDraftHistory[0].commit.message.split('\n\n')[1])
  const { receipt } = JSON.parse(deletedDraftHistory.at(-1).commit.message.split('\n\n')[1])
  const workflow = releaseWorkflow()
  const step = workflow.jobs['create-release'].steps.find(step => step.id === 'check_prerelease')
  const dispatch = workflow.on.workflow_dispatch.inputs
  assert.equal(dispatch.replace_deleted_beta_draft.default, false)
  assert.equal(step.run, 'node scripts/create-release-draft.mjs')
  const provider = await releaseLedgerProvider(t, { tag, deletedDraft: true })
  provider.checkoutDeletedDraftSource()
  const output = join(provider.scratch, 'replacement.output')
  const env = { ...context(provider), GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    RELEASE_SOURCE_DIRECTORY: provider.scratch, GITHUB_OUTPUT: output }
  const invoke = replace => {
    const inputs = { tag, replace_deleted_beta_draft: replace, resume_metadata: false }
    const binding = value => evaluateBinding(value, 'inputs', inputs)
    return provider.invoke(Buffer.alloc(0), {}, { withTagRules: true, creatorEnv: { ...env,
      DESKTOP_UPDATE_METADATA_CONTINUATION: binding(workflow.env.DESKTOP_UPDATE_METADATA_CONTINUATION),
      REPLACE_DELETED_BETA_DRAFT: binding(step.env.REPLACE_DELETED_BETA_DRAFT),
    } })
  }
  const off = await invoke(false)
  assert.equal(off.exitCode, 1, off.stderr)
  assert.match(off.stderr, /Release read failed: 404/)
  assert.equal(existsSync(output), false)
  assert.deepEqual(provider.observed.writeAttempts, [])

  const on = await invoke(true)
  assert.equal(on.exitCode, 0, on.stderr)
  const outputs = creatorJobOutputs(workflow, output)
  assert.equal(outputs.release_id, String(receipt.id + 1))
  assert.equal(outputs.release_commit, source)
  assert.equal(outputs.is_prerelease, 'true')
  assert.equal(outputs.already_published, 'false')
  const mutations = provider.observed.writeAttempts.map(({ method, path }) => `${method} ${path}`)
  assert.deepEqual(mutations, ['POST /graphql', 'POST /graphql', `POST ${request.path}`, 'POST /graphql'])
  assert.deepEqual(provider.observed.ledgerAppends.map(({ record }) => record.type), ['reservation', 'claim', 'receipt'])
  assert.equal(provider.observed.writeAttempts[2].bodyDigest, request.bodySha256)
  assert.equal(provider.observed.release.draft, true)
  assert.equal(provider.observed.release.published_at, null)
  t.diagnostic(JSON.stringify({ optInOffMutations: 0, optInOnMutations: mutations, releaseId: outputs.release_id,
    source: outputs.release_commit, privateDraft: provider.observed.release.draft }))
})

test('a producer job cannot invoke the production draft creator', async t => {
  const provider = await releaseLedgerProvider(t)
  await assert.rejects(createReleaseDraft(client(provider, 'creator', 'build-windows'), provider.scope.tag, notes), { code: 'ledger-creator-scope-invalid' })
  assert.equal(attempts(provider), 0)
  assert.equal(provider.observed.ledgerAppends.length, 0)
})

test('creator refuses an existing unowned draft rather than adopting it', async t => {
  const provider = await releaseLedgerProvider(t)
  await fetch(`https://api.github.com/repos/${provider.enrollment.repository}/releases`, {
    method: 'POST', body: JSON.stringify({ tag_name: provider.scope.tag, draft: true, prerelease: false, body: notes }),
  })
  await assert.rejects(create(provider), /unowned|not owned|ownership|receipt/i)
  assert.equal(attempts(provider), 1)
  assert.equal(provider.observed.ledgerAppends.length, 0)
})

// Intent: upload recovery binds the receipt-owned asset ID to its exact original bytes.
test('production uploader reuses a completed upload and rejects changed bytes', async t => {
  const provider = await releaseLedgerProvider(t)
  await create(provider)
  const uploader = client(provider, 'creator', 'rename-assets')
  const name = 'fluux-messenger-0.19.1-source.tar.gz'
  const asset = await uploader.uploadOwned(name, fixtureBytes)
  assert.equal(asset.id, 813817235)
  assert.equal((await uploader.uploadOwned(name, fixtureBytes)).id, asset.id)
  await assert.rejects(uploader.uploadOwned(name, Buffer.concat([fixtureBytes, Buffer.from('\n')])), /bytes changed/)
  assert.equal(attempts(provider), 2)
  assert.equal(provider.observed.ledgerAppends.length, 6)
})

// Intent: the approved uploader repair verifies newly delivered bytes and never reuploads an acknowledged bad delivery.
test('new upload and completed resume reject different delivered bytes without repeating the write', async t => {
  const provider = await releaseLedgerProvider(t)
  await create(provider)
  provider.mode('corrupt-upload-readback')
  const name = 'fluux-messenger-0.19.1-source.tar.gz'
  await assert.rejects(client(provider, 'creator', 'rename-assets').uploadOwned(name, fixtureBytes), /Owned asset readback mismatch/)
  assert.equal(attempts(provider), 2)
  provider.mode('success')
  await assert.rejects(client(provider, 'creator', 'rename-assets').uploadOwned(name, fixtureBytes), /Owned asset readback mismatch/)
  assert.equal(attempts(provider), 2)
})

test('a matching unreceipted asset blocks the production uploader', async t => {
  const provider = await releaseLedgerProvider(t)
  await create(provider)
  await fetch(`https://uploads.github.com/repos/${provider.enrollment.repository}/releases/463729693/assets?name=fluux-messenger-0.19.1-source.tar.gz`, {
    method: 'POST', body: fixtureBytes,
  })
  await assert.rejects(client(provider, 'creator', 'rename-assets').uploadOwned('fluux-messenger-0.19.1-source.tar.gz', fixtureBytes), /Unowned release asset/)
  assert.equal(attempts(provider), 2)
  assert.equal(provider.observed.ledgerAppends.length, 3)
})

test('receipted rename retains the original upload identity without delete or replacement', async t => {
  const provider = await releaseLedgerProvider(t)
  await create(provider)
  const uploader = client(provider, 'creator', 'rename-assets')
  const asset = await uploader.uploadOwned('fluux-messenger-0.19.1-source.tar.gz', fixtureBytes)
  await client(provider, 'publisher', 'rename-assets')(`/releases/assets/${asset.id}`, 'PATCH', { name: 'Fluux-Messenger_0.19.1_source.tar.gz' })
  const recovered = await uploader.uploadOwned('fluux-messenger-0.19.1-source.tar.gz', fixtureBytes)
  assert.equal(recovered.id, 813817235)
  assert.equal(recovered.name, 'Fluux-Messenger_0.19.1_source.tar.gz')
  assert.equal(attempts(provider), 3)
  assert.equal(provider.observed.releaseRequests.some(request => request.method === 'DELETE'), false)
})

test('lost creation response keeps the actual production creator held on a fresh invocation', async t => {
  const provider = await releaseLedgerProvider(t)
  provider.mode('lost-release-response')
  await assert.rejects(create(provider), { code: 'write-transport-unknown' })
  provider.mode('success')
  await assert.rejects(create(provider), /unresolved operation/)
  assert.equal(attempts(provider), 1)
  assert.equal(provider.observed.ledgerAppends.length, 2)
})

// First Beta recovery must use the reviewed staging CLI without letting it substitute the tagged checkout's Git identity.
test('Windows staging binds the checked-out source and both installer/signature formats', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'windows-stage-'))
  t.after(() => rmSync(scratch, {recursive:true, force:true}))
  const steps = releaseWorkflow().jobs['build-windows'].steps
  const [, reviewed] = steps.filter(step => step.uses?.startsWith('actions/checkout@'))
  const workflowCheckout = join(scratch, reviewed.with.path)
  const path = `${dirname(process.execPath)}${delimiter}${process.env.PATH}`
  const runtime = {PATH:path, SystemRoot:process.env.SystemRoot}
  const git = (cwd, args, input) => execFileSync('git', args, {
    cwd, input, encoding:'utf8', env:{...runtime, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'},
  }).trim()
  const commit = (cwd, message) => {
    git(cwd, ['init', '--template=', '-q'])
    git(cwd, ['add', '.'])
    const tree = git(cwd, ['write-tree'])
    const author = 'Release Fixture <release-fixture@example.invalid> 1 +0000'
    const sha = git(cwd, ['hash-object', '-t', 'commit', '-w', '--stdin'],
      `tree ${tree}\nauthor ${author}\ncommitter ${author}\n\n${message}\n`)
    git(cwd, ['update-ref', '--no-deref', 'HEAD', sha])
    return sha
  }
  copyFileSync(new URL('../RELEASE_NOTES.md', import.meta.url), join(scratch, 'RELEASE_NOTES.md'))
  const source = commit(scratch, 'Tagged build checkout')
  for (const path of reviewed.with['sparse-checkout'].trim().split('\n')) {
    const destination = join(workflowCheckout, path)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(new URL(`../${path}`, import.meta.url), destination)
  }
  const workflowSha = commit(workflowCheckout, 'Reviewed Windows sparse checkout')
  assert.notEqual(workflowSha, source)

  const bundle = join(scratch, 'apps/fluux/src-tauri/target/release/bundle')
  for (const name of ['nsis/Fluux Messenger_x64-setup.exe', 'nsis/Fluux Messenger_x64-setup.exe.sig',
    'msi/Fluux Messenger_x64_en-US.msi', 'msi/Fluux Messenger_x64_en-US.msi.sig']) {
    const artifact = join(bundle, name)
    mkdirSync(dirname(artifact), { recursive: true })
    writeFileSync(artifact, fixtureBytes)
  }
  const repository = 'processone/fluux-messenger'
  const env = {...runtime, RELEASE_TAG:'v0.19.1-beta.1', GITHUB_JOB:'build-windows', GITHUB_REPOSITORY:repository,
    GITHUB_REPOSITORY_ID:'1', GITHUB_RUN_ID:'1', GITHUB_RUN_ATTEMPT:'1', GITHUB_WORKFLOW_SHA:workflowSha,
    GITHUB_WORKFLOW_REF:`${repository}/.github/workflows/release.yml@refs/heads/main`}
  // The Windows system Bash launcher can resolve to WSL instead of Git for Windows.
  const bash = process.platform === 'win32' ? resolve(git(workflowCheckout, ['--exec-path']), '../../../bin/bash.exe') : 'bash'
  const run = (name, releaseCommit, extra = {}) => {
    const step = steps.find(step => step.name === name)
    assert.equal(step.shell, 'bash')
    const needs = {'create-release':{outputs:{release_commit:releaseCommit}}}
    const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) =>
      [key, value.startsWith('${{ ') ? evaluateBinding(value, 'needs', needs) : value]))
    const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', step.run], {
      cwd:scratch, env:{...env, ...stepEnv, ...extra}, encoding:'utf8', timeout:10_000,
    })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result
  }
  const inputs = run('Verify the Windows build inputs', source)
  assert.equal(inputs.status, 0, inputs.stderr)
  for (const releaseCommit of [workflowSha, undefined]) {
    const rejected = run('Stage verified release artifacts', releaseCommit)
    assert.equal(rejected.status, 1, rejected.stderr)
    assert.match(rejected.stderr, /Release source does not match the creator output/)
    assert.equal(existsSync(join(scratch, 'release-stage')), false)
  }
  const staged = run('Stage verified release artifacts', source, {GIT_DIR:join(workflowCheckout, '.git')})
  assert.equal(staged.status, 0, staged.stderr)
  const folder = join(scratch, 'release-stage/windows')
  const {manifest} = readStagedArtifact(folder, env, source)
  const version = releaseIdentity(env.RELEASE_TAG).windows
  assert.deepEqual(manifest.files.map(file => file.name), ['x64-setup.exe', 'x64-setup.exe.sig', 'x64_en-US.msi', 'x64_en-US.msi.sig'].map(suffix => `Fluux.Messenger_${version}_${suffix}`))
  appendFileSync(join(folder, 'files', manifest.files[0].name), '\n')
  assert.throws(() => readStagedArtifact(folder, env, source), /Artifact bytes mismatch/)
})

// Intent: FLM-1807 requires the exact original signed producer outputs on a publisher-only rerun.
test('the recorded Stable publisher retry binds the ten original producer jobs and archive IDs', async t => {
  const run = stableRerun['run-2']
  const env = {GITHUB_RUN_ID:String(run.id), GITHUB_RUN_ATTEMPT:'2', GITHUB_WORKFLOW_SHA:run.head_sha,
    GITHUB_EVENT_NAME:run.event, GITHUB_REF:`refs/tags/${run.head_branch}`, GITHUB_REPOSITORY:'processone/fluux-messenger',
    GITHUB_REPOSITORY_ID:String(run.repository.id), RELEASE_TAG:run.head_branch}
  const now = Date.parse(stableRerun['jobs-2'].jobs.find(job => job.name === 'Verify and Publish Release Assets').started_at)
  const bind = async rows => {
    const responses = actionResponses(rows)
    return bindProducerArchives(async path => {
      assert.ok(responses.has(path), `Unexpected Actions read: ${path}`)
      return responses.get(path)
    }, env, now)
  }
  const original = await bind(stableRerun)
  assert.equal(original.length, 10)
  assert.ok(original.every(row => row.attempt === 1))
  assert.deepEqual(original.map(row => row.id), [17136629462, 17140318214, 17140940587, 17139906197, 17137134378,
    17140141276, 17139438582, 17138916739, 17139090683, 17138476985])
  assert.equal(original.find(row => row.producer === 'windows').jobId, 154472852233)
  t.diagnostic(`Original producer job → archive: ${original.map(row => `${row.producer} ${row.jobId} → ${row.id} (attempt ${row.attempt})`).join('; ')}`)

  const windows = rows => rows['jobs-2'].jobs.find(job => job.name === 'Build Windows')
  const archive = rows => rows.artifacts.artifacts.find(item => item.name.endsWith('-windows'))
  const addNewArchive = rows => {
    rows.artifacts.artifacts.push({...archive(rows), name:'release-50100589781-2-windows', id:17139906198,
      created_at:'2026-12-17T16:53:49Z'})
    rows.artifacts.total_count++
  }
  for (const [change, error] of [
    [addNewArchive, /Newer producer archive contradicts effective execution/],
    [rows => { windows(rows).conclusion = 'failure' }, /Successful producer job missing/],
    [rows => { windows(rows).steps[0].number++ }, /does not match carry-over/],
    [rows => { rows['jobs-1'].total_count++ }, /Incomplete producer jobs evidence/],
    [rows => { archive(rows).expired = true }, /archive identity mismatch or expired/],
    [rows => { archive(rows).workflow_run.head_repository_id++ }, /archive identity mismatch/],
    [rows => { archive(rows).created_at = rows['run-2'].run_started_at }, /outside its upload job/],
    [rows => { rows.artifacts.artifacts.push({...archive(rows), id:17139906198}); rows.artifacts.total_count++ }, /archive missing or ambiguous/],
  ]) {
    const rows = structuredClone(stableRerun)
    change(rows)
    await assert.rejects(bind(rows), error)
  }

  const rebuilt = structuredClone(stableRerun)
  Object.assign(windows(rebuilt), { started_at:'2026-12-17T16:53:46Z', completed_at:'2026-12-17T16:53:51Z' })
  Object.assign(windows(rebuilt).steps[0], { started_at:'2026-12-17T16:53:48Z', completed_at:'2026-12-17T16:53:50Z' })
  await assert.rejects(bind(rebuilt), /archive missing or ambiguous.*-2-windows/)
  addNewArchive(rebuilt)
  const latest = (await bind(rebuilt)).find(row => row.producer === 'windows')
  assert.deepEqual([latest.attempt, latest.id], [2, 17139906198])
  t.diagnostic('Rejected a newer contradictory archive, failed and ambiguous jobs, expired or foreign evidence, and a rebuild without its own archive')
})

// Intent: the Android release plan requires independent verification; FLM-1807 keeps receipted bytes on the publisher rerun.
test('final uploader rejects failed, missing and unverified Android inputs, then recovers the same draft', async t => {
  const provider = await releaseLedgerProvider(t)
  const archiveTool = process.platform === 'win32' ? portableArchive : runnerArchive
  const options = {...protectedOptions(provider), unzip:archiveTool.unzip}
  await create(provider)
  const previous = process.cwd()
  try {
    process.chdir(provider.scratch)
    stagePublisherFiles(provider, () => fixtureBytes)
    const env = {...context(provider, 'rename-assets'), ANDROID_SIGN_ATTEMPT: '1', WINDOWS_INSTALLER_SIGNING: 'unsigned',
      ANDROID_SIGNED_SHA256: createHash('sha256').update(fixtureBytes).digest('hex')}
    env.PRODUCER_ARCHIVE_BINDING = await downloadPublisherArchives(provider, env, {archiveTool})
    const currentJobs = provider.observed.actions.get('/actions/runs/1/attempts/1/jobs?per_page=100&page=1')
    const signer = currentJobs.jobs.find(job => job.name === 'Sign Android ARM64 release')
    const apkPartition = join('release-inputs', 'release-1-1-android-arm64')
    const releaseId = provider.observed.release.id
    const metadataHead = provider.metadataHead
    const assertUntouched = () => {
      assert.equal(attempts(provider), 1)
      assert.equal(provider.observed.release.id, releaseId)
      assert.equal(provider.observed.release.draft, true)
      assert.deepEqual(provider.observed.release.assets, [])
      assert.equal(provider.metadataHead, metadataHead)
    }
    signer.conclusion = 'failure'
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, options), /Successful producer job missing/)
    assertUntouched()
    signer.conclusion = 'success'
    currentJobs.jobs.push({...signer, id:73})
    currentJobs.total_count++
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, options), /Producer job missing or ambiguous/)
    assertUntouched()
    currentJobs.jobs.pop()
    currentJobs.total_count--
    renameSync(apkPartition, 'retained-android')
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, options), /Bound producer artifact missing/)
    assertUntouched()
    renameSync('retained-android', apkPartition)
    const archives = provider.observed.actions.get('/actions/runs/1/artifacts?per_page=100&page=1')
    archives.artifacts.at(-1).id++
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, options), /Producer archive binding changed since download/)
    assertUntouched()
    const apkArchive = archives.artifacts.at(-1)
    apkArchive.id--
    const originalDigest = apkArchive.digest
    delete apkArchive.digest
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, options), /archive identity mismatch/)
    assertUntouched()
    apkArchive.digest = originalDigest
    const zip = join(apkPartition, 'artifact')
    const downloaded = readFileSync(zip)
    const changedZip = Buffer.from(downloaded)
    changedZip[0] ^= 1
    writeFileSync(zip, changedZip)
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, options), /ZIP digest mismatch/)
    assertUntouched()
    writeFileSync(zip, downloaded)
    t.diagnostic(`Archive ${apkArchive.id}: missing digest and changed archive each produced zero writes; bound ${originalDigest}`)
    await assert.rejects(uploadReleaseArtifacts('release-inputs', {...env, ANDROID_SIGN_ATTEMPT: '2'}, options), /Signed Android artifact binding mismatch/)
    assertUntouched()
    // The test double rejects at the Android verifier boundary; these transport bytes are not an APK.
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, {...options, verifyAndroid() { throw new Error('Rejected Android candidate') }}), /Rejected Android candidate/)
    assertUntouched()
    const admit = path => {
      assert.equal(path.split(/[\\/]/).at(-1), apkName)
      assert.deepEqual(readFileSync(path), fixtureBytes)
    }
    const apk = await client(provider, 'android-arm64', 'rename-assets').uploadOwned(apkName, fixtureBytes)
    const rerun = {...env, ...context(provider, 'rename-assets', {runAttempt:2})}
    const stagedApk = join('release-staged', 'release-1-1-android-arm64')
    const manifestPath = join(stagedApk, 'manifest.json')
    const manifest = readFileSync(manifestPath)
    writeFileSync(manifestPath, JSON.stringify({...JSON.parse(manifest), runAttempt:2}))
    rerun.PRODUCER_ARCHIVE_BINDING = await downloadPublisherArchives(provider, rerun, {archiveTool})
    const baseline = provider.observed.writeAttempts.length
    await assert.rejects(uploadReleaseArtifacts('release-inputs', rerun, options), /manifest does not match the bound producer execution/)
    writeFileSync(manifestPath, manifest)
    const apkPath = join(stagedApk, 'files', apkName)
    const different = Buffer.concat([fixtureBytes, fixtureBytes])
    const changed = createHash('sha256').update(different).digest('hex')
    writeFileSync(apkPath, different)
    writeFileSync(manifestPath, JSON.stringify({...JSON.parse(manifest), files:[{name:apkName, size:different.length, sha256:changed}]}))
    rerun.PRODUCER_ARCHIVE_BINDING = await downloadPublisherArchives(provider, rerun, {archiveTool})
    await assert.rejects(uploadReleaseArtifacts('release-inputs', {...rerun, ANDROID_SIGNED_SHA256:changed},
      {...options, verifyAndroid:path => assert.deepEqual(readFileSync(path), different)}), /Owned producer asset does not match staged bytes/)
    assert.equal(provider.observed.writeAttempts.length, baseline)
    writeFileSync(apkPath, fixtureBytes)
    writeFileSync(manifestPath, manifest)
    rerun.PRODUCER_ARCHIVE_BINDING = await downloadPublisherArchives(provider, rerun, {archiveTool})
    await uploadReleaseArtifacts('release-inputs', rerun, {...options, verifyAndroid:admit})
    assert.equal(provider.observed.release.assets.length, 21)
    assert.equal(attempts(provider), 22)
    assert.equal(provider.observed.release.draft, true)
    assert.equal(provider.observed.release.id, releaseId)
    assert.equal(provider.metadataHead, metadataHead)
    assert.deepEqual(provider.observed.release.assets.filter(asset => asset.name === apkName).map(asset => asset.id), [apk.id])
    assert.equal(provider.observed.releaseRequests.some(request => request.method === 'DELETE'), false)
    const windowsArchive = provider.observed.actions.get('/actions/runs/1/artifacts?per_page=100&page=1').artifacts.find(row => row.name.endsWith('-windows'))
    const windowsFile = required.windows.files[0]
    const windowsUpload = provider.observed.releaseRequests.find(request => request.path.endsWith(`?name=${windowsFile}`))
    assert.equal(windowsUpload.bodyDigest, createHash('sha256').update(fixtureBytes).digest('hex'))
    t.diagnostic(`Isolated attempt 2 loaded ${archiveTool === runnerArchive ? 'ZIP' : 'portable bundle'} ${windowsArchive.id} (${windowsArchive.digest}); ${windowsFile} arrived at the writer as sha256:${windowsUpload.bodyDigest}`)
    t.diagnostic(`Retained draft ${releaseId} and APK asset ${apk.id}; 20 new uploads, no duplicate APK or deletion; metadata unchanged`)
  } finally { process.chdir(previous) }
})

// Intent: require Windows Authenticode from production base version 0.21.0, while Stable 0.19.1 ships unsigned.
test('production Windows releases require Authenticode starting at base version 0.21.0', async t => {
  const workflow = releaseWorkflow()
  const windows = workflow.jobs['build-windows']
  const buildSteps = steps => steps.filter(step => step.uses?.startsWith('tauri-apps/tauri-action@'))
  const signingSteps = ['Install Azure Artifact Signing CLI', 'Windows signing log', 'Verify Windows installers and their payloads']
  const assertWindowsPolicy = (outputs, allowUnsigned, label) => {
    const steps = selectedWindowsSteps(workflow, outputs)
    const builds = buildSteps(steps)
    assert.equal(builds.length, 1, label)
    const [build] = builds
    const installerSigning = completedWindowsSigning(workflow, build)
    assert.equal(installerSigning, allowUnsigned ? 'unsigned' : 'authenticode', label)
    const usesAzure = Object.entries({...workflow.env, ...windows.env, ...build.env}).some(([key, value]) =>
      key.startsWith('AZURE_') || String(value).includes('secrets.AZURE_'))
    assert.equal(usesAzure, !allowUnsigned, label)
    const selectedSigning = steps.filter(step => signingSteps.includes(step.name)).map(step => step.name)
    assert.deepEqual(selectedSigning, allowUnsigned ? [] : signingSteps, label)
    if (allowUnsigned) {
      assert.equal(build.with.args, '--bundles msi,nsis', label)
    } else {
      assert.equal(build.env.WINDOWS_CODE_SIGNING_REQUIRED, 'true', label)
      assert.match(build.with.args, /--config \S+\/tauri\.release-signing\.conf\.json$/, label)
    }
    const sign = steps.find(step => step.name === 'Bind updater signatures to full Desktop version')
    const stage = steps.find(step => step.name === 'Stage verified release artifacts')
    assert.ok(sign && stage && steps.indexOf(build) < steps.indexOf(sign) && steps.indexOf(sign) < steps.indexOf(stage), label)
    if (!allowUnsigned) {
      const verifier = steps.find(step => step.name === signingSteps.at(-1))
      assert.ok(steps.indexOf(build) < steps.indexOf(verifier) && steps.indexOf(verifier) < steps.indexOf(sign), label)
    }
    t.diagnostic(`${label}: ${build.name}; Azure inputs ${usesAzure ? 'bound' : 'absent'}; ${selectedSigning.at(-1) ?? 'no Authenticode verifier'}; updater signer before staging`)
    return installerSigning
  }
  for (const [tag, repository, allowUnsigned] of [
    ['v0.19.1-beta.1', 'processone/fluux-messenger', true],
    ['v0.19.1-beta.2', 'processone/fluux-messenger', true],
    ['v0.19.1-beta.3', 'processone/fluux-messenger', true],
    ['v0.19.1-rc.1', 'processone/fluux-messenger', true],
    ['v0.19.1', 'processone/fluux-messenger', true],
    ['v0.20.0-beta.1', 'processone/fluux-messenger', true],
    ['v0.20.9', 'processone/fluux-messenger', true],
    ['v0.21.0-beta.1', 'processone/fluux-messenger', false],
    ['v0.21.0', 'processone/fluux-messenger', false],
    ['v0.21.1', 'processone/fluux-messenger', false],
    ['v1.0.0', 'processone/fluux-messenger', false],
    ['v0.19.1', 'disposable-owner/desktop-updater-proof', false],
  ]) {
    const label = `${repository} ${tag}`
    await t.test(label, async subtest => {
      const provider = await releaseLedgerProvider(subtest, {tag, repository})
      const taggedNotes = tag.includes('-') ? betaNotes : notes
      writeFileSync(join(provider.scratch, 'RELEASE_NOTES.md'), taggedNotes)
      const output = join(provider.scratch, 'creator.output')
      const result = await provider.invoke(Buffer.alloc(0), {}, {withTagRules:true, creatorEnv:{...context(provider),
        RELEASE_SOURCE_DIRECTORY:provider.scratch, GITHUB_OUTPUT:output}})
      assert.equal(result.exitCode, 0, result.stderr)
      const outputs = creatorJobOutputs(workflow, output)
      const signing = assertWindowsPolicy(outputs, allowUnsigned, label)
      const emptyStage = join(provider.scratch, 'empty-stage')
      mkdirSync(emptyStage)
      const publisher = client(provider, 'publisher', 'rename-assets')
      const uploadEnv = {...context(provider, 'rename-assets'), RELEASE_COMMIT:outputs.release_commit,
        RELEASE_SOURCE_DIRECTORY:provider.scratch}
      replayPublisherActions(provider, uploadEnv, {android:outputs.android_required === 'true'})
      const jobs = provider.observed.actions.get('/actions/runs/1/attempts/1/jobs?per_page=100&page=1').jobs
      jobs.find(job => job.name === 'Build Windows').conclusion = 'failure'
      const writes = provider.observed.writeAttempts.length
      for (const [mode, error] of [
        [signing, null],
        ...(!allowUnsigned ? [['unsigned', /Unsigned Windows installers are not authorized/]] : []),
        ['', /Completed Windows installer signing mode missing/],
        ['unexpected', /Completed Windows installer signing mode missing/],
      ]) {
        await assert.rejects(uploadReleaseArtifacts(emptyStage, {...uploadEnv, WINDOWS_INSTALLER_SIGNING:mode},
          protectedOptions(provider)), error ?? /Successful producer job missing/)
        await assert.rejects(publishRelease(publisher, tag, {repository, taggedNotes, windowsInstallerSigning:mode}),
          error ?? /inventory incomplete/)
        assert.equal(provider.observed.writeAttempts.length, writes)
        subtest.diagnostic(`${mode || '(missing)'}: ${error?.source ?? 'passed both policy guards and reached inventory checks'}; no final-writer mutations`)
      }
      if (tag === 'v0.19.1-beta.2') {
        assert.equal(outputs.android_required, 'true')
        subtest.diagnostic('Android remains required')
      }
    })
  }
  assertWindowsPolicy({}, false, 'missing output')
  assertWindowsPolicy({allow_unsigned_windows:'unexpected'}, false, 'invalid output')
})

// The first Beta keeps both updater-signed Windows installers and discloses their Authenticode exception without changing its owned draft.
test('first Beta reuses its draft, then publishes a warned desktop release with both updater signatures and no Android', async t => {
  const tag = 'v0.19.1-beta.1'
  const provider = await releaseLedgerProvider(t, {tag, latestStableTag:'v0.19.0'})
  const signer = createDisposableSigner()
  t.after(() => signer.close())
  writeFileSync(join(provider.scratch, 'RELEASE_NOTES.md'), betaNotes)
  const output = join(provider.scratch, 'creator.output')
  const creatorEnv = {...context(provider), RELEASE_SOURCE_DIRECTORY:provider.scratch,
    GITHUB_OUTPUT:output, ANDROID_SIGNING_MODE:'not-enrolled'}
  const unenrolled = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv})
  assert.equal(unenrolled.exitCode, 1, unenrolled.stderr)
  assert.match(unenrolled.stderr, /Release tag ruleset is not enrolled/)
  assert.equal(existsSync(output), false)
  assert.equal(attempts(provider), 0)
  for (const [mode, error] of [
    ['unprotected-main', /main ref unavailable or unprotected/],
    ['inactive-tag-rules', /tag protection is missing or changed/],
    ['moved-release-tag', /tag source changed/],
  ]) {
    provider.mode(mode)
    const rejected = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv, withTagRules:true})
    assert.equal(rejected.exitCode, 1, rejected.stderr)
    assert.match(rejected.stderr, error)
    assert.equal(existsSync(output), false)
    assert.equal(attempts(provider), 0)
  }
  provider.mode('success')
  const result = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv, withTagRules:true})
  assert.equal(result.exitCode, 0, result.stderr)
  const workflow = releaseWorkflow()
  const creatorOutputs = creatorJobOutputs(workflow, output)
  assert.equal(creatorOutputs.android_required, 'false')
  assert.equal(creatorOutputs.release_commit, provider.scope.source)
  const boundSource = evaluateBinding(workflow.jobs['rename-assets'].env.RELEASE_COMMIT, 'needs', {'create-release':{outputs:creatorOutputs}})
  const ownedId = provider.observed.release.id
  assert.equal(provider.observed.release.body, betaNotes)
  const resumedOutput = join(provider.scratch, 'creator-resumed.output')
  const resumed = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv:{...creatorEnv, GITHUB_OUTPUT:resumedOutput}, withTagRules:true})
  assert.equal(resumed.exitCode, 0, resumed.stderr)
  assert.equal(creatorJobOutputs(workflow, resumedOutput).release_id, String(ownedId))
  assert.equal(attempts(provider), 1)
  assert.equal(provider.observed.release.body, betaNotes)
  assert.equal(boundSource, provider.scope.source)
  provider.observed.release.body = betaNotesWithWarning
  const edited = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv, withTagRules:true})
  assert.equal(edited.exitCode, 1, edited.stderr)
  assert.match(edited.stderr, /Owned release content changed/)
  assert.equal(attempts(provider), 1)
  provider.observed.release.body = betaNotes
  const build = selectedWindowsSteps(workflow, creatorOutputs).find(step => step.uses?.startsWith('tauri-apps/tauri-action@'))
  const signing = completedWindowsSigning(workflow, build)

  const previous = process.cwd()
  const options = {...protectedOptions(provider), unzip:portableArchive.unzip,
    verifyAndroid() { assert.fail('Desktop-only upload called the APK verifier') }}
  const env = {...context(provider, 'rename-assets'), RELEASE_COMMIT:boundSource, WINDOWS_INSTALLER_SIGNING:signing,
    RELEASE_SOURCE_DIRECTORY:provider.scratch}
  const input = join(provider.scratch, 'release-inputs')
  try {
    process.chdir(provider.scratch)
    stagePublisherFiles(provider, name => name.endsWith('.sig') ? Buffer.from(signer.sign(fixtureBytes, tag.slice(1))) : fixtureBytes,
      {android:false})
    assert.throws(() => stageReleaseArtifacts('android-arm64', [apkName], context(provider, 'sign-android')), /Release producer\/job mismatch/)
    const android = client(provider, 'android-arm64', 'rename-assets')
    await assert.rejects(android.uploadOwned('Fluux-Messenger_0.19.1-beta.1_Android_arm64.apk', fixtureBytes),
      {code:'ledger-producer-asset-forbidden'})
    assert.equal(attempts(provider), 1)

    env.PRODUCER_ARCHIVE_BINDING = await downloadPublisherArchives(provider, env, {android:false})
    const writes = provider.observed.writeAttempts.length
    await assert.rejects(uploadReleaseArtifacts('release-inputs', {...env, WINDOWS_INSTALLER_SIGNING:''}, options),
      /Completed Windows installer signing mode missing/)
    assert.equal(provider.observed.writeAttempts.length, writes)
    assert.deepEqual(provider.observed.release.assets, [])
    t.diagnostic('A missing Windows signing result blocked every asset upload')
    await assert.rejects(uploadReleaseArtifacts('release-inputs', {...env, RELEASE_COMMIT:provider.enrollment.rootOid}, options),
      /source does not match the creator output/)
    for (const [mode, error] of [
      ['unprotected-main', /main ref unavailable or unprotected/],
      ['inactive-tag-rules', /tag protection is missing or changed/],
      ['moved-release-tag', /tag source changed/],
    ]) {
      provider.mode(mode)
      await assert.rejects(uploadReleaseArtifacts('release-inputs', env, options), error)
      assert.equal(attempts(provider), 1)
    }
    provider.mode('success')
    const unexpected = join(input, 'release-1-1-android-arm64')
    mkdirSync(unexpected)
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, options), /Bound producer artifact missing or unexpected/)
    assert.equal(attempts(provider), 1)
    rmSync(unexpected, {recursive:true})
    await uploadReleaseArtifacts('release-inputs', env, options)
    assert.equal(provider.observed.release.assets.length, 20)
  } finally { process.chdir(previous) }

  const publisher = client(provider, 'publisher', 'rename-assets')
  provider.initializeMetadata()
  const publishOptions = {publicKey:signer.publicKey, repository:provider.enrollment.repository, channelsEnabled:true, betaFirstTag:tag,
    taggedNotes:betaNotes, windowsInstallerSigning:signing}
  const baseline = provider.observed.writeAttempts.length
  await assert.rejects(publishRelease(publisher, tag, {...publishOptions, windowsInstallerSigning:''}), /Completed Windows installer signing mode missing/)
  provider.observed.release.body = 'Notes edited after the creator approved the draft.'
  await assert.rejects(publishRelease(publisher, tag, publishOptions), /Owned release content changed/)
  assert.equal(provider.observed.writeAttempts.length, baseline)
  provider.observed.release.body = betaNotes
  const actualRecords = publisher.records
  const request = releaseWriteIntent({repository:provider.enrollment.repository, method:'POST', contentType:'application/octet-stream',
    url:`https://uploads.github.com/repos/${provider.enrollment.repository}/releases/${provider.observed.release.id}/assets?name=Fluux-Messenger_0.19.1-beta.1_Android_arm64.apk`,
    body:fixtureBytes})
  // Model an already verified APK receipt at the inventory boundary, even if the asset listing no longer contains it.
  publisher.records = async () => [...await actualRecords(), {record:{scope:{...publisher.scope, producer:'android-arm64'}, request},
    receipt:{kind:'asset', id:813817309, status:201, intentDigest:request.digest, requestId:provider.observed.requestIds.at(-1)}}]
  await assert.rejects(publishRelease(publisher, tag, publishOptions), /Unexpected Android receipts/)
  assert.equal(provider.observed.writeAttempts.length, baseline)
  assert.equal(provider.observed.release.draft, true)
  publisher.records = actualRecords
  for (const suffix of ['x64-setup.exe.sig', 'x64_en-US.msi.sig']) {
    const index = provider.observed.release.assets.findIndex(asset => asset.name.endsWith(suffix))
    assert.notEqual(index, -1)
    const [missing] = provider.observed.release.assets.splice(index, 1)
    await assert.rejects(publishRelease(publisher, tag, publishOptions), /inventory incomplete/)
    provider.observed.release.assets.splice(index, 0, missing)
  }
  assert.equal(provider.observed.writeAttempts.length, baseline)
  assert.equal(provider.observed.release.draft, true)
  const editedNotes = 'Notes edited while the publisher prepared the release.'
  const originalRef = provider.metadataHead
  const lateEdit = Object.assign(async (path, ...args) => {
    const value = await publisher(path, ...args)
    if (path === '/releases/latest') provider.observed.release.body = editedNotes
    return value
  }, publisher)
  await assert.rejects(publishRelease(lateEdit, tag, publishOptions), /Owned release content changed/)
  assert.equal(provider.observed.release.draft, true)
  assert.equal(provider.observed.release.body, editedNotes)
  assert.equal(provider.metadataHead, originalRef)
  assert.equal(provider.observed.releaseRequests.some(request => request.body?.draft === false), false)
  provider.observed.release.body = betaNotes
  const published = await publishRelease(publisher, tag, publishOptions)
  const release = provider.observed.release
  assert.equal(release.id, ownedId)
  assert.equal(release.draft, false)
  assert.equal(release.prerelease, true)
  assert.equal(release.body, betaNotesWithWarning)
  assert.equal(published.notes, betaNotesWithWarning)
  for (const [key, installer] of [['windows-x86_64-msi', 'x64.msi'], ['windows-x86_64-nsis', 'x64-setup.exe']]) {
    assert.ok(published.platforms[key].url.endsWith(`Fluux-Messenger_0.19.1-beta.1_Windows_${installer}`))
    assert.ok(published.platforms[key].signature)
  }
  assert.equal((await readPilotMetadata(provider, publisher)).feed.notes, betaNotesWithWarning)
  const writes = provider.observed.writeAttempts.length
  // A publisher-only retry may still have the creator's pre-publication output.
  assert.equal(creatorOutputs.already_published, 'false')
  const staleCreator = {...env, GITHUB_RUN_ATTEMPT:'2'}
  const signedAsset = release.assets.find(asset => asset.name.endsWith('Windows_x64-setup.exe.sig'))
  const signedBytes = provider.observed.assets.get(signedAsset.id)
  const corrupt = Buffer.from(signedBytes)
  corrupt[0] ^= 1
  provider.observed.assets.set(signedAsset.id, corrupt)
  await assert.rejects(uploadReleaseArtifacts(input, staleCreator, options), /Owned producer asset readback mismatch/)
  provider.observed.assets.set(signedAsset.id, signedBytes)
  await uploadReleaseArtifacts(input, staleCreator, options)
  assert.equal(provider.observed.writeAttempts.length, writes)
  t.diagnostic('A stale creator draft output verified the published producer bytes without any new writes')
  const publishedOutput = join(provider.scratch, 'creator-published.output')
  const reread = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv:{...creatorEnv, GITHUB_OUTPUT:publishedOutput}, withTagRules:true})
  assert.equal(reread.exitCode, 0, reread.stderr)
  const rereadOutputs = creatorJobOutputs(workflow, publishedOutput)
  assert.equal(rereadOutputs.already_published, 'true')
  assert.equal(rereadOutputs.release_id, String(ownedId))
  const rerunOptions = {...publishOptions, windowsInstallerSigning:undefined}
  assert.deepEqual(await publishRelease(publisher, tag, rerunOptions), published)
  assert.equal(provider.observed.writeAttempts.length, writes)
  await assertPublishedNotesDriftRejected(provider, publisher, rerunOptions, betaNotes)
  t.diagnostic('The creator and writer refused reread after the published warning was removed')
  assert.equal(release.assets.length, 21)
  assert.ok(release.assets.every(asset => !asset.name.endsWith('.apk') && asset.name !== 'latest.json'))
  const sums = release.assets.find(asset => asset.name === 'SHA512SUMS')
  const delivered = await publisher(sums.url, 'GET', undefined, true)
  const expectedLines = await Promise.all(release.assets.filter(asset => asset !== sums).map(async asset => {
    const bytes = await publisher(asset.url, 'GET', undefined, true)
    return `${createHash('sha512').update(bytes).digest('hex')}  ${asset.name}`
  }))
  assert.ok(delivered.toString().endsWith('\n'))
  assert.deepEqual(delivered.toString().slice(0, -1).split('\n').sort(), expectedLines.sort())
  const uploads = (await publisher.records()).filter(({record}) => record.request.host === 'uploads.github.com')
  assert.deepEqual(uploads.map(({receipt}) => receipt.id).sort(), release.assets.map(asset => asset.id).sort())
  assert.ok(uploads.every(({record}) => record.scope.producer !== 'android-arm64'))
  const stable = await publisher('/releases/latest')
  assert.equal(stable.tag_name, 'v0.19.0')
  const creates = provider.observed.releaseRequests.filter(request => request.method === 'POST' && request.path.endsWith('/releases'))
  const publications = provider.observed.releaseRequests.filter(request => request.body?.draft === false)
  assert.equal(creates.length, 1)
  assert.equal(publications.length, 1)
  t.diagnostic(`Isolated release ${release.id}: ${creates.length} create, ${publications.length} publication, zero rerun writes; Stable latest ${stable.tag_name}`)
  t.diagnostic(`Delivered release and Beta feed notes: ${published.notes.split('\n')[0]}`)
  t.diagnostic(`Verified updater offers: ${Object.keys(published.platforms).filter(key => key.startsWith('windows-')).join(', ')}`)
})

// Intent: the Android release plan and FLM-1807 forbid inferring upload ownership after an unknown send.
test('an APK present after a lost response does not authorize an Android resend or publication', async t => {
  const provider = await releaseLedgerProvider(t)
  const {releaseId} = await create(provider)
  const metadataHead = provider.metadataHead
  provider.mode('lost-android-upload-response')
  const android = client(provider,'android-arm64','rename-assets')
  await assert.rejects(android.uploadOwned(apkName, fixtureBytes), {code:'write-transport-unknown'})
  assert.deepEqual(provider.observed.release.assets.map(asset => asset.name), [apkName])
  provider.mode('success')
  const previous = process.cwd()
  try {
    process.chdir(provider.scratch)
    stagePublisherFiles(provider, () => fixtureBytes)
    const env = {...context(provider, 'rename-assets', {runAttempt:2}), ANDROID_SIGN_ATTEMPT:'1', WINDOWS_INSTALLER_SIGNING:'unsigned',
      ANDROID_SIGNED_SHA256:createHash('sha256').update(fixtureBytes).digest('hex')}
    env.PRODUCER_ARCHIVE_BINDING = await downloadPublisherArchives(provider, env)
    const writes = provider.observed.writeAttempts.length
    const appends = provider.observed.ledgerAppends.length
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env, {...protectedOptions(provider), unzip:portableArchive.unzip,
      verifyAndroid:path => assert.deepEqual(readFileSync(path), fixtureBytes)}), /unresolved operation/)
    await assert.rejects(client(provider,'android-arm64','rename-assets').uploadOwned(apkName, fixtureBytes), /unresolved operation/)
    await assert.rejects(publishRelease(client(provider,'publisher','rename-assets'), provider.scope.tag,
      {repository:provider.enrollment.repository}), /unresolved operation/)
    assert.equal(provider.observed.writeAttempts.length, writes)
    assert.equal(provider.observed.ledgerAppends.length, appends)
    t.diagnostic(`Isolated attempt 2 refused unresolved operation; ${appends} journal entries and ${writes} total write attempts unchanged`)
  } finally { process.chdir(previous) }
  assert.equal(attempts(provider), 2)
  assert.equal(provider.observed.release.id, releaseId)
  assert.equal(provider.observed.release.draft, true)
  assert.equal(provider.metadataHead, metadataHead)
})

async function preparedPublisher(t, existingProvider, includeAndroid = true, {wrongVersionSignature, taggedNotes = notes} = {}) {
  const signer = createDisposableSigner()
  t.after(() => signer.close())
  const provider = existingProvider || await releaseLedgerProvider(t)
  const {tag} = provider.scope
  await createReleaseDraft(client(provider), tag, taggedNotes)
  for (const [producer,owner] of Object.entries(required)) {
    if (!includeAndroid && producer === 'android-arm64') continue
    const uploader = client(provider,producer,'rename-assets')
    const names = tag === 'v0.19.1' ? owner.files : releaseAssets(producer, tag, provider.enrollment.repository).map(asset => asset.name)
    for (const name of names) {
      const version = wrongVersionSignature && name.endsWith(wrongVersionSignature) ? '0.19.1-beta.2' : tag.slice(1)
      const bytes = name.endsWith('.sig') ? Buffer.from(signer.sign(fixtureBytes,version)) : fixtureBytes
      await uploader.uploadOwned(name,bytes)
    }
  }
  const repository = provider.enrollment.repository
  const firstProductionBeta = tag === 'v0.19.1-beta.1' && repository === 'processone/fluux-messenger'
  return {provider, signer, options:{publicKey:signer.publicKey, repository, taggedNotes,
    windowsInstallerSigning:firstProductionBeta ? 'unsigned' : 'authenticode'}, publisher:client(provider,'publisher','rename-assets')}
}

// A successful Authenticode fallback must not tell Beta users that their installers are unsigned.
test('first Beta omits the warning when the missing creator output selects the signed Windows build', async t => {
  const tag = 'v0.19.1-beta.1'
  const fixture = await releaseLedgerProvider(t, {tag, latestStableTag:'v0.19.0'})
  const {provider, options, publisher} = await preparedPublisher(t, fixture, false)
  const workflow = releaseWorkflow()
  const build = selectedWindowsSteps(workflow, {}).find(step => step.uses?.startsWith('tauri-apps/tauri-action@'))
  const windowsInstallerSigning = completedWindowsSigning(workflow, build)
  provider.initializeMetadata()
  const manifest = await publishRelease(publisher, tag, {...options, windowsInstallerSigning, channelsEnabled:true, betaFirstTag:tag})
  assert.equal(provider.observed.release.body, notes)
  assert.equal(manifest.notes, notes)
  assert.equal((await readPilotMetadata(provider, publisher)).feed.notes, notes)
  assert.equal(provider.observed.release.draft, false)
  await assertPublishedNotesDriftRejected(provider, publisher, {...options, windowsInstallerSigning:undefined}, `${notes}\n\n${windowsWarning}\n`)
  t.diagnostic(`${build.name}: the original release and feed notes stayed unchanged, and an added warning was refused on reread`)
})

// The first Beta still rejects a valid, receipted updater signature for a different version on either installer.
test('first Beta rejects each Windows signature bound to the wrong version before any publication write', async t => {
  for (const [family, suffix] of [['MSI', 'x64_en-US.msi.sig'], ['NSIS', 'x64-setup.exe.sig']]) {
    await t.test(family, async subtest => {
      const tag = 'v0.19.1-beta.1'
      const fixture = await releaseLedgerProvider(subtest, {tag, latestStableTag:'v0.19.0'})
      const {provider, options, publisher} = await preparedPublisher(subtest, fixture, false, {wrongVersionSignature:suffix})
      const parent = provider.initializeMetadata()
      const baseline = provider.observed.writeAttempts.length
      await assert.rejects(publishRelease(publisher, tag, {...options, channelsEnabled:true, betaFirstTag:tag}), /Signed version mismatch/)
      assert.equal(provider.observed.writeAttempts.length, baseline)
      assert.equal(provider.observed.release.draft, true)
      assert.equal(provider.metadataHead, parent)
      subtest.diagnostic(`${family}: the Tauri signature for 0.19.1-beta.2 was refused for 0.19.1-beta.1 with zero writes`)
    })
  }
})

// Intent: every required package, not just updater pairs, must survive with its receipt-owned ID and digest.
test('real publisher refuses each missing required artifact and changed delivered bytes before mutation', async t => {
  const {provider,options,publisher} = await preparedPublisher(t)
  const baseline = provider.observed.writeAttempts.length
  for (const asset of [...provider.observed.release.assets]) {
    const position = provider.observed.release.assets.indexOf(asset)
    provider.observed.release.assets.splice(position,1)
    await assert.rejects(publishRelease(publisher,provider.scope.tag,options), /inventory incomplete/)
    provider.observed.release.assets.splice(position,0,asset)
    const original = provider.observed.assets.get(asset.id)
    const damaged = Buffer.from(original)
    damaged[0] ^= 1
    provider.observed.assets.set(asset.id,damaged)
    await assert.rejects(publishRelease(publisher,provider.scope.tag,options), /Delivered asset digest mismatch/)
    provider.observed.assets.set(asset.id,original)
    assert.equal(provider.observed.writeAttempts.length,baseline)
    assert.equal(provider.observed.release.draft,true)
  }
  const original = provider.observed.release.assets[1]
  provider.observed.release.assets[1] = {...provider.observed.release.assets[0]}
  await assert.rejects(publishRelease(publisher,provider.scope.tag,options), /inventory incomplete/)
  provider.observed.release.assets[1] = original
  assert.equal(provider.observed.writeAttempts.length,baseline)
  assert.equal(provider.observed.release.draft,true)
})

// Intent: the Stable 0.19.1 warning must follow generated changelog links without duplication, including on read-only reruns.
test('unsigned Stable moves the changelog warning after links in both outputs', async t => {
  const taggedNotes = stableNotesWithLinks.replace('\n\n---', `\n- ${windowsWarning}\n\n---`)
  const expected = `${stableNotesWithLinks}\n${windowsWarning}\n`
  const {provider,options,publisher} = await preparedPublisher(t, undefined, true, {taggedNotes})
  const {tag} = provider.scope
  const parent = provider.initializeMetadata()
  await publishRelease(publisher,tag,{...options, windowsInstallerSigning:'unsigned'})
  assert.equal(provider.observed.release.draft,false)
  assert.equal(provider.observed.release.body,expected)
  assert.equal(provider.observed.release.assets.length, 23)
  const apk = provider.observed.release.assets.find(asset => asset.name === apkName)
  const sums = provider.observed.release.assets.find(asset => asset.name === 'SHA512SUMS')
  const sha512 = createHash('sha512').update(fixtureBytes).digest('hex')
  assert.deepEqual(provider.observed.assets.get(sums.id).toString().split('\n').filter(line => line.endsWith(`  ${apkName}`)), [`${sha512}  ${apkName}`])
  assert.ok(provider.observed.assetReads.filter(id => id === apk.id).length >= 3)
  assert.ok(provider.observed.assetReads.filter(id => id === sums.id).length >= 2)
  const latest = provider.observed.release.assets.find(asset => asset.name === 'latest.json')
  const manifest = JSON.parse(provider.observed.assets.get(latest.id))
  assert.equal(manifest.notes,expected)
  assert.equal(Object.keys(manifest.platforms).some(platform => platform.includes('android')), false)
  const baseline = provider.observed.writeAttempts.length
  const rerun = {...options, windowsInstallerSigning:undefined, channelsEnabled:true, bridgeVersion:'0.19.1'}
  assert.equal((await createReleaseDraft(client(provider), tag, taggedNotes)).alreadyPublished, true)
  await publishRelease(client(provider,'publisher','rename-assets'),tag,rerun)
  await publishRelease(client(provider,'publisher','rename-assets'),tag,{...rerun,resumeMetadata:true})
  await assertPublishedNotesDriftRejected(provider,publisher,rerun,taggedNotes)
  const index = provider.observed.release.assets.indexOf(apk)
  provider.observed.release.assets.splice(index, 1)
  await assert.rejects(publishRelease(publisher,provider.scope.tag,options), /inventory incomplete/)
  provider.observed.release.assets.splice(index, 0, apk)
  assert.equal(provider.observed.writeAttempts.length,baseline)
  assert.equal(provider.metadataHead,parent)
  t.diagnostic(`Release body and latest.json both end with:\n${manifest.notes.trimEnd().split('\n').slice(-3).join('\n')}\nPublisher reruns made no writes.`)
})

// Intent: append a missing Windows warning and preserve an existing final warning, in both unsigned Stable outputs.
test('unsigned Stable appends or keeps exactly one final warning in both outputs', async t => {
  const finalBullet = `${stableNotesWithLinks}\n- ${windowsWarning}\n\n`
  for (const [label, taggedNotes, expected] of [
    ['no warning', stableNotesWithLinks, `${stableNotesWithLinks}\n${windowsWarning}\n`],
    ['already last', finalBullet, finalBullet],
  ]) {
    await t.test(label, async subtest => {
      const {provider,options,publisher} = await preparedPublisher(subtest, undefined, true, {taggedNotes})
      await publishRelease(publisher,provider.scope.tag,{...options, windowsInstallerSigning:'unsigned'})
      const release = await publisher.ownedRelease()
      const latest = release.assets.find(asset => asset.name === 'latest.json')
      const manifest = JSON.parse((await publisher(latest.url, 'GET', undefined, true)).toString())
      assert.equal(release.body,expected)
      assert.equal(manifest.notes,expected)
      subtest.diagnostic(`Release body and latest.json match. Final line: ${manifest.notes.trimEnd().split('\n').at(-1)}`)
    })
  }
})

// Intent: signed fallback must not tell Stable users that their Windows installers are unsigned.
test('signed Stable fallback removes only the unsigned warning from both outputs', async t => {
  const taggedNotes = stableNotesWithLinks.replace('\n\n---', `\n- ${windowsWarning}\n\n---`)
  const {provider,options,publisher} = await preparedPublisher(t, undefined, true, {taggedNotes})
  const {tag} = provider.scope
  const workflow = releaseWorkflow()
  const build = selectedWindowsSteps(workflow, {}).find(step => step.uses?.startsWith('tauri-apps/tauri-action@'))
  const windowsInstallerSigning = completedWindowsSigning(workflow, build)
  await publishRelease(publisher,tag,{...options, windowsInstallerSigning})
  const release = await publisher.ownedRelease()
  const latest = release.assets.find(asset => asset.name === 'latest.json')
  const manifest = JSON.parse((await publisher(latest.url, 'GET', undefined, true)).toString())
  assert.equal(release.body,stableNotesWithLinks)
  assert.equal(manifest.notes,stableNotesWithLinks)
  assert.equal((await createReleaseDraft(client(provider), tag, taggedNotes)).alreadyPublished, true)
})

// Intent: already published Beta notes with the original warning prefix still match their receipts.
test('historical Beta warning prefix remains readable without a publication write', async t => {
  const tag = 'v0.19.1-beta.1'
  const provider = await releaseLedgerProvider(t, {tag})
  const draft = await createReleaseDraft(client(provider), tag, betaNotes)
  const publisher = client(provider,'publisher','rename-assets')
  const historicalBody = `${windowsWarning}\n\n${betaNotes}`
  await publisher(`/releases/${draft.releaseId}`, 'PATCH', {
    draft:false, prerelease:true, make_latest:'false', body:historicalBody,
  }, false, false, {mode:'none'})
  const writes = provider.observed.writeAttempts.length
  assert.equal((await publisher.ownedRelease()).body,historicalBody)
  assert.equal((await createReleaseDraft(client(provider), tag, betaNotes)).alreadyPublished,true)
  assert.equal(provider.observed.writeAttempts.length,writes)
})

// Intent: the Android requirement applies to new drafts without invalidating older, receipted desktop publications.
test('legacy publication can continue metadata but an identical desktop-only draft cannot publish', async t => {
  const {provider,options,publisher} = await preparedPublisher(t, undefined, false)
  const release = provider.observed.release
  const tag = provider.scope.tag
  const parent = provider.initializeMetadata()
  const baseline = attempts(provider)
  await assert.rejects(publishRelease(publisher, tag, options), /inventory incomplete/)
  assert.equal(attempts(provider), baseline)
  assert.equal(release.draft, true)

  // Recreate the legacy writer's journal-owned publication, stopped after its publication receipt.
  for (const producer of Object.keys(required).filter(name => name !== 'android-arm64')) {
    for (const {name, finalName} of releaseAssets(producer, tag, provider.enrollment.repository)) {
      if (name === finalName) continue
      const asset = release.assets.find(item => item.name === name)
      await publisher(`/releases/assets/${asset.id}`, 'PATCH', {name:finalName})
    }
  }
  const manifest = await completeManifest(tag, release, asset => provider.observed.assets.get(asset.id), options.publicKey, options.repository)
  const sums = release.assets.map(asset => `${createHash('sha512').update(provider.observed.assets.get(asset.id)).digest('hex')}  ${asset.name}`)
  await publisher.uploadOwned('SHA512SUMS', Buffer.from(sums.join('\n') + '\n'))
  await publisher.uploadOwned('latest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'))
  const state = {paused:false,beta:manifest,packages:{'0.19.127':'0.19.1'},bridge:'0.19.1',watermark:'0.19.1'}
  const digest = value => createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex')
  await publisher(`/releases/${release.id}`, 'PATCH', {draft:false, prerelease:false, make_latest:'true'}, false, false,
    {mode:'advance', parent, bridgeVersion:'0.19.1', stateDigest:digest(state), betaDigest:digest(manifest)})
  const published = attempts(provider)

  writeFileSync(join(provider.scratch, 'RELEASE_NOTES.md'), notes)
  const output = join(provider.scratch, 'legacy-creator.output')
  const result = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv:{...context(provider),
    RELEASE_SOURCE_DIRECTORY:provider.scratch, GITHUB_OUTPUT:output, DESKTOP_UPDATE_METADATA_CONTINUATION:'true',
    ANDROID_SIGNING_MODE:'not-enrolled'}})
  assert.equal(result.exitCode, 0, result.stderr)
  assert.match(readFileSync(output, 'utf8'), /^already_published=true$/m)
  await publishRelease(publisher, tag, {...options, channelsEnabled:true})
  assert.equal(provider.metadataHead, parent)
  await publishRelease(publisher, tag, {...options, resumeMetadata:true})
  assert.notEqual(provider.metadataHead, parent)
  const file = await publisher(`/contents/state.json?ref=${provider.metadataHead}`)
  assert.deepEqual(JSON.parse(Buffer.from(file.content, 'base64')), state)
  assert.equal(attempts(provider), published)
  assert.equal(provider.observed.release.assets.length, 22)
  assert.equal(provider.observed.release.assets.some(asset => asset.name.endsWith('.apk')), false)
})

// Intent: only explicit continuation may finish exactly the metadata plan acknowledged with publication.
test('real publisher resumes the recorded metadata plan only on explicit continuation', async t => {
  const {provider,options,publisher} = await preparedPublisher(t)
  const parent = provider.initializeMetadata()
  provider.mode('interrupt-after-publication')
  await assert.rejects(publishRelease(publisher,provider.scope.tag,{...options,channelsEnabled:true,bridgeVersion:'0.19.1'}), /Release read failed: 503/)
  assert.equal(provider.observed.release.draft,false)
  assert.equal(provider.metadataHead,parent)
  provider.mode('success')
  const baseline = provider.observed.writeAttempts.length
  await publishRelease(client(provider,'publisher','rename-assets'),provider.scope.tag,{...options,channelsEnabled:false,bridgeVersion:'9.0.0'})
  assert.equal(provider.observed.writeAttempts.length,baseline)
  await publishRelease(client(provider,'publisher','rename-assets'),provider.scope.tag,{...options,channelsEnabled:false,bridgeVersion:'9.0.0',resumeMetadata:true})
  assert.notEqual(provider.metadataHead,parent)
  const reader = client(provider,'publisher','rename-assets')
  const file = await reader(`/contents/state.json?ref=${provider.metadataHead}`)
  const state = JSON.parse(Buffer.from(file.content,'base64').toString())
  assert.equal(state.bridge,'0.19.1')
  assert.equal(state.watermark,'0.19.1')
  const finished = provider.observed.writeAttempts.length
  await publishRelease(client(provider,'publisher','rename-assets'),provider.scope.tag,{...options,resumeMetadata:true})
  assert.equal(provider.observed.writeAttempts.length,finished)
})

async function readPilotMetadata(provider, publisher) {
  const read = async file => {
    const result = await publisher(`/contents/${file}.json?ref=${provider.metadataHead}`)
    return JSON.parse(Buffer.from(result.content, 'base64').toString('utf8'))
  }
  return {state:await read('state'), feed:await read('beta')}
}

// The metadata recovery decision permits only a new commit and ref advance after the first Beta tree receipt.
async function partialFirstBeta(t, options) {
  const tag = 'v0.19.1-beta.1'
  const fixture = await releaseLedgerProvider(t, {tag, latestStableTag:'v0.19.0', ...options})
  const {provider, options:publishOptions, publisher} = await preparedPublisher(t, fixture, false)
  const parent = provider.initializeMetadata()
  provider.mode('interrupt-after-publication')
  await assert.rejects(publishRelease(publisher, tag, {...publishOptions, channelsEnabled:true, betaFirstTag:tag}), /Release read failed: 503/)
  provider.mode('lost-receipt-response')
  await assert.rejects(publishRelease(publisher, tag, {...publishOptions, resumeMetadata:true}), {code:'write-transport-unknown'})
  const [reservation, claim, receipt] = provider.observed.ledgerAppends.slice(-3)
  assert.deepEqual([reservation.record.type, claim.record.type, receipt.record.type], ['reservation', 'claim', 'receipt'])
  assert.equal(reservation.record.request.path, `/repos/${publishOptions.repository}/git/trees`)
  assert.equal(provider.metadataHead,parent)
  assert.equal((await readPilotMetadata(provider, publisher)).feed.version,'0.0.0')
  const release = structuredClone(provider.observed.release)
  assert.equal(release.draft,false)
  provider.mode('success')
  const env = context(provider,'rename-assets',{runId:'2'})
  const continuation = productionClient('publisher', {...env,...metadataDispatchEnv(env.GITHUB_WORKFLOW_SHA)}, provider.scope.source, provider.enrollment)
  // The two in-process clients share a cache; a new workflow process would start with a fresh ledger read.
  assert.equal((await continuation.verifiedLedger()).headOid,receipt.oid)
  return {provider, parent, release, continuation, tree:receipt.record.receipt.sha,
    previous:receipt.oid, resume:() => publishRelease(continuation,tag,{...publishOptions,resumeMetadata:true})}
}

// The approver binds the metadata dispatch to the precise workflow commit, not only to main.
test('first Beta metadata recovery admits only the exact approved writer SHA', async t => {
  const provider = await releaseLedgerProvider(t,{tag:'v0.19.1-beta.1'})
  for (const [producer,job] of [['creator','create-release'],['publisher','rename-assets']]) {
    const env = context(provider,job)
    const wrongWriter = provider.enrollment.rootOid
    const reads = provider.observed.requestIds.length
    for (const approval of ['', 'not-a-commit', wrongWriter]) {
      assert.throws(() => productionClient(producer, {...env,...metadataDispatchEnv(approval)},
        provider.scope.source, provider.enrollment), /exact approved writer SHA/)
    }
    assert.equal(provider.observed.requestIds.length,reads)
    const admitted = productionClient(producer, {...env,...metadataDispatchEnv(env.GITHUB_WORKFLOW_SHA)},
      provider.scope.source, provider.enrollment)
    assert.equal((await admitted.verifiedLedger()).headOid,provider.enrollment.rootOid)
  }
  assert.deepEqual(provider.observed.writeAttempts,[])
  t.diagnostic('Both writer entry points refused three invalid approvals before provider I/O; the exact approval allowed only a local journal read.')
})

test('first Beta metadata recovery rejects a receipt ID that does not hash to its two correct blobs', async t => {
  const {provider,parent,previous,tree,resume} = await partialFirstBeta(t,{wrongMetadataTreeReceipt:true})
  const writes = provider.observed.writeAttempts.length
  await assert.rejects(resume(), /Owned Beta metadata tree mismatch/)
  assert.deepEqual(provider.observed.metadataReads.at(-1),{kind:'trees',oid:tree})
  assert.equal(provider.observed.writeAttempts.length,writes)
  assert.equal(provider.head(),previous)
  assert.equal(provider.metadataHead,parent)
  t.diagnostic('The receipted tree response had both planned blobs but did not hash to the receipt ID; no ledger or metadata writes followed.')
})

test('first Beta metadata recovery reuses the receipted tree through bounded append readback', async t => {
  const {provider, parent, release, continuation, tree, previous, resume} = await partialFirstBeta(t)
  const offset = provider.observed.writeAttempts.length
  const sequence = provider.observed.ledgerAppends.length
  const readOffset = provider.observed.metadataReads.length
  provider.mode('metadata-tree-extra-entry')
  await assert.rejects(resume(), /Owned Beta metadata tree mismatch/)
  assert.equal(provider.observed.writeAttempts.length,offset)
  assert.equal(provider.metadataHead,parent)
  provider.mode('success')
  const stale = []
  const firstView = new Set()
  provider.ledgerViews((api, current) => {
    if (current === previous || firstView.has(`${api}:${current}`)) return current
    firstView.add(`${api}:${current}`)
    const predecessor = provider.observed.ledgerAppends.at(-1).record.previousHead
    stale.push({api, predecessor})
    return predecessor
  })
  await resume()
  const writes = provider.observed.writeAttempts.slice(offset).map(({method,path}) => `${method} ${path}`)
  const repo = `/repos/${provider.enrollment.repository}/git`
  assert.deepEqual(writes, ['POST /graphql', 'POST /graphql', `POST ${repo}/commits`, 'POST /graphql',
    'POST /graphql', 'POST /graphql', `PATCH ${repo}/refs/heads/desktop-update-metadata`, 'POST /graphql'])
  const appended = provider.observed.ledgerAppends.slice(sequence)
  assert.deepEqual(stale, appended.flatMap(({record}) => ['rest', 'graphql'].map(api => ({api, predecessor:record.previousHead}))))
  const views = provider.observed.ledgerHeads
  for (const {oid, record} of appended) {
    const first = views.findIndex(view => view.api === 'rest' && view.oid === oid)
    assert.deepEqual(views.slice(first - 2,first + 2).map(({api,oid}) => [api,oid]), [
      ['rest',record.previousHead], ['graphql',record.previousHead], ['rest',oid], ['graphql',oid],
    ])
  }
  assert.deepEqual(provider.observed.metadataReads.slice(readOffset).filter(({kind}) => kind === 'trees'), [
    {kind:'trees',oid:tree},{kind:'trees',oid:tree},
  ])
  const commit = await continuation(`/git/commits/${provider.metadataHead}`)
  assert.equal(commit.tree.sha,tree)
  assert.deepEqual(commit.parents.map(({sha}) => sha),[parent])
  const records = await continuation.records()
  const plan = records.find(({record}) => record.request.publication).record.request.publication
  const digests = await Promise.all(['beta.json','state.json'].map(async path => {
    const file = await continuation(`/contents/${path}?ref=${provider.metadataHead}`)
    return createHash('sha256').update(Buffer.from(file.content,'base64')).digest('hex')
  }))
  assert.deepEqual(digests,[plan.betaDigest,plan.stateDigest])
  const {state,feed} = await readPilotMetadata(provider,continuation)
  assert.equal(feed.version,'0.19.1-beta.1')
  assert.equal(state.bridge,undefined)
  assert.equal((await continuation('/releases/latest')).tag_name,'v0.19.0')
  assert.deepEqual(provider.observed.release,release)
  await resume()
  assert.equal(provider.observed.writeAttempts.length,offset + writes.length)
  t.diagnostic(JSON.stringify({parent, reusedTree:tree, commit:provider.metadataHead, betaVersion:feed.version,
    betaDigest:digests[0], stateDigest:digests[1], staleReadPairs:stale.length / 2, writes,
    alteredTreeWrites:0, laterResumeWrites:0, stableLatest:'v0.19.0', releaseChanged:false}))
})

test('first Beta metadata recovery holds on unresolved append readback', async t => {
  for (const [label, mode, code, observations] of [
    ['persistent predecessor', 'success', 'ledger-append-head-not-converged', 8],
    ['unrelated head', 'success', 'ledger-append-head-drift', 2],
    ['identity drift', 'identity-drift', 'ledger-identity-drift', 2],
  ]) {
    await t.test(label, async subtest => {
      const {provider,parent,previous,resume} = await partialFirstBeta(subtest)
      const offset = provider.observed.writeAttempts.length
      const sequence = provider.observed.ledgerAppends.length
      provider.ledgerViews((api,current) => {
        if (previous === current) return current
        if (mode === 'identity-drift') provider.mode(mode)
        if (label === 'unrelated head' && api === 'graphql') return provider.enrollment.rootOid
        return previous
      })
      await assert.rejects(resume(), {code})
      assert.deepEqual(provider.observed.writeAttempts.slice(offset).map(({path}) => path), ['/graphql'])
      const appends = provider.observed.ledgerAppends.slice(sequence)
      assert.deepEqual(appends.map(({record}) => record.type),['reservation'])
      assert.deepEqual(provider.observed.ledgerHeads.slice(-observations).map(({api,oid}) => [api,oid]),
        Array.from({length:observations / 2}, () => [
          ['rest',previous],['graphql',label === 'unrelated head' ? provider.enrollment.rootOid : previous],
        ]).flat())
      assert.equal(provider.observed.ledgerHeads.length,observations + 2)
      assert.equal(provider.metadataHead,parent)
      subtest.diagnostic(JSON.stringify({code, viewPairs:observations / 2, reservationAppends:1,
        providerMutations:0, metadataRef:provider.metadataHead}))
    })
  }
})

function pilotWrites(provider) {
  return {
    publications:provider.observed.releaseRequests.filter(entry => entry.body?.draft === false).map(entry => entry.body),
    advances:provider.observed.writeAttempts.filter(entry => entry.method === 'PATCH' && entry.path.endsWith('/git/refs/heads/desktop-update-metadata')).length,
  }
}

// Intent: advance exactly two previews before the Stable bridge, with updater signatures and the approved Windows warning.
test('Beta-first pilot advances both previews with updater signatures and Windows warnings on one protected ledger', async t => {
  const firstTag = 'v0.19.1-beta.1', secondTag = 'v0.19.1-beta.2'
  const provider = await releaseLedgerProvider(t,{tag:secondTag,latestStableTag:'v0.19.0'})
  const second = await preparedPublisher(t,provider)
  const secondOptions = {...second.options, taggedNotes:notes, windowsInstallerSigning:'unsigned', channelsEnabled:true, betaFirstTag:secondTag}
  const publishSecond = () => publishRelease(second.publisher,secondTag,secondOptions)
  const emptyHead = provider.initializeMetadata()
  const signature = provider.observed.release.assets.findIndex(asset => asset.name.endsWith('.sig'))
  const [missing] = provider.observed.release.assets.splice(signature,1)
  await assert.rejects(publishSecond(), /inventory incomplete/)
  provider.observed.release.assets.splice(signature,0,missing)
  await assert.rejects(publishSecond(), /Unexpected Beta-first metadata/)
  assert.equal(provider.metadataHead,emptyHead)
  const unrecordedOffer = {version:'0.19.1-beta.1',notes:'Unrecorded preview',platforms:{}}
  const unrecordedState = {paused:false,beta:unrecordedOffer,packages:{'0.19.65':'0.19.1-beta.1'},watermark:'0.19.1-beta.1'}
  for (const [state,feed,error] of [
    [{...unrecordedState,paused:true},unrecordedOffer,/Unexpected Beta-first metadata/],
    [unrecordedState,{...unrecordedOffer,notes:'Different public offer'},/Unexpected Beta-first metadata/],
    [unrecordedState,unrecordedOffer,/requires the recorded beta.1 publication and metadata advance/],
  ]) {
    const head = provider.initializeMetadata(state,feed)
    await assert.rejects(publishSecond(),error)
    assert.equal(provider.observed.release.draft,true)
    assert.equal(provider.metadataHead,head)
    assert.deepEqual(pilotWrites(provider),{publications:[],advances:0})
  }

  provider.selectTag(firstTag)
  const first = await preparedPublisher(t,provider,false)
  const parent = provider.initializeMetadata()
  await assert.rejects(publishRelease(first.publisher,firstTag,first.options), /exact tag enablement/)
  await assert.rejects(publishRelease(first.publisher,firstTag,{...first.options,channelsEnabled:true,betaFirstTag:secondTag}), /exact tag enablement/)
  const firstOptions = {...first.options,channelsEnabled:true,betaFirstTag:firstTag}
  provider.mode('no-latest-stable')
  await assert.rejects(publishRelease(first.publisher,firstTag,firstOptions), /Stable 0\.19\.0 to remain latest/)
  assert.equal(provider.observed.release.draft,true)
  assert.equal(provider.metadataHead,parent)
  assert.deepEqual(pilotWrites(provider),{publications:[],advances:0})
  provider.mode('interrupt-after-publication')
  await assert.rejects(publishRelease(first.publisher,firstTag,firstOptions), /Release read failed: 503/)
  assert.equal(provider.metadataHead,parent)
  assert.equal(provider.observed.release.assets.some(asset => asset.name === 'latest.json'),false)
  provider.mode('success')
  await publishRelease(first.publisher,firstTag,{...first.options,resumeMetadata:true})
  const firstMeta = await readPilotMetadata(provider,first.publisher)
  assert.deepEqual(firstMeta.state,{paused:false,beta:firstMeta.feed,watermark:'0.19.1-beta.1',packages:{'0.19.65':'0.19.1-beta.1'}})
  assert.equal(firstMeta.feed.version,'0.19.1-beta.1')
  const prerelease = {draft:false, prerelease:true, make_latest:'false'}
  const previewNotes = `${notes}\n\n${windowsWarning}\n`
  const firstPublication = {...prerelease, body:previewNotes}
  assert.deepEqual(pilotWrites(provider),{publications:[firstPublication],advances:1})

  provider.selectTag(secondTag)
  const readReceipts = second.publisher.metadataReceipts
  const firstRef = provider.metadataHead
  const olderDigest = createHash('sha256').update(JSON.stringify(prerelease)).digest('hex')
  second.publisher.metadataReceipts = async tag => (await readReceipts(tag)).map(claim =>
    claim.record.request.publication ? {...claim, record:{...claim.record, request:{...claim.record.request, bodySha256:olderDigest}}} : claim)
  try {
    await assert.rejects(publishSecond(), /requires the recorded beta.1 publication and metadata advance/)
    assert.equal(provider.observed.release.draft, true)
    assert.equal(provider.metadataHead, firstRef)
  } finally { second.publisher.metadataReceipts = readReceipts }
  await publishSecond()
  const secondMeta = await readPilotMetadata(provider,second.publisher)
  assert.deepEqual(secondMeta.state,{paused:false,beta:secondMeta.feed,watermark:'0.19.1-beta.2',
    packages:{'0.19.65':'0.19.1-beta.1','0.19.66':'0.19.1-beta.2'}})
  assert.equal(secondMeta.feed.version,'0.19.1-beta.2')
  assert.equal(secondMeta.feed.notes, previewNotes)
  const windowsAssets = provider.observed.release.assets.map(asset => asset.name).filter(name => name.includes('_Windows_')).sort()
  assert.deepEqual(windowsAssets, [
    'Fluux-Messenger_0.19.1-beta.2_Windows_x64-setup.exe',
    'Fluux-Messenger_0.19.1-beta.2_Windows_x64-setup.exe.sig',
    'Fluux-Messenger_0.19.1-beta.2_Windows_x64.msi',
    'Fluux-Messenger_0.19.1-beta.2_Windows_x64.msi.sig',
  ])
  assert.ok(provider.observed.release.assets.some(asset => asset.name === 'Fluux-Messenger_0.19.1-beta.2_Android_arm64.apk'))
  assert.equal(provider.observed.release.assets.some(asset => asset.name === 'latest.json'),false)
  const secondPublication = {...prerelease, body:previewNotes}
  assert.deepEqual(pilotWrites(provider),{publications:[firstPublication,secondPublication],advances:2})
  t.diagnostic(`Beta 2 published locally with ${windowsAssets.join(', ')} and the Android APK; release and Beta feed notes: ${secondMeta.feed.notes.trim()}`)
  const completedAttempts = provider.observed.writeAttempts.length
  await publishRelease(second.publisher,secondTag,{...secondOptions,resumeMetadata:true})
  assert.equal(provider.observed.writeAttempts.length,completedAttempts)

  provider.selectTag('v0.19.1')
  const stable = await preparedPublisher(t,provider)
  await publishRelease(stable.publisher,provider.scope.tag,{...stable.options,channelsEnabled:true,bridgeVersion:'0.19.1',betaFirstTag:secondTag})
  const {state,feed} = await readPilotMetadata(provider,stable.publisher)
  assert.equal(state.bridge,'0.19.1')
  assert.equal(state.watermark,'0.19.1')
  assert.equal(feed.version,'0.19.1')
  const latest = await stable.publisher('/releases/latest')
  const stableManifest = latest.assets.find(asset => asset.name === 'latest.json')
  assert.deepEqual(JSON.parse((await stable.publisher(stableManifest.url,'GET',undefined,true)).toString()),feed)
  assert.deepEqual(pilotWrites(provider),{publications:[firstPublication,secondPublication,{draft:false,prerelease:false,make_latest:'true'}],advances:3})
  await assert.rejects(verifyBetaFirstState(second.publisher,'0.19.1-beta.2',state,feed,{}), /closed once a Stable bridge/)
})

test('Beta-first pilot refuses activation outside the production repository', async t => {
  const tag = 'v0.19.1-beta.1'
  const fixture = await releaseLedgerProvider(t,{tag,repository:'disposable-owner/desktop-updater-proof',latestStableTag:'v0.19.0'})
  const {provider,options,publisher} = await preparedPublisher(t,fixture)
  const parent = provider.initializeMetadata()
  const apk = provider.observed.release.assets.find(asset => asset.name === 'Fluux-Messenger_0.19.1-beta.1_Android_arm64.apk')
  assert.ok(apk)
  provider.observed.release.assets.splice(provider.observed.release.assets.indexOf(apk), 1)
  await assert.rejects(publishRelease(publisher,tag,options), /inventory incomplete/)
  provider.observed.release.assets.push(apk)
  await assert.rejects(publishRelease(publisher,tag,{...options,channelsEnabled:true,betaFirstTag:tag}), /restricted to the production repository/)
  assert.equal(provider.metadataHead,parent)
  assert.deepEqual(pilotWrites(provider),{publications:[],advances:0})
})

test('Beta-first pilot continuation refuses a different digest or moved parent without metadata writes', async t => {
  const tag = 'v0.19.1-beta.1'
  const fixture = await releaseLedgerProvider(t,{tag,latestStableTag:'v0.19.0'})
  const {provider,options,publisher} = await preparedPublisher(t,fixture,false)
  const parent = provider.initializeMetadata()
  const corruptPlan = Object.assign((path,method,body,binary,optional,disposition) => publisher(path,method,body,binary,optional,
    disposition?.mode === 'advance' ? {...disposition,betaDigest:'0'.repeat(64)} : disposition),publisher)
  provider.mode('interrupt-after-publication')
  await assert.rejects(publishRelease(corruptPlan,tag,{...options,channelsEnabled:true,betaFirstTag:tag}), /Release read failed: 503/)
  assert.equal(provider.metadataHead,parent)
  provider.mode('success')
  const attempts = provider.observed.writeAttempts.length
  await assert.rejects(publishRelease(publisher,tag,{...options,resumeMetadata:true}), /metadata disposition changed/)
  assert.equal(provider.observed.writeAttempts.length,attempts)
  const pausedHead = provider.initializeMetadata({paused:true,beta:null,packages:{}},undefined,parent)
  await assert.rejects(publishRelease(publisher,tag,{...options,resumeMetadata:true}), /does not match the recorded metadata parent/)
  assert.equal(provider.metadataHead,pausedHead)
  assert.equal(provider.observed.writeAttempts.length,attempts)
})

// Intent: source selection cannot substitute tag code for the token-bearing reviewed writer.
test('each active writer guard executes against the actual checkout and rejects a different workflow revision', {skip:ubuntuWriterOnly}, async t => {
  const provider = await releaseLedgerProvider(t)
  const workflow = releaseWorkflow()
  for (const [name, job] of Object.entries(workflow.jobs).filter(([, job]) => job.permissions?.contents === 'write')) {
    assert.equal(job['runs-on'], 'ubuntu-latest', name)
    const guard = job.steps.find(step => step.name === 'Verify the reviewed writer checkout')
    assert.ok(guard, name)
    const env = {PATH:process.env.PATH,GITHUB_WORKFLOW_SHA:provider.scope.source}
    execFileSync('/bin/bash',['-e','-c',guard.run],{cwd:provider.scratch,env,stdio:'pipe'})
    assert.throws(() => execFileSync('/bin/bash',['-e','-c',guard.run],{cwd:provider.scratch,env:{...env,GITHUB_WORKFLOW_SHA:'0000000000000000000000000000000000000000'},stdio:'pipe'}))
  }
  assert.equal(provider.observed.writeAttempts.length,0)
})

// Intent: a populated ledger is read once per command, not once per inspection or mutation phase.
test('populated ledger cold read is paged once and warm appends verify only their new rows', async t => {
  const {provider} = await preparedPublisher(t)
  const entries = provider.observed.ledgerAppends.length
  assert.ok(entries > 50)
  const before = provider.observed.historyRows
  const duplicate = await provider.invoke(Buffer.from(JSON.stringify(provider.observed.releaseRequests[0].body)),{runId:'2',runAttempt:2})
  assert.equal(duplicate.result.code,'ledger-operation-already-recorded')
  assert.equal(provider.observed.historyRows-before,entries+1)
  const warm = provider.observed.historyRows
  const queries = provider.observed.historyQueries
  await client(provider,'publisher','rename-assets').uploadOwned('SHA512SUMS',Buffer.from('isolated ledger-cost fixture\n'))
  assert.equal(provider.observed.historyRows-warm,3)
  assert.ok(provider.observed.historyQueries-queries <= 10)
})

// The metadata-only route must stop at the creator before any producer can start.
test('metadata continuation creator rejects absent and draft releases without mutations', async t => {
  const provider = await releaseLedgerProvider(t)
  for (const draft of [false,true]) {
    if (draft) await create(provider)
    const baseline = provider.observed.writeAttempts.length
    await assert.rejects(createReleaseDraft(client(provider,'creator'),provider.scope.tag,notes,{resumeMetadata:true}), /Metadata continuation requires an owned published release/)
    assert.equal(provider.observed.writeAttempts.length,baseline)
    assert.equal(provider.observed.release?.draft,draft ? true : undefined)
  }
})

// The publisher is also a direct entry, independent of the workflow's creator gate.
test('metadata continuation publisher rejects absent and draft releases without mutations', async t => {
  const provider = await releaseLedgerProvider(t)
  for (const draft of [false,true]) {
    const options = draft ? (await preparedPublisher(t,provider)).options : {repository:provider.enrollment.repository}
    const baseline = provider.observed.writeAttempts.length
    await assert.rejects(publishRelease(client(provider,'publisher','rename-assets'),provider.scope.tag,{...options,resumeMetadata:true}), /Metadata continuation requires an owned published release/)
    assert.equal(provider.observed.writeAttempts.length,baseline)
    assert.equal(provider.observed.release?.draft,draft ? true : undefined)
  }
})

test('metadata continuation cannot enter the final artifact uploader', async () => {
  await assert.rejects(uploadReleaseArtifacts('unused-stage',{DESKTOP_UPDATE_METADATA_CONTINUATION:'true'}), /Metadata continuation cannot upload release artifacts/)
})

// An inconsistent provider can return another valid signed view between inventory and derivation.
test('publication metadata derives only from the receipt-verified package and signature view', async t => {
  const {provider,signer,options,publisher} = await preparedPublisher(t)
  const source = provider.observed.release.assets.find(asset => asset.name === required.creator.files[0])
  const archive = provider.observed.release.assets.find(asset => asset.name === required['macos-aarch64'].files[1])
  const signature = provider.observed.release.assets.find(asset => asset.name === required['macos-aarch64'].files[2])
  const original = new Map(provider.observed.assets)
  const alternate = Buffer.from(fixtureBytes)
  alternate[0] ^= 1
  const verify = publisher.verifyInventory
  let first = true
  publisher.verifyInventory = async (...args) => {
    await verify(...args)
    if (first) {
      first = false
      provider.observed.assets.set(source.id,alternate)
      provider.observed.assets.set(archive.id,alternate)
      provider.observed.assets.set(signature.id,Buffer.from(signer.sign(alternate,'0.19.1')))
    }
  }
  const upload = publisher.uploadOwned
  publisher.uploadOwned = async (...args) => {
    for (const [id,bytes] of original) provider.observed.assets.set(id,bytes)
    return upload(...args)
  }
  const before = provider.observed.assetReads.length
  await publishRelease(publisher,provider.scope.tag,options)
  assert.equal(provider.observed.release.draft,false)
  const checksums = provider.observed.release.assets.find(asset => asset.name === 'SHA512SUMS')
  const checksumText = provider.observed.assets.get(checksums.id).toString()
  assert.equal(checksumText.split('\n').find(line => line.endsWith('  Fluux-Messenger_0.19.1_source.tar.gz')),
    `${createHash('sha512').update(fixtureBytes).digest('hex')}  Fluux-Messenger_0.19.1_source.tar.gz`)
  const latest = provider.observed.release.assets.find(asset => asset.name === 'latest.json')
  const manifest = JSON.parse(provider.observed.assets.get(latest.id).toString())
  assert.equal(manifest.platforms['darwin-aarch64'].signature,original.get(signature.id).toString().trim())
  assert.equal(provider.observed.assetReads.length-before,2*(original.size+2))
})


// Intent: a new or recoverable draft must pass protected tag enrollment before release writes.
test('creator command requires protected tag enrollment for new and existing drafts', async t => {
  const provider = await releaseLedgerProvider(t)
  writeFileSync(join(provider.scratch, 'RELEASE_NOTES.md'), notes)
  const env = {...context(provider), RELEASE_SOURCE_DIRECTORY:provider.scratch,
    GITHUB_OUTPUT:join(provider.scratch, 'unapproved-creator.output'), GITHUB_REF_PROTECTED:'true',
    GITHUB_EVENT_NAME:'push', GITHUB_REF:`refs/tags/${provider.scope.tag}`}
  for (const draft of [false, true]) {
    if (draft) await create(provider)
    const baseline = provider.observed.writeAttempts.length
    const result = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv:env})
    assert.equal(result.exitCode, 1)
    assert.match(result.stderr, /Release tag ruleset is not enrolled/)
    assert.equal(provider.observed.writeAttempts.length, baseline)
    assert.equal(existsSync(env.GITHUB_OUTPUT), false)
  }
  const stable = await provider.invoke(Buffer.alloc(0), {}, {creatorEnv:env, withTagRules:true})
  assert.equal(stable.exitCode, 0, stable.stderr)
  const outputs = creatorJobOutputs(releaseWorkflow(), env.GITHUB_OUTPUT)
  assert.equal(outputs.already_published, 'false')
  assert.equal(outputs.android_required, 'true')
  assert.equal(outputs.android_signing_mode, 'github')
  assert.equal(attempts(provider), 1)
})

// The workflow enters through this command, not the creator function's Boolean option.
test('creator command propagates metadata continuation before release or journal mutations', async t => {
  const provider = await releaseLedgerProvider(t)
  writeFileSync(join(provider.scratch,'RELEASE_NOTES.md'),notes)
  for (const draft of [false,true]) {
    if (draft) await create(provider)
    const output = join(provider.scratch,`creator-${draft}.output`)
    const baseline = {all:provider.observed.writeAttempts.length,release:provider.observed.releaseRequests.length,journal:provider.observed.ledgerAppends.length}
    const result = await provider.invoke(Buffer.alloc(0),{}, {creatorEnv:{...context(provider),
      RELEASE_SOURCE_DIRECTORY:provider.scratch,GITHUB_OUTPUT:output,DESKTOP_UPDATE_METADATA_CONTINUATION:'true'}})
    assert.equal(result.exitCode,1)
    assert.equal(result.stdout,'')
    assert.equal(result.stderr.trim(),'Metadata continuation requires an owned published release')
    assert.equal(existsSync(output),false)
    assert.deepEqual({all:provider.observed.writeAttempts.length,release:provider.observed.releaseRequests.length,journal:provider.observed.ledgerAppends.length},baseline)
    assert.equal(provider.observed.release?.draft,draft ? true : undefined)
  }
})

const originalSource = '1690a7ea1b38a08af133e4a83ad338fc01fdd631'
const repo = 'processone/fluux-messenger'
const tag = 'v0.19.1'
const workflow = `${repo}/.github/workflows/release.yml@`
const writer = 'ddfb833d48f18a221ee7d017309a8e1d90036c45'
const originalStableRunPath = '/actions/runs/50100589781'
const unsignedId = 17139682989
const retentionReadTime = Date.parse('2026-12-17T17:00:00Z')

// Retain-signed approval: recovery selects only the existing publisher; no creator, builder, or signer runs.
test('Stable recovery routes only to its guarded publisher steps', () => {
  const {jobs} = releaseWorkflow()
  const inputs = {recovery_writer:writer, tag}
  const github = {event_name:'workflow_dispatch'}
  const needs = Object.fromEntries(jobs['rename-assets'].needs.map(job => [job, {result:'skipped', outputs:{}}]))
  const env = {RETAINED_STABLE_WRITER:writer, DESKTOP_UPDATE_METADATA_CONTINUATION:'true'}
  const selected = expression => !expression || Boolean(new Function('github', 'inputs', 'needs', 'env', 'steps',
    `return (${expression.replaceAll('always()', 'true').replace(/needs\.([a-z-]+)/g, (_, job) => `needs['${job}']`)})`)(github, inputs, needs, env, {inspect_release:{outputs:{}},upload_producers:{outputs:{}}}))
  assert.deepEqual(Object.keys(jobs).filter(name => selected(jobs[name].if) &&
    (name === 'rename-assets' || [jobs[name].needs].flat().every(job => !job || needs[job].result === 'success'))), ['rename-assets'])
  const steps = jobs['rename-assets'].steps.filter(step => selected(step.if))
  assert.deepEqual(steps.filter(step => step.env?.GITHUB_TOKEN).map(step => step.run), [
    'node scripts/recover-retained-stable.mjs bind',
    'node scripts/recover-retained-stable.mjs publish "$RUNNER_TEMP/retained-stable-zips"',
  ])
  assert.deepEqual(steps.filter(step => step.uses === './.github/actions/setup-android-release-tools').map(step => step.name),
    ['Set up Android tools for Stable recovery'])
  const download = steps.find(step => step.with?.['artifact-ids'])
  assert.equal(download.with['run-id'], '${{ steps.bind_retained_stable.outputs.original_run }}')
  assert.equal(download.with['artifact-ids'], '${{ steps.bind_retained_stable.outputs.archive_ids }}')
  assert.equal(download.with['skip-decompress'], true)
  assert.equal(download.with['digest-mismatch'], 'error')
})

// Retain-signed approval: fresh first attempt from the exact approved writer, without conflicting settings.
test('Stable recovery rejects a rerun, another ref, changed writer or conflicting release inputs', () => {
  const env = {GITHUB_REPOSITORY:repo, GITHUB_REPOSITORY_ID:'1142496791', RELEASE_TAG:tag, GITHUB_JOB:'rename-assets',
    GITHUB_EVENT_NAME:'workflow_dispatch', GITHUB_REF:'refs/heads/main', GITHUB_REF_PROTECTED:'true',
    GITHUB_WORKFLOW_REF:`${workflow}refs/heads/main`, GITHUB_RUN_ATTEMPT:'1', GITHUB_RUN_ID:'50100589782',
    GITHUB_WORKFLOW_SHA:writer, RETAINED_STABLE_WRITER:writer, REPLACE_DELETED_BETA_DRAFT:'false',
    DESKTOP_UPDATE_METADATA_CONTINUATION:'false', DESKTOP_UPDATE_METADATA_WRITER:'', DESKTOP_UPDATE_CHANNELS_ENABLED:'true',
    DESKTOP_UPDATE_BRIDGE_VERSION:'0.19.1', DESKTOP_UPDATE_BETA_FIRST_TAG:''}
  assert.doesNotThrow(() => assertStableRecoveryDispatch(env))
  for (const [key, value] of Object.entries({RELEASE_TAG:'v0.19.2', GITHUB_RUN_ATTEMPT:'2', GITHUB_REF:'refs/heads/feature',
    GITHUB_REF_PROTECTED:'false', GITHUB_RUN_ID:'50144699462', GITHUB_WORKFLOW_SHA:originalSource, REPLACE_DELETED_BETA_DRAFT:'true', DESKTOP_UPDATE_METADATA_CONTINUATION:'true',
    DESKTOP_UPDATE_METADATA_WRITER:writer, DESKTOP_UPDATE_BRIDGE_VERSION:'', DESKTOP_UPDATE_BETA_FIRST_TAG:'v0.19.1-beta.2'})) {
    assert.throws(() => assertStableRecoveryDispatch({...env, [key]:value}), /exact protected-main writer dispatch/, key)
  }
})

function replayStableRecovery(rows) {
  return async path => {
    if (path === originalStableRunPath || path === `${originalStableRunPath}/attempts/1`) return {
      ...(path === originalStableRunPath ? rows['run-2'] : rows['run-1']), workflow_id:227129364, conclusion:'failure',
    }
    if (path === `${originalStableRunPath}/attempts/1/jobs?per_page=100&page=1`) return rows['jobs-1']
    if (path === `${originalStableRunPath}/artifacts?per_page=100&page=1`) return rows.artifacts
    if (path === `/actions/artifacts/${unsignedId}`) return rows.artifacts.artifacts.find(row => row.id === unsignedId)
    throw new Error(`Unexpected hosted read: ${path}`)
  }
}

// Retain-signed approval: recover exact original archive IDs, not jobs carried over from attempt 2.
test('Stable recovery binds ten original producer ZIPs and the one unsigned Android input', async t => {
  const result = await bindStableRecoveryArchives(replayStableRecovery(stableRerun), retentionReadTime)
  assert.deepEqual(result.map(({id}) => id), [17136629462, 17140318214, 17140940587, 17139906197,
    17137134378, 17140141276, 17139438582, 17138916739, 17139090683, 17138476985, 17139682989])
  await assert.rejects(bindStableRecoveryArchives(replayStableRecovery(stableRerun),
    Date.parse('2026-12-25T00:00:00Z')), /expired|unusable|provenance|invalid/i)
  t.diagnostic(`Attempt 1 archive IDs: ${result.map(({id}) => id).join(', ')}`)
  for (const [change, error] of [
    [rows => { rows.artifacts.artifacts.find(row => row.id === 17139906197).id++ }, /archive binding changed: windows/],
    [rows => { rows['jobs-1'].jobs.find(row => row.id === 154479693062).id++ }, /archive binding changed: android-arm64/],
    [rows => { rows.artifacts.artifacts.find(row => row.id === unsignedId).expired = true }, /Unsigned Android artifact provenance mismatch/],
    [rows => { rows['run-2'].run_attempt++ }, /Original Stable Release run changed/],
    [rows => {
      rows.artifacts.total_count++
      rows.artifacts.artifacts.push({...rows.artifacts.artifacts[0], id:17140940588, name:'release-50100589781-2-macos-x86_64'})
    }, /Original Stable archive set changed/],
  ]) {
    const rows = structuredClone(stableRerun)
    change(rows)
    await assert.rejects(bindStableRecoveryArchives(replayStableRecovery(rows), retentionReadTime), error)
  }
})

// Retain-signed approval: a REST/GraphQL disagreement stops the actual protected reader before draft work.
test('Stable recovery makes no release write when its protected reader sees disagreeing heads', async t => {
  const provider = await releaseLedgerProvider(t)
  const publisher = client(provider, 'publisher', 'rename-assets')
  provider.ledgerViews((api, current) => api === 'graphql' ? '1'.repeat(40) : current)
  await assert.rejects(missingStableUploads(publisher, [], ''), {code:'ledger-identity-or-head-drift'})
  assert.deepEqual(provider.observed.releaseRequests, [])
  assert.deepEqual(provider.observed.ledgerAppends, [])
  t.diagnostic('REST/GraphQL disagreement: no journal appends and no release writes.')
})

async function retainedStableReceipts(t, {historicalAttempt = 1} = {}) {
  const provider = await releaseLedgerProvider(t, {latestStableTag:'v0.19.0', stableRetained:true})
  const signer = createDisposableSigner()
  t.after(() => signer.close())
  const expectedNotes = stableNotesWithLinks
  const origin = context(provider, 'rename-assets')
  const {releaseId} = await createReleaseDraft(client(provider), tag, expectedNotes)
  const metadataState = {paused:false, beta:null, watermark:'0.19.1-beta.2', packages:{}}
  const metadataHead = provider.initializeMetadata(metadataState)
  const stagedBytes = name => name.endsWith('.sig') ? Buffer.from(signer.sign(fixtureBytes, '0.19.1')) : fixtureBytes
  const retains = new Map()
  const originalFiles = [...required.creator.files, ...required['macos-aarch64'].files.slice(0, 2)]
  const recoveryFiles = [required['macos-aarch64'].files[2], ...required['macos-x86_64'].files, required.windows.files[0]]
  const recovery = context(provider, 'rename-assets', {runId:'2'})
  for (const [producer, {files}] of Object.entries(required)) {
    for (const name of files) {
      const env = originalFiles.includes(name)
        ? name === originalFiles.at(-1) && historicalAttempt !== 1 ? context(provider, 'rename-assets', {runAttempt:historicalAttempt}) : origin
        : recoveryFiles.includes(name) ? recovery : null
      if (!env) continue
      const uploader = productionClient(producer, env, origin.GITHUB_WORKFLOW_SHA, provider.enrollment)
      retains.set(name, await uploader.uploadOwned(name, stagedBytes(name)))
    }
  }
  const {ledgerAppends} = provider.observed
  const pin = (id, producer) => {
    const receipt = ledgerAppends.find(({record}) => record.type === 'receipt' && record.receipt.id === id)
    const claim = ledgerAppends.find(({oid}) => oid === receipt.record.claimCommitOid)
    return {id, producer, reservation:claim.record.reservationCommitOid, claim:claim.oid, receipt:receipt.oid}
  }
  const group = files => Object.fromEntries(files.map(name => [name, pin(retains.get(name).id,
    Object.keys(required).find(producer => required[producer].files.includes(name)))]))
  const pins = {draftId:releaseId, ledgerHead:ledgerAppends.at(-1).oid, ledgerSequence:27, metadataHead, stableId:463729693,
    creator:pin(releaseId, 'creator'), recoveryRun:recovery.GITHUB_RUN_ID,
    recoveryWriter:recovery.GITHUB_WORKFLOW_SHA, originalUploads:group(originalFiles), recoveryUploads:group(recoveryFiles)}
  return {provider, signer, origin, expectedNotes, releaseId, retains, metadataState, metadataHead, stagedBytes, pins}
}

// FLM-1812: matching the reservation, claim and receipt cannot substitute for attempt-1 provenance.
test('Stable recovery rejects an exact historical upload triplet from attempt 2', async t => {
  const {provider, pins, origin} = await retainedStableReceipts(t, {historicalAttempt:2})
  const writer = client(provider, 'publisher', 'rename-assets')
  const writes = provider.observed.writeAttempts.length
  await assert.rejects(assertStableRecoveryLedger(writer, pins, origin), /Retained Stable receipt changed: .*aarch64.app.tar.gz/)
  assert.equal(provider.observed.writeAttempts.length, writes)
  t.diagnostic('A signed upload triplet with matching OIDs and asset ID was rejected solely because its run attempt was 2.')
})

async function retainedStableFixture(t) {
  const fixture = await retainedStableReceipts(t)
  const {provider, signer, origin, expectedNotes, pins} = fixture
  const {stagedBytes} = fixture
  const archiveTool = process.platform === 'win32' ? portableArchive : runnerArchive
  const cwd = process.cwd()
  let archives
  try {
    process.chdir(provider.scratch)
    stagePublisherFiles(provider, stagedBytes)
    await downloadPublisherArchives(provider, origin, {archiveTool})
    archives = await bindProducerArchives(client(provider, 'publisher', 'rename-assets'), origin)
  } finally { process.chdir(cwd) }
  const root = join(provider.scratch, 'release-inputs')
  const unsignedName = `android-unsigned-${origin.GITHUB_RUN_ID}-1`
  const unsignedFolder = join(root, unsignedName)
  mkdirSync(unsignedFolder)
  writeFileSync(join(provider.scratch, 'unsigned.apk'), fixtureBytes)
  const unsignedZip = archiveTool === runnerArchive
    ? execFileSync('zip', ['-q', '-', 'unsigned.apk'], {cwd:provider.scratch})
    : Buffer.from(JSON.stringify([['unsigned.apk', fixtureBytes.toString('base64')]]))
  writeFileSync(join(unsignedFolder, 'artifact'), unsignedZip)
  archives.push({name:unsignedName, id:unsignedId, size:unsignedZip.length, digest:`sha256:${createHash('sha256').update(unsignedZip).digest('hex')}`})
  Object.assign(origin,{ANDROID_BUILD_ATTEMPT:'1', ANDROID_UNSIGNED_ARTIFACT_ID:String(unsignedId),
    ANDROID_UNSIGNED_ARCHIVE_DIGEST:createHash('sha256').update(unsignedZip).digest('hex'),
    ANDROID_UNSIGNED_SHA256:createHash('sha256').update(fixtureBytes).digest('hex')})
  const fresh = {...context(provider, 'rename-assets', {runId:'3'}), RUNNER_TEMP:provider.scratch}
  const recover = (candidate = pins) => recoverStableDraft(root, archives, fresh, {pins:candidate, origin, ledgerEnrollment:provider.enrollment,
    notes:expectedNotes, publicKey:signer.publicKey, unzip:archiveTool.unzip,
    verifyAndroid(unsigned, signed) {
      assert.deepEqual(readFileSync(unsigned), fixtureBytes)
      assert.deepEqual(readFileSync(signed), fixtureBytes)
    }})
  const zipPath = join(root, archives.find(({producer}) => producer === 'windows').name, 'artifact')
  return {...fixture, recover, archiveTool, zipPath}
}

// Retain-signed approval: read bound archives, keep the same draft and eight asset IDs, and never write on drift.
test('Stable recovery publishes the same draft from bound archives and stops on late drift', async t => {
  const {provider, recover, releaseId, retains, archiveTool, zipPath, metadataState, metadataHead, pins, stagedBytes} = await retainedStableFixture(t)
  const writes = provider.observed.writeAttempts.length
  const windowsName = required.windows.files[0]
  const windows = retains.get(windowsName)
  for (const [candidate, expected] of [
    [{...pins, ledgerHead:pins.creator.receipt}, {code:'ledger-write-fence-head-drift'}],
    [{...pins, ledgerSequence:pins.ledgerSequence - 1}, /ledger head changed/],
    [{...pins, recoveryWriter:pins.ledgerHead}, /Retained Stable receipt changed/],
    [{...pins, recoveryUploads:{...pins.recoveryUploads,
      [windowsName]:{...pins.recoveryUploads[windowsName], claim:pins.creator.claim}}}, /Retained Stable receipt changed: .*setup.exe/],
    [{...pins, creator:{...pins.creator, receipt:pins.ledgerHead}}, /Retained Stable draft receipts changed/],
  ]) {
    await assert.rejects(recover(candidate), expected)
    assert.equal(provider.observed.writeAttempts.length, writes)
  }
  provider.observed.assets.set(windows.id, Buffer.from('different retained bytes'))
  await assert.rejects(recover(), /upload or receipt changed: .*setup.exe/)
  provider.observed.assets.set(windows.id, stagedBytes(windowsName))
  assert.equal(provider.observed.writeAttempts.length, writes)
  const originalZip = readFileSync(zipPath)
  const changedZip = Buffer.from(originalZip)
  changedZip[0] ^= 1
  writeFileSync(zipPath, changedZip)
  await assert.rejects(recover(), /Bound producer ZIP digest mismatch/)
  assert.equal(provider.observed.writeAttempts.length, writes)
  writeFileSync(zipPath, originalZip)

  const injectAfterReadback = change => {
    const reads = provider.observed.assetReads.length
    provider.ledgerViews((api, current) => {
      if (api === 'rest' && provider.observed.assetReads.length >= reads + retains.size) {
        provider.ledgerViews(undefined)
        change()
      }
      return current
    })
  }
  injectAfterReadback(() => provider.initializeMetadata({...metadataState, paused:true}))
  await assert.rejects(recover(), /Stable metadata baseline changed/)
  assert.equal(provider.observed.writeAttempts.length, writes)
  assert.equal(provider.initializeMetadata(metadataState), metadataHead)

  let removed
  injectAfterReadback(() => { removed = provider.observed.release.assets.pop() })
  await assert.rejects(recover(), /Retained Stable draft changed before a write/)
  assert.equal(provider.observed.writeAttempts.length, writes)
  provider.observed.release.assets.push(removed)

  const {releaseRequests, ledgerAppends, writeAttempts, ledgerHeads, requestIds} = provider.observed
  const requests = releaseRequests.length
  const appends = ledgerAppends.length
  let receiptLag = true
  const fetch = globalThis.fetch
  let lateClaim
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    const entry = ledgerAppends[appends + 1]
    if (!lateClaim && entry?.oid === provider.head() && new URL(target).pathname === `/repos/${repo}/releases/${releaseId}`) {
      lateClaim = entry
      assert.deepEqual(ledgerHeads.slice(-2).map(({oid}) => oid), [entry.oid, entry.oid])
      const writesAtClaim = writeAttempts.length
      provider.ledgerViews((api, current) => {
        if (current === entry.oid && ledgerHeads.length < 4) {
          assert.equal(writeAttempts.length, writesAtClaim)
          if (api === 'graphql' && ledgerHeads.length === 1) return entry.record.previousHead
        }
        if (api === 'rest' && ledgerAppends[appends + 2]?.oid === current && receiptLag) {
          receiptLag = false
          assert.equal(writeAttempts.length, writesAtClaim + 2)
          return ledgerAppends[appends + 2].record.previousHead
        }
        return current
      })
    }
    return fetch(target, options)
  })
  const stderr = t.mock.method(console, 'error', () => {})
  const manifest = await recover()
  const receipt = ledgerAppends[appends + 2]
  const journalLogs = stderr.mock.calls.map(({arguments:args}) => JSON.parse(args[1]))
  assert.deepEqual(journalLogs.map(({phase, sequence, expected, rest, graphql, outcome}) => [phase, sequence, expected, rest, graphql, outcome]), [
    ['post-claim', lateClaim.record.sequence, lateClaim.oid, lateClaim.oid, lateClaim.record.previousHead, 'ledger-expected-head-lag'],
    ['append-receipt', receipt.record.sequence, receipt.oid, receipt.record.previousHead, receipt.oid, 'ledger-expected-head-lag'],
  ])
  for (const {restRequestId, graphqlRequestId, appendRequestId} of journalLogs) {
    assert.ok([restRequestId, graphqlRequestId, appendRequestId].every(id => requestIds.includes(id)))
  }
  assert.equal(receiptLag, false)
  for (const entry of journalLogs) t.diagnostic(JSON.stringify(entry))
  const release = await client(provider, 'publisher', 'rename-assets').ownedRelease()
  assert.equal(release.id, releaseId)
  assert.equal(release.draft, false)
  assert.equal(release.body.split('\n').filter(Boolean).at(-1), windowsWarning)
  const {state, feed} = await readPilotMetadata(provider, client(provider, 'publisher', 'rename-assets'))
  assert.equal(state.bridge, '0.19.1')
  assert.equal(state.watermark, '0.19.1')
  assert.deepEqual(feed, manifest)
  const releaseWrites = releaseRequests.slice(requests)
  assert.ok(releaseWrites.every(({method, path}) => method !== 'DELETE' && !(method === 'POST' && path.endsWith('/releases'))))
  const uploads = releaseWrites.filter(({method, path}) => method === 'POST' && path.includes('/assets?'))
  const uploaded = uploads.map(({path}) => new URL(`https://uploads.github.com${path}`).searchParams.get('name'))
  assert.deepEqual(uploaded.sort(), [...Object.values(required).flatMap(({files}) => files).filter(name => !retains.has(name)), 'SHA512SUMS', 'latest.json'].sort())
  for (const [name, {id}] of retains) {
    assert.ok(release.assets.some(asset => asset.id === id))
    assert.deepEqual(provider.observed.assets.get(id), stagedBytes(name))
  }
  t.diagnostic(`${archiveTool === runnerArchive ? 'Raw ZIP' : 'Portable archive'} recovery published draft ${releaseId}; retained IDs ${[...retains.values()].map(({id}) => id).join(', ')} and bytes; uploaded ${uploads.length} missing/generated files.`)
  t.diagnostic('Wrong receipt pins or bytes, changed ZIP bytes, late metadata drift and late loss of an asset added zero writes.')
})


// Retain-signed approval: a drift during post-claim reads cannot authorize the provider send.
test('Stable recovery withholds the send grant and leaves the claim unresolved on post-claim drift', async t => {
  for (const [label, expected] of [['metadata', /Stable metadata baseline changed/], ['journal', {code:'ledger-write-fence-head-drift'}]]) {
    await t.test(label, async subtest => {
      const {provider, recover, releaseId, metadataState, pins} = await retainedStableFixture(subtest)
      const {releaseRequests, ledgerAppends} = provider.observed
      const before = {providerWrites:releaseRequests.length, appends:ledgerAppends.length}
      const triggerPath = `/repos/${repo}/${label === 'metadata' ? 'git/ref/heads/desktop-update-metadata' : `releases/${releaseId}`}`
      let triggered = false
      const fetch = globalThis.fetch
      subtest.mock.method(globalThis, 'fetch', async (target, options) => {
        if (!triggered && new URL(target).pathname === triggerPath && ledgerAppends.at(-1)?.record.type === 'claim') {
          triggered = true
          const claim = ledgerAppends.at(-1)
          assert.deepEqual(provider.observed.ledgerHeads.slice(-2).map(({api, oid}) => [api, oid]),
            [['rest',claim.oid], ['graphql',claim.oid]])
          if (label === 'metadata') provider.initializeMetadata({...metadataState, paused:true})
          else provider.ledgerViews((api, current) => api === 'graphql' ? pins.creator.receipt : current)
        }
        return fetch(target, options)
      })
      await assert.rejects(recover(), expected)
      assert.equal(triggered, true)
      assert.equal(releaseRequests.length, before.providerWrites)
      assert.deepEqual(ledgerAppends.slice(before.appends).map(({record}) => record.type), ['reservation','claim'])
      provider.ledgerViews(undefined)
      await assert.rejects(client(provider, 'publisher', 'rename-assets').verifiedLedger(), /unresolved operation/)
      subtest.diagnostic(`Post-claim ${label} drift: zero provider writes, one unresolved protected claim.`)
    })
  }
})

// FLM-1812: neither reservation nor send may use an external baseline read before a predecessor retry.
test('Stable recovery rechecks the baseline when the final journal pair retries', async t => {
  for (const phase of ['before-reservation', 'post-claim']) {
    await t.test(phase, async subtest => {
      const {provider, recover, metadataState} = await retainedStableFixture(subtest)
      const {ledgerAppends, releaseRequests} = provider.observed
      const before = {appends:ledgerAppends.length, sends:releaseRequests.length}
      const firstReceipt = phase === 'before-reservation'
      let drifted = false
      const fetch = globalThis.fetch
      subtest.mock.method(globalThis, 'fetch', async (url, opts) => {
        const response = await fetch(url, opts)
        const entry = ledgerAppends.at(-1)
        if (!drifted && ledgerAppends.length === before.appends + (firstReceipt ? 3 : 2)
            && new URL(url).pathname === `/repos/${repo}/git/ref/heads/desktop-update-metadata`) {
          provider.ledgerViews((api, current) => {
            if (api !== 'graphql' || current !== entry.oid) return current
            provider.ledgerViews(undefined)
            provider.initializeMetadata({...metadataState, paused:true})
            drifted = true
            return entry.record.previousHead
          })
        }
        return response
      })
      const stderr = subtest.mock.method(console, 'error', () => {})
      await assert.rejects(recover(), /Stable metadata baseline changed/)
      assert.equal(drifted, true)
      const lag = stderr.mock.calls.map(({arguments:args}) => JSON.parse(args[1])).find(({outcome}) => outcome === 'ledger-expected-head-lag')
      assert.equal(lag.phase, phase)
      assert.deepEqual(ledgerAppends.slice(before.appends).map(({record}) => record.type),
        firstReceipt ? ['reservation', 'claim', 'receipt'] : ['reservation', 'claim'])
      assert.equal(releaseRequests.length - before.sends, firstReceipt ? 1 : 0)
      subtest.diagnostic(`${phase}: metadata changed during predecessor read; no further journal append or provider send.`)
    })
  }
})

// FLM-1812: the retained Stable fence never replays an append or sends past an unverified claim or receipt.
test('Stable recovery stops on lag expiry, identity drift, CAS conflict and lost acknowledgements', async t => {
  for (const [mode, code, entries, providerWrites, extraAttempts] of [
    ['stable-persistent-predecessor', 'ledger-write-fence-head-not-converged', ['reservation'], 0, 1],
    ['stable-stall-graphql', 'ledger-write-fence-head-not-converged', ['reservation'], 0, 1],
    ['identity-drift', 'ledger-identity-drift', ['reservation'], 0, 1],
    ['cas-conflict', 'ledger-graphql-outcome-held', [], 0, 1],
    ['lost-claim-response', 'write-transport-unknown', ['reservation','claim'], 0, 2],
    ['lost-receipt-response', 'write-transport-unknown', ['reservation','claim','receipt'], 1, 4],
  ]) {
    await t.test(mode, async subtest => {
      const {provider, recover} = await retainedStableFixture(subtest)
      const {ledgerAppends, writeAttempts, releaseRequests} = provider.observed
      const before = {appends:ledgerAppends.length, writes:writeAttempts.length, sends:releaseRequests.length}
      let lagStart
      if (['stable-persistent-predecessor', 'stable-stall-graphql', 'identity-drift'].includes(mode)) {
        let reads = 0
        provider.ledgerViews((api, current) => {
          const reserved = ledgerAppends[before.appends]
          if (api !== 'graphql' || reserved?.oid !== current) return current
          reads++
          lagStart ??= performance.now()
          if (mode === 'identity-drift' || mode === 'stable-stall-graphql' && reads === 2) provider.mode(mode)
          return reserved.record.previousHead
        })
      } else provider.mode(mode)
      const stderr = subtest.mock.method(console, 'error', () => {})
      await assert.rejects(recover(), {code})
      if (mode === 'stable-stall-graphql') {
        const elapsed = Math.round(performance.now() - lagStart)
        assert.ok(elapsed >= 13_500 && elapsed < 18_000, `Stalled retry ended after ${elapsed} ms`)
        subtest.diagnostic(`The stalled retry I/O ended after ${elapsed} ms.`)
      }
      assert.deepEqual(ledgerAppends.slice(before.appends).map(({record}) => record.type), entries)
      assert.equal(releaseRequests.length - before.sends, providerWrites)
      assert.equal(writeAttempts.length - before.writes, extraAttempts)
      assert.ok(stderr.mock.calls.length)
      const logs = stderr.mock.calls.map(({arguments:args}) => JSON.parse(args[1]))
      assert.equal(logs.at(-1).outcome, code)
      assert.equal(logs.at(-1).phase, `append-${mode === 'lost-receipt-response' ? 'receipt' : mode === 'lost-claim-response' ? 'claim' : 'reservation'}`)
      assert.doesNotMatch(JSON.stringify(logs), /disposable-local-test-token|Bearer|invocationId|bodySha256|private-fixture-payload/)
      if (mode.startsWith('stable-')) {
        const reads = logs.filter(({attempt}) => attempt)
        assert.equal(reads.length, mode === 'stable-persistent-predecessor' ? 4 : 2)
        assert.equal(reads[0].graphql, ledgerAppends[before.appends].record.previousHead)
        assert.equal(reads.at(-1).graphql, mode === 'stable-stall-graphql' ? null : reads[0].graphql)
        if (mode === 'stable-stall-graphql') {
          assert.equal(reads.at(-1).failedRequestId, provider.observed.requestIds.at(-1))
          subtest.diagnostic(`Partial HTTP response retained request ID ${reads.at(-1).failedRequestId}, without its body.`)
        }
      }
      if (entries.length) {
        provider.mode(undefined)
        provider.ledgerViews(undefined)
        await assert.rejects(recover(), {code:'ledger-write-fence-head-drift'})
        assert.equal(writeAttempts.length - before.writes, extraAttempts)
      }
      subtest.diagnostic(`${logs.at(-1).phase}: ${code}; ${extraAttempts} mutation attempts, ${providerWrites} provider sends.`)
    })
  }
})

async function slimPublisher(t, {slim = true, signer, capacity} = {}) {
  const provider = await releaseLedgerProvider(t,{capacity})
  if (!signer) {
    signer = createDisposableSigner()
    t.after(() => signer.close())
  }
  await createReleaseDraft(client(provider), provider.scope.tag, notes, {slim})
  const env = {...context(provider, 'rename-assets', {producer:'publisher'}), WINDOWS_INSTALLER_SIGNING:'authenticode',
    ANDROID_SIGN_ATTEMPT:'1', ANDROID_SIGNED_SHA256:createHash('sha256').update(fixtureBytes).digest('hex')}
  env.RELEASE_SOURCE_DIRECTORY = provider.scratch
  writeFileSync(join(provider.scratch,'RELEASE_NOTES.md'),notes)
  const previous = process.cwd()
  try {
    process.chdir(provider.scratch)
    stagePublisherFiles(provider, name => name.endsWith('.sig') ? Buffer.from(signer.sign(fixtureBytes, '0.19.1')) : fixtureBytes)
  } finally { process.chdir(previous) }
  const archiveTool = process.platform === 'win32' ? portableArchive : runnerArchive
  env.PRODUCER_ARCHIVE_BINDING = await downloadPublisherArchives(provider, env, {archiveTool})
  const workflow = releaseWorkflow().jobs['rename-assets']
  const steps = Object.fromEntries(workflow.steps.filter(step => step.id).map(step => [step.id, step]))
  const publishOptions = {repository:provider.enrollment.repository, publicKey:signer.publicKey, taggedNotes:notes,
    windowsInstallerSigning:'authenticode'}
  const execute = async (id, current, extra = {}) => {
    const output = join(provider.scratch, `${id}-${current.GITHUB_RUN_ATTEMPT}.output`)
    rmSync(output, {force:true})
    const args = steps[id].run.match(/[^ ]+|"[^"]*"/g).slice(2).map(arg =>
      arg.replaceAll('"', '').replace('$RUNNER_TEMP', provider.scratch).replace('fluux-producer-inputs','release-inputs'))
    await runUploadCommand(args, {...current,GITHUB_OUTPUT:output}, {
      ...protectedOptions(provider), unzip:archiveTool.unzip, verifyAndroid:async () => {}, ...extra,
    })
    return existsSync(output) ? Object.fromEntries(readFileSync(output,'utf8').trimEnd().split('\n').map(line => {
      const equals = line.indexOf('=')
      return [line.slice(0,equals),line.slice(equals + 1)]
    })) : {}
  }
  const publish = async (options = {}, beforePublish, attempt = 1, checkAndroid) => {
    const current = {...env,...context(provider,'rename-assets',{producer:'publisher',runAttempt:attempt})}
    const outputs = {inspect_release:{outputs:await execute('inspect_release',current)},upload_producers:{outputs:{}}}
    const enabled = step => new Function('env','needs','steps',`return (${step.if.replace('needs.create-release', "needs['create-release']")})`)(
      {RETAINED_STABLE_WRITER:''},{'create-release':{outputs:{already_published:'false'}}},outputs)
    if (enabled(steps.prepare_producers)) {
      rmSync(join(provider.scratch,'fluux-producer-staging'), {recursive:true,force:true})
      const prepared = await execute('prepare_producers',current,checkAndroid && {verifyAndroid:checkAndroid})
      current.PRODUCER_STAGING_BINDING = evaluateBinding(steps.upload_producers.env.PRODUCER_STAGING_BINDING,'steps',
        {prepare_producers:{outputs:prepared}})
      assert.equal(enabled(steps.upload_producers),true)
      outputs.upload_producers.outputs = await execute('upload_producers',current,{
        async publish(writer, tag) {
          beforePublish?.()
          return publishRelease(writer, tag, {...publishOptions, ...options})
        },
      })
    }
    const final = workflow.steps.find(step => step.run === 'node scripts/rename-release-assets.js "$RELEASE_TAG"')
    if (!enabled(final)) return
    const writer = productionClient('publisher',current,provider.scope.source,provider.enrollment)
    await publishRelease(writer,provider.scope.tag,{...publishOptions,...options})
  }
  return {provider, env, publish, publishOptions}
}

// FLM-1653: signed transitions replace per-asset receipts, but complete final-name inventory still gates publication.
test('slim ledger seals the delivered inventory in six entries or advances the feed in nine', async t => {
  for (const channelsEnabled of [false, true]) await t.test(channelsEnabled ? 'feed advance' : 'no feed advance', async t => {
    const {provider, publish, publishOptions} = await slimPublisher(t)
    const parent = provider.initializeMetadata()
    const requestBaseline = provider.observed.requestIds.length
    await publish({channelsEnabled, bridgeVersion:'0.19.1'})
    const requests = provider.observed.requestIds.length - requestBaseline
    const writer = client(provider,'publisher','rename-assets')
    const ledger = await writer.verifiedLedger()
    assert.equal(ledger.sequence, channelsEnabled ? 9 : 6)
    assert.deepEqual(ledger.claims.map(({record}) => record.request.path.split('/').slice(4).join('/')),
      ['releases', `releases/${provider.observed.release.id}`, ...(channelsEnabled ? ['git/refs/heads/desktop-update-metadata'] : [])])
    const names = Object.values(required).flatMap(({files}) => files.map(name => getNewName(name,'0.19.1') || name))
    assert.deepEqual(provider.observed.release.assets.map(asset => asset.name).sort(), [...names,'SHA512SUMS','latest.json'].sort())
    assert.equal(provider.observed.release.draft, false)
    assert.equal(provider.metadataHead !== parent, channelsEnabled)
    const writes = provider.observed.writeAttempts.length
    await publishRelease(writer, provider.scope.tag, publishOptions)
    assert.equal(provider.observed.writeAttempts.length, writes)
    const apk = provider.observed.release.assets.find(asset => asset.name === apkName)
    provider.observed.assets.set(apk.id, Buffer.alloc(apk.size))
    await assert.rejects(publishRelease(writer, provider.scope.tag, publishOptions), /Published inventory seal mismatch/)
    assert.equal(provider.observed.writeAttempts.length, writes)
    t.diagnostic(`Published ${names.length + 2} final-name assets with ${ledger.sequence} signed records and ${requests} modeled publisher API calls. Published rerun transmitted no writes.`)
  })
})

// FLM-1653: do not adopt or resend ambiguous uploads, even if a clean listing hides the original outcome.
test('slim ledger stops after a lost upload and refuses visible and invisible outcomes on another attempt', async t => {
  for (const visible of [true,false]) await t.test(visible ? 'matching APK visible' : 'no asset visible', async t => {
    const {provider, publish} = await slimPublisher(t)
    provider.mode(visible ? 'lost-android-upload-response' : 'upload-provider-error')
    await assert.rejects(publish(), error => {
      assert.match(error.message, /Upload stopped for draft \d+, run 1, upload attempt 1; reconcile/)
      assert.ok(error.message.includes(apkName))
      if (!visible) assert.ok(error.message.includes(`HTTP 503, request ${provider.observed.requestIds.at(-1)}`))
      assert.ok(!error.message.includes('Provider write outcome unavailable'))
      t.diagnostic(error.message)
      return true
    })
    assert.equal(provider.observed.release.assets.some(asset => asset.name === apkName), visible)
    const baseline = provider.observed.writeAttempts.length
    provider.mode('normal')
    const writer = client(provider,'publisher','rename-assets')
    await assert.rejects(publish({},undefined,2), visible ? /must be empty; reconcile/ : /proof no earlier attempt reached uploads/)
    assert.equal(provider.observed.writeAttempts.length, baseline)
    assert.equal(provider.observed.release.draft, true)
    assert.equal((await writer.verifiedLedger()).sequence, 3)
    t.diagnostic(`Ambiguous upload held draft ${provider.observed.release.id} with no resend or publish.`)
  })
})

// FLM-1653: an acknowledged upload is not a substitute for rechecking the delivered set and digests before public writes.
test('slim ledger does not publish an incomplete or altered draft inventory', async t => {
  for (const missing of [true,false]) await t.test(missing ? 'missing package' : 'altered package', async t => {
    const {provider, publish} = await slimPublisher(t)
    await assert.rejects(publish({}, () => {
      const index = provider.observed.release.assets.findIndex(asset => asset.name === apkName)
      const apk = provider.observed.release.assets[index]
      if (missing) provider.observed.release.assets.splice(index,1)
      else provider.observed.assets.set(apk.id,Buffer.alloc(apk.size))
    }), missing ? /inventory incomplete/ : /does not match this publisher invocation/)
    assert.equal(provider.observed.release.draft,true)
    assert.equal((await client(provider,'publisher','rename-assets').verifiedLedger()).sequence,3)
  })
})

// FLM-1653: preserve the signed publication claim when GitHub may have applied the write.
test('slim ledger never replays publication after a lost response', async t => {
  const {provider, publish, publishOptions} = await slimPublisher(t)
  provider.mode('lost-publication-response')
  await assert.rejects(publish(), /write-transport-unknown/)
  assert.equal(provider.observed.release.draft,false)
  const writer = client(provider,'publisher','rename-assets')
  const ledger = await provider.journal({producer:'publisher'}).inspect()
  assert.equal(ledger.sequence,5)
  assert.equal(ledger.claims.at(-1).receipt,null)
  const baseline = attempts(provider)
  await assert.rejects(publishRelease(writer,provider.scope.tag,publishOptions), /unresolved operation/)
  assert.equal(attempts(provider),baseline)
  t.diagnostic('GitHub modeled a public release with an unresolved claim; the next publisher sent no writes.')
})

// FLM-1653: journal the non-forced feed move, not the preparatory tree or commit.
test('slim ledger leaves a competing feed advance intact', async t => {
  const {provider, publish} = await slimPublisher(t)
  const parent = provider.initializeMetadata()
  provider.mode('competing-feed-advance')
  await assert.rejects(publish({channelsEnabled:true,bridgeVersion:'0.19.1'}), /write-provider-response-held/)
  const ledger = await provider.journal({producer:'publisher'}).inspect()
  assert.equal(ledger.sequence,8)
  assert.equal(ledger.claims.at(-1).receipt,null)
  const reader = client(provider,'publisher','rename-assets')
  const commit = await reader(`/git/commits/${provider.metadataHead}`)
  assert.deepEqual(commit.parents,[{sha:parent}])
  assert.equal(commit.message,'Competing feed advance')
  assert.equal(provider.observed.release.draft,false)
  t.diagnostic('One conditional feed request was refused; the competing commit remained at the ref.')
})

// FLM-1653 keeps the offline-signing handoff when the original attempt never reached uploads.
test('slim ledger permits a later attempt only after a known skipped upload step', async t => {
  const {provider, publish} = await slimPublisher(t)
  const jobs = provider.observed.actions.get('/actions/runs/1/attempts/1/jobs?per_page=100&page=1')
  const publisher = jobs.jobs.find(job => job.name === 'Verify and Publish Release Assets')
  await assert.rejects(publish({},undefined,1,async () => { throw new Error('APK verification stopped') }), /APK verification stopped/)
  assert.equal(attempts(provider),1)
  publisher.steps = [{name:'Upload the verified producer set sequentially',status:'completed',conclusion:'skipped'}]
  await publish({},undefined,2)
  assert.equal(provider.observed.release.draft,false)
  assert.equal((await client(provider,'publisher','rename-assets').verifiedLedger()).sequence,6)
  t.diagnostic('A failed APK preflight left the upload step skipped; attempt 2 published the same draft.')
})

// FLM-1653: preserve the recorded feed plan after a sealed publication, even without producer archives.
test('slim ledger continues an acknowledged publication without archives or release writes', async t => {
  const {provider, publish, publishOptions} = await slimPublisher(t)
  const parent = provider.initializeMetadata()
  provider.mode('interrupt-after-publication')
  await assert.rejects(publish({channelsEnabled:true,bridgeVersion:'0.19.1'}), /Release read failed: 503/)
  assert.equal(provider.observed.release.draft,false)
  const writer = client(provider,'publisher','rename-assets')
  const sealed = await writer.verifiedLedger()
  assert.equal(sealed.sequence,6)
  const disposition = sealed.claims.find(({record}) => record.request.path.endsWith(`/releases/${provider.observed.release.id}`)).record.request.publication
  const releaseWrites = attempts(provider)
  const writes = provider.observed.writeAttempts.length
  rmSync(join(provider.scratch,'release-inputs'), {recursive:true,force:true})
  provider.observed.actions.clear()
  provider.mode('normal')
  await publish({},undefined,2)
  assert.equal(provider.observed.writeAttempts.length,writes)
  provider.mode('replacement-metadata-drift')
  await assert.rejects(publish({resumeMetadata:true},undefined,2), /Metadata parent changed; continuation held/)
  assert.equal(provider.observed.writeAttempts.length,writes)
  provider.mode('normal')
  mkdirSync(join(provider.scratch,'apps/fluux/src-tauri'),{recursive:true})
  writeFileSync(join(provider.scratch,'apps/fluux/src-tauri/tauri.conf.json'),JSON.stringify({plugins:{updater:{pubkey:publishOptions.publicKey}}}))
  const overrides = {producer:'publisher',runAttempt:2}
  const resumed = await provider.invoke(Buffer.alloc(0),overrides,{publisherEnv:{...context(provider,'rename-assets',overrides),
    RELEASE_SOURCE_DIRECTORY:provider.scratch,DESKTOP_UPDATE_METADATA_CONTINUATION:'true',DESKTOP_UPDATE_BRIDGE_VERSION:'9.0.0'}})
  assert.equal(resumed.exitCode,0,resumed.stderr)
  assert.equal(attempts(provider),releaseWrites)
  assert.equal((await writer.verifiedLedger()).sequence,9)
  const commit = await writer(`/git/commits/${provider.metadataHead}`)
  assert.deepEqual(commit.parents,[{sha:parent}])
  for (const [file, digest] of [['state.json',disposition.stateDigest],['beta.json',disposition.betaDigest]]) {
    const delivered = await writer(`/contents/${file}?ref=${provider.metadataHead}`)
    const actual = createHash('sha256').update(Buffer.from(delivered.content,'base64')).digest('hex')
    assert.equal(actual,digest,file)
    t.diagnostic(`${file}: delivered ${actual} matches signed publication ${digest}.`)
  }
  t.diagnostic(`Stale draft output and missing ZIPs did not block readback; continuation used parent ${parent} and recorded bridge 0.19.1 with zero release writes.`)
})

// FLM-1653: compare provider traffic and ambiguous outcomes for the same producer inputs and channel plan.
test('slim ledger saves requests versus full journaling and preserves legacy upload evidence', async t => {
  const signer = createDisposableSigner()
  t.after(() => signer.close())
  const calls = {}
  const entries = {}
  for (const slim of [true,false]) await t.test(slim ? 'slim' : 'full', async t => {
    const {provider,publish} = await slimPublisher(t,{slim,signer})
    provider.initializeMetadata()
    const baseline = provider.observed.requestIds.length
    await publish({channelsEnabled:true,bridgeVersion:'0.19.1'})
    calls[slim] = provider.observed.requestIds.length - baseline
    entries[slim] = (await client(provider,'publisher','rename-assets').verifiedLedger()).sequence
    assert.equal(provider.observed.release.draft,false)
    assert.equal(provider.observed.release.assets.length,23)
    t.diagnostic(`${slim ? 'Slim' : 'Full'}: ${calls[slim]} provider calls and ${entries[slim]} signed entries for the same 23 assets and feed advance.`)
  })
  assert.equal(entries.true,9)
  assert.ok(entries.false > entries.true)
  assert.ok(calls.false > calls.true)
  for (const slim of [true,false]) await t.test(slim ? 'slim lost asset' : 'full lost asset', async t => {
    const {provider,publish} = await slimPublisher(t,{slim,signer})
    provider.mode('lost-android-upload-response')
    await assert.rejects(publish(), /write-transport-unknown/)
    const state = await provider.journal({producer:'publisher'}).inspect()
    const asset = state.claims.find(({record}) => record.request.path.endsWith(apkName))
    if (slim) assert.equal(asset,undefined)
    else {
      assert.equal(asset.receipt,null)
      assert.equal(asset.record.request.bodySha256,createHash('sha256').update(fixtureBytes).digest('hex'))
    }
    const writes = provider.observed.writeAttempts.length
    await assert.rejects(publish({},undefined,2), slim ? /must be empty; reconcile/ : /unresolved operation/)
    assert.equal(provider.observed.writeAttempts.length,writes)
    t.diagnostic(slim ? 'Slim: reconcile logged asset, draft and original run against the bound ZIP and delivered bytes.'
      : 'Full: the unresolved signed claim supplies the attempted name and digest; the maintainer still resolves the outcome.')
  })
})

// FLM-1653: preserve the empty draft for safe retries rather than send assets for an impossible publication.
test('slim ledger stops before uploads when capacity or tagged notes cannot support publication', async t => {
  for (const problem of ['capacity','notes']) await t.test(problem, async t => {
    const {provider,publish} = await slimPublisher(t,problem === 'capacity' ? {capacity:5} : {})
    if (problem === 'notes') provider.observed.release.body = `${notes} Changed after tagging.`
    const before = provider.observed.writeAttempts.length
    await assert.rejects(publish(),problem === 'capacity' ? /ledger-capacity-completion-required/ : /Owned release content changed/)
    assert.equal(provider.observed.writeAttempts.length,before)
    assert.deepEqual(provider.observed.release.assets,[])
    t.diagnostic(`${problem} rejected in preflight: no upload, claim or publication sent.`)
  })
})

// FLM-1653: leave the signed feed plan pending if the journal cannot accept its claim and receipt.
test('slim ledger reserves no feed objects when the feed transition cannot fit', async t => {
  const {provider,publish} = await slimPublisher(t,{capacity:8})
  const parent = provider.initializeMetadata()
  await assert.rejects(publish({channelsEnabled:true,bridgeVersion:'0.19.1'}), /ledger-capacity-completion-required/)
  const state = await client(provider,'publisher','rename-assets').verifiedLedger()
  assert.equal(state.sequence,6)
  assert.equal(provider.observed.release.draft,false)
  assert.equal(provider.metadataHead,parent)
  assert.equal(provider.observed.writeAttempts.some(({path}) => /\/git\/(trees|commits|refs)\b/.test(path)),false)
  t.diagnostic('Publication completed, but the ledger lacked three feed entries: no tree, commit or ref mutation was sent.')
})
