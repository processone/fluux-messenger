/**
 * XMPPClient Connection Tests
 *
 * Tests for connection, disconnection, reconnection, and related features.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ClientOptions } from '@xmpp/client'
import { XMPPClient, getInternalSurfaceForTesting, bindStoresForTesting } from '../XMPPClient'
import { ConnectionCancelledError, FastTokenLogoutError } from '../errors'
import { FastServerProofError, FastTokenFailureError } from '../fastServerProof'
import { ScramServerVerificationError } from '../scramServerSignature'
import { setLogSink } from '../logger'
import {
  DIRECT_WEBSOCKET_PRECHECK_TIMEOUT_MS,
  FOREGROUND_VERIFY_TIMEOUT_MS,
  RECONNECT_ATTEMPT_TIMEOUT_MS,
  VERIFY_CONNECTION_TIMEOUT_MS,
  WAKE_VERIFY_TIMEOUT_MS,
  XMPP_STREAM_OPEN_TIMEOUT_MS,
} from './connectionTimeouts'
import { SM_SESSION_TIMEOUT_MS } from '../connectionMachine'
import { DummyPlaintextPlugin } from '../e2ee/DummyPlaintextPlugin'
import { rememberQueuedRoomText } from '../e2ee/roomOmemo'
import {
  createMockXmppClient,
  createMockStores,
  createMockElement,
  slowDownDigest,
  type MockXmppClient,
  type MockStoreBindings,
} from '../test-utils'

let mockXmppClientInstance: MockXmppClient

// Use vi.hoisted to create the mock factory at hoist time
const { mockClientFactory, mockXmlFn } = vi.hoisted(() => {
  let clientInstance: MockXmppClient | null = null
  return {
    mockClientFactory: Object.assign(
      vi.fn(() => clientInstance),
      {
        _setInstance: (instance: MockXmppClient) => { clientInstance = instance },
      }
    ),
    mockXmlFn: vi.fn((name: string, attrs?: Record<string, string>, ...children: unknown[]) => ({
      name,
      attrs: attrs || {},
      children,
      toString: () => `<${name}/>`,
    })),
  }
})

// Mock @xmpp/client module
vi.mock('@xmpp/client', () => ({
  client: mockClientFactory,
  xml: mockXmlFn,
}))

// Mock @xmpp/debug
vi.mock('@xmpp/debug', () => ({
  default: vi.fn(),
}))

// Use vi.hoisted to create the mock at hoist time
const { mockDiscoverWebSocket } = vi.hoisted(() => ({
  mockDiscoverWebSocket: vi.fn(),
}))

// Mock websocketDiscovery to prevent real network calls
vi.mock('../../utils/websocketDiscovery', () => ({
  discoverWebSocket: mockDiscoverWebSocket,
}))

// Mock fastTokenStorage for FAST tests
const { mockFetchFastToken, mockSaveFastToken, mockDeleteFastToken } = vi.hoisted(() => ({
  mockFetchFastToken: vi.fn().mockReturnValue(null),
  mockSaveFastToken: vi.fn(),
  mockDeleteFastToken: vi.fn().mockReturnValue(true),
}))

vi.mock('../fastTokenStorage', () => ({
  fetchFastToken: mockFetchFastToken,
  saveFastToken: mockSaveFastToken,
  deleteFastToken: mockDeleteFastToken,
  hasFastToken: vi.fn(),
}))

// Mock the short-lived invalidation helper so we can assert it is (or isn't)
// invoked without spinning up a real xmpp.js client.
const { mockInvalidateFastTokenOnServer } = vi.hoisted(() => ({
  mockInvalidateFastTokenOnServer: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('../fastTokenInvalidation', () => ({
  invalidateFastTokenOnServer: mockInvalidateFastTokenOnServer,
}))

describe('XMPPClient Connection', () => {
  let xmppClient: XMPPClient
  let mockStores: MockStoreBindings

  beforeEach(() => {
    vi.useFakeTimers()
    mockXmppClientInstance = createMockXmppClient()
    // Reset the mock and set the instance for this test
    mockClientFactory.mockClear()
    mockClientFactory._setInstance(mockXmppClientInstance)

    // Reset WebSocket discovery mock to return null (discovery failed -> use fallback URL)
    mockDiscoverWebSocket.mockClear()
    mockDiscoverWebSocket.mockResolvedValue(null)
    mockDeleteFastToken.mockReturnValue(true)

    mockStores = createMockStores()
    xmppClient = new XMPPClient({ debug: false })
    bindStoresForTesting(xmppClient, mockStores)
  })

  afterEach(() => {
    vi.useRealTimers()
    xmppClient.cancelReconnect()
  })

  describe('connect', () => {
    it('announces the E2EE manager after pending SASL verification and only rebuilds it for a new identity', async () => {
      const retryPending = vi.spyOn(xmppClient, 'retryPendingDecrypts').mockResolvedValue(1)
      const ready = vi.fn(async ({ accountJid }: { accountJid: string }) => {
        expect(xmppClient.e2ee?.getAccountJid()).toBe(accountJid)
        await xmppClient.e2ee!.register(new DummyPlaintextPlugin())
      })
      xmppClient.subscribe('e2ee:manager-ready', ready)
      const connecting = xmppClient.connect({ jid: 'fixture@example.invalid', password: 'fixture-only', server: 'wss://example.invalid/xmpp' })
      await vi.advanceTimersByTimeAsync(0)
      const [options] = mockClientFactory.mock.calls.at(-1) as unknown as [ClientOptions]
      let release!: () => void
      const pending = new Promise<void>(resolve => { release = resolve })
      const credentials = options.credentials!(async () => {
        mockXmppClientInstance._emit('send', createMockElement('authenticate', { xmlns: 'urn:xmpp:sasl:2', mechanism: 'PLAIN' }))
        mockXmppClientInstance._emit('online')
        await pending
      }, ['PLAIN'], null, { isSecure: () => true })
      await vi.advanceTimersByTimeAsync(10)
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('online')
      expect(xmppClient.e2ee).toBeNull()
      expect(ready).not.toHaveBeenCalled()

      release()
      await credentials
      await connecting
      await Promise.all(ready.mock.results.map(result => result.value))
      expect(ready).toHaveBeenCalledExactlyOnceWith({ accountJid: 'fixture@example.invalid' })
      expect(retryPending).toHaveBeenCalledTimes(1)

      const lifecycle = xmppClient as unknown as { currentJid: string; ensureE2EEManager: () => void }
      const firstManager = xmppClient.e2ee
      lifecycle.ensureE2EEManager()
      expect(xmppClient.e2ee).toBe(firstManager)
      expect(ready).toHaveBeenCalledTimes(1)

      lifecycle.currentJid = 'other@example.invalid/resource'
      lifecycle.ensureE2EEManager()
      expect(xmppClient.e2ee).not.toBe(firstManager)
      expect(ready).toHaveBeenCalledTimes(2)
      expect(ready).toHaveBeenLastCalledWith({ accountJid: 'other@example.invalid' })
    })

    it('guards direct sends made by the first online subscriber before the manager is ready (FLM-1201 part 3)', async () => {
      const account = 'camille@example.invalid'
      const protectedPeer = 'robin@example.invalid'
      const explicitPlaintext = 'sasha@example.invalid'
      xmppClient = new XMPPClient({
        assertPlaintextWithoutE2EE: (owner, peer) => {
          if (owner === account && peer !== explicitPlaintext) throw new Error('OMEMO protection is not ready')
        },
      })
      bindStoresForTesting(xmppClient, mockStores)
      const attempts: Promise<unknown>[] = []
      const reactions = vi.fn()
      xmppClient.subscribe('chat:reactions', reactions)
      xmppClient.subscribe('connection:status', ({ status }) => {
        if (status !== 'online' || attempts.length) return
        attempts.push(xmppClient.messages.sendMessage(protectedPeer, 'Protected notes').catch((error: unknown) => error))
        attempts.push(xmppClient.messages.sendMessage(explicitPlaintext, 'Open notes'))
        attempts.push(xmppClient.messages.sendReaction(protectedPeer, 'protected-message-id', ['🔥']).catch((error: unknown) => error))
      })
      const connected = xmppClient.connect({ jid: account, password: 'fixture-only', server: 'wss://example.invalid/xmpp' })
      mockXmppClientInstance._emit('online')
      await connected
      const blocked = expect.objectContaining({ message: 'OMEMO protection is not ready' })
      expect(await Promise.all(attempts)).toEqual([blocked, expect.any(String), blocked])
      expect(reactions).not.toHaveBeenCalled()
      const destinations = mockXmppClientInstance.send.mock.calls.flatMap(([stanza]) =>
        stanza.name === 'message' ? [stanza.attrs.to] : [])
      expect(destinations).not.toContain(protectedPeer)
      expect(destinations).toContain(explicitPlaintext)
    })

    it('retires the outgoing encryption manager before a terminal-status observer can switch accounts (FLM-1201 part 3)', async () => {
      const outgoing = 'camille@example.invalid'
      const incoming = 'sasha@example.invalid'
      const peer = 'robin@example.invalid'
      xmppClient = new XMPPClient({
        assertPlaintextWithoutE2EE: (owner) => {
          if (owner === incoming) throw new Error('Incoming account requires OMEMO')
        },
      })
      bindStoresForTesting(xmppClient, mockStores)
      const credentials = { password: 'fixture-only', server: 'wss://example.invalid/xmpp' }
      const connected = xmppClient.connect({ ...credentials, jid: outgoing })
      mockXmppClientInstance._emit('online')
      await connected
      expect(xmppClient.e2ee?.getAccountJid()).toBe(outgoing)
      const replacement = createMockXmppClient()
      mockClientFactory._setInstance(replacement)
      let exposedManager: string | null | undefined
      let switched: Promise<void> | undefined
      let attemptedSend: Promise<unknown> | undefined
      let observedStatus = mockStores.connection.getStatus()
      vi.mocked(mockStores.connection.getStatus).mockImplementation(() => observedStatus)
      vi.mocked(mockStores.connection.setStatus).mockImplementation((status) => {
        observedStatus = status
        if (status === 'error' && !switched) {
          switched = xmppClient.connect({ ...credentials, jid: incoming })
        }
      })
      vi.mocked(mockStores.connection.setJid).mockImplementation((jid) => {
        if (jid === incoming) exposedManager = xmppClient.e2ee?.getAccountJid() ?? null
      })
      xmppClient.subscribe('connection:status', ({ status }) => {
        if (status === 'online' && !attemptedSend) {
          attemptedSend = xmppClient.messages.sendMessage(peer, 'Protected notes').catch((error: unknown) => error)
        }
      })
      mockXmppClientInstance._emit('error', new Error('conflict'))
      expect(exposedManager).toBeNull()
      await vi.advanceTimersByTimeAsync(0)
      replacement._emit('online')
      await switched
      expect(await attemptedSend).toMatchObject({ message: 'Incoming account requires OMEMO' })
      expect(replacement.send.mock.calls.some(([stanza]) => stanza.name === 'message' && stanza.attrs.to === peer)).toBe(false)
    })

    it('rejects a sign-in disconnected while account policy preparation is pending (FLM-1201 part 3)', async () => {
      let release!: () => void
      const prepared = new Promise<void>((resolve) => { release = resolve })
      const prepareAccountEncryption = vi.fn(() => prepared)
      xmppClient = new XMPPClient({ prepareAccountEncryption })
      bindStoresForTesting(xmppClient, mockStores)
      const jid = 'camille@example.invalid'
      const connecting = xmppClient.connect({ jid, password: 'fixture-only', server: 'wss://example.invalid/xmpp' })
      const cancelled = expect(connecting).rejects.toBeInstanceOf(ConnectionCancelledError)
      expect(prepareAccountEncryption).toHaveBeenCalledWith(jid)
      await xmppClient.disconnect()
      release()
      await cancelled
      expect(mockStores.connection.setJid).not.toHaveBeenCalledWith(jid)
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    it('waits for SASL verification when inline binding announces online first', async () => {
      const authenticated = vi.fn()
      xmppClient.subscribe('connection:authenticated', authenticated)
      const connecting = xmppClient.connect({ jid: 'user@example.com', password: 'secret', server: 'wss://example.invalid/xmpp' })
      await vi.advanceTimersByTimeAsync(0)
      const [options] = mockClientFactory.mock.calls.at(-1) as unknown as [ClientOptions]
      await options.credentials!(async () => {
        mockXmppClientInstance._emit('send', createMockElement('authenticate', { xmlns: 'urn:xmpp:sasl:2', mechanism: 'PLAIN' }))
        mockXmppClientInstance._emit('online')
      }, ['PLAIN'], null, { isSecure: () => true })
      await connecting
      expect(authenticated).toHaveBeenLastCalledWith({ jid: 'user@example.com', authentication: { method: 'password', mechanism: 'PLAIN' } })
    })

    it('reports no password validation when a session connects without a SASL exchange', async () => {
      const authenticated = vi.fn()
      xmppClient.subscribe('connection:authenticated', authenticated)
      const connecting = xmppClient.connect({ jid: 'user@example.com', password: 'unverified', server: 'wss://example.invalid/xmpp' })
      mockXmppClientInstance._emit('online')
      await connecting
      expect(authenticated).toHaveBeenLastCalledWith({ jid: 'user@example.com', authentication: null })
    })

    it('normalizes surrounding JID whitespace before scoping and authentication', async () => {
      const connecting = xmppClient.connect({ jid: ' user@example.com ', password: ' secret ', server: 'wss://example.invalid/xmpp' })
      mockXmppClientInstance._emit('online')
      await connecting
      expect(mockClientFactory).toHaveBeenCalledWith(expect.objectContaining({ username: 'user', domain: 'example.com' }))
      expect(mockStores.connection.setJid).toHaveBeenCalledWith('user@example.com')
      const [options] = mockClientFactory.mock.calls.at(-1) as unknown as [ClientOptions]
      const authenticate = vi.fn()
      await options.credentials!(authenticate, ['PLAIN'], null, { isSecure: () => true })
      expect(authenticate).toHaveBeenCalledWith(expect.objectContaining({ username: 'user', password: ' secret ' }), 'PLAIN', expect.anything())
    })

    it.each(['not-authorized - Invalid username or password', 'Connection refused'])('reports discovery context only for a fallback connection failure: %s', async (message) => {
      mockDiscoverWebSocket.mockImplementationOnce(async (_domain, _timeout, report) => {
        report({ endpoints: {}, attempts: [{ url: 'https://example.invalid/.well-known/host-meta.json', outcome: 'timeout' }] })
        return null
      })
      const status = vi.fn()
      xmppClient.subscribe('connection:status', status)
      mockXmppClientInstance.start.mockRejectedValue(new Error(message))
      await expect(xmppClient.connect({ jid: 'user@example.com', password: 'secret', server: 'example.invalid', fallbackWebSocketUrl: 'wss://fallback.example.invalid/xmpp' })).rejects.toThrow(message)
      expect(status).toHaveBeenLastCalledWith({ status: 'error', error: message, errorKind: message.startsWith('not-authorized') ? 'auth' : 'unknown', discoveryFailure: message.startsWith('not-authorized') ? null : { domain: 'example.invalid', target: 'wss://fallback.example.invalid/xmpp', transport: 'websocket' } })
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(expect.stringContaining('XEP-0156 discovery for example.invalid'), 'connection')
    })

    it.each(['urn:ietf:params:xml:ns:xmpp-sasl', 'urn:xmpp:sasl:2'])(
      'suppresses fallback discovery context for protocol refusals in %s', async (xmlns) => {
        mockDiscoverWebSocket.mockImplementationOnce(async (_domain, _timeout, report) => {
          report({ endpoints: {}, attempts: [{ url: 'https://example.invalid/.well-known/host-meta.json', outcome: 'timeout' }] })
          return null
        })
        const status = vi.fn()
        xmppClient.subscribe('connection:status', status)
        mockXmppClientInstance.start.mockImplementation(async () => {
          mockXmppClientInstance._emit('element', createMockElement('failure', { xmlns }, [
            { name: 'account-disabled' },
          ]))
          throw new Error('account-disabled')
        })
        await expect(xmppClient.connect({ jid: 'user@example.com', password: 'secret', server: 'example.invalid', fallbackWebSocketUrl: 'wss://fallback.example.invalid/xmpp' })).rejects.toThrow('account-disabled')
        expect(status).toHaveBeenLastCalledWith({ status: 'error', error: 'account-disabled', errorKind: 'unknown', discoveryFailure: null })
        expect(mockStores.console.addEvent).toHaveBeenCalledWith(expect.stringContaining('XEP-0156 discovery for example.invalid'), 'connection')
      }
    )

    it('should create XMPP client with correct options', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Simulate successful connection
      mockXmppClientInstance._emit('online')

      await connectPromise

      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          service: 'wss://example.com/ws',
          domain: 'example.com',
          timeout: XMPP_STREAM_OPEN_TIMEOUT_MS,
          credentials: expect.any(Function),
        })
      )
    })

    it('should use XEP-0156 discovery first, then default wss://<domain>/ws as last resort on web/no-proxy', async () => {
      mockDiscoverWebSocket.mockResolvedValueOnce(null)

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockDiscoverWebSocket).toHaveBeenCalledWith('example.com', 5000, expect.any(Function))
      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          service: 'wss://example.com/ws',
        })
      )
    })

    it('should use the configured fallback when discovery advertises nothing on web/no-proxy', async () => {
      mockDiscoverWebSocket.mockResolvedValueOnce(null)

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        fallbackWebSocketUrl: 'wss://chat.example.com/xmpp',
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          service: 'wss://chat.example.com/xmpp',
        })
      )
    })

    it('should use custom WebSocket URL if provided', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'wss://custom.example.com/xmpp',
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          service: 'wss://custom.example.com/xmpp',
        })
      )
    })

    // The ask: the SDK accepts ws:// and wss:// in any letter case; URI schemes are
    // case-insensitive (RFC 3986).
    it.each([
      ['WSS://custom.example.com/xmpp', 'wss://custom.example.com/xmpp'],
      ['Ws://127.0.0.1:5280/ws', 'ws://127.0.0.1:5280/ws'],
    ])('should use the WebSocket URL %s directly, with its scheme in lowercase', async (server, service) => {
      const connectPromise = xmppClient.connect({ jid: 'user@example.com', password: 'secret', server })

      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockDiscoverWebSocket).not.toHaveBeenCalled()
      expect(mockClientFactory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ service }))
    })

    it('should pass resource and lang options to xmpp client', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        resource: 'desktop',
        lang: 'fr',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          resource: 'desktop',
          lang: 'fr',
        })
      )
    })

    it('should update store status on connection', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockStores.connection.setJid).toHaveBeenCalledWith('user@example.com')
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('online')
    })

    it('should send presence after connection', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockXmppClientInstance.send).toHaveBeenCalled()
    })

    it('includes discovery failure context without altering the connection error', async () => {
      mockDiscoverWebSocket.mockImplementationOnce(async (_domain, _timeout, report) => {
        report({ endpoints: {}, attempts: [{ url: 'https://example.com/.well-known/host-meta.json', outcome: 'timeout' }] })
        return null
      })
      const status = vi.fn()
      xmppClient.subscribe('connection:status', status)
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))
      await expect(xmppClient.connect({ jid: 'user@example.com', password: 'secret', server: 'example.com' }))
        .rejects.toThrow('Connection refused')
      expect(status).toHaveBeenLastCalledWith({
        status: 'error', error: 'Connection refused', errorKind: 'unknown',
        discoveryFailure: { domain: 'example.com', target: 'wss://example.com/ws', transport: 'websocket' },
      })
      await expect(xmppClient.connect({ jid: 'user@example.com', password: 'secret', server: 'wss://explicit.example/ws' }))
        .rejects.toThrow('Connection refused')
      expect(status).toHaveBeenLastCalledWith({ status: 'error', error: 'Connection refused', errorKind: 'unknown', discoveryFailure: null })
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'XEP-0156 discovery skipped: Server contains explicit WebSocket URL wss://explicit.example', 'connection'
      )
    })

    it('should update error in store on connection failure', async () => {
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))

      await expect(
        xmppClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
        })
      ).rejects.toThrow('Connection refused')
    })

    it('should time out a stalled initial connection and surface the error', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      const rejection = expect(connectPromise).rejects.toThrow('Connection attempt timed out after 30s')

      await vi.advanceTimersByTimeAsync(0)
      expect((xmppClient.connection as any).xmpp).toBe(mockXmppClientInstance)

      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      await rejection
      expect((xmppClient.connection as any).xmpp).toBeNull()
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Connection error: Connection attempt timed out after 30s',
        'error'
      )
    })

    // A token sign-in the server failed to prove, or answered with a failure other than
    // declining the token, ends with its own explanation: it is not a transport failure
    // to retry, and not a wrong password.
    it.each([
      ['refused for its FAST proof', () => new FastServerProofError('wrong')],
      ['ended by the server with a failure for its FAST token', () => new FastTokenFailureError('aborted')],
    ])('ends a startup sign-in %s and closes its client instead of retrying it', async (_label, makeRefusal) => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        server: 'example.com',
        skipDiscovery: true,
        autoRetryOnTransientFailure: true,
      })
      await vi.advanceTimersByTimeAsync(0)
      const removeAllListeners = vi.fn()
      const socketEnd = vi.fn()
      ;(mockXmppClientInstance as any).removeAllListeners = removeAllListeners
      ;(mockXmppClientInstance as any).socket = { writable: true, end: socketEnd }
      const refusal = makeRefusal()
      mockXmppClientInstance._emit('error', refusal)

      await expect(connectPromise).rejects.toBe(refusal)
      // xmpp.js leaves the refused stream open: the SDK closes it and stops listening to it.
      expect((xmppClient.connection as any).xmpp).toBeNull()
      expect(removeAllListeners).toHaveBeenCalled()
      expect(socketEnd).toHaveBeenCalled()
      expect(mockStores.connection.setError).toHaveBeenLastCalledWith(refusal.message, 'unknown')
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    // xmpp.js leaves the socket open when the server closes the stream, and the
    // attempt's deadline no longer runs once the attempt ended.
    it('ends a first sign-in when the server closes the stream, and closes its client', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      await vi.advanceTimersByTimeAsync(0)
      const removeAllListeners = vi.fn()
      const socketEnd = vi.fn()
      ;(mockXmppClientInstance as any).removeAllListeners = removeAllListeners
      ;(mockXmppClientInstance as any).socket = { writable: true, end: socketEnd }
      mockXmppClientInstance._emit('close', { clean: true })

      await expect(connectPromise).rejects.toThrow('Stream closed by the server during connection handshake')
      expect((xmppClient.connection as any).xmpp).toBeNull()
      expect(removeAllListeners).toHaveBeenCalled()
      expect(socketEnd).toHaveBeenCalled()
      expect(mockStores.connection.setError).toHaveBeenLastCalledWith('Stream closed by the server during connection handshake', 'unknown')
      mockStores.console.addEvent.mockClear()
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)
      expect(mockStores.console.addEvent).not.toHaveBeenCalledWith(expect.stringContaining('timed out'), 'error')
    })

    it('should route a stalled auto-reconnect-style initial connect into the retry loop', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
        autoRetryOnTransientFailure: true,
      })

      await vi.advanceTimersByTimeAsync(0)
      expect((xmppClient.connection as any).xmpp).toBe(mockXmppClientInstance)

      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)
      await connectPromise

      expect((xmppClient.connection as any).xmpp).toBeNull()
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
      expect(mockStores.connection.setReconnectState).toHaveBeenCalledWith(1, expect.any(Number))

      const retryClient = createMockXmppClient()
      mockClientFactory._setInstance(retryClient)
      mockClientFactory.mockClear()

      await vi.advanceTimersByTimeAsync(1000)

      expect(mockClientFactory).toHaveBeenCalledTimes(1)
    })
  })

  describe('connect() guard against concurrent connections', () => {
    it('should be a no-op when already connected', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear calls from initial connect
      mockClientFactory.mockClear()

      // Second connect call while connected — should be silently ignored
      await xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Should NOT have created a new XMPP client
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    it('should be a no-op when already connecting', async () => {
      // Start first connect (don't await — it's still connecting)
      const firstConnect = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Record how many clients were created so far
      const callsBefore = mockClientFactory.mock.calls.length

      // Second connect call while first is still in progress — should be ignored
      await xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Should NOT have created another XMPP client beyond the first one
      // (the first connect's async factory call may complete after our snapshot)
      expect(mockClientFactory.mock.calls.length).toBeLessThanOrEqual(callsBefore + 1)

      // Clean up: let first connect complete
      mockXmppClientInstance._emit('online')
      await firstConnect

      // Total: exactly 1 client created
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
    })

    it('should allow connect from terminal state', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Trigger a conflict → terminal.conflict
      mockXmppClientInstance._emit('error', new Error('conflict'))
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Prepare new client for reconnect
      const reconnectClient = createMockXmppClient()
      mockClientFactory.mockClear()
      mockClientFactory._setInstance(reconnectClient)

      // Connect from terminal state — should work
      const reconnectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      reconnectClient._emit('online')
      await reconnectPromise

      // Should have created a new client
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
    })

    it('should allow connect from disconnected state', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Disconnect
      await xmppClient.disconnect()

      // Prepare new client
      const reconnectClient = createMockXmppClient()
      mockClientFactory.mockClear()
      mockClientFactory._setInstance(reconnectClient)

      // Connect from disconnected — should work
      const reconnectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      reconnectClient._emit('online')
      await reconnectPromise

      expect(mockClientFactory).toHaveBeenCalledTimes(1)
    })
  })

  describe('disconnect', () => {
    it('should close the client and update store', async () => {
      // First connect
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Then disconnect
      await xmppClient.disconnect()

      expect(mockXmppClientInstance.removeAllListeners).toHaveBeenCalled()
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('disconnected')
      expect(mockStores.connection.setJid).toHaveBeenCalledWith(null)
    })

    it('does not request FAST token invalidation by default (XEP-0484)', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      mockInvalidateFastTokenOnServer.mockClear()
      mockDeleteFastToken.mockClear()
      await xmppClient.disconnect()

      expect(mockInvalidateFastTokenOnServer).not.toHaveBeenCalled()
      expect(mockDeleteFastToken).not.toHaveBeenCalled()
    })

    // The approved plan sends no credential below the account's floor. The invalidation session is
    // a separate socket outside the native gate, so a raised or mid-save floor skips it and keeps
    // the local deletion.
    it.each([
      ['has been raised', () => 3],
      ['is being saved', (): number => { throw new Error('being saved') }],
    ])('deletes the token locally without authenticating when the floor %s', async (_case, raised) => {
      let floor: () => number = () => 0
      xmppClient.destroy()
      xmppClient = new XMPPClient({ debug: false, getMinimumConnectionLevel: () => floor() })
      bindStoresForTesting(xmppClient, mockStores)
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      await Promise.resolve()
      mockXmppClientInstance._emit('online')
      await connectPromise
      mockInvalidateFastTokenOnServer.mockClear()
      mockDeleteFastToken.mockClear()
      mockFetchFastToken.mockReturnValue({ mechanism: 'HT-SHA-256-NONE', token: 'tok', expiry: new Date(Date.now() + 86_400_000).toISOString() })
      floor = raised

      await xmppClient.disconnect({ invalidateFastToken: true })

      expect(mockInvalidateFastTokenOnServer).not.toHaveBeenCalled()
      expect(mockDeleteFastToken).toHaveBeenCalledWith('user@example.com')
      mockFetchFastToken.mockReturnValue(null)
    })

    // FLM-1001's explicit recovery is for new sign-ins: a logout the host has since retired stays
    // without a credential although the same level is readable again.
    it('withholds a held logout invalidation once the host has retired it', async () => {
      let revision = 0
      xmppClient.destroy()
      xmppClient = new XMPPClient({ debug: false, getMinimumConnectionLevel: () => 0, getMinimumConnectionRevision: () => revision })
      bindStoresForTesting(xmppClient, mockStores)
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      await Promise.resolve()
      mockXmppClientInstance._emit('online')
      await connectPromise
      mockFetchFastToken.mockReturnValue({ mechanism: 'HT-SHA-256-NONE', token: 'tok', expiry: new Date(Date.now() + 86_400_000).toISOString() })
      mockInvalidateFastTokenOnServer.mockClear()
      mockInvalidateFastTokenOnServer.mockResolvedValue({ ok: false })

      await xmppClient.disconnect({ invalidateFastToken: true }).catch(() => {})
      const { mayAuthenticate } = mockInvalidateFastTokenOnServer.mock.calls[0][0]

      expect(mayAuthenticate()).toBe(true)
      revision = 1
      expect(mayAuthenticate()).toBe(false)
      mockFetchFastToken.mockReturnValue(null)
      mockInvalidateFastTokenOnServer.mockResolvedValue({ ok: true })
    })

    it('requests server-side FAST token invalidation when invalidateFastToken:true', async () => {
      const stableUserAgentId = '11111111-2222-4333-8444-555555555555'
      xmppClient.destroy()
      xmppClient = new XMPPClient({ debug: false, userAgentId: stableUserAgentId })
      bindStoresForTesting(xmppClient, mockStores)

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const fakeToken = {
        mechanism: 'HT-SHA-256-NONE',
        token: 'tok',
        expiry: new Date(Date.now() + 86_400_000).toISOString(),
      }
      mockInvalidateFastTokenOnServer.mockClear()
      mockInvalidateFastTokenOnServer.mockResolvedValue({ ok: true })
      mockDeleteFastToken.mockClear()
      mockFetchFastToken.mockReturnValue(fakeToken)

      await xmppClient.disconnect({ invalidateFastToken: true })

      // The captured token is threaded through so the server round-trip can
      // still authenticate to invalidate it, even though the local copy was
      // already deleted synchronously.
      expect(mockInvalidateFastTokenOnServer).toHaveBeenCalledWith(
        expect.objectContaining({
          jid: 'user@example.com',
          server: expect.stringContaining('example.com'),
          token: fakeToken,
          userAgentId: stableUserAgentId,
        })
      )
      // Client-side token must also be removed so auto-reconnect paths
      // cannot silently log the user back in after an explicit logout.
      expect(mockDeleteFastToken).toHaveBeenCalledWith('user@example.com')
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('disconnected')

      mockFetchFastToken.mockReturnValue(null)
    })

    it('removes the client-side FAST token synchronously, before the server round-trip settles', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const fakeToken = {
        mechanism: 'HT-SHA-256-NONE',
        token: 'tok',
        expiry: new Date(Date.now() + 86_400_000).toISOString(),
      }
      mockDeleteFastToken.mockClear()
      mockFetchFastToken.mockReturnValue(fakeToken)
      // Server invalidation that never resolves — simulates a slow/stalled
      // round-trip (or, on Tauri, the webview reload tearing down the JS
      // context before it can settle).
      mockInvalidateFastTokenOnServer.mockReturnValue(new Promise<never>(() => {}))

      // Intentionally not awaited: disconnect() stays pending on the stalled
      // server call. The local token deletion happens in the synchronous
      // phase, before that await is reached.
      void xmppClient.disconnect({ invalidateFastToken: true })

      expect(mockDeleteFastToken).toHaveBeenCalledWith('user@example.com')

      mockFetchFastToken.mockReturnValue(null)
      mockInvalidateFastTokenOnServer.mockResolvedValue({ ok: true })
    })

    it('continues disconnect cleanup when FAST token invalidation fails', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const fakeToken = {
        mechanism: 'HT-SHA-256-NONE',
        token: 'tok',
        expiry: new Date(Date.now() + 86_400_000).toISOString(),
      }
      mockInvalidateFastTokenOnServer.mockClear()
      mockInvalidateFastTokenOnServer.mockRejectedValueOnce(new Error('network down'))
      mockDeleteFastToken.mockClear()
      mockFetchFastToken.mockReturnValue(fakeToken)

      await expect(
        xmppClient.disconnect({ invalidateFastToken: true })
      ).resolves.not.toThrow()

      expect(mockXmppClientInstance.removeAllListeners).toHaveBeenCalled()
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('disconnected')
      // Client-side token must be removed even when the server round-trip
      // failed — user intent is clear, and a lingering entry would re-enable
      // auto-reconnect after logout.
      expect(mockDeleteFastToken).toHaveBeenCalledWith('user@example.com')

      mockFetchFastToken.mockReturnValue(null)
    })

    it('rejects after cleanup when local and server FAST token removal both fail', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const fakeToken = {
        mechanism: 'HT-SHA-256-NONE',
        token: 'tok',
        expiry: new Date(Date.now() + 86_400_000).toISOString(),
      }
      mockFetchFastToken.mockReturnValue(fakeToken)
      mockDeleteFastToken.mockReturnValue(false)
      mockInvalidateFastTokenOnServer.mockRejectedValueOnce(new Error('network down'))

      await expect(
        xmppClient.disconnect({ invalidateFastToken: true })
      ).rejects.toBeInstanceOf(FastTokenLogoutError)

      expect(mockXmppClientInstance.removeAllListeners).toHaveBeenCalled()
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('disconnected')

      mockFetchFastToken.mockReturnValue(null)
      mockDeleteFastToken.mockReturnValue(true)
    })

    it('resolves when server invalidation succeeds after local deletion fails', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      mockFetchFastToken.mockReturnValue({
        mechanism: 'HT-SHA-256-NONE',
        token: 'tok',
        expiry: new Date(Date.now() + 86_400_000).toISOString(),
      })
      mockDeleteFastToken.mockReturnValue(false)
      mockInvalidateFastTokenOnServer.mockResolvedValueOnce({ ok: true })

      await expect(
        xmppClient.disconnect({ invalidateFastToken: true })
      ).resolves.toBeUndefined()

      mockFetchFastToken.mockReturnValue(null)
      mockDeleteFastToken.mockReturnValue(true)
    })

    it('removes client-side FAST token when server returns not-ok result', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const fakeToken = {
        mechanism: 'HT-SHA-256-NONE',
        token: 'tok',
        expiry: new Date(Date.now() + 86_400_000).toISOString(),
      }
      mockInvalidateFastTokenOnServer.mockClear()
      mockInvalidateFastTokenOnServer.mockResolvedValue({ ok: false, reason: 'no-token' })
      mockDeleteFastToken.mockClear()
      mockFetchFastToken.mockReturnValue(fakeToken)

      await xmppClient.disconnect({ invalidateFastToken: true })

      expect(mockDeleteFastToken).toHaveBeenCalledWith('user@example.com')

      mockFetchFastToken.mockReturnValue(null)
    })

    it('should resolve disconnect without waiting for a client stop that never settles', async () => {
      // First connect
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Simulate a hanging graceful stop() (observed on Linux/proxy paths)
      mockXmppClientInstance.stop.mockImplementation(() => new Promise<void>(() => {}))

      const disconnectPromise = xmppClient.disconnect()
      let settled = false
      void disconnectPromise.then(() => { settled = true })

      // Disconnect should complete immediately without waiting for stop timeout.
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(true)

      if (settled) {
        await disconnectPromise
      }

      expect(mockXmppClientInstance.removeAllListeners).toHaveBeenCalled()
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('disconnected')
      expect(mockStores.connection.setJid).toHaveBeenCalledWith(null)
    })
  })

  describe('reconnection with exponential backoff', () => {
    it('should schedule reconnect on unexpected disconnect', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear previous calls to track new ones
      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.connection.setReconnectState).mockClear()

      // Simulate unexpected disconnect
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Should be in reconnecting state
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
      expect(mockStores.connection.setReconnectState).toHaveBeenCalledWith(1, expect.any(Number)) // attempt 1, target time
    })

    it('should not reconnect after manual disconnect', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Manual disconnect
      await xmppClient.disconnect()

      // Clear previous calls
      vi.mocked(mockStores.connection.setStatus).mockClear()

      // Simulate offline event
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Should NOT have set reconnecting status after the disconnect call
      const calls = vi.mocked(mockStores.connection.setStatus).mock.calls
      expect(calls.some(c => c[0] === 'reconnecting')).toBe(false)
    })

    it('should stop reconnection when cancelReconnect is called', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Cancel
      xmppClient.cancelReconnect()

      expect(mockStores.connection.setReconnectState).toHaveBeenCalledWith(0, null)

      // Advance timer - should NOT attempt reconnection
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(5000)

      // Factory should not have been called again
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    it('should attempt reconnect after delay expires', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Reset call count
      mockClientFactory.mockClear()

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Before timer expires, no new client created
      expect(mockClientFactory).not.toHaveBeenCalled()

      // Advance timer to trigger reconnect
      mockXmppClientInstance = createMockXmppClient()
      mockClientFactory._setInstance(mockXmppClientInstance)

      await vi.advanceTimersByTimeAsync(1000)

      // Should have created new client for reconnect
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
    })

    it('should NOT auto-reconnect when initial connection fails (never connected)', async () => {
      // Make connection fail by having start() reject
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))

      // Attempt to connect - it will fail
      await expect(
        xmppClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
        })
      ).rejects.toThrow('Connection refused')

      // Clear previous calls to track new activity
      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.connection.setError).mockClear()
      mockClientFactory.mockClear()

      // Simulate the disconnect event that follows connection failure
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Should NOT set status to reconnecting - this is initial connection failure
      const statusCalls = vi.mocked(mockStores.connection.setStatus).mock.calls
      expect(statusCalls.some(c => c[0] === 'reconnecting')).toBe(false)

      // Should set a user-visible error message
      expect(mockStores.connection.setError).toHaveBeenCalled()
      const errorArg = vi.mocked(mockStores.connection.setError).mock.calls[0][0]
      expect(errorArg).toContain('Connection failed')

      // Advance timers - no reconnection should be scheduled
      await vi.advanceTimersByTimeAsync(5000)
      expect(mockClientFactory).not.toHaveBeenCalled()

      // Should have logged the initial connection failure
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Initial connection failed (no auto-reconnect)',
        'connection'
      )
    })

    it('should log only the scheme, host and port of an explicit WebSocket URL when its sign-in fails', async () => {
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))

      await expect(
        xmppClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'wss://chat.example.com:5281/xmpp-websocket?token=f3a9c2e1',
        })
      ).rejects.toThrow('Connection refused')

      vi.mocked(console.warn).mockClear()
      mockXmppClientInstance._emit('disconnect', { clean: false })

      expect(console.warn).toHaveBeenCalledWith(
        '[XMPP] Initial connection failed (clean: false, reason: unknown). Server: wss://chat.example.com:5281'
      )
    })

    it('closes the stream and keeps the reason when the server fails the SCRAM signature check', async () => {
      const socketEnd = vi.fn()
      ;(mockXmppClientInstance as any).socket = { writable: true, end: socketEnd }
      const failure = new ScramServerVerificationError('mismatch', 'SCRAM-SHA-1')
      mockXmppClientInstance.start.mockRejectedValue(failure)

      await expect(xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })).rejects.toBe(failure)

      // The server's side is signed in: the client closes it rather than wait for it.
      expect(mockXmppClientInstance.removeAllListeners).toHaveBeenCalled()
      expect(socketEnd).toHaveBeenCalled()
      expect(mockStores.connection.setError).toHaveBeenLastCalledWith(failure.message, 'unknown')
      vi.mocked(mockStores.connection.setError).mockClear()
      mockClientFactory.mockClear()

      // The close that follows belongs to a cleaned-up client and keeps the reason shown.
      mockXmppClientInstance._emit('disconnect', { clean: true })
      expect(mockStores.connection.setError).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5000)
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    // A server that failed the SCRAM proof must not be retried as if the
    // network had failed: neither through another transport nor by backoff.
    describe('when the server fails the SCRAM proof', () => {
      const failure = new ScramServerVerificationError('mismatch', 'SCRAM-SHA-1')
      const proxyAdapter = () => ({
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      })
      beforeEach(() => {
        mockDiscoverWebSocket.mockResolvedValue('wss://chat.example.com/xmpp')
      })

      it('ends a first sign-in on the direct WebSocket without trying the native proxy', async () => {
        const adapter = proxyAdapter()
        const proxyClient = new XMPPClient({ debug: false, proxyAdapter: adapter })
        bindStoresForTesting(proxyClient, mockStores)
        mockXmppClientInstance.start.mockRejectedValue(failure)
        const firstClient = mockClientFactory.mock.calls.length

        const outcome = proxyClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'chat.example.com',
        }).then(() => null, (error: unknown) => error)
        await vi.advanceTimersByTimeAsync(0)

        expect(await outcome).toBe(failure)
        expect(adapter.startProxy).not.toHaveBeenCalled()
        expect(mockClientFactory.mock.calls.slice(firstClient)).toEqual([
          [expect.objectContaining({ service: 'wss://chat.example.com/xmpp' })],
        ])
        expect((proxyClient.connection as any).getMachineState()).toEqual({ terminal: 'initialFailure' })
        expect(mockStores.connection.setError).toHaveBeenLastCalledWith(failure.message, 'unknown')
      })

      it('ends a saved-session startup with the proof error instead of retrying', async () => {
        mockXmppClientInstance.start.mockRejectedValue(failure)

        const outcome = xmppClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
          autoRetryOnTransientFailure: true,
        }).then(() => null, (error: unknown) => error)
        await vi.advanceTimersByTimeAsync(0)

        expect(await outcome).toBe(failure)
        mockClientFactory.mockClear()
        await vi.advanceTimersByTimeAsync(120_000)
        expect(mockClientFactory).not.toHaveBeenCalled()
        expect((xmppClient.connection as any).getMachineState()).toEqual({ terminal: 'initialFailure' })
        expect(mockStores.connection.setError).toHaveBeenLastCalledWith(failure.message, 'unknown')
      })

      it('stops reconnecting, without the proxy fallback, and keeps the proof error', async () => {
        const adapter = proxyAdapter()
        const proxyClient = new XMPPClient({ debug: false, proxyAdapter: adapter })
        bindStoresForTesting(proxyClient, mockStores)
        const connecting = proxyClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'chat.example.com',
        })
        await vi.advanceTimersByTimeAsync(0)
        mockXmppClientInstance._emit('online')
        await connecting

        mockXmppClientInstance._emit('disconnect', { clean: false })
        const refusingServer = createMockXmppClient()
        refusingServer.start.mockRejectedValue(failure)
        mockClientFactory.mockClear()
        mockClientFactory.mockImplementationOnce(() => refusingServer)
        await vi.advanceTimersByTimeAsync(1000)
        await vi.advanceTimersByTimeAsync(0)

        expect(mockClientFactory).toHaveBeenCalledTimes(1)
        expect(adapter.startProxy).not.toHaveBeenCalled()
        expect((proxyClient.connection as any).getMachineState()).toEqual({ terminal: 'authFailed' })
        expect(mockStores.connection.setError).toHaveBeenLastCalledWith(failure.message, 'unknown')
        await vi.advanceTimersByTimeAsync(120_000)
        expect(mockClientFactory).toHaveBeenCalledTimes(1)
      })
    })

    it('should extract WebSocket close code from CloseEvent reason', async () => {
      // Simulate failed initial connection
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))

      await expect(
        xmppClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
        })
      ).rejects.toThrow('Connection refused')

      vi.mocked(mockStores.connection.setError).mockClear()

      // Simulate disconnect with a CloseEvent-like reason (has code and reason properties)
      mockXmppClientInstance._emit('disconnect', {
        clean: false,
        reason: { code: 1006, reason: '' },
      })

      const errorArg = vi.mocked(mockStores.connection.setError).mock.calls[0][0]
      expect(errorArg).toBe('Connection failed: WebSocket closed (code: 1006)')
    })

    it('should include CloseEvent reason string when present', async () => {
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))

      await expect(
        xmppClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
        })
      ).rejects.toThrow('Connection refused')

      vi.mocked(mockStores.connection.setError).mockClear()

      mockXmppClientInstance._emit('disconnect', {
        clean: false,
        reason: { code: 1008, reason: 'Policy violation' },
      })

      const errorArg = vi.mocked(mockStores.connection.setError).mock.calls[0][0]
      expect(errorArg).toBe('Connection failed: WebSocket closed (code: 1008, Policy violation)')
    })

    it('should surface the enriched bridge close reason (upstream stream-error) on initial failure', async () => {
      // The Rust bridge now encodes the real cause in the close reason instead
      // of a bare "Bridge closed", so the user sees why the server dropped them.
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))

      await expect(
        xmppClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
        })
      ).rejects.toThrow('Connection refused')

      vi.mocked(mockStores.connection.setError).mockClear()

      mockXmppClientInstance._emit('disconnect', {
        clean: true,
        reason: { code: 1000, reason: 'Bridge closed: stream-error host-unknown' },
      })

      const errorArg = vi.mocked(mockStores.connection.setError).mock.calls[0][0]
      // The relayed stream-error condition is surfaced as an actionable message
      // (the connection host serves a different vhost than the JID domain),
      // keeping the raw condition visible but dropping the transport noise.
      expect(errorArg).not.toBeNull()
      expect(errorArg).toContain('host-unknown')
      expect(errorArg!.toLowerCase()).toContain('domain')
      expect(errorArg).not.toContain('WebSocket closed')
    })

    it('should prefer discovered XEP-0156 WebSocket endpoint before proxy for domain server inputs', async () => {
      mockDiscoverWebSocket.mockResolvedValue('wss://discovered.example.com/ws')

      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
      })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({ service: 'wss://discovered.example.com/ws' })
      )
      expect(mockProxyAdapter.startProxy).not.toHaveBeenCalled()

      proxyClient.cancelReconnect()
    })

    it('should use the configured fallback before proxy when discovery advertises nothing', async () => {
      mockDiscoverWebSocket.mockResolvedValue(null)

      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        fallbackWebSocketUrl: 'wss://chat.example.com/xmpp',
      })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({ service: 'wss://chat.example.com/xmpp' })
      )
      expect(mockProxyAdapter.startProxy).not.toHaveBeenCalled()
      expect(mockStores.connection.setConnectionMethod).toHaveBeenCalledWith('websocket')

      proxyClient.cancelReconnect()
    })

    it.each([
      [undefined, 'proxy', null, 'ws://127.0.0.1:12345'],
      ['wss://configured.example/xmpp', 'proxy', null, 'ws://127.0.0.1:12345'],
      [undefined, 'websocket', null, 'wss://example.com'],
      ['wss://configured.example/xmpp', 'websocket', null, 'wss://example.com'],
      [undefined, 'websocket', 'wss://rediscovered.example/xmpp', 'wss://rediscovered.example'],
      ['wss://configured.example/xmpp', 'websocket', 'wss://rediscovered.example/xmpp', 'wss://rediscovered.example'],
    ] as const)('reports the attempted fallback after configured=%s, transport=%s, rediscovered=%s', async (configured, method, rediscovered, logEndpoint) => {
      mockDiscoverWebSocket.mockImplementationOnce(async (_domain, _timeout, report) => {
        report({ endpoints: {}, attempts: [
          { url: 'https://example.com/.well-known/host-meta.json', outcome: 'http-error', status: 503 },
          { url: 'https://example.com/.well-known/host-meta', outcome: 'timeout' },
        ] })
        return null
      })
      if (method === 'websocket') mockDiscoverWebSocket.mockResolvedValueOnce(rediscovered)
      const proxyAdapter = {
        startProxy: method === 'proxy'
          ? vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' })
          : vi.fn().mockRejectedValue(new Error('Proxy startup failed')),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)
      const status = vi.fn()
      proxyClient.subscribe('connection:status', status)
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))
      await expect(proxyClient.connect({
        jid: 'user@example.com', password: 'secret', server: 'example.com', fallbackWebSocketUrl: configured,
      }))
        .rejects.toThrow('Connection refused')
      const resolvedServer = method === 'proxy' ? 'ws://127.0.0.1:12345' : rediscovered ?? 'wss://example.com/ws'
      expect(status).toHaveBeenLastCalledWith({
        status: 'error', error: 'Connection refused', errorKind: 'unknown',
        discoveryFailure: {
          domain: 'example.com', target: method === 'proxy' ? 'example.com' : resolvedServer,
          transport: method === 'proxy' ? 'native-tcp' : 'websocket',
        },
      })
      expect(proxyAdapter.startProxy).toHaveBeenCalledExactlyOnceWith('example.com')
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        `Connection strategy: retrying via ${method} (${logEndpoint})`, 'connection'
      )
      expect(mockClientFactory).toHaveBeenCalledTimes(configured ? 2 : 1)
      if (configured) expect(mockClientFactory).toHaveBeenNthCalledWith(1, expect.objectContaining({ service: configured }))
      expect(mockClientFactory).toHaveBeenLastCalledWith(expect.objectContaining({ service: resolvedServer }))
      expect(mockStores.connection.setConnectionMethod).toHaveBeenLastCalledWith(method)
      proxyClient.cancelReconnect()
    })

    it('should skip default /ws fallback and switch directly to proxy when XEP-0156 has no endpoint', async () => {
      mockDiscoverWebSocket.mockResolvedValue(null)

      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
      })

      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockClientFactory).toHaveBeenCalledTimes(1)
      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({ service: 'ws://127.0.0.1:12345' })
      )
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      expect(mockStores.connection.setConnectionMethod).toHaveBeenCalledWith('proxy')

      proxyClient.cancelReconnect()
    })

    // The ask: the SDK accepts tcp:// and tls:// in any letter case; URI schemes are
    // case-insensitive (RFC 3986).
    it.each([
      ['Tcp://10.0.2.2:25222', 'tcp://10.0.2.2:25222'],
      ['TLS://chat.example.com:5223', 'tls://chat.example.com:5223'],
    ])('should hand the explicit address %s to the proxy with its scheme in lowercase, without discovery', async (server, target) => {
      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({ jid: 'user@example.com', password: 'secret', server })

      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockDiscoverWebSocket).not.toHaveBeenCalled()
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledExactlyOnceWith(target)
      expect(mockClientFactory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ service: 'ws://127.0.0.1:12345' }))

      proxyClient.cancelReconnect()
    })

    it('should skip WebSocket attempts entirely on proxy-capable desktop when skipDiscovery is enabled for a domain', async () => {
      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(mockDiscoverWebSocket).not.toHaveBeenCalled()
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
      expect(mockClientFactory).toHaveBeenCalledWith(
        expect.objectContaining({ service: 'ws://127.0.0.1:12345' })
      )

      proxyClient.cancelReconnect()
    })

    it('should fall back to proxy when direct WebSocket attempt fails', async () => {
      mockDiscoverWebSocket.mockResolvedValue('wss://discovered.example.com/ws')

      const firstClient = createMockXmppClient()
      firstClient.start.mockRejectedValue(new Error('direct websocket failed'))
      const fallbackClient = createMockXmppClient()
      mockClientFactory.mockImplementationOnce(() => firstClient).mockImplementationOnce(() => fallbackClient)

      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
      })

      await vi.advanceTimersByTimeAsync(0)
      expect(mockClientFactory).toHaveBeenCalledTimes(2)
      fallbackClient._emit('online')
      await connectPromise

      expect(mockClientFactory).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ service: 'wss://discovered.example.com/ws' })
      )
      expect(mockClientFactory).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ service: 'ws://127.0.0.1:12345' })
      )
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      expect(mockStores.connection.setConnectionMethod).toHaveBeenCalledWith('proxy')

      proxyClient.cancelReconnect()
    })

    it('should fall back to proxy when direct WebSocket pre-check stalls', async () => {
      mockDiscoverWebSocket.mockResolvedValue('wss://discovered.example.com/ws')

      const stalledClient = createMockXmppClient()
      stalledClient.start.mockReturnValue(new Promise(() => {}))
      const fallbackClient = createMockXmppClient()
      mockClientFactory.mockImplementationOnce(() => stalledClient).mockImplementationOnce(() => fallbackClient)

      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
      })

      await vi.advanceTimersByTimeAsync(DIRECT_WEBSOCKET_PRECHECK_TIMEOUT_MS)
      await vi.advanceTimersByTimeAsync(0)
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      expect(mockClientFactory).toHaveBeenCalledTimes(2)

      fallbackClient._emit('online')
      await connectPromise

      expect(mockClientFactory).toHaveBeenLastCalledWith(
        expect.objectContaining({ service: 'ws://127.0.0.1:12345' })
      )

      proxyClient.cancelReconnect()
    })

    // A password changed while the first sign-in is still in its post-connect
    // setup must survive the pre-check giving up on that setup and signing in
    // again through the proxy.
    it('signs in through the proxy with a password changed during the direct WebSocket pre-check', async () => {
      mockDiscoverWebSocket.mockResolvedValue('wss://discovered.example.com/ws')

      // The server answers the password change but nothing else, so the first
      // session's setup outlasts the pre-check.
      const directClient = createMockXmppClient()
      directClient.iqCaller.request.mockImplementation((iq: { children?: Array<{ attrs?: { xmlns?: string } }> }) =>
        iq.children?.[0]?.attrs?.xmlns === 'jabber:iq:register'
          ? Promise.resolve(createMockElement('iq', { type: 'result' }))
          : new Promise(() => {}))
      const fallbackClient = createMockXmppClient()
      mockClientFactory.mockImplementationOnce(() => directClient).mockImplementationOnce(() => fallbackClient)

      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      void proxyClient.connect({ jid: 'user@example.com', password: 'secret', server: 'example.com' }).catch(() => {})
      await vi.advanceTimersByTimeAsync(0)
      directClient._emit('online', { jid: { toString: () => 'user@example.com/resource' } })
      await vi.advanceTimersByTimeAsync(0)
      await proxyClient.profile.changePassword('newpassword123')

      await vi.advanceTimersByTimeAsync(DIRECT_WEBSOCKET_PRECHECK_TIMEOUT_MS)
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      expect(mockClientFactory).toHaveBeenCalledTimes(2)

      const [options] = mockClientFactory.mock.calls[1] as unknown as [ClientOptions]
      const authenticate = vi.fn().mockResolvedValue(undefined)
      await options.credentials!(authenticate, ['SCRAM-SHA-1', 'PLAIN'], null, { isSecure: () => true })
      expect(authenticate.mock.calls[0][0]).toMatchObject({ password: 'newpassword123' })

      proxyClient.cancelReconnect()
    })

    it('should show firewall hint when proxy mode connection fails with code 1006', async () => {
      // Create a client with proxy adapter (simulating Tauri desktop mode)
      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({
          url: 'ws://127.0.0.1:12345',
        }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      // Start connection — proxy starts successfully but xmpp.js connect fails
      // (simulates firewall blocking the WebView → localhost proxy connection)
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))

      await expect(
        proxyClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'tls://example.com:5223',
          skipDiscovery: true,
        })
      ).rejects.toThrow('Connection refused')

      vi.mocked(mockStores.connection.setError).mockClear()

      // Simulate disconnect with CloseEvent code 1006 (abnormal closure — firewall blocked it)
      mockXmppClientInstance._emit('disconnect', {
        clean: false,
        reason: { code: 1006, reason: '' },
      })

      const errorArg = vi.mocked(mockStores.connection.setError).mock.calls[0][0]
      expect(errorArg).toContain('Unable to reach local proxy')
      expect(errorArg).toContain('firewall')

      proxyClient.cancelReconnect()
    })

    it.each(['ws://127.0.0.1:5443/xmpp', 'ws://[::1]:5443/xmpp'])(
      'treats an explicit loopback WebSocket as a direct transport on reconnect (%s)',
      async (server) => {
        const adapter = {
          startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:22345' }),
          stopProxy: vi.fn().mockResolvedValue(undefined),
        }
        const proxyClient = new XMPPClient({ debug: false, proxyAdapter: adapter })
        bindStoresForTesting(proxyClient, mockStores)
        const connecting = proxyClient.connect({ jid: 'user@example.com', password: 'secret', server })
        await vi.advanceTimersByTimeAsync(0)
        mockXmppClientInstance._emit('online')
        await connecting

        const directRetry = createMockXmppClient()
        directRetry.start.mockRejectedValue(new Error('direct websocket failed'))
        const nativeRetry = createMockXmppClient()
        mockClientFactory.mockImplementationOnce(() => directRetry).mockImplementationOnce(() => nativeRetry)
        mockXmppClientInstance._emit('disconnect', { clean: false })
        await vi.advanceTimersByTimeAsync(1000)
        nativeRetry._emit('online')
        await vi.advanceTimersByTimeAsync(0)

        expect(adapter.startProxy).toHaveBeenCalledExactlyOnceWith('example.com')
        expect(mockClientFactory.mock.calls.slice(-2).map(call => (call as unknown as [ClientOptions])[0].service)).toEqual([
          server, 'ws://127.0.0.1:22345',
        ])
        expect(mockStores.console.addEvent).toHaveBeenCalledWith(
          expect.stringContaining('Reconnect: direct WebSocket failed'), 'connection',
        )
        expect(mockStores.console.addEvent).not.toHaveBeenCalledWith(
          expect.stringContaining('Reconnect: cached proxy endpoint failed'), 'connection',
        )
        proxyClient.cancelReconnect()
      },
    )

    it('does not describe an explicit loopback WebSocket as an unreachable native proxy', async () => {
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: {
        startProxy: vi.fn(), stopProxy: vi.fn().mockResolvedValue(undefined),
      } })
      bindStoresForTesting(proxyClient, mockStores)
      mockXmppClientInstance.start.mockRejectedValue(new Error('Connection refused'))
      await expect(proxyClient.connect({
        jid: 'user@example.com', password: 'secret', server: 'ws://127.0.0.1:5443/xmpp',
      })).rejects.toThrow('Connection refused')
      vi.mocked(mockStores.connection.setError).mockClear()
      mockXmppClientInstance._emit('disconnect', { clean: false, reason: { code: 1006, reason: '' } })
      expect(mockStores.connection.setError).toHaveBeenCalledWith('Connection failed: WebSocket closed (code: 1006)', 'unknown')
      proxyClient.cancelReconnect()
    })

    it('should reuse cached proxy endpoint before refreshing on automatic reconnect', async () => {
      const mockProxyAdapter = {
        startProxy: vi.fn()
          .mockResolvedValueOnce({ url: 'ws://127.0.0.1:12345' })
          .mockResolvedValueOnce({ url: 'ws://127.0.0.1:22345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      // Initial connect uses first proxy URL
      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'tls://example.com:5223',
        skipDiscovery: true,
      })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)

      // Trigger automatic reconnect
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Provide fresh xmpp instance for reconnect attempt
      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)

      await vi.advanceTimersByTimeAsync(1000)
      reconnectClient._emit('online')
      await vi.advanceTimersByTimeAsync(0)

      // Auto-reconnect should reuse the cached proxy URL first.
      expect(mockProxyAdapter.stopProxy).not.toHaveBeenCalled()
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      expect(mockClientFactory).toHaveBeenLastCalledWith(
        expect.objectContaining({ service: 'ws://127.0.0.1:12345' })
      )

      proxyClient.cancelReconnect()
    })

    it('should refresh proxy endpoint when cached proxy reconnect fails', async () => {
      const mockProxyAdapter = {
        startProxy: vi.fn()
          .mockResolvedValueOnce({ url: 'ws://127.0.0.1:12345' })
          .mockResolvedValueOnce({ url: 'ws://127.0.0.1:22345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      // Initial connect uses first proxy URL
      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'tls://example.com:5223',
        skipDiscovery: true,
      })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)

      // Trigger automatic reconnect
      mockXmppClientInstance._emit('disconnect', { clean: false })

      const failedReconnectClient = createMockXmppClient()
      failedReconnectClient.start.mockRejectedValue(
        new Error('Socket disconnected during connection handshake')
      )
      const recoveredReconnectClient = createMockXmppClient()
      mockClientFactory
        .mockImplementationOnce(() => failedReconnectClient)
        .mockImplementationOnce(() => recoveredReconnectClient)

      await vi.advanceTimersByTimeAsync(1000)
      await vi.advanceTimersByTimeAsync(0)

      recoveredReconnectClient._emit('online')
      await vi.advanceTimersByTimeAsync(0)

      expect(mockProxyAdapter.stopProxy).toHaveBeenCalledTimes(1)
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(2)
      expect(mockClientFactory).toHaveBeenLastCalledWith(
        expect.objectContaining({ service: 'ws://127.0.0.1:22345' })
      )

      proxyClient.cancelReconnect()
    })

    it('should fall back to proxy when direct WebSocket reconnect fails on a Tauri install', async () => {
      // Regression for "stuck on reconnect" where a Tauri client that won
      // initial connect on direct WebSocket would retry the same doomed URL
      // forever, never touching the available Rust proxy. After this fix
      // the first reconnect failure flips the client onto the proxy.
      //
      // Uses a server ('chat.example.com') that is intentionally different
      // from the JID domain ('example.com'). If the fallback code fell back
      // to getDomain(jid) instead of the server the user signed in with,
      // startProxy would be called with 'example.com' — asserting the
      // expected 'chat.example.com' proves the sign-in server was kept on
      // the initial direct-WS path.
      mockDiscoverWebSocket.mockResolvedValue('wss://chat.example.com/xmpp')

      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      // Initial connect wins via direct WebSocket (XEP-0156 discovery).
      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'chat.example.com',
      })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Direct-WS initial path should NOT have started the proxy yet.
      expect(mockProxyAdapter.startProxy).not.toHaveBeenCalled()
      expect(mockClientFactory).toHaveBeenLastCalledWith(
        expect.objectContaining({ service: 'wss://chat.example.com/xmpp' })
      )
      expect(mockStores.connection.setConnectionMethod).toHaveBeenLastCalledWith('websocket')

      // Trigger unexpected disconnect — machine → reconnecting.
      vi.mocked(mockStores.console.addEvent).mockClear()
      vi.mocked(mockStores.connection.setConnectionMethod).mockClear()
      mockXmppClientInstance._emit('disconnect', { clean: false })
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      // First reconnect attempt retries the direct-WS URL and fails; the
      // fallback catch block then calls ensureProxy() and retries on the
      // proxy URL, which succeeds.
      const failedDirectClient = createMockXmppClient()
      failedDirectClient.start.mockRejectedValue(new Error('direct websocket still dead'))
      const proxyReconnectClient = createMockXmppClient()
      mockClientFactory
        .mockImplementationOnce(() => failedDirectClient)
        .mockImplementationOnce(() => proxyReconnectClient)

      // Advance past the 1s backoff timer so the waiting substate fires.
      await vi.advanceTimersByTimeAsync(1000)
      // Let the catch block run ensureProxy() and schedule the retry.
      await vi.advanceTimersByTimeAsync(0)

      // Resolve the proxy retry.
      proxyReconnectClient._emit('online')
      await vi.advanceTimersByTimeAsync(0)

      // Proxy was started exactly once — during the fallback.
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      // And it was started with the ORIGINAL user-provided server
      // (proof that the sign-in server was kept on the initial direct-WS path).
      expect(mockProxyAdapter.startProxy).toHaveBeenCalledWith('chat.example.com')

      // The second reconnect attempt used the proxy URL.
      expect(mockClientFactory).toHaveBeenLastCalledWith(
        expect.objectContaining({ service: 'ws://127.0.0.1:12345' })
      )
      expect(mockStores.connection.setConnectionMethod).toHaveBeenCalledWith('proxy')

      // Operator-visible fallback log was emitted.
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('falling back to proxy'),
        'connection'
      )

      proxyClient.cancelReconnect()
    })

    // Intent: switching accounts or servers must not reuse a native proxy
    // listener that still points at the previous account's endpoint when the
    // new account's direct WebSocket fails.
    describe('after an account switch', () => {
      const routesSince = (firstCall: number) => mockClientFactory.mock.calls.slice(firstCall).map((call) => {
        const { username, service } = (call as unknown[])[0] as { username: string; service: string }
        return { username, service }
      })

      it('should start a native proxy for the new account when its direct WebSocket fails', async () => {
        const mockProxyAdapter = {
          startProxy: vi.fn()
            .mockResolvedValueOnce({ url: 'ws://127.0.0.1:12345' })
            .mockResolvedValueOnce({ url: 'ws://127.0.0.1:22345' }),
          stopProxy: vi.fn().mockResolvedValue(undefined),
        }
        const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
        bindStoresForTesting(proxyClient, mockStores)

        const alexConnect = proxyClient.connect({
          jid: 'alex@example.com',
          password: 'alex-secret',
          server: 'tls://alex-server.example:5223',
        })
        await vi.advanceTimersByTimeAsync(0)
        mockXmppClientInstance._emit('online')
        await alexConnect
        expect(mockProxyAdapter.startProxy).toHaveBeenCalledExactlyOnceWith('tls://alex-server.example:5223')
        await proxyClient.disconnect()

        mockDiscoverWebSocket.mockResolvedValue('wss://other.example/ws')
        const bobDirect = createMockXmppClient()
        bobDirect.start.mockRejectedValue(new Error('direct websocket failed'))
        const bobProxy = createMockXmppClient()
        mockClientFactory.mockImplementationOnce(() => bobDirect).mockImplementationOnce(() => bobProxy)
        const bobFirstClient = mockClientFactory.mock.calls.length

        const bobConnect = proxyClient.connect({
          jid: 'bob@other.example',
          password: 'bob-secret',
          server: 'other.example',
        })
        await vi.advanceTimersByTimeAsync(0)
        bobProxy._emit('online')
        await bobConnect

        expect(mockProxyAdapter.startProxy).toHaveBeenLastCalledWith('other.example')
        expect(routesSince(bobFirstClient)).toEqual([
          { username: 'bob', service: 'wss://other.example/ws' },
          { username: 'bob', service: 'ws://127.0.0.1:22345' },
        ])

        proxyClient.cancelReconnect()
      })

      // Bob signs in through an explicit WebSocket URL, which names no native
      // endpoint, so only the endpoint kept with his credentials can tell the
      // fallback which server they belong to.
      it('should fall back to a native proxy for the current account, not the previous one, on reconnect', async () => {
        const mockProxyAdapter = {
          startProxy: vi.fn()
            .mockResolvedValueOnce({ url: 'ws://127.0.0.1:12345' })
            .mockResolvedValueOnce({ url: 'ws://127.0.0.1:22345' }),
          stopProxy: vi.fn().mockResolvedValue(undefined),
        }
        const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
        bindStoresForTesting(proxyClient, mockStores)

        mockDiscoverWebSocket.mockResolvedValueOnce('wss://alex-server.example/ws')
        const alexDirect = createMockXmppClient()
        alexDirect.start.mockRejectedValue(new Error('direct websocket failed'))
        const alexProxy = createMockXmppClient()
        mockClientFactory.mockImplementationOnce(() => alexDirect).mockImplementationOnce(() => alexProxy)
        const alexConnect = proxyClient.connect({
          jid: 'alex@example.com',
          password: 'alex-secret',
          server: 'alex-server.example',
        })
        await vi.advanceTimersByTimeAsync(0)
        alexProxy._emit('online')
        await alexConnect
        expect(mockProxyAdapter.startProxy).toHaveBeenCalledExactlyOnceWith('alex-server.example')
        await proxyClient.disconnect()

        const bobWebSocket = createMockXmppClient()
        mockClientFactory._setInstance(bobWebSocket)
        const bobFirstClient = mockClientFactory.mock.calls.length
        const bobConnect = proxyClient.connect({
          jid: 'bob@other.example',
          password: 'bob-secret',
          server: 'wss://chat.other.example/xmpp',
        })
        await vi.advanceTimersByTimeAsync(0)
        bobWebSocket._emit('online')
        await bobConnect

        bobWebSocket._emit('disconnect', { clean: false })
        const failedDirect = createMockXmppClient()
        failedDirect.start.mockRejectedValue(new Error('direct websocket still dead'))
        const bobProxy = createMockXmppClient()
        mockClientFactory.mockImplementationOnce(() => failedDirect).mockImplementationOnce(() => bobProxy)

        await vi.advanceTimersByTimeAsync(1000)
        await vi.advanceTimersByTimeAsync(0)
        bobProxy._emit('online')
        await vi.advanceTimersByTimeAsync(0)

        expect(mockProxyAdapter.startProxy).toHaveBeenLastCalledWith('other.example')
        expect(routesSince(bobFirstClient)).toEqual([
          { username: 'bob', service: 'wss://chat.other.example/xmpp' },
          { username: 'bob', service: 'wss://chat.other.example/xmpp' },
          { username: 'bob', service: 'ws://127.0.0.1:22345' },
        ])

        proxyClient.cancelReconnect()
      })
    })

    // Reconnect must use the private endpoint while desktop diagnostics retain only its origin.
    it.each([
      ['wss://chat.example.com:5443/tenant-websocket?access_token=fixture-token', 'wss://chat.example.com:5443'],
      ['https://chat.example.com:5443/tenant-websocket?access_token=fixture-token', 'https://chat.example.com:5443'],
    ])('reconnects with the original WebSocket URL but logs only its origin (%s)', async (server, origin) => {
      mockDiscoverWebSocket.mockResolvedValueOnce(server)
      const connect = xmppClient.connect({ jid: 'alex@example.com', password: 'fixture-only', server: 'example.com' })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connect

      const reconnect = createMockXmppClient()
      mockClientFactory.mockImplementationOnce(() => reconnect)
      const log = vi.fn()
      setLogSink(log)
      try {
        const reason = `See https://support.example.com/xmpp; invalid route: ${origin}/private path?access_token=fixture-secret`
        mockXmppClientInstance._emit('disconnect', { clean: false, reason: { code: 1011, reason } })
        await vi.advanceTimersByTimeAsync(1000)
        reconnect._emit('online')
        await vi.advanceTimersByTimeAsync(0)

        expect(mockClientFactory).toHaveBeenLastCalledWith(expect.objectContaining({ service: server }))
        expect(log).toHaveBeenCalledWith(
          'info', `attemptReconnect: new client created, calling start() (${origin})`
        )
        expect(log).toHaveBeenCalledWith(
          'info', `Socket disconnected (clean: false, code: 1011, reason: See https://support.example.com/xmpp; invalid route: ${origin})`
        )
      } finally {
        setLogSink(null)
      }
    })

    // A settled start can reject after the session changed; its HTTPS endpoint is still private.
    it('redacts a late start failure with the retired WebSocket endpoint', async () => {
      const firstServer = 'https://chat.example.com:5443/team/xmpp?access_token=fixture-token'
      mockDiscoverWebSocket.mockResolvedValueOnce(firstServer)
      let rejectStart!: (error: Error) => void
      mockXmppClientInstance.start.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectStart = reject }))
      const first = xmppClient.connect({ jid: 'alex@example.com', password: 'fixture-only', server: 'example.com' })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await first
      await xmppClient.disconnect()

      const next = createMockXmppClient()
      mockClientFactory.mockImplementationOnce(() => next)
      const second = xmppClient.connect({ jid: 'alex@example.com', password: 'fixture-only', server: 'wss://backup.example.com/xmpp' })
      await vi.advanceTimersByTimeAsync(0)
      next._emit('online')
      await second

      const log = vi.fn()
      setLogSink(log)
      try {
        rejectStart(new Error(`Invalid route: ${firstServer}`))
        await vi.advanceTimersByTimeAsync(0)
        expect(log.mock.calls.filter(([, text]) => text.startsWith('Connection start() rejected'))).toEqual([
          ['info', 'Connection start() rejected (resolved=true): Invalid route: https://chat.example.com:5443'],
        ])
      } finally {
        setLogSink(null)
      }
    })

    it('should NOT fall back to proxy on direct-WS reconnect failure when there is no proxy adapter (web mode)', async () => {
      // Regression guard: the new fallback gate requires proxyManager.hasProxy.
      // Without a proxy adapter, a failed direct-WS reconnect should propagate
      // the error to the state machine (which retries with backoff) without
      // any proxy calls. The default xmppClient from beforeEach has no
      // proxyAdapter, which simulates web mode.
      mockDiscoverWebSocket.mockResolvedValue('wss://chat.example.com/xmpp')

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'chat.example.com',
      })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Trigger disconnect; reconnect attempt should fail and simply
      // propagate to CONNECTION_ERROR → reconnecting.waiting.
      mockXmppClientInstance._emit('disconnect', { clean: false })
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      const failedReconnect = createMockXmppClient()
      failedReconnect.start.mockRejectedValue(new Error('direct websocket failed'))
      mockClientFactory._setInstance(failedReconnect)

      await vi.advanceTimersByTimeAsync(1000)
      await vi.advanceTimersByTimeAsync(0)

      // The reconnect attempt's error must have surfaced on the error store
      // (proving we did not swallow it via a fallback attempt).
      const errorCalls = vi.mocked(mockStores.connection.setError).mock.calls.map(c => c[0])
      expect(
        errorCalls.some(err => typeof err === 'string' && err.includes('direct websocket failed'))
      ).toBe(true)

      // And no "falling back to proxy" log was emitted.
      const consoleCalls = vi.mocked(mockStores.console.addEvent).mock.calls.map(c => c[0])
      expect(
        consoleCalls.some(msg => typeof msg === 'string' && msg.includes('falling back to proxy'))
      ).toBe(false)

      xmppClient.cancelReconnect()
    })

    it('should auto-reconnect when connection drops after successful connection', async () => {
      // First, connect successfully
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear to track new calls
      vi.mocked(mockStores.connection.setStatus).mockClear()
      mockClientFactory.mockClear()

      // Simulate unexpected disconnect after successful connection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Should schedule reconnect because we were previously connected
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Connection lost unexpectedly, will reconnect',
        'connection'
      )
    })

    it('should trigger dead-socket recovery on websocket econnerror stream error', async () => {
      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'tls://example.com:5223',
        skipDiscovery: true,
      })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.console.addEvent).mockClear()

      mockXmppClientInstance._emit('error', new Error('websocket econnerror ws://[::1]:42583'))

      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Stream transport error, forcing reconnect recovery',
        'connection'
      )
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('Dead-socket recovery: nudging reconnect immediately'),
        'connection'
      )

      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)
      await vi.advanceTimersByTimeAsync(0)
      expect(mockProxyAdapter.stopProxy).not.toHaveBeenCalled()

      proxyClient.cancelReconnect()
    })

    it('should not restart proxy from stale transport error after manual disconnect', async () => {
      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      const connectPromise = proxyClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'tls://example.com:5223',
        skipDiscovery: true,
      })
      await vi.advanceTimersByTimeAsync(0)
      mockXmppClientInstance._emit('online')
      await connectPromise

      await proxyClient.disconnect()

      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.connection.setReconnectState).mockClear()
      vi.mocked(mockStores.console.addEvent).mockClear()
      vi.mocked(mockProxyAdapter.stopProxy).mockClear()
      mockClientFactory.mockClear()

      // Simulate delayed error from old socket after user-initiated disconnect.
      // With removeAllListeners working, the event never reaches the handler —
      // stale events are blocked at the source (listener removal) rather than
      // at the handler level (state check).
      mockXmppClientInstance._emit('error', new Error('websocket econnerror ws://[::1]:42583'))

      await vi.advanceTimersByTimeAsync(0)

      // Proxy restart remains single-owner: only attemptReconnect() may refresh proxy.
      expect(mockProxyAdapter.stopProxy).not.toHaveBeenCalled()
      expect(mockClientFactory).not.toHaveBeenCalled()
      expect(vi.mocked(mockStores.connection.setStatus).mock.calls.some((c) => c[0] === 'reconnecting')).toBe(false)

      proxyClient.cancelReconnect()
    })

    it('should NOT auto-reconnect on fresh connect() after a previous successful session', async () => {
      // Scenario: User had a successful session, then connection recovery failed,
      // user clicks Connect again. This fresh connect() should NOT auto-reconnect
      // if it fails, because hasEverConnected is reset at the start of connect().

      // Step 1: Connect successfully (sets hasEverConnected = true internally)
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Step 1b: Disconnect so we can call connect() again
      await xmppClient.disconnect()

      // Step 2: Prepare a new client that will fail to start
      const failClient = createMockXmppClient()
      mockClientFactory._setInstance(failClient)
      failClient.start.mockRejectedValue(new Error('Connection refused'))

      await expect(
        xmppClient.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
        })
      ).rejects.toThrow('Connection refused')

      // Clear to track new calls
      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.connection.setError).mockClear()
      mockClientFactory.mockClear()

      // Step 3: Simulate disconnect event from the failed connection
      failClient._emit('disconnect', { clean: false })

      // Should NOT auto-reconnect - this is a fresh login attempt that failed
      const statusCalls = vi.mocked(mockStores.connection.setStatus).mock.calls
      expect(statusCalls.some(c => c[0] === 'reconnecting')).toBe(false)

      // Should set a user-visible error message
      expect(mockStores.connection.setError).toHaveBeenCalled()
      const errorArg = vi.mocked(mockStores.connection.setError).mock.calls[0][0]
      expect(errorArg).toContain('Connection failed')

      // Should log initial connection failure
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Initial connection failed (no auto-reconnect)',
        'connection'
      )
    })
  })

  describe('exponential backoff calculation', () => {
    it('should verify backoff formula: delay = min(1000 * 2^(attempt-1), 120000)', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // The store hears each attempt's target time once per state change; the
      // first report of an attempt is made as its wait is scheduled.
      const scheduledDelays = new Map<number, number>()
      vi.mocked(mockStores.connection.setReconnectState).mockImplementation((attempt, targetTime) => {
        if (targetTime !== null && !scheduledDelays.has(attempt)) scheduledDelays.set(attempt, targetTime - Date.now())
      })

      mockXmppClientInstance._emit('disconnect', { clean: false })
      for (let attempt = 1; attempt < 9; attempt++) {
        const failedAttempt = createMockXmppClient()
        failedAttempt.start.mockRejectedValue(new Error('Connection failed'))
        mockClientFactory.mockImplementationOnce(() => failedAttempt)
        await vi.advanceTimersByTimeAsync(scheduledDelays.get(attempt)!)
        await vi.advanceTimersByTimeAsync(0)
      }

      expect([...scheduledDelays]).toEqual([
        [1, 1000],
        [2, 2000],
        [3, 4000],
        [4, 8000],
        [5, 16000],
        [6, 32000],
        [7, 64000],
        [8, 120000],
        [9, 120000],
      ])
    })
  })

  describe('built-in xmpp.js reconnection', () => {
    it('should call reconnect.stop() on client creation', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Verify that xmpp.js built-in reconnect was disabled
      expect(mockXmppClientInstance.reconnect.stop).toHaveBeenCalled()
    })

    it('should call reconnect.stop() on reconnection attempt', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Reset to track new calls
      mockXmppClientInstance.reconnect.stop.mockClear()

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Create new mock client for reconnection
      mockXmppClientInstance = createMockXmppClient()
      mockClientFactory._setInstance(mockXmppClientInstance)

      // Advance timer to trigger reconnect
      await vi.advanceTimersByTimeAsync(1000)

      // Verify reconnect.stop() was called on the new client
      expect(mockXmppClientInstance.reconnect.stop).toHaveBeenCalled()
    })
  })

  describe('disconnect edge cases', () => {
    it('should clear credentials on disconnect', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Verify connected
      expect(xmppClient.isConnected()).toBe(true)

      // Disconnect
      await xmppClient.disconnect()

      // Try to trigger reconnection via offline event - should NOT reconnect
      // because credentials are cleared
      mockClientFactory.mockClear()
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Advance timers - no reconnection should happen
      await vi.advanceTimersByTimeAsync(5000)
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    it('should ignore stale post-disconnect econnerror without triggering reconnect', async () => {
      // First connect
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Manual disconnect transitions machine to disconnected and nulls active client.
      await xmppClient.disconnect()

      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.connection.setReconnectState).mockClear()
      vi.mocked(mockStores.console.addEvent).mockClear()
      mockClientFactory.mockClear()

      // Late stale transport error/disconnect from old socket.
      // With removeAllListeners working, these events never reach the handler —
      // stale events are blocked at the source (listener removal after disconnect).
      mockXmppClientInstance._emit('error', new Error('websocket econnerror ws://[::1]:42583'))
      mockXmppClientInstance._emit('disconnect', {
        clean: false,
        reason: { code: 1006, reason: 'ECONNERROR' },
      })

      await vi.advanceTimersByTimeAsync(5000)

      // Must not re-enter reconnect flow from stale events after manual disconnect.
      const statusCalls = vi.mocked(mockStores.connection.setStatus).mock.calls
      expect(statusCalls.some((call) => call[0] === 'reconnecting')).toBe(false)
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    it('should handle disconnect when already disconnected', async () => {
      // Disconnect without connecting first - should not throw
      await expect(xmppClient.disconnect()).resolves.not.toThrow()
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('disconnected')
    })

    it('should not reject disconnect when writing the stream close fails', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // An open xmpp.js stream whose WebSocket refuses the send, as one still connecting does.
      // xmpp.js's WebSocket catches the send error and reports it to the write callback a microtask later.
      const socketEnd = vi.fn()
      Object.assign(mockXmppClientInstance, {
        status: 'online',
        footer: () => '<close xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>',
        footerElement: () => undefined,
        socket: {
          writable: true,
          write: (_data: string, done: (err?: Error) => void) => {
            void Promise.resolve().then(() => done(new Error('InvalidStateError')))
          },
          end: socketEnd,
        },
      })

      await expect(xmppClient.disconnect()).resolves.not.toThrow()
      expect(socketEnd).toHaveBeenCalled()
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('disconnected')
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Disconnect warning: stream close was not sent (InvalidStateError)',
        'error',
      )
    })

    it('should force-close transport on disconnect', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Provide explicit transport hooks so we can assert force cleanup happened
      const removeAllListeners = vi.fn()
      const socketEnd = vi.fn()
      ;(mockXmppClientInstance as any).removeAllListeners = removeAllListeners
      ;(mockXmppClientInstance as any).socket = { writable: true, end: socketEnd }

      await xmppClient.disconnect()

      expect(removeAllListeners).toHaveBeenCalled()
      expect(socketEnd).toHaveBeenCalled()
    })

    it('should set status before closing the client to prevent race conditions', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Track the order of calls
      const callOrder: string[] = []
      vi.mocked(mockStores.connection.setStatus).mockImplementation((status) => {
        callOrder.push(`setStatus:${status}`)
      })
      ;(mockXmppClientInstance as any).socket = {
        writable: true,
        end: () => { callOrder.push('socket:end') },
      }

      // Disconnect
      await xmppClient.disconnect()

      // Verify setStatus('disconnected') was called BEFORE the transport was closed
      const disconnectedIndex = callOrder.indexOf('setStatus:disconnected')
      const socketEndIndex = callOrder.indexOf('socket:end')
      expect(socketEndIndex).toBeGreaterThan(-1)
      expect(disconnectedIndex).toBeLessThan(socketEndIndex)
    })
  })

  describe('reconnection attempt counter', () => {
    it('should increase delay with each failed reconnection attempt', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear to track new calls
      vi.mocked(mockStores.connection.setReconnectState).mockClear()

      // First disconnect - attempt 1
      mockXmppClientInstance._emit('disconnect', { clean: false })
      expect(mockStores.connection.setReconnectState).toHaveBeenCalledWith(1, Date.now() + 1000)

      // Simulate failed reconnect by making start() reject
      mockXmppClientInstance = createMockXmppClient()
      mockXmppClientInstance.start = vi.fn().mockRejectedValue(new Error('Connection failed'))
      mockClientFactory._setInstance(mockXmppClientInstance)

      // Clear and advance to trigger the reconnect attempt (which will fail)
      vi.mocked(mockStores.connection.setReconnectState).mockClear()
      await vi.advanceTimersByTimeAsync(1000)

      // Allow the rejected promise to be handled
      await vi.advanceTimersByTimeAsync(0)

      // Second attempt should have 2s delay
      expect(mockStores.connection.setReconnectState).toHaveBeenCalledWith(2, Date.now() + 2000)
    })

    it('should reset attempt counter on successful reconnection', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Create new mock for reconnection
      mockXmppClientInstance = createMockXmppClient()
      mockClientFactory._setInstance(mockXmppClientInstance)

      // Advance timer and successfully reconnect
      await vi.advanceTimersByTimeAsync(1000)
      mockXmppClientInstance._emit('online')

      // Give time for the reconnect promise to resolve
      await vi.advanceTimersByTimeAsync(100)

      // Verify reconnect state was reset
      expect(mockStores.connection.setReconnectState).toHaveBeenCalledWith(0, null)
    })
  })

  describe('post-reconnect actions', () => {
    it('should send presence after successful reconnection', async () => {
      slowDownDigest()

      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear send calls
      mockXmppClientInstance.send.mockClear()

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Create new mock for reconnection
      mockXmppClientInstance = createMockXmppClient()
      mockClientFactory._setInstance(mockXmppClientInstance)

      // Advance timer and successfully reconnect
      await vi.advanceTimersByTimeAsync(1000)
      mockXmppClientInstance._emit('online')

      // Presence follows the caps hash, which settles in real time: simulated time cannot
      // bring it about, so wait for the send itself.
      await vi.waitFor(() => {
        const sendCalls = mockXmppClientInstance.send.mock.calls
        const presenceCall = sendCalls.find((call: any[]) => call[0]?.name === 'presence')
        expect(presenceCall).toBeDefined()
      })
    })

    it('should request roster after new session (not SM resume)', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Create new mock for reconnection
      mockXmppClientInstance = createMockXmppClient()
      mockClientFactory._setInstance(mockXmppClientInstance)

      // Mock iqCaller.request to return an empty roster response
      mockXmppClientInstance.iqCaller.request.mockResolvedValue(
        createMockElement('iq', { type: 'result' }, [
          { name: 'query', attrs: { xmlns: 'jabber:iq:roster' }, children: [] }
        ])
      )

      // Advance timer and successfully reconnect (new session, not SM resume)
      await vi.advanceTimersByTimeAsync(1000)
      mockXmppClientInstance._emit('online')

      // Give time for async operations
      await vi.advanceTimersByTimeAsync(100)

      // Should have requested roster via sendIQ (iqCaller.request)
      const iqCalls = mockXmppClientInstance.iqCaller.request.mock.calls
      const rosterCall = iqCalls.find((call: any[]) => {
        const stanza = call[0]
        return stanza?.name === 'iq' &&
               stanza?.attrs?.type === 'get' &&
               stanza?.children?.some((c: any) => c?.attrs?.xmlns === 'jabber:iq:roster')
      })
      expect(rosterCall).toBeDefined()
    })

    it('should reset all presence on new session', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear calls
      vi.mocked(mockStores.roster.resetAllPresence).mockClear()

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Create new mock for reconnection
      mockXmppClientInstance = createMockXmppClient()
      mockClientFactory._setInstance(mockXmppClientInstance)

      // Advance timer and successfully reconnect (new session)
      await vi.advanceTimersByTimeAsync(1000)
      mockXmppClientInstance._emit('online')

      // Give time for async operations
      await vi.advanceTimersByTimeAsync(100)

      // Should have reset presence (for fresh state from new session)
      expect(mockStores.roster.resetAllPresence).toHaveBeenCalled()
    })

    it('should NOT call bulk preview refresh on connect (MAM is lazy)', async () => {
      // Regression test: We removed bulk preview refresh on connect because:
      // - Conversations: Preview updates when opened (lazy MAM) or when new messages arrive
      // - Rooms: Preview is fetched on room join (room:joined event)
      // This avoids the flood of 300+ MAM queries that occurred on every reconnect

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      // Give time for async operations
      await vi.advanceTimersByTimeAsync(100)

      // MAM preview refresh methods should NOT have been called
      // Check that no MAM queries were sent for preview refresh
      const sendCalls = mockXmppClientInstance.send.mock.calls
      const mamPreviewQueries = sendCalls.filter((call: any) => {
        const stanza = call[0]
        // MAM preview queries would be IQ stanzas with MAM namespace
        // targeting the user's archive for multiple conversations
        if (stanza?.name !== 'iq' || stanza?.attrs?.type !== 'set') return false
        const queryChild = stanza?.children?.find((c: any) =>
          c?.attrs?.xmlns === 'urn:xmpp:mam:2' && c?.name === 'query'
        )
        // Preview queries use max=1 to get just the last message
        if (!queryChild) return false
        const setChild = queryChild?.children?.find((c: any) => c?.name === 'set')
        const maxChild = setChild?.children?.find((c: any) => c?.name === 'max')
        return maxChild?.children?.[0] === '1'
      })

      // No bulk preview queries should be sent on connect
      expect(mamPreviewQueries).toHaveLength(0)
    })

    it('should reset MAM states on new session so history is re-fetched', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear calls
      vi.mocked(mockStores.chat.resetMAMStates).mockClear()

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Create new mock for reconnection
      mockXmppClientInstance = createMockXmppClient()
      mockClientFactory._setInstance(mockXmppClientInstance)

      // Advance timer and successfully reconnect (new session)
      await vi.advanceTimersByTimeAsync(1000)
      mockXmppClientInstance._emit('online')

      // Give time for async operations
      await vi.advanceTimersByTimeAsync(100)

      // Should have reset MAM states so conversations re-fetch history
      // (messages may have arrived while disconnected)
      expect(mockStores.chat.resetMAMStates).toHaveBeenCalled()
    })

    it('should NOT reset MAM states on SM resumption', async () => {
      // Connect with SM state
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        smState: { id: 'sm-123', inbound: 3, outbound: 0 },
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear calls
      vi.mocked(mockStores.chat.resetMAMStates).mockClear()

      // Trigger reconnection
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Create new mock for reconnection
      mockXmppClientInstance = createMockXmppClient()
      mockClientFactory._setInstance(mockXmppClientInstance)

      // Advance timer and successfully resume via SM
      await vi.advanceTimersByTimeAsync(1000)
      // Emit the SM 'resumed' event instead of 'online'
      mockXmppClientInstance._emitSM('resumed')

      // Give time for async operations
      await vi.advanceTimersByTimeAsync(100)

      // Should NOT reset MAM states on SM resumption — the server replays
      // undelivered stanzas, so no MAM catchup is needed
      expect(mockStores.chat.resetMAMStates).not.toHaveBeenCalled()
    })

  })

  describe('resource conflict handling', () => {
    it('should detect resource conflict from error message', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear previous calls
      vi.mocked(mockStores.events.addSystemNotification).mockClear()
      vi.mocked(mockStores.console.addEvent).mockClear()

      // Simulate resource conflict error
      mockXmppClientInstance._emit('error', new Error('conflict'))

      // Should log the conflict
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Disconnected: Resource conflict (another client connected)',
        'error'
      )

      // Should add system notification
      expect(mockStores.events.addSystemNotification).toHaveBeenCalledWith(
        'resource-conflict',
        'Session Replaced',
        expect.stringContaining('Another client connected')
      )
    })

    it('should not auto-reconnect after resource conflict', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear previous calls
      vi.mocked(mockStores.connection.setStatus).mockClear()

      // Simulate resource conflict error followed by offline
      mockXmppClientInstance._emit('error', new Error('conflict'))
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Should set status to error (not reconnecting) — terminal state
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('error')

      // Should set error message
      expect(mockStores.connection.setError).toHaveBeenCalledWith('Session replaced by another client', 'unknown')

      // Advance timers - no reconnect should be scheduled
      await vi.advanceTimersByTimeAsync(5000)

      // Should NOT have attempted to create a new client for reconnection
      // The factory should not have been called after the conflict
      const factoryCalls = mockClientFactory.mock.calls.length
      expect(factoryCalls).toBe(1) // Only the initial connection
    })

    it('should not trigger reconnect from stale disconnect after resource conflict', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear previous calls
      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.console.addEvent).mockClear()

      // Simulate conflict: the error handler transitions to terminal.conflict
      // and clears credentials
      mockXmppClientInstance._emit('error', new Error('conflict'))

      // Now simulate a stale disconnect from the old client.
      // In the real scenario, this.xmpp was already replaced by a new connection,
      // so the disconnect comes from a stale client.
      ;(xmppClient.connection as any).xmpp = null

      mockXmppClientInstance._emit('disconnect', { clean: true })

      // The stale disconnect recovery should NOT fire SOCKET_DIED because
      // the machine is in terminal.conflict state
      expect(mockStores.console.addEvent).not.toHaveBeenCalledWith(
        'Socket closed from stale client while connected, forcing reconnect recovery',
        'connection'
      )

      // Should not have transitioned to reconnecting
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')

      // Advance timers — no reconnect should fire
      await vi.advanceTimersByTimeAsync(10_000)
      const factoryCalls = mockClientFactory.mock.calls.length
      expect(factoryCalls).toBe(1) // Only the initial connection
    })

    it('should detect auth error from error message', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear previous calls
      vi.mocked(mockStores.console.addEvent).mockClear()
      vi.mocked(mockStores.connection.setStatus).mockClear()

      // Simulate auth error followed by offline
      mockXmppClientInstance._emit('error', new Error('not-authorized'))
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Should log the auth error
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Disconnected: Authentication error',
        'error'
      )

      // Should set status to error
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('error')

      // Should set error message
      expect(mockStores.connection.setError).toHaveBeenCalledWith('Authentication failed', 'auth')
    })

    it('should not classify stanza type=auth errors as auth stream failures', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear previous calls
      vi.mocked(mockStores.console.addEvent).mockClear()
      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.connection.setError).mockClear()

      // Simulate an IQ error payload that contains error type="auth"
      // but is unrelated to stream authentication.
      mockXmppClientInstance._emit(
        'error',
        new Error('<iq type="error"><error type="auth"><forbidden/></error></iq>')
      )
      mockXmppClientInstance._emit('disconnect', { clean: false })

      expect(mockStores.console.addEvent).not.toHaveBeenCalledWith(
        'Disconnected: Authentication error',
        'error'
      )
      expect(mockStores.connection.setError).not.toHaveBeenCalledWith('Authentication failed')
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
    })

    it('should still reconnect on normal disconnection', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear previous calls
      vi.mocked(mockStores.connection.setStatus).mockClear()

      // Simulate normal disconnection (no error before offline)
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Should set status to reconnecting
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      // Should have logged reconnect intent
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Connection lost unexpectedly, will reconnect',
        'connection'
      )
    })

    it('should not trigger reconnect from stale disconnect after auth error', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Clear previous calls
      vi.mocked(mockStores.connection.setStatus).mockClear()
      vi.mocked(mockStores.console.addEvent).mockClear()

      // Auth error → terminal.authFailed
      mockXmppClientInstance._emit('error', new Error('not-authorized'))

      // Stale disconnect from the old client
      ;(xmppClient.connection as any).xmpp = null
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Should NOT have triggered reconnect recovery
      expect(mockStores.console.addEvent).not.toHaveBeenCalledWith(
        'Socket closed from stale client while connected, forcing reconnect recovery',
        'connection'
      )
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
    })

    it('should skip handleDeadSocket when in terminal state', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Trigger conflict → terminal.conflict
      mockXmppClientInstance._emit('error', new Error('conflict'))

      // Clear calls
      vi.mocked(mockStores.console.addEvent).mockClear()
      vi.mocked(mockStores.connection.setStatus).mockClear()

      // Call handleDeadSocket (e.g., from a stale econnerror)
      xmppClient.connection.handleDeadSocket({ source: 'test' })

      // Should be skipped
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Dead-socket recovery skipped: machine in terminal state',
        'connection'
      )
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
    })
  })

  describe('isConnected', () => {
    it('should return false when not connected', () => {
      expect(xmppClient.isConnected()).toBe(false)
    })

    it('should return true after successful connection', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(xmppClient.isConnected()).toBe(true)
    })
  })

  describe('getJid', () => {
    it('should return null when not connected', () => {
      expect(xmppClient.getJid()).toBeNull()
    })

    it('should return JID after connection', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(xmppClient.getJid()).toBe('user@example.com')
    })
  })

  describe('event emitter', () => {
    it('should emit online event on connection', async () => {
      const onlineHandler = vi.fn()
      getInternalSurfaceForTesting(xmppClient).on('online', onlineHandler)

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(onlineHandler).toHaveBeenCalled()
    })

    it('should allow unsubscribing from events', async () => {
      const handler = vi.fn()
      const unsubscribe = getInternalSurfaceForTesting(xmppClient).on('online', handler)

      // Unsubscribe before connecting
      unsubscribe()

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      expect(handler).not.toHaveBeenCalled()
    })
  })

  describe('bookmark autojoin', () => {
    it('should join rooms marked with autojoin after fresh connection', async () => {
      // Mock iqCaller to return bookmarks with autojoin rooms
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const firstChild = iq.children?.[0]
        const xmlns = firstChild?.attrs?.xmlns

        // Return autojoin bookmarks for PubSub query
        if (xmlns === 'http://jabber.org/protocol/pubsub') {
          const items = firstChild.children?.find((c: any) => c.name === 'items')
          if (items?.attrs?.node === 'urn:xmpp:bookmarks:1') {
            return createMockElement('iq', { type: 'result' }, [
              {
                name: 'pubsub',
                attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
                children: [
                  {
                    name: 'items',
                    attrs: { node: 'urn:xmpp:bookmarks:1' },
                    children: [
                      {
                        name: 'item',
                        attrs: { id: 'room1@conference.example.org' },
                        children: [
                          {
                            name: 'conference',
                            attrs: { xmlns: 'urn:xmpp:bookmarks:1', name: 'Room 1', autojoin: 'true' },
                            children: [{ name: 'nick', text: 'testnick' }],
                          },
                        ],
                      },
                      {
                        name: 'item',
                        attrs: { id: 'room2@conference.example.org' },
                        children: [
                          {
                            name: 'conference',
                            attrs: { xmlns: 'urn:xmpp:bookmarks:1', name: 'Room 2', autojoin: 'false' },
                            children: [{ name: 'nick', text: 'testnick' }],
                          },
                        ],
                      },
                      {
                        name: 'item',
                        attrs: { id: 'room3@conference.example.org' },
                        children: [
                          {
                            name: 'conference',
                            attrs: { xmlns: 'urn:xmpp:bookmarks:1', name: 'Room 3', autojoin: 'true' },
                            children: [{ name: 'nick', text: 'testnick' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ])
          }
        }

        // Return empty disco#info
        if (xmlns === 'http://jabber.org/protocol/disco#info') {
          return createMockElement('iq', { type: 'result' }, [
            { name: 'query', attrs: { xmlns }, children: [] }
          ])
        }

        // Default empty result
        return createMockElement('iq', { type: 'result' }, [])
      })

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      // Allow async operations to complete
      await vi.advanceTimersByTimeAsync(100)

      // Verify that presence was sent to autojoin rooms (room1 and room3, not room2)
      const sendCalls = mockXmppClientInstance.send.mock.calls
      const mucPresences = sendCalls.filter((call: any) => {
        const stanza = call[0]
        return stanza?.name === 'presence' &&
               stanza?.attrs?.to?.includes('@conference.example.org/')
      })

      // Should have sent presence to room1 and room3 (autojoin=true)
      expect(mucPresences.length).toBeGreaterThanOrEqual(2)

      const joinedRooms = mucPresences.map((call: any) => call[0].attrs.to.split('/')[0])
      expect(joinedRooms).toContain('room1@conference.example.org')
      expect(joinedRooms).toContain('room3@conference.example.org')
      expect(joinedRooms).not.toContain('room2@conference.example.org')
    })

    it('should rejoin non-autojoin rooms AND join autojoin bookmarks on reconnect', async () => {
      // Mock iqCaller to return autojoin bookmarks
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const firstChild = iq.children?.[0]
        const xmlns = firstChild?.attrs?.xmlns

        if (xmlns === 'http://jabber.org/protocol/pubsub') {
          const items = firstChild.children?.find((c: any) => c.name === 'items')
          if (items?.attrs?.node === 'urn:xmpp:bookmarks:1') {
            return createMockElement('iq', { type: 'result' }, [
              {
                name: 'pubsub',
                attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
                children: [
                  {
                    name: 'items',
                    attrs: { node: 'urn:xmpp:bookmarks:1' },
                    children: [
                      {
                        name: 'item',
                        attrs: { id: 'autojoin@conference.example.org' },
                        children: [
                          {
                            name: 'conference',
                            attrs: { xmlns: 'urn:xmpp:bookmarks:1', name: 'Autojoin Room', autojoin: 'true' },
                            children: [{ name: 'nick', text: 'testnick' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ])
          }
        }

        if (xmlns === 'http://jabber.org/protocol/disco#info') {
          return createMockElement('iq', { type: 'result' }, [
            { name: 'query', attrs: { xmlns }, children: [] }
          ])
        }

        return createMockElement('iq', { type: 'result' }, [])
      })

      // Simulate previously active rooms in the store
      mockStores.room.joinedRooms = vi.fn().mockReturnValue([
        { jid: 'active@conference.example.org', nickname: 'user', joined: true }
      ])

      // Reconnect scenario: previouslyJoinedRooms contains a non-autojoin room
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        previouslyJoinedRooms: [{ jid: 'active@conference.example.org', nickname: 'user', autojoin: false }],
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      await vi.advanceTimersByTimeAsync(100)

      // Should have rejoined BOTH the previously active room AND the autojoin bookmark
      const sendCalls = mockXmppClientInstance.send.mock.calls
      const mucPresences = sendCalls.filter((call: any) => {
        const stanza = call[0]
        return stanza?.name === 'presence' &&
               stanza?.attrs?.to?.includes('@conference.example.org/')
      })

      const joinedRooms = mucPresences.map((call: any) => call[0].attrs.to.split('/')[0])

      // Should rejoin previously active non-autojoin room
      expect(joinedRooms).toContain('active@conference.example.org')
      // Should ALSO join autojoin bookmark room (both are joined on reconnect)
      expect(joinedRooms).toContain('autojoin@conference.example.org')
    })

    it('should not double-join a room that is in both previouslyJoinedRooms and autojoin bookmarks', async () => {
      // This tests the case where a room was previously joined but is ALSO an autojoin bookmark
      // (e.g., the autojoin flag was changed on another client)
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const firstChild = iq.children?.[0]
        const xmlns = firstChild?.attrs?.xmlns

        if (xmlns === 'http://jabber.org/protocol/pubsub') {
          const items = firstChild.children?.find((c: any) => c.name === 'items')
          if (items?.attrs?.node === 'urn:xmpp:bookmarks:1') {
            return createMockElement('iq', { type: 'result' }, [
              {
                name: 'pubsub',
                attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
                children: [
                  {
                    name: 'items',
                    attrs: { node: 'urn:xmpp:bookmarks:1' },
                    children: [
                      {
                        name: 'item',
                        // Same JID as in previouslyJoinedRooms but now with autojoin=true
                        attrs: { id: 'shared@conference.example.org' },
                        children: [
                          {
                            name: 'conference',
                            attrs: { xmlns: 'urn:xmpp:bookmarks:1', name: 'Shared Room', autojoin: 'true' },
                            children: [{ name: 'nick', text: 'testnick' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ])
          }
        }

        if (xmlns === 'http://jabber.org/protocol/disco#info') {
          return createMockElement('iq', { type: 'result' }, [
            { name: 'query', attrs: { xmlns }, children: [] }
          ])
        }

        return createMockElement('iq', { type: 'result' }, [])
      })

      // previouslyJoinedRooms has the room with autojoin: false (stale data)
      // but the current bookmark has autojoin: true
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        previouslyJoinedRooms: [{ jid: 'shared@conference.example.org', nickname: 'user', autojoin: false }],
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise
      await vi.advanceTimersByTimeAsync(100)

      // Count MUC presence stanzas to shared@conference.example.org
      const sendCalls = mockXmppClientInstance.send.mock.calls
      const mucPresences = sendCalls.filter((call: any) => {
        const stanza = call[0]
        return stanza?.name === 'presence' &&
               stanza?.attrs?.to?.startsWith('shared@conference.example.org/')
      })

      // Should only join once (via autojoin logic), not twice
      expect(mucPresences.length).toBe(1)
    })

    it('should not autojoin when bookmarks have no autojoin rooms', async () => {
      // Mock iqCaller to return bookmarks without autojoin
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const firstChild = iq.children?.[0]
        const xmlns = firstChild?.attrs?.xmlns

        if (xmlns === 'http://jabber.org/protocol/pubsub') {
          const items = firstChild.children?.find((c: any) => c.name === 'items')
          if (items?.attrs?.node === 'urn:xmpp:bookmarks:1') {
            return createMockElement('iq', { type: 'result' }, [
              {
                name: 'pubsub',
                attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
                children: [
                  {
                    name: 'items',
                    attrs: { node: 'urn:xmpp:bookmarks:1' },
                    children: [
                      {
                        name: 'item',
                        attrs: { id: 'noautojoin@conference.example.org' },
                        children: [
                          {
                            name: 'conference',
                            attrs: { xmlns: 'urn:xmpp:bookmarks:1', name: 'No Autojoin', autojoin: 'false' },
                            children: [{ name: 'nick', text: 'testnick' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ])
          }
        }

        if (xmlns === 'http://jabber.org/protocol/disco#info') {
          return createMockElement('iq', { type: 'result' }, [
            { name: 'query', attrs: { xmlns }, children: [] }
          ])
        }

        return createMockElement('iq', { type: 'result' }, [])
      })

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance._emit('online')
      await connectPromise

      await vi.advanceTimersByTimeAsync(100)

      // Should NOT have sent any MUC presence
      const sendCalls = mockXmppClientInstance.send.mock.calls
      const mucPresences = sendCalls.filter((call: any) => {
        const stanza = call[0]
        return stanza?.name === 'presence' &&
               stanza?.attrs?.to?.includes('@conference.example.org/')
      })

      expect(mucPresences).toHaveLength(0)
    })
  })

  describe('whenSentAcknowledged', () => {
    async function connectWithQueue(queue: unknown[]) {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise
      Object.assign(mockXmppClientInstance.streamManagement, { enabled: true, outbound_q: queue })
    }
    function track(promise: Promise<void>) {
      const state = { done: false }
      void promise.then(() => { state.done = true })
      return state
    }

    it('resolves at once without a session', async () => {
      const state = track(xmppClient.whenSentAcknowledged())
      await vi.advanceTimersByTimeAsync(0)
      expect(state.done).toBe(true)
    })

    it('resolves at once when every sent stanza is acknowledged', async () => {
      await connectWithQueue([])
      const state = track(xmppClient.whenSentAcknowledged())
      await vi.advanceTimersByTimeAsync(0)
      expect(state.done).toBe(true)
    })

    it('waits for the acknowledgement of the last sent stanza', async () => {
      const queue = [{ stanza: 'first' }, { stanza: 'second' }]
      await connectWithQueue(queue)
      const state = track(xmppClient.whenSentAcknowledged())

      queue.shift()
      mockXmppClientInstance._emitSM('ack', 'first')
      await vi.advanceTimersByTimeAsync(0)
      expect(state.done).toBe(false)

      queue.shift()
      mockXmppClientInstance._emitSM('ack', 'second')
      await vi.advanceTimersByTimeAsync(0)
      expect(state.done).toBe(true)
    })

    it('stops waiting when the session ends', async () => {
      await connectWithQueue([{ stanza: 'pending' }])
      const state = track(xmppClient.whenSentAcknowledged())
      await vi.advanceTimersByTimeAsync(0)
      expect(state.done).toBe(false)

      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)
      expect(state.done).toBe(true)
    })
  })

  describe('getStreamManagementState caching', () => {
    it('should return null when no SM state exists', () => {
      // No connection, no cache
      const smState = xmppClient.getStreamManagementState()
      expect(smState).toBeNull()
    })

    it('should return live SM state when xmpp client is connected', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Set up SM state on the mock client
      mockXmppClientInstance.streamManagement = {
        id: 'sm-session-123',
        inbound: 42,
        enabled: true,
        outbound: 0,
        on: vi.fn(),
      }

      mockXmppClientInstance._emit('online')
      await connectPromise

      const smState = xmppClient.getStreamManagementState()
      expect(smState).toMatchObject({
        id: 'sm-session-123',
        inbound: 42,
      })
    })

    it('should return cached SM state when xmpp client becomes unavailable', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Set up SM state on the mock client
      mockXmppClientInstance.streamManagement = {
        id: 'sm-session-456',
        inbound: 10,
        enabled: true,
        outbound: 0,
        on: vi.fn(),
      }

      mockXmppClientInstance._emit('online')
      await connectPromise

      // First call populates the cache
      const smState1 = xmppClient.getStreamManagementState()
      expect(smState1).toMatchObject({
        id: 'sm-session-456',
        inbound: 10,
      })

      // Simulate socket death - SM becomes unavailable
      mockXmppClientInstance.streamManagement = null as any

      // Should return cached state
      const smState2 = xmppClient.getStreamManagementState()
      expect(smState2).toMatchObject({
        id: 'sm-session-456',
        inbound: 10,
      })
    })

    it('should clear cached SM state on manual disconnect', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Set up SM state on the mock client
      mockXmppClientInstance.streamManagement = {
        id: 'sm-session-789',
        inbound: 5,
        enabled: true,
        outbound: 0,
        on: vi.fn(),
      }

      mockXmppClientInstance._emit('online')
      await connectPromise

      // Populate the cache
      const smState1 = xmppClient.getStreamManagementState()
      expect(smState1).not.toBeNull()

      // Disconnect clears the cache
      await xmppClient.disconnect()

      // SM state should be null after disconnect
      const smState2 = xmppClient.getStreamManagementState()
      expect(smState2).toBeNull()
    })

    it('should update cache with latest SM state on each call', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      mockXmppClientInstance.streamManagement = {
        id: 'sm-session-abc',
        inbound: 1,
        enabled: true,
        outbound: 0,
        on: vi.fn(),
      }

      mockXmppClientInstance._emit('online')
      await connectPromise

      // First call
      const smState1 = xmppClient.getStreamManagementState()
      expect(smState1?.inbound).toBe(1)

      // Update inbound counter (simulating received stanzas)
      mockXmppClientInstance.streamManagement.inbound = 15

      // Second call should return updated state
      const smState2 = xmppClient.getStreamManagementState()
      expect(smState2?.inbound).toBe(15)

      // Simulate socket death
      mockXmppClientInstance.streamManagement = null as any

      // Should return the last cached state (inbound: 15)
      const smState3 = xmppClient.getStreamManagementState()
      expect(smState3?.inbound).toBe(15)
    })
  })

  describe('Joined room persistence', () => {
    it('should load joined rooms from storage and pass to handleConnectionSuccess', async () => {
      // Use real timers for this test since we need async storage to resolve
      vi.useRealTimers()

      const storedJoinedRooms = [
        { jid: 'stored-room@conference.example.com', nickname: 'storedUser', autojoin: false },
      ]

      // Create storage adapter that returns stored session state with joined rooms
      // SM state is fresh (within 10 min) so it and joined rooms should be used
      const mockStorageAdapter = {
        getSessionState: vi.fn().mockResolvedValue({
          smId: 'valid-sm-id',
          smInbound: 10,
          resource: 'test-resource',
          timestamp: Date.now() - 5 * 60 * 1000, // 5 minutes ago (valid)
          joinedRooms: storedJoinedRooms,
        }),
        setSessionState: vi.fn(),
        clearSessionState: vi.fn(),
      }

      const clientWithStorage = new XMPPClient({ debug: false, storageAdapter: mockStorageAdapter })
      bindStoresForTesting(clientWithStorage, mockStores)

      // Set up IQ handler to return empty bookmarks
      mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: any) => {
        const firstChild = iq.children?.[0]
        const xmlns = firstChild?.attrs?.xmlns

        if (xmlns === 'http://jabber.org/protocol/pubsub') {
          const items = firstChild.children?.find((c: any) => c.name === 'items')
          if (items?.attrs?.node === 'urn:xmpp:bookmarks:1') {
            return createMockElement('iq', { type: 'result' }, [
              {
                name: 'pubsub',
                attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
                children: [
                  { name: 'items', attrs: { node: 'urn:xmpp:bookmarks:1' }, children: [] }
                ],
              },
            ])
          }
        }

        if (xmlns === 'http://jabber.org/protocol/disco#info') {
          return createMockElement('iq', { type: 'result' }, [
            { name: 'query', attrs: { xmlns }, children: [] }
          ])
        }

        return createMockElement('iq', { type: 'result' }, [])
      })

      // Connect - should load joined rooms from storage
      const connectPromise = clientWithStorage.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Small delay to let storage load happen
      await new Promise(resolve => setTimeout(resolve, 10))

      mockXmppClientInstance._emit('online')
      await connectPromise

      // Wait for async operations to complete
      await new Promise(resolve => setTimeout(resolve, 100))

      // Should have joined the room from storage
      const sendCalls = mockXmppClientInstance.send.mock.calls
      const mucPresences = sendCalls.filter((call: any) => {
        const stanza = call[0]
        return stanza?.name === 'presence' &&
               stanza?.attrs?.to?.includes('stored-room@conference.example.com')
      })

      expect(mucPresences.length).toBe(1)

      // Restore fake timers for other tests
      vi.useFakeTimers()
    })
  })

  describe('notifySystemState', () => {
    beforeEach(async () => {
      // Set up a connected client for these tests
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'wss://example.com/ws',
      })
      mockXmppClientInstance._emit('online')
      await connectPromise
      mockStores.connection.getStatus.mockReturnValue('online')
      // Clear mocks after connection setup
      mockStores.connection.setStatus.mockClear()
      mockStores.console.addEvent.mockClear()
      mockXmppClientInstance.send.mockClear()
    })

    it('should verify connection on "awake" state when online', async () => {
      // Add SM to enable verification
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      // Simulate SM ack response when send is called
      mockXmppClientInstance.send.mockImplementationOnce(() => {
        setTimeout(() => {
          const ackNonza = createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' })
          mockXmppClientInstance._emit('nonza', ackNonza)
        }, 10)
        return Promise.resolve()
      })

      const notifyPromise = xmppClient.notifySystemState('awake')
      await vi.runAllTimersAsync()
      await notifyPromise

      // Should have entered verifying state (status stays 'online', isVerifying flag set)
      expect(mockStores.connection.setIsVerifying).toHaveBeenCalledWith(true)
      // Should have logged the verification
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('awake'),
        'connection'
      )
    })

    it('should NOT verify connection on "visible" state when online', async () => {
      await xmppClient.notifySystemState('visible')

      // Should NOT enter verifying state
      expect(mockStores.connection.setIsVerifying).not.toHaveBeenCalledWith(true)
      // Should NOT send any SM request (send was cleared after connection setup)
      expect(mockXmppClientInstance.send).not.toHaveBeenCalled()
    })

    it('should trigger reconnect on "visible" state when reconnecting', async () => {
      // Put the connection machine into reconnecting state by simulating a dead socket
      // The machine is in connected.healthy after the connect above — SOCKET_DIED
      // transitions it to reconnecting.waiting
      xmppClient.connectionActor.send({ type: 'SOCKET_DIED' })

      await xmppClient.notifySystemState('visible')

      // Should log the event
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('visible'),
        'connection'
      )
    })

    it('should skip verification and reconnect immediately when sleep exceeds SM timeout', async () => {
      // Sleep duration of 15 minutes (exceeds 10 min SM timeout)
      const fifteenMinutesMs = 15 * 60 * 1000

      await xmppClient.notifySystemState('awake', fifteenMinutesMs)

      // Should NOT verify (no SM request sent for verification)
      expect(mockStores.connection.setIsVerifying).not.toHaveBeenCalledWith(true)
      // Should trigger reconnect
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
      // Should log that we're reconnecting immediately
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('exceeds SM timeout'),
        'connection'
      )
    })

    it('should verify connection when sleep is under SM timeout', async () => {
      // Add SM to enable verification
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      // Simulate SM ack response when send is called
      mockXmppClientInstance.send.mockImplementationOnce(() => {
        setTimeout(() => {
          const ackNonza = createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' })
          mockXmppClientInstance._emit('nonza', ackNonza)
        }, 10)
        return Promise.resolve()
      })

      // Sleep duration of 5 minutes (under 10 min SM timeout)
      const fiveMinutesMs = 5 * 60 * 1000

      const notifyPromise = xmppClient.notifySystemState('awake', fiveMinutesMs)
      await vi.runAllTimersAsync()
      await notifyPromise

      // Should verify (isVerifying flag set)
      expect(mockStores.connection.setIsVerifying).toHaveBeenCalledWith(true)
    })

    it('should coalesce concurrent "awake" notifications into a single handler run', async () => {
      // Regression: overlapping wake signals (Tauri system-did-wake, deferred
      // wake, JS heartbeat time-gap, visibility/focus) arriving during the
      // async verifyConnection() window previously produced overlapping
      // cleanupClient + attemptReconnect sequences, saturating the React
      // render loop and hanging the webview. handleAwake() now single-flights.
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      // Block SM verification so the first handler stays in-flight.
      mockXmppClientInstance.send.mockImplementation(() => {
        setTimeout(() => {
          const ackNonza = createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' })
          mockXmppClientInstance._emit('nonza', ackNonza)
        }, 50)
        return Promise.resolve()
      })

      mockStores.console.addEvent.mockClear()

      // Fire 3 overlapping wake signals — they must coalesce.
      const p1 = xmppClient.notifySystemState('awake')
      const p2 = xmppClient.notifySystemState('awake')
      const p3 = xmppClient.notifySystemState('awake')

      await vi.runAllTimersAsync()
      await Promise.all([p1, p2, p3])

      // Only ONE verification should have been logged, not three.
      const verifyingEvents = mockStores.console.addEvent.mock.calls.filter(
        ([msg]) => typeof msg === 'string' && msg.includes('verifying connection')
      )
      expect(verifyingEvents).toHaveLength(1)

      // Coalesce log line must be present at least twice (for p2 and p3).
      // (It is only logged through logInfo, not the console store — assert via
      // the single verifying-connection call above, which is the observable
      // side effect of single-flighting.)
    })

    it('should allow a new handleAwake run after the previous one completes', async () => {
      // The in-flight guard must clear on completion so subsequent real wake
      // events (a later sleep→wake cycle) are handled normally.
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }
      mockXmppClientInstance.send.mockImplementation(() => {
        setTimeout(() => {
          const ackNonza = createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' })
          mockXmppClientInstance._emit('nonza', ackNonza)
        }, 10)
        return Promise.resolve()
      })

      // First wake — completes normally.
      const first = xmppClient.notifySystemState('awake')
      await vi.runAllTimersAsync()
      await first

      mockStores.console.addEvent.mockClear()

      // Second wake — must not be swallowed by a stale in-flight promise.
      const second = xmppClient.notifySystemState('awake')
      await vi.runAllTimersAsync()
      await second

      const verifyingEvents = mockStores.console.addEvent.mock.calls.filter(
        ([msg]) => typeof msg === 'string' && msg.includes('verifying connection')
      )
      expect(verifyingEvents).toHaveLength(1)
    })
  })

  // ── Wake-from-sleep reconnection regression tests ─────────────────────────
  // These tests verify the fixes for the 30-second freeze that occurred when
  // reconnecting after system wake. The root causes were:
  // 1. Missing disconnect handler in setupConnectionHandlers (30s hang)
  // 2. Stale this.xmpp reference after unexpected disconnect
  // 3. No mutex on concurrent attemptReconnect calls

  describe('wake-from-sleep reconnection', () => {
    beforeEach(async () => {
      // Set up a connected client with SM enabled
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise
      mockStores.connection.getStatus.mockReturnValue('online')
      mockStores.connection.setStatus.mockClear()
      mockStores.console.addEvent.mockClear()
      mockClientFactory.mockClear()
    })

    it('should not hang when new socket disconnects during XMPP handshake', async () => {
      // Simulate unexpected disconnect (bridge died during sleep)
      mockXmppClientInstance._emit('disconnect', { clean: true, reason: { code: 1000, reason: 'Bridge closed' } })

      // Reconnect timer scheduled (attempt 1, 1s delay)
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      // Prepare new mock client for reconnect attempt
      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)

      // Advance timer to trigger reconnect
      await vi.advanceTimersByTimeAsync(1000)

      // New client should have been created
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // Simulate: new WebSocket connects but XMPP server TCP connect fails,
      // so proxy closes the WebSocket immediately. Neither 'online' nor 'error'
      // fires — only 'disconnect'. Without Fix 1, this would hang for 30s.
      reconnectClient._emit('disconnect', { clean: false })

      // Allow error handling to propagate
      await vi.advanceTimersByTimeAsync(0)

      // Should have logged the handshake disconnect as a failure
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('Socket disconnected during connection handshake'),
        'error'
      )

      // Should schedule another reconnect attempt (not stuck forever)
      expect(mockStores.connection.setReconnectState).toHaveBeenCalledWith(2, expect.any(Number))
    })

    it('should clean up client and retry when reconnect attempt times out', async () => {
      // Simulate unexpected disconnect to enter reconnecting state
      mockXmppClientInstance._emit('disconnect', { clean: false })
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      // Prepare new mock client for reconnect attempt
      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)

      // Advance timer to trigger reconnect attempt
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // Simulate: SASL auth succeeds but resource binding hangs.
      // Neither 'online' nor 'error' nor 'disconnect' fires.
      // The RECONNECT_ATTEMPT_TIMEOUT_MS should catch this.

      // Verify the client is still referenced before timeout
      expect((xmppClient.connection as any).xmpp).toBe(reconnectClient)

      // Advance past the reconnect attempt timeout
      mockClientFactory.mockClear()
      mockStores.connection.setReconnectState.mockClear()
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      // Client should have been cleaned up (nulled) by the timeout handler
      expect((xmppClient.connection as any).xmpp).toBeNull()

      // Should have logged the timeout
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('timed out'),
        'error'
      )

      // Should schedule another reconnect attempt (machine → waiting → attempting)
      expect(mockStores.connection.setReconnectState).toHaveBeenCalledWith(
        expect.any(Number),
        expect.any(Number)
      )

      // Prepare another client for the retry
      const retryClient = createMockXmppClient()
      mockClientFactory._setInstance(retryClient)
      mockClientFactory.mockClear()

      // Advance timer to trigger the retry attempt
      await vi.advanceTimersByTimeAsync(5000)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
    })

    it('should not fire stale events from timed-out client after cleanup', async () => {
      // Simulate disconnect to enter reconnecting state
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Prepare client for reconnect attempt
      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)

      // Trigger reconnect attempt
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // Advance past timeout — client is cleaned up
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)
      expect((xmppClient.connection as any).xmpp).toBeNull()

      // Now simulate the stale client belatedly firing 'online'
      // (e.g., resource binding finally completed after timeout).
      // Since listeners were stripped by cleanupClient/forceDestroyClient,
      // this should NOT cause a CONNECTION_SUCCESS on the state machine.
      mockStores.connection.setStatus.mockClear()
      reconnectClient._emit('online')

      // The machine should still be in reconnecting (not connected)
      // because the stale 'online' event was stripped by cleanup
      const statusCalls = vi.mocked(mockStores.connection.setStatus).mock.calls
      expect(statusCalls.some(c => c[0] === 'online')).toBe(false)
    })

    it('should null xmpp reference on unexpected disconnect to prevent stale operations', async () => {
      // Add SM to enable verification path
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      // Start wake verification (sends SM <r/> request)
      // Don't resolve SM ack — simulate dead socket
      mockXmppClientInstance.send.mockImplementationOnce(() => {
        // Send succeeds (buffered) but no ack will come
        return Promise.resolve()
      })

      const notifyPromise = xmppClient.notifySystemState('awake')

      // Before verify timeout, the bridge close frame arrives
      mockXmppClientInstance._emit('disconnect', { clean: true, reason: { code: 1000, reason: 'Bridge closed' } })

      // The disconnect handler should have:
      // 1. Sent SOCKET_DIED to machine
      // 2. Nulled this.xmpp (Fix 2)
      // 3. Started reconnect timer
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      // Complete the verify (it should return false quickly since xmpp is now null)
      // Without Fix 2, the verify would hang for 10s waiting for SM ack on dead socket.
      // With Fix 2, xmpp is null so verify returns false immediately.
      await vi.advanceTimersByTimeAsync(0)
      await notifyPromise

      // The reconnect timer should be running (not stuck in verification loop)
      // Verify by advancing timer and confirming a reconnect attempt is made.
      // After wake, attemptReconnect adds a network settle delay from
      // computeNetworkSettleMs (2s default when no sleep duration is known).
      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)
      await vi.advanceTimersByTimeAsync(3000)
      expect(mockClientFactory).toHaveBeenCalled()
    })

    it('should ignore stale disconnect without triggering reconnect', async () => {
      // Simulate the race: internal xmpp ref was already replaced/nulled,
      // but the old socket disconnect event arrives while machine is connected.
      ;(xmppClient.connection as any).xmpp = null

      vi.mocked(mockStores.connection.setStatus).mockClear()

      mockXmppClientInstance._emit('disconnect', {
        clean: false,
        reason: { code: 1006, reason: 'ECONNERROR' },
      })

      // Stale disconnect should be logged and ignored — no reconnect triggered.
      // In every real code path, the machine has already transitioned out of
      // `connected` before any stale disconnect arrives (SOCKET_DIED is sent
      // synchronously before forceDestroyClient strips listeners).
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
    })

    it('should schedule reconnect after SM verify timeout without disconnect event', async () => {
      // Add SM to enable verification path
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      // Simulate a silent dead socket:
      // <r/> send succeeds (buffered) but no <a/> ever comes back.
      mockXmppClientInstance.send.mockImplementation(() => Promise.resolve())

      // Prepare reconnect client before timer fires
      const reconnectClient = createMockXmppClient()
      mockClientFactory.mockClear()
      mockClientFactory._setInstance(reconnectClient)

      const notifyPromise = xmppClient.notifySystemState('awake')

      // Wake verification timeout is 15s (WAKE_VERIFY_TIMEOUT_MS)
      await vi.advanceTimersByTimeAsync(15_000)
      await notifyPromise

      // Timeout should transition to reconnecting and arm backoff timer
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Verification failed, reconnecting',
        'connection'
      )
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      // First reconnect attempt uses 1s delay
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
    })

    describe('return to the foreground', () => {
      const fifteenMinutesMs = 15 * 60 * 1000

      function silentDeadSocket() {
        mockXmppClientInstance.streamManagement = {
          id: 'sm-123',
          inbound: 5,
          outbound: 0,
          enabled: true,
          on: vi.fn(),
        }
        // <r/> is buffered but no <a/> ever comes back.
        mockXmppClientInstance.send.mockImplementation(() => Promise.resolve())
        mockClientFactory.mockClear()
        mockClientFactory._setInstance(createMockXmppClient())
      }

      it('reconnects as soon as the short check fails', async () => {
        silentDeadSocket()

        const notifyPromise = xmppClient.notifySystemState('foreground', 60_000)
        await vi.advanceTimersByTimeAsync(FOREGROUND_VERIFY_TIMEOUT_MS)
        await notifyPromise

        expect(mockStores.console.addEvent).toHaveBeenCalledWith('Verification failed, reconnecting', 'connection')
        expect(mockClientFactory).toHaveBeenCalledTimes(1)
        expect(mockStores.console.addEvent).not.toHaveBeenCalledWith(
          expect.stringContaining('for network to settle'),
          'connection',
        )
      })

      it('still waits for the patient check after a system sleep', async () => {
        silentDeadSocket()

        const notifyPromise = xmppClient.notifySystemState('awake', 60_000)
        await vi.advanceTimersByTimeAsync(FOREGROUND_VERIFY_TIMEOUT_MS)

        expect(mockClientFactory).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(WAKE_VERIFY_TIMEOUT_MS)
        await notifyPromise
      })

      it('reconnects at once when the absence outlasted the resume window', async () => {
        mockClientFactory.mockClear()
        mockClientFactory._setInstance(createMockXmppClient())

        await xmppClient.notifySystemState('foreground', fifteenMinutesMs)
        await vi.advanceTimersByTimeAsync(0)

        expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
        expect(mockClientFactory).toHaveBeenCalledTimes(1)
      })

      it('leaves a system wake past the resume window to the backoff timer', async () => {
        mockClientFactory.mockClear()
        mockClientFactory._setInstance(createMockXmppClient())

        await xmppClient.notifySystemState('awake', fifteenMinutesMs)
        await vi.advanceTimersByTimeAsync(0)

        expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
        expect(mockClientFactory).not.toHaveBeenCalled()
      })
    })

    it('should prevent concurrent reconnect attempts via state-machine sequencing', async () => {
      // Trigger unexpected disconnect to enter reconnecting state
      mockXmppClientInstance._emit('disconnect', { clean: false })
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      // Prepare mock client for reconnect
      const reconnectClient = createMockXmppClient()
      // Make start() hang (simulate slow connection)
      reconnectClient.start = vi.fn().mockReturnValue(new Promise(() => {}))
      mockClientFactory._setInstance(reconnectClient)

      // Advance timer to trigger first reconnect attempt
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // Now call nudgeReconnect() while the first attempt is still in progress
      // (simulates app becoming visible while reconnecting). The machine ignores
      // TRIGGER_RECONNECT in `reconnecting.attempting`, so this must be a no-op.
      mockClientFactory.mockClear()
      xmppClient.nudgeReconnect()

      // No second reconnect attempt should start while machine stays in attempting.
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    it('should allow repeated reconnect nudges after "still online" short-circuit', async () => {
      // Force the defensive online short-circuit path in attemptReconnect()
      ;(mockXmppClientInstance as any).status = 'online'

      // First immediate reconnect short-circuits
      xmppClient.connectionActor.send({ type: 'SOCKET_DIED' })
      xmppClient.nudgeReconnect()
      await vi.advanceTimersByTimeAsync(0)

      // A second nudge should still run through attempting, not get stuck.
      vi.mocked(mockStores.console.addEvent).mockClear()
      xmppClient.connectionActor.send({ type: 'SOCKET_DIED' })
      xmppClient.nudgeReconnect()
      await vi.advanceTimersByTimeAsync(0)

      expect(mockStores.console.addEvent).toHaveBeenCalled()
      expect(mockStores.console.addEvent).not.toHaveBeenCalledWith(
        'Reconnect attempt already in progress, skipping',
        'connection'
      )
    })

    it('should run reconnect success recovery when short-circuiting on an already-online transport', async () => {
      ;(mockXmppClientInstance as any).status = 'online'
      mockXmppClientInstance.send.mockClear()
      vi.mocked(mockStores.roster.resetAllPresence).mockClear()
      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        {
          jid: 'fluux-messenger@conference.process-one.net',
          nickname: 'Mickaël',
          joined: true,
          autojoin: false,
        } as any,
      ])

      const connectionModule = xmppClient.connection as any
      const reconnectSubstateSpy = vi.spyOn(connectionModule, 'isReconnectingSubstate').mockReturnValue(true)
      await connectionModule.attemptReconnect()
      reconnectSubstateSpy.mockRestore()

      expect(mockStores.roster.resetAllPresence).toHaveBeenCalled()
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Connection still online - cancelling reconnect attempt',
        'connection'
      )

      const rejoinPresence = mockXmppClientInstance.send.mock.calls.find((call: any[]) => {
        const stanza = call[0]
        return stanza?.name === 'presence' &&
          stanza?.attrs?.to === 'fluux-messenger@conference.process-one.net/Mickaël'
      })
      expect(rejoinPresence).toBeDefined()
    })

    it('should handle full overnight sleep sequence (bridge closed hours ago)', async () => {
      // Step 1: Bridge watchdog closes connection during sleep
      // The WebSocket close frame is queued (JS runtime is suspended)
      // Step 2: System wakes — both the close frame and wake event arrive

      // Simulate the close frame arriving first (within same tick as wake)
      mockXmppClientInstance._emit('disconnect', { clean: true, reason: { code: 1000, reason: 'Bridge closed' } })

      // Machine enters reconnecting state
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')

      // Prepare mock for reconnect BEFORE calling notifySystemState,
      // because the WAKE event fires attemptReconnect() synchronously via
      // the state-machine subscription.
      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)

      // Now the wake event fires with a long sleep duration (8 hours).
      // Since we're already in reconnecting state, handleAwake sends WAKE
      // to the machine, which transitions waiting → attempting.
      const eightHoursMs = 8 * 60 * 60 * 1000
      await xmppClient.notifySystemState('awake', eightHoursMs)

      // Should log the immediate reconnect trigger
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('triggering immediate reconnect'),
        'connection'
      )

      // Allow the async attemptReconnect to progress (cleanupClient, createXmppClient, start).
      // After wake, attemptReconnect adds a network settle delay from
      // computeNetworkSettleMs (2s default when no sleep duration is known).
      await vi.advanceTimersByTimeAsync(3000)

      // The WAKE event should have started attemptReconnect
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // Simulate successful reconnection on the new client
      reconnectClient._emit('online')
      await vi.advanceTimersByTimeAsync(100)

      // Machine should have received CONNECTION_SUCCESS → connected.healthy
      const statusCalls = vi.mocked(mockStores.connection.setStatus).mock.calls.map(c => c[0])
      expect(statusCalls).toContain('online')
    })

    it('should abort SM ack verification immediately when socket disconnects', async () => {
      // Add SM for verification path
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      // Mock send to succeed (buffered) but never get an ack
      mockXmppClientInstance.send.mockImplementation(() => Promise.resolve())

      // Start verification
      const verifyPromise = xmppClient.verifyConnection()

      // Socket disconnects during verification (bridge closed)
      mockXmppClientInstance._emit('disconnect', { clean: true })

      // Verification should resolve false immediately (not wait 10s)
      const startTime = Date.now()
      const result = await verifyPromise
      const elapsed = Date.now() - startTime

      expect(result).toBe(false)
      // Should resolve nearly instantly, not after the 10s timeout
      expect(elapsed).toBeLessThan(1000)
    })
  })

  describe('SM state preservation on dead socket', () => {
    beforeEach(async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise
      mockStores.connection.getStatus.mockReturnValue('online')
    })

    it('should capture SM state into cache before nulling xmpp on unexpected disconnect', () => {
      // Simulate SM being enabled with valid state
      mockXmppClientInstance.streamManagement.id = 'sm-abc123'
      mockXmppClientInstance.streamManagement.enabled = true
      mockXmppClientInstance.streamManagement.inbound = 42

      // Trigger unexpected disconnect — the disconnect handler captures SM state
      // before nulling xmpp and scheduling reconnect
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // SM state should be preserved via cache and accessible after socket death
      const smState = xmppClient.getStreamManagementState()
      expect(smState).not.toBeNull()
      expect(smState?.id).toBe('sm-abc123')
      expect(smState?.inbound).toBe(42)
    })

    it('should return null SM state when SM was never enabled', () => {
      // SM id stays null (default)
      mockXmppClientInstance._emit('disconnect', { clean: false })

      const smState = xmppClient.getStreamManagementState()
      expect(smState).toBeNull()
    })
  })

  describe('SM nonza-based cache population', () => {
    it('should populate SM cache when <enabled/> nonza is received', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Simulate SM being enabled at xmpp.js level (sets sm.id)
      mockXmppClientInstance.streamManagement.id = 'sm-new-session'
      mockXmppClientInstance.streamManagement.enabled = true
      mockXmppClientInstance.streamManagement.inbound = 0

      // Fire <enabled/> nonza (this is what the server sends)
      const enabledNonza = createMockElement('enabled', {
        xmlns: 'urn:xmpp:sm:3',
        id: 'sm-new-session',
        max: '600',
      })
      mockXmppClientInstance._emit('nonza', enabledNonza)

      // Then fire online to complete connection
      mockXmppClientInstance._emit('online')
      await connectPromise

      // SM state should be cached now
      const smState = xmppClient.getStreamManagementState()
      expect(smState).not.toBeNull()
      expect(smState?.id).toBe('sm-new-session')
    })

    it('should populate SM cache when <resumed/> nonza is received', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Simulate SM resume at xmpp.js level
      mockXmppClientInstance.streamManagement.id = 'sm-resumed-session'
      mockXmppClientInstance.streamManagement.enabled = true
      mockXmppClientInstance.streamManagement.inbound = 15

      // Fire <resumed/> nonza
      const resumedNonza = createMockElement('resumed', {
        xmlns: 'urn:xmpp:sm:3',
        previd: 'sm-resumed-session',
        h: '15',
      })
      mockXmppClientInstance._emit('nonza', resumedNonza)
      await connectPromise

      // SM state should be cached
      const smState = xmppClient.getStreamManagementState()
      expect(smState).not.toBeNull()
      expect(smState?.id).toBe('sm-resumed-session')
    })

    // Regression: connecting with a hydrated smState must set sm.outbound BEFORE
    // xmpp.js's ackQueue could run, so that `<resumed h=N/>` against an empty
    // in-memory queue iterates zero times instead of crashing on item.stanza.
    // See Connection.hydrateStreamManagement + xmpp.js stream-management#1119.
    it('should hydrate sm.outbound before resume so ackQueue runs 0 iterations', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
        smState: { id: 'sm-resume-42', inbound: 9, outbound: 17 },
      })

      // Flush connect()'s async setup (server resolution + attemptConnection) so
      // hydrateStreamManagement has run by the time we inspect the mock.
      await vi.advanceTimersByTimeAsync(0)

      // Hydration is what sets sm.outbound = 17 — the server's expected h value
      // on <resumed/>. xmpp.js would otherwise find outbound=0 on a fresh client
      // and iterate 17 times over an empty queue, crashing on item.stanza.
      expect(mockXmppClientInstance.streamManagement.id).toBe('sm-resume-42')
      expect(mockXmppClientInstance.streamManagement.inbound).toBe(9)
      expect(mockXmppClientInstance.streamManagement.outbound).toBe(17)

      // Simulate xmpp.js's ackQueue against an empty outbound_q on resume:
      // `for (let i = 0; i < +h - sm.outbound; i++) sm.outbound_q.shift().stanza`
      // With hydration, h=17 and sm.outbound=17 → 0 iterations, no shift, no crash.
      const smMock = mockXmppClientInstance.streamManagement as unknown as {
        outbound: number
      }
      const serverH = 17
      const simulateAckQueue = () => {
        const emptyQ: Array<{ stanza: unknown }> = []
        for (let i = 0; i < serverH - smMock.outbound; i++) {
          const item = emptyQ.shift()
          smMock.outbound++
          void (item as { stanza: unknown }).stanza
        }
      }
      expect(simulateAckQueue).not.toThrow()
      expect(smMock.outbound).toBe(17)

      // Finish the resume handshake and confirm the cache reflects it.
      mockXmppClientInstance.streamManagement.enabled = true
      const resumedNonza = createMockElement('resumed', {
        xmlns: 'urn:xmpp:sm:3',
        previd: 'sm-resume-42',
        h: '17',
      })
      mockXmppClientInstance._emit('nonza', resumedNonza)
      await connectPromise

      const cached = xmppClient.getStreamManagementState()
      expect(cached).toMatchObject({ id: 'sm-resume-42', inbound: 9, outbound: 17 })
    })

    it('should preserve SM state through dead-socket → reconnect cycle', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Simulate SM enable: xmpp.js sets sm.id, then server sends <enabled/>
      mockXmppClientInstance.streamManagement.id = 'sm-cycle-test'
      mockXmppClientInstance.streamManagement.enabled = true
      mockXmppClientInstance.streamManagement.inbound = 0

      const enabledNonza = createMockElement('enabled', {
        xmlns: 'urn:xmpp:sm:3',
        id: 'sm-cycle-test',
        max: '600',
      })
      mockXmppClientInstance._emit('nonza', enabledNonza)
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Simulate receiving some stanzas (inbound counter advances)
      mockXmppClientInstance.streamManagement.inbound = 25

      // Socket dies unexpectedly
      mockStores.connection.getStatus.mockReturnValue('online')
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // SM state should survive: captured by handleDeadSocket from live client
      const smState = xmppClient.getStreamManagementState()
      expect(smState).not.toBeNull()
      expect(smState?.id).toBe('sm-cycle-test')
      expect(smState?.inbound).toBe(25)
    })

    it('hands unacknowledged stanzas to the next client, even through a failed attempt', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      const queueOf = (client: MockXmppClient) => client.streamManagement as unknown as {
        outbound: number
        outbound_q: Array<{ stanza: unknown }>
      }
      const firstClient = mockXmppClientInstance
      firstClient.streamManagement.id = 'sm-queue-test'
      firstClient.streamManagement.enabled = true
      firstClient._emit('nonza', createMockElement('enabled', { xmlns: 'urn:xmpp:sm:3', id: 'sm-queue-test', max: '600' }))
      firstClient._emit('online')
      await connectPromise

      // One stanza acknowledged, one still waiting when the socket dies.
      const waiting = { stanza: createMockElement('message', { id: 'lost-1', to: 'bob@example.com', type: 'chat' }) }
      queueOf(firstClient).outbound = 1
      queueOf(firstClient).outbound_q = [waiting]
      const failedAttempt = createMockXmppClient()
      queueOf(failedAttempt).outbound_q = []
      failedAttempt.start = vi.fn().mockRejectedValue(new Error('socket closed during handshake'))
      mockClientFactory._setInstance(failedAttempt)
      mockStores.connection.getStatus.mockReturnValue('online')
      firstClient._emit('disconnect', { clean: false })
      await vi.advanceTimersToNextTimerAsync()
      await vi.waitFor(() => expect(failedAttempt.start).toHaveBeenCalled())
      expect(queueOf(failedAttempt).outbound_q).toEqual([waiting])

      // The next attempt still gets it, at the acknowledged count.
      const retry = createMockXmppClient()
      queueOf(retry).outbound_q = []
      mockClientFactory._setInstance(retry)
      await vi.advanceTimersToNextTimerAsync()
      await vi.waitFor(() => expect(retry.start).toHaveBeenCalled())

      expect(retry.streamManagement.id).toBe('sm-queue-test')
      expect(retry.streamManagement.outbound).toBe(1)
      expect(queueOf(retry).outbound_q).toEqual([waiting])
    })

    // Review finding: an encrypted room message a new session leaves unconfirmed is never
    // resent as it was; its text goes back to the room so it can be sent after fresh checks.
    it('offers back the text of an encrypted room message when the next session is new', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      const queueOf = (client: MockXmppClient) => client.streamManagement as unknown as {
        outbound: number
        outbound_q: Array<{ stanza: unknown }>
      }
      const firstClient = mockXmppClientInstance
      firstClient.streamManagement.id = 'sm-room-test'
      firstClient.streamManagement.enabled = true
      firstClient._emit('nonza', createMockElement('enabled', { xmlns: 'urn:xmpp:sm:3', id: 'sm-room-test', max: '600' }))
      firstClient._emit('online')
      await connectPromise
      const retryRequired = vi.fn()
      xmppClient.subscribe('room:omemo-retry-required', retryRequired)

      const sealed = createMockElement('message', { id: 'room-1', to: 'team@conference.example.com', type: 'groupchat' },
        [{ name: 'encrypted', attrs: { xmlns: 'urn:xmpp:omemo:2' } }])
      rememberQueuedRoomText(sealed, 'private words')
      queueOf(firstClient).outbound = 1
      queueOf(firstClient).outbound_q = [{ stanza: sealed }]
      const next = createMockXmppClient()
      queueOf(next).outbound_q = []
      mockClientFactory._setInstance(next)
      mockStores.connection.getStatus.mockReturnValue('online')
      firstClient._emit('disconnect', { clean: false })
      await vi.advanceTimersToNextTimerAsync()
      await vi.waitFor(() => expect(next.start).toHaveBeenCalled())
      expect(retryRequired).not.toHaveBeenCalled()

      // The server does not resume the old session and enables a new one.
      next._emit('nonza', createMockElement('enabled', { xmlns: 'urn:xmpp:sm:3', id: 'sm-room-new', max: '600' }))

      expect(retryRequired).toHaveBeenCalledOnce()
      expect(retryRequired).toHaveBeenCalledWith({ roomJid: 'team@conference.example.com', id: 'room-1', body: 'private words' })
    })
  })

  // Regression: SASL2 inline SM resumption (XEP-0388 + XEP-0198).
  // When ejabberd negotiates SM resumption inline inside the SASL2 <success>
  // element, xmpp.js does NOT emit a top-level <resumed/> nonza and does NOT
  // emit the 'online' event. Only sm.emit("resumed") fires on the SM plugin.
  // Before the fix, Connection.ts only listened for 'online' and nonza-based
  // <resumed/>, so connect() would hang until the 30-second timeout.
  describe('SASL2 inline SM resumption (XEP-0388)', () => {
    it('should resolve connect() when sm "resumed" event fires without online or nonza', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        smState: { id: 'sasl2-sm-abc', inbound: 7, outbound: 3 },
        skipDiscovery: true,
      })

      // SASL2 inline resumption: xmpp.js sets SM state then emits 'resumed' on the
      // SM plugin. No top-level 'online' and no <resumed/> nonza.
      mockXmppClientInstance.streamManagement.id = 'sasl2-sm-abc'
      mockXmppClientInstance.streamManagement.enabled = true
      mockXmppClientInstance.streamManagement.inbound = 7
      mockXmppClientInstance.streamManagement.outbound = 3

      mockXmppClientInstance._emitSM('resumed')

      // connect() must resolve — before the fix it would hang until the 30s timeout
      await connectPromise
    })

    it('should cache SM state when resumption completes via SASL2 inline', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        smState: { id: 'sasl2-sm-def', inbound: 10, outbound: 5 },
        skipDiscovery: true,
      })

      mockXmppClientInstance.streamManagement.id = 'sasl2-sm-def'
      mockXmppClientInstance.streamManagement.enabled = true
      mockXmppClientInstance.streamManagement.inbound = 10
      mockXmppClientInstance.streamManagement.outbound = 5

      mockXmppClientInstance._emitSM('resumed')
      await connectPromise

      const smState = xmppClient.getStreamManagementState()
      expect(smState).not.toBeNull()
      expect(smState?.id).toBe('sasl2-sm-def')
      expect(smState?.inbound).toBe(10)
    })
  })

  // Regression: duplicate SM <enable> suppression on SASL2+bind2 connections.
  // After bind2 negotiates SM inline, ejabberd sends a second <stream:features>
  // that still includes <sm>. xmpp.js's setupStreamFeature handler sees it and
  // sends a duplicate <enable>, which the server rejects with <failed>. The catch
  // block then clears sm.enabled, silently disabling SM for the session.
  // The fix: a prependListener on 'element' strips <sm> from the features element
  // before the middleware sees it, gated on sm.enabled at ARRIVAL time (inline
  // bind2 <enabled> / SASL2 <resumed> set it synchronously beforehand).
  //
  // #515 regression guard: the gate must NOT be pre-armed off SASL2 detection.
  // A server that advertises SASL2 without inline SM negotiation (Openfire)
  // relies on this features element for its only chance to enable SM — stripping
  // it silently disabled SM and broke the keepalive into a 30s reconnect loop.
  describe('bind2 SM duplicate-enable suppression (XEP-0386 + XEP-0198)', () => {
    async function getElementHandler(): Promise<(el: unknown) => void> {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      // Let createXmppClient() run so prependListener is registered
      await vi.advanceTimersByTimeAsync(0)

      expect(mockXmppClientInstance.prependListener).toHaveBeenCalledWith('element', expect.any(Function))
      const prependCall = mockXmppClientInstance.prependListener.mock.calls.find(([event]) => event === 'element')
      const elementHandler = prependCall?.[1] as ((el: unknown) => void)
      expect(elementHandler).toBeDefined()

      // Run the credentials callback as on a SASL2 server without a usable FAST
      // token (fast = null): the strip decision must not depend on it.
      const credentialsFn = (mockClientFactory.mock.calls[mockClientFactory.mock.calls.length - 1] as any)[0].credentials
      const mockAuthenticate = vi.fn().mockResolvedValue(undefined)
      await credentialsFn(mockAuthenticate, ['SCRAM-SHA-256'], null, { isSecure: () => true })

      // Finish the connection so the test ends in a settled state
      mockXmppClientInstance._emit('online')
      await connectPromise

      return elementHandler
    }

    function makeFeaturesWithSm() {
      return createMockElement('features', { xmlns: 'http://etherx.jabber.org/streams' }, [
        { name: 'sm', attrs: { xmlns: 'urn:xmpp:sm:3' } },
      ])
    }

    it('strips <sm> from post-auth <stream:features> when SM was negotiated inline', async () => {
      const elementHandler = await getElementHandler()

      // Inline negotiation completed: bind2 <enabled> set sm.enabled before the
      // post-auth features arrive.
      mockXmppClientInstance.streamManagement = { id: 'sm-inline', enabled: true, inbound: 0, outbound: 0, on: vi.fn() }

      const featuresEl = makeFeaturesWithSm()
      elementHandler(featuresEl)
      const smAfter = (featuresEl as any).children.find((c: any) => c.name === 'sm')
      expect(smAfter).toBeUndefined()
    })

    it('leaves <sm> intact when SM was NOT negotiated inline (Openfire: SASL2 without bind2 SM)', async () => {
      const elementHandler = await getElementHandler()

      // No inline SM negotiation happened — this features element is the only
      // chance for xmpp.js to send <enable/>. It must pass through untouched.
      mockXmppClientInstance.streamManagement = { id: null, enabled: false, inbound: 0, outbound: 0, on: vi.fn() }

      // Faithful Openfire wire order: a bare SASL2 <success> (no inline SM
      // child) precedes the post-auth features. The success peek must not
      // false-positive on it.
      const bareSuccess = createMockElement('success', { xmlns: 'urn:xmpp:sasl:2' }, [
        { name: 'authorization-identifier', attrs: {}, text: 'user@example.com' },
      ])
      elementHandler(bareSuccess)

      const featuresEl = makeFeaturesWithSm()
      elementHandler(featuresEl)
      const smAfter = (featuresEl as any).children.find((c: any) => c.name === 'sm')
      expect(smAfter).toBeDefined()
    })

    it('strips <sm> when <success> carried inline SM even if sm.enabled is not set yet', async () => {
      // Race guard: xmpp.js's inline enabled()/resumed() handlers run after
      // `await mech.final()` (FAST's check of the server's additional data), so
      // sm.enabled can still be false when the post-auth features element is
      // processed right behind <success>. The synchronous peek at the
      // <success> children must cover that window.
      const elementHandler = await getElementHandler()
      mockXmppClientInstance.streamManagement = { id: null, enabled: false, inbound: 0, outbound: 0, on: vi.fn() }

      // bind2 fresh enable: <success><bound xmlns="urn:xmpp:bind:0"><enabled xmlns="urn:xmpp:sm:3"/></bound></success>
      const successBind2 = createMockElement('success', { xmlns: 'urn:xmpp:sasl:2' }, [
        {
          name: 'bound',
          attrs: { xmlns: 'urn:xmpp:bind:0' },
          children: [{ name: 'enabled', attrs: { xmlns: 'urn:xmpp:sm:3' } }],
        },
      ])
      elementHandler(successBind2)
      const featuresEl = makeFeaturesWithSm()
      elementHandler(featuresEl)
      expect((featuresEl as any).children.find((c: any) => c.name === 'sm')).toBeUndefined()

      // The peek is one-shot: consumed by the first features element, so a
      // later features (e.g. after a future stream restart) passes untouched.
      const featuresEl2 = makeFeaturesWithSm()
      elementHandler(featuresEl2)
      expect((featuresEl2 as any).children.find((c: any) => c.name === 'sm')).toBeDefined()

      // Inline resumption: <success><resumed xmlns="urn:xmpp:sm:3"/></success>
      const successResumed = createMockElement('success', { xmlns: 'urn:xmpp:sasl:2' }, [
        { name: 'resumed', attrs: { xmlns: 'urn:xmpp:sm:3' } },
      ])
      elementHandler(successResumed)
      const featuresEl3 = makeFeaturesWithSm()
      elementHandler(featuresEl3)
      expect((featuresEl3 as any).children.find((c: any) => c.name === 'sm')).toBeUndefined()
    })
  })

  describe('client state indication (XEP-0352)', () => {
    async function connectWith(featureChildren: Array<{ name: string; attrs: Record<string, string> }>) {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      await vi.advanceTimersByTimeAsync(0)
      const prependCall = mockXmppClientInstance.prependListener.mock.calls.find(([event]) => event === 'element')
      const elementHandler = prependCall?.[1] as (el: unknown) => void
      elementHandler(createMockElement('features', { xmlns: 'http://etherx.jabber.org/streams' }, featureChildren))
      mockXmppClientInstance._emit('online')
      await connectPromise
    }

    const csiSends = () =>
      mockXmppClientInstance.send.mock.calls
        .map(([el]) => el as { name: string; attrs: Record<string, string> })
        .filter((el) => el.attrs?.xmlns === 'urn:xmpp:csi:0')
        .map((el) => el.name)

    it('sends the client state once the server advertises CSI', async () => {
      await connectWith([{ name: 'csi', attrs: { xmlns: 'urn:xmpp:csi:0' } }])

      xmppClient.setClientState('inactive')
      xmppClient.setClientState('active')

      expect(csiSends()).toEqual(['inactive', 'active'])
    })

    it('sends an inactive state set before connecting when the session starts', async () => {
      xmppClient.setClientState('inactive')
      await connectWith([{ name: 'csi', attrs: { xmlns: 'urn:xmpp:csi:0' } }])

      expect(csiSends()).toEqual(['inactive'])
    })

    it('sends nothing to a server without CSI', async () => {
      await connectWith([{ name: 'bind', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-bind' } }])

      xmppClient.setClientState('inactive')

      expect(csiSends()).toEqual([])
    })
  })

  describe('FAST token authentication (XEP-0484)', () => {
    /**
     * Helper to extract the credentials callback passed to the xmpp.js client factory.
     * The callback is the core of FAST token integration — it decides which auth
     * method to use (token vs password) and reports the method to the store.
     */
    function getCredentialsCallback(): Function {
      const call = mockClientFactory.mock.calls[mockClientFactory.mock.calls.length - 1] as unknown[]
      return (call[0] as { credentials: Function }).credentials
    }

    it('should wire FAST storage methods on the mock client fast module', async () => {
      const originalFetchToken = vi.fn()
      ;(mockXmppClientInstance as any).fast = {
        fetchToken: originalFetchToken,
        saveToken: vi.fn(),
        deleteToken: vi.fn(),
        auth: vi.fn(),
        delete: vi.fn(),
      }

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const fast = (mockXmppClientInstance as any).fast
      expect(fast.fetchToken).not.toBe(originalFetchToken)
      mockFetchFastToken.mockClear()
      fast.fetchToken()
      expect(mockFetchFastToken).toHaveBeenCalledExactlyOnceWith('user@example.com')
      expect(originalFetchToken).not.toHaveBeenCalled()
    })

    it('should wire an injected FAST token storage adapter', async () => {
      const fastTokenStorage = {
        getToken: vi.fn().mockReturnValue(null),
        setToken: vi.fn(),
        deleteToken: vi.fn(),
      }
      const clientWithFastStorage = new XMPPClient({
        debug: false,
        fastTokenStorage,
      })
      bindStoresForTesting(clientWithFastStorage, mockStores)
      ;(mockXmppClientInstance as any).fast = {
        fetchToken: vi.fn(),
        saveToken: vi.fn(),
        deleteToken: vi.fn(),
        auth: vi.fn(),
        delete: vi.fn(),
      }

      mockFetchFastToken.mockClear()
      mockSaveFastToken.mockClear()
      mockDeleteFastToken.mockClear()
      mockFetchFastToken.mockReturnValue(null)

      const connectPromise = clientWithFastStorage.connect({
        jid: 'bot@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
        rememberSession: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const fast = (mockXmppClientInstance as any).fast
      fast.fetchToken()
      fast.saveToken({ mechanism: 'HT-SHA-256-NONE', token: 'token' })
      fast.deleteToken()

      expect(mockFetchFastToken).toHaveBeenCalledWith('bot@example.com', fastTokenStorage)
      expect(mockSaveFastToken).toHaveBeenCalledWith(
        'bot@example.com',
        expect.objectContaining({ token: 'token' }),
        fastTokenStorage,
      )
      expect(mockDeleteFastToken).toHaveBeenCalledWith('bot@example.com', fastTokenStorage)

      clientWithFastStorage.destroy()
    })

    it('should reuse an injected user-agent id across authentication attempts', async () => {
      const stableUserAgentId = '11111111-2222-4333-8444-555555555555'

      const authenticateOnce = async (): Promise<string> => {
        mockXmppClientInstance = createMockXmppClient()
        mockClientFactory._setInstance(mockXmppClientInstance)
        const clientWithIdentity = new XMPPClient({
          debug: false,
          userAgentId: stableUserAgentId,
        })
        bindStoresForTesting(clientWithIdentity, mockStores)

        const connectPromise = clientWithIdentity.connect({
          jid: 'bot@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
        })
        mockXmppClientInstance._emit('online')
        await connectPromise

        const credentialsFn = getCredentialsCallback()
        const authenticate = vi.fn().mockResolvedValue(undefined)
        await credentialsFn(
          authenticate,
          ['SCRAM-SHA-256'],
          { fetch: vi.fn().mockResolvedValue(null) },
          { isSecure: () => true },
        )
        const userAgent = authenticate.mock.calls[0]?.[2] as { attrs: { id: string } }
        clientWithIdentity.destroy()
        return userAgent.attrs.id
      }

      expect(await authenticateOnce()).toBe(stableUserAgentId)
      expect(await authenticateOnce()).toBe(stableUserAgentId)
    })

    it('should use password auth when no FAST token available', async () => {
      mockFetchFastToken.mockReturnValue(null)

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      // Extract and invoke the credentials callback
      const credentialsFn = getCredentialsCallback()
      const mockAuthenticate = vi.fn(async () => {
        mockXmppClientInstance._emit('send', createMockElement('auth', { xmlns: 'urn:ietf:params:xml:ns:xmpp-sasl', mechanism: 'SCRAM-SHA-256' }))
      })
      const mockFast = { fetch: vi.fn().mockResolvedValue(null) }

      await credentialsFn(
        mockAuthenticate,
        ['SCRAM-SHA-256', 'PLAIN'],
        mockFast,
        { isSecure: () => true }
      )

      // Should authenticate with password, no token
      expect(mockAuthenticate).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'user', password: 'secret' }),
        expect.any(String),
        expect.objectContaining({ name: 'user-agent', attrs: expect.objectContaining({ id: expect.any(String) }) })
      )
      // Auth method should be 'password'
      expect(mockStores.connection.setAuthMethod).toHaveBeenCalledWith('password')
    })

    it('should use FAST token when available', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const credentialsFn = getCredentialsCallback()
      const mockAuthenticate = vi.fn(async () => {
        mockXmppClientInstance._emit('send', createMockElement('authenticate', { xmlns: 'urn:xmpp:sasl:2', mechanism: 'HT-SHA-256-NONE' }, [{ name: 'fast', attrs: { xmlns: 'urn:xmpp:fast:0' } }]))
      })
      const mockToken = { mechanism: 'HT-SHA-256-NONE', token: 'fast-tok', expiry: '2099-01-01T00:00:00Z' }
      const mockFast = { fetch: vi.fn().mockResolvedValue(mockToken) }

      await credentialsFn(
        mockAuthenticate,
        ['HT-SHA-256-NONE', 'SCRAM-SHA-256'],
        mockFast,
        { isSecure: () => true }
      )

      // Should have token in credentials
      expect(mockAuthenticate).toHaveBeenCalledWith(
        expect.objectContaining({ token: mockToken }),
        expect.any(String),
        expect.objectContaining({ name: 'user-agent', attrs: expect.objectContaining({ id: expect.any(String) }) })
      )
      // Auth method should be 'fast-token'
      expect(mockStores.connection.setAuthMethod).toHaveBeenCalledWith('fast-token')
    })

    it('should throw when no password and no FAST token', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: undefined,
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const credentialsFn = getCredentialsCallback()
      const mockAuthenticate = vi.fn()
      const mockFast = { fetch: vi.fn().mockResolvedValue(null) }

      await expect(
        credentialsFn(
          mockAuthenticate,
          ['SCRAM-SHA-256'],
          mockFast,
          { isSecure: () => true }
        )
      ).rejects.toThrow('No credentials available')

      expect(mockAuthenticate).not.toHaveBeenCalled()
    })

    it('should use FAST token when password is undefined', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: undefined,
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const credentialsFn = getCredentialsCallback()
      const mockAuthenticate = vi.fn(async () => {
        mockXmppClientInstance._emit('send', createMockElement('authenticate', { xmlns: 'urn:xmpp:sasl:2', mechanism: 'HT-SHA-256-NONE' }, [{ name: 'fast', attrs: { xmlns: 'urn:xmpp:fast:0' } }]))
      })
      const mockToken = { mechanism: 'HT-SHA-256-NONE', token: 'fast-tok', expiry: '2099-01-01T00:00:00Z' }
      const mockFast = { fetch: vi.fn().mockResolvedValue(mockToken) }

      await credentialsFn(
        mockAuthenticate,
        ['HT-SHA-256-NONE', 'SCRAM-SHA-256'],
        mockFast,
        { isSecure: () => true }
      )

      // Should succeed with token, no password
      expect(mockAuthenticate).toHaveBeenCalledWith(
        expect.objectContaining({ token: mockToken }),
        expect.any(String),
        expect.objectContaining({ name: 'user-agent', attrs: expect.objectContaining({ id: expect.any(String) }) })
      )
      expect(mockStores.connection.setAuthMethod).toHaveBeenCalledWith('fast-token')
    })

    it('should log auth method to console store', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const credentialsFn = getCredentialsCallback()
      await credentialsFn(
        vi.fn(async () => {
          mockXmppClientInstance._emit('send', createMockElement('auth', { xmlns: 'urn:ietf:params:xml:ns:xmpp-sasl', mechanism: 'SCRAM-SHA-256' }))
        }),
        ['SCRAM-SHA-256'],
        { fetch: vi.fn().mockResolvedValue(null) },
        { isSecure: () => true }
      )

      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('Auth: password'),
        'connection'
      )
    })

    it('should not include password in credentials when password is undefined', async () => {
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: undefined,
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      const credentialsFn = getCredentialsCallback()
      const mockAuthenticate = vi.fn()
      const mockToken = { mechanism: 'HT-SHA-256-NONE', token: 'fast-tok', expiry: '2099-01-01T00:00:00Z' }

      await credentialsFn(
        mockAuthenticate,
        ['HT-SHA-256-NONE'],
        { fetch: vi.fn().mockResolvedValue(mockToken) },
        { isSecure: () => true }
      )

      // Password should NOT be in the credentials object
      const passedCreds = mockAuthenticate.mock.calls[0][0]
      expect(passedCreds).not.toHaveProperty('password')
      expect(passedCreds.token).toBe(mockToken)
    })
  })

  // =========================================================================
  // Reconnection robustness tests
  //
  // These tests target the three bugs found in the XMPP log analysis:
  // Bug 1: Stale waitForSmAck timeout killing new connections
  // Bug 2: Room list shrinking across reconnect cycles
  // Bug 3: Wake + keepalive timer race
  // =========================================================================
  describe('reconnection robustness', () => {
    beforeEach(async () => {
      // Set up a connected client with SM enabled
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise

      mockStores.connection.getStatus.mockReturnValue('online')
      mockStores.connection.setStatus.mockClear()
      mockStores.console.addEvent.mockClear()
      mockClientFactory.mockClear()
    })

    it('should not kill new connection when stale keepalive timeout fires after SM resume', async () => {
      // Simulate: keepalive send succeeds but no ack comes (dead socket scenario)
      mockXmppClientInstance.send.mockImplementation(() => Promise.resolve())

      // Start keepalive health check on old connection
      const healthPromise = xmppClient.verifyConnectionHealth()

      // Before timeout fires, connection drops and reconnects via SM resume
      mockXmppClientInstance._emit('disconnect', { clean: false })

      const reconnectClient = createMockXmppClient()
      reconnectClient.streamManagement = {
        id: 'sm-456',
        inbound: 10,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }
      mockClientFactory._setInstance(reconnectClient)

      // Advance to trigger reconnect attempt
      await vi.advanceTimersByTimeAsync(1000)

      // New connection succeeds
      reconnectClient._emit('online')
      await vi.advanceTimersByTimeAsync(100)

      mockStores.connection.setStatus.mockClear()

      // Now the stale 10s timeout fires — should NOT kill the new connection
      await vi.advanceTimersByTimeAsync(10_000)
      await healthPromise

      // New connection should remain healthy (no reconnect triggered by stale timeout)
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
    })

    it('restarts the SM probe when suspension delays the keepalive timeout', async () => {
      mockXmppClientInstance.send.mockClear()
      mockXmppClientInstance.send.mockResolvedValue(undefined)
      mockXmppClientInstance.socket = {
        writable: true,
        socket: { bufferedAmount: 4096 },
      } as MockXmppClient['socket']
      vi.setSystemTime(new Date(0))

      const healthPromise = xmppClient.verifyConnectionHealth()

      expect(mockXmppClientInstance.send).toHaveBeenCalledTimes(1)

      // Advancing wall time without advancing timers models a suspended JS
      // runtime: the callback runs long after the timeout's deadline.
      vi.setSystemTime(new Date(16_000))
      await vi.advanceTimersByTimeAsync(VERIFY_CONNECTION_TIMEOUT_MS)

      expect(mockXmppClientInstance.send).toHaveBeenCalledTimes(2)
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringMatching(
          /^\[health\] probe-delayed generation=1 mode=sm-ack elapsedMs=26000 timeoutMs=10000 .*bufferedAmount=4096$/
        ),
        'connection'
      )

      mockXmppClientInstance._emit(
        'nonza',
        createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' })
      )

      await expect(healthPromise).resolves.toBe(true)
    })

    it('records a sleep-gap tick with the display and transport state', () => {
      mockXmppClientInstance.socket = {
        writable: true,
        socket: { bufferedAmount: 2048 },
      } as MockXmppClient['socket']

      xmppClient.handleKeepaliveTick(false, 180_000)

      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringMatching(
          /^\[health\] keepalive-wake generation=1 display=inactive sleptMs=180000 .*bufferedAmount=2048$/
        ),
        'connection'
      )
    })

    it('does not record a steady keepalive tick as a wake', () => {
      xmppClient.handleKeepaliveTick(false, 30_000)

      expect(mockStores.console.addEvent).not.toHaveBeenCalledWith(
        expect.stringMatching(/^\[health\] keepalive-wake /),
        'connection'
      )
    })

    // #515: with SM disabled, the keepalive probe falls back to an IQ ping to
    // the account domain. A misconfigured server (Openfire answering bare-domain
    // IQs with <remote-server-not-found/>) rejects that ping with an IQ ERROR on
    // every tick. An error response is an ANSWER — the stream is alive. Treating
    // it as a dead socket reconnected the session every 30 seconds.
    it('treats an IQ error response to the keepalive ping as a live connection', async () => {
      // SM not enabled → probe takes the iqCaller ping fallback
      mockXmppClientInstance.streamManagement = { id: null, enabled: false, inbound: 0, outbound: 0, on: vi.fn() }
      const stanzaError = Object.assign(new Error('remote-server-not-found'), {
        name: 'StanzaError',
        condition: 'remote-server-not-found',
      })
      mockXmppClientInstance.iqCaller.request.mockRejectedValue(stanzaError)

      const healthy = await xmppClient.verifyConnectionHealth()

      expect(healthy).toBe(true)
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
    })

    it('retires each delayed ping before starting its replacement', async () => {
      mockXmppClientInstance.streamManagement = { id: null, enabled: false, inbound: 0, outbound: 0, on: vi.fn() }
      mockXmppClientInstance.iqCaller.request.mockReset()
      let requestCount = 0
      let activeRequests = 0
      let maxActiveRequests = 0
      mockXmppClientInstance.iqCaller.request.mockImplementation((...args: unknown[]) => {
        const requestTimeoutMs = args[1] as number
        requestCount += 1
        activeRequests += 1
        maxActiveRequests = Math.max(maxActiveRequests, activeRequests)

        if (requestCount > 2) {
          activeRequests -= 1
          return Promise.resolve(undefined)
        }

        return new Promise((_, reject) => {
          setTimeout(() => {
            activeRequests -= 1
            const error = new Error('IQ request timed out')
            error.name = 'TimeoutError'
            reject(error)
          }, requestTimeoutMs)
        })
      })
      vi.setSystemTime(new Date(0))

      const healthPromise = xmppClient.verifyConnectionHealth()

      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalledTimes(1)

      vi.setSystemTime(new Date(Date.now() + 16_000))
      await vi.advanceTimersByTimeAsync(VERIFY_CONNECTION_TIMEOUT_MS)

      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalledTimes(2)
      expect(activeRequests).toBe(1)

      vi.setSystemTime(new Date(Date.now() + 16_000))
      await vi.advanceTimersByTimeAsync(VERIFY_CONNECTION_TIMEOUT_MS)

      await expect(healthPromise).resolves.toBe(true)
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenCalledTimes(3)
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        VERIFY_CONNECTION_TIMEOUT_MS
      )
      expect(mockXmppClientInstance.iqCaller.request).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        VERIFY_CONNECTION_TIMEOUT_MS
      )
      expect(maxActiveRequests).toBe(1)
      expect(activeRequests).toBe(0)
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
    })

    it('still treats a transport error on the keepalive ping as a dead connection', async () => {
      mockXmppClientInstance.streamManagement = { id: null, enabled: false, inbound: 0, outbound: 0, on: vi.fn() }
      mockXmppClientInstance.iqCaller.request.mockRejectedValue(new Error('WebSocket ECONNERROR'))

      const healthy = await xmppClient.verifyConnectionHealth()

      expect(healthy).toBe(false)
      expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringMatching(/^\[health\] probe-failed .*reason="WebSocket ECONNERROR" /),
        'connection'
      )
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringMatching(/^\[health\] reconnect-decision .*source=keepalive-failed /),
        'connection'
      )
    })

    it('should not trigger reconnect when concurrent verifyConnection and verifyConnectionHealth race', async () => {
      // Both wake detection and Rust keepalive timer can call verify concurrently
      mockXmppClientInstance.send.mockImplementation(() => {
        // Simulate: SM ack arrives for both verifications
        setTimeout(() => {
          const ackNonza = createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' })
          mockXmppClientInstance._emit('nonza', ackNonza)
        }, 50)
        return Promise.resolve()
      })

      // Fire both concurrently (wake + keepalive race)
      const verify1 = xmppClient.verifyConnection()
      const verify2 = xmppClient.verifyConnectionHealth()

      // Advance past ack delay
      await vi.advanceTimersByTimeAsync(100)

      const [result1, result2] = await Promise.all([verify1, verify2])

      // Both should succeed without triggering reconnect
      expect(result1).toBe(true)
      expect(result2).toBe(true)
      expect(mockStores.connection.setStatus).not.toHaveBeenCalledWith('reconnecting')
    })

    describe('handleKeepaliveTick', () => {
      it('runs health check when connected', async () => {
        mockXmppClientInstance.send.mockImplementation(() => {
          setTimeout(() => {
            const ackNonza = createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' })
            mockXmppClientInstance._emit('nonza', ackNonza)
          }, 50)
          return Promise.resolve()
        })

        xmppClient.handleKeepaliveTick()

        await vi.advanceTimersByTimeAsync(100)
        expect(mockXmppClientInstance.send).toHaveBeenCalled()
      })

      it('nudges reconnect when in reconnecting.waiting', async () => {
        // Disconnect → first reconnect attempt starts automatically
        mockXmppClientInstance._emit('disconnect', { clean: false })
        await vi.advanceTimersByTimeAsync(1000)

        // Let the attempt fail (no 'online' event) via the 30s timeout
        await vi.advanceTimersByTimeAsync(30_000)

        // Machine should now be in reconnecting.waiting (backoff before next attempt)
        const clientsBefore = mockClientFactory.mock.calls.length

        xmppClient.handleKeepaliveTick()
        await vi.advanceTimersByTimeAsync(0)

        // nudge should have skipped the backoff and started a new attempt.
        // EXACTLY one: a fail-open (undefined) tick sends DISPLAY_ACTIVE, which
        // already kicks reconnecting.waiting → attempting; the follow-up
        // nudgeReconnect() (TRIGGER_RECONNECT) is a no-op in attempting, so the
        // DISPLAY_ACTIVE kick + nudge must NOT double-create a client.
        expect(mockClientFactory.mock.calls.length).toBe(clientsBefore + 1)
      })

      it('coalesces repeated ticks while a health check is in flight', async () => {
        mockXmppClientInstance.send.mockImplementation(() => {
          setTimeout(() => {
            const ackNonza = createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' })
            mockXmppClientInstance._emit('nonza', ackNonza)
          }, 50)
          return Promise.resolve()
        })
        mockXmppClientInstance.send.mockClear()

        xmppClient.handleKeepaliveTick()
        xmppClient.handleKeepaliveTick()
        xmppClient.handleKeepaliveTick()

        await vi.advanceTimersByTimeAsync(100)
        expect(mockXmppClientInstance.send).toHaveBeenCalledTimes(1)

        xmppClient.handleKeepaliveTick()
        await vi.advanceTimersByTimeAsync(100)
        expect(mockXmppClientInstance.send).toHaveBeenCalledTimes(2)
      })

      it('swallows health check rejections', async () => {
        mockXmppClientInstance.send.mockClear()
        mockXmppClientInstance.send.mockRejectedValue(new Error('unreachable'))

        xmppClient.handleKeepaliveTick()
        await vi.advanceTimersByTimeAsync(100)

        expect(mockXmppClientInstance.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: 'r', attrs: { xmlns: 'urn:xmpp:sm:3' } })
        )
        expect(mockStores.console.addEvent).toHaveBeenCalledWith('Keepalive health check failed, reconnecting', 'connection')
        expect(mockStores.connection.setStatus).toHaveBeenCalledWith('reconnecting')
      })

      it('is a no-op when disconnected', async () => {
        await xmppClient.disconnect()
        mockXmppClientInstance.send.mockClear()

        xmppClient.handleKeepaliveTick()

        expect(mockXmppClientInstance.send).not.toHaveBeenCalled()
      })

      it('is a no-op during initial connecting state', async () => {
        await xmppClient.disconnect()
        const signingIn = createMockXmppClient()
        mockClientFactory._setInstance(signingIn)
        const pendingSignIn = xmppClient.connect({
          jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
        })
        await vi.advanceTimersByTimeAsync(0)
        expect(mockStores.connection.setStatus).toHaveBeenLastCalledWith('connecting')
        signingIn.send.mockClear()
        signingIn.iqCaller.request.mockClear()
        const clientsBefore = mockClientFactory.mock.calls.length

        xmppClient.handleKeepaliveTick()
        await vi.advanceTimersByTimeAsync(100)

        // Neither probe, an SM request nor a ping, may start before sign-in completes.
        expect(signingIn.send).not.toHaveBeenCalled()
        expect(signingIn.iqCaller.request).not.toHaveBeenCalled()
        expect(mockClientFactory).toHaveBeenCalledTimes(clientsBefore)

        signingIn._emit('online')
        await pendingSignIn
      })

      describe('display gating', () => {
        function getActor() {
          return (xmppClient.connection as any).getConnectionActor()
        }

        it('(false) when connected runs NO health check (no SM <r/>)', async () => {
          // outer beforeEach leaves us disconnected; connect first
          const p = xmppClient.connect({
            jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
          })
          mockXmppClientInstance._emit('online')
          await p
          mockXmppClientInstance.send.mockClear()

          ;(xmppClient.connection as any).handleKeepaliveTick(false, 30_000)
          await vi.advanceTimersByTimeAsync(100)

          expect(mockXmppClientInstance.send).not.toHaveBeenCalled()
        })

        it('(false) sends DISPLAY_INACTIVE to the machine', async () => {
          const actor = getActor()
          const sendSpy = vi.spyOn(actor, 'send')

          ;(xmppClient.connection as any).handleKeepaliveTick(false, 30_000)

          expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'DISPLAY_INACTIVE' }))
          expect(sendSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'DISPLAY_ACTIVE' }))
        })

        it('(true) when connected runs a health check (SM <r/>) and sends DISPLAY_ACTIVE', async () => {
          const p = xmppClient.connect({
            jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
          })
          mockXmppClientInstance._emit('online')
          await p
          mockXmppClientInstance.send.mockClear()
          const actor = getActor()
          const sendSpy = vi.spyOn(actor, 'send')

          mockXmppClientInstance.send.mockImplementation(() => {
            setTimeout(() => {
              mockXmppClientInstance._emit('nonza', createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' }))
            }, 50)
            return Promise.resolve()
          })

          ;(xmppClient.connection as any).handleKeepaliveTick(true, 30_000)
          await vi.advanceTimersByTimeAsync(100)

          expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'DISPLAY_ACTIVE' }))
          expect(mockXmppClientInstance.send).toHaveBeenCalled()
        })

        it('(undefined) keeps legacy fail-open behaviour: connected runs a health check', async () => {
          const p = xmppClient.connect({
            jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
          })
          mockXmppClientInstance._emit('online')
          await p
          mockXmppClientInstance.send.mockClear()
          mockXmppClientInstance.send.mockImplementation(() => {
            setTimeout(() => {
              mockXmppClientInstance._emit('nonza', createMockElement('a', { xmlns: 'urn:xmpp:sm:3', h: '5' }))
            }, 50)
            return Promise.resolve()
          })

          ;(xmppClient.connection as any).handleKeepaliveTick()
          await vi.advanceTimersByTimeAsync(100)

          expect(mockXmppClientInstance.send).toHaveBeenCalled()
        })

        it('(false) x20 during a long display-off creates zero clients (no accumulation)', async () => {
          const p = xmppClient.connect({
            jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
          })
          mockXmppClientInstance._emit('online')
          await p
          // Kill the socket so the machine is reconnecting.
          mockXmppClientInstance._emit('disconnect', { clean: false })
          await vi.advanceTimersByTimeAsync(1000)
          await vi.advanceTimersByTimeAsync(30_000) // let first attempt fail → waiting
          const clientsBefore = mockClientFactory.mock.calls.length
          mockXmppClientInstance.send.mockClear() // ignore connection-setup sends

          for (let i = 0; i < 20; i++) {
            ;(xmppClient.connection as any).handleKeepaliveTick(false, 30_000)
            await vi.advanceTimersByTimeAsync(0)
          }

          expect(mockClientFactory.mock.calls.length).toBe(clientsBefore)
          expect(mockXmppClientInstance.send).not.toHaveBeenCalled()
        })

        it('(true, long sleptMs) while reconnecting marks SM resume not viable', async () => {
          const p = xmppClient.connect({
            jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
          })
          mockXmppClientInstance._emit('online')
          await p
          // Kill the socket so the machine is reconnecting.
          mockXmppClientInstance._emit('disconnect', { clean: false })
          await vi.advanceTimersByTimeAsync(1000)
          await vi.advanceTimersByTimeAsync(30_000) // let first attempt fail → waiting

          // A long display-off elapsed past the SM resume window — the next
          // attempt must fresh-bind, not send a doomed <resume/>.
          ;(xmppClient.connection as any).handleKeepaliveTick(true, SM_SESSION_TIMEOUT_MS + 60_000)
          await vi.advanceTimersByTimeAsync(0)

          const ctx = getActor().getSnapshot().context
          expect(ctx.smResumeViable).toBe(false)
        })
      })

      it('XMPPClient.handleKeepaliveTick forwards (displayActive, sleptMs) to the connection', () => {
        const spy = vi.spyOn(xmppClient.connection, 'handleKeepaliveTick')
        xmppClient.handleKeepaliveTick(false, 120_000)
        expect(spy).toHaveBeenCalledWith(false, 120_000)
      })
    })

    describe('shouldAutoReconnect injection', () => {
      it('defaults to allowing reconnect when no predicate is provided', () => {
        // xmppClient is constructed in the outer beforeEach with no predicate
        expect((xmppClient.connection as any).shouldAutoReconnect()).toBe(true)
      })

      it('uses the injected predicate', () => {
        const client = new XMPPClient({ debug: false, shouldAutoReconnect: () => false })
        expect((client.connection as any).shouldAutoReconnect()).toBe(false)
      })

      it('evaluates the predicate live (pull-based, not cached)', () => {
        let allowed = true
        const client = new XMPPClient({ debug: false, shouldAutoReconnect: () => allowed })
        expect((client.connection as any).shouldAutoReconnect()).toBe(true)
        allowed = false
        expect((client.connection as any).shouldAutoReconnect()).toBe(false)
      })

      it('attemptReconnect with shouldAutoReconnect()===false creates no client and drives the machine to disconnected', async () => {
        // Use an isolated mock client instance + stores so the disconnect event
        // does not cross-talk with the outer `xmppClient` (from beforeEach),
        // which shares the module-level mockXmppClientInstance and would
        // otherwise run its own (default-allowed) reconnect attempt against this
        // same socket close and create a phantom client.
        let allowed = true
        const ownInstance = createMockXmppClient()
        mockClientFactory._setInstance(ownInstance)
        const client = new XMPPClient({ debug: false, shouldAutoReconnect: () => allowed })
        bindStoresForTesting(client, createMockStores())

        const p = client.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
        })
        await vi.advanceTimersByTimeAsync(0)
        ownInstance._emit('online')
        await p

        // Deny further reconnects, then kill the socket.
        allowed = false
        mockClientFactory.mockClear()
        mockClientFactory._setInstance(ownInstance)
        ownInstance._emit('disconnect', { clean: false })
        // SOCKET_DIED → reconnecting.waiting → (after) attempting → attemptReconnect gate
        await vi.advanceTimersByTimeAsync(2000)

        // No new client created — the gate short-circuited before createXmppClient.
        expect(mockClientFactory).not.toHaveBeenCalled()
        // Machine landed in disconnected (clean spinner-exit state).
        expect((client.connection as any).getMachineState()).toBe('disconnected')

        client.cancelReconnect()
      })

      it('attemptReconnect with shouldAutoReconnect()===true proceeds to create a client', async () => {
        const ownInstance = createMockXmppClient()
        mockClientFactory._setInstance(ownInstance)
        const client = new XMPPClient({ debug: false, shouldAutoReconnect: () => true })
        bindStoresForTesting(client, createMockStores())

        const p = client.connect({
          jid: 'user@example.com',
          password: 'secret',
          server: 'example.com',
          skipDiscovery: true,
        })
        await vi.advanceTimersByTimeAsync(0)
        ownInstance._emit('online')
        await p

        mockClientFactory.mockClear()
        mockClientFactory._setInstance(ownInstance)
        ownInstance._emit('disconnect', { clean: false })
        await vi.advanceTimersByTimeAsync(2000)

        expect(mockClientFactory).toHaveBeenCalled()
        client.cancelReconnect()
      })
    })

    describe('SM server resume window (change #6)', () => {
      function getActor() {
        return (xmppClient.connection as any).getConnectionActor()
      }

      it('sends SM_ENABLED with maxMs derived from <enabled max> seconds', async () => {
        const actor = getActor()
        const sendSpy = vi.spyOn(actor, 'send')

        const p = xmppClient.connect({
          jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
        })
        // Give the live SM object an id so the persistence branch is satisfied.
        ;(mockXmppClientInstance as any).streamManagement = { id: 'sm-id-123', inbound: 0, enabled: true }
        mockXmppClientInstance._emit('nonza', createMockElement('enabled', { xmlns: 'urn:xmpp:sm:3', id: 'sm-id-123', max: '300' }))
        mockXmppClientInstance._emit('online')
        await p

        expect(sendSpy).toHaveBeenCalledWith({ type: 'SM_ENABLED', maxMs: 300_000 })
      })

      it('resets the window to the ten-minute fallback when the server omits max', async () => {
        const actor = getActor()
        const sendSpy = vi.spyOn(actor, 'send')

        const p = xmppClient.connect({
          jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
        })
        ;(mockXmppClientInstance as any).streamManagement = { id: 'sm-id-456', inbound: 0, enabled: true }
        mockXmppClientInstance._emit('nonza', createMockElement('enabled', { xmlns: 'urn:xmpp:sm:3', id: 'sm-id-456' }))
        mockXmppClientInstance._emit('online')
        await p

        expect(sendSpy).toHaveBeenCalledWith({ type: 'SM_ENABLED', maxMs: 600_000 })
      })

      it('requests the configured duration on every client it creates', async () => {
        const configured = new XMPPClient({ debug: false, streamManagementMaxSeconds: 86_400 })
        bindStoresForTesting(configured, mockStores)
        const p = configured.connect({
          jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
        })
        await vi.advanceTimersByTimeAsync(10)
        mockXmppClientInstance._emit('online')
        await p
        expect((mockXmppClientInstance.streamManagement as { preferredMaximum?: number }).preferredMaximum).toBe(86_400)
      })

      it('requests ten minutes by default and rejects an invalid duration before connecting', async () => {
        const p = xmppClient.connect({
          jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
        })
        mockXmppClientInstance._emit('online')
        await p
        expect((mockXmppClientInstance.streamManagement as { preferredMaximum?: number }).preferredMaximum).toBe(600)
        expect(() => new XMPPClient({ debug: false, streamManagementMaxSeconds: 0 })).toThrow(/streamManagementMaxSeconds/)
      })

      it('keeps an explicitly restored 24-hour grant through resumption', async () => {
        const dayClient = new XMPPClient({ debug: false, streamManagementMaxSeconds: 86_400 })
        bindStoresForTesting(dayClient, mockStores)
        const sendSpy = vi.spyOn((dayClient.connection as any).getConnectionActor(), 'send')
        const now = Date.now()
        const p = dayClient.connect({
          jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
          smState: { id: 'sm-day', inbound: 3, outbound: 2, timestamp: now - 3600_000, windowMs: 86_400_000, interruptedAt: now - 3600_000 },
        })
        await vi.advanceTimersByTimeAsync(10)
        ;(mockXmppClientInstance as any).streamManagement = { id: 'sm-day', inbound: 3, outbound: 2, enabled: true, on: vi.fn() }
        mockXmppClientInstance._emit('nonza', createMockElement('resumed', { xmlns: 'urn:xmpp:sm:3', previd: 'sm-day', h: '2' }))
        await p
        expect(sendSpy).toHaveBeenCalledWith({ type: 'SM_ENABLED', maxMs: 86_400_000 })
        expect(sendSpy).not.toHaveBeenCalledWith({ type: 'SM_ENABLED', maxMs: 600_000 })
        expect(dayClient.getStreamManagementState()).toMatchObject({ id: 'sm-day', windowMs: 86_400_000 })
      })

      it('does not hydrate a snapshot whose window ran out before the transport attempt (R6)', async () => {
        const connectPromise = xmppClient.connect({
          jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
        })
        mockXmppClientInstance._emit('online')
        await connectPromise

        const connection = (xmppClient as unknown as { connection: { hydrateStreamManagement(s?: unknown): void } }).connection
        const now = Date.now()
        const snapshot = { id: 'sm-late', inbound: 3, outbound: 2, timestamp: now - 900, windowMs: 1000, interruptedAt: now - 900 }
        const sm = mockXmppClientInstance.streamManagement as { id?: string }

        connection.hydrateStreamManagement(snapshot)
        expect(sm.id).toBe('sm-late')

        sm.id = 'untouched'
        await vi.advanceTimersByTimeAsync(200) // discovery or a failed attempt ate the rest of the window
        connection.hydrateStreamManagement(snapshot)
        expect(sm.id).toBe('untouched')
      })

      it('records the window of an inline Bind 2 enable from the live stream', async () => {
        const sendSpy = vi.spyOn(getActor(), 'send')

        const p = xmppClient.connect({
          jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true,
        })
        ;(mockXmppClientInstance as any).streamManagement = { id: 'sm-inline', inbound: 0, enabled: true, max: '300' }
        mockXmppClientInstance._emit('online')
        await p

        expect(sendSpy).toHaveBeenCalledWith({ type: 'SM_ENABLED', maxMs: 300_000 })
      })
    })
  })

  describe('SM-persisted room list fallback', () => {
    let clientWithStorage: XMPPClient
    let mockStorageAdapter: {
      getSessionState: ReturnType<typeof vi.fn>
      setSessionState: ReturnType<typeof vi.fn>
      clearSessionState: ReturnType<typeof vi.fn>
    }

    beforeEach(async () => {
      // Use real timers for storage-related tests
      vi.useRealTimers()

      mockStorageAdapter = {
        getSessionState: vi.fn().mockResolvedValue(null),
        setSessionState: vi.fn().mockResolvedValue(undefined),
        clearSessionState: vi.fn().mockResolvedValue(undefined),
      }

      clientWithStorage = new XMPPClient({
        debug: false,
        storageAdapter: mockStorageAdapter as any,
      })
      bindStoresForTesting(clientWithStorage, mockStores)

      // Connect
      const connectPromise = clientWithStorage.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })

      await new Promise(resolve => setTimeout(resolve, 10))
      mockXmppClientInstance._emit('online')
      await connectPromise
      await new Promise(resolve => setTimeout(resolve, 50))

      mockStores.connection.getStatus.mockReturnValue('online')
      mockStores.connection.setStatus.mockClear()
      mockStores.console.addEvent.mockClear()
      mockClientFactory.mockClear()
    })

    afterEach(() => {
      clientWithStorage.cancelReconnect()
      vi.useFakeTimers()
    })

    it('should fall back to SM-persisted room list when live store has few rooms', async () => {
      // Live store returns only 1 room (others lost due to markAllRoomsNotJoined)
      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'room1@conference.example.com', nickname: 'user', joined: true } as any,
      ])

      // SM persistence has the full list of 9 rooms
      const persistedRooms = Array.from({ length: 9 }, (_, i) => ({
        jid: `room${i + 1}@conference.example.com`,
        nickname: 'user',
      }))
      mockStorageAdapter.getSessionState.mockResolvedValue({
        smId: 'sm-old',
        smInbound: 5,
        resource: 'desktop',
        timestamp: Date.now() - 60_000, // 1 minute ago (fresh)
        joinedRooms: persistedRooms,
      })

      // Directly test attemptReconnect via the connection module
      const connectionModule = clientWithStorage.connection as any
      const reconnectSubstateSpy = vi.spyOn(connectionModule, 'isReconnectingSubstate').mockReturnValue(true)

      // Make the transport appear online so it short-circuits (easier to test)
      ;(mockXmppClientInstance as any).status = 'online'

      await connectionModule.attemptReconnect()
      reconnectSubstateSpy.mockRestore()

      // Should have logged the SM fallback
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        expect.stringMatching(/SM-persisted room list.*9 rooms.*live store only has 1/),
        'sm'
      )
    })

    it('should use live store when it has enough rooms (no fallback needed)', async () => {
      // Live store has 5 rooms — enough that fallback is not triggered (threshold is ≤ 1)
      const fiveRooms = Array.from({ length: 5 }, (_, i) => ({
        jid: `room${i + 1}@conference.example.com`,
        nickname: 'user',
        joined: true,
      }))
      vi.mocked(mockStores.room.joinedRooms).mockReturnValue(fiveRooms as any)

      // Clear any calls from the initial connect()
      mockStorageAdapter.getSessionState.mockClear()

      const connectionModule = clientWithStorage.connection as any
      const reconnectSubstateSpy = vi.spyOn(connectionModule, 'isReconnectingSubstate').mockReturnValue(true)
      ;(mockXmppClientInstance as any).status = 'online'

      await connectionModule.attemptReconnect()
      reconnectSubstateSpy.mockRestore()

      // Should NOT have loaded from SM persistence (live store has enough rooms)
      expect(mockStorageAdapter.getSessionState).not.toHaveBeenCalled()
    })

    it('should handle SM persistence load failure gracefully', async () => {
      // Live store has 0 rooms
      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([])

      // Storage throws an error
      mockStorageAdapter.getSessionState.mockClear()
      mockStorageAdapter.getSessionState.mockRejectedValue(new Error('IndexedDB unavailable'))

      const connectionModule = clientWithStorage.connection as any
      const reconnectSubstateSpy = vi.spyOn(connectionModule, 'isReconnectingSubstate').mockReturnValue(true)
      ;(mockXmppClientInstance as any).status = 'online'

      await connectionModule.attemptReconnect()
      reconnectSubstateSpy.mockRestore()

      expect(mockStorageAdapter.getSessionState).toHaveBeenCalled()
      expect(mockStores.console.addEvent).toHaveBeenCalledWith('Reconnected', 'connection')
    })

    it('should preserve rooms across multiple rapid disconnect/reconnect cycles', async () => {
      vi.useFakeTimers()
      const nineRooms = Array.from({ length: 9 }, (_, i) => ({
        jid: `room${i + 1}@conference.example.com`,
        nickname: 'user',
      }))
      mockStorageAdapter.getSessionState.mockResolvedValue({
        smId: 'sm-old',
        smInbound: 5,
        resource: 'desktop',
        timestamp: Date.now() - 60_000,
        joinedRooms: nineRooms,
      })
      const roomsHandedToRecovery = vi.fn().mockResolvedValue(undefined)
      clientWithStorage.connection.setConnectionSuccessHandler(roomsHandedToRecovery)
      vi.mocked(mockStores.room.joinedRooms).mockReturnValue(nineRooms.map((room) => ({ ...room, joined: true })) as any)

      // Cycle 1: disconnect → reconnect with every room still in the live store
      mockXmppClientInstance._emit('disconnect', { clean: false })
      const client2 = createMockXmppClient()
      mockClientFactory._setInstance(client2)
      await vi.advanceTimersByTimeAsync(1000)
      client2._emit('online')
      await vi.advanceTimersByTimeAsync(100)

      // Only one room finished rejoining before the next drop
      vi.mocked(mockStores.room.joinedRooms).mockReturnValue([
        { jid: 'room1@conference.example.com', nickname: 'user', joined: true } as any,
      ])

      // Cycle 2: disconnect again before all rooms rejoined
      client2._emit('disconnect', { clean: false })
      const client3 = createMockXmppClient()
      mockClientFactory._setInstance(client3)
      await vi.advanceTimersByTimeAsync(1000)
      client3._emit('online')
      await vi.advanceTimersByTimeAsync(100)

      expect(roomsHandedToRecovery).toHaveBeenCalledTimes(2)
      expect(roomsHandedToRecovery.mock.calls[1][1]).toEqual(nineRooms)
    })
  })

  // =========================================================================
  // Network readiness gate tests
  //
  // After macOS sleep/wake, the OS network stack may need several seconds to
  // reinitialize. These tests verify the waitForNetworkReady() gate prevents
  // wasting reconnect attempts on a network that isn't ready yet.
  // =========================================================================
  describe('network readiness gate', () => {
    let originalOnLine: boolean
    let installedWindowShim = false
    const windowEventTarget = new EventTarget()

    beforeEach(() => {
      originalOnLine = navigator.onLine
      // The production code checks `typeof window === 'undefined'` and uses
      // window.addEventListener/removeEventListener/dispatchEvent.
      // In happy-dom vitest, `window` may not be a true global, so we
      // install a minimal shim backed by an EventTarget.
      if (typeof globalThis.window === 'undefined') {
        ;(globalThis as any).window = {
          addEventListener: windowEventTarget.addEventListener.bind(windowEventTarget),
          removeEventListener: windowEventTarget.removeEventListener.bind(windowEventTarget),
          dispatchEvent: windowEventTarget.dispatchEvent.bind(windowEventTarget),
        }
        installedWindowShim = true
      }
    })

    afterEach(() => {
      Object.defineProperty(navigator, 'onLine', {
        value: originalOnLine,
        writable: true,
        configurable: true,
      })
      if (installedWindowShim) {
        delete (globalThis as any).window
        installedWindowShim = false
      }
    })

    it('waitForNetworkReady returns true immediately when navigator.onLine is true', async () => {
      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })

      const connectionModule = (xmppClient.connection as any)
      const result = await connectionModule.waitForNetworkReady(5000)
      expect(result).toBe(true)
    })

    it('waitForNetworkReady waits for online event when navigator.onLine is false', async () => {
      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })

      const connectionModule = (xmppClient.connection as any)
      const promise = connectionModule.waitForNetworkReady(5000)

      // Simulate network coming up after 1 second
      await vi.advanceTimersByTimeAsync(1000)
      // Dispatch on the actual window (or the shim, which IS windowEventTarget)
      window.dispatchEvent(new Event('online'))

      const result = await promise
      expect(result).toBe(true)
    })

    it('waitForNetworkReady times out and returns false when network stays offline', async () => {
      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })

      const connectionModule = (xmppClient.connection as any)
      const promise = connectionModule.waitForNetworkReady(5000)

      // Advance past the timeout without firing online event
      await vi.advanceTimersByTimeAsync(5000)

      const result = await promise
      expect(result).toBe(false)
    })

    it('waitForNetworkReady short-circuits to true when a proxy adapter is in use', async () => {
      // Regression: on Tauri desktop the XMPP socket is owned by the Rust
      // proxy at the OS level, not by the webview. `navigator.onLine` is
      // the browser's own network perception and can lie after WKWebView
      // sleep/wake — stay true when the network is dead, or go false while
      // the Rust proxy could have connected fine. We must NOT block on
      // that signal when a proxy adapter is available; the proxy-fallback
      // path in attemptReconnect is the real recovery mechanism on desktop.
      const mockProxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter: mockProxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)

      // Force navigator.onLine false — a non-proxy client would block here
      // for up to `timeoutMs` waiting for the 'online' event.
      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })

      const connectionModule = (proxyClient.connection as any)
      const result = await connectionModule.waitForNetworkReady(5000)
      expect(result).toBe(true)

      // Confirm we did NOT emit the "waiting for network" diagnostic —
      // the short-circuit must bail before touching the console store
      // or registering event listeners.
      const consoleCalls = vi.mocked(mockStores.console.addEvent).mock.calls.map(c => c[0])
      expect(
        consoleCalls.some(msg => typeof msg === 'string' && msg.includes('Waiting for network'))
      ).toBe(false)

      proxyClient.cancelReconnect()
    })

    it('attemptReconnect skips WebSocket creation when network is not available', async () => {
      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise
      mockStores.connection.getStatus.mockReturnValue('online')

      // Simulate disconnect to enter reconnecting state
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Prepare new mock client
      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)
      mockClientFactory.mockClear()

      // Set network offline BEFORE the reconnect attempt fires
      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })

      // Advance past the reconnect delay (1s for attempt 1)
      await vi.advanceTimersByTimeAsync(1000)

      // The network wait timeout (15s default) needs to expire
      await vi.advanceTimersByTimeAsync(15_000)

      // No new client should have been created — we skipped the attempt
      expect(mockClientFactory).not.toHaveBeenCalled()

      // CONNECTION_ERROR should have been sent to the machine (triggers retry)
      expect(mockStores.console.addEvent).toHaveBeenCalledWith(
        'Reconnect skipped: network not available',
        'connection'
      )
    })

    it('attemptReconnect proceeds normally when network is online', async () => {
      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })

      // Connect first
      const connectPromise = xmppClient.connect({
        jid: 'user@example.com',
        password: 'secret',
        server: 'example.com',
        skipDiscovery: true,
      })
      mockXmppClientInstance._emit('online')
      await connectPromise
      mockStores.connection.getStatus.mockReturnValue('online')

      // Simulate disconnect to enter reconnecting state
      mockXmppClientInstance._emit('disconnect', { clean: false })

      // Prepare new mock client for reconnect
      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)
      mockClientFactory.mockClear()

      // Advance past the reconnect delay
      await vi.advanceTimersByTimeAsync(1000)

      // New client SHOULD have been created (network is online)
      expect(mockClientFactory).toHaveBeenCalled()
    })
  })
})
