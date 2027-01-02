import { describe, it, expect, beforeEach, afterEach, vi, expectTypeOf } from 'vitest'
import { searchStore, setSearchClient, deduplicateMAMResults, parseInPrefix, getInPrefixSuggestions, type SearchResult } from './searchStore'
import { chatStore } from './chatStore'
import { roomStore } from './roomStore'
import { connectionStore } from './connectionStore'
import * as searchIndex from '../utils/searchIndex'
import { filterToken } from '../utils/searchFilters'
import type { SearchIndexResult } from '../utils/searchIndex'
import * as messageCache from '../utils/messageCache'
import type { Message, RoomMessage } from '../core/types'

// Mock the search index to avoid IDB dependency in store tests
vi.mock('../utils/searchIndex', async () => {
  const actual = await vi.importActual('../utils/searchIndex')
  return {
    search: vi.fn().mockResolvedValue([]),
    isFilterIndexReady: vi.fn().mockResolvedValue(true),
    getFilterIndexState: vi.fn().mockResolvedValue({ status: 'usable' }),
    subscribeFilterIndex: vi.fn(() => () => {}),
    indexMessage: vi.fn().mockResolvedValue(undefined),
    indexMessages: vi.fn().mockResolvedValue(undefined),
    removeMessage: vi.fn().mockResolvedValue(undefined),
    updateMessage: vi.fn().mockResolvedValue(undefined),
    parseSearchQuery: (actual as Record<string, unknown>).parseSearchQuery,
    tokenize: (actual as Record<string, unknown>).tokenize,
  }
})

// Mock messageCache to avoid IDB dependency
// getMessages is kind-keyed: the chat and room reads keep separate mocks behind one dispatching function.
const { chatGetMessages, roomGetMessages } = vi.hoisted(() => ({
  chatGetMessages: vi.fn().mockResolvedValue([]),
  roomGetMessages: vi.fn().mockResolvedValue([]),
}))
vi.mock('../utils/messageCache', () => ({
  getMessages: vi.fn((kind: 'chat' | 'room', ...args: unknown[]) =>
    kind === 'room' ? roomGetMessages(...args) : chatGetMessages(...args)),
  areRetractedInCache: vi.fn().mockImplementation(async (messages: unknown[]) =>
    messages.map(() => false)
  ),
}))

// Mock localStorage for chatStore/roomStore (they use persist middleware)
const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value },
    removeItem: (key: string) => { delete store[key] },
    clear: () => { store = {} },
  }
})()
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

