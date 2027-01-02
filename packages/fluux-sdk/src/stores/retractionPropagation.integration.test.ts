/**
 * XEP-0424 retraction at the SOURCE: the retracted body must leave the durable
 * cache and the search index, not merely stop being rendered.
 *
 * These tests run the real `messageCache` and `searchIndex` against fake
 * IndexedDB and assert on the STORED bytes — `expectNoTraceOf` reads every row of
 * both databases back and fails if the retracted text survives anywhere. A test
 * that only inspected the in-memory store would pass with the body still on disk,
 * which is the defect this file covers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { openDB } from 'idb'
import { chatStore } from './chatStore'
import { roomStore } from './roomStore'
import { savedStore } from './savedStore'
import { buildSavedMessage } from '../utils/savedMessageBuilder'
import {
  retractChatMessageInStorage,
  retractRoomMessageInStorage,
} from './shared/retractionStorage'
import * as messageCache from '../utils/messageCache'
import * as retractionLedgerStore from '../utils/retractionLedgerStore'
import type { StoredMessage, StoredRoomMessage } from '../utils/messageCache'
import * as searchIndex from '../utils/searchIndex'
import { CHAT_SCOPE, canonicalKey, identityKeys, roomScope } from '../utils/messageIdentity'
import {
  _clearRetractedIdentitiesForTesting,
  _settleRetractionLedgerForTesting,
  chatRetractionAliases,
  clearRetractionLedger,
  type VerifiedRetraction,
  noteRetractedIdentity,
  persistRetractionLedger,
  roomRetractionAliases,
} from '../utils/retractedIdentities'
import type { PendingRetraction } from './shared/pendingRetractions'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { localStorageMock } from '../core/sideEffects.testHelpers'
import type { Message, Room, RoomMessage } from '../core/types'
import { xml, type Element } from '@xmpp/client'
import { MAM } from '../core/modules/MAM'
import { InboundRecovery } from '../core/modules/inboundRecovery'
import { XMPPClient } from '../core/XMPPClient'
import { createMockPresenceReader, createMockStores } from '../core/test-utils'
import { createStoreBindings, type StoreRefs } from '../bindings/storeBindings'

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
})

const SCOPE = 'romeo@montague.example'
const OTHER_SCOPE = 'mercutio@verona.example'
const CHAT = 'juliet@capulet.example'
const OTHER_CHAT = 'benvolio@montague.example'
const ROOM = 'balcony@conference.montague.example'
const OTHER_ROOM = 'square@conference.verona.example'

// The kind-keyed archive functions correlate their arguments to `kind` only at the call site, so a
// wrapper forwarding a spread argument list to the original needs the loosely-typed call signature.
const forward = <F extends (...args: never[]) => unknown>(fn: F) => fn as unknown as (...args: unknown[]) => ReturnType<F>

/** The word every test hides in a body and then demands the storage forget. */
const SECRET = 'plutonium'

function chatMessage(overrides: Partial<Message> = {}): Message {
  return {
    stanzaId: undefined, originId: undefined,
    type: 'chat',
    id: 'chat-1',
    conversationId: CHAT,
    from: CHAT,
    body: `the ${SECRET} shipment`,
    timestamp: new Date(1_700_000_000_000),
    isOutgoing: false,
    ...overrides,
  }
}

function roomMessage(overrides: Partial<RoomMessage> = {}): RoomMessage {
  return {
    stanzaId: undefined, originId: undefined, occupantId: undefined,
    type: 'groupchat',
    id: 'room-1',
    roomJid: ROOM,
    from: `${ROOM}/alice`,
    nick: 'alice',
    body: `the ${SECRET} shipment`,
    timestamp: new Date(1_700_000_000_000),
    isOutgoing: false,
    ...overrides,
  }
}

function storedRoomMessage(message: RoomMessage): StoredRoomMessage {
  return {
    ...message,
    timestamp: message.timestamp.getTime(),
    ...(message.retractedAt ? { retractedAt: message.retractedAt.getTime() } : {}),
    cacheKey: canonicalKey(roomScope(message.roomJid), message),
    identityKeys: identityKeys(roomScope(message.roomJid), message),
    ids: [message.id],
  } as StoredRoomMessage
}

function room(): Room {
  return {
    jid: ROOM,
    name: 'balcony',
    joined: true,
    occupants: new Map(),
    unreadCount: 0,
  } as unknown as Room
}

function switchScopeWhileIterating(scope: string): string[] {
  return new Proxy(['👍'], {
    get(target, property, receiver) {
      if (property !== Symbol.iterator) return Reflect.get(target, property, receiver)
      return function* () {
        setStorageScopeJid(scope)
        yield* target
      }
    },
  })
}

/** Every value stored in both scoped databases, serialized. */
async function dumpStorage(scope = SCOPE): Promise<string> {
  const parts: string[] = []
  const cache = await openDB(`fluux-message-cache:${scope}`)
  for (const store of [...cache.objectStoreNames]) {
    parts.push(JSON.stringify(await cache.getAll(store)))
  }
  cache.close()
  const index = await openDB(`fluux-search-index:${scope}`)
  for (const store of [...index.objectStoreNames]) {
    parts.push(JSON.stringify(await index.getAll(store)))
  }
  index.close()
  return parts.join('\n')
}

/** The criterion: no retracted content anywhere on disk, index postings included. */
async function expectNoTraceOf(text: string): Promise<void> {
  expect(await dumpStorage()).not.toContain(text)
  expect(await searchIndex.search(text)).toEqual([])
}

async function searchInScope(scope: string, text: string): Promise<searchIndex.SearchIndexResult[]> {
  setStorageScopeJid(scope)
  await searchIndex.initSearchIndex(scope)
  return searchIndex.search(text)
}

/** Forget everything held in memory, keeping every database: what a restart does. */
async function restart(scope = SCOPE): Promise<void> {
  await _settleRetractionLedgerForTesting()
  await searchIndex.closeSearchIndex()
  messageCache._resetDBForTesting()
  searchIndex._resetDBForTesting()
  _clearRetractedIdentitiesForTesting()
  await searchIndex.initSearchIndex(scope)
}

function persistedRoomPending(scope: string): Map<string, PendingRetraction[]> {
  const stored = localStorage.getItem(`fluux-room-pending-retractions:${scope}`)
  return new Map(stored ? JSON.parse(stored) as [string, PendingRetraction[]][] : [])
}

function persistedChatPending(scope: string): Map<string, PendingRetraction[]> {
  const stored = localStorage.getItem(`xmpp-chat-storage:${scope}`)
  if (!stored) return new Map()
  const parsed = JSON.parse(stored) as { state: { pendingRetractions?: [string, PendingRetraction[]][] } }
  return new Map(parsed.state.pendingRetractions ?? [])
}

