import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { createMessage, generateKey, sign } from 'openpgp'
import { createReleaseDraft } from './create-release-draft.mjs'
import { githubClient, productionClient } from './release-production.mjs'
import { ProtectedReleaseLedger, ReleaseWriteError, releaseLedgerRootManifest, releaseWriteIntent, sendReleaseWrite } from './release-write-transport.mjs'
import { releaseLedgerProvider } from './fixtures/release-ledger-provider.mjs'
import betaRecovery from './fixtures/beta-release-recovery.json' with { type: 'json' }
import deletedDraftHistory from './fixtures/deleted-beta-draft-receipt.json' with { type: 'json' }

// Intent: the approved production repair requires conditional admission, one send and durable unknown holds.
// Local Git and loopback TLS/HTTP are real; GitHub GraphQL, identity, rules and signature attestations are not.
const repository = 'processone/fluux-messenger'
const url = `https://api.github.com/repos/${repository}/releases`
const payload = Buffer.from(JSON.stringify({ tag_name: 'v0.19.1', name: 'Fluux Messenger v0.19.1', draft: true, prerelease: false, make_latest: 'false' }))
const intent = () => releaseWriteIntent({ repository, url, method: 'POST', body: payload })
const createRelease = (journal, extra = {}) => sendReleaseWrite({ repository, url, method: 'POST', body: payload,
  token: 'disposable-local-test-token', journal,
  verifyResponse({ status, body }) {
    assert.equal(status, 201)
    assert.equal(body.tag_name, 'v0.19.1')
    assert.equal(body.draft, true)
    return { kind: 'release', id: body.id }
  }, ...extra })

