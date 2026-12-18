import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { TauriKeychainStorageBackend } from './TauriKeychainStorageBackend'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const scope = { account: 'alice@example.org', namespace: 'omemo' }
const store = new TauriKeychainStorageBackend(scope.account, scope.namespace)
const native = vi.mocked(invoke)

// FLM-1201 part 1: the desktop SDK adapter preserves plugin bytes and native failures.
describe('TauriKeychainStorageBackend command contract', () => {
  beforeEach(() => native.mockReset())

  it('sends a binary subview as the put command’s camelCase base64 argument', async () => {
    const bytes = Uint8Array.of(42, 0, 1, 254, 255, 42).subarray(1, 5)
    await store.put('omemo\0identity', bytes)
    expect(native).toHaveBeenCalledExactlyOnceWith('e2ee_store_put', {
      ...scope, key: 'omemo\0identity', valueB64: 'AAH+/w==',
    })
  })

  it('keeps an empty value distinct from an absent key and propagates tampering', async () => {
    native.mockResolvedValueOnce('AAH+/w==').mockResolvedValueOnce('').mockResolvedValueOnce(null)
    const name = 'omemo\0session/bob@example.org/83'
    expect(await store.get(name)).toEqual(Uint8Array.of(0, 1, 254, 255))
    expect(await store.get(name)).toEqual(new Uint8Array())
    expect(await store.get(name)).toBeNull()
    native.mockRejectedValueOnce('e2ee-store-tampered: authentication failed')
    await expect(store.get(name)).rejects.toBe('e2ee-store-tampered: authentication failed')
    expect(native).toHaveBeenLastCalledWith('e2ee_store_get', { ...scope, key: name })
  })

  it('uses the native list and delete commands without exposing account erasure', async () => {
    const prefix = 'omemo\0pk/'
    const key = `${prefix}7`
    native.mockResolvedValueOnce([key])
    expect(await store.list(prefix)).toEqual([key])
    await store.delete(key)
    expect(native.mock.calls).toEqual([
      ['e2ee_store_list', { ...scope, prefix }],
      ['e2ee_store_delete', { ...scope, key }],
    ])
  })
})
