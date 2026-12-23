import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { captureReconnectArchiveConfirmation, chatStore, _resetChatArchiveSavesForTesting } from './chatStore'
import type { Message, Conversation, ConversationMetadata } from '../core/types'
import { getLocalPart } from '../core/jid'
import { _resetStorageScopeForTesting, setStorageScopeJid, getStorageScopeJid } from '../utils/storageScope'
import { setResidentWindowSize } from './shared/residentWindow'
import { getMAMQueryState } from './shared/mamState'
import { selectCatchUpQuery } from '../utils/mamCatchUpUtils'
import { _clearAllTransientForTesting, transientCounts } from './shared/transientUnread'
import {
  reportViewport,
  currentViewportGeneration,
  _clearAllViewportEvidenceForTesting,
  type EvidenceKey,
} from './shared/viewportEvidence'
import { _resetForTesting, flushKey, flush as flushThrottledStorage } from './shared/throttledStorage'

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key]
    }),
    clear: vi.fn(() => {
      store = {}
    }),
    get _store() {
      return store
    },
  }
})()

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
})

// Mock messageCache to verify IndexedDB operations
vi.mock('../utils/messageCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageCache')>()
  const getMessages = vi.fn().mockResolvedValue([])
  return {
    ...actual,
    deleteConversationMessages: vi.fn().mockResolvedValue(undefined),
    saveMessage: vi.fn().mockResolvedValue(undefined),
    saveMessageWithResult: vi.fn().mockResolvedValue(true),
    saveMessages: vi.fn().mockResolvedValue(true),
    getMessages,
    // The typed read serves what getMessages is mocked to return, as a readable cache.
    readMessages: vi.fn((...args: Parameters<typeof actual.readMessages>) =>
      getMessages(...args).then((value: Message[]) => ({ status: 'ok' as const, value }))),
    getMessagesAround: vi.fn().mockResolvedValue([]),
    updateMessage: vi.fn().mockResolvedValue(undefined),
    updateMessageWithResult: vi.fn().mockResolvedValue('updated'),
    updateMessageReactions: vi.fn().mockResolvedValue(true),
  }
})

// Import the mocked module for assertions
import * as messageCache from '../utils/messageCache'
import * as searchIndex from '../utils/searchIndex'
import { exactPosition } from './shared/readState'

/**
 * The durable half of a retraction resolves the identity ladder before it writes,
 * so its cache calls land a few microtasks after the synchronous store update.
 */