// This test owns the empty-body digest pin; later tests consume request digests rather than retyping them.
test('write intent binds the scoped target, method and exact payload', () => {
  const path = `/repos/${repository}/releases/assets/813817235`
  const value = releaseWriteIntent({ repository, url: `https://api.github.com${path}`, method: 'DELETE', body: Buffer.alloc(0) })
  assert.equal(value.host, 'api.github.com')
  assert.equal(value.path, path)
  assert.equal(value.method, 'DELETE')
  assert.equal(value.bytes, 0)
  assert.equal(value.bodySha256, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
})

test('root enrollment has a canonical public manifest without an inferred root or checkpoint', async t => {
  const f = await releaseLedgerProvider(t)
  const e = f.enrollment
  assert.equal(releaseLedgerRootManifest(e), JSON.stringify({ actorNodeId: e.actorNodeId, branch: 'desktop-release-ledger', capacity: e.capacity,
    nonce: e.nonce, repository, repositoryId: e.repositoryId, schema: 2 }) + '\n')
  assert.throws(() => new ProtectedReleaseLedger({ enrollment: { ...e, rootOid: undefined }, scope: f.scope, token: 'fixture' }), { code: 'ledger-enrollment-required' })
  assert.throws(() => new ProtectedReleaseLedger({ enrollment: { ...e, checkpointHeadOid: undefined }, scope: f.scope, token: 'fixture' }), { code: 'ledger-enrollment-required' })
  assert.equal(f.observed.ledgerAppends.length, 0)
  assert.equal(f.observed.releaseRequests.length, 0)
})

test('invalid destinations and public creation stop before claiming or transmitting', async t => {
  let claims = 0
  let transmissions = 0
  t.mock.method(https, 'request', () => { transmissions++; throw new Error('network prohibited') })
  const journal = { claim() { claims++ }, complete() {}, hold() {} }
  for (const invalid of [
    { url: url.replace('https:', 'http:') },
    { url: 'https://api.github.com/repos/other/project/releases' },
    { url: `${url}?access_token=not-a-credential` },
    { url: `https://api.github.com/repos/${repository}/issues/1` },
    { url: `https://api.github.com/repos/${repository}/git/refs/heads/main`, method: 'PATCH' },
    { url: `https://api.github.com/repos/${repository}/git/refs`, body: Buffer.from('{"ref":"refs/heads/main"}') },
    { url: `https://api.github.com/repos/${repository}/git/refs/heads/desktop-update-metadata`, method: 'PATCH', body: Buffer.from('{"force":true}') },
    { body: Buffer.from('{"draft":false,"make_latest":"false"}') },
    { body: Buffer.from('{"draft":true,"make_latest":"true"}') },
    { body: 'not bytes' }, { method: 'GET' },
  ]) await assert.rejects(createRelease(journal, invalid), ReleaseWriteError)
  assert.equal(claims, 0)
  assert.equal(transmissions, 0)
})

test('a verified conditional claim precedes the provider mutation and durable receipt', async t => {
  const f = await releaseLedgerProvider(t)
  const result = await createRelease(f.journal())
  assert.equal(f.observed.releaseRequests.length, 1)
  assert.equal(f.observed.releaseRequests[0].path, `/repos/${repository}/releases`)
  assert.deepEqual(f.observed.releaseRequests[0].body, JSON.parse(payload))
  assert.deepEqual(f.observed.ledgerAppends.map(entry => entry.record.type), ['reservation', 'claim', 'receipt'])
  assert.equal(result.receipt.status, 201)
  assert.equal(result.receipt.id, f.observed.release.id)
  const state = await f.journal({ runAttempt: 2 }).inspect()
  assert.equal(state.claims.length, 1)
  assert.deepEqual(state.claims[0].receipt, result.receipt)
  await assert.rejects(createRelease(f.journal({ runAttempt: 2 })), { code: 'ledger-operation-already-recorded' })
  assert.equal(f.observed.releaseRequests.length, 1)
  assert.equal(f.observed.ledgerAppends.length, 3)
})

test('a producer cannot create a fallback release', async t => {
  const f = await releaseLedgerProvider(t)
  await assert.rejects(createRelease(f.journal({ producer: 'windows' })), { code: 'ledger-creator-scope-invalid' })
  assert.equal(f.observed.ledgerAppends.length, 0)
  assert.equal(f.observed.releaseRequests.length, 0)
})

test('competing run identities cannot both obtain send authority for the same operation', async t => {
  const f = await releaseLedgerProvider(t)
  const outcomes = await Promise.allSettled([createRelease(f.journal()), createRelease(f.journal({ runId: '2' }))])
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(outcomes.filter(result => result.status === 'rejected').length, 1)
  assert.equal(f.observed.releaseRequests.length, 1)
  assert.deepEqual(f.observed.ledgerAppends.map(entry => entry.record.type), ['reservation', 'claim', 'receipt'])
})

for (const mode of ['missing-ledger', 'protection-drift', 'foreign-integrity-rules', 'split-integrity-rules', 'identity-drift', 'cas-conflict']) {
  test(`${mode} fails closed without a release send or recreated ledger`, async t => {
    const f = await releaseLedgerProvider(t)
    f.mode(mode)
    await assert.rejects(createRelease(f.journal()), ReleaseWriteError)
    assert.equal(f.observed.releaseRequests.length, 0)
    assert.equal(f.observed.ledgerAppends.length, 0)
    assert.equal(f.head(), f.enrollment.rootOid)
    assert.equal(f.observed.writeAttempts.length, mode === 'cas-conflict' ? 1 : 0)
  })
}

// FLM-1375: a lagging previous head may be read again; it must never be treated as the current head.
test('the retained publisher waits only for the exact expected protected ledger head', async t => {
  const f = await releaseLedgerProvider(t, {tag:'v0.19.1-beta.1', retainedBeta1:{historyPageSize:4}})
  const head = deletedDraftHistory.at(-1).sha
  const previousHead = deletedDraftHistory.at(-2).sha
  const journal = new ProtectedReleaseLedger({...f.argumentsFor({producer:'publisher'}), retainedBeta1Fence:{head, previousHead}})
  let pageLag = true
  f.ledgerViews((api, current, after) => {
    if (api === 'graphql' && after && pageLag) {
      pageLag = false
      return previousHead
    }
    return current
  })
  assert.equal((await journal.inspect()).headOid, head)
  assert.deepEqual(f.observed.ledgerHeads.map(({api, oid, after}) => [api, oid, Boolean(after)]), [
    ['rest',head,false], ['graphql',head,false], ['graphql',previousHead,true],
    ['rest',head,false], ['graphql',head,false], ['graphql',head,true],
  ])
  for (const lagging of [['graphql'], ['rest'], ['rest','graphql']]) {
    const pending = new Set(lagging)
    f.ledgerViews((api, current) => pending.delete(api) ? previousHead : current)
    assert.equal((await journal.inspect()).headOid, head)
    assert.deepEqual(f.observed.ledgerHeads.map(({api, oid}) => [api, oid]), [
      ['rest',lagging.includes('rest') ? previousHead : head], ['graphql',lagging.includes('graphql') ? previousHead : head],
      ['rest',head], ['graphql',head],
    ])
  }
  f.ledgerViews(() => previousHead)
  await assert.rejects(journal.inspect(), {code:'ledger-retained-beta1-head-not-converged'})
  assert.deepEqual(f.observed.ledgerHeads.map(({api}) => api), ['rest','graphql','rest','graphql','rest','graphql','rest','graphql'])
  for (const mode of ['identity-drift', 'repository-drift']) {
    f.mode(mode)
    f.ledgerViews(() => previousHead)
    await assert.rejects(journal.inspect(), {code:'ledger-identity-drift'})
    assert.deepEqual(f.observed.ledgerHeads.map(({api}) => api), ['rest','graphql'])
  }
  f.mode('success')
  f.ledgerViews((api, current) => api === 'graphql' ? f.enrollment.rootOid : current)
  await assert.rejects(journal.inspect(), {code:'ledger-retained-beta1-head-drift'})
  assert.deepEqual(f.observed.ledgerHeads.map(({api}) => api), ['rest','graphql'])
  f.ledgerViews(() => f.enrollment.rootOid)
  await assert.rejects(journal.inspect(), {code:'ledger-retained-beta1-head-drift'})
  assert.deepEqual(f.observed.ledgerHeads.map(({api}) => api), ['rest'])
  assert.deepEqual(f.observed.writeAttempts, [])
  t.diagnostic('A stale second page restarted from page one. REST-only, GraphQL-only and joint predecessor lag converged; persistent lag stopped after four pairs. Identity and unrelated heads stopped immediately, with no writes.')
})

for (const mode of ['lost-claim-response', 'partial-append-response']) {
  test(`${mode} leaves a claimed hold and a new invocation sends nothing`, async t => {
    const f = await releaseLedgerProvider(t)
    f.mode(mode)
    await assert.rejects(createRelease(f.journal()), ReleaseWriteError)
    f.mode('success')
    await assert.rejects(createRelease(f.journal({ runId: '2', runAttempt: 2 })), { code: 'ledger-release-held' })
    assert.equal(f.observed.releaseRequests.length, 0)
    assert.equal(f.observed.ledgerAppends.length, 2)
    const state = await f.journal().inspect()
    assert.equal(state.claims[0].receipt, null)
  })
}

for (const [mode, code] of [
  ['lost-release-response', 'write-transport-unknown'], ['redirect', 'write-provider-response-held'],
  ['provider-error', 'write-provider-response-held'], ['invalid-response', 'write-response-not-json'],
  ['missing-request-id', 'write-receipt-missing-request-id'], ['receipt-failure', 'ledger-provider-response-held'],
]) {
  test(`${mode} after mutation remains held for another run without replay`, async t => {
    const f = await releaseLedgerProvider(t)
    f.mode(mode)
    await assert.rejects(createRelease(f.journal()), { code })
    assert.equal(f.observed.release.draft, true)
    f.mode('success')
    await assert.rejects(createRelease(f.journal({ runId: '2', runAttempt: 2 })), { code: 'ledger-release-held' })
    assert.equal(f.observed.releaseRequests.length, 1)
    assert.equal(f.observed.ledgerAppends.length, 2)
  })
}

for (const mode of ['lost-claim-response', 'lost-release-response']) {
  test(`${mode} stays held across separate command processes and run identities`, async t => {
    const f = await releaseLedgerProvider(t)
    f.mode(mode)
    const first = await f.invoke(payload)
    assert.equal(first.exitCode, 1)
    assert.equal(first.result.complete, false)
    f.mode('success')
    const second = await f.invoke(payload, { runId: '2', runAttempt: 2 })
    assert.equal(second.exitCode, 1)
    assert.equal(second.result.code, 'ledger-release-held')
    assert.equal(f.observed.ledgerAppends.length, 2)
    assert.equal(f.observed.releaseRequests.length, mode === 'lost-release-response' ? 1 : 0)
  })
}

test('an uncertain receipt append never replays the release even when its completion committed', async t => {
  const f = await releaseLedgerProvider(t)
  f.mode('lost-receipt-response')
  await assert.rejects(createRelease(f.journal()), ReleaseWriteError)
  f.mode('success')
  await assert.rejects(createRelease(f.journal({ runAttempt: 2 })), { code: 'ledger-operation-already-recorded' })
  const state = await f.journal().inspect()
  assert.notEqual(state.claims[0].receipt, null)
  assert.deepEqual(f.observed.ledgerAppends.map(entry => entry.record.type), ['reservation', 'claim', 'receipt'])
  assert.equal(f.observed.releaseRequests.length, 1)
})

test('a cached head and an explicitly pinned checkpoint reject rollback', async t => {
  const f = await releaseLedgerProvider(t)
  const journal = f.journal()
  await createRelease(journal)
  const independent = f.journal({}, { checkpointHeadOid: f.head() })
  f.rewriteRoot()
  await assert.rejects(journal.inspect(), { code: 'ledger-head-regressed' })
  await assert.rejects(independent.inspect(), { code: 'ledger-head-regressed' })
  assert.equal(f.observed.releaseRequests.length, 1)
})

test('an unrecorded committed tree change is rejected despite a plausible append response', async t => {
  const f = await releaseLedgerProvider(t)
  f.mode('unrecorded-tree-change')
  await assert.rejects(createRelease(f.journal()), { code: 'ledger-history-not-append-only' })
  assert.equal(f.observed.releaseRequests.length, 0)
})

test('missing or serialized capabilities cannot transmit', async t => {
  const f = await releaseLedgerProvider(t)
  for (const value of [undefined, null, {}, JSON.parse('{}')]) {
    const journal = f.journal()
    t.mock.method(journal, 'claim', async () => value)
    await assert.rejects(createRelease(journal), { code: 'exact-one-use-send-grant-required' })
  }
  assert.equal(f.observed.releaseRequests.length, 0)
  assert.equal(f.observed.ledgerAppends.length, 0)
})

test('a real admitted capability is bound to the exact request and cannot be consumed twice', async t => {
  const f = await releaseLedgerProvider(t)
  const journal = f.journal()
  const claim = journal.claim.bind(journal)
  let replay = false
  let grant
  t.mock.method(journal, 'claim', async (...args) => {
    if (replay) return grant
    grant = await claim(...args)
    return grant
  })
  await createRelease(journal)
  replay = true
  await assert.rejects(createRelease(journal), { code: 'exact-one-use-send-grant-required' })
  assert.equal(f.observed.releaseRequests.length, 1)
  assert.equal(f.observed.ledgerAppends.length, 3)
})

test('a grant for different bytes is burned without a release send', async t => {
  const f = await releaseLedgerProvider(t)
  const journal = f.journal()
  const different = Buffer.from(JSON.stringify({ ...JSON.parse(payload), name: 'Different release name' }))
  const grant = await journal.claim(releaseWriteIntent({ repository, url, method: 'POST', body: different }), different)
  t.mock.method(journal, 'claim', async () => grant)
  await assert.rejects(createRelease(journal), { code: 'exact-one-use-send-grant-required' })
  assert.equal(f.observed.releaseRequests.length, 0)
  assert.equal(f.observed.ledgerAppends.length, 2)
})

test('the overall request deadline ends an unanswered write without retransmission', async t => {
  const f = await releaseLedgerProvider(t)
  f.mode('hang')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const rejected = assert.rejects(createRelease(f.journal()), { code: 'write-deadline-unknown' })
  await f.requestReceived
  t.mock.timers.tick(60_000)
  await rejected
  assert.equal(f.observed.releaseRequests.length, 1)
  assert.equal(f.observed.ledgerAppends.length, 2)
})

test('a different release credential is rejected before any admission or mutation', async t => {
  const f = await releaseLedgerProvider(t)
  await assert.rejects(createRelease(f.journal(), { token: 'different-disposable-token' }), { code: 'ledger-invocation-token-required' })
  assert.equal(f.observed.writeAttempts.length, 0)
  assert.equal(f.observed.releaseRequests.length, 0)
})

for (const mode of ['workflow-source-drift', 'workflow-path-drift', 'workflow-attempt-drift']) {
  test(`${mode} cannot obtain ledger admission`, async t => {
    const f = await releaseLedgerProvider(t)
    f.mode(mode)
    await assert.rejects(createRelease(f.journal()), { code: 'ledger-workflow-run-unverified' })
    assert.equal(f.observed.writeAttempts.length, 0)
    assert.equal(f.observed.releaseRequests.length, 0)
  })
}

// Intent: the GitHub-only scope retains holds after a recorded reservation,
// but cannot independently detect an older valid history after process loss.
test('a fresh GitHub-only reader cannot detect rollback beyond its static checkpoint', async t => {
  const f = await releaseLedgerProvider(t)
  await createRelease(f.journal())
  f.rewriteRoot()
  const child = await f.invoke(Buffer.alloc(0), {}, { inspect: true })
  assert.equal(child.exitCode, 0)
  assert.equal(child.result.complete, true)
  assert.equal(child.result.state.headOid, f.enrollment.rootOid)
  assert.equal(child.result.state.claims.length, 0)
  assert.equal(f.observed.releaseRequests.length, 1)
})

test('an uncertain claim with no visible claim record stays held across commands', async t => {
  const f = await releaseLedgerProvider(t)
  f.mode('lost-claim-before-commit')
  assert.equal((await f.invoke(payload)).exitCode, 1)
  assert.equal(f.observed.ledgerAppends.length, 1)
  assert.equal(f.observed.ledgerAppends[0].record.type, 'reservation')
  f.mode('success')
  const next = await f.invoke(payload, { runId: '2', runAttempt: 2 })
  assert.equal(next.exitCode, 1)
  assert.equal(next.result.code, 'ledger-release-held')
  const state = await f.journal().inspect()
  assert.equal(state.claims.length, 1)
  assert.equal(state.claims[0].commitOid, null)
  assert.equal(state.claims[0].receipt, null)
  assert.equal(f.observed.writeAttempts.filter(attempt => attempt.path === '/graphql').length, 2)
  assert.equal(f.observed.releaseRequests.length, 0)
})

test('an unrecorded reservation outcome stops its caller but is not inferable from a new reader', async t => {
  const f = await releaseLedgerProvider(t)
  const journal = f.journal()
  f.mode('lost-reservation-before-commit')
  await assert.rejects(createRelease(journal), ReleaseWriteError)
  await assert.rejects(createRelease(journal), { code: 'ledger-held' })
  f.mode('success')
  const state = await f.journal().inspect()
  assert.equal(state.claims.length, 0)
  assert.equal(f.observed.writeAttempts.length, 1)
  assert.equal(f.observed.ledgerAppends.length, 0)
  assert.equal(f.observed.releaseRequests.length, 0)
})

// FLM-1374 accepted only the author/committer split captured by FLM-1634, with both signature flags.
test('captured GitHub web-flow split produces a signed receipt after the expected-head append', async t => {
  const f = await releaseLedgerProvider(t)
  f.mode('captured-web-flow')
  const result = await createRelease(f.journal())
  assert.deepEqual(f.observed.ledgerAppends.map(entry => entry.record.type), ['reservation', 'claim', 'receipt'])
  assert.equal(f.observed.ledgerAppends[0].record.previousHead, f.enrollment.rootOid)
  assert.equal(f.observed.releaseRequests.length, 1)
  const { claims } = await f.journal({}, { checkpointHeadOid: f.head() }).inspect()
  assert.deepEqual(claims[0].receipt, result.receipt)
})

for (const mode of ['nullable-author', 'wrong-author', 'different-committer', 'missing-signature', 'invalid-signature', 'unsupported-signature']) {
  test(`${mode} remains unqualified and cannot issue a grant`, async t => {
    const f = await releaseLedgerProvider(t)
    f.mode(mode)
    await assert.rejects(createRelease(f.journal()), { code: 'ledger-entry-authority-invalid' })
    assert.equal(f.observed.ledgerAppends.length, 1)
    assert.equal(f.observed.releaseRequests.length, 0)
  })
}

test('unreadable protection remains a hold, never an inferred permission', async t => {
  const f = await releaseLedgerProvider(t)
  f.mode('protection-unreadable')
  await assert.rejects(createRelease(f.journal()), { code: 'ledger-provider-response-held' })
  assert.equal(f.observed.writeAttempts.length, 0)
})

// FLM-1374: cached history cannot authorize a receipt after the integrity rules disappear.
test('lost runtime integrity after the provider write holds receipt and prevents replay', async t => {
  const f = await releaseLedgerProvider(t)
  await assert.rejects(createRelease(f.journal(), {
    verifyResponse({body}) {
      f.mode('protection-drift')
      return {kind:'release', id:body.id}
    },
  }), {code:'ledger-integrity-rules-unverified'})
  assert.deepEqual(f.observed.ledgerAppends.map(entry => entry.record.type), ['reservation', 'claim'])
  assert.equal(f.observed.releaseRequests.length, 1)
  f.mode('success')
  await assert.rejects(createRelease(f.journal({runAttempt:2})), {code:'ledger-release-held'})
  assert.equal(f.observed.releaseRequests.length, 1)
})

async function publishFixture(f) {
  return sendReleaseWrite({ repository, url: `${url}/${f.observed.release.id}`, method: 'PATCH',
    body: Buffer.from('{"draft":false,"prerelease":false,"make_latest":"false"}'), publication:{mode:'none'},
    token: 'disposable-local-test-token', journal: f.journal({ producer: 'publisher' }),
    verifyResponse({ status, body }) {
      assert.equal(status, 200)
      assert.equal(body.draft, false)
      return { kind: 'release', id: body.id }
    } })
}

test('the last reservation, claim and receipt all fit and complete', async t => {
  const f = await releaseLedgerProvider(t, { capacity: 6 })
  await createRelease(f.journal())
  await publishFixture(f)
  assert.deepEqual(f.observed.ledgerAppends.map(entry => entry.record.sequence), [1, 2, 3, 4, 5, 6])
  assert.equal(f.observed.releaseRequests.length, 2)
  const state = await f.journal().inspect()
  assert.ok(state.claims.every(claim => claim.receipt !== null))
})

test('one remaining record cannot reserve an operation without room to claim and complete', async t => {
  const f = await releaseLedgerProvider(t, { capacity: 4 })
  await createRelease(f.journal())
  const previous = f.head()
  await assert.rejects(publishFixture(f), { code: 'ledger-capacity-completion-required' })
  assert.equal(f.head(), previous)
  assert.equal(f.observed.ledgerAppends.length, 3)
  assert.equal(f.observed.releaseRequests.length, 1)
})

// The failed Beta run's public commit and tagged notes are the input, not a mock signature verdict.
const retiredRow = JSON.parse(betaRecovery.rest.commit.message.split('\n\n')[1])
const betaTag = retiredRow.scope.tag
const betaNotes = betaRecovery.notes
const withoutVerifier = process.platform !== 'linux' && spawnSync('gpgv', ['--version']).status !== 0
// Git for Windows ships an MSYS gpgv, which refuses any keyring path containing ':' (a drive letter), and release
// writers verify signatures only on Ubuntu (asserted with the writer guards in release-production.test.mjs).
// Cases refused before any signature check pass refusedFirst and run everywhere, with or without a verifier.
const betaTest = (name, check, refusedFirst = false) => test(name, { skip: refusedFirst ? false
  : withoutVerifier ? 'The Ubuntu writer gate requires GnuPG'
  : process.platform === 'win32' ? 'Release writers verify signatures only on Ubuntu' : false }, check)
const betaProvider = (t, recoverySigning) => releaseLedgerProvider(t, { tag: betaTag, betaRecovery: true, recoverySigning })
const createBeta = (f, notes = betaNotes) => createReleaseDraft(githubClient(f.token, repository,
  { journal: f.journal(), scope: f.scope }), betaTag, notes)
const validateNoBetaSend = async (f, code, notes) => {
  await assert.rejects(createBeta(f, notes), error => error.code === code || error.message === code)
  assert.equal(f.observed.releaseRequests.length, 0)
}
const seedBetaRow = (f, record) => f.seedEntry(JSON.stringify(Object.fromEntries(
  Object.entries({ schema: 1, sequence: 2, previousHead: betaRecovery.rest.sha, ...record }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
)), 2)

betaTest('Beta recovery keeps the signed reservation and creates one fresh reservation, claim, send and receipt', async t => {
  const f = await betaProvider(t)
  const start = await f.journal().inspect()
  assert.equal(start.headOid, betaRecovery.rest.sha)
  assert.deepEqual(start.claims, [])
  const outcomes = await Promise.allSettled([createBeta(f), createBeta(f)])
  const published = outcomes.filter(outcome => outcome.status === 'fulfilled')
  assert.ok(published.length > 0)
  assert.ok(published.every(({ value }) => value.releaseId === 463729693 && value.alreadyPublished === false))
  const [reservation, claim, receipt] = f.observed.ledgerAppends
  assert.deepEqual(f.observed.ledgerAppends.map(entry => entry.record.type), ['reservation', 'claim', 'receipt'])
  assert.equal(reservation.record.sequence, 2)
  assert.equal(reservation.record.previousHead, betaRecovery.rest.sha)
  assert.equal(reservation.record.request.digest, retiredRow.request.digest)
  assert.equal(claim.record.reservationCommitOid, reservation.oid)
  assert.equal(receipt.record.claimCommitOid, claim.oid)
  assert.equal(receipt.record.receipt.id, 463729693)
  assert.equal(f.observed.releaseRequests.length, 1)
  assert.equal(f.observed.releaseRequests[0].body.body, betaNotes)
  assert.equal((await createBeta(f)).releaseId, 463729693)
  assert.equal(f.observed.releaseRequests.length, 1)
})

async function loadFixtureWriter(instance, keyring, fingerprint) {
  const writer = new URL('./release-write-transport.mjs', import.meta.url)
  const isolated = new URL(`?fixture=${instance}`, writer).href
  const client = new URL(`./release-production.mjs?fixture=${instance}`, import.meta.url).href
  // Use real gpgv in an isolated module instance; production has no way to supply another trust pin.
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './release-write-transport.mjs' && context.parentURL === client) return next(isolated, context)
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url !== isolated) return next(url, context)
      const source = readFileSync(writer, 'utf8')
        .replace(/^const GITHUB_WEB_FLOW_SIGNER = .+$/m, `const GITHUB_WEB_FLOW_SIGNER = ${JSON.stringify(fingerprint)}`)
        .replace(/^const GITHUB_WEB_FLOW_KEYRING = .+$/m, `const GITHUB_WEB_FLOW_KEYRING = ${JSON.stringify(keyring)}`)
      return { format: 'module', source, shortCircuit: true }
    },
  })
  try { return { ...await import(client), ...await import(isolated) } } finally { hook.deregister() }
}

