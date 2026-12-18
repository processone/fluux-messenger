import https from 'node:https'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { releaseAssets, releaseIdentity, releaseProducers, workflowRepository } from './update-channel-contract.mjs'
import retainedBeta1 from './retained-beta1-policy.json' with { type: 'json' }

const METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])
const KINDS = new Set(['release', 'asset', 'asset-delete', 'blob', 'tree', 'commit', 'ref'])
const MAX_RESPONSE_BYTES = 1024 * 1024
const sendGrants = new WeakMap()
const ledgerInvocations = new WeakMap()
const issuedClaims = new Set()

export class ReleaseWriteError extends Error {
  constructor(code) {
    super(code)
    this.name = 'ReleaseWriteError'
    this.code = code
  }
}

function grantAfterCommittedClaim(intent, acknowledgement) {
  if (acknowledgement?.committed !== true || acknowledgement.kind !== 'createCommitOnBranch'
      || acknowledgement.intentDigest !== intent.digest
      || !/^[a-f0-9]{40}$/.test(acknowledgement.commitOid)
      || !/^[a-f0-9]{40}$/.test(acknowledgement.expectedHeadOid)
      || acknowledgement.commitOid === acknowledgement.expectedHeadOid) {
    throw new ReleaseWriteError('committed-claim-required')
  }
  const identity = `${acknowledgement.commitOid}:${intent.digest}`
  if (issuedClaims.has(identity)) throw new ReleaseWriteError('claim-grant-already-issued')
  issuedClaims.add(identity)
  // Only the verified conditional-append path below issues this opaque, non-serializable capability.
  const grant = Object.freeze({})
  sendGrants.set(grant, { intentDigest: intent.digest, used: false })
  return grant
}

function consumeSendGrant(grant, intent, journal) {
  const entry = sendGrants.get(grant)
  if (!entry || entry.used || entry.issuer !== journal) throw new ReleaseWriteError('exact-one-use-send-grant-required')
  entry.used = true
  if (entry.intentDigest !== intent.digest) throw new ReleaseWriteError('exact-one-use-send-grant-required')
}

function destination(repository, value) {
  if (typeof repository !== 'string' || typeof value !== 'string'
      || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
      || repository.split('/').some(part => part === '.' || part === '..')) {
    throw new ReleaseWriteError('invalid-repository')
  }
  let url
  try { url = new URL(value) } catch { throw new ReleaseWriteError('invalid-destination') }
  const prefix = `/repos/${repository}/`
  if (url.protocol !== 'https:' || !['api.github.com', 'uploads.github.com'].includes(url.host)
      || url.username || url.password || url.hash
      || !url.pathname.startsWith(prefix)
      || /%(?:2f|5c|2e)/i.test(url.pathname)) {
    throw new ReleaseWriteError('repository-destination-mismatch')
  }
  if (url.host === 'uploads.github.com') {
    if (!/^releases\/[1-9][0-9]*\/assets$/.test(url.pathname.slice(prefix.length))
        || [...url.searchParams.keys()].some(key => key !== 'name')
        || url.searchParams.getAll('name').length !== 1 || !url.searchParams.get('name')) {
      throw new ReleaseWriteError('invalid-asset-destination')
    }
  } else if (url.search) {
    throw new ReleaseWriteError('unexpected-write-query')
  }
  return url
}

export function releaseWriteIntent({ repository, url, method, body, contentType = 'application/json', publication, replaces, slim, inventory }) {
  if (!METHODS.has(method) || !Buffer.isBuffer(body)
      || !['application/json', 'application/octet-stream'].includes(contentType)) {
    throw new ReleaseWriteError('invalid-write-intent')
  }
  const target = destination(repository, url)
  const route = target.pathname.slice(`/repos/${repository}/`.length)
  const permitted = target.host === 'uploads.github.com'
    ? method === 'POST' && contentType === 'application/octet-stream'
    : contentType === 'application/json' && (
      method === 'POST' && /^(?:releases|git\/(?:blobs|trees|commits|refs))$/.test(route)
      || method === 'PATCH' && /^(?:releases\/[1-9][0-9]*|releases\/assets\/[1-9][0-9]*|git\/refs\/heads\/desktop-update-metadata)$/.test(route)
      || method === 'DELETE' && /^releases\/assets\/[1-9][0-9]*$/.test(route)
    )
  if (!permitted) throw new ReleaseWriteError('release-write-route-not-permitted')
  if (target.host === 'api.github.com' && method !== 'DELETE') {
    let payload
    try { payload = JSON.parse(body.toString('utf8')) } catch {
      throw new ReleaseWriteError('invalid-write-json')
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ReleaseWriteError('invalid-write-json')
    }
    if (method === 'POST' && route === 'releases' && (payload.draft !== true || payload.make_latest !== 'false')) {
      throw new ReleaseWriteError('draft-creation-required')
    }
    if (route === 'git/refs' && payload.ref !== 'refs/heads/desktop-update-metadata'
        || route === 'git/refs/heads/desktop-update-metadata' && payload.force !== false) {
      throw new ReleaseWriteError('metadata-ref-guard-required')
    }
  }
  const intent = {
    repository, host: target.host, path: `${target.pathname}${target.search}`, method, contentType,
    bytes: body.length, bodySha256: createHash('sha256').update(body).digest('hex'),
  }
  if (publication !== undefined) {
    if (operation(intent).key !== 'release:publish') ledgerFailure('publication-disposition-invalid')
    validatePublication(publication)
    intent.publication = structuredClone(publication)
  }
  if (replaces !== undefined) {
    intent.replaces = replaces
    operation(intent)
  }
  if (slim !== undefined) intent.slim = slim
  if (inventory !== undefined) intent.inventory = inventory
  validateSlimFields(intent)
  return { ...intent, digest: digestJSON(intent) }
}

function responseIdentity(value) {
  if (!value || !KINDS.has(value.kind)) throw new ReleaseWriteError('unverified-write-response')
  if (['release', 'asset', 'asset-delete'].includes(value.kind)) {
    if (!Number.isSafeInteger(value.id) || value.id <= 0) throw new ReleaseWriteError('unverified-write-response')
    return { kind: value.kind, id: value.id }
  }
  if (!/^[a-f0-9]{40}$/.test(value.sha)) throw new ReleaseWriteError('unverified-write-response')
  return { kind: value.kind, sha: value.sha }
}

function transmit({ url, method, token, body, contentType, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    let request
    let requestId, status
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(Object.assign(new ReleaseWriteError(error), {requestId, status}))
      else resolve(value)
    }
    try {
      // A fresh agent avoids sharing a socket; this layer never reissues or follows a redirect.
      request = https.request(url, {
        method, agent: false,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'fluux-messenger-release',
          'Content-Type': contentType,
          'Content-Length': body.length,
        },
      }, response => {
        status = response.statusCode
        const id = response.headers['x-github-request-id']
        if (typeof id === 'string' && /^[A-Za-z0-9:-]{1,200}$/.test(id)) requestId = id
        let size = 0
        const chunks = []
        response.on('data', chunk => {
          size += chunk.length
          if (size > MAX_RESPONSE_BYTES) {
            finish('write-response-too-large')
            response.destroy()
            request.destroy()
          } else chunks.push(chunk)
        })
        response.once('error', () => finish('write-response-interrupted'))
        response.once('aborted', () => finish('write-response-interrupted'))
        response.once('end', () => {
          if (!response.complete) return finish('write-response-interrupted')
          finish(null, {
            status: response.statusCode,
            requestId,
            link: response.headers.link,
            bytes: Buffer.concat(chunks),
          })
        })
      })
      request.once('error', () => finish('write-transport-unknown'))
      // Socket inactivity alone does not bound DNS, TLS or a trickling response.
      timer = setTimeout(() => {
        finish('write-deadline-unknown')
        request.destroy()
      }, timeoutMs)
      request.end(body)
    } catch {
      finish('write-transport-unknown')
      request?.destroy()
    }
  })
}

export async function sendReleaseWrite({
  repository, url, method, body, token, journal, verifyResponse, publication, replaces, slim, inventory, preparatory = false,
  contentType = 'application/json', timeoutMs = 60_000,
}) {
  if (!Buffer.isBuffer(body) || typeof token !== 'string' || !token || /[\r\n]/.test(token)
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000
      || typeof verifyResponse !== 'function'
      || !['claim', 'complete', 'hold'].every(key => typeof journal?.[key] === 'function')) {
    throw new ReleaseWriteError('write-configuration-required')
  }
  const bytes = Buffer.from(body)
  const intent = releaseWriteIntent({ repository, url, method, body: bytes, contentType, publication, replaces, slim, inventory })
  const invocation = ledgerInvocations.get(journal)
  if (!invocation || invocation.repository !== repository || invocation.credentialSha256 !== createHash('sha256').update(token).digest('hex')) {
    throw new ReleaseWriteError('ledger-invocation-token-required')
  }
  const claim = preparatory ? undefined : await journal.claim(intent, bytes)
  if (preparatory) await journal.authorizePreparation(intent, bytes)
  let response
  try {
    if (!preparatory) consumeSendGrant(claim, intent, journal)
    response = await transmit({ url, method, token, body: bytes, contentType, timeoutMs })
    if (!Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
      throw new ReleaseWriteError('write-provider-response-held')
    }
    if (typeof response.requestId !== 'string' || !/^[A-Za-z0-9:-]{1,200}$/.test(response.requestId)) {
      throw new ReleaseWriteError('write-receipt-missing-request-id')
    }
    let value = null
    if (response.bytes.length) {
      try { value = JSON.parse(response.bytes.toString('utf8')) } catch {
        throw new ReleaseWriteError('write-response-not-json')
      }
    }
    const identity = responseIdentity(await verifyResponse({ status: response.status, body: value }))
    const receipt = { intentDigest: intent.digest, status: response.status, requestId: response.requestId, ...identity }
    if (!preparatory) await journal.complete(claim, receipt)
    else journal.completePreparation(intent, bytes, identity)
    return { receipt, body: value }
  } catch (error) {
    const code = error instanceof ReleaseWriteError ? error.code : 'write-receipt-unknown'
    try { await journal.hold(claim, code) } catch {
      throw new ReleaseWriteError('write-hold-persistence-unknown')
    }
    throw Object.assign(new ReleaseWriteError(code), {requestId:response?.requestId ?? error.requestId,
      status:response?.status ?? error.status})
  }
}

