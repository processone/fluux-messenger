import type { StorageBackend } from '@fluux/sdk'

function encode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** A desktop-only backend. The SDK still owns plugin key names within this namespace. */
export class TauriKeychainStorageBackend implements StorageBackend {
  constructor(private readonly account: string, private readonly namespace: string) {}

  private async invoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<T>(command, { account: this.account, namespace: this.namespace, ...args })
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
