import { getStorageScopeJid } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'

export function nativeStorageFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'e2ee-store-tampered: missing-initialized-store') {
    return { kind: 'transient' as const, code: 'e2ee-store-missing' }
  }
  // Another Fluux process holds this profile's sealed store.
  if (message.startsWith('e2ee-profile-busy:')) return { kind: 'transient' as const, code: 'e2ee-profile-busy' }
  return keychainFailure(error)
}

export function keychainFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  for (const code of ['e2ee-keychain-refused', 'e2ee-keychain-unavailable'] as const) {
    if (message.startsWith(code + ':')) return { kind: 'transient' as const, code }
  }
}

/** Only from a user gesture. The OS may keep this request open across a logout. */
export async function retryKeychainAccess(client: XMPPClient, account: string, enabled: () => boolean) {
  const manager = client.e2ee
  const current = () => client.e2ee === manager && getStorageScopeJid() === account && enabled()
  const { invoke } = await import('@tauri-apps/api/core')
  if (!manager || !current()) return false
  // A sibling plugin may have unlocked the shared item already.
  await invoke('e2ee_store_retry_keychain_access', { account })
  return current()
}