const OID = /^[a-f0-9]{40}$/
const DIGEST = /^[a-f0-9]{64}$/
const LEDGER_BRANCH = 'desktop-release-ledger'
const ENTRY_PREFIX = 'release-ledger/v1\n\n'
const MAX_LEDGER_RECORDS = 10_000
const MAX_RECORD_BYTES = 8192
const REQUIRED_INTEGRITY_RULES = ['deletion', 'non_fast_forward', 'required_linear_history']
const GITHUB_WEB_FLOW_COMMITTER_ID = 'MDQ6VXNlcjE5ODY0NDQ3'
const GITHUB_WEB_FLOW_SIGNER = '968479A1AFF927E37D1A566BB5690EEEBB952194'
const GITHUB_WEB_FLOW_KEYRING = fileURLToPath(new URL('./release-ledger-web-flow.gpg', import.meta.url))
// The failed creator committed this reservation before it could acquire a distinct send claim.
const BETA_RECOVERY = {
  repository: 'processone/fluux-messenger', repositoryId: 1142496791, actor: 'MDM6Qm90NDE4OTgyODI=',
  root: '48b651cdf6ec5d712a85b8adacb28c1852f93038', oid: 'b38e3537d7e8fc622e7cc0f516130d547c44fadd',
  key: '9c2f46d4cc004885c4e69f09de1c665c01b37e81e584f2aa0c8ec8cec3ab5224',
  digest: '0a64273cf2dd4cf920199145c8e40be890e747972e9b1d27aa9af24d6c027c84',
  run: '49384855705', attempt: 1, tag: 'v0.19.1-beta.1', source: '69131711cb1caa58ab98c96c1607f4fce625b73b',
}
// The maintainer confirmed deletion after readback of an empty, unpublished draft. This is not a general 404 recovery.
export const DELETED_BETA_DRAFT = Object.freeze({
  repository: BETA_RECOVERY.repository, tag: BETA_RECOVERY.tag, source: BETA_RECOVERY.source,
  id: 482345344, receiptOid: '69162bbd04ef60e88ca1299ac5b22b12cabba5e9',
  tagObject: '158511d6827550418cbec59da9f662c0b19311af', metadataHead: '7cade9980b61ca3c830a59955dbdd4ce797b3dfc',
  stableId: 463729693, stableTag: 'v0.19.0',
})
export const RETAINED_BETA1_JOB = 'recover-beta1-publisher'
const LEDGER_HEAD_BACKOFF_MS = [500, 1500, 3000]
const STABLE_HEAD_DEADLINE_MS = 15_000
// Stable creates a journal per producer, but all of them share the same verified append lineage.
const stableAcknowledgements = new WeakMap()

export function assertRetainedBeta1Write(scope, intent, body) {
  const pin = DELETED_BETA_DRAFT
  const op = operation(intent)
  const route = `/repos/${pin.repository}/releases/${retainedBeta1.draftId}`
  if (intent.host === 'uploads.github.com') {
    const parsed = new URL(`https://${intent.host}${intent.path}`)
    const name = parsed.searchParams.get('name')
    if (parsed.pathname === `${route}/assets` && scope.producer === 'publisher' && name === 'SHA512SUMS') return
  } else if (scope.producer === 'publisher') {
    if (op.key.startsWith('asset:rename:') && Object.values(retainedBeta1.uploads).some(({id}) =>
      op.key === `asset:rename:${id}` && !Object.hasOwn(retainedBeta1.renames, id))) return
    if (['metadata:commit', 'metadata:advance-ref'].includes(op.key)) return
    if (op.key === 'metadata:tree') {
      const payload = JSON.parse(body.toString('utf8'))
      exactKeys(payload, ['base_tree', 'tree'])
      if (payload.base_tree === retainedBeta1.metadataBaseTree) return
    }
    if (op.key === 'release:publish' && intent.path === route && intent.publication?.mode === 'advance'
        && intent.publication.parent === pin.metadataHead && intent.publication.bridgeVersion === null) {
      const payload = JSON.parse(body.toString('utf8'))
      exactKeys(payload, ['draft', 'prerelease', 'make_latest', 'body'])
      if (payload.draft === false && payload.prerelease === true && payload.make_latest === 'false'
          && typeof payload.body === 'string') return
    }
  }
  ledgerFailure('ledger-retained-beta1-write-forbidden')
}

export async function assertRetainedBeta1StableFeed() {
  const url = `https://github.com/${DELETED_BETA_DRAFT.repository}/releases/latest/download/latest.json`
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok || createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex') !== retainedBeta1.feeds.stable) {
    ledgerFailure('ledger-retained-beta1-stable-feed-drift')
  }
}

const verifiedStates = new Map()
const SNAPSHOT_QUERY = `query ReleaseLedgerSnapshot($owner:String!,$name:String!,$ref:String!,$head:GitObjectID!,$after:String,$count:Int!,$includeHistory:Boolean!) {
  viewer { id }
  repository(owner:$owner,name:$name) {
    databaseId
    ref(qualifiedName:$ref) { target { oid } }
    object(oid:$head) @include(if:$includeHistory) { ... on Commit { history(first:$count,after:$after) {
      pageInfo { hasNextPage endCursor }
      nodes { oid message tree { oid } parents(first:2) { totalCount nodes { oid } }
        author { user { id } } committer { user { id } } signature { isValid wasSignedByGitHub } }
    } } }
  }
}`
const APPEND_MUTATION = `mutation AppendReleaseLedger($input:CreateCommitOnBranchInput!) {
  createCommitOnBranch(input:$input) { clientMutationId commit { oid message tree { oid } parents(first:2) { totalCount nodes { oid } } } }
}`

function canonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`
}
function digestJSON(value) {
  return createHash('sha256').update(canonicalJSON(value)).digest('hex')
}
function ledgerFailure(code) { throw new ReleaseWriteError(code) }
function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) ledgerFailure('ledger-record-shape')
}
function gitObject(type, bytes) {
  return createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex')
}
function verifiedRestMessage(row, commit, actor, remaining) {
  const invalid = () => ledgerFailure('ledger-entry-authority-invalid')
  const info = commit?.commit?.verification
  if (commit?.sha !== row.oid || commit.author?.node_id !== actor || commit.author.id !== 41898282
      || !(commit.committer?.node_id === actor && commit.committer.id === 41898282
        || commit.committer?.node_id === GITHUB_WEB_FLOW_COMMITTER_ID && commit.committer.id === 19864447)
      || info?.verified !== true || info.reason !== 'valid'
      || typeof info.payload !== 'string' || typeof info.signature !== 'string') invalid()
  const split = info.payload.indexOf('\n\n')
  if (split < 0) invalid()
  const headers = info.payload.slice(0, split)
  const [tree, parent, author, committer, extra] = headers.split('\n')
  const parentOid = row.parents.nodes[0]?.oid
  const message = info.payload.slice(split + 2)
  if (!parentOid || tree !== `tree ${row.tree.oid}` || parent !== `parent ${parentOid}`
      || !author?.startsWith('author ') || !committer?.startsWith('committer ') || extra !== undefined
      || commit.commit.tree?.sha !== row.tree.oid || commit.parents?.length !== 1 || commit.parents[0]?.sha !== parentOid
      || commit.commit.message !== message || !message.startsWith(ENTRY_PREFIX)) invalid()
  // GitHub folds the armor's final newline into a space-prefixed blank header line.
  const signatureHeader = info.signature.replaceAll('\n', '\n ')
  if (gitObject('commit', Buffer.from(`${headers}\ngpgsig ${signatureHeader}\n\n${message}`)) !== row.oid) invalid()
  const home = mkdtempSync(join(tmpdir(), 'release-ledger-verify-'))
  try {
    const signature = join(home, 'signature')
    const payload = join(home, 'payload')
    writeFileSync(signature, info.signature)
    writeFileSync(payload, info.payload)
    const status = execFileSync('gpgv', ['--homedir', home, '--keyring', GITHUB_WEB_FLOW_KEYRING,
      '--status-fd', '1', '--', signature, payload], { env: { PATH: process.env.PATH },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: Math.min(5000, remaining?.() ?? 5000), ...(remaining && {killSignal:'SIGKILL'}) })
    const signers = [...status.matchAll(/^\[GNUPG:\] VALIDSIG ([A-F0-9]+) /gm)]
    if (signers.length !== 1 || signers[0][1] !== GITHUB_WEB_FLOW_SIGNER) invalid()
  } catch {
    remaining?.()
    invalid()
  } finally { rmSync(home, { recursive: true, force: true }) }
  return message
}

export function gitTree(entries) {
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.name + (a.mode === '40000' ? '/' : '')), Buffer.from(b.name + (b.mode === '40000' ? '/' : ''))))
  return gitObject('tree', Buffer.concat(sorted.map(entry => Buffer.concat([
    Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.oid, 'hex'),
  ]))))
}
function ledgerTree(rootBlob, files) {
  const entries = [{ mode: '100644', name: 'ledger-root.json', oid: rootBlob }]
  if (files.length) entries.push({ mode: '40000', name: 'entries', oid: gitTree(files) })
  return gitTree(entries)
}

export function releaseLedgerRootManifest(enrollment) {
  if (!enrollment || typeof enrollment !== 'object' || typeof enrollment.repository !== 'string'
      || workflowRepository(enrollment.repository) !== enrollment.repository
      || !Number.isSafeInteger(enrollment.repositoryId) || enrollment.repositoryId < 1
      || enrollment.branch !== LEDGER_BRANCH
      || typeof enrollment.nonce !== 'string' || !DIGEST.test(enrollment.nonce) || typeof enrollment.actorNodeId !== 'string'
      || !/^[A-Za-z0-9+/_=-]{1,200}$/.test(enrollment.actorNodeId)
      || !Number.isSafeInteger(enrollment.capacity) || enrollment.capacity < 3 || enrollment.capacity > MAX_LEDGER_RECORDS) ledgerFailure('ledger-enrollment-required')
  return canonicalJSON({ schema: 2, repository: enrollment.repository, repositoryId: enrollment.repositoryId,
    branch: LEDGER_BRANCH, capacity: enrollment.capacity, actorNodeId: enrollment.actorNodeId,
    nonce: enrollment.nonce }) + '\n'
}

function validateScope(scope, enrollment) {
  exactKeys(scope, ['repositoryId', 'tag', 'source', 'runId', 'runAttempt', 'producer'])
  releaseIdentity(scope.tag)
  if (scope.repositoryId !== enrollment.repositoryId || !OID.test(scope.source)
      || typeof scope.runId !== 'string' || !/^[1-9][0-9]{0,29}$/.test(scope.runId)
      || !Number.isSafeInteger(scope.runAttempt) || scope.runAttempt < 1
      || typeof scope.producer !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(scope.producer)) ledgerFailure('ledger-scope-invalid')
}
function validateSlimFields(intent) {
  if (intent.slim !== undefined && (intent.slim !== true || operation(intent).key !== 'release:create')
      || intent.inventory !== undefined && (typeof intent.inventory !== 'string' || !DIGEST.test(intent.inventory)
        || operation(intent).key !== 'release:publish')) ledgerFailure('ledger-slim-intent-invalid')
}
function validateIntent(intent, enrollment) {
  exactKeys(intent, ['repository', 'host', 'path', 'method', 'contentType', 'bytes', 'bodySha256', 'digest',
    ...(intent.publication === undefined ? [] : ['publication']), ...(intent.replaces === undefined ? [] : ['replaces']),
    ...(intent.slim === undefined ? [] : ['slim']), ...(intent.inventory === undefined ? [] : ['inventory'])])
  validateSlimFields(intent)
  if (intent.publication !== undefined) {
    if (operation(intent).key !== 'release:publish') ledgerFailure('publication-disposition-invalid')
    validatePublication(intent.publication)
  }
  const { digest, ...fields } = intent
  if (intent.repository !== enrollment.repository || !DIGEST.test(digest) || digestJSON(fields) !== digest
      || !DIGEST.test(intent.bodySha256) || !Number.isSafeInteger(intent.bytes) || intent.bytes < 0
      || intent.bytes > 2_147_483_648 || !METHODS.has(intent.method)
      || typeof intent.path !== 'string' || intent.path.length > 2048
      || !['application/json', 'application/octet-stream'].includes(intent.contentType)) ledgerFailure('ledger-intent-invalid')
  destination(intent.repository, `https://${intent.host}${intent.path}`)
  operation(intent)
}
function operation(intent) {
  const url = new URL(`https://${intent.host}${intent.path}`)
  const route = url.pathname.slice(`/repos/${intent.repository}/`.length)
  if (intent.replaces !== undefined) {
    if (intent.host !== 'api.github.com' || intent.repository !== DELETED_BETA_DRAFT.repository
        || route !== 'releases' || intent.method !== 'POST' || intent.replaces !== DELETED_BETA_DRAFT.receiptOid) {
      ledgerFailure('ledger-draft-replacement-invalid')
    }
    return { key: 'release:replace-deleted-draft', kind: 'release' }
  }
  if (intent.host === 'uploads.github.com' && intent.method === 'POST') return { key: `asset:upload:${url.searchParams.get('name')}`, kind: 'asset' }
  if (route === 'releases' && intent.method === 'POST') return { key: 'release:create', kind: 'release' }
  if (/^releases\/[1-9][0-9]*$/.test(route) && intent.method === 'PATCH') return { key: 'release:publish', kind: 'release' }
  if (/^releases\/assets\/[1-9][0-9]*$/.test(route) && ['PATCH', 'DELETE'].includes(intent.method)) {
    return { key: `asset:${intent.method === 'PATCH' ? 'rename' : 'delete'}:${route.split('/').at(-1)}`, kind: intent.method === 'PATCH' ? 'asset' : 'asset-delete' }
  }
  for (const [path, key, kind, method] of [
    ['git/blobs', 'metadata:blob', 'blob', 'POST'], ['git/trees', 'metadata:tree', 'tree', 'POST'],
    ['git/commits', 'metadata:commit', 'commit', 'POST'], ['git/refs', 'metadata:create-ref', 'ref', 'POST'],
    ['git/refs/heads/desktop-update-metadata', 'metadata:advance-ref', 'ref', 'PATCH'],
  ]) if (route === path && intent.method === method) return { key: kind === 'blob' ? `${key}:${intent.bodySha256}` : key, kind }
  ledgerFailure('ledger-operation-not-permitted')
}
export function effectiveDraftClaim(records) {
  return records.find(({record}) => operation(record.request).key === 'release:replace-deleted-draft')
    ?? records.find(({record}) => operation(record.request).key === 'release:create')
}
function operationKey(scope, intent) {
  // Runs, attempts, source changes and producer names cannot make an unresolved effect a new operation.
  return digestJSON({ repositoryId: scope.repositoryId, tag: scope.tag, operation: operation(intent).key })
}
function validatePublication(value) {
  if (value?.mode === 'none') return exactKeys(value, ['mode'])
  exactKeys(value, ['mode', 'parent', 'bridgeVersion', 'stateDigest', 'betaDigest'])
  if (value.mode !== 'advance' || !OID.test(value.parent) || !DIGEST.test(value.stateDigest) || !DIGEST.test(value.betaDigest)
      || value.bridgeVersion !== null && typeof value.bridgeVersion !== 'string') ledgerFailure('publication-disposition-invalid')
  if (value.bridgeVersion !== null) releaseIdentity(`v${value.bridgeVersion}`)
}
function validateReceipt(receipt, claim) {
  const identity = responseIdentity(receipt)
  const fields = ['intentDigest', 'status', 'requestId', 'kind', identity.id ? 'id' : 'sha']
  exactKeys(receipt, fields)
  if (receipt.intentDigest !== claim.request.digest || receipt.kind !== operation(claim.request).kind
      || receipt.status !== (claim.request.method === 'POST' ? 201 : claim.request.method === 'DELETE' ? 204 : 200)
      || typeof receipt.requestId !== 'string' || !/^[A-Za-z0-9:-]{1,200}$/.test(receipt.requestId)) ledgerFailure('ledger-receipt-invalid')
  const targetId = /^\/repos\/[^/]+\/[^/]+\/releases\/(?:assets\/)?([1-9][0-9]*)$/.exec(claim.request.path)?.[1]
  if ((targetId && receipt.id !== Number(targetId)) || (claim.request.replaces && receipt.id === DELETED_BETA_DRAFT.id)) {
    ledgerFailure('ledger-receipt-identity-mismatch')
  }
}
function verifyIntegrityRules(rules, repository) {
  // The effective-rules response lists active rules, not bypass actors. Review the latter during enrollment.
  if (!Array.isArray(rules)) ledgerFailure('ledger-integrity-rules-unverified')
  const local = rules.filter(rule => rule?.ruleset_source_type === 'Repository' && rule.ruleset_source === repository
    && Number.isSafeInteger(rule.ruleset_id) && rule.ruleset_id > 0)
  if (!local.some(rule => REQUIRED_INTEGRITY_RULES.every(type => local.some(candidate =>
    candidate.ruleset_id === rule.ruleset_id && candidate.type === type)))) ledgerFailure('ledger-integrity-rules-unverified')
}

function validateWorkflow(workflow, enrollment) {
  exactKeys(workflow, ['ref', 'sha', 'job'])
  if (typeof workflow.ref !== 'string' || !workflow.ref.startsWith(`${enrollment.repository}/.github/workflows/release.yml@refs/`)
      || !/^refs\/(heads|tags)\/[^\s]+$/.test(workflow.ref.split('@').at(-1))
      || workflow.ref.length > 1024 || !OID.test(workflow.sha)
      || typeof workflow.job !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(workflow.job)) ledgerFailure('ledger-workflow-context-invalid')
}

export class ProtectedReleaseLedger {
  #enrollment
  #scope
  #token
  #rootBlob
  #lastHead
  #held = false
  #attempted = new Set()
  #uploadDraft
  #preparedTree
  #workflow
  #recovery
  #replaceDeletedDraft
  #invocationId
  #cacheKey
  #retainedBeta1Fence
  #writeFence

