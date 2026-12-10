/**
 * Ignored users sync (docs/XEP-IGNORED_USERS.md): a room's list is read on its
 * first activation in a session, nothing is published before that read has
 * settled, and local edits are published whole.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { localStorageMock, createMockClient, sessionPhase } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

import { setupIgnoreSideEffects } from './ignoreSideEffects'
import { connectionStore } from '../stores/connectionStore'
import { ignoreStore, type IgnoredUser } from '../stores/ignoreStore'
import { roomStore } from '../stores/roomStore'
import { setStorageScopeJid, _resetStorageScopeForTesting } from '../utils/storageScope'
import type { IgnoreSideEffectHost } from './sideEffectHost'

const ROOM = 'room@conference.example.com'
const OTHER_ROOM = 'other@conference.example.com'
const THIRD_ROOM = 'third@conference.example.com'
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
  let client: ReturnType<typeof createMockClient>
  let cleanup: () => void

  const setStatus = (status: 'online' | 'reconnecting' | 'disconnected' | 'error') =>
    connectionStore.getState().setStatus(status)
  // As the client does it: the status turns online, then the session phase says which kind of session this is.
  const connect = async (kind: 'fresh' | 'resumed' = 'fresh') => {
    setStatus('online')
    client._emit('sessionPhase', sessionPhase[kind]())
    await vi.advanceTimersByTimeAsync(0)
  }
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
    client = createMockClient()
    ;(client as unknown as { ignore: IgnoreSideEffectHost }).ignore = ignore
    cleanup = setupIgnoreSideEffects(client)
    connectionStore.getState().setJid('me@example.com/laptop')
    setStatus('online')
    client._emit('sessionPhase', sessionPhase.fresh())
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
    await connect()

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

  // Intent: "retry rules of pinnedConversationsSideEffects": a resumed session keeps its read and sends what is unsent.
  it('publishes an edit made while the connection was away once the session resumes, without reading again', async () => {
    await open(ROOM)

    setStatus('reconnecting')
    ignoreUser(spammer)
    await debounce()
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()

    await connect('resumed')
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]]])
    expect(ignore.fetchIgnoredUsersForRoom).toHaveBeenCalledTimes(1)
  })

  // Intent: "discard work from an earlier session" and "publish nothing before the fetch settled".
  it('on a fresh session reads again before sending an edit made while away', async () => {
    const stale = deferred<IgnoredUser[]>()
    const again = deferred<IgnoredUser[]>()
    ignore.fetchIgnoredUsersForRoom.mockReturnValueOnce(stale.promise).mockReturnValueOnce(again.promise)
    await open(ROOM)

    setStatus('reconnecting')
    ignoreUser(spammer)
    await connect()
    stale.resolve([troll])
    await debounce()
    expect(ignored()).toEqual([spammer])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()

    again.resolve([troll])
    await vi.advanceTimersByTimeAsync(0)
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]]])
  })

  // Intent: "let the server list win when nothing changed locally", in a fresh session too.
  it('on a fresh session adopts the server list of a room with nothing unsent', async () => {
    await open(ROOM)
    ignoreUser(spammer)
    await debounce()

    ignore.fetchIgnoredUsersForRoom.mockResolvedValue([troll])
    setStatus('reconnecting')
    await connect()

    expect(ignored()).toEqual([troll])
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(1)
  })

  // Intent: "discard work from an earlier session": a terminal error ends it.
  it('discards a read and its edits after a terminal error', async () => {
    const fetch = deferred<IgnoredUser[]>()
    ignore.fetchIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)

    setStatus('error')
    fetch.resolve([spammer])
    await debounce()

    expect(ignored()).toEqual([])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  // Intent: "retry a failed publish on the next change": an unanswered write may have reached the server.
  it('retracts after an undo when the first publish was never answered', async () => {
    ignore.setIgnoredUsers.mockRejectedValueOnce(new Error('timeout'))
    await open(ROOM)
    ignoreUser(spammer)
    await debounce()

    ignoreStore.getState().removeIgnored(ROOM, spammer.identifier)
    await debounce()

    expect(ignore.removeIgnoredUsers.mock.calls).toEqual([[ROOM]])
  })

  // Intent: "retry rules of pinnedConversationsSideEffects", kept for each room by itself.
  it('gives each room its own retries, and never repeats a refused list by itself', async () => {
    ignore.setIgnoredUsers.mockImplementation((roomJid) => Promise.reject(roomJid === ROOM
      ? Object.assign(new Error('forbidden'), { name: 'StanzaError' })
      : new Error('timeout')))
    await open(ROOM)
    await open(OTHER_ROOM)
    await open(THIRD_ROOM)
    const sentTo = (jid: string) => ignore.setIgnoredUsers.mock.calls.filter(([room]) => room === jid).length

    ignoreUser(spammer)
    ignoreStore.getState().addIgnored(OTHER_ROOM, troll)
    ignoreStore.getState().addIgnored(THIRD_ROOM, troll)
    await debounce()
    await vi.advanceTimersByTimeAsync(300_000)
    setStatus('reconnecting')
    await connect('resumed')
    setStatus('reconnecting')
    await connect()

    expect(sentTo(ROOM)).toBe(1)
    // The first send, three timed retries, then once on resumption. The fresh
    // session sends again only for the open room, the last one, which it reads.
    expect(sentTo(OTHER_ROOM)).toBe(5)
    expect(sentTo(THIRD_ROOM)).toBe(6)
  })

  // Intent: "do what useIgnoreSync does today": a rebinding of the client's stores does not reach the sync.
  it('keeps its rooms when the client is rebound while online', async () => {
    await open(ROOM)

    cleanup()
    cleanup = setupIgnoreSideEffects(client)
    ignoreUser(spammer)
    await debounce()

    expect(ignore.fetchIgnoredUsersForRoom).toHaveBeenCalledTimes(1)
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]]])
  })

  // Intent: "fetch a room's list lazily on its first activation per session".
  it('reads the room already open when set up on a running client', async () => {
    cleanup()
    roomStore.getState().setActiveRoom(ROOM)
    const running = createMockClient()
    ;(running as unknown as { ignore: IgnoreSideEffectHost }).ignore = ignore
    cleanup = setupIgnoreSideEffects(running)
    await vi.advanceTimersByTimeAsync(0)

    expect(ignore.fetchIgnoredUsersForRoom.mock.calls).toEqual([[ROOM]])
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
