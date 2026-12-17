import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { checkedReleaseSource } from './release-source.mjs'
import { DELETED_BETA_DRAFT, effectiveDraftClaim, gitTree, ProtectedReleaseLedger, releaseWriteIntent, sendReleaseWrite } from './release-write-transport.mjs'
import { allowsUnsignedWindowsInstallers, matchesReleasePublicationNotes, releaseAssets, releaseIdentity, releaseProducers, repositoryUrl, requiresAndroidRelease, unsignedWindowsReleaseNotes, withoutUnsignedWindowsNotice, workflowRepository } from './update-channel-contract.mjs'
import { isProductionBetaFirstTag, legacyBetaFirstUnsignedNotes, matchesBetaFirstPublicationNotes } from './beta-first-publisher.mjs'
import reviewedEnrollment from './release-ledger-enrollment.json' with { type: 'json' }

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const id = value => Number.isSafeInteger(value) && value > 0
const fail = message => { throw new Error(message) }

export function assertMetadataContinuation(release, resumeMetadata) {
  if (resumeMetadata && (!release || release.draft !== false)) fail('Metadata continuation requires an owned published release')
}

export { checkedReleaseSource }

export function readTaggedReleaseNotes(env = process.env) {
  const root = realpathSync(env.RELEASE_SOURCE_DIRECTORY || '.')
  const notes = resolve(root, 'RELEASE_NOTES.md')
  if (!lstatSync(notes).isFile() || !realpathSync(notes).startsWith(root + sep)) fail('Release notes must be a regular source file')
  return readFileSync(notes, 'utf8')
}

export function assertTaggedReleaseNotes(release, notes, tag, repository) {
  if (typeof notes !== 'string') fail('Tagged release notes missing')
  if (release.body === notes) return
  if (release.draft === false) {
    if (release.body === withoutUnsignedWindowsNotice(notes)) return
    if (allowsUnsignedWindowsInstallers(tag, repository) && release.body === unsignedWindowsReleaseNotes(notes)) return
    // Previously published Beta notes still bind the prefix in their publication receipt.
    if (isProductionBetaFirstTag(repository, tag) && release.body === legacyBetaFirstUnsignedNotes(notes)) return
  }
  fail('Owned release content changed')
}

export function productionClient(producer, env = process.env, source = checkedReleaseSource(env), enrollment = reviewedEnrollment, retainedBeta1Fence, writeFence) {
  const repository = workflowRepository(env.GITHUB_REPOSITORY)
  const tag = env.RELEASE_TAG
  releaseIdentity(tag)
  if (env.DESKTOP_UPDATE_METADATA_CONTINUATION === 'true'
      && repository === DELETED_BETA_DRAFT.repository && tag === DELETED_BETA_DRAFT.tag
      && (!oid(env.DESKTOP_UPDATE_METADATA_WRITER) || env.DESKTOP_UPDATE_METADATA_WRITER !== env.GITHUB_WORKFLOW_SHA)) {
    fail('Metadata continuation requires the exact approved writer SHA')
  }
  if (!enrollment) fail('Reviewed release ledger enrollment required')
  if (typeof enrollment !== 'object' || enrollment.repository !== repository || String(enrollment.repositoryId) !== env.GITHUB_REPOSITORY_ID
      || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT || '')) fail('Release ledger context mismatch')
  const scope = { repositoryId: enrollment.repositoryId, tag, source, runId: env.GITHUB_RUN_ID,
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT), producer }
  const workflow = { ref: env.GITHUB_WORKFLOW_REF, sha: env.GITHUB_WORKFLOW_SHA, job: env.GITHUB_JOB }
  const journal = new ProtectedReleaseLedger({ enrollment, scope, workflow, token: env.GITHUB_TOKEN, retainedBeta1Fence, writeFence,
    replaceDeletedDraft: producer === 'creator' && env.REPLACE_DELETED_BETA_DRAFT === 'true' })
  return githubClient(env.GITHUB_TOKEN, repository, { journal, scope })
}

