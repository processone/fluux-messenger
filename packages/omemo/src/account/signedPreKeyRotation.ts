import type { SignedPreKeyRecord, SignedPreKeyRotationState, SignedPreKeyRotationStore } from '../store/types'

export const SIGNED_PREKEY_PERIOD_MS = 28 * 24 * 60 * 60 * 1000

export async function maintainSignedPreKeys(
  store: SignedPreKeyRotationStore,
  state: SignedPreKeyRotationState,
  now: number,
  generate: ((id: number) => SignedPreKeyRecord) | undefined,
  check: () => void,
): Promise<{ pending: boolean; dueAt: number | null }> {
  // The imported key can exist in two records after a crash. Remove the old
  // slot before staging anything that could eventually retire the imported key.
  if (state.active.id === 1) await store.removeOriginal(check)
  if (state.confirmedAt === null) return { pending: false, dueAt: null }
  const dueAt = state.confirmedAt + SIGNED_PREKEY_PERIOD_MS
  const previous = state.previous && now < state.previous.expiresAt ? state.previous : undefined
  let pending = state.pending
  if (generate && !pending && !previous && now >= dueAt) {
    // Never wrap a key ID into a slot a delayed exchange might still name.
    if (state.active.id >= 0x7fff_ffff) throw new Error('OMEMO signed prekey IDs exhausted')
    pending = generate(state.active.id + 1)
  }
  if (previous !== state.previous || pending !== state.pending) {
    check()
    await store.save({ ...state, previous, pending })
  }
  return { pending: !!pending, dueAt: previous?.expiresAt ?? (generate ? dueAt : null) }
}
