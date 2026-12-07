/**
 * XState connection state machine.
 *
 * Manages XMPP connection lifecycle with explicit, auditable state transitions.
 * Replaces the error-prone boolean flags (isReconnecting, hasEverConnected,
 * isManualDisconnect, disconnectReason) with a proper state machine that makes
 * impossible states unrepresentable.
 *
 * ## State Diagram
 *
 * ```
 * ┌──────┐
 * │ idle │◄──────────────────────────────────────────────────┐
 * └──┬───┘                                                   │
 *    │ CONNECT                                          CONNECT (reset)
 *    ▼                                                       │
 * ┌────────────┐  CONNECTION_ERROR  ┌────────────────────────┴──────┐
 * │ connecting  │──────────────────►│           terminal             │
 * └──────┬─────┘                    │  ┌──────────────────┐         │
 *        │                          │  │  initialFailure  │         │
 *        │ CONNECTION_SUCCESS       │  ├──────────────────┤         │
 *        ▼                          │  │    conflict      │         │
 * ┌──────────────────────────────┐  │  ├──────────────────┤         │
 * │          connected            │──►│  │   authFailed     │         │
 * │ ┌─────────┐ ┌──────────┐    │CONFLICT └──────────────────┘       │
 * │ │ healthy │ │verifying │    │AUTH_ERR                             │
 * │ └────┬────┘ └────┬─────┘    │     └───────────────────────────────┘
 * │   SLEEP│          │          │
 * │      ▼           │          │
 * │ ┌──────────┐     │          │
 * │ │ sleeping │     │          │
 * │ └────┬─────┘     │          │
 * │      │           │          │
 * │  SOCKET_DIED  VERIFY_FAILED │
 * │  WAKE(long)      │          │
 * └──────┬───────────┘──────────┘
 *        ▼
 * ┌──────────────────────────────────────────────┐
 * │                  reconnecting                   │
 * │  ┌──────────┐  timer expiry  ┌──────────┐      │
 * │  │ waiting   │───────────────►│attempting│      │
 * │  └────┬─────┘◄───────────────└──────────┘      │
 * │   ▲   │ DISPLAY_INACTIVE   CONNECTION_ERROR     │
 * │   │   ▼                                          │
 * │   │ ┌──────────┐  DISPLAY_ACTIVE / TRIGGER_RECONNECT
 * │   └─│  paused   │──────────────────► attempting  │
 * │ DISPLAY_ACTIVE └──────────┘                     │
 * └──────┬─────────────────────────────────────────┘
 *        │ DISCONNECT / CANCEL_RECONNECT
 *        ▼
 * ┌──────────────┐
 * │ disconnected  │──── CONNECT ────► idle
 * └──────────────┘
 * ```
 *
 * ## Key Invariants
 *
 * 1. Reconnection only happens from `connected` or `reconnecting` states
 * 2. Terminal states block all auto-recovery — only user-initiated CONNECT escapes
 * 3. `connecting` state only transitions to `connected` or `terminal.initialFailure`
 * 4. Exponential backoff context is always consistent with the current state
 * 5. CONFLICT and AUTH_ERROR are terminal from any connected/reconnecting state
 * 6. Reconnect retries are unbounded for non-fatal errors, but delay growth is capped
 *    (`nextRetryDelayMs` stops increasing after `MAX_RECONNECT_DELAY`)
 *
 * @module Core/ConnectionMachine
 */
import { classifyConnectionError, type ConnectionErrorKind } from './modules/transportErrors'
import { setup, assign, type ActorRefFrom } from 'xstate'
import type { ConnectionStatus } from './types'

// ============================================================================
// Constants
// ============================================================================

/** Initial delay before first reconnect attempt (ms) */
export const INITIAL_RECONNECT_DELAY = 1000

/** Maximum delay between reconnect attempts (ms) */
export const MAX_RECONNECT_DELAY = 120_000

