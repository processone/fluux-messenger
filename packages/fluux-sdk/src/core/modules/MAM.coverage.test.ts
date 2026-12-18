import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { xml, type Element } from '@xmpp/client'
import { subscribeDiagnostics, type ChatOpenStageDiagnostic, type UnreadRecountVerdict } from '../../diagnostics/channel'
import { MAM } from './MAM'
import type { ModuleDependencies } from './BaseModule'
import { createMockStores, createMockStoreRefs } from '../test-utils'
import { createPresenceReader } from '../presenceReader'
import type { SDKEventSource } from '../types/eventSource'
import type { SDKEvents } from '../types/sdk-events'
import type { Message, RoomMessage } from '../types'
import { createStoreBindings, type StoreRefs } from '../../bindings/storeBindings'
import { roomStore, _resetRoomReadStateForTesting } from '../../stores/roomStore'
import { chatStore, registerChatReadContextLoader } from '../../stores/chatStore'
import { connectionStore } from '../../stores/connectionStore'
import { ignoreStore } from '../../stores/ignoreStore'
import { makeReadPointer } from '../../stores/shared/readPointer'
import * as coverageTools from '../../stores/shared/mamCoverage'
import type { CoverageRecord } from '../../stores/shared/mamCoverage'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../../utils/storageScope'
import * as cache from '../../utils/messageCache'
import { MAM_BACKWARD_SIGNAL_RETRY_PAGES } from '../../utils/mamCatchUpUtils'

const NS = 'urn:xmpp:mam:2'
const ROOM = 'room@conference.example.test'
const PEER = 'peer@example.test'
const SELF = 'me@example.test'
type Kind = 'room' | 'chat'
type Entry = { id: string; at: number; body?: string; correction?: string; reaction?: boolean | string; stanzaAlias?: string; from?: string }
type Page = { entries: Entry[]; complete?: boolean; missingFin?: boolean; missingCursor?: boolean; wait?: () => Promise<void> }
const first: Entry = { id: 'first', at: 2000, body: 'First message' }
const latest: Entry = { id: 'latest', at: 3000, body: 'Latest message' }
const receipt: Entry = { id: 'receipt', at: 1000 }
let unbind: (() => void) | undefined

beforeEach(() => {
  _resetStorageScopeForTesting()
  cache._resetDBForTesting()
  globalThis.indexedDB = new IDBFactory()
  roomStore.getState().reset()
  _resetRoomReadStateForTesting()
  chatStore.getState().reset()
  setStorageScopeJid(SELF)
  connectionStore.setState({ windowVisible: true })
})

afterEach(() => {
  unbind?.()
  _resetStorageScopeForTesting()
  vi.restoreAllMocks()
})