export function githubClient(token, repository = workflowRepository(), { journal, scope, readTimeout = () => 60_000 } = {}) {
  repository = workflowRepository(repository)
  async function read(url, binary, optional) {
    const headers = { Authorization: `Bearer ${token}`, Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
    let response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(readTimeout()) })
    if (binary && response.status === 302) {
      const target = new URL(response.headers.get('location'))
      if (target.protocol !== 'https:' || target.username || target.password
          || !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(target.hostname)) fail('Asset redirect refused')
      // A signed download URL is not given the repository credential and is never retained as a receipt.
      response = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(readTimeout()) })
    }
    if (response.status === 404 && optional) return null
    if (!response.ok) fail(`Release read failed: ${response.status}`)
    if (binary) return Buffer.from(await response.arrayBuffer())
    return response.json()
  }
  let slimUploads, sealedDraft
  const assetSnapshot = release => JSON.stringify(release.assets.map(({id, name, size, state, url, digest}) =>
    [id, name, size, state, url, digest]).sort(([a], [b]) => a - b))
  const request = async (path, method = 'GET', body, binary = false, optional = false, publication, replaces, { slim, inventory, preparatory, includeReceipt } = {}) => {
    const url = path.startsWith('https://') ? path : `https://api.github.com/repos/${repository}${path}`
    repositoryUrl(url, repository, url.startsWith('https://uploads.github.com/') ? 'uploads.github.com' : 'api.github.com')
    if (method === 'GET') return read(url, binary, optional)
    if (!journal || !scope) fail('Journal-backed release writer required')
    const bytes = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
    const target = new URL(url)
    const route = target.pathname.slice(`/repos/${repository}/`.length)
    const verifyResponse = ({ status, body: value }) => {
        if (status !== (method === 'POST' ? 201 : method === 'DELETE' ? 204 : 200)) fail('Release write status mismatch')
        const targetId = /^releases\/(?:assets\/)?([1-9][0-9]*)$/.exec(route)?.[1]
        if (method === 'DELETE') return { kind: 'asset-delete', id: Number(targetId) }
        if (route.startsWith('releases')) {
          if (!id(value?.id) || targetId && value.id !== Number(targetId)) fail('Release write identity mismatch')
          if (route === 'releases' || /^releases\/[1-9][0-9]*$/.test(route)) {
            if (value.tag_name !== scope.tag || value.draft !== body.draft || value.prerelease !== body.prerelease
                || method === 'PATCH' && Object.hasOwn(body, 'body') && value.body !== body.body) fail('Release write fields mismatch')
            if (replaces && (value.id === DELETED_BETA_DRAFT.id || value.name !== body.name || value.body !== body.body
                || value.published_at !== null || !Array.isArray(value.assets) || value.assets.length !== 0
                || value.upload_url !== `https://uploads.github.com/repos/${repository}/releases/${value.id}/assets{?name,label}`)) {
              fail('Replacement draft response mismatch')
            }
            return { kind: 'release', id: value.id }
          }
          if (method === 'POST' && (value.name !== target.searchParams.get('name') || value.size !== bytes.length || value.state !== 'uploaded')
              || method === 'PATCH' && value.name !== body.name) fail('Asset write fields mismatch')
          return { kind: 'asset', id: value.id }
        }
        if (route === 'git/blobs') {
          const content = Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8')
          const expected = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
          if (value?.sha !== expected) fail('Metadata blob mismatch')
          return { kind: 'blob', sha: value.sha }
        }
        if (route === 'git/trees') {
          if (!oid(value?.sha) || !Array.isArray(value.tree) || value.truncated === true) fail('Metadata tree response missing')
          for (const entry of body.tree) {
            const written = value.tree.find(item => item.path === entry.path)
            const content = Buffer.from(entry.content)
            const expected = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
            if (!written || written.sha !== expected || written.mode !== entry.mode || written.type !== entry.type) fail('Metadata tree content mismatch')
          }
          return { kind: 'tree', sha: value.sha }
        }
        if (route === 'git/commits') {
          if (!oid(value?.sha) || value.tree?.sha !== body.tree || value.message !== body.message
              || JSON.stringify(value.parents?.map(parent => parent.sha)) !== JSON.stringify(body.parents)) fail('Metadata commit mismatch')
          return { kind: 'commit', sha: value.sha }
        }
        if (route.startsWith('git/refs')) {
          if (value?.ref !== 'refs/heads/desktop-update-metadata' || value.object?.type !== 'commit' || value.object.sha !== body.sha) fail('Metadata reference mismatch')
          return { kind: 'ref', sha: value.object.sha }
        }
        fail('Release write route unsupported')
    }
    if (!preparatory && method === 'POST' && ['git/blobs', 'git/trees', 'git/commits'].includes(route)) {
      const intent = releaseWriteIntent({ repository, url, method, body: bytes })
      const known = (await client.records()).find(claim => claim.record.request.digest === intent.digest)
      if (known) {
        // A saved completion receipt owns the immutable object; matching remote bytes alone cannot authorize recovery.
        const value = await client(`/${route}/${known.receipt.sha}`)
        verifyResponse({ status: 201, body: value })
        if (value.sha !== known.receipt.sha) fail('Owned metadata object mismatch')
        if (route === 'git/trees' && repository === DELETED_BETA_DRAFT.repository && scope.tag === DELETED_BETA_DRAFT.tag) {
          // The first Beta parent has exactly these two files; a reused tree must not carry any other change.
          if (value.truncated !== false || value.tree.length !== 2) fail('Owned Beta metadata tree mismatch')
          const entries = ['beta.json', 'state.json'].map(name => {
            const entry = value.tree.find(item => item.path === name)
            if (!entry || entry.mode !== '100644' || entry.type !== 'blob' || !oid(entry.sha)) fail('Owned Beta metadata tree mismatch')
            return {name, mode:entry.mode, oid:entry.sha}
          })
          if (gitTree(entries) !== known.receipt.sha) fail('Owned Beta metadata tree mismatch')
        }
        return value
      }
    }
    const result = await sendReleaseWrite({ repository, url, method, body: bytes, token, journal, publication, replaces, slim, inventory, preparatory,
      contentType: Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json',
      verifyResponse })
    return includeReceipt ? result : result.body
  }
  const client = (path, method, body, binary, optional, publication) => request(path, method, body, binary, optional, publication)
  client.createSlimDraft = body => request('/releases', 'POST', body, false, false, undefined, undefined, {slim:true})
  client.slimDraft = async () => {
    const draft = effectiveDraftClaim(await client.records())
    return draft?.record.request.slim ? draft : null
  }
  client.beginSlimUploads = async () => {
    const draft = await client.slimDraft()
    const release = await client.ownedRelease()
    if (!draft || release?.draft !== true || release.assets.length !== 0 || slimUploads) {
      fail(`Draft ${draft?.receipt.id ?? 'unknown'} must be empty; reconcile it against run ${draft?.record.scope.runId ?? 'unknown'} before any writes`)
    }
    try { await journal.openSlimUploads(release.id) } catch (error) {
      fail(`Draft ${release.id} requires original run ${draft.record.scope.runId} and proof no earlier attempt reached uploads; reconcile before any writes (${error.code ?? error.message})`)
    }
    slimUploads = { release, draft, files:new Map() }
  }
  client.prepareSlimMetadata = (kind, body) => {
    if (!['trees', 'commits'].includes(kind)) fail('Unsupported metadata preparation')
    return request(`/git/${kind}`, 'POST', body, false, false, undefined, undefined, {preparatory:true})
  }
  client.publishSlimRelease = async (release, payload, disposition) => {
    const current = await client.ownedRelease()
    if (!current?.draft || !sealedDraft || sealedDraft.id !== release.id || current.id !== release.id
        || sealedDraft.assets !== assetSnapshot(current) || sealedDraft.body !== current.body) fail('Verified draft inventory changed before publication')
    const inventory = sealedDraft.seal
    return request(`/releases/${release.id}`, 'PATCH', payload, false, false, disposition, undefined, {inventory})
  }
  client.replaceDeletedDraft = body => request('/releases', 'POST', body, false, false, undefined, DELETED_BETA_DRAFT.receiptOid)
  client.repository = repository
  client.scope = scope && Object.freeze({ ...scope })
  const verifiedLedger = async fresh => {
    if (!journal || !scope) fail('Journal-backed release writer required')
    const state = await journal.inspect({ fresh })
    if (state.claims.some(claim => !claim.receipt)) fail('Release journal has an unresolved operation')
    return state
  }
  client.verifiedLedger = () => verifiedLedger(true)
  client.assertTransitionCapacity = () => journal.assertTransitionCapacity()
  const verifiedClaims = async () => (await verifiedLedger(false)).claims
  client.records = async () => {
    const records = (await verifiedClaims()).filter(claim => claim.record.scope.tag === scope.tag)
    if (records.some(claim => claim.record.scope.source !== scope.source)) fail('Release source changed')
    return records
  }
  client.metadataReceipts = async tag => (await verifiedClaims()).filter(({record}) =>
    record.scope.tag === tag && record.scope.producer === 'publisher' && record.request.method === 'PATCH')
  const publicationReceipt = (records, releaseId) => records.find(({record, receipt}) =>
    record.scope.producer === 'publisher' && record.request.method === 'PATCH'
    && record.request.path === `/repos/${repository}/releases/${releaseId}` && receipt.id === releaseId)
  client.ownedRelease = async ({ replaceDeletedDraft = false } = {}) => {
    const records = await client.records()
    const creator = effectiveDraftClaim(records)
    const replacing = replaceDeletedDraft && creator?.record.request.replaces === undefined
    if (replacing && creator?.receipt.id !== DELETED_BETA_DRAFT.id) fail('Original draft receipt required')
    if (!creator) return null
    const release = await client(`/releases/${creator.receipt.id}`, 'GET', undefined, false, replacing)
    if (replacing) {
      if (release !== null) fail('Original draft is still visible')
      return null
    }
    if (release.id !== creator.receipt.id || release.tag_name !== scope.tag || !Array.isArray(release.assets)) fail('Owned release mismatch')
    if (!release.draft) {
      const publication = publicationReceipt(records, release.id)
      if (!publication) fail('Publication receipt missing')
      const digest = publication.record.request.bodySha256
      const notesMatch = isProductionBetaFirstTag(repository, scope.tag)
        ? matchesBetaFirstPublicationNotes(digest, release.body)
        : matchesReleasePublicationNotes(digest, releaseIdentity(scope.tag).kind !== 'stable', release.body,
          {allowBodyless:!creator.record.request.slim})
      if (!notesMatch) fail('Owned release notes do not match publication receipt')
    }
    repositoryUrl(release.upload_url.replace('{?name,label}', ''), repository, 'uploads.github.com')
    if (new URL(release.upload_url.replace('{?name,label}', '')).pathname !== `/repos/${repository}/releases/${release.id}/assets`) fail('Owned release upload URL mismatch')
    for (const asset of release.assets) {
      if (asset.url !== `https://api.github.com/repos/${repository}/releases/assets/${asset.id}`) fail('Owned asset URL mismatch')
      if (creator.record.request.slim) {
        if (!id(asset.id) || !id(asset.size) || asset.state !== 'uploaded') fail('Unverified release asset')
        continue
      }
      const upload = records.find(claim => claim.record.request.host === 'uploads.github.com' && claim.receipt.id === asset.id)
      if (!upload || upload.record.request.bytes !== asset.size || asset.state !== 'uploaded') fail('Unowned release asset')
      const original = new URL(`https://${upload.record.request.host}${upload.record.request.path}`).searchParams.get('name')
      if (asset.name !== original && !records.some(claim => claim.receipt.id === asset.id
          && claim.record.request.method === 'PATCH' && claim.record.request.path === `/repos/${repository}/releases/assets/${asset.id}`
          && claim.record.request.bodySha256 === sha256(Buffer.from(JSON.stringify({ name: asset.name }))))) fail('Asset rename receipt missing')
    }
    return release
  }
  client.uploadOwned = async (name, bytes) => {
    if (slimUploads) {
      const {release, draft, files} = slimUploads
      if (!Buffer.isBuffer(bytes) || files.has(name)) fail('Duplicate or invalid slim upload')
      let response
      try {
        response = await request(release.upload_url.replace('{?name,label}', `?name=${encodeURIComponent(name)}`),
          'POST', bytes, false, false, undefined, undefined, {preparatory:true, includeReceipt:true})
        const {body:asset} = response
        if (asset.url !== `https://api.github.com/repos/${repository}/releases/assets/${asset.id}`
            || !(await client(asset.url, 'GET', undefined, true)).equals(bytes)) fail('Owned asset readback mismatch')
        files.set(name, {id:asset.id, size:bytes.length, digest:sha256(bytes)})
        return asset
      } catch (error) {
        await journal.hold()
        const status = response?.receipt.status ?? error.status
        const requestId = response?.receipt.requestId ?? error.requestId
        const provider = [error.code ?? error.message, status && `HTTP ${status}`,
          requestId && `request ${requestId}`].filter(Boolean).join(', ')
        fail(`Upload stopped for draft ${release.id}, run ${draft.record.scope.runId}, upload attempt ${scope.runAttempt}; reconcile before any writes: ${name} (${provider})`)
      }
    }
    const release = await client.ownedRelease()
    if (!release || !Buffer.isBuffer(bytes)) fail('Owned release and bytes required')
    const records = await client.records()
    const known = records.find(claim => claim.record.request.host === 'uploads.github.com'
      && new URL(`https://${claim.record.request.host}${claim.record.request.path}`).searchParams.get('name') === name)
    if (known) {
      if (known.record.request.bytes !== bytes.length || known.record.request.bodySha256 !== sha256(bytes)) fail('Owned asset bytes changed')
      const asset = release.assets.find(item => item.id === known.receipt.id)
      if (!asset || !(await client(asset.url, 'GET', undefined, true)).equals(bytes)) fail('Owned asset readback mismatch')
      return asset
    }
    if (!release.draft || release.assets.some(asset => asset.name === name)) fail('Asset is immutable or unowned')
    const asset = await client(release.upload_url.replace('{?name,label}', `?name=${encodeURIComponent(name)}`), 'POST', bytes)
    if (asset.url !== `https://api.github.com/repos/${repository}/releases/assets/${asset.id}`
        || !(await client(asset.url, 'GET', undefined, true)).equals(bytes)) fail('Owned asset readback mismatch')
    return asset
  }
  client.verifyInventory = async (release, { canonical = false, publisher = false, onVerified } = {}) => {
    const records = await client.records()
    const creator = effectiveDraftClaim(records)
    if (creator?.record.request.slim) {
      const producerNames = Object.keys(releaseProducers(scope.tag, repository)).flatMap(producer =>
        releaseAssets(producer, scope.tag, repository).map(asset => asset.finalName))
      const names = publisher ? producerNames.concat(releaseAssets('publisher', scope.tag, repository).map(asset => asset.finalName)) : producerNames
      if (release.assets.length !== names.length || new Set(release.assets.map(asset => asset.name)).size !== names.length
          || new Set(release.assets.map(asset => asset.id)).size !== names.length) fail('Release inventory incomplete or ambiguous')
      const inventory = []
      for (const name of names.sort()) {
        const asset = release.assets.find(entry => entry.name === name)
        if (!asset || asset.state !== 'uploaded' || !id(asset.size) || !id(asset.id)
            || asset.url !== `https://api.github.com/repos/${repository}/releases/assets/${asset.id}`) fail('Required asset identity mismatch')
        const bytes = await client(asset.url, 'GET', undefined, true)
        const digest = sha256(bytes)
        if (bytes.length !== asset.size) fail('Delivered asset digest mismatch')
        if (release.draft) {
          const sent = slimUploads?.files.get(name)
          if (slimUploads?.release.id !== release.id || sent?.id !== asset.id || sent.size !== asset.size || sent.digest !== digest) {
            fail('Delivered asset does not match this publisher invocation')
          }
        }
        inventory.push([name, asset.id, bytes.length, digest])
        onVerified?.(asset, bytes)
      }
      const seal = sha256(Buffer.from(JSON.stringify(inventory)))
      if (release.draft && publisher) sealedDraft = {id:release.id, body:release.body, assets:assetSnapshot(release), seal}
      if (!release.draft && publicationReceipt(records, release.id)?.record.request.inventory !== seal) fail('Published inventory seal mismatch')
      return seal
    }
    let producers = Object.keys(releaseProducers(scope.tag, repository))
    const android = records.filter(({record}) => record.scope.producer === 'android-arm64')
    if (!requiresAndroidRelease(scope.tag, repository) && android.length) fail('Unexpected Android receipts for desktop-only release')
    if (release.draft === false) {
      const publication = publicationReceipt(records, release.id)
      if (!publication) fail('Publication receipt missing')
      if (android.some(({record}) => record.sequence >= publication.record.sequence)) fail('Android upload outside publication lineage')
      // A sealed desktop-only publication can resume metadata; a missing delivered APK cannot change its lineage.
      if (!android.length) producers = producers.filter(producer => producer !== 'android-arm64')
    }
    const expected = producers.flatMap(producer => releaseAssets(producer, scope.tag, repository).map(asset => ({ ...asset, producer })))
    const generated = releaseAssets('publisher', scope.tag, repository)
    if (publisher) expected.push(...generated.map(asset => ({ ...asset, producer: 'publisher' })))
    const generatedNames = new Set(generated.map(asset => asset.name))
    const actual = publisher ? release.assets : release.assets.filter(asset => !generatedNames.has(asset.name))
    if (actual.length !== expected.length || new Set(release.assets.map(asset => asset.id)).size !== release.assets.length) fail('Release inventory incomplete or ambiguous')
    for (const item of expected) {
      const uploads = records.filter(claim => claim.record.scope.producer === item.producer
        && claim.record.request.host === 'uploads.github.com'
        && new URL(`https://${claim.record.request.host}${claim.record.request.path}`).searchParams.get('name') === item.name)
      if (uploads.length !== 1) fail('Required asset ownership missing')
      const known = uploads[0]
      const asset = actual.find(asset => asset.id === known.receipt.id)
      if (!asset || asset.name !== item.finalName && (canonical || asset.name !== item.name)) fail('Required asset identity mismatch')
      const bytes = await client(asset.url, 'GET', undefined, true)
      if (bytes.length !== known.record.request.bytes || sha256(bytes) !== known.record.request.bodySha256) fail('Delivered asset digest mismatch')
      onVerified?.(asset, bytes)
    }
  }
  return client
}
