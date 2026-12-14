import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { METADATA_BRANCH } from './update-channel-contract.mjs'

const REPOSITORY = 'processone/fluux-messenger'
const FIRST = '0.19.1-beta.1'
const SECOND = '0.19.1-beta.2'
const EMPTY_FEED = {version:'0.0.0', platforms:{}}
const PRERELEASE_DIGEST = createHash('sha256')
  .update(JSON.stringify({draft:false, prerelease:true, make_latest:'false'})).digest('hex')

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
  // The protected ref receipt identifies the exact commit installed by beta.1, not a compatible-looking offer.
  const receipts = await client.metadataReceipts(`v${FIRST}`)
  const publicRelease = receipts.find(({record, receipt}) =>
    record.request.path === `/repos/${REPOSITORY}/releases/${receipt.id}`
    && record.request.bodySha256 === PRERELEASE_DIGEST
    && record.request.publication?.mode === 'advance' && record.request.publication.bridgeVersion === null
    && record.request.publication.stateDigest === stateDigest && record.request.publication.betaDigest === betaDigest)
  const advance = receipts.find(({record, receipt}) =>
    record.request.path === `/repos/${REPOSITORY}/git/refs/heads/${METADATA_BRANCH}` && receipt.sha === parent)
  if (!publicRelease || !advance) throw new Error('Beta-first requires the recorded beta.1 publication and metadata advance')
}
