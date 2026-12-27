import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { createHash } from 'node:crypto'
import { setPlatformForTesting } from '@/platform'

const mockInvoke = vi.fn().mockResolvedValue(undefined)

type Listener = () => void
function store<T>(initial: T) {
  let state = initial
  const listeners = new Set<Listener>()
  return {
    getState: () => state,
    subscribe: (listener: Listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    set: (next: T) => {
      state = next
      listeners.forEach((listener) => listener())
    },
  }
}

const { rosterStore, roomStore, connectionStore, chatStore } = vi.hoisted(() => ({
  chatStore: { current: null as unknown },
  rosterStore: { current: null as unknown },
  roomStore: { current: null as unknown },
  connectionStore: { current: null as unknown },
}))

vi.mock('@fluux/sdk', async () => ({
  resolveNotifyLevel: (await import('../../../../packages/fluux-sdk/src/core/notifyLevel')).resolveNotifyLevel,
  get chatStore() { return chatStore.current },
  get rosterStore() { return rosterStore.current },
  get roomStore() { return roomStore.current },
  get connectionStore() { return connectionStore.current },
}))

vi.mock('@/platform/ios/shareSuggestions', () => ({ startIOSShareSuggestions: () => () => {} }))
vi.mock('@/platform/ios/notificationSounds', () => ({ startIOSNotificationSounds: () => () => {} }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => mockInvoke(...args) }))

import { clearAppleConversationMirror, nextMirrorGeneration, serializeWrites } from '@/platform/apple/conversationMirror'
import { pushSenderNames, usePushSenderNames } from './usePushSenderNames'

type Named = { jid: string; name: string; notifyOffPersistent?: boolean; notifyOff?: boolean; notifyAll?: boolean; notifyAllPersistent?: boolean; avatar?: string; avatarHash?: string; joined?: boolean; nickname?: string; occupants?: Map<string, { nick: string }> }
const roster = (...contacts: Named[]) => ({ accountJid: 'me@example.com', isLoaded: true, contacts: new Map(contacts.map((c) => [c.jid, c])) })
const rooms = (...list: Named[]) => ({ rooms: new Map(list.map((r) => [r.jid, r])) })

describe('pushSenderNames', () => {
  it('maps contacts and rooms by JID, skipping blank names', () => {
    expect(pushSenderNames(
      [{ jid: 'alice@example.com', name: 'Alice' }, { jid: 'bob@example.com', name: ' ' }],
      [{ jid: 'team@muc.example.com', name: 'Team' }],
    )).toEqual({
      contacts: { 'alice@example.com': 'Alice' },
      rooms: { 'team@muc.example.com': 'Team' },
    })
  })
})

describe('nextMirrorGeneration', () => {
  // Intent: a reload takes a higher generation, and a store that cannot keep the count never leaves the native
  // side with a larger generation than the one sent: it sends none.
  it('counts up across reloads', () => {
    const values = new Map<string, string>()
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } }
    expect([nextMirrorGeneration(storage), nextMirrorGeneration(storage), nextMirrorGeneration(storage)]).toEqual([1, 2, 3])
  })

  it('gives no generation when the count cannot be saved or read', () => {
    const full = { getItem: () => '7', setItem: () => { throw new DOMException('full', 'QuotaExceededError') } }
    const blocked = { getItem: () => { throw new DOMException('denied', 'SecurityError') }, setItem: () => {} }
    expect(nextMirrorGeneration(full)).toBeNull()
    expect(nextMirrorGeneration(blocked)).toBeNull()
  })
})

describe('serializeWrites', () => {
  // Intent: without a generation, two writes made in order must reach native in that order.
  afterEach(() => { vi.useRealTimers() })

  it('starts a write only after the previous one is acknowledged', async () => {
    vi.useFakeTimers()
    const started: string[] = []
    let release!: () => void
    const send = serializeWrites()
    const first = send(() => { started.push('first'); return new Promise<void>(resolve => { release = resolve }) })
    const second = send(async () => { started.push('second') })
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toEqual(['first'])
    release()
    await Promise.all([first, second])
    expect(started).toEqual(['first', 'second'])
  })

  it('lets the next write go after the wait when an acknowledgement stalls', async () => {
    vi.useFakeTimers()
    const started: string[] = []
    const send = serializeWrites(3000)
    void send(() => { started.push('stalled'); return new Promise<void>(() => {}) })
    const second = send(async () => { started.push('logout') })
    await vi.advanceTimersByTimeAsync(2999)
    expect(started).toEqual(['stalled'])
    await vi.advanceTimersByTimeAsync(1)
    await second
    expect(started).toEqual(['stalled', 'logout'])
  })
})

