import { vi } from 'vitest'
import { installNativeLocalStorage, type StorageChange } from '@/utils/nativeLocalStorage'

/**
 * A Storage whose methods live on its prototype, as the browser's do. The
 * suite's global localStorage is a plain-object mock, so each test builds a
 * pair sharing one prototype: the webview's localStorage and sessionStorage.
 */
export function storagePair(): [Storage, Storage] {
  class MemoryStorage {
    private items = new Map<string, string>()
    get length() { return this.items.size }
    getItem(key: string) { return this.items.get(key) ?? null }
    setItem(key: string, value: string) { this.items.set(key, String(value)) }
    removeItem(key: string) { this.items.delete(key) }
    clear() { this.items.clear() }
    key(index: number) { return [...this.items.keys()][index] ?? null }
  }
  return [new MemoryStorage() as unknown as Storage, new MemoryStorage() as unknown as Storage]
}

export function installPhoneStorage(initial: Record<string, string>, apply: (change: StorageChange) => Promise<void> = async () => {}) {
  const [storage] = storagePair()
  vi.stubGlobal('localStorage', storage)
  const installed = installNativeLocalStorage(storage, initial, { load: async () => initial, apply })
  return async () => {
    await installed.flush()
    installed.uninstall()
    vi.unstubAllGlobals()
  }
}
