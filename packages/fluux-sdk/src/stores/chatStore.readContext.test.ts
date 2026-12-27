import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../core/types'
import * as cache from '../utils/messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { chatStore, registerChatReadContextLoader } from './chatStore'
import { subscribeDiagnostics, type ChatOpenStageDiagnostic } from '../diagnostics/channel'
import { _resetForTesting as resetThrottledStorage } from './shared/throttledStorage'

import { connectionStore } from './connectionStore'
import { subscribeLocalReads } from './localReadEvents'
import { currentViewportGeneration, reportViewport } from './shared/viewportEvidence'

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
      expect(events.slice(5).map(event => event.stage)).toEqual(['archive-end', 'context-end', 'activate', 'archive-detail'])
      expect(events.at(-1)?.detail).toMatchObject({ phase: 'marker', result: 'pending' })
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
        // FLM-1708: even a locally resolved alias commits only with activation.
        expect(chatStore.getState().conversationMeta.get(peer)?.readPointer).toBeUndefined()
      } else {
        await chatStore.getState().placeRemoteDisplayedRow(peer, anchor.stanzaId!, anchor)
      }
      cacheReply.send()
      await opening
      expect(chatStore.getState().firstNewMessageMarkers.get(peer)?.id).toBe('arrival')
      expect(load).toHaveBeenCalledTimes(scenario === 'cached legacy row' ? 0 : 1)
      if (scenario === 'cached legacy row') {
        const identity = chatStore.getState().conversationMeta.get(peer)?.readPointer?.identity
        expect(identity).toMatchObject({ state: 'addressable', archiveId: anchor.stanzaId })
        expect(identity).not.toHaveProperty('archiveBy')
      }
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

  it.each([undefined, 'entrance'])('keeps the synced anchor across a gap with navigation target %s', async target => {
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
      await chatStore.getState().activateConversation(peer, target)
      const state = chatStore.getState()
      expect(state.conversationMeta.get(peer)?.readPointer?.identity.messageId).toBe('departure')
      expect(state.firstNewMessageMarkers.get(peer)).toBeUndefined()
      expect(state.openingReadAnchor).toMatchObject({ conversationId: peer, row: { id: 'departure' } })
      expect(state.targetMessageId).toBe(target ?? null)
      const next = 'alex@example.org'
      chatStore.getState().addConversation({ id: next, name: 'Alex', type: 'chat', unreadCount: 0 })
      await chatStore.getState().activateConversation(next)
      expect(chatStore.getState().activeConversationId).toBe(next)
      expect(chatStore.getState().openingReadAnchor).toBeUndefined()
      expect(chatStore.getState().targetMessageId).toBeNull()
    } finally {
      unregister()
    }
  })

  it.each(['switch', 'back', 'account'] as const)('leaves no staged read behind on %s while an archive reply is held (FLM-1708)', async (exit) => {
    setStorageScopeJid(account)
    const next = 'alex@example.org'
    const anchor = { ...row('departure', 12, 'I’m leaving now.'), ownArchiveBy: account, ownArchiveId: 'archive-departure' }
    const unread = row('arrival', 13, 'I’m outside the station.')
    const latest = row('entrance', 44, 'The side entrance is open.')
    await saveMessages('chat', [latest])
    chatStore.getState().addConversation({ id: next, name: 'Alex', type: 'chat', unreadCount: 0 })
    chatStore.getState().applyRemoteDisplayed(peer, anchor.ownArchiveId)
    const started = signal()
    const reply = signal()
    const drained = signal()
    const unregister = registerChatReadContextLoader(() => true, async (id, _marker, current) => {
      started.send()
      try {
        await reply.received
        await chatStore.getState().saveDateLookupPage(id, [anchor, unread], false, current)
      } finally { drained.send() }
    })
    const opening = chatStore.getState().activateConversation(peer, 'cancelled')
    try {
      await Promise.race([started.received, opening])
      expect(chatStore.getState().activationPending).toBe(true)
      chatStore.getState().markReadToNewest(peer)
      expect(chatStore.getState().conversationMeta.get(peer)?.readPointer).toBeUndefined()
      if (exit === 'switch') await chatStore.getState().activateConversation(next)
      else if (exit === 'back') await chatStore.getState().activateConversation(null)
      else {
        setStorageScopeJid('new-account@example.org')
        chatStore.getState().switchAccount('new-account@example.org')
        chatStore.getState().addConversation({ id: peer, name: 'Carol', type: 'chat', unreadCount: 0 })
      }
      await opening
      reply.send()
      await drained.received
      const state = chatStore.getState()
      expect(state.activeConversationId).toBe(exit === 'switch' ? next : null)
      expect(state.targetMessageId).toBeNull()
      expect(state.activationPending).toBe(false)
      expect(state.conversationMeta.get(peer)?.readPointer).toBeUndefined()
      expect(state.firstNewMessageMarkers.get(peer)).toBeUndefined()
      expect(await cache.readChatMessageByArchiveId(peer, anchor.ownArchiveId)).toBeUndefined()
      expect((await cache.getMessages('chat', peer)).map(row => row.id)).not.toContain(unread.id)
    } finally {
      reply.send()
      unregister()
      await opening
    }
  })

  it('counts a live arrival to the hidden previous chat without publishing a read (FLM-1708)', async () => {
    setStorageScopeJid(account)
    const next = 'alex@example.org'
    const store = chatStore.getState()
    store.addConversation({ id: next, name: 'Alex', type: 'chat', unreadCount: 0 })
    const selected = row('entrance', 44, 'The side entrance is open.')
    const arrival = row('pickup', 45, 'I can pick you up at six.')
    const { windowVisible } = connectionStore.getState()
    connectionStore.setState({ windowVisible: true })
    store.addMessage(selected)
    store.setActiveConversation(peer)
    store.markReadToNewest(peer)
    const key = { kind: 'chat' as const, entityId: peer, accountScope: account }
    reportViewport(key, currentViewportGeneration(key), 'at-edge')
    store.applyRemoteDisplayed(next, 'archive-directions')
    const started = signal()
    const reply = signal()
    const unregister = registerChatReadContextLoader(() => true, async () => { started.send(); await reply.received })
    const published: string[] = []
    const unsubscribe = subscribeLocalReads(event => published.push(event.pointer.identity.messageId), 'chat')
    const opening = store.activateConversation(next)
    try {
      await Promise.race([started.received, opening])
      expect(chatStore.getState().activationPending).toBe(true)
      store.addMessage(arrival)
      expect(chatStore.getState().conversationMeta.get(peer)?.readPointer?.identity.messageId).toBe(selected.id)
      expect(chatStore.getState().conversationMeta.get(peer)?.unreadCount).toBe(1)
      expect(published).toEqual([])
    } finally {
      reply.send(); unregister(); unsubscribe(); await opening
      connectionStore.setState({ windowVisible })
    }
  })

  it('releases the recount lock after newer verified evidence lands without losing the held marker (FLM-1708)', async () => {
    setStorageScopeJid(account)
    const newRow = { ...row('entrance', 44, 'The side entrance is open.'), ownArchiveBy: account, ownArchiveId: 'archive-entrance' }
    await saveMessages('chat', [newRow])
    const held = 'archive-platform'
    const store = chatStore.getState()
    store.applyRemoteDisplayed(peer, held)
    const started = signal()
    const reply = signal()
    const unregister = registerChatReadContextLoader(() => true, async () => { started.send(); await reply.received })
    const opening = store.activateConversation(peer)
    try {
      await Promise.race([started.received, opening])
      store.applyRemoteDisplayed(peer, newRow.ownArchiveId)
      await store.placeRemoteDisplayedRow(peer, newRow.ownArchiveId, newRow)
      expect(chatStore.getState().conversationMeta.get(peer)?.pendingRemoteDisplayedStanzaId).toBe(held)
      reply.send()
      await opening
      expect(chatStore.getState().conversationMeta.get(peer)?.readPointer?.identity.messageId).toBe(newRow.id)
      expect(chatStore.getState().conversationMeta.get(peer)?.pendingRemoteDisplayedStanzaId).toBe(held)
      const unlock: string[] = []
      const unsubscribe = subscribeDiagnostics(event => {
        if (event.kind === 'unread-recount' && event.entityId === peer) unlock.push(event.verdict.status === 'deferred' ? event.verdict.reason : event.verdict.status)
      }, { kinds: ['unread-recount'] })
      try { await store.recomputeUnreadForConversation(peer, { allowActive: true }) } finally { unsubscribe() }
      expect(unlock).not.toContain('pending-remote-displayed')
      expect(unlock.length).toBeGreaterThan(0)
    } finally { reply.send(); unregister(); await opening }
  })

  it('keeps a newer unresolved marker and its displaced marker when an older position resolves (FLM-1708)', async () => {
    setStorageScopeJid(account)
    const departure = { ...row('departure', 12, 'I’m leaving now.'), ownArchiveBy: account, ownArchiveId: 'archive-departure' }
    const older = { ...row('pickup', 1, 'I can pick you up at six.'), ownArchiveBy: account, ownArchiveId: 'archive-pickup' }
    const unread = row('arrival', 13, 'I’m outside the station.')
    await saveMessages('chat', [older, row('entrance', 44, 'The side entrance is open.')])
    const store = chatStore.getState()
    store.applyRemoteDisplayed(peer, 'archive-previous-stop')
    store.applyRemoteDisplayed(peer, departure.ownArchiveId, [{
      ...row('legacy-alias', 4, 'Here are the directions.'), stanzaId: departure.ownArchiveId,
    }])
    const started = signal()
    const reply = signal()
    const unregister = registerChatReadContextLoader(() => true, async (id, marker, current) => {
      if (marker !== departure.ownArchiveId) return
      started.send()
      await reply.received
      await store.saveDateLookupPage(id, [departure, unread], false, current)
    })
    const opening = store.activateConversation(peer)
    try {
      await Promise.race([started.received, opening])
      expect(chatStore.getState().conversationMeta.get(peer)?.displacedRemoteDisplayedStanzaId).toBe('archive-previous-stop')
      await store.placeRemoteDisplayedRow(peer, older.ownArchiveId, older)
      expect(chatStore.getState().conversationMeta.get(peer)?.pendingRemoteDisplayedStanzaId).toBe(departure.ownArchiveId)
      reply.send()
      await opening
      expect(chatStore.getState().conversationMeta.get(peer)?.readPointer?.identity.messageId).toBe(departure.id)
      expect(chatStore.getState().firstNewMessageMarkers.get(peer)?.id).toBe(unread.id)
    } finally { reply.send(); unregister(); await opening }
  })

  it('keeps an unusable marker from releasing read state before activation (FLM-1708)', async () => {
    const latest = row('entrance', 44, 'The side entrance is open.')
    await saveMessages('chat', [latest])
    const checked = signal()
    const reply = signal()
    const marker = 'archive-no-longer-held'
    chatStore.getState().applyRemoteDisplayed(peer, marker)
    const unregister = registerChatReadContextLoader(() => true, async (id, requested) => {
      chatStore.getState().discardPurgedRemoteDisplayed(id, requested)
      checked.send()
      await reply.received
    })
    const opening = chatStore.getState().activateConversation(peer)
    try {
      await checked.received
      expect(chatStore.getState().conversationMeta.get(peer)?.pendingRemoteDisplayedStanzaId).toBe(marker)
      expect(chatStore.getState().activeConversationId).toBeNull()
      reply.send()
      await opening
      expect(chatStore.getState().conversationMeta.get(peer)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
      expect(chatStore.getState().activeConversationId).toBe(peer)
    } finally { reply.send(); unregister(); await opening }
  })

  it('uses the remaining opening deadline for a replacement marker (FLM-1708)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const latest = row('entrance', 44, 'The side entrance is open.')
    await saveMessages('chat', [latest])
    const older = 'archive-departure'
    const newer = 'archive-platform'
    const started = signal()
    const replacement = signal()
    const reply = signal()
    const attempts: string[] = []
    const unregister = registerChatReadContextLoader(() => true, async (_id, marker) => {
      attempts.push(marker)
      if (marker === older) started.send()
      else replacement.send()
      await reply.received
    })
    chatStore.getState().applyRemoteDisplayed(peer, older)
    const target = { id: 'entrance', ownArchiveBy: account, ownArchiveId: 'target-archive' }
    const opening = chatStore.getState().activateConversation(peer, 'original')
    try {
      await started.received
      await vi.advanceTimersByTimeAsync(4000)
      chatStore.getState().applyRemoteDisplayed(peer, newer)
      await replacement.received
      // A newer explicit jump and a route echo reuse the original deadline.
      await chatStore.getState().activateConversation(peer, target)
      await chatStore.getState().activateConversation(peer)
      expect(attempts).toEqual([older, newer])
      await vi.advanceTimersByTimeAsync(999)
      expect(chatStore.getState().activeConversationId).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      await opening
      expect(chatStore.getState().activeConversationId).toBe(peer)
      expect(chatStore.getState().targetMessageId).toEqual(target)
      expect(chatStore.getState().activationPending).toBe(false)
      expect(chatStore.getState().conversationMeta.get(peer)).toMatchObject({ pendingRemoteDisplayedStanzaId: newer })
      expect(chatStore.getState().conversationMeta.get(peer)?.readPointer).toBeUndefined()
    } finally {
      reply.send()
      unregister()
      vi.useRealTimers()
    }
  })

})
