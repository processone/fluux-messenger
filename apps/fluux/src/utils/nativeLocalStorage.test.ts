import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ROOM_READ_MARKERS_STORAGE_KEY } from '@fluux/sdk'
import {
  bootNativeLocalStorage,
  installNativeLocalStorage,
  isWebviewOnlyKey,
  persistNativeLocalItems,
  type InstalledNativeStorage,
  type NativeStorageBackend,
  type StorageChange,
} from './nativeLocalStorage'

import { storagePair } from '@/test-utils/phoneStorage'

/** Native storage as the Rust side keeps it. */
function fakeBackend(initial: Record<string, string> = {}) {
  const stored = { ...initial }
  const changes: StorageChange[] = []
  const backend: NativeStorageBackend = {
    load: vi.fn(async () => ({ ...stored })),
    apply: vi.fn(async (change: StorageChange) => {
      changes.push(change)
      if (change.clear) for (const key of Object.keys(stored)) delete stored[key]
      for (const key of change.remove) delete stored[key]
      Object.assign(stored, change.set)
    }),
  }
  return { backend, stored, changes }
}

function keys(storage: Storage): string[] {
  const result: string[] = []
  for (let i = 0; i < storage.length; i++) result.push(storage.key(i)!)
  return result.sort()
}

let localStorage: Storage
let sessionStorage: Storage
let installed: InstalledNativeStorage | null = null
const install = (initial: Record<string, string>, backend: NativeStorageBackend) => {
  installed = installNativeLocalStorage(localStorage, initial, backend)
  return installed
}

beforeEach(() => {
  ;[localStorage, sessionStorage] = storagePair()
})
afterEach(() => {
  installed?.uninstall()
  installed = null
})

describe('isWebviewOnlyKey', () => {
  it.each([
    'xmpp-chat-storage',
    'xmpp-chat-storage:alice@example.com',
    'fluux-room-gaps:alice@example.com',
    'fluux-room-coverage',
    'fluux:cache-marker:alice@example.com',
    'fluux:lastArchivedPreviewCheck:alice@example.com',
    'fluux:lastRosterDiscovery',
    'fluux:msg-heights',
  ])('keeps %s with the IndexedDB cache', (key) => {
    expect(isWebviewOnlyKey(key)).toBe(true)
  })

  it.each([
    'xmpp-last-jid',
    'fluux-e2ee-pinned-primary-fingerprints:alice@example.com',
    'fluux-e2ee-trust-state-seal:alice@example.com',
    'fluux-room-drafts:alice@example.com',
    'fluux-theme',
    'fluux:user-agent-id',
    'xmpp-chat-storage-legacy',
  ])('moves %s to native storage', (key) => {
    expect(isWebviewOnlyKey(key)).toBe(false)
  })
})