/**
 * Let the stores' fire-and-forget durable writes settle. A retraction resolves
 * through several sequential IndexedDB round trips, and fake-indexeddb completes
 * each on a macrotask, so this drains macrotasks rather than microtasks.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('retraction propagates to the cache and the search index', () => {
  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory()
    _resetStorageScopeForTesting()
    messageCache._resetDBForTesting()
    searchIndex._resetDBForTesting()
    _clearRetractedIdentitiesForTesting()
    localStorage.clear()
    setStorageScopeJid(SCOPE)
    await searchIndex.initSearchIndex(SCOPE)
    chatStore.setState({ messages: new Map(), pendingRetractions: new Map() })
    roomStore.setState({ messages: new Map(), rooms: new Map(), pendingRetractions: new Map() })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await searchIndex.closeSearchIndex()
  })

  // ===========================================================================
  // Case 1 — the target is no longer resident when the retraction arrives
  // ===========================================================================

  describe('target not resident', () => {
    it('promotes a search document when a live duplicate enriches the cached row', async () => {
      const original = chatMessage({ id: 'live-enrichment', body: 'searchable live' })
      await messageCache.saveMessage('chat', original)
      await searchIndex.indexMessage(original)
      chatStore.setState({ activeConversationId: CHAT, messages: new Map([[CHAT, [original]]]) })

      chatStore.getState().addMessage({ ...original, stanzaId: 'live-archive' })

      await vi.waitFor(async () => expect(await searchIndex.search('searchable')).toEqual([
        expect.objectContaining({ stanzaId: 'live-archive' }),
      ]))
      chatStore.getState().clearMessageStanzaId(CHAT, 'live-archive')
      await vi.waitFor(async () => expect(await searchIndex.search('searchable')).toEqual([
        expect.objectContaining({ stanzaId: undefined }),
      ]))
      await retractChatMessageInStorage(CHAT, original)
      expect(await searchIndex.search('searchable')).toEqual([])
      const db = await openDB(`fluux-search-index:${SCOPE}`)
      try { expect(await db.getAll('search-docs')).toEqual([]) } finally { db.close() }
    })

    it('preserves both client-ID twins after MAM promotes the first search document', async () => {
      const first = chatMessage({ id: 'reused', body: 'twin first' })
      await messageCache.saveMessage('chat', first)
      await searchIndex.indexMessage(first)
      chatStore.setState({ activeConversationId: CHAT, messages: new Map([[CHAT, [first]]]) })
      const archived = { ...first, stanzaId: 'archive-first', isDelayed: true }

      chatStore.getState().mergeMAMMessages(CHAT, [archived], { first: 'archive-first', last: 'archive-first' }, true, 'backward')
      await vi.waitFor(async () => {
        expect(await searchIndex.search('first')).toEqual([expect.objectContaining({ stanzaId: 'archive-first' })])
      })
      chatStore.setState({ activeConversationId: null, messages: new Map() })
      const second = { ...first, stanzaId: 'archive-second', body: 'twin second', timestamp: new Date(+first.timestamp + 1000) }
      await messageCache.saveMessage('chat', second)
      await searchIndex.indexMessage(second)

      expect((await searchIndex.search('twin')).map(result => result.body).sort()).toEqual(['twin first', 'twin second'])
      await retractChatMessageInStorage(CHAT, second)
      expect(await searchIndex.search('twin')).toEqual([expect.objectContaining({ stanzaId: 'archive-first', body: 'twin first' })])
      const db = await openDB(`fluux-search-index:${SCOPE}`)
      try { expect(await db.getAll('search-docs')).toHaveLength(1) } finally { db.close() }
    })

    it('does not retract an unpromoted fallback belonging to another archived twin', async () => {
      const first = chatMessage({ id: 'reused', body: 'preserved first' })
      await messageCache.saveMessage('chat', first)
      await searchIndex.indexMessage(first)
      await messageCache.saveMessage('chat', { ...first, stanzaId: 'archive-first' })
      const second = { ...first, stanzaId: 'archive-second', body: 'retracted second' }
      await messageCache.saveMessage('chat', second)

      await retractChatMessageInStorage(CHAT, second)

      expect(await searchIndex.search('preserved')).toHaveLength(1)
      const db = await openDB(`fluux-search-index:${SCOPE}`)
      try { expect(await db.getAll('search-docs')).toMatchObject([{ body: first.body }]) } finally { db.close() }
    })

    it('erases a cached 1:1 message the resident window no longer holds', async () => {
      const message = chatMessage()
      await messageCache.saveMessage('chat', message)
      await searchIndex.indexMessage(message)
      expect(await searchIndex.search(SECRET)).toHaveLength(1)

      // The conversation was deactivated: nothing resident to patch.
      expect(chatStore.getState().messages.get(CHAT)).toBeUndefined()

      chatStore.getState().recordPendingRetraction(CHAT, message.id, CHAT)
      await settle()

      const stored = await messageCache.getMessage('chat', CHAT, message.id)
      expect(stored?.isRetracted).toBe(true)
      expect(stored?.body).toBe('')
      await expectNoTraceOf(SECRET)
    })

    it('erases every chat row sharing the authorized stanza identity', async () => {
      const first = chatMessage({ id: 'copy-a', stanzaId: 'shared-archive', body: 'holmium copy' })
      const second = chatMessage({ id: 'copy-b', stanzaId: 'shared-archive', body: 'thulium copy' })
      await messageCache.saveMessages('chat', [first, second])
      await searchIndex.indexMessages([first, second])

      chatStore.getState().recordPendingRetraction(CHAT, 'shared-archive', CHAT)
      await settle()

      expect((await messageCache.getMessage('chat', CHAT, first.id))?.isRetracted).toBe(true)
      expect((await messageCache.getMessage('chat', CHAT, second.id))?.isRetracted).toBe(true)
      expect(await searchIndex.search('holmium')).toEqual([])
      expect(await searchIndex.search('thulium')).toEqual([])
    })

    it('erases every cached chat copy from the resident storage sink', async () => {
      const first = chatMessage({
        id: 'resident-a',
        stanzaId: 'resident-archive-a',
        originId: 'resident-origin',
        body: 'holmium resident',
      })
      const second = chatMessage({
        id: 'resident-b',
        stanzaId: 'resident-archive-b',
        originId: 'resident-origin',
        body: 'thulium resident',
      })
      await messageCache.saveMessages('chat', [first, second])
      await searchIndex.indexMessages([first, second])
      chatStore.setState({ messages: new Map([[CHAT, [first]]]) })

      chatStore.getState().recordPendingRetraction(CHAT, first.originId!, first.from)
      await settle()

      expect((await messageCache.getMessage('chat', CHAT, first.id))?.isRetracted).toBe(true)
      expect((await messageCache.getMessage('chat', CHAT, second.id))?.isRetracted).toBe(true)
      expect(await searchIndex.search('holmium')).toEqual([])
      expect(await searchIndex.search('thulium')).toEqual([])
    })

    it('erases every indexed room copy in the cached identity closure', async () => {
      const first = roomMessage({
        id: 'room-closure-first',
        stanzaId: 'room-closure-stanza-1',
        originId: 'room-closure-origin',
        occupantId: 'room-closure-occupant',
        body: 'curium room closure',
      })
      const second = roomMessage({
        id: 'room-closure-second',
        stanzaId: first.stanzaId,
        originId: first.originId,
        occupantId: first.occupantId,
        body: 'fermium room closure',
      })
      await searchIndex.indexMessages([first, second])
      await messageCache.saveMessages('room', [first, second])

      roomStore.getState().recordPendingRetraction(
        ROOM,
        second.stanzaId!,
        second.from,
        second.occupantId
      )
      await settle()

      expect((await messageCache.getMessage('room', ROOM, first.id, first.from))?.body).toBe('')
      expect(await searchIndex.search('curium')).toEqual([])
      expect(await searchIndex.search('fermium')).toEqual([])
    })

    it('does not mutate a globally keyed chat row outside the resolved owner', async () => {
      const target = chatMessage({ id: 'shared-client-id', from: 'romeo@montague.example' })
      const otherConversation = chatMessage({
        id: target.id,
        conversationId: OTHER_CHAT,
        from: target.from,
        body: 'other-conversation terbium',
      })
      await messageCache.saveMessage('chat', otherConversation)
      await searchIndex.indexMessage(otherConversation)

      await retractChatMessageInStorage(CHAT, target, { retractedAt: new Date() })

      expect(await messageCache.getMessage('chat', OTHER_CHAT, target.id)).toMatchObject({
        conversationId: OTHER_CHAT,
        from: target.from,
        body: 'other-conversation terbium',
      })
      expect((await messageCache.getMessage('chat', OTHER_CHAT, target.id))?.isRetracted).toBeFalsy()
      expect(await searchIndex.search('terbium')).toHaveLength(1)

      const otherSender = chatMessage({
        id: 'shared-sender-id',
        from: 'mallory@montague.example',
        body: 'other-sender ytterbium',
      })
      await messageCache.saveMessage('chat', otherSender)
      await searchIndex.indexMessage(otherSender)

      await retractChatMessageInStorage(
        CHAT,
        { ...target, id: otherSender.id },
        { retractedAt: new Date() }
      )

      expect(await messageCache.getMessage('chat', CHAT, otherSender.id)).toMatchObject({
        conversationId: CHAT,
        from: otherSender.from,
        body: 'other-sender ytterbium',
      })
      expect((await messageCache.getMessage('chat', CHAT, otherSender.id))?.isRetracted).toBeFalsy()
      expect(await searchIndex.search('ytterbium')).toHaveLength(1)
    })

    it('erases a cached room message the resident window no longer holds', async () => {
      const message = roomMessage({ stanzaId: 'archive-1', occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)
      expect(await searchIndex.search(SECRET)).toHaveLength(1)

      expect(roomStore.getState().messages.get(ROOM)).toBeUndefined()

      roomStore.getState().recordPendingRetraction(ROOM, 'archive-1', message.from, 'occ-alice')
      await settle()

      const stored = await messageCache.getMessage('room', ROOM, message.id)
      expect(stored?.isRetracted).toBe(true)
      expect(stored?.body).toBe('')
      await expectNoTraceOf(SECRET)
    })

    it('removes the pending record once the cached tombstone protects reload', async () => {
      const message = chatMessage()
      await messageCache.saveMessage('chat', message)

      chatStore.getState().recordPendingRetraction(CHAT, message.id, CHAT)
      await settle()

      expect(chatStore.getState().pendingRetractions.get(CHAT) ?? []).toEqual([])
    })

    it('leaves a cached message alone when the retraction is not from its author', async () => {
      const message = roomMessage({ stanzaId: 'archive-1', occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)

      roomStore.getState().recordPendingRetraction(ROOM, 'archive-1', `${ROOM}/mallory`, 'occ-mallory')
      await settle()

      const stored = await messageCache.getMessage('room', ROOM, message.id)
      expect(stored?.isRetracted).toBeFalsy()
      expect(stored?.body).toContain(SECRET)
      expect(await searchIndex.search(SECRET)).toHaveLength(1)
    })

    it('does not let an unauthorized unresolved room retraction scrub a later write', async () => {
      const message = roomMessage({ stanzaId: 'archive-late', occupantId: 'occ-alice' })

      roomStore.getState().recordPendingRetraction(ROOM, 'archive-late', message.from, 'occ-mallory')
      await settle()

      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)

      expect((await messageCache.getMessage('room', ROOM, message.id))?.isRetracted).toBeFalsy()
      expect(await searchIndex.search(SECRET)).toHaveLength(1)
    })

    it('does not let an unauthorized unresolved chat retraction scrub a later write', async () => {
      const message = chatMessage()

      chatStore.getState().recordPendingRetraction(CHAT, message.id, 'mallory@montague.example')
      await settle()

      await messageCache.saveMessage('chat', message)
      await searchIndex.indexMessage(message)

      expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBeFalsy()
      expect(await searchIndex.search(SECRET)).toHaveLength(1)
    })

    it('removes the search document for an already-tombstoned chat target', async () => {
      const message = chatMessage()
      await messageCache.saveMessage('chat', message)
      await searchIndex.indexMessage(message)
      await messageCache.updateMessage(
        'chat', CHAT,
        message.id,
        { isRetracted: true, retractedAt: new Date() },
        message.from
      )

      chatStore.getState().recordPendingRetraction(CHAT, message.id, message.from)
      await settle()

      expect(await searchIndex.search(SECRET)).toEqual([])
    })

    it('removes the search document for an already-tombstoned room target', async () => {
      const message = roomMessage({ stanzaId: 'already-tombstoned', occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)
      await messageCache.updateMessage(
        'room', ROOM,
        message.id,
        { isRetracted: true, retractedAt: new Date() },
        message.from
      )

      roomStore.getState().recordPendingRetraction(
        ROOM,
        message.stanzaId!,
        message.from,
        message.occupantId
      )
      await settle()

      expect(await searchIndex.search(SECRET)).toEqual([])
    })

    it('preserves a resident chat tombstone timestamp during duplicate cleanup', async () => {
      const message = chatMessage()
      const retractedAt = new Date('2026-07-22T03:53:00Z')
      await messageCache.saveMessage('chat', message)
      await searchIndex.indexMessage(message)
      await messageCache.updateMessage('chat', CHAT, message.id, { isRetracted: true, retractedAt }, message.from)
      chatStore.setState({
        messages: new Map([[CHAT, [{ ...message, isRetracted: true, retractedAt }]]]),
      })

      chatStore.getState().recordPendingRetraction(CHAT, message.id, message.from)
      await settle()

      expect((await messageCache.getMessage('chat', CHAT, message.id))?.retractedAt).toEqual(retractedAt)
      expect(chatStore.getState().messages.get(CHAT)?.[0].retractedAt).toEqual(retractedAt)
      expect(await searchIndex.search(SECRET)).toEqual([])
    })

    it('preserves a resident room tombstone timestamp during duplicate cleanup', async () => {
      const message = roomMessage({ stanzaId: 'duplicate-room', occupantId: 'occ-alice' })
      const retractedAt = new Date('2026-07-22T03:53:00Z')
      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)
      await messageCache.updateMessage(
        'room', ROOM,
        message.id,
        { isRetracted: true, retractedAt },
        message.from
      )
      roomStore.getState().addRoom(room(), [{ ...message, isRetracted: true, retractedAt }])

      roomStore.getState().recordPendingRetraction(
        ROOM,
        message.stanzaId!,
        message.from,
        message.occupantId
      )
      await settle()

      expect((await messageCache.getMessage('room', ROOM, message.id))?.retractedAt).toEqual(retractedAt)
      expect(roomStore.getState().messages.get(ROOM)?.[0].retractedAt).toEqual(retractedAt)
      expect(await searchIndex.search(SECRET)).toEqual([])
    })

    it('finishes chat index cleanup when restored replay finds a tombstone', async () => {
      const message = chatMessage()
      const retractedAt = new Date()
      await messageCache.saveMessage('chat', message)
      await searchIndex.indexMessage(message)
      await messageCache.updateMessage('chat', CHAT, message.id, { isRetracted: true, retractedAt }, message.from)
      _clearRetractedIdentitiesForTesting()
      chatStore.setState({
        messages: new Map(),
        pendingRetractions: new Map([[
          CHAT,
          [{ targetId: message.id, actorJid: message.from, retractedAt: retractedAt.getTime() }],
        ]]),
      })

      await chatStore.getState().loadMessagesFromCache(CHAT)
      await settle()

      expect(await searchIndex.search(SECRET)).toEqual([])
    })

    it('finishes room index cleanup when restored replay finds a tombstone', async () => {
      const message = roomMessage({ stanzaId: 'restored-room', occupantId: 'occ-alice' })
      const retractedAt = new Date()
      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)
      await messageCache.updateMessage(
        'room', ROOM,
        message.id,
        { isRetracted: true, retractedAt },
        message.from
      )
      _clearRetractedIdentitiesForTesting()
      roomStore.getState().addRoom(room(), [])
      roomStore.setState({
        pendingRetractions: new Map([[
          ROOM,
          [{
            targetId: message.stanzaId!,
            actorJid: message.from,
            actorOccupantId: message.occupantId,
            retractedAt: retractedAt.getTime(),
          }],
        ]]),
      })

      await roomStore.getState().loadMessagesFromCache(ROOM)
      await settle()

      expect(await searchIndex.search(SECRET)).toEqual([])
    })
  })

  it('persists a resident reaction to the resolved occupant when client ids collide', async () => {
    const departed = roomMessage({
      id: 'shared-client-id',
      stanzaId: 'archive-departed',
      occupantId: 'occupant-departed',
      body: 'departed occupant',
    })
    const newcomer = roomMessage({
      id: departed.id,
      stanzaId: 'archive-newcomer',
      occupantId: 'occupant-newcomer',
      body: 'newcomer occupant',
      timestamp: new Date(departed.timestamp.getTime() + 1),
    })
    await messageCache.saveMessages('room', [departed, newcomer])
    roomStore.getState().addRoom(room(), [departed, newcomer])

    roomStore.getState().updateReactions(ROOM, newcomer.stanzaId!, 'bob', ['👍'])
    await settle()

    const stored = await messageCache.getMessages('room', ROOM, {})
    expect(stored.find((message) => message.occupantId === 'occupant-departed')?.reactions).toBeUndefined()
    expect(stored.find((message) => message.occupantId === 'occupant-newcomer')?.reactions).toEqual({
      '👍': ['bob'],
    })
  })

  // ===========================================================================
  // Case 2 — the retraction names an archive id assigned AFTER the index row
  // ===========================================================================

  describe('archive id assigned after the index row was written', () => {
    it('erases a room document indexed under the composite id before the stanza id arrived', async () => {
      // Indexed while the message had no archive id: its document lives under
      // `room:<roomJid>:<from>:<id>` and can never be found under the stanza form.
      const early = roomMessage({ occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', early)
      await searchIndex.indexMessage(early)

      // The MAM copy arrives and merges the archive id onto the same row.
      await messageCache.saveMessage('room', { ...early, stanzaId: 'archive-late' })
      expect((await messageCache.getMessage('room', ROOM, early.id))?.stanzaId).toBe('archive-late')

      roomStore.getState().recordPendingRetraction(ROOM, 'archive-late', early.from, 'occ-alice')
      await settle()

      await expectNoTraceOf(SECRET)
    })

    it('erases a 1:1 message whose archive id reached the cache after indexing', async () => {
      const early = chatMessage()
      await messageCache.saveMessage('chat', early)
      await searchIndex.indexMessage(early)

      await messageCache.updateMessage('chat', CHAT, early.id, { stanzaId: 'archive-late' }, early.from)
      expect((await messageCache.getMessage('chat', CHAT, early.id))?.stanzaId).toBe('archive-late')

      chatStore.getState().recordPendingRetraction(CHAT, 'archive-late', CHAT)
      await settle()

      await expectNoTraceOf(SECRET)
    })
  })

  // ===========================================================================
  // Case 3 — MUC nick reassignment: same room, nick and client id
  // ===========================================================================

  describe('room after a nick reassignment', () => {
    const OTHER_SECRET = 'polonium'

    it('does not delete the neighbour document that shares the composite index id', async () => {
      // The departed occupant's message was indexed before its archive id
      // arrived, so it owns the composite id `room:<roomJid>:<from>:<id>`.
      const departed = roomMessage({
        id: 'shared-id',
        occupantId: 'occ-alice-1',
        body: `the ${OTHER_SECRET} shipment`,
        timestamp: new Date(1_700_000_000_000),
      })
      await searchIndex.indexMessage(departed)

      // The nick was reassigned. Same room, same nick, same client id — only the
      // archive and occupant ids differ.
      const reassigned = roomMessage({
        id: 'shared-id',
        occupantId: 'occ-alice-2',
        stanzaId: 'archive-recent',
        timestamp: new Date(1_700_000_500_000),
      })
      await messageCache.saveMessage('room', reassigned)
      await searchIndex.indexMessage(reassigned)

      await retractRoomMessageInStorage(ROOM, reassigned, { retractedAt: new Date() })

      await expectNoTraceOf(SECRET)
      // The departed occupant's message is a different message and keeps its own
      // document: the retraction did not reach across the shared composite id.
      expect(await searchIndex.search(OTHER_SECRET)).toHaveLength(1)
    })

    it('does not mutate the departed occupant cache row from the resident sink', async () => {
      const departed = roomMessage({
        id: 'shared-cache-id',
        occupantId: 'occ-alice-1',
        body: `the ${OTHER_SECRET} cache shipment`,
      })
      await messageCache.saveMessage('room', departed)
      await searchIndex.indexMessage(departed)

      const reassigned = roomMessage({
        id: departed.id,
        occupantId: 'occ-alice-2',
        stanzaId: 'archive-recent-cache',
      })
      await retractRoomMessageInStorage(ROOM, reassigned, { retractedAt: new Date() })

      expect(await messageCache.getMessage('room', ROOM, departed.id, departed.from)).toMatchObject({
        occupantId: departed.occupantId,
        body: departed.body,
      })
      expect((await messageCache.getMessage('room', ROOM, departed.id, departed.from))?.isRetracted).toBeFalsy()
      expect(await searchIndex.search(OTHER_SECRET)).toHaveLength(1)
    })

    it('does not apply a verified lower-tier alias after occupant reassignment', async () => {
      const departed = roomMessage({
        id: 'reused-id',
        stanzaId: 'departed-archive',
        occupantId: 'occ-alice-1',
      })
      await retractRoomMessageInStorage(ROOM, departed, { retractedAt: new Date() })

      const reassigned = roomMessage({
        id: departed.id,
        stanzaId: 'reassigned-archive',
        occupantId: 'occ-alice-2',
        body: 'innocent ytterbium',
      })
      await messageCache.saveMessage('room', reassigned)
      await searchIndex.indexMessage(reassigned)

      expect((await messageCache.getMessage('room', ROOM, reassigned.id))?.body).toBe('innocent ytterbium')
      expect((await messageCache.getMessage('room', ROOM, reassigned.id))?.isRetracted).toBeFalsy()
      expect(await searchIndex.search('ytterbium')).toHaveLength(1)
    })

    it('retracts every compatible copy without crossing a mixed weaker-tier collision', async () => {
      const shared = { id: 'component-id', from: `${ROOM}/alice`, nick: 'alice' }
      const departed = roomMessage({
        ...shared,
        stanzaId: 'component-old',
        occupantId: 'occ-alice-1',
        body: 'departed body',
      })
      const target = roomMessage({
        ...shared,
        stanzaId: 'component-new',
        occupantId: 'occ-alice-2',
        body: 'target body',
      })
      const compatible = roomMessage({
        ...shared,
        originId: 'component-origin',
        occupantId: 'occ-alice-2',
        body: 'compatible body',
      })
      await messageCache.getMessages('room', ROOM, {})
      const db = await openDB(`fluux-message-cache:${SCOPE}`)
      const tx = db.transaction('room-messages-canonical', 'readwrite')
      for (const message of [departed, target, compatible]) {
        await tx.store.put(storedRoomMessage(message) as never)
      }
      await tx.done
      db.close()

      await retractRoomMessageInStorage(
        ROOM,
        { ...target, occupantId: undefined },
        { retractedAt: new Date() }
      )

      const stored = await messageCache.getMessages('room', ROOM, {})
      expect(stored.find((message) => message.stanzaId === 'component-old')).toMatchObject({
        occupantId: 'occ-alice-1',
        body: 'departed body',
      })
      expect(stored.find((message) => message.stanzaId === 'component-new')).toMatchObject({
        occupantId: 'occ-alice-2',
        body: '',
        isRetracted: true,
      })
      expect(stored.find((message) => message.originId === 'component-origin')).toMatchObject({
        occupantId: 'occ-alice-2',
        body: '',
        isRetracted: true,
      })
    })

    it('removes an identifier-less document through its receipt instant after a nick reassignment', async () => {
      const departed = roomMessage({ id: 'reused-id', receivedAt: new Date(1_700_000_000_000) })
      const newcomer = roomMessage({
        id: 'reused-id',
        body: 'newcomer chromium body',
        timestamp: new Date(1_700_000_005_000),
        receivedAt: new Date(1_700_000_005_000),
      })
      await messageCache.saveMessage('room', departed)
      await searchIndex.indexMessage(departed)
      await messageCache.saveMessage('room', newcomer)
      await searchIndex.indexMessage(newcomer)
      expect(await searchIndex.search(SECRET)).toHaveLength(1)
      expect(await searchIndex.search('chromium')).toHaveLength(1)

      await retractRoomMessageInStorage(ROOM, departed, { retractedAt: new Date() })

      expect(await searchIndex.search('chromium')).toHaveLength(1)
      // Both rows share the client id, so read the room's rows rather than the by-id getter.
      const cache = await openDB(`fluux-message-cache:${SCOPE}`)
      try {
        const bodies = (await cache.getAll('room-messages-canonical')).map((row: { body: string }) => row.body)
        expect(bodies).toContain('newcomer chromium body')
        expect(bodies).toContain('')
      } finally { cache.close() }
      await expectNoTraceOf(SECRET)
    })

    it.each([false, true])('preserves the older room occurrence when cleanup is interrupted: %s', async interrupted => {
      const departed = roomMessage({ id: 'reused-id', receivedAt: new Date(1_700_000_000_000) })
      const newcomer = roomMessage({
        id: 'reused-id',
        body: 'newcomer chromium body',
        timestamp: new Date(1_700_000_005_000),
        receivedAt: new Date(1_700_000_005_000),
      })
      await messageCache.saveMessage('room', departed)
      await searchIndex.indexMessage(departed)
      await messageCache.saveMessage('room', newcomer)
      await searchIndex.indexMessage(newcomer)
      await restart()

      const removal = interrupted
        ? vi.spyOn(searchIndex, 'removeMessage').mockResolvedValue(undefined) : undefined
      await retractRoomMessageInStorage(ROOM, newcomer, { retractedAt: new Date() })
      removal?.mockRestore()
      await restart()

      expect(await searchIndex.search('chromium')).toEqual([])
      expect(await searchIndex.search(SECRET)).toHaveLength(1)
      const index = await openDB(`fluux-search-index:${SCOPE}`)
      try {
        const docs = await index.getAll('search-docs')
        expect(docs).toHaveLength(1)
        expect(docs[0].receivedAt).toBe(departed.receivedAt!.getTime())
        const keys = await index.getAllKeys('search-postings') as [string, number, number][]
        expect(keys.length).toBeGreaterThan(0)
        expect(new Set(keys.map(([, , docNo]) => docNo))).toEqual(new Set([docs[0].docNo]))
      } finally { index.close() }
      expect(await dumpStorage()).not.toContain('chromium')
    })

    it('does not claim a composite document that carries no ownership evidence', async () => {
      const legacy = roomMessage({ id: 'legacy-id' })
      await messageCache.saveMessage('room', legacy)
      await searchIndex.indexMessage(legacy)

      await retractRoomMessageInStorage(ROOM, legacy, { retractedAt: new Date() })

      expect((await messageCache.getMessage('room', ROOM, legacy.id))?.body).toBe('')
      const index = await openDB(`fluux-search-index:${SCOPE}`)
      try {
        expect((await index.getAll('search-docs')).map((doc) => doc.messageId)).toEqual([legacy.id])
      } finally { index.close() }
    })

    it('does not use equal body and timestamp as composite document ownership', async () => {
      const departed = roomMessage({
        id: 'shared-id',
        occupantId: 'occ-alice-1',
        body: 'OK',
      })
      await searchIndex.indexMessage(departed)

      const reassigned = roomMessage({
        id: 'shared-id',
        occupantId: 'occ-alice-2',
        stanzaId: 'archive-recent',
        body: 'OK',
      })
      await messageCache.saveMessage('room', reassigned)
      await searchIndex.indexMessage(reassigned)

      await retractRoomMessageInStorage(ROOM, reassigned, { retractedAt: new Date() })

      expect(await searchIndex.search('OK')).toEqual([
        expect.objectContaining({ indexId: `room:${ROOM}:${departed.from}:shared-id` }),
      ])
    })

    it('does not fall through from an unauthorized room stanza tier to a client-id tier', async () => {
      const authoritative = roomMessage({
        id: 'authoritative-row',
        stanzaId: 'shared-reference',
        occupantId: 'occ-alice-1',
        body: 'authoritative body',
      })
      const lowerTier = roomMessage({
        id: 'shared-reference',
        stanzaId: 'other-archive',
        occupantId: 'occ-alice-2',
        body: 'lower tier body',
      })
      await messageCache.saveMessages('room', [authoritative, lowerTier])
      await searchIndex.indexMessages([authoritative, lowerTier])

      roomStore.getState().recordPendingRetraction(
        ROOM,
        'shared-reference',
        lowerTier.from,
        'occ-alice-2'
      )
      await settle()

      await messageCache.saveMessage('room', lowerTier)

      expect(roomStore.getState().pendingRetractions.get(ROOM)).toBeUndefined()
      expect((await messageCache.getMessage('room', ROOM, authoritative.id))?.isRetracted).toBeFalsy()
      expect((await messageCache.getMessage('room', ROOM, lowerTier.id))?.isRetracted).toBeFalsy()
      expect((await messageCache.getMessage('room', ROOM, lowerTier.id))?.body).toBe('lower tier body')
      expect(await searchIndex.search('lower tier')).toHaveLength(1)
    })

    it('does not fall through from an unauthorized chat stanza tier to a client-id tier', async () => {
      const authoritative = chatMessage({
        id: 'authoritative-row',
        stanzaId: 'shared-reference',
        body: 'authoritative body',
      })
      const lowerTier = chatMessage({
        id: 'shared-reference',
        stanzaId: 'other-archive',
        from: 'mallory@montague.example',
        body: 'lower tier body',
      })
      await messageCache.saveMessages('chat', [authoritative, lowerTier])
      await searchIndex.indexMessages([authoritative, lowerTier])

      chatStore.getState().recordPendingRetraction(
        CHAT,
        'shared-reference',
        lowerTier.from
      )
      await settle()

      await messageCache.saveMessage('chat', lowerTier)

      expect(chatStore.getState().pendingRetractions.get(CHAT)).toBeUndefined()
      expect((await messageCache.getMessage('chat', CHAT, authoritative.id))?.isRetracted).toBeFalsy()
      expect((await messageCache.getMessage('chat', CHAT, lowerTier.id))?.isRetracted).toBeFalsy()
      expect((await messageCache.getMessage('chat', CHAT, lowerTier.id))?.body).toBe('lower tier body')
      expect(await searchIndex.search('lower tier')).toHaveLength(1)
    })

    it('keeps a canonical stanza document owned by another room', async () => {
      const otherRoomMessage = roomMessage({
        roomJid: OTHER_ROOM,
        from: `${OTHER_ROOM}/alice`,
        stanzaId: 'shared-archive-id',
        body: `the ${OTHER_SECRET} shipment`,
      })
      await searchIndex.indexMessage(otherRoomMessage)

      const target = roomMessage({
        stanzaId: 'shared-archive-id',
        occupantId: 'occ-alice',
      })
      await messageCache.saveMessage('room', target)
      await retractRoomMessageInStorage(ROOM, target, { retractedAt: new Date() })

      expect(await searchIndex.search(OTHER_SECRET)).toHaveLength(1)
    })

    it('refuses a retraction whose occupant id does not match the cached row', async () => {
      const departed = roomMessage({
        id: 'shared-id',
        stanzaId: 'archive-old',
        occupantId: 'occ-alice-1',
      })
      await messageCache.saveMessage('room', departed)
      await searchIndex.indexMessage(departed)

      // The nick's new owner cannot retract what the previous owner wrote, even
      // though room, nick and the message's archive id all match.
      roomStore.getState().recordPendingRetraction(ROOM, 'archive-old', departed.from, 'occ-alice-2')
      await settle()

      expect((await messageCache.getMessage('room', ROOM, 'shared-id'))?.body).toContain(SECRET)
      expect(await searchIndex.search(SECRET)).toHaveLength(1)
    })

    it('accepts the same retraction from the occupant that wrote it', async () => {
      const departed = roomMessage({
        id: 'shared-id',
        stanzaId: 'archive-old',
        occupantId: 'occ-alice-1',
      })
      await messageCache.saveMessage('room', departed)
      await searchIndex.indexMessage(departed)

      roomStore.getState().recordPendingRetraction(ROOM, 'archive-old', departed.from, 'occ-alice-1')
      await settle()

      await expectNoTraceOf(SECRET)
    })
  })

  // ===========================================================================
  // Case 4 — a resident retraction racing the target's own durable write
  // ===========================================================================

  describe('retraction racing the cache write', () => {
    it('does not let a 1:1 save that lands after the retraction store the body', async () => {
      const message = chatMessage()
      // The retraction reaches the cache first and finds nothing to tombstone;
      // the target's own write is still queued behind it.
      const retraction = retractChatMessageInStorage(CHAT, message, { retractedAt: new Date() })
      const save = messageCache.saveMessage('chat', message)
      const index = searchIndex.indexMessage(message)

      await Promise.all([retraction, save, index])
      await settle()

      expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it('does not let a room save that lands after the retraction store the body', async () => {
      const message = roomMessage({ stanzaId: 'archive-1', occupantId: 'occ-alice' })
      const retraction = retractRoomMessageInStorage(ROOM, message, { retractedAt: new Date() })
      const save = messageCache.saveMessage('room', message)
      const index = searchIndex.indexMessage(message)

      await Promise.all([retraction, save, index])
      await settle()

      expect((await messageCache.getMessage('room', ROOM, message.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it('does not let a background catch-up write the body of an already-retracted 1:1 message', async () => {
      // Nothing cached and nothing resident: the retraction can only be recorded.
      const message = chatMessage()
      chatStore.getState().recordPendingRetraction(CHAT, message.id, CHAT)
      await settle()

      // MAM then fetches the range for a conversation the user never opens, so
      // the pending record is never replayed against a resident window.
      await messageCache.saveMessages('chat', [message])
      await searchIndex.indexMessages([message])

      expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it('does not let a background catch-up write the body of an already-retracted room message', async () => {
      const message = roomMessage({ stanzaId: 'archive-1', occupantId: 'occ-alice' })
      roomStore.getState().recordPendingRetraction(ROOM, 'archive-1', message.from, 'occ-alice')
      await settle()

      await messageCache.saveMessages('room', [message])
      await searchIndex.indexMessages([message])

      expect((await messageCache.getMessage('room', ROOM, message.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it('retains an unresolved actor after an unauthorized lower-tier write', async () => {
      const target = roomMessage({
        id: 'author-copy',
        stanzaId: 'ambiguous-reference',
        occupantId: 'occ-alice',
      })
      roomStore.getState().recordPendingRetraction(
        ROOM,
        target.stanzaId!,
        target.from,
        target.occupantId
      )
      await settle()

      const unrelated = roomMessage({
        id: target.stanzaId!,
        stanzaId: undefined,
        from: `${ROOM}/bob`,
        nick: 'bob',
        occupantId: 'occ-bob',
        body: 'innocent zirconium',
      })
      await messageCache.saveMessage('room', unrelated)
      await searchIndex.indexMessage(unrelated)
      await messageCache.saveMessage('room', target)
      await searchIndex.indexMessage(target)

      expect((await messageCache.getMessage('room', ROOM, unrelated.id))?.body).toBe('innocent zirconium')
      expect((await messageCache.getMessage('room', ROOM, target.id))?.isRetracted).toBe(true)
      expect(await searchIndex.search('zirconium')).toHaveLength(1)
      await expectNoTraceOf(SECRET)
    })

    it('retains the durable pending record after an unauthorized resident match', async () => {
      const target = roomMessage({
        id: 'resident-author-copy',
        stanzaId: 'resident-ambiguous-reference',
        occupantId: 'occ-alice',
      })
      const unrelated = roomMessage({
        id: target.stanzaId!,
        stanzaId: undefined,
        from: `${ROOM}/bob`,
        nick: 'bob',
        occupantId: 'occ-bob',
        body: 'innocent tantalum',
      })
      roomStore.getState().addRoom(room(), [])
      roomStore.getState().recordPendingRetraction(
        ROOM,
        target.stanzaId!,
        target.from,
        target.occupantId
      )
      await settle()

      roomStore.getState().addMessage(ROOM, unrelated)
      expect(roomStore.getState().pendingRetractions.get(ROOM)).toHaveLength(1)

      roomStore.getState().addMessage(ROOM, target)
      const residentTarget = roomStore.getState().messages.get(ROOM)?.find(
        (message) => message.id === target.id
      )
      expect(residentTarget?.isRetracted).toBe(true)
      await vi.waitFor(() => expect(roomStore.getState().pendingRetractions.get(ROOM)).toBeUndefined())
    })

    it('retains an unresolved actor after an unauthorized cache probe', async () => {
      const target = chatMessage({ id: 'author-copy', stanzaId: 'ambiguous-chat-reference' })
      const unrelated = chatMessage({
        id: target.stanzaId!,
        stanzaId: undefined,
        from: 'mallory@montague.example',
        body: 'innocent niobium',
      })
      await messageCache.saveMessage('chat', unrelated)
      await searchIndex.indexMessage(unrelated)

      chatStore.getState().recordPendingRetraction(CHAT, target.stanzaId!, target.from)
      await settle()
      await messageCache.saveMessage('chat', target)
      await searchIndex.indexMessage(target)

      expect((await messageCache.getMessage('chat', CHAT, unrelated.id))?.body).toBe('innocent niobium')
      expect((await messageCache.getMessage('chat', CHAT, target.id))?.isRetracted).toBe(true)
      expect(await searchIndex.search('niobium')).toHaveLength(1)
      await expectNoTraceOf(SECRET)
    })

    it('does not let a later MAM re-delivery resurrect a retracted body', async () => {
      const message = chatMessage()
      await messageCache.saveMessage('chat', message)
      await retractChatMessageInStorage(CHAT, message, { retractedAt: new Date() })

      // A later run has no ledger: the tombstoned row is the only evidence left.
      _clearRetractedIdentitiesForTesting()

      // The archive hands the message back, body and all.
      await messageCache.saveMessage('chat', message)
      await searchIndex.indexMessage(message)

      expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it('does not let a later MAM re-delivery resurrect a retracted room body', async () => {
      const message = roomMessage({ stanzaId: 'archive-1', occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', message)
      await retractRoomMessageInStorage(ROOM, message, { retractedAt: new Date() })

      _clearRetractedIdentitiesForTesting()

      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)

      expect((await messageCache.getMessage('room', ROOM, message.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it.each(['successful', 'temporarily rejected'] as const)('applies a verified room deletion after a %s ledger read before showing managed replay', async read => {
      const message = roomMessage({ stanzaId: 'archive-1', occupantId: 'occ-alice', body: 'Use the old station entrance' })
      noteRetractedIdentity({ kind: 'room', entityId: ROOM, accountScope: SCOPE }, roomRetractionAliases(message), message, Date.now())
      expect(await persistRetractionLedger(SCOPE)).toBe(true)
      _clearRetractedIdentitiesForTesting()
      roomStore.getState().addRoom(room(), [])

      const failedRead = read === 'temporarily rejected'
        ? vi.spyOn(retractionLedgerStore, 'loadRetractions').mockRejectedValueOnce(new Error('Retraction ledger is unavailable'))
        : undefined
      const recovery = new InboundRecovery(() => {})
      try {
        recovery.deliver('resumed-session', 1, message, () => {
          void roomStore.getState().addMessage(ROOM, message)
        })
        expect(recovery.through('resumed-session', 1)).toBe(0)
        expect(roomStore.getState().messages.get(ROOM) ?? []).toEqual([])
        await vi.waitFor(() => expect(recovery.through('resumed-session', 1)).toBe(1), { timeout: 4000 })
        const resident = roomStore.getState().messages.get(ROOM)?.find(row => row.id === message.id)
        expect(resident?.isRetracted).toBe(true)
        expect(resident?.body).not.toContain(message.body)
      } finally {
        failedRead?.mockRestore()
      }
    })

    it.each(['account switch', 'logout'] as const)('drops a failed room-retraction snapshot when %s retires its recovery scope', async action => {
      roomStore.getState().addRoom(room(), [])
      const target = roomMessage({ stanzaId: 'old-station-directions', occupantId: 'occ-alice' })
      const key = `fluux-room-pending-retractions:${SCOPE}`
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('Storage unavailable') })
      const recovery = new InboundRecovery(() => {})
      try {
        recovery.deliver('room-session', 1, target, () => {
          roomStore.getState().recordPendingRetraction(ROOM, target.stanzaId!, target.from, target.occupantId, undefined, target)
        })
        expect(roomStore.getState().pendingRetractions.get(ROOM)).toMatchObject([{ targetId: target.stanzaId }])
        expect(localStorage.getItem(key)).toBeNull()
        if (action === 'account switch') {
          setStorageScopeJid(OTHER_SCOPE)
          roomStore.getState().switchAccount(OTHER_SCOPE)
        } else roomStore.getState().reset()
        vi.advanceTimersByTime(1000)
        expect(localStorage.getItem(key)).toBeNull()
        expect(localStorage.getItem(`fluux-room-pending-retractions:${OTHER_SCOPE}`)).toBeNull()
        expect(recovery.through('room-session', 1)).toBe(0)
      } finally {
        vi.useRealTimers()
      }
      await settle()
    })

    it('finds an earlier room tombstone through a lower identity tier', async () => {
      const early = roomMessage({ occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', early)
      await retractRoomMessageInStorage(ROOM, early, { retractedAt: new Date() })
      _clearRetractedIdentitiesForTesting()

      const redelivered = { ...early, stanzaId: 'archive-late' }
      await searchIndex.indexMessage(redelivered)
      await messageCache.saveMessage('room', redelivered)

      expect((await messageCache.getMessage('room', ROOM, early.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it('rechecks the ledger immediately before single and batched index writes', async () => {
      const single = chatMessage({ id: 'single-race', body: 'single promethium' })
      const batch = Array.from({ length: 51 }, (_, index) =>
        chatMessage({
          id: `batch-race-${index}`,
          body: index === 50 ? 'last technetium' : `ordinary batch ${index}`,
        })
      )
      const cacheCheck = vi.spyOn(messageCache, 'areRetractedInCache')
      cacheCheck.mockImplementationOnce(async (messages) => {
        noteRetractedIdentity(
          { kind: 'chat', entityId: CHAT, accountScope: SCOPE },
          chatRetractionAliases(messages[0] as Message),
          messages[0] as Message,
          Date.now()
        )
        return messages.map(() => false)
      })

      await searchIndex.indexMessage(single)

      cacheCheck.mockImplementationOnce(async (messages) => {
        const last = messages[messages.length - 1] as Message
        noteRetractedIdentity(
          { kind: 'chat', entityId: CHAT, accountScope: SCOPE },
          chatRetractionAliases(last),
          last,
          Date.now()
        )
        return messages.map(() => false)
      })
      await searchIndex.indexMessages(batch)

      expect(await searchIndex.search('promethium')).toEqual([])
      expect(await searchIndex.search('technetium')).toEqual([])
    })

    it('does not apply a verified stanza alias to an unrelated chat client id', async () => {
      const retracted = chatMessage({ id: 'original-id', stanzaId: 'shared-raw-id' })
      await retractChatMessageInStorage(CHAT, retracted, { retractedAt: new Date() })

      const unrelated = chatMessage({
        id: 'shared-raw-id',
        stanzaId: undefined,
        body: 'unrelated hafnium',
      })
      await messageCache.saveMessage('chat', unrelated)

      expect((await messageCache.getMessage('chat', CHAT, unrelated.id))?.body).toBe('unrelated hafnium')
      expect((await messageCache.getMessage('chat', CHAT, unrelated.id))?.isRetracted).toBeFalsy()
    })

    it('does not apply a verified stanza alias to an unrelated room client id', async () => {
      const retracted = roomMessage({
        id: 'original-room-id',
        stanzaId: 'shared-room-raw-id',
        occupantId: 'occ-alice',
      })
      await retractRoomMessageInStorage(ROOM, retracted, { retractedAt: new Date() })

      const unrelated = roomMessage({
        id: 'shared-room-raw-id',
        stanzaId: undefined,
        occupantId: 'occ-bob',
        from: `${ROOM}/bob`,
        nick: 'bob',
        body: 'unrelated lutetium',
      })
      await messageCache.saveMessage('room', unrelated)

      expect((await messageCache.getMessage('room', ROOM, unrelated.id))?.body).toBe('unrelated lutetium')
      expect((await messageCache.getMessage('room', ROOM, unrelated.id))?.isRetracted).toBeFalsy()
    })

    it('keeps competing pending actors until an authorized chat actor matches', async () => {
      const message = chatMessage({ id: 'competing-chat-actors' })
      chatStore.getState().recordPendingRetraction(CHAT, message.id, 'mallory@example.com')
      await settle()
      chatStore.getState().recordPendingRetraction(CHAT, message.id, message.from)
      await settle()

      await messageCache.saveMessage('chat', message)
      await searchIndex.indexMessage(message)

      expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it('keeps competing pending actors until an authorized room occupant matches', async () => {
      const message = roomMessage({ id: 'competing-room-actors', stanzaId: 'competing-room-archive', occupantId: 'occ-alice' })
      roomStore.getState().recordPendingRetraction(ROOM, message.stanzaId!, message.from, 'occ-mallory')
      await settle()
      roomStore.getState().recordPendingRetraction(ROOM, message.stanzaId!, message.from, message.occupantId)
      await settle()

      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)

      expect((await messageCache.getMessage('room', ROOM, message.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })

    it('finds a chat tombstone through stanza and origin identity tiers', async () => {
      const stanzaTarget = chatMessage({ id: 'stanza-old', stanzaId: 'shared-stanza' })
      const originTarget = chatMessage({ id: 'origin-old', originId: 'shared-origin' })
      await messageCache.saveMessages('chat', [stanzaTarget, originTarget])
      await retractChatMessageInStorage(CHAT, stanzaTarget, { retractedAt: new Date() })
      await retractChatMessageInStorage(CHAT, originTarget, { retractedAt: new Date() })
      _clearRetractedIdentitiesForTesting()

      const stanzaCopy = { ...stanzaTarget, id: 'stanza-new', body: 'stanza dysprosium' }
      const originCopy = { ...originTarget, id: 'origin-new', body: 'origin erbium' }
      await messageCache.saveMessages('chat', [stanzaCopy, originCopy])
      await searchIndex.indexMessages([stanzaCopy, originCopy])

      expect((await messageCache.getMessage('chat', CHAT, stanzaCopy.id))?.isRetracted).toBe(true)
      expect((await messageCache.getMessage('chat', CHAT, originCopy.id))?.isRetracted).toBe(true)
      expect(await searchIndex.search('dysprosium')).toEqual([])
      expect(await searchIndex.search('erbium')).toEqual([])
    })

    it('cleans every copy sharing the resolved stanza, and no archive-distinct message', async () => {
      // `first` and `bridge` share only an origin-id: their stanza-ids prove two
      // messages. `bridge` and `last` share a stanza-id: one archive entry.
      const first = chatMessage({
        id: 'closure-first',
        stanzaId: 'closure-stanza-1',
        originId: 'closure-origin-1',
        body: 'an unrelated note',
      })
      const bridge = chatMessage({
        id: 'closure-bridge',
        stanzaId: 'closure-stanza-2',
        originId: first.originId,
      })
      const last = chatMessage({
        id: 'closure-last',
        stanzaId: bridge.stanzaId,
        originId: 'closure-origin-2',
      })
      await messageCache.saveMessages('chat', [first, bridge, last])
      await searchIndex.indexMessages([first, bridge, last])

      const removeSearchCopy = vi.spyOn(searchIndex, 'removeMessage')
      await retractChatMessageInStorage(
        CHAT,
        bridge,
        { retractedAt: new Date() },
        SCOPE,
        bridge.stanzaId
      )

      for (const message of [bridge, last]) {
        expect((await messageCache.getMessage('chat', CHAT, message.id))?.body).toBe('')
        expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBe(true)
      }
      const untouched = await messageCache.getMessage('chat', CHAT, first.id)
      expect(untouched?.body).toBe('an unrelated note')
      expect(untouched?.isRetracted).toBeFalsy()
      await Promise.all(removeSearchCopy.mock.results.map(call => call.value))
      await expectNoTraceOf(SECRET)
    })

    it('removes resolved chat pending state before a lower-tier id can reuse it', async () => {
      const target = chatMessage({ id: 'resolved-chat-target', stanzaId: 'reused-chat-reference' })
      await messageCache.saveMessage('chat', target)

      chatStore.getState().recordPendingRetraction(CHAT, target.stanzaId!, target.from)
      await settle()

      expect(chatStore.getState().pendingRetractions.get(CHAT) ?? []).toEqual([])
      const unrelated = chatMessage({
        id: target.stanzaId!,
        stanzaId: 'unrelated-chat-stanza',
        body: 'unrelated rhenium',
      })
      await messageCache.saveMessage('chat', unrelated)
      expect((await messageCache.getMessage('chat', CHAT, unrelated.id))?.body).toBe('unrelated rhenium')
      expect((await messageCache.getMessage('chat', CHAT, unrelated.id))?.isRetracted).toBeFalsy()
    })

    it('removes resolved room pending state before a lower-tier id can reuse it', async () => {
      const target = roomMessage({
        id: 'resolved-room-target',
        stanzaId: 'reused-room-reference',
        occupantId: 'resolved-room-occupant',
      })
      await messageCache.saveMessage('room', target)

      roomStore.getState().recordPendingRetraction(
        ROOM,
        target.stanzaId!,
        target.from,
        target.occupantId
      )
      await settle()

      expect(roomStore.getState().pendingRetractions.get(ROOM) ?? []).toEqual([])
      const unrelated = roomMessage({
        id: target.stanzaId!,
        stanzaId: 'unrelated-room-stanza',
        occupantId: target.occupantId,
        body: 'unrelated osmium',
      })
      await messageCache.saveMessage('room', unrelated)
      expect((await messageCache.getMessage('room', ROOM, unrelated.id, unrelated.from))?.body).toBe('unrelated osmium')
      expect((await messageCache.getMessage('room', ROOM, unrelated.id, unrelated.from))?.isRetracted).toBeFalsy()
    })

    it('retains competing room actors for separate messages sharing a client id', async () => {
      const alice = roomMessage({
        id: 'shared-pending-client-id',
        stanzaId: undefined,
        occupantId: 'shared-pending-alice',
      })
      const bob = roomMessage({
        id: alice.id,
        stanzaId: undefined,
        from: `${ROOM}/bob`,
        nick: 'bob',
        occupantId: 'shared-pending-bob',
      })
      roomStore.getState().recordPendingRetraction(ROOM, alice.id, alice.from, alice.occupantId)
      roomStore.getState().recordPendingRetraction(ROOM, bob.id, bob.from, bob.occupantId)
      await settle()

      // A write cannot see whether another saved message answers the same client id.
      await messageCache.saveMessage('room', alice)
      await messageCache.saveMessage('room', bob)
      expect((await messageCache.getMessage('room', ROOM, alice.id, alice.from))?.isRetracted).toBeFalsy()
      expect((await messageCache.getMessage('room', ROOM, bob.id, bob.from))?.isRetracted).toBeFalsy()
      expect(roomStore.getState().pendingRetractions.get(ROOM)).toHaveLength(2)
    })
  })

  describe('account scope continuity', () => {
    it('keeps single and batched index writes in their starting account', async () => {
      const single = chatMessage({ id: 'scope-single', body: 'single cobalt' })
      const batch = chatMessage({ id: 'scope-batch', body: 'batch iridium' })
      const cacheCheck = vi.spyOn(messageCache, 'areRetractedInCache')
      cacheCheck.mockImplementationOnce(async (messages, scopeJid) => {
        expect(scopeJid).toBe(SCOPE)
        setStorageScopeJid(OTHER_SCOPE)
        return messages.map(() => false)
      })

      await searchIndex.indexMessage(single)

      setStorageScopeJid(SCOPE)
      cacheCheck.mockImplementationOnce(async (messages, scopeJid) => {
        expect(scopeJid).toBe(SCOPE)
        setStorageScopeJid(OTHER_SCOPE)
        return messages.map(() => false)
      })
      await searchIndex.indexMessages([batch])

      expect(await searchInScope(SCOPE, 'cobalt')).toHaveLength(1)
      expect(await searchInScope(SCOPE, 'iridium')).toHaveLength(1)
      expect(await searchInScope(OTHER_SCOPE, 'cobalt')).toEqual([])
      expect(await searchInScope(OTHER_SCOPE, 'iridium')).toEqual([])
    })

    it('removes from the account where the retraction started', async () => {
      const target = chatMessage({ id: 'shared-account-id', body: 'alpha tungsten' })
      await messageCache.saveMessage('chat', target)
      await searchIndex.indexMessage(target)

      setStorageScopeJid(OTHER_SCOPE)
      await searchIndex.initSearchIndex(OTHER_SCOPE)
      const other = chatMessage({ id: target.id, body: 'beta vanadium' })
      await messageCache.saveMessage('chat', other)
      await searchIndex.indexMessage(other)

      setStorageScopeJid(SCOPE)
      const updateMessage = forward(messageCache.updateMessage)
      vi.spyOn(messageCache, 'updateMessage').mockImplementationOnce(async (...args) => {
        await updateMessage(...args)
        setStorageScopeJid(OTHER_SCOPE)
      })

      await retractChatMessageInStorage(CHAT, target, { retractedAt: new Date() })

      expect(await searchInScope(SCOPE, 'tungsten')).toEqual([])
      expect(await searchInScope(OTHER_SCOPE, 'vanadium')).toHaveLength(1)
    })

    it('settles a room pending record in the account where the probe started', async () => {
      const message = roomMessage({ stanzaId: 'archive-switch', occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', message)
      const roomUpdateMessage = forward(messageCache.updateMessage)
      vi.spyOn(messageCache, 'updateMessage').mockImplementationOnce(async (...args) => {
        await roomUpdateMessage(...args)
        setStorageScopeJid(OTHER_SCOPE)
      })

      roomStore.getState().recordPendingRetraction(ROOM, 'archive-switch', message.from, 'occ-alice')
      expect(persistedRoomPending(SCOPE).get(ROOM)).toHaveLength(1)
      await settle()

      expect(persistedRoomPending(SCOPE).get(ROOM) ?? []).toEqual([])
      expect(persistedRoomPending(OTHER_SCOPE).size).toBe(0)
      setStorageScopeJid(SCOPE)
      roomStore.getState().switchAccount(SCOPE)
      expect(roomStore.getState().pendingRetractions.get(ROOM) ?? []).toEqual([])
      expect((await messageCache.getMessage('room', ROOM, message.id))?.isRetracted).toBe(true)
    })

    it('settles a chat pending record in the account where the probe started', async () => {
      const message = chatMessage({ id: 'chat-switch', stanzaId: 'archive-chat-switch' })
      await messageCache.saveMessage('chat', message)
      const updateMessage = forward(messageCache.updateMessage)
      vi.spyOn(messageCache, 'updateMessage').mockImplementationOnce(async (...args) => {
        await updateMessage(...args)
        setStorageScopeJid(OTHER_SCOPE)
      })

      chatStore.getState().recordPendingRetraction(CHAT, 'archive-chat-switch', CHAT)
      expect(persistedChatPending(SCOPE).get(CHAT)).toHaveLength(1)
      await settle()

      expect(persistedChatPending(SCOPE).get(CHAT) ?? []).toEqual([])
      expect(localStorage.getItem(`xmpp-chat-storage:${OTHER_SCOPE}`)).toBeNull()
      setStorageScopeJid(SCOPE)
      chatStore.getState().switchAccount(SCOPE)
      expect(chatStore.getState().pendingRetractions.get(CHAT) ?? []).toEqual([])
      expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBe(true)
    })

    it.each(['recovered', 'still failing', 'waiting for serialization', 'quota limited'] as const)('does not restore a settled retraction from a retired snapshot when storage is %s', async storage => {
      const stanzaId = 'outdated-station-directions'
      const message = chatMessage({ id: 'station-directions', stanzaId })
      await messageCache.saveMessage('chat', message)
      const key = `xmpp-chat-storage:${SCOPE}`
      const draft = storage === 'quota limited'
        ? 'Meet at the front entrance at 8:30. Bring the printed tickets and check the departure board. ' +
          'Call me if the station gate is closed; the side entrance opens at 8:00. ' +
          'If the train is delayed, I will wait at the café across from the ticket machines.'
        : 'Meet at the front entrance'
      const draftOnDisk = () => new Map(JSON.parse(localStorage.getItem(key)!).state.drafts).get(CHAT)
      chatStore.getState().clearDraft(CHAT)
      let release!: () => void
      let reached!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      const updating = new Promise<void>(resolve => { reached = resolve })
      const updateMessage = forward(messageCache.updateMessageWithResult)
      vi.spyOn(messageCache, 'updateMessageWithResult').mockImplementationOnce(async (...args) => {
        reached()
        await held
        return updateMessage(...args)
      })
      try {
        chatStore.getState().recordPendingRetraction(CHAT, stanzaId, message.from)
        await updating
        expect(persistedChatPending(SCOPE).get(CHAT)).toMatchObject([{ targetId: stanzaId }])
        let canSerialize = storage !== 'waiting for serialization'
        let quota = storage === 'quota limited' ? localStorage.getItem(key)!.length : Infinity
        const setItem = localStorageMock.setItem.getMockImplementation()!
        const save = vi.spyOn(localStorage, 'setItem')
        if (Number.isFinite(quota)) {
          save.mockImplementation((item, value) => {
            if (item === key && value.length > quota) throw new DOMException('Storage quota reached', 'QuotaExceededError')
            setItem(item, value)
          })
        } else if (canSerialize) {
          save.mockImplementationOnce(() => { throw new Error('Storage unavailable') })
        } else {
          const preview = chatMessage({ id: 'venue-update', body: 'Use the front entrance' })
          const lastMessage = {
            ...preview,
            toJSON() {
              if (!canSerialize) throw new Error('Cannot serialize the latest preview')
              return preview
            },
          }
          chatStore.getState().addConversation({ id: CHAT, name: 'Romeo', type: 'chat', unreadCount: 2, lastMessage })
        }
        chatStore.getState().setDraft(CHAT, draft)
        expect(draftOnDisk()).toBeUndefined()
        setStorageScopeJid(OTHER_SCOPE)
        chatStore.getState().switchAccount(OTHER_SCOPE)
        if (storage === 'still failing') {
          save.mockImplementationOnce(() => { throw new Error('Storage still unavailable') })
        }
        release()
        if (!canSerialize || Number.isFinite(quota)) {
          await vi.waitFor(() => expect(persistedChatPending(SCOPE).has(CHAT)).toBe(false))
          expect(draftOnDisk()).toBeUndefined()
          canSerialize = true
          quota = Infinity
        }

        await vi.waitFor(() => expect(draftOnDisk()).toBe(draft), { timeout: 3500 })
        expect(persistedChatPending(SCOPE).has(CHAT)).toBe(false)
        expect(chatStore.getState().getDraft(CHAT)).toBe('')
        setStorageScopeJid(SCOPE)
        chatStore.getState().switchAccount(SCOPE)
        expect(chatStore.getState().pendingRetractions.has(CHAT)).toBe(false)
        expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBe(true)
      } finally {
        release()
      }
    })

    it('keeps chat and room reaction writes in their starting account scope', async () => {
      const chat = chatMessage({ id: 'reaction-chat' })
      const roomTarget = roomMessage({ id: 'reaction-room', occupantId: 'occ-alice' })
      await messageCache.saveMessage('chat', chat)
      await messageCache.saveMessage('room', roomTarget)
      noteRetractedIdentity(
        { kind: 'chat', entityId: CHAT, accountScope: SCOPE },
        chatRetractionAliases(chat),
        chat,
        Date.now()
      )
      noteRetractedIdentity(
        { kind: 'room', entityId: ROOM, accountScope: SCOPE },
        roomRetractionAliases(roomTarget),
        roomTarget,
        Date.now()
      )

      setStorageScopeJid(SCOPE)
      await messageCache.updateMessageReactions(
        'chat', CHAT,
        chat.id,
        'benvolio@example.com',
        switchScopeWhileIterating(OTHER_SCOPE)
      )
      setStorageScopeJid(SCOPE)
      await messageCache.updateMessageReactions(
        'room', ROOM,
        roomTarget.id,
        `${ROOM}/benvolio`,
        switchScopeWhileIterating(OTHER_SCOPE)
      )
      setStorageScopeJid(SCOPE)

      expect((await messageCache.getMessage('chat', CHAT, chat.id))?.isRetracted).toBe(true)
      expect((await messageCache.getMessage('room', ROOM, roomTarget.id))?.isRetracted).toBe(true)
      await expectNoTraceOf(SECRET)
    })
  })

  // ===========================================================================
  // The verified ledger outlives the session
  // ===========================================================================

  describe('the ledger survives a restart', () => {
    it.each(['chat', 'room'] as const)('requires complete alias coverage for carried %s records', async kind => {
      const message = kind === 'chat'
        ? chatMessage({ id: 'x', stanzaId: 'A' })
        : roomMessage({ id: 'x', stanzaId: 'A', occupantId: 'alice' })
      if (message.type === 'chat') await messageCache.saveMessage('chat', message)
      else await messageCache.saveMessage('room', message)
      const scope = kind === 'chat' ? CHAT_SCOPE : roomScope(ROOM)
      const aliases = [...new Set([
        ...identityKeys(scope, message),
        ...identityKeys(scope, { ...message, id: 'y', originId: 'O' }),
      ])]
      const record: VerifiedRetraction = {
        key: 'record', kind, entityId: kind === 'chat' ? CHAT : ROOM,
        aliases, actorJid: message.from,
        ...(message.type === 'groupchat' ? { actorOccupantId: message.occupantId } : {}),
        stanzaId: 'A', originId: 'O', notedAt: 100, retractedAt: 100,
      }
      const db = await openDB(`fluux-message-cache:${SCOPE}`)
      const store = kind === 'chat' ? 'messages-canonical' : 'room-messages-canonical'
      try {
        const [row] = await db.getAll(store) as (StoredMessage | StoredRoomMessage)[]
        const classify = () => messageCache._classifyCarriedRetractionsForTesting(SCOPE, [record])
        await db.put(store, { ...row, isRetracted: true, body: '' })
        expect(await classify()).toEqual(new Set())
        const complete = { ...row, identityKeys: aliases, ids: ['x', 'y'], isRetracted: true, body: '' }
        await db.put(store, complete)
        expect(await classify()).toEqual(new Set([record.key]))
        for (const alias of aliases) {
          await db.put(store, { ...complete, identityKeys: aliases.filter(key => key !== alias) })
          expect(await classify()).toEqual(new Set())
        }
        for (const changes of [
          { isRetracted: false }, { from: 'another@example.org' },
          { stanzaId: 'different' }, { originId: 'different' },
          kind === 'chat' ? { conversationId: OTHER_CHAT } : { roomJid: OTHER_ROOM },
          ...(kind === 'room' ? [{ occupantId: 'another-occupant' }] : []),
        ]) {
          await db.put(store, { ...complete, ...changes })
          expect(await classify()).toEqual(new Set())
        }
      } finally { db.close() }
    })

    it.each(['chat', 'room', 'room-receipt'] as const)('cleans stale %s search documents after ledger compaction', async kind => {
      const message = kind === 'chat' ? chatMessage({ stanzaId: 'compacted-chat' })
        : roomMessage(kind === 'room' ? { stanzaId: 'compacted-room', occupantId: 'alice' }
          : { receivedAt: new Date(1_700_000_000_001) })
      const messages = [message, { ...message, id: `${message.id}-second`,
        stanzaId: message.stanzaId ? `${message.stanzaId}-second` : undefined }]
      for (const target of messages) {
        if (target.type === 'chat') await messageCache.saveMessage('chat', target)
        else await messageCache.saveMessage('room', target)
        await searchIndex.indexMessage(target)
      }
      const removal = vi.spyOn(searchIndex, 'removeMessage').mockResolvedValue(undefined)
      for (const target of messages) {
        if (target.type === 'chat') await retractChatMessageInStorage(CHAT, target, { retractedAt: new Date() })
        else await retractRoomMessageInStorage(ROOM, target, { retractedAt: new Date() })
      }
      removal.mockRestore()
      await restart()
      await clearRetractionLedger(SCOPE)
      const index = await openDB(`fluux-search-index:${SCOPE}`)
      try {
        expect(await index.count('search-docs')).toBe(2)
        expect(await index.count('search-postings')).toBeGreaterThan(0)
        const cacheProbe = vi.spyOn(messageCache, 'areRetractedInCache')
        expect(await searchIndex.search(SECRET)).toEqual([])
        expect(cacheProbe).toHaveBeenCalledTimes(1)
        expect(cacheProbe.mock.calls[0][0]).toHaveLength(2)
        cacheProbe.mockRestore()
        expect(await index.count('search-docs')).toBe(0)
        expect(await index.count('search-postings')).toBe(0)
      } finally { index.close() }
    })

    it.each(['chat', 'room', 'room-origin', 'room-occupant', 'room-receipt'] as const)('removes stale %s search documents and postings after a crash', async kind => {
      const message = kind === 'chat'
        ? chatMessage({ stanzaId: 'crash-chat' })
        : roomMessage(kind === 'room' ? { stanzaId: 'crash-room', occupantId: 'occ-alice' }
          : kind === 'room-origin' ? { originId: 'crash-origin' }
          : kind === 'room-occupant' ? { occupantId: 'occ-alice' }
          : { receivedAt: new Date(1_700_000_000_001) })
      if (kind === 'room-receipt' && message.type === 'groupchat') await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)
      expect(await searchIndex.search(SECRET)).toHaveLength(1)
      const removal = vi.spyOn(searchIndex, 'removeMessage').mockResolvedValueOnce(undefined)
      if (message.type === 'chat') {
        await retractChatMessageInStorage(CHAT, message, { retractedAt: new Date() })
      } else {
        await retractRoomMessageInStorage(ROOM, message, { retractedAt: new Date() })
      }
      await _settleRetractionLedgerForTesting()
      removal.mockRestore()
      const before = await openDB(`fluux-search-index:${SCOPE}`)
      expect(await before.count('search-docs')).toBe(1)
      expect(await before.count('search-postings')).toBeGreaterThan(0)
      before.close()
      await restart()

      expect(await searchIndex.search(SECRET)).toEqual([])
      const after = await openDB(`fluux-search-index:${SCOPE}`)
      try {
        expect(await after.count('search-docs')).toBe(0)
        expect(await after.count('search-postings')).toBe(0)
      } finally { after.close() }
    })

    it('scrubs a 1:1 save that lands after a restart', async () => {
      const message = chatMessage({ id: 'late-save', stanzaId: 'archive-late' })
      // The retraction resolves against a target that has no cache row yet: its
      // save was still in flight when the app closed.
      await retractChatMessageInStorage(CHAT, message, { retractedAt: new Date() })
      await restart()

      await searchIndex.indexMessage(message)
      await messageCache.saveMessage('chat', message)

      expect(await searchIndex.search(SECRET)).toEqual([])
      const stored = await messageCache.getMessage('chat', CHAT, message.id)
      expect(stored?.isRetracted).toBe(true)
      expect(stored?.body).toBe('')
      await expectNoTraceOf(SECRET)
    })

    it('scrubs a room save that lands after a restart', async () => {
      const message = roomMessage({ id: 'late-room-save', stanzaId: 'archive-late-room', occupantId: 'occ-alice' })
      await retractRoomMessageInStorage(ROOM, message, { retractedAt: new Date() })
      await restart()

      await searchIndex.indexMessage(message)
      await messageCache.saveMessage('room', message)

      expect(await searchIndex.search(SECRET)).toEqual([])
      const stored = await messageCache.getMessage('room', ROOM, message.id)
      expect(stored?.isRetracted).toBe(true)
      expect(stored?.body).toBe('')
      await expectNoTraceOf(SECRET)
    })

    it.each([
      { cached: false, archived: true, marked: false },
      { cached: false, archived: true, marked: true },
      { cached: true, archived: true, marked: false },
      { cached: true, archived: false, marked: false },
    ])('keeps a later first delivery with a reused origin ID (cached: $cached, archived: $archived, marked: $marked)', async ({ cached, archived, marked }) => {
      const receivedAt = 1_700_000_000_000
      const target = roomMessage({
        id: 'original', originId: 'reused-origin', stanzaId: archived ? 'original-archive' : undefined, occupantId: 'occ-alice',
        receivedAt: new Date(receivedAt),
      })
      const newcomer = roomMessage({
        id: 'later', originId: target.originId, occupantId: target.occupantId,
        receivedAt: new Date(receivedAt + 2000), timestamp: new Date(receivedAt + 2000),
        body: 'a new zircon delivery',
      })
      if (cached) await messageCache.saveMessage('room', target)
      await retractRoomMessageInStorage(ROOM, target, { retractedAt: new Date(receivedAt + 1000) })
      await restart()

      await searchIndex.indexMessage(newcomer)
      await messageCache.saveMessage('room', newcomer)
      expect(await messageCache.getMessage('room', ROOM, newcomer.id)).toMatchObject({ body: newcomer.body })

      if (archived) {
        const archiveCopy = {
          ...target, id: 'archive-copy', isDelayed: true, receivedAt: new Date(receivedAt + 3000),
          ...(marked && { isRetracted: true, retractedAt: new Date(receivedAt + 4000) }),
        }
        const [reconciled] = await messageCache.reconcileHistoryMessages('room', [archiveCopy], () => [newcomer])
        expect(reconciled).toMatchObject({ isRetracted: true, body: '' })
        await searchIndex.indexMessage(archiveCopy)
        await messageCache.saveMessage('room', archiveCopy)
      }
      const rows = await messageCache.getMessages('room', ROOM, { limit: 10 })
      expect(rows).toHaveLength(2)
      expect(rows.find(row => row.id === newcomer.id)).toMatchObject({ body: newcomer.body })
      expect(rows.find(row => row.id === newcomer.id)?.isRetracted).toBeFalsy()
      expect(rows.find(row => row.id !== newcomer.id)).toMatchObject({ isRetracted: true, body: '' })
      expect(await searchIndex.search('zircon')).toEqual([expect.objectContaining({ body: newcomer.body })])
      await expectNoTraceOf(SECRET)
    })

    it('keeps the retraction ledger in its own database', async () => {
      const message = chatMessage({ id: 'versions', stanzaId: 'archive-versions' })
      await retractChatMessageInStorage(CHAT, message, { retractedAt: new Date() })
      await _settleRetractionLedgerForTesting()

      const cache = await openDB(`fluux-message-cache:${SCOPE}`)
      try {
        expect(cache.version).toBe(13)
        expect([...cache.objectStoreNames]).not.toContain('retractions')
      } finally { cache.close() }
      const ledger = await openDB(`fluux-retraction-ledger:${SCOPE}`)
      try {
        expect(ledger.version).toBe(1)
        expect(await ledger.count('retractions')).toBe(1)
        const [record] = await ledger.getAll('retractions')
        expect(record).toMatchObject({ kind: 'chat', entityId: CHAT, actorJid: CHAT, stanzaId: 'archive-versions' })
        expect(record.aliases).toEqual(chatRetractionAliases(message))
      } finally { ledger.close() }
    })

    it('keeps each account in its own ledger', async () => {
      const message = chatMessage({ id: 'scoped', stanzaId: 'archive-scoped' })
      await retractChatMessageInStorage(CHAT, message, { retractedAt: new Date() }, SCOPE)
      await restart(OTHER_SCOPE)

      setStorageScopeJid(OTHER_SCOPE)
      await messageCache.saveMessage('chat', message)
      expect((await messageCache.getMessage('chat', CHAT, message.id))?.body).toContain(SECRET)

      setStorageScopeJid(SCOPE)
      await messageCache.saveMessage('chat', message)
      expect((await messageCache.getMessage('chat', CHAT, message.id))?.body).toBe('')
    })

    it('drops the ledger with the cache on logout', async () => {
      const message = chatMessage({ id: 'logout', stanzaId: 'archive-logout' })
      await retractChatMessageInStorage(CHAT, message, { retractedAt: new Date() })
      await _settleRetractionLedgerForTesting()

      await messageCache.clearAllMessages()

      const ledger = await openDB(`fluux-retraction-ledger:${SCOPE}`)
      try { expect(await ledger.count('retractions')).toBe(0) } finally { ledger.close() }
      await restart()
      await messageCache.saveMessage('chat', message)
      expect((await messageCache.getMessage('chat', CHAT, message.id))?.isRetracted).toBeFalsy()
    })
  })

  // ===========================================================================
  // No regression on history reload or on search
  // ===========================================================================

  describe('history reload and search are unaffected', () => {
    function roomMessageFixture(overrides: Partial<RoomMessage>): RoomMessage {
      const message = roomMessage(overrides)
      return { ...message }
    }

    async function queryTombstone(version: number, archiveId = 'spam-archive', from = `${ROOM}/alice`) {
      const eventSource = new XMPPClient({ debug: false })
      const stores = createMockStores()
      stores.room.getRoom.mockImplementation(jid => roomStore.getState().rooms.get(jid))
      stores.room.reconcileHistoryMessages.mockImplementation(messages => roomStore.getState().reconcileHistoryMessages(messages))
      const unsubscribe = createStoreBindings(eventSource, () => ({
        ...stores, room: roomStore.getState(),
      }) as unknown as StoreRefs)
      let collector: ((stanza: Element) => void) | undefined
      const sendIQ = vi.fn(async (iq: Element) => {
        const queryId = iq.getChild('query', 'urn:xmpp:mam:2')!.attrs.queryid
        const reason = xml('reason', {}, 'Spam')
        const moderated = xml('moderated', { xmlns: `urn:xmpp:message-moderate:${version}`, by: `${ROOM}/admin` })
        const retracted = xml('retracted', { xmlns: `urn:xmpp:message-retract:${version}`, stamp: '2024-01-15T10:05:00Z' })
        const tombstone = version === 1
          ? xml('retracted', retracted.attrs, moderated, reason)
          : xml('moderated', moderated.attrs, retracted, reason)
        collector!(xml('message', { from: ROOM },
          xml('result', { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: archiveId },
            xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
              xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' }),
              xml('message', { from, type: 'groupchat', id: 'client-spam' }, tombstone,
                xml('occupant-id', { xmlns: 'urn:xmpp:occupant-id:0', id: 'occ-alice' })),
            ),
          ),
        ))
        return xml('iq', { type: 'result' }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' }))
      })
      const mam = new MAM({
        stores, presence: createMockPresenceReader(), getCurrentJid: () => SCOPE,
        getXmpp: () => null, sendStanza: vi.fn(), sendIQ, emit: vi.fn(),
        emitSDK: eventSource.emitSDK.bind(eventSource),
        registerMAMCollector: (_id, handler) => {
          collector = handler
          return () => { collector = undefined }
        },
      })
      try {
        const result = await mam.queryRoomArchive({ roomJid: ROOM, max: 1, before: '' })
        expect(sendIQ).toHaveBeenCalledTimes(1)
        return result
      } finally {
        unsubscribe()
      }
    }

    it.each([
      { version: 0, resident: true }, { version: 1, resident: true },
      { version: 0, resident: false }, { version: 1, resident: false },
    ])('applies an overlapping archive tombstone to its original: %j', async ({ version, resident }) => {
      const original = roomMessageFixture({ id: 'client-spam', stanzaId: 'spam-archive', occupantId: 'occ-alice' })
      roomStore.getState().addRoom(room(), resident ? [original] : [])
      await messageCache.saveMessage('room', original)
      await searchIndex.indexMessage(original)
      expect(await searchIndex.search(SECRET)).toHaveLength(1)

      const result = await queryTombstone(version)
      expect(result.messages).toHaveLength(1)
      if (resident) {
        expect(roomStore.getState().messages.get(ROOM)).toEqual([expect.objectContaining({
          id: original.id, stanzaId: original.stanzaId, isRetracted: true,
          isModerated: true, moderationReason: 'Spam', moderatedBy: 'admin',
        })])
      }
      await settle()
      expect(await messageCache.getMessage('room', ROOM, original.id)).toMatchObject({
        body: '', isRetracted: true, isModerated: true, moderationReason: 'Spam', moderatedBy: 'admin',
      })
      await expectNoTraceOf(SECRET)
      await roomStore.getState().loadMessagesFromCache(ROOM)
      expect(roomStore.getState().messages.get(ROOM)?.[0]).toMatchObject({
        isRetracted: true, isModerated: true, moderationReason: 'Spam', moderatedBy: 'admin',
      })
    })

    it.each([
      { archiveId: 'different-archive', from: `${ROOM}/alice` },
      { archiveId: 'spam-archive', from: `${OTHER_ROOM}/alice` },
    ])('does not retract an original using a mismatched archive identity: %j', async ({ archiveId, from }) => {
      const original = roomMessageFixture({ id: 'client-spam', stanzaId: 'spam-archive', occupantId: 'occ-alice' })
      roomStore.getState().addRoom(room(), [original])
      await messageCache.saveMessage('room', original)

      await queryTombstone(1, archiveId, from)
      await settle()

      const resident = roomStore.getState().messages.get(ROOM)?.find(message => message.stanzaId === original.stanzaId)
      expect(resident).toMatchObject({ body: original.body })
      expect(resident?.isRetracted).not.toBe(true)
      const cached = await messageCache.getMessages('room', ROOM, {})
      const stored = cached.find(message => message.stanzaId === original.stanzaId)
      expect(stored).toMatchObject({ body: original.body })
      expect(stored?.isRetracted).not.toBe(true)
    })

    it('reloads the tombstone from the cache into the resident window', async () => {
      const kept = chatMessage({ id: 'chat-kept', body: 'an ordinary line', timestamp: new Date(1_699_999_000_000) })
      const message = chatMessage()
      await messageCache.saveMessages('chat', [kept, message])
      await searchIndex.indexMessages([kept, message])

      chatStore.getState().recordPendingRetraction(CHAT, message.id, CHAT)
      await settle()

      await chatStore.getState().loadMessagesFromCache(CHAT)
      const resident = chatStore.getState().messages.get(CHAT) ?? []
      expect(resident.map((m) => m.id)).toEqual(['chat-kept', 'chat-1'])
      expect(resident[1].isRetracted).toBe(true)
      expect(resident[0].body).toBe('an ordinary line')
      expect(await searchIndex.search('ordinary')).toHaveLength(1)
    })

    it.each(['cached', 'later'] as const)('preserves Spam moderation for a %s nonresident target', async (arrival) => {
      const message = roomMessageFixture({ stanzaId: 'spam-archive', occupantId: 'occ-alice' })
      roomStore.getState().addRoom(room(), [])
      if (arrival === 'cached') {
        await messageCache.saveMessage('room', message)
        await searchIndex.indexMessage(message)
      }
      roomStore.getState().updateMessage(ROOM, 'spam-archive', {
        isRetracted: true, isModerated: true, moderationReason: 'Spam', moderatedBy: 'friar',
      })
      await settle()
      if (arrival === 'later') {
        await messageCache.saveMessage('room', message)
        await searchIndex.indexMessage(message)
      }
      expect(await messageCache.getMessage('room', ROOM, message.id)).toMatchObject({ body: '', isModerated: true, moderationReason: 'Spam' })
      await roomStore.getState().loadMessagesFromCache(ROOM)
      await settle()
      const resident = roomStore.getState().messages.get(ROOM) ?? []
      expect(resident[0]).toMatchObject({ isRetracted: true, isModerated: true, moderationReason: 'Spam' })
      await messageCache.saveMessage('room', message)
      const stored = await messageCache.getMessage('room', ROOM, message.id)
      expect(stored).toMatchObject({ body: '', isModerated: true, moderationReason: 'Spam' })
      await expectNoTraceOf(SECRET)
    })

    it('preserves cached Spam metadata when reconciling a resident row', async () => {
      const message = roomMessageFixture({ stanzaId: 'spam-archive', occupantId: 'occ-alice' })
      roomStore.getState().addRoom(room(), [message])
      await settle()
      const tombstone = {
        ...message, body: '', isRetracted: true, retractedAt: new Date(),
        isModerated: true, moderationReason: 'Spam', moderatedBy: 'friar',
      }
      await messageCache.saveMessage('room', tombstone)

      await roomStore.getState().loadMessagesFromCache(ROOM)

      expect(roomStore.getState().messages.get(ROOM)).toEqual([expect.objectContaining({
        id: message.id, stanzaId: message.stanzaId, body: '', isRetracted: true,
        isModerated: true, moderationReason: 'Spam', moderatedBy: 'friar',
      })])
    })

    it('preserves Spam metadata when moderation finishes during cache hydration', async () => {
      const message = roomMessageFixture({ stanzaId: 'spam-archive', occupantId: 'occ-alice' })
      roomStore.getState().addRoom(room(), [])
      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)
      const readMessages = forward(messageCache.getMessages)
      let captured!: () => void
      let release!: () => void
      const snapshotReady = new Promise<void>(resolve => { captured = resolve })
      const resumeRead = new Promise<void>(resolve => { release = resolve })
      vi.spyOn(messageCache, 'getMessages').mockImplementationOnce(async (...args) => {
        const snapshot = await readMessages(...args)
        captured()
        await resumeRead
        return snapshot
      })
      const hydration = roomStore.getState().loadMessagesFromCache(ROOM)
      try {
        await snapshotReady
        expect(roomStore.getState().messages.get(ROOM) ?? []).toEqual([])
        roomStore.getState().recordPendingRetraction(ROOM, message.stanzaId!, ROOM, undefined, {
          isModerated: true, moderationReason: 'Spam', moderatedBy: 'friar',
        })
        await vi.waitFor(() => {
          expect(roomStore.getState().pendingRetractions.get(ROOM)).toBeUndefined()
        })
        expect(await messageCache.getMessage('room', ROOM, message.id)).toMatchObject({
          body: '', isRetracted: true, isModerated: true, moderationReason: 'Spam', moderatedBy: 'friar',
        })
      } finally {
        release()
        await hydration
      }

      expect(roomStore.getState().messages.get(ROOM)).toEqual([expect.objectContaining({
        id: message.id, stanzaId: message.stanzaId, body: '', isRetracted: true,
        isModerated: true, moderationReason: 'Spam', moderatedBy: 'friar',
      })])
      await expectNoTraceOf(SECRET)
    })

    it('updates the preview when a moderated message is outside the resident window', async () => {
      const message = roomMessageFixture({ stanzaId: 'preview-archive', occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', message)
      roomStore.getState().addRoom({ ...room(), lastMessage: message }, [])
      roomStore.getState().updateMessage(ROOM, 'preview-archive', {
        isRetracted: true, isModerated: true, moderationReason: 'Spam',
      })
      expect(roomStore.getState().rooms.get(ROOM)?.lastMessage).toMatchObject({
        isRetracted: true, isModerated: true, moderationReason: 'Spam',
      })
      expect(roomStore.getState().roomMeta.get(ROOM)?.lastMessage).toMatchObject({
        isRetracted: true, isModerated: true, moderationReason: 'Spam',
      })
      await settle()
    })

    it('does not moderate a client-id collision with a server archive reference', () => {
      const collision = roomMessageFixture({ id: 'spam-archive', stanzaId: 'different-archive' })
      roomStore.getState().addRoom(room(), [collision])
      roomStore.getState().updateMessage(ROOM, 'spam-archive', {
        isRetracted: true, isModerated: true, moderationReason: 'Spam',
      })
      expect(roomStore.getState().messages.get(ROOM)?.[0].isRetracted).not.toBe(true)
    })

    it('keeps the XEP-0425 moderator fields the same update carries', async () => {
      const message = roomMessageFixture({ stanzaId: 'archive-1', occupantId: 'occ-alice' })
      await messageCache.saveMessage('room', message)
      await searchIndex.indexMessage(message)
      roomStore.getState().addRoom(room(), [message])

      roomStore.getState().updateMessage(ROOM, 'archive-1', {
        isRetracted: true,
        retractedAt: new Date(),
        isModerated: true,
        moderatedBy: 'friar',
        moderationReason: 'off topic',
      })
      await settle()

      const stored = await messageCache.getMessage('room', ROOM, message.id)
      expect(stored?.isModerated).toBe(true)
      expect(stored?.moderatedBy).toBe('friar')
      expect(stored?.moderationReason).toBe('off topic')
      await expectNoTraceOf(SECRET)
    })

    it('leaves other room messages searchable and intact', async () => {
      const kept = roomMessage({ id: 'room-kept', stanzaId: 'archive-kept', body: 'an ordinary line', occupantId: 'occ-bob', from: `${ROOM}/bob`, nick: 'bob' })
      const message = roomMessage({ stanzaId: 'archive-1', occupantId: 'occ-alice' })
      await messageCache.saveMessages('room', [kept, message])
      await searchIndex.indexMessages([kept, message])
      roomStore.getState().addRoom(room(), [])

      roomStore.getState().recordPendingRetraction(ROOM, 'archive-1', message.from, 'occ-alice')
      await settle()

      expect((await messageCache.getMessage('room', ROOM, 'room-kept'))?.body).toBe('an ordinary line')
      expect(await searchIndex.search('ordinary')).toHaveLength(1)
      await expectNoTraceOf(SECRET)
    })
  })
})

// =============================================================================
// A retraction must not reach across a REUSED client id (#1381)
// =============================================================================

/**
 * A client id names a stanza, not a message: a peer that restarts may re-issue
 * one it already used. When the earlier message under that id was retracted,
 * nothing about the later message may inherit that tombstone — not the cache
 * key, not the identity ladder, not the session ledger. Scrubbing it destroys
 * content the user never deleted, durably and with no way back.
 */
