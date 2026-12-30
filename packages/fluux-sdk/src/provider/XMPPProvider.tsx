import { createContext, useContext, useRef, useEffect, useMemo, type ReactNode } from 'react'
import { XMPPClient } from '../core/XMPPClient'
import type { XMPPClientConfig } from '../core/clientConfig'
import type { StorageAdapter } from '../core/types/storage'
import type { ProxyAdapter } from '../core/types/proxy'
import { sessionStorageAdapter } from '../utils/sessionStorageAdapter'
import { setupDebugUtils } from '../utils/debugUtils'
import { PresenceContext } from './PresenceContext'
import { setSearchClient } from '../stores/searchStore'

/**
 * Value provided by the XMPP React context.
 *
 * @category Provider
 * @internal
 */
interface XMPPContextValue {
  /** The XMPPClient instance shared across the component tree */
  client: XMPPClient
}

const XMPPContext = createContext<XMPPContextValue | null>(null)

/**
 * Props for the {@link XMPPProvider} component.
 *
 * @category Provider
 */
export interface XMPPProviderProps {
  /** React children to render */
  children: ReactNode
  /** Enable debug logging (default: false) */
  debug?: boolean
  /**
   * Storage adapter for session persistence.
   *
   * Provides platform-specific storage for:
   * - XEP-0198 Stream Management session state (for fast reconnection)
   * - User credentials (for "Remember Me" functionality)
   * - Cached roster, rooms, and server info
   *
   * @default sessionStorageAdapter (browser sessionStorage)
   *
   * @example Desktop app with OS keychain
   * ```tsx fragment
   * <XMPPProvider storageAdapter={tauriStorageAdapter}>
   *   <App />
   * </XMPPProvider>
   * ```
   */
  storageAdapter?: StorageAdapter
  /**
   * Proxy adapter for WebSocket-to-TCP bridging.
   *
   * Desktop apps can provide a proxy adapter to enable native TCP/TLS
   * connections to XMPP servers instead of WebSocket.
   *
   * @example Desktop app with TCP proxy
   * ```tsx fragment
   * <XMPPProvider proxyAdapter={tauriProxyAdapter}>
   *   <App />
   * </XMPPProvider>
   * ```
   */
  proxyAdapter?: ProxyAdapter
  /** Read the current per-account requirement before every new connection attempt; errors fail closed. */
  getMinimumConnectionLevel?: (jid: string) => number
  /**
   * A per-account number the host changes to retire sign-ins already started: an attempt or logout
   * that began under another number sends no credential, even once the same level is readable again.
   */
  getMinimumConnectionRevision?: (jid: string) => number
  /** Stream Management resumption duration to request, in seconds. See {@link XMPPClientConfig.streamManagementMaxSeconds}. */
  streamManagementMaxSeconds?: number
  /**
   * Pre-created XMPPClient instance to use instead of creating a new one.
   *
   * Useful for demo mode or testing where a custom client (e.g., DemoClient)
   * should be injected into the provider.
   *
   * @example Demo mode with pre-populated data
   * ```tsx fragment
   * const demoClient = new DemoClient()
   * demoClient.populateDemo()
   *
   * <XMPPProvider client={demoClient}>
   *   <App />
   * </XMPPProvider>
   * ```
   */
  client?: XMPPClient
  /**
   * Predicate evaluated live at every reconnect funnel to decide whether the
   * client may auto-reconnect. The app wires this to
   * `() => getReconnectIntent() === 'active'` so the SDK stays headless — it
   * knows "allowed?", not the localStorage flag. Omitted → always allowed.
   */
  shouldAutoReconnect?: () => boolean
  /**
   * Ids of the E2EE plugins the app registers. Ignored when `client` is
   * provided. See {@link XMPPClientConfig.e2eePlugins}.
   */
  e2eePlugins?: readonly string[]
  configureE2EE?: XMPPClientConfig['configureE2EE']
  prepareAccountEncryption?: XMPPClientConfig['prepareAccountEncryption']
  assertPlaintextWithoutE2EE?: XMPPClientConfig['assertPlaintextWithoutE2EE']
  requiresRoomOmemo?: XMPPClientConfig['requiresRoomOmemo']
}

/**
 * React context provider for XMPP functionality.
 *
 * Wrap your application with this provider to enable access to XMPP hooks
 * and the XMPPClient instance throughout your component tree.
 *
 * @param props - Provider props
 * @returns Provider component wrapping children
 *
 * @example Basic usage
 * ```tsx fragment
 * import { XMPPProvider } from '@fluux/sdk'
 *
 * function App() {
 *   return (
 *     <XMPPProvider>
 *       <YourApp />
 *     </XMPPProvider>
 *   )
 * }
 * ```
 *
 * @example With debug mode
 * ```tsx fragment
 * function App() {
 *   return (
 *     <XMPPProvider debug={process.env.NODE_ENV === 'development'}>
 *       <YourApp />
 *     </XMPPProvider>
 *   )
 * }
 * ```
 *
 * @example Desktop app with custom storage adapter
 * ```tsx fragment
 * import { tauriStorageAdapter } from './utils/tauriStorageAdapter'
 *
 * function App() {
 *   return (
 *     <XMPPProvider storageAdapter={tauriStorageAdapter}>
 *       <YourApp />
 *     </XMPPProvider>
 *   )
 * }
 * ```
 *
 * @remarks
 * The provider creates a single XMPPClient instance that persists for the
 * lifetime of the provider. All hooks within the provider tree share this
 * same client instance.
 *
 * @category Provider
 */