function harness(kind: Kind) {
  const id = kind === 'room' ? ROOM : PEER
  const row = (entry: Entry): Message | RoomMessage => {
    const common = { id: entry.id, stanzaId: `archive-${entry.id}`, body: entry.body ?? '',
      timestamp: new Date(entry.at), isOutgoing: false }
    if (kind !== 'room') return { originId: undefined, ...common, type: 'chat', conversationId: PEER, from: PEER,
      ownArchiveId: common.stanzaId, ownArchiveBy: SELF }
    // Mirror what MAM stamps on a room row it parses out of the archive: without
    // the room's own <stanza-id> authority this fixture would stand for a legacy
    // cached row, and could not be compared with what the pipeline produces.
    const message: RoomMessage = { originId: undefined, occupantId: undefined, ...common, type: 'groupchat', roomJid: ROOM, from: `${ROOM}/peer`, nick: 'peer' }
    return { ...message }
  }
  if (kind === 'room') {
    roomStore.getState().addRoom({ jid: ROOM, name: 'Room', nickname: 'me', joined: true,
      isBookmarked: true, occupants: new Map(), unreadCount: 1, mentionsCount: 0, typingUsers: new Set() })
    roomStore.setState(state => ({ activeRoomJid: ROOM,
      roomMeta: new Map(state.roomMeta).set(ROOM, { ...state.roomMeta.get(ROOM)!,
        unreadCount: 1, readPointer: makeReadPointer(row(first), 'room') }) }))
  } else {
    chatStore.getState().addConversation({ id: PEER, name: 'Peer', type: 'chat', unreadCount: 1 })
    chatStore.setState(state => ({ activeConversationId: PEER,
      conversationMeta: new Map(state.conversationMeta).set(PEER, { ...state.conversationMeta.get(PEER)!,
        unreadCount: 1, readPointer: makeReadPointer(row(first), 'chat') }) }))
  }
  const listeners = new Map<keyof SDKEvents, (payload: never) => void>()
  const source: SDKEventSource = {
    subscribe(event, handler) {
      listeners.set(event, handler as (payload: never) => void)
      return () => { listeners.delete(event) }
    },
  }
  const rosterRefs = createMockStoreRefs().roster
  unbind = createStoreBindings(source, () => ({ roster: rosterRefs, room: roomStore.getState(), chat: chatStore.getState(),
    ignore: ignoreStore.getState(), console: { addEvent() {} } }) as unknown as StoreRefs)
  const stores = createMockStores()
  stores.room.getRoom.mockImplementation(jid => roomStore.getState().getRoom(jid))
  stores.room.getRoomCoverage.mockImplementation(jid => roomStore.getState().getRoomCoverage(jid))
  stores.chat.getConversationCoverage.mockImplementation(jid => chatStore.getState().getConversationCoverage(jid))
  stores.chat.saveDateLookupPage.mockImplementation((...args) => chatStore.getState().saveDateLookupPage(...args))
  stores.chat.placeRemoteDisplayedRow = vi.fn(chatStore.getState().placeRemoteDisplayedRow)
  stores.chat.resolveReadContextBehindBoundary = vi.fn(chatStore.getState().resolveReadContextBehindBoundary)
  stores.chat.discardPurgedRemoteDisplayed?.mockImplementation((...args) => chatStore.getState().discardPurgedRemoteDisplayed(...args))
  const collectors = new Map<string, (stanza: Element) => void>()
  let pages: Page[] = []
  let connection = 0
  const sent: Element[] = []
  const deps: ModuleDependencies = {
    stores, presence: createPresenceReader(), getCurrentJid: () => SELF, getXmpp: () => null,
    getE2EEManager: () => null, sendStanza: async () => {}, emit: () => {},
    emitSDK: (event, payload) => listeners.get(event)?.(payload as never),
    registerMAMCollector: (queryId, collector) => {
      collectors.set(queryId, collector)
      return () => { collectors.delete(queryId) }
    },
    sendIQ: async iq => {
      sent.push(iq)
      const page = pages.shift()
      if (!page) throw new Error('Unexpected archive request')
      await page.wait?.()
      if (page.missingCursor) throw Object.assign(new Error('item-not-found'), { condition: 'item-not-found' })
      const queryId = iq.getChild('query', NS)!.attrs.queryid
      for (const entry of page.entries) {
        collectors.get(queryId)!(xml('message', { from: kind === 'room' ? ROOM : SELF },
          xml('result', { xmlns: NS, queryid: queryId, id: `archive-${entry.id}` },
            xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
              xml('delay', { xmlns: 'urn:xmpp:delay', stamp: new Date(entry.at).toISOString() }),
              xml('message', { xmlns: 'jabber:client', from: entry.from ?? row(entry).from, to: SELF,
                type: kind === 'room' ? 'groupchat' : 'chat', id: entry.id },
              ...(entry.stanzaAlias ? [xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: SELF, id: entry.stanzaAlias })] : []),
              ...(entry.correction ? [xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: entry.correction })] : []),
              ...(entry.body ? [xml('body', {}, entry.body)]
                : entry.reaction ? [xml('reactions', { xmlns: 'urn:xmpp:reactions:0', id: typeof entry.reaction === 'string' ? entry.reaction : 'archive-latest' }, xml('reaction', {}, '👍'))]
                : [xml('received', { xmlns: 'urn:xmpp:chat-markers:0', id: 'acknowledged-message' })]))))))
      }
      if (page.missingFin) return xml('iq', { type: 'result' })
      return xml('iq', { type: 'result' }, xml('fin', { xmlns: NS, complete: String(page.complete ?? false) },
        xml('set', { xmlns: 'http://jabber.org/protocol/rsm' },
          ...(page.entries.length ? [xml('first', {}, `archive-${page.entries[0].id}`),
            xml('last', {}, `archive-${page.entries.at(-1)!.id}`)] : []))))
    },
  }
  const mam = new MAM(deps)
  return {
    id, row, sent,
    coverage: () => kind === 'room' ? roomStore.getState().getRoomCoverage(id) : chatStore.getState().getConversationCoverage(id),
    clearCoverage: (bottomId: string) => kind === 'room'
      ? roomStore.getState().clearRoomCoverage(id, bottomId)
      : chatStore.getState().clearConversationCoverage(id, bottomId),
    watchCoverage: (onCoverage: (record: CoverageRecord | undefined) => void) => kind === 'room'
      ? roomStore.subscribe(state => onCoverage(state.roomCoverage.get(id)))
      : chatStore.subscribe(state => onCoverage(state.conversationCoverage.get(id))),
    restoreCoverage(record?: CoverageRecord) {
      const coverage = coverageTools.deserializeCoverage(coverageTools.serializeCoverage(new Map(record ? [[id, record]] : [])))
      if (kind === 'room') roomStore.setState({ roomCoverage: coverage })
      else chatStore.setState({ conversationCoverage: coverage })
    },
    restoreUnread(unreadCount: number) {
      if (kind === 'room') roomStore.setState(state => ({ roomMeta: new Map(state.roomMeta)
        .set(id, { ...state.roomMeta.get(id)!, unreadCount }),
        rooms: new Map(state.rooms).set(id, { ...state.rooms.get(id)!, unreadCount }) }))
      else chatStore.setState(state => ({ conversationMeta: new Map(state.conversationMeta)
        .set(id, { ...state.conversationMeta.get(id)!, unreadCount }) }))
    },
    recount: () => kind === 'room' ? roomStore.getState().recomputeUnreadForRoom(id, { allowActive: true })
      : chatStore.getState().recomputeUnreadForConversation(id, { allowActive: true }),
    count: () => kind === 'room' ? roomStore.getState().getRoom(id)?.unreadCount : chatStore.getState().conversationMeta.get(id)?.unreadCount,
    pointer: () => kind === 'room' ? roomStore.getState().roomMeta.get(id)?.readPointer : chatStore.getState().conversationMeta.get(id)?.readPointer,
    read: (entry: Entry) => kind === 'room' ? roomStore.getState().advanceReadPointer(id, { id: entry.id })
      : chatStore.getState().advanceReadPointer(id, { id: entry.id }),
    async query(nextPages: Page[], options: { before?: string; after?: string; start?: string; preserveGapMarker?: boolean } = { before: '' }) {
      pages = [...nextPages]
      return kind === 'room' ? mam.queryRoomArchive({ roomJid: id, ...options }) : mam.queryArchive({ with: id, ...options })
    },
    reconnect: () => { connection++ },
    failNextContextWrite: () => { stores.chat.saveDateLookupPage.mockResolvedValueOnce(false) },
    loadContext(marker: string, nextPages: Page[], signal: AbortSignal, nextPage: () => Promise<boolean>) {
      pages = [...nextPages]
      return mam.loadConversationReadContext(id, marker, () => true, () => true, signal, { nextPage })
    },
    async openAtArchiveMarker(marker: string, nextPages: Page[]) {
      pages = [...nextPages]
      chatStore.getState().setActiveConversation(null)
      chatStore.getState().applyRemoteDisplayed(id, marker)
      const openingConnection = connection
      const unregister = registerChatReadContextLoader(() => true, async (chat, target, isCurrent, deadline, trace) => {
        try {
          const apply = await mam.loadConversationReadContext(chat, target, isCurrent, () => connection === openingConnection,
            deadline, { nextPage: async () => true, trace })
          if (typeof apply === 'function') await apply(isCurrent)
        } catch (error) {
          if (isCurrent() && !(error instanceof Error && ['item-not-found', 'Could not save the archive context page'].includes(error.message))) throw error
        }
      })
      try {
        await chatStore.getState().activateConversation(id)
      } finally {
        unregister()
      }
    },
    async cached(entry: Entry) {
      return kind === 'room' ? cache.getMessageByStanzaId('room', id, `archive-${entry.id}`)
        : cache.getMessageByStanzaId('chat', id, `archive-${entry.id}`)
    },
  }
}