describe('a reused client id after a retraction', () => {
  const REUSED_ID = 'client-42'
  const T0 = 1_700_000_000_000
  const TWENTY_MINUTES = 20 * 60 * 1000

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory()
    _resetStorageScopeForTesting()
    messageCache._resetDBForTesting()
    searchIndex._resetDBForTesting()
    _clearRetractedIdentitiesForTesting()
    localStorage.clear()
    setStorageScopeJid(SCOPE)
    await searchIndex.initSearchIndex(SCOPE)
    chatStore.setState({ messages: new Map(), pendingRetractions: new Map() })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await searchIndex.closeSearchIndex()
  })

  /** The rows of CHAT as a reader would see them, oldest first. */
  async function storedChat(): Promise<Message[]> {
    return (await messageCache.getMessages('chat', CHAT, { limit: 50 })).slice().sort(
      (a, b) => a.timestamp.getTime() - b.timestamp.getTime()
    )
  }

  it('keeps the later message intact when both copies carry an archive id', async () => {
    const retracted = chatMessage({ id: REUSED_ID, stanzaId: 'archive-first', timestamp: new Date(T0) })
    await messageCache.saveMessage('chat', retracted)
    await searchIndex.indexMessage(retracted)

    await retractChatMessageInStorage(CHAT, retracted)
    await settle()
    await expectNoTraceOf(SECRET)

    // The peer's client restarted and re-issued the same client id.
    const innocent = chatMessage({
      id: REUSED_ID,
      stanzaId: 'archive-second',
      body: 'an innocent later message',
      timestamp: new Date(T0 + TWENTY_MINUTES),
    })
    await messageCache.saveMessage('chat', innocent)
    await settle()

    const rows = await storedChat()
    expect(rows).toHaveLength(2)
    expect(rows[0].isRetracted).toBe(true)
    expect(rows[0].body).toBe('')
    expect(rows[1].isRetracted).toBeFalsy()
    expect(rows[1].body).toBe('an innocent later message')
    expect(rows[1].stanzaId).toBe('archive-second')
  })

  it('keeps the later archive-distinct message searchable', async () => {
    const retracted = chatMessage({ id: REUSED_ID, stanzaId: 'archive-first', timestamp: new Date(T0) })
    await messageCache.saveMessage('chat', retracted)
    await searchIndex.indexMessage(retracted)
    await retractChatMessageInStorage(CHAT, retracted)

    const innocent = chatMessage({
      id: REUSED_ID,
      stanzaId: 'archive-second',
      body: 'searchable innocent later message',
      timestamp: new Date(T0 + TWENTY_MINUTES),
    })
    await messageCache.saveMessage('chat', innocent)
    await searchIndex.indexMessage(innocent)

    expect((await searchIndex.search('searchable innocent')).map((message) => message.body))
      .toEqual(['searchable innocent later message'])
  })

  it('tombstones the resolved archive row, not its same-id sibling', async () => {
    const first = chatMessage({
      id: REUSED_ID,
      stanzaId: 'z',
      body: 'first message to retract',
      timestamp: new Date(T0),
    })
    const second = chatMessage({
      id: REUSED_ID,
      stanzaId: 'a',
      body: 'innocent archive-distinct sibling',
      timestamp: new Date(T0 + TWENTY_MINUTES),
    })
    await messageCache.saveMessages('chat', [first, second])

    await retractChatMessageInStorage(CHAT, first)

    const rows = await storedChat()
    const innocent = rows.find((row) => row.stanzaId === 'a')
    expect(innocent).toMatchObject({
      body: 'innocent archive-distinct sibling',
    })
    expect(innocent?.isRetracted).toBeFalsy()
    expect(rows.find((row) => row.stanzaId === 'z')).toMatchObject({
      body: '',
      isRetracted: true,
    })
  })

  /**
   * The residual, asserted so it cannot change unnoticed.
   *
   * With no stanza-id and no origin-id on either copy, `from+id` is the ONLY
   * identity either one has: both derive the same canonical key, so the cache
   * cannot hold them as two rows and no evidence exists that would separate
   * them. Reachable only where the server stamps no XEP-0359 stanza-id AND the
   * sender sends no origin-id — Fluux itself stamps one on every live 1:1
   * message it receives.
   *
   * One key leaves only the question of which message survives, and XEP-0424 is
   * monotonic: the tombstone wins. Showing a body the user deleted is the worse
   * failure, and the opposite choice was already tried and reverted.
   */
  it('collapses onto the tombstone when neither copy carries an archive id', async () => {
    const retracted = chatMessage({ id: REUSED_ID, timestamp: new Date(T0) })
    await messageCache.saveMessage('chat', retracted)
    await searchIndex.indexMessage(retracted)

    await retractChatMessageInStorage(CHAT, retracted)
    await settle()
    await expectNoTraceOf(SECRET)

    const innocent = chatMessage({
      id: REUSED_ID,
      body: 'an innocent later message',
      timestamp: new Date(T0 + TWENTY_MINUTES),
    })
    await messageCache.saveMessage('chat', innocent)
    await settle()

    const rows = await storedChat()
    expect(rows).toHaveLength(1)
    expect(rows[0].isRetracted).toBe(true)
    expect(rows[0].body).toBe('')
    // An archive id on EITHER copy is enough to separate them.
    expect(retracted.stanzaId).toBeUndefined()
    expect(innocent.stanzaId).toBeUndefined()
  })

  it('promotes merged copies to one index document and retracts it through the live identity', async () => {
    const live = chatMessage({ id: 'live-id', originId: 'O', body: `the ${SECRET} plan` })
    const archived = chatMessage({ id: 'mam-id', stanzaId: 'S', originId: 'O', body: `the ${SECRET} plan` })
    await searchIndex.indexMessages([live, archived])
    expect(await searchIndex.search(SECRET)).toHaveLength(2)
    await messageCache.saveMessages('chat', [live, archived])
    const promoted = await searchIndex.search(SECRET)
    expect(promoted).toHaveLength(1)
    expect(promoted[0]).toMatchObject({ stanzaId: 'S', originId: 'O' })

    await retractChatMessageInStorage(CHAT, live)
    await settle()

    expect(await storedChat()).toHaveLength(1)
    await expectNoTraceOf(SECRET)
  })

  it('erases the index document of a message whose own save has not landed', async () => {
    // Indexed but not cached — its save is still in flight — while a sibling copy
    // IS cached. The sibling must not shadow it out of the removal.
    const pending = chatMessage({ id: 'pending-id', originId: 'O', body: `the ${SECRET} plan` })
    const cached = chatMessage({ id: 'cached-id', originId: 'O', body: `the ${SECRET} plan` })
    await messageCache.saveMessage('chat', cached)
    await searchIndex.indexMessages([pending, cached])

    await retractChatMessageInStorage(CHAT, pending)
    await settle()

    await expectNoTraceOf(SECRET)
  })

  /**
   * The other half of the residual: separating two copies needs evidence on BOTH
   * sides. An archive id the later copy does not carry cannot disagree with
   * anything, and the same shape is how a copy that predates its archive stamp is
   * legitimately recognised — so absence stays non-evidence, exactly as it does
   * for a room's XEP-0421 occupant-id.
   *
   * Not reachable where a server stamps XEP-0359 stanza-ids, which it does for
   * every incoming 1:1 message or for none.
   */
  it('collapses onto the tombstone when only the earlier copy carries an archive id', async () => {
    const retracted = chatMessage({ id: REUSED_ID, stanzaId: 'archive-first', timestamp: new Date(T0) })
    await messageCache.saveMessage('chat', retracted)
    await retractChatMessageInStorage(CHAT, retracted)
    await settle()

    const innocent = chatMessage({
      id: REUSED_ID,
      body: 'an innocent later message',
      timestamp: new Date(T0 + TWENTY_MINUTES),
    })
    await messageCache.saveMessage('chat', innocent)
    await settle()

    const rows = await storedChat()
    expect(rows).toHaveLength(1)
    expect(rows[0].isRetracted).toBe(true)
    expect(innocent.stanzaId).toBeUndefined()
  })

  it('keeps an attachment and a poll on the later message', async () => {
    const retracted = chatMessage({ id: REUSED_ID, stanzaId: 'archive-first', timestamp: new Date(T0) })
    await messageCache.saveMessage('chat', retracted)
    await retractChatMessageInStorage(CHAT, retracted)
    await settle()

    const innocent = chatMessage({
      id: REUSED_ID,
      stanzaId: 'archive-second',
      body: 'see the plan',
      timestamp: new Date(T0 + TWENTY_MINUTES),
      attachment: { url: 'https://files.example/plan.pdf', mediaType: 'application/pdf' },
      poll: {
        title: 'ship it?',
        options: [{ emoji: '1️⃣', label: 'yes' }],
        settings: { allowMultiple: false, hideResultsBeforeVote: false },
      },
    })
    await messageCache.saveMessage('chat', innocent)
    await settle()

    const survivor = (await storedChat()).find((row) => row.stanzaId === 'archive-second')
    expect(survivor?.attachment).toBeDefined()
    expect(survivor?.poll).toBeDefined()
    expect(survivor?.isRetracted).toBeFalsy()
  })
})