async function flushRetractionStorage(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

// Helper to create test conversations
function createConversation(id: string, name?: string): Conversation {
  return {
    id,
    name: name || getLocalPart(id),
    type: 'chat',
    unreadCount: 0,
  }
}

// Helper to create test messages
function createMessage(conversationId: string, body: string, isOutgoing = false): Message {
  return {
    type: 'chat',
    id: `msg-${Date.now()}-${Math.random()}`,
    stanzaId: undefined, originId: undefined,
    conversationId,
    from: isOutgoing ? 'me@example.com' : conversationId,
    body,
    timestamp: new Date(),
    isOutgoing,
  }
}

describe('chatStore', () => {
  beforeEach(() => {
    _resetStorageScopeForTesting()
    // Reset store state before each test
    localStorageMock.clear()
    chatStore.setState({
      // Reset separated maps
      conversationEntities: new Map(),
      conversationMeta: new Map(),
      // Reset combined map
      conversations: new Map(),
      messages: new Map(),
      activeConversationId: null,
      archivedConversations: new Set(),
      mamQueryStates: new Map(),
      conversationGaps: new Map(),
      conversationCoverage: new Map(),
      pendingRetractions: new Map(),
      // Reset other ephemeral state
      typingStates: new Map(),
      drafts: new Map(),
      windowAtLiveEdge: new Map(),
    })
    // The setState above went through the persist adapter and opened a
    // throttle window. Drop it, so each test starts with a closed window and
    // its first mutation takes the leading edge.
    _resetForTesting()
    vi.clearAllMocks()
    // clearAllMocks does NOT reset implementations: a test that mocks a
    // rejecting/false-resolving saveMessages would leak it into every later
    // test. Re-assert the factory default here so ordering can't matter.
    vi.mocked(messageCache.saveMessages).mockResolvedValue(true)
    // A failed save poisons the per-conversation chain by design — drop it between tests.
    _resetChatArchiveSavesForTesting()
    // The transient overlay is a module-level Map outside any store — guard
    // against it leaking noted entries across `it()` blocks (roomStore's twin
    // suite hit exactly this with fixed message ids reused across tests).
    _clearAllTransientForTesting()
    // Viewport evidence is ALSO a module-level Map outside any store —
    // same leakage risk across `it()` blocks reusing the same conversation id.
    _clearAllViewportEvidenceForTesting()
  })

  /**
   * Simulate the view reporting "genuinely at the live edge" for the
   * CURRENT activation generation — mirrors what `ChatView`'s `reportLiveEdge`
   * callback does in the real app after `setActiveConversation` runs. Tests
   * that predate viewport evidence assumed `isActive && windowVisible` alone meant
   * "seen"; they now need this explicit report to keep that behavior, exactly
   * as a real conversation genuinely parked at the bottom would produce it.
   */
  function reportAtLiveEdge(conversationId: string): void {
    const key: EvidenceKey = { kind: 'chat', entityId: conversationId, accountScope: getStorageScopeJid() ?? '' }
    reportViewport(key, currentViewportGeneration(key), 'at-edge')
  }

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('message eviction on deactivation (memory windowing)', () => {
    it('evicts the previous conversation messages when switching away, keeping meta', () => {
      const A = 'a@example.com'
      const B = 'b@example.com'
      chatStore.getState().addConversation(createConversation(A))
      chatStore.getState().addConversation(createConversation(B))
      chatStore.setState({ activeConversationId: A })
      chatStore.getState().addMessage(createMessage(A, 'hello'))
      chatStore.getState().addMessage(createMessage(A, 'world'))
      expect(chatStore.getState().messages.get(A)?.length).toBe(2)
      const lastMessageBefore = chatStore.getState().conversations.get(A)?.lastMessage

      chatStore.getState().setActiveConversation(B)

      // A's messages are evicted from RAM...
      expect(chatStore.getState().messages.get(A) ?? []).toEqual([])
      // ...but its identity / sidebar preview are preserved.
      expect(chatStore.getState().conversations.get(A)).toBeDefined()
      expect(chatStore.getState().conversations.get(A)?.lastMessage).toEqual(lastMessageBefore)
      expect(chatStore.getState().activeConversationId).toBe(B)
    })

    it('keeps the newly-activated conversation messages resident', () => {
      const A = 'a@example.com'
      chatStore.getState().addConversation(createConversation(A))
      chatStore.setState({ activeConversationId: A })
      chatStore.getState().addMessage(createMessage(A, 'hi'))
      chatStore.setState({ activeConversationId: null })

      chatStore.getState().setActiveConversation(A)

      expect(chatStore.getState().messages.get(A)?.length).toBe(1)
      expect(chatStore.getState().activeConversationId).toBe(A)
    })
  })

  describe('initial state', () => {
    it('should have empty conversations and messages', () => {
      const state = chatStore.getState()
      expect(state.conversations.size).toBe(0)
      expect(state.messages.size).toBe(0)
      expect(state.activeConversationId).toBeNull()
    })

    it('should return null for activeConversation when none selected', () => {
      const state = chatStore.getState()
      expect(state.activeConversation()).toBeNull()
    })

    it('should return empty array for activeMessages when none selected', () => {
      const state = chatStore.getState()
      expect(state.activeMessages()).toEqual([])
    })
  })

  describe('recomputeUnreadForConversation (phantom-badge cleanup)', () => {
    // Regression: an encrypted reaction/retraction that arrives undecryptable
    // during catch-up is stored as a bodiless placeholder and counted as unread.
    // When a later deferred-decrypt reveals it was a signal and drops it, the
    // unread badge must drop too.
    //
    // This method no longer recomputes from a
    // resident-window/cache SLICE — it derives the count from the durable
    // archive, gated on proven MAM coverage down to the read floor (see
    // chatStore.archiveUnread.test.ts for the full derivation matrix:
    // exact/deferred/unavailable outcomes, latest-wins, mentionsCount
    // preservation). Neither test below seeds `mamQueryStates`/
    // `conversationCoverage`, so the entity is NOT proven caught-up — the
    // derivation correctly DEFERS and the stale count survives untouched.
    // That is deliberate: it demonstrates discarding the legacy
    // count — deferred means "leave the last TRUSTED value alone", not "leave
    // the last provisional slice-scan result alone") using this exact
    // regression scenario.
    const cid = 'carol@example.com'

    function withId(m: Message, id: string, ts: string): Message {
      return { ...m, id, timestamp: new Date(ts) }
    }

    it('defers (leaves the stale count untouched) when coverage is not yet proven, even with the fix resident', async () => {
      const read = withId(createMessage(cid, 'read'), 'm-read', '2026-06-10T00:00:00Z')
      const realUnread = withId(createMessage(cid, 'still unread'), 'm-real', '2026-06-10T00:02:00Z')
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState((s) => {
        const conversationMeta = new Map(s.conversationMeta)
        // unreadCount is 2 (stale): it still includes the reaction placeholder
        // that has already been removed from the resident array below.
        conversationMeta.set(cid, {
          ...conversationMeta.get(cid)!,
          unreadCount: 2,
          readPointer: { order: { role: 'floor', timestamp: new Date(read.timestamp).getTime() }, identity: { state: 'local', messageId: read.id } },
        })
        const conversations = new Map(s.conversations)
        conversations.set(cid, {
          ...conversations.get(cid)!,
          unreadCount: 2,
          readPointer: { order: { role: 'floor', timestamp: new Date(read.timestamp).getTime() }, identity: { state: 'local', messageId: read.id } },
        })
        const messages = new Map(s.messages)
        messages.set(cid, [read, realUnread])
        return { conversationMeta, conversations, messages, activeConversationId: null }
      })

      await chatStore.getState().recomputeUnreadForConversation(cid)

      // No mamQueryStates/conversationCoverage seeded → not caught-up → deferred.
      // The stale trusted value (2) survives; it is NOT recomputed to 1 from
      // the resident array (that would be the OLD, now-removed, slice-scan).
      expect(chatStore.getState().conversationMeta.get(cid)?.unreadCount).toBe(2)
      expect(chatStore.getState().conversations.get(cid)?.unreadCount).toBe(2)
    })

    it('defers (leaves the stale count untouched) when the conversation is not resident and coverage is not proven', async () => {
      const read = withId(createMessage(cid, 'read'), 'm-read', '2026-06-10T00:00:00Z')
      // No `getMessages` seed: the pointer-writing guard is gone, so
      // pass, this derivation never reads the cache window at all — it goes
      // straight to the coverage gate. A `mockResolvedValueOnce` here would now
      // survive unconsumed and leak into the next test that calls getMessages.
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState((s) => {
        const conversationMeta = new Map(s.conversationMeta)
        conversationMeta.set(cid, {
          ...conversationMeta.get(cid)!,
          unreadCount: 2,
          readPointer: { order: { role: 'floor', timestamp: new Date(read.timestamp).getTime() }, identity: { state: 'local', messageId: read.id } },
        })
        const conversations = new Map(s.conversations)
        conversations.set(cid, {
          ...conversations.get(cid)!,
          unreadCount: 2,
          readPointer: { order: { role: 'floor', timestamp: new Date(read.timestamp).getTime() }, identity: { state: 'local', messageId: read.id } },
        })
        // No resident messages array — the durable (never-opened) path.
        return { conversationMeta, conversations, activeConversationId: null }
      })

      await chatStore.getState().recomputeUnreadForConversation(cid)

      expect(chatStore.getState().conversationMeta.get(cid)?.unreadCount).toBe(2)
    })

    it('does not touch the active conversation (activation owns its counts)', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState((s) => {
        const conversationMeta = new Map(s.conversationMeta)
        conversationMeta.set(cid, { ...conversationMeta.get(cid)!, unreadCount: 5 })
        return { conversationMeta, activeConversationId: cid }
      })

      await chatStore.getState().recomputeUnreadForConversation(cid)

      expect(chatStore.getState().conversationMeta.get(cid)?.unreadCount).toBe(5)
      expect(messageCache.getMessages).not.toHaveBeenCalled()
    })
  })

  describe('mergeMAMMessages gap tracking (persisted conversationGaps)', () => {
    const cid = 'alice@example.com'

    it('records a GapInterval when a forward catch-up ends incomplete (parity with rooms)', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      const recent = { ...createMessage(cid, 'recent'), id: 'recent', timestamp: new Date('2026-06-10T00:00:00Z') }
      chatStore.getState().addMessage(recent)

      const fetched = { ...createMessage(cid, 'edge'), id: 'edge', timestamp: new Date('2026-05-14T09:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [fetched], {}, false, 'forward', { extras: { walkOriginTs: 0 } })

      // Formation defers until the page is durably cached.
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.get(cid)).toEqual([{
          start: new Date('2026-05-14T09:00:00Z').getTime(), // newest fetched
          end: new Date('2026-06-10T00:00:00Z').getTime(),   // oldest held above the gap
        }])
      })
    })

    it('clears the gap when a forward catch-up completes', () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationGaps: new Map([[cid, [{ start: 1000, end: 5000 }]]]) })

      chatStore.getState().mergeMAMMessages(cid, [], {}, true, 'forward', { extras: { walkOriginTs: 1000 } })

      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
    })

    it.each(['recovered', 'still failing'] as const)('flushes a newly formed gap during a queued retry when storage is %s', storage => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const account = 'alice@example.com'
        const key = `xmpp-chat-storage:${account}`
        const conversation = 'bob@example.com'
        const gap = { start: 1700000000000, end: 1700000120000, startId: 'last-message-before-gap' }
        const disk = () => JSON.parse(localStorage.getItem(key)!).state
        setStorageScopeJid(account)
        chatStore.getState().addConversation(createConversation(conversation))
        flushKey(key)
        localStorageMock.setItem.mockImplementationOnce(() => { throw new Error('Storage unavailable') })
        chatStore.getState().setDraft(conversation, 'Meet at the station')
        vi.advanceTimersByTime(250)
        if (storage === 'still failing') {
          localStorageMock.setItem.mockImplementationOnce(() => { throw new Error('Storage still unavailable') })
        }
        chatStore.setState({ conversationGaps: new Map([[conversation, [gap]]]) })
        if (storage === 'still failing') {
          flushKey(key)
          expect(new Map(disk().conversationGaps).has(conversation)).toBe(false)
          vi.advanceTimersByTime(749)
          expect(new Map(disk().conversationGaps).has(conversation)).toBe(false)
          vi.advanceTimersByTime(1)
        }
        expect(new Map(disk().conversationGaps).get(conversation)).toEqual([gap])
        expect(new Map(disk().drafts).get(conversation)).toBe('Meet at the station')
      } finally {
        _resetForTesting()
        vi.useRealTimers()
      }
    })

    it('persists conversationGaps to the account-scoped chat storage (survives reload, no cross-account leak)', async () => {
      localStorageMock.clear() // drop the empty bare-key write from beforeEach's scope-null setState
      setStorageScopeJid('alice@example.com')
      chatStore.getState().addConversation(createConversation(cid))
      const recent = { ...createMessage(cid, 'recent'), id: 'recent', timestamp: new Date('2026-06-10T00:00:00Z') }
      chatStore.getState().addMessage(recent)
      const fetched = { ...createMessage(cid, 'edge'), id: 'edge', timestamp: new Date('2026-05-14T09:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [fetched], {}, false, 'forward', { extras: { walkOriginTs: 0 } })

      // Formation defers until the page is durably cached.
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.has(cid)).toBe(true)
      })
      // This test means to observe the final persisted blob (survives reload).
      flushThrottledStorage()
      const scoped = localStorageMock._store['xmpp-chat-storage:alice@example.com']
      expect(scoped).toBeDefined()
      expect(scoped).toContain('conversationGaps')
      expect(scoped).toContain(String(new Date('2026-05-14T09:00:00Z').getTime()))
      // Never the bare (unscoped) key.
      expect(localStorageMock._store['xmpp-chat-storage']).toBeUndefined()
    })

    it('plants a seam when a fetch-latest page lands disjoint above held history (parity with rooms)', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      const held = { ...createMessage(cid, 'held'), id: 'held', timestamp: new Date('2026-07-06T00:00:00Z') }
      chatStore.getState().addMessage(held)

      const fetched = { ...createMessage(cid, 'fresh'), id: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [fetched], {}, true, 'backward', { isFetchLatest: true })

      // Formation defers until the page is durably cached.
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.get(cid)).toEqual([{
          start: new Date('2026-07-06T00:00:00Z').getTime(),
          end: new Date('2026-07-15T00:00:00Z').getTime(),
        }])
      })
    })

    it('does NOT plant a seam on dedupe overlap or plain backward pagination', () => {
      chatStore.getState().addConversation(createConversation(cid))
      const held = { ...createMessage(cid, 'shared'), id: 'shared', timestamp: new Date('2026-07-14T00:00:00Z') }
      chatStore.getState().addMessage(held)

      // Overlapping fetch-latest: dedupe hit → connected.
      const fresh = { ...createMessage(cid, 'fresh'), id: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [{ ...held }, fresh], {}, true, 'backward', { isFetchLatest: true })
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)

      // Plain pagination (isFetchLatest omitted): never a formation candidate.
      const older = { ...createMessage(cid, 'older'), id: 'older', timestamp: new Date('2026-07-01T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [older], {}, false, 'backward')
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
    })

    it('does not plant a seam from a preview timestamp when the resident array is empty; flags coverage unproven instead (finding 10)', () => {
      // Fresh-session shape: preview (meta.lastMessage) persisted, resident array
      // EMPTY. The preview may be an unarchived message (noLocalStore/tombstone),
      // so it must NOT anchor a seam — but its presence proves held-below history.
      const preview = { ...createMessage(cid, 'preview'), id: 'preview', timestamp: new Date('2026-07-06T00:00:00Z') }
      chatStore.getState().addConversation({ ...createConversation(cid), lastMessage: preview })

      const fresh = { ...createMessage(cid, 'fresh'), id: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [fresh], {}, true, 'backward', { isFetchLatest: true })

      // No spurious seam from the (possibly unarchived) preview.
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
      // Coverage is flagged unproven so the seeder won't treat cache-oldest as contiguous.
      expect(chatStore.getState().getMAMQueryState(cid).coverageBottomUnproven).toBe(true)
    })

    it('survives an unrelated later merge that does not re-affirm the flag (finding 10 follow-up: setMAMQueryCompleted must not wipe it)', () => {
      // Same fresh-session shape as the finding-10 test above: preview persisted,
      // resident array EMPTY, conversation stays non-active so the resident
      // array is never populated by either merge below.
      const preview = { ...createMessage(cid, 'preview'), id: 'preview', timestamp: new Date('2026-07-06T00:00:00Z') }
      chatStore.getState().addConversation({ ...createConversation(cid), lastMessage: preview })

      const fresh = { ...createMessage(cid, 'fresh'), id: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [fresh], {}, true, 'backward', { isFetchLatest: true })
      expect(chatStore.getState().getMAMQueryState(cid).coverageBottomUnproven).toBe(true)

      // Second, unrelated merge: an ordinary backward pagination page
      // (isFetchLatest omitted). This hits neither coverage-proving branch in
      // the store (resident stays empty because the conversation is
      // non-active, and no gap was recorded by the first merge) — it must
      // NOT touch coverageBottomUnproven, only setMAMQueryCompleted's shared
      // fields.
      const older = { ...createMessage(cid, 'older'), id: 'older', timestamp: new Date('2026-07-01T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [older], {}, false, 'backward')

      // The flag must survive: setMAMQueryCompleted runs on every merge and
      // must preserve fields it doesn't own, rather than silently wiping them
      // in its rebuilt object literal.
      expect(chatStore.getState().getMAMQueryState(cid).coverageBottomUnproven).toBe(true)
    })

    it('POSITIVE: a proven resident boundary still forms the seam on a disjoint fetch-latest (no over-suppression)', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      const held = { ...createMessage(cid, 'held'), id: 'held', timestamp: new Date('2026-07-06T00:00:00Z') }
      chatStore.getState().addMessage(held)

      const fresh = { ...createMessage(cid, 'fresh'), id: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [fresh], {}, true, 'backward', { isFetchLatest: true })

      // Resident boundary proven → the seam is still recorded (deferred until
      // the page is durably cached).
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.get(cid)).toEqual([{
          start: new Date('2026-07-06T00:00:00Z').getTime(),
          end: new Date('2026-07-15T00:00:00Z').getTime(),
        }])
      })
      // A proven boundary means coverage is NOT flagged unproven.
      expect(chatStore.getState().getMAMQueryState(cid).coverageBottomUnproven).not.toBe(true)
    })

    it('does NOT flag coverage unproven for a brand-new empty conversation whose first fetch-latest is contiguous-to-live', () => {
      // No preview, nothing held below — the first fetch-latest is genuinely
      // contiguous-to-live. It must NOT be suppressed (Phase B can seed from it).
      chatStore.getState().addConversation(createConversation(cid))

      const fresh = { ...createMessage(cid, 'fresh'), id: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [fresh], {}, true, 'backward', { isFetchLatest: true })

      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
      expect(chatStore.getState().getMAMQueryState(cid).coverageBottomUnproven).toBeFalsy()
    })

    it('backward closure: scroll-up pages shrink then clear a recorded gap', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationGaps: new Map([[cid, [{
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        end: new Date('2026-07-14T00:00:00Z').getTime(),
      }]]]) })

      const mid = { ...createMessage(cid, 'mid'), id: 'mid', timestamp: new Date('2026-07-10T00:00:00Z') }
      const upper = { ...createMessage(cid, 'upper'), id: 'upper', timestamp: new Date('2026-07-14T06:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [mid, upper], {}, false, 'backward')
      // The shrink is a hole-reducing transition of an existing gap: it is
      // deferred until the page is durably cached (crash-window safety).
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.get(cid)).toEqual([{
          start: new Date('2026-07-06T00:00:00Z').getTime(),
          end: new Date('2026-07-10T00:00:00Z').getTime(),
        }])
      })

      const below = { ...createMessage(cid, 'below'), id: 'below', timestamp: new Date('2026-07-05T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [below, { ...mid }], {}, false, 'backward')
      // Clearance is deferred until the page is durably cached (crash-window
      // safety); the mocked saveMessages resolves immediately, so waitFor.
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
      })
    })

    it('backward CLEARANCE with persistable messages is deferred until the page is durably cached', async () => {
      // Crash window: the gap deletion is persisted (localStorage) while
      // saveMessages to IndexedDB is fire-and-forget. A crash in between
      // leaves cache [old][HOLE][new] with no marker. The deletion must wait
      // for the durable write.
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationGaps: new Map([[cid, [{
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        end: new Date('2026-07-14T00:00:00Z').getTime(),
      }]]]) })

      // Hold the IndexedDB write open to observe the window.
      let resolveSave!: (committed: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(
        new Promise<boolean>((resolve) => { resolveSave = resolve })
      )

      // Page crosses the gap (reaches below its start) → clearance.
      const below = { ...createMessage(cid, 'below'), id: 'below', timestamp: new Date('2026-07-05T00:00:00Z') }
      const above = { ...createMessage(cid, 'above'), id: 'above', timestamp: new Date('2026-07-14T06:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [below, above], {}, false, 'backward')

      // Immediately after the merge — and for as long as the write is
      // pending — the gap must still be recorded.
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(true)
      await Promise.resolve()
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(true)

      resolveSave(true)
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
      })
    })

    it('forward ADVANCE of an existing gap is deferred until the page is durably cached', async () => {
      // Persisting the advance (startId → page.last) synchronously, while the
      // IndexedDB write is still in flight, opens a crash window: a crash in
      // between resumes `after: page.last` and skips the page forever.
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationGaps: new Map([[cid, [{
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        startId: 'old-cursor',
      }]]]) })

      let resolveSave!: (committed: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(
        new Promise<boolean>((resolve) => { resolveSave = resolve })
      )

      const m = { ...createMessage(cid, 'fwd'), id: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z') }
      // Incomplete forward page: gap start moves up and startId advances to page.last.
      chatStore.getState().mergeMAMMessages(cid, [m], { last: 'new-cursor' }, false, 'forward', { extras: { walkOriginTs: new Date('2026-07-06T00:00:00Z').getTime() } })

      // Advance must NOT be visible while the write is pending.
      expect(chatStore.getState().conversationGaps.get(cid)?.[0]?.startId).toBe('old-cursor')
      await Promise.resolve()
      expect(chatStore.getState().conversationGaps.get(cid)?.[0]?.startId).toBe('old-cursor')

      resolveSave(true)
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.get(cid)?.[0]?.startId).toBe('new-cursor')
      })
    })

    it('gap transition is dropped when the durable write reports failure', async () => {
      // A quota-exceeded / aborted transaction resolves false (never throws):
      // the cursor must NOT advance past data that was never stored.
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationGaps: new Map([[cid, [{
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        startId: 'old-cursor',
      }]]]) })
      vi.mocked(messageCache.saveMessages).mockResolvedValue(false)

      const m = { ...createMessage(cid, 'fwd'), id: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [m], { last: 'new-cursor' }, false, 'forward')
      await Promise.resolve()
      await Promise.resolve()
      expect(chatStore.getState().conversationGaps.get(cid)?.[0]?.startId).toBe('old-cursor')
    })

    it('gap FORMATION with persistable messages is deferred too (its startId is this page\'s page.last)', async () => {
      // A formed forward gap carries page.last as startId — a
      // cursor INTO this very page. Publishing it before the write commits
      // has exactly the deletion/advance crash window: resume `after: startId`
      // skips the never-stored page. So formation defers as well; on a crash
      // before the write the cache is unchanged and the next catch-up resumes
      // from the cached edge — nothing skipped.
      chatStore.getState().addConversation(createConversation(cid))
      let resolveSave!: (committed: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(
        new Promise<boolean>((resolve) => { resolveSave = resolve })
      )

      const m = { ...createMessage(cid, 'fwd'), id: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [m], { last: 'c1' }, false, 'forward', { extras: { walkOriginTs: 0 } })

      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
      await Promise.resolve()
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)

      resolveSave(true)
      await vi.waitFor(() => {
        expect(chatStore.getState().conversationGaps.get(cid)?.[0]?.startId).toBe('c1')
      })
    })

    it('gap FORMATION is dropped when the durable write reports failure', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      vi.mocked(messageCache.saveMessages).mockResolvedValue(false)

      const m = { ...createMessage(cid, 'fwd'), id: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [m], { last: 'c1' }, false, 'forward')
      await Promise.resolve()
      await Promise.resolve()
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
    })

    it('gap FORMATION with nothing persistable applies immediately', () => {
      // A signal-only forward page proves the hole without any page to store.
      chatStore.getState().addConversation(createConversation(cid))
      const held = { ...createMessage(cid, 'held'), id: 'held', timestamp: new Date('2026-07-01T00:00:00Z') }
      chatStore.setState({ messages: new Map([[cid, [held]]]) })
      // All-duplicate page: newMessages 0 → no crash window → immediate.
      chatStore.getState().mergeMAMMessages(cid, [{ ...held }], { last: 'c1' }, false, 'forward', { extras: { walkOriginTs: 0 } })
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(true)
    })

    it('fetch-latest establishes the coverage record and it survives resetMAMStates (fresh session)', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      const m = { ...createMessage(cid, 'm1'), id: 'm1', stanzaId: 'sid-1', timestamp: new Date('2026-07-15T00:00:00Z') }
      const lookup = vi.spyOn(messageCache, 'resolveArchivePosition').mockResolvedValue(exactPosition(m, 'chat'))
      try {
        chatStore.getState().mergeMAMMessages(cid, [m], { first: 'sid-1', last: 'sid-1' }, false, 'backward', { isFetchLatest: true, preserveGapMarker: false, extras: { initialBefore: '', fetchLatestTopId: 'sid-1' } })
        await vi.waitFor(() => {
          expect(chatStore.getState().getConversationCoverage(cid)).toEqual({ bottomId: 'sid-1', topId: 'sid-1', countBottomId: 'sid-1' })
        })
        chatStore.getState().resetMAMStates()
        expect(chatStore.getState().getConversationCoverage(cid)).toEqual({ bottomId: 'sid-1', topId: 'sid-1', countBottomId: 'sid-1' })
      } finally { lookup.mockRestore() }
    })

    it('signal-only give-up (zero messages) records coverage immediately (nothing to persist)', () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.getState().mergeMAMMessages(cid, [], { first: 'p5-first', last: 'p5-last' }, false, 'backward', { isFetchLatest: true, preserveGapMarker: false, extras: { initialBefore: '', fetchLatestTopId: 'p1-last' } })
      expect(chatStore.getState().getConversationCoverage(cid)).toEqual({ bottomId: 'p5-first', topId: 'p1-last', countBottomId: null })
    })

    it('coverage bottom advance with persistable messages defers until the durable write commits', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationCoverage: new Map([[cid, { bottomId: 'deep', topId: 'top' }]]) })
      let resolveSave!: (committed: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(new Promise<boolean>((r) => { resolveSave = r }))

      const older = { ...createMessage(cid, 'old'), id: 'old', stanzaId: 'deeper', timestamp: new Date('2026-07-01T00:00:00Z') }
      // Plain backward page resumed id-exactly from the coverage bottom.
      chatStore.getState().mergeMAMMessages(cid, [older], { first: 'deeper' }, false, 'backward', { isFetchLatest: false, preserveGapMarker: false, extras: { initialBefore: 'deep' } })
      expect(chatStore.getState().getConversationCoverage(cid)?.bottomId).toBe('deep')
      resolveSave(true)
      await vi.waitFor(() => {
        expect(chatStore.getState().getConversationCoverage(cid)?.bottomId).toBe('deeper')
      })
    })

    it('coverage advance is dropped when the durable write reports failure', async () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationCoverage: new Map([[cid, { bottomId: 'deep' }]]) })
      vi.mocked(messageCache.saveMessages).mockResolvedValue(false)

      const older = { ...createMessage(cid, 'old'), id: 'old', stanzaId: 'deeper', timestamp: new Date('2026-07-01T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [older], { first: 'deeper' }, false, 'backward', { isFetchLatest: false, preserveGapMarker: false, extras: { initialBefore: 'deep' } })
      await Promise.resolve()
      await Promise.resolve()
      expect(chatStore.getState().getConversationCoverage(cid)?.bottomId).toBe('deep')
    })

    it('clearConversationCoverage with ifBottomId only clears a matching record', () => {
      chatStore.setState({ conversationCoverage: new Map([[cid, { bottomId: 'x' }]]) })
      chatStore.getState().clearConversationCoverage(cid, 'other')
      expect(chatStore.getState().getConversationCoverage(cid)).toBeDefined()
      chatStore.getState().clearConversationCoverage(cid, 'x')
      expect(chatStore.getState().getConversationCoverage(cid)).toBeUndefined()
    })

    it('deleteConversation drops the gap and coverage entries (its IDB messages are deleted)', () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({
        conversationGaps: new Map([[cid, [{ start: 1000, startId: 'x' }]]]),
        conversationCoverage: new Map([[cid, { bottomId: 'b' }]]),
      })
      chatStore.getState().deleteConversation(cid)
      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
      expect(chatStore.getState().getConversationCoverage(cid)).toBeUndefined()
    })

    it('a deferred commit captured before reset never lands in the fresh state', async () => {
      // The chain is cleared on reset, but a gate captured
      // BEFORE the reset still resolves — its apply must be epoch-guarded.
      chatStore.getState().addConversation(createConversation(cid))
      let resolveSave!: (ok: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(
        new Promise<boolean>((r) => { resolveSave = r })
      )
      const m = { ...createMessage(cid, 'fwd'), id: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z') }
      // Formation deferred on the held write.
      chatStore.getState().mergeMAMMessages(cid, [m], { last: 'c1' }, false, 'forward')

      chatStore.getState().reset()
      resolveSave(true)
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()

      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
      expect(chatStore.getState().getConversationCoverage(cid)).toBeUndefined()
    })

    it('windowed context fetches (preserveGapMarker) never touch the coverage record', () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationCoverage: new Map([[cid, { bottomId: 'deep' }]]) })
      const island = { ...createMessage(cid, 'island'), id: 'island', stanzaId: 'island-id', timestamp: new Date('2026-06-01T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [island], { first: 'island-id' }, true, 'backward', { isFetchLatest: true, preserveGapMarker: true, extras: { initialBefore: '' } })
      expect(chatStore.getState().getConversationCoverage(cid)).toEqual({ bottomId: 'deep' })
    })

    it('a later page cannot advance the gap past an earlier page whose write failed (per-conversation save chain)', async () => {
      // Chat twin: overlapping merges must not let page N+1's
      // cursor advance leap over a failed page N.
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationGaps: new Map([[cid, [{
        start: new Date('2026-07-01T00:00:00Z').getTime(),
        startId: 'cursor-0',
      }]]]) })

      let resolveN!: (ok: boolean) => void
      let resolveN1!: (ok: boolean) => void
      vi.mocked(messageCache.saveMessages)
        .mockReturnValueOnce(new Promise<boolean>((r) => { resolveN = r }))
        .mockReturnValueOnce(new Promise<boolean>((r) => { resolveN1 = r }))

      const mN = { ...createMessage(cid, 'n'), id: 'n', timestamp: new Date('2026-07-02T00:00:00Z') }
      const mN1 = { ...createMessage(cid, 'n1'), id: 'n1', timestamp: new Date('2026-07-03T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [mN], { last: 'cursor-N' }, false, 'forward')
      chatStore.getState().mergeMAMMessages(cid, [mN1], { last: 'cursor-N1' }, false, 'forward')

      resolveN(false)
      resolveN1(true)
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()

      expect(chatStore.getState().conversationGaps.get(cid)?.[0]?.startId).toBe('cursor-0')
    })

    it('backward CLEARANCE with zero new persistable messages deletes immediately', () => {
      // Nothing new to persist → no crash window → no reason to defer.
      chatStore.getState().addConversation(createConversation(cid))
      const above = { ...createMessage(cid, 'above'), id: 'above', timestamp: new Date('2026-07-14T06:00:00Z') }
      chatStore.setState({
        messages: new Map([[cid, [above]]]),
        conversationGaps: new Map([[cid, [{ start: new Date('2026-07-06T00:00:00Z').getTime() }]]]),
      })

      // complete=true from above the gap, but the page is all duplicates.
      chatStore.getState().mergeMAMMessages(cid, [{ ...above }], {}, true, 'backward')

      expect(chatStore.getState().conversationGaps.has(cid)).toBe(false)
    })

    it('backward closure: an older-region page below the gap leaves it untouched', () => {
      chatStore.getState().addConversation(createConversation(cid))
      const gap = {
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        end: new Date('2026-07-14T00:00:00Z').getTime(),
      }
      chatStore.setState({ conversationGaps: new Map([[cid, [gap]]]) })

      const ancient = { ...createMessage(cid, 'ancient'), id: 'ancient', timestamp: new Date('2026-07-01T00:00:00Z') }
      chatStore.getState().mergeMAMMessages(cid, [ancient], {}, true, 'backward')
      expect(chatStore.getState().conversationGaps.get(cid)).toEqual([gap])
    })

    it('a signal-only incomplete forward page preserves the persisted gap and advances its coverage cursor', () => {
      // All pages of a forward catch-up were signals (reactions/receipts): the
      // merge carries zero displayable messages but page.last IS set. The gap
      // must survive (the page proves nothing about the hole) with startId
      // advanced to the last fetched archive id (coverage progress).
      chatStore.getState().addConversation(createConversation(cid))
      const start = new Date('2026-07-06T00:00:00Z').getTime()
      chatStore.setState({ conversationGaps: new Map([[cid, [{ start, startId: 'old' }]]]) })

      chatStore.getState().mergeMAMMessages(cid, [], { last: 'sig-99' }, false, 'forward', { extras: { walkOriginTs: start } })

      expect(chatStore.getState().conversationGaps.get(cid)).toEqual([{ start, startId: 'sig-99' }])
    })

    it('preserveGapMarker leaves an existing conversation gap untouched on a forward complete=true merge', () => {
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ conversationGaps: new Map([[cid, [{ start: 1000, end: 5000 }]]]) })

      // A bounded windowed context fetch completes within its window — must not clear an older gap.
      chatStore.getState().mergeMAMMessages(cid, [], {}, true, 'forward', { isFetchLatest: false, preserveGapMarker: true })

      expect(chatStore.getState().conversationGaps.get(cid)).toEqual([{ start: 1000, end: 5000 }])
    })
  })

  describe('clearConversationGapAnchor (purged MAM after-anchor heal)', () => {
    const cid = 'alice@example.com'

    it('strips a MATCHING startId but keeps the start timestamp so repair can progress', () => {
      const start = new Date('2026-07-06T00:00:00Z').getTime()
      chatStore.setState({ conversationGaps: new Map([[cid, [{ start, startId: 'purged', end: 5000, endId: 'e1' }]]]) })

      chatStore.getState().clearConversationGapAnchor(cid, 'purged')

      const gap = chatStore.getState().conversationGaps.get(cid)?.[0]
      expect(chatStore.getState().conversationGaps.get(cid)).toEqual([{ start, end: 5000, endId: 'e1' }])

      // The next resume (session catch-up or "Load missing messages") selects
      // the timestamp fallback, not the purged id — the repair progresses.
      expect(selectCatchUpQuery([], {
        resumeGap: gap,
      })).toEqual({ start: new Date(start).toISOString(), walkOriginTs: start })
    })

    it('does NOT strip a non-matching startId (the gap anchor already advanced)', () => {
      chatStore.setState({ conversationGaps: new Map([[cid, [{ start: 1000, startId: 'newer' }]]]) })

      chatStore.getState().clearConversationGapAnchor(cid, 'purged')

      expect(chatStore.getState().conversationGaps.get(cid)).toEqual([{ start: 1000, startId: 'newer' }])
    })

    it('is a no-op when no gap is recorded', () => {
      const before = chatStore.getState().conversationGaps
      chatStore.getState().clearConversationGapAnchor(cid, 'purged')
      expect(chatStore.getState().conversationGaps).toBe(before)
    })
  })

  describe('mergeMAMMessages exact-timestamp anchor re-fetch (fallback catch-up, no +1ms)', () => {
    const cid = 'alice@example.com'

    it('dedupes the re-fetched anchor by origin-id, keeps a same-millisecond sibling, and patches the anchor archive id', () => {
      // buildCatchUpStartTime queries from the EXACT anchor timestamp, so the
      // forward page re-includes the anchor's archive copy. The merge must
      // dedupe it (originId), keep a different message sharing the same
      // millisecond, and backfill the id-less resident echo with its stanzaId.
      chatStore.getState().addConversation(createConversation(cid))
      chatStore.setState({ activeConversationId: cid })
      const T = new Date('2026-07-10T10:00:00.000Z')
      // Resident id-less anchor: own-sent echo never stamped with an archive id.
      const anchor: Message = {
        type: 'chat', id: 'anchor-client-id', stanzaId: undefined, conversationId: cid,
        from: 'me@example.com', body: 'anchor', timestamp: T, isOutgoing: true,
        originId: 'o1',
      }
      chatStore.setState({ messages: new Map([[cid, [anchor]]]) })

      const anchorArchiveCopy: Message = { ...anchor, id: 'anchor-archive-id', stanzaId: 's1' }
      const sibling: Message = {
        type: 'chat', id: 'sibling', originId: undefined, conversationId: cid,
        from: cid, body: 'same-millisecond sibling', timestamp: T, isOutgoing: false,
        stanzaId: 's2',
      }
      chatStore.getState().mergeMAMMessages(cid, [anchorArchiveCopy, sibling], { last: 's2' }, true, 'forward')

      const merged = chatStore.getState().messages.get(cid) ?? []
      expect(merged).toHaveLength(2) // anchor deduped, sibling kept — no dupes
      const mergedAnchor = merged.find((m) => m.originId === 'o1')
      expect(mergedAnchor?.stanzaId).toBe('s1') // resident echo patched with the archive id
      expect(merged.some((m) => m.stanzaId === 's2')).toBe(true)
    })
  })

  describe('addConversation', () => {
    it('should add a new conversation', () => {
      const conv = createConversation('alice@example.com', 'Alice')

      chatStore.getState().addConversation(conv)

      const state = chatStore.getState()
      expect(state.conversations.size).toBe(1)
      // Creation also stamps historyFloor (#1081) — see the dedicated block at
      // the end of this file for what that value has to be.
      expect(state.conversations.get('alice@example.com')).toEqual({
        ...conv,
        historyFloor: expect.any(Date),
      })
    })

    it('should update existing conversation', () => {
      const conv1 = createConversation('alice@example.com', 'Alice')
      const conv2 = { ...conv1, name: 'Alice Updated', unreadCount: 5 }

      chatStore.getState().addConversation(conv1)
      chatStore.getState().addConversation(conv2)

      const state = chatStore.getState()
      expect(state.conversations.size).toBe(1)
      expect(state.conversations.get('alice@example.com')?.name).toBe('Alice Updated')
      expect(state.conversations.get('alice@example.com')?.unreadCount).toBe(5)
    })

    it('should add multiple conversations', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))
      chatStore.getState().addConversation(createConversation('charlie@example.com'))

      expect(chatStore.getState().conversations.size).toBe(3)
    })
  })

  describe('deleteConversation', () => {
    it('should delete conversation and messages', () => {
      const conv = createConversation('alice@example.com')
      chatStore.getState().addConversation(conv)
      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hello'))
      chatStore.getState().addMessage(createMessage('alice@example.com', 'World'))

      chatStore.getState().deleteConversation('alice@example.com')

      const state = chatStore.getState()
      expect(state.conversations.has('alice@example.com')).toBe(false)
      // Messages should be deleted
      expect(state.messages.get('alice@example.com')).toBeUndefined()
    })

    it('removes the conversation arrival with the conversation', () => {
      const conversationId = 'alice@example.com'
      chatStore.getState().addConversation(createConversation(conversationId))
      chatStore.getState().addMessage(
        createMessage(conversationId, 'Hello'),
        { isLiveArrival: true },
      )
      expect(chatStore.getState().lastArrivedMessage.has(conversationId)).toBe(true)

      chatStore.getState().deleteConversation(conversationId)

      expect(chatStore.getState().lastArrivedMessage.has(conversationId)).toBe(false)
    })

    it('should clear activeConversationId if deleting active conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')

      chatStore.getState().deleteConversation('alice@example.com')

      expect(chatStore.getState().activeConversationId).toBeNull()
    })

    it('should remove from archived set when deleting', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().archiveConversation('alice@example.com')

      expect(chatStore.getState().archivedConversations.has('alice@example.com')).toBe(true)

      chatStore.getState().deleteConversation('alice@example.com')

      expect(chatStore.getState().archivedConversations.has('alice@example.com')).toBe(false)
    })

    it('should clear IndexedDB cache when deleting conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      chatStore.getState().deleteConversation('alice@example.com')

      expect(messageCache.deleteConversationMessages).toHaveBeenCalledWith('chat', 'alice@example.com')
    })

    it('purges the deleted conversation from the search index', () => {
      const purge = vi.spyOn(searchIndex, 'removeConversation').mockResolvedValue()
      try {
        chatStore.getState().addConversation(createConversation('alice@example.com'))
        chatStore.getState().deleteConversation('alice@example.com')
        expect(purge).toHaveBeenCalledWith('chat', 'alice@example.com')
      } finally { purge.mockRestore() }
    })
  })

  describe('setActiveConversation', () => {
    it('should set active conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      chatStore.getState().setActiveConversation('alice@example.com')

      expect(chatStore.getState().activeConversationId).toBe('alice@example.com')
    })

    it('should return correct activeConversation', () => {
      const conv = createConversation('alice@example.com', 'Alice')
      chatStore.getState().addConversation(conv)
      chatStore.getState().setActiveConversation('alice@example.com')

      // Use toMatchObject because setActiveConversation also writes the read pointer
      expect(chatStore.getState().activeConversation()).toMatchObject(conv)
    })

    it('should clear active conversation when set to null', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')
      chatStore.getState().setActiveConversation(null)

      expect(chatStore.getState().activeConversationId).toBeNull()
    })

    // This used to protect
    // "activating a conversation force-zeroes unreadCount". That behaviour is
    // removed — the canonical count is derived exclusively from the archive
    // (recomputeUnreadForConversation) and converges to 0 only through Task
    // 11's live-edge convergence, never as a side effect of merely opening the
    // conversation (which used to race ahead of the divider, leaving a "New
    // messages" marker next to a count of 0). This test now protects the
    // opposite: setActiveConversation must leave the count untouched.
    it('does not zero unreadCount when set active (count is archive-derived)', () => {
      const conv = { ...createConversation('alice@example.com'), unreadCount: 5 }
      chatStore.getState().addConversation(conv)

      chatStore.getState().setActiveConversation('alice@example.com')

      expect(chatStore.getState().conversations.get('alice@example.com')?.unreadCount).toBe(5)
    })
  })

  // The divider is the first message the canonical count would count, derived
  // from the read BOUNDARY (`computeFloor`) rather than from a resident-slice
  // ladder. These two controls cover the chat store's two
  // plumbed `historyFloor` sites; both use a POINTERLESS conversation, because
  // `computeFloor` is pointer-wins and a pointer would make the break inert.
  describe('floor-derived divider plumbing (PR C, D5)', () => {
    const floorMsg = (cid: string, id: string, ts: number): Message => ({
      type: 'chat',
      id,
      stanzaId: undefined, originId: undefined,
      conversationId: cid,
      from: cid,
      body: 'hi',
      timestamp: new Date(ts),
      isOutgoing: false,
    })

    // `unreadCount` is deliberately 2 while THREE messages sit after the floor:
    // the divider is no longer positioned by counting back N from the end (the
    // deleted ladder would answer 'm3' here), so a stale count must not move it.
    it('activation positions a pointerless conversation divider from historyFloor', () => {
      const CID = 'floor-activate@example.com'
      chatStore.getState().addConversation({
        id: CID,
        name: CID,
        type: 'chat',
        unreadCount: 2,
        historyFloor: new Date(2000),
      })
      chatStore.setState((s) => ({
        messages: new Map(s.messages).set(CID, [
          floorMsg(CID, 'm1', 1000),
          floorMsg(CID, 'm2', 2000),
          floorMsg(CID, 'm3', 3000),
          floorMsg(CID, 'm4', 4000),
        ]),
      }))
      // The REAL activation path — a raw setState never begins a viewport
      // generation and never runs the notification transition.
      chatStore.getState().setActiveConversation(CID)

      // m2 shares the floor's exact millisecond and still counts as after it —
      // `isAfterBoundary` applies the same keyless-boundary rule as the count.
      expect(chatStore.getState().conversationMeta.get(CID)?.readPointer).toBeUndefined()
      expect(chatStore.getState().firstNewMessageMarkers.get(CID)).toEqual({ id:'m2' })
    })

    it('resync repositions a pointerless conversation divider using historyFloor', () => {
      const CID = 'carol@example.com'
      const msg = (id: string, ts: number): Message => floorMsg(CID, id, ts)

      chatStore.getState().addConversation({ id: CID, name: CID, type: 'chat', unreadCount: 0 })
      chatStore.setState((s) => {
        // Pointerless meta whose ONLY boundary is the creation watermark.
        // Typed explicitly rather than cast: `as never` would hide exactly the
        // field-shape mistakes this fixture depends on being right.
        const conversationMeta = new Map(s.conversationMeta)
        const meta: ConversationMetadata = {
          ...(conversationMeta.get(CID) ?? { unreadCount: 0 }),
          unreadCount: 2,
          readPointer: undefined,
          historyFloor: new Date(2000),
        }
        conversationMeta.set(CID, meta)
        return {
          conversationMeta,
          // resyncDividerToReadPointer scans the RESIDENT array.
          messages: new Map(s.messages).set(CID, [msg('m1', 1000), msg('m2', 2000), msg('m3', 3000)]),
          // Parked on the WRONG message, so the assertion is a reversal, not a no-op.
          firstNewMessageMarkers: new Map(s.firstNewMessageMarkers).set(CID, { id: 'm3' }),
        }
      })

      chatStore.getState().resyncDividerToReadPointer(CID)

      // m2 shares the floor's exact millisecond and must still count as after it —
      // `isAfterBoundary` applies the same keyless-boundary rule as the count.
      expect(chatStore.getState().firstNewMessageMarkers.get(CID)).toEqual({ id:'m2' })
    })
  })

  describe('activateConversation', () => {
    afterEach(() => {
      // Restore the factory default so later tests get a clean resolved-[] mock
      vi.mocked(messageCache.getMessages).mockReset()
      vi.mocked(messageCache.getMessages).mockResolvedValue([])
      vi.mocked(messageCache.getMessagesAround).mockReset()
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([])
    })

    it('should hydrate messages from cache before marking the conversation active', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const cached = createMessage('alice@example.com', 'Cached history')
      vi.mocked(messageCache.getMessages).mockResolvedValue([cached])

      // Snapshot the in-memory messages at the exact moment activation happens —
      // the unread marker is computed from them, so they must be loaded first
      let messagesAtActivation: Message[] | undefined
      const unsubscribe = chatStore.subscribe(
        (state) => state.activeConversationId,
        (activeId) => {
          if (activeId === 'alice@example.com') {
            messagesAtActivation = chatStore.getState().messages.get('alice@example.com')
          }
        }
      )

      await chatStore.getState().activateConversation('alice@example.com')
      unsubscribe()

      expect(chatStore.getState().activeConversationId).toBe('alice@example.com')
      expect(messagesAtActivation?.map((m) => m.id)).toEqual([cached.id])
    })

    it('should deactivate immediately without touching the cache when passed null', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')
      vi.clearAllMocks()

      await chatStore.getState().activateConversation(null)

      expect(chatStore.getState().activeConversationId).toBeNull()
      expect(messageCache.getMessages).not.toHaveBeenCalled()
    })

    it('publishes the latest explicit jump with the first active snapshot and shares the pending read', async () => {
      const id = 'alice@example.com'
      const other = 'bob@example.com'
      const target = { id: 'reused', ownArchiveId: 'archive-2', ownArchiveBy: 'me@example.com' }
      for (const jid of [id, other]) chatStore.getState().addConversation(createConversation(jid))
      chatStore.getState().setActiveConversation(other)
      vi.mocked(messageCache.getMessages).mockClear().mockResolvedValue([])
      const changes: unknown[] = []
      const unsubscribe = chatStore.subscribe((state, previous) => {
        if (state.activeConversationId !== previous.activeConversationId || state.targetMessageId !== previous.targetMessageId) {
          changes.push([state.activeConversationId, state.activationPending, state.targetMessageId])
        }
      })
      try {
        const opening = chatStore.getState().activateConversation(id, 'first')
        void chatStore.getState().activateConversation(id, target)
        // Route synchronization can repeat the selection without a jump.
        void chatStore.getState().activateConversation(id)
        expect(chatStore.getState().targetMessageId).toBeNull()
        await opening
        await chatStore.getState().activateConversation(id, 'same-chat')
        expect(messageCache.getMessages).toHaveBeenCalledTimes(1)
        await chatStore.getState().activateConversation(other)
      } finally {
        unsubscribe()
      }
      expect(changes).toEqual([[id, false, target], [id, false, 'same-chat'], [other, false, null]])
    })

    it('drops the pending jump when returning to the active chat before hydration', async () => {
      const source = 'alice@example.com'
      const destination = 'bob@example.com'
      for (const jid of [source, destination]) chatStore.getState().addConversation(createConversation(jid))
      chatStore.getState().setActiveConversation(source)
      vi.mocked(messageCache.getMessages).mockResolvedValue([])
      const opening = chatStore.getState().activateConversation(destination, 'cancelled')
      await chatStore.getState().activateConversation(source)
      await opening
      expect(chatStore.getState()).toMatchObject({ activeConversationId: source, activationPending: false, targetMessageId: null })
      await chatStore.getState().activateConversation(destination)
      expect(chatStore.getState().targetMessageId).toBeNull()
    })

    it('should drop a stale activation that resolves after a newer one', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))

      let resolveAlice: (value: Message[]) => void = () => {}
      vi.mocked(messageCache.getMessages).mockImplementation((_kind, conversationId, _options?) =>
        conversationId === 'alice@example.com'
          ? new Promise((resolve) => { resolveAlice = resolve })
          : Promise.resolve([])
      )

      const stale = chatStore.getState().activateConversation('alice@example.com', 'stale')
      const fresh = chatStore.getState().activateConversation('bob@example.com', 'winner')
      await fresh
      resolveAlice([])
      await stale

      expect(chatStore.getState().targetMessageId).toBe('winner')
      expect(chatStore.getState().activeConversationId).toBe('bob@example.com')
    })

    it('flags activationPending while the cache read is in flight, then clears it', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      // Hold the cache read open so we can observe the in-flight window — this is
      // the gap during which ChatLayout would otherwise flash the empty state.
      let resolveRead: (value: Message[]) => void = () => {}
      vi.mocked(messageCache.getMessages).mockReturnValue(
        new Promise((resolve) => { resolveRead = resolve })
      )

      expect(chatStore.getState().activationPending).toBe(false)

      const activation = chatStore.getState().activateConversation('alice@example.com')

      // Synchronously after the call: read is in flight, active id not set yet
      expect(chatStore.getState().activationPending).toBe(true)
      expect(chatStore.getState().activeConversationId).toBeNull()

      resolveRead([])
      await activation

      // Once the active id lands the flag clears, atomically with activation
      expect(chatStore.getState().activationPending).toBe(false)
      expect(chatStore.getState().activeConversationId).toBe('alice@example.com')
    })

    it('records the requested conversation as soon as an activation starts, before it opens', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      let resolveRead: (value: Message[]) => void = () => {}
      vi.mocked(messageCache.getMessages).mockReturnValue(new Promise((resolve) => { resolveRead = resolve }))

      const activation = chatStore.getState().activateConversation('alice@example.com')

      expect(chatStore.getState().activationTarget).toBe('alice@example.com')
      expect(chatStore.getState().activeConversationId).toBeNull()
      resolveRead([])
      await activation
      void chatStore.getState().activateConversation(null)
      expect(chatStore.getState().activationTarget).toBeNull()
    })

    it('does not flag activationPending when deactivating with null', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')

      await chatStore.getState().activateConversation(null)

      expect(chatStore.getState().activationPending).toBe(false)
      expect(chatStore.getState().activeConversationId).toBeNull()
    })

    it('returns to the list immediately and ignores a cancelled activation when its cache read finishes', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      let release: (messages: Message[]) => void = () => {}
      vi.mocked(messageCache.getMessages).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      const markers = new Map(chatStore.getState().firstNewMessageMarkers)
      const opening = chatStore.getState().activateConversation('alice@example.com')

      await chatStore.getState().activateConversation(null)
      expect(chatStore.getState().activationPending).toBe(false)
      expect(chatStore.getState().activeConversationId).toBeNull()

      release([createMessage('alice@example.com', 'Cached history')])
      await opening
      expect(chatStore.getState().activeConversationId).toBeNull()
      expect(chatStore.getState().firstNewMessageMarkers).toEqual(markers)
    })

    it('activateConversation reloads the window around a pointer deeper than the latest slice', async () => {
      // Arrange: cache holds 300 messages; the latest-100 slice (returned by
      // loadMessagesFromCache) does NOT contain the message the read pointer
      // names ('msg-150') — the reader left off deep in history. Seeding
      // conversationMeta.readPointer directly mimics a persisted read pointer
      // from a prior session (no live activation has run yet here). KEYED, as
      // every newly written pointer is: `makeReadPointer` always writes the
      // cache order key and `deserializeReadPointer` reads it back. Without it,
      // `isAfterBoundary` treats every row at the keyless pointer's millisecond
      // as after the boundary, so
      // the divider would correctly-but-conservatively land on msg-150 itself.
      const A = 'alice@example.com'
      chatStore.getState().addConversation(createConversation(A))
      chatStore.setState((state) => {
        const meta = new Map(state.conversationMeta)
        meta.set(A, {
          ...meta.get(A)!,
          readPointer: { order: { role: 'exact', timestamp: new Date(150 * 60_000).getTime(), tiebreak: { kind: 'chat', id: 'msg-150' } }, identity: { state: 'local', messageId: 'msg-150' } },
        })
        return { conversationMeta: meta }
      })

      // Base offsets in minutes-since-epoch so message order matches id order
      // (msg-149 < msg-150 < msg-151 < ... < msg-299) with no collisions.
      const msgAt = (id: string, offsetMinutes: number): Message => ({
        type: 'chat',
        id,
        stanzaId: undefined, originId: undefined,
        conversationId: A,
        from: A,
        body: id,
        timestamp: new Date(offsetMinutes * 60_000),
        isOutgoing: false,
      })

      const latestSlice: Message[] = Array.from({ length: 100 }, (_, i) => msgAt(`msg-${200 + i}`, 200 + i))
      const aroundSlice: Message[] = [msgAt('msg-149', 149), msgAt('msg-150', 150), msgAt('msg-151', 151)]
      vi.mocked(messageCache.getMessages).mockResolvedValue(latestSlice)
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue(aroundSlice)

      await chatStore.getState().activateConversation(A)

      expect(messageCache.getMessagesAround).toHaveBeenCalledWith('chat', A, { id: 'msg-150' }, expect.any(Object))
      const resident = chatStore.getState().messages.get(A)
      expect(resident?.some((m) => m.id === 'msg-150')).toBe(true)
      expect(chatStore.getState().firstNewMessageMarkers.get(A)).toEqual({ id:'msg-151' })
    })
  })

  describe('loadMessagesAroundFromCache', () => {
    afterEach(() => {
      vi.mocked(messageCache.getMessagesAround).mockReset()
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([])
    })

    function msgAt(conversationId: string, id: string, minute: number): Message {
      return {
        type: 'chat',
        id,
        stanzaId: undefined, originId: undefined,
        conversationId,
        from: conversationId,
        body: id,
        timestamp: new Date(`2024-03-01T10:0${minute}:00Z`),
        isOutgoing: false,
      }
    }

    it('does not publish a saved-anchor slice after its positioning request is cancelled', async () => {
      const A = 'alice@example.com'
      chatStore.getState().addConversation(createConversation(A))
      const latest = msgAt(A, 'newer-5', 5)
      chatStore.setState({ activeConversationId: A, messages: new Map([[A, [latest]]]) })
      let finish!: (rows: Message[]) => void
      vi.mocked(messageCache.getMessagesAround).mockImplementationOnce(() => new Promise<Message[]>(resolve => { finish = resolve }))
      const request = new AbortController()
      const pending = chatStore.getState().loadMessagesAroundFromCache(A, { id: 'anchor' }, undefined, request.signal)
      await vi.waitFor(() => expect(messageCache.getMessagesAround).toHaveBeenCalledTimes(1))
      request.abort()
      finish([msgAt(A, 'old-3', 3), msgAt(A, 'anchor', 4), latest])
      await pending
      expect(chatStore.getState().messages.get(A)?.map(row => row.id)).toEqual([latest.id])
    })

    it('hydrates the resident array with the cache slice that contains the anchor', async () => {
      const A = 'alice@example.com'
      chatStore.getState().addConversation(createConversation(A))
      chatStore.setState({ activeConversationId: A })

      const slice = [
        msgAt(A, 'old-3', 3),
        msgAt(A, 'anchor', 4),
        msgAt(A, 'newer-5', 5),
        msgAt(A, 'newer-6', 6),
      ]
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue(slice)

      const returned = await chatStore.getState().loadMessagesAroundFromCache(A, { id: 'anchor' })

      expect(messageCache.getMessagesAround).toHaveBeenCalledWith('chat', A, { id: 'anchor' }, expect.any(Object))
      const resident = chatStore.getState().messages.get(A)
      expect(resident?.map((m) => m.id)).toEqual(['old-3', 'anchor', 'newer-5', 'newer-6'])
      expect(returned.map((m) => m.id)).toEqual(['old-3', 'anchor', 'newer-5', 'newer-6'])
    })

    it('merges the slice with any already-resident messages, deduped and sorted', async () => {
      const A = 'alice@example.com'
      chatStore.getState().addConversation(createConversation(A))
      chatStore.setState({
        activeConversationId: A,
        messages: new Map([[A, [msgAt(A, 'newer-6', 6), msgAt(A, 'newer-7', 7)]]]),
      })

      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([
        msgAt(A, 'anchor', 4),
        msgAt(A, 'newer-5', 5),
        msgAt(A, 'newer-6', 6), // duplicate of a resident message
      ])

      await chatStore.getState().loadMessagesAroundFromCache(A, { id: 'anchor' })

      const resident = chatStore.getState().messages.get(A)
      expect(resident?.map((m) => m.id)).toEqual(['anchor', 'newer-5', 'newer-6', 'newer-7'])
    })

    it('keeps the anchor resident when more than the window bound of cached messages are newer', async () => {
      const A = 'alice@example.com'
      const latest = [msgAt(A, 'newer-7', 7), msgAt(A, 'newer-8', 8), msgAt(A, 'newer-9', 9)]
      chatStore.getState().addConversation(createConversation(A))
      chatStore.setState({ activeConversationId: A, messages: new Map([[A, latest]]) })
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([
        msgAt(A, 'old-3', 3), msgAt(A, 'anchor', 4), msgAt(A, 'newer-5', 5), msgAt(A, 'newer-6', 6),
        ...latest.map((m) => ({ ...m })),
      ])
      setResidentWindowSize(3)
      try {
        await chatStore.getState().loadMessagesAroundFromCache(A, { id: 'anchor' })
      } finally {
        setResidentWindowSize(5000)
      }

      expect(chatStore.getState().messages.get(A)?.map((m) => m.id)).toEqual(['old-3', 'anchor', 'newer-5'])
      expect(chatStore.getState().windowAtLiveEdge.get(A)).toBe(false)
    })

    // Opening a conversation at its read pointer used to read every newer cached row,
    // though the resident window cannot hold more than its bound.
    it('bounds the newer rows it reads to one resident window and leaves the live edge when it hits the bound', async () => {
      const A = 'alice@example.com'
      chatStore.getState().addConversation(createConversation(A))
      chatStore.setState({ activeConversationId: A, messages: new Map([[A, [msgAt(A, 'newer-9', 9)]]]) })
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([
        msgAt(A, 'anchor', 4), msgAt(A, 'newer-5', 5), msgAt(A, 'newer-6', 6), msgAt(A, 'newer-7', 7),
      ])
      setResidentWindowSize(3)
      try {
        await chatStore.getState().loadMessagesAroundFromCache(A, { id: 'anchor' })
      } finally {
        setResidentWindowSize(5000)
      }

      expect(messageCache.getMessagesAround).toHaveBeenCalledWith('chat', A, { id: 'anchor' }, { after: 3 })
      expect(chatStore.getState().messages.get(A)?.map((m) => m.id)).toEqual(['anchor', 'newer-5', 'newer-6'])
      expect(chatStore.getState().windowAtLiveEdge.get(A)).toBe(false)
    })
  })

  describe('addMessage', () => {
    it('does not publish historical messages as live arrivals', () => {
      const conversationId = 'alice@example.com'
      chatStore.getState().addConversation(createConversation(conversationId))
      const live = createMessage(conversationId, 'Live message')

      chatStore.getState().addMessage(live, { isLiveArrival: true })
      const afterArrival = chatStore.getState().lastArrivedMessage
      expect(afterArrival.get(conversationId)).toBe(live)

      chatStore.getState().addMessage(
        { ...createMessage(conversationId, 'Archived message'), id: 'archived-message' },
        { isLiveArrival: false },
      )

      expect(chatStore.getState().lastArrivedMessage).toBe(afterArrival)
    })

    it('should add message to conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')

      chatStore.getState().addMessage(msg)

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(1)
      expect(messages?.[0].body).toBe('Hello!')
    })

    it('should add message to messages array (lastMessage is derived in useChat)', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')

      chatStore.getState().addMessage(msg)

      // Note: lastMessage is now derived from messages array in useChat hook (like rooms)
      // Store only holds the messages array - verify the message is there
      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(1)
      expect(messages?.[messages.length - 1].body).toBe('Hello!')
    })

    it('should increment unreadCount for incoming messages when not active', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hi', false))
      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hello', false))

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(2)
    })

    it('should not increment unreadCount for outgoing messages', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hi', true))

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(0)
    })

    // The negative control the store layer was missing entirely.
    // `isOutgoing` is true for a CARBON of a message we sent from another
    // device, and before D1 `onMessageReceived` returned early for any outgoing
    // message: it zeroed the count and dragged the forward-only read pointer
    // onto the carbon, past everything genuinely unread. "I sent this, so I
    // must have read up to here" is an inference, and an inference is not
    // something a forward-only, unrecoverable position may be moved on.
    //
    // Store-level on purpose: `isActive` / `windowVisible` / `viewportAtLiveEdge`
    // and the `incrementUnread` decision all come from HERE, not from the pure
    // function, so a wiring regression handing `onMessageReceived` a "user sees
    // it" context for a backgrounded conversation would leave every
    // notificationState test green.
    it('does NOT move the read pointer or clear unread for a carbon of our own message at a BACKGROUNDED conversation', () => {
      const id = 'alice@example.com'
      chatStore.getState().addConversation({
        ...createConversation(id),
        unreadCount: 4,
        readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-15T09:00:00Z').getTime() }, identity: { state: 'local', messageId: 'prior-seen' } },
      })
      // Backgrounded: never activated, so `isActive` is false. Deliberately NOT
      // a raw `setState({ activeConversationId })` — `setActiveConversation` is
      // what begins a viewport generation, and this fixture's whole point is
      // that no such generation exists for this conversation.
      expect(chatStore.getState().activeConversationId).toBeNull()

      // The carbon is NEWER than the seeded pointer, so nothing but D1 itself
      // stops it: the forward-only guard would let it through unopposed.
      chatStore.getState().addMessage({
        type: 'chat',
        id: 'carbon-from-my-phone',
        stanzaId: undefined, originId: undefined,
        conversationId: id,
        from: 'me@example.com',
        body: 'sent from my phone',
        timestamp: new Date('2025-01-15T10:00:00Z'),
        isOutgoing: true,
      })

      const conv = chatStore.getState().conversations.get(id)
      const meta = chatStore.getState().conversationMeta.get(id)
      // Both assertions are reversals: pre-D1 these were 'carbon-from-my-phone' and 0.
      expect(meta?.readPointer?.identity.messageId).toBe('prior-seen')
      expect(meta?.unreadCount).toBe(4)
      expect(conv?.readPointer?.identity.messageId).toBe('prior-seen')
      expect(conv?.unreadCount).toBe(4)
    })

    it('should increment unreadCount for delayed messages (offline delivery)', () => {
      // Delayed messages in 1:1 chats are from offline storage - they ARE new messages
      // the user hasn't seen, so they should increment unread count
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      chatStore.getState().addMessage({
        ...createMessage('alice@example.com', 'Message sent while offline', false),
        isDelayed: true,
      })

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(1)
    })

    it('should not increment unreadCount when conversation is active AND at the live edge', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')
      // "active" alone is no longer sufficient — the view must also have
      // reported the viewport as genuinely at the live edge for THIS activation.
      reportAtLiveEdge('alice@example.com')

      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hi', false))
      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hello', false))

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(0)
    })

    it('increments unreadCount when conversation is active but the viewport has never reported (Task 11 regression control)', () => {
      // The negative control this task exists for: active is NOT enough on its own
      // anymore. Without a live-edge report, an active conversation must behave
      // like any other unseen arrival.
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')

      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hi', false))
      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hello', false))

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(2)
    })

    it('should return messages for active conversation via activeMessages', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hello'))
      chatStore.getState().addMessage(createMessage('alice@example.com', 'World'))
      chatStore.getState().setActiveConversation('alice@example.com')

      const activeMessages = chatStore.getState().activeMessages()
      expect(activeMessages.length).toBe(2)
    })

    it('should deduplicate messages by stanzaId', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      const msg1: Message = {
        type: 'chat',
        id: 'msg-1',
        originId: undefined,
        stanzaId: 'server-id-123',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      // Same stanzaId, different message id (server duplicate)
      const msg2: Message = {
        type: 'chat',
        id: 'msg-2',
        originId: undefined,
        stanzaId: 'server-id-123',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      chatStore.getState().addMessage(msg1)
      chatStore.getState().addMessage(msg2)

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(1)
      expect(messages?.[0].id).toBe('msg-1')
    })

    it('should deduplicate messages by from + id when no stanzaId', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      const msg1: Message = {
        type: 'chat',
        id: 'msg-same-id',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      // Same from + id (client duplicate)
      const msg2: Message = {
        type: 'chat',
        id: 'msg-same-id',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      chatStore.getState().addMessage(msg1)
      chatStore.getState().addMessage(msg2)

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(1)
    })

    it('should allow same message id from different senders', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      const msg1: Message = {
        type: 'chat',
        id: 'msg-same-id',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello from Alice!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      // Same id but different sender (not a duplicate)
      const msg2: Message = {
        type: 'chat',
        id: 'msg-same-id',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'bob@example.com',
        body: 'Hello from Bob!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      chatStore.getState().addMessage(msg1)
      chatStore.getState().addMessage(msg2)

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(2)
    })

    it('should deduplicate messages by originId (XEP-0359)', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      // Outgoing message stored locally with originId
      const msg1: Message = {
        type: 'chat',
        id: 'client-uuid-1',
        stanzaId: undefined,
        originId: 'client-uuid-1',
        conversationId: 'alice@example.com',
        from: 'me@example.com',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: true,
      }

      // Echo from server with different id but same originId
      const msg2: Message = {
        type: 'chat',
        id: 'different-id',
        originId: 'client-uuid-1',
        stanzaId: 'server-assigned-123',
        conversationId: 'alice@example.com',
        from: 'me@example.com',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: true,
      }

      chatStore.getState().addMessage(msg1)
      chatStore.getState().addMessage(msg2)

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(1)
      expect(messages?.[0].id).toBe('client-uuid-1')
    })

    it('should not increment unreadCount for duplicate messages', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      const msg1: Message = {
        type: 'chat',
        id: 'msg-1',
        originId: undefined,
        stanzaId: 'server-id-123',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      const msg2: Message = {
        type: 'chat',
        id: 'msg-2',
        originId: undefined,
        stanzaId: 'server-id-123',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      chatStore.getState().addMessage(msg1)
      chatStore.getState().addMessage(msg2)

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(1) // Only incremented once
    })

    it('should save message to IndexedDB when noLocalStore is false', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')

      chatStore.getState().addMessage(msg)

      expect(messageCache.saveMessageWithResult).toHaveBeenCalledWith('chat', msg)
    })

    it('should not save message to IndexedDB when noLocalStore is true (XEP-0334)', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = { ...createMessage('alice@example.com', 'Ephemeral message'), noLocalStore: true }

      chatStore.getState().addMessage(msg)

      expect(messageCache.saveMessageWithResult).not.toHaveBeenCalled()
    })

    it('should still add noLocalStore message to in-memory store', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = { ...createMessage('alice@example.com', 'Ephemeral'), noLocalStore: true }

      chatStore.getState().addMessage(msg)

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(1)
      expect(messages?.[0].body).toBe('Ephemeral')
    })

    it('should still increment unreadCount for noLocalStore messages', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = { ...createMessage('alice@example.com', 'Ephemeral', false), noLocalStore: true }

      chatStore.getState().addMessage(msg)

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(1)
    })

    describe('Task 9 — transient overlay wiring', () => {
      it('registers a renderable noLocalStore message in the transient overlay, not just the badge', () => {
        const CONV = 'overlay@example.com'
        chatStore.getState().addConversation(createConversation(CONV))
        const msg = { ...createMessage(CONV, 'Ephemeral', false), noLocalStore: true }

        chatStore.getState().addMessage(msg)

        expect(chatStore.getState().conversations.get(CONV)?.unreadCount).toBe(1)
        // Proves the entry actually landed in the overlay — not merely a bare
        // `+1` somewhere else — by querying the overlay's own primitive
        // directly, the same one the archive-derived recompute reads.
        expect(
          transientCounts({ accountScope: getStorageScopeJid() ?? '', kind: 'chat', entityId: CONV }, undefined).unread
        ).toBe(1)
      })

      it('does not increment unreadCount again when the identical noLocalStore message is re-delivered', () => {
        const CONV = 'overlay2@example.com'
        chatStore.getState().addConversation(createConversation(CONV))
        const msg = { ...createMessage(CONV, 'Ephemeral', false), noLocalStore: true }

        chatStore.getState().addMessage(msg)
        expect(chatStore.getState().conversations.get(CONV)?.unreadCount).toBe(1)

        // Simulate the resident window having evicted the first copy (memory
        // windowing / a backgrounded conversation) — the overlay itself is
        // NEVER cleared on deactivation, so it is the only thing standing
        // between this redelivery and a double count. Without this eviction,
        // the TIMELINE's own dedupe (appendLive, keyed off the same bare id)
        // would already catch the duplicate before the overlay's `added` gate
        // is ever consulted — making the control hollow.
        chatStore.setState((state) => {
          const messages = new Map(state.messages)
          messages.set(CONV, [])
          return { messages }
        })

        // Re-deliver the EXACT same message (e.g. a duplicate carbon/echo).
        // Chat identity has no tiers (unlike rooms) — it is the bare id — so
        // this is the chat-side twin of the room's alias-re-delivery control:
        // `noteTransient` resolves it to the SAME entry (`added: false`), so
        // the badge must not double-count it.
        chatStore.getState().addMessage({ ...msg })
        expect(chatStore.getState().conversations.get(CONV)?.unreadCount).toBe(1)
      })

      it('prunes the overlay entry once markReadToNewest passes it (memory bound, not correctness)', () => {
        const CONV = 'overlay3@example.com'
        chatStore.getState().addConversation(createConversation(CONV))
        const msg = { ...createMessage(CONV, 'Ephemeral', false), noLocalStore: true }
        chatStore.getState().addMessage(msg)
        const key = { accountScope: getStorageScopeJid() ?? '', kind: 'chat' as const, entityId: CONV }
        expect(transientCounts(key, undefined).unread).toBe(1)

        chatStore.getState().markReadToNewest(CONV)

        expect(transientCounts(key, undefined).unread).toBe(0)
      })

      it('removes the overlay entry when the message is retracted, and schedules a recount', () => {
        const CONV = 'overlay4@example.com'
        chatStore.getState().addConversation(createConversation(CONV))
        const msg = { ...createMessage(CONV, 'Ephemeral', false), noLocalStore: true }
        chatStore.getState().addMessage(msg)
        const key = { accountScope: getStorageScopeJid() ?? '', kind: 'chat' as const, entityId: CONV }
        expect(transientCounts(key, undefined).unread).toBe(1)

        const recomputeSpy = vi.spyOn(chatStore.getState(), 'recomputeUnreadForConversation').mockResolvedValue(undefined)

        chatStore.getState().updateMessage(CONV, msg.id, { isRetracted: true, retractedAt: new Date() })

        expect(transientCounts(key, undefined).unread).toBe(0)
        expect(recomputeSpy).toHaveBeenCalledWith(CONV)

        recomputeSpy.mockRestore()
      })

      it('clears the outgoing account transient overlay on switchAccount, and the current account on reset', () => {
        setStorageScopeJid('alice@example.com')
        chatStore.getState().switchAccount('alice@example.com')
        chatStore.getState().addConversation(createConversation('overlay5@example.com'))
        const aliceMsg = { ...createMessage('overlay5@example.com', 'Ephemeral', false), noLocalStore: true }
        chatStore.getState().addMessage(aliceMsg)
        const aliceKey = { accountScope: 'alice@example.com', kind: 'chat' as const, entityId: 'overlay5@example.com' }
        expect(transientCounts(aliceKey, undefined).unread).toBe(1)

        setStorageScopeJid('carol@example.com')
        chatStore.getState().switchAccount('carol@example.com')

        expect(transientCounts(aliceKey, undefined).unread).toBe(0)

        chatStore.getState().addConversation(createConversation('overlay5@example.com'))
        const carolMsg = { ...createMessage('overlay5@example.com', 'Ephemeral', false), noLocalStore: true }
        chatStore.getState().addMessage(carolMsg)
        const carolKey = { accountScope: 'carol@example.com', kind: 'chat' as const, entityId: 'overlay5@example.com' }
        expect(transientCounts(carolKey, undefined).unread).toBe(1)

        chatStore.getState().reset()

        expect(transientCounts(carolKey, undefined).unread).toBe(0)

        _resetStorageScopeForTesting()
      })
    })
  })

  describe('lastMessage preview — bodiless signal placeholders', () => {
    // Regression: an encrypted reaction replayed from MAM before its key was
    // available is stored as an empty-body message (its <reactions> element is
    // sealed in the ciphertext). It must never become the conversation preview.
    function bodilessPlaceholder(conversationId: string): Message {
      return {
        ...createMessage(conversationId, '', true),
        encryptedPayload: '<message><openpgp>…</openpgp></message>',
      }
    }

    it('does not let a bodiless placeholder become lastMessage', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const real = createMessage('alice@example.com', 'Yep, traité hier soir.', false)
      chatStore.getState().addMessage(real)
      chatStore.getState().addMessage(bodilessPlaceholder('alice@example.com'))

      const meta = chatStore.getState().conversationMeta.get('alice@example.com')
      expect(meta?.lastMessage?.id).toBe(real.id)
      expect(meta?.lastMessage?.body).toBe('Yep, traité hier soir.')
    })

    it('recomputes lastMessage to the prior real message when the placeholder is removed', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const real = createMessage('alice@example.com', 'Real message', false)
      chatStore.getState().addMessage(real)
      const placeholder = bodilessPlaceholder('alice@example.com')
      chatStore.getState().addMessage(placeholder)

      // Force the placeholder to be the stored preview (the stuck-data shape),
      // then remove it as the deferred-decrypt cleanup path would.
      const meta = chatStore.getState().conversationMeta.get('alice@example.com')!
      const conv = chatStore.getState().conversations.get('alice@example.com')!
      chatStore.setState({
        conversationMeta: new Map(chatStore.getState().conversationMeta).set('alice@example.com', { ...meta, lastMessage: placeholder }),
        conversations: new Map(chatStore.getState().conversations).set('alice@example.com', { ...conv, lastMessage: placeholder }),
      })

      chatStore.getState().removeMessage('alice@example.com', placeholder.id)

      const after = chatStore.getState().conversationMeta.get('alice@example.com')
      expect(after?.lastMessage?.id).toBe(real.id)
      expect(after?.lastMessage?.body).toBe('Real message')
    })

    it.each(['empty', 'parked', 'resident'] as const)('restores the newest cached preview with %s history', async (history) => {
      const id = 'alice@example.com'
      chatStore.getState().addConversation(createConversation(id))
      const old = { ...createMessage(id, 'Old'), timestamp: new Date(1000) }
      const cached = { ...createMessage(id, 'Newest incoming'), timestamp: new Date(2000) }
      const signal = { ...createMessage(id, '[Encrypted message]', true), timestamp: new Date(3000) }
      if (history !== 'empty') chatStore.getState().addMessage(old)
      if (history === 'resident') chatStore.getState().addMessage(signal)
      if (history === 'parked') chatStore.setState({ windowAtLiveEdge: new Map([[id, false]]) })
      chatStore.getState().updateLastMessagePreview(id, signal)
      const resident = chatStore.getState().messages.get(id)?.filter(m => m.id !== signal.id)
      vi.mocked(messageCache.getMessages).mockImplementationOnce(async (_kind, _id, options?: { latest?: boolean; limit?: number; filter?: (message: Message) => boolean }) => {
        expect(options?.latest).toBe(true)
        expect(options?.limit).toBe(1)
        return [signal, { ...signal, id: 'bodiless', body: '' }, cached]
          .filter(message => !options?.filter || options.filter(message)).slice(0, options?.limit)
      })

      chatStore.getState().removeMessage(id, signal.id)
      await flushRetractionStorage()

      expect(chatStore.getState().conversationMeta.get(id)?.lastMessage).toEqual(cached)
      expect(chatStore.getState().conversations.get(id)?.lastMessage).toEqual(cached)
      expect(chatStore.getState().messages.get(id)).toEqual(resident)
    })

    it.each(['preview', 'account', 'conversation'] as const)('discards a delayed preview recovery after a concurrent %s change', async (change) => {
      const id = 'alice@example.com'
      setStorageScopeJid('me@example.com')
      chatStore.getState().addConversation(createConversation(id))
      const cached = { ...createMessage(id, 'Cached'), timestamp: new Date(1000) }
      const signal = { ...createMessage(id, '[Encrypted message]', true), timestamp: new Date(2000) }
      const newer = { ...createMessage(id, 'New preview'), timestamp: new Date(3000) }
      chatStore.getState().updateLastMessagePreview(id, signal)
      let release!: (messages: Message[]) => void
      vi.mocked(messageCache.getMessages).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      chatStore.getState().removeMessage(id, signal.id)
      await flushRetractionStorage()
      if (change === 'account') setStorageScopeJid('other@example.com')
      if (change === 'conversation') {
        chatStore.getState().deleteConversation(id)
        chatStore.getState().addConversation(createConversation(id))
      }
      if (change === 'preview') chatStore.getState().updateLastMessagePreview(id, newer)
      release([cached])
      await flushRetractionStorage()

      expect(chatStore.getState().conversationMeta.get(id)?.lastMessage).toEqual(change === 'preview' ? newer : undefined)
      expect(chatStore.getState().conversations.get(id)?.lastMessage).toEqual(change === 'preview' ? newer : undefined)
      _resetStorageScopeForTesting()
    })

    it('leaves lastMessage untouched when removing a non-preview message', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const first = createMessage('alice@example.com', 'First', false)
      const last = createMessage('alice@example.com', 'Last', false)
      chatStore.getState().addMessage(first)
      chatStore.getState().addMessage(last)

      chatStore.getState().removeMessage('alice@example.com', first.id)

      const after = chatStore.getState().conversationMeta.get('alice@example.com')
      expect(after?.lastMessage?.id).toBe(last.id)
    })

    it('heals the preview when the deferred-decrypted message is the preview but a bodiless placeholder trails it', () => {
      // Regression: an encrypted message becomes the preview, then an encrypted
      // reaction arrives and is stored as a trailing bodiless placeholder. On
      // unlock the real message decrypts via updateMessage, but it is no longer
      // the *positionally* last array element (the placeholder trails it), so the
      // old `isLastMessage` gate refused to refresh the sidebar — it stayed stuck
      // on "[OpenPGP-encrypted message]". updateMessage must heal by identity:
      // the updated message IS the current preview.
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const encrypted: Message = {
        ...createMessage('alice@example.com', '[OpenPGP-encrypted message]', false),
        encryptedPayload: '<message><openpgp>real</openpgp></message>',
      }
      chatStore.getState().addMessage(encrypted)
      chatStore.getState().addMessage(bodilessPlaceholder('alice@example.com'))

      // Sanity: the encrypted message is the stored preview, placeholder trails it.
      expect(chatStore.getState().conversationMeta.get('alice@example.com')?.lastMessage?.id).toBe(encrypted.id)

      // Deferred decrypt resolves the real message (not positionally last).
      chatStore.getState().updateMessage('alice@example.com', encrypted.id, {
        body: 'Decrypted content',
        encryptedPayload: undefined,
      })

      const preview = chatStore.getState().conversationMeta.get('alice@example.com')?.lastMessage
      expect(preview?.id).toBe(encrypted.id)
      expect(preview?.body).toBe('Decrypted content')
      expect(preview?.encryptedPayload).toBeUndefined()
    })
  })

  describe('lastMessage preview — delayed arrivals must not regress the sidebar', () => {
    const CID = 'alice@example.com'
    const at = (iso: string, body: string, isOutgoing = false): Message => ({
      ...createMessage(CID, body, isOutgoing),
      timestamp: new Date(iso),
    })

    it('keeps the newer preview when an older delayed message arrives', () => {
      // Offline/s2s replay: the peer's 10:00 message is delivered only after we
      // already know about a 10:05 message (persisted preview or MAM catch-up).
      // The resident array is empty for a backgrounded conversation, so the late
      // copy can't dedupe away — it must still not drag the sidebar backwards.
      chatStore.getState().addConversation(createConversation(CID))
      const newer = at('2026-07-20T10:05:00Z', 'my reply from the phone', true)
      chatStore.getState().addMessage(newer)

      chatStore.getState().addMessage({
        ...at('2026-07-20T10:00:00Z', 'queued while you were offline'),
        isDelayed: true,
      })

      const meta = chatStore.getState().conversationMeta.get(CID)
      expect(meta?.lastMessage?.id).toBe(newer.id)
      expect(chatStore.getState().conversations.get(CID)?.lastMessage?.id).toBe(newer.id)
    })

    it('still advances the preview for a delayed message that is genuinely newer', () => {
      chatStore.getState().addConversation(createConversation(CID))
      chatStore.getState().addMessage(at('2026-07-20T10:00:00Z', 'older'))

      const newer = { ...at('2026-07-20T10:05:00Z', 'newer offline message'), isDelayed: true }
      chatStore.getState().addMessage(newer)

      expect(chatStore.getState().conversationMeta.get(CID)?.lastMessage?.id).toBe(newer.id)
    })

    it('advances the preview across a burst sharing one timestamp', () => {
      // XEP-0203 delay stamps are commonly second-precision, so an offline
      // replay burst arrives with identical timestamps. Arrival order decides:
      // a strictly-newer-only gate would freeze the sidebar on the FIRST of the
      // burst and show the oldest message of the batch.
      chatStore.getState().addConversation(createConversation(CID))
      chatStore.getState().addMessage({ ...at('2026-07-20T10:00:00Z', 'burst 1'), isDelayed: true })
      const last = { ...at('2026-07-20T10:00:00Z', 'burst 2'), isDelayed: true }
      chatStore.getState().addMessage(last)

      expect(chatStore.getState().conversationMeta.get(CID)?.lastMessage?.id).toBe(last.id)
    })

    it('keeps the older-but-real preview when the late arrival is a bodiless placeholder', () => {
      chatStore.getState().addConversation(createConversation(CID))
      const real = at('2026-07-20T10:00:00Z', 'real message')
      chatStore.getState().addMessage(real)

      chatStore.getState().addMessage({
        ...at('2026-07-20T10:05:00Z', ''),
        encryptedPayload: '<message><openpgp>…</openpgp></message>',
      })

      expect(chatStore.getState().conversationMeta.get(CID)?.lastMessage?.id).toBe(real.id)
    })
  })

  describe('clearMessageStanzaId', () => {
    it('strips a stale stanzaId from the in-memory message and IndexedDB', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = { ...createMessage('alice@example.com', 'sent', true), stanzaId: 'uuid-sent', originId: 'uuid-sent' }
      chatStore.getState().addMessage(msg)

      chatStore.getState().clearMessageStanzaId('alice@example.com', 'uuid-sent')

      expect(chatStore.getState().getMessage('alice@example.com', msg.id)?.stanzaId).toBeUndefined()
      expect(messageCache.updateMessage).toHaveBeenCalledWith(
        'chat',
        'alice@example.com',
        msg.id,
        { stanzaId: undefined },
        msg.from,
        undefined,
        // The pre-update identity: the cached row still carries the stanza-id.
        expect.objectContaining({ stanzaId: 'uuid-sent' })
      )
    })

    it('heals the lastMessage preview when the cleared message was the preview', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = { ...createMessage('alice@example.com', 'sent', true), stanzaId: 'uuid-sent', originId: 'uuid-sent' }
      chatStore.getState().addMessage(msg)
      expect(chatStore.getState().conversationMeta.get('alice@example.com')?.lastMessage?.stanzaId).toBe('uuid-sent')

      chatStore.getState().clearMessageStanzaId('alice@example.com', 'uuid-sent')

      const preview = chatStore.getState().conversationMeta.get('alice@example.com')?.lastMessage
      expect(preview?.id).toBe(msg.id)
      expect(preview?.stanzaId).toBeUndefined()
    })

    it('is a no-op when no message carries the given stanzaId', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = { ...createMessage('alice@example.com', 'real', false), stanzaId: 'archive-1' }
      chatStore.getState().addMessage(msg)
      vi.mocked(messageCache.updateMessage).mockClear()

      chatStore.getState().clearMessageStanzaId('alice@example.com', 'not-present')

      expect(chatStore.getState().getMessage('alice@example.com', msg.id)?.stanzaId).toBe('archive-1')
      expect(messageCache.updateMessage).not.toHaveBeenCalled()
    })
  })

  describe('getConversationLastTimestamp', () => {
    it('returns the meta lastMessage timestamp in epoch ms', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const ts = new Date('2026-05-14T09:00:00.000Z')
      chatStore.getState().addMessage({ ...createMessage('alice@example.com', 'hi', false), timestamp: ts })

      expect(chatStore.getState().getConversationLastTimestamp('alice@example.com')).toBe(ts.getTime())
    })

    it('falls back to the combined conversations map when no meta entry exists', () => {
      const ts = new Date('2026-05-14T09:00:00.000Z')
      const lastMessage = { ...createMessage('bob@example.com', 'hi', false), timestamp: ts }
      // Persist-rehydration / legacy shape: combined map populated, meta absent.
      chatStore.setState({
        conversationMeta: new Map(),
        conversations: new Map([['bob@example.com', { ...createConversation('bob@example.com'), lastMessage }]]),
      })

      expect(chatStore.getState().getConversationLastTimestamp('bob@example.com')).toBe(ts.getTime())
    })

    it('returns undefined when the conversation has no last message', () => {
      chatStore.getState().addConversation(createConversation('carol@example.com'))
      expect(chatStore.getState().getConversationLastTimestamp('carol@example.com')).toBeUndefined()
      expect(chatStore.getState().getConversationLastTimestamp('unknown@example.com')).toBeUndefined()
    })
  })

  describe('markAsRead', () => {
    it('should reset unreadCount to 0', () => {
      const conv = { ...createConversation('alice@example.com'), unreadCount: 10 }
      chatStore.getState().addConversation(conv)

      chatStore.getState().markAsRead('alice@example.com')

      expect(chatStore.getState().conversations.get('alice@example.com')?.unreadCount).toBe(0)
    })

    it('should not affect other conversations', () => {
      chatStore.getState().addConversation({ ...createConversation('alice@example.com'), unreadCount: 5 })
      chatStore.getState().addConversation({ ...createConversation('bob@example.com'), unreadCount: 3 })

      chatStore.getState().markAsRead('alice@example.com')

      expect(chatStore.getState().conversations.get('alice@example.com')?.unreadCount).toBe(0)
      expect(chatStore.getState().conversations.get('bob@example.com')?.unreadCount).toBe(3)
    })

    it('should advance the read pointer to the last message (resets new messages marker)', () => {
      // markAsRead resets unreadCount AND advances the read pointer to the
      // newest loaded message, which is what clears the "new messages" marker
      // when switching back to a conversation.
      const messageTimestamp = new Date('2025-01-10T12:00:00Z')
      chatStore.getState().addConversation({
        ...createConversation('alice@example.com'),
        unreadCount: 2,
        readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-10T10:00:00Z').getTime() }, identity: { state: 'local', messageId: 'older' } },
      })
      // Add a message so markAsRead can use its timestamp
      chatStore.getState().addMessage({
        type: 'chat',
        id: 'msg1',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello',
        timestamp: messageTimestamp,
        isOutgoing: false,
      })
      // The pointer advance now also requires viewport evidence that the
      // reader is genuinely at the live edge. Activate through the REAL store action
      // (sole caller of beginViewportGeneration) so the report lands on the current
      // generation — a raw setState would leave it stale and silently ignored.
      chatStore.getState().setActiveConversation('alice@example.com')
      reportAtLiveEdge('alice@example.com')

      chatStore.getState().markAsRead('alice@example.com')

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(0)
      // The whole position moved to msg1 — id and timestamp together.
      expect(conv?.readPointer).toMatchObject({ order: { role: 'exact', timestamp: messageTimestamp.getTime() }, identity: { state: 'local', messageId: 'msg1' } })
    })

    // Replaces 'should set lastReadAt to current time when no messages exist'
    // (#1081). There is no wall-clock read time to set any more: with nothing
    // loaded there is no message the user can be said to have read up to, and
    // inventing a position would move a forward-only floor past unseen history.
    it('should not invent a read position when no messages exist', () => {
      chatStore.getState().addConversation({ ...createConversation('alice@example.com'), unreadCount: 1 })

      chatStore.getState().markAsRead('alice@example.com')

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.unreadCount).toBe(0)
      expect(conv?.readPointer).toBeUndefined()
    })

    it('should advance the read pointer even when unreadCount is already 0', () => {
      // Bug fix: when switching to a conversation with 0 unread but a stale read
      // position, the "new messages" marker would show incorrectly
      const messageTimestamp = new Date('2025-01-10T12:00:00Z')

      chatStore.getState().addConversation({
        ...createConversation('alice@example.com'),
        unreadCount: 0, // Already read
        readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-10T10:00:00Z').getTime() }, identity: { state: 'local', messageId: 'older' } },
      })

      // Add a newer message
      chatStore.getState().addMessage({
        type: 'chat',
        id: 'msg1',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'New message',
        timestamp: messageTimestamp,
        isOutgoing: false,
      })

      // Viewport evidence for the CURRENT activation generation is now a
      // precondition of the advance (see the fixture note above).
      chatStore.getState().setActiveConversation('alice@example.com')
      reportAtLiveEdge('alice@example.com')

      // markAsRead should advance the pointer onto the new message
      chatStore.getState().markAsRead('alice@example.com')

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.readPointer).toMatchObject({ order: { role: 'exact', timestamp: messageTimestamp.getTime() }, identity: { state: 'local', messageId: 'msg1' } })
    })

    it('should not trigger state update when called twice at the same read position (regression test for infinite loop)', () => {
      // Regression test: Date objects were compared by reference (!==) instead of value (.getTime())
      // This caused infinite re-render loops because new Date() !== new Date() is always true
      const messageTimestamp = new Date('2025-01-10T12:00:00Z')
      chatStore.getState().addConversation({
        ...createConversation('alice@example.com'),
        unreadCount: 1,
      })
      chatStore.getState().addMessage({
        type: 'chat',
        id: 'msg1',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello',
        timestamp: messageTimestamp,
        isOutgoing: false,
      })

      // Viewport evidence for the CURRENT activation generation is now a
      // precondition of the advance (see the fixture note above).
      chatStore.getState().setActiveConversation('alice@example.com')
      reportAtLiveEdge('alice@example.com')

      // First call - should update state (unreadCount > 0)
      chatStore.getState().markAsRead('alice@example.com')
      const convAfterFirst = chatStore.getState().conversations.get('alice@example.com')
      expect(convAfterFirst?.unreadCount).toBe(0)
      expect(convAfterFirst?.readPointer).toMatchObject({ order: { role: 'exact', timestamp: messageTimestamp.getTime() }, identity: { state: 'local', messageId: 'msg1' } })

      // Capture conversation reference after first markAsRead
      const conversationsMapAfterFirst = chatStore.getState().conversations

      // Second call - should NOT update conversations (same timestamp, already read)
      chatStore.getState().markAsRead('alice@example.com')
      const conversationsMapAfterSecond = chatStore.getState().conversations

      // Conversations Map reference should be the same (no unnecessary update)
      // This prevents infinite re-render loops in React when using selectors
      expect(conversationsMapAfterSecond).toBe(conversationsMapAfterFirst)

      // Conversation object should also be the same reference
      const convAfterSecond = chatStore.getState().conversations.get('alice@example.com')
      expect(convAfterSecond).toBe(convAfterFirst)
    })

    // Was 'should handle lastReadAt as string (after JSON deserialization from
    // persist middleware)'. The hazard survives #1081 — a read pointer riding
    // inside conversationMeta still goes through a plain JSON.stringify, so its
    // timestamp lands on disk as an ISO string — but the tolerance now lives in
    // one place, deserializeState, instead of at every comparison site. Pinned
    // here at the restore boundary: nothing downstream can meet a string.
    it('normalizes a persisted string-timestamp read pointer back to a Date', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const persisted = localStorageMock.setItem.mock.calls[localStorageMock.setItem.mock.calls.length - 1][1]
      const payload = JSON.parse(persisted)
      // What JSON.stringify actually writes for a `Date` inside the meta blob.
      payload.state.conversationMeta[0][1].readPointer = {
        messageId: 'msg1',
        timestamp: '2025-01-10T10:00:00.000Z',
      }

      chatStore.setState({ conversations: new Map(), conversationMeta: new Map(), conversationEntities: new Map() })
      localStorageMock._store['xmpp-chat-storage'] = JSON.stringify(payload)
      localStorageMock.getItem.mockImplementation((key: string) => localStorageMock._store[key] || null)
      await chatStore.persist.rehydrate()

      const pointer = chatStore.getState().conversationMeta.get('alice@example.com')?.readPointer
      expect(typeof pointer?.order.timestamp).toBe('number')
      expect(pointer).toEqual({ order: { role: 'floor', timestamp: new Date('2025-01-10T10:00:00.000Z').getTime() }, identity: { state: 'local', messageId: 'msg1' } })
    })

    it('places the new-messages divider from the read pointer timestamp in setActiveConversation', () => {
      // Was 'should handle lastReadAt as string in setActiveConversation'. The
      // divider still derives from a read TIME when the position's message is
      // not in the loaded slice — that time is now the pointer's own.
      const newMessageTimestamp = new Date('2025-01-10T12:00:00Z')

      chatStore.setState((state) => {
        const newConversations = new Map(state.conversations)
        newConversations.set('alice@example.com', {
          id: 'alice@example.com',
          name: 'Alice',
          type: 'chat',
          unreadCount: 1,
          // Position resolved elsewhere (deep in history, not in this slice)
          readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-10T10:00:00.000Z').getTime() }, identity: { state: 'local', messageId: 'msg-older' } },
        })
        const newMessages = new Map(state.messages)
        newMessages.set('alice@example.com', [{
          type: 'chat',
          id: 'msg1',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'New message',
          timestamp: newMessageTimestamp,
          isOutgoing: false,
        }])
        return { conversations: newConversations, messages: newMessages }
      })

      expect(() => {
        chatStore.getState().setActiveConversation('alice@example.com')
      }).not.toThrow()

      // The message is after the read pointer's timestamp → divider on it
      expect(chatStore.getState().firstNewMessageMarkers.get('alice@example.com')).toEqual({ id:'msg1' })
    })
  })

  describe('markReadToNewest', () => {
    it('advances the pointer to the newest message, zeroes unread, clears the divider', () => {
      const conversationId = 'alice@example.com'
      chatStore.getState().addConversation({
        ...createConversation(conversationId),
        unreadCount: 2,
        readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-10T10:00:00Z').getTime() }, identity: { state: 'local', messageId: 'm1' } },
      })
      chatStore.getState().addMessage({
        type: 'chat', id: 'm1', stanzaId: undefined, originId: undefined, conversationId, from: conversationId, body: 'first',
        timestamp: new Date('2025-01-10T10:00:00Z'), isOutgoing: false,
      })
      chatStore.getState().addMessage({
        type: 'chat', id: 'm2', stanzaId: undefined, originId: undefined, conversationId, from: conversationId, body: 'second',
        timestamp: new Date('2025-01-10T10:01:00Z'), isOutgoing: false,
      })
      chatStore.getState().addMessage({
        type: 'chat', id: 'm3', stanzaId: undefined, originId: undefined, conversationId, from: conversationId, body: 'third',
        timestamp: new Date('2025-01-10T10:02:00Z'), isOutgoing: false,
      })
      chatStore.setState((state) => {
        const newMarkers = new Map(state.firstNewMessageMarkers)
        newMarkers.set(conversationId, { id: 'm2' })
        return { firstNewMessageMarkers: newMarkers }
      })

      chatStore.getState().markReadToNewest(conversationId)

      const meta = chatStore.getState().conversationMeta.get(conversationId)
      expect(meta?.readPointer?.identity.messageId).toBe('m3')
      expect(meta?.unreadCount).toBe(0)
      expect(chatStore.getState().firstNewMessageMarkers.has(conversationId)).toBe(false)
    })

    it('is a no-op (same Map references) when the conversation is already read to newest', () => {
      const conversationId = 'alice@example.com'
      chatStore.getState().addConversation({
        ...createConversation(conversationId),
        unreadCount: 2,
        readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-10T10:00:00Z').getTime() }, identity: { state: 'local', messageId: 'm1' } },
      })
      chatStore.getState().addMessage({
        type: 'chat', id: 'm1', stanzaId: undefined, originId: undefined, conversationId, from: conversationId, body: 'first',
        timestamp: new Date('2025-01-10T10:00:00Z'), isOutgoing: false,
      })
      chatStore.getState().addMessage({
        type: 'chat', id: 'm2', stanzaId: undefined, originId: undefined, conversationId, from: conversationId, body: 'second',
        timestamp: new Date('2025-01-10T10:01:00Z'), isOutgoing: false,
      })
      chatStore.getState().addMessage({
        type: 'chat', id: 'm3', stanzaId: undefined, originId: undefined, conversationId, from: conversationId, body: 'third',
        timestamp: new Date('2025-01-10T10:02:00Z'), isOutgoing: false,
      })
      chatStore.setState((state) => {
        const newMarkers = new Map(state.firstNewMessageMarkers)
        newMarkers.set(conversationId, { id: 'm2' })
        return { firstNewMessageMarkers: newMarkers }
      })

      // First call actually advances the pointer and clears the divider.
      chatStore.getState().markReadToNewest(conversationId)

      const { conversationMeta, conversations } = chatStore.getState()

      // Second call: conversation is already fully read, nothing should change.
      chatStore.getState().markReadToNewest(conversationId)

      const stateAfter = chatStore.getState()
      expect(stateAfter.conversationMeta).toBe(conversationMeta)
      expect(stateAfter.conversations).toBe(conversations)
    })
  })

  describe('hasConversation', () => {
    it('should return true for existing conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      expect(chatStore.getState().hasConversation('alice@example.com')).toBe(true)
    })

    it('should return false for non-existing conversation', () => {
      expect(chatStore.getState().hasConversation('unknown@example.com')).toBe(false)
    })
  })

  describe('reset', () => {
    it('should clear all state', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hello'))
      chatStore.getState().setActiveConversation('alice@example.com')

      chatStore.getState().reset()

      const state = chatStore.getState()
      expect(state.conversations.size).toBe(0)
      expect(state.messages.size).toBe(0)
      expect(state.activeConversationId).toBeNull()
    })

    it('should clear localStorage', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      chatStore.getState().reset()

      expect(localStorageMock.removeItem).toHaveBeenCalledWith('xmpp-chat-storage')
    })
  })

  describe('switchAccount', () => {
    it('restores a newer queued draft during a rapid account round trip before the retry writes', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const first = 'alice@example.com'
        const second = 'carol@example.com'
        const conversation = 'bob@example.com'
        const key = `xmpp-chat-storage:${first}`
        const draftOnDisk = () => new Map(JSON.parse(localStorage.getItem(key)!).state.drafts).get(conversation)
        setStorageScopeJid(first)
        chatStore.getState().switchAccount(first)
        chatStore.getState().setDraft(conversation, 'Meet at the station')
        flushKey(key)
        localStorageMock.setItem.mockImplementationOnce(() => { throw new Error('Storage unavailable') })
        chatStore.getState().setDraft(conversation, 'Meet at the front entrance')

        setStorageScopeJid(second)
        chatStore.getState().switchAccount(second)
        expect(chatStore.getState().getDraft(conversation)).toBe('')
        chatStore.getState().setDraft(conversation, 'Bring the printed tickets')
        setStorageScopeJid(first)
        chatStore.getState().switchAccount(first)
        expect(draftOnDisk()).toBe('Meet at the station')
        expect(chatStore.getState().getDraft(conversation)).toBe('Meet at the front entrance')
        vi.advanceTimersByTime(1000)
        expect(draftOnDisk()).toBe('Meet at the front entrance')
      } finally {
        _resetForTesting()
        vi.useRealTimers()
      }
    })

    it.each(['account round trip', 'persist rehydrate'] as const)('restores saved drafts and unread when a queued snapshot cannot serialize during %s', async reload => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const account = 'alice@example.com'
        const other = 'carol@example.com'
        const conversation = 'bob@example.com'
        const key = `xmpp-chat-storage:${account}`
        const savedDraft = 'Meet at the station'
        const savedUnread = 2
        setStorageScopeJid(account)
        chatStore.getState().switchAccount(account)
        chatStore.getState().addConversation({ ...createConversation(conversation), unreadCount: savedUnread })
        chatStore.getState().setDraft(conversation, savedDraft)
        flushKey(key)
        const saved = localStorage.getItem(key)
        expect(saved).not.toBeNull()

        const lastMessage = {
          ...createMessage(conversation, 'Use the front entrance'),
          toJSON() { throw new Error('Cannot serialize the latest preview') },
        }
        chatStore.getState().addConversation({ ...createConversation(conversation), unreadCount: 3, lastMessage })
        expect(localStorage.getItem(key)).toBe(saved)

        if (reload === 'account round trip') {
          setStorageScopeJid(other)
          chatStore.getState().switchAccount(other)
          setStorageScopeJid(account)
          chatStore.getState().switchAccount(account)
        } else {
          await chatStore.persist.rehydrate()
        }

        expect(chatStore.getState().getDraft(conversation)).toBe(savedDraft)
        expect(chatStore.getState().conversations.get(conversation)?.unreadCount).toBe(savedUnread)
        expect(localStorage.getItem(key)).toBe(saved)
        expect(localStorageMock.removeItem).not.toHaveBeenCalledWith(key)
      } finally {
        _resetForTesting()
        vi.useRealTimers()
      }
    })

    it.each(['writable', 'rejecting writes'] as const)('leaves the destination snapshot untouched after a rejected read while storage is %s', async storage => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const getItem = localStorageMock.getItem.getMockImplementation()!
      const setItem = localStorageMock.setItem.getMockImplementation()!
      try {
        const source = 'alice@example.com'
        const destination = 'carol@example.com'
        const conversation = 'bob@example.com'
        const cleared = 'beatrice@example.com'
        const added = 'benvolio@example.com'
        const key = `xmpp-chat-storage:${destination}`
        const draft = 'Bring the printed tickets'
        setStorageScopeJid(destination)
        chatStore.getState().switchAccount(destination)
        chatStore.getState().addConversation({ ...createConversation(conversation), unreadCount: 2 })
        chatStore.getState().setDraft(conversation, draft)
        chatStore.getState().setDraft(cleared, 'Leave the tickets at the desk')
        flushKey(key)
        const saved = getItem(key)
        expect(saved).not.toBeNull()
        setStorageScopeJid(source)
        chatStore.getState().switchAccount(source)
        chatStore.getState().setDraft(conversation, 'Meet at the station')

        let rejectedReads = 0
        localStorageMock.getItem.mockImplementation(item => {
          if (item === key) {
            rejectedReads++
            throw new Error('Destination snapshot unavailable')
          }
          return getItem(item)
        })
        let writeUnavailable = storage === 'rejecting writes'
        localStorageMock.setItem.mockImplementation((item, value) => {
          if (item === key && writeUnavailable) throw new Error('Destination write unavailable')
          setItem(item, value)
        })
        setStorageScopeJid(destination)
        chatStore.getState().switchAccount(destination)
        expect(chatStore.getState().getDraft(conversation)).toBe('')
        expect(chatStore.getState().conversations.has(conversation)).toBe(false)
        expect(getItem(key)).toBe(saved)
        expect(rejectedReads).toBe(1)

        writeUnavailable = false
        vi.advanceTimersByTime(1000)
        expect(getItem(key)).toBe(saved)
        expect(rejectedReads).toBe(2)
        chatStore.getState().setDraft(added, 'Bring a map')
        if (storage === 'writable') chatStore.getState().clearDraft(cleared)
        else chatStore.getState().setDraft(cleared, ' ')
        vi.advanceTimersByTime(1000)
        expect(getItem(key)).toBe(saved)
        expect(rejectedReads).toBe(2)

        localStorageMock.getItem.mockImplementation(getItem)
        if (storage === 'writable') await chatStore.persist.rehydrate()
        else chatStore.getState().switchAccount(destination)
        expect(chatStore.getState().getDraft(conversation)).toBe(draft)
        expect(chatStore.getState().getDraft(added)).toBe('Bring a map')
        expect(chatStore.getState().getDraft(cleared)).toBe('')
        expect(chatStore.getState().conversations.get(conversation)?.unreadCount).toBe(2)
        flushKey(key)
        expect(new Map(JSON.parse(getItem(key)!).state.drafts)).toEqual(new Map([[conversation, draft], [added, 'Bring a map']]))
      } finally {
        localStorageMock.getItem.mockImplementation(getItem)
        localStorageMock.setItem.mockImplementation(setItem)
        _resetForTesting()
        vi.useRealTimers()
      }
    })

    it('should load account-scoped conversations and drafts', () => {
      const aliceState = JSON.stringify({
        state: {
          conversations: [['alice@example.com', { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }]],
          archivedConversations: [],
          drafts: [['alice@example.com', 'Alice draft']],
        },
      })
      localStorageMock._store['xmpp-chat-storage:alice@example.com'] = aliceState

      setStorageScopeJid('alice@example.com')
      chatStore.getState().switchAccount('alice@example.com')

      expect(chatStore.getState().conversations.has('alice@example.com')).toBe(true)
      expect(chatStore.getState().getDraft('alice@example.com')).toBe('Alice draft')
    })

    it('round-trips a flat legacy pending-retraction record', () => {
      const pending = {
        targetId: 'archive-1',
        actorJid: 'alice@example.com',
        retractedAt: 1_750_000_000_000,
      }
      localStorageMock._store['xmpp-chat-storage:alice@example.com'] = JSON.stringify({
        state: {
          conversations: [],
          archivedConversations: [],
          drafts: [],
          pendingRetractions: [['alice@example.com', [pending]]],
        },
      })

      setStorageScopeJid('alice@example.com')
      chatStore.getState().switchAccount('alice@example.com')
      expect(chatStore.getState().pendingRetractions.get('alice@example.com')).toEqual([pending])

      chatStore.getState().setDraft('alice@example.com', 'flush')
      flushThrottledStorage()
      const stored = JSON.parse(localStorageMock._store['xmpp-chat-storage:alice@example.com'])
      expect(stored.state.pendingRetractions).toEqual([['alice@example.com', [pending]]])
    })

    it('should clear in-memory state when switching to an account without saved data', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setDraft('alice@example.com', 'local draft')

      // The mutations above left a pending throttled write for the bare key.
      // Dropping it (not just the on-disk copy) is what makes "no saved data
      // anywhere" true — otherwise switchAccount's flush would resurrect it
      // into the legacy-migration path below.
      _resetForTesting()
      localStorageMock.removeItem('xmpp-chat-storage')
      setStorageScopeJid('bob@example.com')
      chatStore.getState().switchAccount('bob@example.com')

      expect(chatStore.getState().conversations.size).toBe(0)
      expect(chatStore.getState().drafts.size).toBe(0)
    })

    it('should migrate only conversation lists from legacy storage', () => {
      const legacyData = JSON.stringify({
        state: {
          conversations: [
            ['alice@example.com', { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }],
            ['bob@example.com', { id: 'bob@example.com', name: 'Bob', type: 'chat', unreadCount: 0 }],
          ],
          archivedConversations: ['bob@example.com'],
          drafts: [['alice@example.com', 'legacy draft should not migrate']],
        },
      })
      localStorageMock._store['xmpp-chat-storage'] = legacyData

      setStorageScopeJid('me@example.com')
      chatStore.getState().switchAccount('me@example.com')

      // Legacy key should be consumed after successful migration
      expect(localStorageMock._store['xmpp-chat-storage']).toBeUndefined()
      expect(localStorageMock._store['xmpp-chat-storage:me@example.com']).toBeDefined()

      // Conversation lists should be restored
      expect(chatStore.getState().conversations.has('alice@example.com')).toBe(true)
      expect(chatStore.getState().conversations.has('bob@example.com')).toBe(true)
      expect(chatStore.getState().archivedConversations.has('bob@example.com')).toBe(true)

      // Drafts are intentionally not migrated
      expect(chatStore.getState().drafts.size).toBe(0)
      expect(chatStore.getState().getDraft('alice@example.com')).toBe('')
    })
  })

  describe('persistence', () => {
    it('should serialize conversation Maps to arrays', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com', 'Alice'))
      chatStore.getState().addConversation(createConversation('bob@example.com', 'Bob'))
      // This test means to observe the final persisted blob, not a mid-burst write.
      flushThrottledStorage()

      // Check localStorage was called with serialized data
      expect(localStorageMock.setItem).toHaveBeenCalled()

      const lastCall = localStorageMock.setItem.mock.calls[localStorageMock.setItem.mock.calls.length - 1]
      const stored = JSON.parse(lastCall[1])

      // Should be arrays of tuples, not Maps
      expect(Array.isArray(stored.state.conversationEntities)).toBe(true)
      expect(stored.state.conversationEntities.length).toBe(2)
      expect(Array.isArray(stored.state.conversationMeta)).toBe(true)
      expect(stored.state.conversationMeta.length).toBe(2)
    })

    // The compat map is a view over the two maps above — `deserializeState`
    // rebuilds it on load — so persisting it wrote the same data twice and
    // doubled the cost of every write.
    it('does not persist the conversations compat map', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com', 'Alice'))

      const lastCall = localStorageMock.setItem.mock.calls[localStorageMock.setItem.mock.calls.length - 1]
      expect('conversations' in JSON.parse(lastCall[1]).state).toBe(false)
    })

    // The compat map has to come back on rehydrate even though nothing wrote
    // it, and it has to be exactly the entity/meta merge.
    it('rebuilds the compat map on rehydrate from entities and meta alone', async () => {
      const conv = { ...createConversation('alice@example.com', 'Alice'), unreadCount: 4 }
      chatStore.getState().addConversation(conv)
      const persisted = localStorageMock.setItem.mock.calls[localStorageMock.setItem.mock.calls.length - 1][1]

      chatStore.setState({ conversations: new Map(), conversationMeta: new Map(), conversationEntities: new Map() })
      localStorageMock._store['xmpp-chat-storage'] = persisted
      localStorageMock.getItem.mockImplementation((key: string) => localStorageMock._store[key] || null)
      await chatStore.persist.rehydrate()

      const state = chatStore.getState()
      const restored = state.conversations.get('alice@example.com')
      expect(restored).toBeDefined()
      expect(restored).toEqual({
        ...state.conversationEntities.get('alice@example.com'),
        ...state.conversationMeta.get('alice@example.com'),
      })
      expect(restored?.name).toBe('Alice')
      expect(restored?.unreadCount).toBe(4)
    })

    // A blob written before the entity/meta split carries only `conversations`.
    // Dropping the field from what we WRITE must not stop us READING those.
    it('still restores a legacy blob that carries only the conversations map', async () => {
      chatStore.setState({ conversations: new Map(), conversationMeta: new Map(), conversationEntities: new Map() })
      localStorageMock._store['xmpp-chat-storage'] = JSON.stringify({
        state: {
          conversations: [
            ['alice@example.com', { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 2 }],
          ],
          archivedConversations: [],
        },
      })
      localStorageMock.getItem.mockImplementation((key: string) => localStorageMock._store[key] || null)
      await chatStore.persist.rehydrate()

      const state = chatStore.getState()
      expect(state.conversations.get('alice@example.com')?.name).toBe('Alice')
      expect(state.conversationEntities.get('alice@example.com')?.name).toBe('Alice')
      expect(state.conversationMeta.get('alice@example.com')?.unreadCount).toBe(2)
    })

    it('should NOT serialize messages to localStorage (they are in IndexedDB)', () => {
      // Messages are stored in IndexedDB now, not localStorage
      // The localStorage persistence only stores conversations metadata
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hello'))
      // This test means to observe the final persisted blob, not a mid-burst
      // write coalesced away by the throttle.
      flushThrottledStorage()

      const lastCall = localStorageMock.setItem.mock.calls[localStorageMock.setItem.mock.calls.length - 1]
      const stored = JSON.parse(lastCall[1])

      // Messages should not be in localStorage (they're in IndexedDB)
      expect(stored.state.messages).toBeUndefined()
    })

    it('should store messages in memory (display buffer) without localStorage limit', () => {
      // Messages are stored in memory for display, with a high limit (5000)
      // This test verifies we can store more than the old 100 message limit
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      // Add 500 messages (was limited to 100 before, now can go up to 5000)
      for (let i = 0; i < 500; i++) {
        chatStore.getState().addMessage(createMessage('alice@example.com', `Message ${i}`))
      }

      // All 500 messages should be in memory
      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(500)
    })

    it('should serialize conversation with lastMessage', () => {
      // Note: lastMessage is stored on the conversation and updated when messages are added
      // This avoids subscribing to the entire messagesMap in useChat which causes render loops
      const conv = createConversation('alice@example.com')
      chatStore.getState().addConversation(conv)

      const originalDate = new Date('2024-01-15T10:30:00Z')
      const msg: Message = {
        type: 'chat',
        id: 'test-msg',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Test',
        timestamp: originalDate,
        isOutgoing: false,
      }
      chatStore.getState().addMessage(msg)
      // This test means to observe the final persisted blob, not a mid-burst write.
      flushThrottledStorage()

      // Get the serialized data
      const lastCall = localStorageMock.setItem.mock.calls[localStorageMock.setItem.mock.calls.length - 1]
      const serialized = lastCall[1]

      // The persist middleware serializes the conversation
      const parsed = JSON.parse(serialized)

      // The preview rides in conversationMeta — the only persisted carrier.
      const metaData = parsed.state.conversationMeta.find(
        ([id]: [string, unknown]) => id === 'alice@example.com'
      )
      expect(metaData).toBeDefined()
      expect(metaData[1].lastMessage).toBeDefined()
      expect(metaData[1].lastMessage.id).toBe('test-msg')
      expect(metaData[1].lastMessage.body).toBe('Test')
    })

    // Deserialization used to zero the count, so a cold start flashed empty
    // badges until something recomputed them (#1081). The persisted count is
    // now what paints first.
    it('keeps the persisted unreadCount when deserializing', async () => {
      const conv = { ...createConversation('alice@example.com'), unreadCount: 5 }
      chatStore.getState().addConversation(conv)

      // The serialized data carries the count...
      const persisted = localStorageMock.setItem.mock.calls[localStorageMock.setItem.mock.calls.length - 1][1]
      expect(JSON.parse(persisted).state.conversationMeta[0][1].unreadCount).toBe(5)

      // ...and the restore keeps it. (Clearing the store re-persists an empty
      // payload, so the captured one has to be put back before rehydrating.)
      chatStore.setState({ conversations: new Map(), conversationMeta: new Map(), conversationEntities: new Map() })
      localStorageMock._store['xmpp-chat-storage'] = persisted
      localStorageMock.getItem.mockImplementation((key: string) => localStorageMock._store[key] || null)
      await chatStore.persist.rehydrate()

      expect(chatStore.getState().conversations.get('alice@example.com')?.unreadCount).toBe(5)
      expect(chatStore.getState().conversationMeta.get('alice@example.com')?.unreadCount).toBe(5)
    })

    it('removes a corrupt snapshot read from localStorage on rehydrate', async () => {
      const key = 'xmpp-chat-storage'
      localStorageMock._store[key] = '{"state":{"conversationMeta":'

      await chatStore.persist.rehydrate()

      expect(localStorage.getItem(key)).toBeNull()
    })

    it('leaves the saved snapshot in place when localStorage cannot read it', async () => {
      const key = 'xmpp-chat-storage'
      const conversation = 'bob@example.com'
      chatStore.getState().setDraft(conversation, 'Meet at the station')
      const saved = localStorage.getItem(key)
      expect(saved).not.toBeNull()
      localStorageMock.getItem.mockImplementationOnce(() => { throw new Error('Storage unavailable') })

      await chatStore.persist.rehydrate()

      expect(localStorage.getItem(key)).toBe(saved)
      expect(localStorageMock.removeItem).not.toHaveBeenCalledWith(key)
    })

    it('should handle missing localStorage data', () => {
      localStorageMock.getItem.mockReturnValueOnce(null)

      // Should work fine with no stored data
      const state = chatStore.getState()
      expect(state.conversations.size).toBe(0)
    })

    it('should store messages in array with proper Date timestamps', () => {
      // Note: lastMessage is now derived from messages array in useChat hook (like rooms)
      // Messages are stored in IndexedDB, not localStorage, but we verify in-memory behavior
      const conv = createConversation('alice@example.com')
      chatStore.getState().addConversation(conv)

      const originalDate = new Date('2024-01-15T10:30:00Z')
      const msg: Message = {
        type: 'chat',
        id: 'test-msg',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Test',
        timestamp: originalDate,
        isOutgoing: false,
      }
      chatStore.getState().addMessage(msg)

      // Verify message is in the array with proper Date timestamp
      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.length).toBe(1)
      expect(messages?.[0].timestamp).toBeInstanceOf(Date)
      expect(messages?.[0].timestamp.getTime()).toBe(originalDate.getTime())
      // Most importantly: getTime() should return a valid number, not NaN
      expect(Number.isNaN(messages?.[0].timestamp.getTime())).toBe(false)
    })

    it('should NOT persist activeConversationId (not stored or always null)', () => {
      // This test prevents regression of the dual-persistence bug where
      // activeConversationId was persisted in both chatStore (localStorage)
      // and ChatLayout's session storage, causing unread badge issues.
      // See: ChatLayout manages activeConversationId via ViewStateData.
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')
      // This test means to observe the final persisted blob, not a mid-burst
      // write coalesced away by the throttle.
      flushThrottledStorage()

      // Verify the store has the active conversation set
      expect(chatStore.getState().activeConversationId).toBe('alice@example.com')

      // Get the serialized data
      const lastCall = localStorageMock.setItem.mock.calls[localStorageMock.setItem.mock.calls.length - 1]
      const stored = JSON.parse(lastCall[1])

      // activeConversationId should NOT be the current value - either null, undefined, or not present
      // The key point is that 'alice@example.com' should NOT be persisted
      expect(stored.state.activeConversationId).not.toBe('alice@example.com')
      // It should be falsy (null or undefined)
      expect(stored.state.activeConversationId).toBeFalsy()
    })

    it('should always deserialize activeConversationId as null', () => {
      // Even if old localStorage data has activeConversationId set (legacy),
      // deserialize should return null to prevent stale values
      const legacySerializedData = JSON.stringify({
        state: {
          conversations: [['alice@example.com', { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }]],
          messages: [],
          activeConversationId: 'alice@example.com', // Legacy: this was persisted before
          archivedConversations: [],
        },
      })

      // Simulate loading from localStorage with legacy data
      localStorageMock._store['xmpp-chat-storage'] = legacySerializedData
      localStorageMock.getItem.mockReturnValue(legacySerializedData)

      // Reset and reload store (simulating page refresh)
      chatStore.persist.rehydrate()

      // activeConversationId should be null regardless of legacy stored value
      expect(chatStore.getState().activeConversationId).toBeNull()
    })
  })

  describe('groupchat conversations', () => {
    it('should handle groupchat type conversations', () => {
      const groupConv: Conversation = {
        id: 'room@conference.example.com',
        name: 'Team Chat',
        type: 'groupchat',
        unreadCount: 0,
      }

      chatStore.getState().addConversation(groupConv)

      const stored = chatStore.getState().conversations.get('room@conference.example.com')
      expect(stored?.type).toBe('groupchat')
    })
  })

  describe('updateReactions (XEP-0444)', () => {
    it('should add reactions to a message', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['👍'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({ '👍': ['bob@example.com'] })
    })

    it('should find message by origin-id when a reaction references the sender id', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg: Message = {
        ...createMessage('alice@example.com', 'Hello!'),
        id: 'rewritten-id',
        originId: 'sender-origin-uuid',
      }
      chatStore.getState().addMessage(msg)

      // XEP-0444: a 1:1 reaction references the origin-id when present.
      chatStore.getState().updateReactions('alice@example.com', 'sender-origin-uuid', 'bob@example.com', ['👍'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({ '👍': ['bob@example.com'] })
    })

    it('should add multiple reactions from same user', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['👍', '❤️'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({
        '👍': ['bob@example.com'],
        '❤️': ['bob@example.com'],
      })
    })

    it('should aggregate reactions from multiple users', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['👍'])
      chatStore.getState().updateReactions('alice@example.com', msg.id, 'charlie@example.com', ['👍'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({
        '👍': ['bob@example.com', 'charlie@example.com'],
      })
    })

    it('should replace previous reactions when user sends new set', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      // Bob reacts with thumbs up
      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['👍'])
      // Bob changes reaction to heart
      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['❤️'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({ '❤️': ['bob@example.com'] })
    })

    it('should remove all reactions when user sends empty array', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['👍'])
      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', [])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toBeUndefined()
    })

    it('should handle removing one user while keeping others', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['👍'])
      chatStore.getState().updateReactions('alice@example.com', msg.id, 'charlie@example.com', ['👍'])
      // Bob removes reaction
      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', [])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({ '👍': ['charlie@example.com'] })
    })

    it('should not modify state if conversation does not exist', () => {
      chatStore.getState().updateReactions('nonexistent@example.com', 'msg-id', 'bob@example.com', ['👍'])

      const messages = chatStore.getState().messages.get('nonexistent@example.com')
      expect(messages).toBeUndefined()
    })

    it('should fall back to the durable cache when the conversation is not active (messages evicted from RAM)', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('carol@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      // Switch away from alice's conversation — deactivation evicts her
      // resident messages array, mirroring what happens when a reaction
      // arrives for a conversation that isn't the active one.
      chatStore.getState().setActiveConversation('alice@example.com')
      chatStore.getState().setActiveConversation('carol@example.com')
      expect(chatStore.getState().messages.get('alice@example.com')).toBeUndefined()

      vi.mocked(messageCache.updateMessageReactions).mockClear()
      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['👍'])

      // Conversation-scoped: the chat cache resolves the reference through the
      // shared ladder, which repeats across conversations without that scope.
      expect(messageCache.updateMessageReactions).toHaveBeenCalledWith('chat', 'alice@example.com', msg.id, 'bob@example.com', ['👍'], undefined, expect.any(Number), undefined)
      // No resident array to update — the reaction lands in the cache only,
      // to be picked up next time the conversation is activated.
      expect(chatStore.getState().messages.get('alice@example.com')).toBeUndefined()
    })

    it('should not modify state if message does not exist', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      chatStore.getState().updateReactions('alice@example.com', 'wrong-msg-id', 'bob@example.com', ['👍'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toBeUndefined()
    })

    it('should handle emoji reactions correctly', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      chatStore.getState().addMessage(msg)

      chatStore.getState().updateReactions('alice@example.com', msg.id, 'bob@example.com', ['🎉', '🔥', '💯'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({
        '🎉': ['bob@example.com'],
        '🔥': ['bob@example.com'],
        '💯': ['bob@example.com'],
      })
    })

    it('should find message by stanzaId when reaction references server-assigned ID', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      msg.stanzaId = 'server-stanza-id-123'
      chatStore.getState().addMessage(msg)

      // Reaction references the stanzaId (as other clients like Gajim may do)
      chatStore.getState().updateReactions('alice@example.com', 'server-stanza-id-123', 'bob@example.com', ['👍'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({ '👍': ['bob@example.com'] })
    })

    it('should replace reactions when referenced by stanzaId', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const msg = createMessage('alice@example.com', 'Hello!')
      msg.stanzaId = 'server-stanza-id-456'
      chatStore.getState().addMessage(msg)

      // First reaction via stanzaId
      chatStore.getState().updateReactions('alice@example.com', 'server-stanza-id-456', 'bob@example.com', ['👍'])
      // Bob changes reaction (still via stanzaId)
      chatStore.getState().updateReactions('alice@example.com', 'server-stanza-id-456', 'bob@example.com', ['❤️'])

      const messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[0].reactions).toEqual({ '❤️': ['bob@example.com'] })
    })
  })

  describe('draft management', () => {
    beforeEach(() => {
      // Reset drafts state
      chatStore.setState({ drafts: new Map() })
      // Same gotcha as the outer beforeEach: this setState opened a throttle
      // window via the persist adapter. Close it so each test's first
      // mutation takes the leading edge instead of being coalesced behind it.
      _resetForTesting()
    })

    it('should save a draft for a conversation', () => {
      chatStore.getState().setDraft('alice@example.com', 'Hello, this is my draft')

      expect(chatStore.getState().getDraft('alice@example.com')).toBe('Hello, this is my draft')
    })

    it('should return empty string for conversation without draft', () => {
      expect(chatStore.getState().getDraft('nonexistent@example.com')).toBe('')
    })

    it('should update existing draft when setting new text', () => {
      chatStore.getState().setDraft('alice@example.com', 'First draft')
      chatStore.getState().setDraft('alice@example.com', 'Updated draft')

      expect(chatStore.getState().getDraft('alice@example.com')).toBe('Updated draft')
    })

    it('should maintain separate drafts for different conversations', () => {
      chatStore.getState().setDraft('alice@example.com', 'Message for Alice')
      chatStore.getState().setDraft('bob@example.com', 'Message for Bob')
      chatStore.getState().setDraft('charlie@example.com', 'Message for Charlie')

      expect(chatStore.getState().getDraft('alice@example.com')).toBe('Message for Alice')
      expect(chatStore.getState().getDraft('bob@example.com')).toBe('Message for Bob')
      expect(chatStore.getState().getDraft('charlie@example.com')).toBe('Message for Charlie')
    })

    it('should delete draft when setting empty string', () => {
      chatStore.getState().setDraft('alice@example.com', 'Some text')
      chatStore.getState().setDraft('alice@example.com', '')

      const state = chatStore.getState()
      expect(state.drafts.has('alice@example.com')).toBe(false)
      expect(state.getDraft('alice@example.com')).toBe('')
    })

    it('should delete draft when setting whitespace-only string', () => {
      chatStore.getState().setDraft('alice@example.com', 'Some text')
      chatStore.getState().setDraft('alice@example.com', '   ')

      const state = chatStore.getState()
      expect(state.drafts.has('alice@example.com')).toBe(false)
    })

    it('should clear draft for a specific conversation', () => {
      chatStore.getState().setDraft('alice@example.com', 'Draft for Alice')
      chatStore.getState().setDraft('bob@example.com', 'Draft for Bob')

      chatStore.getState().clearDraft('alice@example.com')

      expect(chatStore.getState().getDraft('alice@example.com')).toBe('')
      expect(chatStore.getState().getDraft('bob@example.com')).toBe('Draft for Bob')
    })

    it('should not throw when clearing non-existent draft', () => {
      expect(() => {
        chatStore.getState().clearDraft('nonexistent@example.com')
      }).not.toThrow()
    })

    it('should clear all drafts on reset', () => {
      chatStore.getState().setDraft('alice@example.com', 'Draft for Alice')
      chatStore.getState().setDraft('bob@example.com', 'Draft for Bob')

      chatStore.getState().reset()

      expect(chatStore.getState().getDraft('alice@example.com')).toBe('')
      expect(chatStore.getState().getDraft('bob@example.com')).toBe('')
      expect(chatStore.getState().drafts.size).toBe(0)
    })

    it('should preserve drafts when switching active conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))
      chatStore.getState().setDraft('alice@example.com', 'Draft for Alice')

      // Switch active conversation
      chatStore.getState().setActiveConversation('bob@example.com')

      // Draft should still be preserved for Alice
      expect(chatStore.getState().getDraft('alice@example.com')).toBe('Draft for Alice')
    })

    it('should persist drafts to localStorage', () => {
      chatStore.getState().setDraft('alice@example.com', 'Persistent draft')

      // Get the serialized data
      const calls = localStorageMock.setItem.mock.calls
      expect(calls.length).toBeGreaterThan(0)

      const lastCall = calls[calls.length - 1]
      const stored = JSON.parse(lastCall[1])

      // Drafts should be in the persisted state as array of tuples
      expect(stored.state.drafts).toBeDefined()
      expect(Array.isArray(stored.state.drafts)).toBe(true)
      expect(stored.state.drafts).toContainEqual(['alice@example.com', 'Persistent draft'])
    })

    it('should restore drafts from localStorage after rehydration', async () => {
      // Reset all mocks to clear any mockReturnValueOnce calls from previous tests
      localStorageMock.getItem.mockReset()
      localStorageMock.setItem.mockReset()
      localStorageMock.removeItem.mockReset()
      localStorageMock.clear.mockReset()

      // Ensure clean state before test
      chatStore.setState({
        conversations: new Map(),
        messages: new Map(),
        activeConversationId: null,
        archivedConversations: new Set(),
        drafts: new Map(),
        mamQueryStates: new Map(),
      })

      // Set up drafts in localStorage
      const storedData = JSON.stringify({
        state: {
          conversations: [],
          archivedConversations: [],
          drafts: [
            ['alice@example.com', 'Draft for Alice'],
            ['bob@example.com', 'Draft for Bob'],
          ],
        },
      })
      // Set the internal store AND provide a fresh mock implementation
      localStorageMock._store['xmpp-chat-storage'] = storedData
      localStorageMock.getItem.mockImplementation((key: string) =>
        localStorageMock._store[key] || null
      )

      // Rehydrate the store (returns a Promise)
      await chatStore.persist.rehydrate()

      // Drafts should be restored
      expect(chatStore.getState().getDraft('alice@example.com')).toBe('Draft for Alice')
      expect(chatStore.getState().getDraft('bob@example.com')).toBe('Draft for Bob')
    })

    it('should handle missing drafts in old localStorage data (backwards compatible)', () => {
      // Old localStorage data without drafts field
      const legacyData = JSON.stringify({
        state: {
          conversations: [],
          archivedConversations: [],
          // Note: no drafts field
        },
      })
      localStorageMock._store['xmpp-chat-storage'] = legacyData
      localStorageMock.getItem.mockReturnValue(legacyData)

      // Rehydrate the store - should not throw
      expect(() => chatStore.persist.rehydrate()).not.toThrow()

      // Drafts should default to empty
      expect(chatStore.getState().drafts.size).toBe(0)
      expect(chatStore.getState().getDraft('alice@example.com')).toBe('')
    })
  })

  describe('message routing safety', () => {
    // These tests ensure messages are sent to the correct conversation
    // and drafts don't accidentally get sent to wrong recipients

    it('should keep draft isolated to its conversation when switching', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))

      // Set draft for Alice while viewing her conversation
      chatStore.getState().setActiveConversation('alice@example.com')
      chatStore.getState().setDraft('alice@example.com', 'Secret message for Alice only')

      // Switch to Bob's conversation
      chatStore.getState().setActiveConversation('bob@example.com')

      // Alice's draft should be intact
      expect(chatStore.getState().getDraft('alice@example.com')).toBe('Secret message for Alice only')
      // Bob should have no draft
      expect(chatStore.getState().getDraft('bob@example.com')).toBe('')
    })

    it('should not mix up drafts between conversations', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))
      chatStore.getState().addConversation(createConversation('charlie@example.com'))

      // Set drafts for multiple conversations
      chatStore.getState().setDraft('alice@example.com', 'PRIVATE: Alice draft')
      chatStore.getState().setDraft('bob@example.com', 'PRIVATE: Bob draft')

      // Switch between conversations multiple times
      chatStore.getState().setActiveConversation('alice@example.com')
      chatStore.getState().setActiveConversation('charlie@example.com')
      chatStore.getState().setActiveConversation('bob@example.com')
      chatStore.getState().setActiveConversation('alice@example.com')

      // All drafts should still be correctly associated
      expect(chatStore.getState().getDraft('alice@example.com')).toBe('PRIVATE: Alice draft')
      expect(chatStore.getState().getDraft('bob@example.com')).toBe('PRIVATE: Bob draft')
      expect(chatStore.getState().getDraft('charlie@example.com')).toBe('')
    })

    it('should add message to correct conversation regardless of active conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))

      // View Alice's conversation
      chatStore.getState().setActiveConversation('alice@example.com')

      // Add message to Bob's conversation (e.g., incoming message)
      const msgForBob = createMessage('bob@example.com', 'Message for Bob')
      chatStore.getState().addMessage(msgForBob)

      // Message should be in Bob's conversation, not Alice's
      expect(chatStore.getState().messages.get('bob@example.com')?.length).toBe(1)
      expect(chatStore.getState().messages.get('alice@example.com')).toBeUndefined()
    })

    it('should correctly track which conversation has unread messages', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))

      // View Alice's conversation, genuinely at the live edge.
      chatStore.getState().setActiveConversation('alice@example.com')
      reportAtLiveEdge('alice@example.com')

      // Messages to inactive conversation should increment unread
      chatStore.getState().addMessage(createMessage('bob@example.com', 'Hi from Bob'))
      chatStore.getState().addMessage(createMessage('bob@example.com', 'Another message'))

      // Messages to active conversation (at the live edge) should not increment unread
      chatStore.getState().addMessage(createMessage('alice@example.com', 'Hi Alice'))

      expect(chatStore.getState().conversations.get('bob@example.com')?.unreadCount).toBe(2)
      expect(chatStore.getState().conversations.get('alice@example.com')?.unreadCount).toBe(0)
    })
  })

  describe('conversation archiving', () => {
    it('should archive a conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      chatStore.getState().archiveConversation('alice@example.com')

      expect(chatStore.getState().isArchived('alice@example.com')).toBe(true)
      expect(chatStore.getState().archivedConversations.has('alice@example.com')).toBe(true)
    })

    it('should unarchive a conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().archiveConversation('alice@example.com')

      chatStore.getState().unarchiveConversation('alice@example.com')

      expect(chatStore.getState().isArchived('alice@example.com')).toBe(false)
      expect(chatStore.getState().archivedConversations.has('alice@example.com')).toBe(false)
    })

    it('discards pending archive choices and the capture when clearing chat data', () => {
      const id = 'alice@example.com'
      const conversation = createConversation(id)
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: true }])
      chatStore.getState().beginReconnectArchiveCapture()
      chatStore.getState().unarchiveConversation(id)

      chatStore.getState().reset()

      chatStore.getState().addConversation(conversation)
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: true }])
      expect(chatStore.getState().archivedConversationSidebarIds()).toEqual([id])
      chatStore.getState().archiveConversation(id)
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: false }])
      expect(chatStore.getState().conversationSidebarIds()).toEqual([id])
    })

    it('protects an explicit Archive until the server confirms the choice', () => {
      const id = 'alice@example.com'
      const conversation = createConversation(id)
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: true }])
      const capture = chatStore.getState().beginReconnectArchiveCapture()
      chatStore.getState().archiveConversation(id)
      capture.finish()

      chatStore.getState().mergeServerConversations([{ ...conversation, archived: false }])
      expect(chatStore.getState().archivedConversationSidebarIds()).toEqual([id])
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: true }])
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: false }])
      expect(chatStore.getState().archivedConversationSidebarIds()).toEqual([id])
      captureReconnectArchiveConfirmation([{ jid: id, archived: true }])()
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: false }])
      expect(chatStore.getState().conversationSidebarIds()).toEqual([id])
    })

    it('does not settle a newer choice with a successful publish of an older identical flag', () => {
      const id = 'alice@example.com'
      const conversation = createConversation(id)
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: true }])
      const capture = chatStore.getState().beginReconnectArchiveCapture()
      chatStore.getState().unarchiveConversation(id)
      const confirmOlderPublish = captureReconnectArchiveConfirmation([{ jid: id, archived: false }])
      capture.finish()
      chatStore.getState().archiveConversation(id)
      chatStore.getState().unarchiveConversation(id)

      confirmOlderPublish()
      chatStore.getState().mergeServerConversations([{ ...conversation, archived: true }])

      expect(chatStore.getState().conversationSidebarIds()).toEqual([id])
    })

    it('should return false for non-archived conversation', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      expect(chatStore.getState().isArchived('alice@example.com')).toBe(false)
    })

    it('should auto-unarchive when new message arrives', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().archiveConversation('alice@example.com')

      expect(chatStore.getState().isArchived('alice@example.com')).toBe(true)

      // Receive a message sent after the archive
      const msg = { ...createMessage('alice@example.com', 'New message!'), timestamp: new Date(Date.now() + 1000) }
      chatStore.getState().addMessage(msg)

      expect(chatStore.getState().isArchived('alice@example.com')).toBe(false)
    })

    it('should not auto-unarchive for outgoing messages', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().archiveConversation('alice@example.com')

      // Send an outgoing message
      const msg = createMessage('alice@example.com', 'My reply', true)
      chatStore.getState().addMessage(msg)

      // Should still be archived since it's our own message
      expect(chatStore.getState().isArchived('alice@example.com')).toBe(true)
    })

    it('should clear active conversation when archiving it', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')

      chatStore.getState().archiveConversation('alice@example.com')

      expect(chatStore.getState().activeConversationId).toBeNull()
    })

    it('should handle archiving multiple conversations', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))
      chatStore.getState().addConversation(createConversation('charlie@example.com'))

      chatStore.getState().archiveConversation('alice@example.com')
      chatStore.getState().archiveConversation('charlie@example.com')

      expect(chatStore.getState().isArchived('alice@example.com')).toBe(true)
      expect(chatStore.getState().isArchived('bob@example.com')).toBe(false)
      expect(chatStore.getState().isArchived('charlie@example.com')).toBe(true)
      expect(chatStore.getState().archivedConversations.size).toBe(2)
    })
  })

  describe('MAM (XEP-0313) support', () => {
    describe('setMAMLoading', () => {
      it('should set loading state for a conversation', () => {
        chatStore.getState().setMAMLoading('alice@example.com', true)

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.isLoading).toBe(true)
      })

      it('should clear loading state for a conversation', () => {
        chatStore.getState().setMAMLoading('alice@example.com', true)
        chatStore.getState().setMAMLoading('alice@example.com', false)

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.isLoading).toBe(false)
      })
    })

    describe('setMAMError', () => {
      it('should set error state for a conversation', () => {
        chatStore.getState().setMAMError('alice@example.com', 'Network error')

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.error).toBe('Network error')
      })

      it('should clear error state when set to null', () => {
        chatStore.getState().setMAMError('alice@example.com', 'Some error')
        chatStore.getState().setMAMError('alice@example.com', null)

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.error).toBeNull()
      })
    })

    describe('getMAMQueryState', () => {
      it('should return default state for unknown conversation', () => {
        const state = chatStore.getState().getMAMQueryState('unknown@example.com')

        expect(state).toEqual({
          isLoading: false,
          error: null,
          hasQueried: false,
          isHistoryComplete: false,
          isCaughtUpToLive: false,
        })
      })
    })

    describe('resetMAMStates', () => {
      it('should clear all MAM query states', () => {
        // Set up MAM state for multiple conversations
        chatStore.getState().setMAMLoading('alice@example.com', true)
        chatStore.getState().setMAMLoading('bob@example.com', false)

        // Verify states are set
        expect(chatStore.getState().getMAMQueryState('alice@example.com').isLoading).toBe(true)
        expect(chatStore.getState().getMAMQueryState('bob@example.com').hasQueried).toBe(false)

        // Mark bob's conversation as queried via mergeMAMMessages
        chatStore.getState().addConversation(createConversation('bob@example.com'))
        chatStore.getState().mergeMAMMessages('bob@example.com', [], { first: '', last: '', count: 0 }, true, 'backward')
        expect(chatStore.getState().getMAMQueryState('bob@example.com').hasQueried).toBe(true)

        // Reset all MAM states
        chatStore.getState().resetMAMStates()

        // Verify all states are cleared (back to defaults)
        const aliceState = chatStore.getState().getMAMQueryState('alice@example.com')
        const bobState = chatStore.getState().getMAMQueryState('bob@example.com')

        expect(aliceState).toEqual({
          isLoading: false,
          error: null,
          hasQueried: false,
          isHistoryComplete: false,
          isCaughtUpToLive: false,
        })
        expect(bobState).toEqual({
          isLoading: false,
          error: null,
          hasQueried: false,
          isHistoryComplete: false,
          isCaughtUpToLive: false,
        })
      })
    })

    describe('stanzaId backfill (closes the MAM cursor data gap)', () => {
      // The MAM-path backfill writes the patched array into the resident map, which
      // now only happens for the active conversation.
      beforeEach(() => {
        chatStore.setState({ activeConversationId: 'alice@example.com' })
      })

      it('backfills stanzaId onto an outgoing message when its archived copy arrives via MAM', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Outgoing message as created by sendMessage: client originId, no stanzaId.
        const sent: Message = {
          type: 'chat',
          id: 'uuid-sent',
          stanzaId: undefined,
          originId: 'uuid-sent',
          conversationId: 'alice@example.com',
          from: 'me@example.com/desktop',
          body: 'hello',
          timestamp: new Date('2024-01-15T12:00:00Z'),
          isOutgoing: true,
        }
        chatStore.getState().addMessage(sent)

        // Archived copy from MAM: same origin-id, now carries the server stanzaId,
        // bare `from`. It is a duplicate (matched by originId) and would otherwise
        // be dropped without ever giving the live message a stanzaId.
        const archived: Message = {
          type: 'chat',
          id: 'uuid-sent',
          originId: 'uuid-sent',
          conversationId: 'alice@example.com',
          from: 'me@example.com',
          body: 'hello',
          timestamp: new Date('2024-01-15T12:00:00Z'),
          isOutgoing: true,
          stanzaId: 'archive-99',
        }

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          [archived],
          { count: 1, first: 'archive-99', last: 'archive-99' },
          true,
          'forward'
        )

        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(1) // still deduplicated
        expect(messages?.[0].stanzaId).toBe('archive-99') // but now backfilled
        // The backfill rides the merge's DURABLE archive write, not a
        // fire-and-forget update: a coverage bottom may name this row, so its
        // write has to be the one the gap/coverage commit gates on.
        expect(messageCache.saveMessages).toHaveBeenCalledWith(
          'chat',
          expect.arrayContaining([
            expect.objectContaining({ id: 'uuid-sent', stanzaId: 'archive-99' }),
          ])
        )
      })

      it('backfills stanzaId onto an outgoing message when a duplicate carbon arrives via addMessage', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        const sent: Message = {
          type: 'chat',
          id: 'uuid-2',
          stanzaId: undefined,
          originId: 'uuid-2',
          conversationId: 'alice@example.com',
          from: 'me@example.com/desktop',
          body: 'hi there',
          timestamp: new Date('2024-01-15T12:00:00Z'),
          isOutgoing: true,
        }
        chatStore.getState().addMessage(sent)

        const carbon: Message = {
          type: 'chat',
          id: 'uuid-2',
          originId: 'uuid-2',
          conversationId: 'alice@example.com',
          from: 'me@example.com',
          body: 'hi there',
          timestamp: new Date('2024-01-15T12:00:00Z'),
          isOutgoing: true,
          stanzaId: 'archive-carbon',
        }
        chatStore.getState().addMessage(carbon)

        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(1)
        expect(messages?.[0].stanzaId).toBe('archive-carbon')
        expect(messageCache.updateMessage).toHaveBeenCalledWith(
          'chat',
          'alice@example.com',
          'uuid-2',
          expect.objectContaining({ stanzaId: 'archive-carbon' }),
          sent.from,
          undefined,
          expect.objectContaining({ id: 'uuid-2', stanzaId: 'archive-carbon' })
        )
      })
    })

    describe('mergeMAMMessages', () => {
      // These tests exercise the foreground merge-into-RAM path (the active
      // conversation / scroll-up). Background catch-up of a NON-active
      // conversation (IndexedDB + preview, no RAM) is covered separately below.
      beforeEach(() => {
        chatStore.setState({ activeConversationId: 'alice@example.com' })
      })

      it('does NOT populate RAM for a non-active conversation (IndexedDB + preview only)', () => {
        chatStore.setState({ activeConversationId: 'other@example.com' })
        chatStore.getState().addConversation(createConversation('alice@example.com'))
        const mam: Message[] = [
          { type: 'chat', id: 'bg-1', originId: undefined, conversationId: 'alice@example.com', from: 'alice@example.com', body: 'caught up', timestamp: new Date('2024-02-01T10:00:00Z'), isOutgoing: false, stanzaId: 's-bg-1' },
        ]
        chatStore.getState().mergeMAMMessages('alice@example.com', mam, {}, true, 'forward')
        // Non-active → resident array NOT populated...
        expect(chatStore.getState().messages.get('alice@example.com') ?? []).toEqual([])
        // ...but the sidebar preview is updated.
        expect(chatStore.getState().conversationMeta.get('alice@example.com')?.lastMessage?.id).toBe('bg-1')
      })

      it('should merge MAM messages with existing messages', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Add an existing local message
        const localMsg: Message = {
          type: 'chat',
          id: 'local-msg',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'Local message',
          timestamp: new Date('2024-01-15T12:00:00Z'),
          isOutgoing: false,
        }
        chatStore.getState().addMessage(localMsg)

        // Merge MAM messages (older)
        const mamMessages: Message[] = [
          {
            type: 'chat',
            id: 'mam-msg-1',
            originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'Old message 1',
            timestamp: new Date('2024-01-15T10:00:00Z'),
            isOutgoing: false,
            stanzaId: 'stanza-1',
          },
          {
            type: 'chat',
            id: 'mam-msg-2',
            originId: undefined,
            conversationId: 'alice@example.com',
            from: 'me@example.com',
            body: 'Old message 2',
            timestamp: new Date('2024-01-15T11:00:00Z'),
            isOutgoing: true,
            stanzaId: 'stanza-2',
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: 2, first: 'stanza-1', last: 'stanza-2' },
          true,
          'backward'
        )

        // Should have all 3 messages
        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(3)

        // Should be sorted by timestamp
        expect(messages?.[0].body).toBe('Old message 1')
        expect(messages?.[1].body).toBe('Old message 2')
        expect(messages?.[2].body).toBe('Local message')
      })

      it('should deduplicate messages by stanzaId', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Add an existing message with stanzaId
        const existingMsg: Message = {
          type: 'chat',
          id: 'existing-msg',
          originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'Existing message',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
          stanzaId: 'duplicate-stanza-id',
        }
        chatStore.getState().addMessage(existingMsg)

        // Merge MAM message with same stanzaId
        const mamMessages: Message[] = [
          {
            type: 'chat',
            id: 'mam-duplicate',
            originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'Existing message',
            timestamp: new Date('2024-01-15T10:00:00Z'),
            isOutgoing: false,
            stanzaId: 'duplicate-stanza-id',
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: 1 },
          true,
          'backward'
        )

        // Should still have only 1 message (deduplicated)
        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(1)
      })

      it('should deduplicate messages by from+id fallback', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Add an existing message without stanzaId but with from+id
        const existingMsg: Message = {
          type: 'chat',
          id: 'msg-123',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'Existing message',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
        }
        chatStore.getState().addMessage(existingMsg)

        // Merge MAM message with same from+id
        const mamMessages: Message[] = [
          {
            type: 'chat',
            id: 'msg-123',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'Existing message',
            timestamp: new Date('2024-01-15T10:00:00Z'),
            isOutgoing: false,
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: 1 },
          true,
          'backward'
        )

        // Should still have only 1 message (deduplicated by from+id)
        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(1)
      })

      it('should set hasQueried and isHistoryComplete flags for backward query', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          [],
          { count: 0 },
          true,
          'backward'
        )

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.hasQueried).toBe(true)
        expect(state.isHistoryComplete).toBe(true)
        expect(state.isHistoryComplete).toBe(true) // Backward compat alias
      })

      it('should set hasQueried and isCaughtUpToLive flags for forward query', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          [],
          { count: 0 },
          true,
          'forward'
        )

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.hasQueried).toBe(true)
        expect(state.isCaughtUpToLive).toBe(true)
        expect(state.isHistoryComplete).toBe(false) // Not set for forward queries
      })

      it('should set isHistoryComplete=false when more history is available', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          [],
          { count: 50, first: 'first-id', last: 'last-id' },
          false, // complete = false
          'backward'
        )

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.hasQueried).toBe(true)
        expect(state.isHistoryComplete).toBe(false)
        expect(state.isHistoryComplete).toBe(false)
      })

      it('should store oldestFetchedId from RSM first for pagination', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        const mamMessages: Message[] = [
          {
            type: 'chat',
            id: 'mam-msg-1',
            originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'Old message',
            timestamp: new Date('2024-01-15T10:00:00Z'),
            isOutgoing: false,
            stanzaId: 'oldest-stanza-id',
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: 50, first: 'oldest-stanza-id', last: 'newest-stanza-id' },
          false,
          'backward'
        )

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.oldestFetchedId).toBe('oldest-stanza-id')
      })

      it('should update oldestFetchedId when fetching older messages', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // First fetch
        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          [],
          { count: 50, first: 'first-batch-oldest', last: 'first-batch-newest' },
          false,
          'backward'
        )

        expect(chatStore.getState().getMAMQueryState('alice@example.com').oldestFetchedId)
          .toBe('first-batch-oldest')

        // Second fetch (older messages)
        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          [],
          { count: 50, first: 'second-batch-oldest', last: 'second-batch-newest' },
          false,
          'backward'
        )

        // Should be updated to the new oldest
        expect(chatStore.getState().getMAMQueryState('alice@example.com').oldestFetchedId)
          .toBe('second-batch-oldest')
      })

      it('should not have oldestFetchedId when RSM response has no first', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          [],
          { count: 0 }, // Empty RSM response
          true,
          'backward'
        )

        const state = chatStore.getState().getMAMQueryState('alice@example.com')
        expect(state.oldestFetchedId).toBeUndefined()
      })

      it('should trim messages to MAX_MESSAGES_PER_CONVERSATION', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Create 5100 MAM messages (more than MAX_MESSAGES_PER_CONVERSATION which is 5000)
        const total = 5100
        const mamMessages: Message[] = []
        for (let i = 0; i < total; i++) {
          mamMessages.push({
            type: 'chat',
            id: `mam-msg-${i}`,
            originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: `Message ${i}`,
            timestamp: new Date(Date.now() - (total - i) * 60000), // Ordered by time
            isOutgoing: false,
            stanzaId: `stanza-${i}`,
          })
        }

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: total },
          true,
          'backward'
        )

        // Should be trimmed to MAX_MESSAGES (5000) - this is the display buffer limit
        // All messages are still stored in IndexedDB
        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBeLessThanOrEqual(5000)

        // A backward (load-older) merge slides the window: it keeps the OLDEST
        // maxCount messages so the just-loaded older batch survives instead of
        // being evicted at the bound. In production a single backward MAM merge
        // never approaches this scale (auto-pagination caps at 5 pages x 50 = 250
        // messages for chats, 50 for rooms - see MAM.ts), so this 5100-message
        // direct call is a synthetic stress case exercising the trim DIRECTION,
        // not a realistic overflow scenario.
        expect(messages?.length).toBe(5000)
        expect(messages?.[0].body).toBe('Message 0')
        expect(messages?.[messages!.length - 1].body).toBe('Message 4999')
      })

      it('should create conversation messages array if it does not exist', () => {
        chatStore.getState().addConversation(createConversation('alice@example.com'))
        // Don't add any messages - messages array doesn't exist

        const mamMessages: Message[] = [
          {
            type: 'chat',
            id: 'mam-msg-1',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'First MAM message',
            timestamp: new Date('2024-01-15T10:00:00Z'),
            isOutgoing: false,
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: 1 },
          true,
          'backward'
        )

        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(1)
        expect(messages?.[0].body).toBe('First MAM message')
      })

      it('should merge MAM messages and allow newest to be derived as lastMessage', () => {
        // Note: lastMessage is now derived from messages array in useChat hook (like rooms)
        // Store merges messages; useChat derives lastMessage from array[length-1]
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Merge MAM messages
        const mamMessages: Message[] = [
          {
            type: 'chat',
            id: 'mam-older',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'Older MAM message',
            timestamp: new Date('2024-01-15T08:00:00Z'),
            isOutgoing: false,
          },
          {
            type: 'chat',
            id: 'mam-newer',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'me@example.com',
            body: 'Newer MAM message',
            timestamp: new Date('2024-01-15T12:00:00Z'),
            isOutgoing: true,
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: 2 },
          true,
          'forward'
        )

        // Messages array should contain both messages, sorted by timestamp
        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(2)
        // Last message in array (which would be derived as lastMessage) should be the newest
        expect(messages?.[messages.length - 1].body).toBe('Newer MAM message')
        expect(messages?.[messages.length - 1].timestamp.getTime()).toBe(new Date('2024-01-15T12:00:00Z').getTime())
      })

      it('should merge older MAM messages at the start of the array', () => {
        // Note: lastMessage is derived from messages array in useChat (like rooms)
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Add a recent message first
        const recentMessage: Message = {
          type: 'chat',
          id: 'recent-msg',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'Recent message',
          timestamp: new Date('2024-01-15T15:00:00Z'),
          isOutgoing: false,
        }
        chatStore.getState().addMessage(recentMessage)

        // Merge older MAM messages (pagination)
        const mamMessages: Message[] = [
          {
            type: 'chat',
            id: 'mam-old-1',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'Old message 1',
            timestamp: new Date('2024-01-15T10:00:00Z'),
            isOutgoing: false,
          },
          {
            type: 'chat',
            id: 'mam-old-2',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'me@example.com',
            body: 'Old message 2',
            timestamp: new Date('2024-01-15T11:00:00Z'),
            isOutgoing: true,
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: 2 },
          true,
          'backward'
        )

        // Messages should be sorted by timestamp
        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(3)
        // Oldest messages at the start
        expect(messages?.[0].body).toBe('Old message 1')
        expect(messages?.[1].body).toBe('Old message 2')
        // Recent message at the end (would be derived as lastMessage)
        expect(messages?.[messages.length - 1].body).toBe('Recent message')
      })

      it('should append newer MAM messages when direction is forward (catch-up scenario)', () => {
        // This tests the catch-up scenario: user has old messages locally,
        // MAM fetches newer messages that occurred while offline.
        // Direction 'forward' is used when start= filter is set (fetching from a point forward)
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Add an old message that we already have locally
        const oldMessage: Message = {
          type: 'chat',
          id: 'old-local-msg',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'Old local message',
          timestamp: new Date('2024-01-15T08:00:00Z'),
          isOutgoing: false,
        }
        chatStore.getState().addMessage(oldMessage)

        // MAM catches up with newer messages (direction='forward')
        const newerMamMessages: Message[] = [
          {
            type: 'chat',
            id: 'mam-new-1',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'New message 1',
            timestamp: new Date('2024-01-15T14:00:00Z'),
            isOutgoing: false,
          },
          {
            type: 'chat',
            id: 'mam-new-2',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'me@example.com',
            body: 'New message 2',
            timestamp: new Date('2024-01-15T15:00:00Z'),
            isOutgoing: true,
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          newerMamMessages,
          { count: 2 },
          true,
          'forward'
        )

        // Messages should be sorted with newer ones at the end
        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(3)
        // Old local message at the start
        expect(messages?.[0].body).toBe('Old local message')
        // Newer MAM messages at the end, sorted by timestamp
        expect(messages?.[1].body).toBe('New message 1')
        expect(messages?.[2].body).toBe('New message 2')
        // Last message (for sidebar preview) should be the newest
        expect(messages?.[messages.length - 1].body).toBe('New message 2')
      })

      it('should correctly sort messages when forward MAM includes out-of-order timestamps', () => {
        // Edge case: MAM might return messages that interleave with existing ones
        chatStore.getState().addConversation(createConversation('alice@example.com'))

        // Existing messages at 10:00 and 14:00
        chatStore.getState().addMessage({
          type: 'chat',
          id: 'existing-1',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'Existing at 10:00',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
        })
        chatStore.getState().addMessage({
          type: 'chat',
          id: 'existing-2',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'me@example.com',
          body: 'Existing at 14:00',
          timestamp: new Date('2024-01-15T14:00:00Z'),
          isOutgoing: true,
        })

        // MAM returns messages at 12:00 and 16:00 (interleaved)
        const mamMessages: Message[] = [
          {
            type: 'chat',
            id: 'mam-1',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'MAM at 12:00',
            timestamp: new Date('2024-01-15T12:00:00Z'),
            isOutgoing: false,
          },
          {
            type: 'chat',
            id: 'mam-2',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'MAM at 16:00',
            timestamp: new Date('2024-01-15T16:00:00Z'),
            isOutgoing: false,
          },
        ]

        chatStore.getState().mergeMAMMessages(
          'alice@example.com',
          mamMessages,
          { count: 2 },
          true,
          'forward'
        )

        const messages = chatStore.getState().messages.get('alice@example.com')
        expect(messages?.length).toBe(4)
        // Should be sorted chronologically
        expect(messages?.[0].body).toBe('Existing at 10:00')
        expect(messages?.[1].body).toBe('MAM at 12:00')
        expect(messages?.[2].body).toBe('Existing at 14:00')
        expect(messages?.[3].body).toBe('MAM at 16:00')
        // Newest message is last
        expect(messages?.[messages.length - 1].body).toBe('MAM at 16:00')
      })
    })
  })

  describe('mergeMAMMessages badge hydration', () => {
    const conversationId = 'alice@example.com'

    beforeEach(() => {
      chatStore.getState().addConversation(createConversation(conversationId))
      // Background catch-up hydration only applies to a NON-active conversation —
      // point activeConversationId elsewhere.
      chatStore.setState({ activeConversationId: 'other@example.com' })
    })

    // A forward merge into a non-active conversation no longer writes a
    // page-scoped count synchronously — it schedules recomputeUnreadForConversation
    // (fire-and-forget), which derives the badge from the durable archive instead
    // (see chatStore.archiveUnread.test.ts for the exact-outcome path). With no
    // mamQueryStates/conversationCoverage seeded here, that derivation defers,
    // so the count stays at its seeded stale value (5, chosen to differ from
    // the page's own tally of 2) rather than snapping to this page's own tally
    // (2) — proving the page-scoped write is really gone, and that a broken
    // defer gate would visibly overwrite the stale value.
    it('forward merge into a non-active conversation defers the count until coverage is proven (no page-scoped write)', async () => {
      chatStore.setState((state) => {
        const meta = new Map(state.conversationMeta)
        meta.set(conversationId, {
          ...meta.get(conversationId)!,
          // Distinguishing nonzero stale count — NOT equal to the page's own
          // tally of 2 unread messages (m2, m3) — so a broken defer gate that
          // commits the derived count instead of returning early fails loudly.
          unreadCount: 5,
          readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-10T10:00:00Z').getTime() }, identity: { state: 'local', messageId: 'm1' } },
        })
        const convs = new Map(state.conversations)
        convs.set(conversationId, { ...convs.get(conversationId)!, unreadCount: 5 })
        return { conversationMeta: meta, conversations: convs }
      })

      const mamMessages: Message[] = [
        {
          type: 'chat',
          id: 'm1',
          stanzaId: undefined, originId: undefined,
          conversationId,
          from: conversationId,
          body: 'Already read',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
        {
          type: 'chat',
          id: 'm2',
          stanzaId: undefined, originId: undefined,
          conversationId,
          from: conversationId,
          body: 'New 1',
          timestamp: new Date('2024-01-15T10:01:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
        {
          type: 'chat',
          id: 'm3',
          stanzaId: undefined, originId: undefined,
          conversationId,
          from: conversationId,
          body: 'New 2',
          timestamp: new Date('2024-01-15T10:02:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
      ]

      chatStore.getState().mergeMAMMessages(conversationId, mamMessages, {}, true, 'forward')

      // Let the fire-and-forget archive recount run to completion.
      await new Promise((resolve) => setTimeout(resolve, 0))

      const meta = chatStore.getState().conversationMeta.get(conversationId)
      expect(meta?.unreadCount).toBe(5)
      // Combined map mirrors meta.
      const conv = chatStore.getState().conversations.get(conversationId)
      expect(conv?.unreadCount).toBe(5)
    })

    // Was 'snaps the pointer (fresh-join guard)'. That snap is gone:
    // a merge inferring "you have read everything I just downloaded" writes the
    // forward-only pointer past history the user never saw, and there is no way
    // back. A pointerless conversation now counts from its `historyFloor`
    // creation watermark instead, so backfilled history older than the entity
    // still contributes nothing — without touching the read position.
    it('forward merge into a conversation with NO read state leaves it pointerless (no fresh-join snap)', () => {
      // No readPointer seeded — fresh conversation, never read.
      const mamMessages: Message[] = [
        {
          type: 'chat',
          id: 'f1',
          stanzaId: undefined, originId: undefined,
          conversationId,
          from: conversationId,
          body: 'History 1',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
        {
          type: 'chat',
          id: 'f2',
          stanzaId: undefined, originId: undefined,
          conversationId,
          from: conversationId,
          body: 'History 2',
          timestamp: new Date('2024-01-15T10:01:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
        {
          type: 'chat',
          id: 'f3',
          stanzaId: undefined, originId: undefined,
          conversationId,
          from: conversationId,
          body: 'History 3',
          timestamp: new Date('2024-01-15T10:02:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
      ]

      chatStore.getState().mergeMAMMessages(conversationId, mamMessages, {}, true, 'forward')

      const meta = chatStore.getState().conversationMeta.get(conversationId)
      expect(meta?.unreadCount).toBe(0)
      expect(meta?.readPointer).toBeUndefined()
      expect(chatStore.getState().conversations.get(conversationId)?.readPointer).toBeUndefined()
    })
  })

  describe('getMessage', () => {
    it('should find message by id', () => {
      const store = chatStore.getState()
      store.addConversation(createConversation('alice@example.com'))

      const message: Message = {
        type: 'chat',
        id: 'msg-123',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Hello',
        timestamp: new Date(),
        isOutgoing: false,
      }
      store.addMessage(message)

      const found = store.getMessage('alice@example.com', 'msg-123')
      expect(found).toBeDefined()
      expect(found?.body).toBe('Hello')
    })

    it('should find message by stanzaId (for MAM corrections)', () => {
      const store = chatStore.getState()
      store.addConversation(createConversation('alice@example.com'))

      const message: Message = {
        type: 'chat',
        id: 'original-uuid',
        originId: undefined,
        stanzaId: 'mam-archive-id-12345',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Original message',
        timestamp: new Date(),
        isOutgoing: false,
      }
      store.addMessage(message)

      // Should find by stanzaId when correction references the MAM archive ID
      const found = store.getMessage('alice@example.com', 'mam-archive-id-12345')
      expect(found).toBeDefined()
      expect(found?.body).toBe('Original message')
      expect(found?.id).toBe('original-uuid')
    })

    it('should return undefined when message not found', () => {
      const store = chatStore.getState()
      store.addConversation(createConversation('alice@example.com'))

      const found = store.getMessage('alice@example.com', 'nonexistent')
      expect(found).toBeUndefined()
    })
  })

  describe('updateMessage', () => {
    it('should update message body', () => {
      const store = chatStore.getState()
      store.addConversation(createConversation('alice@example.com'))

      const message: Message = {
        type: 'chat',
        id: 'msg-123',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Original message',
        timestamp: new Date(),
        isOutgoing: false,
      }
      store.addMessage(message)

      store.updateMessage('alice@example.com', 'msg-123', {
        body: 'Edited message',
        isEdited: true,
      })

      const updated = store.getMessage('alice@example.com', 'msg-123')
      expect(updated?.body).toBe('Edited message')
      expect(updated?.isEdited).toBe(true)
    })

    it('should find message by origin-id when a correction references it (XEP-0308)', () => {
      const store = chatStore.getState()
      store.addConversation(createConversation('alice@example.com'))

      const message: Message = {
        type: 'chat',
        id: 'rewritten-id',
        stanzaId: undefined,
        originId: 'sender-origin-uuid',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Original',
        timestamp: new Date(),
        isOutgoing: false,
      }
      store.addMessage(message)

      // Correction references the sender-assigned origin-id, not the stored id.
      store.updateMessage('alice@example.com', 'sender-origin-uuid', { body: 'Fixed', isEdited: true })

      const updated = store.getMessage('alice@example.com', 'rewritten-id')
      expect(updated?.body).toBe('Fixed')
      expect(updated?.isEdited).toBe(true)
    })

    it('should update message in array (lastMessage derived from array in useChat)', () => {
      // Note: lastMessage is now derived from messages array in useChat hook (like rooms)
      // When we edit a message, the array is updated, and useChat will derive the latest
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      const message: Message = {
        type: 'chat',
        id: 'msg-123',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'me@example.com',
        body: 'Original message with typo',
        timestamp: new Date(),
        isOutgoing: true,
      }
      chatStore.getState().addMessage(message)

      // Verify message is in the array
      let messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[messages!.length - 1].body).toBe('Original message with typo')

      // Edit the message (correct the typo)
      chatStore.getState().updateMessage('alice@example.com', 'msg-123', {
        body: 'Corrected message',
        isEdited: true,
      })

      // Message in array should be updated (useChat will derive this as lastMessage)
      messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[messages!.length - 1].body).toBe('Corrected message')
      expect(messages?.[messages!.length - 1].isEdited).toBe(true)
    })

    it('should update specific message without affecting array order', () => {
      // Note: lastMessage is derived from messages array in useChat (like rooms)
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      // Add two messages
      const message1: Message = {
        type: 'chat',
        id: 'msg-1',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'me@example.com',
        body: 'First message',
        timestamp: new Date('2024-01-15T10:00:00Z'),
        isOutgoing: true,
      }
      const message2: Message = {
        type: 'chat',
        id: 'msg-2',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Second message (latest)',
        timestamp: new Date('2024-01-15T11:00:00Z'),
        isOutgoing: false,
      }
      chatStore.getState().addMessage(message1)
      chatStore.getState().addMessage(message2)

      // Last message in array should be msg-2
      let messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[messages!.length - 1].id).toBe('msg-2')
      expect(messages?.[messages!.length - 1].body).toBe('Second message (latest)')

      // Edit the first message (not the last)
      chatStore.getState().updateMessage('alice@example.com', 'msg-1', {
        body: 'First message (edited)',
        isEdited: true,
      })

      // Array order should be preserved - last message still msg-2
      messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[messages!.length - 1].id).toBe('msg-2')
      expect(messages?.[messages!.length - 1].body).toBe('Second message (latest)')
      // First message should be edited
      expect(messages?.[0].body).toBe('First message (edited)')
      expect(messages?.[0].isEdited).toBe(true)

      // But the first message should be updated in the messages array
      const updated = chatStore.getState().getMessage('alice@example.com', 'msg-1')
      expect(updated?.body).toBe('First message (edited)')
    })

    it('should find and update message by stanzaId (MAM messages)', () => {
      // Note: lastMessage is now derived from messages array in useChat hook (like rooms)
      chatStore.getState().addConversation(createConversation('alice@example.com'))

      // Add a message with both id and stanzaId (typical for MAM-retrieved messages)
      const message: Message = {
        type: 'chat',
        id: 'client-id-123',
        originId: undefined,
        stanzaId: 'mam-stanza-id-456', // Server-assigned ID from MAM
        conversationId: 'alice@example.com',
        from: 'me@example.com',
        body: 'Original message',
        timestamp: new Date(),
        isOutgoing: true,
      }
      chatStore.getState().addMessage(message)

      // Verify message is in the array
      let messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[messages!.length - 1].body).toBe('Original message')
      expect(messages?.[messages!.length - 1].stanzaId).toBe('mam-stanza-id-456')

      // Edit the message using stanzaId (how corrections often reference MAM messages)
      chatStore.getState().updateMessage('alice@example.com', 'mam-stanza-id-456', {
        body: 'Corrected message',
        isEdited: true,
      })

      // Message in array should be updated (useChat will derive this as lastMessage)
      messages = chatStore.getState().messages.get('alice@example.com')
      expect(messages?.[messages!.length - 1].body).toBe('Corrected message')
      expect(messages?.[messages!.length - 1].isEdited).toBe(true)
    })
  })

  describe('reference stability (prevents infinite re-renders)', () => {
    // These tests ensure computed selectors return stable array references
    // when empty, preventing Zustand from triggering infinite re-renders.
    // Using toBe() checks reference equality, not just value equality.

    it('activeMessages() should return same reference when no active conversation', () => {
      const result1 = chatStore.getState().activeMessages()
      const result2 = chatStore.getState().activeMessages()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })

    it('activeMessages() should return same reference when active conversation has no messages', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().setActiveConversation('alice@example.com')

      const result1 = chatStore.getState().activeMessages()
      const result2 = chatStore.getState().activeMessages()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })
  })

  describe('updateLastMessagePreview', () => {
    it('should update lastMessage preview without affecting messages array', () => {
      // Create a conversation with an existing message
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const existingMsg = createMessage('alice@example.com', 'Old message')
      chatStore.getState().addMessage(existingMsg)

      // Verify initial state
      const initialMessages = chatStore.getState().messages.get('alice@example.com')
      expect(initialMessages).toHaveLength(1)
      expect(initialMessages?.[0].body).toBe('Old message')

      // Update the preview with a newer message
      const previewMsg: Message = {
        type: 'chat',
        id: 'preview-msg',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'New message from other device',
        timestamp: new Date(Date.now() + 1000), // Newer timestamp
        isOutgoing: false,
      }
      chatStore.getState().updateLastMessagePreview('alice@example.com', previewMsg)

      // Messages array should be unchanged
      const messagesAfter = chatStore.getState().messages.get('alice@example.com')
      expect(messagesAfter).toHaveLength(1)
      expect(messagesAfter?.[0].body).toBe('Old message')

      // But the preview should be updated (both in conversationMeta and conversations)
      const meta = chatStore.getState().conversationMeta.get('alice@example.com')
      expect(meta?.lastMessage?.body).toBe('New message from other device')

      const conv = chatStore.getState().conversations.get('alice@example.com')
      expect(conv?.lastMessage?.body).toBe('New message from other device')
    })

    it('should not update preview if message is older than existing', () => {
      // Create a conversation with a recent message
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const recentMsg = createMessage('alice@example.com', 'Recent message')
      recentMsg.timestamp = new Date('2024-01-15T12:00:00Z')
      chatStore.getState().addMessage(recentMsg)

      // Verify the lastMessage was set from addMessage
      const initialMeta = chatStore.getState().conversationMeta.get('alice@example.com')
      expect(initialMeta?.lastMessage?.body).toBe('Recent message')

      // Try to update with an older message
      const olderMsg: Message = {
        type: 'chat',
        id: 'older-msg',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'Older message',
        timestamp: new Date('2024-01-15T11:00:00Z'), // Older timestamp
        isOutgoing: false,
      }
      chatStore.getState().updateLastMessagePreview('alice@example.com', olderMsg)

      // Preview should NOT be updated (still shows recent message)
      const metaAfter = chatStore.getState().conversationMeta.get('alice@example.com')
      expect(metaAfter?.lastMessage?.body).toBe('Recent message')
    })

    it('should do nothing for non-existent conversation', () => {
      const previewMsg: Message = {
        type: 'chat',
        id: 'preview-msg',
        stanzaId: undefined, originId: undefined,
        conversationId: 'nonexistent@example.com',
        from: 'nonexistent@example.com',
        body: 'Message',
        timestamp: new Date(),
        isOutgoing: false,
      }

      // Should not throw
      expect(() => {
        chatStore.getState().updateLastMessagePreview('nonexistent@example.com', previewMsg)
      }).not.toThrow()

      // State should be unchanged (no new conversation created)
      expect(chatStore.getState().conversations.has('nonexistent@example.com')).toBe(false)
    })
  })

  describe('resolved MAM previews', () => {
    it.each(['plaintext', 'unsupported'] as const)('refreshes a same-timestamp %s preview without loading history', (resolution) => {
      const id = 'alice@example.com'
      const encrypted = { ...createMessage(id, '[Encrypted message: could not decrypt]'), encryptedPayload: '<openpgp/>' }
      chatStore.getState().addConversation({ ...createConversation(id), lastMessage: encrypted })
      const resolved = {
        ...encrypted,
        body: resolution === 'plaintext' ? 'Recovered content' : 'OMEMO fallback',
        encryptedPayload: undefined,
        ...(resolution === 'unsupported' && { unsupportedEncryption: { namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' } }),
      }
      chatStore.getState().updateLastMessagePreview(id, resolved)
      expect(chatStore.getState().conversationMeta.get(id)?.lastMessage).toEqual(resolved)
      expect(chatStore.getState().conversations.get(id)?.lastMessage).toEqual(resolved)
      expect(chatStore.getState().messages.get(id) ?? []).toEqual([])
      chatStore.getState().updateLastMessagePreview(id, encrypted)
      expect(chatStore.getState().conversationMeta.get(id)?.lastMessage).toEqual(resolved)
    })
  })

  describe('refreshLastMessageContent', () => {
    const conversationId = 'alice@example.com'
    const fixedTs = new Date('2024-01-15T12:00:00Z')

    function makeMsg(id: string, body: string, extra: Partial<Message> = {}): Message {
      return {
        stanzaId: undefined, originId: undefined,
        type: 'chat',
        id,
        conversationId,
        from: conversationId,
        body,
        timestamp: new Date(fixedTs.getTime()),
        isOutgoing: false,
        ...extra,
      }
    }

    it('heals the preview in place when it is the referenced message (same id and timestamp)', () => {
      chatStore.getState().addConversation(createConversation(conversationId))
      chatStore.getState().addMessage(makeMsg('m1', '[OpenPGP-encrypted message]', { encryptedPayload: '<x/>' }))
      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.body)
        .toBe('[OpenPGP-encrypted message]')

      // Deferred decrypt: same message, same timestamp, new body. The strict-newer
      // updateLastMessagePreview would refuse this — refreshLastMessageContent must not.
      chatStore.getState().refreshLastMessageContent(conversationId, 'm1', {
        body: 'decrypted hello',
        encryptedPayload: undefined,
      })

      const meta = chatStore.getState().conversationMeta.get(conversationId)
      expect(meta?.lastMessage?.body).toBe('decrypted hello')
      expect(meta?.lastMessage?.encryptedPayload).toBeUndefined()
      // Combined map (backward-compat) is healed too.
      expect(chatStore.getState().conversations.get(conversationId)?.lastMessage?.body)
        .toBe('decrypted hello')
    })

    it('does NOT touch the preview when the referenced message is not the current preview', () => {
      // Safety contract: a different (e.g. older) message decrypted in the durable
      // pass must never hijack the preview. This is what prevents a stale overwrite.
      chatStore.getState().addConversation(createConversation(conversationId))
      chatStore.getState().addMessage(makeMsg('current', 'current preview'))

      chatStore.getState().refreshLastMessageContent(conversationId, 'some-other-id', {
        body: 'should not appear',
      })

      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.body)
        .toBe('current preview')
    })

    it('matches the preview across id tiers (stanzaId)', () => {
      chatStore.getState().addConversation(createConversation(conversationId))
      chatStore.getState().addMessage(makeMsg('m1', '[OpenPGP-encrypted message]', { stanzaId: 'stanza-9' }))

      chatStore.getState().refreshLastMessageContent(conversationId, 'stanza-9', { body: 'cleartext' })

      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.body).toBe('cleartext')
    })

    it('does nothing (and does not throw) for a non-existent conversation', () => {
      expect(() => {
        chatStore.getState().refreshLastMessageContent('nobody@example.com', 'm1', { body: 'x' })
      }).not.toThrow()
      expect(chatStore.getState().conversations.has('nobody@example.com')).toBe(false)
    })
  })

  describe('loadMessagesFromCache — deferred-decrypt preview heal on open', () => {
    const conversationId = 'alice@example.com'
    const ts = new Date('2026-06-13T18:48:00Z')

    function encryptedPreview(): Message {
      return {
        type: 'chat',
        id: 'm1',
        stanzaId: undefined, originId: undefined,
        conversationId,
        from: conversationId,
        body: '[OpenPGP-encrypted message]',
        timestamp: new Date(ts.getTime()),
        isOutgoing: false,
        encryptedPayload: '<x/>',
      }
    }

    afterEach(() => {
      vi.mocked(messageCache.getMessages).mockReset()
      vi.mocked(messageCache.getMessages).mockResolvedValue([])
    })

    it('heals a stale encrypted preview when the cache copy of the same message is now decrypted', async () => {
      // The user's reported state: the message was decrypted in the durable cache
      // while the conversation was closed, but the persisted sidebar preview still
      // points at the encrypted copy (same id and timestamp — strict-newer refuses).
      chatStore.getState().addConversation({ ...createConversation(conversationId), lastMessage: encryptedPreview() })

      const decrypted: Message = { ...encryptedPreview(), body: 'now decrypted', encryptedPayload: undefined }
      vi.mocked(messageCache.getMessages).mockResolvedValue([decrypted])

      await chatStore.getState().loadMessagesFromCache(conversationId)

      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.body).toBe('now decrypted')
      expect(chatStore.getState().conversations.get(conversationId)?.lastMessage?.body).toBe('now decrypted')
    })

    it('does NOT churn the preview when the same-id cache copy is still encrypted (key locked)', async () => {
      chatStore.getState().addConversation({ ...createConversation(conversationId), lastMessage: encryptedPreview() })
      vi.mocked(messageCache.getMessages).mockResolvedValue([encryptedPreview()])

      await chatStore.getState().loadMessagesFromCache(conversationId)

      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.body)
        .toBe('[OpenPGP-encrypted message]')
    })
  })

  describe('mergeMAMMessages — deferred-decrypt preview heal', () => {
    const conversationId = 'alice@example.com'
    const ts = new Date('2026-06-13T18:48:00Z')

    it('heals a stale encrypted preview when MAM brings in the decrypted copy of that message', () => {
      const encryptedPreview: Message = {
        type: 'chat', id: 'm1', stanzaId: undefined, originId: undefined, conversationId, from: conversationId,
        body: '[OpenPGP-encrypted message]', timestamp: new Date(ts.getTime()),
        isOutgoing: false, encryptedPayload: '<x/>',
      }
      chatStore.getState().addConversation({ ...createConversation(conversationId), lastMessage: encryptedPreview })

      // MAM catch-up of the unopened conversation re-delivers the same message,
      // now decrypted (same id and timestamp, encrypted stash cleared).
      const decrypted: Message = { ...encryptedPreview, body: 'now decrypted', encryptedPayload: undefined }
      chatStore.getState().mergeMAMMessages(conversationId, [decrypted], {}, true, 'forward')

      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.body).toBe('now decrypted')
    })
  })

  describe('loadOlderMessagesFromCache (sliding window)', () => {
    const conversationId = 'alice@example.com'
    // Mirrors chatStore's RESIDENT_WINDOW_SIZE (formerly MAX_MESSAGES_PER_CONVERSATION).
    const RESIDENT_WINDOW_SIZE = 5000

    beforeEach(() => {
      vi.mocked(messageCache.getMessages).mockReset()
      chatStore.getState().addConversation(createConversation(conversationId))
    })

    function chatMsgAt(id: string, minuteOffset: number): Message {
      return {
        type: 'chat',
        id,
        stanzaId: undefined, originId: undefined,
        conversationId,
        from: conversationId,
        body: id,
        // minuteOffset is relative to a fixed epoch so older-batch ids sort before resident ids.
        timestamp: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + minuteOffset * 60000),
        isOutgoing: false,
      }
    }

    it('slides the window: keeps the just-loaded older batch and evicts the newest tail', async () => {
      // Seed the conversation at the resident cap - minutes 50..5049 so ids are 'resident-0'..'resident-4999'.
      const resident: Message[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(chatMsgAt(`resident-${i}`, 50 + i))
      }
      chatStore.setState((state) => {
        const newMessages = new Map(state.messages)
        newMessages.set(conversationId, resident)
        return { messages: newMessages }
      })

      // Cache returns 50 messages older than the current oldest resident message (minute 50).
      const olderBatch: Message[] = []
      for (let i = 0; i < 50; i++) {
        olderBatch.push(chatMsgAt(`older-${i}`, i))
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue(olderBatch)

      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)

      const messages = chatStore.getState().messages.get(conversationId)
      // Window size is preserved...
      expect(messages?.length).toBe(RESIDENT_WINDOW_SIZE)
      // ...but the just-loaded older batch is now resident (oldest id is from the older batch)...
      expect(messages?.[0].id).toBe('older-0')
      // ...which means the window slid: the newest 50 resident messages were evicted.
      expect(messages?.some((m) => m.id === 'resident-4999')).toBe(false)
      expect(messages?.[messages.length - 1].id).toBe('resident-4949')
    })
  })

  describe('windowAtLiveEdge gating (sliding window)', () => {
    const conversationId = 'alice@example.com'
    const RESIDENT_WINDOW_SIZE = 5000

    beforeEach(() => {
      vi.mocked(messageCache.getMessages).mockReset()
      vi.mocked(messageCache.saveMessageWithResult).mockClear()
      chatStore.getState().addConversation(createConversation(conversationId))
    })

    function chatMsgAt(id: string, minuteOffset: number): Message {
      return {
        type: 'chat',
        id,
        stanzaId: undefined, originId: undefined,
        conversationId,
        from: conversationId,
        body: id,
        timestamp: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + minuteOffset * 60000),
        isOutgoing: false,
      }
    }

    // Seed the conversation at the resident cap and slide the window up so its newest tail is evicted.
    function seedSlidWindow() {
      const resident: Message[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(chatMsgAt(`resident-${i}`, 50 + i))
      }
      chatStore.setState((state) => {
        const newMessages = new Map(state.messages)
        newMessages.set(conversationId, resident)
        return { messages: newMessages }
      })

      const olderBatch: Message[] = []
      for (let i = 0; i < 50; i++) {
        olderBatch.push(chatMsgAt(`older-${i}`, i))
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue(olderBatch)
    }

    it('appends a live message when the window is at the live edge (default/absent)', () => {
      const live = chatMsgAt('live-1', 10000)
      chatStore.getState().addMessage(live)

      const messages = chatStore.getState().messages.get(conversationId)
      expect(messages?.some((m) => m.id === 'live-1')).toBe(true)
      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.id).toBe('live-1')
    })

    it('sets windowAtLiveEdge false after a load-older that evicts the newest tail', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(false)
    })

    it('drops the parked record when jumping back to the latest, rather than recording true', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(false)

      await chatStore.getState().recenterToLatest(conversationId)
      // Absent, not `true`: a window that claims nothing is what a reader looks like before it
      // has ever scrolled, and `has()` is how the store tells the two apart.
      expect(chatStore.getState().windowAtLiveEdge.has(conversationId)).toBe(false)
    })

    it('keeps the window parked when load-newer cannot read the cache', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)
      vi.mocked(messageCache.readMessages).mockResolvedValueOnce({ status: 'unavailable' })

      expect(await chatStore.getState().loadNewerMessagesFromCache(conversationId)).toEqual([])
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(false)
    })

    it('claims the tail when load-newer reads an empty cache', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)
      vi.mocked(messageCache.getMessages).mockResolvedValue([])

      await chatStore.getState().loadNewerMessagesFromCache(conversationId)
      expect(chatStore.getState().windowAtLiveEdge.has(conversationId)).toBe(false)
    })

    it('reports an unreadable cache from jump-to-latest and still releases the window', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)
      vi.mocked(messageCache.readMessages).mockResolvedValueOnce({ status: 'unavailable' })

      expect(await chatStore.getState().recenterToLatest(conversationId)).toBe(false)
      // Released so the caller's fetch-latest from the archive lands in the window.
      expect(chatStore.getState().windowAtLiveEdge.has(conversationId)).toBe(false)
    })

    it('reports a readable cache from jump-to-latest', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)
      vi.mocked(messageCache.getMessages).mockResolvedValue([chatMsgAt('latest-1', 99999)])

      expect(await chatStore.getState().recenterToLatest(conversationId)).toBe(true)
    })

    it('leaves the resident window referentially stable when a live arrival is gated', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)

      const before = chatStore.getState().messages
      chatStore.getState().addMessage(chatMsgAt('live-1', 10000))
      // A gated arrival changes nothing about the window, so the map every message list
      // subscribes to must come back the same one.
      expect(chatStore.getState().messages).toBe(before)
    })

    it('does not append a live message when the window has slid off the live edge, but still persists to cache and updates meta', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(false)

      vi.mocked(messageCache.saveMessageWithResult).mockClear()
      const before = chatStore.getState().messages.get(conversationId)!
      const live = chatMsgAt('live-1', 10000)
      chatStore.getState().addMessage(live)

      const messages = chatStore.getState().messages.get(conversationId)!
      // Resident array is unchanged (no false-adjacency gap appended)...
      expect(messages.some((m) => m.id === 'live-1')).toBe(false)
      expect(messages.length).toBe(before.length)
      expect(messages[messages.length - 1].id).toBe(before[before.length - 1].id)
      // ...but the message is still persisted to IndexedDB...
      expect(messageCache.saveMessageWithResult).toHaveBeenCalledWith('chat', expect.objectContaining({ id: 'live-1' }))
      // ...and meta (sidebar preview + unread badge) still update.
      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.id).toBe('live-1')
      expect(chatStore.getState().conversationMeta.get(conversationId)?.unreadCount).toBe(1)
    })

    it('keeps a parked window on a latest-N load, which only jump-to-latest replaces', async () => {
      seedSlidWindow()
      await chatStore.getState().loadOlderMessagesFromCache(conversationId, 50)
      const parked = chatStore.getState().messages.get(conversationId)

      vi.mocked(messageCache.getMessages).mockResolvedValue([chatMsgAt('latest-1', 9000)])
      await chatStore.getState().loadMessagesFromCache(conversationId, { limit: 100 })
      expect(chatStore.getState().messages.get(conversationId)).toBe(parked)
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(false)

      await chatStore.getState().recenterToLatest(conversationId)
      expect(chatStore.getState().messages.get(conversationId)?.at(-1)?.id).toBe('latest-1')
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId) ?? true).toBe(true)
    })

    it('recenters an emptied window to the live edge on a latest-N load', async () => {
      chatStore.setState((state) => ({ windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(conversationId, false) }))

      vi.mocked(messageCache.getMessages).mockResolvedValue([chatMsgAt('latest-1', 9000)])
      await chatStore.getState().loadMessagesFromCache(conversationId, { limit: 100 })
      expect(chatStore.getState().messages.get(conversationId)?.map((m) => m.id)).toEqual(['latest-1'])
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId) ?? true).toBe(true)
    })

    it('does not include windowAtLiveEdge in the persisted partialize output', () => {
      chatStore.getState().addMessage(chatMsgAt('live-1', 10000))
      const persisted = chatStore.persist.getOptions().partialize!(chatStore.getState())
      expect('windowAtLiveEdge' in persisted).toBe(false)
    })

    it('mergeMAMMessages lands an empty window at the live edge on a fetch-latest merge', () => {
      chatStore.getState().setActiveConversation(conversationId)
      chatStore.setState((state) => ({ windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(conversationId, false) }))

      chatStore.getState().mergeMAMMessages(conversationId, [chatMsgAt('fresh-1', 20000)], {}, false, 'backward', { isFetchLatest: true })
      expect(chatStore.getState().messages.get(conversationId)?.map((m) => m.id)).toEqual(['fresh-1'])
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(true)
    })

    it('mergeMAMMessages does not flip windowAtLiveEdge back on a plain backward merge', () => {
      chatStore.getState().setActiveConversation(conversationId)
      chatStore.setState((state) => ({ windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(conversationId, false) }))

      chatStore.getState().mergeMAMMessages(conversationId, [chatMsgAt('older-1', 1)], {}, false, 'backward')
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(false)
    })

    it('does not attach forward or fetch-latest pages to a parked window, but still persists them and updates the preview', () => {
      chatStore.getState().setActiveConversation(conversationId)
      seedSlidWindow()
      chatStore.setState((state) => ({ windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(conversationId, false) }))
      const parked = chatStore.getState().messages.get(conversationId)
      vi.mocked(messageCache.saveMessages).mockClear()

      chatStore.getState().mergeMAMMessages(conversationId, [chatMsgAt('caught-up-1', 20000)], {}, true, 'forward')
      chatStore.getState().mergeMAMMessages(conversationId, [chatMsgAt('fetch-latest-1', 30000)], {}, false, 'backward', { isFetchLatest: true })

      // Attaching either page would splice it after resident-4999 and hide every cached message between.
      expect(chatStore.getState().messages.get(conversationId)).toBe(parked)
      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(false)
      expect(messageCache.saveMessages).toHaveBeenCalledWith('chat', [expect.objectContaining({ id: 'caught-up-1' })])
      expect(messageCache.saveMessages).toHaveBeenCalledWith('chat', [expect.objectContaining({ id: 'fetch-latest-1' })])
      expect(chatStore.getState().conversationMeta.get(conversationId)?.lastMessage?.id).toBe('fetch-latest-1')
    })
  })

  describe('loadNewerMessagesFromCache (sliding window)', () => {
    const conversationId = 'alice@example.com'
    const RESIDENT_WINDOW_SIZE = 5000

    beforeEach(() => {
      vi.mocked(messageCache.getMessages).mockReset()
      chatStore.getState().addConversation(createConversation(conversationId))
    })

    function chatMsgAt(id: string, minuteOffset: number): Message {
      return {
        type: 'chat',
        id,
        stanzaId: undefined, originId: undefined,
        conversationId,
        from: conversationId,
        body: id,
        timestamp: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + minuteOffset * 60000),
        isOutgoing: false,
      }
    }

    // Seed the conversation at the resident cap with a slid-up window (oldest resident is 'resident-0').
    function seedResidentWindow() {
      const resident: Message[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(chatMsgAt(`resident-${i}`, i))
      }
      chatStore.setState((state) => {
        const newMessages = new Map(state.messages)
        newMessages.set(conversationId, resident)
        const newWindowAtLiveEdge = new Map(state.windowAtLiveEdge)
        newWindowAtLiveEdge.set(conversationId, false)
        return { messages: newMessages, windowAtLiveEdge: newWindowAtLiveEdge }
      })
    }

    it('appends the newer batch and evicts the oldest at the bound', async () => {
      seedResidentWindow()

      // Cache returns 50 messages newer than the current newest resident message (minute 4999).
      const newerBatch: Message[] = []
      for (let i = 0; i < 50; i++) {
        newerBatch.push(chatMsgAt(`newer-${i}`, RESIDENT_WINDOW_SIZE + i))
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue(newerBatch)

      await chatStore.getState().loadNewerMessagesFromCache(conversationId, 50)

      const messages = chatStore.getState().messages.get(conversationId)
      // Window size is preserved...
      expect(messages?.length).toBe(RESIDENT_WINDOW_SIZE)
      // ...the just-loaded newer batch is now resident (newest id is from the newer batch)...
      expect(messages?.[messages.length - 1].id).toBe('newer-49')
      // ...which means the window slid down: the oldest 50 resident messages were evicted.
      expect(messages?.some((m) => m.id === 'resident-0')).toBe(false)
      expect(messages?.[0].id).toBe('resident-50')
    })

    it('queries the cache with an after-cursor at the newest resident timestamp', async () => {
      seedResidentWindow()
      vi.mocked(messageCache.getMessages).mockResolvedValue([])

      await chatStore.getState().loadNewerMessagesFromCache(conversationId, 50)

      const newestInMemory = chatMsgAt(`resident-${RESIDENT_WINDOW_SIZE - 1}`, RESIDENT_WINDOW_SIZE - 1)
      expect(messageCache.getMessages).toHaveBeenCalledWith('chat', conversationId, {
        after: newestInMemory.timestamp,
        limit: 50,
      })
    })

    it('sets windowAtLiveEdge true when the cache returns fewer than the limit (reached the tail)', async () => {
      seedResidentWindow()
      // Fewer than the requested limit ⇒ no more newer messages remain in the cache.
      const newerBatch = [chatMsgAt('newer-0', RESIDENT_WINDOW_SIZE)]
      vi.mocked(messageCache.getMessages).mockResolvedValue(newerBatch)

      await chatStore.getState().loadNewerMessagesFromCache(conversationId, 50)

      expect(chatStore.getState().windowAtLiveEdge.get(conversationId) ?? true).toBe(true)
    })

    it('leaves windowAtLiveEdge slid (false) when a full batch returns (more newer remain)', async () => {
      seedResidentWindow()
      const newerBatch: Message[] = []
      for (let i = 0; i < 50; i++) {
        newerBatch.push(chatMsgAt(`newer-${i}`, RESIDENT_WINDOW_SIZE + i))
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue(newerBatch)

      await chatStore.getState().loadNewerMessagesFromCache(conversationId, 50)

      expect(chatStore.getState().windowAtLiveEdge.get(conversationId)).toBe(false)
    })

    it('returns an empty array and does nothing when the conversation has no resident messages', async () => {
      const returned = await chatStore.getState().loadNewerMessagesFromCache(conversationId, 50)
      expect(returned).toEqual([])
      expect(messageCache.getMessages).not.toHaveBeenCalled()
    })
  })

  describe('recenterToLatest (sliding window)', () => {
    const conversationId = 'alice@example.com'
    const RESIDENT_WINDOW_SIZE = 5000

    beforeEach(() => {
      vi.mocked(messageCache.getMessages).mockReset()
      chatStore.getState().addConversation(createConversation(conversationId))
    })

    function chatMsgAt(id: string, minuteOffset: number): Message {
      return {
        type: 'chat',
        id,
        stanzaId: undefined, originId: undefined,
        conversationId,
        from: conversationId,
        body: id,
        timestamp: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + minuteOffset * 60000),
        isOutgoing: false,
      }
    }

    it('reloads the newest window and sets windowAtLiveEdge true', async () => {
      // Seed a slid-up window (evicted the newest tail via load-older).
      const resident: Message[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(chatMsgAt(`resident-${i}`, 50 + i))
      }
      chatStore.setState((state) => {
        const newMessages = new Map(state.messages)
        newMessages.set(conversationId, resident)
        const newWindowAtLiveEdge = new Map(state.windowAtLiveEdge)
        newWindowAtLiveEdge.set(conversationId, false)
        return { messages: newMessages, windowAtLiveEdge: newWindowAtLiveEdge }
      })

      const latestBatch = [chatMsgAt('latest-1', 90000)]
      vi.mocked(messageCache.getMessages).mockResolvedValue(latestBatch)

      await chatStore.getState().recenterToLatest(conversationId)

      expect(chatStore.getState().windowAtLiveEdge.get(conversationId) ?? true).toBe(true)
      const messages = chatStore.getState().messages.get(conversationId)
      expect(messages?.some((m) => m.id === 'latest-1')).toBe(true)
    })

    // Older history stuck on iPhone: scrolling to the real start sets isHistoryComplete, then
    // jumping to the latest evicts the oldest rows — "Beginning of conversation" must not stay.
    it('re-opens load-older when jump-to-latest evicts the rows that reached the start', async () => {
      const resident: Message[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(chatMsgAt(`resident-${i}`, i))
      }
      chatStore.setState((state) => ({
        messages: new Map(state.messages).set(conversationId, resident),
        windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(conversationId, false),
        mamQueryStates: new Map(state.mamQueryStates).set(conversationId, {
          ...getMAMQueryState(state.mamQueryStates, conversationId),
          isHistoryComplete: true,
        }),
      }))

      vi.mocked(messageCache.getMessages).mockResolvedValue(
        Array.from({ length: RESIDENT_WINDOW_SIZE }, (_, i) => chatMsgAt(`latest-${i}`, RESIDENT_WINDOW_SIZE + 600 + i))
      )
      await chatStore.getState().recenterToLatest(conversationId)

      const window = chatStore.getState().messages.get(conversationId)
      expect(window?.some((m) => m.id === 'resident-0')).toBe(false)
      expect(chatStore.getState().mamQueryStates.get(conversationId)?.isHistoryComplete).toBe(false)
    })

    // Review R2: leaving a conversation empties its window; reopening rehydrates only the newest cache slice.
    it('re-opens load-older when the window is emptied by switching away', async () => {
      chatStore.setState((state) => ({
        activeConversationId: conversationId,
        messages: new Map(state.messages).set(conversationId, [chatMsgAt('resident-0', 0), chatMsgAt('resident-1', 1)]),
        mamQueryStates: new Map(state.mamQueryStates).set(conversationId, {
          ...getMAMQueryState(state.mamQueryStates, conversationId),
          isHistoryComplete: true,
        }),
      }))

      chatStore.getState().setActiveConversation('bob@example.com')

      expect(chatStore.getState().messages.get(conversationId)).toBeUndefined()
      expect(chatStore.getState().mamQueryStates.get(conversationId)?.isHistoryComplete).toBe(false)
    })

    it('keeps the reached-the-start claim while the oldest row stays resident', async () => {
      const resident = [chatMsgAt('resident-0', 0), chatMsgAt('resident-1', 1)]
      chatStore.setState((state) => ({
        messages: new Map(state.messages).set(conversationId, resident),
        mamQueryStates: new Map(state.mamQueryStates).set(conversationId, {
          ...getMAMQueryState(state.mamQueryStates, conversationId),
          isHistoryComplete: true,
        }),
      }))

      vi.mocked(messageCache.getMessages).mockResolvedValue([chatMsgAt('latest-1', 10)])
      await chatStore.getState().recenterToLatest(conversationId)

      expect(chatStore.getState().messages.get(conversationId)?.map((m) => m.id)).toEqual(['resident-0', 'resident-1', 'latest-1'])
      expect(chatStore.getState().mamQueryStates.get(conversationId)?.isHistoryComplete).toBe(true)
    })

    it('sets windowAtLiveEdge true even when the cache has nothing newer (already-resident latest window)', async () => {
      vi.mocked(messageCache.getMessages).mockResolvedValue([])

      await chatStore.getState().recenterToLatest(conversationId)

      expect(chatStore.getState().windowAtLiveEdge.get(conversationId) ?? true).toBe(true)
    })
  })

  describe('activeConversations', () => {
    it('should return only non-archived conversations', () => {
      // Create multiple conversations
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))
      chatStore.getState().addConversation(createConversation('carol@example.com'))

      // Archive one
      chatStore.getState().archiveConversation('bob@example.com')

      // activeConversations should only return non-archived
      const active = chatStore.getState().activeConversations()
      expect(active).toHaveLength(2)
      expect(active.map(c => c.id)).toContain('alice@example.com')
      expect(active.map(c => c.id)).toContain('carol@example.com')
      expect(active.map(c => c.id)).not.toContain('bob@example.com')
    })

    it('should return empty array when all conversations are archived', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().archiveConversation('alice@example.com')

      const active = chatStore.getState().activeConversations()
      expect(active).toHaveLength(0)
    })

    it('should return all conversations when none are archived', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      chatStore.getState().addConversation(createConversation('bob@example.com'))

      const active = chatStore.getState().activeConversations()
      expect(active).toHaveLength(2)
    })
  })

  describe('setTargetMessageId', () => {
    it('should set targetMessageId', () => {
      chatStore.getState().setTargetMessageId('msg-123')
      expect(chatStore.getState().targetMessageId).toBe('msg-123')
    })

    it('should clear targetMessageId when set to null', () => {
      chatStore.getState().setTargetMessageId('msg-123')
      chatStore.getState().setTargetMessageId(null)
      expect(chatStore.getState().targetMessageId).toBeNull()
    })

    it('should start as null', () => {
      expect(chatStore.getState().targetMessageId).toBeNull()
    })

    it('should be reset when store is reset', () => {
      chatStore.getState().setTargetMessageId('msg-123')
      chatStore.getState().reset()
      expect(chatStore.getState().targetMessageId).toBeNull()
    })
  })

  // XEP-0424: a retraction can land while its target is outside the resident
  // window (only the ACTIVE conversation keeps messages in RAM). It is recorded
  // and replayed rather than dropped.
  describe('pending retractions', () => {
    const convId = 'peer@example.com'

    function incoming(id: string, body = 'to retract'): Message {
      return {
        type: 'chat',
        id,
        stanzaId: undefined, originId: undefined,
        conversationId: convId,
        from: convId,
        body,
        timestamp: new Date('2026-07-22T03:52:00Z'),
        isOutgoing: false,
      }
    }

    beforeEach(() => {
      chatStore.getState().addConversation(createConversation(convId))
    })

    it('tombstones the target when it arrives after the retraction', () => {
      chatStore.getState().recordPendingRetraction(convId, 'msg-1', convId)
      expect(chatStore.getState().pendingRetractions.get(convId)).toHaveLength(1)

      chatStore.getState().addMessage(incoming('msg-1'))

      expect(chatStore.getState().messages.get(convId)?.[0]).toMatchObject({
        id: 'msg-1',
        isRetracted: true,
      })
      expect(chatStore.getState().pendingRetractions.get(convId)).toMatchObject([{ targetId: 'msg-1' }])
    })

    // Review: a forwarded copy holds the forwarded text, so a deletion removes it from the resident row on every path.
    it('removes a forwarded copy from the resident row on a live retraction and on a replayed one', () => {
      const copy = { author: 'Bob', text: 'Ship it' }
      chatStore.setState({ activeConversationId: convId })
      chatStore.getState().addMessage({ ...incoming('live'), forwarded: copy })
      chatStore.getState().updateMessage(convId, 'live', { isRetracted: true, retractedAt: new Date() })
      expect(chatStore.getState().messages.get(convId)?.find(m => m.id === 'live')).toMatchObject({ isRetracted: true, forwarded: undefined })

      chatStore.getState().recordPendingRetraction(convId, 'late', convId)
      chatStore.getState().addMessage({ ...incoming('late'), forwarded: copy })
      expect(chatStore.getState().messages.get(convId)?.find(m => m.id === 'late')).toMatchObject({ isRetracted: true, forwarded: undefined })
    })

    it('applies to a resident target without recording anything', async () => {
      chatStore.setState({ activeConversationId: convId })
      chatStore.getState().addMessage(incoming('msg-1'))

      chatStore.getState().recordPendingRetraction(convId, 'msg-1', convId)

      expect(chatStore.getState().messages.get(convId)?.[0]).toMatchObject({ isRetracted: true })
      expect(chatStore.getState().pendingRetractions.get(convId) ?? []).toHaveLength(0)
      // The durable write resolves the identity ladder first, so it lands a few
      // microtasks after the synchronous store update.
      await flushRetractionStorage()
      expect(messageCache.updateMessage).toHaveBeenCalledWith(
        'chat',
        convId,
        'msg-1',
        expect.objectContaining({ isRetracted: true }),
        convId,
        null,
        // No exact cache key: the target is resident but has no cached row to pin,
        // so its own archive identity selects the row.
        expect.objectContaining({ id: 'msg-1', from: convId }),
      )
    })

    it('never tombstones a message authored by someone else', () => {
      chatStore.getState().recordPendingRetraction(convId, 'msg-1', 'mallory@example.com')

      chatStore.getState().addMessage(incoming('msg-1'))

      expect(chatStore.getState().messages.get(convId)?.[0].isRetracted).toBeUndefined()
      expect(chatStore.getState().pendingRetractions.get(convId) ?? []).toHaveLength(1)
    })

    it('replays the record when the conversation hydrates from the cache', async () => {
      chatStore.getState().recordPendingRetraction(convId, 'msg-1', convId)
      vi.mocked(messageCache.getMessages).mockResolvedValue([incoming('msg-1')])

      await chatStore.getState().loadMessagesFromCache(convId)

      expect(chatStore.getState().messages.get(convId)?.[0]).toMatchObject({ isRetracted: true })
      expect(chatStore.getState().pendingRetractions.get(convId)).toMatchObject([{ targetId: 'msg-1' }])
      // Hydration requests a durable row update before the pending record can be retired.
      await flushRetractionStorage()
      expect(messageCache.updateMessageWithResult).toHaveBeenCalledWith(
        'chat',
        convId,
        'msg-1',
        expect.objectContaining({ isRetracted: true }),
        convId,
        null,
        // No exact cache key: the target is resident but has no cached row to pin,
        // so its own archive identity selects the row.
        expect.objectContaining({ id: 'msg-1', from: convId }),
      )
    })

    it('replays the record when the target arrives in a MAM page', () => {
      chatStore.setState({ activeConversationId: convId })
      chatStore.getState().recordPendingRetraction(convId, 'msg-1', convId)

      chatStore.getState().mergeMAMMessages(convId, [incoming('msg-1')], {}, true, 'backward')

      expect(chatStore.getState().messages.get(convId)?.[0]).toMatchObject({
        id: 'msg-1',
        isRetracted: true,
      })
      expect(chatStore.getState().pendingRetractions.get(convId)).toMatchObject([{ targetId: 'msg-1' }])
      // The tombstone rides the archive write instead of racing it.
      expect(messageCache.saveMessages).toHaveBeenCalledWith('chat', [
        expect.objectContaining({ id: 'msg-1', isRetracted: true }),
      ])
    })

    it('is cleared by reset', () => {
      chatStore.getState().recordPendingRetraction(convId, 'msg-1', convId)
      chatStore.getState().reset()
      expect(chatStore.getState().pendingRetractions.size).toBe(0)
    })
  })
})