  constructor({ enrollment, scope, token, workflow, replaceDeletedDraft = false, retainedBeta1Fence, writeFence }) {
    const manifest = releaseLedgerRootManifest(enrollment)
    exactKeys(enrollment, ['repository', 'repositoryId', 'branch', 'actorNodeId', 'capacity', 'nonce', 'rootOid', 'checkpointHeadOid'])
    if (typeof enrollment.rootOid !== 'string' || !OID.test(enrollment.rootOid)
        || typeof enrollment.checkpointHeadOid !== 'string' || !OID.test(enrollment.checkpointHeadOid)
        || typeof token !== 'string' || !token || /[\r\n]/.test(token)) ledgerFailure('ledger-enrollment-required')
    validateScope(scope, enrollment)
    validateWorkflow(workflow, enrollment)
    this.#enrollment = JSON.parse(JSON.stringify(enrollment))
    this.#recovery = enrollment.repository === BETA_RECOVERY.repository && enrollment.repositoryId === BETA_RECOVERY.repositoryId
      && enrollment.rootOid === BETA_RECOVERY.root && enrollment.actorNodeId === BETA_RECOVERY.actor
    this.#replaceDeletedDraft = replaceDeletedDraft === true
    if (workflow.job === RETAINED_BETA1_JOB || retainedBeta1Fence !== undefined) {
      if (!this.#recovery || this.#replaceDeletedDraft || workflow.job !== RETAINED_BETA1_JOB
          || workflow.ref !== `${enrollment.repository}/.github/workflows/release.yml@refs/heads/main`
          || scope.source !== DELETED_BETA_DRAFT.source || scope.tag !== DELETED_BETA_DRAFT.tag
          || scope.producer !== 'publisher' || [retainedBeta1.originalRun, retainedBeta1.priorRecoveryRun].includes(scope.runId)
          || scope.runAttempt !== 1 || !OID.test(retainedBeta1Fence?.head) || !OID.test(retainedBeta1Fence?.previousHead)
          || retainedBeta1Fence.head === retainedBeta1Fence.previousHead) {
        ledgerFailure('ledger-retained-beta1-context-invalid')
      }
      this.#retainedBeta1Fence = retainedBeta1Fence
    }
    if (writeFence !== undefined && (scope.tag !== 'v0.19.1' || !OID.test(writeFence?.head)
        || !Number.isSafeInteger(writeFence.sequence) || writeFence.sequence < 1 || typeof writeFence.check !== 'function'
        || workflow.job !== 'rename-assets' || retainedBeta1Fence !== undefined || this.#replaceDeletedDraft)) {
      ledgerFailure('ledger-write-fence-context-invalid')
    }
    this.#writeFence = writeFence
    this.#scope = JSON.parse(JSON.stringify(scope))
    this.#workflow = JSON.parse(JSON.stringify(workflow))
    this.#token = token
    this.#invocationId = digestJSON({ scope: this.#scope, workflow: this.#workflow, nonce: randomBytes(32).toString('hex') })
    ledgerInvocations.set(this, { repository: enrollment.repository,
      credentialSha256: createHash('sha256').update(token).digest('hex'), invocationId: this.#invocationId })
    this.#cacheKey = digestJSON({ enrollment, credential: createHash('sha256').update(token).digest('hex') })
    this.#rootBlob = gitObject('blob', Buffer.from(manifest))
  }

  async #verifyRun() {
    const { value: run } = await this.#api(`/repos/${this.#enrollment.repository}/actions/runs/${this.#scope.runId}`)
    const ref = this.#workflow.ref.split('@').at(-1)
    if (String(run.id) !== this.#scope.runId || run.run_attempt !== this.#scope.runAttempt
        || run.repository?.id !== this.#enrollment.repositoryId || run.repository?.full_name !== this.#enrollment.repository
        || run.head_sha !== this.#workflow.sha || run.path !== '.github/workflows/release.yml'
        || run.head_branch !== ref.replace(/^refs\/(heads|tags)\//, '')
        || !['push', 'workflow_dispatch'].includes(run.event)) ledgerFailure('ledger-workflow-run-unverified')
    return run
  }

  async #verifyRecovery(state, key, run) {
    const pin = BETA_RECOVERY
    if (!this.#recovery || state.claims.has(pin.key)) return
    const base = `/repos/${pin.repository}`
    if (state.head !== pin.oid || key !== pin.key || this.#scope.source !== pin.source
        || String(run.id) === pin.run || run.run_attempt !== 1 || run.status !== 'in_progress'
        || run.event !== 'workflow_dispatch' || this.#workflow.ref !== `${pin.repository}/.github/workflows/release.yml@refs/heads/main`
        || this.#workflow.job !== 'create-release') ledgerFailure('ledger-recovery-context-drift')
    const { value: original } = await this.#api(`${base}/actions/runs/${pin.run}`)
    if (String(original?.id) !== pin.run || original.run_attempt !== pin.attempt || original.status !== 'completed'
        || original.conclusion !== 'failure' || original.repository?.id !== pin.repositoryId
        || original.path !== '.github/workflows/release.yml' || original.event !== 'push'
        || original.head_branch !== pin.tag || original.head_sha !== pin.source) ledgerFailure('ledger-recovery-original-run-unverified')
    const pageSize = 20
    const seen = new Set()
    let total
    for (let page = 1; ; page++) {
      const { value } = await this.#api(`${base}/actions/workflows/release.yml/runs?per_page=${pageSize}&page=${page}`)
      total ??= value?.total_count
      if (!Number.isSafeInteger(total) || total < 2 || value?.total_count !== total
          || !Array.isArray(value.workflow_runs) || value.workflow_runs.length > pageSize) ledgerFailure('ledger-recovery-run-list-unverified')
      for (const candidate of value.workflow_runs) {
        if (!Number.isSafeInteger(candidate?.id) || candidate.id < 1 || seen.has(candidate.id)
            || candidate.repository?.id !== pin.repositoryId || candidate.path !== '.github/workflows/release.yml'
            || (candidate.id === run.id ? candidate.status !== 'in_progress' || candidate.run_attempt !== run.run_attempt
              : candidate.status !== 'completed')) ledgerFailure('ledger-recovery-run-overlap')
        if (candidate.id === Number(pin.run) && (candidate.run_attempt !== original.run_attempt || candidate.conclusion !== original.conclusion)) {
          ledgerFailure('ledger-recovery-original-run-unverified')
        }
        seen.add(candidate.id)
      }
      if (seen.size > total) ledgerFailure('ledger-recovery-run-list-unverified')
      if (value.workflow_runs.length < pageSize) break
    }
    if (seen.size !== total || !seen.has(run.id) || !seen.has(Number(pin.run))) ledgerFailure('ledger-recovery-run-list-unverified')
    for await (const release of this.#releaseInventory()) {
      if (release.draft !== false || release.tag_name === pin.tag) ledgerFailure('ledger-recovery-release-list-not-clean')
    }
  }

  async *#releaseInventory() {
    const { repository, repositoryId } = this.#enrollment
    const route = `/repos/${repository}/releases`
    const fail = () => ledgerFailure('ledger-release-inventory-unverified')
    const seen = new Set()
    const size = 10
    let mustBeEmpty = false
    let knownLast
    for (let page = 1; page <= 100; page++) {
      const { value, link } = await this.#api(`${route}?per_page=${size}&page=${page}`)
      if (!Array.isArray(value) || value.length > size || (mustBeEmpty && value.length)
          || (page > 1 && !mustBeEmpty && value.length === 0)) fail()
      const links = new Map()
      if (link !== undefined) {
        for (const field of link.split(/,\s*(?=<)/)) {
          const parsed = /^<([^<>]+)>\s*;\s*rel="(next|prev|first|last)"$/.exec(field.trim())
          if (!parsed || links.has(parsed[2])) fail()
          const [, address, rel] = parsed
          let target
          try { target = new URL(address) } catch { fail() }
          if (target.origin !== 'https://api.github.com' || target.username || target.password || target.hash
              || ![route, `/repositories/${repositoryId}/releases`].includes(target.pathname)
              || [...target.searchParams.keys()].some(key => key !== 'page' && key !== 'per_page')
              || target.searchParams.getAll('page').length !== 1 || target.searchParams.getAll('per_page').length !== 1
              || target.searchParams.get('per_page') !== String(size) || !/^[1-9][0-9]*$/.test(target.searchParams.get('page'))) fail()
          links.set(rel, Number(target.searchParams.get('page')))
        }
      }
      const next = links.get('next')
      const last = links.get('last')
      if (last !== undefined) {
        if (last > 100 || (knownLast !== undefined && last !== knownLast)) fail()
        knownLast = last
      }
      const terminalPage = mustBeEmpty ? page - 1 : page
      if ((next !== undefined && (next !== page + 1 || value.length !== size))
          || (links.has('prev') && links.get('prev') !== page - 1)
          || (links.has('first') && links.get('first') !== 1)
          || (knownLast !== undefined && (next === undefined ? knownLast !== terminalPage : knownLast < next))) fail()
      for (const release of value) {
        if (!Number.isSafeInteger(release?.id) || release.id < 1 || seen.has(release.id)
            || typeof release.tag_name !== 'string' || typeof release.draft !== 'boolean') fail()
        seen.add(release.id)
        yield release
      }
      if (value.length < size) return
      // A full final page can omit next; an additional nonempty page would contradict it.
      mustBeEmpty = next === undefined
    }
    fail()
  }

  #assertReplacementBinding(previousHead, claims, { scope, request, workflow }) {
    const pin = DELETED_BETA_DRAFT
    const original = claims.get(BETA_RECOVERY.key)
    // A replacement gets a distinct intent digest without changing any bytes on the wire.
    const { replaces, digest: _digest, ...originalIntent } = request
    if (!this.#recovery || previousHead !== pin.receiptOid || replaces !== pin.receiptOid
        || scope.tag !== pin.tag || scope.source !== pin.source || scope.producer !== 'creator' || scope.runAttempt !== 1
        || workflow.ref !== `${pin.repository}/.github/workflows/release.yml@refs/heads/main` || workflow.job !== 'create-release'
        || original?.receipt?.id !== pin.id || original.record.request.digest !== digestJSON(originalIntent)
        || claims.size !== 1) ledgerFailure('ledger-draft-replacement-state-drift')
  }

  async #verifyDeletedDraft(run) {
    const pin = DELETED_BETA_DRAFT
    const base = `/repos/${pin.repository}`
    if (!this.#replaceDeletedDraft || run.status !== 'in_progress' || run.event !== 'workflow_dispatch') {
      ledgerFailure('ledger-draft-replacement-dispatch-required')
    }
    const { value: main } = await this.#api(`${base}/branches/main`)
    const { value: metadata } = await this.#api(`${base}/git/ref/heads/desktop-update-metadata`)
    const { value: stable } = await this.#api(`${base}/releases/latest`)
    if (main?.name !== 'main' || main.protected !== true || main.commit?.sha !== this.#workflow.sha
        || metadata?.ref !== 'refs/heads/desktop-update-metadata' || metadata.object?.type !== 'commit'
        || metadata.object.sha !== pin.metadataHead || stable?.id !== pin.stableId || stable.tag_name !== pin.stableTag
        || stable.draft !== false || stable.prerelease !== false) ledgerFailure('ledger-draft-replacement-state-drift')
    for (const path of [`/releases/${pin.id}`, `/releases/${pin.id}/assets`, `/releases/tags/${pin.tag}`]) {
      if ((await this.#api(base + path, 'GET', undefined, true)).status !== 404) ledgerFailure('ledger-draft-replacement-visible')
    }
    let stableSeen = false
    for await (const release of this.#releaseInventory()) {
      if (release.id === pin.id || release.tag_name === pin.tag) ledgerFailure('ledger-draft-replacement-visible')
      if (release.id === pin.stableId) {
        if (release.tag_name !== pin.stableTag || release.draft !== false) ledgerFailure('ledger-draft-replacement-state-drift')
        stableSeen = true
      }
    }
    if (!stableSeen) ledgerFailure('ledger-release-inventory-unverified')
  }

  async #api(path, method = 'GET', value, allowMissing = false, timeoutMs = 60_000) {
    const body = value === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(value))
    const response = await transmit({ url: `https://api.github.com${path}`, method, token: this.#token,
      body, contentType: 'application/json', timeoutMs })
    if (typeof response.requestId !== 'string' || !/^[A-Za-z0-9:-]{1,200}$/.test(response.requestId)) ledgerFailure('ledger-provider-response-held')
    if (allowMissing && response.status === 404) return { status: 404 }
    if (response.status !== 200) {
      throw Object.assign(new ReleaseWriteError('ledger-provider-response-held'), {requestId:response.requestId})
    }
    let decoded
    try { decoded = JSON.parse(response.bytes.toString('utf8')) } catch {
      throw Object.assign(new ReleaseWriteError('ledger-provider-json-invalid'), {requestId:response.requestId})
    }
    return { value: decoded, requestId: response.requestId, status: response.status, link: response.link }
  }

  async #graphql(query, variables, timeoutMs) {
    const reply = await this.#api('/graphql', 'POST', { query, variables }, false, timeoutMs)
    if (!reply.value?.data || reply.value.errors !== undefined) {
      throw Object.assign(new ReleaseWriteError('ledger-graphql-outcome-held'), {requestId:reply.requestId})
    }
    return { data: reply.value.data, requestId: reply.requestId }
  }

