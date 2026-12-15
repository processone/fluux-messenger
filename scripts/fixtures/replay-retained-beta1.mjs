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
test('The entry-76 publisher reuses 20 uploads and three renames and advances only Beta on loopback', async t => {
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
  const {scope, workflow} = provider.argumentsFor({producer:'publisher'})
  const env = {GITHUB_REPOSITORY:pin.repository, GITHUB_REPOSITORY_ID:String(enrollment.repositoryId), RELEASE_TAG:pin.tag,
    GITHUB_JOB:workflow.job, GITHUB_EVENT_NAME:'workflow_dispatch', GITHUB_REF:'refs/heads/main',
    GITHUB_REF_PROTECTED:'true', GITHUB_WORKFLOW_REF:workflow.ref, GITHUB_RUN_ATTEMPT:'1', GITHUB_RUN_ID:scope.runId,
    GITHUB_WORKFLOW_SHA:workflow.sha, RETAINED_BETA1_WRITER:workflow.sha, GITHUB_TOKEN:token, REPLACE_DELETED_BETA_DRAFT:'false',
    DESKTOP_UPDATE_METADATA_CONTINUATION:'false', DESKTOP_UPDATE_CHANNELS_ENABLED:'true', DESKTOP_UPDATE_BETA_FIRST_TAG:pin.tag,
    DESKTOP_UPDATE_BRIDGE_VERSION:'', WINDOWS_INSTALLER_SIGNING:'unsigned'}
  const reader = githubClient(token, pin.repository)
  const key = JSON.parse(git('show', `${pin.source}:apps/fluux/src-tauri/tauri.conf.json`)).plugins.updater.pubkey
  const publish = () => publishRetainedBeta1(env, reader, selected, notes, key)
  const [renamedId] = Object.keys(policy.renames).map(Number)
  const alreadyRenamed = observed.release.assets.find(asset => asset.id === renamedId)
  const finalName = alreadyRenamed.name
  const originalName = Object.keys(policy.uploads).find(name => policy.uploads[name].id === renamedId)
  alreadyRenamed.name = originalName
  await assert.rejects(publish(), /Retained upload receipt or asset changed/)
  alreadyRenamed.name = finalName
  const delivered = observed.assets.get(renamedId)
  const corrupted = Buffer.from(delivered)
  corrupted[0] ^= 1
  observed.assets.set(renamedId, corrupted)
  await assert.rejects(publish(), /Retained upload bytes changed/)
  observed.assets.set(renamedId, delivered)
  provider.mode('retained-late-stable-drift')
  await assert.rejects(publish(), {code:'ledger-retained-beta1-stable-feed-drift'})
  const [cleanStable, changedStable] = observed.stableReadDigests
  assert.equal(observed.stableReadDigests.length, 2)
  assert.equal(cleanStable, policy.feeds.stable)
  assert.notEqual(changedStable, cleanStable)
  provider.mode('success')
  assert.deepEqual(observed.writeAttempts, [])
  assert.equal(provider.head(), policy.ledgerHead)
  t.diagnostic('A reverted rename, changed binary and late Stable drift each stopped before any mutation. The initial Stable read matched before drift was injected.')

  const lagged = new Set()
  provider.ledgerViews((api, current) => {
    const receipt = observed.ledgerAppends.at(-1)
    if (api === 'graphql' && receipt?.record.type === 'receipt' && !lagged.has(current)) {
      lagged.add(current)
      return receipt.record.previousHead
    }
    return current
  })
  observed.assetReads.length = 0
  const manifest = await publish()
  assert.equal(manifest.version, '0.19.1-beta.1')
  const releasePath = `/repos/${pin.repository}/releases/${policy.draftId}`
  assert.deepEqual(observed.releaseRequests.filter(row => row.method === 'POST').map(row => row.path), [`${releasePath}/assets?name=SHA512SUMS`])
  assert.deepEqual(observed.assetReads.slice(0, 20), [...files].map(([name]) => policy.uploads[name].id))
  const sums = new Map()
  const remainingRenames = []
  for (const [name, {id}] of Object.entries(policy.uploads)) {
    const producer = files.get(name).artifact.manifest.producer
    const canonical = releaseAssets(producer, pin.tag, pin.repository).find(file => file.name === name).finalName
    assert.equal(observed.release.assets.find(asset => asset.id === id).name, canonical)
    sums.set(canonical, createHash('sha512').update(bytes(name)).digest('hex'))
    if (canonical !== name && !Object.hasOwn(policy.renames, id)) remainingRenames.push(id)
  }
  assert.deepEqual(observed.releaseRequests.filter(row => row.path.includes('/releases/assets/')).map(row => Number(row.path.split('/').at(-1))), remainingRenames)
  const checksum = observed.release.assets.find(asset => asset.name === 'SHA512SUMS')
  const expectedSums = [...sums].sort(([a],[b]) => a.localeCompare(b)).map(([name,digest]) => `${digest}  ${name}\n`).join('')
  const deliveredChecksum = {id:checksum.id, bytes:Buffer.from(expectedSums)}
  assert.deepEqual(observed.checksumsBeforePublish, [deliveredChecksum, deliveredChecksum])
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
  assert.equal(observed.writeAttempts.filter(row => row.path === '/graphql').length, observed.ledgerAppends.length)
  assert.equal(lagged.size, nonLedgerWrites.length)
  assert.deepEqual(nonLedgerWrites.slice(-3).map(row => [row.method,row.path]), [
    ['POST',`/repos/${pin.repository}/git/trees`], ['POST',`/repos/${pin.repository}/git/commits`],
    ['PATCH',`/repos/${pin.repository}/git/refs/heads/desktop-update-metadata`],
  ])
  assert.equal(createHash('sha256').update(stableFeed).digest('hex'), policy.feeds.stable)
  t.diagnostic(`Reused 20 asset IDs and three completed renames. Posted only SHA512SUMS. All ${nonLedgerWrites.length} new receipts converged after one stale GraphQL head, without repeating a mutation.`)
  t.diagnostic(`Read back SHA512SUMS before publishing draft ${observed.release.id}. Only the Beta ref advanced; Stable bytes matched the original digest.`)

  t.mock.reset()
  for (const [mode, code] of [['lost-claim-response', 'write-transport-unknown'],
    ['stale-claim-readback', 'ledger-retained-beta1-head-not-converged']]) {
    await t.test(`${mode} holds the committed claim without another append or asset write`, async heldTest => {
      const held = await releaseLedgerProvider(heldTest, {tag:pin.tag,
        retainedBeta1:{objects, bytes, notes, stableFeed, createdAt:observed.release.created_at}})
      const {scope, workflow} = held.argumentsFor({producer:'publisher'})
      const publisher = productionClient('publisher', {...env, GITHUB_TOKEN:held.token, GITHUB_RUN_ID:scope.runId,
        GITHUB_WORKFLOW_SHA:workflow.sha, RETAINED_BETA1_WRITER:workflow.sha}, pin.source, held.enrollment,
        {head:policy.ledgerHead, previousHead:policy.ledgerPreviousHead})
      const id = remainingRenames[0]
      const original = Object.keys(policy.uploads).find(name => policy.uploads[name].id === id)
      const producer = files.get(original).artifact.manifest.producer
      const name = releaseAssets(producer, pin.tag, pin.repository).find(file => file.name === original).finalName
      if (mode === 'lost-claim-response') held.mode(mode)
      else held.ledgerViews((api, current) => {
        const last = held.observed.ledgerAppends.at(-1)
        return api === 'graphql' && last?.record.type === 'claim' ? last.record.previousHead : current
      })
      const rename = () => publisher(`/releases/assets/${id}`, 'PATCH', {name})
      await assert.rejects(rename(), {code})
      await assert.rejects(rename(), {code:'ledger-held'})
      assert.deepEqual(held.observed.ledgerAppends.map(row => row.record.type), ['reservation','claim'])
      const [reservation, claim] = held.observed.ledgerAppends
      assert.equal(held.head(), claim.oid)
      if (mode === 'stale-claim-readback') assert.deepEqual(held.observed.ledgerHeads.slice(-8),
        Array.from({length:4}, () => [{api:'rest', oid:claim.oid, after:undefined}, {api:'graphql', oid:reservation.oid, after:null}]).flat())
      assert.deepEqual(held.observed.writeAttempts.map(row => row.path), ['/graphql','/graphql'])
      assert.deepEqual(held.observed.releaseRequests, [])
    })
  }
})