// Chat-only regressions that were filed with the chat/room parity drifts. The scenarios both
// stores share live in timeline.shared.test.ts.
describe('chatStore parity drift regressions', () => {
  const convId = 'peer@example.com'

  beforeEach(() => {
    _resetStorageScopeForTesting()
    localStorageMock.clear()
    chatStore.setState({
      conversationEntities: new Map(),
      conversationMeta: new Map(),
      conversations: new Map(),
      messages: new Map(),
      activeConversationId: null,
      archivedConversations: new Set(),
      firstNewMessageMarkers: new Map(),
      windowAtLiveEdge: new Map(),
      mamQueryStates: new Map(),
      conversationGaps: new Map(),
    })
    chatStore.getState().addConversation(createConversation(convId))
    chatStore.setState({ activeConversationId: convId })
  })

  afterEach(() => {
    setResidentWindowSize(5000)
  })

  // ---------------------------------------------------------------------------
  // historyFloor: when a conversation entered our world (#1081). NOT a read
  // position — the floor unread derivation counts from when there is no pointer
  // yet, so history predating the conversation cannot flood the badge.
  // ---------------------------------------------------------------------------
  describe('historyFloor at conversation creation', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('stamps historyFloor when a conversation is first created', () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      expect(chatStore.getState().conversationMeta.get('alice@example.com')?.historyFloor)
        .toBeInstanceOf(Date)
    })

    // Control: an implementation that stamps the floor on every addConversation
    // passes "floor is set" but fails this. The clock advance is load-bearing —
    // two calls in one tick would otherwise produce an equal Date and the
    // control could not fail.
    it('does NOT restamp historyFloor when an existing conversation is re-added', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-07-22T10:00:00Z'))
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const first = chatStore.getState().conversationMeta.get('alice@example.com')?.historyFloor

      vi.setSystemTime(new Date('2026-07-22T11:00:00Z'))
      chatStore.getState().addConversation(createConversation('alice@example.com', 'Alice Renamed'))

      expect(chatStore.getState().conversationMeta.get('alice@example.com')?.historyFloor)
        .toEqual(first)
    })

    // conversationMeta rides a plain JSON.stringify, so a Date lands on disk as
    // an ISO string. Restored without conversion it would still TYPE as Date
    // while comparing as a string — the exact trap the readPointer restore
    // already had to cover.
    it('restores historyFloor as a real Date across a persist round-trip', async () => {
      chatStore.getState().addConversation(createConversation('alice@example.com'))
      const stamped = chatStore.getState().conversationMeta.get('alice@example.com')?.historyFloor

      localStorageMock.getItem.mockImplementation((key: string) => localStorageMock._store[key] || null)
      await chatStore.persist.rehydrate()

      const restored = chatStore.getState().conversationMeta.get('alice@example.com')?.historyFloor
      expect(restored).toBeInstanceOf(Date)
      expect(restored).toEqual(stamped)
    })
  })
})

