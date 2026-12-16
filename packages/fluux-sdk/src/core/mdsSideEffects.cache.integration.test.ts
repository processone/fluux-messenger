/**
 * Protocol-level integration evidence for cache-resolved XEP-0490 positions.
 *
 * Unlike mdsSideEffects.cache.test.ts, this file uses the real messageCache
 * implementation against fake IndexedDB. It proves the backgrounded store
 * shape can flow through IndexedDB resolution into the MDS publish boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { setupMdsSideEffects } from './mdsSideEffects'
import { chatReadTracker, chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { roomStore } from '../stores/roomStore'
import * as messageCache from '../utils/messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { localStorageMock, sessionPhase } from './sideEffects.testHelpers'
import type { Message, Room, RoomMessage } from './types'
import { makeReadPointer } from '../stores/shared/readPointer'

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
})

const OWN_BARE = 'romeo@montague.example'
const OWN_JID = `${OWN_BARE}/phone`
const EXACT_CHAT = 'juliet@capulet.example'
const FALLBACK_CHAT = 'benvolio@montague.example'
const ROOM = 'tech@conference.example'

function chatMessage(
  conversationId: string,
  id: string,
  stanzaId: string | undefined,
  timestamp: number,
  isOutgoing = false
): Message {
  return {
    type: 'chat',
    id,
    stanzaId,
    originId: isOutgoing ? `origin-${id}` : undefined,
    conversationId,
    from: isOutgoing ? OWN_BARE : conversationId,
    body: id,
    timestamp: new Date(timestamp),
    isOutgoing,
  } as Message
}

function roomMessage(id: string, stanzaId: string, from: string): RoomMessage {
  const message = {
    type: 'groupchat',
    id,
    stanzaId,
    roomJid: ROOM,
    from,
    nick: from.split('/')[1],
    body: `${from}:${id}`,
    timestamp: new Date(8_000),
    isOutgoing: false,
  } as RoomMessage
  return { ...message, localRowRef: { id } }
}

function makeClient() {
  const handlers: Record<string, Array<(payload?: unknown) => void>> = {}
  const register = (event: string, handler: (payload?: unknown) => void) => {
    ;(handlers[event] ||= []).push(handler)
    return () => {
      handlers[event] = (handlers[event] ?? []).filter((candidate) => candidate !== handler)
    }
  }
  const mds = {
    publishDisplayed: vi.fn().mockResolvedValue(undefined),
    fetchAllDisplayed: vi.fn().mockResolvedValue([]),
    fetchAllDisplayedResult: vi.fn().mockResolvedValue({
      status: 'authoritative' as const,
      markers: [],
    }),
    retractDisplayed: vi.fn().mockResolvedValue(undefined),
  }
  return {
    subscribe: register,
    _emit: (event: string, payload?: unknown) => {
      for (const handler of handlers[event] ?? []) handler(payload)
    },
    internal: { on: register, mds },
  }
}

async function waitForPublishes(
  publishDisplayed: ReturnType<typeof vi.fn>,
  expected: number
): Promise<void> {
  await vi.waitFor(() => {
    expect(publishDisplayed).toHaveBeenCalledTimes(expected)
  }, { timeout: 3_000, interval: 20 })
}

describe('mdsSideEffects real IndexedDB cache integration', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    messageCache._resetDBForTesting()
    _resetStorageScopeForTesting()
    setStorageScopeJid(OWN_BARE)
    connectionStore.getState().reset()
    chatStore.getState().reset()
    roomStore.getState().reset()
    localStorageMock.clear()
  })

  afterEach(() => {
    messageCache._resetDBForTesting()
    _resetStorageScopeForTesting()
    vi.restoreAllMocks()
  })

  it('keeps a displayed marker stashed until its own archive row is cached', async () => {
    const archiveId = 'archive-juliet-9'
    const foreign = { ...chatMessage(EXACT_CHAT, 'foreign-alias', archiveId, 6_000),
      ownArchiveId: 'archive-juliet-6', ownArchiveBy: OWN_BARE }
    const target = { ...chatMessage(EXACT_CHAT, 'message-9', 'peer-stanza-9', 9_000),
      ownArchiveId: archiveId, ownArchiveBy: OWN_BARE }
    const store = chatStore.getState()
    store.addConversation({ id: EXACT_CHAT, name: 'Juliet', type: 'chat', unreadCount: 2 })
    await messageCache.saveMessage('chat', foreign)
    store.applyRemoteDisplayed(EXACT_CHAT, archiveId)
    await store.resolvePendingRemoteDisplayedFromCache(EXACT_CHAT)
    expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)).toMatchObject({ pendingRemoteDisplayedStanzaId: archiveId })
    expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.readPointer).toBeUndefined()
    await messageCache.saveMessage('chat', target)
    await store.resolvePendingRemoteDisplayedFromCache(EXACT_CHAT)
    const meta = chatStore.getState().conversationMeta.get(EXACT_CHAT)
    expect(meta?.pendingRemoteDisplayedStanzaId).toBeUndefined()
    expect(meta?.readPointer).toMatchObject({ order: { timestamp: 9_000 }, identity: { messageId: target.id, archiveId, archiveBy: OWN_BARE } })
    expect(await chatReadTracker.resolvePublishPosition(EXACT_CHAT)).toMatchObject({ stanzaId: archiveId })
  })

  // FLM-1236: a resident generic alias is usable only after checking for the verified cached row.
  it.each(['verified row', 'confirmed miss'] as const)('checks the account archive before settling a resident alias: %s', async (result) => {
    const archiveId = 'archive-juliet-5'
    const target = { ...chatMessage(EXACT_CHAT, 'message-5', 'peer-stamp-5', 5_000),
      ownArchiveId: archiveId, ownArchiveBy: OWN_BARE }
    const resident = chatMessage(EXACT_CHAT, 'message-9', archiveId, 9_000)
    const store = chatStore.getState()
    store.addConversation({ id: EXACT_CHAT, name: 'Juliet', type: 'chat', unreadCount: 2 })
    if (result === 'verified row') expect(await messageCache.saveMessageWithResult('chat', target)).toBe(true)
    chatStore.setState({ messages: new Map([[EXACT_CHAT, [resident]]]) })

    const fault = vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementationOnce(() => {
      throw new DOMException('Account archive index unavailable', 'UnknownError')
    })
    store.applyRemoteDisplayed(EXACT_CHAT, archiveId)
    await store.resolvePendingRemoteDisplayedFromCache(EXACT_CHAT)
    fault.mockRestore()
    expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.readPointer).toBeUndefined()
    expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.pendingRemoteDisplayedStanzaId).toBe(archiveId)

    await store.resolvePendingRemoteDisplayedFromCache(EXACT_CHAT)
    const expected = result === 'verified row' ? target : resident
    expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.readPointer).toMatchObject({
      order: { timestamp: +expected.timestamp }, identity: { messageId: expected.id, archiveId },
    })
    if (result === 'verified row') {
      expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.readPointer?.identity).toMatchObject({ archiveBy: OWN_BARE })
    }
    expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  })

  // FLM-1236: generic aliases cannot reverse the order even after the verified node row leaves the window.
  it.each(['resident node', 'cached-only node'] as const)('publishes the true chat advance when aliases invert the order: %s', async (location) => {
    const nodeId = 'archive-juliet-5'
    const candidateId = 'archive-juliet-7'
    const olderAlias = { ...chatMessage(EXACT_CHAT, 'message-3', candidateId, 3_000),
      ownArchiveId: 'archive-juliet-3', ownArchiveBy: OWN_BARE }
    const node = { ...chatMessage(EXACT_CHAT, 'message-5', 'peer-stamp-5', 5_000),
      ownArchiveId: nodeId, ownArchiveBy: OWN_BARE }
    const candidate = { ...chatMessage(EXACT_CHAT, 'message-7', 'peer-stamp-7', 7_000),
      ownArchiveId: candidateId, ownArchiveBy: OWN_BARE }
    const laterAlias = { ...chatMessage(EXACT_CHAT, 'message-9', nodeId, 9_000),
      ...(location === 'resident node' && { ownArchiveId: 'archive-juliet-9', ownArchiveBy: OWN_BARE }) }
    expect(await messageCache.saveMessages('chat', [olderAlias, node, candidate, laterAlias])).toBe(true)
    const rows = (await messageCache.getMessages('chat', EXACT_CHAT))
      .filter(row => location === 'resident node' || row.id !== node.id)
    const store = chatStore.getState()
    store.addConversation({ id: EXACT_CHAT, name: 'Juliet', type: 'chat', unreadCount: 2 })
    chatStore.setState({ messages: new Map([[EXACT_CHAT, rows]]) })
    const client = makeClient()
    client.internal.mds.fetchAllDisplayedResult.mockResolvedValue({
      status: 'authoritative', markers: [{ conversationJid: EXACT_CHAT, stanzaId: nodeId }],
    })
    connectionStore.setState({ status: 'online', jid: OWN_JID } as never)
    const cleanup = setupMdsSideEffects(client as never)
    try {
      client._emit('sessionPhase', sessionPhase.fresh())
      await vi.waitFor(() => {
        const meta = chatStore.getState().conversationMeta.get(EXACT_CHAT)
        expect(meta?.readPointer).toMatchObject({ order: { timestamp: 5_000 }, identity: { archiveId: nodeId, archiveBy: OWN_BARE } })
        expect(meta?.pendingRemoteDisplayedStanzaId).toBeUndefined()
      })
      chatStore.setState(({ conversationMeta }) => ({ conversationMeta: new Map(conversationMeta).set(EXACT_CHAT, {
        ...conversationMeta.get(EXACT_CHAT)!, readPointer: makeReadPointer(candidate, 'chat'),
      }) }))
      await waitForPublishes(client.internal.mds.publishDisplayed, 1)
      expect(client.internal.mds.publishDisplayed).toHaveBeenCalledWith(EXACT_CHAT, candidateId, OWN_BARE)

      if (location === 'cached-only node') {
        const next = { ...chatMessage(EXACT_CHAT, 'message-8', undefined, 8_000),
          ownArchiveId: 'archive-juliet-8', ownArchiveBy: OWN_BARE }
        const mountedAlias = { ...laterAlias, stanzaId: candidateId }
        chatStore.setState(({ conversationMeta }) => ({
          messages: new Map([[EXACT_CHAT, [next, mountedAlias]]]),
          conversationMeta: new Map(conversationMeta).set(EXACT_CHAT, {
            ...conversationMeta.get(EXACT_CHAT)!, readPointer: makeReadPointer(next, 'chat'),
          }),
        }))
        await waitForPublishes(client.internal.mds.publishDisplayed, 2)
        expect(client.internal.mds.publishDisplayed).toHaveBeenLastCalledWith(EXACT_CHAT, next.ownArchiveId, OWN_BARE)
      }
    } finally {
      cleanup()
    }
  })

  // FLM-1236: a new node observation restores authority to a formerly superseded marker.
  it.each(['notification', 'seed'] as const)('orders an off-window marker redelivered after supersession: %s', async (delivery) => {
    const nodeId = 'archive-juliet-5'
    const older = { ...chatMessage(EXACT_CHAT, 'message-4', 'peer-stamp-4', 4_000),
      ownArchiveId: 'archive-juliet-4', ownArchiveBy: OWN_BARE }
    const node = { ...chatMessage(EXACT_CHAT, 'message-5', 'peer-stamp-5', 5_000),
      ownArchiveId: nodeId, ownArchiveBy: OWN_BARE }
    const candidate = { ...chatMessage(EXACT_CHAT, 'message-7', 'peer-stamp-7', 7_000),
      ownArchiveId: 'archive-juliet-7', ownArchiveBy: OWN_BARE }
    const alias = chatMessage(EXACT_CHAT, 'message-9', nodeId, 9_000)
    const store = chatStore.getState()
    store.addConversation({ id: EXACT_CHAT, name: 'Juliet', type: 'chat', unreadCount: 2 })
    chatStore.setState({ messages: new Map([[EXACT_CHAT, [older, candidate, alias]]]) })
    const client = makeClient()
    const snapshot = { status: 'authoritative' as const, markers: [{ conversationJid: EXACT_CHAT, stanzaId: nodeId }] }
    client.internal.mds.fetchAllDisplayedResult.mockResolvedValue(snapshot)
    connectionStore.setState({ status: 'online', jid: OWN_JID } as never)
    const cleanup = setupMdsSideEffects(client as never)
    const notify = (stanzaId: string) => {
      store.applyRemoteDisplayed(EXACT_CHAT, stanzaId)
      client._emit('read:displayed-synced', { conversationId: EXACT_CHAT, stanzaId })
    }
    let releaseRead!: () => void
    const hold = new Promise<void>(resolve => { releaseRead = resolve })
    const read = messageCache.readChatMessageByArchiveId
    vi.spyOn(messageCache, 'readChatMessageByArchiveId').mockImplementationOnce(async (...args) => {
      await hold
      return read(...args)
    })
    try {
      client._emit('sessionPhase', sessionPhase.fresh())
      await vi.waitFor(() => expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.pendingRemoteDisplayedStanzaId).toBe(nodeId))
      notify(older.ownArchiveId)
      expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.readPointer?.identity.messageId).toBe(older.id)
      expect(await messageCache.saveMessageWithResult('chat', node)).toBe(true)
      if (delivery === 'notification') notify(nodeId)
      else client._emit('sessionPhase', sessionPhase.fresh())
      releaseRead()
      await vi.waitFor(() => expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.readPointer).toMatchObject({
        order: { timestamp: 5_000 }, identity: { archiveId: nodeId, archiveBy: OWN_BARE },
      }))
      chatStore.setState(({ conversationMeta }) => ({ conversationMeta: new Map(conversationMeta).set(EXACT_CHAT, {
        ...conversationMeta.get(EXACT_CHAT)!, readPointer: makeReadPointer(candidate, 'chat'),
      }) }))
      await waitForPublishes(client.internal.mds.publishDisplayed, 1)
      expect(client.internal.mds.publishDisplayed).toHaveBeenCalledWith(EXACT_CHAT, candidate.ownArchiveId, OWN_BARE)
    } finally {
      releaseRead()
      cleanup()
    }
  })

  // FLM-1236: a legacy timestamp cannot order a different account archive occurrence.
  it.each(['at enqueue', 'at flush', 'confirmed miss', 'unrelated legacy hit'] as const)('checks a legacy candidate against a verified off-window node: %s', async (when) => {
    const nodeId = 'archive-juliet-5'
    const candidateId = 'archive-juliet-3'
    const node = { ...chatMessage(EXACT_CHAT, 'message-5', 'peer-stamp-5', 5_000),
      ownArchiveId: nodeId, ownArchiveBy: OWN_BARE }
    const older = { ...chatMessage(EXACT_CHAT, 'message-3', 'peer-stamp-3', 3_000),
      ownArchiveId: candidateId, ownArchiveBy: OWN_BARE }
    const alias = chatMessage(EXACT_CHAT, 'message-9', candidateId, 9_000)
    const publishes = when === 'confirmed miss' || when === 'unrelated legacy hit'
    const cached = when === 'unrelated legacy hit' ? [node, chatMessage(EXACT_CHAT, older.id, candidateId, 3_000)]
      : when === 'confirmed miss' ? [node] : [node, older]
    expect(await messageCache.saveMessages('chat', cached)).toBe(true)
    const store = chatStore.getState()
    store.addConversation({ id: EXACT_CHAT, name: 'Juliet', type: 'chat', unreadCount: 0 })
    chatStore.setState({ messages: new Map([[EXACT_CHAT, [alias]]]) })
    const client = makeClient()
    client.internal.mds.fetchAllDisplayedResult.mockResolvedValue({
      status: 'authoritative', markers: when === 'at flush' ? [] : [{ conversationJid: EXACT_CHAT, stanzaId: nodeId }],
    })
    connectionStore.setState({ status: 'online', jid: OWN_JID } as never)
    const cleanup = setupMdsSideEffects(client as never)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const resolve = vi.spyOn(chatReadTracker, 'resolvePublishPosition')
    const read = vi.spyOn(messageCache, 'readChatMessageByArchiveId')
    try {
      client._emit('sessionPhase', sessionPhase.fresh())
      if (when === 'at flush') {
        await vi.waitFor(() => expect(client.internal.mds.fetchAllDisplayedResult).toHaveBeenCalledOnce())
      } else {
        await vi.waitFor(() => expect(chatStore.getState().conversationMeta.get(EXACT_CHAT)?.readPointer?.identity.messageId).toBe(node.id))
      }
      chatStore.setState(({ conversationMeta }) => ({ conversationMeta: new Map(conversationMeta).set(EXACT_CHAT, {
        ...conversationMeta.get(EXACT_CHAT)!, readPointer: makeReadPointer(alias, 'chat'),
      }) }))
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledWith(EXACT_CHAT))
      await vi.advanceTimersByTimeAsync(0)
      if (when === 'at flush') {
        expect(read).not.toHaveBeenCalledWith(EXACT_CHAT, candidateId)
        store.applyRemoteDisplayed(EXACT_CHAT, nodeId)
        client._emit('read:displayed-synced', { conversationId: EXACT_CHAT, stanzaId: nodeId })
        await store.resolvePendingRemoteDisplayedFromCache(EXACT_CHAT)
      } else {
        await vi.waitFor(() => expect(read).toHaveBeenCalledWith(EXACT_CHAT, candidateId))
        await read.mock.results[read.mock.calls.findIndex(([, id]) => id === candidateId)].value
      }
      await vi.advanceTimersByTimeAsync(1_500)
      if (when === 'at flush') {
        await vi.waitFor(() => expect(read).toHaveBeenCalledWith(EXACT_CHAT, candidateId))
        await read.mock.results[read.mock.calls.findIndex(([, id]) => id === candidateId)].value
      }
      if (publishes) {
        await vi.waitFor(() => expect(client.internal.mds.publishDisplayed).toHaveBeenCalledWith(EXACT_CHAT, candidateId, OWN_BARE))
      } else {
        expect(client.internal.mds.publishDisplayed).not.toHaveBeenCalled()
      }
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  // FLM-1236: drained positions belong to the account and session that queued them.
  it.each([
    { stage: 'cache read', account: 'different account' },
    { stage: 'cache read', account: 'same account' },
    { stage: 'publish IQ', account: 'different account' },
    { stage: 'publish IQ', account: 'same account' },
  ] as const)('drops the remaining drained positions after reconnect during a $stage ($account)', async ({ stage, account }) => {
    const nodeId = 'archive-juliet-5'
    const node = { ...chatMessage(EXACT_CHAT, 'message-5', 'peer-stamp-5', 5_000),
      ownArchiveId: nodeId, ownArchiveBy: OWN_BARE }
    const first = chatMessage(EXACT_CHAT, 'message-7', 'archive-juliet-7', 7_000)
    const second = chatMessage(FALLBACK_CHAT, 'message-8', 'archive-benvolio-8', 8_000)
    const nextOwner = account === 'same account' ? OWN_BARE : 'mercutio@montague.example'
    const nextChat = 'tybalt@capulet.example'
    const next = chatMessage(nextChat, 'message-11', 'archive-tybalt-11', 11_000)
    expect(await messageCache.saveMessageWithResult('chat', node)).toBe(true)
    const store = chatStore.getState()
    store.addConversation({ id: EXACT_CHAT, name: 'Juliet', type: 'chat', unreadCount: 0 })
    store.addConversation({ id: FALLBACK_CHAT, name: 'Benvolio', type: 'chat', unreadCount: 0 })
    const client = makeClient()
    connectionStore.setState({ status: 'online', jid: OWN_JID } as never)
    const cleanup = setupMdsSideEffects(client as never)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const read = messageCache.readChatMessageByArchiveId
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    let flushing = false
    const cache = vi.spyOn(messageCache, 'readChatMessageByArchiveId').mockImplementation(async (jid, id) => {
      const answer = await read(jid, id)
      if (flushing && stage === 'cache read' && id === first.stanzaId) await hold
      return answer
    })
    if (stage === 'publish IQ') client.internal.mds.publishDisplayed.mockImplementationOnce(() => hold)
    const resolve = vi.spyOn(chatReadTracker, 'resolvePublishPosition')
    const advance = async (jid: string, message: Message) => {
      chatStore.setState(({ conversationMeta }) => ({ conversationMeta: new Map(conversationMeta).set(jid, {
        ...conversationMeta.get(jid)!, readPointer: makeReadPointer(message, 'chat'),
      }) }))
      // A saved pointer without a resident row checks the journal asynchronously.
      // Establish enqueue order before advancing the debounce clock.
      await vi.advanceTimersByTimeAsync(0)
      await Promise.all(resolve.mock.results.map(result => result.value))
    }
    try {
      client._emit('sessionPhase', sessionPhase.fresh())
      await vi.advanceTimersByTimeAsync(0)
      await advance(EXACT_CHAT, first)
      await advance(FALLBACK_CHAT, second)
      await vi.advanceTimersByTimeAsync(0)
      if (stage === 'cache read') {
        store.applyRemoteDisplayed(EXACT_CHAT, nodeId)
        client._emit('read:displayed-synced', { conversationId: EXACT_CHAT, stanzaId: nodeId })
        await store.resolvePendingRemoteDisplayedFromCache(EXACT_CHAT)
      }
      cache.mockClear()
      flushing = true
      await vi.advanceTimersByTimeAsync(1_500)
      if (stage === 'cache read') expect(cache).toHaveBeenCalledWith(EXACT_CHAT, first.stanzaId)
      const alreadySent = stage === 'publish IQ' ? [[EXACT_CHAT, first.stanzaId, OWN_BARE]] : []
      expect(client.internal.mds.publishDisplayed.mock.calls).toEqual(alreadySent)

      connectionStore.setState({ status: 'offline' } as never)
      setStorageScopeJid(nextOwner)
      store.reset()
      connectionStore.setState({ status: 'online', jid: account === 'same account' ? OWN_JID : `${nextOwner}/desktop` } as never)
      client._emit('sessionPhase', sessionPhase.fresh())
      await vi.advanceTimersByTimeAsync(0)
      store.addConversation({ id: nextChat, name: 'Tybalt', type: 'chat', unreadCount: 0 })
      await advance(nextChat, next)
      await vi.advanceTimersByTimeAsync(1_500)
      const expected = [...alreadySent, [nextChat, next.stanzaId, nextOwner]]
      expect(client.internal.mds.publishDisplayed.mock.calls).toEqual(expected)

      release()
      if (stage === 'cache read') await cache.mock.results[cache.mock.calls.findIndex(([, id]) => id === first.stanzaId)].value
      await vi.advanceTimersByTimeAsync(0)
      expect(client.internal.mds.publishDisplayed.mock.calls).toEqual(expected)
    } finally {
      release()
      resolve.mockRestore()
      cleanup()
      vi.useRealTimers()
    }
  })

  it('publishes exact chat, conservative chat fallback, and exact room positions from the real cache', async () => {
    await messageCache.saveMessages('chat', [
      chatMessage(EXACT_CHAT, 'exact-7', 'exact-stanza-7', 7_000),
      chatMessage(FALLBACK_CHAT, 'fallback-3', 'fallback-stanza-3', 3_000),
      chatMessage(FALLBACK_CHAT, 'own-4', undefined, 4_000, true),
      // Newer unread cache data must not move the published marker ahead.
      chatMessage(FALLBACK_CHAT, 'unread-5', 'unread-stanza-5', 5_000),
    ])

    const alice = `${ROOM}/alice`
    const bob = `${ROOM}/bob`
    await messageCache.saveMessages('room', [
      roomMessage('shared-id', 'alice-stanza', alice),
      roomMessage('shared-id', 'bob-stanza', bob),
    ])

    chatStore.getState().addConversation({
      id: EXACT_CHAT,
      name: EXACT_CHAT,
      type: 'chat',
      unreadCount: 0,
    })
    chatStore.getState().addConversation({
      id: FALLBACK_CHAT,
      name: FALLBACK_CHAT,
      type: 'chat',
      unreadCount: 0,
    })
    const room: Room = {
      jid: ROOM,
      name: 'tech',
      nickname: 'romeo',
      joined: true,
      isBookmarked: false,
      occupants: new Map(),
      unreadCount: 0,
      mentionsCount: 0,
      typingUsers: new Set(),
    }
    roomStore.getState().addRoom(room)

    // These are genuinely backgrounded store shapes: no resident arrays and no
    // lastMessage previews can satisfy the resolver before it reaches IndexedDB.
    expect(chatStore.getState().messages.has(EXACT_CHAT)).toBe(false)
    expect(chatStore.getState().messages.has(FALLBACK_CHAT)).toBe(false)
    expect(roomStore.getState().messages.get(ROOM)).toEqual([])

    const client = makeClient()
    connectionStore.setState({ status: 'online', jid: OWN_JID } as never)
    const cleanup = setupMdsSideEffects(client as never)
    client._emit('sessionPhase', sessionPhase.fresh())
    await vi.waitFor(() => {
      expect(client.internal.mds.fetchAllDisplayedResult).toHaveBeenCalledTimes(1)
    })

    chatStore.setState((state) => {
      const conversationMeta = new Map(state.conversationMeta)
      conversationMeta.set(EXACT_CHAT, {
        ...conversationMeta.get(EXACT_CHAT)!,
        readPointer: { order: { role: 'exact', timestamp: new Date(7_000).getTime(), tiebreak: { kind: 'chat', id: 'exact-7' } }, identity: { state: 'local', messageId: 'exact-7' } },
      })
      conversationMeta.set(FALLBACK_CHAT, {
        ...conversationMeta.get(FALLBACK_CHAT)!,
        readPointer: { order: { role: 'exact', timestamp: new Date(4_000).getTime(), tiebreak: { kind: 'chat', id: 'own-4' } }, identity: { state: 'local', messageId: 'own-4' } },
      })
      return { conversationMeta }
    })
    roomStore.setState((state) => {
      const roomMeta = new Map(state.roomMeta)
      roomMeta.set(ROOM, {
        ...roomMeta.get(ROOM)!,
        readPointer: { order: { role: 'exact', timestamp: new Date(8_000).getTime(), tiebreak: { kind: 'room', from: alice, id: 'shared-id' } }, identity: { state: 'local', messageId: 'shared-id' } },
      })
      return { roomMeta }
    })

    await waitForPublishes(client.internal.mds.publishDisplayed, 3)

    const calls = client.internal.mds.publishDisplayed.mock.calls
    expect(calls).toContainEqual([EXACT_CHAT, 'exact-stanza-7', OWN_BARE])
    expect(calls).toContainEqual([FALLBACK_CHAT, 'fallback-stanza-3', OWN_BARE])
    expect(calls).not.toContainEqual([FALLBACK_CHAT, 'unread-stanza-5', OWN_BARE])
    expect(calls).toContainEqual([ROOM, 'alice-stanza', ROOM])
    expect(calls).not.toContainEqual([ROOM, 'bob-stanza', ROOM])

    if (process.env.MDS_EVIDENCE === '1') {
      console.info('MDS_EVIDENCE', JSON.stringify({
        cache: 'real messageCache over fake IndexedDB',
        residentArrays: {
          exactChat: false,
          fallbackChat: false,
          roomMessageCount: 0,
        },
        published: calls,
        suppressed: [
          [FALLBACK_CHAT, 'unread-stanza-5', OWN_BARE],
          [ROOM, 'bob-stanza', ROOM],
        ],
      }, null, 2))
    }

    cleanup()
  })
})
