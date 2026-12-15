import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { METADATA_BRANCH, PRODUCTION_RELEASE_REPOSITORY as REPOSITORY, UNSIGNED_WINDOWS_NOTICE } from './update-channel-contract.mjs'

const FIRST = '0.19.1-beta.1'
const SECOND = '0.19.1-beta.2'
const EMPTY_FEED = {version:'0.0.0', platforms:{}}
export const firstBetaPublicationDigest = notes => createHash('sha256').update(JSON.stringify({
  draft:false, prerelease:true, make_latest:'false',
  ...(typeof notes === 'string' && notes.startsWith(UNSIGNED_WINDOWS_NOTICE) ? {body:notes} : {}),
})).digest('hex')

export const isBetaFirstTag = tag => tag === `v${FIRST}` || tag === `v${SECOND}`
export const isProductionBetaFirstTag = (repository, tag) => repository === REPOSITORY && isBetaFirstTag(tag)

export function verifyBetaFirstLatest(latest) {
  if (latest?.tag_name !== 'v0.19.0' || latest.draft !== false || latest.prerelease !== false) {
    throw new Error('Beta-first requires Stable 0.19.0 to remain latest')
  }
}

export async function verifyBetaFirstState(client, version, current, feed, {parent, stateDigest, betaDigest}) {
  if (current?.bridge) throw new Error('Beta-first is closed once a Stable bridge is recorded')
  if (version === FIRST && isDeepStrictEqual(current, {paused:false, beta:null, packages:{}})
      && isDeepStrictEqual(feed, EMPTY_FEED)) return
  if (version !== SECOND || feed?.version !== FIRST
      || !isDeepStrictEqual(current, {paused:false, beta:feed, packages:{'0.19.65':FIRST}, watermark:FIRST})) {
    throw new Error('Unexpected Beta-first metadata state or release order')
  }
  // The ref receipt binds the feed bytes. For the unsigned Beta, the publish receipt must also bind the warning in those bytes.
  const receipts = await client.metadataReceipts(`v${FIRST}`)
  const digest = firstBetaPublicationDigest(feed.notes)
  const publicRelease = receipts.find(({record, receipt}) =>
    record.request.path === `/repos/${REPOSITORY}/releases/${receipt.id}`
    && record.request.bodySha256 === digest
    && record.request.publication?.mode === 'advance' && record.request.publication.bridgeVersion === null
    && record.request.publication.stateDigest === stateDigest && record.request.publication.betaDigest === betaDigest)
  const advance = receipts.find(({record, receipt}) =>
    record.request.path === `/repos/${REPOSITORY}/git/refs/heads/${METADATA_BRANCH}` && receipt.sha === parent)
  if (!publicRelease || !advance) throw new Error('Beta-first requires the recorded beta.1 publication and metadata advance')
}
