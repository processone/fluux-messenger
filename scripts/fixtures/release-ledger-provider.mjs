import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProtectedReleaseLedger, releaseLedgerRootManifest, RETAINED_BETA1_JOB } from '../release-write-transport.mjs'
import { releaseAssets, releaseProducers } from '../update-channel-contract.mjs'
import retainedPolicy from '../retained-beta1-policy.json' with { type: 'json' }
import recovery from './beta-release-recovery.json' with { type: 'json' }
import deletedDraftHistory from './deleted-beta-draft-receipt.json' with { type: 'json' }

const betaTagObject = '158511d6827550418cbec59da9f662c0b19311af'
const betaMetadataHead = '7cade9980b61ca3c830a59955dbdd4ce797b3dfc'

export const releaseFixtureFetch = (target, options = {}, maxBytes = 8 * 1024 * 1024) => new Promise((resolve, reject) => {
    const request = https.request(target, { method: options.method || 'GET', headers: options.headers }, response => {
      const chunks = []
      let size = 0
      response.on('data', chunk => { size += chunk.length; if (size > maxBytes) response.destroy(new Error('Fixture read too large')); else chunks.push(chunk) })
      response.on('error', reject)
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status:response.statusCode, headers:response.headers })))
    })
    request.on('error',reject)
    request.setTimeout(5000, () => request.destroy(new Error('Fixture read deadline')))
    request.end(options.body)
  })