describe('usePushSenderNames', () => {
  let connectionState: ReturnType<typeof store<{ jid: string | null }>>
  let restorePlatform: () => void
  let rosterState: ReturnType<typeof store<ReturnType<typeof roster>>>
  let chatState: ReturnType<typeof store<{ conversations: Map<string, { id: string; name: string }> }>>
  let roomState: ReturnType<typeof store<ReturnType<typeof rooms>>>

  beforeEach(() => {
    vi.useFakeTimers()
    mockInvoke.mockClear()
    mockInvoke.mockResolvedValue({ written: true })
    rosterState = store(roster())
    roomState = store(rooms())
    chatState = store({ conversations: new Map() })
    chatStore.current = chatState
    rosterStore.current = rosterState
    roomStore.current = roomState
    connectionState = store({ jid: 'me@example.com/phone' as string | null })
    connectionStore.current = connectionState
    vi.stubGlobal('crypto', { subtle: { digest: async (algorithm: string, bytes: ArrayBuffer) =>
      Uint8Array.from(createHash(algorithm.toLowerCase().replace('-', '')).update(new Uint8Array(bytes)).digest()).buffer,
    } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ blob: async () => ({ size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }) }))
    restorePlatform = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
  })

  afterEach(() => {
    restorePlatform()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const shared = () => mockInvoke.mock.calls
    .filter(([command]) => command === 'plugin:push|set_sender_names')
    .map(([, args]) => {
      const { conversations: _conversations, sequence: _sequence, generation: _generation, ...names } = (args as { names: Record<string, unknown> }).names
      return names
    })

  it('logout clears ownership without waiting for a stalled native acknowledgement', async () => {
    let release!: () => void
    mockInvoke.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    const hook = renderHook(() => usePushSenderNames())
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared()).toHaveLength(1)
    await clearAppleConversationMirror()
    expect(shared().at(-1)).toEqual({ account: null, contacts: {}, rooms: {}, avatars: {}, signedOut: true })
    release()
    await vi.advanceTimersByTimeAsync(0)
    // The prompt wipe is followed by a final wipe after the stalled write acknowledges.
    expect(shared()).toHaveLength(3)
    expect(shared().at(-1)).toMatchObject({ account: null })
    hook.unmount()
  })

  it('shares the names once the stores settle', async () => {
    renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice' }))
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team' }))

    await vi.advanceTimersByTimeAsync(1000)

    expect(mockInvoke).toHaveBeenCalledTimes(1)
    expect(mockInvoke).toHaveBeenCalledWith('plugin:push|set_sender_names', {
      names: { account: 'me@example.com', avatars: {}, contacts: { 'alice@example.com': 'Alice' }, rooms: { 'team@muc.example.com': 'Team' }, conversations: [{ account: 'me@example.com', id: 'team@muc.example.com', name: 'Team', kind: 'groupchat' }], sequence: expect.any(Number), generation: expect.any(Number) },
    })
  })

  it('shares the rooms set to Off so the notification extension can drop their pushes', async () => {
    // Intent (FLM-1970): pushes from Off rooms show nothing on iPhone and stay uncounted while Fluux is closed.
    renderHook(() => usePushSenderNames())
    rosterState.set(roster())
    roomState.set(rooms(
      { jid: 'saved@muc.example.com', name: 'Saved', notifyOffPersistent: true },
      { jid: 'session@muc.example.com', name: 'Session', notifyOff: true },
      { jid: 'overridden@muc.example.com', name: 'Overridden', notifyOffPersistent: true, notifyAll: true },
      { jid: 'plain@muc.example.com', name: 'Plain' },
    ))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({ quietRooms: ['saved@muc.example.com', 'session@muc.example.com'] })

    roomState.set(rooms({ jid: 'saved@muc.example.com', name: 'Saved' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).not.toHaveProperty('quietRooms')
  })

  const occupied = (nick = 'Me') => ({ joined: true, nickname: nick, occupants: new Map([[nick, { nick }], ['Alice', { nick: 'Alice' }]]) })

  it('shares each named room at Mentions only whose own nick is confirmed, so the extension can drop pushes that do not name the user', async () => {
    // Intent: a Mentions-only room is listed for the extension. Whether a push then alerts is decided by the extension, tested apart.
    renderHook(() => usePushSenderNames())
    rosterState.set(roster())
    roomState.set(rooms(
      { jid: 'plain@muc.example.com', name: 'Plain', ...occupied() },
      { jid: 'explicit@muc.example.com', name: 'Explicit', notifyAll: false, ...occupied() },
      { jid: 'all@muc.example.com', name: 'All', notifyAllPersistent: true, ...occupied() },
      { jid: 'session-all@muc.example.com', name: 'Session all', notifyAll: true, ...occupied() },
      { jid: 'off@muc.example.com', name: 'Off', notifyOffPersistent: true, ...occupied() },
      { jid: 'unnamed@muc.example.com', name: ' ', ...occupied() },
      { jid: 'unconfirmed@muc.example.com', name: 'Unconfirmed' },
    ))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({
      mentionsOnlyRooms: ['explicit@muc.example.com', 'plain@muc.example.com'],
      quietRooms: ['off@muc.example.com'],
    })
  })

  it('stops listing a room whose nick changed without confirmed presence, but keeps one that is only suspended', async () => {
    // Intent: a mention of the new nick must not meet the previous nick the extension remembers.
    renderHook(() => usePushSenderNames())
    rosterState.set(roster())
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', ...occupied() }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({ mentionsOnlyRooms: ['team@muc.example.com'] })

    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', ...occupied(), joined: false }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({ mentionsOnlyRooms: ['team@muc.example.com'] })

    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', ...occupied(), joined: false, nickname: 'Newnick' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).not.toHaveProperty('mentionsOnlyRooms')
  })

  it('stops filtering a room at once when the user chooses All messages', async () => {
    // Intent: locking the phone right after choosing All messages must not leave plain pushes dropped.
    renderHook(() => usePushSenderNames())
    rosterState.set(roster())
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', ...occupied() },
      { jid: 'other@muc.example.com', name: 'Other', ...occupied() }))
    await vi.advanceTimersByTimeAsync(1000)
    const before = shared().length

    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', notifyAll: true, ...occupied() },
      { jid: 'other@muc.example.com', name: 'Other', ...occupied() }))
    await vi.advanceTimersByTimeAsync(0)
    expect(shared()).toHaveLength(before + 1)
    expect(shared().at(-1)).toMatchObject({ mentionsOnlyRooms: ['other@muc.example.com'] })
  })

  it('stops filtering a room chosen as All messages while its first share is still unacknowledged', async () => {
    // Intent: the native side may already hold a room's Mentions-only entry before it acknowledges the write.
    let release!: () => void
    mockInvoke.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    renderHook(() => usePushSenderNames())
    rosterState.set(roster())
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', ...occupied() }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared()).toHaveLength(1)
    expect(shared()[0]).toMatchObject({ mentionsOnlyRooms: ['team@muc.example.com'] })

    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', notifyAll: true, ...occupied() }))
    await vi.advanceTimersByTimeAsync(0)
    expect(shared()).toHaveLength(2)
    expect(shared()[1]).not.toHaveProperty('mentionsOnlyRooms')
    release()
  })

  it('numbers every iPhone write so the native side can refuse a stale one that arrives later', async () => {
    // Intent: a write held back and delivered after the All-messages revocation must not restore the filter.
    let release!: () => void
    mockInvoke.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    renderHook(() => usePushSenderNames())
    rosterState.set(roster())
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', ...occupied() }))
    await vi.advanceTimersByTimeAsync(1000)
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', notifyAll: true, ...occupied() }))
    await vi.advanceTimersByTimeAsync(0)
    await clearAppleConversationMirror()
    release()
    const sequences = mockInvoke.mock.calls
      .filter(([command]) => command === 'plugin:push|set_sender_names')
      .map(([, args]) => (args as { names: { sequence?: number; generation?: number } }).names)
    expect(new Set(sequences.map(names => names.generation)).size).toBe(1)
    const numbers = sequences.map(names => names.sequence)
    expect(sequences.length).toBeGreaterThanOrEqual(3)
    expect(numbers.every(value => typeof value === 'number')).toBe(true)
    expect(numbers).toEqual(numbers.map((_, index) => (numbers[0] as number) + index))
  })

  it('writes again only when a name changes', async () => {
    renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice' }))
    await vi.advanceTimersByTimeAsync(1000)

    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockInvoke).toHaveBeenCalledTimes(1)

    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice Martin' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared()).toEqual([
      { account: 'me@example.com', avatars: {}, contacts: { 'alice@example.com': 'Alice' }, rooms: {} },
      { account: 'me@example.com', avatars: {}, contacts: { 'alice@example.com': 'Alice Martin' }, rooms: {} },
    ])
  })

  it('writes while the stores keep changing', async () => {
    renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice' }))
    for (let i = 0; i < 5; i++) {
      roomState.set(rooms())
      await vi.advanceTimersByTimeAsync(400)
    }

    expect(mockInvoke).toHaveBeenCalledTimes(1)
  })

  it('preserves only an uninitialized snapshot and clears on an empty roster response', async () => {
    rosterState.set({ ...roster(), isLoaded: false })
    const hook = renderHook(() => usePushSenderNames())
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared()).toEqual([{ account: 'me@example.com', preserveIfEmpty: true, avatars: {}, contacts: {}, rooms: {} }])

    rosterState.set(roster())
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toEqual({ account: 'me@example.com', avatars: {}, contacts: {}, rooms: {} })
    expect(shared()).toHaveLength(2)

    hook.unmount()
    renderHook(() => usePushSenderNames())
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).not.toHaveProperty('preserveIfEmpty')
  })

  it('clears when the empty roster response arrives before the first write', async () => {
    rosterState.set({ ...roster(), isLoaded: false })
    renderHook(() => usePushSenderNames())
    rosterState.set(roster())
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared()).toEqual([{ account: 'me@example.com', avatars: {}, contacts: {}, rooms: {} }])
  })

  it('publishes an empty snapshot for an authenticated empty roster and removes deleted contacts', async () => {
    renderHook(() => usePushSenderNames())
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared()).toEqual([{ account: 'me@example.com', avatars: {}, contacts: {}, rooms: {} }])
    mockInvoke.mockClear()

    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice' }))
    await vi.advanceTimersByTimeAsync(1000)
    rosterState.set(roster())
    await vi.advanceTimersByTimeAsync(1000)

    expect(shared()).toEqual([
      { account: 'me@example.com', avatars: {}, contacts: { 'alice@example.com': 'Alice' }, rooms: {} },
      { account: 'me@example.com', avatars: {}, contacts: {}, rooms: {} },
    ])
  })

  it('refreshes the mirror when an avatar changes without a name change', async () => {
    renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: 'a'.repeat(40), avatar: 'blob:fixture-a' }))
    await vi.advanceTimersByTimeAsync(1000)
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: 'b'.repeat(40), avatar: 'blob:fixture-b' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared()).toHaveLength(2)
    expect(shared()[1]).toMatchObject({ avatars: { 'alice@example.com': 'b'.repeat(40) } })
    expect(mockInvoke).toHaveBeenCalledWith('plugin:push|set_notification_avatar', {
      avatar: { account: 'me@example.com', hash: 'b'.repeat(40), data: 'AQID' },
    })
  })

  it('mirrors real room participants under the same bare JID as its name and avatar', async () => {
    const jid = 'team@muc.example.com'
    const entity = { jid, name: 'Team', avatarHash: 'a'.repeat(40), avatar: 'blob:room',
      joined: true, nickname: 'Me', occupants: new Map(['Me', 'Alice', 'Bob'].map(nick => [nick, { nick }])) }
    const hook = renderHook(() => usePushSenderNames())
    roomState.set(rooms(entity))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({
      rooms: { [jid]: 'Team' }, avatars: { [jid]: 'a'.repeat(40) },
      roomParticipants: { [jid]: { ownNick: 'Me', nicks: ['Alice', 'Bob', 'Me'] } },
    })
    expect(mockInvoke).toHaveBeenCalledWith('plugin:push|set_notification_avatar', {
      avatar: { account: 'me@example.com', hash: 'a'.repeat(40), data: 'AQID' },
    })
    entity.occupants.delete('Bob')
    roomState.set(rooms(entity))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({ roomParticipants: { [jid]: { ownNick: 'Me', nicks: ['Alice', 'Me'] } } })
    connectionState.set({ jid: 'other@example.com/device' })
    hook.unmount()
    await vi.advanceTimersByTimeAsync(0)
    expect(shared().at(-1)).toEqual({ account: null, contacts: {}, rooms: {}, avatars: {} })
  })

  it('does not invent room participants before joining or from another account', async () => {
    const jid = 'team@muc.example.com'
    const entity = { jid, name: 'Team', joined: false, nickname: 'Me',
      occupants: new Map(['Me', 'Alice'].map(nick => [nick, { nick }])) }
    renderHook(() => usePushSenderNames())
    roomState.set(rooms(entity))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)?.roomParticipants ?? {}).toEqual({})
    roomState.set(rooms({ ...entity, joined: true, nickname: 'Missing' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)?.roomParticipants ?? {}).toEqual({})
    connectionState.set({ jid: 'other@example.com/device' })
    roomState.set(rooms({ ...entity, joined: true }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)?.roomParticipants ?? {}).toEqual({})
  })

  it.each(['alice@example.com', 'team@muc.example.com'])('normalizes UUID-keyed cached avatars for %s', async (jid) => {
    renderHook(() => usePushSenderNames())
    const entity = { jid, name: 'Fixture', avatarHash: '12345678-1234-1234-1234-123456789abc', avatar: 'blob:uuid-fixture' }
    if (jid === 'alice@example.com') rosterState.set(roster(entity))
    else roomState.set(rooms(entity))
    await vi.advanceTimersByTimeAsync(1000)
    const hash = createHash('sha1').update(new Uint8Array([1, 2, 3])).digest('hex')
    expect(shared().at(-1)).toMatchObject({ avatars: { [jid]: hash } })
    expect(mockInvoke).toHaveBeenCalledWith('plugin:push|set_notification_avatar', {
      avatar: { account: 'me@example.com', hash, data: 'AQID' },
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each([undefined, 'a'.repeat(40)])('refreshes editor data URIs despite an old hash of %s', async (avatarHash) => {
    renderHook(() => usePushSenderNames())
    const jid = 'team@muc.example.com'
    roomState.set(rooms({ jid, name: 'Team', avatarHash, avatar: 'data:image/png;base64,AQID' }))
    await vi.advanceTimersByTimeAsync(1000)
    const firstHash = createHash('sha1').update(new Uint8Array([1, 2, 3])).digest('hex')
    expect(shared().at(-1)).toMatchObject({ avatars: { [jid]: firstHash } })

    vi.mocked(fetch).mockResolvedValue({ blob: async () => ({ size: 3, arrayBuffer: async () => new Uint8Array([4, 5, 6]).buffer }) } as unknown as Response)
    roomState.set(rooms({ jid, name: 'Team', avatarHash, avatar: 'data:image/png;base64,BAUG' }))
    await vi.advanceTimersByTimeAsync(1000)
    const nextHash = createHash('sha1').update(new Uint8Array([4, 5, 6])).digest('hex')
    expect(shared().at(-1)).toMatchObject({ avatars: { [jid]: nextHash } })
    expect(mockInvoke).toHaveBeenCalledWith('plugin:push|set_notification_avatar', {
      avatar: { account: 'me@example.com', hash: nextHash, data: 'BAUG' },
    })
    expect(shared()).toHaveLength(2)
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('deduplicates normalized images with an existing XMPP hash', async () => {
    const hash = createHash('sha1').update(new Uint8Array([1, 2, 3])).digest('hex')
    renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: hash, avatar: 'blob:fixture' }))
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', avatar: 'data:image/png;base64,AQID' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({ avatars: { 'alice@example.com': hash, 'team@muc.example.com': hash } })
    expect(mockInvoke.mock.calls.filter(([command]) => command === 'plugin:push|set_notification_avatar')).toHaveLength(1)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not revive an old account during avatar normalization', async () => {
    let release!: (value: Response) => void
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve }))
    const hook = renderHook(() => usePushSenderNames())
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', avatar: 'data:image/png;base64,AQID' }))
    await vi.advanceTimersByTimeAsync(1000)
    connectionState.set({ jid: null })
    hook.unmount()
    release({ blob: async () => ({ size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }) } as unknown as Response)
    await vi.advanceTimersByTimeAsync(0)
    expect(shared()).toEqual([{ account: null, contacts: {}, rooms: {}, avatars: {} }])
    expect(mockInvoke.mock.calls.filter(([command]) => command === 'plugin:push|set_notification_avatar')).toHaveLength(0)
  })

  it('removes an avatar while keeping the contact name', async () => {
    renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: 'a'.repeat(40), avatar: 'blob:fixture' }))
    await vi.advanceTimersByTimeAsync(1000)
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({ contacts: { 'alice@example.com': 'Alice' }, avatars: {} })
  })

  it('deduplicates contact and room images with the same hash', async () => {
    renderHook(() => usePushSenderNames())
    const hash = 'a'.repeat(40)
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: hash, avatar: 'blob:fixture' }))
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', avatarHash: hash, avatar: 'blob:fixture' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({ avatars: { 'alice@example.com': hash, 'team@muc.example.com': hash } })
    expect(mockInvoke.mock.calls.filter(([command]) => command === 'plugin:push|set_notification_avatar')).toHaveLength(1)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('waits for cache blob availability and never fetches remote avatar URLs', async () => {
    renderHook(() => usePushSenderNames())
    const hash = 'a'.repeat(40)
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: hash, avatar: 'https://example.com/avatar' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).not.toHaveBeenCalled()
    expect(shared().at(-1)).toMatchObject({ avatars: {} })
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: hash, avatar: 'blob:fixture' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toMatchObject({ avatars: { 'alice@example.com': hash } })
  })

  it('does not retry rejected images on unrelated store updates', async () => {
    mockInvoke.mockResolvedValue({ written: false })
    renderHook(() => usePushSenderNames())
    const contact = { jid: 'alice@example.com', name: 'Alice', avatarHash: 'a'.repeat(40), avatar: 'blob:fixture' }
    rosterState.set(roster(contact))
    await vi.advanceTimersByTimeAsync(1000)
    rosterState.set(roster({ ...contact }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockInvoke.mock.calls.filter(([command]) => command === 'plugin:push|set_notification_avatar')).toHaveLength(1)
  })

  it('mirrors every roster and room hash beyond 200 images', async () => {
    vi.mocked(fetch).mockResolvedValue({ blob: async () => ({ size: 2 * 1024 * 1024 + 1 }) } as unknown as Response)
    renderHook(() => usePushSenderNames())
    rosterState.set(roster(...Array.from({ length: 201 }, (_, index) => ({
      jid: `contact${index}@example.com`, name: `Contact ${index}`,
      avatarHash: index.toString(16).padStart(40, '0'), avatar: `blob:fixture-${index}`,
    }))))
    roomState.set(rooms({ jid: 'team@muc.example.com', name: 'Team', avatarHash: 'f'.repeat(40), avatar: 'blob:fixture-room' }))
    await vi.advanceTimersByTimeAsync(1000)
    const snapshot = shared().at(-1) as { avatars: Record<string, string> }
    expect(Object.keys(snapshot.avatars)).toHaveLength(202)
    expect(snapshot.avatars['team@muc.example.com']).toBe('f'.repeat(40))
  })

  it('mirrors only current conversations and clears on deletion and logout', async () => {
    const hook = renderHook(() => usePushSenderNames())
    chatState.set({ conversations: new Map([['alice@example.com', { id: 'alice@example.com', name: 'Alice' }]]) })
    roomState.set(rooms({ jid: 'team@example.com', name: 'Team' }))
    await vi.advanceTimersByTimeAsync(1000)
    const raw = () => mockInvoke.mock.calls.filter(([command]) => command === 'plugin:push|set_sender_names').at(-1)?.[1].names
    expect(raw().conversations).toEqual([
      { account: 'me@example.com', id: 'alice@example.com', name: 'Alice', kind: 'chat' },
      { account: 'me@example.com', id: 'team@example.com', name: 'Team', kind: 'groupchat' },
    ])
    chatState.set({ conversations: new Map() })
    roomState.set(rooms())
    await vi.advanceTimersByTimeAsync(1000)
    expect(raw().conversations).toEqual([])
    connectionState.set({ jid: null })
    hook.unmount()
    await vi.advanceTimersByTimeAsync(0)
    expect(raw().account).toBeNull()
    expect(raw().conversations ?? []).toEqual([])
  })

  it('wipes on logout even when the hook unmounts immediately', async () => {
    const hook = renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice' }))
    await vi.advanceTimersByTimeAsync(1000)
    connectionState.set({ jid: null })
    hook.unmount()
    await vi.advanceTimersByTimeAsync(0)
    expect(shared().at(-1)).toEqual({ account: null, contacts: {}, rooms: {}, avatars: {} })
  })

  it('wipes before mirroring another account', async () => {
    renderHook(() => usePushSenderNames())
    await vi.advanceTimersByTimeAsync(1000)
    connectionState.set({ jid: 'other@example.com/device' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().slice(-2)).toEqual([
      { account: null, contacts: {}, rooms: {}, avatars: {} },
      { account: 'other@example.com', preserveIfEmpty: true, contacts: {}, rooms: {}, avatars: {} },
    ])
  })

  it.each([false, true])('never relabels retained contacts during a slow account switch (logout: %s)', async (logout) => {
    renderHook(() => usePushSenderNames())
    const hash = 'a'.repeat(40)
    rosterState.set(roster({ jid: 'private@example.com', name: 'Private', avatarHash: hash, avatar: 'blob:private' }))
    roomState.set(rooms({ jid: 'private@muc.example.com', name: 'Private Room', avatarHash: hash, avatar: 'blob:private-room' }))
    await vi.advanceTimersByTimeAsync(1000)
    mockInvoke.mockClear()
    vi.mocked(fetch).mockClear()
    if (logout) connectionState.set({ jid: null })
    connectionState.set({ jid: 'other@example.com/device' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetch).not.toHaveBeenCalled()
    for (const snapshot of shared()) {
      expect(snapshot).toMatchObject({ contacts: {}, rooms: {}, avatars: {} })
    }
    expect(shared().at(-1)).toMatchObject({ account: 'other@example.com', preserveIfEmpty: true })

    roomState.set(rooms())
    rosterState.set({ ...roster({ jid: 'bob@example.com', name: 'Bob', avatarHash: 'b'.repeat(40), avatar: 'blob:bob' }), accountJid: 'other@example.com' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared().at(-1)).toEqual({ account: 'other@example.com', contacts: { 'bob@example.com': 'Bob' }, rooms: {}, avatars: { 'bob@example.com': 'b'.repeat(40) } })
    expect(mockInvoke).toHaveBeenCalledWith('plugin:push|set_notification_avatar', {
      avatar: { account: 'other@example.com', hash: 'b'.repeat(40), data: 'AQID' },
    })
  })

  it('rejects a retained previous-account roster on a fresh hook mount', async () => {
    connectionState.set({ jid: 'other@example.com/device' })
    rosterState.set(roster({ jid: 'private@example.com', name: 'Private', avatarHash: 'a'.repeat(40), avatar: 'blob:private' }))
    renderHook(() => usePushSenderNames())
    await vi.advanceTimersByTimeAsync(1000)
    expect(shared()).toEqual([{ account: 'other@example.com', preserveIfEmpty: true, contacts: {}, rooms: {}, avatars: {} }])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not revive an old account after a pending blob read', async () => {
    let release!: (value: Response) => void
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve }))
    const hook = renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: 'a'.repeat(40), avatar: 'blob:fixture-a' }))
    await vi.advanceTimersByTimeAsync(1000)
    connectionState.set({ jid: null })
    hook.unmount()
    release({ blob: async () => ({ size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }) } as unknown as Response)
    await vi.advanceTimersByTimeAsync(0)
    expect(shared().at(-1)).toMatchObject({ account: null, avatars: {} })
    expect(mockInvoke.mock.calls.filter(([command]) => command === 'plugin:push|set_notification_avatar')).toHaveLength(0)
  })

  it('orders an old-session wipe before a new session across hook remounts', async () => {
    let release!: () => void
    mockInvoke.mockImplementation((command: string) => command === 'plugin:push|set_notification_avatar'
      ? new Promise(resolve => { release = () => resolve({ written: true }) })
      : Promise.resolve())
    const oldSession = renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice', avatarHash: 'a'.repeat(40), avatar: 'blob:fixture' }))
    await vi.advanceTimersByTimeAsync(1000)
    connectionState.set({ jid: null })
    oldSession.unmount()
    connectionState.set({ jid: 'other@example.com/device' })
    rosterState.set({ ...roster({ jid: 'bob@example.com', name: 'Bob' }), accountJid: 'other@example.com' })
    renderHook(() => usePushSenderNames())
    await vi.advanceTimersByTimeAsync(1000)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(shared().at(-1)).toMatchObject({ account: 'other@example.com', contacts: { 'bob@example.com': 'Bob' } })
  })

  it('shares nothing without native push', async () => {
    restorePlatform()
    restorePlatform = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    renderHook(() => usePushSenderNames())
    rosterState.set(roster({ jid: 'alice@example.com', name: 'Alice' }))

    await vi.advanceTimersByTimeAsync(1000)

    expect(mockInvoke).not.toHaveBeenCalled()
  })
})