/** Multiplier for exponential backoff */
export const RECONNECT_MULTIPLIER = 2

/** Maximum reconnect attempt value used to cap backoff growth (retries continue). */
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 10

/** Stream Management session timeout — server-side, typically 10 minutes (ms) */
export const SM_SESSION_TIMEOUT_MS = 10 * 60 * 1000

// ============================================================================
// Types
// ============================================================================

/**
 * Events that can be sent to the connection machine.
 */
export type ConnectionMachineEvent =
  | { type: 'CONNECT' }
  | { type: 'DISCONNECT' }
  | { type: 'CONNECTION_SUCCESS' }
  /** `permanent`: another attempt would meet the same answer, so reconnection ends. */
  | { type: 'CONNECTION_ERROR'; error: string; errorKind?: ConnectionErrorKind; permanent?: boolean }
  | { type: 'SOCKET_DIED' }
  | { type: 'SLEEP' }
  | { type: 'WAKE'; sleepDurationMs?: number }
  | { type: 'VISIBLE' }
  | { type: 'VERIFY_SUCCESS' }
  | { type: 'VERIFY_FAILED' }
  | { type: 'CONFLICT' }
  /** `error` replaces the generic message, for a refusal that is not a wrong password. */
  | { type: 'AUTH_ERROR'; error?: string; errorKind?: ConnectionErrorKind }
  | { type: 'CANCEL_RECONNECT' }
  | { type: 'TRIGGER_RECONNECT' }
  | { type: 'SET_RETRY_INITIAL'; retry: boolean }
  | { type: 'DISPLAY_ACTIVE'; sleptMs?: number }
  | { type: 'DISPLAY_INACTIVE' }
  | { type: 'SM_ENABLED'; maxMs: number }

/**
 * Context (extended state) for the connection machine.
 */
export interface ConnectionMachineContext {
  /** Current reconnect attempt number (1-based during reconnection, 0 when not reconnecting) */
  reconnectAttempt: number
  /** Maximum reconnect attempt value used for backoff growth saturation */
  maxReconnectAttempts: number
  /** Delay before next reconnect attempt (ms), computed via exponential backoff */
  nextRetryDelayMs: number
  /** Absolute timestamp (ms since epoch) when the next reconnect attempt fires, null when not waiting */
  reconnectTargetTime: number | null
  /** Last error message, null when no error */
  lastError: string | null
  lastErrorKind: ConnectionErrorKind | null
  /** Whether SM session resumption is viable for the next reconnect attempt.
   *  Set to false when a long sleep (> SM timeout) is detected, so attemptReconnect
   *  starts a fresh session instead of attempting a doomed SM resume. */
  smResumeViable: boolean
  /** When the system entered sleep (ms since epoch), null when awake.
   *  Used to compute sleep duration when SOCKET_DIED arrives before WAKE. */
  sleepStartTime: number | null
  /** When true, CONNECTION_ERROR in the `connecting` state routes into the
   *  reconnecting/backoff loop instead of terminal.initialFailure. Set via
   *  SET_RETRY_INITIAL before CONNECT by callers that already have a
   *  known-good session (e.g., page-reload auto-reconnect). Reset on
   *  DISCONNECT and on entry to connected/terminal states. */
  retryInitialFailure: boolean
  /** When true, the primary display is off (asleep). Reconnect backoff is held
   *  in reconnecting.paused — no timer is armed — until DISPLAY_ACTIVE arrives. */
  displayAsleep: boolean
  /** SM resume window in ms. Defaults to SM_SESSION_TIMEOUT_MS; overridden by the
   *  server's <enabled max> value (XEP-0198 §3) via the SM_ENABLED event. */
  smResumeWindowMs: number
}

/**
 * The possible state values of the connection machine.
 * Using discriminated union for type-safe state checks.
 */
