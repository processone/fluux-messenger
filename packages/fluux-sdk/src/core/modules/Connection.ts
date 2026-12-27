import type { DiscoveryDiagnostics } from '../../utils/websocketDiscovery'
import type { DiscoveryFailure, SmResumptionState } from '../types/connection'
import { client, Client, Element, xml, jid as parseJid } from '@xmpp/client'
import { getMechanism } from '@xmpp/client/lib/createOnAuthenticate.js'
import { createActor } from 'xstate'
import { BaseModule, type ModuleDependencies } from './BaseModule'
import type { ClientState, ConnectOptions, ConnectionMethod, SystemState } from '../types'
import { getBareJid, getDomain, getLocalPart, getResource } from '../jid'
import { scramRefusalOf, ScramServerVerificationError } from '../scramServerSignature'
import { getClientIdentity, getClientFeatures } from '../caps'
import { NS_DISCO_INFO, NS_PING, NS_TIME } from '../namespaces'
import { logDebug, logInfo, logWarn, logError as logErr } from '../logger'
import {
  type SmPatchState,
  COUNTED_STANZAS,
  createSmPatchState,
  flushSmAckDebounce,
  clearSmAckDebounce,
  setSmAckImmediate,
} from './smPatches'
import {
  connectionMachine,
  getConnectionStatusFromState,
  getReconnectInfoFromContext,
  isTerminalState,
  type ConnectionActor,
  type ConnectionMachineEvent,
  type ConnectionStateValue,
} from '../connectionMachine'
import {
  withTimeout,
  forceDestroyClient,
  isDeadSocketError,
  computeNetworkSettleMs,
  computePostWakeSettleMs,
  didTimerSleepThrough,
} from './connectionUtils'
import {
  DIRECT_WEBSOCKET_PRECHECK_TIMEOUT_MS,
  CLIENT_STOP_TIMEOUT_MS,
  DISCONNECT_CLEANUP_TIMEOUT_MS,
  NETWORK_READY_TIMEOUT_MS,
  RECONNECT_ATTEMPT_TIMEOUT_MS,
  SASL_AUTH_TIMEOUT_MS,
  VERIFY_CONNECTION_TIMEOUT_MS,
  WAKE_VERIFY_TIMEOUT_MS,
  FOREGROUND_VERIFY_TIMEOUT_MS,
  XMPP_STREAM_OPEN_TIMEOUT_MS,
} from './connectionTimeouts'
import {
  shouldSkipDiscovery,
  getWebSocketUrl,
  discoverWebSocketUrl,
  reportDiscoveryFallback,
  FAST_XEP0156_DISCOVERY_TIMEOUT_MS,
  resolveWebSocketUrl,
  fallbackWebSocketUrlFor,
} from './serverResolution'
import { SmPersistence } from './smPersistence'
import type { AccountStorageWrites } from './accountStorageWrites'
import { InboundRecovery } from './inboundRecovery'
import { resolveSmRequestSeconds } from './smResumptionPolicy'
import { ClientStateIndication } from './clientStateIndication'
import { fetchFastToken, saveFastToken, deleteFastToken } from '../fastTokenStorage'
import { invalidateFastTokenOnServer } from '../fastTokenInvalidation'
import { FastExchangeEndedError, FastServerProofError, FastTokenFailureError, refuseUnverifiedSignIn } from '../fastServerProof'
import { buildUserAgentElement } from '../userAgent'
import { ProxyManager } from './proxyManager'
import { ConnectionSecurityTracker } from './connectionSecurity'
import { isConnectionTraceEnabled } from './connectionDiagnostics'
import { endpointForDiagnostics, redactWebSocketUrls, webSocketEndpointForDiagnostics } from '../../utils/websocketDiagnostics'
import { humanizeStreamError } from './streamErrors'
import { ConnectionError, humanizeTransportError, classifyConnectionError, extractTransportErrorClass } from './transportErrors'
import { FastTokenLogoutError, ConnectionCancelledError } from '../errors'
import { gateAuthenticationWrites } from '../authenticationWriteGate'
import { AuthenticationTracker } from './authentication'
import { installXmppClientAdaptations } from './xmppClientAdaptations'
import { createServerRequest, normalizeServerScheme, type ConnectionCredentials, type ConnectionSession, type ResolvedTransport } from './connectionSession'

// Dev-only error logging (checks Vite dev mode, excludes test mode)
const isDev = (() => {
  try {
    // @ts-expect-error - import.meta.env may not exist in all environments
    const env = typeof import.meta !== 'undefined' ? import.meta.env : undefined
    return env?.DEV === true && env?.MODE !== 'test'
  } catch {
    return false
  }
})()

const logError = (...args: unknown[]) => {
  if (isDev) {
    console.error('[XMPP]', ...args)
  }
}

type ConnectionProbeLabel = 'verify' | 'keepalive'
const KEEPALIVE_WAKE_THRESHOLD_MS = 180_000

// Stream/SASL auth failures are terminal and should not be retried.
// Keep this list explicit to avoid classifying generic stanza `type="auth"`
// errors (e.g. PEP/pubsub permissions) as account authentication failures.
const AUTH_STREAM_ERROR_MARKERS = [
  'not-authorized',
  'invalid-authzid',
  'invalid-mechanism',
  'mechanism-too-weak',
  'credentials-expired',
  'temporary-auth-failure',
]

const isAuthStreamError = (message: string): boolean =>
  AUTH_STREAM_ERROR_MARKERS.some(marker => message.includes(marker))

/** States in which the session is over and only a new connect() starts another. */
const isSessionEndState = (state: ConnectionStateValue): boolean =>
  state === 'disconnected' || isTerminalState(state)

/**
 * Thrown by `runTimedConnectionAttempt` when its timeout fires for a client
 * that has already been replaced by a newer attempt. The outer `connect()`
 * catch uses `instanceof` to swallow it silently instead of emitting a
 * spurious CONNECTION_ERROR on the new attempt.
 */
class SupersededConnectionAttemptError extends Error {
  constructor(timeoutLabel: string) {
    super(`${timeoutLabel} superseded`)
    this.name = 'SupersededConnectionAttemptError'
  }
}

/**
 * A connection attempt whose timeout fired long after it was due: the app or
 * the system was suspended mid-handshake, so the server never got a fair try.
 */
class SuspendedConnectionAttemptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SuspendedConnectionAttemptError'
  }
}

/**
 * How a return from inactivity is handled.
 *
 * After a system sleep the network stack may still be coming back (Wi-Fi,
 * DHCP, DNS), so reconnect attempts wait for it and the check is patient. A
 * mobile app returning from suspension finds the network up: only its socket
 * may be gone, so a short check decides and a dead socket reconnects at once.
 */
interface WakeKind {
  label: string
  verifyTimeoutMs: number
  networkMaySettle: boolean
  reconnectAtOnce: boolean
}

const SLEEP_WAKE: WakeKind = {
  label: 'awake',
  verifyTimeoutMs: WAKE_VERIFY_TIMEOUT_MS,
  networkMaySettle: true,
  reconnectAtOnce: false,
}

const FOREGROUND_RETURN: WakeKind = {
  label: 'foreground',
  verifyTimeoutMs: FOREGROUND_VERIFY_TIMEOUT_MS,
  networkMaySettle: false,
  reconnectAtOnce: true,
}

/**
 * Connection lifecycle and stream management module.
 *
 * Handles the XMPP connection lifecycle including:
 * - Connection establishment and disconnection
 * - XEP-0198: Stream Management (session resumption, message reliability)
 * - Automatic reconnection with exponential backoff (1s → 2s → 4s → ... → max 2 min)
 * - Dead socket detection and recovery (e.g., after system sleep)
 * - Connection event handling (online, offline, error, reconnecting)
 * - IQ handler registration (roster pushes, disco queries, pings)
 *
 * @remarks
 * The module implements custom reconnection logic instead of xmpp.js's built-in
 * reconnect to provide exponential backoff, user feedback (countdown), and
 * proper Stream Management state hydration for session resumption.
 *
 * Stream Management (XEP-0198) allows:
 * - Session resumption after brief disconnections (network switches, laptop sleep)
 * - Message reliability with acknowledgements
 * - 10-minute resumption window (server-configurable)
 *
 * @example
 * ```typescript
 * // Access via XMPPClient
 * await client.connect({ jid: 'user@example.com', password: 'secret', server: 'example.com' })
 * await client.disconnect()
 *
 * // Manual reconnection control
 * client.connection.cancelReconnect()
 * client.connection.nudgeReconnect()
 *
 * // Check connection health after sleep
 * const isAlive = await client.verifyConnection()
 * ```
 *
 * @category Modules
 */
export class Connection extends BaseModule {
  private xmpp: Client | null = null
  private readonly authentications = new WeakMap<Client, AuthenticationTracker>()
  private session: ConnectionSession | null = null

  private get credentials(): ConnectionCredentials | null {
    return this.session?.credentials ?? null
  }

  private get connectionMethod(): ConnectionMethod | null {
    return this.session?.transport.connectionMethod ?? null
  }

  // Pull-based gate evaluated at the top of attemptReconnect(). Defaults to
  // always-allowed so non-app SDK consumers (bots) reconnect unconditionally.
  private shouldAutoReconnect: () => boolean = () => true

  /**
   * XState connection state machine actor.
   * Replaces the error-prone boolean flags (isReconnecting, hasEverConnected,
   * isManualDisconnect, disconnectReason) with explicit, auditable state transitions.
   * See connectionMachine.ts for the state diagram and invariants.
   */
  private connectionActor: ConnectionActor

  private connectionSecurity: ConnectionSecurityTracker
  // Proxy lifecycle manager (start / restart / stop with fallback chain)
  private proxyManager: ProxyManager

  // Track SM resume state to properly handle 'fail' events
  // Stanzas in queue BEFORE resume should report as lost
  // Stanzas sent AFTER resume are normal sends that failed for other reasons
  private smResumeCompleted = false

  // Stanzas resent behind a SASL2 <success> that resumes the stream, in receipt
  // order, kept from the modules, and out of the Stream Management count of handled
  // stanzas, until that resumption is confirmed (see the `element` and `stanza`
  // listeners). `deliver` marks the ones xmpp.js emits as stanzas.
  private inlineResumeHold: { client: Client; received: Array<{ stanza: Element; deliver: boolean }> } | null = null

  // SM state persistence (cache + storage)
  private smPersistence: SmPersistence
  /** Stream Management resumption duration requested from the server (seconds). */
  private smRequestSeconds: number
  /** Id of the session whose `max` was last recorded, so inline Bind 2 enables are recorded once. */
  private smBegunId: string | null = null

  // SM patches state (ack debounce timer + original send reference)
  // See smPatches.ts for implementation details
  private smPatchState: SmPatchState = createSmPatchState()
  private readonly inboundRecovery = new WeakMap<Client, InboundRecovery>()

  // Set by handleDeadSocket to signal that error recovery is already in progress.
  // Prevents setupConnectionHandlers' error handler from rejecting the connection
  // promise and sending CONNECTION_ERROR that would disrupt the new reconnect.
  private deadSocketRecoveryInProgress = false

  // Single-flight guard for handleAwake(). Overlapping wake signals (Tauri
  // system-did-wake, system-did-wake-deferred, JS heartbeat, visibility) can
  // arrive concurrently; each would otherwise spawn its own cleanupClient +
  // attemptReconnect sequence and race with verifyConnection(). Coalescing them
  // into a single in-flight promise prevents the render storm that causes the
  // webview to hang after wake.
  private handleAwakeInFlight: Promise<void> | null = null

  // Native ticks can bunch up when the webview resumes. Keep one routine
  // health probe active so delayed timers cannot accumulate listeners and IQs.
  private healthCheckInFlight: Promise<boolean> | null = null

  // Monotonic identity for each xmpp.js client owned by this module. Health
  // events use it to distinguish stale callbacks from the active transport.
  private connectionGeneration = 0

  // Wall-clock time of the latest XEP-0198 acknowledgment observed by a
  // health probe. The value is diagnostic only and is never persisted.
  private lastSmAckTimestamp = 0
  private lastIncomingTimestamp = 0
  private lastOutgoingTimestamp = 0

  private readonly csi = new ClientStateIndication((element) => this.xmpp?.send(element))

  // Timestamp of last wake-from-sleep event. Used by attemptReconnect to add a
  // short settle delay — navigator.onLine goes true before the network path is
  // fully functional (DNS, TLS, Wi-Fi re-association), causing SASL timeouts.
  private lastWakeTimestamp = 0

  // Sleep duration that produced `lastWakeTimestamp`, used to scale the settle
  // delay by how long we were gone (undefined = source didn't report duration,
  // fall back to the policy default). See computeNetworkSettleMs for the bands.
  private lastSleepDurationMs: number | undefined = undefined

  // Timestamp when the connection was lost (set in handleDeadSocket).
  // Used to compute disconnect duration and pass it to XMPPClient so SM
  // resumption can skip heavy room refresh for short disconnects.
  private disconnectedAtTimestamp = 0

