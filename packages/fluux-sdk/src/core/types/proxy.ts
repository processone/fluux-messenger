/**
 * Proxy adapter interface for WebSocket-to-TCP bridging.
 *
 * Desktop apps can provide a proxy adapter to enable native TCP/TLS
 * connections to XMPP servers. The proxy bridges between a local WebSocket
 * (used by xmpp.js) and a remote TCP/TLS connection.
 *
 * No minimum may reuse the listener across reconnects. A numbered minimum
 * requires a fresh policy-bound listener on every attempt to isolate policies.
 * DNS/SRV resolution happens per WebSocket connection, not at proxy start.
 *
 * @packageDocumentation
 * @module Types/Proxy
 */

/**
 * Result of starting the proxy.
 */
export interface ProxyStartResult {
  /** Local WebSocket URL to connect to (e.g., "ws://127.0.0.1:12345") */
  url: string
}

/**
 * Adapter interface for WebSocket-to-TCP proxy implementations.
 *
 * The SDK uses this adapter to delegate native TCP/TLS connection handling
 * to platform-specific implementations. When a proxy adapter is provided,
 * the SDK will use it instead of connecting directly via WebSocket.
 *
 * @example Tauri desktop app
 * ```typescript
 * const tauriProxyAdapter: ProxyAdapter = {
 *   async startProxy(server) {
 *     const { invoke } = await import('@tauri-apps/api/core')
 *     const result = await invoke<{ url: string; connection_method: ConnectionMethod }>('start_xmpp_proxy', { server })
 *     return { url: result.url, connectionMethod: result.connection_method }
 *   },
 *   async stopProxy() {
 *     const { invoke } = await import('@tauri-apps/api/core')
 *     await invoke('stop_xmpp_proxy')
 *   },
 * }
 * ```
 *
 * @category Core
 */
export interface ProxyAdapter {
  /**
   * Start the proxy for the given server.
   *
   * The server parameter supports multiple formats depending on the implementation:
   * - `domain` — resolve via SRV records
   * - `host:port` — connect directly
   * - `tls://host:port` — direct TLS connection
   * - `tcp://host:port` — STARTTLS connection
   *
   * @param server - Server specification
   * @param policy - Optional policy; omit it or set minimumLevel to zero for No minimum.
   * Numbered minimums require advertised support and a fresh policy-bound listener.
   * @param context - Optional account the connection signs in for. A desktop adapter uses
   * it to apply that account's trusted certificate; it never changes the minimum level.
   * @returns Local WebSocket URL and connection method
   */
  startProxy(server: string, policy?: { minimumLevel: number }, context?: { account: string }): Promise<ProxyStartResult>

  /**
   * Whether `jid` has a trusted server certificate saved natively. Such an account connects
   * over native TLS only: never through WebSocket discovery, a WebSocket URL or a fallback.
   */
  hasTrustedCertificate?(jid: string): Promise<boolean>

  /** An adapter must opt in before the SDK delegates a numbered minimum. */
  supportsMinimumConnectionLevel?: boolean

  /**
   * Settles once the adapter knows which levels it can offer. A numbered attempt waits for it,
   * so a late capability reply is never mistaken for an unsupported floor. It may also settle
   * early when `jid`'s floor changes, or when `retired` aborts, which releases the wait.
   */
  minimumLevelsKnown?(jid: string, retired: AbortSignal): Promise<void>

  /** When present, narrows the opt-in to the levels the native provider can offer and enforce. */
  supportsMinimumLevel?(level: number): boolean

  /**
   * Stop the running proxy.
   * Should be graceful — no error if proxy is not running.
   */
  stopProxy(): Promise<void>

  /** Optional measured upstream status, scoped to the token on one local socket. */
  observeTls?(attempt: string, onStatus: (snapshot: ProxyTlsSnapshot) => void): () => void
}

export interface TlsAlgorithm {
  id: number
  name: string
}

/** A known upstream close carries no TLS facts; null reporting instead means unavailable. */
export type ConnectionSecurity = { status: 'disconnected' } | {
  status: 'level0' | 'level1' | 'level2' | 'level3' | 'unknown' | 'outside-defined-levels' | 'plaintext' | 'identity-unverified'
  route: 'websocket' | 'direct-tls' | 'starttls'
  identity: 'verified' | 'pinned' | 'bypassed' | 'unknown' | 'browser'
  version: TlsAlgorithm | null
  group: TlsAlgorithm | null
  suite: TlsAlgorithm | null
  obsolete: { id: number; kind: 'group' | 'suite'; reason: 'retired-draft' | 'prohibited-rc4' }[]
}

export interface ProxyTlsSnapshot {
  attempt: string
  connectionId: number
  phase: 'checking' | 'connected' | 'closed'
  report: Exclude<ConnectionSecurity, { status: 'disconnected' }> | null
}
