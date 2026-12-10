/**
 * Ignored users sync (docs/XEP-IGNORED_USERS.md): a room's list is read on its
 * first activation in a session, nothing is published before that read has
 * settled, and local edits are published whole.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { localStorageMock, createMockClient } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

import { setupIgnoreSideEffects } from './ignoreSideEffects'
import { connectionStore } from '../stores/connectionStore'
import { ignoreStore, type IgnoredUser } from '../stores/ignoreStore'
import { roomStore } from '../stores/roomStore'
import { setStorageScopeJid, _resetStorageScopeForTesting } from '../utils/storageScope'
import type { IgnoreSideEffectHost } from './sideEffectHost'

const ROOM = 'room@conference.example.com'
const OTHER_ROOM = 'other@conference.example.com'
const spammer = { identifier: 'occ-spam', displayName: 'Spammer' }
const troll = { identifier: 'occ-troll', displayName: 'Troll' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

describe('setupIgnoreSideEffects', () => {
  const ignore = {
    fetchIgnoredUsersForRoom: vi.fn<IgnoreSideEffectHost['fetchIgnoredUsersForRoom']>(),
    setIgnoredUsers: vi.fn<IgnoreSideEffectHost['setIgnoredUsers']>(),
    removeIgnoredUsers: vi.fn<IgnoreSideEffectHost['removeIgnoredUsers']>(),
  }
  let cleanup: () => void

  const setStatus = (status: 'online' | 'reconnecting' | 'disconnected') =>
    connectionStore.getState().setStatus(status)
  const open = async (roomJid: string | null) => {
    roomStore.getState().setActiveRoom(roomJid)
    await vi.advanceTimersByTimeAsync(0)
  }
  const ignored = () => ignoreStore.getState().getIgnoredForRoom(ROOM)
  const ignoreUser = (user: IgnoredUser) => ignoreStore.getState().addIgnored(ROOM, user)
  const debounce = () => vi.advanceTimersByTimeAsync(1_000)

  beforeEach(() => {
    vi.useFakeTimers()
    localStorageMock.clear()
    _resetStorageScopeForTesting()
    setStorageScopeJid('me@example.com')
    connectionStore.getState().reset()
    roomStore.getState().reset()
    ignoreStore.getState().reset()
    ignore.fetchIgnoredUsersForRoom.mockReset().mockResolvedValue([])
    ignore.setIgnoredUsers.mockReset().mockResolvedValue(undefined)
    ignore.removeIgnoredUsers.mockReset().mockResolvedValue(undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = createMockClient()
    ;(client as unknown as { ignore: IgnoreSideEffectHost }).ignore = ignore
    cleanup = setupIgnoreSideEffects(client)
    connectionStore.getState().setJid('me@example.com/laptop')
    setStatus('online')
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('does not publish before the room fetch has settled', async () => {
    ignore.fetchIgnoredUsersForRoom.mockReturnValue(deferred<IgnoredUser[]>().promise)
    await open(ROOM)

    ignoreUser(troll)
    await vi.advanceTimersByTimeAsync(1_500)

    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  it('keeps and publishes an edit made while the fetch was in flight', async () => {
    const fetch = deferred<IgnoredUser[]>()
    ignore.fetchIgnoredUsersForRoom.mockReturnValue(fetch.promise)
    await open(ROOM)

    ignoreUser(troll)
    fetch.resolve([spammer])
    await vi.advanceTimersByTimeAsync(0)

    expect(ignored()).toEqual([troll])
    expect(ignore.setIgnoredUsers).toHaveBeenCalledWith(ROOM, [troll])
  })

  it('lets the server list win when nothing changed locally', async () => {
    ignore.fetchIgnoredUsersForRoom.mockResolvedValue([spammer])
    await open(ROOM)
    await debounce()

    expect(ignored()).toEqual([spammer])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  it('discards a fetch that resolves after a disconnect', async () => {
    const fetch = deferred<IgnoredUser[]>()
    ignore.fetchIgnoredUsersForRoom.mockReturnValue(fetch.promise)
    await open(ROOM)

    setStatus('disconnected')
    fetch.resolve([spammer])
    await vi.advanceTimersByTimeAsync(0)

    expect(ignored()).toEqual([])
  })

  it('retries a failed publish on the next change and reports the failure', async () => {
    ignore.setIgnoredUsers.mockRejectedValueOnce(new Error('pep down'))
    await open(ROOM)

    ignoreUser(spammer)
    await debounce()
    expect(console.warn).toHaveBeenCalled()

    ignoreUser(troll)
    await debounce()
    expect(ignore.setIgnoredUsers).toHaveBeenLastCalledWith(ROOM, [spammer, troll])
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(2)
  })

  // Intent: "keep the local list as baseline when the fetch fails".
  it('keeps the local list as baseline when the fetch fails, and publishes only a later change', async () => {
    ignoreUser(spammer)
    ignore.fetchIgnoredUsersForRoom.mockRejectedValue(new Error('pep down'))
    await open(ROOM)
    await vi.advanceTimersByTimeAsync(1_500)

    expect(ignored()).toEqual([spammer])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()

    ignoreUser(troll)
    await debounce()
    expect(ignore.setIgnoredUsers).toHaveBeenCalledWith(ROOM, [spammer, troll])
  })

  // Intent: "fetch a room's list lazily on its first activation per session".
  it('fetches a room only on its first activation in a session', async () => {
    expect(ignore.fetchIgnoredUsersForRoom).not.toHaveBeenCalled()

    for (const jid of [ROOM, OTHER_ROOM, ROOM]) await open(jid)

    expect(ignore.fetchIgnoredUsersForRoom.mock.calls).toEqual([[ROOM], [OTHER_ROOM]])
  })

  it('fetches a room again in a new session', async () => {
    await open(ROOM)

    setStatus('disconnected')
    setStatus('online')
    await vi.advanceTimersByTimeAsync(0)

    expect(ignore.fetchIgnoredUsersForRoom.mock.calls).toEqual([[ROOM], [ROOM]])
  })

  // Intent: "debounce publishes".
  it('publishes two quick edits once, and retracts the room when its list empties', async () => {
    await open(ROOM)

    ignoreUser(spammer)
    await vi.advanceTimersByTimeAsync(500)
    ignoreUser(troll)
    await debounce()
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer, troll]]])

    ignoreStore.getState().removeIgnored(ROOM, spammer.identifier)
    ignoreStore.getState().removeIgnored(ROOM, troll.identifier)
    await debounce()
    expect(ignore.removeIgnoredUsers.mock.calls).toEqual([[ROOM]])
  })

  // Intent: "use the account epoch ... of pinnedConversationsSideEffects".
  it('neither adopts nor publishes a list for a room read under another account', async () => {
    const fetch = deferred<IgnoredUser[]>()
    ignore.fetchIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(OTHER_ROOM)
    await open(ROOM)

    setStorageScopeJid('other@example.com')
    ignoreStore.getState().rehydrate()
    connectionStore.getState().setJid('other@example.com/laptop')
    fetch.resolve([spammer])
    await vi.advanceTimersByTimeAsync(0)
    ignoreUser(troll)
    await debounce()

    expect(ignoreStore.getState().getIgnoredForRoom(OTHER_ROOM)).toEqual([])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  // Intent: "retry rules of pinnedConversationsSideEffects": silence is retried, a bounded number of times.
  it('retries an unanswered publish every 30 s, three times at most', async () => {
    ignore.setIgnoredUsers.mockRejectedValue(new Error('timeout'))
    await open(ROOM)

    ignoreUser(spammer)
    await debounce()
    await vi.advanceTimersByTimeAsync(29_000)
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(4)
  })

  // Intent: "retry rules of pinnedConversationsSideEffects": a server refusal is not repeated by itself.
  it('does not retry a refused publish until the next change', async () => {
    ignore.setIgnoredUsers.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { name: 'StanzaError' }))
    await open(ROOM)

    ignoreUser(spammer)
    await debounce()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(1)

    ignoreUser(troll)
    await debounce()
    expect(ignore.setIgnoredUsers).toHaveBeenLastCalledWith(ROOM, [spammer, troll])
  })

  // Intent: "retry rules of pinnedConversationsSideEffects": an unsent edit goes out when the session is back.
  it('publishes an edit made while the connection was away once it is back', async () => {
    await open(ROOM)

    setStatus('reconnecting')
    ignoreUser(spammer)
    await debounce()
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()

    setStatus('online')
    await vi.advanceTimersByTimeAsync(0)
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]]])
  })

  // Intent: "retry rules of pinnedConversationsSideEffects": an edit made during a publish needs its own.
  it('publishes an edit made while the previous publish was in flight, after it', async () => {
    const first = deferred<void>()
    ignore.setIgnoredUsers.mockReturnValueOnce(first.promise)
    await open(ROOM)

    ignoreUser(spammer)
    await debounce()
    ignoreUser(troll)
    await debounce()
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(1)

    first.resolve()
    await debounce()
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]], [ROOM, [spammer, troll]]])
  })
})
