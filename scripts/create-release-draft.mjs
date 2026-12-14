import { appendFileSync, readFileSync, lstatSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findRelease } from './rename-release-assets.js'
import { productionClient, assertMetadataContinuation } from './release-production.mjs'
import { releaseIdentity } from './update-channel-contract.mjs'

export async function createReleaseDraft(client, tag, notes, { resumeMetadata = false } = {}) {
  const identity = releaseIdentity(tag)
  const payload = { tag_name: tag, name: `Fluux Messenger ${tag}`, body: notes,
    draft: true, prerelease: identity.kind !== 'stable', make_latest: 'false' }
  let release = await client.ownedRelease()
  assertMetadataContinuation(release, resumeMetadata)
  if (!release) {
    // Discovery can block an unsafe second creator; it can never supply ownership.
    if (await findRelease(client, tag)) throw new Error('Existing release has no journal ownership')
    release = await client('/releases', 'POST', payload)
  } else if (release.name !== payload.name || release.body !== notes || release.prerelease !== payload.prerelease) {
    throw new Error('Owned release content changed')
  }
  return { releaseId: release.id, prerelease: payload.prerelease, alreadyPublished: !release.draft }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = realpathSync(process.env.RELEASE_SOURCE_DIRECTORY || '.')
    const notes = resolve(root, 'RELEASE_NOTES.md')
    if (!lstatSync(notes).isFile() || !realpathSync(notes).startsWith(root + sep)) throw new Error('Release notes must be a regular source file')
    const result = await createReleaseDraft(productionClient('creator'), process.env.RELEASE_TAG, readFileSync(notes, 'utf8'), {
      resumeMetadata: process.env.DESKTOP_UPDATE_METADATA_CONTINUATION === 'true',
    })
    appendFileSync(process.env.GITHUB_OUTPUT, `release_id=${result.releaseId}\nis_prerelease=${result.prerelease}\nalready_published=${result.alreadyPublished}\n`)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