// FLM-1812: REST fallback verification shares the Stable append's elapsed deadline.
test('Stable recovery kills a stalled REST verifier within the remaining budget', async t => {
  const {privateKey, publicKey} = await generateKey({format:'object', type:'ecc', curve:'ed25519',
    userIDs:[{name:'Disposable ledger fixture', email:'release-fixture@example.invalid'}]})
  const f = await releaseLedgerProvider(t, {tag:betaTag, deletedDraft:true,
    recoverySigning: async payload => sign({message:await createMessage({binary:Buffer.from(payload)}), signingKeys:privateKey, detached:true})})
  f.selectTag('v0.19.1')
  const fingerprint = (await publicKey.getSigningKey()).getFingerprint().toUpperCase()
  const {ProtectedReleaseLedger:Journal, githubClient:client} = await loadFixtureWriter('stable-deadline', join(f.scratch, 'fixture-signers.gpg'), fingerprint)
  const args = f.argumentsFor()
  const {scope, token} = args
  let stall = false
  let verifierTimeout
  let elapsed
  const now = performance.now.bind(performance)
  const {ledgerAppends, restCommitReads, releaseRequests} = f.observed
  const systemExec = childProcess.execFileSync
  const exec = t.mock.method(childProcess, 'execFileSync', (file, argv, options) => {
    if (file !== 'gpgv') return systemExec(file, argv, options)
    if (!stall) return `[GNUPG:] VALIDSIG ${fingerprint} fixture\n`
    verifierTimeout = options.timeout
    const start = now()
    try {
      return systemExec(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options)
    } finally { elapsed = now() - start }
  })
  syncBuiltinESMExports()
  t.after(() => { exec.mock.restore(); syncBuiltinESMExports() })
  await createReleaseDraft(client(token, repository, {journal:new Journal(args), scope}), scope.tag,
    'Stable release with channel selection.')
  const before = {appends:ledgerAppends.length, sends:releaseRequests.length}
  const clock = t.mock.method(performance, 'now', () => {
    const reserved = ledgerAppends[before.appends]
    if (reserved && restCommitReads.includes(reserved.oid)) stall = true
    return now() + (stall ? 14_000 : 0)
  })
  t.after(() => clock.mock.restore())
  const fence = {head:f.head(), sequence:ledgerAppends.at(-1).record.sequence, check:async () => {}}
  const journal = new Journal({...args, workflow:{...args.workflow, job:'rename-assets'}, writeFence:fence})
  const stderr = t.mock.method(console, 'error', () => {})
  await assert.rejects(client(token, repository, {journal, scope}).uploadOwned('fluux-messenger-0.19.1-source.tar.gz',
    Buffer.from('retained transport fixture')), {code:'ledger-write-fence-head-not-converged'})
  assert.deepEqual(ledgerAppends.slice(before.appends).map(({record}) => record.type), ['reservation'])
  assert.equal(releaseRequests.length, before.sends)
  const diagnostic = JSON.parse(stderr.mock.calls[0].arguments[1])
  assert.ok(f.observed.requestIds.includes(diagnostic.signatureRequestId))
  assert.ok(verifierTimeout > 0 && verifierTimeout <= 1000 && elapsed < 2500,
    `Verifier received ${verifierTimeout} ms and ran for ${Math.round(elapsed)} ms`)
  t.diagnostic(`REST signature readback received ${verifierTimeout} ms; stopped after ${Math.round(elapsed)} ms with no provider send.`)
})

