import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { assertRetainedDispatch, bindRetainedArchives, preflightRetainedDraft, retainedArchiveIds } from './recover-retained-beta1.mjs'
import { assertRetainedBeta1Write, releaseWriteIntent } from './release-write-transport.mjs'
import { selectStagedArtifacts } from './upload-release-artifacts.mjs'
import hosted from './fixtures/retained-beta1-hosted.json' with { type: 'json' }
import ledger from './fixtures/retained-beta1-ledger.json' with { type: 'json' }
import policy from './retained-beta1-policy.json' with { type: 'json' }

const repository = 'processone/fluux-messenger'
const tag = 'v0.19.1-beta.1'
const original = `/actions/runs/${hosted.base.id}`
const archivedAt = Date.parse(hosted.jobs2.jobs.find(job => job.name === 'Verify and Publish Release Assets').started_at)
const source = ledger.claims[1].record.scope.source
const draftId = ledger.claims[1].receipt.id
const writer = '3cdccab628803ce0e816b1a747258e9d9cacff22'
const api = `https://api.github.com/repos/${repository}`
const notes = readFileSync(new URL('../RELEASE_NOTES.md', import.meta.url), 'utf8')

function replay(readings = hosted) {
  const responses = new Map([
    [original, readings.base], [`${original}/attempts/1`, readings.attempt1],
    [`${original}/attempts/1/jobs?per_page=100`, readings.jobs1], [`${original}/artifacts?per_page=100`, readings.archives],
  ])
  return async path => {
    assert.ok(responses.has(path), `Unexpected read: ${path}`)
    return responses.get(path)
  }
}

// FLM-1375: the attempt-2 API relabeled the original producer jobs while their ZIPs stayed at attempt 1.
test('hosted producer relabeling fails ordinary selection but recovery binds the original jobs and ZIP IDs', async () => {
  const env = {RELEASE_TAG:tag, GITHUB_REPOSITORY:repository, GITHUB_WORKFLOW_SHA:hosted.base.head_sha}
  const candidates = hosted.archives.artifacts.map(row => ({manifest:{producer:row.name.split('-').slice(3).join('-'), runAttempt:1}}))
  const forwarded = hosted.jobs2.jobs.filter(job => job.conclusion === 'success')
  assert.throws(() => selectStagedArtifacts(candidates, forwarded, env), /Successful producer artifact missing or ambiguous/)
  const originalJobs = await bindRetainedArchives(replay(), archivedAt)
  const selected = selectStagedArtifacts(candidates, originalJobs, env)
  assert.equal(selected.length, 9)
  assert.deepEqual(retainedArchiveIds().split(',').sort(), hosted.archives.artifacts.map(row => String(row.id)).sort())
})

// The reviewed recovery is restricted to the retained IDs and bytes, even if a different ZIP has a valid GitHub digest.
test('retained binding refuses a substituted or expired ZIP and ambiguous producer history', async () => {
  for (const [change, error] of [
    [rows => { rows.archives.artifacts[0].digest = rows.archives.artifacts[1].digest }, /archive changed or expired/],
    [rows => { rows.archives.artifacts[0].id = rows.archives.artifacts[1].id + 1 }, /archive changed or expired/],
    [rows => { rows.archives.artifacts[0].expired = true }, /archive changed or expired/],
    [rows => { rows.jobs1.jobs[9].name = rows.jobs1.jobs[0].name }, /producer job changed/],
    [rows => { rows.base.run_attempt++ }, /Original release run changed/],
  ]) {
    const rows = structuredClone(hosted)
    change(rows)
    await assert.rejects(bindRetainedArchives(replay(rows), archivedAt), error)
  }
})

// The captain approved preparation only; an invalid recovery dispatch must not fall through to a normal build.
test('the actual release workflow selects only the recovery publisher for nonempty recovery_writer', () => {
  const require = createRequire(import.meta.url)
  const {parse} = createRequire(require.resolve('patch-package/package.json'))('yaml')
  const {jobs, on} = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'))
  const needs = {'create-release':{result:'success', outputs:{already_published:'true'}}}
  const selected = (job, event, recoveryWriter = on.workflow_dispatch.inputs.recovery_writer.default) => {
    const expression = jobs[job].if.replace('always()', 'true').replace(/\.([a-z]+(?:-[a-z]+)+)/g, (_, key) => `[${JSON.stringify(key)}]`)
    return Boolean(new Function('github', 'inputs', 'needs', `return (${expression})`)({event_name:event}, {recovery_writer:recoveryWriter}, needs))
  }
  for (const name of Object.keys(jobs)) {
    if (name === 'recover-beta1-publisher') assert.equal(jobs[name].needs, undefined)
    else if (!['create-release', 'rename-assets'].includes(name)) assert.ok([jobs[name].needs].flat().includes('create-release'))
  }
  for (const [event, input, normal] of [['push', '', true], ['workflow_dispatch', '', true], ['workflow_dispatch', writer, false], ['workflow_dispatch', 'wrong', false]]) {
    assert.equal(selected('create-release', event, input), normal)
    assert.equal(selected('rename-assets', event, input), normal)
    assert.equal(selected('recover-beta1-publisher', event, input), !normal)
  }
})

