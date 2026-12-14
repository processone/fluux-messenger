import { isDeepStrictEqual } from 'node:util'
import { PLATFORMS } from './update-channel-contract.mjs'

const REPOSITORY = 'processone/fluux-messenger'
const FIRST = '0.19.1-beta.1'
const SECOND = '0.19.1-beta.2'
const FIRST_PACKAGES = {'0.19.65': FIRST}
const EMPTY_FEED = {version:'0.0.0', platforms:{}}
const FEED_PLATFORMS = {...PLATFORMS, 'windows-x86_64': PLATFORMS['windows-x86_64-msi']}

export function assertBetaFirstScope(repository, tag) {
  if (repository !== REPOSITORY || ![`v${FIRST}`, `v${SECOND}`].includes(tag)) {
    throw new Error('Beta-first is restricted to the production repository and two reviewed tags')
  }
}

export function verifyBetaFirstState(repository, version, current, feed, latest) {
  assertBetaFirstScope(repository, `v${version}`)
  if (latest?.tag_name !== 'v0.19.0' || latest.draft !== false || latest.prerelease !== false) {
    throw new Error('Beta-first requires Stable 0.19.0 to remain latest')
  }
  if (current?.bridge) throw new Error('Beta-first is closed once a Stable bridge is recorded')
  if (version === FIRST && isDeepStrictEqual(current, {paused:false, beta:null, packages:{}})
      && isDeepStrictEqual(feed, EMPTY_FEED)) return
  if (version === SECOND && feed?.version === FIRST && typeof feed.notes === 'string' && typeof feed.pub_date === 'string'
      && feed.platforms && Object.keys(feed.platforms).length === Object.keys(FEED_PLATFORMS).length
      && isDeepStrictEqual(current, {paused:false, beta:feed, packages:FIRST_PACKAGES, watermark:FIRST})
      && Object.entries(FEED_PLATFORMS).every(([platform, suffix]) => {
        const asset = feed?.platforms?.[platform]
        return asset?.url === `https://github.com/${REPOSITORY}/releases/download/v${FIRST}/Fluux-Messenger_${FIRST}${suffix}`
          && typeof asset.signature === 'string' && asset.signature.length > 0
      })) return
  throw new Error('Unexpected Beta-first metadata state or release order')
}
