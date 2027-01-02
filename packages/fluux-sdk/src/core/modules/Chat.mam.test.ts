/**
 * XMPPClient MAM Tests
 *
 * Tests for XEP-0313 Message Archive Management: queryMAM, parseMAMMessage,
 * and supportsMAM feature detection.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { XMPPClient, bindStoresForTesting } from '../XMPPClient'
import {
  createMockXmppClient,
  createMockStores,
  createMockElement,
  type MockXmppClient,
  type MockStoreBindings,
} from '../test-utils'
import { generateStableMessageId } from '../../utils/uuid'
import type { Message, RoomMessage } from '../types'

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

const spyOnEmittedEvents = (client: XMPPClient) => vi.spyOn(client, 'emitSDK')

describe('XMPPClient MAM', () => {
  let xmppClient: XMPPClient
  let mockStores: MockStoreBindings
  let emitSDKSpy: ReturnType<typeof spyOnEmittedEvents>

  // Helper to wait for async operations
  const waitForAsyncOps = async () => {
    const flushOnce = () => new Promise(resolve => process.nextTick(resolve))
    for (let i = 0; i < 5; i++) {
      await flushOnce()
      await vi.advanceTimersByTimeAsync(10)
    }
  }

  // Helper to establish a mock connection
  const connectClient = async (jid = 'me@example.com') => {
    // Mock minimal disco responses for connect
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

    const connectPromise = xmppClient.connect({
      jid,
      password: 'password',
      server: 'example.com',
      skipDiscovery: true,
    })
    mockXmppClientInstance._emit('online')
    await connectPromise
    await waitForAsyncOps()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    mockXmppClientInstance = createMockXmppClient()
    vi.mocked(xmppClientFactory).mockReturnValue(mockXmppClientInstance as any)

    mockStores = createMockStores()
    xmppClient = new XMPPClient({ debug: false })
    bindStoresForTesting(xmppClient, mockStores)
    emitSDKSpy = spyOnEmittedEvents(xmppClient)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  describe('supportsMAM', () => {
    it('should return false when serverInfo is null', () => {
      vi.mocked(mockStores.connection.getServerInfo!).mockReturnValue(null)
      expect(xmppClient.supportsMAM()).toBe(false)
    })

    it('should return false when serverInfo has no features', () => {
      vi.mocked(mockStores.connection.getServerInfo!).mockReturnValue({
        domain: 'example.com',
        identities: [],
        features: [],
      })
      expect(xmppClient.supportsMAM()).toBe(false)
    })

    it('should return false when MAM feature is not present', () => {
      vi.mocked(mockStores.connection.getServerInfo!).mockReturnValue({
        domain: 'example.com',
        identities: [],
        features: ['http://jabber.org/protocol/disco#info', 'urn:xmpp:carbons:2'],
      })
      expect(xmppClient.supportsMAM()).toBe(false)
    })

    it('should return true when MAM feature is present', () => {
      vi.mocked(mockStores.connection.getServerInfo!).mockReturnValue({
        domain: 'example.com',
        identities: [],
        features: ['http://jabber.org/protocol/disco#info', 'urn:xmpp:mam:2', 'urn:xmpp:carbons:2'],
      })
      expect(xmppClient.supportsMAM()).toBe(true)
    })
  })

  describe.each(['chat', 'room'] as const)('detached %s date search', (kind) => {
    const start = '2024-01-15T00:00:00.000Z'
    const end = '2024-01-16T00:00:00.000Z'
    const roomJid = 'team@conference.example.com'
    const peer = 'alice@example.com'
    const query = () => kind === 'chat'
      ? xmppClient.messages.queryMAM({ with: peer, start, end, dateLookup: true })
      : xmppClient.messages.queryRoomMAM({ roomJid, start, end, dateLookup: true })
    const expectNoHistoryChange = () => {
      for (const event of ['loading', 'messages', 'error']) {
        expect(emitSDKSpy.mock.calls.map(call => call[0])).not.toContain(`${kind}:history-${event}`)
      }
    }

    it.each([true, false])('waits for the cache without touching sync state (complete=%s)', async (complete) => {
      await connectClient()
      const store = kind === 'chat' ? mockStores.chat : mockStores.room
      let finishWrite!: (saved: boolean) => void
      const pendingWrite = new Promise<boolean>(resolve => { finishWrite = resolve })
      const writeStarted = new Promise<void>(resolve => {
        const holdWrite = () => { resolve(); return pendingWrite }
        if (kind === 'chat') vi.mocked(mockStores.chat.saveDateLookupPage!).mockImplementation(holdWrite)
        else vi.mocked(mockStores.room.saveDateLookupPage!).mockImplementation(holdWrite)
      })
      const from = kind === 'chat' ? 'me@example.com' : roomJid
      const sender = kind === 'chat' ? `${peer}/phone` : `${roomJid}/Alice`
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async iq => {
        const queryId = iq.children.find((child: { name?: string }) => child.name === 'query').attrs.queryid
        mockXmppClientInstance._emit('stanza', createMockElement('message', { from }, [
          { name: 'result', attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'date-archive-id' }, children: [
            { name: 'forwarded', attrs: { xmlns: 'urn:xmpp:forward:0' }, children: [
              { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' } },
              { name: 'message', attrs: { from: sender, to: 'me@example.com', id: 'date-row', type: kind === 'chat' ? 'chat' : 'groupchat' }, children: [
                { name: 'body', text: 'An archived message on the selected day' },
              ] },
            ] },
          ] },
        ]))
        mockXmppClientInstance._emit('stanza', createMockElement('message', { from }, [
          { name: 'result', attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'date-retraction' }, children: [
            { name: 'forwarded', attrs: { xmlns: 'urn:xmpp:forward:0' }, children: [
              { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' } },
              { name: 'message', attrs: { from: sender, to: 'me@example.com', id: 'retraction-stanza', type: kind === 'chat' ? 'chat' : 'groupchat' }, children: [
                { name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'older-day-row' } },
              ] },
            ] },
          ] },
        ]))
        return createMockElement('iq', { type: 'result' }, [
          { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: String(complete) } },
        ])
      })
      const done = vi.fn()
      const result = query().then(value => { done(); return value })
      await writeStarted
      expect(store.saveDateLookupPage).toHaveBeenCalledWith(kind === 'chat' ? peer : roomJid,
        [expect.objectContaining({ id: 'date-row' })], false)
      expect(done).not.toHaveBeenCalled()
      expect(emitSDKSpy.mock.calls.map(call => call[0])).not.toContain(`${kind}:retraction-pending`)
      expectNoHistoryChange()
      finishWrite(true)
      expect(await result).toMatchObject({ complete, messages: [expect.objectContaining({ id: 'date-row' })] })
      expect(emitSDKSpy).toHaveBeenCalledWith(`${kind}:retraction-pending`, expect.objectContaining({ targetId: 'older-day-row' }))
      expectNoHistoryChange()
    })

    it('reports a rejected archive request only to its caller', async () => {
      await connectClient()
      mockXmppClientInstance.iqCaller.request = vi.fn().mockRejectedValue(new Error('Archive unavailable'))
      await expect(query()).rejects.toThrow('Archive unavailable')
      expectNoHistoryChange()
    })
  })

  describe('queryMAM', () => {
    it('should send correct MAM query IQ with data form filter', async () => {
      await connectClient()

      // Mock IQ response with empty result
      const mamResponse = createMockElement('iq', { type: 'result', id: 'mam_test' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'count', text: '0' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      // Execute query
      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Verify IQ was sent with correct structure
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalledTimes(1)
      const iqCall = vi.mocked(mockXmppClientInstance.iqCaller.request).mock.calls[0][0]

      // Verify IQ structure
      expect(iqCall.attrs.type).toBe('set')

      // Verify result
      expect(result.messages).toEqual([])
      expect(result.complete).toBe(true)
    })

    it('should collect forwarded messages from stanza events', async () => {
      const queryId = 'mam_query_123'

      // Mock IQ response
      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'first', attrs: { index: '0' }, text: 'id1' },
                { name: 'last', text: 'id2' },
                { name: 'count', text: '2' },
              ],
            },
          ],
        },
      ])

      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') {
          stanzaListener = listener as (stanza: any) => void
        }
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on

      await connectClient()

      // Mock request to emit messages before resolving
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        // Extract queryid from the IQ
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const actualQueryId = queryChild?.attrs?.queryid || queryId

        // Emit MAM message stanzas
        if (stanzaListener) {
          // First message
          const msg1 = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: actualQueryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'msg-1' },
                      children: [
                        { name: 'body', text: 'Hello from the past!' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'stanza-id-1', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msg1)

          // Second message
          const msg2 = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: actualQueryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'me@example.com/resource', to: 'alice@example.com', type: 'chat', id: 'msg-2' },
                      children: [
                        { name: 'body', text: 'Hi Alice!' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'stanza-id-2', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msg2)
        }

        return mamResponse
      })

      // Set own JID for outgoing detection
      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      // Execute query
      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Verify messages were collected
      expect(result.messages.length).toBe(2)
      expect(result.complete).toBe(true)

      // Verify first message (incoming)
      expect(result.messages[0].body).toBe('Hello from the past!')
      // from stores the bare JID (without resource) for consistency
      expect(result.messages[0].from).toBe('alice@example.com')
      expect(result.messages[0].isOutgoing).toBe(false)
      expect(result.messages[0].isDelayed).toBe(true)
      expect(result.messages[0].stanzaId).toBe('stanza-id-1')

      // Verify second message (outgoing)
      expect(result.messages[1].body).toBe('Hi Alice!')
      expect(result.messages[1].isOutgoing).toBe(true)
    })

    it('ignores a result that names the query id but comes from another sender (XEP-0313 archive check)', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const result = (from: string | undefined, queryid: string, id: string, body: string) =>
        createMockElement('message', from ? { from } : {}, [{
          name: 'result',
          attrs: { xmlns: 'urn:xmpp:mam:2', queryid, id },
          children: [{
            name: 'forwarded',
            attrs: { xmlns: 'urn:xmpp:forward:0' },
            children: [
              { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' } },
              {
                name: 'message',
                attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id },
                children: [{ name: 'body', text: body }],
              },
            ],
          }],
        }])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryid = iq.children?.find((c: any) => c.name === 'query')?.attrs?.queryid
        stanzaListener!(result('mallory@evil.example/phone', queryid, 'forged-1', 'forged by a contact'))
        stanzaListener!(result('me@example.com/other-device', queryid, 'forged-2', 'forged from a resource'))
        stanzaListener!(result('me@example.com', queryid, 'real-1', 'from the account archive'))
        stanzaListener!(result(undefined, queryid, 'real-2', 'from the own server'))
        return createMockElement('iq', { type: 'result' }, [{
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [{ name: 'set', attrs: { xmlns: 'http://jabber.org/protocol/rsm' }, children: [{ name: 'count', text: '2' }] }],
        }])
      })
      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const { messages } = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })
      expect(messages.map(m => m.body).sort()).toEqual(['from the account archive', 'from the own server'])
    })

    it('accepts account results stamped with the lowercase address when the login was typed with capitals', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient('Me@Example.com')

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryid = iq.children?.find((c: any) => c.name === 'query')?.attrs?.queryid
        stanzaListener!(createMockElement('message', { from: 'me@example.com' }, [{
          name: 'result',
          attrs: { xmlns: 'urn:xmpp:mam:2', queryid, id: 'a-1' },
          children: [{
            name: 'forwarded',
            attrs: { xmlns: 'urn:xmpp:forward:0' },
            children: [
              { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' } },
              { name: 'message', attrs: { from: 'alice@example.com/r', to: 'me@example.com', type: 'chat', id: 'a-1' }, children: [{ name: 'body', text: 'kept' }] },
            ],
          }],
        }]))
        return createMockElement('iq', { type: 'result' }, [{
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [{ name: 'set', attrs: { xmlns: 'http://jabber.org/protocol/rsm' }, children: [{ name: 'count', text: '1' }] }],
        }])
      })
      const { messages } = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })
      expect(messages.map(m => m.body)).toEqual(['kept'])
    })

    it('should select the stanza-id stamped by the own archive when several are present (XEP-0359 by-aware)', async () => {
      // A MAM entry in the user's 1:1 archive can carry multiple
      // <stanza-id by="..."/>. Only the one stamped by the queried archive
      // (the user's own bare JID) is a valid RSM cursor — parseArchiveMessage
      // must keep that one, not a foreign id that came in on the original stanza.
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') {
          stanzaListener = listener as (stanza: any) => void
        }
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on

      await connectClient()
      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const actualQueryId = queryChild?.attrs?.queryid || 'mam_query_byaware'

        if (stanzaListener) {
          const msg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: actualQueryId, id: 'archive-page-id' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' } },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'msg-byaware' },
                      children: [
                        { name: 'body', text: 'Multi-archive entry' },
                        // Foreign first (e.g. carried over from the sender's server), own second.
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'foreign-id', by: 'alice-server.example.org' } },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'own-archive-id', by: 'me@example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msg)
        }

        return createMockElement('iq', { type: 'result' }, [
          { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
        ])
      })

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result.messages.length).toBe(1)
      expect(result.messages[0].body).toBe('Multi-archive entry')
      expect(result.messages[0].stanzaId).toBe('own-archive-id')
    })

    it('should set MAM loading state during query', async () => {
      await connectClient()
      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Verify loading state was set
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-loading', { conversationId: 'alice@example.com', isLoading: true, requestId: expect.any(String) })
      // Verify loading state was cleared
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-loading', { conversationId: 'alice@example.com', isLoading: false, requestId: expect.any(String) })
    })

    it('should merge messages into store on success', async () => {
      await connectClient()
      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'count', text: '0' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Verify chat:mam-messages was emitted with direction='backward' (no start filter)
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', expect.objectContaining({
        conversationId: 'alice@example.com',
        messages: expect.any(Array),
        page: expect.any(Object),
        complete: true,
        direction: 'backward',
        isFetchLatest: true,
        initialBefore: '',
      }))
    })

    it('should set error state on query failure', async () => {
      await connectClient()
      mockXmppClientInstance.iqCaller.request = vi.fn().mockRejectedValue(new Error('Network error'))

      await expect(xmppClient.messages.queryMAM({ with: 'alice@example.com' })).rejects.toThrow('Network error')

      // Verify error state was set
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-error', { conversationId: 'alice@example.com', error: 'Network error', requestId: expect.any(String) })
      // Verify loading was cleared
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-loading', { conversationId: 'alice@example.com', isLoading: false, requestId: expect.any(String) })
    })

    it('should parse complete=false correctly', async () => {
      await connectClient()
      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result.complete).toBe(false)
    })

    it('should handle messages with reply info', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          const msgWithReply = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'reply-msg' },
                      children: [
                        { name: 'body', text: 'This is a reply' },
                        { name: 'reply', attrs: { xmlns: 'urn:xmpp:reply:0', to: 'me@example.com', id: 'original-msg-id' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msgWithReply)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result.messages.length).toBe(1)
      expect(result.messages[0].replyTo).toEqual({
        id: 'original-msg-id',
        to: 'me@example.com',
      })
    })

    it('should handle messages with attachments (OOB)', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          const msgWithOob = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'file-msg' },
                      children: [
                        { name: 'body', text: 'https://upload.example.com/file.jpg' },
                        {
                          name: 'x',
                          attrs: { xmlns: 'jabber:x:oob' },
                          children: [
                            { name: 'url', text: 'https://upload.example.com/file.jpg' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msgWithOob)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result.messages.length).toBe(1)
      expect(result.messages[0].attachment).toBeDefined()
      expect(result.messages[0].attachment?.url).toBe('https://upload.example.com/file.jpg')
    })

    it('should handle file-only messages with OOB but no body text', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Message with ONLY OOB attachment, no body text
          const fileOnlyMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'file-only-msg' },
                      children: [
                        // NO body element - file-only transfer
                        {
                          name: 'x',
                          attrs: { xmlns: 'jabber:x:oob' },
                          children: [
                            { name: 'url', text: 'https://upload.example.com/image.png' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(fileOnlyMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should still parse the message even without body text
      expect(result.messages.length).toBe(1)
      expect(result.messages[0].id).toBe('file-only-msg')
      expect(result.messages[0].body).toBe('') // Empty body
      expect(result.messages[0].attachment).toBeDefined()
      expect(result.messages[0].attachment?.url).toBe('https://upload.example.com/image.png')
    })

    it('should apply link previews from fastening messages', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // First: the original message with a URL
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'msg-with-url' },
                      children: [
                        { name: 'body', text: 'Check out https://example.com/article' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Second: the fastening message with link preview
          const fasteningMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:01Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'fastening-msg' },
                      children: [
                        {
                          name: 'apply-to',
                          attrs: { xmlns: 'urn:xmpp:fasten:0', id: 'msg-with-url' },
                          children: [
                            {
                              name: 'external',
                              attrs: { xmlns: 'urn:xmpp:fasten:0', name: 'ogp' },
                              children: [
                                { name: 'meta', attrs: { xmlns: 'http://ogp.me/ns#', property: 'og:title', content: 'Example Article' } },
                                { name: 'meta', attrs: { xmlns: 'http://ogp.me/ns#', property: 'og:description', content: 'This is an example article' } },
                                { name: 'meta', attrs: { xmlns: 'http://ogp.me/ns#', property: 'og:url', content: 'https://example.com/article' } },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(fasteningMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should have only 1 message (fastening is applied, not a separate message)
      expect(result.messages.length).toBe(1)
      expect(result.messages[0].id).toBe('msg-with-url')
      expect(result.messages[0].linkPreview).toBeDefined()
      expect(result.messages[0].linkPreview?.title).toBe('Example Article')
      expect(result.messages[0].linkPreview?.description).toBe('This is an example article')
      expect(result.messages[0].linkPreview?.url).toBe('https://example.com/article')
    })

    it('should use RSM with before="" for latest messages by default', async () => {
      await connectClient()
      let capturedIq: any = null

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Verify RSM element was included
      expect(capturedIq).toBeDefined()
      const queryEl = capturedIq.children?.find((c: any) => c.name === 'query')
      expect(queryEl).toBeDefined()

      const setEl = queryEl?.children?.find((c: any) => c.name === 'set')
      expect(setEl).toBeDefined()
      expect(setEl.attrs.xmlns).toBe('http://jabber.org/protocol/rsm')

      // Verify max and before are present
      const maxEl = setEl?.children?.find((c: any) => c.name === 'max')
      expect(maxEl).toBeDefined()

      const beforeEl = setEl?.children?.find((c: any) => c.name === 'before')
      expect(beforeEl).toBeDefined()
    })

    it('should respect custom max parameter', async () => {
      await connectClient()
      let capturedIq: any = null

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      await xmppClient.messages.queryMAM({ with: 'alice@example.com', max: 25 })

      const queryEl = capturedIq.children?.find((c: any) => c.name === 'query')
      const setEl = queryEl?.children?.find((c: any) => c.name === 'set')
      const maxEl = setEl?.children?.find((c: any) => c.name === 'max')

      // The max element should have a child with text '25'
      expect(maxEl?.children?.[0]).toBe('25')
    })

    it('should include specific before ID for pagination', async () => {
      await connectClient()
      let capturedIq: any = null

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      // Pass a specific stanza-id to get messages before that ID
      await xmppClient.messages.queryMAM({ with: 'alice@example.com', before: 'stanza-id-12345' })

      const queryEl = capturedIq.children?.find((c: any) => c.name === 'query')
      const setEl = queryEl?.children?.find((c: any) => c.name === 'set')
      const beforeEl = setEl?.children?.find((c: any) => c.name === 'before')

      // The before element should have the stanza-id as its child
      expect(beforeEl).toBeDefined()
      expect(beforeEl?.children?.[0]).toBe('stanza-id-12345')
    })

    it('should have empty before element to get latest messages', async () => {
      await connectClient()
      let capturedIq: any = null

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      // Default before='' should create empty <before/> for latest messages
      await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      const queryEl = capturedIq.children?.find((c: any) => c.name === 'query')
      const setEl = queryEl?.children?.find((c: any) => c.name === 'set')
      const beforeEl = setEl?.children?.find((c: any) => c.name === 'before')

      // The before element should exist but have no children (empty)
      expect(beforeEl).toBeDefined()
      expect(beforeEl?.children?.length || 0).toBe(0)
    })

    it('backward pagination: a page with only a reaction (no displayable message) fetches the next older page', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const capturedIqs: any[] = []
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIqs.push(iq)
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (callCount === 1) {
          // Page 1: only a reaction (fastening-style modification) — no
          // displayable message — and the archive says there is more.
          if (stanzaListener) {
            const reactionMsg = createMockElement('message', { from: 'me@example.com' }, [
              {
                name: 'result',
                attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
                children: [
                  {
                    name: 'forwarded',
                    attrs: { xmlns: 'urn:xmpp:forward:0' },
                    children: [
                      { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' } },
                      {
                        name: 'message',
                        attrs: { from: 'bob@example.com/resource', type: 'chat', id: 'reaction-stanza' },
                        children: [
                          {
                            name: 'reactions',
                            attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'msg-not-in-this-page' },
                            children: [{ name: 'reaction', text: '👍' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ])
            stanzaListener(reactionMsg)
          }
          return createMockElement('iq', { type: 'result' }, [
            {
              name: 'fin',
              attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
              children: [
                {
                  name: 'set',
                  attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                  children: [{ name: 'first', text: 'p1' }],
                },
              ],
            },
          ])
        }

        // Page 2: a real displayable message; archive complete.
        if (stanzaListener) {
          const realMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T09:00:00Z' } },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'real-msg' },
                      children: [{ name: 'body', text: 'Hello from the older page' }],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(realMsg)
        }
        return createMockElement('iq', { type: 'result' }, [
          { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
        ])
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(callCount).toBe(2)
      const secondQueryEl = capturedIqs[1].children?.find((c: any) => c.name === 'query')
      const secondSetEl = secondQueryEl?.children?.find((c: any) => c.name === 'set')
      const secondBeforeEl = secondSetEl?.children?.find((c: any) => c.name === 'before')
      expect(secondBeforeEl?.children?.[0]).toBe('p1')

      expect(result.messages.length).toBe(1)
      expect(result.messages[0].id).toBe('real-msg')
    })

    it('should skip messages without body', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Message without body (e.g., chat state notification)
          const msgNoBody = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'chat-state-msg' },
                      children: [
                        { name: 'composing', attrs: { xmlns: 'http://jabber.org/protocol/chatstates' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msgNoBody)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Message without body should be skipped
      expect(result.messages.length).toBe(0)
    })

    it('should handle message retractions (XEP-0424) from MAM', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'msg-to-retract' },
                      children: [
                        { name: 'body', text: 'I will retract this message' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'stanza-id-1', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Retraction stanza (from the same sender, targeting the original message)
          const retractionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'retraction-stanza' },
                      children: [
                        { name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'msg-to-retract' } },
                        { name: 'fallback', attrs: { xmlns: 'urn:xmpp:fallback:0', for: 'urn:xmpp:message-retract:1' } },
                        { name: 'body', text: 'This person attempted to retract a previous message, but it\'s unsupported by your client.' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(retractionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message, not the retraction stanza
      expect(result.messages.length).toBe(1)

      // The original message should be marked as retracted with timestamp
      expect(result.messages[0].id).toBe('msg-to-retract')
      expect(result.messages[0].isRetracted).toBe(true)
      expect(result.messages[0].retractedAt).toBeInstanceOf(Date)
    })

    it('should handle retraction targeting stanzaId', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message with stanza-id
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'client-msg-id' },
                      children: [
                        { name: 'body', text: 'Message with stanza-id' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'server-stanza-id', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Retraction targeting the stanza-id (not the client message id)
          const retractionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'retraction-id' },
                      children: [
                        { name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'server-stanza-id' } },
                        { name: 'body', text: 'Retraction fallback' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(retractionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message
      expect(result.messages.length).toBe(1)

      // The original message should be marked as retracted (matched by stanzaId)
      expect(result.messages[0].stanzaId).toBe('server-stanza-id')
      expect(result.messages[0].isRetracted).toBe(true)
    })

    it('should handle message corrections (XEP-0308) from MAM', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'msg-to-correct' },
                      children: [
                        { name: 'body', text: 'Original message with typo' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'stanza-id-1', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Correction stanza (from the same sender, targeting the original message)
          const correctionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'correction-stanza' },
                      children: [
                        { name: 'body', text: 'Corrected message without typo' },
                        { name: 'replace', attrs: { xmlns: 'urn:xmpp:message-correct:0', id: 'msg-to-correct' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(correctionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message, not the correction stanza
      expect(result.messages.length).toBe(1)

      // The original message should be updated with the corrected body
      expect(result.messages[0].id).toBe('msg-to-correct')
      expect(result.messages[0].body).toBe('Corrected message without typo')
      expect(result.messages[0].isEdited).toBe(true)
    })

    it('should handle correction with XEP-0428 fallback text', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'msg-to-correct' },
                      children: [
                        { name: 'body', text: 'Original message' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Correction with XEP-0428 fallback text
          const correctionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'correction-stanza' },
                      children: [
                        // Body with fallback prefix that should be stripped
                        { name: 'body', text: '[Corrected] Actual corrected text' },
                        { name: 'replace', attrs: { xmlns: 'urn:xmpp:message-correct:0', id: 'msg-to-correct' } },
                        {
                          name: 'fallback',
                          attrs: { xmlns: 'urn:xmpp:fallback:0', for: 'urn:xmpp:message-correct:0' },
                          children: [
                            // Note: xmlns is required for mock to work (xmpp.js inherits namespace automatically)
                            { name: 'body', attrs: { xmlns: 'urn:xmpp:fallback:0', start: '0', end: '12' } }, // '[Corrected] ' is 12 chars
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(correctionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message
      expect(result.messages.length).toBe(1)

      // The message should have the corrected body with fallback stripped
      expect(result.messages[0].body).toBe('Actual corrected text')
      expect(result.messages[0].isEdited).toBe(true)
    })

    it('should handle correction targeting stanzaId', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message with stanza-id
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'client-msg-id' },
                      children: [
                        { name: 'body', text: 'Original text' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'server-stanza-id', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Correction targeting the stanza-id (not the client message id)
          const correctionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'correction-id' },
                      children: [
                        { name: 'body', text: 'Corrected text' },
                        { name: 'replace', attrs: { xmlns: 'urn:xmpp:message-correct:0', id: 'server-stanza-id' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(correctionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message
      expect(result.messages.length).toBe(1)

      // The original message should be updated (matched by stanzaId)
      expect(result.messages[0].stanzaId).toBe('server-stanza-id')
      expect(result.messages[0].body).toBe('Corrected text')
      expect(result.messages[0].isEdited).toBe(true)
    })

    it('should reject correction from different sender (security check)', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message from alice
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'alice-msg' },
                      children: [
                        { name: 'body', text: 'Alice original message' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Malicious correction from eve trying to modify alice's message
          const maliciousCorrectionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'eve@example.com', type: 'chat', id: 'evil-correction' },
                      children: [
                        { name: 'body', text: 'Eve trying to modify alice message' },
                        { name: 'replace', attrs: { xmlns: 'urn:xmpp:message-correct:0', id: 'alice-msg' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(maliciousCorrectionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message (malicious correction discarded)
      expect(result.messages.length).toBe(1)

      // The message should NOT be modified
      expect(result.messages[0].body).toBe('Alice original message')
      expect(result.messages[0].isEdited).toBeUndefined()
    })

    it('should handle message reactions (XEP-0444) from MAM', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'msg-to-react' },
                      children: [
                        { name: 'body', text: 'This is a great message!' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'stanza-id-1', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Reaction stanza from bob
          const reactionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com/resource', to: 'me@example.com', type: 'chat', id: 'reaction-stanza' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'msg-to-react' },
                          children: [
                            { name: 'reaction', text: '👍' },
                            { name: 'reaction', text: '❤️' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(reactionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message, not the reaction stanza
      expect(result.messages.length).toBe(1)

      // The original message should have reactions applied
      expect(result.messages[0].id).toBe('msg-to-react')
      expect(result.messages[0].reactions).toBeDefined()
      expect(result.messages[0].reactions!['👍']).toEqual(['bob@example.com'])
      expect(result.messages[0].reactions!['❤️']).toEqual(['bob@example.com'])
    })

    it('should handle reaction targeting stanzaId', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message with stanza-id
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'client-msg-id' },
                      children: [
                        { name: 'body', text: 'Message with stanza-id' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'server-stanza-id', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Reaction targeting the stanza-id (not the client message id)
          const reactionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com', type: 'chat', id: 'reaction-id' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'server-stanza-id' },
                          children: [
                            { name: 'reaction', text: '🎉' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(reactionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message
      expect(result.messages.length).toBe(1)

      // The original message should have reactions (matched by stanzaId)
      expect(result.messages[0].stanzaId).toBe('server-stanza-id')
      expect(result.messages[0].reactions).toBeDefined()
      expect(result.messages[0].reactions!['🎉']).toEqual(['bob@example.com'])
    })

    it('should handle multiple reactions from different users', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'popular-msg' },
                      children: [
                        { name: 'body', text: 'A popular message!' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // Reaction from bob
          const bobReaction = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:01:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com', type: 'chat', id: 'bob-reaction' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'popular-msg' },
                          children: [
                            { name: 'reaction', text: '👍' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(bobReaction)

          // Reaction from charlie (same emoji)
          const charlieReaction = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-3' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:02:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'charlie@example.com', type: 'chat', id: 'charlie-reaction' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'popular-msg' },
                          children: [
                            { name: 'reaction', text: '👍' },
                            { name: 'reaction', text: '❤️' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(charlieReaction)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // Should only have the original message
      expect(result.messages.length).toBe(1)

      // Both bob and charlie reacted with 👍
      expect(result.messages[0].reactions!['👍']).toContain('bob@example.com')
      expect(result.messages[0].reactions!['👍']).toContain('charlie@example.com')
      expect(result.messages[0].reactions!['👍'].length).toBe(2)

      // Only charlie reacted with ❤️
      expect(result.messages[0].reactions!['❤️']).toEqual(['charlie@example.com'])
    })

    it('should replace user reactions when they send new ones', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'msg-1' },
                      children: [
                        { name: 'body', text: 'A message' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // First reaction from bob: 👍
          const bobReaction1 = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:01:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com', type: 'chat', id: 'bob-reaction-1' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'msg-1' },
                          children: [
                            { name: 'reaction', text: '👍' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(bobReaction1)

          // Second reaction from bob: changes to ❤️ (replaces 👍)
          const bobReaction2 = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-3' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:02:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com', type: 'chat', id: 'bob-reaction-2' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'msg-1' },
                          children: [
                            { name: 'reaction', text: '❤️' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(bobReaction2)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result.messages.length).toBe(1)

      // Bob's 👍 should be replaced by ❤️
      expect(result.messages[0].reactions!['👍']).toBeUndefined()
      expect(result.messages[0].reactions!['❤️']).toEqual(['bob@example.com'])
    })

    it('should handle empty reactions (remove all reactions)', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Original message
          const originalMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'msg-1' },
                      children: [
                        { name: 'body', text: 'A message' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(originalMsg)

          // First: bob adds a reaction
          const bobReaction = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:01:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com', type: 'chat', id: 'bob-reaction-1' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'msg-1' },
                          children: [
                            { name: 'reaction', text: '👍' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(bobReaction)

          // Second: bob removes all reactions (empty reactions element)
          const bobRemove = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-3' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:02:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com', type: 'chat', id: 'bob-remove' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'msg-1' },
                          children: [], // Empty - removes all reactions
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(bobRemove)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result.messages.length).toBe(1)

      // Reactions should be undefined (cleaned up empty object)
      expect(result.messages[0].reactions).toBeUndefined()
    })

    it('should emit unresolved reactions as events for messages already in store', async () => {
      // Scenario: catch-up query returns a reaction targeting a message from a prior query/cache.
      // The reaction's target is NOT in the current MAM page, so it should be emitted as a
      // chat:reactions event for the store to apply to the cached message.
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Only a reaction stanza — no original message in this page
          // (the target message 'old-msg-1' is already in the store from a prior query)
          const reactionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-reaction' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T12:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com/resource', to: 'me@example.com', type: 'chat', id: 'reaction-stanza' },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'old-msg-1' },
                          children: [
                            { name: 'reaction', text: '🎉' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(reactionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // No displayable messages in this batch
      expect(result.messages.length).toBe(0)

      // The unresolved reaction should have been emitted as a chat:reactions event
      const reactionEvents = emitSDKSpy.mock.calls.filter(
        ([event]: [string, ...unknown[]]) => event === 'chat:reactions'
      )
      expect(reactionEvents.length).toBe(1)
      expect(reactionEvents[0][1]).toEqual({
        isLive: false,
        conversationId: 'alice@example.com',
        messageId: 'old-msg-1',
        reactorJid: 'bob@example.com',
        unauthenticated: true,
        emojis: ['🎉'],
        timestamp: new Date('2024-01-15T12:00:00Z'),
      })
    })

    it('should emit unresolved corrections as events for messages already in store', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Only a correction stanza — target message not in this page
          const correctionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-correction' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T12:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'correction-stanza' },
                      children: [
                        { name: 'body', text: 'Corrected text' },
                        {
                          name: 'replace',
                          attrs: { xmlns: 'urn:xmpp:message-correct:0', id: 'old-msg-2' },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(correctionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result.messages.length).toBe(0)

      // The unresolved correction should have been emitted as a chat:message-updated event
      const updateEvents = emitSDKSpy.mock.calls.filter(
        ([event]: [string, ...unknown[]]) => event === 'chat:message-updated'
      )
      expect(updateEvents.length).toBe(1)
      expect(updateEvents[0][1]).toMatchObject({
        conversationId: 'alice@example.com',
        messageId: 'old-msg-2',
        updates: {
          body: 'Corrected text',
          isEdited: true,
        },
      })
    })

    it('should pass the unresolved correction author to the store boundary', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Correction stanza targeting a message already in the store
          const correctionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-correction' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T12:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'correction-stanza' },
                      children: [
                        { name: 'body', text: 'Edited message without link' },
                        {
                          name: 'replace',
                          attrs: { xmlns: 'urn:xmpp:message-correct:0', id: 'old-msg-with-body' },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(correctionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      // The store/cache boundary resolves the authorized target and its original body.
      const updateEvents = emitSDKSpy.mock.calls.filter(
        ([event]: [string, ...unknown[]]) => event === 'chat:message-updated'
      )
      expect(updateEvents.length).toBe(1)
      expect(updateEvents[0][1]).toMatchObject({
        conversationId: 'alice@example.com',
        messageId: 'old-msg-with-body',
        correctionActor: { actorJid: 'alice@example.com' },
        updates: {
          body: 'Edited message without link',
          isEdited: true,
        },
      })
    })

    it('should emit unresolved retractions as events for messages already in store', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Only a retraction stanza — target message not in this page
          const retractionMsg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-retraction' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T12:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat', id: 'retraction-stanza' },
                      children: [
                        {
                          name: 'retract',
                          attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'old-msg-3' },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(retractionMsg)
        }

        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result.messages.length).toBe(0)

      const pendingEvents = emitSDKSpy.mock.calls.filter(
        ([event]: [string, ...unknown[]]) => event === 'chat:retraction-pending'
      )
      expect(pendingEvents.length).toBe(1)
      expect(pendingEvents[0][1]).toEqual({
        conversationId: 'alice@example.com',
        targetId: 'old-msg-3',
        actorJid: 'alice@example.com',
        unauthenticated: true,
      })
    })

    it('should NOT mark as complete when using start filter (forward query)', async () => {
      // Regression test: When fetching missed messages with a 'start' filter,
      // the server may return complete=true meaning "no more FUTURE messages".
      // This must NOT set isComplete=true in the store, as that would
      // incorrectly block scroll-up loading of older history.
      await connectClient()

      // Server returns complete=true for forward query (no more messages after start time)
      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'count', text: '0' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      // Query with start filter (forward direction, like fetching missed messages)
      await xmppClient.messages.queryMAM({ with: 'alice@example.com', start: '2026-01-21T19:00:00Z' })

      // Direction should be 'forward' for queries with start filter
      // The store will set isCaughtUpToLive=true but NOT isHistoryComplete
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', {
        conversationId: 'alice@example.com',
        messages: expect.any(Array),
        page: expect.any(Object),
        complete: true, // complete from server
        direction: 'forward', // direction - store will only set isCaughtUpToLive, not isHistoryComplete
        isFetchLatest: false, // forward queries are never fetch-latest candidates
        walkCarriedModifications: false // clean walk — may anchor a coverage bootstrap
      })
    })

    it('should mark as complete when using backward query (no start filter)', async () => {
      // Verify that backward queries (without start filter) DO mark as complete
      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'count', text: '0' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      // Query WITHOUT start filter (backward direction)
      await xmppClient.messages.queryMAM({ with: 'alice@example.com', before: '' })

      // Direction should be 'backward' for queries without start filter
      // The store will set isHistoryComplete=true
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', expect.objectContaining({
        conversationId: 'alice@example.com',
        messages: expect.any(Array),
        page: expect.any(Object),
        complete: true, // complete from server
        direction: 'backward', // direction - store will set isHistoryComplete
        isFetchLatest: true, // before:'' fetch-latest candidate
        initialBefore: '',
      }))
    })

    it('should build a forward RSM <after> element and treat it as forward pagination (XEP-0490 pointer-seed catch-up)', async () => {
      await connectClient()
      let capturedIq: any = null

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      // No `start` filter — only an `after` cursor, seeded from the MDS stanza-id.
      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com', after: 'mds-stanza-id', maxAutoPages: 5 })

      const queryEl = capturedIq.children?.find((c: any) => c.name === 'query')
      const setEl = queryEl?.children?.find((c: any) => c.name === 'set')
      const afterEl = setEl?.children?.find((c: any) => c.name === 'after')

      expect(afterEl).toBeDefined()
      expect(afterEl?.children?.[0]).toBe('mds-stanza-id')
      // No <before/> should be emitted for an after-anchored forward query.
      expect(setEl?.children?.find((c: any) => c.name === 'before')).toBeUndefined()

      expect(result.complete).toBe(true)
      // Forward direction (parity with `start`-anchored catch-up).
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-messages', expect.objectContaining({
        direction: 'forward',
      }))
    })

    it('degrades to a fetch-latest when the after-anchor is purged (item-not-found)', async () => {
      await connectClient()

      // First page (after-anchored) rejects with item-not-found; the retry
      // (before:'') must succeed and return its results instead of throwing.
      const latestResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      let callCount = 0
      const capturedIqs: any[] = []
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIqs.push(iq)
        callCount++
        if (callCount === 1) {
          return Promise.reject({ condition: 'item-not-found' })
        }
        return latestResponse
      })

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com', after: 'purged-stanza-id', maxAutoPages: 5 })

      // Degraded successfully instead of throwing.
      expect(result.complete).toBe(true)
      expect(callCount).toBe(2)

      // The retry must be a plain fetch-latest (before:''), not another `after`.
      const retryQueryEl = capturedIqs[1].children?.find((c: any) => c.name === 'query')
      const retrySetEl = retryQueryEl?.children?.find((c: any) => c.name === 'set')
      const retryBeforeEl = retrySetEl?.children?.find((c: any) => c.name === 'before')
      expect(retryBeforeEl).toBeDefined()
      expect(retrySetEl?.children?.find((c: any) => c.name === 'after')).toBeUndefined()

      // The degraded result must carry the flag so the catch-up orchestrator
      // can recognize it's already a fetch-latest page and skip a second one.
      expect(result.degradedToFetchLatest).toBe(true)
    })

    it('emits chat:mam-anchor-purged on the item-not-found degrade so the persisted gap anchor is stripped', async () => {
      await connectClient()

      const latestResponse = createMockElement('iq', { type: 'result' }, [
        { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
      ])
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async () => {
        callCount++
        if (callCount === 1) {
          return Promise.reject({ condition: 'item-not-found' })
        }
        return latestResponse
      })

      await xmppClient.messages.queryMAM({ with: 'alice@example.com', after: 'purged-stanza-id', maxAutoPages: 5 })

      // Without this, the persisted gap keeps the purged startId: every
      // session re-degrades and "Load missing messages" can never heal.
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-anchor-purged', {
        conversationId: 'alice@example.com',
        after: 'purged-stanza-id',
      })
    })

    it('does not retry item-not-found when it occurs on a later page (not after-anchored first page)', async () => {
      await connectClient()

      // A `before`-anchored (backward) query hitting item-not-found should
      // propagate the error as before — the fallback is scoped to the FIRST
      // page of an `after`-anchored query only.
      mockXmppClientInstance.iqCaller.request = vi.fn().mockRejectedValue({ condition: 'item-not-found' })

      await expect(xmppClient.messages.queryMAM({ with: 'alice@example.com', before: 'stale-cursor' })).rejects.toBeTruthy()
    })

    it('signal-only walk jumps to the persisted coverage floor once a page contains its topId (Codex r3 #4)', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      // A previous session's walk proved [old-deep .. known-top] signal-only.
      vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'old-deep', topId: 'known-top' })

      const capturedIqs: any[] = []
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIqs.push(iq)
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (callCount === 1) {
          // Page 1 (before:''): signal-only, CONTAINS the record's top entry.
          if (stanzaListener) {
            stanzaListener(createMockElement('message', { from: 'me@example.com' }, [
              {
                name: 'result',
                attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'known-top' },
                children: [
                  {
                    name: 'forwarded',
                    attrs: { xmlns: 'urn:xmpp:forward:0' },
                    children: [
                      { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' } },
                      {
                        name: 'message',
                        attrs: { from: 'alice@example.com', type: 'chat', id: 'reaction-stanza' },
                        children: [
                          {
                            name: 'reactions',
                            attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'older-real-msg' },
                            children: [{ name: 'reaction', text: '👍' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ]))
          }
          return createMockElement('iq', { type: 'result' }, [
            {
              name: 'fin',
              attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
              children: [
                {
                  name: 'set',
                  attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                  children: [{ name: 'first', text: 'p1-first' }, { name: 'last', text: 'known-top' }],
                },
              ],
            },
          ])
        }

        // Page 2: one real displayable message; archive complete.
        if (stanzaListener) {
          stanzaListener(createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'below-floor-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-10T09:00:00Z' } },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'older-real-msg' },
                      children: [{ name: 'body', text: 'Below the floor' }],
                    },
                  ],
                },
              ],
            },
          ]))
        }
        return createMockElement('iq', { type: 'result' }, [
          { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
        ])
      })

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com', before: '' })

      // Page 2's cursor must be the coverage BOTTOM (jump), not page 1's page.first:
      // everything between topId and bottomId is already proven signal-only.
      expect(callCount).toBe(2)
      const secondQueryEl = capturedIqs[1].children?.find((c: any) => c.name === 'query')
      const secondSetEl = secondQueryEl?.children?.find((c: any) => c.name === 'set')
      const secondBeforeEl = secondSetEl?.children?.find((c: any) => c.name === 'before')
      expect(secondBeforeEl?.children?.[0]).toBe('old-deep')

      expect(result.messages).toHaveLength(1)
      expect(result.messages[0].id).toBe('older-real-msg')
    })

    it('signal-only give-up emits the walk extent so the store records coverage (Codex r3 #4)', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'
        // Every page: one reaction (signal), zero displayable, more available.
        if (stanzaListener) {
          stanzaListener(createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: `sig-${callCount}` },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' } },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: `reaction-${callCount}` },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'some-msg' },
                          children: [{ name: 'reaction', text: '👍' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ]))
        }
        return createMockElement('iq', { type: 'result' }, [
          {
            name: 'fin',
            attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
            children: [
              {
                name: 'set',
                attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                children: [{ name: 'first', text: `p${callCount}-first` }, { name: 'last', text: `p${callCount}-last` }],
              },
            ],
          },
        ])
      })

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com', before: '' })

      expect(callCount).toBe(5) // MAM_BACKWARD_SIGNAL_RETRY_PAGES
      expect(result.messages).toHaveLength(0)
      expect(result.complete).toBe(false)

      // The single empty emit carries the walk extent: the store records
      // coverage {bottomId: p5-first, topId: p1-last} — the durable resume.
      const mamEmits = emitSDKSpy.mock.calls.filter(([event]: unknown[]) => event === 'chat:history-messages')
      expect(mamEmits).toHaveLength(1)
      expect(mamEmits[0][1]).toMatchObject({
        conversationId: 'alice@example.com',
        complete: false,
        direction: 'backward',
        isFetchLatest: true,
        initialBefore: '',
        fetchLatestTopId: 'p1-last',
        // The walked pages carried reactions: their cache effects are
        // fire-and-forget, so the store must NOT certify this walk as
        // coverage — the flag blocks record formation.
        walkCarriedModifications: true,
      })
      expect((mamEmits[0][1] as { page: { first?: string } }).page.first).toBe('p5-first')
    })

    // FLM-261 way 1 — on the captain's iPhone "Load earlier messages" stalled under a long
    // run of bodiless archive entries (chat markers, receipts). Every click walked the same
    // five signal-only pages from the same resident oldest row and gave up, so the real
    // messages below the run were never reached. A scroll-up walk now keeps paging until it
    // finds displayable messages or the archive start, and the updates it collected on the
    // way land on their targets in that same walk.
    it('scroll-up walk continues past more than five bodiless pages and lands the collected updates on their targets (FLM-261 way 1)', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      const archived = (queryId: string, archiveId: string, stamp: string, message: { attrs: Record<string, string>; children: any[] }) =>
        createMockElement('message', { from: 'me@example.com' }, [
          {
            name: 'result',
            attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: archiveId },
            children: [
              {
                name: 'forwarded',
                attrs: { xmlns: 'urn:xmpp:forward:0' },
                children: [
                  { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp } },
                  { name: 'message', ...message },
                ],
              },
            ],
          },
        ])
      const fin = (first: string, complete: boolean) => createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: String(complete) },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [{ name: 'first', text: first }, { name: 'last', text: `${first}-last` }],
            },
          ],
        },
      ])

      const BODILESS_PAGES = 7 // more than MAM_BACKWARD_SIGNAL_RETRY_PAGES
      const befores: (string | undefined)[] = []
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'
        const setEl = queryChild?.children?.find((c: any) => c.name === 'set')
        befores.push(setEl?.children?.find((c: any) => c.name === 'before')?.children?.[0])
        const page = befores.length
        if (page === 1) {
          // Newest page below the resident window: updates whose targets sit below the run.
          stanzaListener?.(archived(queryId, 'arch-correction', '2024-01-15T10:06:00Z', {
            attrs: { from: 'alice@example.com', to: 'me@example.com', type: 'chat', id: 'correction-1' },
            children: [
              { name: 'body', text: 'Corrected text' },
              { name: 'replace', attrs: { xmlns: 'urn:xmpp:message-correct:0', id: 'older-real-msg' } },
            ],
          }))
          stanzaListener?.(archived(queryId, 'arch-reaction', '2024-01-15T10:05:00Z', {
            attrs: { from: 'alice@example.com', to: 'me@example.com', type: 'chat', id: 'reaction-1' },
            children: [
              { name: 'reactions', attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'older-real-msg' }, children: [{ name: 'reaction', text: '👍' }] },
            ],
          }))
          return fin('p1-first', false)
        }
        if (page <= BODILESS_PAGES) {
          // A chat marker the server archived (store hint): nothing to display.
          stanzaListener?.(archived(queryId, `arch-marker-${page}`, '2024-01-15T10:04:00Z', {
            attrs: { from: 'alice@example.com', to: 'me@example.com', type: 'chat', id: `marker-${page}` },
            children: [{ name: 'displayed', attrs: { xmlns: 'urn:xmpp:chat-markers:0', id: 'older-real-msg' } }],
          }))
          return fin(`p${page}-first`, false)
        }
        // The first page with a displayable message: the target of both updates.
        stanzaListener?.(archived(queryId, 'arch-older-real', '2024-01-15T10:00:00Z', {
          attrs: { from: 'alice@example.com', to: 'me@example.com', type: 'chat', id: 'older-real-msg' },
          children: [{ name: 'body', text: 'Original text' }],
        }))
        return fin(`p${page}-first`, true)
      })

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com', before: 'oldest-resident' })

      // One walk: each page's cursor is the previous page's oldest entry, down to the message.
      expect(befores).toEqual(['oldest-resident', ...Array.from({ length: BODILESS_PAGES }, (_, i) => `p${i + 1}-first`)])
      expect(result.complete).toBe(true)
      expect(result.messages).toHaveLength(1)
      expect(result.messages[0]).toMatchObject({ id: 'older-real-msg', body: 'Corrected text', isEdited: true })
      expect(result.messages[0].reactions).toEqual({ '👍': ['alice@example.com'] })

      const mamEmits = emitSDKSpy.mock.calls.filter(([event]: unknown[]) => event === 'chat:history-messages')
      expect(mamEmits).toHaveLength(1)
      expect(mamEmits[0][1]).toMatchObject({
        conversationId: 'alice@example.com',
        complete: true,
        direction: 'backward',
        isFetchLatest: false,
        initialBefore: 'oldest-resident',
      })
      expect((mamEmits[0][1] as { messages: Message[] }).messages[0]).toMatchObject({ body: 'Corrected text', isEdited: true })
    })

    it('scroll-up walk stops when the archive answers with a cursor that does not advance', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'
        // A bodiless page whose RSM `first` is the very cursor that was asked for.
        stanzaListener?.(createMockElement('message', { from: 'me@example.com' }, [
          {
            name: 'result',
            attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'oldest-resident' },
            children: [
              {
                name: 'forwarded',
                attrs: { xmlns: 'urn:xmpp:forward:0' },
                children: [
                  { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:04:00Z' } },
                  {
                    name: 'message',
                    attrs: { from: 'alice@example.com', to: 'me@example.com', type: 'chat', id: `marker-${callCount}` },
                    children: [{ name: 'displayed', attrs: { xmlns: 'urn:xmpp:chat-markers:0', id: 'some-msg' } }],
                  },
                ],
              },
            ],
          },
        ]))
        return createMockElement('iq', { type: 'result' }, [
          {
            name: 'fin',
            attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
            children: [
              {
                name: 'set',
                attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                children: [{ name: 'first', text: 'oldest-resident' }, { name: 'last', text: 'oldest-resident' }],
              },
            ],
          },
        ])
      })

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com', before: 'oldest-resident' })

      expect(callCount).toBe(1)
      expect(result.messages).toHaveLength(0)
      expect(result.complete).toBe(false)
    })

    it('a floor purged AFTER the jump falls back to the pre-jump cursor and continues the walk (Codex r4 #6)', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'purged-floor', topId: 'known-top' })

      const capturedIqs: any[] = []
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIqs.push(iq)
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'
        const setEl = queryChild?.children?.find((c: any) => c.name === 'set')
        const beforeVal = setEl?.children?.find((c: any) => c.name === 'before')?.children?.[0]

        if (callCount === 1) {
          // Page 1 (before:''): signal-only, contains the record's top entry → jump next.
          if (stanzaListener) {
            stanzaListener(createMockElement('message', { from: 'me@example.com' }, [
              {
                name: 'result',
                attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'known-top' },
                children: [
                  {
                    name: 'forwarded',
                    attrs: { xmlns: 'urn:xmpp:forward:0' },
                    children: [
                      { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' } },
                      {
                        name: 'message',
                        attrs: { from: 'alice@example.com', type: 'chat', id: 'receipt-carrier' },
                        children: [{ name: 'received', attrs: { xmlns: 'urn:xmpp:receipts', id: 'x' } }],
                      },
                    ],
                  },
                ],
              },
            ]))
          }
          return createMockElement('iq', { type: 'result' }, [
            {
              name: 'fin',
              attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
              children: [
                {
                  name: 'set',
                  attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                  children: [{ name: 'first', text: 'p1-first' }, { name: 'last', text: 'known-top' }],
                },
              ],
            },
          ])
        }

        if (beforeVal === 'purged-floor') {
          // Page 2: the jumped-to floor was purged from the archive.
          return Promise.reject({ condition: 'item-not-found' })
        }

        // Page 3: recovered on the pre-jump cursor; real message, complete.
        if (stanzaListener) {
          stanzaListener(createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'real-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-10T09:00:00Z' } },
                    {
                      name: 'message',
                      attrs: { from: 'alice@example.com', type: 'chat', id: 'older-real-msg' },
                      children: [{ name: 'body', text: 'Recovered' }],
                    },
                  ],
                },
              ],
            },
          ]))
        }
        return createMockElement('iq', { type: 'result' }, [
          { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
        ])
      })

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com', before: '' })

      // Walk recovered: purge emitted, pre-jump cursor used, message found.
      expect(callCount).toBe(3)
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-coverage-purged', {
        conversationId: 'alice@example.com',
        before: 'purged-floor',
      })
      const thirdQueryEl = capturedIqs[2].children?.find((c: any) => c.name === 'query')
      const thirdSetEl = thirdQueryEl?.children?.find((c: any) => c.name === 'set')
      expect(thirdSetEl?.children?.find((c: any) => c.name === 'before')?.children?.[0]).toBe('p1-first')
      expect(result.messages).toHaveLength(1)
      expect(result.messages[0].id).toBe('older-real-msg')
    })

    it('purged before-anchor equal to the coverage bottom degrades to fetch-latest and emits coverage-purged', async () => {
      await connectClient()
      vi.mocked(mockStores.chat.getConversationCoverage!).mockReturnValue({ bottomId: 'purged-id' })

      const latestResponse = createMockElement('iq', { type: 'result' }, [
        { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
      ])
      const capturedIqs: any[] = []
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIqs.push(iq)
        callCount++
        if (callCount === 1) {
          return Promise.reject({ condition: 'item-not-found' })
        }
        return latestResponse
      })

      const result = await xmppClient.messages.queryMAM({ with: 'alice@example.com', before: 'purged-id' })

      // Degraded to a plain fetch-latest instead of throwing.
      expect(callCount).toBe(2)
      expect(result.degradedToFetchLatest).toBe(true)
      const retryQueryEl = capturedIqs[1].children?.find((c: any) => c.name === 'query')
      const retrySetEl = retryQueryEl?.children?.find((c: any) => c.name === 'set')
      const retryBeforeEl = retrySetEl?.children?.find((c: any) => c.name === 'before')
      expect(retryBeforeEl).toBeDefined()
      expect(retryBeforeEl?.children?.[0]).toBeUndefined() // before:'' — empty element

      // The stale record is dropped so later resumes don't re-anchor on it.
      expect(emitSDKSpy).toHaveBeenCalledWith('chat:history-coverage-purged', {
        conversationId: 'alice@example.com',
        before: 'purged-id',
      })
    })
  })

  describe('queryRoomMAM', () => {
    const roomJid = 'room@conference.example.com'

    it('should send correct room MAM query IQ to room JID', async () => {
      await connectClient()
      let capturedIq: any = null

      // Setup room in store
      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      await xmppClient.messages.queryRoomMAM({ roomJid })

      // Verify IQ was sent TO the room JID
      expect(capturedIq).toBeDefined()
      expect(capturedIq.attrs.to).toBe(roomJid)
      expect(capturedIq.attrs.type).toBe('set')
    })

    it('should NOT include "with" filter in room MAM query', async () => {
      await connectClient()
      let capturedIq: any = null

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      await xmppClient.messages.queryRoomMAM({ roomJid })

      // Verify query has FORM_TYPE but NO 'with' filter
      const queryEl = capturedIq.children?.find((c: any) => c.name === 'query')
      const formEl = queryEl?.children?.find((c: any) => c.name === 'x')
      const fieldEls = formEl?.children?.filter((c: any) => c.name === 'field') || []

      // Should have FORM_TYPE field
      const formTypeField = fieldEls.find((f: any) => f.attrs?.var === 'FORM_TYPE')
      expect(formTypeField).toBeDefined()

      // Should NOT have 'with' field
      const withField = fieldEls.find((f: any) => f.attrs?.var === 'with')
      expect(withField).toBeUndefined()
    })

    /**
     * Build a room MAM page from raw <message> children and run queryRoomMAM.
     * Each entry becomes one <result><forwarded> wrapper in query order.
     */
    async function runRoomMAMPage(
      entries: Array<{ archiveId: string; stamp: string; attrs: Record<string, string>; children: any[] }>
    ) {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'
        for (const entry of entries) {
          stanzaListener?.(createMockElement('message', { from: roomJid }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: entry.archiveId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: entry.stamp } },
                    { name: 'message', attrs: entry.attrs, children: entry.children },
                  ],
                },
              ],
            },
          ]))
        }
        return mamResponse
      })

      return xmppClient.messages.queryRoomMAM({ roomJid })
    }

    it.each([0, 1])('keeps a bodyless v%s moderation tombstone from the room archive', async (version) => {
      const moderated = { name: 'moderated', attrs: { xmlns: `urn:xmpp:message-moderate:${version}`, by: `${roomJid}/admin` } }
      const reason = { name: 'reason', text: 'Spam' }
      const retracted = { name: 'retracted', attrs: { xmlns: `urn:xmpp:message-retract:${version}`, stamp: '2024-01-15T10:05:00Z' } }
      const result = await runRoomMAMPage([{
        archiveId: 'spam-archive', stamp: '2024-01-15T10:00:00Z',
        attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'client-spam' },
        children: [
          version === 1 ? { ...retracted, children: [moderated, reason] } : { ...moderated, children: [retracted, reason] },
          { name: 'occupant-id', attrs: { xmlns: 'urn:xmpp:occupant-id:0', id: 'author-id' } },
        ],
      }])
      expect(result.messages).toHaveLength(1)
      expect(result.messages[0]).toMatchObject({ id: 'client-spam', stanzaId: 'spam-archive', body: '', occupantId: 'author-id',
        isRetracted: true, isModerated: true, moderationReason: 'Spam', moderatedBy: 'admin' })
    })

    it.each([0, 1])('applies an archived v%s moderation broadcast to the original message', async (version) => {
      const moderated = { name: 'moderated', attrs: { xmlns: `urn:xmpp:message-moderate:${version}`, by: `${roomJid}/admin` } }
      const reason = { name: 'reason', text: 'Spam' }
      const result = await runRoomMAMPage([{
        archiveId: 'spam-archive', stamp: '2024-01-15T10:00:00Z',
        attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'client-spam' },
        children: [{ name: 'body', text: 'spam content' }],
      }, {
        archiveId: 'moderation-archive', stamp: '2024-01-15T10:05:00Z',
        attrs: { from: roomJid, type: 'groupchat' },
        children: [version === 1
          ? { name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'spam-archive' }, children: [moderated, reason] }
          : { name: 'apply-to', attrs: { xmlns: 'urn:xmpp:fasten:0', id: 'spam-archive' }, children: [{ ...moderated, children: [
            { name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:0' } }, reason,
          ] }] }],
      }])
      expect(result.messages).toHaveLength(1)
      expect(result.messages[0]).toMatchObject({ isRetracted: true, isModerated: true, moderationReason: 'Spam' })
      expect(emitSDKSpy).toHaveBeenCalledWith('room:message-updated', expect.objectContaining({
        messageId: 'spam-archive', updates: expect.objectContaining({ moderationReason: 'Spam' }),
      }))
    })

    // The in-page resolver reads the origin-id rung, but a room retraction is applied
    // only at the archive ID the room gave its target: a row on another page may
    // carry the same origin-id, and the message with that archive ID may be on a later page.
    it.each(['Alice', 'Bob'] as const)('leaves an in-page room retraction that names the origin-id of a message by %s unapplied, for the store', async (nick) => {
      const result = await runRoomMAMPage([
        {
          archiveId: 'archive-1',
          stamp: '2024-01-15T10:00:00Z',
          attrs: { from: `${roomJid}/${nick}`, type: 'groupchat', id: 'client-1' },
          children: [
            { name: 'body', text: 'I will retract this' },
            { name: 'origin-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'ORIGIN-1' } },
          ],
        },
        {
          archiveId: 'archive-2',
          stamp: '2024-01-15T10:05:00Z',
          attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'retraction-stanza' },
          children: [
            { name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'ORIGIN-1' } },
            { name: 'fallback', attrs: { xmlns: 'urn:xmpp:fallback:0', for: 'urn:xmpp:message-retract:1' } },
          ],
        },
      ])

      expect(result.messages.length).toBe(1)
      expect(result.messages[0].isRetracted).toBeFalsy()
      expect(result.messages[0].body).toBe('I will retract this')
      expect(emitSDKSpy).toHaveBeenCalledWith('room:retraction-pending', expect.objectContaining({ roomJid, targetId: 'ORIGIN-1' }))
      expect(emitSDKSpy).not.toHaveBeenCalledWith('room:message-updated', expect.anything())
    })

    // The authorship half. The callback used to carry only a sender string, so a
    // reused nick was indistinguishable: a new occupant could retract a departed
    // occupant's same-nick message. It now carries the XEP-0421 occupant-id.
    it('refuses a retraction from a different occupant of the same nick', async () => {
      const result = await runRoomMAMPage([
        {
          archiveId: 'archive-1',
          stamp: '2024-01-15T10:00:00Z',
          attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'client-1' },
          children: [
            { name: 'body', text: 'the departed occupant said this' },
            { name: 'occupant-id', attrs: { xmlns: 'urn:xmpp:occupant-id:0', id: 'occupant-departed' } },
          ],
        },
        {
          archiveId: 'archive-2',
          stamp: '2024-01-15T10:05:00Z',
          attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'retraction-stanza' },
          children: [
            { name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'archive-1' } },
            { name: 'occupant-id', attrs: { xmlns: 'urn:xmpp:occupant-id:0', id: 'occupant-newcomer' } },
            { name: 'fallback', attrs: { xmlns: 'urn:xmpp:fallback:0', for: 'urn:xmpp:message-retract:1' } },
          ],
        },
      ])

      expect(result.messages.length).toBe(1)
      expect(result.messages[0].isRetracted).toBeFalsy()
      expect(result.messages[0].body).toBe('the departed occupant said this')
    })

    // The complement: the SAME occupant still retracts their own message.
    it('applies a retraction from the same occupant', async () => {
      const result = await runRoomMAMPage([
        {
          archiveId: 'archive-1',
          stamp: '2024-01-15T10:00:00Z',
          attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'client-1' },
          children: [
            { name: 'body', text: 'mine to delete' },
            { name: 'occupant-id', attrs: { xmlns: 'urn:xmpp:occupant-id:0', id: 'occupant-alice' } },
          ],
        },
        {
          archiveId: 'archive-2',
          stamp: '2024-01-15T10:05:00Z',
          attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'retraction-stanza' },
          children: [
            { name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'archive-1' } },
            { name: 'occupant-id', attrs: { xmlns: 'urn:xmpp:occupant-id:0', id: 'occupant-alice' } },
            { name: 'fallback', attrs: { xmlns: 'urn:xmpp:fallback:0', for: 'urn:xmpp:message-retract:1' } },
          ],
        },
      ])

      expect(result.messages.length).toBe(1)
      expect(result.messages[0].isRetracted).toBe(true)
    })

    it('keeps reactions and fastenings on a real client id over a colliding origin id', async () => {
      const result = await runRoomMAMPage([
        {
          archiveId: 'archive-origin-owner',
          stamp: '2024-01-15T10:00:00Z',
          attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'origin-owner' },
          children: [
            { name: 'body', text: 'origin-id owner' },
            { name: 'origin-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'shared-reference' } },
          ],
        },
        {
          archiveId: 'archive-client-owner',
          stamp: '2024-01-15T10:01:00Z',
          attrs: { from: `${roomJid}/Bob`, type: 'groupchat', id: 'shared-reference' },
          children: [{ name: 'body', text: 'client-id owner' }],
        },
        {
          archiveId: 'archive-reaction',
          stamp: '2024-01-15T10:02:00Z',
          attrs: { from: `${roomJid}/Carol`, type: 'groupchat', id: 'reaction-stanza' },
          children: [{
            name: 'reactions',
            attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'shared-reference' },
            children: [{ name: 'reaction', text: '👍' }],
          }],
        },
        {
          archiveId: 'archive-fastening',
          stamp: '2024-01-15T10:03:00Z',
          attrs: { from: `${roomJid}/Bob`, type: 'groupchat', id: 'fastening-stanza' },
          children: [{
            name: 'apply-to',
            attrs: { xmlns: 'urn:xmpp:fasten:0', id: 'shared-reference' },
            children: [{
              name: 'external',
              attrs: { xmlns: 'urn:xmpp:fasten:0', name: 'ogp' },
              children: [
                {
                  name: 'meta',
                  attrs: {
                    xmlns: 'http://ogp.me/ns#',
                    property: 'og:title',
                    content: 'Client target preview',
                  },
                },
                {
                  name: 'meta',
                  attrs: {
                    xmlns: 'http://ogp.me/ns#',
                    property: 'og:url',
                    content: 'https://example.com/client-target',
                  },
                },
              ],
            }],
          }],
        },
      ])

      const originOwner = result.messages.find((message) => message.id === 'origin-owner')
      const clientOwner = result.messages.find((message) => message.id === 'shared-reference')
      expect(originOwner?.reactions).toBeUndefined()
      expect(originOwner?.linkPreview).toBeUndefined()
      expect(clientOwner?.reactions?.['👍']).toEqual(['Carol'])
      expect(clientOwner?.linkPreview?.title).toBe('Client target preview')
    })

    const reactionTo = (reference: string) => ({
      archiveId: 'archive-reaction',
      stamp: '2024-01-15T10:02:00Z',
      attrs: { from: `${roomJid}/Alice`, type: 'groupchat', id: 'reaction-stanza' },
      children: [{ name: 'reactions', attrs: { xmlns: 'urn:xmpp:reactions:0', id: reference }, children: [{ name: 'reaction', text: '👍' }] }],
    })
    const carolSays = (id: string, text: string) => ({
      archiveId: 'archive-carol', stamp: '2024-01-15T10:00:00Z', attrs: { from: `${roomJid}/Carol`, type: 'groupchat', id }, children: [{ name: 'body', text }],
    })

    it('keeps a reaction on the room message its archive id names over one whose client id is that id', async () => {
      const result = await runRoomMAMPage([
        carolSays('archive-named', 'client-id owner'),
        {
          archiveId: 'archive-named',
          stamp: '2024-01-15T10:01:00Z',
          attrs: { from: `${roomJid}/Bob`, type: 'groupchat', id: 'bob-1' },
          children: [{ name: 'body', text: 'archive-id owner' }],
        },
        reactionTo('archive-named'),
      ])

      expect(result.messages.find((message) => message.stanzaId === 'archive-named')?.reactions).toEqual({ '👍': ['Alice'] })
      expect(result.messages.find((message) => message.id === 'archive-named')?.reactions).toBeUndefined()
    })

    it('routes a replayed reaction to the saved row its archive id names, not a page row whose client id is that id', async () => {
      const archived = { type: 'groupchat', roomJid, id: 'bob-1', from: `${roomJid}/Bob`, nick: 'Bob', body: 'archive-id owner',
        stanzaId: 'archive-named', timestamp: new Date('2024-01-14T10:00:00Z'), isOutgoing: false } as RoomMessage
      vi.mocked(mockStores.room.getReferenceCandidates!).mockResolvedValue([{ row: archived, tiers: ['stanzaId'] }])
      const result = await runRoomMAMPage([carolSays('archive-named', 'client-id owner'), reactionTo('archive-named')])

      expect(result.messages.find((message) => message.id === 'archive-named')?.reactions).toBeUndefined()
      expect(emitSDKSpy).toHaveBeenCalledWith('room:reactions', expect.objectContaining({
        roomJid, messageId: 'archive-named', target: archived, reactorNick: 'Alice', emojis: ['👍'],
      }))
    })

    it.each(['saved', 'resident'] as const)('applies no replayed reaction whose client id names a page row and another %s message', async (where) => {
      const other = { type: 'groupchat', roomJid, id: 'shared-id', from: `${roomJid}/Dave`, nick: 'Dave', body: 'another with that client id',
        stanzaId: 'archive-dave', timestamp: new Date('2024-01-14T10:00:00Z'), isOutgoing: false } as RoomMessage
      if (where === 'saved') vi.mocked(mockStores.room.getReferenceCandidates!).mockResolvedValue([{ row: other, tiers: ['fallback'] }])
      else vi.mocked(mockStores.room.getAllRoomMessages).mockReturnValue([{ jid: roomJid, messages: [other] }])
      const result = await runRoomMAMPage([carolSays('shared-id', 'page row with that client id'), reactionTo('shared-id')])

      expect(result.messages.map((message) => [message.body, message.reactions])).toEqual([['page row with that client id', undefined]])
      expect(emitSDKSpy).not.toHaveBeenCalledWith('room:reactions', expect.anything())
    })

    it.each(['on the page', 'saved'] as const)('retracts neither of two messages by its author, the other %s, that a replayed retraction names by client id, and leaves it to the store', async (where) => {
      const bobSays = (archiveId: string, stamp: string, text: string) => ({
        archiveId, stamp, attrs: { from: `${roomJid}/Bob`, type: 'groupchat', id: 'shared-id' }, children: [{ name: 'body', text }],
      })
      const saved = { type: 'groupchat', roomJid, id: 'shared-id', from: `${roomJid}/Bob`, nick: 'Bob', body: 'second with that client id',
        stanzaId: 'archive-2', timestamp: new Date('2024-01-14T10:00:00Z'), isOutgoing: false } as RoomMessage
      if (where === 'saved') vi.mocked(mockStores.room.getReferenceCandidates!).mockResolvedValue([{ row: saved, tiers: ['fallback'] }])
      const result = await runRoomMAMPage([
        bobSays('archive-1', '2024-01-15T10:00:00Z', 'first with that client id'),
        ...where === 'on the page' ? [bobSays('archive-2', '2024-01-15T10:01:00Z', 'second with that client id')] : [],
        {
          archiveId: 'archive-retraction',
          stamp: '2024-01-15T10:02:00Z',
          attrs: { from: `${roomJid}/Bob`, type: 'groupchat', id: 'retraction-stanza' },
          children: [{ name: 'retract', attrs: { xmlns: 'urn:xmpp:message-retract:1', id: 'shared-id' } }],
        },
      ])

      expect(result.messages.filter((message) => message.id === 'shared-id').map((message) => !!message.isRetracted)).toEqual(where === 'saved' ? [false] : [false, false])
      // Pending, the store applies it only to a message whose archive ID it names.
      expect(emitSDKSpy).toHaveBeenCalledWith('room:retraction-pending', expect.objectContaining({ roomJid, targetId: 'shared-id' }))
      expect(emitSDKSpy).not.toHaveBeenCalledWith('room:message-updated', expect.anything())
    })

    it('should collect room messages and detect outgoing by nickname', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Message from another user
          const otherUserMsg = createMockElement('message', { from: roomJid }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: 'msg-1' },
                      children: [
                        { name: 'body', text: 'Hello from other user' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(otherUserMsg)

          // Message from self (by nickname)
          const selfMsg = createMockElement('message', { from: roomJid }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:01:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: `${roomJid}/MyNick`, type: 'groupchat', id: 'msg-2' },
                      children: [
                        { name: 'body', text: 'Hello from me' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(selfMsg)
        }

        return mamResponse
      })

      const result = await xmppClient.messages.queryRoomMAM({ roomJid })

      expect(result.messages.length).toBe(2)

      // First message is from other user - not outgoing
      expect(result.messages[0].nick).toBe('OtherUser')
      expect(result.messages[0].isOutgoing).toBe(false)
      expect(result.messages[0].roomJid).toBe(roomJid)

      // Second message is from self (MyNick) - outgoing
      expect(result.messages[1].nick).toBe('MyNick')
      expect(result.messages[1].isOutgoing).toBe(true)
    })

    it('should set room MAM loading state during query', async () => {
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      await xmppClient.messages.queryRoomMAM({ roomJid })

      // Verify loading state was set and cleared
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-loading', { roomJid, isLoading: true, requestId: expect.any(String) })
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-loading', { roomJid, isLoading: false, requestId: expect.any(String) })
    })

    it('should merge room messages into store on success', async () => {
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'first', text: 'first-id' },
                { name: 'last', text: 'last-id' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      await xmppClient.messages.queryRoomMAM({ roomJid })

      // Verify room:mam-messages was emitted with direction='backward' (no start filter)
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        roomJid,
        messages: expect.any(Array),
        page: expect.objectContaining({ first: 'first-id', last: 'last-id' }),
        complete: true,
        direction: 'backward',
        isFetchLatest: true, // no before, no start = fetch-latest
        initialBefore: '',
        fetchLatestTopId: 'last-id',
      }))
    })

    it('should set error state on room MAM query failure', async () => {
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      mockXmppClientInstance.iqCaller.request = vi.fn().mockRejectedValue(new Error('Room MAM not supported'))

      await expect(xmppClient.messages.queryRoomMAM({ roomJid })).rejects.toThrow('Room MAM not supported')

      // Verify error state was set
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-error', { roomJid, error: 'Room MAM not supported', requestId: expect.any(String) })
      // Verify loading was cleared
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-loading', { roomJid, isLoading: false, requestId: expect.any(String) })
    })

    it('should use RSM before parameter for pagination', async () => {
      await connectClient()
      let capturedIq: any = null

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      await xmppClient.messages.queryRoomMAM({ roomJid, before: 'stanza-id-12345' })

      const queryEl = capturedIq.children?.find((c: any) => c.name === 'query')
      const setEl = queryEl?.children?.find((c: any) => c.name === 'set')
      const beforeEl = setEl?.children?.find((c: any) => c.name === 'before')

      expect(beforeEl).toBeDefined()
      expect(beforeEl?.children?.[0]).toBe('stanza-id-12345')
    })

    it('should NOT mark as complete when using start filter (forward query)', async () => {
      // Regression test: When fetching missed messages with a 'start' filter,
      // the server may return complete=true meaning "no more FUTURE messages".
      // This must NOT set isComplete=true in the store, as that would
      // incorrectly block scroll-up loading of older history.
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      // Server returns complete=true for forward query (no more messages after start time)
      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'count', text: '0' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      // Query with start filter (forward direction)
      await xmppClient.messages.queryRoomMAM({ roomJid, start: '2026-01-21T19:00:00Z' })

      // Direction should be 'forward' for queries with start filter
      // The store will set isCaughtUpToLive=true but NOT isHistoryComplete
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', {
        roomJid,
        messages: expect.any(Array),
        page: expect.any(Object),
        complete: true, // complete from server
        direction: 'forward', // direction - store will only set isCaughtUpToLive, not isHistoryComplete
        isFetchLatest: false, // forward query, never a fetch-latest
        walkCarriedModifications: false // clean walk — may anchor a coverage bootstrap
      })
    })

    it('sends both date bounds to the room and does not treat a complete range as live coverage', async () => {
      await connectClient()
      const request = vi.fn().mockResolvedValue(createMockElement('iq', { type: 'result' }, [
        { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' } },
      ]))
      mockXmppClientInstance.iqCaller.request = request
      const start = '2026-01-21T00:00:00.000Z'
      const end = '2026-01-22T00:00:00.000Z'
      await xmppClient.messages.queryRoomMAM({ roomJid, start, end, walkOriginTs: Date.parse(start), maxAutoPages: 1 })
      expect(request).toHaveBeenCalledTimes(1)
      const sent = JSON.stringify(request.mock.lastCall?.[0])
      expect(sent).toContain(`"var":"start"},"children":[{"name":"value","attrs":{},"children":["${start}"]`)
      expect(sent).toContain(`"var":"end"},"children":[{"name":"value","attrs":{},"children":["${end}"]`)
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        roomJid, complete: true, direction: 'forward', preserveGapMarker: true,
      }))
      expect(emitSDKSpy).not.toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        walkOriginTs: expect.any(Number),
      }))
    })

    it('should mark as complete when using before filter (backward query)', async () => {
      // Verify backward pagination correctly marks as complete
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      // Server returns complete=true for backward query (reached beginning of archive)
      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'first', text: 'oldest-msg' },
                { name: 'last', text: 'newest-msg' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockResolvedValue(mamResponse)

      // Query with before filter (backward direction, for scroll-up loading)
      await xmppClient.messages.queryRoomMAM({ roomJid, before: 'some-stanza-id' })

      // Direction should be 'backward' for queries with before filter
      // The store will set isHistoryComplete=true
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        roomJid,
        messages: expect.any(Array),
        page: expect.any(Object),
        complete: true, // complete from server
        direction: 'backward', // direction - store will set isHistoryComplete
        isFetchLatest: false, // real pagination cursor ('some-stanza-id'), not a fetch-latest
        initialBefore: 'some-stanza-id',
      }))
    })

    it('treats an after-only cursor as forward pagination (XEP-0490 pointer-seed catch-up)', async () => {
      await connectClient()
      let capturedIq: any = null

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIq = iq
        return mamResponse
      })

      // No `start` filter — only an `after` cursor, seeded from the MDS stanza-id.
      const result = await xmppClient.messages.queryRoomMAM({ roomJid, after: 'mds-stanza-id' })

      const queryEl = capturedIq.children?.find((c: any) => c.name === 'query')
      const setEl = queryEl?.children?.find((c: any) => c.name === 'set')
      const afterEl = setEl?.children?.find((c: any) => c.name === 'after')

      expect(afterEl).toBeDefined()
      expect(afterEl?.children?.[0]).toBe('mds-stanza-id')

      expect(result.complete).toBe(true)
      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-messages', expect.objectContaining({
        direction: 'forward',
      }))
    })

    it('carries the oldest persistable id across forward room pages', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        callCount++
        const query = iq.children?.find((child: any) => child.name === 'query')
        const queryId = query?.attrs?.queryid || 'test'
        const archiveId = callCount === 1 ? 'walk-oldest' : 'walk-newest'
        const stamp = callCount === 1 ? '2024-01-15T09:00:00Z' : '2024-01-15T10:00:00Z'
        stanzaListener?.(createMockElement('message', { from: roomJid }, [{
          name: 'result',
          attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: archiveId },
          children: [{
            name: 'forwarded',
            attrs: { xmlns: 'urn:xmpp:forward:0' },
            children: [
              { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp } },
              {
                name: 'message',
                attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: `message-${callCount}` },
                children: [{ name: 'body', text: `page ${callCount}` }],
              },
            ],
          }],
        }]))
        return createMockElement('iq', { type: 'result' }, [{
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: callCount === 2 ? 'true' : 'false' },
          children: [{
            name: 'set',
            attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
            children: [
              { name: 'first', text: archiveId },
              { name: 'last', text: archiveId },
            ],
          }],
        }])
      })

      await xmppClient.messages.queryRoomMAM({
        roomJid,
        start: '2024-01-15T08:00:00Z',
        maxAutoPages: 2,
      })

      const mamEmits = emitSDKSpy.mock.calls.filter(([event]: unknown[]) => event === 'room:history-messages')
      expect(mamEmits).toHaveLength(2)
      expect(mamEmits[1][1]).toEqual(expect.objectContaining({
        complete: true,
        walkOldestId: 'walk-oldest',
      }))
    })

    it('backward fetch-latest: retries past a signal-only page and emits ONE accumulated batch (parity with 1:1)', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const capturedIqs: any[] = []
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIqs.push(iq)
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (callCount === 1) {
          // Page 1: reactions only — zero displayable messages, more available.
          if (stanzaListener) {
            const reactionMsg = createMockElement('message', { from: roomJid }, [
              {
                name: 'result',
                attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-1' },
                children: [
                  {
                    name: 'forwarded',
                    attrs: { xmlns: 'urn:xmpp:forward:0' },
                    children: [
                      { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' } },
                      {
                        name: 'message',
                        attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: 'reaction-stanza' },
                        children: [
                          {
                            name: 'reactions',
                            attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'older-real-msg' },
                            children: [{ name: 'reaction', text: '👍' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ])
            stanzaListener(reactionMsg)
          }
          return createMockElement('iq', { type: 'result' }, [
            {
              name: 'fin',
              attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
              children: [
                {
                  name: 'set',
                  attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                  children: [{ name: 'first', text: 'a' }],
                },
              ],
            },
          ])
        }

        // Page 2: one real displayable message; archive complete.
        if (stanzaListener) {
          const realMsg = createMockElement('message', { from: roomJid }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'archive-id-2' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T09:00:00Z' } },
                    {
                      name: 'message',
                      attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: 'older-real-msg' },
                      children: [{ name: 'body', text: 'Hello from the older page' }],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(realMsg)
        }
        return createMockElement('iq', { type: 'result' }, [
          { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
        ])
      })

      const result = await xmppClient.messages.queryRoomMAM({ roomJid })

      // Two IQs; the second advances the backward cursor to page 1's oldest.
      expect(callCount).toBe(2)
      const secondQueryEl = capturedIqs[1].children?.find((c: any) => c.name === 'query')
      const secondSetEl = secondQueryEl?.children?.find((c: any) => c.name === 'set')
      const secondBeforeEl = secondSetEl?.children?.find((c: any) => c.name === 'before')
      expect(secondBeforeEl?.children?.[0]).toBe('a')

      // ONE room:mam-messages emit carrying the accumulated set, still flagged
      // with the ORIGINAL fetch-latest so the page that finally carries
      // messages is seam-checked as part of the fetch-latest.
      const mamEmits = emitSDKSpy.mock.calls.filter(([event]: unknown[]) => event === 'room:history-messages')
      expect(mamEmits).toHaveLength(1)
      expect(mamEmits[0][1]).toMatchObject({
        roomJid,
        complete: true,
        direction: 'backward',
        isFetchLatest: true,
      })
      expect((mamEmits[0][1] as { messages: unknown[] }).messages).toHaveLength(1)

      expect(result.messages).toHaveLength(1)
      expect(result.messages[0].id).toBe('older-real-msg')
    })

    it('room signal-only walk jumps to the persisted coverage floor once a page contains its topId (Codex r3 #4)', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })
      vi.mocked(mockStores.room.getRoomCoverage!).mockReturnValue({ bottomId: 'old-deep', topId: 'known-top' })

      const capturedIqs: any[] = []
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIqs.push(iq)
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'

        if (callCount === 1) {
          // Page 1 (before:''): signal-only, CONTAINS the record's top entry.
          if (stanzaListener) {
            stanzaListener(createMockElement('message', { from: roomJid }, [
              {
                name: 'result',
                attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'known-top' },
                children: [
                  {
                    name: 'forwarded',
                    attrs: { xmlns: 'urn:xmpp:forward:0' },
                    children: [
                      { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' } },
                      {
                        name: 'message',
                        attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: 'reaction-stanza' },
                        children: [
                          {
                            name: 'reactions',
                            attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'older-real-msg' },
                            children: [{ name: 'reaction', text: '👍' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ]))
          }
          return createMockElement('iq', { type: 'result' }, [
            {
              name: 'fin',
              attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
              children: [
                {
                  name: 'set',
                  attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                  children: [{ name: 'first', text: 'p1-first' }, { name: 'last', text: 'known-top' }],
                },
              ],
            },
          ])
        }

        // Page 2: one real displayable message; archive complete.
        if (stanzaListener) {
          stanzaListener(createMockElement('message', { from: roomJid }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'below-floor-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-10T09:00:00Z' } },
                    {
                      name: 'message',
                      attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: 'older-real-msg' },
                      children: [{ name: 'body', text: 'Below the floor' }],
                    },
                  ],
                },
              ],
            },
          ]))
        }
        return createMockElement('iq', { type: 'result' }, [
          { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
        ])
      })

      const result = await xmppClient.messages.queryRoomMAM({ roomJid })

      // Page 2's cursor must be the coverage BOTTOM (jump), not page 1's page.first.
      expect(callCount).toBe(2)
      const secondQueryEl = capturedIqs[1].children?.find((c: any) => c.name === 'query')
      const secondSetEl = secondQueryEl?.children?.find((c: any) => c.name === 'set')
      const secondBeforeEl = secondSetEl?.children?.find((c: any) => c.name === 'before')
      expect(secondBeforeEl?.children?.[0]).toBe('old-deep')

      expect(result.messages).toHaveLength(1)
      expect(result.messages[0].id).toBe('older-real-msg')
    })

    it('backward fetch-latest: stops at the retry cap when every page is signal-only (single empty emit)', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'
        if (stanzaListener) {
          const reactionMsg = createMockElement('message', { from: roomJid }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: `archive-id-${callCount}` },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:05:00Z' } },
                    {
                      name: 'message',
                      attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: `reaction-${callCount}` },
                      children: [
                        {
                          name: 'reactions',
                          attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'some-target' },
                          children: [{ name: 'reaction', text: '👍' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(reactionMsg)
        }
        return createMockElement('iq', { type: 'result' }, [
          {
            name: 'fin',
            attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
            children: [
              {
                name: 'set',
                attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                children: [{ name: 'first', text: `p${callCount}` }],
              },
            ],
          },
        ])
      })

      const result = await xmppClient.messages.queryRoomMAM({ roomJid })

      // Same retry cap as the 1:1 backward path.
      expect(callCount).toBe(5)
      const mamEmits = emitSDKSpy.mock.calls.filter(([event]: unknown[]) => event === 'room:history-messages')
      expect(mamEmits).toHaveLength(1)
      expect((mamEmits[0][1] as { messages: unknown[] }).messages).toHaveLength(0)
      expect(result.messages).toHaveLength(0)
      expect(result.complete).toBe(false)
    })

    // FLM-261 way 1, room twin: a scroll-up walk keeps paging past bodiless entries until it
    // finds displayable messages or the archive start; see the 1:1 test of the same name.
    it('room scroll-up walk continues past more than five bodiless pages and lands the collected updates on their targets (FLM-261 way 1)', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const archived = (queryId: string, archiveId: string, stamp: string, message: { attrs: Record<string, string>; children: any[] }) =>
        createMockElement('message', { from: roomJid }, [
          {
            name: 'result',
            attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: archiveId },
            children: [
              {
                name: 'forwarded',
                attrs: { xmlns: 'urn:xmpp:forward:0' },
                children: [
                  { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp } },
                  { name: 'message', ...message },
                ],
              },
            ],
          },
        ])
      const fin = (first: string, complete: boolean) => createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: String(complete) },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [{ name: 'first', text: first }, { name: 'last', text: `${first}-last` }],
            },
          ],
        },
      ])

      const BODILESS_PAGES = 7 // more than MAM_BACKWARD_SIGNAL_RETRY_PAGES
      const befores: (string | undefined)[] = []
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'
        const setEl = queryChild?.children?.find((c: any) => c.name === 'set')
        befores.push(setEl?.children?.find((c: any) => c.name === 'before')?.children?.[0])
        const page = befores.length
        if (page === 1) {
          stanzaListener?.(archived(queryId, 'arch-correction', '2024-01-15T10:06:00Z', {
            attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: 'correction-1' },
            children: [
              { name: 'body', text: 'Corrected text' },
              { name: 'replace', attrs: { xmlns: 'urn:xmpp:message-correct:0', id: 'older-real-msg' } },
            ],
          }))
          stanzaListener?.(archived(queryId, 'arch-reaction', '2024-01-15T10:05:00Z', {
            attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: 'reaction-1' },
            children: [
              { name: 'reactions', attrs: { xmlns: 'urn:xmpp:reactions:0', id: 'older-real-msg' }, children: [{ name: 'reaction', text: '👍' }] },
            ],
          }))
          return fin('p1-first', false)
        }
        if (page <= BODILESS_PAGES) {
          stanzaListener?.(archived(queryId, `arch-marker-${page}`, '2024-01-15T10:04:00Z', {
            attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: `marker-${page}` },
            children: [{ name: 'displayed', attrs: { xmlns: 'urn:xmpp:chat-markers:0', id: 'older-real-msg' } }],
          }))
          return fin(`p${page}-first`, false)
        }
        stanzaListener?.(archived(queryId, 'arch-older-real', '2024-01-15T10:00:00Z', {
          attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: 'older-real-msg' },
          children: [{ name: 'body', text: 'Original text' }],
        }))
        return fin(`p${page}-first`, true)
      })

      const result = await xmppClient.messages.queryRoomMAM({ roomJid, before: 'oldest-resident' })

      expect(befores).toEqual(['oldest-resident', ...Array.from({ length: BODILESS_PAGES }, (_, i) => `p${i + 1}-first`)])
      expect(result.complete).toBe(true)
      expect(result.messages).toHaveLength(1)
      expect(result.messages[0]).toMatchObject({ id: 'older-real-msg', body: 'Corrected text', isEdited: true })
      expect(result.messages[0].reactions).toEqual({ '👍': ['OtherUser'] })

      const mamEmits = emitSDKSpy.mock.calls.filter(([event]: unknown[]) => event === 'room:history-messages')
      expect(mamEmits).toHaveLength(1)
      expect(mamEmits[0][1]).toMatchObject({ roomJid, complete: true, isFetchLatest: false })
      expect((mamEmits[0][1] as { messages: RoomMessage[] }).messages[0]).toMatchObject({ body: 'Corrected text', isEdited: true })
    })

    it('room scroll-up walk stops when the archive answers with a cursor that does not advance', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') stanzaListener = listener as (stanza: any) => void
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        callCount++
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const queryId = queryChild?.attrs?.queryid || 'test'
        stanzaListener?.(createMockElement('message', { from: roomJid }, [
          {
            name: 'result',
            attrs: { xmlns: 'urn:xmpp:mam:2', queryid: queryId, id: 'oldest-resident' },
            children: [
              {
                name: 'forwarded',
                attrs: { xmlns: 'urn:xmpp:forward:0' },
                children: [
                  { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:04:00Z' } },
                  {
                    name: 'message',
                    attrs: { from: `${roomJid}/OtherUser`, type: 'groupchat', id: `marker-${callCount}` },
                    children: [{ name: 'displayed', attrs: { xmlns: 'urn:xmpp:chat-markers:0', id: 'some-msg' } }],
                  },
                ],
              },
            ],
          },
        ]))
        return createMockElement('iq', { type: 'result' }, [
          {
            name: 'fin',
            attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
            children: [
              {
                name: 'set',
                attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
                children: [{ name: 'first', text: 'oldest-resident' }, { name: 'last', text: 'oldest-resident' }],
              },
            ],
          },
        ])
      })

      const result = await xmppClient.messages.queryRoomMAM({ roomJid, before: 'oldest-resident' })

      expect(callCount).toBe(1)
      expect(result.messages).toHaveLength(0)
      expect(result.complete).toBe(false)
    })

    it('degrades to a fetch-latest when the room after-anchor is purged (item-not-found)', async () => {
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const latestResponse = createMockElement('iq', { type: 'result' }, [
        { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
      ])

      let callCount = 0
      const capturedIqs: any[] = []
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        capturedIqs.push(iq)
        callCount++
        if (callCount === 1) {
          return Promise.reject({ condition: 'item-not-found' })
        }
        return latestResponse
      })

      const result = await xmppClient.messages.queryRoomMAM({ roomJid, after: 'purged-stanza-id' })

      expect(result.complete).toBe(true)
      expect(callCount).toBe(2)

      const retryQueryEl = capturedIqs[1].children?.find((c: any) => c.name === 'query')
      const retrySetEl = retryQueryEl?.children?.find((c: any) => c.name === 'set')
      const retryBeforeEl = retrySetEl?.children?.find((c: any) => c.name === 'before')
      expect(retryBeforeEl).toBeDefined()
      expect(retrySetEl?.children?.find((c: any) => c.name === 'after')).toBeUndefined()

      // The degraded result must carry the flag so the catch-up orchestrator
      // can recognize it's already a fetch-latest page and skip a second one.
      expect(result.degradedToFetchLatest).toBe(true)
    })

    it('emits room:mam-anchor-purged on the item-not-found degrade so the persisted gap anchor is stripped', async () => {
      await connectClient()

      vi.mocked(mockStores.room.getRoom).mockReturnValue({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'MyNick',
        joined: true,
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const latestResponse = createMockElement('iq', { type: 'result' }, [
        { name: 'fin', attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' }, children: [] },
      ])
      let callCount = 0
      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async () => {
        callCount++
        if (callCount === 1) {
          return Promise.reject({ condition: 'item-not-found' })
        }
        return latestResponse
      })

      await xmppClient.messages.queryRoomMAM({ roomJid, after: 'purged-stanza-id' })

      expect(emitSDKSpy).toHaveBeenCalledWith('room:history-anchor-purged', {
        roomJid,
        after: 'purged-stanza-id',
      })
    })
  })

  describe('stable message ID for messages without id attribute (issue #117)', () => {
    it('should generate stable IDs for chat MAM messages without id attribute', async () => {
      // IMPORTANT: Set up capture BEFORE connectClient() so we capture the listener
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') {
          stanzaListener = listener as (stanza: any) => void
        }
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on

      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'first', attrs: { index: '0' }, text: 'archive-no-id-1' },
                { name: 'last', text: 'archive-no-id-1' },
                { name: 'count', text: '1' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const actualQueryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Message WITHOUT id attribute (like from IRC bridges via Biboumi)
          const msg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: actualQueryId, id: 'archive-no-id-1' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T10:00:00Z' },
                    },
                    {
                      // No 'id' attribute on this message — typical for IRC-bridged messages
                      name: 'message',
                      attrs: { from: 'alice@example.com/resource', to: 'me@example.com', type: 'chat' },
                      children: [
                        { name: 'body', text: 'Hello from IRC!' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msg)
        }
        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      // Query MAM twice — same message should get the same stable ID
      const result1 = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })
      const result2 = await xmppClient.messages.queryMAM({ with: 'alice@example.com' })

      expect(result1.messages.length).toBe(1)
      expect(result2.messages.length).toBe(1)

      // The ID should be deterministic (stable), not random
      const expectedId = generateStableMessageId(
        'alice@example.com/resource',
        '2024-01-15T10:00:00.000Z',
        'Hello from IRC!'
      )
      expect(result1.messages[0].id).toBe(expectedId)
      expect(result1.messages[0].id).toMatch(/^stable-/)

      // Same message queried again should produce the exact same ID (deduplication)
      expect(result1.messages[0].id).toBe(result2.messages[0].id)
    })

    it('should use MAM archive ID as stanzaId fallback when message has no stanza-id element', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') {
          stanzaListener = listener as (stanza: any) => void
        }
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on

      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [
            {
              name: 'set',
              attrs: { xmlns: 'http://jabber.org/protocol/rsm' },
              children: [
                { name: 'first', attrs: { index: '0' }, text: 'mam-archive-uuid-123' },
                { name: 'last', text: 'mam-archive-uuid-123' },
                { name: 'count', text: '1' },
              ],
            },
          ],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const actualQueryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          // Message without stanza-id element — the MAM result id should be used as stanzaId
          const msg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: actualQueryId, id: 'mam-archive-uuid-123' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T11:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'bob@example.com/resource', to: 'me@example.com', type: 'chat' },
                      children: [
                        { name: 'body', text: 'Message without stanza-id' },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msg)
        }
        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'bob@example.com' })

      expect(result.messages.length).toBe(1)
      // stanzaId should fall back to the MAM archive result id
      expect(result.messages[0].stanzaId).toBe('mam-archive-uuid-123')
    })

    it('should prefer stanza-id over MAM archive ID when both are present', async () => {
      let stanzaListener: ((stanza: any) => void) | null = null
      const originalOn = mockXmppClientInstance.on
      mockXmppClientInstance.on = vi.fn().mockImplementation((event: string, listener: Function) => {
        if (event === 'stanza') {
          stanzaListener = listener as (stanza: any) => void
        }
        return originalOn.call(mockXmppClientInstance, event, listener)
      }) as typeof mockXmppClientInstance.on

      await connectClient()

      const mamResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'fin',
          attrs: { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
          children: [],
        },
      ])

      mockXmppClientInstance.iqCaller.request = vi.fn().mockImplementation(async (iq) => {
        const queryChild = iq.children?.find((c: any) => c.name === 'query')
        const actualQueryId = queryChild?.attrs?.queryid || 'test'

        if (stanzaListener) {
          const msg = createMockElement('message', { from: 'me@example.com' }, [
            {
              name: 'result',
              attrs: { xmlns: 'urn:xmpp:mam:2', queryid: actualQueryId, id: 'archive-id-fallback' },
              children: [
                {
                  name: 'forwarded',
                  attrs: { xmlns: 'urn:xmpp:forward:0' },
                  children: [
                    {
                      name: 'delay',
                      attrs: { xmlns: 'urn:xmpp:delay', stamp: '2024-01-15T12:00:00Z' },
                    },
                    {
                      name: 'message',
                      attrs: { from: 'carol@example.com/resource', to: 'me@example.com', type: 'chat', id: 'msg-with-stanza-id' },
                      children: [
                        { name: 'body', text: 'Message with stanza-id' },
                        { name: 'stanza-id', attrs: { xmlns: 'urn:xmpp:sid:0', id: 'preferred-stanza-id', by: 'example.com' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ])
          stanzaListener(msg)
        }
        return mamResponse
      })

      vi.mocked(mockStores.connection.getJid).mockReturnValue('me@example.com/myresource')

      const result = await xmppClient.messages.queryMAM({ with: 'carol@example.com' })

      expect(result.messages.length).toBe(1)
      // stanza-id from the message element should take priority over archive id
      expect(result.messages[0].stanzaId).toBe('preferred-stanza-id')
      // message id should be the explicit one
      expect(result.messages[0].id).toBe('msg-with-stanza-id')
    })
  })
})
