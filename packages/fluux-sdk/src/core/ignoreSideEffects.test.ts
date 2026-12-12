/**
 * Ignored users sync (docs/XEP-IGNORED_USERS.md): a room's list is read on its
 * first activation in a session. Only an authoritative read lets local edits
 * replace the server's item, and unedited entries come from that read.
 */
import { xml } from '@xmpp/client'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { localStorageMock, createMockClient, sessionPhase } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

import { setupIgnoreSideEffects } from './ignoreSideEffects'
import { connectionStore } from '../stores/connectionStore'
import { ignoreStore, type IgnoredUser } from '../stores/ignoreStore'
import { roomStore } from '../stores/roomStore'
import { setStorageScopeJid, _resetStorageScopeForTesting } from '../utils/storageScope'
import type { IgnoreSideEffectHost } from './sideEffectHost'
import { Ignore } from './modules/Ignore'
import type { ModuleDependencies } from './modules/BaseModule'
import { NS_IGNORED_USERS, NS_PUBSUB, NS_XMPP_STANZAS } from './namespaces'
import type { PepFetch } from './modules/PepNode'

const ROOM = 'room@conference.example.com'
const OTHER_ROOM = 'other@conference.example.com'
const THIRD_ROOM = 'third@conference.example.com'
const spammer = { identifier: 'occ-spam', displayName: 'Spammer' }
const troll = { identifier: 'occ-troll', displayName: 'Troll' }
const flooder = { identifier: 'occ-flood', displayName: 'Flooder' }
const cached = { identifier: 'occ-cached', displayName: 'Cached user' }

type Read = PepFetch<IgnoredUser[]>
const listed = (...users: IgnoredUser[]): Read => ({ status: 'ok', items: [users] })
const unanswered: Read = { status: 'unavailable' }
const stanzaError = (condition: string, message = condition, xmlns = NS_XMPP_STANZAS) =>
  Object.assign(new Error(message), {
    name: 'StanzaError', condition,
    element: xml('error', { type: 'cancel' }, xml(condition, { xmlns })),
  })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

