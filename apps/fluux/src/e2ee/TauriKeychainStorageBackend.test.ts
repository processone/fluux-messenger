import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { eraseSealedAccount, TauriKeychainStorageBackend } from './TauriKeychainStorageBackend'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const scope = { account: 'alice@example.org', namespace: 'omemo' }
const store = new TauriKeychainStorageBackend(scope.account, scope.namespace)
const native = vi.mocked(invoke)

// FLM-1201 part 1: the desktop SDK adapter preserves plugin bytes and native failures.
describe('TauriKeychainStorageBackend command contract', () => {
  beforeEach(() => native.mockReset())

  it('sends a binary subview as the put command’s camelCase base64 argument', async () => {
    native.mockImplementationOnce(async (_command, args) => (args as { account: string }).account)
    const bytes = Uint8Array.of(42, 0, 1, 254, 255, 42).subarray(1, 5)
    await store.put('omemo\0identity', bytes)
    expect(native).toHaveBeenNthCalledWith(1, 'e2ee_store_account_key', { account: scope.account })
    expect(native).toHaveBeenNthCalledWith(2, 'e2ee_store_put', {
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

  it('keeps archived OMEMO ciphertext retryable while the keychain is locked', async () => {
    const account = 'locked@example.org'
    const backend = new TauriKeychainStorageBackend(account, 'omemo')
    native.mockResolvedValueOnce(account).mockRejectedValueOnce('e2ee-keychain-refused: denied')
    await expect(backend.get('e2ee/omemo:2\0identity')).rejects.toMatchObject({ kind: 'transient', code: 'key-locked' })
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

it('drains native calls and rejects writes from older adapters after confirmed erasure (FLM-1201 part 3)', async () => {
  native.mockReset()
  const account = 'camille@example.org'
  const adapter = new TauriKeychainStorageBackend(account, 'omemo')
  const sibling = new TauriKeychainStorageBackend('Camille@EXAMPLE.ORG.', 'omemo')
  const unrelated = new TauriKeychainStorageBackend('robin@example.org', 'omemo')
  let finish!: () => void
  const blocked = new Promise<void>((resolve) => { finish = resolve })
  let started!: () => void
  const start = new Promise<void>((resolve) => { started = resolve })
  native.mockImplementation(async (command, args) => {
    const { account: jid } = args as { account: string }
    if (command === 'e2ee_store_account_key') return jid.toLowerCase().replace(/\.$/, '')
    if (command === 'e2ee_store_put' && jid === account) {
      started()
      await blocked
    }
  })
  const key = 'e2ee/omemo:2\0session/robin@example.org/83'
  const put = adapter.put(key, Uint8Array.of(42))
  await start
  const erase = eraseSealedAccount('Camille@EXAMPLE.ORG.', () => {})
  const calls = () => native.mock.calls.map(([command]) => command).filter((command) => command !== 'e2ee_store_account_key')
  try {
    await expect(sibling.put(key, Uint8Array.of(43))).rejects.toThrow('Sealed account storage has been closed')
    expect(calls()).toEqual(['e2ee_store_put'])
  } finally { finish() }
  await Promise.all([put, erase])
  await expect(adapter.put(key, Uint8Array.of(44))).rejects.toThrow('Sealed account storage has been closed')
  expect(calls()).toEqual(['e2ee_store_put', 'e2ee_store_erase_account'])
  await expect(sibling.put(key, Uint8Array.of(44))).rejects.toThrow('Sealed account storage has been closed')
  await expect(unrelated.put(key, Uint8Array.of(44))).resolves.toBeUndefined()
  await new TauriKeychainStorageBackend(account, 'omemo').put(key, Uint8Array.of(45))
  expect(native).toHaveBeenLastCalledWith('e2ee_store_put', { account, namespace: 'omemo', key, valueB64: 'LQ==' })
})
