import { getStorageScopeJid } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'

export function nativeStorageFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'e2ee-store-tampered: missing-initialized-store') {
    return { kind: 'transient' as const, code: 'e2ee-store-missing' }
  }
  // The OpenPGP plugin wraps a refused unlock; the native answer is its cause.
  const cause = error instanceof Error && error.cause !== undefined ? String(error.cause instanceof Error ? error.cause.message : error.cause) : ''
  for (const code of ['e2ee-profile-busy', 'e2ee-keys-unconfirmed'] as const) {
    if (message.startsWith(code + ':') || cause.startsWith(code + ':')) return { kind: 'transient' as const, code }
  }
  return keychainFailure(error)
}

/** Why the native store admits no sealed access for this profile, or undefined for other failures. */
export function profileAccessMessage(code: string | undefined) {
  if (code === 'e2ee-profile-busy') return 'settings.encryption.profileBusy'
  if (code === 'e2ee-keys-unconfirmed') return 'settings.encryption.keysUnconfirmed'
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
