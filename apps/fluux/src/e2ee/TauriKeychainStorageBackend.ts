import { E2EEPluginError, type StorageBackend } from '@fluux/sdk'
import { resolveSealedAccountIdentity } from './sealedAccountIdentity'

function encode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

interface AccountFence {
  retiredThrough: number
  erasing: boolean
  pending: Set<Promise<unknown>>
}
const fences = new Map<string, AccountFence>()
let sequence = 0

async function fenceFor(account: string): Promise<AccountFence> {
  const key = await resolveSealedAccountIdentity(account)
  let fence = fences.get(key)
  if (!fence) {
    fence = { retiredThrough: 0, erasing: false, pending: new Set() }
    fences.set(key, fence)
  }
  return fence
}

export async function eraseSealedAccount(account: string, checkSession: () => void): Promise<void> {
  const fence = await fenceFor(account)
  if (fence.erasing) throw new Error('Account erasure is already running')
  fence.erasing = true
  try {
    await Promise.allSettled([...fence.pending])
    const { invoke } = await import('@tauri-apps/api/core')
    checkSession()
    await invoke('e2ee_store_erase_account', { account, confirmed: true })
  } finally {
    fence.retiredThrough = sequence
    fence.erasing = false
  }
}

export type LinuxOmemoStorageMode = 'os-keyring' | 'local-file' | 'unknown'

async function getLinuxOmemoStorageMode(account: string): Promise<LinuxOmemoStorageMode> {
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const mode = await invoke<unknown>('e2ee_store_linux_status', { account })
    if (mode === 'os-keyring' || mode === 'local-file') return mode
  } catch {
    // A missing status command must not change native OMEMO availability.
  }
  return 'unknown'
}

export function watchLinuxOmemoStorageMode(account: string, onMode: (mode: LinuxOmemoStorageMode) => void): () => void {
  let active = true
  let latest = 0
  let unlisten: (() => void) | undefined
  const refresh = () => {
    if (!active) return
    const request = ++latest
    void getLinuxOmemoStorageMode(account).then(mode => {
      if (active && request === latest) onMode(mode)
    })
  }
  void (async () => {
    try {
      const { listen } = await import('@tauri-apps/api/event')
      if (!active) return
      const stop = await listen('e2ee-store-linux-status-changed', refresh)
      if (!active) {
        stop()
        return
      }
      unlisten = stop
    } catch {
      // A host without events can still expose the one-time status read.
    }
    // Subscribe before reading so a change between setup and the first result is not lost.
    refresh()
  })()
  return () => {
    active = false
    unlisten?.()
  }
}

/** The sealed native backend. The SDK still owns plugin key names within this namespace. */
export class TauriKeychainStorageBackend implements StorageBackend {
  // Capture before the asynchronous native normalization, so a late lookup cannot outlive erasure.
  private readonly ticket = ++sequence
  private fence?: Promise<AccountFence>

  constructor(private readonly account: string, private readonly namespace: string) {}

  private async invoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core')
    const fence = await (this.fence ??= fenceFor(this.account))
    if (fence.erasing || this.ticket <= fence.retiredThrough) {
      throw new Error('Sealed account storage has been closed')
    }
    const operation = invoke<T>(command, { account: this.account, namespace: this.namespace, ...args })
    fence.pending.add(operation)
    try {
      return await operation
    } catch (error) {
      // The SDK keeps waiting ciphertext for retry. An untyped rejection
      // would make a deferred MAM pass mark it permanently unreadable.
      const message = error instanceof Error ? error.message : String(error)
      if (this.namespace === 'omemo' && /^e2ee-keychain-(refused|unavailable):/.test(message)) {
        throw new E2EEPluginError('transient', 'key-locked', message, error)
      }
      throw error
    } finally {
      fence.pending.delete(operation)
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    const value = await this.invoke<string | null>('e2ee_store_get', { key })
    return value === null ? null : Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
  }

  async put(key: string, value: Uint8Array): Promise<void> {
    await this.invoke('e2ee_store_put', { key, valueB64: encode(value) })
  }

  async delete(key: string): Promise<void> {
    await this.invoke('e2ee_store_delete', { key })
  }

  list(prefix: string): Promise<string[]> {
    return this.invoke('e2ee_store_list', { prefix })
  }
}
