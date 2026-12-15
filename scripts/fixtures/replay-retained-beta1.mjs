import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { githubClient, productionClient } from '../release-production.mjs'
import { DELETED_BETA_DRAFT as pin } from '../release-write-transport.mjs'
import { bindRetainedArchives, publishRetainedBeta1, selectRetainedFiles } from '../recover-retained-beta1.mjs'
import { readStagedBytes } from '../upload-release-artifacts.mjs'
import { releaseAssets } from '../update-channel-contract.mjs'
import policy from '../retained-beta1-policy.json' with { type: 'json' }
import hosted from './retained-beta1-hosted.json' with { type: 'json' }
import { releaseLedgerProvider } from './release-ledger-provider.mjs'

// Run explicitly with the original retained files. This is not a CI fixture that can substitute rebuilt bytes.
test('The retained publisher reuses the nine uploads and reaches a receipt-owned Beta ref on a loopback provider', async t => {
  const {RETAINED_BETA1_ZIPS, RETAINED_BETA1_STABLE, RELEASE_LEDGER_TEST_ROOT} = process.env
  assert.ok(RETAINED_BETA1_ZIPS && RETAINED_BETA1_STABLE && RELEASE_LEDGER_TEST_ROOT, 'Retained ZIPs, saved Stable feed and isolated scratch root required')
  const git = (...args) => execFileSync('git', args, {encoding:'utf8'})
  const objects = git('rev-parse', '--path-format=absolute', '--git-path', 'objects').trim()
  const scratch = mkdtempSync(join(RELEASE_LEDGER_TEST_ROOT, 'retained-'))
  t.after(() => rmSync(scratch, {recursive:true, force:true}))
  const run = `/actions/runs/${policy.originalRun}`
  const capture = new Map([[run, hosted.base], [`${run}/attempts/1`, hosted.attempt1],
    [`${run}/attempts/1/jobs?per_page=100`, hosted.jobs1], [`${run}/artifacts?per_page=100`, hosted.archives]])
  const jobs = await bindRetainedArchives(async path => {
    assert.ok(capture.has(path), path)
    return capture.get(path)
  })
  const selected = selectRetainedFiles(RETAINED_BETA1_ZIPS, scratch, jobs)
  const files = new Map(selected.flatMap(artifact => artifact.manifest.files.map(file => [file.name, {artifact, file}])))
  const bytes = name => {
    const {artifact, file} = files.get(name)
    return readStagedBytes(artifact, file)
  }
  const notes = git('show', `${pin.source}:RELEASE_NOTES.md`)
  const stableFeed = readFileSync(RETAINED_BETA1_STABLE)
  const provider = await releaseLedgerProvider(t, {tag:pin.tag,
    retainedBeta1:{objects, bytes, notes, stableFeed, createdAt:'2026-12-14T20:26:46Z'}})
  const {observed, enrollment, token} = provider
  const {scope, workflow} = provider.argumentsFor()
  const env = {GITHUB_REPOSITORY:pin.repository, GITHUB_REPOSITORY_ID:String(enrollment.repositoryId), RELEASE_TAG:pin.tag,
    GITHUB_JOB:workflow.job, GITHUB_EVENT_NAME:'workflow_dispatch', GITHUB_REF:'refs/heads/main',
    GITHUB_REF_PROTECTED:'true', GITHUB_WORKFLOW_REF:workflow.ref, GITHUB_RUN_ATTEMPT:'1', GITHUB_RUN_ID:scope.runId,
    GITHUB_WORKFLOW_SHA:workflow.sha, RETAINED_BETA1_WRITER:workflow.sha, GITHUB_TOKEN:token, REPLACE_DELETED_BETA_DRAFT:'false',
    DESKTOP_UPDATE_METADATA_CONTINUATION:'false', DESKTOP_UPDATE_CHANNELS_ENABLED:'true', DESKTOP_UPDATE_BETA_FIRST_TAG:pin.tag,
    DESKTOP_UPDATE_BRIDGE_VERSION:'', WINDOWS_INSTALLER_SIGNING:'unsigned'}
  const eligible = [...files].filter(([name]) => !Object.hasOwn(policy.uploads, name))
  const [name, {artifact, file}] = eligible[0]
  const producer = artifact.manifest.producer
  const tryUpload = input => productionClient(producer, env, pin.source, enrollment,
    {head:policy.ledgerHead, pending:{[name]:{producer, size:file.size, sha256:file.sha256}}}).uploadOwned(name, input)
  const corrupted = bytes(name)
  corrupted[0] ^= 1
  await assert.rejects(tryUpload(corrupted), {code:'ledger-retained-beta1-write-forbidden'})
  provider.mode('retained-stable-feed-drift')
  await assert.rejects(tryUpload(bytes(name)), {code:'ledger-retained-beta1-stable-feed-drift'})
  assert.deepEqual(observed.writeAttempts, [])
  assert.equal(provider.head(), policy.ledgerHead)
  t.diagnostic('A changed pending binary and a late Stable feed change each stopped before any ledger append or release request.')
  provider.mode('success')
  observed.assetReads.length = 0

  const reader = githubClient(token, pin.repository)
  const key = JSON.parse(readFileSync(new URL('../../apps/fluux/src-tauri/tauri.conf.json', import.meta.url))).plugins.updater.pubkey
  const manifest = await publishRetainedBeta1(env, reader, selected, notes, key)
  assert.equal(manifest.version, '0.19.1-beta.1')
  const uploads = observed.releaseRequests.filter(row => row.method === 'POST')
  const releasePath = `/repos/${pin.repository}/releases/${policy.draftId}`
  assert.equal(uploads.length, 12)
  const bytesByUpload = new Map(uploads.map(row => {
    const url = new URL(`https://uploads.github.com${row.path}`)
    assert.equal(url.pathname, `${releasePath}/assets`)
    return [url.searchParams.get('name'), row.bodyDigest]
  }))
  for (const [fileName, {file}] of eligible) assert.equal(bytesByUpload.get(fileName), file.sha256, fileName)
  assert.ok(bytesByUpload.has('SHA512SUMS'))
  assert.deepEqual(observed.assetReads.slice(0, 9), Object.values(policy.uploads).map(row => row.id))
  for (const [name, {id}] of Object.entries(policy.uploads)) {
    const producer = files.get(name).artifact.manifest.producer
    const canonical = releaseAssets(producer, pin.tag, pin.repository).find(file => file.name === name).finalName
    assert.equal(observed.release.assets.find(asset => asset.id === id).name, canonical)
  }
  const publicRelease = observed.releaseRequests.at(-1)
  assert.equal(publicRelease.path, releasePath)
  assert.equal(publicRelease.method, 'PATCH')
  assert.equal(publicRelease.body.make_latest, 'false')
  assert.equal(observed.release.draft, false)
  assert.equal(observed.release.prerelease, true)
  assert.equal(observed.release.assets.length, 21)
  assert.notEqual(provider.metadataHead, pin.metadataHead)
  const metadataCommit = await reader(`/git/commits/${provider.metadataHead}`)
  assert.deepEqual(metadataCommit.parents, [{sha:pin.metadataHead}])
  const readMetadata = async path => JSON.parse(Buffer.from((await reader(`/contents/${path}?ref=${provider.metadataHead}`)).content, 'base64'))
  const feed = await readMetadata('beta.json')
  const state = await readMetadata('state.json')
  assert.equal(feed.version, '0.19.1-beta.1')
  assert.equal(state.watermark, feed.version)
  assert.deepEqual(state.beta, feed)
  assert.equal((await reader('/releases/latest')).id, pin.stableId)
  const stable = await fetch(`https://github.com/${pin.repository}/releases/latest/download/latest.json`)
  assert.deepEqual(Buffer.from(await stable.arrayBuffer()), stableFeed)
  const nonLedgerWrites = observed.writeAttempts.filter(row => row.path !== '/graphql')
  const [{oid, record}] = observed.ledgerAppends.slice(-1)
  assert.equal(record.receipt.sha, provider.metadataHead)
  assert.equal(provider.head(), oid)
  assert.equal(record.type, 'receipt')
  assert.deepEqual(observed.ledgerAppends.map(row => row.record.type), nonLedgerWrites.flatMap(() => ['reservation', 'claim', 'receipt']))
  assert.deepEqual(nonLedgerWrites.slice(-3).map(row => [row.method,row.path]), [
    ['POST',`/repos/${pin.repository}/git/trees`], ['POST',`/repos/${pin.repository}/git/commits`],
    ['PATCH',`/repos/${pin.repository}/git/refs/heads/desktop-update-metadata`],
  ])
  assert.equal(createHash('sha256').update(stableFeed).digest('hex'), policy.feeds.stable)
  t.diagnostic(`Reused 9 asset IDs, posted 11 original missing files and a checksum, and made ${nonLedgerWrites.length} receipt-owned release and metadata mutations on loopback only.`)
  t.diagnostic(`Draft ${observed.release.id} became a prerelease, local Beta ref advanced to ${provider.metadataHead}, and Stable bytes matched the original digest.`)
})