export function XMPPProvider({
  children,
  debug = false,
  storageAdapter = sessionStorageAdapter,
  proxyAdapter,
  getMinimumConnectionLevel,
  getMinimumConnectionRevision,
  streamManagementMaxSeconds,
  client,
  shouldAutoReconnect,
  e2eePlugins,
  configureE2EE,
  prepareAccountEncryption,
  assertPlaintextWithoutE2EE,
  requiresRoomOmemo,
}: XMPPProviderProps) {
  const clientRef = useRef<XMPPClient | null>(null)

  // Initialize client once - it now owns everything:
  // - Presence actor (XState machine)
  // - Store bindings (SDK events -> Zustand stores)
  // - Presence sync (machine state -> XMPP presence)
  // - Storage adapter (session persistence)
  if (!clientRef.current) {
    if (client) {
      clientRef.current = client
    } else {
      const config: XMPPClientConfig = { debug, storageAdapter, proxyAdapter, getMinimumConnectionLevel, getMinimumConnectionRevision, streamManagementMaxSeconds, shouldAutoReconnect, e2eePlugins, configureE2EE, prepareAccountEncryption, assertPlaintextWithoutE2EE, requiresRoomOmemo }
      clientRef.current = new XMPPClient(config)
    }
  }

  // Manage store bindings lifecycle in useEffect for React StrictMode support.
  // StrictMode runs effects, then cleanup, then effects again. By setting up
  // bindings here (not just in the constructor), the cycle works correctly:
  // setup bindings → cleanup (destroy bindings) → setup bindings again.
  // The constructor also calls setupBindings() for non-React usage.
  useEffect(() => {
    const client = clientRef.current
    if (!client) return
    // Re-establish bindings (idempotent: destroy() clears previous ones first)
    client.setupBindings()
    // Set client reference for MAM search
    setSearchClient(client)
    return () => {
      setSearchClient(null)
      client.destroy()
    }
  }, [])

  // Persist SM state before page unload for session resumption
  // NOTE: We intentionally do NOT disconnect on browser beforeunload.
  // Sending a stream close signals "intentional disconnect" to the server,
  // causing it to immediately discard the XEP-0198 SM session.
  // By not closing cleanly, the server treats it as a connection loss
  // and keeps the SM session for resume_timeout, allowing session
  // resumption on page reload.
  useEffect(() => {
    const client = clientRef.current
    if (!client) return

    const handleBeforeUnload = () => {
      // Persist the latest SM inbound counter before page unloads
      // This ensures session resumption works correctly after page reload
      client.persistSmState()
      // Fire-and-forget flush of the SM-resumable state snapshot (rooms,
      // roster, server info, profile). The 500ms debounce means recent
      // changes may still be pending; this flush tries to write them before
      // the page is torn down. If the async write doesn't complete in time,
      // the next reload may see slightly stale state — non-fatal, the server
      // will reconcile via SM replay.
      void client.flushStateSnapshot()
    }

    // beforeunload fires on page refresh/navigation
    window.addEventListener('beforeunload', handleBeforeUnload)
    // pagehide fires when page is being hidden (more reliable on mobile)
    window.addEventListener('pagehide', handleBeforeUnload)

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
      window.removeEventListener('pagehide', handleBeforeUnload)
    }
  }, [])

  // Expose debug utilities on window for troubleshooting from browser console
  useEffect(() => {
    const client = clientRef.current
    if (!client) return
    return setupDebugUtils(client)
  }, [])

  // Memoize context value to prevent unnecessary re-renders of all consumers
  // when parent re-renders. The client instance is stable (stored in ref).
  const xmppContextValue = useMemo(
    () => ({ client: clientRef.current! }),
    [] // Empty deps - client is created once and never changes
  )

  // Presence actor is now owned by XMPPClient
  const presenceContextValue = useMemo(
    () => ({ presenceActor: clientRef.current!.presenceActor }),
    [] // Empty deps - client and its actor are created once and never change
  )

  return (
    <XMPPContext.Provider value={xmppContextValue}>
      <PresenceContext.Provider value={presenceContextValue}>
        {children}
      </PresenceContext.Provider>
    </XMPPContext.Provider>
  )
}

/**
 * Hook to access the XMPP context.
 *
 * Returns the XMPPClient instance and related context. Must be used within
 * an {@link XMPPProvider} component tree.
 *
 * @returns The XMPP context containing the client instance
 * @throws Error if used outside of XMPPProvider
 *
 * @remarks
 * Most applications should use the higher-level hooks (`useConnection`, `useChat`,
 * `useRoom`, etc.) instead of accessing the client directly. This hook is intended
 * for advanced use cases that need direct client access.
 *
 * @example
 * ```tsx
 * function MyComponent() {
 *   const { client } = useXMPPContext()
 *
 *   // Direct client access for advanced operations
 *   const handleCustomOperation = () => {
 *     client.sendRawXml('<iq type="get">...</iq>')
 *   }
 * }
 * ```
 *
 * @category Provider
 */
export function useXMPPContext(): XMPPContextValue {
  const context = useContext(XMPPContext)
  if (!context) {
    throw new Error('useXMPPContext must be used within XMPPProvider')
  }
  return context
}