function holdCountingRecovery() {
  let entered!: () => void
  let release!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const recover = coverageTools.recoverCoverageForCounting
  const spy = vi.spyOn(coverageTools, 'recoverCoverageForCounting').mockImplementationOnce(async (...args) => {
    const result = await recover(...args)
    entered()
    await gate
    return result
  })
  return {
    ready,
    async finish() {
      release()
      await spy.mock.results[0]?.value
    },
  }
}

it('labels repeated context cursors and reports whether the marker survived the write', async () => {
  const h = harness('chat')
  const events: ChatOpenStageDiagnostic[] = []
  const stop = subscribeDiagnostics(event => {
    if (event.kind === 'chat-open-stage') events.push(event)
  }, { kinds: ['chat-open-stage'] })
  try {
    h.failNextContextWrite()
    await h.openAtArchiveMarker('archive-first', [{ entries: [] }, { entries: [first] }, { entries: [latest], complete: true }])
    await h.openAtArchiveMarker('archive-first', [{ entries: [latest], complete: true }])
    const steps = events.flatMap(event => event.detail ? [event.detail] : [])
    const queries = steps.filter(step => step.phase === 'iq')
    expect(queries.map(q => q.query)).toEqual(['before', 'oldest', 'forward', 'forward'])
    expect(queries[0].cursor).toEqual(expect.any(Number))
    expect(queries[2].cursor).toBe(queries[0].cursor)
    expect(queries[3].cursor).toBe(queries[2].cursor)
    expect(steps.filter(s => s.phase === 'marker').map(s => s.result)).toEqual(['pending', 'resolved'])
    expect(steps.map(s => s.result)).toContain('save-failed')
    expect(JSON.stringify(events)).not.toMatch(/archive-first|@example|First message/)
  } finally {
    stop()
  }
})