betaTest('Beta recovery verifies every newly signed row through REST, including receipt in a fresh reader', async t => {
  const { privateKey, publicKey } = await generateKey({ format: 'object', type: 'rsa', rsaBits: 2048,
    userIDs: [{ name: 'Disposable ledger fixture', email: 'release-fixture@example.invalid' }] })
  const f = await betaProvider(t, async payload => sign({ message: await createMessage({ binary: Buffer.from(payload) }),
    signingKeys: privateKey, detached: true }))
  const keyring = join(f.scratch, 'fixture-signers.gpg')
  const fingerprint = (await publicKey.getSigningKey()).getFingerprint().toUpperCase()
  writeFileSync(keyring, publicKey.write())
  const writer = await loadFixtureWriter('append', keyring, fingerprint)
  const journal = new writer.ProtectedReleaseLedger(f.argumentsFor())
  const draft = await createReleaseDraft(writer.githubClient(f.token, repository, { journal, scope: f.scope }), betaTag, betaNotes)
  assert.equal(draft.releaseId, 463729693)
  const appended = f.observed.ledgerAppends
  assert.deepEqual(appended.map(({ record }) => record.type), ['reservation', 'claim', 'receipt'])
  const expectedReads = appended.map(({ oid }) => oid)
  assert.deepEqual(f.observed.restCommitReads, expectedReads)
  const reader = await loadFixtureWriter('fresh', keyring, fingerprint)
  const state = await new reader.ProtectedReleaseLedger(f.argumentsFor()).inspect()
  assert.deepEqual(f.observed.restCommitReads, [...expectedReads, ...expectedReads])
  assert.equal(state.headOid, appended[2].oid)
  assert.equal(state.claims.length, 1)
  assert.equal(state.claims[0].reservationCommitOid, appended[0].oid)
  assert.equal(state.claims[0].commitOid, appended[1].oid)
  assert.equal(state.claims[0].receipt.id, draft.releaseId)
  assert.equal(f.observed.releaseRequests.length, 1)
})

