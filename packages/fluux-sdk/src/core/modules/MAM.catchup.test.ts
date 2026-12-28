/**
 * MAM Background Catch-Up Tests
 *
 * Tests for catchUpAllConversations(), catchUpRoom(), and
 * discoverNewConversationsFromRoster() which populate full message
 * history in the background after connecting.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { XMPPClient, getInternalSurfaceForTesting, bindStoresForTesting } from '../XMPPClient'
import {
  createMockXmppClient,
  createMockStores,
  createMockElement,
  type MockXmppClient,
  type MockStoreBindings,
} from '../test-utils'
import { MAM_ROOM_FORWARD_MAX_PAGES_MANUAL } from '../../utils/mamCatchUpUtils'
import { setLogSink } from '../logger'

let mockXmppClientInstance: MockXmppClient

// Mock @xmpp/client module
vi.mock('@xmpp/client', () => ({
  client: vi.fn(() => mockXmppClientInstance),
  xml: vi.fn((name: string, attrs?: Record<string, string>, ...children: unknown[]) => ({
    name,
    attrs: attrs || {},
    children,
    toString: () => `<${name}/>`,
  })),
}))

// Mock @xmpp/debug
vi.mock('@xmpp/debug', () => ({
  default: vi.fn(),
}))

// Import after mocking
import { client as xmppClientFactory } from '@xmpp/client'

describe('MAM Background Catch-Up', () => {
  let xmppClient: XMPPClient
  let mockStores: MockStoreBindings
  let emitSDKSpy: ReturnType<typeof vi.spyOn>

  // Helper to wait for async operations with timer advancement
  const waitForAsyncOps = async (iterations = 10, timePerIteration = 100) => {
    for (let i = 0; i < iterations; i++) {
      await vi.advanceTimersByTimeAsync(timePerIteration)
      await Promise.resolve()
    }
  }

  // Helper to establish a mock connection
  const connectClient = async () => {
    mockXmppClientInstance.iqCaller.request.mockResolvedValue(
      createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'feature', attrs: { var: 'urn:xmpp:mam:2' } },
          ],
        },
      ])
    )

    // Mock connection status as online (needed by batch operation guards)
    vi.mocked(mockStores.connection.getStatus).mockReturnValue('online')

    const connectPromise = xmppClient.connect({
      jid: 'me@example.com',
      password: 'password',
      server: 'example.com',
      skipDiscovery: true,
    })
    mockXmppClientInstance._emit('online')
    await connectPromise
    await waitForAsyncOps()
  }

  // Helper to build a MAM fin response
  const createFinResponse = (complete = true) =>
    createMockElement('iq', { type: 'result' }, [
      { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: complete ? 'true' : 'false' }, children: [] },
    ])

  beforeEach(() => {
    vi.useFakeTimers()
    mockXmppClientInstance = createMockXmppClient()
    vi.mocked(xmppClientFactory).mockReturnValue(mockXmppClientInstance as any)

    mockStores = createMockStores()
    xmppClient = new XMPPClient({ debug: false })
    bindStoresForTesting(xmppClient, mockStores)
    emitSDKSpy = vi.spyOn(xmppClient, 'emitSDK')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  describe('catchUpAllConversations', () => {
    it('should do nothing when there are no conversations', async () => {
      await connectClient()

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([])
      mockXmppClientInstance.iqCaller.request.mockClear()

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations()

      // Should not have emitted any console event
      expect(emitSDKSpy).not.toHaveBeenCalledWith(
        'console:event',
        expect.objectContaining({
          message: expect.stringContaining('Background catch-up'),
        })
      )
    })

    it('should query with forward start filter for conversations with cached messages', async () => {
      await connectClient()

      const cachedTimestamp = new Date('2026-01-20T10:00:00.000Z')
      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        {
          id: 'alice@example.com',
          messages: [{
            type: 'chat' as const,
            id: 'msg-1',
            stanzaId: undefined, originId: undefined,
            conversationId: 'alice@example.com',
            from: 'alice@example.com',
            body: 'Hello',
            timestamp: cachedTimestamp,
            isOutgoing: false,
            isDelayed: false,
          }],
        },
      ])

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations()
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      // Verify MAM query was made
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalled()

      // The emitted mam-messages event should have direction='forward' (start filter used)
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', expect.objectContaining({
        conversationId: 'alice@example.com',
        direction: 'forward',
      }))
    })

    it('should query with before="" for conversations without cached messages', async () => {
      await connectClient()

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        { id: 'alice@example.com', messages: [] },
      ])

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations()
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      // Verify MAM query was made
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalled()

      // The emitted mam-messages event should have direction='backward' (no start filter = before="" query)
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', expect.objectContaining({
        conversationId: 'alice@example.com',
        direction: 'backward',
      }))
    })

    it('should query multiple conversations', async () => {
      await connectClient()

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        { id: 'alice@example.com', messages: [] },
        { id: 'bob@example.com', messages: [] },
        { id: 'charlie@example.com', messages: [] },
      ])

      const queriedConversations: string[] = []
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const query = iq?.children?.[0]
        if (query?.attrs?.xmlns === 'urn:xmpp:mam:2') {
          const form = query.children?.find((c: any) => c.name === 'x')
          const withField = form?.children?.find((c: any) => c.attrs?.var === 'with')
          const withValue = withField?.children?.[0]?.children?.[0]
          if (withValue) queriedConversations.push(withValue)
        }
        return createFinResponse()
      })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations()
      await waitForAsyncOps(30, 100)
      await catchUpPromise

      expect(queriedConversations).toContain('alice@example.com')
      expect(queriedConversations).toContain('bob@example.com')
      expect(queriedConversations).toContain('charlie@example.com')
    })

    it('should respect concurrency limit', async () => {
      await connectClient()

      const conversations = Array.from({ length: 8 }, (_, i) => ({
        id: `user${i}@example.com`,
        messages: [],
      }))
      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue(conversations)

      let maxConcurrent = 0
      let currentConcurrent = 0

      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const query = iq?.children?.[0]
        if (query?.attrs?.xmlns === 'urn:xmpp:mam:2') {
          currentConcurrent++
          maxConcurrent = Math.max(maxConcurrent, currentConcurrent)
          await new Promise(resolve => setTimeout(resolve, 10))
          currentConcurrent--
        }
        return createFinResponse()
      })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations({ concurrency: 2 })
      await waitForAsyncOps(100, 100)
      await catchUpPromise

      // With concurrency of 2, should never exceed 2 concurrent MAM requests
      expect(maxConcurrent).toBeLessThanOrEqual(2)
    })

    it('should handle individual conversation errors gracefully', async () => {
      await connectClient()

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        { id: 'alice@example.com', messages: [] },
        { id: 'bob@example.com', messages: [] },
      ])

      let callCount = 0
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const query = iq?.children?.[0]
        if (query?.attrs?.xmlns === 'urn:xmpp:mam:2') {
          callCount++
          if (callCount === 1) {
            throw new Error('Network error')
          }
        }
        return createFinResponse()
      })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations()
      await waitForAsyncOps(30, 100)
      await expect(catchUpPromise).resolves.not.toThrow()

      // Both conversations should have been attempted
      expect(callCount).toBeGreaterThanOrEqual(2)
    })

    it('should emit console event on start', async () => {
      await connectClient()

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        { id: 'alice@example.com', messages: [] },
      ])

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations()
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(emitSDKSpy).toHaveBeenCalledWith('console:event', {
        message: 'Background catch-up for 1 conversation(s)',
        category: 'sm',
      })
    })

    it('should skip excluded conversation', async () => {
      await connectClient()

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        { id: 'alice@example.com', messages: [] },
        { id: 'bob@example.com', messages: [] },
        { id: 'charlie@example.com', messages: [] },
      ])

      const queriedConversations: string[] = []
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const query = iq?.children?.[0]
        if (query?.attrs?.xmlns === 'urn:xmpp:mam:2') {
          const form = query.children?.find((c: any) => c.name === 'x')
          const withField = form?.children?.find((c: any) => c.attrs?.var === 'with')
          const withValue = withField?.children?.[0]?.children?.[0]
          if (withValue) queriedConversations.push(withValue)
        }
        return createFinResponse()
      })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations({ exclude: 'bob@example.com' })
      await waitForAsyncOps(30, 100)
      await catchUpPromise

      expect(queriedConversations).toContain('alice@example.com')
      expect(queriedConversations).not.toContain('bob@example.com')
      expect(queriedConversations).toContain('charlie@example.com')
    })

    it('should handle null exclude gracefully', async () => {
      await connectClient()

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        { id: 'alice@example.com', messages: [] },
      ])

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations({ exclude: null })
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(emitSDKSpy).toHaveBeenCalledWith('console:event', {
        message: 'Background catch-up for 1 conversation(s)',
        category: 'sm',
      })
    })

    it('should use newest non-delayed message as catch-up cursor, ignoring delayed ones', async () => {
      await connectClient()

      const liveTimestamp = new Date('2026-01-20T08:00:00.000Z')
      const delayedTimestamp = new Date('2026-01-20T10:00:00.000Z')

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        {
          id: 'alice@example.com',
          messages: [
            {
              type: 'chat' as const,
              id: 'msg-live',
              stanzaId: undefined, originId: undefined,
              conversationId: 'alice@example.com',
              from: 'alice@example.com',
              body: 'Live message',
              timestamp: liveTimestamp,
              isOutgoing: false,
              isDelayed: false,
            },
            {
              type: 'chat' as const,
              id: 'msg-delayed',
              stanzaId: undefined, originId: undefined,
              conversationId: 'alice@example.com',
              from: 'alice@example.com',
              body: 'Delayed message',
              timestamp: delayedTimestamp,
              isOutgoing: false,
              isDelayed: true,
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations()
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      // Should emit forward query starting from the live message timestamp (08:00), not the delayed one (10:00)
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', expect.objectContaining({
        conversationId: 'alice@example.com',
        direction: 'forward',
      }))

      // Verify the IQ request used the live message timestamp as start
      const iqCalls = mockXmppClientInstance.iqCaller.request.mock.calls
      const mamQuery = iqCalls.find((call: unknown[]) => {
        const el = call[0] as { children?: Array<{ name?: string }> }
        return el?.children?.some((c: { name?: string }) => c.name === 'query')
      })
      expect(mamQuery).toBeDefined()
    })

    it('should use forward query from newest delayed message as catch-up cursor', async () => {
      await connectClient()

      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([
        {
          id: 'alice@example.com',
          messages: [
            {
              type: 'chat' as const,
              id: 'msg-delayed',
              stanzaId: undefined, originId: undefined,
              conversationId: 'alice@example.com',
              from: 'alice@example.com',
              body: 'Delayed offline message',
              timestamp: new Date('2026-01-20T10:00:00.000Z'),
              isOutgoing: false,
              isDelayed: true,
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations()
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      // Should use forward query from the newest delayed message timestamp
      // (not fall back to backward query) so merge uses full sort and
      // correctly positions messages sent from other clients while offline
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', expect.objectContaining({
        conversationId: 'alice@example.com',
        direction: 'forward',
      }))
    })
  })

    it('opts into forward auto-pagination (oldest-first to completion) for the catch-up — parity with rooms', async () => {
      await connectClient()

      const messages = [
        { type: 'chat' as const, id: 'm1', conversationId: 'alice@example.com', from: 'alice@example.com', body: 'hi', timestamp: new Date('2026-05-14T09:00:00.000Z'), isOutgoing: false, isDelayed: false },
      ]
      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([{ id: 'alice@example.com', messages }] as any)

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations({ sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        with: 'alice@example.com',
        maxAutoPages: expect.any(Number),
      }))
    })

    it('uses the newest PRE-session message as the forward cursor, ignoring a live message (1:1 parity)', async () => {
      await connectClient()

      const monthOld = new Date('2026-05-14T09:00:00.000Z')
      const liveThisSession = new Date('2026-06-14T12:00:05.000Z')
      const sessionStartTime = new Date('2026-06-14T12:00:00.000Z').getTime()

      const messages = [
        { type: 'chat' as const, id: 'old', conversationId: 'alice@example.com', from: 'alice@example.com', body: 'old', timestamp: monthOld, isOutgoing: false, isDelayed: false },
        { type: 'chat' as const, id: 'live', conversationId: 'alice@example.com', from: 'alice@example.com', body: 'live', timestamp: liveThisSession, isOutgoing: false, isDelayed: false },
      ]
      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([{ id: 'alice@example.com', messages }] as any)

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations({ sessionStartTime })
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        with: 'alice@example.com',
        start: '2026-05-14T09:00:00.000Z', // monthOld EXACT (anchor re-fetch dedupes) — NOT liveThisSession
      }))
    })

    it('uses a persisted conversation gap boundary before newer cached messages', async () => {
      await connectClient()

      const gapStart = new Date('2026-05-14T09:00:00.000Z')
      const newerAboveGap = new Date('2026-06-01T12:00:00.000Z')

      const messages = [
        { type: 'chat' as const, id: 'newer', conversationId: 'alice@example.com', from: 'alice@example.com', body: 'newer', timestamp: newerAboveGap, isOutgoing: false, isDelayed: false },
      ]
      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([{ id: 'alice@example.com', messages }] as any)
      vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue([{ start: gapStart.getTime() }])

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations({ sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        with: 'alice@example.com',
        start: '2026-05-14T09:00:00.000Z',
      }))
    })

    it('fetch-latest for a persisted conversation whose cache is empty this run (preview anchor retired)', async () => {
      await connectClient()
      vi.mocked(mockStores.chat.getAllConversations).mockReturnValue([{ id: 'alice@example.com', messages: [] }] as any)
      vi.mocked(mockStores.chat.getConversationLastTimestamp!).mockReturnValue(new Date('2026-05-14T09:00:00Z').getTime())

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockResolvedValue({ messages: [], complete: false, page: {} })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpAllConversations({ sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({ with: 'alice@example.com', before: '' }))
      expect(querySpy).not.toHaveBeenCalledWith(expect.objectContaining({ start: expect.any(String) }))
    })

  describe('catchUpConversationHistory (latest-first orchestrator)', () => {
    const setupChat = (pending: string | undefined) => {
      vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(pending)
    }

    it('empty cache: single fetch-latest; no growth when the pointer resolved inside the window', async () => {
      await connectClient()
      setupChat('mds-ptr')

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async () => {
        // The fetch-latest merge resolved the pointer (its message was in the page).
        vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(undefined)
        return { messages: [], complete: false, page: { first: 'w-bottom' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({ with: 'alice@example.com', before: '' }))
    })

    it('empty cache + deep pointer: grows the window backward page by page until the pointer resolves', async () => {
      await connectClient()
      setupChat('mds-ptr')

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.before === 'page-1-first') {
          // Second backward page contained the pointer's message → resolved.
          vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(undefined)
          return { messages: [], complete: false, page: { first: 'page-2-first' } }
        }
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        return { messages: [], complete: false, page: { first: 'page-1-first' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      expect(calls.map((c) => c.before)).toEqual(['', 'w-bottom', 'page-1-first'])
    })

    it('stops growing at the archive start (purged pointer) instead of looping', async () => {
      await connectClient()
      setupChat('mds-ptr')

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        return { messages: [], complete: true, page: { first: 'page-1-first' } } // archive start
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      expect(calls).toHaveLength(2)
    })

    // The stitch walk is the only thing that can prove a stashed XEP-0490 marker
    // is not merely deep but GONE, and an unproven stash blocks the unread
    // recount and the read-position publisher indefinitely. These pin the proof
    // to the two archive-exhausting outcomes and keep every "we stopped looking"
    // exit out of it.
    it('discards a pending marker the archive proved absent (backward walk hit archive start)', async () => {
      await connectClient()
      setupChat('mds-ptr')

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        return { messages: [], complete: true, page: { first: 'page-1-first' } } // archive start
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      expect(mockStores.chat.discardPurgedRemoteDisplayed).toHaveBeenCalledWith('alice@example.com', 'mds-ptr')
    })

    it('does NOT discard when an archive-start response is anchored at cached coverage', async () => {
      await connectClient()
      setupChat('mds-ptr')
      vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        if (opts.after === 'live-edge') return { messages: [], complete: true, page: {} }
        return { messages: [], complete: true, page: { first: 'archive-start' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory(
        'alice@example.com',
        [{ timestamp: new Date('2026-06-14T10:00:00Z'), stanzaId: 'live-edge' }],
        { sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime(), stitchReadPointer: true },
      )

      expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })

    it('does NOT discard when a complete backward page repeats the cursor', async () => {
      await connectClient()
      setupChat('mds-ptr')

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        return { messages: [], complete: true, page: { first: 'w-bottom' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })

    it('does NOT discard when the marker changes during an archive-start query', async () => {
      await connectClient()
      let pending = 'mds-ptr'
      vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockImplementation(() => pending)
      let resolveBackward!: (result: any) => void
      let signalQueryStarted!: () => void
      const queryStarted = new Promise<void>((resolve) => { signalQueryStarted = resolve })

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        return new Promise((resolve) => {
          resolveBackward = resolve
          signalQueryStarted()
        })
      })

      const catchUp = getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory(
        'alice@example.com',
        [],
        { stitchReadPointer: true },
      )
      await queryStarted
      pending = 'mds-newer'
      resolveBackward({ messages: [], complete: true, page: { first: 'archive-start' } })
      await catchUp

      expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })

    it('does NOT discard when the marker changes during an intermediate page', async () => {
      await connectClient()
      let pending = 'mds-ptr'
      vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockImplementation(() => pending)

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        if (opts.before === 'w-bottom') {
          pending = 'mds-newer'
          return { messages: [], complete: false, page: { first: 'page-1-first' } }
        }
        return { messages: [], complete: true, page: { first: 'archive-start' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory(
        'alice@example.com',
        [],
        { stitchReadPointer: true },
      )

      expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })

    it('does NOT discard when the marker changes during Phase A', async () => {
      await connectClient()
      let pending = 'mds-ptr'
      vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockImplementation(() => pending)
      let resolvePhaseA!: (result: any) => void
      let signalQueryStarted!: () => void
      const queryStarted = new Promise<void>((resolve) => { signalQueryStarted = resolve })

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async () =>
        new Promise((resolve) => {
          resolvePhaseA = resolve
          signalQueryStarted()
        })
      )

      const catchUp = getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory(
        'alice@example.com',
        [],
        { stitchReadPointer: true },
      )
      await queryStarted
      pending = 'mds-newer'
      resolvePhaseA({ messages: [], complete: true, page: { first: 'w-bottom' } })
      await catchUp

      expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })

    it('discards a pending marker when the fetch-latest already exhausted the archive', async () => {
      await connectClient()
      setupChat('mds-ptr')

      // A `before: ''` fetch-latest reporting complete returned the WHOLE
      // archive; a marker still pending after that merge is not in it.
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive')
        .mockResolvedValue({ messages: [], complete: true, page: { first: 'w-bottom' } })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      expect(mockStores.chat.discardPurgedRemoteDisplayed).toHaveBeenCalledWith('alice@example.com', 'mds-ptr')
    })

    it('does NOT discard when the walk merely ran out of pages', async () => {
      await connectClient()
      setupChat('mds-ptr')

      let n = 0
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async () => {
        n++
        return { messages: [], complete: false, page: { first: `page-${n}-first` } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      // Budget exhausted is not evidence of absence — the marker stays pending
      // so a later session resumes the descent.
      expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })

    it('does NOT discard when the backward cursor stops advancing', async () => {
      await connectClient()
      setupChat('mds-ptr')

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive')
        .mockResolvedValue({ messages: [], complete: false, page: { first: 'stuck' } })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })

    it('does NOT discard a marker that resolved inside the archive', async () => {
      await connectClient()
      setupChat('mds-ptr')

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async () => {
        // The merge found the marker's message — nothing was purged.
        vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(undefined)
        return { messages: [], complete: true, page: { first: 'w-bottom' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })


    it('respects the per-pass page cap for a very deep pointer', async () => {
      await connectClient()
      setupChat('mds-ptr')

      let n = 0
      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async () => {
        n++
        return { messages: [], complete: false, page: { first: `page-${n}-first` } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      // 1 fetch-latest + MAM_POINTER_STITCH_MAX_PAGES backward pages
      expect(querySpy).toHaveBeenCalledTimes(1 + 10)
    })

    it('stops the Phase B walk immediately when the backward cursor stops advancing (stuck pointer)', async () => {
      await connectClient()
      setupChat('mds-ptr') // the pending pointer never clears in this test

      const calls: any[] = []
      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        // Every page — including the fetch-latest — returns the SAME cursor:
        // the archive has nothing further to offer this walk.
        return { messages: [], complete: false, page: { first: 'stuck' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      // Fetch-latest + exactly ONE backward page — the non-advancing-cursor
      // guard bails instead of looping MAM_POINTER_STITCH_MAX_PAGES times.
      expect(querySpy).toHaveBeenCalledTimes(2)
      expect(calls.map((c) => c.before)).toEqual(['', 'stuck'])
    })

    it('terminates cleanly when a pending pointer has no cursor anywhere (empty archive, cache unavailable)', async () => {
      await connectClient()
      setupChat('mds-ptr')
      // Default loadMessagesFromCache mock resolves [] — the cache-bottom probe is unavailable.

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive')
        .mockResolvedValue({ messages: [], complete: false, page: {} })

      await expect(
        getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })
      ).resolves.not.toThrow()

      // Only the fetch-latest ran — with no windowBottom from Phase A, no seed
      // from the cache-bottom probe, and no seed from the (empty) peek slice,
      // there is no cursor to page backward from.
      expect(querySpy).toHaveBeenCalledTimes(1)
    })

    it('does NOT grow toward the pointer when stitchReadPointer is off (active entity)', async () => {
      await connectClient()
      setupChat('mds-ptr')

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive')
        .mockResolvedValue({ messages: [], complete: false, page: { first: 'w-bottom' } })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [])

      expect(querySpy).toHaveBeenCalledTimes(1)
    })

    it('non-empty cache: id-exact forward from the coverage edge with the bail cap; done when complete', async () => {
      await connectClient()
      setupChat(undefined)

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive')
        .mockResolvedValue({ messages: [], complete: true, page: {} })

      const cached = [{ timestamp: new Date('2026-05-14T09:00:00.000Z'), stanzaId: 'cov-42' }]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', cached, { sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })

      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        after: 'cov-42', // COVERAGE id, not the read pointer
        maxAutoPages: 3, // MAM_CATCHUP_FORWARD_BAIL_PAGES
      }))
    })

    it('non-empty cache without stanza-ids: timestamp fallback anchor', async () => {
      await connectClient()
      setupChat(undefined)

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive')
        .mockResolvedValue({ messages: [], complete: true, page: {} })

      const cached = [{ timestamp: new Date('2026-05-14T09:00:00.000Z') }]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', cached, { sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        start: '2026-05-14T09:00:00.000Z',
        maxAutoPages: 3,
      }))
    })

    it('non-empty cache, long gap: bails to a fetch-latest when the forward phase ends incomplete', async () => {
      await connectClient()
      setupChat(undefined)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.start) return { messages: [], complete: false, page: { last: 'x' } }
        return { messages: [], complete: false, page: { first: 'w-bottom' } }
      })

      const cached = [{ timestamp: new Date('2026-05-14T09:00:00.000Z') }]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', cached, { sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })

      expect(calls).toHaveLength(2)
      expect(calls[0]).toMatchObject({ start: '2026-05-14T09:00:00.000Z' })
      expect(calls[1]).toMatchObject({ before: '' })
    })

    it('forward-complete Phase A + still-pending pointer: seeds the backward walk from the TRUE cache bottom', async () => {
      await connectClient()
      setupChat('mds-ptr')

      // The `messages` peek param is the NEWEST-100 slice; the true cache
      // bottom sits far below it. The seed must probe the oldest cached
      // messages (skipping id-less own-sent rows) — NOT reuse the peek.
      vi.mocked(mockStores.chat.loadMessagesFromCache).mockResolvedValue([
        { timestamp: new Date('2026-01-01T00:00:00Z') }, // own-sent, never archived
        { timestamp: new Date('2026-01-02T00:00:00Z'), stanzaId: 'bottom-1' },
        { timestamp: new Date('2026-01-03T00:00:00Z'), stanzaId: 'bottom-2' },
      ] as any)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        // Phase A forward from the coverage edge completes in one page —
        // no fetch-latest, so windowBottom would stay unset.
        if (opts.after === 'new-9') return { messages: [], complete: true, page: {} }
        if (opts.before === 'bottom-1') {
          // First backward page below prior coverage resolved the pointer.
          vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(undefined)
          return { messages: [], complete: false, page: { first: 'older-0' } }
        }
        return { messages: [], complete: false, page: { first: 'x' } }
      })

      const cached = [
        { timestamp: new Date('2026-06-14T09:00:00Z'), stanzaId: 'old-1' },
        { timestamp: new Date('2026-06-14T10:00:00Z'), stanzaId: 'new-9' },
      ]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', cached, {
        sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime(),
        stitchReadPointer: true,
      })

      // Phase B resumes from the deepest cached archive id — genuinely below
      // prior coverage — not the peek slice's oldest (~100 below live).
      expect(mockStores.chat.loadMessagesFromCache).toHaveBeenCalledWith(
        'alice@example.com',
        expect.objectContaining({ peek: true, oldest: true })
      )
      expect(calls[0]).toMatchObject({ after: 'new-9' })
      expect(calls[1]).toMatchObject({ before: 'bottom-1' })
      expect(calls).toHaveLength(2)
    })

    it('seeds Phase B from the recorded gap upper edge, ignoring a disjoint cache island below it', async () => {
      await connectClient()
      // Pointer pending; Phase A completes forward with nothing to bail on.
      vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue('mds-ptr')
      // A recorded gap whose upper edge is 'seam-top' — the contiguous bottom.
      vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue([{ start: 0, end: 1, endId: 'seam-top' }])
      // A search island sits far below; probeCacheBottom would return it.
      vi.mocked(mockStores.chat.loadMessagesFromCache!).mockResolvedValue([
        { id: 'island-old', stanzaId: 'island-old', timestamp: new Date('2020-01-01T00:00:00Z') },
      ] as any)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.start || opts.after) return { messages: [], complete: true, page: {} } // Phase A done
        return { messages: [], complete: false, page: { first: 'p1' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com',
        [{ timestamp: new Date('2026-06-01T12:00:00Z'), stanzaId: 'edge' }],
        { sessionStartTime: Date.now(), stitchReadPointer: true })

      const backward = calls.filter((c) => c.before !== undefined && c.before !== '')
      expect(backward[0]?.before).toBe('seam-top')       // seam edge, NOT 'island-old'
      expect(backward.some((c) => c.before === 'island-old')).toBe(false)
    })

    it('does NOT descend Phase B from the cache bottom when coverage is flagged unproven and no gap edge exists (finding 10)', async () => {
      await connectClient()
      setupChat('mds-ptr')
      // No recorded gap edge, but a prior disjoint fetch-latest flagged the
      // contiguous bottom unproven: the cache-oldest row is NOT provably
      // contiguous with live, so the probe must be skipped and Phase B no-op.
      vi.mocked(mockStores.chat.getConversationCoverageUnproven!).mockReturnValue(true)
      vi.mocked(mockStores.chat.loadMessagesFromCache!).mockResolvedValue([
        { id: 'island-old', stanzaId: 'island-old', timestamp: new Date('2020-01-01T00:00:00Z') },
      ] as any)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.start || opts.after) return { messages: [], complete: true, page: {} } // Phase A done
        return { messages: [], complete: false, page: { first: 'p1' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com',
        [{ timestamp: new Date('2026-06-01T12:00:00Z'), stanzaId: 'edge' }],
        { sessionStartTime: Date.now(), stitchReadPointer: true })

      // No backward query issued — the cache bottom probe is not trusted.
      const backward = calls.filter((c) => c.before !== undefined && c.before !== '')
      expect(backward).toHaveLength(0)
      expect(mockStores.chat.loadMessagesFromCache).not.toHaveBeenCalledWith(
        'alice@example.com', expect.objectContaining({ oldest: true }),
      )
    })

    it('seeds Phase B from the persisted coverage record when no gap endId exists (Codex r3 #3)', async () => {
      await connectClient()
      setupChat('mds-ptr')
      // No recorded gap, but a persisted coverage record survives the fresh
      // session: seed from its bottomId, never from the cache-oldest island.
      vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
      vi.mocked(mockStores.chat.loadMessagesFromCache!).mockResolvedValue([
        { id: 'island-old', stanzaId: 'island-old', timestamp: new Date('2020-01-01T00:00:00Z') },
      ] as any)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.start || opts.after) return { messages: [], complete: true, page: {} } // Phase A done
        return { messages: [], complete: false, page: { first: 'p1' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com',
        [{ timestamp: new Date('2026-06-01T12:00:00Z'), stanzaId: 'edge' }],
        { sessionStartTime: Date.now(), stitchReadPointer: true })

      const backward = calls.filter((c) => c.before !== undefined && c.before !== '')
      expect(backward[0]?.before).toBe('coverage-bottom') // record, NOT 'island-old'
      expect(backward.some((c) => c.before === 'island-old')).toBe(false)
    })

    it('falls back to the peek slice for the seed when the cache bottom probe returns nothing', async () => {
      await connectClient()
      setupChat('mds-ptr')
      // Default loadMessagesFromCache mock resolves [] (cache unavailable).

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.after === 'new-9') return { messages: [], complete: true, page: {} }
        if (opts.before === 'old-1') {
          vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(undefined)
          return { messages: [], complete: false, page: { first: 'older-0' } }
        }
        return { messages: [], complete: false, page: { first: 'x' } }
      })

      const cached = [
        { timestamp: new Date('2026-06-14T09:00:00Z'), stanzaId: 'old-1' },
        { timestamp: new Date('2026-06-14T10:00:00Z'), stanzaId: 'new-9' },
      ]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', cached, {
        sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime(),
        stitchReadPointer: true,
      })

      expect(calls[0]).toMatchObject({ after: 'new-9' })
      expect(calls[1]).toMatchObject({ before: 'old-1' })
      expect(calls).toHaveLength(2)
    })

    it('bails out of the Phase B walk when the conversation becomes active mid-walk', async () => {
      await connectClient()
      setupChat('mds-ptr')

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.before === 'w-bottom') {
          // The user opened the conversation while this backward page was in flight.
          vi.mocked(mockStores.chat.getActiveConversationId!).mockReturnValue('alice@example.com')
          return { messages: [], complete: false, page: { first: 'page-1-first' } }
        }
        return { messages: [], complete: false, page: { first: 'w-bottom' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      // Fetch-latest + ONE backward page — the walk stops as soon as the
      // entity is active (backward pages would keep-oldest-evict the ACTIVE
      // resident window's live edge).
      expect(calls.map((c) => c.before)).toEqual(['', 'w-bottom'])
    })

    it.each([
      ['pending encrypted upper boundary', 'ciphertext', 'upper', 'lower'],
      ['already decrypted history', undefined, 'upper', 'latest'],
      ['unrelated pending message', 'ciphertext', 'different', 'latest'],
    ])('selects the recovery cursor for a closed gap with %s', async (_, encryptedPayload, endId, after) => {
      await connectClient()
      const start = Date.UTC(2026, 0, 1)
      const end = start + 3000
      vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue([{ start, end, startId: 'lower', endId }])
      const mam = getInternalSurfaceForTesting(xmppClient).mam
      const query = vi.spyOn(mam, 'queryArchive').mockResolvedValue({ messages: [], complete: true, page: {} })
      const cached = [
        { timestamp: new Date(start), stanzaId: 'lower' },
        { timestamp: new Date(end), stanzaId: 'upper', encryptedPayload },
        { timestamp: new Date(end + 1000), stanzaId: 'latest' },
      ]
      await mam.catchUpConversationHistory('alice@example.com', cached)
      expect(query).toHaveBeenCalledTimes(1)
      expect(query).toHaveBeenCalledWith(expect.objectContaining({
        after, walkOriginTs: after === 'lower' ? start : end + 1000, maxAutoPages: 3,
      }))
    })

    it('starts before both disjoint encrypted gaps and keeps the normal forward budget', async () => {
      await connectClient()
      const gaps = [
        { start: 5, end: 8, startId: 'old', endId: 'decrypted' },
        { start: 11, end: 13, startId: 'a11', endId: 'a13' },
        { start: 13, end: 16, startId: 'a13', endId: 'a16' },
      ]
      vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue(gaps)
      const mam = getInternalSurfaceForTesting(xmppClient).mam
      const query = vi.spyOn(mam, 'queryArchive').mockResolvedValue({ messages: [], complete: true, page: {} })
      const cached = [11, 13, 16].map(n => ({
        timestamp: new Date(n), stanzaId: `a${n}`, encryptedPayload: 'pending',
      }))
      await mam.catchUpConversationHistory('alice@example.com', cached)
      expect(query).toHaveBeenCalledTimes(1)
      expect(query).toHaveBeenCalledWith(expect.objectContaining({ after: 'a11', walkOriginTs: 11, maxAutoPages: 3 }))
    })

    it('resumes a recorded gap id-exact (after: seam startId)', async () => {
      await connectClient()
      setupChat(undefined)
      vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue([{ start: new Date('2026-05-14T09:00:00Z').getTime(), startId: 'gap-edge-7' }])

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [{ timestamp: new Date('2026-06-01T12:00:00Z'), stanzaId: 'newer' }])

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({ after: 'gap-edge-7' }))
    })

    it('degrades gracefully through the orchestrator when the Phase A anchor is purged (item-not-found)', async () => {
      await connectClient()
      setupChat(undefined)

      // Don't stub queryArchive — exercise the real transport-level degrade
      // (item-not-found on the first after-anchored page → fetch-latest retry).
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async () => {
        callCount++
        if (callCount === 1) {
          return Promise.reject({ condition: 'item-not-found' })
        }
        return createFinResponse(true)
      })

      const cached = [{ timestamp: new Date('2026-05-14T09:00:00.000Z'), stanzaId: 'purged-42' }]
      await expect(
        getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', cached, {
          sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime(),
        })
      ).resolves.not.toThrow()

      // First page (after-anchored) failed, degrade retry (fetch-latest) succeeded.
      expect(callCount).toBe(2)
    })

    it('skips the redundant fetch-latest when Phase A itself degraded to one (purged after-anchor)', async () => {
      await connectClient()
      setupChat('mds-ptr') // pending pointer set — exercises Phase B seeding too

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.after) {
          // Phase A's forward query already degraded internally (purged
          // after-anchor) and returned a fetch-latest page — NOT a second
          // `before: ''` bail query should follow.
          return { messages: [], complete: false, degradedToFetchLatest: true, page: { first: 'w-bottom' } }
        }
        // The pointer's own message is in the backward page seeded from 'w-bottom'.
        vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(undefined)
        return { messages: [], complete: false, page: { first: 'older' } }
      })

      const cached = [{ timestamp: new Date('2026-05-14T09:00:00.000Z'), stanzaId: 'cov-42' }]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', cached, {
        sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime(),
        stitchReadPointer: true,
      })

      // No second `before: ''` bail query — the degraded initial IS the fetch-latest.
      expect(calls.some((c) => c.before === '')).toBe(false)
      // Phase B seeds its first backward page from the degraded result's page.first.
      expect(calls[1]).toMatchObject({ before: 'w-bottom' })
      expect(calls).toHaveLength(2)
    })

    describe('locating a pending marker before walking', () => {
      const edge = [{ timestamp: new Date('2026-06-01T12:00:00Z'), stanzaId: 'edge' }]
      const run = () => getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory(
        'alice@example.com', edge, { sessionStartTime: Date.now(), stitchReadPointer: true })
      const mam = () => getInternalSurfaceForTesting(xmppClient).mam
      const recordQueries = (onQuery?: (opts: any) => void) => {
        const calls: any[] = []
        vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
          calls.push(opts)
          onQuery?.(opts)
          if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
          return { messages: [], complete: false, page: { first: 'older' } }
        })
        return calls
      }
      const backward = (calls: any[]) => calls.filter((c) => c.before !== undefined && c.before !== '')
      const clearPending = () => vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(undefined)

      describe('logs one line per marker search', () => {
        let lines: string[]
        beforeEach(() => {
          lines = []
          setLogSink((_level, message) => { lines.push(message) })
        })
        afterEach(() => setLogSink(null))
        const searchLines = () => lines.filter((l) => l.startsWith('Read marker search'))

        it('names a marker found in the cache', async () => {
          await connectClient()
          setupChat('mds-ptr')
          vi.mocked(mockStores.chat.resolvePendingRemoteDisplayedFromCache!).mockImplementation(async () => { clearPending(); return true })
          recordQueries()

          await run()

          expect(searchLines()).toEqual(['Read marker search ...@example.com: found in the cache'])
        })

        it('names an archive answer and the pages it took', async () => {
          await connectClient()
          setupChat('mds-ptr')
          vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
          vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'absent' })
          recordQueries()

          await run()

          expect(searchLines()).toEqual(['Read marker search ...@example.com: archive lookup absent, marker discarded (0 gap pages, 0 walk pages)'])
        })

        it('names a found entry this client does not display', async () => {
          await connectClient()
          setupChat('mds-ptr')
          vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'found', timestamp: new Date('2026-05-01T00:00:00Z') })
          recordQueries()

          await run()

          expect(searchLines()).toEqual(['Read marker search ...@example.com: archive lookup found, entry not displayed by this client, marker left pending (0 gap pages, 0 walk pages)'])
        })

        it('names an inconclusive walk', async () => {
          await connectClient()
          setupChat('mds-ptr')
          vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
          vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'unknown' })
          vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
            if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
            return { messages: [], complete: true, page: { first: 'archive-start' } }
          })

          await run()

          expect(searchLines()).toEqual(['Read marker search ...@example.com: archive lookup unknown, walk reached the archive start without proof, marker left pending (0 gap pages, 1 walk page)'])
        })

        it('logs nothing when no marker is pending', async () => {
          await connectClient()
          setupChat(undefined)
          recordQueries()

          await run()

          expect(searchLines()).toEqual([])
        })
      })

      it('places the marker from the cache without asking the archive for it', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        vi.mocked(mockStores.chat.resolvePendingRemoteDisplayedFromCache!).mockImplementation(async () => { clearPending() })
        const lookup = vi.spyOn(mam(), 'lookUpArchivedMessage')
        const calls = recordQueries()

        await run()

        expect(mockStores.chat.resolvePendingRemoteDisplayedFromCache).toHaveBeenCalledWith('alice@example.com')
        expect(lookup).not.toHaveBeenCalled()
        expect(backward(calls)).toHaveLength(0)
      })

      it('neither searches nor concludes for a cached marker the cache could not order', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        vi.mocked(mockStores.chat.verifyConversationCoverageBottom!).mockResolvedValue(true)
        vi.mocked(mockStores.chat.resolvePendingRemoteDisplayedFromCache!).mockResolvedValue(true)
        const lookup = vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'unknown' })
        const calls: any[] = []
        vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
          calls.push(opts)
          if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
          return { messages: [], complete: true, page: { first: 'archive-start' } }
        })

        await run()

        expect(lookup).not.toHaveBeenCalled()
        expect(backward(calls)).toHaveLength(0)
        expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
      })

      it('fetches the marker by id, places it, and walks down to it from the held history', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        const row = { id: 'm-ptr', stanzaId: 'mds-ptr', timestamp: new Date('2026-05-01T00:00:00Z') }
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'found', timestamp: row.timestamp, row: row as any })
        vi.mocked(mockStores.chat.placeRemoteDisplayedRow!).mockImplementation(async () => { clearPending() })
        const calls: any[] = []
        vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
          calls.push(opts)
          if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
          if (opts.before === 'coverage-bottom') {
            return { messages: [{ timestamp: new Date('2026-05-20T00:00:00Z') }] as any, complete: false, page: { first: 'p1' } }
          }
          return { messages: [{ timestamp: new Date('2026-04-20T00:00:00Z') }] as any, complete: false, page: { first: 'p2' } }
        })

        await run()

        expect(mam().lookUpArchivedMessage).toHaveBeenCalledWith('alice@example.com', false, 'mds-ptr')
        expect(mockStores.chat.placeRemoteDisplayedRow).toHaveBeenCalledWith('alice@example.com', 'mds-ptr', row)
        expect(backward(calls).map((c) => c.before)).toEqual(['coverage-bottom', 'p1'])
      })

      it('keeps a marker found by id on an entry this client does not display pending, without walking', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'found', timestamp: new Date('2026-05-01T00:00:00Z') })
        const calls = recordQueries()

        await run()

        expect(mockStores.chat.placeRemoteDisplayedRow).not.toHaveBeenCalled()
        expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
        expect(backward(calls)).toHaveLength(0)
      })

      it('never concludes absence for a marker found by id that its row could not order', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        vi.mocked(mockStores.chat.verifyConversationCoverageBottom!).mockResolvedValue(true)
        const row = { id: 'm-ptr', stanzaId: 'mds-ptr', timestamp: new Date('2026-05-01T00:00:00Z') }
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'found', timestamp: row.timestamp, row: row as any })
        vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
          if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
          return { messages: [], complete: true, page: { first: 'archive-start' } }
        })

        await run()

        expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
      })

      it('discards a marker the archive reports absent by id, without walking', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'absent' })
        const calls = recordQueries()

        await run()

        expect(mockStores.chat.discardPurgedRemoteDisplayed).toHaveBeenCalledWith('alice@example.com', 'mds-ptr')
        expect(backward(calls)).toHaveLength(0)
      })

      it('walks the recorded gap holding a marker found by id down from its upper edge to the marker', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        const gap = { start: Date.parse('2026-04-01T00:00:00Z'), startId: 'gap-start', end: Date.parse('2026-05-10T00:00:00Z'), endId: 'gap-end' }
        vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue([gap])
        const row = { id: 'm-ptr', stanzaId: 'mds-ptr', timestamp: new Date('2026-05-01T00:00:00Z') }
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'found', timestamp: row.timestamp, row: row as any })
        vi.mocked(mockStores.chat.placeRemoteDisplayedRow!).mockImplementation(async () => { clearPending() })
        const calls: any[] = []
        vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
          calls.push(opts)
          if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
          return { messages: [{ timestamp: new Date('2026-04-30T00:00:00Z') }] as any, complete: false, page: { first: 'below-marker' } }
        })

        await run()

        expect(calls.some((c) => c.after === 'gap-start')).toBe(false)
        expect(backward(calls).map((c) => c.before)).toEqual(['gap-end'])
      })

      it('without a by-id answer, fills recorded gaps before walking below the held history', async () => {
        await connectClient()
        setupChat('mds-ptr')
        const gap = { start: Date.parse('2026-04-01T00:00:00Z'), startId: 'gap-start', end: Date.parse('2026-05-10T00:00:00Z'), endId: 'gap-end' }
        vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue([gap])
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'unknown' })
        const calls = recordQueries((opts) => {
          // The marker was in the gap: the fill's merge placed it.
          if (opts.after === 'gap-start') clearPending()
        })

        await run()

        expect(calls.some((c) => c.after === 'gap-start')).toBe(true)
        expect(backward(calls)).toHaveLength(0)
      })

      it('stops filling a gap that the page did not shrink', async () => {
        await connectClient()
        setupChat('mds-ptr')
        const gap = { start: Date.parse('2026-04-01T00:00:00Z'), startId: 'gap-start', end: Date.parse('2026-05-10T00:00:00Z'), endId: 'gap-end' }
        vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue([gap])
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'unknown' })
        const calls = recordQueries()

        await run()

        expect(calls.filter((c) => c.after === 'gap-start')).toHaveLength(1)
      })

      it('concludes a walk from the held history at the archive start once the history is proven held', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        vi.mocked(mockStores.chat.verifyConversationCoverageBottom!).mockResolvedValue(true)
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'unknown' })
        vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
          if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
          return { messages: [], complete: true, page: { first: 'archive-start' } }
        })

        await run()

        expect(mockStores.chat.discardPurgedRemoteDisplayed).toHaveBeenCalledWith('alice@example.com', 'mds-ptr')
      })

      it('does not conclude when the held history has a recorded gap', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        vi.mocked(mockStores.chat.getConversationGaps!).mockReturnValue([{ start: 1, end: 2, endId: 'gap-end' }])
        vi.mocked(mockStores.chat.verifyConversationCoverageBottom!).mockResolvedValue(true)
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'unknown' })
        vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
          if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
          return { messages: [], complete: true, page: { first: 'archive-start' } }
        })

        await run()

        expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
      })

      it('does not conclude when the oldest held message is no longer cached', async () => {
        await connectClient()
        setupChat('mds-ptr')
        vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
        vi.mocked(mockStores.chat.verifyConversationCoverageBottom!).mockResolvedValue(false)
        vi.spyOn(mam(), 'lookUpArchivedMessage').mockResolvedValue({ kind: 'unknown' })
        vi.spyOn(mam(), 'queryArchive').mockImplementation(async (opts: any) => {
          if (opts.after === 'edge') return { messages: [], complete: true, page: {} }
          return { messages: [], complete: true, page: { first: 'archive-start' } }
        })

        await run()

        expect(mockStores.chat.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
      })
    })

    it('skips the Phase B walk when the fetch-latest establishing windowBottom already exhausted the archive', async () => {
      await connectClient()
      setupChat('mds-ptr') // pending pointer never clears in this test

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        // Empty cache: Phase A's own query IS the fetch-latest (before: '').
        return { messages: [], complete: true, page: { first: 'w-bottom' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpConversationHistory('alice@example.com', [], { stitchReadPointer: true })

      // The fetch-latest exhausted the archive — nothing older exists, so a
      // still-pending pointer was purged, not merely deep. No backward page.
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ before: '' })
    })
  })

  describe('catchUpRoomHistory (latest-first orchestrator, room twin)', () => {
    const roomJid = 'room1@conference.example.com'
    const setupRoom = (pending: string | undefined) => {
      vi.mocked(mockStores.room.getRoomPendingStanzaId!).mockReturnValue(pending)
      vi.mocked(mockStores.room.getRoom).mockReturnValue({ jid: roomJid, nickname: 'me' } as any)
    }

    it('retires a room action marker without walking or placing a timeline row', async () => {
      await connectClient()
      setupRoom('mds-ptr')
      const mam = getInternalSurfaceForTesting(xmppClient).mam
      const query = vi.spyOn(mam, 'queryRoomArchive').mockResolvedValue({ messages: [], complete: false, page: { first: 'bottom' } })
      vi.spyOn(mam, 'lookUpArchivedMessage').mockResolvedValue({ kind: 'found', timestamp: new Date(), action: 'retraction' })
      await mam.catchUpRoomHistory(roomJid, [], { stitchReadPointer: true })
      expect(mockStores.room.discardPurgedRemoteDisplayed).toHaveBeenCalledWith(roomJid, 'mds-ptr')
      expect(query).toHaveBeenCalledTimes(1)
    })

    it('empty cache: single fetch-latest; no growth when the pointer resolved inside the window', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async () => {
        vi.mocked(mockStores.room.getRoomPendingStanzaId!).mockReturnValue(undefined)
        return { messages: [], complete: false, page: { first: 'w-bottom' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [], { stitchReadPointer: true })

      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({ roomJid, before: '' }))
    })

    it('empty cache + deep pointer: grows the window backward until the pointer resolves', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.before === 'page-1-first') {
          vi.mocked(mockStores.room.getRoomPendingStanzaId!).mockReturnValue(undefined)
          return { messages: [], complete: false, page: { first: 'page-2-first' } }
        }
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        return { messages: [], complete: false, page: { first: 'page-1-first' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [], { stitchReadPointer: true })

      expect(calls.map((c) => c.before)).toEqual(['', 'w-bottom', 'page-1-first'])
    })

    it('non-empty cache, long gap: bails to a fetch-latest when the forward phase ends incomplete', async () => {
      await connectClient()
      setupRoom(undefined)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.start) return { messages: [], complete: false, page: { last: 'x' } }
        return { messages: [], complete: false, page: { first: 'w-bottom' } }
      })

      const cached = [{ timestamp: new Date('2026-05-14T09:00:00.000Z') }]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, cached, { sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })

      expect(calls).toHaveLength(2)
      expect(calls[0]).toMatchObject({ start: '2026-05-14T09:00:00.000Z', maxAutoPages: 3 })
      expect(calls[1]).toMatchObject({ before: '' })
    })

    it('forward-complete Phase A + still-pending pointer: seeds the backward walk from the TRUE cache bottom', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      // The `messages` peek param is the NEWEST-100 slice; the true cache
      // bottom sits far below it. The seed must probe the oldest cached
      // messages (skipping id-less own-sent rows) — NOT reuse the peek.
      vi.mocked(mockStores.room.loadMessagesFromCache).mockResolvedValue([
        { timestamp: new Date('2026-01-01T00:00:00Z') }, // own-sent, never archived
        { timestamp: new Date('2026-01-02T00:00:00Z'), stanzaId: 'bottom-1' },
        { timestamp: new Date('2026-01-03T00:00:00Z'), stanzaId: 'bottom-2' },
      ] as any)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.after === 'new-9') return { messages: [], complete: true, page: {} }
        if (opts.before === 'bottom-1') {
          vi.mocked(mockStores.room.getRoomPendingStanzaId!).mockReturnValue(undefined)
          return { messages: [], complete: false, page: { first: 'older-0' } }
        }
        return { messages: [], complete: false, page: { first: 'x' } }
      })

      const cached = [
        { timestamp: new Date('2026-06-14T09:00:00Z'), stanzaId: 'old-1' },
        { timestamp: new Date('2026-06-14T10:00:00Z'), stanzaId: 'new-9' },
      ]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, cached, {
        sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime(),
        stitchReadPointer: true,
      })

      expect(mockStores.room.loadMessagesFromCache).toHaveBeenCalledWith(
        roomJid,
        expect.objectContaining({ peek: true, oldest: true })
      )
      expect(calls[0]).toMatchObject({ after: 'new-9' })
      expect(calls[1]).toMatchObject({ before: 'bottom-1' })
      expect(calls).toHaveLength(2)
    })

    it('seeds Phase B from the recorded gap upper edge, ignoring a disjoint cache island below it', async () => {
      await connectClient()
      setupRoom('mds-ptr')
      // A recorded gap whose upper edge is 'seam-top' — the contiguous bottom.
      vi.mocked(mockStores.room.getRoomGaps!).mockReturnValue([{ start: 0, end: 1, endId: 'seam-top' }])
      // A search island sits far below; probeCacheBottom would return it.
      vi.mocked(mockStores.room.loadMessagesFromCache!).mockResolvedValue([
        { id: 'island-old', stanzaId: 'island-old', timestamp: new Date('2020-01-01T00:00:00Z') },
      ] as any)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.start || opts.after) return { messages: [], complete: true, page: {} } // Phase A done
        return { messages: [], complete: false, page: { first: 'p1' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid,
        [{ timestamp: new Date('2026-06-01T12:00:00Z'), stanzaId: 'edge' }],
        { sessionStartTime: Date.now(), stitchReadPointer: true })

      const backward = calls.filter((c) => c.before !== undefined && c.before !== '')
      expect(backward[0]?.before).toBe('seam-top')       // seam edge, NOT 'island-old'
      expect(backward.some((c) => c.before === 'island-old')).toBe(false)
    })

    it('does NOT descend Phase B from the cache bottom when coverage is flagged unproven and no gap edge exists (finding 10)', async () => {
      await connectClient()
      setupRoom('mds-ptr')
      vi.mocked(mockStores.room.getRoomCoverageUnproven!).mockReturnValue(true)
      vi.mocked(mockStores.room.loadMessagesFromCache!).mockResolvedValue([
        { id: 'island-old', stanzaId: 'island-old', timestamp: new Date('2020-01-01T00:00:00Z') },
      ] as any)

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.start || opts.after) return { messages: [], complete: true, page: {} } // Phase A done
        return { messages: [], complete: false, page: { first: 'p1' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid,
        [{ timestamp: new Date('2026-06-01T12:00:00Z'), stanzaId: 'edge' }],
        { sessionStartTime: Date.now(), stitchReadPointer: true })

      const backward = calls.filter((c) => c.before !== undefined && c.before !== '')
      expect(backward).toHaveLength(0)
      expect(mockStores.room.loadMessagesFromCache).not.toHaveBeenCalledWith(
        roomJid, expect.objectContaining({ oldest: true }),
      )
    })

    it('falls back to the peek slice for the seed when the cache bottom probe returns nothing', async () => {
      await connectClient()
      setupRoom('mds-ptr')
      // Default loadMessagesFromCache mock resolves [] (cache unavailable).

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.after === 'new-9') return { messages: [], complete: true, page: {} }
        if (opts.before === 'old-1') {
          vi.mocked(mockStores.room.getRoomPendingStanzaId!).mockReturnValue(undefined)
          return { messages: [], complete: false, page: { first: 'older-0' } }
        }
        return { messages: [], complete: false, page: { first: 'x' } }
      })

      const cached = [
        { timestamp: new Date('2026-06-14T09:00:00Z'), stanzaId: 'old-1' },
        { timestamp: new Date('2026-06-14T10:00:00Z'), stanzaId: 'new-9' },
      ]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, cached, {
        sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime(),
        stitchReadPointer: true,
      })

      expect(calls[0]).toMatchObject({ after: 'new-9' })
      expect(calls[1]).toMatchObject({ before: 'old-1' })
      expect(calls).toHaveLength(2)
    })

    it('bails out of the Phase B walk when the room becomes active mid-walk', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.before === 'w-bottom') {
          // The user opened the room while this backward page was in flight.
          vi.mocked(mockStores.room.getActiveRoomJid).mockReturnValue(roomJid)
          return { messages: [], complete: false, page: { first: 'page-1-first' } }
        }
        return { messages: [], complete: false, page: { first: 'w-bottom' } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [], { stitchReadPointer: true })

      expect(calls.map((c) => c.before)).toEqual(['', 'w-bottom'])
    })

    it('stops growing at the archive start (purged pointer) instead of looping', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      const calls: any[] = []
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        calls.push(opts)
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        return { messages: [], complete: true, page: { first: 'page-1-first' } } // archive start
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [], { stitchReadPointer: true })

      expect(calls).toHaveLength(2)
    })

    it('discards a pending marker the room archive proved absent', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async (opts: any) => {
        if (opts.before === '') return { messages: [], complete: false, page: { first: 'w-bottom' } }
        return { messages: [], complete: true, page: { first: 'page-1-first' } } // archive start
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [], { stitchReadPointer: true })

      expect(mockStores.room.discardPurgedRemoteDisplayed).toHaveBeenCalledWith(roomJid, 'mds-ptr')
    })

    it('does NOT discard a room marker when the walk merely ran out of pages', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      let n = 0
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async () => {
        n++
        return { messages: [], complete: false, page: { first: `page-${n}-first` } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [], { stitchReadPointer: true })

      expect(mockStores.room.discardPurgedRemoteDisplayed).not.toHaveBeenCalled()
    })


    it('respects the per-pass page cap for a very deep pointer', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      let n = 0
      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockImplementation(async () => {
        n++
        return { messages: [], complete: false, page: { first: `page-${n}-first` } }
      })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [], { stitchReadPointer: true })

      // 1 fetch-latest + MAM_POINTER_STITCH_MAX_PAGES backward pages
      expect(querySpy).toHaveBeenCalledTimes(1 + 10)
    })

    it('does NOT grow toward the pointer when stitchReadPointer is off (active entity)', async () => {
      await connectClient()
      setupRoom('mds-ptr')

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive')
        .mockResolvedValue({ messages: [], complete: false, page: { first: 'w-bottom' } })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [])

      expect(querySpy).toHaveBeenCalledTimes(1)
    })

    it('non-empty cache: id-exact forward from the coverage edge with the bail cap; done when complete', async () => {
      await connectClient()
      setupRoom(undefined)

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive')
        .mockResolvedValue({ messages: [], complete: true, page: {} })

      const cached = [{ timestamp: new Date('2026-05-14T09:00:00.000Z'), stanzaId: 'cov-42' }]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, cached, { sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })

      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        after: 'cov-42', // COVERAGE id, not the read pointer
        maxAutoPages: 3, // MAM_CATCHUP_FORWARD_BAIL_PAGES
      }))
    })

    it('non-empty cache without stanza-ids: timestamp fallback anchor', async () => {
      await connectClient()
      setupRoom(undefined)

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive')
        .mockResolvedValue({ messages: [], complete: true, page: {} })

      const cached = [{ timestamp: new Date('2026-05-14T09:00:00.000Z') }]
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, cached, { sessionStartTime: new Date('2026-06-14T12:00:00Z').getTime() })

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        start: '2026-05-14T09:00:00.000Z',
        maxAutoPages: 3,
      }))
    })

    it('resumes a recorded gap id-exact (after: seam startId)', async () => {
      await connectClient()
      setupRoom(undefined)
      vi.mocked(mockStores.room.getRoomGaps!).mockReturnValue([{ start: new Date('2026-05-14T09:00:00Z').getTime(), startId: 'gap-edge-7' }])

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [{ timestamp: new Date('2026-06-01T12:00:00Z'), stanzaId: 'newer' }])

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        after: 'gap-edge-7',
        walkOriginTs: new Date('2026-05-14T09:00:00Z').getTime(),
      }))
    })

    it('aligns to live from the newest held message when only closed gaps are recorded', async () => {
      // An older hole is recorded and history is held above it. Resuming from
      // that hole with the bail cap could never reach the held edge of a busy
      // room, so every session would bridge to live with a fetch-latest and
      // leave a new, unrecorded hole above the held edge.
      await connectClient()
      setupRoom(undefined)
      vi.mocked(mockStores.room.getRoomGaps!).mockReturnValue([{
        start: new Date('2026-08-27T11:17:48Z').getTime(),
        end: new Date('2026-08-31T06:08:54Z').getTime(),
        startId: 'aug-27',
      }])

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      const heldEdge = new Date('2026-09-01T22:30:00Z')
      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(roomJid, [{ timestamp: heldEdge, stanzaId: 'sept-1' }])

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({ after: 'sept-1', walkOriginTs: heldEdge.getTime() }))
    })

    it('fetches the marker from the room archive by id, places it, and walks down from the held history', async () => {
      await connectClient()
      setupRoom('mds-ptr')
      vi.mocked(mockStores.room.getRoomCoverage!).mockReturnValue({ bottomId: 'coverage-bottom' })
      const row = { roomJid, id: 'c1', from: `${roomJid}/alice`, stanzaId: 'mds-ptr', timestamp: new Date('2026-05-01T00:00:00Z') }
      const lookup = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'lookUpArchivedMessage')
        .mockResolvedValue({ kind: 'found', timestamp: row.timestamp, row: row as any })
      vi.mocked(mockStores.room.placeRemoteDisplayedRow!).mockImplementation(async () => {
        vi.mocked(mockStores.room.getRoomPendingStanzaId!).mockReturnValue(undefined)
      })
      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive')
        .mockResolvedValue({ messages: [], complete: true, page: {} })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(
        roomJid, [{ timestamp: new Date('2026-06-01T00:00:00Z'), stanzaId: 'top' }], { stitchReadPointer: true },
      )

      expect(mockStores.room.resolvePendingRemoteDisplayedFromCache).toHaveBeenCalledWith(roomJid)
      expect(lookup).toHaveBeenCalledWith(roomJid, true, 'mds-ptr')
      expect(mockStores.room.placeRemoteDisplayedRow).toHaveBeenCalledWith(roomJid, 'mds-ptr', row)
      expect(querySpy.mock.calls.filter(([opts]: any[]) => opts.before !== undefined).map(([opts]: any[]) => opts.before))
        .toEqual(['coverage-bottom'])
    })

    it('seeds Phase B from the newest gap upper edge when several gaps are recorded', async () => {
      await connectClient()
      setupRoom('mds-ptr')
      vi.mocked(mockStores.room.getRoomGaps!).mockReturnValue([
        { start: 10, end: 20, endId: 'older-top' },
        { start: 30, end: 40, endId: 'newer-top' },
      ])

      // Neither gap fill heals its gap or finds the marker, so the walk below runs.
      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive')
        .mockImplementation(async (opts: any) => {
          if (opts.before === undefined) return { messages: [], complete: true, page: {} }
          vi.mocked(mockStores.room.getRoomPendingStanzaId!).mockReturnValue(undefined)
          return { messages: [], complete: false, page: { first: 'below' } }
        })

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoomHistory(
        roomJid, [{ timestamp: new Date(50), stanzaId: 'top' }], { stitchReadPointer: true },
      )

      const backward = querySpy.mock.calls.map(([opts]) => opts).filter((opts: any) => opts.before !== undefined)
      expect(backward[0]).toMatchObject({ before: 'newer-top' })
    })
  })

  // GitHub #298: the entity on screen shows its newest page after the first forward page, then
  // resumes the same walk; every other entity keeps the 3-page walk then the bail.
  describe.each([
    { kind: 'room', id: 'room1@conference.example.com', queryName: 'queryRoomArchive' as const },
    { kind: 'chat', id: 'alice@example.com', queryName: 'queryArchive' as const },
  ])('open $kind catch-up order', ({ kind, id, queryName }) => {
    const heldEdge = new Date('2026-05-14T09:00:00.000Z')
    const sessionStartTime = new Date('2026-06-14T12:00:00Z').getTime()
    const probeLast = 'probe-last'

    const setUp = async (options: { open: boolean; reply: (opts: any, calls: any[]) => any }) => {
      await connectClient()
      if (kind === 'room') {
        vi.mocked(mockStores.room.getRoomPendingStanzaId!).mockReturnValue(undefined)
        vi.mocked(mockStores.room.getRoom).mockReturnValue({ jid: id, nickname: 'me' } as any)
        vi.mocked(mockStores.room.getActiveRoomJid).mockReturnValue(options.open ? id : null)
      } else {
        vi.mocked(mockStores.chat.getConversationPendingStanzaId!).mockReturnValue(undefined)
        vi.mocked(mockStores.chat.getActiveConversationId!).mockReturnValue(options.open ? id : null)
      }
      const mam = getInternalSurfaceForTesting(xmppClient).mam
      const calls: any[] = []
      vi.spyOn(mam, queryName).mockImplementation(async (opts: any) => {
        // keepCoverage is internal to the module, so read it where the query reads it.
        calls.push({ ...opts, keepCoverage: (mam as any).catchUpWalks.get(opts)?.keepCoverage })
        return options.reply(opts, calls)
      })
      const run = () => kind === 'room'
        ? mam.catchUpRoomHistory(id, [{ timestamp: heldEdge }], { sessionStartTime })
        : mam.catchUpConversationHistory(id, [{ timestamp: heldEdge }], { sessionStartTime })
      return { calls, run }
    }
    const longGap = (opts: any) => opts.before === ''
      ? { messages: [], complete: false, page: { first: 'w-bottom' } }
      : { messages: [], complete: false, page: { first: 'f', last: probeLast } }

    it('long gap: probes one forward page, shows the newest page, resumes the walk, then bails', async () => {
      const { calls, run } = await setUp({ open: true, reply: longGap })
      await run()
      expect(calls).toHaveLength(4)
      expect(calls[0]).toMatchObject({ start: '2026-05-14T09:00:00.000Z', walkOriginTs: heldEdge.getTime(), maxAutoPages: 1, max: 100 })
      expect(calls[1]).toMatchObject({ before: '', max: 50, keepCoverage: { seamFloorTs: heldEdge.getTime() } })
      expect(calls[2]).toMatchObject({ after: probeLast, walkOriginTs: heldEdge.getTime(), maxAutoPages: 2, max: 100 })
      expect(calls[3]).toEqual(expect.objectContaining({ before: '', max: 50 }))
      expect(calls[3].keepCoverage).toBeUndefined()
    })

    it('short gap: one forward request and nothing else', async () => {
      const { calls, run } = await setUp({ open: true, reply: () => ({ messages: [], complete: true, page: { last: probeLast } }) })
      await run()
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ maxAutoPages: 1 })
    })

    it('background entity: keeps the 3-page walk, then the bail, with no early newest page', async () => {
      const { calls, run } = await setUp({ open: false, reply: longGap })
      await run()
      expect(calls).toHaveLength(2)
      expect(calls[0]).toMatchObject({ start: '2026-05-14T09:00:00.000Z', maxAutoPages: 3 })
      expect(calls[1]).toMatchObject({ before: '' })
      expect(calls.some(c => c.keepCoverage)).toBe(false)
    })

    it('purged edge: the fallback newest page is the only newest request', async () => {
      const { calls, run } = await setUp({
        open: true,
        reply: () => ({ messages: [], complete: false, degradedToFetchLatest: true, page: { first: 'w-bottom', last: probeLast } }),
      })
      await run()
      expect(calls).toHaveLength(1)
    })

    it('an error on the newest page does not stop the walk, as on main', async () => {
      const { calls, run } = await setUp({
        open: true,
        reply: (opts) => {
          if (opts.before === '' && calls.length === 2) throw new Error('item-not-found')
          return longGap(opts)
        },
      })
      await run()
      expect(calls).toHaveLength(4)
      expect(calls[2]).toMatchObject({ after: probeLast, maxAutoPages: 2 })
    })

    it('an aborted newest page stops the walk', async () => {
      const { calls, run } = await setUp({
        open: true,
        reply: (opts) => {
          if (opts.before === '') throw new DOMException('History query cancelled', 'AbortError')
          return longGap(opts)
        },
      })
      await expect(run()).rejects.toMatchObject({ name: 'AbortError' })
      expect(calls).toHaveLength(2)
    })
  })

  describe('catchUpRoom (per-room forward cursor policy)', () => {
    it('should query with forward start filter for rooms with cached messages', async () => {
      await connectClient()

      const cachedTimestamp = new Date('2026-01-20T10:00:00.000Z')

      // getRoom is needed by queryRoomArchive for the nickname.
      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: 'room1@conference.example.com',
        nickname: 'me',
      } as any)

      // The forward cursor comes from a PURE cache read (peek): catchUpRoom
      // uses loadMessagesFromCache's RETURN value, not a store re-read.
      vi.mocked(mockStores.room.loadMessagesFromCache).mockResolvedValue([{
        type: 'groupchat' as const,
        id: 'msg-1',
        roomJid: 'room1@conference.example.com',
        from: 'room1@conference.example.com/sender',
        body: 'Hello',
        timestamp: cachedTimestamp,
        isOutgoing: false,
        isDelayed: false,
      }] as any)

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpRoom('room1@conference.example.com')
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      // Verify MAM query was made
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalled()

      // Verify the cursor cache read happened (pure peek, no RAM write) before deciding direction
      expect(mockStores.room.loadMessagesFromCache).toHaveBeenCalledWith('room1@conference.example.com', { limit: 100, peek: true })

      // The emitted room:mam-messages event should have direction='forward' (start filter used)
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        roomJid: 'room1@conference.example.com',
        direction: 'forward',
      }))
    })

    it('should query with before="" for rooms without cached messages', async () => {
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: 'room1@conference.example.com',
        nickname: 'me',
      } as any)

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpRoom('room1@conference.example.com')
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      // Verify MAM query was made
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalled()

      // The emitted room:mam-messages event should have direction='backward' (no start = before="" query)
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        roomJid: 'room1@conference.example.com',
        direction: 'backward',
      }))
    })

    it('uses the newest PRE-session message as the forward cursor, ignoring a live message from this session', async () => {
      // Regression for the silent month-long gap: a MUC-only user opens the app
      // after a month. The cache ends a month ago; a live message lands in the
      // catch-up window. The forward cursor must be the month-old message, NOT
      // the live one — otherwise the query starts from "now", returns nothing,
      // completes, and silently skips the entire offline gap.
      await connectClient()

      const monthOld = new Date('2026-05-14T09:00:00.000Z')
      const liveThisSession = new Date('2026-06-14T12:00:05.000Z')
      const sessionStartTime = new Date('2026-06-14T12:00:00.000Z').getTime()

      const roomMessages = [
        { type: 'groupchat', id: 'old', roomJid: 'room1@conference.example.com', from: 'room1@conference.example.com/a', body: 'old', timestamp: monthOld, isOutgoing: false, isDelayed: false },
        { type: 'groupchat', id: 'live', roomJid: 'room1@conference.example.com', from: 'room1@conference.example.com/b', body: 'live', timestamp: liveThisSession, isOutgoing: false, isDelayed: false },
      ]
      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: 'room1@conference.example.com', nickname: 'me', messages: roomMessages,
      } as any)

      // Cursor source = pure cache peek (catchUpRoom uses the return value).
      vi.mocked(mockStores.room.loadMessagesFromCache).mockResolvedValue(roomMessages as any)
      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpRoom('room1@conference.example.com', sessionStartTime)
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        roomJid: 'room1@conference.example.com',
        start: '2026-05-14T09:00:00.000Z', // monthOld EXACT (anchor re-fetch dedupes) — NOT liveThisSession
      }))
    })

    it('falls back to the global newest message when no sessionStartTime is given (backward compat)', async () => {
      await connectClient()

      const newest = new Date('2026-01-20T10:00:00.000Z')
      const roomMessages = [
        { type: 'groupchat', id: 'm1', roomJid: 'room1@conference.example.com', from: 'room1@conference.example.com/a', body: 'hi', timestamp: newest, isOutgoing: false, isDelayed: false },
      ]
      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: 'room1@conference.example.com', nickname: 'me', messages: roomMessages,
      } as any)

      // Cursor source = pure cache peek (catchUpRoom uses the return value).
      vi.mocked(mockStores.room.loadMessagesFromCache).mockResolvedValue(roomMessages as any)
      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.catchUpRoom('room1@conference.example.com')
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        roomJid: 'room1@conference.example.com',
        start: '2026-01-20T10:00:00.000Z',
      }))
    })

    it('does nothing while the connection is not online', async () => {
      await connectClient()

      vi.mocked(mockStores.connection.getStatus).mockReturnValue('disconnected')
      mockXmppClientInstance.iqCaller.request.mockClear()

      await getInternalSurfaceForTesting(xmppClient).mam.catchUpRoom('room1@conference.example.com')

      expect(mockStores.room.loadMessagesFromCache).not.toHaveBeenCalled()
      expect(mockXmppClientInstance.iqCaller.request).not.toHaveBeenCalled()
    })
  })

  describe('forceCatchUpAllRooms', () => {
    it('should do nothing when there are no joined rooms', async () => {
      await connectClient()

      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([])
      mockXmppClientInstance.iqCaller.request.mockClear()

      await getInternalSurfaceForTesting(xmppClient).mam.forceCatchUpAllRooms()

      expect(emitSDKSpy).not.toHaveBeenCalledWith(
        'console:event',
        expect.objectContaining({
          message: expect.stringContaining('Force catch-up for'),
        })
      )
    })

    it('should query all MAM-enabled rooms with a fixed start date', async () => {
      await connectClient()

      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'room1@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
        { jid: 'room2@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
      ] as any)

      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)

      const queriedRooms: string[] = []
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        if (iq?.attrs?.to) queriedRooms.push(iq.attrs.to)
        return createFinResponse()
      })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.forceCatchUpAllRooms()
      await waitForAsyncOps(30, 100)
      await catchUpPromise

      expect(queriedRooms).toContain('room1@conference.example.com')
      expect(queriedRooms).toContain('room2@conference.example.com')

      // Should use forward direction (start filter = fixed date, not from cache)
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        direction: 'forward',
      }))
    })

    it('should skip rooms without MAM support and Quick Chats', async () => {
      await connectClient()

      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'mam-room@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
        { jid: 'no-mam@conference.example.com', supportsMAM: false, isQuickChat: false, joined: true, messages: [] },
        { jid: 'quick@conference.example.com', supportsMAM: true, isQuickChat: true, joined: true, messages: [] },
      ] as any)

      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)

      const queriedRooms: string[] = []
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        if (iq?.attrs?.to) queriedRooms.push(iq.attrs.to)
        return createFinResponse()
      })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.forceCatchUpAllRooms()
      await waitForAsyncOps(30, 100)
      await catchUpPromise

      expect(queriedRooms).toContain('mam-room@conference.example.com')
      expect(queriedRooms).not.toContain('no-mam@conference.example.com')
      expect(queriedRooms).not.toContain('quick@conference.example.com')
    })

    it('should handle individual room errors gracefully', async () => {
      await connectClient()

      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'room1@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
        { jid: 'room2@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
      ] as any)

      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)

      let callCount = 0
      mockXmppClientInstance.iqCaller.request.mockImplementation(async () => {
        callCount++
        if (callCount === 1) throw new Error('Network error')
        return createFinResponse()
      })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.forceCatchUpAllRooms()
      await waitForAsyncOps(30, 100)
      await expect(catchUpPromise).resolves.not.toThrow()

      // Both rooms should have been attempted
      expect(callCount).toBeGreaterThanOrEqual(2)
    })

    it('defaults to a 45-day repair window', async () => {
      await connectClient()

      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'room1@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
      ] as any)
      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.forceCatchUpAllRooms()
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(emitSDKSpy).toHaveBeenCalledWith('console:event', {
        message: 'Force catch-up for 1 room(s) from last 45 days',
        category: 'sm',
      })
    })

    it('paginates with the manual cap so the repair can fill large gaps to completion', async () => {
      await connectClient()

      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'room1@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
      ] as any)
      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)

      const querySpy = vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryRoomArchive').mockResolvedValue({ messages: [], complete: true, page: {} })

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.forceCatchUpAllRooms()
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(querySpy).toHaveBeenCalledWith(expect.objectContaining({
        maxAutoPages: MAM_ROOM_FORWARD_MAX_PAGES_MANUAL,
      }))
    })

    it('heals the gaps inside its window without opening one', async () => {
      await connectClient()
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-10-06T20:43:14.314Z'))

      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'room1@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
      ] as any)
      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.forceCatchUpAllRooms()
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        walkOriginTs: new Date('2026-08-22T20:43:14.314Z').getTime(),
        healGapsOnly: true,
        preserveGapMarker: undefined,
      }))
      vi.useRealTimers()
    })

    it('should emit console event with room count and days', async () => {
      await connectClient()

      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'room1@conference.example.com', supportsMAM: true, isQuickChat: false, joined: true, messages: [] },
      ] as any)

      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const catchUpPromise = getInternalSurfaceForTesting(xmppClient).mam.forceCatchUpAllRooms({ days: 3 })
      await waitForAsyncOps(20, 100)
      await catchUpPromise

      expect(emitSDKSpy).toHaveBeenCalledWith('console:event', {
        message: 'Force catch-up for 1 room(s) from last 3 days',
        category: 'sm',
      })
    })
  })

  describe('forward catch-up gap logging (1:1)', () => {
    it('emits a console event when a 1:1 forward catch-up ends incomplete (a gap remains)', async () => {
      await connectClient()

      // complete=false, no page cursor → forward pagination stops with isComplete=false
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse(false))

      const queryPromise = getInternalSurfaceForTesting(xmppClient).mam.queryArchive({
        with: 'alice@example.com',
        start: '2026-05-01T00:00:00.000Z',
        max: 100,
        maxAutoPages: 50, // opt into forward pagination
      })
      await waitForAsyncOps(20, 100)
      await queryPromise

      expect(emitSDKSpy).toHaveBeenCalledWith('console:event', expect.objectContaining({
        message: expect.stringContaining('incomplete'),
        category: 'sm',
      }))
    })
  })

  describe('forward catch-up gap logging', () => {
    it('emits a console event when a forward catch-up ends incomplete (a gap remains)', async () => {
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)
      // complete=false, no page cursor → forward pagination stops with isComplete=false
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse(false))

      const queryPromise = getInternalSurfaceForTesting(xmppClient).mam.queryRoomArchive({
        roomJid: 'room1@conference.example.com',
        start: '2026-05-01T00:00:00.000Z',
        max: 100,
      })
      await waitForAsyncOps(20, 100)
      await queryPromise

      expect(emitSDKSpy).toHaveBeenCalledWith('console:event', expect.objectContaining({
        message: expect.stringContaining('incomplete'),
        category: 'sm',
      }))
    })

    it('does NOT emit the incomplete-gap event when the forward catch-up completes', async () => {
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({ nickname: 'me' } as any)
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse(true))

      const queryPromise = getInternalSurfaceForTesting(xmppClient).mam.queryRoomArchive({
        roomJid: 'room1@conference.example.com',
        start: '2026-05-01T00:00:00.000Z',
        max: 100,
      })
      await waitForAsyncOps(20, 100)
      await queryPromise

      expect(emitSDKSpy).not.toHaveBeenCalledWith('console:event', expect.objectContaining({
        message: expect.stringContaining('incomplete'),
      }))
    })
  })

  describe('discoverNewConversationsFromRoster', () => {
    it('should do nothing when roster is empty, and say the pass proved nothing', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([])
      mockXmppClientInstance.iqCaller.request.mockClear()

      // `false` tells the caller its cooldown must not count this pass: an
      // empty roster here means a roster that has not loaded.
      await expect(
        getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster()
      ).resolves.toBe(false)

      expect(emitSDKSpy).not.toHaveBeenCalledWith(
        'console:event',
        expect.objectContaining({ message: expect.stringContaining('Discovering') })
      )
    })

    it('reports an interrupted pass when the connection drops before every contact was queried', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([
        { jid: 'alice@example.com', name: 'Alice', presence: 'online', subscription: 'both' },
        { jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' },
      ] as any)
      vi.mocked(mockStores.chat.hasConversation).mockReturnValue(false)
      // Online for the first contact, gone for the second.
      vi.mocked(mockStores.connection.getStatus)
        .mockReturnValueOnce('online')
        .mockReturnValue('disconnected')
      mockXmppClientInstance.iqCaller.request.mockClear()
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(
        createMockElement('iq', { type: 'result' }, [
          { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
        ])
      )

      await expect(
        getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster({ concurrency: 1 })
      ).resolves.toBe(false)
    })

    it('should skip contacts that already have a conversation', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([
        { jid: 'alice@example.com', name: 'Alice', presence: 'online', subscription: 'both' },
        { jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' },
      ] as any)

      // Both contacts already have conversations
      vi.mocked(mockStores.chat.hasConversation).mockReturnValue(true)
      mockXmppClientInstance.iqCaller.request.mockClear()

      // A loaded roster with nothing new is a real pass: `true` lets the
      // caller start its cooldown.
      await expect(
        getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster()
      ).resolves.toBe(true)

      // No MAM queries should have been made
      expect(mockXmppClientInstance.iqCaller.request).not.toHaveBeenCalled()
    })

    it('should query MAM for contacts without existing conversations', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([
        { jid: 'alice@example.com', name: 'Alice', presence: 'online', subscription: 'both' },
        { jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' },
      ] as any)

      // Alice has a conversation, Bob doesn't
      vi.mocked(mockStores.chat.hasConversation).mockImplementation(
        (jid: string) => jid === 'alice@example.com'
      )

      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const discoverPromise = getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster()
      await waitForAsyncOps(20, 100)
      await discoverPromise

      // Should have emitted a console event for 1 contact (Bob)
      expect(emitSDKSpy).toHaveBeenCalledWith('console:event', {
        message: 'Discovering conversations for 1 roster contact(s)',
        category: 'sm',
      })

      // Should have made a MAM query (only for Bob)
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalled()
    })

    it('should use backward query (before="") for discovery', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([
        { jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' },
      ] as any)

      vi.mocked(mockStores.chat.hasConversation).mockReturnValue(false)
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(createFinResponse())

      const discoverPromise = getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster()
      await waitForAsyncOps(20, 100)
      await discoverPromise

      // The emitted event should have direction='backward' (before="" query)
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', expect.objectContaining({
        conversationId: 'bob@example.com',
        direction: 'backward',
      }))
    })

    it('should silently ignore individual errors', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([
        { jid: 'alice@example.com', name: 'Alice', presence: 'online', subscription: 'both' },
        { jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' },
      ] as any)

      vi.mocked(mockStores.chat.hasConversation).mockReturnValue(false)

      // First query fails, second succeeds
      mockXmppClientInstance.iqCaller.request
        .mockRejectedValueOnce(new Error('Timeout'))
        .mockResolvedValue(createFinResponse())

      // Should not throw
      const discoverPromise = getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster()
      await waitForAsyncOps(20, 100)
      await discoverPromise
    })

    it('should emit chat:conversation when messages are discovered', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([
        { jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' },
      ] as any)

      vi.mocked(mockStores.chat.hasConversation).mockReturnValue(false)

      // Spy on queryArchive to return messages
      const fakeMessage = { id: 'msg-1', from: 'bob@example.com', body: 'Hello', timestamp: new Date() }
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockResolvedValue({
        messages: [fakeMessage] as any,
        complete: true,
        page: {},
      })

      await getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster()

      expect(emitSDKSpy).toHaveBeenCalledWith('chat:conversation', {
        conversation: expect.objectContaining({
          id: 'bob@example.com',
          name: 'Bob',
          type: 'chat',
          unreadCount: 0,
          lastMessage: fakeMessage,
        }),
      })
    })

    it('should not emit chat:conversation when no messages are found', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([
        { jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' },
      ] as any)

      vi.mocked(mockStores.chat.hasConversation).mockReturnValue(false)

      // queryArchive returns no messages
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockResolvedValue({
        messages: [],
        complete: true,
        page: {},
      })

      await getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster()

      expect(emitSDKSpy).not.toHaveBeenCalledWith('chat:conversation', expect.anything())
    })

    it('should use contact name from roster for conversation entity', async () => {
      await connectClient()

      vi.mocked(mockStores.roster.sortedContacts).mockReturnValue([
        { jid: 'alice@example.com', name: 'Alice Wonder', presence: 'online', subscription: 'both' },
      ] as any)

      vi.mocked(mockStores.chat.hasConversation).mockReturnValue(false)

      const fakeMessage = { id: 'msg-1', from: 'alice@example.com', body: 'Hi', timestamp: new Date() }
      vi.spyOn(getInternalSurfaceForTesting(xmppClient).mam, 'queryArchive').mockResolvedValue({
        messages: [fakeMessage] as any,
        complete: true,
        page: {},
      })

      await getInternalSurfaceForTesting(xmppClient).mam.discoverNewConversationsFromRoster()

      expect(emitSDKSpy).toHaveBeenCalledWith('chat:conversation', {
        conversation: expect.objectContaining({
          id: 'alice@example.com',
          name: 'Alice Wonder',
        }),
      })
    })
  })
})