describe('searchStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    vi.mocked(messageCache.areRetractedInCache).mockReset()
    vi.mocked(messageCache.areRetractedInCache).mockImplementation(async (messages) =>
      messages.map(() => false)
    )

    // Reset search store state (including MAM fields)
    searchStore.setState({
      query: '',
      isSearching: false,
      results: [],
      error: null,
      previewResult: null,
      isSearchingMAM: false,
      mamResults: [],
      hasMoreMAMResults: false,
      mamError: null,
      searchScope: null,
      resultContext: new Map(),
      searchFilter: 'all',
      inPrefixSuggestions: [],
      isInPrefixActive: false,
    })

    // Set up chatStore with test data for conversation name resolution
    chatStore.setState({
      conversationEntities: new Map([
        ['alice@example.com', { id: 'alice@example.com', name: 'Alice', type: 'chat' as const }],
        ['bob@example.com', { id: 'bob@example.com', name: 'Bob', type: 'chat' as const }],
      ]),
      messages: new Map(),
      pendingRetractions: new Map(),
    })
    roomStore.setState({ rooms: new Map(), messages: new Map(), pendingRetractions: new Map() })
    setSearchClient(null)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // ===========================================================================
  // search action
  // ===========================================================================

  describe('search', () => {
    it('should set query and isSearching immediately', () => {
      searchStore.getState().search('hello')

      const state = searchStore.getState()
      expect(state.query).toBe('hello')
      expect(state.isSearching).toBe(true)
    })

    // Every notification re-renders the search UI. A keystroke has exactly one
    // synchronous effect — the query changed — so it must cost exactly one write.
    it('notifies subscribers once per keystroke', () => {
      searchStore.getState().search('hel')  // leave prefix state settled

      let notifications = 0
      const unsub = searchStore.subscribe(() => { notifications++ })
      searchStore.getState().search('hell')
      unsub()

      expect(notifications).toBe(1)
    })

    // Re-allocating an already-empty collection changes its identity, which defeats
    // the useShallow comparison in useSearch and forces a render for no state change.
    it('keeps referential identity of collections that stay empty', () => {
      searchStore.getState().search('hel')
      const before = searchStore.getState()

      searchStore.getState().search('hell')
      const after = searchStore.getState()

      expect(after.inPrefixSuggestions).toBe(before.inPrefixSuggestions)
      expect(after.mamResults).toBe(before.mamResults)
      expect(after.resultContext).toBe(before.resultContext)
    })

    it('should debounce the actual search call', () => {
      searchStore.getState().search('hello')

      // Search index should NOT be called yet (debounce)
      expect(searchIndex.search).not.toHaveBeenCalled()

      // Advance past debounce time (300ms)
      vi.advanceTimersByTime(300)

      expect(searchIndex.search).toHaveBeenCalledWith('hello', { limit: 50 })
    })

    it('should cancel previous debounce when typing continues', () => {
      searchStore.getState().search('hel')
      vi.advanceTimersByTime(100) // Only 100ms elapsed

      searchStore.getState().search('hello')
      vi.advanceTimersByTime(100) // 100ms after second call

      // Still not called - debounce restarted
      expect(searchIndex.search).not.toHaveBeenCalled()

      vi.advanceTimersByTime(200) // Total 300ms after last call

      // Should only search for the final query
      expect(searchIndex.search).toHaveBeenCalledTimes(1)
      expect(searchIndex.search).toHaveBeenCalledWith('hello', { limit: 50 })
    })

    it('should preserve raw query for controlled input but trim for search execution', () => {
      searchStore.getState().search('  hello  ')

      // Raw query preserved for controlled input display
      expect(searchStore.getState().query).toBe('  hello  ')

      // But the debounced search should use the trimmed value
      vi.advanceTimersByTime(300)
      expect(searchIndex.search).toHaveBeenCalledWith('hello', { limit: 50 })
    })

    it('should clear results for empty query', () => {
      // Set some existing state
      searchStore.setState({
        query: 'old',
        results: [{ indexId: 'test', messageId: 'test', conversationId: 'x', conversationName: 'X', isRoom: false, from: 'y', timestamp: 0, body: 'z', matchSnippet: null, source: 'local' as const }],
        isSearching: true,
      })

      searchStore.getState().search('')

      const state = searchStore.getState()
      expect(state.query).toBe('')
      expect(state.results).toEqual([])
      expect(state.isSearching).toBe(false)
    })

    it('should enrich results with conversation names', async () => {
      const mockResults: SearchIndexResult[] = [
        {
          indexId: 'chat:msg-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'msg-1',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          timestamp: Date.now(),
          isRoom: false,
          body: 'Hello from Alice',
        },
      ]
      vi.mocked(searchIndex.search).mockResolvedValueOnce(mockResults)

      searchStore.getState().search('hello')
      vi.advanceTimersByTime(300)

      // Wait for the async search to complete
      await vi.runAllTimersAsync()

      const state = searchStore.getState()
      expect(state.results).toHaveLength(1)
      expect(state.results[0].conversationName).toBe('Alice')
      expect(state.isSearching).toBe(false)
    })

    it('should fall back to conversationId when name not found', async () => {
      const mockResults: SearchIndexResult[] = [
        {
          indexId: 'chat:msg-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'msg-1',
          conversationId: 'unknown@example.com',
          from: 'unknown@example.com',
          timestamp: Date.now(),
          isRoom: false,
          body: 'Message from unknown',
        },
      ]
      vi.mocked(searchIndex.search).mockResolvedValueOnce(mockResults)

      searchStore.getState().search('message')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      const state = searchStore.getState()
      expect(state.results[0].conversationName).toBe('unknown@example.com')
    })

    it('should generate match snippets', async () => {
      const mockResults: SearchIndexResult[] = [
        {
          indexId: 'chat:msg-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'msg-1',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          timestamp: Date.now(),
          isRoom: false,
          body: 'The quarterly report is ready for review',
        },
      ]
      vi.mocked(searchIndex.search).mockResolvedValueOnce(mockResults)

      searchStore.getState().search('quarterly')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      const state = searchStore.getState()
      expect(state.results[0].matchSnippet).not.toBeNull()
      expect(state.results[0].matchSnippet!.text).toContain('quarterly')
    })

    it('excludes a stale local hit covered by a verified pending retraction', async () => {
      const timestamp = new Date()
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'chat:deleted-message',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        messageId: 'deleted-message',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        timestamp: timestamp.getTime(),
        isRoom: false,
        body: 'launchcode',
      }])
      chatStore.setState({
        pendingRetractions: new Map([['alice@example.com', [{
          targetId: 'deleted-message',
          actorJid: 'alice@example.com',
          retractedAt: timestamp.getTime(),
        }]]]),
      })

      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results).toEqual([])
    })

    it('excludes an indexed cache miss covered by a verified pending retraction', async () => {
      const timestamp = new Date()
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'chat:uncached-message',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        messageId: 'uncached-message',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        timestamp: timestamp.getTime(),
        isRoom: false,
        body: 'launchcode',
      }])
      chatStore.setState({
        pendingRetractions: new Map([['alice@example.com', [{
          targetId: 'uncached-message',
          actorJid: 'alice@example.com',
          retractedAt: timestamp.getTime(),
        }]]]),
      })

      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results).toEqual([])
      expect(messageCache.areRetractedInCache).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'uncached-message' }),
      ])
    })

    it('keeps an ordinary local hit when a pending retraction has another author', async () => {
      const timestamp = new Date()
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'chat:ordinary-message',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        messageId: 'ordinary-message',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        timestamp: timestamp.getTime(),
        isRoom: false,
        body: 'launchcode',
      }])
      chatStore.setState({
        pendingRetractions: new Map([['alice@example.com', [{
          targetId: 'ordinary-message',
          actorJid: 'mallory@example.com',
          retractedAt: timestamp.getTime(),
        }]]]),
      })

      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results.map(result => result.messageId)).toEqual(['ordinary-message'])
    })

    it('excludes a stale local hit while its resident message is already retracted', async () => {
      const timestamp = new Date()
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'chat:resident-retraction',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        messageId: 'resident-retraction',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        timestamp: timestamp.getTime(),
        isRoom: false,
        body: 'launchcode',
      }])
      chatStore.setState({
        messages: new Map([['alice@example.com', [{
          id: 'resident-retraction',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'launchcode',
          timestamp,
          isOutgoing: false,
          type: 'chat',
          isRetracted: true,
        }]]]),
      })

      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results).toEqual([])
      expect(messageCache.areRetractedInCache).not.toHaveBeenCalled()
    })

    it('excludes a nonresident cached tombstone without a pending retraction', async () => {
      const timestamp = new Date()
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'chat:cached-retraction',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        messageId: 'cached-retraction',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        timestamp: timestamp.getTime(),
        isRoom: false,
        body: 'launchcode',
      }])
      vi.mocked(messageCache.areRetractedInCache).mockResolvedValueOnce([true])

      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results).toEqual([])
    })

    it('scopes colliding room message ids by sender', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = new Date()
      const aliceMessage: RoomMessage = {
        id: 'shared-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        body: 'launchcode from Alice',
        timestamp,
        isOutgoing: false,
        type: 'groupchat' as const,
        isRetracted: true,
      }
      const bobMessage: RoomMessage = {
        id: 'shared-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/Bob`,
        nick: 'Bob',
        body: 'launchcode from Bob',
        timestamp,
        isOutgoing: false,
        type: 'groupchat' as const,
      }
      roomStore.setState({ messages: new Map([[roomJid, [bobMessage]]]) })
      vi.mocked(searchIndex.search).mockResolvedValueOnce([
        {
          indexId: 'room:alice:shared-id',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'shared-id',
          conversationId: roomJid,
          from: aliceMessage.from,
          nick: aliceMessage.nick,
          timestamp: timestamp.getTime(),
          isRoom: true,
          body: aliceMessage.body,
        },
        {
          indexId: 'room:bob:shared-id',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'shared-id',
          conversationId: roomJid,
          from: bobMessage.from,
          nick: bobMessage.nick,
          timestamp: timestamp.getTime(),
          isRoom: true,
          body: bobMessage.body,
        },
      ])
      vi.mocked(messageCache.areRetractedInCache).mockResolvedValueOnce([true])

      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results.map(result => result.from)).toEqual([bobMessage.from])
    })

    it('batches mixed cache verdicts without weakening retraction checks', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = new Date()
      const cachedRetracted: Message = {
        id: 'cached-retracted',
        stanzaId: undefined, originId: undefined,
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        body: 'launchcode deleted',
        timestamp,
        isOutgoing: false,
        type: 'chat' as const,
        isRetracted: true,
      }
      const cachedOrdinary: Message = {
        id: 'cached-ordinary',
        stanzaId: undefined, originId: undefined,
        conversationId: 'bob@example.com',
        from: 'bob@example.com',
        body: 'launchcode ordinary',
        timestamp,
        isOutgoing: false,
        type: 'chat' as const,
      }
      const aliceRoomMessage: RoomMessage = {
        id: 'shared-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        body: 'launchcode deleted room',
        timestamp,
        isOutgoing: false,
        type: 'groupchat' as const,
        isRetracted: true,
      }
      const bobRoomMessage: RoomMessage = {
        id: 'shared-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/Bob`,
        nick: 'Bob',
        body: 'launchcode ordinary room',
        timestamp,
        isOutgoing: false,
        type: 'groupchat' as const,
      }
      roomStore.setState({ messages: new Map([[roomJid, [bobRoomMessage]]]) })
      chatStore.setState({
        pendingRetractions: new Map([['alice@example.com', [{
          targetId: 'uncached-retracted',
          actorJid: 'alice@example.com',
          retractedAt: timestamp.getTime(),
        }]]]),
      })
      vi.mocked(searchIndex.search).mockResolvedValueOnce([
        {
          indexId: 'chat:cached-retracted',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: cachedRetracted.id,
          conversationId: cachedRetracted.conversationId,
          from: cachedRetracted.from,
          timestamp: timestamp.getTime(),
          isRoom: false,
          body: cachedRetracted.body,
        },
        {
          indexId: 'chat:cached-ordinary',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: cachedOrdinary.id,
          conversationId: cachedOrdinary.conversationId,
          from: cachedOrdinary.from,
          timestamp: timestamp.getTime(),
          isRoom: false,
          body: cachedOrdinary.body,
        },
        {
          indexId: 'chat:uncached-retracted',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'uncached-retracted',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          timestamp: timestamp.getTime(),
          isRoom: false,
          body: 'launchcode uncached',
        },
        {
          indexId: 'room:alice:shared-id',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: aliceRoomMessage.id,
          conversationId: roomJid,
          from: aliceRoomMessage.from,
          nick: aliceRoomMessage.nick,
          timestamp: timestamp.getTime(),
          isRoom: true,
          body: aliceRoomMessage.body,
        },
        {
          indexId: 'room:bob:shared-id',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: bobRoomMessage.id,
          conversationId: roomJid,
          from: bobRoomMessage.from,
          nick: bobRoomMessage.nick,
          timestamp: timestamp.getTime(),
          isRoom: true,
          body: bobRoomMessage.body,
        },
      ])
      vi.mocked(messageCache.areRetractedInCache).mockResolvedValueOnce([
        true,
        false,
        false,
        true,
      ])

      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results.map(result => result.indexId)).toEqual([
        'chat:cached-ordinary',
        'room:bob:shared-id',
      ])
      expect(messageCache.areRetractedInCache).toHaveBeenCalledTimes(1)
      expect(messageCache.areRetractedInCache).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'cached-retracted' }),
        expect.objectContaining({ id: 'cached-ordinary' }),
        expect.objectContaining({ id: 'uncached-retracted' }),
        expect.objectContaining({ id: 'shared-id', roomJid }),
      ])
    })

    it('should handle search errors gracefully', async () => {
      vi.mocked(searchIndex.search).mockRejectedValueOnce(new Error('IDB error'))

      searchStore.getState().search('hello')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      const state = searchStore.getState()
      expect(state.isSearching).toBe(false)
      expect(state.error).toBe('IDB error')
      expect(state.results).toEqual([])
    })

    it('should discard stale results when query changes', async () => {
      // First search returns results
      const staleResults: SearchIndexResult[] = [
        {
          indexId: 'chat:msg-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'msg-1',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          timestamp: Date.now(),
          isRoom: false,
          body: 'Stale result',
        },
      ]

      // Mock search to return stale results but after a delay
      vi.mocked(searchIndex.search).mockImplementation(async (query) => {
        if (query === 'stale') return staleResults
        return []
      })

      searchStore.getState().search('stale')
      vi.advanceTimersByTime(100) // Don't complete debounce

      // Change query before first search completes
      searchStore.getState().search('fresh')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      // Should have searched for 'fresh', not 'stale'
      const state = searchStore.getState()
      expect(state.query).toBe('fresh')
    })
  })

  // ===========================================================================
  // clearSearch
  // ===========================================================================

  describe('clearSearch', () => {
    it('should reset all state', () => {
      searchStore.setState({
        query: 'test',
        isSearching: true,
        results: [{ indexId: 'x', messageId: 'x', conversationId: 'y', conversationName: 'Y', isRoom: false, from: 'z', timestamp: 0, body: 'w', matchSnippet: null, source: 'local' as const }],
        error: 'some error',
      })

      searchStore.getState().clearSearch()

      const state = searchStore.getState()
      expect(state.query).toBe('')
      expect(state.isSearching).toBe(false)
      expect(state.results).toEqual([])
      expect(state.error).toBeNull()
    })

    it('should cancel pending debounced search', () => {
      searchStore.getState().search('hello')
      // Don't advance timers — debounce still pending

      searchStore.getState().clearSearch()
      vi.advanceTimersByTime(500) // Advance past debounce

      // The search should not have been executed
      expect(searchIndex.search).not.toHaveBeenCalled()
    })

    it('should also clear MAM state', () => {
      searchStore.setState({
        query: 'test',
        mamResults: [{ indexId: 'mam:1', messageId: 'm1', conversationId: 'x', conversationName: 'X', isRoom: false, from: 'y', timestamp: 0, body: 'z', matchSnippet: null, source: 'mam' as const }],
        isSearchingMAM: true,
        hasMoreMAMResults: true,
        mamError: 'some error',
      })

      searchStore.getState().clearSearch()

      const state = searchStore.getState()
      expect(state.mamResults).toEqual([])
      expect(state.isSearchingMAM).toBe(false)
      expect(state.hasMoreMAMResults).toBe(false)
      expect(state.mamError).toBeNull()
    })
  })

  // ===========================================================================
  // deduplicateMAMResults
  // ===========================================================================

  describe('deduplicateMAMResults', () => {
    const makeResult = (messageId: string, source: 'local' | 'mam'): SearchResult => ({
      indexId: `${source}:${messageId}`,
      messageId,
      conversationId: 'alice@example.com',
      conversationName: 'Alice',
      isRoom: false,
      from: 'alice@example.com',
      timestamp: Date.now(),
      body: 'test message',
      matchSnippet: null,
      source,
    })

    it.each(['stanzaId', 'originId'] as const)('keeps chat twins separated by %s while removing a replay', tier => {
      const first = { ...makeResult('shared', 'local'), [tier]: 'first' }
      const second = { ...makeResult('shared', 'mam'), [tier]: 'second' }
      const replay = { ...first, messageId: 'rewritten', source: 'mam' as const }
      const otherConversation = { ...first, conversationId: 'bob@example.com', source: 'mam' as const }
      expect(deduplicateMAMResults([first], [second, replay, otherConversation])).toEqual([second, otherConversation])
      expect(deduplicateMAMResults([second], [first])).toEqual([first])
    })

    it('should filter out MAM results that already exist in local results', () => {
      const local = [makeResult('msg-1', 'local'), makeResult('msg-2', 'local')]
      const mam = [makeResult('msg-2', 'mam'), makeResult('msg-3', 'mam')]

      const result = deduplicateMAMResults(local, mam)

      expect(result).toHaveLength(1)
      expect(result[0].messageId).toBe('msg-3')
    })

    it('should return all MAM results when no overlap with local', () => {
      const local = [makeResult('msg-1', 'local')]
      const mam = [makeResult('msg-2', 'mam'), makeResult('msg-3', 'mam')]

      const result = deduplicateMAMResults(local, mam)

      expect(result).toHaveLength(2)
    })

    it('should return empty array when all MAM results are duplicates', () => {
      const local = [makeResult('msg-1', 'local'), makeResult('msg-2', 'local')]
      const mam = [makeResult('msg-1', 'mam'), makeResult('msg-2', 'mam')]

      const result = deduplicateMAMResults(local, mam)

      expect(result).toEqual([])
    })

    it('keeps occupant-conflicting room results with the same client id', () => {
      const local = [{
        ...makeResult('shared', 'local'),
        indexId: 'local:occupant-a',
        conversationId: 'room@conference.example.com',
        isRoom: true,
        from: 'room@conference.example.com/Alice',
        occupantId: 'occupant-a',
      }]
      const mam = [{
        ...makeResult('shared', 'mam'),
        indexId: 'mam:occupant-b',
        conversationId: 'room@conference.example.com',
        isRoom: true,
        from: 'room@conference.example.com/Alice',
        occupantId: 'occupant-b',
      }]

      expect(deduplicateMAMResults(local, mam)).toEqual(mam)
    })

    it('projects the delivery evidence into search results', () => {
      expectTypeOf<SearchResult>().toHaveProperty('receivedAt')
      expectTypeOf<SearchResult>().toHaveProperty('isDelayed')
      expectTypeOf<SearchResult>().toHaveProperty('isOutgoing')
    })

    // Neither occupant ids nor archive ids: only the delivery channel tells a
    // live result from its archive copy (docs/MESSAGE_IDENTIFIERS.md §3).
    describe('a room result with only the from+id rung', () => {
      // A live result's receipt instant is its timestamp; an archive copy is
      // received later than the stamp it carries.
      const room = (source: 'local' | 'mam', timestamp: number, isDelayed?: boolean): SearchResult => ({
        ...makeResult('shared', source),
        conversationId: 'room@conference.example.com',
        isRoom: true,
        from: 'room@conference.example.com/Alice',
        timestamp,
        receivedAt: isDelayed ? timestamp + 5_000 : timestamp,
        ...(isDelayed ? { isDelayed } : {}),
      })

      it('keeps an equidistant delayed result separate from two first deliveries', () => {
        const local = [room('local', 1000), room('local', 2000)]
        const delayed = { ...room('mam', 1500, true), receivedAt: 3000 }
        expect(deduplicateMAMResults(local, [delayed])).toEqual([delayed])
        expect(deduplicateMAMResults([...local].reverse(), [delayed])).toEqual([delayed])
        expect(deduplicateMAMResults(local, [{ ...delayed, timestamp: 1900 }])).toEqual([])
      })

      it('dedups the archive copy of a live result', () => {
        expect(deduplicateMAMResults([room('local', 1_000)], [room('mam', 1_200, true)])).toEqual([])
      })

      it('keeps a second live result received at another instant', () => {
        const other = room('mam', 2_000)
        expect(deduplicateMAMResults([room('local', 1_000)], [other])).toEqual([other])
      })
    })

    // F3: the dedup is now strictly NARROWER than the old messageId-only Set —
    // it also requires the ladder to agree. That is right for occupant
    // collisions, but it means any disagreement between the local and MAM
    // projections of ONE message surfaces it twice instead of once. These pin
    // the fields the two projections must agree on, so a future change to
    // either projection fails here rather than as a duplicated search result.
    it('still dedups when only the MAM side carries the archive id', () => {
      const local = makeResult('msg-1', 'local')
      const mam = { ...makeResult('msg-1', 'mam'), stanzaId: 'ARCHIVE-1' }

      expect(deduplicateMAMResults([local], [mam])).toHaveLength(0)
    })

    it('still dedups when only the local side carries the archive id', () => {
      const local = { ...makeResult('msg-1', 'local'), stanzaId: 'ARCHIVE-1' }
      const mam = makeResult('msg-1', 'mam')

      expect(deduplicateMAMResults([local], [mam])).toHaveLength(0)
    })

    // The one that would bite: `from` participates in the lowest rung, so the two
    // projections must derive it from the same field. If one ever normalises and
    // the other does not, the user sees the result twice.
    it('does NOT dedup when the projections disagree on the sender', () => {
      const local = makeResult('msg-1', 'local')
      const mam = { ...makeResult('msg-1', 'mam'), from: 'alice@example.com/phone' }

      expect(deduplicateMAMResults([local], [mam])).toHaveLength(1)
    })

    it('should handle empty inputs', () => {
      expect(deduplicateMAMResults([], [])).toEqual([])
      expect(deduplicateMAMResults([makeResult('msg-1', 'local')], [])).toEqual([])
      expect(deduplicateMAMResults([], [makeResult('msg-1', 'mam')])).toHaveLength(1)
    })
  })

  // ===========================================================================
  // setSearchScope
  // ===========================================================================

  describe('setSearchScope', () => {
    it('should set the search scope', () => {
      searchStore.getState().setSearchScope('alice@example.com')

      expect(searchStore.getState().searchScope).toBe('alice@example.com')
    })

    it('should clear the search scope', () => {
      searchStore.setState({ searchScope: 'alice@example.com' })

      searchStore.getState().setSearchScope(null)

      expect(searchStore.getState().searchScope).toBeNull()
    })

    it('should reset results when scope changes', () => {
      searchStore.setState({
        results: [{ indexId: 'x', messageId: 'x', conversationId: 'y', conversationName: 'Y', isRoom: false, from: 'z', timestamp: 0, body: 'w', matchSnippet: null, source: 'local' as const }],
        mamResults: [{ indexId: 'mam:x', messageId: 'x2', conversationId: 'y', conversationName: 'Y', isRoom: false, from: 'z', timestamp: 0, body: 'w', matchSnippet: null, source: 'mam' as const }],
      })

      searchStore.getState().setSearchScope('bob@example.com')

      const state = searchStore.getState()
      expect(state.results).toEqual([])
      expect(state.mamResults).toEqual([])
    })

    it('should re-run local search with scope when query exists', () => {
      searchStore.setState({ query: 'hello' })

      searchStore.getState().setSearchScope('alice@example.com')
      vi.advanceTimersByTime(0) // synchronous re-search

      // executeSearch is called with conversationId filter
      expect(searchStore.getState().isSearching).toBe(true)
    })

    it('should pass conversationId filter to searchIndex when scoped', async () => {
      searchStore.setState({ query: 'hello', searchScope: 'alice@example.com' })
      searchStore.getState().setSearchScope('alice@example.com')

      // Manually trigger the search since setSearchScope calls executeSearch
      await vi.runAllTimersAsync()

      expect(searchIndex.search).toHaveBeenCalledWith('hello', expect.objectContaining({
        conversationId: 'alice@example.com',
      }))
    })
  })

  // ===========================================================================
  // resultContext (context messages around search results)
  // ===========================================================================

  describe('resultContext', () => {
    it('keeps archive-conflicting chat twins in both context directions', async () => {
      const result: SearchIndexResult = { indexId: 'chat:match', messageId: 'shared', conversationId: 'alice@example.com',
        from: 'alice@example.com', stanzaId: 'match', originId: undefined, occupantId: undefined,
        timestamp: 2000, isRoom: false, body: 'searchable match' }
      const message: Message = { type: 'chat', id: result.messageId, conversationId: result.conversationId,
        from: result.from, stanzaId: result.stanzaId, originId: undefined, body: result.body,
        timestamp: new Date(result.timestamp), isOutgoing: false }
      vi.mocked(searchIndex.search).mockResolvedValueOnce([result])
      chatGetMessages
        .mockResolvedValueOnce([{ ...message, stanzaId: 'before', body: 'earlier twin', timestamp: new Date(1000) }])
        .mockResolvedValueOnce([message, { ...message, stanzaId: 'after', body: 'later twin', timestamp: new Date(3000) }])
      searchStore.getState().search('searchable')
      await vi.runAllTimersAsync()
      expect(searchStore.getState().resultContext.get(result.indexId)).toMatchObject({
        before: [{ body: 'earlier twin' }], after: [{ body: 'later twin' }],
      })
    })

    const now = Date.now()

    it('should fetch context messages after local search completes', async () => {
      const mockResults: SearchIndexResult[] = [
        {
          indexId: 'chat:msg-2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'msg-2',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          timestamp: now,
          isRoom: false,
          body: 'Hello from Alice',
        },
      ]
      vi.mocked(searchIndex.search).mockResolvedValueOnce(mockResults)

      // Set up messageCache to return context messages
      chatGetMessages
        .mockResolvedValueOnce([
          { id: 'msg-1', stanzaId: undefined, originId: undefined, conversationId: 'alice@example.com', from: 'alice@example.com', body: 'Previous message', timestamp: new Date(now - 5000), isOutgoing: false, type: 'chat' as const },
        ]) // before
        .mockResolvedValueOnce([
          { id: 'msg-3', stanzaId: undefined, originId: undefined, conversationId: 'alice@example.com', from: 'bob@example.com', body: 'Next message', timestamp: new Date(now + 5000), isOutgoing: false, type: 'chat' as const },
        ]) // after

      searchStore.getState().search('hello')
      await vi.runAllTimersAsync()

      // Wait for async context fetch
      await vi.waitFor(() => {
        expect(searchStore.getState().resultContext.size).toBe(1)
      })

      const ctx = searchStore.getState().resultContext.get('chat:msg-2')
      expect(ctx).toBeDefined()
      expect(ctx!.before).toHaveLength(1)
      expect(ctx!.before[0].body).toBe('Previous message')
      expect(ctx!.after).toHaveLength(1)
      expect(ctx!.after[0].body).toBe('Next message')
    })

    it('should not include the matched message itself in context', async () => {
      const mockResults: SearchIndexResult[] = [
        {
          indexId: 'chat:msg-2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'msg-2',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          timestamp: now,
          isRoom: false,
          body: 'Hello from Alice',
        },
      ]
      vi.mocked(searchIndex.search).mockResolvedValueOnce(mockResults)

      // "after" query returns the matched message + a next message
      chatGetMessages
        .mockResolvedValueOnce([]) // before: nothing
        .mockResolvedValueOnce([
          { id: 'msg-2', stanzaId: undefined, originId: undefined, conversationId: 'alice@example.com', from: 'alice@example.com', body: 'Hello from Alice', timestamp: new Date(now), isOutgoing: false, type: 'chat' as const },
          { id: 'msg-3', stanzaId: undefined, originId: undefined, conversationId: 'alice@example.com', from: 'bob@example.com', body: 'Reply', timestamp: new Date(now + 5000), isOutgoing: false, type: 'chat' as const },
        ]) // after: includes matched msg + next

      searchStore.getState().search('hello')
      await vi.runAllTimersAsync()

      await vi.waitFor(() => {
        expect(searchStore.getState().resultContext.size).toBe(1)
      })

      const ctx = searchStore.getState().resultContext.get('chat:msg-2')
      expect(ctx!.after).toHaveLength(1)
      expect(ctx!.after[0].body).toBe('Reply')
    })

    // A reused nick in a room with neither occupant ids nor archive ids: Alice's
    // tombstone and Bob's live row share from+id. Bob's archive copy is about
    // Bob's row, the one closest in time, never Alice's.
    it('resolves Bob\'s archive copy to Bob\'s row, as a result and as context', async () => {
      const roomJid = 'team@conference.example.com'
      const from = `${roomJid}/alice`
      const shared = { id: 'reused', from, nick: 'alice', roomJid, type: 'groupchat' as const, isOutgoing: false,
        stanzaId: undefined, originId: undefined, occupantId: undefined }
      const alice: RoomMessage = { ...shared, body: '', timestamp: new Date(now - 60_000), receivedAt: new Date(now - 60_000), isRetracted: true }
      const bob: RoomMessage = { ...shared, body: 'bob launchcode', timestamp: new Date(now), receivedAt: new Date(now) }
      const bobArchived: RoomMessage = { ...bob, timestamp: new Date(now + 250), receivedAt: new Date(now + 500), isDelayed: true }
      roomStore.setState({ messages: new Map([[roomJid, [alice, bob]]]) })
      vi.mocked(searchIndex.search).mockResolvedValueOnce([
        {
          indexId: 'room:bob', stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'reused', conversationId: roomJid, from, nick: 'alice',
          timestamp: now + 250, isRoom: true, body: 'bob launchcode', isDelayed: true, receivedAt: now + 500,
        },
        {
          indexId: 'room:carol', stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'carol-1', conversationId: roomJid, from: `${roomJid}/carol`, nick: 'carol',
          timestamp: now + 5_000, isRoom: true, body: 'carol launchcode',
        },
      ])
      roomGetMessages.mockImplementation(async (_jid, options) =>
        options?.before && +options.before === now + 5_000 ? [bobArchived] : [])

      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results.map((result) => result.body).sort()).toEqual(['bob launchcode', 'carol launchcode'])
      await vi.waitFor(() => {
        expect(searchStore.getState().resultContext.get('room:carol')?.before).toEqual([
          expect.objectContaining({ body: 'bob launchcode', isRetracted: undefined }),
        ])
      })
    })

    it.each([1500, 1900])('selects context exclusions across both buckets for stamp %i', async (stamp) => {
      const roomJid = 'team@conference.example.com'
      const from = `${roomJid}/alice`
      const shared = { id: 'reused', roomJid, from, nick: 'alice', type: 'groupchat' as const,
        isOutgoing: false, stanzaId: undefined, originId: undefined, occupantId: undefined }
      const alice: RoomMessage = { ...shared, body: 'first launchcode', timestamp: new Date(1000), receivedAt: new Date(1000) }
      const bob: RoomMessage = { ...shared, body: 'second launchcode', timestamp: new Date(2000), receivedAt: new Date(2000) }
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'room:delayed', messageId: 'reused', conversationId: roomJid, from, nick: 'alice',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        timestamp: stamp, receivedAt: 3000, isDelayed: true, isRoom: true, body: 'delayed launchcode',
      }])
      roomGetMessages.mockImplementation(async (_jid, options) =>
        options?.before ? [alice] : [bob])
      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()
      const context = searchStore.getState().resultContext.get('room:delayed')
      expect(context?.before.map(row => row.body)).toEqual(['first launchcode'])
      expect(context?.after.map(row => row.body)).toEqual(stamp === 1500 ? ['second launchcode'] : [])
    })

    it('keeps an occupant-conflicting same-id room row in context', async () => {
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'room:occupant-a',
        stanzaId: undefined,
        originId: undefined,
        occupantId: 'occupant-a',
        messageId: 'shared',
        conversationId: 'room@conference.example.com',
        from: 'room@conference.example.com/Alice',
        nick: 'Alice',
        timestamp: now,
        isRoom: true,
        body: 'Matched message',
      }])
      roomGetMessages
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{
          id: 'shared',
          stanzaId: undefined, originId: undefined,
          roomJid: 'room@conference.example.com',
          from: 'room@conference.example.com/Alice',
          nick: 'Alice',
          occupantId: 'occupant-b',
          body: 'Different occupant',
          timestamp: new Date(now + 5000),
          isOutgoing: false,
          type: 'groupchat',
        }])

      searchStore.getState().search('matched')
      await vi.runAllTimersAsync()

      await vi.waitFor(() => {
        expect(searchStore.getState().resultContext.size).toBe(1)
      })
      expect(searchStore.getState().resultContext.get('room:occupant-a')?.after).toEqual([
        expect.objectContaining({ body: 'Different occupant' }),
      ])
    })

    it('marks a verified pending retraction as deleted context without dropping its place', async () => {
      const contextTimestamp = new Date(now - 5000)
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'chat:msg-2',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        messageId: 'msg-2',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        timestamp: now,
        isRoom: false,
        body: 'Hello from Alice',
      }])
      chatGetMessages
        .mockResolvedValueOnce([{
          id: 'msg-1',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'launchcode',
          timestamp: contextTimestamp,
          isOutgoing: false,
          type: 'chat',
        }])
        .mockResolvedValueOnce([])
      chatStore.setState({
        pendingRetractions: new Map([['alice@example.com', [{
          targetId: 'msg-1',
          actorJid: 'alice@example.com',
          retractedAt: now,
        }]]]),
      })

      searchStore.getState().search('hello')
      await vi.runAllTimersAsync()

      await vi.waitFor(() => {
        expect(searchStore.getState().resultContext.size).toBe(1)
      })
      const context = searchStore.getState().resultContext.get('chat:msg-2')
      expect(context?.before).toEqual([expect.objectContaining({
        body: 'launchcode',
        isRetracted: true,
      })])
    })

    it('marks a cached tombstone as deleted context without a pending retraction', async () => {
      const contextTimestamp = new Date(now - 5000)
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'chat:msg-2',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        messageId: 'msg-2',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        timestamp: now,
        isRoom: false,
        body: 'Hello from Alice',
      }])
      chatGetMessages
        .mockResolvedValueOnce([{
          id: 'cached-tombstone',
          stanzaId: undefined, originId: undefined,
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'launchcode',
          timestamp: contextTimestamp,
          isOutgoing: false,
          type: 'chat',
          isRetracted: true,
        }])
        .mockResolvedValueOnce([])

      searchStore.getState().search('hello')
      await vi.runAllTimersAsync()

      await vi.waitFor(() => {
        expect(searchStore.getState().resultContext.size).toBe(1)
      })
      expect(searchStore.getState().resultContext.get('chat:msg-2')?.before).toEqual([
        expect.objectContaining({ body: 'launchcode', isRetracted: true }),
      ])
    })

    it.each(['cache', 'resident', 'pending'])('preserves Spam moderation in both room context projections from %s', async source => {
      const roomJid = 'room@conference.example.com'
      const metadata = { isModerated: true as const, moderationReason: 'Spam', moderatedBy: `${roomJid}/Moderator` }
      const before = { type: 'groupchat' as const, roomJid, id: 'spam-before', stanzaId: 'archive-before', originId: undefined,
        from: `${roomJid}/Spammer`, nick: 'Spammer', occupantId: 'spammer', body: 'spam before', timestamp: new Date(now - 5000), isOutgoing: false }
      const after = { ...before, id: 'spam-after', stanzaId: 'archive-after', body: 'spam after', timestamp: new Date(now + 5000) }

      const tombstones = [before, after].map(message => ({ ...message, isRetracted: true, ...metadata }))
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'room:matched', stanzaId: 'matched-archive', originId: undefined, occupantId: 'other',
        messageId: 'matched', conversationId: roomJid, from: `${roomJid}/Other`, nick: 'Other',
        timestamp: now, isRoom: true, body: 'legitimate match',
      }])
      roomGetMessages
        .mockResolvedValueOnce([source === 'cache' ? tombstones[0] : before])
        .mockResolvedValueOnce([source === 'cache' ? tombstones[1] : after])
      if (source === 'resident') roomStore.setState({ messages: new Map([[roomJid, tombstones]]) })
      if (source === 'pending') roomStore.setState({ pendingRetractions: new Map([[roomJid, [before, after].map(message => ({
        targetId: message.stanzaId, actorJid: roomJid, retractedAt: now, moderation: metadata,
      }))]]) })
      searchStore.getState().search('legitimate')
      await vi.runAllTimersAsync()
      await vi.waitFor(() => expect(searchStore.getState().resultContext.size).toBe(1))
      const context = searchStore.getState().resultContext.get('room:matched')
      expect(context?.before).toEqual([expect.objectContaining({ isRetracted: true, ...metadata, roomMessage: expect.objectContaining({ id: before.id, stanzaId: before.stanzaId, occupantId: before.occupantId, roomJid }) })])
      expect(context?.after).toEqual([expect.objectContaining({ isRetracted: true, ...metadata, roomMessage: expect.objectContaining({ id: after.id, stanzaId: after.stanzaId, occupantId: after.occupantId, roomJid }) })])
    })

    it('should clear resultContext when query changes', () => {
      searchStore.setState({
        resultContext: new Map([['test', { before: [], after: [] }]]),
      })

      searchStore.getState().search('new query')

      expect(searchStore.getState().resultContext.size).toBe(0)
    })

    it('should clear resultContext on clearSearch', () => {
      searchStore.setState({
        resultContext: new Map([['test', { before: [], after: [] }]]),
      })

      searchStore.getState().clearSearch()

      expect(searchStore.getState().resultContext.size).toBe(0)
    })
  })

  // ===========================================================================
  // searchMAM
  // ===========================================================================

  describe('searchMAM', () => {
    it.each(['stanzaId', 'originId'] as const)('keeps distinct chat %s keys across conversations and appended pages', async tier => {
      const first: Message = { type: 'chat', conversationId: 'alice@example.com', from: 'me@example.com',
        id: 'shared', stanzaId: undefined, originId: undefined, [tier]: 'first', body: 'hello first', timestamp: new Date(1000), isOutgoing: true }
      const second = { ...first, [tier]: 'second', body: 'hello second' }
      const elsewhere = { ...first, conversationId: 'bob@example.com', body: 'hello elsewhere' }
      const client = createMockMAMClient()
      client.messages.searchMessages
        .mockResolvedValueOnce({ messages: [first, elsewhere].map(message => ({ ...message, isDelayed: true })), complete: false, page: { first: 'page-one' } })
        .mockResolvedValueOnce({ messages: [first, second].map(message => ({ ...message, isDelayed: true })), complete: true, page: { first: 'page-two' } })
      setSearchClient(client as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'hello' })
      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()
      expect(searchStore.getState().mamResults).toHaveLength(2)
      searchStore.getState().loadMoreMAMResults()
      await vi.runAllTimersAsync()
      const results = searchStore.getState().mamResults
      expect(results.map(result => result.body).sort()).toEqual(['hello elsewhere', 'hello first', 'hello second'])
      expect(new Set(results.map(result => result.indexId)).size).toBe(3)
      searchStore.getState().setPreviewResult(results[2])
      expect(searchStore.getState().previewResult?.body).toBe('hello second')
    })

    it.each(['stanzaId', 'originId'] as const)('resolves rewritten client IDs by %s in local and archive search', async (tier) => {
      const roomJid = 'team@conference.example.com'
      const shared = { roomJid, from: `${roomJid}/alice`, nick: 'alice', type: 'groupchat' as const,
        isOutgoing: false, stanzaId: undefined, originId: undefined, occupantId: undefined }
      const alice: RoomMessage = { ...shared, id: 'i', body: '', timestamp: new Date(1000), receivedAt: new Date(1000), isRetracted: true }
      const bob: RoomMessage = { ...shared, id: 'j', [tier]: 'S', body: 'bob launchcode', timestamp: new Date(2000), receivedAt: new Date(2000) }
      const archived: RoomMessage = { ...bob, id: 'i', receivedAt: new Date(3000), isDelayed: true }
      roomStore.setState({ rooms: new Map([[roomJid, { jid: roomJid } as any]]), messages: new Map([[roomJid, [alice, bob]]]) })
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'room:bob', messageId: archived.id, conversationId: roomJid, from: archived.from,
        nick: archived.nick, stanzaId: archived.stanzaId, originId: archived.originId, occupantId: undefined,
        timestamp: 2000, receivedAt: 3000, isDelayed: true, isRoom: true, body: archived.body,
      }])
      searchStore.getState().search('launchcode')
      await vi.runAllTimersAsync()
      expect(searchStore.getState().results).toEqual([expect.objectContaining({ body: 'bob launchcode', [tier]: 'S' })])

      const client = createMockMAMClient({ searchRoomArchiveResults: [archived] })
      setSearchClient(client as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'launchcode', searchScope: roomJid, results: [], mamResults: [] })
      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()
      expect(searchStore.getState().mamResults).toEqual([expect.objectContaining({ body: 'bob launchcode', [tier]: 'S' })])
      expect(roomStore.getState().messages.get(roomJid)).toEqual([alice, bob])
      expect(bob.isRetracted).toBeUndefined()
    })

    it('projects separate room-scoped keys for confirmed messages with reused client IDs', async () => {
      const roomJid = 'team@conference.example.com'
      const message: RoomMessage = { type: 'groupchat', roomJid, id: 'reused', stanzaId: undefined, originId: undefined, occupantId: 'same-author',
        from: `${roomJid}/Alice`, nick: 'Alice', body: 'hello first', timestamp: new Date(1000), isOutgoing: false }
      const rows = ['archive-a', 'archive-b'].map((stanzaId, index) => {
        const row = { ...message, stanzaId, body: `hello ${index}`, timestamp: new Date(1000 + index) }
        return { ...row }
      })
      roomStore.setState({ rooms: new Map([[roomJid, { jid: roomJid } as any]]) })
      const client = createMockMAMClient({ searchRoomArchiveResults: rows })
      setSearchClient(client as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'hello', searchScope: roomJid })
      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()
      const firstRoom = searchStore.getState().mamResults
      expect(firstRoom).toHaveLength(2)
      expect(new Set(firstRoom.map(result => result.indexId)).size).toBe(2)
      expect(firstRoom.map(result => result.stanzaId).sort()).toEqual(['archive-a', 'archive-b'])
      searchStore.getState().setPreviewResult(firstRoom[1])
      expect(searchStore.getState().previewResult?.stanzaId).toBe(firstRoom[1].stanzaId)
      const secondRoom = 'other@conference.example.com'
      roomStore.setState({ rooms: new Map([[secondRoom, { jid: secondRoom } as any]]) })
      client.messages.searchRoomMessages.mockResolvedValueOnce({ messages: rows.map(row => ({ ...row, roomJid: secondRoom,
        from: `${secondRoom}/Alice` })), complete: true, page: {} })
      searchStore.setState({ query: 'hello', searchScope: secondRoom, mamResults: [] })
      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()
      expect(searchStore.getState().mamResults).toHaveLength(2)
      expect(searchStore.getState().mamResults.some(result => firstRoom.some(first => first.indexId === result.indexId))).toBe(false)
    })

    it('should not execute MAM search without a client reference', () => {
      setSearchClient(null)
      searchStore.setState({ query: 'hello' })

      searchStore.getState().searchMAM()

      // Should not set isSearchingMAM since there's no client
      expect(searchStore.getState().isSearchingMAM).toBe(false)
    })

    it('should not execute MAM search without a query', () => {
      const mockClient = createMockMAMClient()
      setSearchClient(mockClient as any)
      searchStore.setState({ query: '' })

      searchStore.getState().searchMAM()

      expect(searchStore.getState().isSearchingMAM).toBe(false)
    })

    it('should set isSearchingMAM when starting a MAM search', async () => {
      const mockClient = createMockMAMClient()
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'hello' })

      searchStore.getState().searchMAM()

      expect(searchStore.getState().isSearchingMAM).toBe(true)

      // Clean up
      await vi.runAllTimersAsync()
    })

    it('should show error for global search without fulltext support', async () => {
      const mockClient = createMockMAMClient()
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(false)
      searchStore.setState({ query: 'hello', searchScope: null })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      const state = searchStore.getState()
      expect(state.isSearchingMAM).toBe(false)
      expect(state.mamError).toContain('does not support')
    })

    it('should call searchArchive for global fulltext search', async () => {
      const mockClient = createMockMAMClient()
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'hello', searchScope: null })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      expect(mockClient.messages.searchMessages).toHaveBeenCalledWith(expect.objectContaining({
        query: 'hello',
        max: 20,
      }))
    })

    it('should call searchArchive with "with" filter for conversation-scoped fulltext search', async () => {
      const mockClient = createMockMAMClient()
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'hello', searchScope: 'alice@example.com' })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      expect(mockClient.messages.searchMessages).toHaveBeenCalledWith(expect.objectContaining({
        query: 'hello',
        with: 'alice@example.com',
      }))
    })

    it('should call searchConversationByPaging for scoped search without fulltext', async () => {
      const mockClient = createMockMAMClient()
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(false)
      searchStore.setState({ query: 'hello', searchScope: 'alice@example.com' })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      expect(mockClient.messages.searchConversationHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'hello',
          with: 'alice@example.com',
        }),
        expect.any(AbortSignal)
      )
    })

    it('should deduplicate MAM results against local results', async () => {
      const mockClient = createMockMAMClient({
        searchArchiveResults: [
          { id: 'msg-1', conversationId: 'alice@example.com', from: 'alice@example.com', body: 'hello world', timestamp: new Date() },
          { id: 'msg-2', conversationId: 'alice@example.com', from: 'alice@example.com', body: 'hello again', timestamp: new Date() },
        ],
      })
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)

      // Set up local results that overlap with msg-1
      searchStore.setState({
        query: 'hello',
        searchScope: null,
        results: [{ indexId: 'local:msg-1', messageId: 'msg-1', conversationId: 'alice@example.com', conversationName: 'Alice', isRoom: false, from: 'alice@example.com', timestamp: Date.now(), body: 'hello world', matchSnippet: null, source: 'local' as const }],
      })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      const state = searchStore.getState()
      // Only msg-2 should appear in MAM results (msg-1 is deduplicated)
      expect(state.mamResults).toHaveLength(1)
      expect(state.mamResults[0].messageId).toBe('msg-2')
    })

    it('excludes a chat archive result covered by a verified pending retraction', async () => {
      const timestamp = new Date()
      const mockClient = createMockMAMClient({
        searchArchiveResults: [{
          id: 'deleted-chat-result',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'launchcode',
          timestamp,
        }],
      })
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      chatStore.setState({
        pendingRetractions: new Map([['alice@example.com', [{
          targetId: 'deleted-chat-result',
          actorJid: 'alice@example.com',
          retractedAt: timestamp.getTime(),
        }]]]),
      })
      searchStore.setState({ query: 'launchcode', searchScope: null })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      expect(searchStore.getState().mamResults).toEqual([])
    })

    it('suppresses a cached chat tombstone before reading the server body', async () => {
      const timestamp = new Date()
      let bodyReads = 0
      const serverMessage = {
        id: 'cached-chat-tombstone',
        conversationId: 'alice@example.com',
        from: 'alice@example.com',
        get body() {
          bodyReads++
          return 'launchcode'
        },
        timestamp,
        isOutgoing: false,
        isDelayed: true,
        type: 'chat' as const,
      }
      const mockClient = createMockMAMClient()
      mockClient.messages.searchMessages.mockResolvedValueOnce({
        messages: [serverMessage],
        complete: true,
        page: {},
      })
      vi.mocked(messageCache.areRetractedInCache).mockResolvedValueOnce([true])
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'launchcode', searchScope: null })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      expect(bodyReads).toBe(0)
      expect(searchStore.getState().mamResults).toEqual([])
      expect(searchStore.getState().mamError).toBeNull()
    })

    it('excludes a room archive result when the occupant authorship matches', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = new Date()
      const mockClient = createMockMAMClient({
        searchRoomArchiveResults: [{
          id: 'deleted-room-result',
          stanzaId: 'deleted-room-archive',
          roomJid,
          from: `${roomJid}/Alice`,
          nick: 'Alice',
          occupantId: 'occupant-alice',
          body: 'launchcode',
          timestamp,
        }],
      })
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      roomStore.setState({
        rooms: new Map([[roomJid, { jid: roomJid } as any]]),
        pendingRetractions: new Map([[roomJid, [{
          targetId: 'deleted-room-archive',
          actorJid: `${roomJid}/Alice`,
          actorOccupantId: 'occupant-alice',
          retractedAt: timestamp.getTime(),
        }]]]),
      })
      searchStore.setState({ query: 'launchcode', searchScope: roomJid })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      expect(searchStore.getState().mamResults).toEqual([])
    })

    it('does not inherit a departed occupant resident tombstone', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = new Date()
      const shared: RoomMessage = {
        id: 'colliding-room-result',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        body: 'launchcode',
        timestamp,
        isOutgoing: false,
        type: 'groupchat' as const,
      }
      roomStore.setState({
        rooms: new Map([[roomJid, { jid: roomJid } as any]]),
        messages: new Map([[roomJid, [
          {
            ...shared,
            occupantId: 'occupant-departed',
            body: '',
            isRetracted: true,
          },
          { ...shared, occupantId: 'occupant-newcomer' },
        ]]]),
      })
      const mockClient = createMockMAMClient({
        searchRoomArchiveResults: [{
          ...shared,
          occupantId: 'occupant-newcomer',
        }],
      })
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'launchcode', searchScope: roomJid })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      expect(searchStore.getState().mamResults).toHaveLength(1)
    })

    // A room result projected without `type` is filed as a conversation-less CHAT
    // document that no room-scoped removal can ever find, and without its archive,
    // origin and occupant ids it is an ownerless one: a retraction verified through
    // the archive id cannot prove it names that document, so a deleted body
    // survives in search.
    it('indexes a remote room result as an owned room document', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = new Date()
      const mockClient = createMockMAMClient({
        searchRoomArchiveResults: [{
          id: 'm1',
          roomJid,
          from: `${roomJid}/Alice`,
          nick: 'Alice',
          occupantId: 'occupant-alice',
          stanzaId: 'ARCHIVE-1',
          originId: 'ORIGIN-1',
          body: 'launchcode',
          timestamp,
        }],
      })
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      roomStore.setState({ rooms: new Map([[roomJid, { jid: roomJid } as any]]) })
      searchStore.setState({ query: 'launchcode', searchScope: roomJid })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      const indexed = vi.mocked(searchIndex.indexMessages).mock.calls.flatMap(([batch]) => batch)
      expect(indexed).toHaveLength(1)
      expect(indexed[0]).toMatchObject({
        type: 'groupchat',
        roomJid,
        id: 'm1',
        stanzaId: 'ARCHIVE-1',
        originId: 'ORIGIN-1',
        occupantId: 'occupant-alice',
      })
    })

    it('carries the identity fields onto a remote 1:1 result too', async () => {
      const mockClient = createMockMAMClient({
        searchArchiveResults: [{
          id: 'c1',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          body: 'launchcode',
          timestamp: new Date(),
        }],
      })
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'launchcode', searchScope: null })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      const indexed = vi.mocked(searchIndex.indexMessages).mock.calls.flatMap(([batch]) => batch)
      expect(indexed).toHaveLength(1)
      expect(indexed[0]).toMatchObject({ type: 'chat', conversationId: 'alice@example.com', id: 'c1' })
    })

    it('suppresses a cached room tombstone before reading the server body', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = new Date()
      let bodyReads = 0
      const serverMessage = {
        id: 'cached-room-tombstone',
        roomJid,
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        get body() {
          bodyReads++
          return 'launchcode'
        },
        timestamp,
        isOutgoing: false,
        type: 'groupchat' as const,
      }
      const mockClient = createMockMAMClient()
      mockClient.messages.searchRoomMessages.mockResolvedValueOnce({
        messages: [serverMessage],
        complete: true,
        page: {},
      })
      vi.mocked(messageCache.areRetractedInCache).mockResolvedValueOnce([true])
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      roomStore.setState({ rooms: new Map([[roomJid, { jid: roomJid } as any]]) })
      searchStore.setState({ query: 'launchcode', searchScope: roomJid })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      expect(bodyReads).toBe(0)
      expect(searchStore.getState().mamResults).toEqual([])
      expect(searchStore.getState().mamError).toBeNull()
    })

    it('should handle MAM search errors gracefully', async () => {
      const mockClient = createMockMAMClient()
      mockClient.messages.searchMessages.mockRejectedValueOnce(new Error('Server error'))
      setSearchClient(mockClient as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'hello', searchScope: null })

      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()

      const state = searchStore.getState()
      expect(state.isSearchingMAM).toBe(false)
      expect(state.mamError).toBe('Server error')
    })

    it('should reset MAM results when query changes', () => {
      searchStore.setState({
        query: 'old',
        mamResults: [{ indexId: 'mam:1', messageId: 'm1', conversationId: 'x', conversationName: 'X', isRoom: false, from: 'y', timestamp: 0, body: 'z', matchSnippet: null, source: 'mam' as const }],
        hasMoreMAMResults: true,
      })

      searchStore.getState().search('new query')

      const state = searchStore.getState()
      expect(state.mamResults).toEqual([])
      expect(state.hasMoreMAMResults).toBe(false)
    })
  })

  // ===========================================================================
  // search with scope (local search filtering)
  // ===========================================================================

  describe('search with scope', () => {
    it('should include source field in local results', async () => {
      const mockResults: SearchIndexResult[] = [
        {
          indexId: 'chat:msg-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          messageId: 'msg-1',
          conversationId: 'alice@example.com',
          from: 'alice@example.com',
          timestamp: Date.now(),
          isRoom: false,
          body: 'Hello from Alice',
        },
      ]
      vi.mocked(searchIndex.search).mockResolvedValueOnce(mockResults)

      searchStore.getState().search('hello')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      const state = searchStore.getState()
      expect(state.results[0].source).toBe('local')
    })

    it('uses local index occupant identity to recognize a resident tombstone', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = Date.now()
      const shared: RoomMessage = {
        id: 'colliding-local-result',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        body: 'launchcode',
        timestamp: new Date(timestamp),
        isOutgoing: false,
        type: 'groupchat' as const,
      }
      roomStore.setState({
        rooms: new Map([[roomJid, { jid: roomJid } as any]]),
        messages: new Map([[roomJid, [
          { ...shared, stanzaId: 'ARCHIVE-OLD', occupantId: 'occupant-departed' },
          {
            ...shared,
            stanzaId: 'ARCHIVE-NEW',
            occupantId: 'occupant-newcomer',
            body: '',
            isRetracted: true,
          },
        ]]]),
      })
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'room:ARCHIVE-NEW',
        messageId: shared.id,
        conversationId: roomJid,
        from: shared.from,
        nick: shared.nick,
        timestamp,
        isRoom: true,
        body: 'launchcode',
        stanzaId: 'ARCHIVE-NEW',
        originId: 'ORIGIN-NEW',
        occupantId: 'occupant-newcomer',
      }])

      searchStore.getState().search('launchcode')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results).toEqual([])
      expect(messageCache.areRetractedInCache).not.toHaveBeenCalled()
    })

    it('continues to a stronger resident reference after an ambiguous client id', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = Date.now()
      const shared: RoomMessage = {
        id: 'reused-client-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        body: 'launchcode',
        timestamp: new Date(timestamp),
        isOutgoing: false,
        type: 'groupchat' as const,
      }
      roomStore.setState({
        rooms: new Map([[roomJid, { jid: roomJid } as any]]),
        messages: new Map([[roomJid, [
          { ...shared, stanzaId: 'ARCHIVE-OLD', occupantId: 'occupant-departed' },
          {
            ...shared,
            stanzaId: 'ARCHIVE-NEW',
            occupantId: 'occupant-newcomer',
            body: '',
            isRetracted: true,
          },
        ]]]),
      })
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'room:ARCHIVE-NEW',
        originId: undefined, occupantId: undefined,
        messageId: shared.id,
        conversationId: roomJid,
        from: shared.from,
        nick: shared.nick,
        timestamp,
        isRoom: true,
        body: 'launchcode',
        stanzaId: 'ARCHIVE-NEW',
      }])

      searchStore.getState().search('launchcode')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results).toEqual([])
      expect(messageCache.areRetractedInCache).not.toHaveBeenCalled()
    })

    it('checks the complete cache identity when a resident chat row only shares the client id', async () => {
      const conversationId = 'alice@example.com'
      const timestamp = Date.now()
      chatStore.setState({
        messages: new Map([[conversationId, [{
          id: 'shared-client-id',
          conversationId,
          from: conversationId,
          body: 'unrelated resident body',
          timestamp: new Date(timestamp - 1000),
          isOutgoing: false,
          type: 'chat' as const,
          stanzaId: 'ARCHIVE-OTHER',
          originId: undefined,
        }]]]),
      })
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'chat:ARCHIVE-TARGET',
        messageId: 'shared-client-id',
        conversationId,
        from: conversationId,
        timestamp,
        isRoom: false,
        body: 'launchcode',
        stanzaId: 'ARCHIVE-TARGET',
        originId: undefined,
        occupantId: undefined,
      }])
      vi.mocked(messageCache.areRetractedInCache).mockImplementationOnce(async (messages) =>
        messages.map((message) => message.stanzaId === 'ARCHIVE-TARGET')
      )

      searchStore.getState().search('launchcode')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results).toEqual([])
      expect(messageCache.areRetractedInCache).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'shared-client-id', stanzaId: 'ARCHIVE-TARGET' }),
      ])
    })

    it('keeps every identity tier when checking a nonresident cache tombstone', async () => {
      const roomJid = 'team@conference.example.com'
      const timestamp = Date.now()
      vi.mocked(searchIndex.search).mockResolvedValueOnce([{
        indexId: 'room:ARCHIVE-SHARED',
        messageId: 'rewritten-client-id',
        conversationId: roomJid,
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        timestamp,
        isRoom: true,
        body: 'launchcode',
        stanzaId: 'ARCHIVE-SHARED',
        originId: 'ORIGIN-SHARED',
        occupantId: 'occupant-alice',
      }])
      vi.mocked(messageCache.areRetractedInCache).mockImplementationOnce(async (messages) =>
        messages.map((message) =>
          message.stanzaId === 'ARCHIVE-SHARED' &&
          message.originId === 'ORIGIN-SHARED' &&
          message.type === 'groupchat' &&
          message.occupantId === 'occupant-alice'
        )
      )

      searchStore.getState().search('launchcode')
      vi.advanceTimersByTime(300)
      await vi.runAllTimersAsync()

      expect(searchStore.getState().results).toEqual([])
    })
  })

  // ===========================================================================
  // searchFilter
  // ===========================================================================

  describe('searchFilter', () => {
    it('should default to all', () => {
      expect(searchStore.getState().searchFilter).toBe('all')
    })

    it('should update searchFilter when setSearchFilter is called', () => {
      searchStore.getState().setSearchFilter('conversations')
      expect(searchStore.getState().searchFilter).toBe('conversations')
    })

    it('should pass isRoom:false to searchIndex when filter is conversations', async () => {
      searchStore.setState({ query: 'hello' })
      searchStore.getState().setSearchFilter('conversations')
      await vi.runAllTimersAsync()

      expect(searchIndex.search).toHaveBeenCalledWith('hello', expect.objectContaining({
        isRoom: false,
      }))
    })

    it('should pass isRoom:true to searchIndex when filter is rooms', async () => {
      searchStore.setState({ query: 'hello' })
      searchStore.getState().setSearchFilter('rooms')
      await vi.runAllTimersAsync()

      expect(searchIndex.search).toHaveBeenCalledWith('hello', expect.objectContaining({
        isRoom: true,
      }))
    })

    it('should not pass isRoom to searchIndex when filter is all', async () => {
      searchStore.setState({ query: 'hello' })
      searchStore.getState().setSearchFilter('all')
      await vi.runAllTimersAsync()

      expect(searchIndex.search).toHaveBeenCalledWith('hello', expect.not.objectContaining({
        isRoom: expect.anything(),
      }))
    })

    it('should re-run search when filter changes with active query', () => {
      searchStore.setState({ query: 'hello' })

      searchStore.getState().setSearchFilter('rooms')

      expect(searchStore.getState().isSearching).toBe(true)
    })

    it('should not re-run search when filter changes without a query', () => {
      searchStore.setState({ query: '' })

      searchStore.getState().setSearchFilter('rooms')

      expect(searchStore.getState().isSearching).toBe(false)
    })

    it('should reset filter to all on clearSearch', () => {
      searchStore.setState({ searchFilter: 'rooms' })

      searchStore.getState().clearSearch()

      expect(searchStore.getState().searchFilter).toBe('all')
    })

    it('should reset filter to all when query is cleared', () => {
      searchStore.setState({ searchFilter: 'rooms', query: 'hello' })

      searchStore.getState().search('')

      expect(searchStore.getState().searchFilter).toBe('all')
    })

    it('should clear results when filter changes', () => {
      searchStore.setState({
        results: [{ indexId: 'x', messageId: 'x', conversationId: 'y', conversationName: 'Y', isRoom: false, from: 'z', timestamp: 0, body: 'w', matchSnippet: null, source: 'local' as const }],
        mamResults: [{ indexId: 'mam:x', messageId: 'x2', conversationId: 'y', conversationName: 'Y', isRoom: true, from: 'z', timestamp: 0, body: 'w', matchSnippet: null, source: 'mam' as const }],
      })

      searchStore.getState().setSearchFilter('conversations')

      const state = searchStore.getState()
      expect(state.results).toEqual([])
      expect(state.mamResults).toEqual([])
    })
  })

  // ===========================================================================
  // in: prefix
  // ===========================================================================

  describe('date operators', () => {
    const local = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime()

    it('searches the words alone, within the span of the date operators', async () => {
      searchStore.getState().search('report after:2024-03-01 before:2024-04-01')
      await vi.runAllTimersAsync()
      expect(searchIndex.search).toHaveBeenCalledWith('report', expect.objectContaining({
        after: local(2024, 3, 2), before: local(2024, 4, 1),
      }))
    })

    it('asks the server archive for the same span, its end included', async () => {
      const client = createMockMAMClient()
      setSearchClient(client as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'report on:2024-03-05' })
      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()
      expect(client.messages.searchMessages).toHaveBeenCalledWith(expect.objectContaining({
        query: 'report',
        start: new Date(local(2024, 3, 5)).toISOString(),
        end: new Date(local(2024, 3, 6) - 1).toISOString(),
      }))
    })
  })

  describe('sender and content operators', () => {
    it('passes one token group per filter, from: in a room standing for its occupant ids', async () => {
      const roomJid = 'team@conference.example.com'
      roomStore.setState({ rooms: new Map([[roomJid, { jid: roomJid, occupants: new Map([
        ['Bob', { nick: 'Bob', occupantId: 'occ-bob' }],
        ['Carol', { nick: 'Carol', occupantId: 'occ-carol' }],
      ]) } as any]]) })
      searchStore.setState({ searchScope: roomJid })
      searchStore.getState().search('from:bob has:link')
      await vi.runAllTimersAsync()
      expect(searchIndex.search).toHaveBeenCalledWith('', expect.objectContaining({
        conversationId: roomJid,
        filterGroups: [[filterToken.has('link')], [filterToken.nick('bob', roomJid), filterToken.occupant('occ-bob', roomJid)]],
      }))
    })

    it('names a one-to-one contact by name, local part or JID', async () => {
      searchStore.getState().search('from:Alice is:mine')
      await vi.runAllTimersAsync()
      expect(searchIndex.search).toHaveBeenCalledWith('', expect.objectContaining({
        filterGroups: [[filterToken.mine], [filterToken.from('alice@example.com')]],
      }))
    })

    it('shows the index as still building instead of partial results', async () => {
      vi.mocked(searchIndex.getFilterIndexState).mockResolvedValueOnce({ status: 'preparing' })
      searchStore.getState().search('has:image')
      await vi.runAllTimersAsync()
      expect(searchIndex.search).not.toHaveBeenCalled()
      expect(searchStore.getState()).toMatchObject({ filtersBuilding: true, results: [], isSearching: false })
      searchStore.getState().search('has:image ')
      await vi.runAllTimersAsync()
      expect(searchStore.getState().filtersBuilding).toBe(false)
    })

    it('checks server pages against the filters the archive cannot apply', async () => {
      const client = createMockMAMClient({ searchArchiveResults: [
        { id: 'a', conversationId: 'alice@example.com', from: 'alice@example.com', body: 'plan https://x.example', timestamp: new Date(2000) },
        { id: 'b', conversationId: 'alice@example.com', from: 'alice@example.com', body: 'plan without link', timestamp: new Date(1000) },
      ] })
      setSearchClient(client as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'plan has:link' })
      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()
      expect(client.messages.searchMessages).toHaveBeenCalledWith(expect.objectContaining({ query: 'plan' }))
      expect(searchStore.getState().mamResults.map(r => r.messageId)).toEqual(['a'])
    })

    it('pages a one-to-one archive for filters alone, and asks for words elsewhere', async () => {
      const client = createMockMAMClient()
      setSearchClient(client as any)
      connectionStore.getState().setMAMFulltextSearch(true)
      searchStore.setState({ query: 'has:file', searchScope: 'alice@example.com' })
      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()
      expect(client.messages.searchConversationHistory).toHaveBeenCalledWith(
        expect.objectContaining({ query: '', with: 'alice@example.com', filter: expect.any(Function) }), expect.anything())

      searchStore.setState({ query: 'has:file', searchScope: null })
      searchStore.getState().searchMAM()
      await vi.runAllTimersAsync()
      expect(client.messages.searchMessages).not.toHaveBeenCalled()
      expect(searchStore.getState().mamError).toBe('The server archive needs words to search')
    })
  })

  describe('in: prefix', () => {
    describe('parseInPrefix', () => {
      it('should return null for non-prefixed query', () => {
        expect(parseInPrefix('hello')).toBeNull()
      })

      it('should parse in: with term', () => {
        expect(parseInPrefix('in:alice')).toEqual({ inTerm: 'alice', rest: '' })
      })

      it('should parse in: with term and rest', () => {
        expect(parseInPrefix('in:Alice hello world')).toEqual({ inTerm: 'Alice', rest: 'hello world' })
      })

      it('should handle empty in:', () => {
        expect(parseInPrefix('in:')).toEqual({ inTerm: '', rest: '' })
      })

      it('should not match in: in the middle of query', () => {
        expect(parseInPrefix('hello in:alice')).toBeNull()
      })
    })

    describe('getInPrefixSuggestions', () => {
      beforeEach(() => {
        // roomStore needs rooms set up for suggestions
        roomStore.setState({
          rooms: new Map([
            ['dev@conference.example.com', { jid: 'dev@conference.example.com', name: 'Dev Team', joined: true } as any],
            ['general@conference.example.com', { jid: 'general@conference.example.com', name: 'General', joined: true } as any],
          ]),
        })
      })

      it('should return empty for empty term', () => {
        expect(getInPrefixSuggestions('')).toEqual([])
      })

      it('should match conversations by name', () => {
        const results = getInPrefixSuggestions('ali')
        expect(results).toHaveLength(1)
        expect(results[0]).toEqual({ id: 'alice@example.com', name: 'Alice', isRoom: false })
      })

      it('should match rooms by name', () => {
        const results = getInPrefixSuggestions('dev')
        expect(results).toHaveLength(1)
        expect(results[0]).toEqual({ id: 'dev@conference.example.com', name: 'Dev Team', isRoom: true })
      })

      it('should match by JID', () => {
        const results = getInPrefixSuggestions('bob@')
        expect(results).toHaveLength(1)
        expect(results[0].id).toBe('bob@example.com')
      })

      it('should return both conversations and rooms', () => {
        // 'al' matches Alice, 'general' matches General room — test case-insensitive
        const results = getInPrefixSuggestions('e') // matches alice, bob, dev, general (all contain 'e')
        expect(results.length).toBeGreaterThan(1)
        const hasChat = results.some(r => !r.isRoom)
        const hasRoom = results.some(r => r.isRoom)
        expect(hasChat).toBe(true)
        expect(hasRoom).toBe(true)
      })
    })

    describe('search with in: prefix', () => {
      beforeEach(() => {
        roomStore.setState({
          rooms: new Map([
            ['dev@conference.example.com', { jid: 'dev@conference.example.com', name: 'Dev Team', joined: true } as any],
          ]),
        })
      })

      it('should activate in-prefix mode when query starts with in:', () => {
        searchStore.getState().search('in:ali')

        const state = searchStore.getState()
        expect(state.isInPrefixActive).toBe(true)
        expect(state.inPrefixSuggestions).toHaveLength(1)
        expect(state.inPrefixSuggestions[0].name).toBe('Alice')
      })

      it('should not trigger search index when in-prefix mode is active without rest', () => {
        searchStore.getState().search('in:ali')
        vi.advanceTimersByTime(300)

        expect(searchIndex.search).not.toHaveBeenCalled()
      })

      it('should clear in-prefix state for normal queries', () => {
        searchStore.setState({ isInPrefixActive: true, inPrefixSuggestions: [{ id: 'x', name: 'X', isRoom: false }] })

        searchStore.getState().search('hello')

        const state = searchStore.getState()
        expect(state.isInPrefixActive).toBe(false)
        expect(state.inPrefixSuggestions).toEqual([])
      })
    })

    describe('selectInPrefixSuggestion', () => {
      it('should set scope and clear in-prefix state', () => {
        searchStore.setState({ query: 'in:alice', isInPrefixActive: true })

        searchStore.getState().selectInPrefixSuggestion({ id: 'alice@example.com', name: 'Alice', isRoom: false })

        const state = searchStore.getState()
        expect(state.searchScope).toBe('alice@example.com')
        expect(state.isInPrefixActive).toBe(false)
        expect(state.inPrefixSuggestions).toEqual([])
      })

      it('should update query to rest and trigger search', () => {
        searchStore.setState({ query: 'in:alice hello world', isInPrefixActive: true })

        searchStore.getState().selectInPrefixSuggestion({ id: 'alice@example.com', name: 'Alice', isRoom: false })

        const state = searchStore.getState()
        expect(state.query).toBe('hello world')
        expect(state.searchScope).toBe('alice@example.com')
        expect(state.isSearching).toBe(true)
      })

      it('should not trigger search when no rest query', () => {
        searchStore.setState({ query: 'in:alice', isInPrefixActive: true })

        searchStore.getState().selectInPrefixSuggestion({ id: 'alice@example.com', name: 'Alice', isRoom: false })

        const state = searchStore.getState()
        expect(state.query).toBe('')
        expect(state.isSearching).toBe(false)
      })
    })

    it('should reset in-prefix state on clearSearch', () => {
      searchStore.setState({
        isInPrefixActive: true,
        inPrefixSuggestions: [{ id: 'x', name: 'X', isRoom: false }],
      })

      searchStore.getState().clearSearch()

      const state = searchStore.getState()
      expect(state.isInPrefixActive).toBe(false)
      expect(state.inPrefixSuggestions).toEqual([])
    })
  })
})