for (const part of ['oid', 'actor', 'committer', 'tree', 'parent', 'unsigned', 'payload']) {
  betaTest(`Beta recovery rejects drift in REST ${part} before any append or send`, async t => {
    const f = await betaProvider(t)
    f.mode(`recovery-rest-${part}`)
    // A gpgv that cannot verify also yields this code, so the refusal must come before any signature check.
    const exec = t.mock.method(childProcess, 'execFileSync')
    syncBuiltinESMExports()
    t.after(() => { exec.mock.restore(); syncBuiltinESMExports() })
    await validateNoBetaSend(f, 'ledger-entry-authority-invalid')
    assert.equal(f.observed.ledgerAppends.length, 0)
    assert.deepEqual(exec.mock.calls.filter(call => call.arguments[0] === 'gpgv'), [])
  }, true)
}

betaTest('a newly read Beta claim with a copied signature never authorizes a send', async t => {
  const f = await betaProvider(t)
  f.mode('recovery-reused-signature')
  await validateNoBetaSend(f, 'ledger-entry-authority-invalid')
  assert.deepEqual(f.observed.ledgerAppends.map(entry => entry.record.type), ['reservation', 'claim'])
})

betaTest('Beta recovery refuses a new request digest', async t => {
  const f = await betaProvider(t)
  await validateNoBetaSend(f, 'ledger-operation-payload-drift', betaNotes + '\n')
  assert.equal(f.observed.ledgerAppends.length, 0)
})

