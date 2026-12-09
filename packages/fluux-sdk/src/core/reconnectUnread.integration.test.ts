/**
 * Reconnect catch-up must count durable history before either entity is opened.
 * Runs the MAM query lifecycle, SDK bindings, stores and IndexedDB cache together;
 * only the transport, session events and clock are simulated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { xml, type Client, type Element } from '@xmpp/client'
import { MAM } from './modules/MAM'
import { Chat } from './modules/Chat'
import type { ModuleDependencies } from './modules/BaseModule'
import { createPresenceReader } from './presenceReader'
import { createDefaultStoreBindings } from './defaultStoreBindings'
import { createStoreBindings } from '../bindings/storeBindings'
import { setupBackgroundSyncSideEffects } from './backgroundSync'
import { createMockClient, localStorageMock, simulateFreshSession } from './sideEffects.testHelpers'
import { roomStore, _resetRoomReadStateForTesting } from '../stores/roomStore'
import { chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { rosterStore } from '../stores/rosterStore'
import { consoleStore } from '../stores/consoleStore'
import { eventsStore } from '../stores/eventsStore'
import { adminStore } from '../stores/adminStore'
import { blockingStore } from '../stores/blockingStore'
import { ignoreStore } from '../stores/ignoreStore'
import * as cache from '../utils/messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { makeReadPointer } from '../stores/shared/readPointer'
import { subscribeSettledReads, type SettledReadEvent } from '../stores/settledReadEvents'
import { messageRowRef } from '../utils/messageIdentity'
import { subscribeDiagnostics, resetDiagnosticsForTesting, type UnreadRecountVerdict } from '../diagnostics/channel'
import type { RoomMessage, Message } from './types'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const ROOM = 'lab@conference.example.test'
const CHAT = 'alice@example.test'
const OWN = 'me@example.test'
const NS_MAM = 'urn:xmpp:mam:2'
const NS_RSM = 'http://jabber.org/protocol/rsm'

// The kind-keyed archive functions correlate their arguments to `kind` only at the call site, so a
// wrapper forwarding a spread argument list to the original needs the loosely-typed call signature.
const forward = <F extends (...args: never[]) => unknown>(fn: F) => fn as unknown as (...args: unknown[]) => ReturnType<F>
const BASE = new Date('2026-09-27T20:00:00Z').getTime()

function chatRow(id: string, offset: number): Message & { stanzaId: string } {
  return {
    type: 'chat', id, stanzaId: `s-${id}`, originId: undefined,
    timestamp: new Date(BASE + offset), body: id, isOutgoing: false,
    from: CHAT, conversationId: CHAT,
  }
}
function roomRow(id: string, offset: number): RoomMessage & { stanzaId: string } {
  return {
    type: 'groupchat', id, stanzaId: `s-${id}`, originId: undefined, occupantId: undefined,
    timestamp: new Date(BASE + offset), body: id, isOutgoing: false,
    from: `${ROOM}/alice`, roomJid: ROOM, nick: 'alice',
  }
}
const ROOM_ROWS = [roomRow('r0', 0), roomRow('r1', 1000), roomRow('r2', 2000)]
const CHAT_ROWS = [chatRow('c0', 0), chatRow('c1', 1000), chatRow('c2', 2000)]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

// fake-indexeddb uses real task turns while MAM and recount timers use the fake clock.
async function settle(ms = 1000): Promise<void> {
  for (let i = 0; i < Math.ceil(ms / 100); i++) {
    await vi.advanceTimersByTimeAsync(100)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}
function counts() {
  return {
    room: roomStore.getState().roomMeta.get(ROOM)?.unreadCount,
    chat: chatStore.getState().conversationMeta.get(CHAT)?.unreadCount,
  }
}
function expectQueriesFinished() {
  expect(roomStore.getState().getRoomMAMQueryState(ROOM)).toMatchObject({ isLoading: false, isCaughtUpToLive: true })
  expect(chatStore.getState().getMAMQueryState(CHAT)).toMatchObject({ isLoading: false, isCaughtUpToLive: true })
}

describe('unread recount after reconnect MAM', () => {
  let host: ReturnType<typeof createMockClient>
  let mam: MAM
  let chat: Chat
  let roomArchive: typeof ROOM_ROWS
  let cleanups: Array<() => void>
  let queries: Array<{ kind: string; after?: string; before?: string }>
  let verdicts: Array<{ kind: string; verdict: UnreadRecountVerdict }>
  let pageSize: number
  let beforeReply: (() => Promise<void>) | undefined

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date('2026-09-28T08:00:00Z'))
    globalThis.indexedDB = new IDBFactory()
    cache._resetDBForTesting()
    _resetStorageScopeForTesting()
    localStorageMock.clear()
    connectionStore.getState().reset()
    chatStore.getState().reset()
    roomStore.getState().reset()
    _resetRoomReadStateForTesting()
    rosterStore.getState().reset()
    setStorageScopeJid(OWN)
    connectionStore.setState({ jid: `${OWN}/lab`, status: 'disconnected' })
    queries = []
    verdicts = []
    cleanups = []
    pageSize = 100
    beforeReply = undefined
    roomArchive = [...ROOM_ROWS]
    resetDiagnosticsForTesting()
    cleanups.push(subscribeDiagnostics(event => {
      if (event.kind === 'unread-recount') verdicts.push({ kind: event.entityKind, verdict: event.verdict })
    }))
    host = createMockClient()
    cleanups.push(createStoreBindings(host, () => ({
      connection: connectionStore.getState(), chat: chatStore.getState(), room: roomStore.getState(),
      roster: rosterStore.getState(), console: consoleStore.getState(), events: eventsStore.getState(),
      admin: adminStore.getState(), blocking: blockingStore.getState(), ignore: ignoreStore.getState(),
    })))
    const collectors = new Map<string, (stanza: Element) => void>()
    const transport = {} as Client
    const deps: ModuleDependencies = {
      stores: createDefaultStoreBindings(), presence: createPresenceReader(),
      getXmpp: () => transport, getCurrentJid: () => connectionStore.getState().jid,
      emit: host._emit, emitSDK: host._emitSDK, sendStanza: vi.fn().mockResolvedValue(undefined),
      registerMAMCollector: (id, handler) => {
        collectors.set(id, handler)
        return () => { collectors.delete(id) }
      },
      sendIQ: async (iq) => {
        const query = iq.getChild('query', NS_MAM)!
        const set = query.getChild('set', NS_RSM)!
        const kind = iq.attrs.to === ROOM ? 'room' : 'chat'
        const after = set.getChildText('after') || undefined
        const before = set.getChild('before') ? set.getChildText('before') ?? '' : undefined
        queries.push({ kind, after, before })
        await beforeReply?.()
        const all = kind === 'room' ? roomArchive : CHAT_ROWS
        const remaining = after
          ? all.slice(all.findIndex(row => row.stanzaId === after) + 1)
          : before ? all.slice(0, all.findIndex(row => row.stanzaId === before)) : all
        const page = remaining.slice(0, pageSize)
        for (const row of page) {
          collectors.get(query.attrs.queryid)?.(xml('message', kind === 'room' ? { from: ROOM } : {},
            xml('result', { xmlns: NS_MAM, queryid: query.attrs.queryid, id: row.stanzaId },
              xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
                xml('delay', { xmlns: 'urn:xmpp:delay', stamp: row.timestamp.toISOString() }),
                xml('message', { from: row.from, to: OWN, type: row.type, id: row.id }, xml('body', {}, row.body))))))
        }
        return xml('iq', { type: 'result' }, xml('fin', { xmlns: NS_MAM, complete: String(page.length === remaining.length) },
          xml('set', { xmlns: NS_RSM },
            ...(page.length ? [xml('first', {}, page[0].stanzaId), xml('last', {}, page.at(-1)!.stanzaId)] : []),
            xml('count', {}, String(all.length)))))
      },
    }
    mam = new MAM(deps)
    chat = new Chat(deps, mam)
    host.internal.mam.catchUpAllConversations.mockImplementation(mam.catchUpAllConversations.bind(mam))
    host.internal.mam.catchUpRoomHistory.mockImplementation(mam.catchUpRoomHistory.bind(mam))
    roomStore.getState().addRoom({
      jid: ROOM, name: 'lab', nickname: 'me', joined: false, isBookmarked: true,
      supportsMAM: true, unreadCount: 0, mentionsCount: 0, occupants: new Map(), typingUsers: new Set(),
    })
    chatStore.getState().addConversation({ id: CHAT, name: 'alice', type: 'chat', unreadCount: 0 })
    await cache.saveMessages('room', [ROOM_ROWS[0]])
    await cache.saveMessages('chat', [CHAT_ROWS[0]])
    roomStore.setState(state => ({
      roomMeta: new Map(state.roomMeta).set(ROOM, { ...state.roomMeta.get(ROOM)!, readPointer: makeReadPointer(ROOM_ROWS[0], 'room') }),
      roomCoverage: new Map([[ROOM, { bottomId: 's-r0', countBottomId: 's-r0' }]]),
    }))
    chatStore.setState(state => ({
      conversationMeta: new Map(state.conversationMeta).set(CHAT, { ...state.conversationMeta.get(CHAT)!, readPointer: makeReadPointer(CHAT_ROWS[0], 'chat') }),
      conversationCoverage: new Map([[CHAT, { bottomId: 's-c0', countBottomId: 's-c0' }]]),
    }))
    cleanups.push(setupBackgroundSyncSideEffects(host))
  })

  afterEach(async () => {
    cleanups.reverse().forEach(cleanup => cleanup())
    chatStore.getState().reset()
    roomStore.getState().reset()
    await settle(200)
    cache._resetDBForTesting()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  async function reconnect() {
    connectionStore.getState().setServerInfo({ identities: [], domain: 'example.test', features: [NS_MAM] })
    simulateFreshSession(host)
    host._emitSDK('room:joined', { roomJid: ROOM, joined: true })
    await settle(13000)
  }

  it('updates both unopened badges after catching up an existing archive', async () => {
    await reconnect()
    expectQueriesFinished()
    expect(await cache.getMessages('room', ROOM)).toHaveLength(3)
    expect(await cache.getMessages('chat', CHAT)).toHaveLength(3)
    await vi.waitFor(() => expect(counts()).toEqual({ room: 2, chat: 2 }))
    expect(roomStore.getState().activeRoomJid).toBeNull()
    expect(chatStore.getState().activeConversationId).toBeNull()
    expect(roomStore.getState().messages.get(ROOM) ?? []).toHaveLength(0)
    expect(chatStore.getState().messages.get(CHAT) ?? []).toHaveLength(0)
    expect(queries).toEqual([
      { kind: 'chat', after: 's-c0', before: undefined },
      { kind: 'room', after: 's-r0', before: undefined },
    ])
    expect(roomStore.getState().getRoomCoverage(ROOM)).toEqual({ bottomId: 's-r0', countBottomId: 's-r0' })
  })

  function holdArchiveWrites() {
    const gate = deferred<void>()
    const save = forward(cache.saveMessages)
    vi.spyOn(cache, 'saveMessages').mockImplementation(async (...args) => {
      const saved = await save(...args)
      await gate.promise
      return saved
    })
    return () => gate.resolve()
  }

  it('waits for durable write acknowledgements after the queries finish and does not poll', async () => {
    const releaseWrites = holdArchiveWrites()
    await reconnect()
    expectQueriesFinished()
    expect(counts()).toEqual({ room: 0, chat: 0 })
    expect(verdicts).toEqual([])
    await settle(60000)
    expect(counts()).toEqual({ room: 0, chat: 0 })
    expect(verdicts).toEqual([])

    releaseWrites()
    await settle()
    await vi.waitFor(() => expect(counts()).toEqual({ room: 2, chat: 2 }))
    expect(verdicts).toHaveLength(2)
    await settle(60000)
    expect(verdicts).toHaveLength(2)
  })

  it('retries initial recounts invalidated by live arrivals for both unopened entities', async () => {
    const gate = deferred<void>()
    const count = forward(cache.countUnreadInArchive)
    // One spy serves both kinds; each kind keeps its own once-held first call and its own call count.
    const rooms = vi.fn((...args: unknown[]) => count('room', ...args))
    const chats = vi.fn((...args: unknown[]) => count('chat', ...args))
    for (const held of [rooms, chats]) {
      const kind = held === rooms ? 'room' : 'chat'
      held.mockImplementationOnce(async (...args: unknown[]) => {
        const result = await count(kind, ...args)
        await gate.promise
        return result
      })
    }
    vi.spyOn(cache, 'countUnreadInArchive').mockImplementation((kind, ...args) =>
      (kind === 'room' ? rooms : chats)(...args) as ReturnType<typeof cache.countUnreadInArchive>)
    await reconnect()
    expectQueriesFinished()
    await vi.waitFor(() => {
      expect(rooms).toHaveBeenCalledTimes(1)
      expect(chats).toHaveBeenCalledTimes(1)
    })
    expect(counts()).toEqual({ room: 0, chat: 0 })

    host._emitSDK('room:message', {
      roomJid: ROOM, message: roomRow('r3', 3000), isLiveArrival: true, incrementUnread: true,
    })
    host._emitSDK('chat:message', { message: chatRow('c3', 3000), isLiveArrival: true })
    await settle()
    expect(counts()).toEqual({ room: 1, chat: 1 })
    gate.resolve()
    await settle()
    await vi.waitFor(() => expect(counts()).toEqual({ room: 3, chat: 3 }))
    const deferredVerdicts = verdicts.filter(({ verdict }) => verdict.status === 'deferred')
    expect(deferredVerdicts).toHaveLength(2)
    expect(deferredVerdicts).toEqual(expect.arrayContaining([
      { kind: 'room', verdict: { status: 'deferred', reason: 'input-version-changed' } },
      { kind: 'chat', verdict: { status: 'deferred', reason: 'input-version-changed' } },
    ]))
    expect(roomStore.getState().activeRoomJid).toBeNull()
    expect(chatStore.getState().activeConversationId).toBeNull()
    await settle(60000)
    expect(rooms).toHaveBeenCalledTimes(2)
    expect(chats).toHaveBeenCalledTimes(2)
  })

  it('keeps failed archive writes uncounted even after the loading flag clears', async () => {
    vi.spyOn(cache, 'saveMessages').mockResolvedValue(false)
    await reconnect()
    expectQueriesFinished()
    expect(await cache.getMessages('room', ROOM)).toHaveLength(1)
    expect(await cache.getMessages('chat', CHAT)).toHaveLength(1)
    expect(counts()).toEqual({ room: 0, chat: 0 })
    expect(verdicts).toEqual([])
    await settle(60000)
    expect(verdicts).toEqual([])
  })

  it('coalesces multiple pages and counts only after the final page completes', async () => {
    pageSize = 1
    const lastPage = deferred<void>()
    beforeReply = async () => {
      if (['s-c1', 's-r1'].includes(queries.at(-1)?.after ?? '')) await lastPage.promise
    }
    await reconnect()
    expect(queries).toHaveLength(4)
    expect(counts()).toEqual({ room: 0, chat: 0 })
    expect(verdicts).toEqual([])
    lastPage.resolve()
    await settle()
    expectQueriesFinished()
    await vi.waitFor(() => expect(counts()).toEqual({ room: 2, chat: 2 }))
    expect(verdicts).toHaveLength(2)
  })

  it('does not double-count duplicate or empty catch-up pages', async () => {
    await reconnect()
    await vi.waitFor(() => expect(counts()).toEqual({ room: 2, chat: 2 }))
    // Re-fetch the same two archive entries, then query after the newest one.
    for (const edge of [0, 2]) {
      const caughtUp = Promise.all([
        mam.catchUpRoomHistory(ROOM, [ROOM_ROWS[edge]]),
        mam.catchUpConversationHistory(CHAT, [CHAT_ROWS[edge]]),
      ])
      await settle()
      await caughtUp
      expectQueriesFinished()
      await vi.waitFor(() => expect(counts()).toEqual({ room: 2, chat: 2 }))
    }
    expect(await cache.getMessages('room', ROOM)).toHaveLength(3)
    expect(await cache.getMessages('chat', CHAT)).toHaveLength(3)
  })

  it('does not let an older request completion unlock a replacement request', async () => {
    const originalReply = deferred<void>()
    beforeReply = () => originalReply.promise
    await reconnect()
    expect(queries).toHaveLength(2)

    const replacementReply = deferred<void>()
    beforeReply = () => replacementReply.promise
    const replaced = Promise.all([
      mam.catchUpRoomHistory(ROOM, [ROOM_ROWS[0]]),
      mam.catchUpConversationHistory(CHAT, [CHAT_ROWS[0]]),
    ])
    await settle()
    expect(queries).toHaveLength(4)
    const roomRequest = roomStore.getState().getRoomMAMQueryState(ROOM).loadingRequestId
    const chatRequest = chatStore.getState().getMAMQueryState(CHAT).loadingRequestId
    expect(roomRequest).toBeDefined()
    expect(chatRequest).toBeDefined()

    originalReply.resolve()
    await settle()
    expect(roomStore.getState().getRoomMAMQueryState(ROOM)).toMatchObject({ isLoading: true, loadingRequestId: roomRequest })
    expect(chatStore.getState().getMAMQueryState(CHAT)).toMatchObject({ isLoading: true, loadingRequestId: chatRequest })
    expect(counts()).toEqual({ room: 0, chat: 0 })
    expect(verdicts).toEqual([])

    replacementReply.resolve()
    await settle()
    await replaced
    expectQueriesFinished()
    await vi.waitFor(() => expect(counts()).toEqual({ room: 2, chat: 2 }))
    expect(verdicts).toHaveLength(2)
  })

  it('drops pending recounts when an account reset recreates the same entity ids', async () => {
    const releaseWrites = holdArchiveWrites()
    await reconnect()
    expectQueriesFinished()
    expect(counts()).toEqual({ room: 0, chat: 0 })

    connectionStore.getState().setStatus('disconnected')
    chatStore.getState().reset()
    roomStore.getState().reset()
    setStorageScopeJid('other@example.test')
    connectionStore.setState({ jid: 'other@example.test/lab' })
    roomStore.getState().addRoom({
      jid: ROOM, name: 'other account', nickname: 'other', joined: true, isBookmarked: true,
      unreadCount: 7, mentionsCount: 0, occupants: new Map(), typingUsers: new Set(),
    })
    chatStore.getState().addConversation({ id: CHAT, name: 'other account', type: 'chat', unreadCount: 7 })
    expect(counts()).toEqual({ room: 7, chat: 7 })
    releaseWrites()
    await settle()
    expect(counts()).toEqual({ room: 7, chat: 7 })
    expect(verdicts).toEqual([])
  })

  it('waits for the next session catch-up when the previous session closes before writes settle', async () => {
    const releaseWrites = holdArchiveWrites()
    await reconnect()
    connectionStore.getState().setStatus('disconnected')
    roomStore.getState().resetRoomMAMStates()
    chatStore.getState().resetMAMStates()
    releaseWrites()
    await settle()
    expect(counts()).toEqual({ room: 0, chat: 0 })
    expect(verdicts).toEqual([])

    await reconnect()
    expectQueriesFinished()
    await vi.waitFor(() => expect(counts()).toEqual({ room: 2, chat: 2 }))
  })

  it('keeps the coverage guard when a pending recount becomes runnable', async () => {
    const releaseWrites = holdArchiveWrites()
    await reconnect()
    roomStore.setState({ roomCoverage: new Map([[ROOM, { bottomId: 's-r2', countBottomId: 's-r2' }]]) })
    chatStore.setState({ conversationCoverage: new Map([[CHAT, { bottomId: 's-c2', countBottomId: 's-c2' }]]) })
    releaseWrites()
    await settle()
    expect(counts()).toEqual({ room: 0, chat: 0 })
    expect(verdicts).toHaveLength(2)
    expect(verdicts.every(({ verdict }) => verdict.status === 'deferred' && verdict.reason === 'coverage-short-of-floor')).toBe(true)
    await settle(60000)
    expect(verdicts).toHaveLength(2)
  })

  it('announces entities read elsewhere once catch-up proves nothing is unread', async () => {
    // Another client read both entities through their newest messages; this one was offline.
    roomStore.setState(state => ({
      roomMeta: new Map(state.roomMeta).set(ROOM, { ...state.roomMeta.get(ROOM)!, readPointer: makeReadPointer(ROOM_ROWS.at(-1)!, 'room') }),
    }))
    chatStore.setState(state => ({
      conversationMeta: new Map(state.conversationMeta).set(CHAT, { ...state.conversationMeta.get(CHAT)!, readPointer: makeReadPointer(CHAT_ROWS.at(-1)!, 'chat') }),
    }))
    const settled: SettledReadEvent[] = []
    cleanups.push(subscribeSettledReads(event => settled.push(event)))
    const releaseWrites = holdArchiveWrites()
    await reconnect()
    expect(settled).toEqual([])

    releaseWrites()
    await settle()
    await vi.waitFor(() => expect(settled).toHaveLength(2))
    expect(counts()).toEqual({ room: 0, chat: 0 })
    expect(settled).toEqual(expect.arrayContaining([{ kind: 'chat', conversationId: CHAT }, { kind: 'room', conversationId: ROOM }]))
  })

  it('announces nothing for entities with unread messages after catch-up', async () => {
    const settled: SettledReadEvent[] = []
    cleanups.push(subscribeSettledReads(event => settled.push(event)))
    await reconnect()
    await vi.waitFor(() => expect(counts()).toEqual({ room: 2, chat: 2 }))
    expect(settled).toEqual([])
  })

  // A room the user never opened has no read position. Each brief drop that ends
  // in a fresh session adds one message to its archive, and the badge must keep
  // rising with them, as it does when the connection never drops.
  it('raises a room without a read position at every fresh-session catch-up', async () => {
    roomStore.setState(state => ({
      roomMeta: new Map(state.roomMeta).set(ROOM, { ...state.roomMeta.get(ROOM)!, readPointer: undefined, historyFloor: new Date(BASE + 500) }),
    }))
    await reconnect()
    await vi.waitFor(() => expect(counts().room).toBe(2))
    for (const [id, offset, unread] of [['r3', 3000, 3], ['r4', 4000, 4], ['r5', 5000, 5]] as const) {
      connectionStore.getState().setStatus('disconnected')
      roomStore.getState().resetRoomMAMStates()
      chatStore.getState().resetMAMStates()
      roomArchive.push(roomRow(id, offset))
      await reconnect()
      await vi.waitFor(() => expect(counts().room).toBe(unread))
    }
  })

  // A live room message as the server sends it, with the delay a resumed stream's
  // resend or the room's join-time history adds. ejabberd stamps a resend with
  // its own domain and the text Resent; Prosody stamps it with the account's bare
  // address; a room stamps its history with the room's address (XEP-0045 §7.2.13).
  function delayedRoomStanza(row: RoomMessage & { stanzaId: string }, delayFrom: string, text?: string): Element {
    return xml('message', { from: row.from, to: `${OWN}/lab`, type: 'groupchat', id: row.id },
      xml('body', {}, row.body),
      xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: ROOM, id: row.stanzaId }),
      xml('delay', { xmlns: 'urn:xmpp:delay', from: delayFrom, stamp: row.timestamp.toISOString() }, ...(text ? [text] : [])))
  }

  // The client opens the replay window as the stream resumes, before the server
  // resends what it queued, and closes it once the server answers after them.
  async function duringReplay(...stanzas: Element[]) {
    const endReplay = connectionStore.getState().beginReplay()
    for (const stanza of stanzas) chat.handle(stanza)
    endReplay()
    await settle()
  }
  const FIVE_MISSED = [1, 2, 3, 4, 5].map(i => roomRow(`r${i}`, i * 1000))

  it.each([
    ['ejabberd', 'example.test', 'Resent'],
    ['Prosody', OWN, undefined],
  ])('counts five room messages %s resends after one resumed stream', async (_server, delayFrom, text) => {
    roomStore.getState().updateRoom(ROOM, { joined: true })
    await duringReplay(...FIVE_MISSED.map(row => delayedRoomStanza(row, delayFrom, text)))
    await vi.waitFor(() => expect(counts().room).toBe(5))
    expect((await cache.getMessages('room', ROOM)).map(message => message.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5'])
  })

  // The delay's sender is only a claim: outside a resumed stream's replay the
  // same stamp does not make a delayed room message unread.
  it('keeps a room message stamped by the own server read outside a resumed stream', async () => {
    roomStore.getState().updateRoom(ROOM, { joined: true })
    chat.handle(delayedRoomStanza(ROOM_ROWS[1], 'example.test', 'Resent'))
    await settle()
    expect((await cache.getMessages('room', ROOM)).map(message => message.id)).toEqual(['r0', 'r1'])
    expect(counts().room).toBe(0)
  })

  // The stream can drop after a message reached the client but before the client
  // acknowledged it, so the server resends a message the client already holds.
  it('counts a resent room message once when its live copy already arrived', async () => {
    roomStore.getState().updateRoom(ROOM, { joined: true })
    const row = ROOM_ROWS[1]
    chat.handle(xml('message', { from: row.from, to: `${OWN}/lab`, type: 'groupchat', id: row.id },
      xml('body', {}, row.body),
      xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: ROOM, id: row.stanzaId })))
    await settle()
    await vi.waitFor(() => expect(counts().room).toBe(1))
    await duringReplay(delayedRoomStanza(row, 'example.test', 'Resent'))
    expect(counts().room).toBe(1)
    expect((await cache.getMessages('room', ROOM)).map(message => message.id)).toEqual(['r0', 'r1'])
  })

  // A stream can drop before the client acknowledges a message, so the server
  // resends one the client already holds, the live copy or an earlier resend;
  // a fresh session's rejoin can repeat a live message in the room's history.
  // Leaving the room in between releases its copy from memory, which leaves
  // only the archive to recognise the repeat.
  it.each([
    ['resent', 'live'],
    ['resent', 'resent'],
    ['repeated in join history', 'live'],
  ] as const)('counts a room message once when it is %s after leaving the room released its %s copy', async (second, first) => {
    roomStore.getState().updateRoom(ROOM, { joined: true })
    connectionStore.getState().setWindowVisible(false)
    roomStore.getState().setActiveRoom(ROOM)
    const row = ROOM_ROWS[1]
    const resend = () => delayedRoomStanza(row, 'example.test', 'Resent')
    if (first === 'resent') await duringReplay(resend())
    else {
      chat.handle(xml('message', { from: row.from, to: `${OWN}/lab`, type: 'groupchat', id: row.id },
        xml('body', {}, row.body),
        xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: ROOM, id: row.stanzaId })))
      await settle()
    }
    await vi.waitFor(() => expect(counts().room).toBe(1))
    roomStore.getState().setActiveRoom(null)
    expect(roomStore.getState().messages.get(ROOM) ?? []).toHaveLength(0)
    await settle()
    expect(counts().room).toBe(1)
    if (second === 'resent') await duringReplay(resend())
    else chat.handle(delayedRoomStanza(row, ROOM))
    await settle(5000)
    expect(counts().room).toBe(1)
    expect((await cache.getMessages('room', ROOM)).map(message => message.id)).toEqual(['r0', 'r1'])
  })

  it('keeps join-time room history read, even during a resumed stream', async () => {
    roomStore.getState().updateRoom(ROOM, { joined: true })
    await duringReplay(...ROOM_ROWS.slice(1).map(row => delayedRoomStanza(row, ROOM)))
    expect((await cache.getMessages('room', ROOM)).map(message => message.id)).toEqual(['r0', 'r1', 'r2'])
    expect(counts().room).toBe(0)
  })

  it('raises a room without a read position by five after one outage that ends in a fresh session', async () => {
    roomStore.setState(state => ({
      roomMeta: new Map(state.roomMeta).set(ROOM, { ...state.roomMeta.get(ROOM)!, readPointer: undefined, historyFloor: new Date(BASE + 500) }),
    }))
    await reconnect()
    await vi.waitFor(() => expect(counts().room).toBe(2))
    connectionStore.getState().setStatus('disconnected')
    roomStore.getState().resetRoomMAMStates()
    chatStore.getState().resetMAMStates()
    roomArchive.push(...[3, 4, 5, 6, 7].map(i => roomRow(`r${i}`, i * 1000)))
    await reconnect()
    await vi.waitFor(() => expect(counts().room).toBe(7))
  })

  // alice's 1:1 message as the server sends it: live, or resent by a resumed stream
  // with the delay ejabberd (its domain and the text Resent) or Prosody (the
  // account's bare address) adds, carrying the archive id the account's own
  // archive gave it.
  function chatStanza(row: Message & { stanzaId: string }, delay?: { from: string; text?: string }): Element {
    return xml('message', { from: `${row.from}/phone`, to: `${OWN}/lab`, type: 'chat', id: row.id },
      xml('body', {}, row.body),
      xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: OWN, id: row.stanzaId }),
      ...(delay ? [xml('delay', { xmlns: 'urn:xmpp:delay', from: delay.from, stamp: row.timestamp.toISOString() }, ...(delay.text ? [delay.text] : []))] : []))
  }
  const EJABBERD_RESEND = { from: 'example.test', text: 'Resent' }

  // A resumed stream also delivers 1:1 messages for the first time: those sent
  // while the connection was down. Each still counts once.
  it.each([
    ['ejabberd', EJABBERD_RESEND],
    ['Prosody', { from: OWN }],
  ])('counts five 1:1 messages %s resends after one resumed stream', async (_server, delay) => {
    rosterStore.getState().setContacts([{ jid: CHAT, name: 'alice', subscription: 'both', groups: [], presence: 'offline' }])
    const missed = [1, 2, 3, 4, 5].map(i => chatRow(`c${i}`, i * 1000))
    await duringReplay(...missed.map(row => chatStanza(row, delay)))
    await vi.waitFor(() => expect(counts().chat).toBe(5))
    expect((await cache.getMessages('chat', CHAT)).map(message => message.id)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5'])
  })

  // An archive page stores 1:1 messages without counting them, so a fresh
  // session's offline delivery of a message one stored still counts: outside a
  // resumed stream's replay the server's delay stamp does not mark a resend.
  it('counts a 1:1 offline message an archive page stored before its delivery', async () => {
    rosterStore.getState().setContacts([{ jid: CHAT, name: 'alice', subscription: 'both', groups: [], presence: 'offline' }])
    const row = CHAT_ROWS[1]
    await cache.saveMessages('chat', [row])
    chat.handle(chatStanza(row, { from: 'example.test', text: 'Offline Storage' }))
    await settle()
    expect(counts().chat).toBe(1)
    expect((await cache.getMessages('chat', CHAT)).map(message => message.id)).toEqual(['c0', 'c1'])
  })

  // A stream can drop before the client acknowledges a message, and a page
  // killed without its unload handlers saves an acknowledgement count older than
  // what it stored, so the resumed stream resends a message the client already
  // holds, the live copy or an earlier resend. Leaving the conversation released
  // its copy from memory, which leaves the archive to recognise it and the
  // conversation's preview to show it was counted.
  // A message sent to another of the account's devices reaches this one as a
  // carbon, whose resend carries the server's delay outside the forwarded copy.
  it.each(['live', 'resent', 'carbon'] as const)('counts a 1:1 message once when it is resent after leaving the conversation released its %s copy', async (first) => {
    rosterStore.getState().setContacts([{ jid: CHAT, name: 'alice', subscription: 'both', groups: [], presence: 'offline' }])
    connectionStore.getState().setWindowVisible(false)
    chatStore.getState().setActiveConversation(CHAT)
    const row = CHAT_ROWS[1]
    const copy = (delay?: { from: string; text?: string }) => first === 'carbon'
      ? xml('message', { from: OWN, to: `${OWN}/lab` },
        ...(delay ? [xml('delay', { xmlns: 'urn:xmpp:delay', from: delay.from, stamp: row.timestamp.toISOString() }, ...(delay.text ? [delay.text] : []))] : []),
        xml('received', { xmlns: 'urn:xmpp:carbons:2' }, xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, chatStanza(row))))
      : chatStanza(row, delay)
    if (first === 'resent') await duringReplay(copy(EJABBERD_RESEND))
    else {
      chat.handle(copy())
      await settle()
    }
    await vi.waitFor(() => expect(counts().chat).toBe(1))
    chatStore.getState().setActiveConversation(null)
    expect(chatStore.getState().messages.get(CHAT) ?? []).toHaveLength(0)
    await settle()
    expect(counts().chat).toBe(1)
    await duringReplay(copy(EJABBERD_RESEND))
    await settle(5000)
    expect(counts().chat).toBe(1)
    expect((await cache.getMessages('chat', CHAT)).map(message => message.id)).toEqual(['c0', 'c1'])
  })

  // When a stream resends several messages the client already counted, the
  // conversation's preview is the newest of them, and each older one still
  // counts only once.
  it('counts two 1:1 messages once each when a resumed stream resends both after leaving the conversation', async () => {
    rosterStore.getState().setContacts([{ jid: CHAT, name: 'alice', subscription: 'both', groups: [], presence: 'offline' }])
    connectionStore.getState().setWindowVisible(false)
    chatStore.getState().setActiveConversation(CHAT)
    chat.handle(chatStanza(CHAT_ROWS[1]))
    await settle()
    chat.handle(chatStanza(CHAT_ROWS[2]))
    await settle()
    await vi.waitFor(() => expect(counts().chat).toBe(2))
    chatStore.getState().setActiveConversation(null)
    await duringReplay(chatStanza(CHAT_ROWS[1], EJABBERD_RESEND), chatStanza(CHAT_ROWS[2], EJABBERD_RESEND))
    await settle(5000)
    expect(counts().chat).toBe(2)
    expect((await cache.getMessages('chat', CHAT)).map(message => message.id)).toEqual(['c0', 'c1', 'c2'])
  })

  // The store saves its state at most once a second, so a tab killed just after
  // a message arrived reopens with the message in the archive but not in the
  // restored count: the resumed stream's resend is the only count it gets.
  it.each([
    ['no preview', undefined],
    ['an older preview', CHAT_ROWS[0]],
  ])('counts a resent 1:1 message the archive holds when the restored conversation has %s', async (_state, preview) => {
    rosterStore.getState().setContacts([{ jid: CHAT, name: 'alice', subscription: 'both', groups: [], presence: 'offline' }])
    const row = CHAT_ROWS[1]
    await cache.saveMessages('chat', [row])
    chatStore.setState(state => ({
      conversationMeta: new Map(state.conversationMeta).set(CHAT, { ...state.conversationMeta.get(CHAT)!, lastMessage: preview }),
    }))
    await duringReplay(chatStanza(row, EJABBERD_RESEND))
    await settle(5000)
    expect(counts().chat).toBe(1)
    expect((await cache.getMessages('chat', CHAT)).map(message => message.id)).toEqual(['c0', 'c1'])
  })

  // The resumed stream resends what followed a message too, such as its sender's
  // reaction, which must still find the message while that message is checked
  // against the archive.
  it('applies a reaction resent right behind its 1:1 message', async () => {
    rosterStore.getState().setContacts([{ jid: CHAT, name: 'alice', subscription: 'both', groups: [], presence: 'offline' }])
    const row = chatRow('c3', 3000)
    const reaction = xml('message', { from: `${CHAT}/phone`, to: `${OWN}/lab`, type: 'chat', id: 'c3-reaction' },
      xml('reactions', { xmlns: 'urn:xmpp:reactions:0', id: row.id }, xml('reaction', {}, '👍')),
      xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: OWN, id: 's-c3-reaction' }),
      xml('delay', { xmlns: 'urn:xmpp:delay', from: 'example.test', stamp: new Date(row.timestamp.getTime() + 500).toISOString() }, 'Resent'))
    await duringReplay(chatStanza(row, EJABBERD_RESEND), reaction)
    await settle()
    const stored = await cache.getMessages('chat', CHAT)
    expect(stored.map(message => message.id)).toEqual(['c0', 'c3'])
    expect(chatStore.getState().getMessage(CHAT, row.id)?.reactions).toEqual({ '👍': [CHAT] })
    expect(stored[1].reactions).toEqual({ '👍': [CHAT] })
  })

  it('counts from a read pointer advanced while the archive write was pending', async () => {
    const releaseWrites = holdArchiveWrites()
    await reconnect()
    await roomStore.getState().activateRoom(ROOM)
    await chatStore.getState().activateConversation(CHAT)
    roomStore.getState().advanceReadPointer(ROOM, messageRowRef(ROOM_ROWS[1]))
    chatStore.getState().advanceReadPointer(CHAT, messageRowRef(CHAT_ROWS[1]))
    releaseWrites()
    await settle()
    await vi.waitFor(() => expect(counts()).toEqual({ room: 1, chat: 1 }))
    expect(roomStore.getState().roomMeta.get(ROOM)?.readPointer?.identity.messageId).toBe('r1')
    expect(chatStore.getState().conversationMeta.get(CHAT)?.readPointer?.identity.messageId).toBe('c1')
  })

})