it('opens after the exact archive entry when its stanza alias differs (FLM-1479)', async () => {
  const h = harness('chat')
  const anchor = { ...first, stanzaAlias: 'live-platform-directions' }
  await h.openAtArchiveMarker('archive-first', [{ entries: [anchor] }, { entries: [latest], complete: true }])
  expect(chatStore.getState().firstNewMessageMarkers.get(PEER)?.id).toBe('latest')
  expect(await cache.getChatMessageByArchiveId(PEER, 'archive-first')).toMatchObject({ stanzaId: 'live-platform-directions' })
})

it('does not fetch context past an archived older marker when reopening at a usable local boundary (FLM-1708)', async () => {
  const h = harness('chat')
  await h.query([{ entries: [latest], complete: true }])
  await vi.waitFor(() => expect(h.coverage()?.topId).toBe('archive-latest'))
  h.read(latest)
  const pointer = h.pointer()
  expect(pointer?.identity).toMatchObject({ archiveId: 'archive-latest', archiveBy: SELF })
  expect(await h.cached(first)).toBeNull()

  await h.openAtArchiveMarker('archive-first', [{ entries: [] }, { entries: [first] }])
  expect(h.sent.slice(1).map(iq => iq.getChild('query', NS)?.getChild('set', 'http://jabber.org/protocol/rsm')?.getChildText('max')))
    .toEqual(['1', '1'])
  expect(h.pointer()).toEqual(pointer)
  expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  expect(await h.cached(first)).toBeNull()

  await h.openAtArchiveMarker('archive-first', [])
  expect(h.sent).toHaveLength(3)
  expect(h.pointer()).toEqual(pointer)
})

it('lets a click fetch context after a healthy speculative page expires parked (FLM-1708)', async () => {
  const h = harness('chat')
  const controller = new AbortController()
  let parked!: () => void
  const firstPageSucceeded = new Promise<void>(resolve => { parked = resolve })
  const speculation = h.loadContext('archive-first', [{ entries: [first] }, { entries: [{ ...receipt, at: 2500 }] }], controller.signal,
    () => new Promise(resolve => {
      controller.signal.addEventListener('abort', () => resolve(false), { once: true })
      parked()
    })).catch(() => undefined)
  await firstPageSucceeded
  controller.abort(new DOMException('Speculative archive deadline', 'TimeoutError'))
  await speculation
  await h.openAtArchiveMarker('archive-first', [{ entries: [latest], complete: true }])
  const after = h.sent.map(iq => iq.getChild('query', NS)?.getChild('set', 'http://jabber.org/protocol/rsm')?.getChildText('after'))
  expect(after.filter(Boolean)).toEqual(['archive-first', 'archive-first'])
  expect(chatStore.getState().firstNewMessageMarkers.get(PEER)?.id).toBe(latest.id)
})

it('retires a verified reaction marker without moving the read boundary or reprobing', async () => {
  const h = harness('chat')
  const pointer = h.pointer()
  await h.openAtArchiveMarker('archive-reaction', [{ entries: [first] }, { entries: [{ id: 'reaction', at: 4000, reaction: true }] }])
  expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  await h.openAtArchiveMarker('archive-reaction', [])
  expect(h.sent).toHaveLength(2)
  expect(h.pointer()).toEqual(pointer)
})

