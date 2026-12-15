import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../core/types'
import * as cache from '../utils/messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { chatStore, registerChatReadContextLoader } from './chatStore'
import { subscribeDiagnostics, type ChatOpenStageDiagnostic } from '../diagnostics/channel'
import { _resetForTesting as resetThrottledStorage } from './shared/throttledStorage'

const { _resetDBForTesting, saveMessages } = cache

const peer = 'carol@example.org'
const account = 'me@example.org'
const time = Date.parse('2026-01-20T10:00:00Z')

function row(id: string, seconds: number, body: string, isOutgoing = false): Message {
  return {
    type: 'chat', id, stanzaId: `archive-${id}`, originId: undefined, conversationId: peer,
    from: isOutgoing ? account : peer, body, timestamp: new Date(time + 1000 * seconds), isOutgoing,
  }
}

function signal() {
  let send!: () => void
  const received = new Promise<void>(resolve => { send = resolve })
  return { send, received }
}

describe('opening at a synced read position (FLM-1479 review)', () => {
  beforeEach(() => {
    _resetStorageScopeForTesting()
    globalThis.indexedDB = new IDBFactory()
    _resetDBForTesting()
    chatStore.getState().reset()
    chatStore.getState().addConversation({ id: peer, name: 'Carol', type: 'chat', unreadCount: 0 })
  })

  afterEach(() => {
    resetThrottledStorage()
    _resetDBForTesting()
  })

  it('reports the archive wait separately from cache hydration and view release for Dev chat timing', async () => {
    // Dev chat timing decision: the diagnostic must tell a slow archive reply from a slow local read.
    const latest = row('entrance', 44, 'The side entrance is open.')
    await saveMessages('chat', [latest])
    chatStore.getState().applyRemoteDisplayed(peer, 'archive-departure')
    const started = signal()
    const reply = signal()
    const events: ChatOpenStageDiagnostic[] = []
    const unsubscribe = subscribeDiagnostics(event => {
      if (event.kind === 'chat-open-stage') events.push(event)
    }, { kinds: ['chat-open-stage'] })
    const unregister = registerChatReadContextLoader(() => true, async () => {
      started.send()
      await reply.received
    })
    const opening = chatStore.getState().activateConversation(peer)
    try {
      await Promise.race([started.received, opening])
      expect(events.map(event => event.stage)).toEqual([
        'start', 'cache-start', 'cache-end', 'context-start', 'archive-start',
      ])
      reply.send()
      await opening
      expect(events.slice(5).map(event => event.stage)).toEqual(['archive-end', 'context-end', 'activate'])
      expect(new Set(events.map(event => event.activation)).size).toBe(1)
    } finally {
      reply.send()
      unregister()
      unsubscribe()
      await opening
    }
  })

  it('lands after the farther marker when an older position is published during its archive lookup', async () => {
    const earlier = row('pickup', 1, 'I can pick you up at six.')
    const anchor = row('departure', 12, 'I’m leaving now.')
    const unread = row('arrival', 13, 'I’m outside the station.')
    const latest = row('entrance', 44, 'The side entrance is open.')
    await saveMessages('chat', [earlier, latest])
    chatStore.getState().applyRemoteDisplayed(peer, anchor.stanzaId!)

    const started = signal()
    const archiveReply = signal()
    const unregister = registerChatReadContextLoader(() => true, async (id, marker, isCurrent) => {
      if (marker !== anchor.stanzaId) return
      started.send()
      await archiveReply.received
      if (isCurrent()) await chatStore.getState().saveDateLookupPage(id, [anchor, unread], false)
    })
    try {
      const opening = chatStore.getState().activateConversation(peer)
      await Promise.race([started.received, opening])
      chatStore.getState().applyRemoteDisplayed(peer, earlier.stanzaId!)
      archiveReply.send()
      await opening
      const state = chatStore.getState()
      expect(state.conversationMeta.get(peer)?.readPointer?.identity.messageId).toBe('departure')
      expect(state.firstNewMessageMarkers.get(peer)?.id).toBe('arrival')
    } finally {
      unregister()
    }
  })

  it.each(['missing', 'cached legacy row'] as const)('opens at a marker resolved during the first history read (%s)', async (scenario) => {
    setStorageScopeJid(account)
    const anchor = row('departure', 12, 'I’m leaving now.')
    const unread = row('arrival', 13, 'I’m outside the station.')
    const latest = row('entrance', 44, 'The side entrance is open.')
    await saveMessages('chat', [latest])
    chatStore.getState().applyRemoteDisplayed(peer, anchor.stanzaId!)

    const started = signal()
    const cacheReply = signal()
    const readMessages = cache.getMessages
    const heldRead = vi.spyOn(cache, 'getMessages').mockImplementationOnce(async (...[kind, id, options]) => {
      started.send()
      await cacheReply.received
      return readMessages(kind, id, options)
    })
    const load = vi.fn(async (id: string, marker: string, isCurrent: () => boolean) => {
      if (marker === anchor.stanzaId && isCurrent()) {
        await chatStore.getState().saveDateLookupPage(id, [anchor, unread], false)
      }
    })
    const unregister = registerChatReadContextLoader(() => true, load)
    try {
      const opening = chatStore.getState().activateConversation(peer)
      await Promise.race([started.received, opening])
      if (scenario === 'cached legacy row') {
        const store = chatStore.getState()
        await store.resolvePendingRemoteDisplayedFromCache(peer)
        await saveMessages('chat', [anchor, unread])
        await store.resolvePendingRemoteDisplayedFromCache(peer)
        const identity = chatStore.getState().conversationMeta.get(peer)?.readPointer?.identity
        expect(identity).toMatchObject({ state: 'addressable', archiveId: anchor.stanzaId })
        expect(identity).not.toHaveProperty('archiveBy')
      } else {
        await chatStore.getState().placeRemoteDisplayedRow(peer, anchor.stanzaId!, anchor)
      }
      cacheReply.send()
      await opening
      expect(chatStore.getState().firstNewMessageMarkers.get(peer)?.id).toBe('arrival')
      expect(load).toHaveBeenCalledTimes(scenario === 'cached legacy row' ? 0 : 1)
    } finally {
      cacheReply.send()
      heldRead.mockRestore()
      unregister()
    }
  })

  it.each(['exact row cached', 'only a colliding alias cached'] as const)('opens at the account marker when %s', async (scenario) => {
    setStorageScopeJid(account)
    const marker = 'archive-departure'
    const anchor = { ...row('departure', 12, 'I’m leaving now.'), stanzaId: 'live-departure', ownArchiveId: marker, ownArchiveBy: account }
    const unread = row('arrival', 13, 'I’m outside the station.')
    const latest = { ...row('entrance', 44, 'The side entrance is open.'), stanzaId: marker, ownArchiveId: 'archive-entrance', ownArchiveBy: account }
    const exactCached = scenario === 'exact row cached'
    await saveMessages('chat', exactCached ? [anchor, unread] : [latest])
    chatStore.getState().applyRemoteDisplayed(peer, marker)

    const started = signal()
    const cacheReply = signal()
    const readMessages = cache.getMessages
    const heldRead = vi.spyOn(cache, 'getMessages').mockImplementationOnce(async (...[kind, id, options]) => {
      started.send()
      await cacheReply.received
      return readMessages(kind, id, options)
    })
    const load = vi.fn(async (id: string, requested: string, isCurrent: () => boolean) => {
      if (requested === marker && isCurrent()) {
        await chatStore.getState().saveDateLookupPage(id, [anchor, unread], false)
      }
    })
    const unregister = registerChatReadContextLoader(() => true, load)
    try {
      const opening = chatStore.getState().activateConversation(peer)
      await Promise.race([started.received, opening])
      await chatStore.getState().placeRemoteDisplayedRow(peer, marker, anchor)
      cacheReply.send()
      await opening
      expect(chatStore.getState().firstNewMessageMarkers.get(peer)?.id).toBe('arrival')
      if (exactCached) expect(load).not.toHaveBeenCalled()
    } finally {
      cacheReply.send()
      heldRead.mockRestore()
      unregister()
    }
  })

  it('lands after the farther marker when its archive reply arrives during a legacy alias probe', async () => {
    setStorageScopeJid(account)
    const earlier = row('pickup', 1, 'I can pick you up at six.')
    const anchor = { ...row('departure', 12, 'I’m leaving now.'), ownArchiveId: 'archive-departure', ownArchiveBy: account }
    const unread = row('arrival', 13, 'I’m outside the station.')
    const latest = row('entrance', 44, 'The side entrance is open.')
    await saveMessages('chat', [earlier, latest])
    chatStore.getState().applyRemoteDisplayed(peer, anchor.ownArchiveId)

    const archiveStarted = signal()
    const archiveReply = signal()
    const archiveFinished = signal()
    const cacheStarted = signal()
    const cacheReply = signal()
    const readMarker = cache.readChatMessageByArchiveId
    const heldRead = vi.spyOn(cache, 'readChatMessageByArchiveId').mockImplementation(async (id, marker) => {
      if (marker === earlier.stanzaId) {
        cacheStarted.send()
        await cacheReply.received
      }
      return readMarker(id, marker)
    })
    const unregister = registerChatReadContextLoader(() => true, async (id, marker, isCurrent) => {
      if (marker !== anchor.ownArchiveId) return
      archiveStarted.send()
      try {
        await archiveReply.received
        if (isCurrent()) await chatStore.getState().saveDateLookupPage(id, [anchor, unread], false)
      } finally {
        archiveFinished.send()
      }
    })
    try {
      const opening = chatStore.getState().activateConversation(peer)
      await Promise.race([archiveStarted.received, opening])
      chatStore.getState().applyRemoteDisplayed(peer, earlier.stanzaId!, [earlier])
      const probe = chatStore.getState().resolvePendingRemoteDisplayedFromCache(peer)
      await Promise.race([cacheStarted.received, opening])
      expect(chatStore.getState().conversationMeta.get(peer)?.displacedRemoteDisplayedStanzaId).toBe(anchor.ownArchiveId)
      archiveReply.send()
      await archiveFinished.received
      cacheReply.send()
      await probe
      await opening
      expect(chatStore.getState().firstNewMessageMarkers.get(peer)?.id).toBe('arrival')
    } finally {
      archiveReply.send()
      cacheReply.send()
      heldRead.mockRestore()
      unregister()
    }
  })

  it('lands on the synced anchor when a bounded archive walk leaves a gap before cached unread history', async () => {
    const anchor = row('departure', 12, 'I’m leaving now.')
    const outgoing = row('directions', 13, 'I’ll meet you at the side entrance.', true)
    const latest = row('entrance', 44, 'The side entrance is open.')
    await saveMessages('chat', [latest])
    chatStore.getState().applyRemoteDisplayed(peer, anchor.stanzaId!)

    const unregister = registerChatReadContextLoader(() => true, async (id, marker, isCurrent) => {
      // A capped, incomplete archive walk returns only outgoing rows after its anchor.
      if (marker === anchor.stanzaId && isCurrent()) {
        await chatStore.getState().saveDateLookupPage(id, [anchor, outgoing], false)
      }
    })
    try {
      await chatStore.getState().activateConversation(peer)
      const state = chatStore.getState()
      expect(state.conversationMeta.get(peer)?.readPointer?.identity.messageId).toBe('departure')
      expect(state.firstNewMessageMarkers.get(peer)).toBeUndefined()
      expect(state.openingReadAnchor).toMatchObject({ conversationId: peer, row: { id: 'departure' } })
      expect(state.targetMessageId).toBeNull()
      const next = 'alex@example.org'
      chatStore.getState().addConversation({ id: next, name: 'Alex', type: 'chat', unreadCount: 0 })
      await chatStore.getState().activateConversation(next)
      expect(chatStore.getState().activeConversationId).toBe(next)
      expect(chatStore.getState().openingReadAnchor).toBeUndefined()
    } finally {
      unregister()
    }
  })
})
