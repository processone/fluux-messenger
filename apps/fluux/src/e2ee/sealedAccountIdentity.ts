import { platform } from '@/platform'

const known = new Map<string, string>()
const pending = new Map<string, Promise<string>>()
const listeners = new Set<(account: string) => void>()

export function onSealedAccountIdentityResolved(listener: (account: string) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function knownSealedAccountIdentity(account: string): string | undefined {
  return known.get(account)
}

export function resolveSealedAccountIdentity(account: string): Promise<string> {
  const cached = known.get(account)
  if (cached) return Promise.resolve(cached)
  const active = pending.get(account)
  if (active) return active
  const lookup = import('@tauri-apps/api/core').then(({ invoke }) =>
    invoke<string>('e2ee_store_account_key', { account })).then((identity) => {
    if (!identity) throw new Error('No canonical sealed account identity')
    known.set(account, identity)
    for (const listener of listeners) listener(account)
    return identity
  }).finally(() => pending.delete(account))
  pending.set(account, lookup)
  return lookup
}

export async function prepareAccountEncryption(account: string): Promise<void> {
  if (platform().shell !== 'desktop') return
  // A normalization failure does not prevent sign-in. Direct sends and uploads still fail closed.
  await resolveSealedAccountIdentity(account).catch(() => undefined)
}