  async #verifyRetainedBeta1Writer(run, state) {
    const pin = DELETED_BETA_DRAFT
    const base = `/repos/${pin.repository}`
    const {value: main} = await this.#api(`${base}/branches/main`)
    const {value: metadata} = await this.#api(`${base}/git/ref/heads/desktop-update-metadata`)
    const {value: stable} = await this.#api(`${base}/releases/latest`)
    if (run.status !== 'in_progress' || run.event !== 'workflow_dispatch' || run.workflow_id !== retainedBeta1.workflowId
        || run.head_repository?.id !== this.#enrollment.repositoryId || main.name !== 'main' || main.protected !== true
        || main.commit?.sha !== this.#workflow.sha || metadata.ref !== 'refs/heads/desktop-update-metadata'
        || metadata.object?.type !== 'commit' || metadata.object.sha !== pin.metadataHead || stable.id !== pin.stableId
        || stable.tag_name !== pin.stableTag || stable.draft !== false || stable.prerelease !== false) {
      ledgerFailure('ledger-retained-beta1-state-drift')
    }
    await assertRetainedBeta1StableFeed()
    const path = `${base}/releases/${retainedBeta1.draftId}`
    const {value: release} = await this.#api(path)
    const claims = [...state.claims.values()]
    const creator = effectiveDraftClaim(claims)
    const publication = claims.find(({record}) => record.request.path === path && record.request.method === 'PATCH')
    const payload = publication
      ? {draft:false, prerelease:true, make_latest:'false', body:release.body}
      : {tag_name:pin.tag, name:`Fluux Messenger ${pin.tag}`, body:release.body, draft:true, prerelease:true, make_latest:'false'}
    if (creator?.receipt?.id !== retainedBeta1.draftId || release.id !== retainedBeta1.draftId
        || release.name !== `Fluux Messenger ${pin.tag}` || release.tag_name !== pin.tag || release.target_commitish !== 'main'
        || release.draft !== !publication || release.prerelease !== true || typeof release.body !== 'string'
        || (publication ? !Number.isFinite(Date.parse(release.published_at)) : release.published_at !== null)
        || createHash('sha256').update(JSON.stringify(payload)).digest('hex')
          !== (publication ?? creator).record.request.bodySha256) ledgerFailure('ledger-retained-beta1-draft-drift')
    const uploads = claims.filter(({record}) => record.request.host === 'uploads.github.com'
      && new URL(`https://${record.request.host}${record.request.path}`).pathname === `${path}/assets`)
    if (!Array.isArray(release.assets) || release.assets.length !== uploads.length
        || new Set(release.assets.map(asset => asset.id)).size !== uploads.length) ledgerFailure('ledger-retained-beta1-draft-drift')
    for (const {record, receipt} of uploads) {
      const asset = release.assets.find(item => item.id === receipt?.id)
      const original = new URL(`https://${record.request.host}${record.request.path}`).searchParams.get('name')
      const rename = claims.find(claim => claim.record.request.path === `${base}/releases/assets/${receipt?.id}`)
      const canonical = releaseAssets(record.scope.producer, pin.tag, pin.repository).find(item => item.name === original)?.finalName
      if (!asset || asset.name !== (rename ? canonical : original) || asset.size !== record.request.bytes || asset.state !== 'uploaded'
          || asset.url !== `https://api.github.com${base}/releases/assets/${receipt.id}`
          || (Object.hasOwn(retainedBeta1.uploads, original) && asset.digest !== `sha256:${record.request.bodySha256}`)) {
        ledgerFailure('ledger-retained-beta1-draft-drift')
      }
    }
  }

  async #tagSource(pinned) {
    const { repository } = this.#enrollment
    const ref = await this.#api(`/repos/${repository}/git/ref/tags/${encodeURIComponent(this.#scope.tag)}`)
    if (ref.value.ref !== `refs/tags/${this.#scope.tag}`) ledgerFailure('ledger-tag-source-drift')
    let object = ref.value.object
    if (pinned && (object?.type !== 'tag' || object.sha !== DELETED_BETA_DRAFT.tagObject)) ledgerFailure('ledger-tag-source-drift')
    if (object?.type === 'tag' && OID.test(object.sha)) {
      const tag = await this.#api(`/repos/${repository}/git/tags/${object.sha}`)
      if (tag.value.tag !== this.#scope.tag || tag.value.sha !== object.sha) ledgerFailure('ledger-tag-source-drift')
      object = tag.value.object
    }
    if (object?.type !== 'commit' || object.sha !== this.#scope.source) ledgerFailure('ledger-tag-source-drift')
  }

  #stableExpected() {
    const {head, sequence} = this.#writeFence
    return stableAcknowledgements.get(this.#writeFence) ?? {head, sequence}
  }

  async #readState(expected = this.#writeFence ? this.#stableExpected() : this.#retainedBeta1Fence, phase = 'inspect', checkFence) {
    const stable = Boolean(this.#writeFence)
    const deadline = stable && expected.previousHead ? performance.now() + STABLE_HEAD_DEADLINE_MS : Infinity
    const remaining = () => {
      const ms = deadline - performance.now()
      if (ms <= 0) ledgerFailure('ledger-write-fence-head-not-converged')
      return Math.min(60_000, Math.ceil(ms))
    }
    for (let attempt = 0; ; attempt++) {
      const observed = {rest:null, graphql:null}
      try {
        if (checkFence) await checkFence(remaining)
        const state = await this.#readSnapshot(expected, observed, remaining)
        remaining()
        return state
      } catch (error) {
        let code = error.code
        const lag = code === 'ledger-expected-head-lag'
        if (stable && (performance.now() >= deadline || code === 'write-deadline-unknown' && deadline !== Infinity
            || lag && (attempt === LEDGER_HEAD_BACKOFF_MS.length || performance.now() + LEDGER_HEAD_BACKOFF_MS[attempt] >= deadline))) {
          code = 'ledger-write-fence-head-not-converged'
        }
        if (stable) {
          console.error('Retained Stable ledger', JSON.stringify({phase, sequence:expected.sequence, attempt:attempt + 1,
            expected:expected.head, predecessor:expected.previousHead, appendRequestId:expected.appendRequestId,
            ...observed, failedRequestId:error.requestId, outcome:code ?? 'ledger-read-unknown'}))
        }
        if (code !== error.code) ledgerFailure(code)
        if (!lag) throw error
        if (attempt === LEDGER_HEAD_BACKOFF_MS.length) {
          ledgerFailure(this.#retainedBeta1Fence ? 'ledger-retained-beta1-head-not-converged' : 'ledger-append-head-not-converged')
        }
        await wait(LEDGER_HEAD_BACKOFF_MS[attempt])
      }
    }
  }

  async #readSnapshot(expected, observed, remaining) {
    const e = this.#enrollment
    const branch = await this.#api(`/repos/${e.repository}/branches/${LEDGER_BRANCH}`, 'GET', undefined, false, remaining())
    const restHead = branch.value?.commit?.sha
    observed.restRequestId = branch.requestId
    observed.rest = typeof restHead === 'string' && OID.test(restHead) ? restHead : null
    if (branch.value?.name !== LEDGER_BRANCH || branch.value.protected !== true || !OID.test(restHead)) ledgerFailure('ledger-head-unverified')
    const head = expected?.head ?? restHead
    const headDrift = this.#writeFence ? 'ledger-write-fence-head-drift'
      : this.#retainedBeta1Fence ? 'ledger-retained-beta1-head-drift' : 'ledger-append-head-drift'
    if (expected && !this.#writeFence && restHead !== head && restHead !== expected.previousHead) ledgerFailure(headDrift)
    const {value:rules, requestId:rulesRequestId} = await this.#api(`/repos/${e.repository}/rules/branches/${LEDGER_BRANCH}`, 'GET', undefined, false, remaining())
    observed.rulesRequestId = rulesRequestId
    verifyIntegrityRules(rules, e.repository)
    const [owner, name] = e.repository.split('/')
    const cached = verifiedStates.get(this.#cacheKey)
    const rows = []
    let reachedCache = false
    let after = null
    const cursors = new Set()
    while (true) {
      // History cursors belong to the immutable commit, not the independently checked live ref.
      const {data, requestId} = await this.#graphql(SNAPSHOT_QUERY, { owner, name, ref: `refs/heads/${LEDGER_BRANCH}`, head, after,
        count:cached ? 1 : 50, includeHistory:restHead === head && cached?.head !== head }, remaining())
      const repo = data.repository
      const graphHead = repo?.ref?.target?.oid
      observed.graphql = typeof graphHead === 'string' && OID.test(graphHead) ? graphHead : null
      observed.graphqlRequestId = requestId
      if (data.viewer?.id !== e.actorNodeId || repo?.databaseId !== e.repositoryId) ledgerFailure('ledger-identity-drift')
      if (expected) {
        if ((restHead !== head && restHead !== expected.previousHead)
            || (graphHead !== head && (!expected.previousHead || graphHead !== expected.previousHead))) ledgerFailure(headDrift)
        // Only the known predecessor can be stale. Discard the whole snapshot before polling again.
        if (restHead !== head || graphHead !== head) ledgerFailure('ledger-expected-head-lag')
      } else if (graphHead !== head) ledgerFailure('ledger-identity-or-head-drift')
      if (cached?.head === head) {
        if (verifiedStates.get(this.#cacheKey)?.head !== head) ledgerFailure('ledger-head-regressed')
        this.#lastHead = head
        return cached
      }
      const history = repo.object?.history
      if (!Array.isArray(history?.nodes) || history.nodes.length < 1 || history.nodes.length > 50) ledgerFailure('ledger-history-missing')
      for (const row of history.nodes) {
        if (!OID.test(row?.oid) || !OID.test(row.tree?.oid) || !Array.isArray(row.parents?.nodes)
            || row.parents.totalCount !== row.parents.nodes.length || row.parents.totalCount > 1
            || row.parents.nodes.some(parent => !OID.test(parent.oid))) ledgerFailure('ledger-history-invalid')
        if (rows.length === 0 ? row.oid !== head : rows.at(-1).parents.nodes[0]?.oid !== row.oid) ledgerFailure('ledger-history-not-linear')
        rows.push(row)
        if (rows.length > e.capacity + 1) ledgerFailure('ledger-history-capacity-held')
      }
      if (cached && rows.at(-1).parents.nodes[0]?.oid === cached.head) { reachedCache = true; break }
      if (rows.at(-1).oid === e.rootOid) {
        if (cached) ledgerFailure('ledger-head-regressed')
        if (history.pageInfo?.hasNextPage !== false || rows.at(-1).parents.totalCount !== 0) ledgerFailure('ledger-root-not-orphan')
        break
      }
      if (history.pageInfo?.hasNextPage !== true || typeof history.pageInfo.endCursor !== 'string'
          || cursors.has(history.pageInfo.endCursor)) ledgerFailure('ledger-root-unreachable')
      after = history.pageInfo.endCursor
      cursors.add(after)
    }
    if (cached && !reachedCache) ledgerFailure('ledger-head-regressed')
    const allRows = cached ? [...rows, ...cached.rows] : rows
    // A checkpoint is a static floor, not cross-run evidence that GitHub has never shown a newer head.
    for (const requiredHead of [e.checkpointHeadOid, this.#lastHead].filter(Boolean)) {
      if (!allRows.some(row => row.oid === requiredHead)) ledgerFailure('ledger-head-regressed')
    }
    if (this.#recovery && !allRows.some(row => row.oid === BETA_RECOVERY.oid)) ledgerFailure('ledger-retired-reservation-missing')
    const chronological = cached ? [cached.rows[0], ...[...rows].reverse()] : [...rows].reverse()
    if (!cached && chronological[0].tree.oid !== ledgerTree(this.#rootBlob, [])) ledgerFailure('ledger-root-content-mismatch')
    const files = cached ? [...cached.files] : []
    const claims = cached ? structuredClone(cached.claims) : new Map()
    for (let index = 1; index < chronological.length; index++) {
      const row = chronological[index]
      const committer = row.committer?.user?.id
      let message = row.message
      if (row.author?.user?.id !== e.actorNodeId || (committer !== e.actorNodeId && committer !== GITHUB_WEB_FLOW_COMMITTER_ID)
          || row.signature?.isValid !== true || row.signature?.wasSignedByGitHub !== true
          || typeof message !== 'string' || !message.startsWith(ENTRY_PREFIX)) {
        if (!this.#recovery) ledgerFailure('ledger-entry-authority-invalid')
        const {value, requestId} = await this.#api(`/repos/${e.repository}/commits/${row.oid}`, 'GET', undefined, false, remaining())
        observed.signatureRequestId = requestId
        message = verifiedRestMessage(row, value, e.actorNodeId, this.#writeFence && expected.previousHead ? remaining : undefined)
      }
      const text = message.slice(ENTRY_PREFIX.length).replace(/\n$/, '')
      if (Buffer.byteLength(text) > MAX_RECORD_BYTES) ledgerFailure('ledger-record-too-large')
      let record
      try { record = JSON.parse(text) } catch { ledgerFailure('ledger-record-invalid') }
      const sequence = files.length + 1
      if (canonicalJSON(record) !== text || record.schema !== 1 || record.sequence !== sequence
          || record.previousHead !== chronological[index - 1].oid) ledgerFailure('ledger-record-chain-invalid')
      files.push({ mode: '100644', name: `${String(sequence).padStart(16, '0')}.json`, oid: gitObject('blob', Buffer.from(text + '\n')) })
      // Reconstructing every committed tree rejects rewrites, deletions and unrecorded files, not just a plausible latest snapshot.
      if (ledgerTree(this.#rootBlob, files) !== row.tree.oid) ledgerFailure('ledger-history-not-append-only')
      const retired = this.#recovery && row.oid === BETA_RECOVERY.oid
      if (retired && record.type !== 'reservation') ledgerFailure('ledger-retired-reservation-invalid')
      if (record.type === 'reservation') {
        exactKeys(record, ['schema', 'type', 'sequence', 'previousHead', 'scope', 'workflow', 'invocationId', 'operationKey', 'request'])
        if (!DIGEST.test(record.invocationId)) ledgerFailure('ledger-invocation-invalid')
        validateScope(record.scope, e)
        validateWorkflow(record.workflow, e)
        validateIntent(record.request, e)
        if (operationKey(record.scope, record.request) !== record.operationKey || claims.has(record.operationKey)) ledgerFailure('ledger-operation-reclaimed')
        if (retired) {
          const pin = BETA_RECOVERY
          if (record.sequence !== 1 || record.previousHead !== pin.root || record.operationKey !== pin.key
              || record.request.digest !== pin.digest || record.scope.runId !== pin.run || record.scope.runAttempt !== pin.attempt
              || record.scope.tag !== pin.tag || record.scope.source !== pin.source || record.scope.producer !== 'creator') {
            ledgerFailure('ledger-retired-reservation-invalid')
          }
          // Keep the row in the verified tree, but never let a later claim resolve to it.
          continue
        }
        if (this.#recovery && record.operationKey === BETA_RECOVERY.key
            && (record.request.digest !== BETA_RECOVERY.digest || record.scope.source !== BETA_RECOVERY.source)) {
          ledgerFailure('ledger-operation-payload-drift')
        }
        if (record.request.replaces !== undefined) this.#assertReplacementBinding(record.previousHead, claims, record)
        claims.set(record.operationKey, { record, reservationCommitOid: row.oid, commitOid: null, receipt: null })
      } else if (record.type === 'claim') {
        exactKeys(record, ['schema', 'type', 'sequence', 'previousHead', 'operationKey', 'reservationCommitOid', 'invocationId'])
        const claim = claims.get(record.operationKey)
        if (!claim || claim.commitOid || claim.receipt || claim.reservationCommitOid !== record.reservationCommitOid
            || claim.record.invocationId !== record.invocationId) ledgerFailure('ledger-claim-reservation-invalid')
        claim.commitOid = row.oid
      } else if (record.type === 'receipt') {
        exactKeys(record, ['schema', 'type', 'sequence', 'previousHead', 'operationKey', 'claimCommitOid', 'receipt'])
        const claim = claims.get(record.operationKey)
        if (!claim || !claim.commitOid || claim.receipt || claim.commitOid !== record.claimCommitOid) ledgerFailure('ledger-completion-not-monotonic')
        validateReceipt(record.receipt, claim.record)
        claim.receipt = record.receipt
        claim.receiptCommitOid = row.oid
      } else ledgerFailure('ledger-record-type-invalid')
    }
    remaining()
    this.#lastHead = head
    const state = { head, rows:allRows, files, claims, sequence:files.length }
    const newest = verifiedStates.get(this.#cacheKey)
    if (newest && !allRows.some(row => row.oid === newest.head)) ledgerFailure('ledger-head-regressed')
    verifiedStates.set(this.#cacheKey, state)
    return state
  }

  async #append(state, fields, intent) {
    if (this.#held || state.sequence >= this.#enrollment.capacity) ledgerFailure('ledger-held')
    if (this.#retainedBeta1Fence && state.head !== this.#retainedBeta1Fence.head) ledgerFailure('ledger-retained-beta1-head-drift')
    if (this.#writeFence && state.head !== this.#stableExpected().head) ledgerFailure('ledger-write-fence-head-drift')
    const record = { schema: 1, sequence: state.sequence + 1, previousHead: state.head, ...fields }
    const text = canonicalJSON(record)
    if (Buffer.byteLength(text) > MAX_RECORD_BYTES) ledgerFailure('ledger-record-too-large')
    const expectedTree = ledgerTree(this.#rootBlob, [...state.files, {
      mode: '100644', name: `${String(record.sequence).padStart(16, '0')}.json`, oid: gitObject('blob', Buffer.from(text + '\n')),
    }])
    // Correlation is not idempotency: GitHub does not deduplicate clientMutationId, and this append has no retry.
    const clientMutationId = digestJSON(record)
    let appendRequestId
    try {
      const reply = await this.#graphql(APPEND_MUTATION, { input: {
        branch: { repositoryNameWithOwner: this.#enrollment.repository, branchName: LEDGER_BRANCH },
        expectedHeadOid: state.head, clientMutationId,
        message: { headline: 'release-ledger/v1', body: text },
        fileChanges: { additions: [{ path: `entries/${String(record.sequence).padStart(16, '0')}.json`, contents: Buffer.from(text + '\n').toString('base64') }] },
      } })
      appendRequestId = reply.requestId
      const result = reply.data.createCommitOnBranch
      const commit = result?.commit
      if (result?.clientMutationId !== clientMutationId || !OID.test(commit?.oid) || commit.oid === state.head
          || commit.tree?.oid !== expectedTree || commit.parents?.totalCount !== 1 || commit.parents.nodes?.length !== 1
          || commit.parents.nodes[0].oid !== state.head || commit.message?.replace(/\n$/, '') !== ENTRY_PREFIX + text) ledgerFailure('ledger-append-receipt-unverified')
      const beta1Metadata = this.#enrollment.repository === DELETED_BETA_DRAFT.repository
        && this.#scope.tag === DELETED_BETA_DRAFT.tag && operation(intent).key.startsWith('metadata:')
      const expected = (this.#writeFence || this.#retainedBeta1Fence || beta1Metadata) ? {head:commit.oid, previousHead:state.head} : undefined
      if (this.#writeFence) Object.assign(expected, {sequence:record.sequence, appendRequestId})
      const readback = await this.#readState(expected, `append-${record.type}`)
      if (!readback.rows.some(row => row.oid === commit.oid)) ledgerFailure('ledger-append-head-unverified')
      if (this.#writeFence) {
        if (readback.head !== commit.oid) ledgerFailure('ledger-write-fence-head-drift')
        stableAcknowledgements.set(this.#writeFence, expected)
      }
      if (this.#retainedBeta1Fence) Object.assign(this.#retainedBeta1Fence, expected)
      return { commitOid: commit.oid, state: readback, requestId: reply.requestId }
    } catch (error) {
      this.#held = true
      if (this.#writeFence) console.error('Retained Stable CAS', JSON.stringify({phase:`append-${record.type}`,
        sequence:record.sequence, expected:state.head, appendRequestId:appendRequestId ?? error.requestId,
        outcome:error.code ?? 'ledger-append-unknown'}))
      throw error instanceof ReleaseWriteError ? error : new ReleaseWriteError('ledger-append-unknown')
    }
  }

  async #checkPrerequisites(state, intent, body, preparatory = false) {
    const scope = this.#scope
    const sameRelease = [...state.claims.values()].filter(claim => claim.record.scope.tag === scope.tag)
    if (sameRelease.some(claim => claim.record.scope.source !== scope.source)) ledgerFailure('ledger-release-source-drift')
    if ([...state.claims.values()].some(claim => !claim.receipt)) ledgerFailure('ledger-release-held')
    const op = operation(intent)
    if (op.key === 'release:publish' && intent.publication === undefined) ledgerFailure('publication-disposition-required')
    const key = operationKey(scope, intent)
    if (this.#recovery && key === BETA_RECOVERY.key && intent.digest !== BETA_RECOVERY.digest) ledgerFailure('ledger-operation-payload-drift')
    const old = state.claims.get(key)
    if (old) ledgerFailure(old.record.request.digest === intent.digest ? 'ledger-operation-already-recorded' : 'ledger-operation-payload-drift')
    if (body.length !== intent.bytes || createHash('sha256').update(body).digest('hex') !== intent.bodySha256) ledgerFailure('ledger-request-bytes-drift')
    if (this.#retainedBeta1Fence) assertRetainedBeta1Write(scope, intent, body)
    if (op.key === 'release:create' || op.key === 'release:replace-deleted-draft') {
      const payload = JSON.parse(body.toString('utf8'))
      if (scope.producer !== 'creator' || this.#workflow.job !== 'create-release' || payload.tag_name !== scope.tag || payload.prerelease !== (releaseIdentity(scope.tag).kind !== 'stable')) ledgerFailure('ledger-creator-scope-invalid')
      if (intent.replaces !== undefined) this.#assertReplacementBinding(state.head, state.claims, { scope, request: intent, workflow: this.#workflow })
      return
    }
    const creator = effectiveDraftClaim(sameRelease)
    const slim = creator?.record.request.slim === true
    if (op.key === 'release:publish' && (slim !== (intent.inventory !== undefined)
        || slim && (this.#uploadDraft !== creator.receipt?.id || JSON.parse(body.toString()).draft !== false))) {
      ledgerFailure('ledger-inventory-seal-required')
    }
    const preparation = op.key.startsWith('asset:upload:') || ['metadata:tree', 'metadata:commit'].includes(op.key)
    if (preparatory !== (slim && preparation) || slim && /^asset:(rename|delete):/.test(op.key)) ledgerFailure('ledger-slim-route-invalid')
    if (!creator?.receipt || creator.receipt.kind !== 'release') ledgerFailure('ledger-owned-release-required')
    const parsed = new URL(`https://${intent.host}${intent.path}`)
    const route = parsed.pathname.slice(`/repos/${intent.repository}/`.length)
    const releaseId = /^releases\/([1-9][0-9]*)(?:\/assets)?$/.exec(route)?.[1]
    if (releaseId && Number(releaseId) !== creator.receipt.id) ledgerFailure('ledger-release-identity-mismatch')
    if (op.key.startsWith('asset:upload:')) {
      const name = parsed.searchParams.get('name')
      if (preparatory) {
        if (this.#uploadDraft !== creator.receipt.id || scope.producer !== 'publisher'
            || !Object.keys(releaseProducers(scope.tag, this.#enrollment.repository)).concat('publisher').some(producer =>
              releaseAssets(producer, scope.tag, this.#enrollment.repository).some(asset => asset.finalName === name))) {
          ledgerFailure('ledger-slim-upload-forbidden')
        }
      } else if ((!this.#retainedBeta1Fence && this.#workflow.job !== 'rename-assets')
          || !releaseAssets(scope.producer, scope.tag, this.#enrollment.repository).some(asset => asset.name === name)) ledgerFailure('ledger-producer-asset-forbidden')
    }
    const publication = sameRelease.find(claim => operation(claim.record.request).key === 'release:publish')
    const published = Boolean(publication)
    if (op.key.startsWith('metadata:')) {
      const plan = publication?.record.request.publication
      if (!publication?.receipt || plan?.mode !== 'advance') ledgerFailure('metadata-disposition-required')
      const payload = JSON.parse(body.toString('utf8'))
      if (op.kind === 'tree') {
        if (!Array.isArray(payload.tree) || payload.tree.length !== 2) ledgerFailure('metadata-disposition-mismatch')
        for (const [path, expected] of [['state.json', plan.stateDigest], ['beta.json', plan.betaDigest]]) {
          const entry = payload.tree.find(entry => entry.path === path)
          if (entry?.mode !== '100644' || entry.type !== 'blob' || typeof entry.content !== 'string'
              || createHash('sha256').update(entry.content).digest('hex') !== expected) ledgerFailure('metadata-disposition-mismatch')
        }
      } else if (op.kind === 'commit') {
        const tree = sameRelease.find(claim => operation(claim.record.request).key === 'metadata:tree')
        if (JSON.stringify(payload.parents) !== JSON.stringify([plan.parent])) ledgerFailure('metadata-disposition-mismatch')
        if (slim ? !this.#preparedTree || payload.tree !== this.#preparedTree : (!tree?.receipt || payload.tree !== tree.receipt.sha)) ledgerFailure('metadata-disposition-mismatch')
      } else if (op.kind === 'ref') {
        const commit = sameRelease.find(claim => operation(claim.record.request).key === 'metadata:commit')
        if (slim) {
          if (!OID.test(payload.sha)) ledgerFailure('metadata-disposition-mismatch')
          const base = `/repos/${this.#enrollment.repository}/git`
          const {value} = await this.#api(`${base}/commits/${payload.sha}`)
          if (value.sha !== payload.sha || value.parents?.length !== 1 || value.parents[0].sha !== plan.parent) ledgerFailure('metadata-disposition-mismatch')
          await this.#verifyMetadataTree(value.tree?.sha, plan)
          const {value: ref} = await this.#api(`${base}/ref/heads/desktop-update-metadata`)
          if (ref.ref !== 'refs/heads/desktop-update-metadata' || ref.object?.type !== 'commit' || ref.object.sha !== plan.parent) {
            ledgerFailure('metadata-parent-changed')
          }
        } else if (!commit?.receipt || payload.sha !== commit.receipt.sha) ledgerFailure('metadata-disposition-mismatch')
      } else ledgerFailure('metadata-disposition-mismatch')
    }
    if (published && !op.key.startsWith('metadata:')) ledgerFailure('ledger-published-assets-immutable')
    if (op.key.startsWith('metadata:') || op.key === 'release:publish' || /^asset:(rename|delete):/.test(op.key)) {
      if (scope.producer !== 'publisher' || (!this.#retainedBeta1Fence && this.#workflow.job !== 'rename-assets')) ledgerFailure('ledger-publisher-scope-required')
    }
    if (/^asset:(rename|delete):/.test(op.key)) {
      const assetId = Number(route.split('/').at(-1))
      const uploaded = sameRelease.find(claim => operation(claim.record.request).key.startsWith('asset:upload:') && claim.receipt?.id === assetId)
      if (!uploaded) ledgerFailure('ledger-owned-asset-required')
      if (intent.method === 'PATCH') {
        const payload = JSON.parse(body.toString('utf8'))
        exactKeys(payload, ['name'])
        const original = new URL(`https://${uploaded.record.request.host}${uploaded.record.request.path}`).searchParams.get('name')
        const allowed = releaseAssets(uploaded.record.scope.producer, scope.tag, this.#enrollment.repository).find(asset => asset.name === original)
        if (!allowed || payload.name !== allowed.finalName) ledgerFailure('ledger-asset-rename-forbidden')
      }
    }
  }

  async #verifyMetadataTree(sha, plan) {
    if (!OID.test(sha)) ledgerFailure('metadata-disposition-mismatch')
    const base = `/repos/${this.#enrollment.repository}`
    const {value} = await this.#api(`${base}/git/trees/${sha}`)
    if (value.sha !== sha || value.truncated !== false || value.tree?.length !== 2) ledgerFailure('metadata-disposition-mismatch')
    const entries = []
    for (const [path, digest] of [['beta.json', plan.betaDigest], ['state.json', plan.stateDigest]]) {
      const entry = value.tree.find(candidate => candidate.path === path)
      if (entry?.mode !== '100644' || entry.type !== 'blob' || !OID.test(entry.sha)) ledgerFailure('metadata-disposition-mismatch')
      const {value: blob} = await this.#api(`${base}/git/blobs/${entry.sha}`)
      const bytes = Buffer.from(blob.content ?? '', 'base64')
      if (blob.encoding !== 'base64' || gitObject('blob', bytes) !== entry.sha
          || createHash('sha256').update(bytes).digest('hex') !== digest) ledgerFailure('metadata-disposition-mismatch')
      entries.push({name:path, mode:entry.mode, oid:entry.sha})
    }
    if (gitTree(entries) !== sha) ledgerFailure('metadata-disposition-mismatch')
  }

  async openSlimUploads(releaseId) {
    if (this.#held || this.#uploadDraft || this.#workflow.job !== 'rename-assets' || this.#scope.producer !== 'publisher') {
      ledgerFailure('ledger-slim-upload-context-invalid')
    }
    await this.#verifyRun()
    await this.#tagSource(false)
    const state = await this.#readState()
    this.#assertTransitionCapacity(state.sequence)
    const claims = [...state.claims.values()]
    const draft = effectiveDraftClaim(claims.filter(({record}) => record.scope.tag === this.#scope.tag))
    if (claims.some(claim => !claim.receipt) || draft?.record.request.slim !== true || draft.receipt?.id !== releaseId
        || draft.record.scope.source !== this.#scope.source || draft.record.scope.runId !== this.#scope.runId
        || draft.record.scope.runAttempt > this.#scope.runAttempt || draft.record.workflow.sha !== this.#workflow.sha
        || draft.record.workflow.ref !== this.#workflow.ref) ledgerFailure('ledger-slim-original-run-required')
    // Offline signing can resume later in the same run, but only if every prior publisher was unable to send.
    for (let attempt = draft.record.scope.runAttempt; attempt < this.#scope.runAttempt; attempt++) {
      const run = `/repos/${this.#enrollment.repository}/actions/runs/${this.#scope.runId}/attempts/${attempt}`
      const {value: previous} = await this.#api(run)
      if (String(previous.id) !== this.#scope.runId || previous.run_attempt !== attempt || previous.status !== 'completed'
          || previous.head_sha !== this.#workflow.sha || previous.repository?.id !== this.#enrollment.repositoryId) {
        ledgerFailure('ledger-slim-prior-attempt-unverified')
      }
      const {value} = await this.#api(`${run}/jobs?per_page=100&page=1`)
      if (!Array.isArray(value.jobs) || value.jobs.length !== value.total_count || value.jobs.length >= 100) {
        ledgerFailure('ledger-slim-prior-jobs-unverified')
      }
      const matches = value.jobs.filter(job => job.name === 'Verify and Publish Release Assets')
      const job = matches[0]
      if (matches.length !== 1 || String(job.run_id) !== this.#scope.runId || job.run_attempt !== attempt
          || job.head_sha !== this.#workflow.sha || job.status !== 'completed') ledgerFailure('ledger-slim-prior-publisher-unverified')
      const upload = job.steps?.filter(step => step.name === 'Upload the verified producer set sequentially')
      if (job.conclusion !== 'skipped' && (upload?.length !== 1 || upload[0].status !== 'completed' || upload[0].conclusion !== 'skipped')) {
        ledgerFailure('ledger-slim-prior-upload-not-excluded')
      }
    }
    this.#uploadDraft = releaseId
  }

  async authorizePreparation(intent, body) {
    if (this.#held) ledgerFailure('ledger-held')
    validateIntent(intent, this.#enrollment)
    const op = operation(intent)
    const key = operationKey(this.#scope, intent)
    if (this.#attempted.has(key)) ledgerFailure('ledger-claim-already-attempted')
    this.#attempted.add(key)
    if (op.kind !== 'asset') {
      await this.#verifyRun()
      await this.#tagSource(false)
      const state = await this.#readState()
      this.#assertTransitionCapacity(state.sequence)
    }
    const state = verifiedStates.get(this.#cacheKey)
    if (!state || !['asset', 'tree', 'commit'].includes(op.kind)) ledgerFailure('ledger-slim-route-invalid')
    await this.#checkPrerequisites(state, intent, body, true)
  }

  completePreparation(intent, body, identity) {
    if (operation(intent).kind !== 'tree') return
    const tree = JSON.parse(body.toString()).tree
    const expected = gitTree(tree.map(({path, mode, content}) => ({name:path, mode, oid:gitObject('blob', Buffer.from(content))})))
    if (identity.sha !== expected) ledgerFailure('metadata-disposition-mismatch')
    this.#preparedTree = expected
  }

  #assertTransitionCapacity(sequence) {
    if (sequence + 3 > this.#enrollment.capacity) ledgerFailure('ledger-capacity-completion-required')
  }

  async assertTransitionCapacity() {
    const {sequence} = await this.inspect({fresh:false})
    this.#assertTransitionCapacity(sequence)
  }

  async inspect({ fresh = true } = {}) {
    const cached = verifiedStates.get(this.#cacheKey)
    const state = !fresh && cached && (!this.#writeFence || cached.head === this.#stableExpected().head)
      ? cached : await this.#readState()
    return { headOid: state.head, sequence: state.sequence, rootOid: this.#enrollment.rootOid,
      checkpointHeadOid: this.#enrollment.checkpointHeadOid,
      claims: [...state.claims.values()].map(claim => JSON.parse(JSON.stringify(claim))) }
  }

  async claim(intent, body) {
    if (this.#held || !Buffer.isBuffer(body)) ledgerFailure('ledger-held')
    validateIntent(intent, this.#enrollment)
    const key = operationKey(this.#scope, intent)
    if (this.#attempted.has(key)) ledgerFailure('ledger-claim-already-attempted')
    this.#attempted.add(key)
    const run = await this.#verifyRun()
    await this.#tagSource(intent.replaces !== undefined || Boolean(this.#retainedBeta1Fence))
    const state = await this.#readState(undefined, 'before-claim')
    await this.#checkPrerequisites(state, intent, body)
    if (this.#retainedBeta1Fence) {
      if (state.head !== this.#retainedBeta1Fence.head) ledgerFailure('ledger-retained-beta1-head-drift')
      await this.#verifyRetainedBeta1Writer(run, state)
    }
    if (intent.replaces !== undefined) await this.#verifyDeletedDraft(run)
    else await this.#verifyRecovery(state, key, run)
    // A retry can outlast the external checks. Refresh them before reading the final pair again.
    const checkFence = this.#writeFence && (remaining => this.#writeFence.check(intent, [...state.claims.values()], remaining))
    if (checkFence && (await this.#readState(undefined, 'before-reservation', checkFence)).head !== state.head) {
      ledgerFailure('ledger-write-fence-head-drift')
    }
    this.#assertTransitionCapacity(state.sequence)
    // The verified reservation survives an uncertain claim append, even when that append never becomes visible.
    const reservation = await this.#append(state, { type: 'reservation', scope: this.#scope, workflow: this.#workflow,
      invocationId: this.#invocationId, operationKey: key, request: intent }, intent)
    const reserved = reservation.state.claims.get(key)
    if (!reserved || reserved.reservationCommitOid !== reservation.commitOid || reserved.commitOid
        || reserved.record.invocationId !== this.#invocationId) ledgerFailure('ledger-reservation-not-owned')
    const appended = await this.#append(reservation.state, { type: 'claim', reservationCommitOid: reservation.commitOid,
      invocationId: this.#invocationId, operationKey: key }, intent)
    const owned = appended.state.claims.get(key)
    if (!owned || owned.commitOid !== appended.commitOid || owned.receipt || owned.record.request.digest !== intent.digest) {
      this.#held = true
      ledgerFailure('ledger-claim-not-owned')
    }
    if (this.#writeFence) {
      try {
        if ((await this.#readState(undefined, 'post-claim', checkFence)).head !== appended.commitOid) ledgerFailure('ledger-write-fence-head-drift')
      } catch (error) {
        this.#held = true
        throw error
      }
    }
    const grant = grantAfterCommittedClaim(intent, { committed: true, kind: 'createCommitOnBranch',
      intentDigest: intent.digest, expectedHeadOid: reservation.commitOid, commitOid: appended.commitOid })
    Object.assign(sendGrants.get(grant), { issuer: this, key, claimCommitOid: appended.commitOid, completed: false })
    return grant
  }

  async complete(grant, receipt) {
    const entry = sendGrants.get(grant)
    if (this.#held || entry?.issuer !== this || !entry.used || entry.completed) ledgerFailure('ledger-completion-grant-invalid')
    const state = await this.#readState(undefined, 'before-receipt')
    const claim = state.claims.get(entry.key)
    if (!claim || claim.receipt || claim.commitOid !== entry.claimCommitOid
        || claim.record.invocationId !== this.#invocationId
        || canonicalJSON(claim.record.workflow) !== canonicalJSON(this.#workflow)
        || canonicalJSON(claim.record.scope) !== canonicalJSON(this.#scope)) ledgerFailure('ledger-completion-claim-invalid')
    validateReceipt(receipt, claim.record)
    const appended = await this.#append(state, { type: 'receipt', operationKey: entry.key, claimCommitOid: entry.claimCommitOid, receipt }, claim.record.request)
    if (canonicalJSON(appended.state.claims.get(entry.key)?.receipt) !== canonicalJSON(receipt)) ledgerFailure('ledger-completion-readback-invalid')
    entry.completed = true
  }

  async hold() {
    // Leave any transition claim unresolved. Preparatory writes stop this invocation without manufacturing a receipt.
    this.#held = true
  }
}
