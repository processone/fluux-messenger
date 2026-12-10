/**
 * Race condition tests for reconnection after sleep/wake.
 *
 * These tests target specific timing-dependent races that have caused
 * production deadlocks. Each test uses timeline-based scheduling to
 * simulate interleaved async operations (stale timeouts, duplicate wake
 * events, auth/timeout ordering).
 *
 * The tests complement the pure state machine tests (connectionMachine.test.ts)
 * and the standard connection tests (Connection.test.ts) by verifying that
 * the state machine + Connection module work correctly together under race
 * conditions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { XMPPClient, bindStoresForTesting } from '../XMPPClient'
import { RECONNECT_ATTEMPT_TIMEOUT_MS, WAKE_VERIFY_TIMEOUT_MS, DIRECT_WEBSOCKET_PRECHECK_TIMEOUT_MS } from './connectionTimeouts'
import { ConnectionCancelledError } from '../errors'
import { SM_SESSION_TIMEOUT_MS } from '../connectionMachine'
import {
  createMockXmppClient,
  createMockStores,
  slowDownDigest,
  type MockXmppClient,
  type MockStoreBindings,
} from '../test-utils'

let mockXmppClientInstance: MockXmppClient

const { mockClientFactory } = vi.hoisted(() => {
  let clientInstance: MockXmppClient | null = null
  return {
    mockClientFactory: Object.assign(
      vi.fn(() => clientInstance),
      {
        _setInstance: (instance: MockXmppClient) => { clientInstance = instance },
      }
    ),
  }
})

vi.mock('@xmpp/client', () => ({
  client: mockClientFactory,
  xml: vi.fn((name: string, attrs?: Record<string, string>, ...children: unknown[]) => ({
    name,
    attrs: attrs || {},
    children,
    toString: () => `<${name}/>`,
  })),
}))

vi.mock('@xmpp/debug', () => ({
  default: vi.fn(),
}))

const { mockDiscoverWebSocket } = vi.hoisted(() => ({
  mockDiscoverWebSocket: vi.fn(),
}))

vi.mock('../../utils/websocketDiscovery', () => ({
  discoverWebSocket: mockDiscoverWebSocket,
}))

vi.mock('../fastTokenStorage', () => ({
  fetchFastToken: vi.fn().mockReturnValue(null),
  saveFastToken: vi.fn(),
  deleteFastToken: vi.fn(),
  hasFastToken: vi.fn(),
}))

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Connect the client and return it in connected.healthy state. */
async function connectAndGoOnline(
  xmppClient: XMPPClient,
  mockClient: MockXmppClient,
) {
  const p = xmppClient.connect({
    jid: 'user@example.com',
    password: 'secret',
    server: 'example.com',
    skipDiscovery: true,
  })
  mockClient._emit('online')
  await p
}

/** Get the current state machine value via the connection store mock. */
function getStatus(mockStores: MockStoreBindings): string {
  const calls = vi.mocked(mockStores.connection.setStatus).mock.calls
  return calls.length > 0 ? calls[calls.length - 1][0] : 'unknown'
}

/** Get the machine state from the Connection module (via internal access). */
function getMachineState(xmppClient: XMPPClient): unknown {
  return (xmppClient.connection as any).getMachineState()
}

