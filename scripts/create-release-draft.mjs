import { appendFileSync, readFileSync } from 'node:fs'
import { githubClient, findRelease } from './rename-release-assets.js'
import { releaseIdentity } from './update-channel-contract.mjs'

const tag = process.env.RELEASE_TAG
const identity = releaseIdentity(tag)
const client = githubClient(process.env.GITHUB_TOKEN)
const release = await findRelease(client, tag)
if (!release) await client('/releases', 'POST', {
  tag_name: tag, name: `Fluux Messenger ${tag}`, body: readFileSync('RELEASE_NOTES.md', 'utf8'),
  draft: true, prerelease: identity.kind !== 'stable', make_latest: 'false',
})
appendFileSync(process.env.GITHUB_OUTPUT, `is_prerelease=${identity.kind !== 'stable'}\nalready_published=${Boolean(release && !release.draft)}\n`)