betaTest('a fresh Beta reader refuses a head missing the historical reservation', async t => {
  const f = await betaProvider(t)
  f.rewriteRoot()
  await validateNoBetaSend(f, 'ledger-retired-reservation-missing')
  assert.equal(f.observed.ledgerAppends.length, 0)
}, true)

for (const [mode, code] of [
  ['recovery-original-running', 'ledger-recovery-original-run-unverified'],
  ['recovery-listed-attempt-drift', 'ledger-recovery-original-run-unverified'],
  ['recovery-listed-conclusion-drift', 'ledger-recovery-original-run-unverified'],
  ['recovery-overlap', 'ledger-recovery-run-overlap'],
  ['recovery-unexpected-draft', 'ledger-recovery-release-list-not-clean'],
]) {
  betaTest(`Beta recovery stops on ${mode} before appending or sending`, async t => {
    const f = await betaProvider(t)
    f.mode(mode)
    await validateNoBetaSend(f, code)
    assert.equal(f.observed.ledgerAppends.length, 0)
  })
}

betaTest('Beta recovery refuses an empty advertised page before any write', async t => {
  const f = await betaProvider(t)
  f.mode('empty-advertised-page')
  await validateNoBetaSend(f, 'ledger-release-inventory-unverified')
  assert.deepEqual(f.observed.writeAttempts, [])
})

for (const [entry, code] of [
  [{ type: 'claim', operationKey: retiredRow.operationKey, invocationId: retiredRow.invocationId,
    reservationCommitOid: betaRecovery.rest.sha }, 'ledger-claim-reservation-invalid'],
  [{ type: 'receipt', operationKey: retiredRow.operationKey, claimCommitOid: betaRecovery.rest.sha,
    receipt: { id: 463729693, intentDigest: retiredRow.request.digest, kind: 'release', requestId: 'old-recovery-request', status: 201 } },
  'ledger-completion-not-monotonic'],
]) {
  betaTest(`Beta recovery rejects a historical ${entry.type} pointing to the retired row`, async t => {
    const f = await betaProvider(t)
    await seedBetaRow(f, entry)
    await validateNoBetaSend(f, code)
    assert.equal(f.observed.ledgerAppends.length, 0)
  })
}

betaTest('Beta recovery leaves a different unresolved reservation held', async t => {
  const f = await betaProvider(t)
  const tag = betaRecovery.releases[0].tag_name
  const scope = { ...retiredRow.scope, tag }
  const key = createHash('sha256').update(JSON.stringify({ operation: 'release:create', repositoryId: scope.repositoryId, tag })).digest('hex')
  const body = Buffer.from(JSON.stringify({ tag_name: tag, name: `Fluux Messenger ${tag}`, draft: true, prerelease: false, make_latest: 'false' }))
  const request = Object.fromEntries(Object.entries(releaseWriteIntent({ repository, url, method: 'POST', body })).sort())
  await seedBetaRow(f, { ...retiredRow, sequence: 2, previousHead: betaRecovery.rest.sha, scope, operationKey: key, request })
  await validateNoBetaSend(f, 'Release journal has an unresolved operation')
  assert.equal(f.observed.ledgerAppends.length, 0)
})