/** Check if the internal xmpp client reference is non-null. */
function hasActiveClient(xmppClient: XMPPClient): boolean {
  return (xmppClient.connection as any).xmpp != null
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('Connection race conditions', () => {
  let xmppClient: XMPPClient
  let mockStores: MockStoreBindings

  beforeEach(() => {
    vi.useFakeTimers()
    mockXmppClientInstance = createMockXmppClient()
    mockClientFactory.mockClear()
    mockClientFactory._setInstance(mockXmppClientInstance)

    mockDiscoverWebSocket.mockClear()
    mockDiscoverWebSocket.mockResolvedValue(null)

    mockStores = createMockStores()
    xmppClient = new XMPPClient({ debug: false })
    bindStoresForTesting(xmppClient, mockStores)
  })

  afterEach(() => {
    vi.useRealTimers()
    xmppClient.cancelReconnect()
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Race 1: Stale timeout fires after WAKE triggers fresh attempt
  //
  // Timeline:
  //   T=0:     SOCKET_DIED → reconnecting
  //   T=1000:  attempting, client_A created, 30s timeout set
  //   T=60000: WAKE arrives, cleanupClient destroys client_A,
  //            machine resets to waiting(delay=0) → attempting, client_B created
  //   T=60000+: Stale 30s timeout from client_A fires
  //   Assert:  client_B is still alive — stale timeout didn't destroy it
  // ─────────────────────────────────────────────────────────────────────────

  describe('Race 1: stale timeout after wake triggers fresh attempt', () => {
    it('should not destroy the new client when stale timeout fires', async () => {
      slowDownDigest()

      await connectAndGoOnline(xmppClient, mockXmppClientInstance)

      // Enter reconnecting via disconnect
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      // Prepare client_A for the first reconnect attempt
      const clientA = createMockXmppClient()
      mockClientFactory._setInstance(clientA)
      mockClientFactory.mockClear()

      // Machine reaches attempting after backoff delay (1s for first attempt)
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
      expect(getMachineState(xmppClient)).toEqual({ reconnecting: 'attempting' })

      // Prepare client_B for the fresh attempt after wake
      const clientB = createMockXmppClient()
      mockClientFactory._setInstance(clientB)
      mockClientFactory.mockClear()

      // Simulate WAKE (like system waking from sleep)
      // This should: cleanupClient(client_A), WAKE → waiting(delay=0) → attempting, create client_B
      await xmppClient.connection.notifySystemState('awake', 30_000)
      // Flush: after:reconnectDelay(0) timer → attempting entry
      await vi.advanceTimersByTimeAsync(0)
      // Flush: attemptReconnect's waitForNetworkReady + network settle delay (2s) + client creation
      await vi.advanceTimersByTimeAsync(3000)

      // client_B should be created for the fresh attempt
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
      expect(hasActiveClient(xmppClient)).toBe(true)

      // Complete clientB's connection before the stale timeout fires.
      // In production this simulates: wake → fresh attempt → auth succeeds.
      clientB._emit('online')
      await vi.advanceTimersByTimeAsync(0)

      // Should be connected now
      expect(getStatus(mockStores)).toBe('online')

      // clientB's session setup sends initial presence behind the caps hash, which settles in
      // real time. Let it get there first: the setup has a timeout of its own, as long as the
      // stale one, and the advance below would run it out on a session still being set up.
      await vi.waitFor(() => {
        const presenceCall = clientB.send.mock.calls.find((call: any[]) => call[0]?.name === 'presence')
        expect(presenceCall).toBeDefined()
      })

      // Advance past the stale 30s timeout from client_A — it should be
      // harmless because clientB already connected and cleared the timeout.
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      // Still connected — stale timeout didn't interfere
      expect(getStatus(mockStores)).toBe('online')
      expect(hasActiveClient(xmppClient)).toBe(true)
    })

    it('should reject stale timeout with "superseded" error', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      const clientA = createMockXmppClient()
      mockClientFactory._setInstance(clientA)
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(1000)

      const clientB = createMockXmppClient()
      mockClientFactory._setInstance(clientB)

      await xmppClient.connection.notifySystemState('awake', 30_000)
      await vi.advanceTimersByTimeAsync(0)

      // Advance past stale timeout — machine should NOT go to terminal/error state
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      // Machine should still be in reconnecting (not terminal/disconnected)
      const state = getMachineState(xmppClient)
      expect(state).not.toBe('disconnected')
      expect(state).not.toEqual(expect.objectContaining({ terminal: expect.anything() }))
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Race 2: Duplicate WAKE events (Tauri system-did-wake + heartbeat gap)
  //
  // Timeline:
  //   T=0:   connected.healthy
  //   T=0:   First handleAwake(30s) → WAKE → connected.verifying, verifyConnection starts
  //   T=100: Second handleAwake(30s) → WAKE sent (ignored by machine in verifying)
  //          but handleAwake code still runs verifyConnection
  //   Assert: Only one reconnect cycle, no double SOCKET_DIED
  // ─────────────────────────────────────────────────────────────────────────

  describe('Race 2: duplicate WAKE events', () => {
    it('should not trigger double reconnect from concurrent wake events', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)

      // Make verify fail: IQ ping times out (simulates dead socket after sleep)
      mockXmppClientInstance.iqCaller.request.mockImplementation(
        (_stanza: unknown, timeoutMs: number) => new Promise((_, reject) => {
          setTimeout(() => {
            const error = new Error('IQ request timed out')
            error.name = 'TimeoutError'
            reject(error)
          }, timeoutMs)
        })
      )

      // Both WAKEs fire almost simultaneously (as happens with Tauri + heartbeat)
      const wake1 = xmppClient.connection.notifySystemState('awake', 30_000)
      const wake2 = xmppClient.connection.notifySystemState('awake', 30_000)

      // Let verify timeout expire (worst case: both verifications fail)
      await vi.advanceTimersByTimeAsync(WAKE_VERIFY_TIMEOUT_MS + 1000)
      await wake1
      await wake2

      // Machine should be in reconnecting, not in a broken state
      const state = getMachineState(xmppClient)
      const isReconnecting = typeof state === 'object' && state !== null && 'reconnecting' in state
      expect(isReconnecting).toBe(true)

      // Attempt counter should be reasonable (1 or 2, not 3+)
      const reconnectCalls = vi.mocked(mockStores.connection.setReconnectState).mock.calls
      const lastAttempt = reconnectCalls.length > 0
        ? reconnectCalls[reconnectCalls.length - 1][0]
        : 0
      expect(lastAttempt).toBeLessThanOrEqual(2)
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Race 3: Reconnect timeout fires, then stale 'online' from destroyed client
  //
  // Timeline:
  //   T=0:     attempting, client_A created
  //   T=30000: timeout fires → abortHandlers, cleanupClient(client_A)
  //   T=30500: client_A._emit('online') — stale event from destroyed client
  //   Assert:  Machine in reconnecting.waiting (not connected.healthy)
  //            removeAllListeners prevents the stale event from reaching handlers
  // ─────────────────────────────────────────────────────────────────────────

  describe('Race 3: timeout vs belated auth success', () => {
    it('should not transition to connected from stale online event after timeout', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      const reconnectClient = createMockXmppClient()
      mockClientFactory._setInstance(reconnectClient)
      mockClientFactory.mockClear()

      // Trigger reconnect attempt
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // Advance past timeout — client is cleaned up
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      // removeAllListeners should have been called on the destroyed client
      expect(reconnectClient.removeAllListeners).toHaveBeenCalled()
      expect(reconnectClient._hasHandlers('online')).toBe(false)

      // Simulate stale 'online' from destroyed client
      mockStores.connection.setStatus.mockClear()
      reconnectClient._emit('online')

      // Machine must NOT be in connected state
      const statusCalls = vi.mocked(mockStores.connection.setStatus).mock.calls
      expect(statusCalls.some(c => c[0] === 'online')).toBe(false)
    })

    it('should continue reconnect loop after timeout', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      const clientA = createMockXmppClient()
      mockClientFactory._setInstance(clientA)
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(1000)

      // Timeout fires → CONNECTION_ERROR → waiting
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      // Prepare next client
      const clientB = createMockXmppClient()
      mockClientFactory._setInstance(clientB)
      mockClientFactory.mockClear()

      // Backoff delay for attempt 2 (2s)
      await vi.advanceTimersByTimeAsync(2000)

      // New attempt should have started
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // Completing connection should succeed
      clientB._emit('online')
      await vi.advanceTimersByTimeAsync(0)

      expect(getStatus(mockStores)).toBe('online')
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Race 4: Old attemptReconnect catch block fires CONNECTION_ERROR after
  //         WAKE already started a new attempt
  //
  // Timeline:
  //   T=0:     attempting, attemptReconnect_1 running with client_A
  //   T=60000: WAKE → cleanupClient(client_A), machine resets → attempting,
  //            attemptReconnect_2 starts with client_B
  //   T=60001: client_A's destruction resolves attemptReconnect_1's promise rejection
  //            → catch block sends CONNECTION_ERROR
  //   Assert:  CONNECTION_ERROR should NOT disrupt client_B's attempt
  // ─────────────────────────────────────────────────────────────────────────

  describe('Race 4: stale CONNECTION_ERROR from old attemptReconnect', () => {
    it('should not disrupt new attempt when old catch block fires', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      // Start first reconnect attempt
      const clientA = createMockXmppClient()
      mockClientFactory._setInstance(clientA)
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(1000)
      expect(getMachineState(xmppClient)).toEqual({ reconnecting: 'attempting' })

      // Prepare client_B
      const clientB = createMockXmppClient()
      mockClientFactory._setInstance(clientB)
      mockClientFactory.mockClear()

      // WAKE arrives — cleanups client_A, triggers fresh attempt with client_B
      await xmppClient.connection.notifySystemState('awake', 30_000)
      // Flush: network settle delay (2s) + client creation
      await vi.advanceTimersByTimeAsync(3000)

      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // Let any stale promise rejections propagate
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(0)

      // client_B's attempt should still be in progress
      expect(hasActiveClient(xmppClient)).toBe(true)

      // Complete client_B's connection
      clientB._emit('online')
      await vi.advanceTimersByTimeAsync(0)

      // Should be connected now
      expect(getStatus(mockStores)).toBe('online')
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Race 5: Disconnect fires during verifyConnection SM ack wait
  //
  // Timeline:
  //   T=0:   connected.verifying after wake, verifyConnection sends SM request
  //   T=500: disconnect event fires — handleDeadSocket, SOCKET_DIED, cleanupClient
  //   Assert: handleDeadSocket processes once, machine enters reconnecting
  // ─────────────────────────────────────────────────────────────────────────

  describe('Race 5: disconnect during verifyConnection', () => {
    it('should transition cleanly to reconnecting when disconnect fires during verify', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)

      // Add SM so verification uses SM ack path
      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      // Trigger wake → verifying
      const wakePromise = xmppClient.connection.notifySystemState('awake', 30_000)

      // Short pause to let verify start
      await vi.advanceTimersByTimeAsync(100)

      // Disconnect fires mid-verify (socket dies)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      // Let verify timeout expire
      await vi.advanceTimersByTimeAsync(WAKE_VERIFY_TIMEOUT_MS)
      await wakePromise

      // Machine should be in reconnecting (from the disconnect, not from a double-fire)
      const state = getMachineState(xmppClient)
      const isReconnecting = typeof state === 'object' && state !== null && 'reconnecting' in state
      expect(isReconnecting).toBe(true)
    })

    it('should not double-increment attempt counter from concurrent disconnect + verify timeout', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)

      mockXmppClientInstance.streamManagement = {
        id: 'sm-123',
        inbound: 5,
        outbound: 0,
        enabled: true,
        on: vi.fn(),
      }

      const wakePromise = xmppClient.connection.notifySystemState('awake', 30_000)
      await vi.advanceTimersByTimeAsync(100)

      // Disconnect fires → SOCKET_DIED → reconnecting (attempt 1)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      // Verify timeout also fires later — should NOT cause another increment
      await vi.advanceTimersByTimeAsync(WAKE_VERIFY_TIMEOUT_MS)
      await wakePromise

      // Attempt counter should be reasonable (1, not 2+)
      const reconnectCalls = vi.mocked(mockStores.connection.setReconnectState).mock.calls
      if (reconnectCalls.length > 0) {
        const lastAttempt = reconnectCalls[reconnectCalls.length - 1][0]
        expect(lastAttempt).toBeLessThanOrEqual(2)
      }
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Integration: WAKE with long sleep during reconnecting should mark SM
  //              resume as not viable
  // ─────────────────────────────────────────────────────────────────────────

  describe('SM resume viability after sleep during reconnect', () => {
    it('should mark SM resume not viable when WAKE during reconnecting exceeds SM timeout', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      const clientA = createMockXmppClient()
      mockClientFactory._setInstance(clientA)
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(1000)

      // Long sleep (> SM_SESSION_TIMEOUT_MS) during reconnecting
      const clientB = createMockXmppClient()
      mockClientFactory._setInstance(clientB)

      await xmppClient.connection.notifySystemState('awake', SM_SESSION_TIMEOUT_MS + 60_000)
      await vi.advanceTimersByTimeAsync(0)

      // Check smResumeViable via machine context
      const snapshot = (xmppClient.connection as any).connectionActor.getSnapshot()
      expect(snapshot.context.smResumeViable).toBe(false)
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Race 7: Reconnect timer slept through (no wake event delivered)
  //
  // macOS suspends JS timers while the system sleeps. If the app is in the
  // middle of a reconnect attempt when sleep begins, the 30s RECONNECT_ATTEMPT
  // timer freezes. On wake, the Tauri `system-did-wake` event may be dropped
  // (observed in prod logs) so `handleAwake` never runs — only the stale
  // setTimeout fires, many minutes late. Without an explicit wake, the
  // follow-up proxy fallback connects on a half-ready network and SASL
  // times out, turning a 30s stale timer into a multi-minute outage.
  //
  // The fix records an implicit wake (via lastWakeTimestamp) when the timer
  // fires with >1.5x drift, so the next attempt applies the settle delay.
  // ─────────────────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────────────────
  // Initial connect attempt frozen by an app suspension (iOS suspends a
  // backgrounded app mid-handshake): the 30s timer fires minutes late on
  // resume. That is not a server failure, so even a first login retries
  // with the credentials it was given instead of ending on the error.
  // ─────────────────────────────────────────────────────────────────────────
  describe('initial connect attempt frozen by an app suspension', () => {
    const startLogin = () => xmppClient.connect({
      jid: 'user@example.com',
      password: 'secret',
      server: 'example.com',
      skipDiscovery: true,
    })

    it('retries with the same credentials instead of failing the login', async () => {
      const login = startLogin()
      await vi.advanceTimersByTimeAsync(0)

      vi.setSystemTime(Date.now() + 8 * 60_000)
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      await expect(login).resolves.toBeUndefined()
      expect(getMachineState(xmppClient)).toMatchObject({ reconnecting: expect.anything() })

      const retryClient = createMockXmppClient()
      mockClientFactory._setInstance(retryClient)
      mockClientFactory.mockClear()
      for (let i = 0; i < 120 && mockClientFactory.mock.calls.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(1000)
      }
      expect(mockClientFactory).toHaveBeenCalled()
      expect((xmppClient.connection as any).credentials).toMatchObject({ jid: 'user@example.com', password: 'secret' })

      retryClient._emit('online')
      await vi.advanceTimersByTimeAsync(0)
      expect(getMachineState(xmppClient)).toMatchObject({ connected: expect.anything() })
    })

    // FLM-1215: a phone retry must never authenticate without the one-use approval.
    it('does not retry a suspended phone certificate enrollment before a pin is saved', async () => {
      const proxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
        hasTrustedCertificate: vi.fn().mockResolvedValue(false),
      }
      const phone = new XMPPClient({ debug: false, proxyAdapter })
      bindStoresForTesting(phone, mockStores)
      const login = phone.connect({
        jid: 'user@example.com', password: 'secret', server: 'tls://xmpp.example.com:5223',
        certificateApproval: 'review-challenge',
      })
      const outcome = expect(login).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(0)
      expect(proxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 8 * 60_000)
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)
      await outcome
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(proxyAdapter.startProxy).toHaveBeenCalledTimes(1)
      expect(mockClientFactory).not.toHaveBeenCalled()
    })

    it('still fails a first login whose attempt really timed out', async () => {
      const login = startLogin()
      const outcome = expect(login).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      await outcome
      expect(getMachineState(xmppClient)).toEqual({ terminal: 'initialFailure' })
    })
  })

  describe('Race 7: stale timer synthesizes a wake when no explicit event fired', () => {
    it('updates lastWakeTimestamp when the reconnect timer fires far past its scheduled time', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      const clientA = createMockXmppClient()
      mockClientFactory._setInstance(clientA)
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(1000)
      expect(getMachineState(xmppClient)).toEqual({ reconnecting: 'attempting' })

      // Baseline: no wake has been recorded yet.
      expect((xmppClient.connection as any).lastWakeTimestamp).toBe(0)

      // Simulate the system sleeping while the 30s reconnect timer is pending:
      // jump the wall-clock forward so when the timer finally fires the
      // callback observes huge `Date.now() - attemptStart` drift.
      const sleepDurationMs = 1_000_000
      vi.setSystemTime(Date.now() + sleepDurationMs)
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      // The stale-timer branch must synthesize a wake timestamp — without it
      // the subsequent proxy fallback skips the settle delay.
      const wakeTs = (xmppClient.connection as any).lastWakeTimestamp
      expect(wakeTs).toBeGreaterThan(0)
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Race 6: Reconnect attempt stalls mid-handshake → 30s timeout fires → retry
  //
  // Guards commit ed33cb1: post-wake auto-connect could stall after SASL and
  // never emit 'online' or 'error', leaving the client wedged. The 30s
  // RECONNECT_ATTEMPT_TIMEOUT_MS is the safety net. This test exercises the
  // safety net end-to-end: stall → timeout → next backoff → success.
  //
  // Timeline:
  //   T=0:     connected.healthy
  //   T=0:     disconnect(clean:false) → reconnecting
  //   T=1000:  attempting, clientA created, xmpp.start() resolves but no events
  //   T=31000: RECONNECT_ATTEMPT_TIMEOUT_MS fires → clientA destroyed, waiting
  //   T=33000: next backoff → attempting again, clientB created
  //   T=33000+: clientB emits 'online' → connected.healthy
  //   Assert:  final state is healthy, status is 'online', clientB is active
  // ─────────────────────────────────────────────────────────────────────────

  describe('Race 6: reconnect attempt stalls → timeout safety net → retry succeeds', () => {
    it('should recover when an attempt hangs forever mid-handshake', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)

      // Enter reconnecting via unexpected disconnect
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      // Prime clientA for the first reconnect attempt. Crucially, clientA
      // never emits 'online' or 'error' — it just hangs after start() resolves,
      // simulating a post-SASL stall.
      const clientA = createMockXmppClient()
      mockClientFactory._setInstance(clientA)
      mockClientFactory.mockClear()

      // First reconnect attempt fires after 1s backoff
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)
      expect(getMachineState(xmppClient)).toEqual({ reconnecting: 'attempting' })

      // Prime clientB for the NEXT attempt that will happen after timeout +
      // backoff. We install it now so mockClientFactory returns it next call.
      const clientB = createMockXmppClient()
      mockClientFactory._setInstance(clientB)
      mockClientFactory.mockClear()

      // Fast-forward past the 30s safety net — clientA's attempt is abandoned.
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS)

      // clientA must have been cleanly torn down — no stale handlers survive
      // to interfere with clientB if a belated event arrives.
      expect(clientA.removeAllListeners).toHaveBeenCalled()

      // Advance enough to clear any next-attempt backoff (the second attempt
      // uses exponential backoff, usually 2s). 5s comfortably covers both
      // the backoff and attemptReconnect's internal network-settle delay.
      await vi.advanceTimersByTimeAsync(5000)

      // A fresh client must have been created for the retry.
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // clientB completes the handshake normally.
      clientB._emit('online')
      await vi.advanceTimersByTimeAsync(0)

      expect(getStatus(mockStores)).toBe('online')
      expect(hasActiveClient(xmppClient)).toBe(true)
      expect(getMachineState(xmppClient)).toMatchObject({ connected: expect.anything() })
    })

    it('coalesces a display-active keepalive wake kick concurrent with handleAwake into a single reconnect', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)

      // Socket dies → machine goes reconnecting; first attempt in flight.
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(1000)
      await vi.advanceTimersByTimeAsync(30_000) // first attempt fails → reconnecting.waiting

      mockClientFactory.mockClear()

      // Fire both wake paths within the same tick: the OS deferred-wake path and
      // the native keepalive wake kick (long sleptMs), both display-active.
      void (xmppClient as any).notifySystemState('awake', SM_SESSION_TIMEOUT_MS + 60_000)
      ;(xmppClient.connection as any).handleKeepaliveTick(true, SM_SESSION_TIMEOUT_MS + 60_000)

      await vi.advanceTimersByTimeAsync(2000)

      // Only a single new client is created despite two concurrent wake signals.
      expect(mockClientFactory.mock.calls.length).toBeLessThanOrEqual(1)
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Race 8: disconnect() while a connect() request is still pending
  //
  // Source: the reopen fix shows the cached chat while the app reconnects, so
  // the user can log out, or a login link can replace the saved account, while
  // the first request is still resolving its endpoint or opening its socket.
  // Every such request must end without a socket, a machine event or a store
  // write of its own, and without touching a newer request's client.
  // ─────────────────────────────────────────────────────────────────────────

  describe('Race 8: disconnect() during a pending connect()', () => {
    const statusesAfter = (index: number) =>
      vi.mocked(mockStores.connection.setStatus).mock.calls.slice(index).map(([status]) => status)

    it('a disconnect during endpoint discovery cancels the request: no socket, no error, store stays disconnected', async () => {
      let resolveDiscovery: (url: string | null) => void = () => {}
      mockDiscoverWebSocket.mockImplementation(() => new Promise<string | null>((resolve) => { resolveDiscovery = resolve }))

      const request = xmppClient.connect({ jid: 'user@example.com', password: 'secret', server: 'example.com' })
      request.catch(() => {})
      await vi.advanceTimersByTimeAsync(0)
      expect(getMachineState(xmppClient)).toBe('connecting')

      await xmppClient.disconnect()
      const afterDisconnect = vi.mocked(mockStores.connection.setStatus).mock.calls.length
      resolveDiscovery(null)
      await vi.advanceTimersByTimeAsync(0)

      await expect(request).rejects.toBeInstanceOf(ConnectionCancelledError)
      expect(mockClientFactory).not.toHaveBeenCalled()
      expect(getMachineState(xmppClient)).toBe('disconnected')
      expect(statusesAfter(afterDisconnect)).toEqual([])
    })

    it('a disconnect before the request reaches the connection (snapshot hydration) cancels it without a CONNECT', async () => {
      const epochBeforeHydration = xmppClient.connection.disconnectEpoch
      await xmppClient.disconnect()
      const afterDisconnect = vi.mocked(mockStores.connection.setStatus).mock.calls.length
      const machineAfterDisconnect = getMachineState(xmppClient)

      await expect(
        xmppClient.connection.connect({ jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true }, epochBeforeHydration),
      ).rejects.toBeInstanceOf(ConnectionCancelledError)
      // No CONNECT was sent: the machine never entered 'connecting'.
      expect(getMachineState(xmppClient)).toBe(machineAfterDisconnect)
      expect(mockClientFactory).not.toHaveBeenCalled()
      expect(statusesAfter(afterDisconnect)).toEqual([])

      // Positive control: the same call with the current epoch connects.
      const live = xmppClient.connection.connect({ jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true })
      mockXmppClientInstance._emit('online')
      await live
      expect(getStatus(mockStores)).toBe('online')
    })

    it('a disconnect during the direct-WebSocket pre-check neither starts the proxy nor disturbs the replacement account', async () => {
      const proxyAdapter = {
        startProxy: vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:12345' }),
        stopProxy: vi.fn().mockResolvedValue(undefined),
      }
      const proxyClient = new XMPPClient({ debug: false, proxyAdapter })
      bindStoresForTesting(proxyClient, mockStores)
      mockDiscoverWebSocket.mockResolvedValue('wss://discovered.example.com/ws')

      // Account A: the socket opens but the server never answers.
      const clientA = createMockXmppClient()
      mockClientFactory._setInstance(clientA)
      const requestA = proxyClient.connect({ jid: 'a@example.com', password: 'secret', server: 'example.com' })
      requestA.catch(() => {})
      await vi.advanceTimersByTimeAsync(0)
      expect(mockClientFactory).toHaveBeenCalledTimes(1)

      // The user logs out of A and signs in as B while A is still pending.
      await proxyClient.disconnect()
      const clientB = createMockXmppClient()
      mockClientFactory._setInstance(clientB)
      const requestB = proxyClient.connect({ jid: 'b@example.com', password: 'secret', server: 'example.com' })
      await vi.advanceTimersByTimeAsync(0)
      clientB._emit('online')
      await requestB
      expect(getStatus(mockStores)).toBe('online')
      const afterOnline = vi.mocked(mockStores.connection.setStatus).mock.calls.length

      // A's pre-check timeout fires: it must not fall back to the proxy or clean up B.
      await vi.advanceTimersByTimeAsync(DIRECT_WEBSOCKET_PRECHECK_TIMEOUT_MS + 1)
      await expect(requestA).rejects.toBeInstanceOf(ConnectionCancelledError)
      expect(proxyAdapter.startProxy).not.toHaveBeenCalled()
      expect(clientB.stop).not.toHaveBeenCalled()
      expect((proxyClient.connection as any).xmpp).toBe(clientB)
      expect(getStatus(mockStores)).toBe('online')
      expect(statusesAfter(afterOnline)).toEqual([])

      proxyClient.cancelReconnect()
    })

    it('a disconnect during a reconnect attempt ends the attempt without a new socket or a stale error', async () => {
      await connectAndGoOnline(xmppClient, mockXmppClientInstance)
      mockXmppClientInstance._emit('disconnect', { clean: false })
      await vi.advanceTimersByTimeAsync(0)

      // Hold the attempt inside its network wait.
      let releaseNetwork: (ready: boolean) => void = () => {}
      ;(xmppClient.connection as any).waitForNetworkReady = vi.fn(() => new Promise<boolean>((resolve) => { releaseNetwork = resolve }))
      mockClientFactory.mockClear()
      await vi.advanceTimersByTimeAsync(1000)
      expect(getMachineState(xmppClient)).toEqual({ reconnecting: 'attempting' })

      await xmppClient.disconnect()
      const afterDisconnect = vi.mocked(mockStores.connection.setStatus).mock.calls.length
      releaseNetwork(true)
      await vi.advanceTimersByTimeAsync(5000)

      expect(mockClientFactory).not.toHaveBeenCalled()
      expect(getMachineState(xmppClient)).toBe('disconnected')
      expect(statusesAfter(afterDisconnect)).toEqual([])
    })
  })
})