export type ConnectionStateValue =
  | 'idle'
  | 'connecting'
  | { connected: 'healthy' }
  | { connected: 'sleeping' }
  | { connected: 'verifying' }
  | { reconnecting: 'waiting' }
  | { reconnecting: 'attempting' }
  | { reconnecting: 'paused' }
  | { terminal: 'conflict' }
  | { terminal: 'authFailed' }
  | { terminal: 'maxRetries' }
  | { terminal: 'initialFailure' }
  | 'disconnected'

// ============================================================================
// Helpers (pure functions)
// ============================================================================

/**
 * Compute exponential backoff delay for a given attempt number.
 *
 * @param attempt - 1-based attempt number
 * @returns Delay in milliseconds, capped at MAX_RECONNECT_DELAY
 */
function computeBackoffDelay(attempt: number): number {
  return Math.min(
    INITIAL_RECONNECT_DELAY * Math.pow(RECONNECT_MULTIPLIER, attempt - 1),
    MAX_RECONNECT_DELAY
  )
}

// ============================================================================
// Machine Definition
// ============================================================================

/**
 * Create the connection state machine definition.
 *
 * The machine manages connection lifecycle with explicit, auditable transitions.
 * It doesn't perform I/O directly — instead, the Connection module subscribes
 * to state changes and performs side effects (XMPP operations, timer management).
 */