describe('installNativeLocalStorage', () => {
  it('reads native entries and writes native keys to native storage only', async () => {
    const { backend, stored } = fakeBackend({ 'xmpp-last-jid': 'alice@example.com' })
    const native = install({ ...stored }, backend)

    expect(localStorage.getItem('xmpp-last-jid')).toBe('alice@example.com')
    localStorage.setItem('fluux-theme', 'dark')
    localStorage.setItem('fluux:cache-marker:alice@example.com', '1')
    await native.flush()

    expect(stored).toEqual({ 'xmpp-last-jid': 'alice@example.com', 'fluux-theme': 'dark' })
    native.uninstall()
    installed = null
    expect(localStorage.getItem('fluux-theme')).toBeNull()
    expect(localStorage.getItem('fluux:cache-marker:alice@example.com')).toBe('1')
  })

  // Approved room-marker intent: a durable watermark precedes publication.
  // The bridge must not turn that synchronous write into a fire-and-forget
  // native write. This owns routing/reinstallation, not native device storage.
  it('keeps account-scoped marker consent and watermarks synchronous across bridge reinstalls', async () => {
    const { backend, stored } = fakeBackend()
    const native = install({}, backend)
    const key = (kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify(['alice@example.com', kind])}`
    const values = {
      [key('consent')]: JSON.stringify({ enabled: true, rooms: ['team@conference.example.com'] }),
      [key('watermarks')]: JSON.stringify({ sent: {} }),
    }
    for (const [name, value] of Object.entries(values)) localStorage.setItem(name, value)
    await native.flush()
    expect(backend.apply).not.toHaveBeenCalled()
    native.uninstall(); installed = null
    for (const [name, value] of Object.entries(values)) expect(localStorage.getItem(name)).toBe(value)
    install({ ...stored }, backend)
    for (const [name, value] of Object.entries(values)) expect(localStorage.getItem(name)).toBe(value)
  })

  it('sends the writes of one task as a single batch in their final state', async () => {
    const { backend, changes } = fakeBackend({ a: '0' })
    const native = install({ a: '0' }, backend)

    localStorage.setItem('b', '1')
    localStorage.setItem('b', '2')
    localStorage.removeItem('a')
    localStorage.setItem('c', '3')
    localStorage.removeItem('c')
    await native.flush()

    expect(changes).toEqual([{ clear: false, set: { b: '2' }, remove: ['a', 'c'] }])
  })

  it('answers native keys from native storage, ignoring a copy left in the webview', async () => {
    localStorage.setItem('xmpp-last-jid', 'stale@example.com')
    localStorage.setItem('fluux-room-gaps', '[]')
    const { backend, stored } = fakeBackend({ 'xmpp-last-jid': 'alice@example.com' })

    const native = install({ ...stored }, backend)
    expect(localStorage.getItem('xmpp-last-jid')).toBe('alice@example.com')
    expect(localStorage.getItem('fluux-room-gaps')).toBe('[]')
    await native.flush()

    expect(backend.apply).not.toHaveBeenCalled()
    expect(stored).toEqual({ 'xmpp-last-jid': 'alice@example.com' })
  })

  it('does not bring back a removed key from a copy left in the webview', async () => {
    localStorage.setItem('xmpp-last-jid', 'alice@example.com')
    const { backend, stored } = fakeBackend({ 'xmpp-last-jid': 'alice@example.com' })
    const native = install({ ...stored }, backend)

    localStorage.removeItem('xmpp-last-jid')
    await native.flush()
    native.uninstall()
    installed = null

    expect(stored).toEqual({})
    install({ ...stored }, backend)
    expect(localStorage.getItem('xmpp-last-jid')).toBeNull()
  })

  it('enumerates native and webview keys once each, and clears both', async () => {
    localStorage.setItem('fluux:msg-heights', '{}')
    const { backend, stored } = fakeBackend({ 'fluux-theme': 'dark' })
    const native = install({ ...stored }, backend)
    localStorage.setItem('xmpp-last-jid', 'alice@example.com')

    expect(keys(localStorage)).toEqual(['fluux-theme', 'fluux:msg-heights', 'xmpp-last-jid'])
    expect(localStorage.key(99)).toBeNull()

    localStorage.clear()
    await native.flush()
    expect(localStorage.length).toBe(0)
    expect(stored).toEqual({})
  })

  // Startup reads the account and server entered last together: a sign-in to
  // another one stores both on disk before it starts, or leaves both as they were.
  it('stores confirmed items in one native write, visible only once stored, or not at all', async () => {
    const { backend, stored, changes } = fakeBackend({ 'xmpp-last-jid': 'alice@example.com', 'xmpp-last-server': 'example.com' })
    install({ ...stored }, backend)
    const chosen = { 'xmpp-last-jid': 'bob@example.org', 'xmpp-last-server': 'example.org' }
    let store!: () => void
    vi.mocked(backend.apply).mockImplementationOnce(async (change) => {
      await new Promise<void>((resolve) => { store = resolve })
      changes.push(change)
      Object.assign(stored, change.set)
    })

    const saved = persistNativeLocalItems(localStorage, chosen)
    await vi.waitFor(() => expect(store).toBeTypeOf('function'))
    expect(localStorage.getItem('xmpp-last-jid')).toBe('alice@example.com')
    store()
    await saved

    expect(changes).toEqual([{ clear: false, set: chosen, remove: [] }])
    expect(localStorage.getItem('xmpp-last-jid')).toBe('bob@example.org')
    expect(localStorage.getItem('xmpp-last-server')).toBe('example.org')

    vi.mocked(backend.apply).mockRejectedValueOnce(new Error('No space left on device'))
    await expect(persistNativeLocalItems(localStorage, { 'xmpp-last-jid': 'carol@example.net', 'xmpp-last-server': 'example.net' }))
      .rejects.toThrow('No space left on device')
    expect(localStorage.getItem('xmpp-last-jid')).toBe('bob@example.org')
    expect(localStorage.getItem('xmpp-last-server')).toBe('example.org')
    expect(stored).toEqual(chosen)
  })

  it('leaves sessionStorage alone', () => {
    const { backend } = fakeBackend()
    install({}, backend)

    sessionStorage.setItem('xmpp-session', 'x')
    expect(sessionStorage.getItem('xmpp-session')).toBe('x')
    expect(keys(sessionStorage)).toEqual(['xmpp-session'])
    expect(backend.apply).not.toHaveBeenCalled()
    expect(localStorage.getItem('xmpp-session')).toBeNull()
  })
})

describe('bootNativeLocalStorage', () => {
  it('keeps webview storage when native storage cannot load', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const apply = vi.fn()
    await bootNativeLocalStorage({ load: async () => { throw new Error('no data dir') }, apply })

    window.localStorage.setItem('xmpp-last-jid', 'alice@example.com')
    await Promise.resolve()
    expect(window.localStorage.getItem('xmpp-last-jid')).toBe('alice@example.com')
    expect(apply).not.toHaveBeenCalled()
    window.localStorage.removeItem('xmpp-last-jid')
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })
})