// =============================================================================
// Tombstones written before retraction reached the cache
// =============================================================================

/**
 * A release that only flagged a retracted row left its body stored. The v7
 * upgrade empties that body and must not touch anything else: a live message it
 * rewrote by mistake would be lost for good, so every live row is compared whole.
 */
describe('the v7 upgrade scrubs bodies left on earlier tombstones', () => {
  const CHAT_STORE = 'messages-canonical'
  const ROOM_STORE = 'room-messages-canonical'
  const RETRACTED_AT = 1_700_000_100_000

  function storedChatMessage(message: Message): StoredMessage {
    return {
      ...message,
      timestamp: message.timestamp.getTime(),
      ...(message.retractedAt ? { retractedAt: message.retractedAt.getTime() } : {}),
      cacheKey: messageCache.chatCacheKey(message),
      identityKeys: identityKeys(CHAT_SCOPE, message),
      ids: [message.id],
    } as StoredMessage
  }

  function fixtures() {
    const live = {
      isEdited: true,
      originalBody: 'an ordinary first draft',
      reactions: { '👍': ['someone@example'] },
      attachment: { url: 'https://files.example/plan.pdf', mediaType: 'application/pdf' },
    }
    const retracted = { isRetracted: true, retractedAt: new Date(RETRACTED_AT) }
    return {
      chat: {
        tombstone: storedChatMessage(chatMessage({ id: 'chat-gone', stanzaId: 'archive-chat-gone', ...retracted })),
        scrubbed: storedChatMessage(chatMessage({ id: 'chat-scrubbed', stanzaId: 'archive-chat-scrubbed', body: '', ...retracted })),
        live: storedChatMessage(chatMessage({ id: 'chat-kept', stanzaId: 'archive-chat-kept', body: 'an ordinary line', ...live })),
        unflagged: storedChatMessage(chatMessage({ id: 'chat-flag-false', stanzaId: 'archive-chat-flag-false', body: 'still here', isRetracted: false })),
      },
      room: {
        tombstone: storedRoomMessage(roomMessage({ id: 'room-gone', stanzaId: 'archive-room-gone', occupantId: 'alice-occupant', ...retracted })),
        moderated: storedRoomMessage(roomMessage({
          id: 'room-moderated', stanzaId: 'archive-room-moderated', occupantId: 'alice-occupant',
          ...retracted, isModerated: true, moderatedBy: `${ROOM}/owner`, moderationReason: 'spam',
        })),
        scrubbed: storedRoomMessage(roomMessage({ id: 'room-scrubbed', stanzaId: 'archive-room-scrubbed', body: '', ...retracted })),
        live: storedRoomMessage(roomMessage({ id: 'room-kept', stanzaId: 'archive-room-kept', occupantId: 'alice-occupant', body: 'an ordinary line', ...live })),
        unflagged: storedRoomMessage(roomMessage({ id: 'room-flag-false', stanzaId: 'archive-room-flag-false', body: 'still here', isRetracted: false })),
      },
    }
  }

  /** A version-6 cache holding `rows`, as the previous release left it. */
  async function seedV6(rows: ReturnType<typeof fixtures>): Promise<void> {
    const db = await openDB(`fluux-message-cache:${SCOPE}`, 6, {
      upgrade(database) {
        const chat = database.createObjectStore(CHAT_STORE, { keyPath: 'cacheKey' })
        chat.createIndex('conversationId', 'conversationId')
        chat.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
        chat.createIndex('ids', 'ids', { multiEntry: true })
        chat.createIndex('timestamp', 'timestamp')
        chat.createIndex('conv_timestamp', ['conversationId', 'timestamp'])
        chat.createIndex('encryptedPayload', 'encryptedPayload')
        const room = database.createObjectStore(ROOM_STORE, { keyPath: 'cacheKey' })
        room.createIndex('roomJid', 'roomJid')
        room.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
        room.createIndex('ids', 'ids', { multiEntry: true })
        room.createIndex('timestamp', 'timestamp')
        room.createIndex('room_timestamp', ['roomJid', 'timestamp'])
        room.createIndex('room_ts_from_id', ['roomJid', 'timestamp', 'from', 'id'])
      },
    })
    const tx = db.transaction([CHAT_STORE, ROOM_STORE], 'readwrite')
    for (const row of Object.values(rows.chat)) await tx.objectStore(CHAT_STORE).put(row)
    for (const row of Object.values(rows.room)) await tx.objectStore(ROOM_STORE).put(row)
    await tx.done
    db.close()
  }

  async function storedRow(store: string, cacheKey: string): Promise<unknown> {
    const db = await openDB(`fluux-message-cache:${SCOPE}`)
    try {
      return await db.get(store, cacheKey)
    } finally {
      db.close()
    }
  }

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory()
    _resetStorageScopeForTesting()
    messageCache._resetDBForTesting()
    searchIndex._resetDBForTesting()
    _clearRetractedIdentitiesForTesting()
    localStorage.clear()
    setStorageScopeJid(SCOPE)
    await searchIndex.initSearchIndex(SCOPE)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await searchIndex.closeSearchIndex()
    messageCache._resetDBForTesting()
  })

  it('empties the body of flagged rows in both stores and leaves every other row intact', async () => {
    const rows = fixtures()
    await seedV6(rows)
    const writes: string[] = []
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.transaction.mode === 'versionchange') writes.push(`${this.name}:${value.id}`)
      return put.call(this, value, key)
    })

    await messageCache.getMessages('chat', CHAT)

    const db = await openDB(`fluux-message-cache:${SCOPE}`)
    expect(db.version).toBe(13)
    db.close()
    for (const [store, group] of [[CHAT_STORE, rows.chat], [ROOM_STORE, rows.room]] as const) {
      for (const [name, row] of Object.entries(group)) {
        const stored = await storedRow(store, row.cacheKey)
        const expected = store === ROOM_STORE && (row.isRetracted || row.isEdited) ? { ...row, correctionArchiveId: row.stanzaId } : row
        if (name === 'tombstone' || name === 'moderated') {
          // The scrub clears content fields by assigning undefined, which equals absent.
          expect(stored, `${store} ${name}`).toEqual({ ...expected, body: '', ...(store === CHAT_STORE && { retractionUnproven: true }) })
        } else {
          expect(stored, `${store} ${name}`).toStrictEqual(expected)
        }
      }
    }
    // Even scrubbed room tombstones need an index entry.
    expect(writes.sort()).toEqual([
      `${CHAT_STORE}:chat-gone`,
      `${ROOM_STORE}:room-gone`,
      `${ROOM_STORE}:room-kept`,
      `${ROOM_STORE}:room-moderated`,
      `${ROOM_STORE}:room-scrubbed`,
    ])
    await expectNoTraceOf(SECRET)
  })
})