// The conditional ref update and all object/tree readings use actual isolated Git.
// GitHub identity, protection, signatures and GraphQL interpretation remain service stand-ins.
export async function releaseLedgerProvider(t, { capacity = 10_000, tag = 'v0.19.1', latestStableTag,
  repository = 'processone/fluux-messenger', betaRecovery = false, recoverySigning, deletedDraft = false, retainedBeta1,
  wrongMetadataTreeReceipt = false, stableRetained = false } = {}) {
  deletedDraft ||= Boolean(retainedBeta1)
  betaRecovery ||= deletedDraft
  const scratch = mkdtempSync(join(process.env.RELEASE_LEDGER_TEST_ROOT || tmpdir(), 'release-ledger-'))
  let childrenCleared = true
  t.after(() => {
    if (!childrenCleared) throw new Error('Fixture child clearance unknown; scratch retained for controller cleanup')
    rmSync(scratch, { recursive: true, force: true })
  })
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT'].includes(key)) delete env[key]
  const git = (args, input) => {
    try { return execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
    cwd: scratch, env, input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    }) } catch (error) { if (error.signal) childrenCleared = false; throw error }
  }
  git(['init', '--template=', '-q'])
  if (retainedBeta1?.objects) {
    // Alternate objects stay read-only; the loopback provider owns all changed objects and refs.
    writeFileSync(join(scratch, '.git/objects/info/alternates'), `${retainedBeta1.objects}\n`)
  }
  // FLM-1634 captured GitHub's job-token author and separate web-flow committer.
  const actorNodeId = 'MDM6Qm90NDE4OTgyODI='
  const webFlow = 'MDQ6VXNlcjE5ODY0NDQ3'
  const rules = ['deletion', 'non_fast_forward', 'required_linear_history'].map(type => ({
    type, ruleset_source_type: 'Repository', ruleset_source: repository, ruleset_id: 12147481,
  }))
  const enrollment = betaRecovery ? JSON.parse(readFileSync(new URL('../release-ledger-enrollment.json', import.meta.url), 'utf8'))
    : { repository, repositoryId: 1, branch: 'desktop-release-ledger', actorNodeId, capacity, nonce: randomBytes(32).toString('hex') }
  const tagRulesetId = 471813
  const ref = `refs/heads/${enrollment.branch}`
  const commit = (tree, parent, message) => {
    // Raw fixture objects avoid invoking user identity, hooks, signing or a real repository's commit machinery.
    const bytes = Buffer.from(`tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author Release Fixture <release-fixture@example.invalid> 1 +0000\ncommitter Release Fixture <release-fixture@example.invalid> 1 +0000\n\n${message}\n`)
    return git(['hash-object', '-t', 'commit', '-w', '--stdin'], bytes).toString().trim()
  }
  writeFileSync(join(scratch, 'ledger-root.json'), releaseLedgerRootManifest(enrollment))
  git(['add', '--', 'ledger-root.json'])
  const rootTree = git(['write-tree']).toString().trim()
  let originalRun
  if (betaRecovery) {
    originalRun = recovery.runs.find(run => run.head_branch === tag)
    assert.ok(originalRun)
    const putCommit = raw => git(['hash-object', '-t', 'commit', '-w', '--stdin'], raw).toString().trim()
    assert.equal(putCommit(recovery.root), enrollment.rootOid)
    mkdirSync(join(scratch, 'entries'))
    writeFileSync(join(scratch, 'entries/0000000000000001.json'), recovery.rest.commit.message.split('\n\n')[1] + '\n')
    git(['add', '--', 'entries/0000000000000001.json'])
    assert.equal(git(['write-tree']).toString().trim(), recovery.rest.commit.tree.sha)
    assert.equal(putCommit(recovery.entry), recovery.rest.sha)
    if (deletedDraft) {
      for (const { sha, commit } of deletedDraftHistory) {
        const row = JSON.parse(commit.message.split('\n\n')[1])
        const path = `entries/${String(row.sequence).padStart(16, '0')}.json`
        writeFileSync(join(scratch, path), JSON.stringify(row) + '\n')
        git(['add', '--', path])
        assert.equal(git(['write-tree']).toString().trim(), commit.tree.sha)
        const { payload, signature } = commit.verification
        const split = payload.indexOf('\n\n')
        assert.equal(putCommit(`${payload.slice(0, split)}\ngpgsig ${signature.replaceAll('\n', '\n ')}${payload.slice(split)}`), sha)
      }
    }
  } else {
    enrollment.rootOid = commit(rootTree, null, 'Enrolled isolated ledger fixture')
    enrollment.checkpointHeadOid = enrollment.rootOid
  }
  git(['update-ref', ref, retainedBeta1?.objects ? retainedPolicy.ledgerHead
    : deletedDraft ? deletedDraftHistory.at(-1).sha : betaRecovery ? recovery.rest.sha : enrollment.rootOid])
  // The actual fixture source/tag is distinct from the ledger's orphan root.
  const source = commit(rootTree, null, 'Isolated release source fixture')
  git(['update-ref', `refs/tags/${tag}`, source])
  git(['update-ref', 'HEAD', source])
  const scope = { repositoryId: enrollment.repositoryId, tag, source: originalRun?.head_sha ?? source,
    runId: deletedDraft ? '49495417975' : betaRecovery ? String(originalRun.id + 1) : '1', runAttempt: 1, producer: 'creator' }
  const releaseRuns = new Map([[tag, { tag, source: scope.source, runId: scope.runId }]])
  const releases = new Map()
  const runs = new Map()
  const token = betaRecovery ? `disposable-beta-test-${randomBytes(16).toString('hex')}` : 'disposable-local-test-token'
  const stableWriter = stableRetained ? commit(rootTree, source, 'Isolated Stable recovery writer') : null
  const argumentsFor = (overrides = {}, enrollmentOverrides = {}) => {
    const actualScope = { ...scope, ...overrides }
    const onMain = betaRecovery || stableRetained && actualScope.runId !== scope.runId
    const ref = onMain ? 'refs/heads/main' : `refs/tags/${scope.tag}`
    const workflow = { ref: `${enrollment.repository}/.github/workflows/release.yml@${ref}`,
      sha: betaRecovery ? source : onMain ? stableWriter : actualScope.source,
      job: retainedBeta1 ? RETAINED_BETA1_JOB : actualScope.producer === 'creator' ? 'create-release' : 'rename-assets' }
    runs.set(actualScope.runId, { id: Number(actualScope.runId), run_attempt: Math.max(actualScope.runAttempt, runs.get(actualScope.runId)?.run_attempt ?? 0),
      repository: { id: enrollment.repositoryId, full_name: enrollment.repository }, head_sha: workflow.sha,
      path: '.github/workflows/release.yml', head_branch: onMain ? 'main' : scope.tag,
      event: onMain ? 'workflow_dispatch' : 'push', status: 'in_progress',
      ...(retainedBeta1 ? {workflow_id:retainedPolicy.workflowId, head_repository:{id:enrollment.repositoryId}} : {}) })
    return { enrollment: { ...enrollment, ...enrollmentOverrides }, scope: actualScope,
      token, workflow }
  }
  const observed = { historyQueries:0, historyRows:0, ledgerHeads:[], assetReads:[], checksumReads:[], checksumsBeforePublish:[],
    stableReadDigests:[], restCommitReads:[], inventoryPages: [], ledgerAppends: [], releaseRequests: [], release: null, requestIds: [], writeAttempts: [], metadataReads: [], assets: new Map(), actions: new Map() }
  let viewOverride
  const observedHead = (api, after) => {
    const current = head()
    const oid = viewOverride?.(api, current, after) ?? current
    observed.ledgerHeads.push({api, oid, after})
    return oid
  }
  const metadataTrees = new Map(), metadataCommits = new Map()
  let metadataHead = deletedDraft ? betaMetadataHead : undefined
  const metadataCommit = (tree, parents, message) => {
    const sha = commit(tree, parents[0], message)
    const value = {sha, tree:{sha:tree}, parents:parents.map(sha => ({sha})), message}
    metadataCommits.set(sha, value)
    return value
  }
  if (retainedBeta1?.bytes) {
    const tree = git(['ls-tree', betaMetadataHead]).toString().trim().split('\n').map(line => {
      const [mode, type, sha, path] = line.split(/[ \t]/)
      return {mode, type, sha, path}
    })
    const baseTree = git(['rev-parse', `${betaMetadataHead}^{tree}`]).toString().trim()
    metadataTrees.set(baseTree, {sha:baseTree, tree, truncated:false})
    metadataCommits.set(betaMetadataHead, {sha:betaMetadataHead, tree:{sha:baseTree}})
    git(['update-ref', 'refs/heads/desktop-update-metadata', betaMetadataHead])
    const id = retainedPolicy.draftId
    observed.release = {id, tag_name:tag, name:`Fluux Messenger ${tag}`, body:retainedBeta1.notes, target_commitish:'main',
      draft:true, prerelease:true, published_at:null, created_at:retainedBeta1.createdAt, assets:[],
      upload_url:`https://uploads.github.com/repos/${repository}/releases/${id}/assets{?name,label}`}
    const canonicalNames = new Map(Object.keys(releaseProducers(tag, repository))
      .flatMap(producer => releaseAssets(producer, tag, repository).map(({name, finalName}) => [name, finalName])))
    for (const [name, {id}] of Object.entries(retainedPolicy.uploads)) {
      const bytes = retainedBeta1.bytes(name)
      observed.assets.set(id, bytes)
      observed.release.assets.push({id, name:Object.hasOwn(retainedPolicy.renames, id) ? canonicalNames.get(name) : name,
        size:bytes.length, state:'uploaded', digest:`sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        url:`https://api.github.com/repos/${repository}/releases/assets/${id}`})
    }
    releases.set(id, observed.release)
  }
  let mode = 'success'
  let received
  let requestReceived = new Promise(resolve => { received = resolve })
  const head = () => git(['rev-parse', '--verify', ref]).toString().trim()
  const freshRest = new Map(deletedDraft ? deletedDraftHistory.map(row => [row.sha, row]) : [])
  const oldDraftId = JSON.parse(deletedDraftHistory.at(-1).commit.message.split('\n\n')[1]).receipt.id
  const oldDraft = { id: oldDraftId, tag_name: tag, draft: true, prerelease: true, published_at: null, assets: [] }
  const node = oid => {
    const raw = git(['cat-file', 'commit', oid]).toString()
    const split = raw.indexOf('\n\n')
    const headers = raw.slice(0, split).split('\n')
    const parents = headers.filter(line => line.startsWith('parent ')).map(line => ({ oid: line.slice(7) }))
    const restoredOnlyByRest = betaRecovery && !retainedBeta1 && (!recoverySigning && oid === recovery.rest.sha || freshRest.has(oid))
    return { oid, tree: { oid: headers.find(line => line.startsWith('tree ')).slice(5) }, message: raw.slice(split + 2),
      parents: { totalCount: parents.length, nodes: parents },
      author: { user: restoredOnlyByRest || mode === 'nullable-author' ? null : { id: mode === 'wrong-author' ? webFlow : actorNodeId } },
      committer: { user: { id: mode === 'different-committer' ? 'MDQ6VXNlcjE=' :
        ['captured-web-flow', 'wrong-author', 'missing-signature', 'invalid-signature', 'unsupported-signature'].includes(mode) ? webFlow : actorNodeId } },
      signature: restoredOnlyByRest || mode === 'missing-signature' ? null : { isValid: mode !== 'invalid-signature', wasSignedByGitHub: mode !== 'unsupported-signature' } }
  }
  const appendEntry = async (path, text, message, parent, invalidSignature = false) => {
    git(['read-tree', parent])
    mkdirSync(dirname(join(scratch, path)), { recursive: true })
    writeFileSync(join(scratch, path), text)
    git(['add', '--', path])
    const expectedTree = git(['write-tree']).toString().trim()
    if (mode === 'unrecorded-tree-change' && JSON.parse(text).type === 'claim') {
      writeFileSync(join(scratch, 'ledger-root.json'), 'unrecorded root replacement\n')
      git(['add', '--', 'ledger-root.json'])
    }
    const tree = git(['write-tree']).toString().trim()
    let oid
    if (recoverySigning || invalidSignature) {
      const headers = `tree ${tree}\nparent ${parent}\nauthor Release Fixture <release-fixture@example.invalid> 1 +0000\ncommitter Release Fixture <release-fixture@example.invalid> 1 +0000`
      const payload = `${headers}\n\n${message}`
      // The copied historical signature gives Git a valid object encoding, not authority to sign this payload.
      const signature = invalidSignature ? recovery.rest.commit.verification.signature : await recoverySigning(payload)
      const armor = signature.split('\n').join('\n ')
      oid = git(['hash-object', '-t', 'commit', '-w', '--stdin'], `${headers}\ngpgsig ${armor}\n\n${message}`).toString().trim()
      freshRest.set(oid, { ...recovery.rest, sha: oid, parents: [{ sha: parent }], commit: {
        tree: { sha: tree }, message, verification: { verified: true, reason: 'valid', payload, signature },
      } })
    } else oid = commit(tree, parent, message)
    git(['update-ref', ref, oid, parent])
    return { oid, expectedTree }
  }
  const certificates = new URL('../../apps/fluux/src-tauri/nse-openpgp/tests/fixtures/', import.meta.url)
  const server = https.createServer({ key: readFileSync(new URL('server.key', certificates)), cert: readFileSync(new URL('server.pem', certificates)) }, (request, response) => {
    const handle = async () => {
      const chunks = []
      if (betaRecovery) assert.equal(request.headers.authorization, `Bearer ${token}`)
      for await (const chunk of request) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      const isMutation = request.method !== 'GET' && (request.url !== '/graphql' || JSON.parse(bytes.toString()).query.startsWith('mutation '))
      if (isMutation) observed.writeAttempts.push({ method: request.method, path: request.url, bodyDigest: createHash('sha256').update(bytes).digest('hex') })
      const requestId = randomBytes(16).toString('hex')
      observed.requestIds.push(requestId)
      response.setHeader('X-GitHub-Request-Id', requestId)
      const json = (value, status = 200) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)) }
      const prefix = `/repos/${enrollment.repository}`
      const apiPath = request.url.startsWith(`${prefix}/`) ? request.url.slice(prefix.length) : ''
      if (request.method === 'GET' && request.url === `/repos/${enrollment.repository}/branches/${enrollment.branch}`) {
        if (mode === 'missing-ledger') return json({ message: 'Not Found' }, 404)
        return json({ name: enrollment.branch, protected: true, commit: { sha: observedHead('rest') } })
      }
      if (request.method === 'GET' && request.url === `/repos/${enrollment.repository}/rules/branches/${enrollment.branch}`) {
        if (mode === 'protection-unreadable') return json({ message: 'Not Found' }, 404)
        if (mode === 'protection-drift') return json(rules.filter(rule => rule.type !== 'non_fast_forward'))
        if (mode === 'foreign-integrity-rules') return json(rules.map(rule => ({ ...rule, ruleset_source_type: 'Organization', ruleset_source: repository.split('/')[0] })))
        if (mode === 'split-integrity-rules') return json(rules.map((rule, index) => ({ ...rule, ruleset_id: rule.ruleset_id + index })))
        return json(rules)
      }
      if (request.method === 'GET' && request.url === `/repos/${repository}/branches/main`) {
        return json({name:'main', protected:mode !== 'unprotected-main',
          commit:{sha:deletedDraft && mode !== 'advanced-main' ? source : scope.source}})
      }
      if (request.method === 'GET' && request.url === `/repos/${repository}/rulesets/${tagRulesetId}?includes_parents=false`) {
        return json({id:tagRulesetId, source_type:'Repository', source:repository, target:'tag',
          enforcement:mode === 'inactive-tag-rules' ? 'disabled' : 'active',
          conditions:{ref_name:{include:['refs/tags/v*'],exclude:[]}},
          rules:[{type:'creation'},{type:'update'},{type:'deletion'}]})
      }
      const refTag = request.url.slice(`/repos/${enrollment.repository}/git/ref/tags/`.length)
      if (request.method === 'GET' && request.url.startsWith(`/repos/${enrollment.repository}/git/ref/tags/`) && releaseRuns.has(refTag)) {
        const taggedSource = betaRecovery ? releaseRuns.get(refTag).source : git(['rev-parse', `refs/tags/${refTag}`]).toString().trim()
        const object = deletedDraft && refTag === tag && mode !== 'moved-release-tag' ? { type: 'tag', sha: betaTagObject }
          : { type: 'commit', sha: mode === 'moved-release-tag' ? enrollment.rootOid : taggedSource }
        return json({ ref: `refs/tags/${refTag}`, object })
      }
      if (deletedDraft && request.method === 'GET' && request.url === `/repos/${repository}/git/tags/${betaTagObject}`) {
        return json({ tag, sha: betaTagObject, object: { type: 'commit', sha: scope.source } })
      }
      const runId = /^\/actions\/runs\/(\d+)$/.exec(apiPath)?.[1]
      if (request.method === 'GET' && runId) {
        const run = structuredClone(runId === String(originalRun?.id) ? originalRun : runs.get(runId))
        if (!run) return json({ message: 'Not Found' }, 404)
        if (mode === 'recovery-original-running' && run.id === originalRun.id) run.status = 'in_progress'
        if (mode === 'workflow-source-drift') run.head_sha = '0000000000000000000000000000000000000000'
        if (mode === 'workflow-path-drift') run.path = '.github/workflows/unrelated.yml'
        if (mode === 'workflow-attempt-drift') run.run_attempt++
        if (mode === 'replacement-push-event') run.event = 'push'
        return json(run)
      }
      if (betaRecovery && request.method === 'GET') {
        const target = new URL(request.url, 'https://api.github.com')
        const base = `/repos/${repository}`
        const page = Number(target.searchParams.get('page'))
        const pageSize = Number(target.searchParams.get('per_page'))
        const paginate = list => list.slice((page - 1) * pageSize, page * pageSize)
        if (target.pathname === `${base}/actions/workflows/release.yml/runs`) {
          const listed = structuredClone([...runs.values(), ...recovery.runs])
          if (mode === 'recovery-overlap') listed[20].status = 'queued'
          const captured = listed.find(run => run.id === originalRun.id)
          if (mode === 'recovery-listed-attempt-drift') captured.run_attempt++
          if (mode === 'recovery-listed-conclusion-drift') captured.conclusion = 'success'
          return json({ total_count: listed.length, workflow_runs: paginate(listed) })
        }
        if (target.pathname === `${base}/releases` && pageSize > 0) {
          observed.inventoryPages.push(page)
          const listed = [...releases.values(), ...recovery.releases]
          if (mode === 'replacement-confirm-full-terminal') listed.splice(pageSize)
          if (mode === 'recovery-unexpected-draft') listed[10] = { ...listed[10], draft: true }
          if (mode === 'replacement-hidden-old-id') listed[10] = { ...oldDraft, tag_name: 'v0.19.1' }
          if (mode === 'replacement-hidden-tag') listed[10] = { ...oldDraft, id: oldDraftId + 1, draft: false }
          if (mode === 'replacement-duplicate-inventory') listed[10] = listed[0]
          if (mode === 'replacement-inventory-unreadable' && page > 1) return json({}, 503)
          const last = Math.ceil(listed.length / pageSize)
          const link = (number, relation) => `<https://api.github.com/repositories/${enrollment.repositoryId}/releases?per_page=${pageSize}&page=${number}>; rel="${relation}"`
          const previous = page > 1 ? [link(page - 1, 'prev'), link(1, 'first')] : []
          const following = page < last ? [link(page + 1, 'next'), link(last, 'last')] : []
          const bound = [...previous, ...following].join(', ')
          if (bound) response.setHeader('Link', bound)
          if (page === 2 && mode === 'empty-advertised-page') return json([])
          if (page === 1 && mode === 'replacement-malformed-next') {
            response.setHeader('Link', link(2, 'next').replace('"next"', 'next'))
            return json(listed.slice(0, 1))
          }
          if (page === 1 && mode === 'replacement-short-with-next') return json(listed.slice(0, 1))
          if (page === 1 && mode === 'replacement-skipped-page') response.setHeader('Link', link(page + 2, 'next'))
          if (mode === 'replacement-early-termination') {
            if (page === 1) response.setHeader('Link', [link(2, 'next'), link(3, 'last')].join(', '))
            if (page === 2) response.setHeader('Link', previous.join(', '))
          }
          return json(paginate(listed))
        }
        if (deletedDraft && target.pathname === `${base}/releases/${oldDraftId}` && mode === 'replacement-visible-old') return json(oldDraft)
        if (deletedDraft && target.pathname === `${base}/releases/${oldDraftId}/assets` && mode === 'replacement-visible-assets') return json([{ id: 813817235 }])
        if (target.pathname.startsWith(`${base}/commits/`)) {
          const oid = target.pathname.split('/').at(-1)
          observed.restCommitReads.push(oid)
          const reply = structuredClone(oid === recovery.rest.sha ? recovery.rest : freshRest.get(oid))
          if (!reply) return json({ message: 'Not Found' }, 404)
          if (mode === 'recovery-rest-oid') reply.sha = enrollment.rootOid
          if (mode === 'recovery-rest-actor') reply.author.node_id = webFlow
          if (mode === 'recovery-rest-committer') reply.committer.id = reply.author.id
          if (mode === 'recovery-rest-tree') reply.commit.tree.sha = enrollment.rootOid
          if (mode === 'recovery-rest-parent') reply.parents[0].sha = recovery.rest.sha
          if (mode === 'recovery-rest-unsigned') reply.commit.verification.verified = false
          if (mode === 'recovery-rest-payload') reply.commit.verification.payload = reply.commit.verification.payload.replace('invocationId', 'invocationID')
          return json(reply)
        }
      }
      if (request.method === 'POST' && request.url === '/graphql') {
        const { query, variables } = JSON.parse(bytes.toString())
        if (query.startsWith('query ReleaseLedgerSnapshot')) {
          const oid = observedHead('graphql', variables.after)
          if (mode === 'stable-stall-graphql') {
            response.writeHead(200, {'Content-Type':'application/json'})
            response.write('{"private":"private-fixture-payload",')
            return
          }
          const historyOid = variables.head ?? oid
          const cursorPrefix = `${historyOid}:`
          if (variables.after && !variables.after.startsWith(cursorPrefix)) return json({errors:[{message:'Invalid history cursor'}]})
          const ids = variables.includeHistory ? git(['rev-list', '--first-parent', historyOid]).toString().trim().split('\n') : []
          const offset = variables.after ? Number(variables.after.slice(cursorPrefix.length)) : 0
          observed.historyQueries++
          const pageSize = Math.min(variables.count, retainedBeta1?.historyPageSize ?? variables.count)
          const slice = ids.slice(offset, offset + pageSize)
          observed.historyRows += slice.length
          const hasNextPage = ids.length > offset + slice.length
          const history = { nodes: slice.map(node), pageInfo: { hasNextPage, endCursor: `${cursorPrefix}${offset + slice.length}` } }
          return json({ data: { viewer: { id: mode === 'identity-drift' ? 'different-actor' : actorNodeId },
            repository: { databaseId: mode === 'repository-drift' ? enrollment.repositoryId + 1 : enrollment.repositoryId,
              ref: { target: { oid, history } }, object: { history } } } })
        }
        if (query.startsWith('mutation AppendReleaseLedger')) {
          const input = variables.input
          assert.equal(input.branch.repositoryNameWithOwner, enrollment.repository)
          assert.equal(input.branch.branchName, enrollment.branch)
          assert.equal(input.fileChanges.additions.length, 1)
          assert.equal(input.fileChanges.deletions, undefined)
          const addition = input.fileChanges.additions[0]
          assert.match(addition.path, /^entries\/[0-9]{16}\.json$/)
          if (input.expectedHeadOid !== head() || mode === 'cas-conflict') return json({ errors: [{ type: 'STALE_DATA', message: 'Expected head does not match' }] })
          const text = Buffer.from(addition.contents, 'base64')
          const record = JSON.parse(text)
          if (mode === 'lost-claim-before-commit' && record.type === 'claim'
              || mode === 'lost-reservation-before-commit' && record.type === 'reservation') { request.socket.destroy(); return }
          if (mode === 'receipt-failure' && record.type === 'receipt') return json({ message: 'Internal Server Error' }, 500)
          const { oid, expectedTree } = await appendEntry(addition.path, text, input.message.headline + '\n\n' + input.message.body,
            input.expectedHeadOid, mode === 'recovery-reused-signature' && record.type === 'claim')
          observed.ledgerAppends.push({ oid, record })
          if (mode === 'lost-claim-response' && record.type === 'claim' || mode === 'lost-receipt-response' && record.type === 'receipt') {
            request.socket.destroy()
            return
          }
          const result = { clientMutationId: input.clientMutationId, commit: node(oid) }
          if (mode === 'unrecorded-tree-change' && record.type === 'claim') result.commit.tree.oid = expectedTree
          if (mode === 'partial-append-response' && record.type === 'claim') return json({ data: { createCommitOnBranch: result }, errors: [{ type: 'INTERNAL', message: 'Incomplete response' }] })
          return json({ data: { createCommitOnBranch: result } })
        }
      }
      if (request.method === 'GET' && request.url === `${prefix}/git/ref/heads/desktop-update-metadata`) {
        if (mode === 'interrupt-after-publication' && observed.release?.draft === false) return json({}, 503)
        return metadataHead ? json({ref:'refs/heads/desktop-update-metadata', object:{type:'commit',
          sha:mode === 'replacement-metadata-drift' ? source : metadataHead}}) : json({},404)
      }
      const metadataFile = /^\/(state|beta)\.json\?ref=/.exec(request.url.slice(`${prefix}/contents`.length))
      if (request.method === 'GET' && request.url.startsWith(`${prefix}/contents/`) && metadataFile) {
        const sha = new URL(`https://api.github.com${request.url}`).searchParams.get('ref')
        const tree = metadataTrees.get(metadataCommits.get(sha)?.tree.sha)
        const entry = tree?.tree.find(entry => entry.path === `${metadataFile[1]}.json`)
        return entry ? json({content:git(['cat-file','blob',entry.sha]).toString('base64')}) : json({},404)
      }
      const blob = new RegExp(`^${prefix}/git/blobs/([a-f0-9]{40})$`).exec(request.url)
      if (request.method === 'GET' && blob) {
        return json({sha:blob[1], encoding:'base64', content:git(['cat-file','blob',blob[1]]).toString('base64')})
      }
      for (const [kind, values] of [['trees',metadataTrees],['commits',metadataCommits]]) {
        const endpoint = `${prefix}/git/${kind}`
        if (request.method === 'GET' && request.url.startsWith(endpoint + '/')) {
          const oid = request.url.slice(endpoint.length + 1)
          observed.metadataReads.push({kind, oid})
          const value = values.get(oid)
          if (value && kind === 'trees' && mode === 'metadata-tree-extra-entry') {
            return json({...value, tree:[...value.tree, {...value.tree[0], path:'stable.json'}]})
          }
          return value ? json(value) : json({},404)
        }
        if (request.method === 'POST' && request.url === endpoint) {
          const payload = JSON.parse(bytes.toString())
          if (kind === 'commits') return json(metadataCommit(payload.tree, payload.parents, payload.message),201)
          git(['read-tree',payload.base_tree])
          for (const entry of payload.tree) {
            assert.ok(['state.json','beta.json'].includes(entry.path))
            writeFileSync(join(scratch,entry.path),entry.content)
            git(['add','--',entry.path])
          }
          const sha = git(['write-tree']).toString().trim()
          const tree = git(['cat-file','-p',sha]).toString().trim().split('\n').map(line => {
            const [mode,type,oid,path] = line.split(/[ \t]/)
            return {mode,type,sha:oid,path}
          })
          // A provider can mislabel an acknowledgement even when its entry list is accurate.
          const returnedOid = wrongMetadataTreeReceipt ? rootTree : sha
          const value = {sha:returnedOid,tree,truncated:false}
          metadataTrees.set(returnedOid,value)
          return json(value,201)
        }
      }
      if (request.method === 'PATCH' && request.url === `${prefix}/git/refs/heads/desktop-update-metadata`) {
        const payload = JSON.parse(bytes.toString())
        assert.equal(payload.force,false)
        if (mode === 'competing-feed-advance') {
          metadataHead = metadataCommit(metadataCommits.get(metadataHead).tree.sha, [metadataHead], 'Competing feed advance').sha
          git(['update-ref','refs/heads/desktop-update-metadata',metadataHead])
        }
        if (metadataCommits.get(payload.sha)?.parents[0]?.sha !== metadataHead) return json({message:'Not a fast forward'},422)
        metadataHead = payload.sha
        git(['update-ref','refs/heads/desktop-update-metadata',metadataHead])
        return json({ref:'refs/heads/desktop-update-metadata',object:{type:'commit',sha:metadataHead}})
      }
      if (request.method === 'GET' && observed.actions.has(apiPath)) {
        const value = observed.actions.get(apiPath)
        if (Buffer.isBuffer(value)) {
          response.writeHead(200, { 'Content-Type': 'application/zip' })
          response.end(value)
          return
        }
        return json(value)
      }
      if (request.method === 'GET' && request.url.startsWith(`${prefix}/releases?`)) return json([...releases.values()])
      if (request.method === 'GET' && request.url === `${prefix}/releases/latest`) {
        if (deletedDraft) return json({ ...recovery.releases[mode === 'replacement-stable-drift' ? 1 : 0], prerelease: false })
        const latest = [...releases.values()].find(release => !release.draft && release.make_latest === 'true')
        if (latest) return json(latest)
        return latestStableTag && mode !== 'no-latest-stable' ? json({id:463729693,tag_name:latestStableTag,draft:false,prerelease:false}) : json({},404)
      }
      const releaseId = /^\/releases\/([0-9]+)(?:\/assets\?|$)/.exec(request.url.slice(prefix.length))?.[1]
      const targetRelease = releases.get(Number(releaseId))
      if (request.method === 'GET' && targetRelease && request.url === `${prefix}/releases/${releaseId}`) return json(targetRelease)
      const assetId = /^\/repos\/[^/]+\/[^/]+\/releases\/assets\/([0-9]+)$/.exec(request.url)?.[1]
      if (assetId && observed.assets.has(Number(assetId))) {
        const asset = [...releases.values()].flatMap(release => release.assets).find(item => item.id === Number(assetId))
        if (request.method === 'GET') {
          observed.assetReads.push(Number(assetId))
          const delivered = observed.assets.get(Number(assetId))
          if (retainedBeta1 && asset.name === 'SHA512SUMS') observed.checksumReads.push({id:Number(assetId), bytes:Buffer.from(delivered)})
          response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
          response.end(delivered)
          return
        }
        if (request.method === 'PATCH') {
          const payload = JSON.parse(bytes.toString())
          observed.releaseRequests.push({ method: request.method, path: request.url, body: payload })
          Object.assign(asset,payload)
          return json(asset)
        }
      }
      if (request.method === 'POST' && targetRelease && request.url.startsWith(`${prefix}/releases/${releaseId}/assets?`)) {
        const name = new URL(`https://uploads.github.com${request.url}`).searchParams.get('name')
        const asset = { id: 813817235 + observed.assets.size, name, size: bytes.length, state:'uploaded',
          digest:`sha256:${createHash('sha256').update(bytes).digest('hex')}`, url:`https://api.github.com/repos/${enrollment.repository}/releases/assets/${813817235 + observed.assets.size}` }
        if (mode === 'upload-provider-error') {
          observed.releaseRequests.push({method:request.method, path:request.url})
          return json({message:'Provider write outcome unavailable'},503)
        }
        const delivered = Buffer.from(bytes)
        if (mode === 'corrupt-upload-readback') delivered[0] ^= 1
        observed.assets.set(asset.id,delivered)
        targetRelease.assets.push(asset)
        observed.releaseRequests.push({ method: request.method, path: request.url, bodyDigest:createHash('sha256').update(bytes).digest('hex') })
        if (mode === 'lost-android-upload-response' && name.endsWith('_Android_arm64.apk')) { request.socket.destroy(); return }
        return json(asset,201)
      }
      if (request.method === 'POST' && request.url === `/repos/${enrollment.repository}/releases`) {
        const payload = JSON.parse(bytes.toString())
        observed.releaseRequests.push({ method: request.method, path: request.url, body: payload })
        // The release shape uses the observed public release ID; this is only an isolated provider namespace.
        const id = deletedDraft ? oldDraftId + 1 + releases.size : 463729693 + releases.size
        observed.release = { id, tag_name: payload.tag_name, draft: payload.draft, name: payload.name, target_commitish:'main',
          body: payload.body || '', prerelease: payload.prerelease, assets: [], published_at: null, created_at: '2026-12-02T00:00:00Z',
          upload_url: `https://uploads.github.com/repos/${enrollment.repository}/releases/${id}/assets{?name,label}` }
        releases.set(id,observed.release)
        received()
        if (mode === 'lost-release-response') { request.socket.destroy(); return }
        if (mode === 'hang') return
        if (mode === 'redirect') { response.writeHead(307, { Location: `https://api.github.com${request.url}` }); response.end(); return }
        if (mode === 'provider-error') return json({ message: 'Internal Server Error' }, 500)
        if (mode === 'invalid-response') { response.writeHead(201); response.end('{'); return }
        if (mode === 'missing-request-id') response.removeHeader('X-GitHub-Request-Id')
        return json(mode === 'replacement-response-published' ? { ...observed.release, published_at: observed.release.created_at }
          : mode === 'replacement-response-same-id' ? { ...observed.release, id: oldDraftId } : observed.release, 201)
      }
      if (request.method === 'PATCH' && targetRelease && request.url === `${prefix}/releases/${releaseId}`) {
        const payload = JSON.parse(bytes.toString())
        observed.releaseRequests.push({ method: request.method, path: request.url, body: payload })
        Object.assign(targetRelease,payload)
        if (payload.draft === false) {
          if (retainedBeta1) observed.checksumsBeforePublish = observed.checksumReads.slice()
          targetRelease.published_at = targetRelease.created_at
          if (mode === 'lost-publication-response') { request.socket.destroy(); return }
        }
        return json(targetRelease)
      }
      json({ message: 'Not Found' }, 404)
    }
    handle().catch(error => { observed.fixtureError = error; response.destroy() })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    assert.equal(observed.fixtureError, undefined)
  })
  const request = https.request.bind(https)
  t.mock.method(https, 'request', (target, options, callback) => {
    const original = new URL(target)
    assert.equal(original.protocol, 'https:')
    assert.ok(['api.github.com', 'uploads.github.com'].includes(original.hostname))
    const local = new URL(`https://nse.invalid:${server.address().port}${original.pathname}${original.search}`)
    return request(local, { ...options, ca: readFileSync(new URL('ca.pem', certificates)),
      lookup: (_hostname, options, done) => options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4) }, callback)
  })
  t.mock.method(globalThis, 'fetch', (target, options) => {
    if (!retainedBeta1?.bytes) return releaseFixtureFetch(target, options)
    const url = new URL(target)
    if (url.href === `https://github.com/${repository}/releases/latest/download/latest.json`) {
      const bytes = Buffer.from(retainedBeta1.stableFeed)
      if (mode === 'retained-stable-feed-drift' || mode === 'retained-late-stable-drift' && observed.stableReadDigests.length) bytes[0] ^= 1
      observed.stableReadDigests.push(createHash('sha256').update(bytes).digest('hex'))
      return new Response(bytes)
    }
    const metadata = new RegExp(`^/${repository}/desktop-update-metadata/(state|beta)\\.json$`).exec(url.pathname)
    if (url.origin === 'https://raw.githubusercontent.com' && metadata) {
      return new Response(git(['show', `${metadataHead}:${metadata[1]}.json`]))
    }
    return releaseFixtureFetch(target, options, 64 * 1024 * 1024)
  })
  return {
    enrollment, scope, observed, scratch, tagRulesetId, token,
    checkoutDeletedDraftSource() {
      assert.ok(deletedDraft)
      const raw = execFileSync('git', ['cat-file', 'commit', scope.source], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      assert.equal(git(['hash-object', '-t', 'commit', '-w', '--stdin'], raw).toString().trim(), scope.source)
      git(['update-ref', '--no-deref', 'HEAD', scope.source])
      writeFileSync(join(scratch, 'RELEASE_NOTES.md'), execFileSync('git', ['show', `${scope.source}:RELEASE_NOTES.md`], { env }))
    },
    showOriginalDraft() { releases.set(oldDraftId, structuredClone(oldDraft)) },
    removeRelease(id) { assert.ok(releases.delete(id)) },
    argumentsFor,
    async seedEntry(text, sequence) {
      const { oid } = await appendEntry(`entries/${String(sequence).padStart(16, '0')}.json`, text + '\n', `release-ledger/v1\n\n${text}`, head())
      return oid
    },
    selectTag(tag) {
      if (!releaseRuns.has(tag)) {
        const nextSource = commit(git(['rev-parse',`${source}^{tree}`]).toString().trim(), source, `Isolated source for ${tag}`)
        git(['update-ref', `refs/tags/${tag}`, nextSource])
        releaseRuns.set(tag,{tag,source:nextSource,runId:String(releaseRuns.size + 1)})
      }
      Object.assign(scope,releaseRuns.get(tag))
      observed.release = [...releases.values()].find(release => release.tag_name === tag) ?? null
    },
    initializeMetadata(state = {paused:false,beta:null,packages:{}}, feed = {version:'0.0.0',platforms:{}}, parent) {
      git(['read-tree','--empty'])
      for (const [path,value] of [['state.json',state],['beta.json',feed]]) {
        writeFileSync(join(scratch,path),JSON.stringify(value) + '\n')
        git(['add','--',path])
      }
      const sha = git(['write-tree']).toString().trim()
      const tree = git(['cat-file','-p',sha]).toString().trim().split('\n').map(line => {
        const [mode,type,oid,path] = line.split(/[ \t]/)
        return {mode,type,sha:oid,path}
      })
      metadataTrees.set(sha,{sha,tree,truncated:false})
      metadataHead = metadataCommit(sha,parent ? [parent] : [], 'Set isolated metadata fixture').sha
      git(['update-ref','refs/heads/desktop-update-metadata',metadataHead])
      return metadataHead
    },
    get metadataHead() { return metadataHead },
    journal(overrides = {}, enrollmentOverrides = {}) { return new ProtectedReleaseLedger(argumentsFor(overrides, enrollmentOverrides)) },
    mode(value) {
      mode = value
      observed.stableReadDigests.length = 0
      requestReceived = new Promise(resolve => { received = resolve })
    },
    ledgerViews(override) { viewOverride = override; observed.ledgerHeads.length = 0 },
    get requestReceived() { return requestReceived },
    head,
    async invoke(body, overrides = {}, { inspect = false, readOwned = false, creatorEnv, publisherEnv, withTagRules = false } = {}) {
      const config = join(scratch, `invocation-${randomBytes(8).toString('hex')}.json`)
      writeFileSync(config, JSON.stringify({ ...argumentsFor(overrides), port: server.address().port, body: body.toString('base64'), inspect, readOwned, releaseCommand:!!(creatorEnv || publisherEnv), tagRulesetId:withTagRules ? tagRulesetId : null }), { flag: 'wx' })
      const invocation = new URL('./release-ledger-invocation.mjs', import.meta.url)
      const command = creatorEnv ? '../create-release-draft.mjs' : publisherEnv ? '../rename-release-assets.js' : undefined
      // --import takes a module specifier, not a path: Node rejects a Windows drive path there as an unknown URL scheme.
      const args = command ? ['--import', invocation.href, fileURLToPath(new URL(command, import.meta.url)), publisherEnv?.RELEASE_TAG ?? config] : [fileURLToPath(invocation), config]
      const child = spawn(process.execPath, args, {
        ...(publisherEnv && {cwd:scratch}),
        env: { PATH: process.env.PATH, HOME:process.env.HOME, TMPDIR:process.env.TMPDIR,
          TMP:process.env.TMP, TEMP:process.env.TEMP, GIT_CONFIG_GLOBAL:'/dev/null',
          GIT_CONFIG_NOSYSTEM:'1', GIT_TERMINAL_PROMPT:'0', ...creatorEnv, ...publisherEnv, RELEASE_LEDGER_FIXTURE: '1', RELEASE_LEDGER_FIXTURE_CONFIG:config }, stdio: ['ignore', 'pipe', 'pipe'],
      })
      const chunks = [], errors = []
      let size = 0
      let launchError
      child.once('error', error => { launchError = error })
      for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => {
        size += bytes.length
        if (size > 64 * 1024) child.kill('SIGKILL')
        else (stream === child.stdout ? chunks : errors).push(bytes)
      })
      const timer = setTimeout(() => { childrenCleared = false; child.kill('SIGKILL') }, 15_000)
      const [code, signal] = await new Promise(resolve => child.once('close', (...result) => resolve(result)))
      clearTimeout(timer)
      assert.equal(launchError, undefined)
      if (signal || launchError) childrenCleared = false
      assert.equal(signal, null)
      assert.ok(size <= 64 * 1024)
      if (command) return {exitCode:code,stdout:Buffer.concat(chunks).toString(),stderr:Buffer.concat(errors).toString()}
      return { exitCode: code, result: JSON.parse(Buffer.concat(chunks).toString()) }
    },
    rewriteRoot() { git(['update-ref', ref, enrollment.rootOid]) },
    rewriteRecord() {
      const current = node(head())
      git(['read-tree', head()])
      writeFileSync(join(scratch, 'ledger-root.json'), 'rewritten root\n')
      git(['add', '--', 'ledger-root.json'])
      const oid = commit(git(['write-tree']).toString().trim(), current.parents.nodes[0].oid, current.message.trimEnd())
      git(['update-ref', ref, oid])
    },
  }
}
