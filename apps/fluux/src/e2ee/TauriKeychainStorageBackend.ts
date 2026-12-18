import type { StorageBackend } from '@fluux/sdk'

function encode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

interface AccountFence {
  generation: number
  erasing: boolean
  pending: Set<Promise<unknown>>
}
const fences = new Map<string, AccountFence>()
function fenceFor(account: string): AccountFence {
  let fence = fences.get(account)
  if (!fence) {
    fence = { generation: 0, erasing: false, pending: new Set() }
    fences.set(account, fence)
  }
  return fence
}

export async function eraseSealedAccount(account: string, checkSession: () => void): Promise<void> {
  const fence = fenceFor(account)
  if (fence.erasing) throw new Error('Account erasure is already running')
  fence.erasing = true
  fence.generation++
  try {
    await Promise.allSettled([...fence.pending])
    const { invoke } = await import('@tauri-apps/api/core')
    checkSession()
    await invoke('e2ee_store_erase_account', { account, confirmed: true })
  } finally {
    fence.erasing = false
  }
}

/** A desktop-only backend. The SDK still owns plugin key names within this namespace. */
export class TauriKeychainStorageBackend implements StorageBackend {
  private readonly fence: AccountFence
  private readonly generation: number

  constructor(private readonly account: string, private readonly namespace: string) {
    this.fence = fenceFor(account)
    this.generation = this.fence.erasing ? -1 : this.fence.generation
  }

  private invoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
    if (this.fence.erasing || this.generation !== this.fence.generation) {
      return Promise.reject(new Error('Sealed account storage has been closed'))
    }
    const operation = import('@tauri-apps/api/core').then(({ invoke }) =>
      invoke<T>(command, { account: this.account, namespace: this.namespace, ...args }))
    this.fence.pending.add(operation)
    const release = () => { this.fence.pending.delete(operation) }
    void operation.then(release, release)
    return operation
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