const originalDraftReceipt = JSON.parse(deletedDraftHistory.at(-1).commit.message.split('\n\n')[1])
const { scope: { tag }, request: originalDraftRequest } = JSON.parse(deletedDraftHistory[0].commit.message.split('\n\n')[1])
const nextId = originalDraftReceipt.receipt.id + 1
const deletedDraftProvider = t => releaseLedgerProvider(t, { tag, deletedDraft: true })
const replacementTest = (name, fn, refusedFirst) => betaTest(`Deleted Beta draft: ${name}`, fn, refusedFirst)

function replacementWriter(f, { authorized = false, ...overrides } = {}) {
  const { enrollment, scope, workflow } = f.argumentsFor(overrides)
  return productionClient(scope.producer, {
    GITHUB_TOKEN: f.token, GITHUB_REPOSITORY: enrollment.repository, GITHUB_REPOSITORY_ID: String(enrollment.repositoryId),
    GITHUB_RUN_ID: scope.runId, GITHUB_RUN_ATTEMPT: String(scope.runAttempt), GITHUB_WORKFLOW_REF: workflow.ref,
    GITHUB_WORKFLOW_SHA: workflow.sha, GITHUB_JOB: workflow.job, RELEASE_TAG: scope.tag,
    REPLACE_DELETED_BETA_DRAFT: authorized ? 'true' : 'false',
  }, scope.source, enrollment)
}
function createReplacement(f, { replace = true, authorized = replace, notes = betaNotes, resumeMetadata = false, ...scope } = {}) {
  return createReleaseDraft(replacementWriter(f, { ...scope, authorized }), scope.tag || tag, notes, { replaceDeletedDraft: replace, resumeMetadata })
}

// Intent: the maintainer's deleted first Beta draft can be replaced once, without changing its original receipt, tag or Stable state.
replacementTest('competing creators send one exact draft; a fresh publisher reads the replacement', async t => {
  const f = await deletedDraftProvider(t)
  const client = replacementWriter(f)
  const snapshot = () => Promise.all([
    client(`/git/ref/tags/${tag}`), client('/releases/latest'), client('/git/ref/heads/desktop-update-metadata'),
  ])
  const before = await snapshot()
  const outcomes = await Promise.allSettled([createReplacement(f), createReplacement(f, { runId: String(Number(f.scope.runId) + 1) })])
  const created = outcomes.filter(outcome => outcome.status === 'fulfilled')
  assert.ok(created.length > 0, JSON.stringify(outcomes.map(outcome => outcome.reason?.message)))
  assert.ok(created.every(({ value }) => value.releaseId === nextId && !value.alreadyPublished))
  assert.deepEqual(f.observed.releaseRequests, [{ method: 'POST', path: originalDraftRequest.path,
    body: { tag_name: tag, name: `Fluux Messenger ${tag}`, body: betaNotes, draft: true, prerelease: true, make_latest: 'false' } }])
  const [reservation, claim, receipt] = f.observed.ledgerAppends
  assert.deepEqual(f.observed.ledgerAppends.map(({record}) => record.type), ['reservation', 'claim', 'receipt'])
  assert.equal(reservation.record.previousHead, deletedDraftHistory.at(-1).sha)
  assert.equal(reservation.record.request.replaces, deletedDraftHistory.at(-1).sha)
  assert.notEqual(reservation.record.operationKey, originalDraftReceipt.operationKey)
  assert.equal(claim.record.reservationCommitOid, reservation.oid)
  assert.equal(receipt.record.claimCommitOid, claim.oid)
  const fresh = await f.invoke(Buffer.alloc(0), {}, { inspect: true })
  assert.equal(fresh.exitCode, 0, JSON.stringify(fresh.result))
  assert.equal(fresh.result.state.headOid, receipt.oid)
  assert.deepEqual(fresh.result.state.claims.map(entry => entry.receipt), [originalDraftReceipt.receipt, receipt.record.receipt])
  const publisher = await f.invoke(Buffer.alloc(0), { producer: 'publisher' }, { readOwned: true })
  assert.deepEqual(publisher, { exitCode: 0, result: { complete: true, releaseId: nextId } })
  const writes = f.observed.writeAttempts.length
  await assert.rejects(replacementWriter(f, { producer: 'publisher' })(`/releases/${originalDraftReceipt.receipt.id}`, 'PATCH',
    { tag_name: tag, draft: false, prerelease: true }, false, false, { mode: 'none' }), /ledger-release-identity-mismatch/)
  assert.equal(f.observed.writeAttempts.length, writes)
  assert.equal((await createReplacement(f, { replace: false })).releaseId, nextId)
  assert.deepEqual(await snapshot(), before)
  assert.equal(f.observed.releaseRequests.length, 1)
  t.diagnostic(JSON.stringify({ oldReceipt: deletedDraftHistory.at(-1).sha, newReceipt: receipt.oid,
    receiptIds: fresh.result.state.claims.map(entry => entry.receipt.id), postCount: f.observed.releaseRequests.length,
    unchanged: before, public: created[0].value.alreadyPublished }))
})

replacementTest('an unadvertised page can confirm a full terminal inventory page', async t => {
  const f = await deletedDraftProvider(t)
  f.mode('replacement-confirm-full-terminal')
  assert.equal((await createReplacement(f)).releaseId, nextId)
  assert.deepEqual(f.observed.inventoryPages, [1, 2])
  assert.equal(f.observed.releaseRequests.length, 1)
})

replacementTest('a deleted replacement stays held even when recovery is requested again', async t => {
  const f = await deletedDraftProvider(t)
  await createReplacement(f)
  const head = f.head()
  f.removeRelease(nextId)
  await assert.rejects(createReplacement(f), /Release read failed: 404/)
  assert.equal(f.observed.releaseRequests.length, 1)
  assert.equal(f.head(), head)
})

