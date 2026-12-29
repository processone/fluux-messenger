import { platform } from '@/platform'
import { supportsOmemoEndpoint } from './omemoAvailability'

const known = new Map<string, string>()
const mobileOptIn = new Map<string, boolean>()
const mobileWrites = new Map<string, Promise<void>>()
const mobileRevision = new Map<string, number>()
const pending = new Map<string, Promise<string>>()
const listeners = new Set<(account: string) => void>()

export function onSealedAccountIdentityResolved(listener: (account: string) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function knownSealedAccountIdentity(account: string): string | undefined {
  const identity = known.get(account)
  return identity && (platform().shell !== 'mobile' || mobileOptIn.has(identity)) ? identity : undefined
}

export function loadMobileOmemoOptIn(identity: string): boolean {
  const value = mobileOptIn.get(identity)
  if (value === undefined) throw new Error('Mobile OMEMO opt-in is not known')
  return value
}

export async function persistMobileOmemoOptIn(account: string, enabled: boolean, checkAccount: () => void): Promise<void> {
  const identity = await resolveSealedAccountIdentity(account)
  const { invoke } = await import('@tauri-apps/api/core')
  checkAccount()
  if (mobileWrites.has(identity)) throw new Error('Mobile OMEMO opt-in write is in progress')
  // No send may rely on the old policy after a write starts, even if its IPC result is lost.
  mobileOptIn.delete(identity)
  mobileRevision.set(identity, (mobileRevision.get(identity) ?? 0) + 1)
  const write = invoke<void>('e2ee_omemo_set_opt_in', { account, enabled }).then(() => {
    mobileOptIn.set(identity, enabled)
  })
  mobileWrites.set(identity, write)
  try { await write } finally { mobileWrites.delete(identity) }
}

export function resolveSealedAccountIdentity(account: string): Promise<string> {
  const cached = knownSealedAccountIdentity(account)
  if (cached) return Promise.resolve(cached)
  const active = pending.get(account)
  if (active) return active
  const lookup = import('@tauri-apps/api/core').then(async ({ invoke }) => {
    const identity = known.get(account) ?? await invoke<string>('e2ee_store_account_key', { account })
    if (!identity) throw new Error('No canonical sealed account identity')
    if (platform().shell === 'mobile') {
      await mobileWrites.get(identity)
      if (!mobileOptIn.has(identity)) {
        const revision = mobileRevision.get(identity)
        const enabled = await invoke<unknown>('e2ee_omemo_opt_in', { account })
        if (typeof enabled !== 'boolean') throw new Error('Invalid mobile OMEMO opt-in')
        const write = mobileWrites.get(identity)
        if (write) await write
        else if (!mobileOptIn.has(identity)) {
          if (revision !== mobileRevision.get(identity)) throw new Error('Mobile OMEMO opt-in changed during read')
          mobileOptIn.set(identity, enabled)
        }
      }
    }
    known.set(account, identity)
    for (const listener of listeners) listener(account)
    return identity
  }).finally(() => pending.delete(account))
  pending.set(account, lookup)
  return lookup
}

export async function prepareAccountEncryption(account: string): Promise<void> {
  if (!supportsOmemoEndpoint()) return
  // A normalization failure does not prevent sign-in. Direct sends and uploads still fail closed.
  await resolveSealedAccountIdentity(account).catch(() => undefined)
}
