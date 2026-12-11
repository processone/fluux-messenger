import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync, renameSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { releaseLedgerProvider } from './fixtures/release-ledger-provider.mjs'
import { productionClient } from './release-production.mjs'
import { createReleaseDraft } from './create-release-draft.mjs'
import { releaseAssets, releaseIdentity } from './update-channel-contract.mjs'
import { stageReleaseArtifacts, RELEASE_PRODUCERS } from './stage-release-artifacts.mjs'
import { readStagedArtifact, uploadReleaseArtifacts } from './upload-release-artifacts.mjs'

// These are opaque transport bytes, not qualified native installers or signatures.
const fixtureBytes = readFileSync(new URL('../apps/fluux/src-tauri/nse-openpgp/tests/fixtures/ca.pem', import.meta.url))
const notes = 'Stable release with channel selection.'
function context(provider, job = 'create-release') {
  const args = provider.argumentsFor()
  return { PATH: process.env.PATH, GITHUB_REPOSITORY: args.enrollment.repository,
    GITHUB_REPOSITORY_ID: String(args.enrollment.repositoryId), RELEASE_TAG: args.scope.tag,
    GITHUB_RUN_ID: args.scope.runId, GITHUB_RUN_ATTEMPT: String(args.scope.runAttempt),
    GITHUB_WORKFLOW_REF: args.workflow.ref, GITHUB_WORKFLOW_SHA: args.workflow.sha,
    GITHUB_JOB: job, GITHUB_TOKEN: args.token, DESKTOP_RELEASE_LEDGER: JSON.stringify(args.enrollment) }
}
const client = (provider, producer = 'creator', job = 'create-release') => productionClient(producer, context(provider, job), provider.scope.source)
async function create(provider) { return createReleaseDraft(client(provider), provider.scope.tag, notes) }
const attempts = provider => provider.observed.releaseRequests.length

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

// Intent: staging fixes producer filenames and rejects altered artifacts before release writes.
test('Windows staging binds both installer/signature formats and detects changed bytes', async t => {
  const provider = await releaseLedgerProvider(t)
  const previous = process.cwd()
  try {
    process.chdir(provider.scratch)
    const paths = ['setup.exe', 'setup.exe.sig', 'installer.msi', 'installer.msi.sig']
    for (const path of paths) writeFileSync(path, fixtureBytes)
    const env = context(provider, 'build-windows')
    const staged = stageReleaseArtifacts('windows', paths, env)
    const version = releaseIdentity(provider.scope.tag).windows
    assert.deepEqual(staged.files.map(file => file.name), ['x64-setup.exe', 'x64-setup.exe.sig', 'x64_en-US.msi', 'x64_en-US.msi.sig'].map(suffix => `Fluux.Messenger_${version}_${suffix}`))
    const folder = join(provider.scratch, 'release-stage/windows')
    assert.equal(readStagedArtifact(folder, env, provider.scope.source).manifest.source, provider.scope.source)
    appendFileSync(join(folder, 'files', staged.files[0].name), '\n')
    assert.throws(() => readStagedArtifact(folder, env, provider.scope.source), /Artifact bytes mismatch/)
    assert.equal(attempts(provider), 0)
  } finally { process.chdir(previous) }
})

// Intent: the final writer admits the complete successful producer set before any asset upload.
test('final uploader blocks a failed producer, then uploads all verified partitions once', async t => {
  const provider = await releaseLedgerProvider(t)
  await create(provider)
  const previous = process.cwd()
  try {
    process.chdir(provider.scratch)
    mkdirSync('release-inputs')
    for (const [producer, owner] of Object.entries(RELEASE_PRODUCERS)) {
      const directory = join('producer-input', producer)
      mkdirSync(directory, { recursive: true })
      const paths = releaseAssets(producer, provider.scope.tag).map(asset => {
        const path = join(directory, asset.name)
        writeFileSync(path, fixtureBytes)
        return path
      })
      stageReleaseArtifacts(producer, paths, context(provider, owner.job))
      renameSync(join('release-stage', producer), join('release-inputs', `release-1-1-${producer}`))
      provider.observed.jobs.push({ id: provider.observed.jobs.length + 1, run_id: 1, run_attempt: 1,
        head_sha: provider.scope.source, name: owner.name, status: 'completed', conclusion: 'success' })
    }
    const env = context(provider, 'rename-assets')
    provider.observed.jobs.at(-1).conclusion = 'failure'
    await assert.rejects(uploadReleaseArtifacts('release-inputs', env), /Successful producer job missing/)
    assert.equal(attempts(provider), 1)
    provider.observed.jobs.at(-1).conclusion = 'success'
    await uploadReleaseArtifacts('release-inputs', env)
    const count = Object.keys(RELEASE_PRODUCERS).reduce((sum, producer) => sum + releaseAssets(producer, provider.scope.tag).length, 0)
    assert.equal(provider.observed.release.assets.length, count)
    assert.equal(attempts(provider), 1 + count)
    assert.equal(provider.observed.release.draft, true)
  } finally { process.chdir(previous) }
})