// Intent: absent reads, differing context, drift and any later ledger activity cannot authorize a replacement.
for (const [mode, options, expected, refusedFirst] of [
  ['missing opt-in', { replace: false }, /Release read failed: 404/],
  ['no dispatch authority', { authorized: false }, /ledger-draft-replacement-dispatch-required/],
  ['other tag', { tag: 'v0.19.1-beta.2' }, /replacement is not available/, true],
  ['other source', { source: deletedDraftHistory[0].sha }, /replacement is not available/, true],
  ['metadata continuation', { resumeMetadata: true }, /replacement is not available/, true],
  ['later attempt', { runAttempt: 2 }, /ledger-draft-replacement-state-drift/],
  ['changed payload', { notes: betaNotes + '\n' }, /ledger-draft-replacement-state-drift/],
  ['replacement-push-event', {}, /ledger-draft-replacement-dispatch-required/],
  ['moved-release-tag', {}, /ledger-tag-source-drift/],
  ['unprotected-main', {}, /ledger-draft-replacement-state-drift/],
  ['advanced-main', {}, /ledger-draft-replacement-state-drift/],
  ['replacement-metadata-drift', {}, /ledger-draft-replacement-state-drift/],
  ['replacement-stable-drift', {}, /ledger-draft-replacement-state-drift/],
  ['replacement-visible-old', {}, /Original draft is still visible/],
  ['replacement-visible-assets', {}, /ledger-draft-replacement-visible/],
  ['replacement-hidden-old-id', {}, /ledger-draft-replacement-visible/],
  ['replacement-hidden-tag', {}, /ledger-draft-replacement-visible/],
  ['replacement-duplicate-inventory', {}, /ledger-release-inventory-unverified/],
  ['replacement-inventory-unreadable', {}, /ledger-provider-response-held/],
  ['replacement-malformed-next', {}, /ledger-release-inventory-unverified/],
  ['replacement-short-with-next', {}, /ledger-release-inventory-unverified/],
  ['replacement-skipped-page', {}, /ledger-release-inventory-unverified/],
  ['replacement-early-termination', {}, /ledger-release-inventory-unverified/],
  ['empty-advertised-page', {}, /ledger-release-inventory-unverified/],
]) {
  replacementTest(`refuses ${mode} before any write`, async t => {
    const f = await deletedDraftProvider(t)
    f.mode(mode)
    await assert.rejects(createReplacement(f, options), expected)
    assert.deepEqual(f.observed.writeAttempts, [])
    assert.equal(f.head(), deletedDraftHistory.at(-1).sha)
    t.diagnostic(`Zero writes: ${mode}`)
  }, refusedFirst)
}

replacementTest('refuses another repository or receipt before any write', async t => {
  const f = await deletedDraftProvider(t)
  const fork = githubClient(f.token, 'release-fixture/fluux-messenger')
  await assert.rejects(createReleaseDraft(fork, tag, betaNotes, { replaceDeletedDraft: true }), /replacement is not available/)
  const journal = new ProtectedReleaseLedger({ ...f.argumentsFor(), replaceDeletedDraft: true })
  const body = Buffer.from(JSON.stringify({ tag_name: tag, name: `Fluux Messenger ${tag}`, body: betaNotes,
    draft: true, prerelease: true, make_latest: 'false' }))
  await assert.rejects(sendReleaseWrite({ repository, url, method: 'POST', body, token: f.token, journal,
    replaces: deletedDraftHistory[0].sha, verifyResponse: ({ body }) => ({ kind: 'release', id: body.id }) }), /ledger-draft-replacement-invalid/)
  assert.deepEqual(f.observed.writeAttempts, [])
  assert.equal(f.head(), deletedDraftHistory.at(-1).sha)
  t.diagnostic('Zero writes: wrong repository and wrong receipt')
}, true)

for (const operation of ['asset upload', 'publication', 'unresolved send']) {
  replacementTest(`refuses ${operation} in verified history before writing a replacement`, async t => {
    const f = await deletedDraftProvider(t)
    const client = replacementWriter(f, { producer: 'publisher' })
    f.showOriginalDraft()
    if (operation === 'publication') {
      await client(`/releases/${originalDraftReceipt.receipt.id}`, 'PATCH', { tag_name: tag, draft: false, prerelease: true }, false, false, { mode: 'none' })
    } else {
      if (operation === 'unresolved send') f.mode('lost-claim-before-commit')
      const upload = client(`https://uploads.github.com/repos/${client.repository}/releases/${originalDraftReceipt.receipt.id}/assets?name=SHA512SUMS`, 'POST', Buffer.from(betaNotes))
      if (operation === 'unresolved send') await assert.rejects(upload, /write-transport-unknown/)
      else await upload
    }
    f.removeRelease(originalDraftReceipt.receipt.id)
    const writes = f.observed.writeAttempts.length
    const head = f.head()
    await assert.rejects(createReplacement(f), operation === 'unresolved send' ? /unresolved operation/ : /ledger-draft-replacement-state-drift/)
    assert.equal(f.head(), head)
    assert.equal(f.observed.writeAttempts.length, writes)
    t.diagnostic(`Zero replacement writes: ${operation}`)
  })
}

// Intent: only a verified completion record settles an unknown result; a matching provider release cannot grant ownership.
for (const [mode, completed] of [['lost-release-response', false], ['lost-receipt-response', true],
  ['replacement-response-published', false], ['replacement-response-same-id', false]]) {
  replacementTest(`reconciles ${mode} without replay`, async t => {
    const f = await deletedDraftProvider(t)
    f.mode(mode)
    await assert.rejects(createReplacement(f), completed || mode === 'lost-release-response' ? /write-transport-unknown/ : /write-receipt-unknown/)
    const head = f.head()
    assert.ok(await replacementWriter(f)(`/releases/${nextId}`))
    const fresh = await f.invoke(Buffer.alloc(0), {}, { inspect: true })
    assert.equal(fresh.exitCode, 0, JSON.stringify(fresh.result))
    const replacement = fresh.result.state.claims.at(-1)
    assert.equal(replacement.receipt?.id ?? null, completed ? nextId : null)
    const owned = await f.invoke(Buffer.alloc(0), {}, { readOwned: true })
    if (completed) assert.deepEqual(owned, { exitCode: 0, result: { complete: true, releaseId: nextId } })
    else {
      assert.equal(owned.exitCode, 1)
      await assert.rejects(createReplacement(f), /unresolved operation/)
    }
    assert.equal(f.head(), head)
    assert.equal(f.observed.releaseRequests.length, 1)
    t.diagnostic(JSON.stringify({ mode, head, postCount: f.observed.releaseRequests.length,
      providerDraftId: nextId, receipted: replacement.receipt?.id ?? null }))
  })
}