it('retires a verified correction marker without advancing the pointer or probing again on redelivery', async () => {
  const h = harness('chat')
  await h.query([{ entries: [first], complete: true }])
  await vi.waitFor(() => expect(h.coverage()?.topId).toBe('archive-first'))
  h.read(first)
  const pointer = h.pointer()
  const edit = { id: 'edit', at: 4000, body: 'Meet at two', correction: first.id }
  await h.openAtArchiveMarker('archive-edit', [{ entries: [latest] }, { entries: [edit] }])
  expect(h.sent).toHaveLength(3)
  expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  await h.openAtArchiveMarker('archive-edit', [])
  expect(h.sent).toHaveLength(3)
  expect(h.pointer()).toEqual(pointer)
  expect(await h.cached(edit)).toBeNull()
})

it('retires a verified wrong-chat marker without reprobing it on redelivery (FLM-1708)', async () => {
  const h = harness('chat')
  await h.query([{ entries: [latest], complete: true }])
  await vi.waitFor(() => expect(h.coverage()?.topId).toBe('archive-latest'))
  h.read(latest)
  const pointer = h.pointer()
  const otherChat = { ...first, from: 'dispatcher@example.test', body: 'The entrance has reopened.' }
  await h.openAtArchiveMarker('archive-first', [{ entries: [] }, { entries: [otherChat] }])
  expect(h.sent).toHaveLength(3)
  expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  await h.openAtArchiveMarker('archive-first', [])
  expect(h.sent).toHaveLength(3)
  expect(h.pointer()).toEqual(pointer)
  expect(await h.cached(first)).toBeNull()

  h.reconnect()
  await h.openAtArchiveMarker('archive-first', [{ entries: [] }, { entries: [otherChat] }])
  expect(h.sent).toHaveLength(5)
  expect(h.pointer()).toEqual(pointer)
})

it('retries an inconclusive marker lookup without treating it as proof of absence (FLM-1708)', async () => {
  const h = harness('chat')
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-07-23T10:00:00Z'))
  await h.openAtArchiveMarker('archive-first', [{ entries: [], missingFin: true }])
  expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBe('archive-first')
  await h.openAtArchiveMarker('archive-first', [])
  expect(h.sent).toHaveLength(1)

  now.mockReturnValue(Date.parse('2026-07-23T10:00:06Z'))
  await h.openAtArchiveMarker('archive-first', [{ entries: [first] }, { entries: [latest], complete: true }])
  expect(h.sent).toHaveLength(3)
  expect(chatStore.getState().firstNewMessageMarkers.get(PEER)?.id).toBe('latest')
})

it('checks the archive again after a previously verified read-context cursor is rejected (FLM-1708)', async () => {
  const h = harness('chat')
  await h.openAtArchiveMarker('archive-first', [{ entries: [first] }, { entries: [], missingCursor: true }])
  expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBe('archive-first')
  await h.openAtArchiveMarker('archive-first', [{ entries: [], missingCursor: true }])
  const cursors = h.sent.map(iq => iq.getChild('query', NS)?.getChild('set', 'http://jabber.org/protocol/rsm'))
  expect(cursors.map(cursor => cursor?.getChild('before') ? 'before' : 'after')).toEqual(['before', 'after', 'before'])
  expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
})

it('evicts a rejected cursor after the opening deadline without changing the open view (FLM-1708)', async () => {
  const h = harness('chat')
  let beginPage!: () => void
  const pageRequested = new Promise<void>(resolve => { beginPage = resolve })
  let rejectCursor!: () => void
  const reply = new Promise<void>(resolve => { rejectCursor = resolve })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const opening = h.openAtArchiveMarker('archive-first', [
      { entries: [first] }, { entries: [], missingCursor: true, wait: () => { beginPage(); return reply } },
    ])
    await pageRequested
    await vi.advanceTimersByTimeAsync(5_000)
    await opening
    const opened = h.pointer()
    rejectCursor()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.pointer()).toEqual(opened)
    expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBe('archive-first')
    expect(chatStore.getState().firstNewMessageMarkers.has(PEER)).toBe(false)

    await h.openAtArchiveMarker('archive-first', [{ entries: [], missingCursor: true }])
    expect(h.sent.at(2)?.getChild('query', NS)?.getChild('set', 'http://jabber.org/protocol/rsm')?.getChildText('before'))
      .toBe('archive-first')
    expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  } finally {
    rejectCursor()
    vi.useRealTimers()
  }
})

it('does not reuse anchor mutations from an uncommitted context page (FLM-1708)', async () => {
  const h = harness('chat')
  const reaction = { id: 'meeting-thanks', at: first.at + 100, reaction: first.id }
  h.failNextContextWrite()
  await h.openAtArchiveMarker('archive-first', [{ entries: [first] }, { entries: [reaction, latest], complete: true }])
  expect(await h.cached(first)).toBeNull()
  await h.openAtArchiveMarker('archive-first', [{ entries: [latest], complete: true }])
  expect(h.sent).toHaveLength(3)
  const row = await h.cached(first)
  expect(row?.id).toBe('first')
  expect(row?.reactions).toBeUndefined()
})