describe('setupIgnoreSideEffects', () => {
  const ignore = {
    readIgnoredUsersForRoom: vi.fn<(roomJid: string) => Promise<Read>>(),
    setIgnoredUsers: vi.fn<(roomJid: string, users: IgnoredUser[]) => Promise<void>>(),
    removeIgnoredUsers: vi.fn<(roomJid: string) => Promise<void>>(),
  }
  const host: IgnoreSideEffectHost = {
    async readIgnoredUsersForRoom(roomJid) {
      const read = await ignore.readIgnoredUsersForRoom(roomJid)
      if (read.status === 'refused' || read.status === 'unavailable') return read
      return { ...read, replace: users => users === null
        ? ignore.removeIgnoredUsers(roomJid)
        : ignore.setIgnoredUsers(roomJid, users) }
    },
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
    ignore.readIgnoredUsersForRoom.mockReset().mockResolvedValue(listed())
    ignore.setIgnoredUsers.mockReset().mockResolvedValue(undefined)
    ignore.removeIgnoredUsers.mockReset().mockResolvedValue(undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    client = createMockClient()
    ;(client as unknown as { ignore: IgnoreSideEffectHost }).ignore = host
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
    ignore.readIgnoredUsersForRoom.mockReturnValue(deferred<Read>().promise)
    await open(ROOM)

    ignoreUser(troll)
    await vi.advanceTimersByTimeAsync(1_500)

    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  it('merges an early ignore and unignore without uploading untouched cached entries', async () => {
    ignoreStore.getState().setIgnoredForRoom(ROOM, [spammer, cached])
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)

    ignoreUser(troll)
    ignoreStore.getState().removeIgnored(ROOM, spammer.identifier)
    fetch.resolve(listed(spammer, flooder))
    await vi.advanceTimersByTimeAsync(0)

    expect(ignored()).toEqual([flooder, troll])
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [flooder, troll]]])
    expect(ignore.removeIgnoredUsers).not.toHaveBeenCalled()
  })

  it('lets the server list win when nothing changed locally', async () => {
    ignore.readIgnoredUsersForRoom.mockResolvedValue(listed(spammer))
    await open(ROOM)
    await debounce()

    expect(ignored()).toEqual([spammer])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  it('discards a fetch that resolves after a disconnect', async () => {
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValue(fetch.promise)
    await open(ROOM)

    setStatus('disconnected')
    fetch.resolve(listed(spammer))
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

  it.each<Read>([unanswered, { status: 'refused', condition: 'forbidden' }])(
    'does not publish or retract after an unsuccessful read ($status), and merges queued edits on recovery',
    async (failure) => {
      ignoreStore.getState().setIgnoredForRoom(ROOM, [spammer])
      ignore.readIgnoredUsersForRoom.mockResolvedValue(failure)
      await open(ROOM)

      ignoreStore.getState().removeIgnored(ROOM, spammer.identifier)
      await debounce()
      expect(ignored()).toEqual([])
      expect(ignore.removeIgnoredUsers).not.toHaveBeenCalled()

      ignoreUser(troll)
      await debounce()
      expect(ignored()).toEqual([troll])
      expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()

      ignore.readIgnoredUsersForRoom.mockResolvedValue(listed(spammer, flooder))
      await open(OTHER_ROOM)
      await open(ROOM)
      expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [flooder, troll]]])
      expect(ignore.removeIgnoredUsers).not.toHaveBeenCalled()
    },
  )

  it('saves an early addition after the server confirms the item is absent', async () => {
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)
    ignoreUser(troll)

    fetch.resolve({ status: 'absent' })
    await vi.advanceTimersByTimeAsync(0)

    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [troll]]])
  })

  it('keeps an edit made before the room opens without reading the unopened room', async () => {
    ignoreUser(troll)
    await debounce()
    expect(ignore.readIgnoredUsersForRoom).not.toHaveBeenCalled()

    ignore.readIgnoredUsersForRoom.mockResolvedValueOnce(listed(flooder))
    await open(ROOM)
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [flooder, troll]]])
  })

  it('keeps the local cache on an empty read without promoting it into a later publish', async () => {
    ignoreStore.getState().setIgnoredForRoom(ROOM, [cached])
    ignore.readIgnoredUsersForRoom.mockResolvedValueOnce({ status: 'absent' })
    await open(ROOM)

    expect(ignored()).toEqual([cached])
    ignoreUser(troll)
    await debounce()
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [troll]]])
  })

  it('unignores an uncached identifier and keeps an explicit addition already in the cache', async () => {
    ignoreStore.getState().setIgnoredForRoom(ROOM, [cached])
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)

    ignoreStore.getState().removeIgnored(ROOM, spammer.identifier)
    ignoreUser(cached)
    fetch.resolve(listed(spammer, flooder))
    await vi.advanceTimersByTimeAsync(0)

    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [flooder, cached]]])
  })

  it.each([
    { identifier: '', displayName: 'No identifier' },
    { identifier: spammer.identifier, displayName: '' },
  ])('does not queue an invalid add ahead of a valid one ($identifier)', async (invalid) => {
    await open(ROOM)
    ignoreUser(invalid)
    ignoreUser(troll)
    await debounce()

    expect(ignored()).toEqual([troll])
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [troll]]])
  })

  it('uses a valid explicit add instead of an invalid cached entry for the same identifier', async () => {
    ignoreStore.getState().setIgnoredForRoom(ROOM, [{ ...spammer, displayName: '' }])
    await open(ROOM)
    ignoreUser(spammer)
    await debounce()

    expect(ignored()).toEqual([spammer])
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]]])
  })

  it('keeps existing server metadata when an early add repeats an ignored identifier', async () => {
    const serverEntry = { ...spammer, jid: 'spammer@example.com' }
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)
    ignoreUser(spammer)
    ignoreUser(troll)
    fetch.resolve(listed(serverEntry))
    await vi.advanceTimersByTimeAsync(0)

    expect(ignored()).toEqual([serverEntry, troll])
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [serverEntry, troll]]])
  })

  it('keeps the later edit when a synchronous store subscriber undoes an addition', async () => {
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)
    const unsubscribe = ignoreStore.subscribe(() => {
      if (ignoreStore.getState().isIgnored(ROOM, spammer.identifier)) {
        ignoreStore.getState().removeIgnored(ROOM, spammer.identifier)
      }
    })
    try { ignoreUser(spammer) } finally { unsubscribe() }
    fetch.resolve(listed(spammer, flooder))
    await vi.advanceTimersByTimeAsync(0)

    expect(ignored()).toEqual([flooder])
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [flooder]]])
  })

  // Intent: "fetch a room's list lazily on its first activation per session".
  it('fetches a room only on its first activation in a session', async () => {
    expect(ignore.readIgnoredUsersForRoom).not.toHaveBeenCalled()

    for (const jid of [ROOM, OTHER_ROOM, ROOM]) await open(jid)

    expect(ignore.readIgnoredUsersForRoom.mock.calls).toEqual([[ROOM], [OTHER_ROOM]])
  })

  it('fetches a room again in a new session', async () => {
    await open(ROOM)

    setStatus('disconnected')
    await connect()

    expect(ignore.readIgnoredUsersForRoom.mock.calls).toEqual([[ROOM], [ROOM]])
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
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(OTHER_ROOM)
    await open(ROOM)
    ignoreUser(spammer)
    await debounce()
    ignore.setIgnoredUsers.mockClear()

    setStorageScopeJid('other@example.com')
    ignoreStore.getState().rehydrate()
    connectionStore.getState().setJid('other@example.com/laptop')
    fetch.resolve(listed(spammer))
    await vi.advanceTimersByTimeAsync(0)
    ignoreUser(troll)
    await debounce()

    await connect()
    await debounce()

    expect(ignoreStore.getState().getIgnoredForRoom(OTHER_ROOM)).toEqual([])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
    expect(ignore.removeIgnoredUsers).not.toHaveBeenCalled()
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
    expect(ignore.readIgnoredUsersForRoom).toHaveBeenCalledTimes(1)
  })

  // Intent: "discard work from an earlier session" and "publish nothing before the fetch settled".
  it('on a fresh session reads again before sending an edit made while away', async () => {
    const stale = deferred<Read>()
    const again = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(stale.promise).mockReturnValueOnce(again.promise)
    await open(ROOM)

    setStatus('reconnecting')
    ignoreUser(spammer)
    await connect()
    stale.resolve(listed(troll))
    await debounce()
    expect(ignored()).toEqual([spammer])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()

    again.resolve(listed(troll))
    await vi.advanceTimersByTimeAsync(0)
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [troll, spammer]]])
  })

  // Intent: "let the server list win when nothing changed locally", in a fresh session too.
  it('on a fresh session adopts the server list of a room with nothing unsent', async () => {
    await open(ROOM)
    ignoreUser(spammer)
    await debounce()

    ignore.readIgnoredUsersForRoom.mockResolvedValue(listed(troll))
    setStatus('reconnecting')
    await connect()

    expect(ignored()).toEqual([troll])
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(1)
  })

  // Intent: "discard work from an earlier session": a terminal error ends it.
  it('keeps no read and no unsent edit after a terminal error', async () => {
    await open(ROOM)
    setStatus('reconnecting')
    ignoreUser(spammer)

    setStatus('error')
    ignore.readIgnoredUsersForRoom.mockResolvedValue(listed(troll))
    await connect()
    await debounce()

    expect(ignored()).toEqual([troll])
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

    expect(ignore.readIgnoredUsersForRoom).toHaveBeenCalledTimes(1)
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]]])
  })

  // Intent: "fetch a room's list lazily on its first activation per session".
  it('reads the room already open when set up on a running client', async () => {
    cleanup()
    roomStore.getState().setActiveRoom(ROOM)
    const running = createMockClient()
    ;(running as unknown as { ignore: IgnoreSideEffectHost }).ignore = host
    cleanup = setupIgnoreSideEffects(running)
    await vi.advanceTimersByTimeAsync(0)

    expect(ignore.readIgnoredUsersForRoom.mock.calls).toEqual([[ROOM]])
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

  it.each<Read>([unanswered, { status: 'refused', condition: 'forbidden' }])(
    'does not replay an earlier edit until a fresh session can read its list ($status)',
    async (failure) => {
      await open(ROOM)
      setStatus('reconnecting')
      ignoreUser(spammer)
      ignore.readIgnoredUsersForRoom.mockResolvedValue(failure)
      await connect()
      await debounce()

      expect(ignored()).toEqual([spammer])
      expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()

      ignore.readIgnoredUsersForRoom.mockResolvedValue(listed(flooder))
      ignoreUser(troll)
      await debounce()
      expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [flooder, spammer, troll]]])
    })

  // Intent: "discard work from an earlier session": a read the connection cut off settles nothing.
  it('reads again after a lost connection cut a read off, keeping the earlier edit', async () => {
    const cut = deferred<Read>()
    await open(ROOM)
    setStatus('reconnecting')
    ignoreUser(spammer)
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(cut.promise)
    await connect()

    setStatus('reconnecting')
    cut.resolve(unanswered)
    await vi.advanceTimersByTimeAsync(0)
    ignore.readIgnoredUsersForRoom.mockResolvedValue(listed(troll))
    await connect()

    expect(ignored()).toEqual([troll, spammer])
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [troll, spammer]]])
  })

  // Intent: "fetch a room's list lazily on its first activation per session": the status turns online before the session is announced.
  it('reads once a room opened between the online status and the session phase', async () => {
    setStatus('reconnecting')
    setStatus('online')
    await open(ROOM)
    await connect()

    expect(ignore.readIgnoredUsersForRoom.mock.calls).toEqual([[ROOM]])
  })

  // Intent: "publish nothing before the fetch settled", in the session that is about to be announced too.
  it('sends nothing between the online status and the session phase', async () => {
    await open(ROOM)
    setStatus('reconnecting')
    setStatus('online')

    ignoreUser(spammer)
    await debounce()

    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  // Intent: "do what useIgnoreSync does today": a rebinding does not repeat a read or overtake a write.
  it('keeps one read in flight when the client is rebound', async () => {
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)

    cleanup()
    cleanup = setupIgnoreSideEffects(client)
    fetch.resolve(listed(spammer))
    await vi.advanceTimersByTimeAsync(0)

    expect(ignore.readIgnoredUsersForRoom).toHaveBeenCalledTimes(1)
    expect(ignored()).toEqual([spammer])
  })

  it('sends a later edit after the write in flight when the client is rebound', async () => {
    const first = deferred<void>()
    ignore.setIgnoredUsers.mockReturnValueOnce(first.promise)
    await open(ROOM)
    ignoreUser(spammer)
    await debounce()

    cleanup()
    cleanup = setupIgnoreSideEffects(client)
    ignoreUser(troll)
    await debounce()
    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(1)

    first.resolve()
    await debounce()
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]], [ROOM, [spammer, troll]]])
  })

  // Intent: "discard work from an earlier session": a client torn down for good keeps none.
  it('discards a read when the client is torn down', async () => {
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)

    cleanup()
    await vi.advanceTimersByTimeAsync(0)
    fetch.resolve(listed(spammer))
    await vi.advanceTimersByTimeAsync(0)

    expect(ignored()).toEqual([])
  })

  it.each([
    { condition: 'item-not-found', xmlns: NS_XMPP_STANZAS, local: [spammer, troll], writes: [[ROOM, [spammer]]] },
    { condition: 'item-not-found', xmlns: 'urn:example:foreign', local: [troll], writes: [[ROOM, [spammer]], [ROOM, [troll]]] },
    { condition: 'forbidden', xmlns: NS_XMPP_STANZAS, local: [troll], writes: [[ROOM, [spammer]], [ROOM, [troll]]] },
  ])('counts retraction error $condition in $xmlns as done only on confirmed absence', async ({ condition, xmlns, local, writes }) => {
    ignore.removeIgnoredUsers.mockRejectedValueOnce(stanzaError(condition, `${condition}: item-not-found`, xmlns))
    await open(ROOM)
    ignoreUser(spammer)
    await debounce()
    ignoreStore.getState().removeIgnored(ROOM, spammer.identifier)
    await debounce()

    // If the removal was refused, replay it by identifier, not as a retraction of the whole new list.
    ignore.readIgnoredUsersForRoom.mockResolvedValue(listed(spammer, troll))
    setStatus('reconnecting')
    await connect()

    expect(ignored()).toEqual(local)
    expect(ignore.setIgnoredUsers.mock.calls).toEqual(writes)
  })

  it.each([
    { description: 'the wrong room', id: OTHER_ROOM, payload: xml('ignored-users', { xmlns: NS_IGNORED_USERS }) },
    { description: 'an unknown payload', id: ROOM, payload: xml('metadata', { xmlns: NS_IGNORED_USERS }) },
    { description: 'an unsupported entry element', id: ROOM, payload: xml('ignored-users', { xmlns: NS_IGNORED_USERS }, xml('entry', { identifier: 'occ-unknown' })) },
    { description: 'an unreadable user', id: ROOM, payload: xml('ignored-users', { xmlns: NS_IGNORED_USERS }, xml('user', { identifier: 'occ-unknown' })) },
  ])('does not publish over a response containing $description', async ({ id, payload }) => {
    const real = new Ignore({
      sendIQ: () => Promise.resolve(xml('iq', { type: 'result' },
        xml('pubsub', { xmlns: NS_PUBSUB }, xml('items', { node: NS_IGNORED_USERS }, xml('item', { id }, payload))),
      )),
      getCurrentJid: () => 'me@example.com/laptop',
    } as unknown as ModuleDependencies)
    ignore.readIgnoredUsersForRoom.mockImplementation((roomJid) => real.readIgnoredUsersForRoom(roomJid))
    await open(ROOM)

    ignoreUser(troll)
    await debounce()
    expect(ignored()).toEqual([troll])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  it.each([
    stanzaError('forbidden', 'forbidden - item-not-found'),
    stanzaError('item-not-found', 'foreign item-not-found', 'urn:example:foreign'),
    new Error('request ended before item-not-found could be confirmed'),
  ])('does not authorize a write based on item-not-found in error text ($message)', async (error) => {
    await open(ROOM)
    setStatus('reconnecting')
    ignoreUser(spammer)
    const real = new Ignore({
      sendIQ: () => Promise.reject(error),
      getCurrentJid: () => 'me@example.com/laptop',
    } as unknown as ModuleDependencies)
    ignore.readIgnoredUsersForRoom.mockImplementation((roomJid) => real.readIgnoredUsersForRoom(roomJid))

    await connect()
    ignoreUser(troll)
    await debounce()

    expect(ignored()).toEqual([spammer, troll])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  // Intent: "fetch a room's list lazily": a read the old connection can no longer answer is made again.
  it('reads again on resumption a room whose read was still pending', async () => {
    const pending = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(pending.promise).mockResolvedValue(listed(spammer))
    await open(ROOM)

    setStatus('reconnecting')
    await connect('resumed')
    expect(ignored()).toEqual([spammer])

    // The old request times out afterwards and settles nothing.
    pending.resolve(unanswered)
    await debounce()
    expect(ignored()).toEqual([spammer])
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()
  })

  // Intent: "debounce publishes": rebinding is not an edit.
  it('keeps a pending debounce when the client is rebound', async () => {
    await open(ROOM)
    ignoreUser(spammer)
    await vi.advanceTimersByTimeAsync(500)

    cleanup()
    cleanup = setupIgnoreSideEffects(client)
    await vi.advanceTimersByTimeAsync(0)
    expect(ignore.setIgnoredUsers).not.toHaveBeenCalled()

    await debounce()
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]]])
  })

  // Intent: "retry rules of pinnedConversationsSideEffects": rebinding grants no further retry.
  it('does not retry an exhausted publish when the client is rebound', async () => {
    ignore.setIgnoredUsers.mockRejectedValue(new Error('timeout'))
    await open(ROOM)
    ignoreUser(spammer)
    await debounce()
    await vi.advanceTimersByTimeAsync(300_000)

    cleanup()
    cleanup = setupIgnoreSideEffects(client)
    await vi.advanceTimersByTimeAsync(300_000)

    expect(ignore.setIgnoredUsers).toHaveBeenCalledTimes(4)
  })

  // Intent: "discard work from an earlier session": a reply already on its way reaches no torn-down client.
  it('applies no reply queued before the client was torn down', async () => {
    const fetch = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(fetch.promise)
    await open(ROOM)

    fetch.resolve(listed(spammer))
    cleanup()
    await vi.advanceTimersByTimeAsync(0)

    expect(ignored()).toEqual([])
  })

  // Intent: "discard work from an earlier session": set up again after a teardown, the client starts over.
  it('leaves no timer behind a torn-down client, and starts over if set up again', async () => {
    await open(ROOM)
    ignoreUser(spammer)

    cleanup()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)

    cleanup = setupIgnoreSideEffects(client)
    await vi.advanceTimersByTimeAsync(0)
    expect(ignore.readIgnoredUsersForRoom).toHaveBeenCalledTimes(2)
  })

  // Intent: "fetch a room's list lazily on its first activation per session": an activated room keeps its read.
  it('on resumption reads again an interrupted room the user left, and no settled one', async () => {
    const pending = deferred<Read>()
    ignore.readIgnoredUsersForRoom.mockReturnValueOnce(pending.promise)
    await open(ROOM)
    ignoreUser(spammer)
    await open(OTHER_ROOM)

    setStatus('reconnecting')
    await connect('resumed')

    expect(ignore.readIgnoredUsersForRoom.mock.calls).toEqual([[ROOM], [OTHER_ROOM], [ROOM]])
    expect(ignore.setIgnoredUsers.mock.calls).toEqual([[ROOM, [spammer]]])
  })
})