export const connectionMachine = setup({
  types: {
    context: {} as ConnectionMachineContext,
    events: {} as ConnectionMachineEvent,
  },
  actions: {
    // Reset all reconnection-related context to defaults
    resetReconnectState: assign({
      reconnectAttempt: 0,
      nextRetryDelayMs: 0,
      reconnectTargetTime: null,
      lastError: null,
      lastErrorKind: null,
      smResumeViable: true,
      sleepStartTime: null,
      retryInitialFailure: false,
      displayAsleep: false,
    }),

    // Set the retryInitialFailure flag from a SET_RETRY_INITIAL event
    setRetryInitialFailure: assign(({ event }) => {
      if (event.type === 'SET_RETRY_INITIAL') {
        return { retryInitialFailure: event.retry }
      }
      return {}
    }),

    // Increment attempt counter and compute next backoff delay.
    // Counter keeps incrementing so logs/UI show progress even after the
    // backoff ceiling is reached (delay is independently capped by
    // computeBackoffDelay via MAX_RECONNECT_DELAY).
    // Sets reconnectTargetTime as an absolute timestamp for UI countdown.
    incrementAttempt: assign(({ context }) => {
      const attempt = context.reconnectAttempt + 1
      const delay = computeBackoffDelay(attempt)
      return {
        reconnectAttempt: attempt,
        nextRetryDelayMs: delay,
        reconnectTargetTime: Date.now() + delay,
      }
    }),

    // Store error message from event
    setError: assign(({ event }) => {
      if (event.type === 'CONNECTION_ERROR') {
        return { lastError: event.error, lastErrorKind: event.errorKind ?? classifyConnectionError(event.error) }
      }
      return {}
    }),

    // Set a static error message (for terminal states)
    setConflictError: assign({
      lastError: 'Session replaced by another client',
      lastErrorKind: 'unknown',
    }),

    setAuthError: assign(({ event }) => ({
      lastError: event.type === 'AUTH_ERROR' && event.error ? event.error : 'Authentication failed',
      lastErrorKind: event.type === 'AUTH_ERROR' ? event.errorKind ?? (event.error ? classifyConnectionError(event.error) : 'auth') : 'auth',
    })),

    // Clear target time (entering attempting state)
    clearTargetTime: assign({
      reconnectTargetTime: null,
    }),

    // Reset attempt counter on wake — fresh backoff after system wake.
    // Unlike resetReconnectState, preserves lastError for UI display.
    resetAttemptCounter: assign({
      reconnectAttempt: 0,
      nextRetryDelayMs: 0,
    }),

    // Clear error
    clearError: assign({
      lastError: null,
      lastErrorKind: null,
    }),

    // Record when the system goes to sleep (entering connected.sleeping)
    recordSleepStart: assign({
      sleepStartTime: () => Date.now(),
    }),

    // Clear sleep tracking (wake or successful reconnect)
    clearSleepStart: assign({
      sleepStartTime: null,
    }),

    // Mark SM resume as viable (normal socket death, short sleep)
    markSmResumeViable: assign({
      smResumeViable: true,
    }),

    // Mark SM resume as not viable (long sleep exceeded SM timeout)
    markSmResumeNotViable: assign({
      smResumeViable: false,
    }),

    // Capture the server-advertised SM resume window (XEP-0198 <enabled max>).
    setSmResumeWindow: assign(({ event }) => {
      if (event.type === 'SM_ENABLED') {
        return { smResumeWindowMs: event.maxMs }
      }
      return {}
    }),

    // Mark the primary display as off (entering reconnecting.paused)
    setDisplayAsleep: assign({
      displayAsleep: true,
    }),

    // Clear the display-off flag (resuming from reconnecting.paused)
    clearDisplayAsleep: assign({
      displayAsleep: false,
    }),
  },
  guards: {
    // Did the sleep duration exceed the SM resume window (server max if known)?
    sleepExceedsSMTimeout: ({ context, event }) => {
      if (event.type === 'WAKE') {
        return (event.sleepDurationMs ?? 0) > context.smResumeWindowMs
      }
      return false
    },

    // Did a display-off wake elapse past the SM resume window (server max if
    // known)? When the display comes back after a long off-period the server
    // has already discarded the SM session, so the next attempt must fresh-bind
    // rather than send a doomed <resume/>.
    displayWakeExceedsSMTimeout: ({ context, event }) =>
      event.type === 'DISPLAY_ACTIVE' && (event.sleptMs ?? 0) > context.smResumeWindowMs,

    // Did the sleep duration (computed from context) exceed the SM resume window?
    // Used when SOCKET_DIED arrives in sleeping state before WAKE.
    sleepExceedsSMTimeoutFromContext: ({ context }) => {
      if (context.sleepStartTime == null) return false
      return (Date.now() - context.sleepStartTime) > context.smResumeWindowMs
    },

    // Should CONNECTION_ERROR in the `connecting` state route into the
    // reconnecting loop instead of terminal.initialFailure?
    shouldRetryInitialFailure: ({ context }) => context.retryInitialFailure,
  },
  delays: {
    reconnectDelay: ({ context }) => context.nextRetryDelayMs,
    /** Safety timeout for connected.verifying — if verifyConnection() never
     *  sends VERIFY_SUCCESS or VERIFY_FAILED (e.g., uncaught exception), the
     *  machine auto-transitions to reconnecting instead of getting stuck. */
    verifyTimeout: 15_000,
  },
}).createMachine({
  id: 'connection',
  context: {
    reconnectAttempt: 0,
    maxReconnectAttempts: DEFAULT_MAX_RECONNECT_ATTEMPTS,
    nextRetryDelayMs: 0,
    reconnectTargetTime: null,
    lastError: null,
    lastErrorKind: null,
    smResumeViable: true,
    sleepStartTime: null,
    retryInitialFailure: false,
    displayAsleep: false,
    smResumeWindowMs: SM_SESSION_TIMEOUT_MS,
  },
  initial: 'idle',
  // Top-level event handlers apply to all states.
  // SET_RETRY_INITIAL is typically sent right before CONNECT and is harmless
  // in any other state — it just updates context.
  on: {
    SET_RETRY_INITIAL: {
      actions: 'setRetryInitialFailure',
    },
    SM_ENABLED: {
      actions: 'setSmResumeWindow',
    },
  },
  states: {
    /**
     * Fresh client — no connection has been attempted.
     * Entry point for the machine and reset target after terminal states.
     */
    idle: {
      on: {
        CONNECT: {
          target: 'connecting',
          actions: 'clearError',
        },
      },
    },

    /**
     * Initial connection attempt in progress.
     * Only transitions to connected.healthy on success or terminal.initialFailure on error.
     * This state does NOT auto-retry — if the first connection fails, the user sees the error.
     */
    connecting: {
      on: {
        CONNECTION_SUCCESS: {
          target: 'connected',
          actions: 'resetReconnectState',
        },
        CONNECTION_ERROR: [
          {
            // Transient transport failure during initial connect with a
            // known-good session (e.g., page-reload auto-reconnect right
            // after wake from sleep). Route into the reconnecting/backoff
            // loop instead of dying in terminal.initialFailure.
            guard: 'shouldRetryInitialFailure',
            target: '#connection.reconnecting.waiting',
            actions: ['setError', 'incrementAttempt'],
          },
          {
            // Default: first-time login / unknown-session — surface the
            // error to the user immediately.
            target: 'terminal.initialFailure',
            actions: 'setError',
          },
        ],
        // CONFLICT / AUTH_ERROR are permanent failures and MUST be terminal
        // even during the initial `connecting` state. Otherwise the
        // retryInitialFailure path would loop forever on a conflict/auth
        // error (the stream-error handler fires these events while the
        // machine is still in `connecting`, and the subsequent
        // CONNECTION_ERROR from start()'s rejection would re-enter the
        // reconnect loop).
        CONFLICT: {
          target: 'terminal.conflict',
          actions: ['resetReconnectState', 'setConflictError'],
        },
        AUTH_ERROR: {
          target: 'terminal.authFailed',
          actions: ['resetReconnectState', 'setAuthError'],
        },
        // User can disconnect during initial connection
        DISCONNECT: {
          target: 'disconnected',
          actions: 'resetReconnectState',
        },
      },
    },

    /**
     * Successfully connected to the XMPP server.
     */
    connected: {
      initial: 'healthy',
      on: {
        // These can happen from any connected substate
        DISCONNECT: {
          target: 'disconnected',
          actions: 'resetReconnectState',
        },
        CONFLICT: {
          target: 'terminal.conflict',
          actions: 'setConflictError',
        },
        AUTH_ERROR: {
          target: 'terminal.authFailed',
          actions: 'setAuthError',
        },
      },
      states: {
        /**
         * Normal connected operation.
         * Can transition to sleeping (pre-sleep), verifying (wake check),
         * or reconnecting (socket death).
         */
        healthy: {
          on: {
            SOCKET_DIED: {
              target: '#connection.reconnecting',
              actions: ['incrementAttempt', 'markSmResumeViable'],
            },
            SLEEP: {
              target: 'sleeping',
              actions: 'recordSleepStart',
            },
            WAKE: [
              {
                // Long sleep exceeds SM timeout — skip verification, reconnect immediately
                guard: 'sleepExceedsSMTimeout',
                target: '#connection.reconnecting',
                actions: ['incrementAttempt', 'markSmResumeNotViable'],
              },
              {
                // Short sleep — verify connection health first
                target: 'verifying',
              },
            ],
          },
        },

        /**
         * System is asleep (system-will-sleep received).
         * Tracks sleepStartTime so SOCKET_DIED can compute sleep duration
         * and decide whether SM resume is viable — regardless of whether
         * the WAKE event arrives before or after the stream error.
         */
        sleeping: {
          on: {
            SOCKET_DIED: [
              {
                // Long sleep — SM session has expired on the server
                guard: 'sleepExceedsSMTimeoutFromContext',
                target: '#connection.reconnecting',
                actions: ['incrementAttempt', 'markSmResumeNotViable', 'clearSleepStart'],
              },
              {
                // Short sleep — SM resume should work
                target: '#connection.reconnecting',
                actions: ['incrementAttempt', 'markSmResumeViable', 'clearSleepStart'],
              },
            ],
            WAKE: [
              {
                // Long sleep exceeds SM timeout
                guard: 'sleepExceedsSMTimeout',
                target: '#connection.reconnecting',
                actions: ['incrementAttempt', 'markSmResumeNotViable', 'clearSleepStart'],
              },
              {
                // Short sleep — verify connection health
                target: 'verifying',
                actions: 'clearSleepStart',
              },
            ],
          },
        },

        /**
         * Checking connection health after wake from sleep.
         * The Connection module sends a ping/SM ack and reports the result.
         *
         * Has a machine-level safety timeout: if verifyConnection() never sends
         * VERIFY_SUCCESS or VERIFY_FAILED (e.g., uncaught exception), the machine
         * auto-transitions to reconnecting instead of getting permanently stuck.
         */
        verifying: {
          after: {
            verifyTimeout: {
              target: '#connection.reconnecting',
              actions: 'incrementAttempt',
            },
          },
          on: {
            VERIFY_SUCCESS: {
              target: 'healthy',
            },
            VERIFY_FAILED: {
              target: '#connection.reconnecting',
              actions: 'incrementAttempt',
            },
            // Socket can die while we're verifying
            SOCKET_DIED: {
              target: '#connection.reconnecting',
              actions: 'incrementAttempt',
            },
            // System can re-sleep while we're verifying (user closes lid again)
            SLEEP: {
              target: 'sleeping',
              actions: 'recordSleepStart',
            },
          },
        },
      },
    },

    /**
     * Lost connection, attempting to recover with exponential backoff.
     *
     * ## Display-gate boundary (intentional)
     *
     * The display gate engages only when a `DISPLAY_INACTIVE` keepalive tick
     * lands in `waiting` (`waiting → paused`). The `connected.*` states
     * deliberately do NOT track display state — `DISPLAY_INACTIVE` is ignored
     * there. Consequence: a reconnect that *begins* while the display is already
     * off runs the backoff ladder for at most one keepalive interval (~30s)
     * before the next `DISPLAY_INACTIVE` tick parks it in `paused`. That is a
     * bounded, self-healing leak, intentionally accepted to avoid threading
     * display state through every connected substate. An in-flight `attempting`
     * is never interrupted by the gate — it completes its attempt and
     * re-evaluates in `waiting`, where the next tick can pause it.
     */
    reconnecting: {
      initial: 'waiting',
      on: {
        // These can happen from any reconnecting substate
        DISCONNECT: {
          target: 'disconnected',
          actions: 'resetReconnectState',
        },
        CANCEL_RECONNECT: {
          target: 'disconnected',
          actions: 'resetReconnectState',
        },
        CONFLICT: {
          target: 'terminal.conflict',
          actions: ['resetReconnectState', 'setConflictError'],
        },
        AUTH_ERROR: {
          target: 'terminal.authFailed',
          actions: ['resetReconnectState', 'setAuthError'],
        },
      },
      states: {
        /**
         * Waiting for backoff timer to expire before next attempt.
         * The UI reads reconnectTargetTime from context to display a local countdown.
         * Timer expiry or user trigger starts attempt.
         */
        waiting: {
          after: {
            reconnectDelay: {
              target: 'attempting',
              actions: 'clearTargetTime',
            },
          },
          on: {
            // Stale attempt may succeed while machine already moved to waiting
            // (e.g., WAKE cancelled in-flight attempt but auth completed first).
            CONNECTION_SUCCESS: {
              target: '#connection.connected',
              actions: 'resetReconnectState',
            },
            TRIGGER_RECONNECT: {
              target: 'attempting',
              actions: 'clearTargetTime',
            },
            // Wake while waiting — skip remaining wait and try immediately,
            // but preserve the attempt counter so backoff keeps growing on failure.
            // Check SM timeout so a long sleep during reconnection correctly
            // marks SM resume as not viable for the next attempt.
            WAKE: [
              {
                guard: 'sleepExceedsSMTimeout',
                target: 'attempting',
                actions: ['clearTargetTime', 'markSmResumeNotViable'],
              },
              {
                target: 'attempting',
                actions: ['clearTargetTime'],
              },
            ],
            VISIBLE: {
              target: 'attempting',
              actions: 'clearTargetTime',
            },
            // Primary display went off — hold the backoff ladder with no timer.
            // Preserve reconnectAttempt/nextRetryDelayMs (PAUSE, never RESET).
            DISPLAY_INACTIVE: {
              target: 'paused',
              actions: 'setDisplayAsleep',
            },
            // Display active while waiting acts as an immediate kick (like VISIBLE).
            // A long display-off (sleptMs > SM window) also marks SM resume not
            // viable so the kicked attempt fresh-binds instead of sending a
            // doomed <resume/> the server has already discarded.
            DISPLAY_ACTIVE: [
              {
                guard: 'displayWakeExceedsSMTimeout',
                target: 'attempting',
                actions: ['clearDisplayAsleep', 'clearTargetTime', 'markSmResumeNotViable'],
              },
              {
                target: 'attempting',
                actions: ['clearDisplayAsleep', 'clearTargetTime'],
              },
            ],
          },
        },

        /**
         * Actively attempting to reconnect.
         * The Connection module performs the actual XMPP reconnection.
         */
        attempting: {
          on: {
            CONNECTION_SUCCESS: {
              target: '#connection.connected',
              actions: 'resetReconnectState',
            },
            CONNECTION_ERROR: [
              {
                guard: ({ event }) => !!event.permanent,
                target: '#connection.terminal.initialFailure',
                actions: ['resetReconnectState', 'setError'],
              },
              {
                target: 'waiting',
                actions: ['setError', 'incrementAttempt'],
              },
            ],
            // Socket can die during reconnect attempt (e.g., proxy failure)
            SOCKET_DIED: {
              target: 'waiting',
              actions: 'incrementAttempt',
            },
            // Wake during active attempt — the in-flight client has a dead socket
            // and stale JS timers. Treat it as a failed attempt so backoff grows,
            // then retry from waiting.
            WAKE: [
              {
                guard: 'sleepExceedsSMTimeout',
                target: 'waiting',
                actions: ['incrementAttempt', 'markSmResumeNotViable'],
              },
              {
                target: 'waiting',
                actions: 'incrementAttempt',
              },
            ],
            // Already attempting — ignore to prevent parallel attempts
            TRIGGER_RECONNECT: {},
          },
        },

        /**
         * Display-gated hold. The primary display is off, so the backoff ladder
         * is paused with NO `after` timer armed — zero reconnect work happens
         * until the display comes back. The attempt counter and nextRetryDelayMs
         * are preserved so the ladder resumes where it left off.
         *
         * The gate is entered only from `waiting` (see the `reconnecting`
         * doc-comment for why `connected.*` does not track display state and the
         * resulting bounded, self-healing leak). DISCONNECT / CANCEL_RECONNECT /
         * CONFLICT / AUTH_ERROR are handled by the parent `reconnecting.on`
         * (inherited just like `waiting`/`attempting`), which runs
         * `resetReconnectState` and thereby clears `displayAsleep` on exit.
         */
        paused: {
          on: {
            // Display came back — kick straight to attempting, preserving the
            // attempt counter so failure continues the existing backoff. A long
            // display-off (sleptMs > SM window) also marks SM resume not viable
            // so the resumed attempt fresh-binds instead of sending a doomed
            // <resume/> the server has already discarded.
            DISPLAY_ACTIVE: [
              {
                guard: 'displayWakeExceedsSMTimeout',
                target: 'attempting',
                actions: ['clearDisplayAsleep', 'clearTargetTime', 'markSmResumeNotViable'],
              },
              {
                target: 'attempting',
                actions: ['clearDisplayAsleep', 'clearTargetTime'],
              },
            ],
            // Explicit user-initiated retry deliberately overrides the display
            // gate: a manual retry wins over the "display off" hold and resumes
            // the attempt immediately (counter preserved).
            TRIGGER_RECONNECT: {
              target: 'attempting',
              actions: ['clearDisplayAsleep', 'clearTargetTime'],
            },
          },
        },
      },
    },

    /**
     * Unrecoverable failure — no auto-recovery possible.
     * User must send CONNECT to try again (transitions back to idle).
     */
    terminal: {
      initial: 'initialFailure',
      on: {
        CONNECT: {
          target: 'connecting',
          actions: ['resetReconnectState', 'clearError'],
        },
      },
      states: {
        /** Resource conflict — another client connected with same resource */
        conflict: {},
        /** Authentication failed — wrong password, account issue, or a server that failed its SCRAM or FAST proof */
        authFailed: {},
        /** Exhausted all reconnect attempts */
        maxRetries: {},
        /** Initial connection never succeeded (first attempt failed) */
        initialFailure: {},
      },
    },

    /**
     * User manually disconnected (clean shutdown).
     * Can reconnect via CONNECT.
     */
    disconnected: {
      entry: 'resetReconnectState',
      on: {
        CONNECT: {
          target: 'connecting',
          actions: 'clearError',
        },
      },
    },
  },
})