it('backs off after the opening deadline without declaring a delayed probe absent (FLM-1708)', async () => {
  const h = harness('chat')
  let beginProbe!: () => void
  const probing = new Promise<void>(resolve => { beginProbe = resolve })
  let sendReply!: () => void
  const reply = new Promise<void>(resolve => { sendReply = resolve })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const opening = h.openAtArchiveMarker('archive-first', [{ entries: [first], wait: () => { beginProbe(); return reply } }])
    await probing
    await vi.advanceTimersByTimeAsync(5_000)
    await opening
    expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBe('archive-first')
    await h.openAtArchiveMarker('archive-first', [])
    expect(h.sent).toHaveLength(1)
    sendReply()

    await vi.advanceTimersByTimeAsync(5_000)
    await h.openAtArchiveMarker('archive-first', [{ entries: [first] }, { entries: [latest], complete: true }])
    expect(h.sent).toHaveLength(3)
    expect(chatStore.getState().firstNewMessageMarkers.get(PEER)?.id).toBe('latest')
  } finally {
    sendReply()
    vi.useRealTimers()
  }
})

it('preserves the known-gap landing after an inactive page cannot find an unread successor (FLM-1708)', async () => {
  const h = harness('chat')
  chatStore.getState().setActiveConversation(null)
  const later = { id: 'later', at: 8000, body: 'I made it to the station.' }
  await cache.saveMessages('chat', [h.row(later) as Message])
  chatStore.setState({ conversationGaps: new Map([[PEER, [{ start: first.at, end: later.at }]]]) })
  chatStore.getState().applyRemoteDisplayed(PEER, 'archive-first')
  const result = await h.loadContext('archive-first', [{ entries: [first] }, { entries: [] }], new AbortController().signal,
    async () => { throw new Error('An empty incomplete page has no continuation cursor') })
  if (typeof result === 'function') await result(() => true)
  expect(chatStore.getState().conversationMeta.get(PEER)?.pendingRemoteDisplayedStanzaId).toBe('archive-first')
  await chatStore.getState().activateConversation(PEER)
  const state = chatStore.getState()
  expect(state.openingReadAnchor?.row.id).toBe(first.id)
  expect(state.firstNewMessageMarkers.has(PEER)).toBe(false)
})

it('keeps the gap fallback when the archived marker is behind the held boundary (FLM-1708)', async () => {
  const h = harness('chat')
  await h.query([{ entries: [latest], complete: true }])
  await vi.waitFor(() => expect(h.coverage()?.topId).toBe('archive-latest'))
  h.read(latest)
  const beyondGap: Entry = { id: 'late-arrival', at: 8000, body: 'I made it to the station.' }
  await cache.saveMessages('chat', [h.row(beyondGap) as Message])
  chatStore.setState({ conversationGaps: new Map([[PEER, [{ start: latest.at }]]]) })

  await h.openAtArchiveMarker('archive-first', [{ entries: [first] }, { entries: [latest] }])
  expect(h.sent).toHaveLength(3)
  const state = chatStore.getState()
  expect(state.openingReadAnchor?.row.id).toBe('latest')
  expect(state.firstNewMessageMarkers.has(PEER)).toBe(false)
  expect(state.targetMessageId).toBeNull()
})

