import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findRelease } from './rename-release-assets.js'
import { productionClient, assertMetadataContinuation, checkedReleaseSource, assertTaggedReleaseNotes, readTaggedReleaseNotes } from './release-production.mjs'
import { allowsUnsignedWindowsInstallers, releaseIdentity, requiresAndroidRelease } from './update-channel-contract.mjs'
import { assertAndroidReleaseRef, assertProtectedReleaseRef } from './android-release-run.mjs'
import { DELETED_BETA_DRAFT } from './release-write-transport.mjs'

export async function createReleaseDraft(client, tag, notes, { resumeMetadata = false, replaceDeletedDraft = false, slim = false, beforeDraft } = {}) {
  if (replaceDeletedDraft && (resumeMetadata || client.repository !== DELETED_BETA_DRAFT.repository
      || tag !== DELETED_BETA_DRAFT.tag || client.scope?.source !== DELETED_BETA_DRAFT.source)) {
    throw new Error('Deleted draft replacement is not available for this release or mode')
  }
  const identity = releaseIdentity(tag)
  const payload = { tag_name: tag, name: `Fluux Messenger ${tag}`, body: notes,
    draft: true, prerelease: identity.kind !== 'stable', make_latest: 'false' }
  let release = await client.ownedRelease({ replaceDeletedDraft })
  assertMetadataContinuation(release, resumeMetadata)
  // Only a receipt-owned publication may use the pre-Android recovery path.
  if (release?.draft !== false) await beforeDraft?.()
  if (!release && replaceDeletedDraft) {
    release = await client.replaceDeletedDraft(payload)
  } else if (!release) {
    // Discovery can block an unsafe second creator; it can never supply ownership.
    if (await findRelease(client, tag)) throw new Error('Existing release has no journal ownership')
    release = slim ? await client.createSlimDraft(payload) : await client('/releases', 'POST', payload)
  } else {
    assertTaggedReleaseNotes(release, notes, tag, client.repository)
    if (release.name !== payload.name || release.prerelease !== payload.prerelease) throw new Error('Owned release content changed')
  }
  return { releaseId: release.id, prerelease: payload.prerelease, alreadyPublished: !release.draft }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const env = process.env
    const notes = readTaggedReleaseNotes(env)
    const source = checkedReleaseSource(env)
    const client = productionClient('creator', env, source)
    const androidRequired = requiresAndroidRelease(env.RELEASE_TAG, client.repository)
    let mode = ''
    const result = await createReleaseDraft(client, env.RELEASE_TAG, notes, {
      resumeMetadata: env.DESKTOP_UPDATE_METADATA_CONTINUATION === 'true',
      // The first Beta has a pinned historical creator digest and replacement path.
      slim: !(client.repository === DELETED_BETA_DRAFT.repository && env.RELEASE_TAG === DELETED_BETA_DRAFT.tag),
      replaceDeletedDraft: env.REPLACE_DELETED_BETA_DRAFT === 'true',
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
