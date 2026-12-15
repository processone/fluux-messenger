import { appendFileSync, readFileSync, lstatSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findRelease } from './rename-release-assets.js'
import { productionClient, assertMetadataContinuation, checkedReleaseSource } from './release-production.mjs'
import { allowsUnsignedWindowsInstallers, publishedReleaseNotes, releaseIdentity, requiresAndroidRelease } from './update-channel-contract.mjs'
import { assertAndroidReleaseRef, assertProtectedReleaseRef } from './android-release-run.mjs'

export async function createReleaseDraft(client, tag, notes, { resumeMetadata = false, beforeDraft } = {}) {
  const identity = releaseIdentity(tag)
  const payload = { tag_name: tag, name: `Fluux Messenger ${tag}`, body: notes,
    draft: true, prerelease: identity.kind !== 'stable', make_latest: 'false' }
  let release = await client.ownedRelease()
  assertMetadataContinuation(release, resumeMetadata)
  // Only a receipt-owned publication may use the pre-Android recovery path.
  if (release?.draft !== false) await beforeDraft?.()
  if (!release) {
    // Discovery can block an unsafe second creator; it can never supply ownership.
    if (await findRelease(client, tag)) throw new Error('Existing release has no journal ownership')
    release = await client('/releases', 'POST', payload)
  } else {
    // The creation receipt binds the original body. Only publication adds the Windows notice.
    const expectedNotes = release.draft ? notes : publishedReleaseNotes(notes, tag, client.repository)
    if (release.name !== payload.name || release.body !== expectedNotes || release.prerelease !== payload.prerelease) {
      throw new Error('Owned release content changed')
    }
  }
  return { releaseId: release.id, prerelease: payload.prerelease, alreadyPublished: !release.draft }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = realpathSync(process.env.RELEASE_SOURCE_DIRECTORY || '.')
    const notes = resolve(root, 'RELEASE_NOTES.md')
    if (!lstatSync(notes).isFile() || !realpathSync(notes).startsWith(root + sep)) throw new Error('Release notes must be a regular source file')
    const env = process.env
    const source = checkedReleaseSource(env)
    const client = productionClient('creator', env, source)
    const androidRequired = requiresAndroidRelease(env.RELEASE_TAG, client.repository)
    let mode = ''
    const result = await createReleaseDraft(client, env.RELEASE_TAG, readFileSync(notes, 'utf8'), {
      resumeMetadata: env.DESKTOP_UPDATE_METADATA_CONTINUATION === 'true',
      async beforeDraft() {
        if (!androidRequired) return assertProtectedReleaseRef(client, env, source)
        mode = env.ANDROID_SIGNING_MODE || 'github'
        if (!['github', 'offline'].includes(mode)) throw new Error('Unsupported Android signing mode')
        await assertAndroidReleaseRef(client, env, source)
      },
    })
    const allowUnsignedWindows = allowsUnsignedWindowsInstallers(env.RELEASE_TAG, client.repository)
    appendFileSync(env.GITHUB_OUTPUT, `release_id=${result.releaseId}\nis_prerelease=${result.prerelease}\nalready_published=${result.alreadyPublished}\nrelease_commit=${source}\nandroid_required=${androidRequired}\nandroid_signing_mode=${mode}\nallow_unsigned_windows=${allowUnsignedWindows}\n`)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