describe.each(['room', 'chat'] as const)('%s coverage through MAM and durable store bindings', kind => {
  it('clears unread when the first archive entry is a receipt without a cache row', async () => {
    const h = harness(kind)
    const result = await h.query([{ entries: [receipt, first, latest] }])
    expect(result.messages.map(message => message.id)).toEqual(['first', 'latest'])
    await vi.waitFor(() => expect(h.coverage()?.bottomId).toBe('archive-receipt'))
    expect(await h.cached(receipt)).toBeNull()
    expect(await h.cached(first)).not.toBeNull()
    h.read(latest)
    await vi.waitFor(() => expect(h.count()).toBe(0))
    expect(h.pointer()).toEqual(makeReadPointer(h.row(latest), kind))
    expect(h.coverage()?.bottomId).toBe('archive-receipt')
    expect(h.sent).toHaveLength(1)
  })

  it.each([
    { name: 'already discarded coverage', record: undefined },
    { name: 'legacy coverage on a receipt', record: { bottomId: 'archive-receipt', topId: 'archive-latest' } },
    { name: 'a signal-only coverage record', record: { bottomId: 'archive-receipt', countBottomId: null } },
  ])('recovers $name on an empty completed catch-up without advancing the pointer', async ({ record }) => {
    const h = harness(kind)
    await h.query([{ entries: [receipt, first, latest] }])
    await vi.waitFor(() => expect(h.coverage()).toBeDefined())
    h.read(latest)
    await vi.waitFor(() => expect(h.count()).toBe(0))
    const pointer = h.pointer()
    h.restoreCoverage(record)
    h.restoreUnread(1)
    cache._resetDBForTesting()
    await h.query([{ entries: [], complete: true }], { after: 'archive-latest' })
    await vi.waitFor(() => expect(h.count()).toBe(0))
    expect(h.pointer()).toBe(pointer)
    expect(h.sent).toHaveLength(2)
    expect(await h.cached(receipt)).toBeNull()
    expect(h.coverage()?.bottomId).toBe('archive-latest')
  })

  it('retains signal-only pagination across reload and anchors counting when the next walk reaches messages', async () => {
    const h = harness(kind)
    const pages = Array.from({ length: MAM_BACKWARD_SIGNAL_RETRY_PAGES }, (_, index) => ({ entries: [
      { id: `receipt-${MAM_BACKWARD_SIGNAL_RETRY_PAGES - index}`, at: 9000 - index * 1000 },
    ] }))
    const empty = await h.query(pages)
    expect(empty.messages).toEqual([])
    const record = h.coverage()!
    expect(record.bottomId).toBe('archive-receipt-1')
    expect(record.topId).toBe(`archive-receipt-${MAM_BACKWARD_SIGNAL_RETRY_PAGES}`)
    expect(h.count()).toBe(1)
    h.restoreCoverage(record)
    cache._resetDBForTesting()
    await h.query([pages[0], { entries: [first, latest] }])
    const lastQuery = h.sent.at(-1)!.getChild('query', NS)!
    expect(lastQuery.getChild('set', 'http://jabber.org/protocol/rsm')!.getChildText('before')).toBe(record.bottomId)
    h.read(latest)
    await vi.waitFor(() => expect(h.count()).toBe(0))
    expect(h.pointer()).toEqual(makeReadPointer(h.row(latest), kind))
    expect(h.sent).toHaveLength(MAM_BACKWARD_SIGNAL_RETRY_PAGES + 2)
  })

  it('waits for the archive write before certifying the materialized anchor and recounting', async () => {
    const h = harness(kind)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const save = cache.saveMessages
    vi.spyOn(cache, 'saveMessages').mockImplementationOnce(async (...args) => { await gate; return (save as (...args: unknown[]) => Promise<boolean>)(...args) })
    await h.query([{ entries: [receipt, first, latest] }])
    h.read(latest)
    const pointer = h.pointer()
    await h.recount()
    expect(h.count()).toBe(1)
    expect(h.coverage()).toBeUndefined()
    expect(await h.cached(first)).toBeNull()
    release()
    await vi.waitFor(() => expect(h.count()).toBe(0))
    expect(h.coverage()?.bottomId).toBe('archive-receipt')
    expect(h.pointer()).toBe(pointer)
  })

  it('does not certify a page whose cache write failed', async () => {
    const h = harness(kind)
    vi.spyOn(cache, 'saveMessages').mockResolvedValueOnce(false)
    await h.query([{ entries: [receipt, first, latest], complete: true }], { start: new Date(0).toISOString() })
    h.read(latest)
    await h.recount()
    expect(h.count()).toBe(1)
    expect(h.coverage()).toBeUndefined()
    expect(await h.cached(first)).toBeNull()
    expect(h.pointer()).toEqual(makeReadPointer(h.row(latest), kind))
    expect(h.sent).toHaveLength(1)
  })

  it('does not let a stale anchor lookup discard a newly materialized counting anchor', async () => {
    const h = harness(kind)
    await h.query([{ entries: [receipt, first, latest] }])
    await vi.waitFor(() => expect(h.coverage()).toBeDefined())
    h.read(latest)
    await vi.waitFor(() => expect(h.count()).toBe(0))
    h.restoreCoverage({ bottomId: 'archive-receipt' })
    h.restoreUnread(1)
    let release!: () => void
    let started!: () => void
    const pending = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(cache, 'resolveArchivePosition').mockImplementationOnce(async () => {
      started()
      await gate
      return null
    })
    const recount = h.recount()
    await pending
    h.restoreCoverage({ bottomId: 'archive-receipt', countBottomId: 'archive-first' })
    release()
    await recount
    expect(h.coverage()?.bottomId).toBe('archive-receipt')
    await vi.waitFor(() => expect(h.count()).toBe(0))
  })

  it.each(['modifications', 'bounded repair'] as const)('does not certify a %s walk without a durability proof', async guard => {
    const h = harness(kind)
    await h.query([{ entries: [receipt, first, latest] }])
    await vi.waitFor(() => expect(h.coverage()).toBeDefined())
    h.read(latest)
    await vi.waitFor(() => expect(h.count()).toBe(0))
    h.restoreCoverage({ bottomId: 'archive-receipt', countBottomId: null })
    h.restoreUnread(1)
    const recovery = vi.spyOn(coverageTools, 'recoverCoverageForCounting')
    await h.query([{ entries: guard === 'modifications' ? [{ id: 'reaction', at: 4000, reaction: true }] : [], complete: true }],
      { after: 'archive-latest', preserveGapMarker: guard === 'bounded repair' })
    await Promise.all(recovery.mock.results.map(result => result.value))
    await h.recount()
    expect(h.coverage()?.bottomId).toBe('archive-receipt')
    expect(h.count()).toBe(1)
    expect(h.sent).toHaveLength(2)
  })

  // An older cached island is not proof of continuity. Recount may drop the receipt,
  // but must neither discard the completed walk nor use its shallow anchor to undercount.
  it('retains the completed forward proof after recount invalidates a receipt, without counting across a gap', async () => {
    const h = harness(kind)
    await h.query([{ entries: [receipt, first, latest] }])
    await vi.waitFor(() => expect(h.coverage()).toBeDefined())
    h.restoreCoverage({ bottomId: 'archive-receipt' })
    h.restoreUnread(7)
    const pointer = h.pointer()
    const recovery = holdCountingRecovery()
    try {
      await h.query([{ entries: [], complete: true }], { after: 'archive-latest' })
      await recovery.ready
      await h.recount()
      expect(h.coverage()).toBeUndefined()
      h.clearCoverage('archive-unrelated')
    } finally {
      await recovery.finish()
    }
    expect(h.coverage()?.bottomId).toBe('archive-latest')
    const verdicts: UnreadRecountVerdict[] = []
    const stop = subscribeDiagnostics(event => {
      if (event.kind === 'unread-recount' && event.entityId === h.id) verdicts.push(event.verdict)
    }, { kinds: ['unread-recount'] })
    try {
      await h.recount()
      await vi.waitFor(() => expect(verdicts).toContainEqual({ status: 'deferred', reason: 'coverage-short-of-floor' }))
      expect(h.count()).toBe(7)
      expect(h.pointer()).toBe(pointer)
    } finally {
      stop()
    }
    expect(await h.cached(first)).not.toBeNull()
    h.read(latest)
    await vi.waitFor(() => expect(h.count()).toBe(0))
  })

  // Only recount's invalidation of the exact captured record can hand ownership to recovery.
  it.each(['independent purge', 'purge after recount', 'replacement', 'replacement then purge',
    'nested replacement then purge', 'account round trip'] as const)(
    'does not publish an in-flight recovery after %s', async (change) => {
      const h = harness(kind)
      await h.query([{ entries: [receipt, first, latest] }])
      await vi.waitFor(() => expect(h.coverage()).toBeDefined())
      h.restoreCoverage({ bottomId: 'archive-receipt' })
      const stop = change === 'nested replacement then purge' ? h.watchCoverage(record => {
        if (record?.bottomId === 'archive-first') h.clearCoverage('archive-first')
      }) : undefined
      const recovery = holdCountingRecovery()
      try {
        await h.query([{ entries: [], complete: true }], { after: 'archive-latest' })
        await recovery.ready
        if (change === 'independent purge') h.clearCoverage('archive-receipt')
        else {
          await h.recount()
          expect(h.coverage()).toBeUndefined()
          if (change === 'account round trip') {
            setStorageScopeJid('other@example.test')
            setStorageScopeJid(SELF)
          } else if (change === 'purge after recount') {
            h.clearCoverage('archive-receipt')
          } else {
            h.restoreCoverage({ bottomId: 'archive-first', countBottomId: 'archive-first' })
            if (change === 'replacement then purge') h.clearCoverage('archive-first')
            if (change === 'nested replacement then purge') expect(h.coverage()).toBeUndefined()
          }
        }
      } finally {
        stop?.()
        await recovery.finish()
      }
      expect(h.coverage()?.bottomId).toBe(change === 'replacement' ? 'archive-first' : undefined)
    },
  )
})