// ============================================================================
// Actor Type
// ============================================================================

/**
 * Type for a running connection machine actor.
 */
export type ConnectionActor = ActorRefFrom<typeof connectionMachine>

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Map machine state to the existing ConnectionStatus type for the store.
 *
 * This mapping preserves backward compatibility with all UI components and hooks
 * that depend on the ConnectionStatus string union.
 *
 * @param stateValue - Current state value from the machine
 * @returns The ConnectionStatus for the store
 */
export function getConnectionStatusFromState(stateValue: ConnectionStateValue): ConnectionStatus {
  if (typeof stateValue === 'string') {
    switch (stateValue) {
      case 'idle':
        return 'disconnected'
      case 'connecting':
        return 'connecting'
      case 'disconnected':
        return 'disconnected'
    }
  }

  if ('connected' in stateValue) {
    switch (stateValue.connected) {
      case 'healthy':
        return 'online'
      case 'sleeping':
        return 'online'
      case 'verifying':
        return 'online'
    }
  }

  if ('reconnecting' in stateValue) {
    switch (stateValue.reconnecting) {
      case 'waiting':
        return 'reconnecting'
      case 'attempting':
        // Stays 'reconnecting' (not 'connecting') so the UI label and all
        // status-driven effects see a stable value across the whole
        // waiting↔attempting loop. This prevents wake-detection effects from
        // re-entering handleAwake() mid-reconnect.
        return 'reconnecting'
      case 'paused':
        // Display-gated hold (no backoff timer armed). Still 'reconnecting' from
        // the store/UI's view so App does NOT route to LoginScreen
        // (status === 'disconnected') or strand the full-screen spinner while
        // the primary display is off.
        return 'reconnecting'
    }
  }

  if ('terminal' in stateValue) {
    return 'error'
  }

  // Exhaustive — should never reach here
  return 'disconnected'
}

/**
 * Check if the machine is in a terminal (unrecoverable) state.
 *
 * @param stateValue - Current state value from the machine
 * @returns True if in any terminal substate
 */
export function isTerminalState(stateValue: ConnectionStateValue): boolean {
  return typeof stateValue === 'object' && 'terminal' in stateValue
}

/**
 * Extract reconnection info from machine context for UI display.
 *
 * @param context - Current machine context
 * @returns Reconnect attempt number and target time for countdown
 */
export function getReconnectInfoFromContext(context: ConnectionMachineContext): {
  attempt: number
  reconnectTargetTime: number | null
} {
  return {
    attempt: context.reconnectAttempt,
    reconnectTargetTime: context.reconnectTargetTime,
  }
}