  // Callback for post-connection setup (roster, presence, carbons, etc.)
  private onConnectionSuccess?: (isResumption: boolean, previouslyJoinedRooms?: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }>, disconnectDurationMs?: number) => Promise<void>

  // Callback for disconnect notification
  private onDisconnect?: () => void

  // Callback for the end of a session (see setSessionEndedHandler)
  private onSessionEnded?: () => void

  // Callback for the start of a session (see setSessionStartedHandler)
  private onSessionStarted?: (isResumption: boolean) => void

  // Callback for stanza routing
  private onStanza?: (stanza: Element) => void

  // Track previous machine state to detect state-entry side effects
  private previousMachineState: ConnectionStateValue = 'idle'
  private disconnectOperationSeq = 0
  /** Aborted with each bump of the sequence, so a waiting attempt can release what it subscribed. */
  private retiredAttempts = new AbortController()
  // A wake can start another reconnect attempt while an earlier one is still held in setup.
  private reconnectAttemptSeq = 0

  /**
   * Generation of user disconnects. A `connect()` request belongs to the
   * generation it started in; `disconnect()` opens a new one and every pending
   * request of the old generation is cancelled (see {@link connect}). A caller
   * that does work of its own before calling `connect()` reads this first and
   * passes it as `requestEpoch`, so a disconnect during that work cancels the
   * whole request too.
   */
  get disconnectEpoch(): number {
    return this.disconnectOperationSeq
  }

  // Convenience accessors
  protected get stores() { return this.deps.stores! }
  protected get emit() { return this.deps.emit }
  protected get storageAdapter() { return this.deps.storageAdapter }

  private fetchStoredFastToken(jid: string) {
    return this.deps.fastTokenStorage
      ? fetchFastToken(jid, this.deps.fastTokenStorage)
      : fetchFastToken(jid)
  }

  private saveStoredFastToken(
    jid: string,
    token: { mechanism: string; token: string; expiry?: string },
  ): void {
    if (this.deps.fastTokenStorage) {
      saveFastToken(jid, token, this.deps.fastTokenStorage)
    } else {
      saveFastToken(jid, token)
    }
  }

  private deleteStoredFastToken(jid: string): boolean {
    if (this.deps.fastTokenStorage) {
      return deleteFastToken(jid, this.deps.fastTokenStorage)
    }
    return deleteFastToken(jid)
  }

  constructor(deps: ModuleDependencies, writes?: AccountStorageWrites) {
    super(deps)

    if (deps.shouldAutoReconnect) {
      this.shouldAutoReconnect = deps.shouldAutoReconnect
    }

    this.connectionSecurity = new ConnectionSecurityTracker(this.deps.proxyAdapter, report => this.stores.connection.setConnectionSecurity?.(report))
    this.proxyManager = new ProxyManager({
      proxyAdapter: deps.proxyAdapter,
      console: { addEvent: (msg, cat) => this.stores.console.addEvent(msg, cat) },
    })

    // Create SM persistence helper
    this.smRequestSeconds = resolveSmRequestSeconds(deps.streamManagementMaxSeconds)
    this.smPersistence = new SmPersistence({
      requestSeconds: this.smRequestSeconds,
      storageAdapter: deps.storageAdapter,
      getJoinedRooms: () => (this.stores.room.joinedRooms() ?? []).map(room => ({
        jid: room.jid,
        nickname: room.nickname,
        password: room.password,
        autojoin: room.autojoin,
      })),
      console: { addEvent: (msg, cat) => this.stores.console.addEvent(msg, cat) },
    }, writes)

    // Create and start the connection state machine actor
    this.connectionActor = createActor(connectionMachine).start()
    this.previousMachineState = this.getMachineState()

    // Subscribe to machine state changes to sync with the connection store
    this.connectionActor.subscribe((snapshot) => {
      const previousState = this.previousMachineState
      const stateValue = snapshot.value as ConnectionStateValue
      const status = getConnectionStatusFromState(stateValue)
      const { attempt, reconnectTargetTime } = getReconnectInfoFromContext(snapshot.context)

      const previousText = JSON.stringify(previousState)
      const currentText = JSON.stringify(stateValue)
      if (previousText !== currentText) {
        const transitionMessage = `Machine transition: ${previousText} -> ${currentText} (attempt=${attempt}, target=${reconnectTargetTime ?? 'none'}, error=${snapshot.context.lastError ?? 'none'})`
        this.logTrace(transitionMessage)
      }

      if (status !== 'online' && status !== 'connecting' && !this.isReconnectingSubstate(stateValue, 'attempting')) {
        this.connectionSecurity.clear()
      }

      // Sync status to store
      const isVerifying = typeof stateValue === 'object' && 'connected' in stateValue && stateValue.connected === 'verifying'
      this.stores.connection.setStatus(status)
      this.stores.connection.setIsVerifying(isVerifying)
      this.stores.connection.setReconnectState(attempt, reconnectTargetTime)

      // Sync error to store
      if (snapshot.context.lastError) {
        this.stores.connection.setError(snapshot.context.lastError, snapshot.context.lastErrorKind ?? undefined)
      }

      // Entering reconnecting.waiting schedules the next attempt in the state machine.
      // Emit reconnect diagnostics once per waiting entry.
      if (this.didEnterReconnectingSubstate(previousState, stateValue, 'waiting')) {
        const { reconnectAttempt, nextRetryDelayMs } = snapshot.context
        this.stores.console.addEvent(
          `Reconnecting (attempt ${reconnectAttempt}, delay ${Math.round(nextRetryDelayMs / 1000)}s)`,
          'connection'
        )
        logInfo(`Reconnecting (attempt ${reconnectAttempt}, delay ${Math.round(nextRetryDelayMs / 1000)}s)`)
        this.deps.emitSDK('connection:status', { status: 'reconnecting' })
        this.deps.emitSDK('connection:reconnecting', { attempt: reconnectAttempt, delayMs: nextRetryDelayMs })
        this.emit('reconnecting', reconnectAttempt, nextRetryDelayMs)
      }

      // Entering reconnecting.attempting is the single place we start a reconnect try.
      if (this.didEnterReconnectingSubstate(previousState, stateValue, 'attempting')) {
        const endpoint = this.session?.transport.server
        this.attemptReconnect().catch((err) => {
          // Safety net: if attemptReconnect() rejects with an unhandled error
          // (e.g., exception in cleanup or outside the inner try/catch), ensure
          // the machine always exits the 'attempting' state.
          const errorMsg = err instanceof Error ? err.message : String(err)
          logErr(`attemptReconnect: unhandled rejection: ${redactWebSocketUrls(errorMsg, endpoint)}`)
          this.sendMachineEvent(
            { type: 'CONNECTION_ERROR', error: errorMsg, errorKind: classifyConnectionError(err) },
            'attemptReconnect:unhandled-rejection'
          )
        })
      }

      if (isSessionEndState(stateValue) && !isSessionEndState(previousState)) {
        this.onSessionEnded?.()
      }

      this.previousMachineState = stateValue
    })
  }

  /**
   * Get the connection state machine actor.
   * Exposed for XMPPClient to wire up and for advanced usage.
   */
  getConnectionActor(): ConnectionActor {
    return this.connectionActor
  }

  /**
   * Handle incoming stanza (ConnectionModule doesn't handle stanzas directly).
   */
  handle(_stanza: Element): boolean {
    return false
  }

  // ============================================================================
  // Machine State Helpers
  // ============================================================================

  /** Check if the machine is in a reconnecting state (any substate). */
  private isInReconnectingState(): boolean {
    const snapshot = this.connectionActor.getSnapshot()
    const value = snapshot.value as ConnectionStateValue
    return typeof value === 'object' && 'reconnecting' in value
  }

  /** Check if the machine is in a connected state (any substate). */
  private isInConnectedState(): boolean {
    const snapshot = this.connectionActor.getSnapshot()
    const value = snapshot.value as ConnectionStateValue
    return typeof value === 'object' && 'connected' in value
  }

  private isConnectActive(): boolean {
    return this.getMachineState() === 'connecting' || this.isInConnectedState() || this.isInReconnectingState()
  }

  /** Check if the machine is in a terminal state (any substate). */
  private isInTerminalState(): boolean {
    const snapshot = this.connectionActor.getSnapshot()
    return isTerminalState(snapshot.value as ConnectionStateValue)
  }

  /** Get the current machine state value. */
  private getMachineState(): ConnectionStateValue {
    return this.connectionActor.getSnapshot().value as ConnectionStateValue
  }

  /** Emit verbose connection diagnostics only when trace mode is enabled. */
  private logTrace(message: string): void {
    if (!isConnectionTraceEnabled()) return
    this.stores.console.addEvent(message, 'connection')
    logInfo(message)
  }

  private getWebSocketBufferedAmount(): number | null {
    const socketWrapper = (this.xmpp as unknown as {
      socket?: {
        bufferedAmount?: unknown
        socket?: { bufferedAmount?: unknown } | null
      } | null
    } | null)?.socket
    const value = socketWrapper?.socket?.bufferedAmount ?? socketWrapper?.bufferedAmount
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }

  private logHealthEvent(
    event: string,
    fields: ReadonlyArray<readonly [name: string, value: string | number | boolean]> = []
  ): void {
    const now = Date.now()
    const lastSmAckAgeMs = this.lastSmAckTimestamp > 0
      ? Math.max(0, now - this.lastSmAckTimestamp)
      : 'unknown'
    const lastIncomingAgeMs = this.lastIncomingTimestamp > 0
      ? Math.max(0, now - this.lastIncomingTimestamp)
      : 'unknown'
    const lastOutgoingAgeMs = this.lastOutgoingTimestamp > 0
      ? Math.max(0, now - this.lastOutgoingTimestamp)
      : 'unknown'
    const bufferedAmount = this.getWebSocketBufferedAmount() ?? 'unknown'
    const fieldText = fields.map(([name, value]) => {
      const text = String(value)
      const formatted = /^[A-Za-z0-9._:-]+$/.test(text) ? text : JSON.stringify(text)
      return `${name}=${formatted}`
    })
    const machineState = this.getMachineState()
    const state = typeof machineState === 'string'
      ? machineState
      : Object.entries(machineState).map(([parent, child]) => `${parent}.${child}`).join('.')
    this.stores.console.addEvent(
      [
        `[health] ${event}`,
        `generation=${this.connectionGeneration}`,
        ...fieldText,
        `state=${state}`,
        `lastSmAckAgeMs=${lastSmAckAgeMs}`,
        `lastIncomingAgeMs=${lastIncomingAgeMs}`,
        `lastOutgoingAgeMs=${lastOutgoingAgeMs}`,
        `bufferedAmount=${bufferedAmount}`,
      ].join(' '),
      'connection'
    )
  }

  /**
   * Send an event to the connection state machine with verbose transition logging.
   */
  private sendMachineEvent(event: ConnectionMachineEvent, source: string): void {
    const before = this.getMachineState()
    this.connectionActor.send(event)
    const after = this.getMachineState()
    const beforeText = JSON.stringify(before)
    const afterText = JSON.stringify(after)
    const message = `Machine event ${event.type} from ${source}: ${beforeText} -> ${afterText}`
    this.logTrace(message)
  }

  /** Check whether a machine state is a specific reconnecting substate. */
  private isReconnectingSubstate(
    state: ConnectionStateValue,
    substate: 'waiting' | 'attempting'
  ): boolean {
    return typeof state === 'object' && 'reconnecting' in state && state.reconnecting === substate
  }

  /** Detect entry into a reconnecting substate. */
  private didEnterReconnectingSubstate(
    previous: ConnectionStateValue,
    current: ConnectionStateValue,
    substate: 'waiting' | 'attempting'
  ): boolean {
    return !this.isReconnectingSubstate(previous, substate) && this.isReconnectingSubstate(current, substate)
  }

  /**
   * No minimum's native proxy target for the installed credentials. An explicit
   * WebSocket URL names no native endpoint, so the account domain stands in.
   */
  private nativeFallbackTarget(domain: string): string {
    const requested = this.session?.requestedServer
    return requested?.kind === 'websocket' ? domain : requested?.address || domain
  }

  /**
   * Persist current SM state to storage synchronously.
   * Call this before page unload to capture the latest inbound counter.
   *
   * Uses synchronous sessionStorage write to ensure the write completes
   * before the page unloads. Also persists joined rooms for fallback rejoin.
   */
  persistSmStateNow(): void {
    if (!this.credentials?.jid) return

    // Get latest SM state from live client (updates cache)
    this.captureSmState()

    // Filter out quickchat rooms — they're transient and won't exist after everyone leaves
    const joinedRooms = (this.stores.room.joinedRooms() ?? [])
      .filter(room => !room.isQuickChat)
      .map(room => ({
        jid: room.jid,
        nickname: room.nickname,
        password: room.password,
        autojoin: room.autojoin,
      }))

    this.smPersistence.persistNow(this.credentials.jid, this.credentials.resource || '', joinedRooms)
    this.smPersistence.saveUnconfirmed(this.credentials.jid, this.xmpp)
  }

  /**
   * Set callback for post-connection success handling.
   * Called after connection succeeds (both initial connect and reconnect).
   */
  setConnectionSuccessHandler(handler: (isResumption: boolean, previouslyJoinedRooms?: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }>, disconnectDurationMs?: number) => Promise<void>): void {
    this.onConnectionSuccess = handler
  }

  /**
   * Set callback for disconnect notification.
   * Called when the connection is lost (manual disconnect, error, or unexpected).
   */
  setDisconnectHandler(handler: () => void): void {
    this.onDisconnect = handler
  }

  /**
   * Set callback for the end of a session.
   * Called once when the machine enters `disconnected` or a terminal state:
   * an explicit disconnect, a cancelled or refused reconnect, a resource
   * conflict, an authentication failure or a failed first login. A network
   * loss the client recovers from on its own goes through `reconnecting` and
   * does not end the session, so state the resumed stream still needs (such
   * as the E2EE plugins that decrypt its replay) is kept.
   */
  setSessionEndedHandler(handler: () => void): void {
    this.onSessionEnded = handler
  }

  /**
   * Set callback for the start of a session, resumed or new.
   * Called synchronously when a connection attempt succeeds, before the
   * machine reports the client online and before the post-connect flow, so
   * nothing has been sent in the session yet. `isResumption` is true when
   * Stream Management resumed the previous session.
   */
  setSessionStartedHandler(handler: (isResumption: boolean) => void): void {
    this.onSessionStarted = handler
  }

  /**
   * Report a successful attempt: first to the session-started callback,
   * then to the machine, which switches the status to online.
   */
  private signalConnectionSuccess(isResumption: boolean, source: string): void {
    this.onSessionStarted?.(isResumption)
    this.sendMachineEvent({ type: 'CONNECTION_SUCCESS' }, source)
  }

  /**
   * Set callback for stanza routing.
   * Called once for each incoming stanza, roster pushes included, to publish it on
   * the raw feed and route it to modules.
   */
  setStanzaHandler(handler: (stanza: Element) => void): void {
    this.onStanza = handler
  }

  /**
   * Get the current XMPP client instance (for modules that need direct access).
   */
  getClient(): Client | null {
    return this.xmpp
  }

  /**
   * Connect to XMPP server.
   *
   * The server parameter can be:
   * - A full WebSocket URL (wss://example.com:5443/ws) - used directly, no discovery
   * - A domain name (example.com)
   *   - Web/no-proxy: XEP-0156 discovery, then `fallbackWebSocketUrl`, then wss://{domain}/ws
   *   - Desktop with proxy: fast XEP-0156 check, then `fallbackWebSocketUrl`, then TCP/SRV via proxy
   *
   * A disconnect or a replacement sign-in can retire a pending request.
   * After retirement it cannot start a socket or publish a result to the
   * state machine, and rejects with {@link ConnectionCancelledError}.
   * `requestEpoch` is the {@link disconnectEpoch} read before snapshot hydration.
   */
  async connect({ jid, password, server: typedServer, resource, smState, lang, previouslyJoinedRooms, skipDiscovery, fallbackWebSocketUrl, disableSmKeepalive, rememberSession, autoRetryOnTransientFailure, certificateApproval }: ConnectOptions, requestEpoch: number = this.disconnectOperationSeq, minimumRevision = this.deps.getMinimumConnectionRevision?.(jid), skipSavedSession = false): Promise<void> {
    // One rule for the whole request: after each await, and before each step
    // that would touch the socket, the proxy or shared connection state,
    // an intervening disconnect or replacement wins.
    const cancelled = () => this.disconnectOperationSeq !== requestEpoch
    const throwIfCancelled = () => {
      if (cancelled()) throw new ConnectionCancelledError()
    }
    // First, so a retired request never resolves as if its replacement were its own.
    throwIfCancelled()

    // Guard: if already connecting, connected, or reconnecting, ignore the call.
    // This prevents double-connect races (e.g., rapid button clicks, concurrent
    // auto-connect paths) that would create two XMPP sockets binding the same
    // resource, leading to a conflict ping-pong loop.
    if (this.isConnectActive()) {
      logInfo(`connect() ignored: already in state ${JSON.stringify(this.getMachineState())}`)
      return
    }

    // Signal the machine that a user-initiated connection is starting.
    // CONNECT transitions to `connecting` from idle, disconnected, and terminal states.
    this.sendMachineEvent({ type: 'CONNECT' }, 'connect:start')

    // Tell the machine whether to auto-retry transient transport failures
    // during the initial `connecting` state. Sent AFTER CONNECT so the flag
    // survives resetReconnectState actions that fire on terminal→connecting
    // or similar transitions. The guard reads retryInitialFailure from
    // context when CONNECTION_ERROR is eventually dispatched.
    this.sendMachineEvent(
      { type: 'SET_RETRY_INITIAL', retry: !certificateApproval && autoRetryOnTransientFailure === true },
      'connect:set-retry-initial'
    )

    // Emit SDK event for connection starting
    this.deps.emitSDK('connection:status', { status: 'connecting' })

    // Check connection mode
    const domain = getDomain(jid)
    // Normalized once, before any use: discovery, the native proxy and the
    // WebSocket client each compare the scheme as lowercase text.
    const server = normalizeServerScheme(typedServer)
    const requestedServer = createServerRequest(server, domain)
    const userProvidedWebSocketUrl = requestedServer.kind === 'websocket'
    // tls:// and tcp:// URIs are explicit server specs for the proxy (not WebSocket URLs)
    const isExplicitTcpUri = requestedServer.kind === 'tcp'
    const canUseProxy = this.proxyManager.hasProxy && !userProvidedWebSocketUrl
    let preferWebSocketFirst = canUseProxy && !isExplicitTcpUri

    // Debug logging
    this.stores.console.addEvent(
      `Connection setup: hasProxy=${this.proxyManager.hasProxy}, userProvidedWebSocketUrl=${userProvidedWebSocketUrl}, isExplicitTcpUri=${isExplicitTcpUri}, preferWebSocketFirst=${preferWebSocketFirst}, server="${endpointForDiagnostics(server)}"`,
      'connection'
    )

    // Load SM state and joined rooms from storage if not provided (for session resumption across page reloads)
    // Note: Only await if storage adapter exists to avoid blocking tests using fake timers
    let effectiveSmState = skipSavedSession ? undefined : smState
    let effectiveJoinedRooms = previouslyJoinedRooms
    if (this.storageAdapter) {
      const storedState = skipSavedSession ? undefined : await this.smPersistence.load(jid)
      throwIfCancelled()
      this.smPersistence.restoreUnconfirmed(jid)
      if (skipSavedSession || storedState?.unavailable) {
        effectiveSmState = undefined
        effectiveJoinedRooms ??= (this.stores.room.joinedRooms() ?? [])
          .filter(room => !room.isQuickChat)
          .map(({ jid, nickname, password, autojoin }) => ({ jid, nickname, password, autojoin }))
      }
      if (!effectiveSmState && storedState?.smState) {
        effectiveSmState = storedState.smState
        this.stores.console.addEvent('Loaded SM state from storage for session resumption', 'sm')
      }
      // Load joined rooms from storage if not explicitly provided
      // These are used for fallback rejoin if SM resumption fails
      if (!effectiveJoinedRooms && storedState?.joinedRooms.length) {
        effectiveJoinedRooms = storedState.joinedRooms
        this.stores.console.addEvent(
          `Loaded ${storedState.joinedRooms.length} previously joined rooms from storage`,
          'connection'
        )
      }
    }

    // Validate against the window (explicit state included) and seed the cache so
    // a resumption keeps the negotiated window; an expired record starts fresh.
    const restoredSmState = effectiveSmState ? this.smPersistence.restore(effectiveSmState) : null
    if (restoredSmState) {
      this.smPersistence.adopt(restoredSmState)
      this.syncSmWindow()
    } else if (effectiveSmState) {
      this.stores.console.addEvent('Provided SM state has expired, starting a fresh session', 'sm')
    }

    const discoveryContext: { failure: DiscoveryFailure | null } = { failure: null }
    const onFallback = (failure: DiscoveryFailure | null) => { discoveryContext.failure = failure }

    const resolveDirectWebSocket = async (): Promise<string | null> => {
      // Proxy-capable desktop path: check XEP-0156 only with a short timeout.
      // If discovery yields no endpoint, try the configured fallback before the
      // TCP/SRV proxy.
      if (preferWebSocketFirst) {
        // In Tauri proxy-capable mode a domain uses only a WebSocket discovered
        // through XEP-0156 or supplied as fallback by the app. With discovery
        // disabled, do not use either fallback or the synthesized
        // wss://domain/ws URL; switch directly to the proxy.
        if (skipDiscovery === true) {
          this.stores.console.addEvent(
            'Connection strategy: skipDiscovery enabled on proxy-capable desktop, switching directly to SRV/proxy',
            'connection'
          )
          return null
        }
        let diagnostics: DiscoveryDiagnostics | undefined
        const discovered = await discoverWebSocketUrl(
          server,
          domain,
          this.stores.console,
          FAST_XEP0156_DISCOVERY_TIMEOUT_MS,
          (result) => { diagnostics = result }
        )
        if (discovered) return discovered
        const configured = fallbackWebSocketUrlFor(fallbackWebSocketUrl)
        discoveryContext.failure = reportDiscoveryFallback(server || domain, diagnostics,
          configured ?? (server || domain), configured ? 'configured' : 'native-tcp', this.stores.console)
        return configured
      }
      if (shouldSkipDiscovery(server, skipDiscovery)) {
        if (userProvidedWebSocketUrl) {
          this.stores.console.addEvent(
            `XEP-0156 discovery skipped: Server contains explicit WebSocket URL ${endpointForDiagnostics(server)}`,
            'connection'
          )
        }
        return getWebSocketUrl(server, domain)
      }
      return resolveWebSocketUrl(server, domain, this.stores.console, fallbackWebSocketUrl, onFallback)
    }

    // One credentials object serves every attempt of this request, so a password
    // change the server accepts while an attempt is online (adoptChangedPassword)
    // carries over to the next attempt: the proxy fallback taken when the direct
    // WebSocket pre-check gives up during the post-connect setup.
    const requestCredentials: ConnectionCredentials = { jid, password, resource, lang, disableSmKeepalive, rememberSession }
    let attemptedEndpoint: string | undefined
    let attemptAuthentication: AuthenticationTracker | undefined
    const attemptConnection = async (resolvedServer: string, connectionMethod: ConnectionMethod): Promise<void> => {
      throwIfCancelled()
      if (discoveryContext.failure) {
        discoveryContext.failure = {
          domain: discoveryContext.failure.domain,
          target: connectionMethod === 'proxy' ? server || domain : resolvedServer,
          transport: connectionMethod === 'proxy' ? 'native-tcp' : 'websocket',
        }
      }
      const transport: ResolvedTransport = { server: resolvedServer, connectionMethod }
      attemptedEndpoint = resolvedServer
      this.session = { credentials: requestCredentials, requestedServer, transport }
      this.setConnectionMethod(connectionMethod)
      this.installXmppClient(requestCredentials, transport, minimumRevision)
      attemptAuthentication = this.xmpp ? this.authentications.get(this.xmpp) : undefined
      const attemptedSmState = this.hydrateStreamManagement(restoredSmState ?? undefined)
      this.setupHandlers(resolvedServer)

      await this.runTimedConnectionAttempt(
        'Connection attempt',
        resolvedServer,
        async (isResumption) => {
          // Signal machine: initial connection succeeded
          this.signalConnectionSuccess(isResumption, 'connect:connection-success')
          await this.handleConnectionSuccess(isResumption, `Connected as ${jid}`, effectiveJoinedRooms)
        },
        attemptedSmState
      )
    }

    try {
      const minimum = this.deps.getMinimumConnectionLevel?.(jid) ?? 0
      // A trusted certificate is honored by native TLS only; read it before choosing any transport.
      const trustedCertificate = await this.proxyManager.refreshTrustedCertificate(jid)
      throwIfCancelled()
      await this.proxyManager.awaitMinimumSupport(minimum, jid, this.retiredAttempts.signal)
      // A disconnect or newer sign-in during the wait owns the shared policy now.
      throwIfCancelled()
      if (trustedCertificate || certificateApproval) {
        if (userProvidedWebSocketUrl || !canUseProxy) {
          throw new ConnectionError('A trusted certificate requires a native TCP endpoint, not WebSocket', 'connection-policy')
        }
        preferWebSocketFirst = false
      }
      // The floor may change while the native answer is pending; only the saved one may start a proxy.
      if (minimum > 0 && (this.deps.getMinimumConnectionLevel?.(jid) ?? 0) !== minimum) {
        throw new Error('Minimum connection level changed while sign-in was waiting; connect again')
      }
      this.proxyManager.setMinimumLevel(minimum)
      if (minimum > 0) {
        if (userProvidedWebSocketUrl || !canUseProxy) {
          throw new ConnectionError('Minimum connection level requires a supported native TCP endpoint, not WebSocket', 'connection-policy')
        }
        preferWebSocketFirst = false
      }
      // Preserve No minimum's WebSocket preference. Numbered requirements must
      // instead reach the native TLS gate before any XMPP authentication.
      if (preferWebSocketFirst) {
        const directWebSocketUrl = await resolveDirectWebSocket()
        throwIfCancelled()
        if (directWebSocketUrl) {
          this.stores.console.addEvent(
            `Connection strategy: trying direct WebSocket first (${webSocketEndpointForDiagnostics(directWebSocketUrl)})`,
            'connection'
          )

          try {
            const timeoutSentinel = Symbol('direct-ws-precheck-timeout')
            const result = await Promise.race([
              attemptConnection(directWebSocketUrl, 'websocket').then(
                () => ({ ok: true as const }),
                (error) => ({ ok: false as const, error })
              ),
              new Promise<typeof timeoutSentinel>((resolve) => {
                setTimeout(() => resolve(timeoutSentinel), DIRECT_WEBSOCKET_PRECHECK_TIMEOUT_MS)
              }),
            ])

            if (result === timeoutSentinel) {
              throw new Error(
                `Direct WebSocket pre-check timed out after ${DIRECT_WEBSOCKET_PRECHECK_TIMEOUT_MS}ms`
              )
            }

            if (!result.ok) {
              throw result.error
            }

            return
          } catch (webSocketError) {
            const errorMsg = webSocketError instanceof Error ? webSocketError.message : String(webSocketError)
            // A cancelled request must neither clean up a client that may by
            // now belong to a newer request, nor start the proxy for it.
            throwIfCancelled()
            // A server that failed the SCRAM proof answered on this endpoint; another
            // transport to the same account must not hide that refusal.
            if (this.isInTerminalState() || webSocketError instanceof ScramServerVerificationError) {
              throw webSocketError
            }
            this.stores.console.addEvent(
              `Direct WebSocket connection failed (${redactWebSocketUrls(errorMsg, directWebSocketUrl)}), falling back to SRV/proxy`,
              'error'
            )
            this.cleanupClient()
          }
        }

        throwIfCancelled()
        const proxyFallback = await this.proxyManager.ensureProxy(server, domain, skipDiscovery)
        this.stores.console.addEvent(
          `Connection strategy: retrying via ${proxyFallback.connectionMethod} (${webSocketEndpointForDiagnostics(proxyFallback.server)})`,
          'connection'
        )
        await attemptConnection(proxyFallback.server, proxyFallback.connectionMethod)
        return
      }

      if (canUseProxy) {
        // Explicit tcp:// or tls:// inputs should remain proxy-first.
        throwIfCancelled()
        const proxyResult = await this.proxyManager.ensureProxy(server, domain, skipDiscovery, certificateApproval)
        await attemptConnection(proxyResult.server, proxyResult.connectionMethod)
        return
      }

      if (isExplicitTcpUri) {
        // tls:// or tcp:// URI without proxy — not usable, fall back to domain
        this.stores.console.addEvent(`TCP URI "${endpointForDiagnostics(server)}" not usable without proxy, falling back to WebSocket discovery`, 'connection')
        const fallbackWebSocket = shouldSkipDiscovery('', skipDiscovery)
          ? getWebSocketUrl('', domain)
          : await resolveWebSocketUrl('', domain, this.stores.console, fallbackWebSocketUrl, onFallback)
        await attemptConnection(fallbackWebSocket, 'websocket')
        return
      }

      const directWebSocketUrl = await resolveDirectWebSocket()
      if (!directWebSocketUrl) {
        throw new Error('No WebSocket endpoint discovered via XEP-0156')
      }
      await attemptConnection(directWebSocketUrl, 'websocket')
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      // A retired request's failure must not change the replacement's state.
      if (cancelled()) {
        logInfo('connect(): ignoring the outcome of a retired request')
        throw error instanceof ConnectionCancelledError ? error : new ConnectionCancelledError()
      }
      if (error instanceof SupersededConnectionAttemptError) {
        logInfo('connect(): stale timed-out attempt superseded, ignoring')
        return
      }
      if (error instanceof ScramServerVerificationError) {
        // The server's side of the stream is signed in, and may hold a bound resource the
        // client no longer reads. Close it now; doing it before the socket closes on its
        // own also keeps the disconnect handler from replacing this error with a generic one.
        this.cleanupClient()
        // A saved session's startup retry would only meet the same server again.
        this.sendMachineEvent({ type: 'SET_RETRY_INITIAL', retry: false }, 'connect:server-unproven')
      }
      const diagnostic = redactWebSocketUrls(error.message, attemptedEndpoint)
      logError('Connection error:', diagnostic)
      logErr(`Connection error: ${diagnostic}`)
      // If the failure carries a relayed upstream stream-error condition (e.g.
      // host-unknown, when the connection host serves a different vhost than the
      // JID domain), surface that actionable cause instead of the raw transport
      // message. Machine routing stays keyed on the original message.
      const displayError = humanizeStreamError(error.message) ?? error.message
      if (error instanceof SuspendedConnectionAttemptError && !certificateApproval) {
        // Retry ordinary first logins: the credentials were never tested.
        this.sendMachineEvent({ type: 'SET_RETRY_INITIAL', retry: true }, 'connect:suspended-attempt')
      }
      if (classifyConnectionError(error) === 'connection-policy') {
        // Startup policy refusals may precede credentials installation. Leave a
        // recoverable sign-in error, never a retry loop without an account.
        this.sendMachineEvent({ type: 'SET_RETRY_INITIAL', retry: false }, 'connect:policy-refused')
      }
      // Signal machine: initial connection failed. The machine's `connecting`
      // state routes CONNECTION_ERROR either to terminal.initialFailure
      // (default), to reconnecting.waiting (when SET_RETRY_INITIAL was set
      // to true by the caller), or — if a CONFLICT/AUTH_ERROR fired
      // synchronously from the stream-error handler — the machine is
      // already in a terminal state and CONNECTION_ERROR is ignored.
      this.sendMachineEvent({ type: 'CONNECTION_ERROR', error: displayError, errorKind: classifyConnectionError(error) }, 'connect:connection-error')
      this.stores.console.addEvent(`Connection error: ${diagnostic}`, 'error')
      // Emit SDK event for connection error
      const discoveryFailure = attemptAuthentication?.wasRefused() || isAuthStreamError(error.message.toLowerCase())
        ? null : discoveryContext.failure
      this.deps.emitSDK('connection:status', { status: 'error', error: displayError, errorKind: classifyConnectionError(error), discoveryFailure })
      this.emit('error', error)
      // Decide whether to throw based on the machine's POST-event state.
      // If the machine is in reconnecting.* the retry loop owns the outcome
      // and callers should not clear credentials. For terminal states or
      // disconnected, throw so callers see the failure.
      if (this.isInReconnectingState()) {
        return
      }
      throw error
    }
  }

  /**
   * Disconnect from XMPP server.
   *
   * @param options.invalidateFastToken - When true and a FAST token
   *   (XEP-0484) is stored for this account, open a short-lived SASL2
   *   session to invalidate the token on the server before teardown.
   *   Server invalidation counts only after verification of the responder
   *   proof. After disconnecting, this rejects if neither local deletion nor
   *   server invalidation could be confirmed.
   */
  async disconnect(options: { invalidateFastToken?: boolean } = {}): Promise<void> {
    const disconnectOp = this.retireAttempts()
    const disconnectStart = Date.now()
    const logDisconnect = (message: string) => {
      const elapsed = Date.now() - disconnectStart
      const line = `Disconnect op#${disconnectOp} +${elapsed}ms: ${message}`
      this.logTrace(line)
    }

    logDisconnect(`begin (state=${JSON.stringify(this.getMachineState())}, hasClient=${!!this.xmpp}, hasCredentials=${!!this.credentials}, invalidateFastToken=${!!options.invalidateFastToken})`)

    // Signal machine: user-initiated disconnect
    this.sendMachineEvent({ type: 'DISCONNECT' }, 'disconnect:user')

    // ── Synchronous phase ──
    // All state transitions happen BEFORE any await, so the UI sees
    // 'disconnected' immediately and callers can safely chain cleanup
    // (e.g. clearLocalData) without racing with async steps below.

    // Capture references needed for async cleanup before nulling them
    const minimumRevision = this.credentials && this.deps.getMinimumConnectionRevision?.(this.credentials.jid)
    const clientToStop = this.xmpp
    const jidForSmCleanup = this.credentials?.jid
    const serverForInvalidation = this.session?.transport.server
    const shouldInvalidateFastToken = !!options.invalidateFastToken

    // Drop the client-side FAST token synchronously, in the same tick the UI
    // transitions to 'disconnected'. Leaving it behind lets the app's
    // post-disconnect auto-reconnect path silently re-authenticate after
    // logout — and on Tauri the LoginScreen webview reload can outrace any
    // async cleanup. We capture the token first so the (best-effort,
    // network-bound) server-side invalidation below can still use it.
    const bareJidForFastToken =
      shouldInvalidateFastToken && jidForSmCleanup ? getBareJid(jidForSmCleanup) : null
    const capturedFastToken = bareJidForFastToken
      ? this.fetchStoredFastToken(bareJidForFastToken)
      : null
    const localFastTokenDeleted = bareJidForFastToken
      ? this.deleteStoredFastToken(bareJidForFastToken)
      : true
    if (bareJidForFastToken) {
      logDisconnect(localFastTokenDeleted
        ? 'FAST token removed from client storage (sync)'
        : 'FAST token removal from client storage failed')
    }

    if (clientToStop) {
      this.xmpp = null
    }
    this.session = null

    // Ensure presence machine and listeners get a deterministic disconnect signal
    // even when socket close events are ignored as stale.
    this.onDisconnect?.()

    this.stores.connection.setStatus('disconnected')
    this.stores.connection.setJid(null)
    this.setConnectionMethod(null)
    this.stores.connection.setAuthMechanism(null)
    this.stores.console.addEvent('Disconnected', 'connection')
    this.deps.emitSDK('connection:status', { status: 'offline' })
    logDisconnect('sync phase complete (store transitioned to disconnected)')

    // ── Async cleanup phase ──
    // SM persistence, room message flush, and XMPP stream close.
    // Safe to run after UI has transitioned.

    // Best-effort server-side FAST token invalidation (XEP-0484 §6). Runs
    // before the transport is torn down so the short-lived invalidation
    // session can reach the server while we still have a network path. The
    // local deletion was already attempted synchronously above; pass the
    // captured token regardless of whether local deletion succeeded.
    let serverFastTokenInvalidated = false
    // The invalidation session is its own socket on the earlier endpoint, outside the native
    // TLS gate, so only an account without a minimum level may authenticate on it.
    const mayAuthenticate = () => {
      try {
        return this.deps.getMinimumConnectionRevision?.(bareJidForFastToken!) === minimumRevision
          && (this.deps.getMinimumConnectionLevel?.(bareJidForFastToken!) ?? 0) === 0
      } catch {
        return false
      }
    }
    if (bareJidForFastToken && serverForInvalidation && capturedFastToken && mayAuthenticate()) {
      logDisconnect(`attempting FAST token invalidation for ${bareJidForFastToken}`)
      try {
        const result = await invalidateFastTokenOnServer({
          jid: bareJidForFastToken,
          server: serverForInvalidation,
          token: capturedFastToken,
          userAgentId: this.deps.userAgentId,
          mayAuthenticate,
        })
        if (result.ok) {
          serverFastTokenInvalidated = true
          logDisconnect(`FAST token invalidated on server${result.reason ? ` (${result.reason})` : ''}`)
          this.stores.console.addEvent('FAST token invalidated on server', 'connection')
        } else {
          logDisconnect(`FAST token invalidation skipped or failed (${result.reason ?? 'unknown'})`)
        }
      } catch (err) {
        const message = redactWebSocketUrls(err instanceof Error ? err.message : String(err), serverForInvalidation)
        logDisconnect(`FAST token invalidation threw (${message})`)
      }
    }

    this.smPersistence.clearCache()
    logDisconnect('SM in-memory cache cleared')
    if (jidForSmCleanup) {
      logDisconnect(`clearing persisted SM state for ${jidForSmCleanup}`)
      try {
        let timedOut = false
        await Promise.race([
          this.smPersistence.clear(jidForSmCleanup),
          new Promise<void>((resolve) => {
            setTimeout(() => {
              timedOut = true
              resolve()
            }, DISCONNECT_CLEANUP_TIMEOUT_MS)
          }),
        ])
        if (timedOut) {
          logWarn(`Disconnect cleanup: SM state clear timed out after ${DISCONNECT_CLEANUP_TIMEOUT_MS}ms`)
          this.stores.console.addEvent('Disconnect cleanup warning: SM state clear timed out', 'error')
          logDisconnect('persisted SM state clear timed out')
        } else {
          logDisconnect('persisted SM state clear complete')
        }
      } catch (err) {
        const message = redactWebSocketUrls(err instanceof Error ? err.message : String(err), serverForInvalidation)
        logWarn(`Disconnect cleanup: failed to clear SM state for ${jidForSmCleanup}: ${message}`)
        this.stores.console.addEvent(`Disconnect cleanup warning: failed to clear SM state (${message})`, 'error')
        logDisconnect(`persisted SM state clear failed (${message})`)
      }
    }

    // Room messages are written to IDB directly on arrival; no buffer to
    // flush on disconnect.

    if (clientToStop) {
      logDisconnect('stopping xmpp client (non-blocking)')
      flushSmAckDebounce(this.smPatchState, clientToStop)

      // Start graceful stop in background but never block disconnect() completion on it.
      // On Linux/proxy paths, xmpp.js stop can stall even after the machine is already
      // in disconnected state, which leaves UI flows waiting on a promise that should
      // only be best-effort cleanup.
      try {
        const stopPromise = clientToStop.stop()
        void withTimeout(stopPromise, CLIENT_STOP_TIMEOUT_MS)
          .then(() => {
            logDisconnect('xmpp client stop completed in background (or timed out safely)')
          })
          .catch((err) => {
            const message = redactWebSocketUrls(err instanceof Error ? err.message : String(err), serverForInvalidation)
            logWarn(`Disconnect cleanup: client stop failed: ${message}`)
            this.stores.console.addEvent(`Disconnect cleanup warning: socket close failed (${message})`, 'error')
            logDisconnect(`xmpp client stop failed in background (${message})`)
          })
      } catch (err) {
        const message = redactWebSocketUrls(err instanceof Error ? err.message : String(err), serverForInvalidation)
        logWarn(`Disconnect cleanup: client stop failed: ${message}`)
        this.stores.console.addEvent(`Disconnect cleanup warning: socket close failed (${message})`, 'error')
        logDisconnect(`xmpp client stop failed to start (${message})`)
      }

      // Ensure the old transport is really closed immediately. A graceful stop can
      // return late or never, and keeping this synchronous prevents disconnect() from
      // wedging UI flows.
      forceDestroyClient(clientToStop)
      logDisconnect('force-destroyed xmpp client transport')
    }

    logDisconnect('complete')

    if (bareJidForFastToken && !localFastTokenDeleted && !serverFastTokenInvalidated) {
      throw new FastTokenLogoutError(bareJidForFastToken)
    }
  }

  private retireAttempts(): number {
    this.retiredAttempts.abort()
    this.retiredAttempts = new AbortController()
    return ++this.disconnectOperationSeq
  }

  /** @internal */
  prepareAccountSwitch(outgoingJid: string): boolean {
    if (this.isConnectActive()) return false
    this.retireAttempts()
    // Cleanup keeps unacknowledged sends. Retire that queue under its old owner before reuse.
    this.cleanupClient()
    this.smPersistence.retireAccount(this.credentials?.jid ?? outgoingJid)
    this.smBegunId = null
    this.session = null
    return true
  }

  /**
   * Cancel any pending reconnection attempts.
   */
  cancelReconnect(): void {
    // An attempt between awaits must not resume into a replacement sign-in or its proxy policy.
    if (this.isInReconnectingState()) {
      this.retireAttempts()
      this.cleanupClient()
    }
    // Signal machine: cancel reconnect → transitions to disconnected
    this.sendMachineEvent({ type: 'CANCEL_RECONNECT' }, 'cancelReconnect:user')
  }

  reconnectForPolicyChange(): void {
    // A sign-in still loading saved state ahead of the machine shows as connecting in the store only.
    const firstSignIn = this.getMachineState() === 'connecting'
      || (this.stores.connection.getStatus() === 'connecting' && !this.isInConnectedState() && !this.isInReconnectingState())
    // Retire setup work as well as the live socket when the saved policy changes.
    this.retireAttempts()
    if (firstSignIn) {
      // The retired sign-in reports nothing more, and the machine does not retry a first
      // connection: return to sign-in, where the next attempt reads the new floor.
      this.cleanupClient()
      this.sendMachineEvent({ type: 'DISCONNECT' }, 'connection-policy-change')
      this.deps.emitSDK('connection:status', { status: 'offline' })
      return
    }
    if (this.isInReconnectingState()) {
      this.sendMachineEvent({ type: 'CONNECTION_ERROR', error: 'Minimum connection level changed', errorKind: 'connection-policy' }, 'connection-policy-change')
    }
    this.handleDeadSocket({ source: 'connection-policy-change', immediateReconnect: true })
  }

  /**
   * Nudge the reconnect loop forward if it is currently stuck waiting.
   *
   * Only does work when the state machine is in `reconnecting.waiting`: it
   * skips the remaining backoff delay and transitions to `attempting`. When
   * the machine is in `reconnecting.attempting` (an attempt is already in
   * flight) the signal is ignored, and outside of reconnecting states this
   * method early-returns. Safe to call repeatedly as a heartbeat.
   *
   * Use this when you have an external signal that the reconnect loop may
   * have stalled — e.g., the app became visible while in a reconnecting
   * state and background timers may have been suspended by the OS, or a
   * native-thread keepalive is nudging a JS-throttled backoff timer.
   */
  nudgeReconnect(): void {
    if (!this.isInReconnectingState() || !this.credentials) {
      // Benign: callers (keepalive, visibility, WS error handler) invoke
      // this liberally and it no-ops whenever the machine is not in a
      // reconnecting substate. Log at debug so normal logs stay quiet;
      // the in-app console event remains visible for diagnostics.
      const message = `nudgeReconnect skipped (reconnecting=${this.isInReconnectingState()}, hasCredentials=${!!this.credentials}, state=${JSON.stringify(this.getMachineState())})`
      this.stores.console.addEvent(message, 'connection')
      logDebug(message)
      return
    }

    // Signal machine: skip waiting, go directly to attempting.
    // The state-machine subscription starts the reconnect attempt.
    // In `attempting` state the machine ignores TRIGGER_RECONNECT, so this
    // is a safe no-op even while an attempt is in flight.
    this.sendMachineEvent({ type: 'TRIGGER_RECONNECT' }, 'nudgeReconnect')
  }

  /**
   * Use a password the server has just accepted for this account (XEP-0077
   * password change) for every later authentication of the session.
   *
   * Each reconnect builds a new client from these credentials and authenticates
   * again before any stream resumption, so keeping the old password would make
   * the next reconnect fail, and xmpp.js also falls back to the password when a
   * FAST token is refused. Does nothing once the session has ended or when it
   * belongs to another account.
   *
   * The credentials are changed in place: an attempt still running from them,
   * such as connect's proxy fallback or a reconnect's, uses the new password too.
   *
   * @internal Called through the module dependencies after Profile.changePassword succeeds.
   */
  adoptChangedPassword(accountJid: string, password: string): void {
    if (!this.credentials || getBareJid(this.credentials.jid) !== getBareJid(accountJid)) return
    this.credentials.password = password
  }

  /**
   * Get Stream Management state for session resumption (XEP-0198).
   * Returns null if SM is not available or not enabled.
   *
   * Uses cached state as fallback when the live client is unavailable
   * (e.g., after socket death during sleep). The cache is updated
   * whenever SM is enabled or resumed.
   */
  getStreamManagementState(): SmResumptionState | null {
    return this.captureSmState()
  }

  /**
   * Resolves once the server has acknowledged every stanza sent so far (XEP-0198), or at once
   * when nothing is waiting: no session, no stream management, or no unacknowledged stanza.
   * Also resolves when the session ends, since a resumed or new session takes over from there.
   */
  whenSentAcknowledged(): Promise<void> {
    const xmpp = this.xmpp
    const sm = xmpp?.streamManagement
    if (!xmpp || !sm?.on) return Promise.resolve()
    const waiting = () =>
      this.xmpp === xmpp && this.isInConnectedState() && !!sm.enabled &&
      Array.isArray(sm.outbound_q) && sm.outbound_q.length > 0
    if (!waiting()) return Promise.resolve()
    return new Promise(resolve => {
      const stop = () => {
        sm.off?.('ack', check)
        sm.off?.('fail', check)
        xmpp.off?.('disconnect', stop)
        resolve()
      }
      const check = () => {
        if (!waiting()) stop()
      }
      sm.on('ack', check)
      sm.on('fail', check)
      xmpp.on('disconnect', stop)
    })
  }

  /**
   * Verify the connection is alive by sending a ping and waiting for response.
   * Call this after wake from sleep or long inactivity to check connection health.
   * Returns true if connection is healthy, false if dead/reconnecting.
   *
   * @param timeoutMs - Maximum time to wait for response (default: 10 seconds)
   */
  async verifyConnection(timeoutMs = VERIFY_CONNECTION_TIMEOUT_MS): Promise<boolean> {
    if (!this.xmpp) return false
    const verifyStart = Date.now()

    // Transition the machine to connected.verifying if currently healthy.
    // When called from handleAwake, WAKE is already sent. When called
    // directly (e.g., client.verifyConnection()), we send WAKE here so the
    // machine state and store stay consistent.
    if (this.isInConnectedState()) {
      this.sendMachineEvent({ type: 'WAKE' }, 'verifyConnection:wake')
    }

    const result = await this.probeConnection(timeoutMs, 'verify')

    if (result === 'healthy') {
      this.sendMachineEvent({ type: 'VERIFY_SUCCESS' }, 'verifyConnection:success')
      logInfo(`Connection verified (${Date.now() - verifyStart}ms)`)
      return true
    }
    if (result === 'stale') return true // client replaced — new connection is fine

    this.stores.console.addEvent('Verification failed, reconnecting', 'connection')
    this.sendMachineEvent({ type: 'VERIFY_FAILED' }, 'verifyConnection:failed')
    this.handleDeadSocket({ source: 'verify-failed' })
    return false
  }

  /**
   * Lightweight connection health check for routine keepalive.
   *
   * Unlike {@link verifyConnection}, this does NOT transition the state machine
   * to `connected.verifying`. It silently sends an SM `<r/>` request and waits
   * for an `<a/>` acknowledgment. If the check passes, nothing happens (no
   * status change, no logging). If it fails, {@link handleDeadSocket} triggers
   * reconnection. Concurrent checks share one probe. When scheduler suspension
   * delays a timeout, the probe restarts with a fresh deadline before deciding
   * that the socket is dead.
   *
   * Use this for periodic health checks (e.g., Rust-driven keepalive) where the
   * connection is expected to be healthy.
   */
  verifyConnectionHealth(timeoutMs = VERIFY_CONNECTION_TIMEOUT_MS): Promise<boolean> {
    if (!this.xmpp || !this.isInConnectedState()) return Promise.resolve(false)
    if (this.healthCheckInFlight) return this.healthCheckInFlight

    const healthCheck = this.runConnectionHealthCheck(timeoutMs).finally(() => {
      if (this.healthCheckInFlight === healthCheck) this.healthCheckInFlight = null
    })
    this.healthCheckInFlight = healthCheck
    return healthCheck
  }

  private async runConnectionHealthCheck(timeoutMs: number): Promise<boolean> {
    const result = await this.probeConnection(timeoutMs, 'keepalive')

    if (result === 'healthy') return true
    if (result === 'stale') return true

    if (!this.isInConnectedState()) return false
    this.stores.console.addEvent('Keepalive health check failed, reconnecting', 'connection')
    this.handleDeadSocket({ source: 'keepalive-failed' })
    return false
  }

  /**
   * Handle a keepalive tick from an external clock (e.g., Rust native timer).
   *
   * Display-gated: when `displayActive === false` the tick does NO network
   * work (no health check, no reconnect nudge) and only informs the machine
   * via DISPLAY_INACTIVE so a held backoff ladder enters reconnecting.paused.
   * When `displayActive` is true or undefined (legacy no-arg tick, fail-open):
   * send DISPLAY_ACTIVE, then route by state — reconnecting → nudge, connected
   * → lightweight health check, anything else → no-op.
   *
   * @param displayActive Primary-display power state from the native probe.
   *   `false` => display off (do not reconnect). `undefined` => legacy payload,
   *   treated as active (fail-open).
   * @param sleptMs Real wall-clock elapsed reported by the native loop. A long
   *   gap indicates the machine slept; used to send an immediate wake kick.
   */
  handleKeepaliveTick(displayActive?: boolean, sleptMs?: number): void {
    if ((sleptMs ?? 0) >= KEEPALIVE_WAKE_THRESHOLD_MS) {
      this.logHealthEvent('keepalive-wake', [
        ['display', displayActive === false ? 'inactive' : displayActive === true ? 'active' : 'unknown'],
        ['sleptMs', sleptMs!],
      ])
    }

    if (displayActive === false) {
      // Display off: zero outbound work; just release/hold the ladder.
      this.sendMachineEvent({ type: 'DISPLAY_INACTIVE' }, 'keepalive:display-inactive')
      return
    }

    // Display on (or legacy fail-open): mark the machine active, carrying the
    // elapsed gap. In reconnecting.{waiting,paused} this acts as an immediate
    // kick to attempting; when the gap exceeded the SM resume window the
    // guarded handler also marks SM resume not viable so the kicked attempt
    // fresh-binds instead of sending a doomed <resume/> the server discarded.
    this.sendMachineEvent({ type: 'DISPLAY_ACTIVE', sleptMs }, 'keepalive:display-active')

    if (this.isInReconnectingState()) {
      // Single-flight: defer to an in-flight wake recovery rather than racing a
      // parallel reconnect (handleAwake's single-flight already owns it). This
      // coalescing keeps concurrent wake signals (the OS deferred-wake path +
      // this keepalive kick) from each spawning a client.
      if (this.deadSocketRecoveryInProgress || this.handleAwakeInFlight) {
        this.nudgeReconnect()
        return
      }
      // Safety no-op for any reconnecting substate the DISPLAY_ACTIVE kick did
      // not already advance to attempting (TRIGGER_RECONNECT is ignored there).
      this.nudgeReconnect()
      return
    }
    if (!this.isInConnectedState()) return
    const endpoint = this.session?.transport.server
    this.verifyConnectionHealth().catch((err) => {
      const msg = redactWebSocketUrls(err instanceof Error ? err.message : String(err), endpoint)
      logInfo(`Keepalive health check error: ${msg}`)
    })
  }

  /**
   * Probe connection health via SM ack or ping fallback.
   *
   * Shared implementation for {@link verifyConnection} and
   * {@link verifyConnectionHealth}. Returns a discriminated result so the
   * caller can decide how to handle each outcome (machine transitions, logging).
   */
  private async probeConnection(
    timeoutMs: number,
    label: ConnectionProbeLabel
  ): Promise<'healthy' | 'dead' | 'stale'> {
    const clientAtStart = this.xmpp
    if (!clientAtStart) return 'dead'

    // Which probe ran, for failure logs: triaging #515 from fluux.log was
    // delayed because the file never said the keepalive was failing, let
    // alone how (the console event is in-app only).
    let probeMode = 'sm-ack'
    let retriedAfterDelayedTimer = false

    try {
      const sm = clientAtStart.streamManagement
      if (sm?.enabled) {
        while (true) {
          const ackResult = await this.waitForSmAck(timeoutMs)
          if (this.xmpp && this.xmpp !== clientAtStart) {
            logInfo(`${label}: client replaced during await, ignoring stale result`)
            return 'stale'
          }
          if (ackResult.status === 'acknowledged') break
          if (
            ackResult.status === 'timeout' &&
            this.shouldRetryDelayedKeepalive(label, probeMode, ackResult.elapsedMs, timeoutMs)
          ) {
            retriedAfterDelayedTimer = true
            continue
          }
          logWarn(`${label} probe failed (sm-ack): no <a/> within ${timeoutMs}ms`)
          this.logHealthEvent('probe-failed', [
            ['probe', label],
            ['mode', probeMode],
            ['timeoutMs', timeoutMs],
            ['reason', ackResult.status],
          ])
          return 'dead'
        }
      } else {
        // Fallback: send a ping IQ and wait for response. Sent with no 'to' —
        // RFC 6120 §8.1.1.1: the server handles it on behalf of the account.
        // Pinging the domain instead relies on the server routing bare-domain
        // IQs correctly, which misconfigured deployments answer with errors
        // (#515: Openfire returning <remote-server-not-found/>).
        probeMode = 'ping'
        const iqCaller = clientAtStart.iqCaller
        if (iqCaller) {
          while (true) {
            const ping = xml(
              'iq',
              { type: 'get', id: `${label}_${Date.now()}` },
              xml('ping', { xmlns: NS_PING })
            )
            const startedAt = Date.now()
            try {
              await iqCaller.request(ping, timeoutMs)
              break
            } catch (error) {
              if (
                error instanceof Error &&
                error.name === 'TimeoutError' &&
                this.shouldRetryDelayedKeepalive(label, probeMode, Date.now() - startedAt, timeoutMs)
              ) {
                retriedAfterDelayedTimer = true
                continue
              }
              throw error
            }
          }
        } else {
          // No iqCaller available — fire-and-forget ping
          const ping = xml(
            'iq',
            { type: 'get', id: `${label}_${Date.now()}` },
            xml('ping', { xmlns: NS_PING })
          )
          await clientAtStart.send(ping)
        }
      }

      // A retired client must not recapture SM state while its replacement is hydrating.
      if (this.xmpp !== clientAtStart) return 'stale'
      if (retriedAfterDelayedTimer) {
        this.logHealthEvent('probe-recovered', [
          ['probe', label],
          ['mode', probeMode],
        ])
      }
      // The stream answered: any earlier interruption is over.
      this.smPersistence.clearInterruption()
      this.captureSmState()
      return 'healthy'
    } catch (err) {
      if (this.xmpp !== clientAtStart) return 'stale'
      const errorMessage = redactWebSocketUrls(err instanceof Error ? err.message : String(err), this.session?.transport.server)
      // An IQ error RESPONSE proves the stream is alive: the ping reached the
      // server and an answer came back. Misconfigured servers may reject the
      // ping (e.g. <remote-server-not-found/>) on every keepalive tick —
      // treating that as a dead socket caused a 30s reconnect loop (#515).
      // Only timeouts and transport errors mean the connection is gone.
      if (err instanceof Error && err.name === 'StanzaError') {
        logInfo(`${label}: ping answered with stanza error (${errorMessage || 'no condition'}), connection alive`)
        return 'healthy'
      }
      logWarn(`${label} probe failed (${probeMode}): ${errorMessage}`)
      this.logHealthEvent('probe-failed', [
        ['probe', label],
        ['mode', probeMode],
        ['reason', errorMessage || 'unknown'],
      ])
      return 'dead'
    }
  }

  /**
   * Wait for a Stream Management acknowledgment (<a/>) with timeout.
   * @internal
   */
  private waitForSmAck(timeoutMs: number): Promise<
    | { status: 'acknowledged' }
    | { status: 'failed' }
    | { status: 'timeout'; elapsedMs: number }
  > {
    return new Promise((resolve) => {
      // Capture the client reference at call time. If the client is swapped
      // (reconnect), we must not act on the stale timeout — forceDestroyClient
      // strips listeners (including handleDisconnect), so the timeout is the
      // only exit path for orphaned waits.
      const client = this.xmpp
      if (!client) {
        resolve({ status: 'failed' })
        return
      }

      let resolved = false
      const startedAt = Date.now()

      // Cleanup helper
      const cleanup = (timeoutId: ReturnType<typeof setTimeout>) => {
        clearTimeout(timeoutId)
        client?.off?.('nonza', handleNonza)
        client?.off?.('disconnect', handleDisconnect)
      }

      // Listen for <a/> nonza - defined as a hoisted function for cleanup reference
      const handleNonza = (nonza: Element) => {
        if (nonza.is('a', 'urn:xmpp:sm:3') && !resolved) {
          resolved = true
          if (this.xmpp === client) this.lastSmAckTimestamp = Date.now()
          cleanup(timeoutId)
          resolve({ status: 'acknowledged' })
        }
      }

      // Abort immediately if socket disconnects during verification
      const handleDisconnect = () => {
        if (!resolved) {
          resolved = true
          cleanup(timeoutId)
          resolve({ status: 'failed' })
        }
      }

      client?.on?.('nonza', handleNonza)
      client?.on?.('disconnect', handleDisconnect)

      // Timeout - must be set up before send() to be in scope for cleanup
      const timeoutId = setTimeout(() => {
        if (!resolved) {
          resolved = true
          client?.off?.('nonza', handleNonza)
          client?.off?.('disconnect', handleDisconnect)
          resolve({ status: 'timeout', elapsedMs: Date.now() - startedAt })
        }
      }, timeoutMs)

      // Send <r/> request
      client.send(xml('r', { xmlns: 'urn:xmpp:sm:3' })).catch(() => {
        if (!resolved) {
          resolved = true
          cleanup(timeoutId)
          resolve({ status: 'failed' })
        }
      })
    })
  }

  private shouldRetryDelayedKeepalive(
    label: ConnectionProbeLabel,
    mode: string,
    elapsedMs: number,
    timeoutMs: number
  ): boolean {
    if (label !== 'keepalive' || !didTimerSleepThrough(elapsedMs, timeoutMs)) return false
    logWarn(
      `${label} probe timer delayed (${elapsedMs}ms for ${timeoutMs}ms timeout); retrying before reconnect`
    )
    this.logHealthEvent('probe-delayed', [
      ['mode', mode],
      ['elapsedMs', elapsedMs],
      ['timeoutMs', timeoutMs],
    ])
    return true
  }

  /**
   * Handle a dead socket by cleaning up and scheduling reconnection.
   * This is called when we detect the WebSocket died silently (e.g., after sleep).
   */
  handleDeadSocket(options?: { immediateReconnect?: boolean; source?: string }): void {
    const immediateReconnect = options?.immediateReconnect ?? false
    const source = options?.source ?? 'unknown'

    this.logTrace(
      `Dead-socket recovery invoked (source=${source}, state=${JSON.stringify(this.getMachineState())}, reconnecting=${this.isInReconnectingState()}, hasCredentials=${!!this.credentials})`
    )

    // Don't reconnect from terminal states.
    if (this.isInTerminalState()) {
      this.stores.console.addEvent('Dead-socket recovery skipped: machine in terminal state', 'connection')
      return
    }
    const machineState = this.getMachineState()
    if (machineState === 'disconnected' || machineState === 'idle') {
      this.stores.console.addEvent(
        `Dead-socket recovery skipped: machine state is ${JSON.stringify(machineState)}`,
        'connection'
      )
      return
    }

    this.logHealthEvent('reconnect-decision', [
      ['source', source],
      ['immediate', immediateReconnect],
    ])

    // Signal to setupConnectionHandlers' error handler that recovery is already
    // in progress. Must be set BEFORE cleanupClient/nudgeReconnect so the
    // EventEmitter snapshot handler sees it and skips its own onError/reject.
    this.deadSocketRecoveryInProgress = true

    // Record when the connection was lost so SM resumption can measure the gap.
    if (this.disconnectedAtTimestamp === 0) {
      this.disconnectedAtTimestamp = Date.now()
    }

    // If we're not already reconnecting, transition now.
    // When VERIFY_FAILED already moved the machine to reconnecting, we still need
    // the cleanup side effects below.
    if (!this.isInReconnectingState()) {
      this.stores.console.addEvent('Dead connection detected, will reconnect', 'connection')
      logWarn('Dead connection detected, will reconnect')

      // Signal machine: SOCKET_DIED → transitions to reconnecting.waiting
      // (incrementAttempt action computes backoff delay)
      this.sendMachineEvent({ type: 'SOCKET_DIED' }, `handleDeadSocket:${source}`)
    }

    // Capture SM state into cache BEFORE cleaning up the client.
    // This ensures the cache has the latest sm.id + inbound counter
    // for session resumption in attemptReconnect().
    // Note: the state machine tracks smResumeViable — attemptReconnect reads it
    // from context to decide whether to hydrate SM state or start fresh.
    this.captureSmState()
    this.smPersistence.markInterrupted()
    this.cleanupClient()

    if (immediateReconnect) {
      this.stores.console.addEvent(
        `Dead-socket recovery: nudging reconnect immediately (state=${JSON.stringify(this.getMachineState())})`,
        'connection'
      )
      this.nudgeReconnect()
    }

    // Reconnect scheduling is handled by the state machine (`reconnecting.waiting`).
    // Proxy restart is centralized in attemptReconnect() to keep start/stop
    // ordering serialized in one place.
  }

  /**
   * Notify the SDK of a system state change.
   *
   * This is the recommended way for apps to signal platform-specific events
   * (wake from sleep, visibility changes) to the SDK. The SDK handles the
   * appropriate protocol response internally.
   *
   * @param state - The system state change:
   *   - 'awake': System woke from sleep (time-gap detected). SDK verifies connection and reconnects if dead.
   *   - 'sleeping': System is going to sleep. SDK may gracefully disconnect.
   *   - 'visible': App became visible/foreground. Only triggers reconnect if already reconnecting.
   *   - 'hidden': App went to background. SDK may reduce keepalive frequency.
   *   - 'foreground': A mobile app suspended in the background is back. Like 'awake',
   *     but the network stayed up: short check, immediate reconnect if dead.
   * @param sleepDurationMs - Optional duration of sleep/inactivity in milliseconds.
   *   If provided and exceeds SM session timeout (~10 min), skips verification and
   *   immediately triggers reconnect (the SM session is definitely expired).
   *
   * @example
   * ```typescript
   * // App detects wake from sleep with duration
   * declare const sleepGapMs: number
   *
   * client.notifySystemState('awake', sleepGapMs)
   *
   * // App visibility changed
   * document.addEventListener('visibilitychange', () => {
   *   client.notifySystemState(document.hidden ? 'hidden' : 'visible')
   * })
   * ```
   */
  async notifySystemState(
    state: SystemState,
    sleepDurationMs?: number
  ): Promise<void> {
    switch (state) {
      case 'awake':
        await this.handleAwake(sleepDurationMs, SLEEP_WAKE)
        break

      case 'foreground':
        await this.handleAwake(sleepDurationMs, FOREGROUND_RETURN)
        break

      case 'visible':
        if (this.isInReconnectingState()) {
          logInfo('System state: visible, nudging reconnect')
          this.stores.console.addEvent('System state: visible, nudging reconnect', 'connection')
          this.nudgeReconnect()
        }
        break

      case 'sleeping':
        this.captureSmState()
        this.smPersistence.markInterrupted()
        this.sendMachineEvent({ type: 'SLEEP' }, 'notifySystemState:sleeping')
        this.stores.console.addEvent('System state: sleeping', 'connection')
        break

      case 'hidden':
        this.stores.console.addEvent('System state: hidden', 'connection')
        break
    }
  }

  /**
   * Tell the server whether the user is looking at the client (XEP-0352).
   *
   * The state is kept across reconnects and sent once the server advertises
   * support, so it can be set at any time.
   */
  setClientState(state: ClientState): void {
    this.csi.set(state, this.isInConnectedState())
    setSmAckImmediate(this.smPatchState, this.isInConnectedState() ? this.xmpp : null, state === 'inactive')
  }

  // ==================== Private Methods ====================

  /**
   * Handle wake-from-sleep: verify or reconnect depending on sleep duration.
   *
   * - Connected + long sleep (> SM timeout): transition to reconnecting, clean up dead client.
   * - Connected + short sleep: verify connection health (SM ack or ping).
   * - Already reconnecting: send WAKE to reset backoff and retry immediately.
   *
   * Single-flight: concurrent callers share the in-flight promise so only one
   * cleanup/verify/reconnect sequence runs at a time.
   */
  private handleAwake(sleepDurationMs: number | undefined, wake: WakeKind): Promise<void> {
    if (this.handleAwakeInFlight) {
      logInfo('handleAwake: already in flight, coalescing')
      return this.handleAwakeInFlight
    }
    this.handleAwakeInFlight = this.handleAwakeImpl(sleepDurationMs, wake).finally(() => {
      this.handleAwakeInFlight = null
    })
    return this.handleAwakeInFlight
  }

  private async handleAwakeImpl(sleepDurationMs: number | undefined, wake: WakeKind): Promise<void> {
    const sleepSec = sleepDurationMs != null ? Math.round(sleepDurationMs / 1000) : null
    logInfo(`System state: ${wake.label}${sleepSec != null ? ` (sleep: ${sleepSec}s)` : ''}`)

    // The window started when the system went to sleep, even if nothing noticed then.
    if (sleepDurationMs != null && sleepDurationMs > 0) {
      this.smPersistence.markInterrupted(Date.now() - sleepDurationMs)
    }

    if (wake.networkMaySettle) {
      this.lastWakeTimestamp = Date.now()
      this.lastSleepDurationMs = sleepDurationMs
    }

    if (this.isInConnectedState()) {
      // Send WAKE to the machine — if sleep exceeds SM timeout, the guard
      // transitions directly to reconnecting.  Otherwise → connected.verifying.
      this.sendMachineEvent({ type: 'WAKE', sleepDurationMs }, 'handleAwake')

      if (this.isInReconnectingState()) {
        // Long sleep exceeded SM timeout — clean up the dead client.
        this.stores.console.addEvent(
          `System state: ${wake.label}, sleep duration ${sleepSec}s exceeds SM timeout - reconnecting immediately`,
          'connection'
        )
        this.cleanupClient()
        if (wake.reconnectAtOnce) this.nudgeReconnect()
      } else {
        // Short sleep — verify connection health with shorter timeout.
        // After sleep the socket is almost certainly dead; a long timeout
        // feels like a UI freeze.
        this.stores.console.addEvent(`System state: ${wake.label}, verifying connection`, 'connection')
        const isHealthy = await this.verifyConnection(wake.verifyTimeoutMs)
        if (!isHealthy && !this.isInReconnectingState()) {
          this.stores.console.addEvent('Connection dead after wake, reconnecting...', 'connection')
          // Use immediateReconnect to bypass the XState `after` timer which
          // fires unreliably after sleep (observed 25s+ delays for a 1s timer).
          // TRIGGER_RECONNECT skips waiting and goes directly to attempting.
          this.handleDeadSocket({ immediateReconnect: true, source: 'wake-verify-failed' })
        } else if (!isHealthy && wake.reconnectAtOnce) {
          this.nudgeReconnect()
        }
      }
    } else if (this.isInReconnectingState()) {
      // Wait for network before sending WAKE — otherwise we race to create
      // a WebSocket before the OS network stack is ready after sleep.
      const networkReady = await this.waitForNetworkReady()
      if (networkReady) {
        // Clean up the stale client from any in-flight attempt. After sleep,
        // its WebSocket and JS timers are unreliable — the 30s reconnect
        // timeout may have been paused and could fire at the wrong time,
        // potentially destroying a newer client. Tearing down now ensures
        // the stale attempt fails fast and the WAKE event triggers a clean
        // fresh attempt.
        this.cleanupClient()
        // Send WAKE (not TRIGGER_RECONNECT) so the state machine resets
        // the backoff counter — sleep/wake failures shouldn't accumulate.
        this.stores.console.addEvent(`System state: ${wake.label}, triggering immediate reconnect (backoff reset)`, 'connection')
        this.sendMachineEvent({ type: 'WAKE', sleepDurationMs }, 'handleAwake:reconnecting')
      } else {
        this.stores.console.addEvent(`System state: ${wake.label}, but network not ready — will retry on next wake or timer`, 'connection')
        logInfo('handleAwake: network not ready after wake, skipping WAKE event')
      }
    }
  }

  /**
   * Pause long enough for the OS network stack to settle after a wake.
   *
   * Centralizes the post-wake delay logic so every point that starts a
   * fresh connection attempt (initial attemptReconnect, the proxy
   * fallback inside attemptReconnect, synthesized wakes from late-firing
   * timers) observes the same quiet window. The settle budget is scaled
   * to the length of sleep we just came out of — short sleeps skip the
   * delay entirely, long sleeps get a longer window to let Wi-Fi /
   * DHCP / DNS recover before SASL runs.
   */
  private async awaitPostWakeSettle(source: string): Promise<void> {
    const budgetMs = computeNetworkSettleMs(this.lastSleepDurationMs)
    const settleMs = computePostWakeSettleMs(
      this.lastWakeTimestamp,
      Date.now(),
      budgetMs
    )
    if (settleMs <= 0) return
    const sleepSec = this.lastSleepDurationMs != null
      ? `${Math.round(this.lastSleepDurationMs / 1000)}s`
      : 'unknown'
    logInfo(`${source}: waiting ${settleMs}ms for network to settle after wake (sleep: ${sleepSec}, budget: ${budgetMs}ms)`)
    this.stores.console.addEvent(
      `Waiting ${Math.round(settleMs / 1000)}s for network to settle after wake (sleep ${sleepSec})`,
      'connection'
    )
    await new Promise((resolve) => setTimeout(resolve, settleMs))
  }

  /**
   * Wait for the browser to report network availability.
   * Returns true if online, false if timed out while offline.
   *
   * After wake-from-sleep, the OS network stack may need several seconds
   * to reinitialize. This prevents wasting reconnect attempts on a
   * network that isn't ready yet.
   *
   * Short-circuits to `true` when a proxy adapter is in use (typically
   * Tauri desktop): the XMPP socket is owned by the native Rust proxy,
   * not by the webview, so `navigator.onLine` reflects the webview's
   * browser-level network perception rather than actual reachability.
   * On WKWebView in particular, `navigator.onLine` is known to lie
   * after sleep/wake — can stay `true` when the real network is dead,
   * or report `false` spuriously while the Rust proxy could have
   * connected fine. The proxy-fallback path in attemptReconnect() is
   * the correct recovery mechanism on desktop; blocking on the
   * unreliable browser signal first just adds latency.
   */
  private waitForNetworkReady(timeoutMs: number = NETWORK_READY_TIMEOUT_MS): Promise<boolean> {
    // Proxy mode: trust the Rust side; `navigator.onLine` is not a
    // meaningful signal for an OS-level TCP socket.
    if (this.proxyManager.hasProxy) {
      return Promise.resolve(true)
    }

    // Fast path: already online
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      return Promise.resolve(true)
    }

    // SSR / non-browser: assume online (navigator not available)
    if (typeof navigator === 'undefined' || typeof window === 'undefined') {
      return Promise.resolve(true)
    }

    logInfo('waitForNetworkReady: browser reports offline, waiting for online event')
    this.stores.console.addEvent('Waiting for network to become available...', 'connection')

    return new Promise<boolean>((resolve) => {
      let settled = false

      const onOnline = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        window.removeEventListener('online', onOnline)
        logInfo('waitForNetworkReady: network became available')
        this.stores.console.addEvent('Network became available', 'connection')
        resolve(true)
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        window.removeEventListener('online', onOnline)
        logWarn(`waitForNetworkReady: timed out after ${timeoutMs}ms`)
        this.stores.console.addEvent(
          `Network wait timed out after ${Math.round(timeoutMs / 1000)}s`,
          'connection'
        )
        resolve(false)
      }, timeoutMs)

      window.addEventListener('online', onOnline)
    })
  }

  /**
   * Create an xmpp.js client instance with the given options.
   * Centralizes client creation for both initial connect and reconnect.
   *
   * The service is the resolved WebSocket URL, including this attempt's security parameters.
   */
  private createXmppClient(options: ConnectionCredentials, service: string): Client {
    const { jid, password, resource, lang } = options
    const domain = getDomain(jid)
    // RFC 7622: the localpart is case-insensitive and xmpp.js lowercases the stream
    // header's from=. Send the authentication identity in the same form, otherwise
    // SASL2 servers (ejabberd) refuse a correct password with not-authorized when the
    // typed address contains capitals.
    const username = getLocalPart(jid).toLowerCase()
    const authentication = new AuthenticationTracker(
      (message, category) => this.stores.console.addEvent(message, category),
      ({ method, mechanism }) => {
        this.stores.connection.setAuthMethod(method)
        this.stores.connection.setAuthMechanism(mechanism)
      },
    )

    const xmppClient = client({
      service,
      domain,
      // Pass username so xmpp.js sets entity.jid = bare JID before opening the stream.
      // This lets @xmpp/client-core's header() attach from="user@domain" to the <open/>
      // (or <stream:stream>), which is a hard prerequisite for ejabberd to advertise
      // SASL2 (XEP-0388) stream features. See xmpp_stream_in.erl send_features/1:
      // SASL2 features are gated on sasl2_stream_from, which is only set when the
      // client's stream opening header carries a from attribute with a non-empty localpart.
      // RFC 6120 §4.7.1 has always said clients SHOULD include this; setting it explicitly
      // unlocks SASL2/FAST/Bind 2 on compliant servers.
      username,
      resource,
      lang,
      timeout: XMPP_STREAM_OPEN_TIMEOUT_MS,
      credentials: async (
        authenticate: (creds: Record<string, unknown>, mechanism: string, userAgent?: unknown) => Promise<void>,
        mechanisms: string[],
        fast: { fetch: () => Promise<string | null> } | null,
        entity: { isSecure: () => boolean }
      ) => {
        const creds: Record<string, unknown> = { username }
        if (password) creds.password = password
        if (fast) {
          const token = await fast.fetch()
          if (token) {
            creds.token = token
            logInfo('FAST token available, will attempt token-based auth')
          } else {
            logInfo('FAST token not available, falling back to password')
          }
        } else if (fast === undefined) {
          // Legacy SASL (RFC 6120) path: credentials callback got 2 args, not 4.
          // Server did not advertise SASL2 (XEP-0388); FAST (XEP-0484) requires it.
          logInfo('FAST unavailable: server did not advertise SASL2 (XEP-0388); FAST requires SASL2')
        } else {
          // SASL2 was negotiated but no usable FAST: inspect the client's fast module to say why.
          const clientFast = (entity as { fast?: { available?: boolean; mechanisms?: string[] } }).fast
          if (clientFast?.available) {
            logInfo(
              `FAST unavailable: server advertised <fast/> but no compatible mechanism (client supports HT-SHA-256-NONE only; server offered: ${clientFast.mechanisms?.join(', ') || 'none compatible'})`
            )
          } else {
            logInfo('FAST unavailable: server advertised SASL2 but no <fast xmlns="urn:xmpp:fast:0"/> inline feature')
          }
        }

        const hasToken = !!creds.token
        const hasPassword = !!password
        if (!hasPassword && !hasToken) {
          throw new Error('No credentials available (no password and no FAST token)')
        }

        const mechanism: string = getMechanism({ mechanisms, entity, credentials: creds })
        logInfo(`SASL mechanisms offered: ${mechanisms.join(', ')}`)
        // XEP-0388 §2.2 / XEP-0484: FAST binds issued tokens to the user-agent
        // id, so we MUST include <user-agent/> for the server to issue tokens.
        const userAgent = buildUserAgentElement(this.deps.userAgentId)
        const saslStart = Date.now()
        let saslTimeoutId: ReturnType<typeof setTimeout> | undefined
        authentication.begin()
        scramCheck.begin()
        try {
          await Promise.race([
            Promise.resolve(authenticate(creds, mechanism, userAgent)).then(() => {
              clearTimeout(saslTimeoutId)
              // Refuse before the legacy stream restart: xmpp.js treats any success as final.
              scramCheck.assertVerified()
              logInfo(`SASL complete (${Date.now() - saslStart}ms)`)
            }),
            new Promise<never>((_, reject) => {
              saslTimeoutId = setTimeout(() => {
                logErr(`SASL timeout after ${SASL_AUTH_TIMEOUT_MS}ms`)
                reject(new ConnectionError('SASL authentication timed out', 'timeout'))
              }, SASL_AUTH_TIMEOUT_MS)
            }),
          ])
          authentication.succeeded()
        } catch (error) {
          // Its stream is gone, and with it what the attempt was for: there is
          // nothing to report.
          if (error instanceof FastExchangeEndedError) return
          authentication.failed()
          throw error
        } finally {
          clearTimeout(saslTimeoutId)
        }
      },
    })

    this.authentications.set(xmppClient, authentication)
    const bareJid = getBareJid(jid)
    if (this.storageAdapter && 'sessionStorage' in globalThis) {
      this.inboundRecovery.set(xmppClient, new InboundRecovery(() => {
        if (xmppClient === this.xmpp) this.smPatchState.acknowledgeRecovered?.()
      }))
    }
    const scramCheck = installXmppClientAdaptations(xmppClient, {
      authentication,
      fastTokenHooks: {
        fetchToken: () => this.fetchStoredFastToken(bareJid),
        // XEP-0484 tokens are persisted only when the user opted into Remember Me.
        saveToken: options.rememberSession
          ? (token) => {
              logInfo(`FAST token saved (mechanism: ${token.mechanism}, expiry: ${token.expiry ?? 'none'})`)
              this.saveStoredFastToken(bareJid, token)
            }
          : () => {},
        deleteToken: () => {
          // xmpp.js also deletes when no token existed; only report a token that was present.
          const present = this.fetchStoredFastToken(bareJid) !== null
          const removed = this.deleteStoredFastToken(bareJid)
          if (!removed) {
            logWarn('FAST token removal from client storage failed')
          } else if (present) {
            logInfo('FAST token invalidated/deleted')
          }
          return removed
        },
      },
      streamManagement: {
        state: this.smPatchState,
        requestSeconds: this.smRequestSeconds,
        disableKeepalive: options.disableSmKeepalive,
        recoverableInbound: () => this.recoverableInbound(xmppClient),
        checkpointInboundAck: (id, h) => {
          if (xmppClient === this.xmpp) this.smPersistence.checkpointInboundAck(jid, id, h)
        },
        onResumedQueue: (session, h) => this.smPersistence.settleResumed(session, h),
        onFeatures: (features) => {
          if (xmppClient === this.xmpp) this.csi.observeFeatures(features)
        },
        onInlineResumption: () => {
          if (xmppClient !== this.xmpp) return
          if (this.inlineResumeHold) this.discardInlineResumeHold(this.inlineResumeHold.client)
          this.inlineResumeHold = { client: xmppClient, received: [] }
        },
      },
    })

    return xmppClient
  }

  // The stanza handler publishes each stanza on the client's raw feed (onStanza)
  // before routing it, so emitting it here too would hand every subscriber two copies.
  private deliverStanza(client: Client, stanza: Element): void {
    const sm = client.streamManagement
    const recovery = this.inboundRecovery.get(client)
    // A replay can arrive behind <resumed/> in the same socket read, before
    // xmpp.js sets enabled. Its hydrated ID already identifies the session.
    if (stanza.name === 'message' && sm?.id && recovery) {
      recovery.deliver(sm.id, sm.inbound, stanza, () => this.onStanza?.(stanza))
    } else {
      this.onStanza?.(stanza)
    }
  }

  private recoverableInbound(client: Client | null): number {
    const sm = client?.streamManagement
    const received = sm?.inbound ?? 0
    return client ? this.inboundRecovery.get(client)?.through(sm?.id, received) ?? received : received
  }

  private captureSmState() {
    return this.smPersistence.getState(this.xmpp, this.recoverableInbound(this.xmpp))
  }

  /**
   * Hands the stanzas held since an inline resumption to the modules, in receipt
   * order, counting each as handled as it goes, once that resumption is confirmed:
   * inside the resumed session's replay window, resent messages count as missed.
   */
  private releaseInlineResumeHold(client: Client): void {
    const hold = this.inlineResumeHold
    if (hold?.client !== client) return
    this.inlineResumeHold = null
    const sm = client.streamManagement
    for (const { stanza, deliver } of hold.received) {
      // A subscriber can end the connection while it handles one, as a logout does:
      // the rest then reach neither the modules nor the count of handled stanzas.
      if (this.xmpp !== client) return
      if (sm) sm.inbound += 1
      if (deliver) this.deliverStanza(client, stanza)
    }
  }

  /**
   * Drops the stanzas held for a resumption that was never confirmed. They were
   * never counted as handled, so neither an acknowledgement nor the state kept for
   * the next resumption covers them, and the server sends them again.
   */
  private discardInlineResumeHold(client: Client): void {
    if (this.inlineResumeHold?.client === client) this.inlineResumeHold = null
  }

  private setConnectionMethod(method: ConnectionMethod | null): void {
    if (method === null) this.connectionSecurity.clear()
    this.stores.connection.setConnectionMethod(method)
  }

  private installXmppClient(options: ConnectionCredentials, transport: ResolvedTransport, minimumRevision: number | undefined): Client {
    const minimum = this.deps.getMinimumConnectionLevel?.(options.jid) ?? 0
    if (minimum !== this.proxyManager.getMinimumLevel() || (minimum > 0 && !this.proxyManager.hasCurrentPolicy())) {
      throw new ConnectionError('Minimum connection level changed during setup; retry with the saved requirement', 'connection-policy')
    }
    if (minimum > 0 && transport.connectionMethod !== 'proxy') {
      throw new ConnectionError('Minimum connection level requires a native TCP connection', 'connection-policy', { settled: true })
    }
    this.deps.retryUnloadedChatAccount?.(options.jid)
    let server = this.connectionSecurity.start(transport.connectionMethod, transport.server)
    if (minimum > 0) {
      // A stale IPC listener may own a recycled local port, but not this floor.
      const endpoint = new URL(server)
      endpoint.searchParams.set('fluux-minimum', String(minimum))
      server = endpoint.toString()
    }
    const nextClient = this.createXmppClient(options, server)
    // Throws while a new floor is being saved, so a retiring one authenticates nothing, and stays
    // shut for this attempt once the host has retired it.
    gateAuthenticationWrites(nextClient as unknown as Parameters<typeof gateAuthenticationWrites>[0], () => {
      if (this.deps.getMinimumConnectionRevision?.(options.jid) !== minimumRevision
        || (this.deps.getMinimumConnectionLevel?.(options.jid) ?? 0) !== minimum) {
        throw new Error('Minimum connection level changed during setup; retry with the saved requirement')
      }
    })
    if (minimum > 0) {
      const connect = nextClient.connect.bind(nextClient)
      // xmpp.js follows see-other-host internally, outside the SDK routing funnel.
      nextClient.connect = service => service === server
        ? connect(service)
        : Promise.reject(new ConnectionError('Minimum connection level forbids server-directed transport changes', 'connection-policy'))
    }
    this.xmpp = nextClient
    this.connectionGeneration += 1
    this.csi.resetStream()
    this.lastSmAckTimestamp = 0
    this.lastIncomingTimestamp = 0
    this.lastOutgoingTimestamp = 0
    return nextClient
  }

  /**
   * Hydrate Stream Management state for session resumption (XEP-0198).
   * Must be called after creating the client but before starting.
   */
  /**
   * A new SM session was enabled (traditional or inline): record the window the
   * server granted, capped at our request, and give it to the state machine.
   * A missing or malformed `max` still resets the previous grant.
   */
  private recordSmEnabled(id: string, advertisedMax: unknown): void {
    this.smBegunId = id
    this.smPersistence.beginSession(id, 0, advertisedMax, this.xmpp?.jid?.toString())
    this.syncSmWindow()
    if (this.credentials?.jid) {
      void this.smPersistence.persist(this.credentials.jid, this.credentials.resource || '')
    }
  }

  /** Show as not delivered the messages the server can no longer confirm. */
  private reportUnconfirmedMessages(): void {
    const jid = this.credentials?.jid
    if (!jid) return
    const messages = this.smPersistence.takeUnconfirmed(jid)
    if (messages.length === 0) return
    this.stores.console.addEvent(`${messages.length} sent message(s) not confirmed by the server`, 'sm')
    for (const message of messages) {
      this.deps.emitSDK('chat:message-unconfirmed', {
        conversationId: message.to,
        messageId: message.id,
        onSettled: settled => this.smPersistence.settleUnconfirmed(jid, message, settled),
      })
    }
  }

  /** A Retry is sending this message. Call the result once the attempt is in the stream, or could not be sent. */
  beginMessageRetry(to: string, messageId: string): (sent: boolean) => void {
    const jid = this.credentials?.jid
    if (!jid) return () => {}
    const epoch = this.disconnectEpoch
    this.smPersistence.beginRetry(jid, messageId, to)
    return sent => {
      if (this.disconnectEpoch === epoch) this.smPersistence.endRetry(jid, messageId, sent, this.xmpp)
    }
  }

  /** Give the state machine the window of the session in the cache. */
  private syncSmWindow(): void {
    const windowMs = this.smPersistence.getWindowMs()
    if (windowMs != null) {
      this.sendMachineEvent({ type: 'SM_ENABLED', maxMs: windowMs }, 'sm-window')
    }
  }

  private hydrateStreamManagement(requested?: SmResumptionState): SmResumptionState | undefined {
    // Reset resume tracking - we're starting a new resume attempt
    // This ensures 'fail' events during resume are properly logged as resume failures
    this.smResumeCompleted = false

    if (!requested || !this.xmpp?.streamManagement) return
    // Discovery, proxy fallback and earlier failed attempts can outlast the window
    // after the snapshot was taken: check it again for every transport attempt.
    const smState = this.smPersistence.restore(requested)
    if (!smState) {
      this.stores.console.addEvent('SM window ran out before this attempt, starting a fresh session', 'sm')
      this.smPersistence.abandonResumption()
      return
    }
    const sm = this.xmpp.streamManagement
    sm.id = smState.id
    sm.inbound = smState.inbound
    // Hydrate sm.outbound to the count the server is expected to report in
    // <resumed h=N/>. This makes xmpp.js's ackQueue(N) loop run 0 iterations
    // on an empty in-memory outbound_q — avoiding the crash on `item.stanza`
    // that otherwise required the patchSmAckQueue sentinel workaround.
    sm.outbound = smState.outbound
    // Stanzas the previous client sent without an acknowledgement come along, so
    // patchSmResumeQueue can resend the messages the server turns out not to have.
    const unacknowledged = this.smPersistence.getUnacknowledged(smState.id)
    if (unacknowledged && Array.isArray(sm.outbound_q)) {
      sm.outbound = unacknowledged.acked
      sm.outbound_q.push(...unacknowledged.items)
    }
    this.stores.console.addEvent(
      `Attempting SM session resumption (id: ${smState.id.slice(0, 8)}..., h_in: ${smState.inbound}, h_out: ${smState.outbound})`,
      'sm'
    )
    return smState
  }

  /**
   * Sets up connection event handlers and starts the XMPP connection.
   *
   * When SM resume succeeds, xmpp.js emits 'resumed' (NOT 'online').
   * When SM resume fails (or no SM state), xmpp.js emits 'online'.
   *
   * @param onConnected - Callback called when connected, with isResumption=true if SM resumed
   * @param onError - Callback called on error
   */
  private setupConnectionHandlers(
    onConnected: (isResumption: boolean) => void | Promise<void>,
    onError: (err: Error) => void,
    previous?: SmResumptionState,
    endpoint?: string
  ): () => void {
    if (!this.xmpp) return () => {}

    let resolved = false
    const clientAtStart = this.xmpp
    // Hydration admitted this exact attempt; elapsed retry time cannot revoke a confirmed resume's binding.

    const handleResult = (isResumption: boolean) => {
      if (resolved) return
      resolved = true
      onConnected(isResumption)
    }

    // A sign-in the SCRAM check refused ends with that refusal, even when its
    // stream closes before the credentials callback reads it, so it is never
    // retried as a transport failure.
    const fail = (err: Error) => onError(scramRefusalOf(clientAtStart) ?? err)

    // Listen for SM fail events (stanzas lost during resume or send)
    const sm = this.xmpp.streamManagement
    if (sm?.on) {
      sm.on('fail', (stanza: unknown) => {
        const stanzaStr = stanza instanceof Error ? redactWebSocketUrls(stanza.message, endpoint) : String(stanza)
        if (!this.smResumeCompleted) {
          // Stanza was in queue before resume attempt - server rejected them
          this.stores.console.addEvent(`SM stanza lost (resume rejected): ${stanzaStr}`, 'sm')
        } else {
          // Stanza sent after successful resume - this is a send failure, not resume failure
          this.stores.console.addEvent(`SM stanza send failed: ${stanzaStr}`, 'sm')
        }
        // Note: xmpp.js will fall back to new session and emit 'online'
      })

      // SASL2 inline SM resumption: the <resumed> is embedded inside <success> so xmpp.js
      // never emits a top-level 'nonza' for it. The SM module fires sm.emit("resumed") instead.
      // For traditional stream-feature resumption, the nonza handler fires first (registered
      // earlier) and sets resolved=true, making this a no-op there.
      sm.on('resumed', () => {
        if (resolved || refuseUnverifiedSignIn(clientAtStart)) return
        const smLive = this.xmpp?.streamManagement
        const previd = smLive?.id || ''
        const inbound = this.recoverableInbound(this.xmpp)
        const outbound = smLive
          ? (smLive.outbound || 0) + (Array.isArray(smLive.outbound_q) ? smLive.outbound_q.length : 0)
          : 0
        if (previd) {
          this.stores.console.addEvent(
            `Stream Management session resumed via SASL2 inline (id: ${previd.slice(0, 8)}...)`,
            'sm'
          )
          logInfo(`SM session resumed via SASL2 inline (id: ${previd.slice(0, 8)}..., h: ${inbound}, out: ${outbound})`)
          this.smResumeCompleted = true
          this.smPersistence.updateCache(previd, inbound, outbound)
          this.syncSmWindow()
          if (this.credentials?.jid) {
            void this.smPersistence.persist(this.credentials.jid, this.credentials.resource || '')
          }
        }
        logInfo(`Connection handshake complete: SM resumed via SASL2 inline (resolved=${resolved})`)
        handleResult(true)
      })
    }

    // Listen for SM nonzas directly (<enabled/> and <resumed/>).
    // xmpp.js's SM plugin does NOT emit 'enabled' or 'resumed' events on its
    // EventEmitter when we manually hydrate SM state, so we intercept the raw
    // stanzas to reliably update our cache and persistence.
    this.xmpp.on('nonza', (nonza: Element) => {
      if ((nonza.is('enabled', 'urn:xmpp:sm:3') || nonza.is('resumed', 'urn:xmpp:sm:3'))
        && refuseUnverifiedSignIn(clientAtStart)) return
      if (nonza.is('enabled', 'urn:xmpp:sm:3')) {
        // SM successfully enabled (new session)
        const smId = nonza.attrs.id ? String(nonza.attrs.id).slice(0, 8) + '...' : 'none'
        const smMax = nonza.attrs.max != null ? `${nonza.attrs.max}s` : 'unknown'
        this.stores.console.addEvent(`Stream Management enabled (id: ${smId})`, 'sm')
        logInfo(`SM enabled (id: ${smId}, server max: ${smMax})`)
        // New session means no pending resume, so any future 'fail' events are real failures
        this.smResumeCompleted = true
        // Cache SM state for reconnection (survives socket death).
        // Read from the live SM object since xmpp.js has already processed the attrs.
        // xmpp.js may not have applied the id to the live object yet; use the element.
        if (nonza.attrs.id) this.recordSmEnabled(String(nonza.attrs.id), nonza.attrs.max)
      } else if (nonza.is('resumed', 'urn:xmpp:sm:3')) {
        // SM session successfully resumed
        const previd = nonza.attrs.previd as string
        const smLive = this.xmpp?.streamManagement
        const account = this.credentials?.jid && getBareJid(this.credentials.jid)
        const address = previous?.boundJid
        // Traditional SM resume skips binding and leaves a newly created entity bare.
        // Only the matching authenticated session may restore its original bind result.
        if (clientAtStart === this.xmpp && previous?.id === previd && smLive?.id === previd
          && account && address && getBareJid(address) === account && getResource(address)
          && clientAtStart.jid && getBareJid(clientAtStart.jid.toString()) === account
          && !getResource(clientAtStart.jid.toString())) {
          clientAtStart.jid = parseJid(address)
        }
        const inbound = this.recoverableInbound(this.xmpp)
        // patchSmResumeQueue already applied h and left only the messages to resend,
        // so sm.outbound + sm.outbound_q.length reflects the new total sent count.
        const outbound = smLive ? (smLive.outbound || 0) + (Array.isArray(smLive.outbound_q) ? smLive.outbound_q.length : 0) : 0
        this.stores.console.addEvent(`Stream Management session resumed (id: ${previd.slice(0, 8)}...)`, 'sm')
        logInfo(`SM session resumed (id: ${previd.slice(0, 8)}..., h: ${inbound}, out: ${outbound})`)
        // Mark resume as completed - any 'fail' events after this are for new stanzas, not resume failures
        this.smResumeCompleted = true

        // Update cached SM state (survives socket death for next reconnection)
        this.smPersistence.updateCache(previd, inbound, outbound)
        this.syncSmWindow()
        if (this.credentials?.jid) {
          void this.smPersistence.persist(this.credentials.jid, this.credentials.resource || '')
        }
        // xmpp.js keeps the session id, enabled flag and counter after a resumption, here and
        // inline. Never write this snapshot back to it later: the stanzas the server resends
        // right behind <resumed/> are counted in between and would drop out of every ack.

        logInfo(`Connection handshake complete: SM resumed (resolved=${resolved})`)
        handleResult(true)
      }
    })

    // Standard online event - fired when:
    // 1. New session (no SM state provided)
    // 2. SM resumption FAILED and fell back to new session
    // Note: When SM resume succeeds, xmpp.js does NOT emit 'online', only 'resumed'
    // Therefore, whenever 'online' fires, it's a new session.
    this.xmpp.on('online', () => {
      // A FAST sign-in is online only once the server proved it holds the token.
      if (refuseUnverifiedSignIn(clientAtStart)) return
      logInfo(`Connection handshake complete: online (resolved=${resolved})`)
      this.smPersistence.settleNewSession()
      // SM enabled inline (SASL2 Bind 2) produces no top-level <enabled/>. xmpp.js emits
      // 'online' before it hands the <bound/> children to the SM module, so the id and max
      // reach the live object only after this handler returns: read them one microtask later,
      // before anything awaiting the connection can run.
      const xmppForInline = this.xmpp
      queueMicrotask(() => {
        const smInline = xmppForInline?.streamManagement
        if (this.xmpp === xmppForInline && smInline?.enabled && smInline.id && smInline.id !== this.smBegunId) {
          this.recordSmEnabled(smInline.id, (smInline as { max?: unknown }).max)
        }
      })
      handleResult(false)
    })

    this.xmpp.on('error', (err: Error) => {
      logInfo(`Connection handshake error (resolved=${resolved}): ${redactWebSocketUrls(err.message, endpoint)}`)
      if (resolved) return
      // If handleDeadSocket already initiated recovery (e.g., econnerror handled
      // by setupHandlers' error handler first), don't reject the promise — that
      // would send CONNECTION_ERROR and disrupt the already-in-progress reconnect.
      if (this.deadSocketRecoveryInProgress) {
        resolved = true
        return
      }
      resolved = true
      fail(err)
    })

    // Handle disconnect during connection handshake.
    // If the socket closes before 'online' or 'error' fires (e.g., proxy TCP
    // connect failed, network not ready after wake), reject immediately instead
    // of waiting for the 30s reconnect attempt timeout.
    this.xmpp.on('disconnect', (context?: { reason?: unknown }) => {
      logInfo(`Connection handshake disconnect (resolved=${resolved})`)
      if (resolved) return
      resolved = true
      // A clean native bridge close can carry a policy refusal before xmpp.js emits an error.
      const rawReason = context?.reason
      const bridgeReason = typeof rawReason === 'string'
        ? rawReason
        : rawReason && typeof rawReason === 'object' && 'reason' in rawReason && typeof rawReason.reason === 'string'
          ? rawReason.reason
          : ''
      const transportMessage = humanizeTransportError(bridgeReason)
      fail(new ConnectionError(transportMessage
        ? `${transportMessage} (${bridgeReason})`
        : 'Socket disconnected during connection handshake', classifyConnectionError(bridgeReason)))
    })

    // The server closed the stream: xmpp.js stops reading it but leaves the
    // socket open. Ending the attempt here cancels the deadline that would have
    // discarded the client, so this attempt's client is discarded here. An
    // attempt that already ended, as on a stream error, keeps its outcome.
    this.xmpp.on('close', () => {
      logInfo(`Connection handshake stream closed (resolved=${resolved})`)
      if (resolved) return
      resolved = true
      if (this.xmpp === clientAtStart) this.cleanupClient()
      fail(new Error('Stream closed by the server during connection handshake'))
    })

    this.xmpp.start().catch((err: Error) => {
      logInfo(`Connection start() rejected (resolved=${resolved}): ${redactWebSocketUrls(err.message, endpoint)}`)
      if (resolved) return
      resolved = true
      fail(err)
    })

    // Return an abort function that marks this attempt as settled.
    // The reconnect timeout calls this to prevent stale events (e.g., a
    // belated 'online' from a destroyed client) from triggering
    // CONNECTION_SUCCESS after the attempt has been abandoned.
    return () => { resolved = true }
  }

  /**
   * Run a single connection attempt with a safety timeout.
   *
   * This protects both reconnect attempts and initial auto-connects from
   * hanging forever after partial handshake progress (for example SASL
   * succeeds but post-auth stream restart or resource binding never finishes).
   */
  private runTimedConnectionAttempt(
    timeoutLabel: string,
    endpoint: string,
    onConnected: (isResumption: boolean) => void | Promise<void>,
    attemptedSmState?: SmResumptionState
  ): Promise<void> {
    if (!this.xmpp) {
      return Promise.reject(new Error(`${timeoutLabel} setup failed: no client`))
    }

    const clientForThisAttempt = this.xmpp

    return new Promise<void>((resolve, reject) => {
      const attemptStart = Date.now()

      // `timeoutId` and `abortHandlers` reference each other inside async
      // callbacks (the timeout calls abortHandlers; the handlers clear the
      // timeout). The forward reference to `abortHandlers` inside the setTimeout
      // callback is safe because the callback runs later, after both consts
      // are initialized.
      const timeoutId = setTimeout(() => {
        const elapsed = Date.now() - attemptStart
        if (didTimerSleepThrough(elapsed, RECONNECT_ATTEMPT_TIMEOUT_MS)) {
          logInfo(
            `${timeoutLabel} timeout fired late (${Math.round(elapsed / 1000)}s elapsed, expected ${RECONNECT_ATTEMPT_TIMEOUT_MS / 1000}s) — system likely slept through it`
          )
          // No wake event reached the webview during sleep (e.g. Tauri
          // system-did-wake was dropped while the JS engine was suspended).
          // Use the drift as implicit evidence of a wake so the subsequent
          // proxy-fallback retry applies the post-wake settle delay; without
          // it, that retry connects on a half-ready network and SASL times
          // out, turning a 30s stale timer into a multi-minute outage.
          this.lastWakeTimestamp = Date.now()
          // Approximate the sleep duration from the timer drift so the
          // settle budget scales correctly: a timer that should have
          // fired after RECONNECT_ATTEMPT_TIMEOUT_MS but fired `elapsed`
          // later was frozen for ~`elapsed - RECONNECT_ATTEMPT_TIMEOUT_MS`.
          this.lastSleepDurationMs = Math.max(0, elapsed - RECONNECT_ATTEMPT_TIMEOUT_MS)
        }

        // Prevent any late events from this client from resolving the attempt.
        abortHandlers()

        // If another attempt already replaced this client (or a manual
        // disconnect cleared it), do not touch the current client state.
        if (this.xmpp !== clientForThisAttempt) {
          logInfo(`${timeoutLabel} timeout fired for superseded client, skipping cleanup`)
          reject(new SupersededConnectionAttemptError(timeoutLabel))
          return
        }

        logWarn(`${timeoutLabel} timed out after ${Math.round(elapsed / 1000)}s, cleaning up stale client`)
        this.cleanupClient()
        const message = `${timeoutLabel} timed out after ${Math.round(elapsed / 1000)}s`
        reject(didTimerSleepThrough(elapsed, RECONNECT_ATTEMPT_TIMEOUT_MS)
          ? new SuspendedConnectionAttemptError(message)
          : new ConnectionError(message, 'timeout'))
      }, RECONNECT_ATTEMPT_TIMEOUT_MS)

      const abortHandlers = this.setupConnectionHandlers(
        async (isResumption) => {
          clearTimeout(timeoutId)
          try {
            await onConnected(isResumption)
            resolve()
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)))
          }
        },
        (err) => {
          clearTimeout(timeoutId)
          reject(err)
        },
        attemptedSmState,
        endpoint
      )
    }).finally(() => this.discardInlineResumeHold(clientForThisAttempt))
  }

  /**
   * Setup connection event handlers (error, offline, etc.).
   */
  private setupHandlers(endpoint: string): void {
    if (!this.xmpp) return
    const client = this.xmpp

    // Log all incoming/outgoing XML to console store
    this.xmpp.on('element', (element: Element) => {
      this.lastIncomingTimestamp = Date.now()
      this.stores?.console.addPacket('incoming', element.toString())
    })
    this.xmpp.on('send', (element: Element) => {
      this.lastOutgoingTimestamp = Date.now()
      this.stores?.console.addPacket('outgoing', element.toString())
    })

    // Register IQ handlers using iq-callee
    const iqCallee = this.xmpp.iqCallee
    if (iqCallee) {
      // Roster pushes (type="set"): this handler only answers them with an empty result.
      // xmpp.js also emits each push as a 'stanza', and the stanza listener below
      // delivers it once, holding it behind an inline resumption like any other stanza.
      iqCallee.set('jabber:iq:roster', 'query', () => true)

      // Disco#info queries (type="get") - XEP-0030/XEP-0115
      iqCallee.get(NS_DISCO_INFO, 'query', (context: { stanza?: Element; element?: Element }) => {
        const clientIdentity = getClientIdentity()
        const identity = xml('identity', {
          category: clientIdentity.category,
          type: clientIdentity.type,
          name: clientIdentity.name,
        })

        const runtimeFeatures = this.deps.getE2EEManager?.()?.getDiscoFeatures() ?? []
        const features = getClientFeatures(runtimeFeatures).map(f => xml('feature', { var: f }))

        // Get node attribute from incoming query (caps verification request)
        const node = context?.element?.attrs?.node

        // Build query attributes - include node if it was in the request (XEP-0115 requirement)
        const queryAttrs: Record<string, string> = { xmlns: NS_DISCO_INFO }
        if (node) {
          queryAttrs.node = node
        }

        return xml('query', queryAttrs, identity, ...features)
      })

      // Ping queries (type="get") - XEP-0199
      iqCallee.get(NS_PING, 'ping', () => {
        return true // Return truthy to indicate we handled it (sends empty result)
      })

      // Entity Time queries (type="get") - XEP-0202
      iqCallee.get(NS_TIME, 'time', () => {
        const now = new Date()
        const offsetMinutes = -now.getTimezoneOffset()
        const sign = offsetMinutes >= 0 ? '+' : '-'
        const hours = String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, '0')
        const minutes = String(Math.abs(offsetMinutes) % 60).padStart(2, '0')
        const tzo = `${sign}${hours}:${minutes}`
        const utc = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
        return xml('time', { xmlns: NS_TIME },
          xml('tzo', {}, tzo),
          xml('utc', {}, utc)
        )
      })
    }

    // Every acknowledgement and the state kept for the next resumption read the
    // count of handled stanzas as a position in the received stream, so it stops
    // before the first stanza held behind an inline resumption. Each later stanza
    // xmpp.js counts keeps its place in the hold, including one it ignores for an
    // unparsable address and never emits (patchIncomingUnparsableAddress).
    // Registered after the Stream Management patches, which have counted it by now.
    this.xmpp.on('element', (element: Element) => {
      const hold = this.inlineResumeHold
      if (hold?.client !== client || !COUNTED_STANZAS.has(element.name)) return
      hold.received.push({ stanza: element, deliver: false })
      if (client.streamManagement) client.streamManagement.inbound -= 1
    })

    // Handle incoming stanzas - call the stanza handler callback if set
    this.xmpp.on('stanza', (stanza) => {
      const held = this.inlineResumeHold?.client === client ? this.inlineResumeHold.received.at(-1) : undefined
      if (held?.stanza === stanza) {
        held.deliver = true
        return
      }
      this.deliverStanza(client, stanza)
    })

    // Handle stream errors (including resource conflict and server shutdown)
    this.xmpp.on('error', (err: Error) => {
      const message = err.message?.toLowerCase() || ''
      logInfo(`Stream error: ${redactWebSocketUrls(err.message ?? '', endpoint)}`)

      if (err instanceof FastServerProofError || err instanceof FastTokenFailureError) {
        // Ends this sign-in with its own explanation: neither a transport failure
        // to retry on another endpoint nor a wrong password. xmpp.js leaves the
        // refused stream open, so the client is closed here; cleanupClient keeps
        // its unacknowledged messages for the next session.
        this.sendMachineEvent({ type: 'AUTH_ERROR', error: err.message, errorKind: 'unknown' },
          err instanceof FastServerProofError ? 'stream-error:fast-proof' : 'stream-error:fast-token-failure')
        this.stores.console.addEvent(`Sign-in refused: ${redactWebSocketUrls(err.message, endpoint)}`, 'error')
        if (this.xmpp === client) this.cleanupClient()
      } else if (message.includes('conflict')) {
        // Resource conflict (another client logged in with same resource)
        this.sendMachineEvent({ type: 'CONFLICT' }, 'stream-error:conflict')
        this.stores.console.addEvent('Disconnected: Resource conflict (another client connected)', 'error')
        console.error('[XMPP] Resource conflict: another client connected with the same account')
        this.stores.events.addSystemNotification(
          'resource-conflict',
          'Session Replaced',
          'Another client connected with the same account. Auto-reconnect is disabled to prevent conflicts. Please reconnect manually when ready.'
        )
        // Clear credentials to prevent accidental reconnect
        this.session = null
      } else if (isAuthStreamError(message)) {
        this.sendMachineEvent({ type: 'AUTH_ERROR' }, 'stream-error:auth')
        this.stores.console.addEvent('Disconnected: Authentication error', 'error')
        console.error('[XMPP] Authentication failed: not-authorized')
        this.session = null
      } else if (message.includes('system-shutdown') || message.includes('reset')) {
        // Server is restarting — proactively clean up and reconnect.
        // xmpp.js calls disconnect() fire-and-forget on stream errors, which creates
        // a complex race with the incoming <close/> frame. By handling the error here,
        // we null the client reference immediately, preventing the disconnect handler
        // from firing when xmpp.js's own disconnect() completes later.
        this.stores.console.addEvent('Server restarting (system-shutdown), will reconnect', 'connection')
        logInfo('Server restart detected (system-shutdown), initiating proactive reconnect')

        // Notify disconnect handler (for presence machine, etc.)
        this.onDisconnect?.()

        const clientToClean = this.xmpp
        this.smPersistence.keepUnacknowledged(clientToClean)
        this.xmpp = null
        clearSmAckDebounce(this.smPatchState)

        this.sendMachineEvent({ type: 'SOCKET_DIED' }, 'stream-error:system-shutdown')

        // Forcefully destroy old client — strip listeners and close socket
        // to prevent stale events from interfering with reconnection
        if (clientToClean) {
          forceDestroyClient(clientToClean)
        }
      } else if (message.includes('econnerror') || isDeadSocketError(message)) {
        // Transport is definitively broken (commonly reported as "websocket econnerror"
        // when the Rust proxy bridge dies). Trigger dead-socket recovery immediately
        // instead of waiting for disconnect-event ordering.
        this.stores.console.addEvent(
          `Stream transport error context: state=${JSON.stringify(this.getMachineState())}`,
          'connection'
        )
        this.stores.console.addEvent('Stream transport error, forcing reconnect recovery', 'connection')
        logWarn('Stream transport error detected, initiating dead-socket recovery')
        this.handleDeadSocket({ immediateReconnect: true, source: 'stream-error' })
      }
    })

    // Handle unexpected socket closure (XEP-0198 Stream Management aware)
    // IMPORTANT: xmpp.js emits 'disconnect' when socket closes unexpectedly,
    // and 'offline' only after stop() is called. We disabled the built-in
    // reconnect module, so WE must handle 'disconnect' for reconnection.
    // See: https://github.com/xmppjs/xmpp.js/tree/main/packages/client
    //
    // WORKAROUND: Cast to 'any' because @types/xmpp__client doesn't properly
    // inherit the 'disconnect' event from @types/xmpp__connection's StatusEvents.
    // The event is documented and works at runtime. A fix should be submitted to:
    // https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/xmpp__client
    //
    // Capture current client reference for stale-client detection.
    // When the error handler (e.g., system-shutdown) nulls this.xmpp and starts
    // reconnection, the old client's async disconnect() still fires 'disconnect'
    // events. Without this guard, those stale events would interfere with the
    // reconnect already in progress.
    const registeredClient = this.xmpp
    this.xmpp.on('disconnect', (context: { clean: boolean; reason?: unknown }) => {
      const wasClean = context?.clean ?? false
      // Extract close code for file log diagnostics
      const rawReason = context?.reason
      let closeInfo = ''
      if (rawReason && typeof rawReason === 'object' && 'code' in rawReason) {
        const evt = rawReason as { code: number; reason?: string }
        closeInfo = evt.reason ? `, code: ${evt.code}, reason: ${redactWebSocketUrls(evt.reason, endpoint)}` : `, code: ${evt.code}`
      }
      logInfo(`Socket disconnected (clean: ${wasClean}${closeInfo})`)
      this.stores.console.addEvent(
        `Socket disconnected (clean: ${wasClean})`,
        'connection'
      )

      // Guard: ignore events from clients that have been replaced or cleaned up.
      // This happens when the error handler (system-shutdown, etc.) already nulled
      // this.xmpp and started reconnection — the old client's async disconnect()
      // fires 'disconnect' later, but we must not act on it.
      if (this.xmpp !== registeredClient) {
        const machineState = this.getMachineState()
        const machineStateText = JSON.stringify(machineState)
        // The Rust bridge sends code 1000 with a reason that starts with
        // "Bridge closed" and may carry the real cause (e.g.
        // "Bridge closed: stream-error host-unknown"). Match the prefix so the
        // enriched reason is still recognised as an expected bridge teardown.
        const isExpectedBridgeClose = wasClean
          && rawReason
          && typeof rawReason === 'object'
          && 'code' in rawReason
          && (rawReason as { code: number }).code === 1000
          && 'reason' in rawReason
          && (rawReason as { reason?: string }).reason?.startsWith('Bridge closed') === true
        if (!isExpectedBridgeClose) {
          logInfo(`Disconnect from stale client, ignoring (state=${machineStateText}${closeInfo})`)
          this.stores.console.addEvent(
            `Socket closed (stale client, state=${machineStateText}, ignoring)`,
            'connection'
          )
        }

        return
      }

      // Notify disconnect handler (for presence machine, etc.)
      // Skip during reconnection - we're not truly disconnected, just cycling the socket
      if (!this.isInReconnectingState()) {
        this.onDisconnect?.()
      }

      // The machine state determines what to do on socket disconnect.
      // Terminal states (conflict/auth/initialFailure) and disconnected state are already handled
      // by the error handler or disconnect() method above.
      const machineState = this.getMachineState()
      logInfo(`Disconnect handler: machineState=${JSON.stringify(machineState)}`)

      if (machineState === 'disconnected') {
        // Manual disconnect - will transition to offline via stop()
        this.stores.console.addEvent('Socket closed (manual disconnect)', 'connection')
      } else if (this.isInTerminalState()) {
        // Terminal state (conflict, authFailed, initialFailure)
        // Already handled — the error handler or connect() rejection sent the event.
        // For initial failure, provide a helpful error message.
        const stateValue = machineState as { terminal: string }
        if (stateValue.terminal === 'initialFailure') {
          let reason = ''
          const rawReason = context?.reason
          if (rawReason instanceof Error) {
            reason = rawReason.message
          } else if (rawReason && typeof rawReason === 'object' && 'code' in rawReason) {
            const evt = rawReason as { code: number; reason?: string }
            reason = evt.reason
              ? `WebSocket closed (code: ${evt.code}, ${evt.reason})`
              : `WebSocket closed (code: ${evt.code})`
          } else if (rawReason) {
            reason = String(rawReason)
          }
          // When using the local proxy (tls/starttls), an immediate WebSocket close
          // with code 1006 typically means the OS firewall blocked the connection
          // to the local proxy listener (common on Windows first launch).
          const isProxyMode = this.connectionMethod === 'proxy'
          const isAbnormalClose = rawReason && typeof rawReason === 'object' && 'code' in rawReason
            && (rawReason as { code: number }).code === 1006
          // A relayed upstream <stream:error> (e.g. host-unknown) carried in the
          // bridge close reason is the real, actionable cause — surface it ahead
          // of the local-proxy/transport fallbacks.
          const streamErrorMessage = reason ? humanizeStreamError(reason) : null
          const transportErrorMessage = reason ? humanizeTransportError(reason) : null
          let errorMsg: string
          if (streamErrorMessage) {
            errorMsg = streamErrorMessage
          } else if (transportErrorMessage) {
            errorMsg = transportErrorMessage
          } else if (isProxyMode && isAbnormalClose) {
            errorMsg = 'Connection failed: Unable to reach local proxy. If a firewall prompt appeared, allow the connection and try again.'
          } else if (reason) {
            errorMsg = `Connection failed: ${reason}`
          } else {
            errorMsg = 'Connection failed. Check your server address and try again.'
          }
          this.stores.connection.setError(errorMsg, classifyConnectionError(reason))
          this.stores.console.addEvent('Initial connection failed (no auto-reconnect)', 'connection')
          console.warn(`[XMPP] Initial connection failed (clean: ${wasClean}, reason: ${redactWebSocketUrls(reason, endpoint) || 'unknown'}). Server: ${endpointForDiagnostics(this.session?.requestedServer.address ?? 'unknown')}`)
          // Clear credentials so login form shows fresh
          this.session = null
        }
        // For conflict/auth terminal states, credentials were already cleared by error handler
      } else if (this.isInReconnectingState()) {
        // Already reconnecting - this disconnect event is from cleaning up old client
        this.stores.console.addEvent('Socket closed (reconnect in progress)', 'connection')
      } else if (!this.credentials) {
        // No credentials - cannot reconnect
        this.stores.console.addEvent('Socket closed (no credentials to reconnect)', 'connection')
      } else if (machineState === 'connecting') {
        // Still in connecting state — the CONNECTION_ERROR was already sent by connect()
        // This is the socket close that follows the error, nothing more to do
        this.stores.console.addEvent('Socket closed (connection attempt ended)', 'connection')
      } else {
        // Unexpected disconnect while connected — send SOCKET_DIED to trigger reconnect
        this.stores.console.addEvent('Connection lost unexpectedly, will reconnect', 'connection')
        logInfo('Unexpected disconnect, initiating reconnect')
        this.sendMachineEvent({ type: 'SOCKET_DIED' }, 'disconnect:unexpected')

        // Capture SM state into cache BEFORE nulling the client reference.
        this.captureSmState()
        this.smPersistence.keepUnacknowledged(this.xmpp)
        this.smPersistence.markInterrupted()

        // Null the client reference synchronously to prevent race conditions:
        // - verifyConnection() may be awaiting and will see xmpp=null, returning false fast
        // - attemptReconnect() won't try to check status of dead client
        this.xmpp = null
        clearSmAckDebounce(this.smPatchState)
        // Don't call stop() on the old client — it's already cleaning itself up
        // via xmpp.js's own disconnect(). Calling stop() triggers a second disconnect()
        // on the same client, causing duplicate state transitions and event emissions.
      }
    })

    // Handle final offline state (only after stop() is called)
    // This is the terminal state - no reconnection will happen
    this.xmpp.on('offline', () => {
      logInfo('Client offline event fired')
      this.emit('offline')
      // 'offline' only fires after we call stop(), so this is for cleanup only
      // All reconnection logic is handled in the 'disconnect' handler above
    })
  }

  /**
   * Handle successful connection (both initial connect and reconnect).
   * Centralizes post-connect logic: status update, presence, roster, carbons, bookmarks.
   *
   * Ordering note:
   * - Emits `connection:status=online`, `connection:authenticated`, and `online/resumed` first.
   * - Then delegates to XMPPClient post-connect flow (`onConnectionSuccess`) which sends
   *   protocol traffic in its documented order.
   *
   * @param isResumption - True if this was an SM session resumption
   * @param logMessage - Message to log (different for connect vs reconnect)
   * @param previouslyJoinedRooms - Rooms to rejoin after new session (reconnect only)
   */
  private async handleConnectionSuccess(
    isResumption: boolean,
    logMessage: string,
    previouslyJoinedRooms?: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }>
  ): Promise<void> {
    // Guard: if xmpp was cleaned up during async connection negotiation, abort.
    // This can happen if handleDeadSocket() was called while we were connecting.
    if (!this.xmpp) {
      this.stores.console.addEvent('Connection success aborted - client was cleaned up', 'connection')
      return
    }

    const connectedClient = this.xmpp
    const tracker = this.authentications.get(connectedClient)
    // SASL2 inline binding can announce online before the credentials callback resolves.
    const pendingAuthentication = tracker?.pendingResult()
    const authentication = pendingAuthentication ? await pendingAuthentication : tracker?.result() ?? null
    if (this.xmpp !== connectedClient) return

    this.csi.sessionStarted(isResumption)

    // Machine state is already updated: CONNECTION_SUCCESS was sent before this call.
    // The subscription will sync status='online' and reset reconnect state.

    this.stores.console.addEvent(
      isResumption ? logMessage.replace('Connected', 'Session resumed') : logMessage,
      'connection'
    )

    // Log session summary to file log
    const sessionType = isResumption ? 'SM resumed' : 'fresh'
    logInfo(`Connected: ${sessionType}`)

    // Log the bound resource
    if (this.credentials?.jid) {
      const resource = getResource(this.credentials.jid)
      if (resource) {
        logInfo(`Bound resource: ${resource}`)
      }
    }

    // Emit SDK events for connection online and authenticated
    this.deps.emitSDK('connection:status', { status: 'online' })
    if (this.credentials?.jid) {
      this.deps.emitSDK('connection:authenticated', {
        jid: this.credentials.jid,
        authentication,
      })
    }

    // Before the archive catch-up that the events below start, so an archived
    // copy can clear a message that did arrive.
    this.reportUnconfirmedMessages()

    // Emit appropriate event
    this.emit(isResumption ? 'resumed' : 'online')

    // Compute how long we were disconnected (0 means first connect, not reconnect)
    const disconnectDurationMs = this.disconnectedAtTimestamp > 0
      ? Date.now() - this.disconnectedAtTimestamp
      : undefined
    this.disconnectedAtTimestamp = 0

    // Call registered post-connection handler (if set). It announces the session
    // phase before its first await, and a resumed phase opens the session's replay
    // window, so stanzas held since an inline resumption are released inside it.
    // Only a resumption of a client still current after these callbacks releases them.
    const connected = this.onConnectionSuccess?.(isResumption, previouslyJoinedRooms, disconnectDurationMs)
    if (isResumption && this.xmpp === connectedClient) this.releaseInlineResumeHold(connectedClient)
    else this.discardInlineResumeHold(connectedClient)
    await connected
  }

  /**
   * Attempt to reconnect with saved credentials.
   *
   * Called when the machine enters `reconnecting.attempting`.
   */
  private async attemptReconnect(): Promise<void> {
    logInfo('attemptReconnect: starting')

    const requestEpoch = this.disconnectOperationSeq

    // Single systemic reconnect funnel gate (spec change #5). Every reconnect
    // entry — backoff `after`, the display-active/wake kick, and dead-socket
    // recovery — reaches here via reconnecting.attempting. When the app says
    // auto-reconnect is not desired (e.g. post-logout), tear down any in-flight
    // client and land in `disconnected` (a clean spinner-exit state) instead of
    // opening a connection. No machine context flag — the regression-prone
    // XState machine is untouched by this gate.
    if (!this.shouldAutoReconnect()) {
      logInfo('attemptReconnect: shouldAutoReconnect() === false, aborting and disconnecting')
      this.stores.console.addEvent('Reconnect suppressed: auto-reconnect not desired', 'connection')
      this.cleanupClient()
      this.sendMachineEvent({ type: 'DISCONNECT' }, 'attemptReconnect:not-desired')
      return
    }

    this.stores.console.addEvent(
      `Reconnect attempt starting (state=${JSON.stringify(this.getMachineState())})`,
      'connection'
    )

    // Guard: only attempt from reconnecting.attempting with credentials.
    const machineState = this.getMachineState()
    const session = this.session
    if (!session || !this.isReconnectingSubstate(machineState, 'attempting')) {
      logInfo('attemptReconnect: guard failed (no credentials or not in reconnecting.attempting)')
      return
    }
    const minimumRevision = this.deps.getMinimumConnectionRevision?.(session.credentials.jid)
    const attempt = ++this.reconnectAttemptSeq
    // Same rule as connect(): a disconnect that arrives while this attempt is between awaits
    // ends it, and so does a newer attempt, so it never touches what its replacement owns.
    const superseded = (step: string): boolean => {
      if (this.disconnectOperationSeq === requestEpoch && attempt === this.reconnectAttemptSeq) return false
      logInfo(`attemptReconnect: superseded during ${step}`)
      return true
    }
    // Setup, transport fallback and failure also stop once a wake has moved the machine on: the
    // retry it scheduled owns the connection, even before it starts.
    const retired = (step: string): boolean => {
      if (superseded(step)) return true
      if (this.isReconnectingSubstate(this.getMachineState(), 'attempting')) return false
      logInfo(`attemptReconnect: retired during ${step}`)
      return true
    }

    // Preflight: if there is no viable authentication credential (no password
    // and no valid FAST token in client storage), opening a connection would only
    // fail during SASL negotiation. Fail immediately so the machine transitions
    // to terminal.authFailed and the UI shows the login screen without burning
    // a reconnect attempt on a WebSocket round-trip.
    const hasPassword = !!session.credentials.password
    const hasFastToken = this.fetchStoredFastToken(
      getBareJid(session.credentials.jid),
    ) !== null
    if (!hasPassword && !hasFastToken) {
      logInfo('attemptReconnect: no viable credentials (no password, no FAST token), transitioning to auth failure')
      this.stores.console.addEvent('Reconnect aborted: no credentials available', 'error')
      this.sendMachineEvent({ type: 'AUTH_ERROR' }, 'attemptReconnect:no-credentials-preflight')
      return
    }

    // Wait for network availability after wake-from-sleep.
    // The OS network stack may need several seconds to reinitialize after wake.
    // Without this gate, WebSocket connect fails immediately with ECONNERROR,
    // burning through backoff attempts while the network isn't ready.
    const networkReady = await this.waitForNetworkReady()
    if (retired('network wait')) return
    if (!networkReady) {
      logInfo('attemptReconnect: network not available, signaling error to retry later')
      this.stores.console.addEvent('Reconnect skipped: network not available', 'connection')
      this.sendMachineEvent(
        { type: 'CONNECTION_ERROR', error: 'Network not available' },
        'attemptReconnect:network-not-ready'
      )
      return
    }

    // After wake-from-sleep, navigator.onLine goes true before the network path
    // is fully functional (DNS cache cold, Wi-Fi re-association in progress, TLS
    // session tickets expired). WebSocket TCP handshake may succeed but SASL
    // exchanges hang on the half-ready path, causing repeated 15s timeouts.
    // A short settle delay lets the OS finish re-establishing connectivity.
    await this.awaitPostWakeSettle('attemptReconnect')
    if (retired('post-wake settle')) return

    // Track which client this attempt creates, so the outer catch block can
    // detect if a WAKE event replaced it with a newer attempt's client.
    let clientCreatedByThisAttempt: unknown = null
    let attemptedEndpoint = session.transport.server

    try {
      const minimum = this.deps.getMinimumConnectionLevel?.(session.credentials.jid) ?? 0
      const trustedCertificate = await this.proxyManager.refreshTrustedCertificate(session.credentials.jid)
      if (retired('trusted certificate read')) return
      await this.proxyManager.awaitMinimumSupport(minimum, session.credentials.jid, this.retiredAttempts.signal)
      if (retired('minimum support wait')) return
      if (minimum > 0 && (this.deps.getMinimumConnectionLevel?.(session.credentials.jid) ?? 0) !== minimum) {
        throw new Error('Minimum connection level changed while reconnect was waiting; connect again')
      }
      this.proxyManager.setMinimumLevel(minimum)
      // Capture rooms early so reconnect recovery can still rejoin them even if
      // we short-circuit because the transport is already back online.
      // Use live store first, but fall back to SM-persisted room list if the store
      // was cleared by markAllRoomsNotJoined() during a failed reconnect cycle.
      const liveJoinedRooms = this.stores.room.joinedRooms() ?? []
      let previouslyJoinedRooms: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }> = liveJoinedRooms
      if (liveJoinedRooms.length <= 1) {
        try {
          const persisted = await this.smPersistence.load(session.credentials.jid)
          if (persisted.joinedRooms.length > liveJoinedRooms.length) {
            this.stores.console.addEvent(
              `Using SM-persisted room list (${persisted.joinedRooms.length} rooms) — live store only has ${liveJoinedRooms.length}`,
              'sm'
            )
            previouslyJoinedRooms = persisted.joinedRooms
          }
        } catch { /* storage errors are non-fatal */ }
      }
      if (retired('room list load')) return

      // Defensive check: verify xmpp.js client is not already online.
      // This shouldn't happen in normal flow, but guards against edge cases.
      if (this.xmpp && this.xmpp.status === 'online') {
        this.stores.console.addEvent('Connection still online - cancelling reconnect attempt', 'connection')
        this.signalConnectionSuccess(false, 'attemptReconnect:already-online')
        await this.handleConnectionSuccess(false, 'Reconnected', previouslyJoinedRooms)
        return
      }

      // Emit SDK event for connecting status (machine is in reconnecting.attempting)
      this.deps.emitSDK('connection:status', { status: 'connecting' })

      // Check whether the state machine considers SM resume viable.
      // The machine tracks sleep duration via connected.sleeping → SOCKET_DIED/WAKE
      // and sets smResumeViable accordingly. This is the single source of truth.
      const { smResumeViable } = this.connectionActor.getSnapshot().context
      const smState = smResumeViable ? this.getStreamManagementState() : null
      if (!smResumeViable) {
        logInfo('SM resume not viable (long sleep or expired), starting fresh session')
        this.smPersistence.abandonResumption()
        this.stores.console.addEvent('SM resume skipped (long sleep detected by state machine)', 'sm')
      } else if (smState) {
        this.stores.console.addEvent(
          `Saved SM state for resumption (id: ${smState.id.slice(0, 8)}..., h_in: ${smState.inbound}, h_out: ${smState.outbound})`,
          'sm'
        )
      } else {
        this.stores.console.addEvent('No SM state available, will start new session', 'sm')
      }

      // A retained No minimum listener owns independent upstream sockets.
      // Strict attempts retire it below so they cannot inherit an older policy.
      this.cleanupClient()
      logInfo('attemptReconnect: old client cleaned up')

      const connectWithTransport = async (transport: ResolvedTransport): Promise<void> => {
        this.deadSocketRecoveryInProgress = false
        attemptedEndpoint = transport.server
        this.installXmppClient(session.credentials, transport, minimumRevision)
        clientCreatedByThisAttempt = this.xmpp
        const attemptedSmState = this.hydrateStreamManagement(smState ?? undefined)
        this.setupHandlers(transport.server)
        logInfo(`attemptReconnect: new client created, calling start() (${webSocketEndpointForDiagnostics(transport.server)})`)

        await this.runTimedConnectionAttempt(
          'Reconnect attempt',
          transport.server,
          async (isResumption) => {
            // Signal machine: reconnect succeeded → connected.healthy
            this.signalConnectionSuccess(isResumption, 'attemptReconnect:success')
            await this.handleConnectionSuccess(
              isResumption,
              'Reconnected',
              previouslyJoinedRooms
            )
          },
          attemptedSmState
        )
      }

      let transport = session.transport
      if (minimum > 0 || (trustedCertificate && transport.connectionMethod !== 'proxy') || (this.connectionMethod === 'proxy' && !this.proxyManager.hasCurrentPolicy())) {
        const domain = getDomain(session.credentials.jid)
        const target = minimum > 0 ? session.requestedServer.address : this.nativeFallbackTarget(domain)
        const fresh = await this.proxyManager.ensureProxy(target, domain)
        if (retired('minimum connection setup')) return
        transport = fresh
        session.transport = transport
        this.setConnectionMethod(transport.connectionMethod)
      }
      // No minimum retains its selected endpoint to avoid repeated discovery.
      // Numbered attempts use the fresh policy-bound listener obtained above.
      const reconnectUsesCachedProxy = transport.connectionMethod === 'proxy'
      if (reconnectUsesCachedProxy) {
        this.stores.console.addEvent(
          `Reconnect: reusing cached proxy endpoint (${webSocketEndpointForDiagnostics(transport.server)})`,
          'connection'
        )
      }

      try {
        await connectWithTransport(transport)
      } catch (reconnectError) {
        if (reconnectError instanceof ScramServerVerificationError) throw reconnectError
        const errorMsg = redactWebSocketUrls(reconnectError instanceof Error ? reconnectError.message : String(reconnectError), transport.server)

        // No minimum retains two transport-recovery paths; strict retries cannot fall back:
        //
        //  (1) `shouldRefreshProxy` — we were already on the Rust proxy and the
        //      cached endpoint died (e.g., proxy watchdog closed the socket).
        //      Restart the proxy against the same target and retry once.
        //
        //  (2) `shouldFallBackToProxy` — we were on a direct WebSocket endpoint
        //      and it failed. Switch to the Rust proxy for the retry and for
        //      the rest of the session. On Tauri the webview's WebSocket can
        //      lose its context after background/sleep; the proxy owns its own
        //      OS-level TCP connection and is far more resilient, so a single
        //      direct-WS failure should flip us onto the proxy permanently
        //      rather than retrying the same doomed URL forever.
        const shouldRefreshProxy = minimum === 0 && reconnectUsesCachedProxy && !this.isInTerminalState()
        const shouldFallBackToProxy =
          minimum === 0 && !trustedCertificate && !reconnectUsesCachedProxy &&
          this.proxyManager.hasProxy &&
          !this.isInTerminalState()

        if (!shouldRefreshProxy && !shouldFallBackToProxy) {
          throw reconnectError
        }

        const reconnectDomain = getDomain(session.credentials.jid)
        const proxyServer = this.nativeFallbackTarget(reconnectDomain)

        if (shouldRefreshProxy) {
          this.stores.console.addEvent(
            `Reconnect: cached proxy endpoint failed (${errorMsg}), refreshing endpoint`,
            'connection'
          )
        } else {
          this.stores.console.addEvent(
            `Reconnect: direct WebSocket failed (${errorMsg}), falling back to proxy (${endpointForDiagnostics(proxyServer)})`,
            'connection'
          )
          logInfo(`attemptReconnect: direct WebSocket failed, falling back to proxy for ${endpointForDiagnostics(proxyServer)}`)
        }

        if (retired('transport failure')) return
        this.cleanupClient()
        const proxyStart = Date.now()
        const refreshed = shouldRefreshProxy
          ? await this.proxyManager.restartProxy(proxyServer, reconnectDomain)
          : await this.proxyManager.ensureProxy(proxyServer, reconnectDomain)
        if (retired('proxy setup')) return
        const proxyMs = Date.now() - proxyStart
        transport = refreshed
        session.transport = transport
        this.setConnectionMethod(transport.connectionMethod)
        this.stores.console.addEvent(
          shouldRefreshProxy
            ? `Reconnect: proxy refreshed in ${proxyMs}ms -> ${webSocketEndpointForDiagnostics(refreshed.server)}`
            : `Reconnect: proxy started in ${proxyMs}ms -> ${webSocketEndpointForDiagnostics(refreshed.server)}`,
          'connection'
        )
        logInfo(
          shouldRefreshProxy
            ? `attemptReconnect: proxy refreshed (${webSocketEndpointForDiagnostics(refreshed.server)}) in ${proxyMs}ms`
            : `attemptReconnect: fell back to proxy (${webSocketEndpointForDiagnostics(refreshed.server)}) in ${proxyMs}ms`
        )

        // The first connect attempt may have failed because its timer slept
        // through, which sets lastWakeTimestamp. Re-apply the settle window
        // before the proxy retry so SASL doesn't run on a half-ready network.
        await this.awaitPostWakeSettle('attemptReconnect:proxy-fallback')
        if (retired('proxy fallback settle')) return

        await connectWithTransport(transport)
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown error'
      // Terminal states are not a scheduled retry: a stream error that ended the session still
      // leaves this client to destroy.
      if (superseded('attempt failure') || (this.isInReconnectingState() && retired('attempt failure'))) return
      // Guard: if a WAKE event already replaced this attempt's client with a
      // newer one, don't destroy the new client or send CONNECTION_ERROR — the
      // new attempt is already in progress.
      if (this.xmpp != null && this.xmpp !== clientCreatedByThisAttempt) {
        logInfo(`Stale attemptReconnect catch (client replaced): ${redactWebSocketUrls(errorMsg, attemptedEndpoint)}`)
        return
      }

      // Ensure the failed attempt's client is destroyed to prevent stale events
      // (e.g., delayed 'online' from resource binding) from interfering with
      // subsequent reconnect attempts.
      this.cleanupClient()

      const diagnostic = redactWebSocketUrls(errorMsg, attemptedEndpoint)
      logError('Reconnect failed:', diagnostic)
      this.stores.console.addEvent(`Reconnect attempt failed: ${diagnostic}`, 'error')
      logErr(`Reconnect failed: ${diagnostic}`)
      // "No credentials available" means there is nothing to retry with (FAST
      // token gone, no password fallback). Treat as auth failure so the machine
      // transitions to terminal.authFailed and the UI shows the login screen
      // instead of looping forever with no chance of success.
      const isNoCredentials = err instanceof Error && err.message.startsWith('No credentials available')
      if (isNoCredentials) {
        this.sendMachineEvent({ type: 'AUTH_ERROR' }, 'attemptReconnect:no-credentials')
      } else if (err instanceof ScramServerVerificationError) {
        // Ends the retry loop with the proof message, which does not read as a wrong password.
        this.sendMachineEvent({ type: 'AUTH_ERROR', error: errorMsg, errorKind: 'unknown' }, 'attemptReconnect:server-unproven')
      } else if (err instanceof Error && (err as { settled?: unknown }).settled === true) {
        // Terminal, as a refused first sign-in is: the sign-in screen names it and waits for the
        // person, where a plain disconnect would let it sign in with remembered credentials.
        this.session = null
        this.sendMachineEvent({ type: 'CONNECTION_ERROR', error: errorMsg, errorKind: 'connection-policy', permanent: true }, 'attemptReconnect:policy-refused')
      } else {
        // Signal machine: reconnect failed → back to waiting (attempt/delay are
        // saturated by the state machine once the backoff ceiling is reached).
        // A changed trusted certificate answers the same on every retry, and only the person can
        // review or forget it, so automatic reconnection ends.
        const certificateChanged = extractTransportErrorClass(errorMsg) === 'certificate-changed'
        this.sendMachineEvent({ type: 'CONNECTION_ERROR', error: errorMsg, errorKind: classifyConnectionError(err), ...(certificateChanged ? { permanent: true } : {}) }, 'attemptReconnect:error')
      }
    }
  }

  /**
   * Clean up the current XMPP client connection.
   * Used before reconnecting or when detecting a dead socket.
   *
   * IMPORTANT: Nulls this.xmpp FIRST to prevent race conditions where
   * the old client fires events during cleanup. This matches the pattern
   * used in disconnect().
   *
   * Uses forceful cleanup instead of graceful stop():
   * - Strips all event listeners to prevent stale events
   * - Force-closes the socket without waiting for XMPP stream close
   * - This avoids hangs when xmpp.js stop() blocks on a dead socket
   */
  private cleanupClient(): void {
    this.connectionSecurity.clear()
    const clientToClean = this.xmpp
    if (!clientToClean) {
      logInfo('cleanupClient: no client to clean')
      return
    }

    logInfo('cleanupClient: stopping old client')

    this.discardInlineResumeHold(clientToClean)

    this.smPersistence.keepUnacknowledged(clientToClean)

    // Null the reference FIRST to prevent race conditions
    this.xmpp = null
    this.deadSocketRecoveryInProgress = false

    // Clear any pending SM ack debounce timer
    clearSmAckDebounce(this.smPatchState)

    // Forcefully destroy the old client
    forceDestroyClient(clientToClean)

    logInfo('cleanupClient: old client cleaned up (forceful)')
  }

}