describe('saved copies follow a durable retraction', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    messageCache._resetDBForTesting()
    searchIndex._resetDBForTesting()
    setStorageScopeJid(SCOPE)
    localStorage.clear()
    savedStore.getState().reset()
  })
  afterEach(() => { savedStore.getState().reset(); setStorageScopeJid(null) })

  it('clears the saved text of a retracted 1:1 message and of a retracted room message', async () => {
    const chat = chatMessage({ ownArchiveId: 'a1', ownArchiveBy: SCOPE })
    const roomMsg = roomMessage({ stanzaId: 'r1', originId: 'o1', occupantId: 'occ' })
    savedStore.getState().save(buildSavedMessage(chat, SCOPE))
    savedStore.getState().save(buildSavedMessage(roomMsg, SCOPE))
    await retractChatMessageInStorage(CHAT, chat, { isRetracted: true })
    await retractRoomMessageInStorage(ROOM, roomMsg, { isRetracted: true })
    const entries = Object.values(savedStore.getState().entries)
    expect(entries).toHaveLength(2)
    for (const entry of entries) expect(entry).toMatchObject({ text: '', deleted: true })
  })

  it('leaves another message with a shared origin id but a different archive id alone', async () => {
    const mine = roomMessage({ stanzaId: 'r1', originId: 'same', occupantId: 'occ-a', from: `${ROOM}/Ann`, nick: 'Ann' })
    const other = roomMessage({ id: 'x2', stanzaId: 'r2', originId: 'same', occupantId: 'occ-b', from: `${ROOM}/Bob`, nick: 'Bob' })
    savedStore.getState().save(buildSavedMessage(mine, SCOPE))
    await retractRoomMessageInStorage(ROOM, other, { isRetracted: true })
    expect(Object.values(savedStore.getState().entries)[0]).toMatchObject({ text: mine.body })
  })
})