// ===========================================================================
// Helper: create a mock archive-search client for searchStore tests
// ===========================================================================

function createMockMAMClient(opts?: {
  searchArchiveResults?: Array<{ id: string; conversationId: string; from: string; body: string; timestamp: Date }>
  searchRoomArchiveResults?: Array<{
    id: string
    roomJid: string
    from: string
    nick: string
    occupantId?: string
    stanzaId?: string
    originId?: string
    body: string
    timestamp: Date
  }>
}) {
  const results = opts?.searchArchiveResults ?? []
  const roomResults = opts?.searchRoomArchiveResults ?? []
  return {
    messages: {
        searchMessages: vi.fn().mockResolvedValue({
          messages: results.map(r => ({
            type: 'chat' as const,
            id: r.id,
            conversationId: r.conversationId,
            from: r.from,
            body: r.body,
            timestamp: r.timestamp,
            isOutgoing: false,
            isDelayed: true,
          })),
          complete: true,
          page: {},
        }),
        searchRoomMessages: vi.fn().mockResolvedValue({
          messages: roomResults.map(r => ({
            ...r,
            isOutgoing: false,
            type: 'groupchat' as const,
          })),
          complete: true,
          page: {},
        }),
        searchConversationHistory: vi.fn().mockResolvedValue({
          messages: [],
          complete: true,
          page: {},
        }),
    },
  }
}