/**
 * Issue #1176 — characterisation of how the live-append path treats a DELAYED
 * arrival (offline replay, gateway history, the MAM `{ids}` fetch behind
 * deferred poll-closed verification): a live-path message carrying an older
 * timestamp.
 *
 * `appendLive` sorts the whole resident array (#1155), so a delayed
 * arrival is placed in timestamp order rather than at the live edge — and when
 * it is older than the window's oldest resident message and the window is
 * already at its bound, keep-newest drops it again in the same call. The pure
 * positioning/trim behaviour is pinned in `shared/messageTimeline.test.ts`;
 * this file pins the STORE-level consequence the pure function cannot show —
 * the durable cache write happens anyway, so the message is persisted while
 * being absent from the resident array the UI renders.
 */
describe('chatStore delayed live arrivals (#1176)', () => {
  const convId = 'peer@example.com'

  beforeEach(() => {
    _resetStorageScopeForTesting()
    localStorageMock.clear()
    chatStore.setState({
      conversationEntities: new Map(),
      conversationMeta: new Map(),
      conversations: new Map(),
      messages: new Map(),
      activeConversationId: null,
      archivedConversations: new Set(),
      firstNewMessageMarkers: new Map(),
      windowAtLiveEdge: new Map(),
      mamQueryStates: new Map(),
      conversationGaps: new Map(),
    })
    vi.clearAllMocks()
    _clearAllTransientForTesting()
    chatStore.getState().addConversation(createConversation(convId))
  })

  afterEach(() => {
    setResidentWindowSize(5000)
  })

  function arrival(id: string, iso: string, extra: Partial<Message> = {}): Message {
    return {
      stanzaId: undefined, originId: undefined,
      type: 'chat',
      id,
      conversationId: convId,
      from: convId,
      body: id,
      timestamp: new Date(iso),
      isOutgoing: false,
      ...extra,
    }
  }

  it('persists a delayed arrival trimmed out of the resident window to the durable cache', () => {
    setResidentWindowSize(3)
    // Fill the resident window to its bound with live messages.
    for (const [id, iso] of [
      ['live-1', '2024-01-15T10:01:00Z'],
      ['live-2', '2024-01-15T10:02:00Z'],
      ['live-3', '2024-01-15T10:03:00Z'],
    ] as const) {
      chatStore.getState().addMessage(arrival(id, iso))
    }
    vi.mocked(messageCache.saveMessageWithResult).mockClear()

    // Offline replay: reaches the live path now, stamped BEFORE the window's
    // oldest resident message.
    const delayed = arrival('offline-replay', '2024-01-15T09:00:00Z', { isDelayed: true })
    chatStore.getState().addMessage(delayed)

    const resident = chatStore.getState().messages.get(convId) || []
    // Sorted to the front, then dropped by keep-newest: not resident at all.
    expect(resident.map((m) => m.id)).toEqual(['live-1', 'live-2', 'live-3'])
    expect(resident.some((m) => m.id === 'offline-replay')).toBe(false)
    // ...yet it WAS written to IndexedDB, so it is durable-only: invisible in
    // the timeline until a cache slice pages it back in.
    expect(messageCache.saveMessageWithResult).toHaveBeenCalledTimes(1)
    expect(vi.mocked(messageCache.saveMessageWithResult).mock.calls[0][1]).toMatchObject({ id: 'offline-replay' })
  })

  it('positions a delayed arrival inside the resident window in timestamp order', () => {
    setResidentWindowSize(10) // above the fixture: the trim never engages here
    for (const [id, iso] of [
      ['live-1', '2024-01-15T10:01:00Z'],
      ['live-2', '2024-01-15T10:03:00Z'],
      ['live-3', '2024-01-15T10:05:00Z'],
    ] as const) {
      chatStore.getState().addMessage(arrival(id, iso))
    }

    chatStore.getState().addMessage(arrival('offline-replay', '2024-01-15T10:02:00Z', { isDelayed: true }))

    const resident = chatStore.getState().messages.get(convId) || []
    expect(resident.map((m) => m.id)).toEqual(['live-1', 'offline-replay', 'live-2', 'live-3'])
    // The sidebar preview is deliberately NOT dragged back by the delayed
    // arrival (see `shouldReplaceLastMessage` at the addMessage call site) —
    // pinned here so the two policies stay visibly independent.
    expect(chatStore.getState().conversationMeta.get(convId)?.lastMessage?.id).toBe('live-3')
  })
})