// The scope requires explicit approval at the exact writer and refuses reruns and overlapping modes.
test('recovery context refuses incorrect dispatch inputs', () => {
  const env = {GITHUB_REPOSITORY:repository, GITHUB_REPOSITORY_ID:String(hosted.base.repository.id), RELEASE_TAG:tag,
    GITHUB_JOB:'recover-beta1-publisher', GITHUB_EVENT_NAME:'workflow_dispatch', GITHUB_REF:'refs/heads/main',
    GITHUB_REF_PROTECTED:'true', GITHUB_WORKFLOW_REF:`${repository}/${hosted.base.path}@refs/heads/main`, GITHUB_RUN_ATTEMPT:'1',
    GITHUB_RUN_ID:String(hosted.base.id + 1), GITHUB_WORKFLOW_SHA:writer, RETAINED_BETA1_WRITER:writer, REPLACE_DELETED_BETA_DRAFT:'false',
    DESKTOP_UPDATE_METADATA_CONTINUATION:'false', DESKTOP_UPDATE_CHANNELS_ENABLED:'true', DESKTOP_UPDATE_BETA_FIRST_TAG:tag,
    DESKTOP_UPDATE_BRIDGE_VERSION:'', WINDOWS_INSTALLER_SIGNING:'unsigned'}
  assert.doesNotThrow(() => assertRetainedDispatch(env))
  for (const change of [{GITHUB_RUN_ATTEMPT:'2'}, {GITHUB_EVENT_NAME:'push'}, {RETAINED_BETA1_WRITER:hosted.base.head_sha},
    {GITHUB_RUN_ID:policy.priorRecoveryRun}, {GITHUB_WORKFLOW_SHA:policy.priorRecoveryWriter, RETAINED_BETA1_WRITER:policy.priorRecoveryWriter},
    {GITHUB_REF_PROTECTED:'false'}, {RELEASE_TAG:'v0.19.0'}, {REPLACE_DELETED_BETA_DRAFT:'true'},
    {DESKTOP_UPDATE_METADATA_CONTINUATION:'true'}, {DESKTOP_UPDATE_BRIDGE_VERSION:'0.19.0'}]) {
    assert.throws(() => assertRetainedDispatch({...env, ...change}), /requires the exact protected-main publisher dispatch/)
  }
})

// The first mutation must not be possible from a moved ledger, a different receipt owner, or a now-public draft.
test('a changed ledger head, replacement receipt or draft is refused before asset readback', async () => {
  const draft = {id:draftId, tag_name:tag, target_commitish:'main', draft:false, prerelease:true, published_at:null,
    name:`Fluux Messenger ${tag}`, body:notes, assets:[]}
  const reads = []
  const client = path => { reads.push(path); throw new Error('Unexpected request') }
  client.ownedRelease = async () => { reads.push('ownedRelease'); return draft }
  client.verifiedLedger = async () => ({...ledger, headOid:ledger.claims[1].record.previousHead})
  await assert.rejects(preflightRetainedDraft(client, [], notes), /ledger head, sequence or complete claim count changed/)
  client.verifiedLedger = async () => ({...ledger, sequence:ledger.sequence - 1})
  await assert.rejects(preflightRetainedDraft(client, [], notes), /ledger head, sequence or complete claim count changed/)
  client.verifiedLedger = async () => {
    const state = structuredClone(ledger)
    state.claims[1].receipt.id = state.claims[0].receipt.id
    return state
  }
  await assert.rejects(preflightRetainedDraft(client, [], notes), /replacement receipt changed/)
  client.verifiedLedger = async () => ledger
  await assert.rejects(preflightRetainedDraft(client, [], notes), /draft state changed/)
  assert.deepEqual(reads, ['ownedRelease'])
})

// The continuation can finish checksums and Beta metadata, not repeat a receipted write or mutate Stable.
test('ledger admission denies producer uploads, completed renames and other release operations', () => {
  const existing = ledger.claims.find(claim => claim.record.scope.producer === 'windows')
  const completedRename = ledger.claims.find(claim => claim.record.request.method === 'PATCH')
  const existingUrl = `https://${existing.record.request.host}${existing.record.request.path}`
  const scope = {...existing.record.scope, runId:String(hosted.base.id + 1)}
  function admit(producer, url, method, data, publication) {
    const body = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))
    const intent = releaseWriteIntent({repository, url, method, body, publication,
      contentType:url.startsWith('https://uploads.') ? 'application/octet-stream' : 'application/json'})
    assertRetainedBeta1Write({...scope, producer}, intent, body)
  }
  const bad = [
    ['windows', existingUrl, 'POST', notes],
    ['publisher', existingUrl, 'POST', notes],
    ['publisher', `https://${completedRename.record.request.host}${completedRename.record.request.path}`, 'PATCH', {name:'already-renamed'}],
    ['publisher', `${api}/releases`, 'POST', {draft:true, make_latest:'false'}],
    ['publisher', `${api}/releases/assets/${existing.receipt.id}`, 'DELETE', ''],
    ['publisher', `${api}/releases/463729693`, 'PATCH', {draft:false, prerelease:false, make_latest:'true'}],
    ['publisher', `${api}/git/trees`, 'POST', {base_tree:source, tree:[]}],
    ['publisher', `${api}/releases/${draftId}`, 'PATCH', {draft:false, prerelease:true, make_latest:'false'}, {mode:'none'}],
  ]
  for (const operation of bad) assert.throws(() => admit(...operation), {code:'ledger-retained-beta1-write-forbidden'})
})
