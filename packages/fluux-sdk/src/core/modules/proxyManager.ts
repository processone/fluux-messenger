/**
 * Proxy lifecycle manager.
 *
 * No minimum reuses the proxy across reconnects. Numbered floors retire its
 * listener each attempt so pending setup cannot reuse a stale policy.
 * DNS/SRV resolution remains per upstream socket in Rust.
 *
 * Only No minimum permits WebSocket fallback, and not for an account with a trusted
 * certificate; numbered floors fail closed.
 */

import { ConnectionError } from './transportErrors'
import type { ProxyAdapter } from '../types'
import type { ResolvedTransport } from './connectionSession'
import { shouldSkipDiscovery, getWebSocketUrl, resolveWebSocketUrl, type ResolutionLogger } from './serverResolution'
import { isConnectionTraceEnabled } from './connectionDiagnostics'
import { endpointForDiagnostics, redactWebSocketUrls, webSocketEndpointForDiagnostics } from '../../utils/websocketDiagnostics'
import { PROXY_START_TIMEOUT_MS, PROXY_STOP_TIMEOUT_MS } from './connectionTimeouts'

/** Dependencies injected by Connection. */
export interface ProxyManagerDeps {
  proxyAdapter?: ProxyAdapter
  console: ResolutionLogger
}

/** Result from proxy operations: where to connect + how. */
export type ServerResult = ResolvedTransport

// Re-exported for backward compatibility with existing imports/tests.
export { PROXY_START_TIMEOUT_MS, PROXY_STOP_TIMEOUT_MS }

type ProxyLifecycleState = 'stopped' | 'starting' | 'running' | 'stopping'

/**
 * Listener retirement isolates numbered floors by policy and attempt.
 * Every local WebSocket still creates a fresh upstream TLS handshake.
 */
export class ProxyManager {
  private deps: ProxyManagerDeps
  private minimumLevel = 0
  private proxyMinimumLevel = 0
  private retirementUncertain = false
  // A listener stays bound to the target it was started for, so a sign-in to
  // any other endpoint never inherits it.
  private listener: { url: string; target: string; account: string | null; singleUse: boolean } | null = null
  // A trusted server certificate is honored only by native TLS, so such an account never
  // reaches a WebSocket: no discovery, no explicit wss:// address and no fallback.
  private nativeOnly = false
  private account: string | null = null
  private lifecycleState: ProxyLifecycleState = 'stopped'
  private lifecycleQueue: Promise<void> = Promise.resolve()
  private operationId: number = 0

  constructor(deps: ProxyManagerDeps) {
    this.deps = deps
  }

  getMinimumLevel(): number { return this.minimumLevel }

  /** Whether the account of the current attempt has a trusted certificate. */
  isNativeOnly(): boolean { return this.nativeOnly }

  /** Reads the native record for `jid` and remembers the account for the proxy start. */
  async refreshTrustedCertificate(jid: string): Promise<boolean> {
    const adapter = this.deps.proxyAdapter
    if (!adapter?.hasTrustedCertificate) {
      this.nativeOnly = false
      this.account = null
      return false
    }
    this.account = jid
    // An unreadable record must stop sign-in, never read as no certificate.
    this.nativeOnly = await adapter.hasTrustedCertificate(jid)
    return this.nativeOnly
  }

  hasCurrentPolicy(): boolean { return this.proxyMinimumLevel === this.minimumLevel }

  /** Waits for the adapter's capability answer before a numbered floor is judged against it. */
  async awaitMinimumSupport(value: number, jid: string, retired: AbortSignal): Promise<void> {
    if (value > 0) await this.deps.proxyAdapter?.minimumLevelsKnown?.(jid, retired)
  }

  setMinimumLevel(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 3) {
      throw new ConnectionError('Minimum connection level is invalid; choose a supported minimum explicitly', 'connection-policy', { settled: true })
    }
    const adapter = this.deps.proxyAdapter
    if (value > 0 && (!adapter?.supportsMinimumConnectionLevel || adapter.supportsMinimumLevel?.(value) === false)) {
      throw new ConnectionError('Minimum connection level requires a supported native TCP connection', 'connection-policy', { settled: true })
    }
    this.minimumLevel = value
  }

  // ── Accessors ─────────────────────────────────────────────────────────────

  /** Whether a proxy adapter is available. */
  get hasProxy(): boolean {
    return !!this.deps.proxyAdapter
  }

  /** Get the cached proxy WS URL (for reconnection without IPC). */
  getProxyUrl(): string | null {
    return this.listener?.url ?? null
  }

  /** Current proxy lifecycle state (for diagnostics). */
  getLifecycleState(): ProxyLifecycleState {
    return this.lifecycleState
  }

  // ── Serialized lifecycle operations ───────────────────────────────────────

  /**
   * Serialize proxy lifecycle operations to prevent concurrent start/stop races.
   */
  private runSerialized<T>(operationName: string, operation: () => Promise<T>): Promise<T> {
    const opId = ++this.operationId
    const queuedAt = Date.now()
    const execute = async () => {
      const waitedMs = Date.now() - queuedAt
      if (isConnectionTraceEnabled()) {
        this.deps.console.addEvent(
          `Proxy op#${opId} start: ${operationName} (wait=${waitedMs}ms, state=${this.lifecycleState})`,
          'connection'
        )
      }
      const startedAt = Date.now()
      try {
        const result = await operation()
        const durationMs = Date.now() - startedAt
        if (isConnectionTraceEnabled()) {
          this.deps.console.addEvent(
            `Proxy op#${opId} done: ${operationName} (${durationMs}ms, state=${this.lifecycleState})`,
            'connection'
          )
        }
        return result
      } catch (err) {
        const durationMs = Date.now() - startedAt
        const errorMsg = redactWebSocketUrls(err instanceof Error ? err.message : String(err))
        this.deps.console.addEvent(
          `Proxy op#${opId} failed: ${operationName} after ${durationMs}ms (${errorMsg})`,
          'error'
        )
        throw err
      }
    }

    const run = this.lifecycleQueue.then(execute, execute)
    this.lifecycleQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Bound adapter calls so a hung IPC operation cannot wedge the lifecycle queue.
   *
   * Uses a settled-result race to avoid unhandled rejections when the timeout
   * wins and the original promise settles later.
   */
  private async runWithTimeout<T>(
    operationName: string,
    timeoutMs: number,
    operation: Promise<T>
  ): Promise<T> {
    const timeoutSentinel = Symbol('proxy-timeout')
    const settledOperation = operation.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error })
    )

    let timeoutId: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        settledOperation,
        new Promise<typeof timeoutSentinel>((resolve) => {
          timeoutId = setTimeout(() => resolve(timeoutSentinel), timeoutMs)
        }),
      ])

      if (result === timeoutSentinel) {
        this.deps.console.addEvent(
          `Proxy operation timeout: ${operationName} after ${timeoutMs}ms`,
          'error'
        )
        throw new Error(`${operationName} timed out after ${timeoutMs}ms`)
      }

      if (!result.ok) {
        throw result.error
      }

      return result.value
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId)
      }
    }
  }

  // ── Stop proxy ────────────────────────────────────────────────────────────

  /**
   * Stop the running proxy (best-effort) and clear the cached local URL.
   *
   * Does not fail when no proxy adapter is configured.
   */
  async stopProxy(): Promise<void> {
    return this.runSerialized('stopProxy', async () => {
      await this.stopProxyUnlocked()
    })
  }

  private async stopProxyUnlocked(requiredRetirement = false): Promise<void> {
    if (!this.deps.proxyAdapter) return
    if (this.lifecycleState === 'stopped' && !this.listener && !this.retirementUncertain) return

    this.lifecycleState = 'stopping'
    if (requiredRetirement) this.retirementUncertain = true
    try {
      await this.runWithTimeout(
        'stopProxy',
        PROXY_STOP_TIMEOUT_MS,
        this.deps.proxyAdapter.stopProxy()
      )
      this.retirementUncertain = false
    } finally {
      this.listener = null
      this.lifecycleState = 'stopped'
    }
  }

  // ── Ensure proxy is running ─────────────────────────────────────────────

  /**
   * Ensure the proxy is running for the given server.
   *
   * Only No minimum reuses a same-target, same-account listener without an IPC round-trip.
   * Only No minimum permits WebSocket discovery if proxy startup fails, and an account with a
   * trusted certificate never does.
   *
   * @param server - Original server string (domain, tls://host:port, etc.)
   * @param domain - XMPP domain from the JID
   * @param skipDiscovery - Whether to skip XEP-0156 discovery on fallback
   */
  async ensureProxy(
    server: string,
    domain: string,
    skipDiscovery?: boolean,
    certificateApproval?: string
  ): Promise<ServerResult> {
    const target = server || domain
    const minimumLevel = this.minimumLevel
    return this.runSerialized(
      `ensureProxy(${endpointForDiagnostics(target)})`,
      async () => this.ensureProxyUnlocked(server, domain, skipDiscovery, minimumLevel, certificateApproval)
    )
  }

  private async ensureProxyUnlocked(
    server: string,
    domain: string,
    skipDiscovery?: boolean,
    minimumLevel = this.minimumLevel,
    certificateApproval?: string
  ): Promise<ServerResult> {
    if (!this.deps.proxyAdapter) {
      throw new Error('No proxy adapter available')
    }

    const target = server || domain

    if (minimumLevel > 0 && /^wss?:\/\//i.test(target)) {
      throw new ConnectionError('Minimum connection level requires a native TCP endpoint, not WebSocket', 'connection-policy', { settled: true })
    }
    if ((this.nativeOnly || certificateApproval) && /^wss?:\/\//i.test(target)) {
      throw new ConnectionError('A trusted certificate requires a native TCP endpoint, not WebSocket', 'connection-policy', { settled: true })
    }

    // Numbered minimums get an attempt-owned listener; no policy snapshot is reused.
    if (!certificateApproval && minimumLevel === 0 && this.proxyMinimumLevel === 0 && this.listener?.target === target && !this.listener.singleUse && this.listener.account === this.account) {
      this.deps.console.addEvent(`Reusing proxy: ${webSocketEndpointForDiagnostics(this.listener.url)}`, 'connection')
      this.lifecycleState = 'running'
      return { server: this.listener.url, connectionMethod: 'proxy' }
    }

    // Retire setup from the previous policy or attempt before admitting a new listener.
    if (this.listener || this.retirementUncertain) {
      this.deps.console.addEvent(`Proxy target changed: ${endpointForDiagnostics(this.listener?.target ?? 'unknown')} -> ${endpointForDiagnostics(target)}, restarting`, 'connection')
      try {
        await this.stopProxyUnlocked(minimumLevel > 0 || !!certificateApproval)
      } catch (err) {
        if (certificateApproval) throw new ConnectionError('Certificate retry could not retire its previous listener', 'connection-policy', { cause: err })
        if (minimumLevel > 0) {
          throw new ConnectionError('Minimum connection level could not retire the previous connection; retry without lowering it', 'connection-policy', { cause: err })
        }
        const errorMsg = redactWebSocketUrls(err instanceof Error ? err.message : String(err))
        this.deps.console.addEvent(`Failed to stop proxy before restart: ${errorMsg}`, 'error')
      }
    }

    this.deps.console.addEvent(`Starting proxy for: ${endpointForDiagnostics(target)}`, 'connection')
    this.lifecycleState = 'starting'

    try {
      const proxyResult = await this.runWithTimeout(
        'startProxy',
        PROXY_START_TIMEOUT_MS,
        this.startProxyWithPolicy(this.deps.proxyAdapter, target, minimumLevel, certificateApproval)
      )
      this.proxyMinimumLevel = minimumLevel
      this.retirementUncertain = false
      this.listener = { url: proxyResult.url, target, account: this.account, singleUse: !!certificateApproval }
      this.lifecycleState = 'running'
      this.deps.console.addEvent(
        `Proxy started: ${endpointForDiagnostics(target)} via ${webSocketEndpointForDiagnostics(proxyResult.url)}`,
        'connection'
      )
      return {
        server: proxyResult.url,
        connectionMethod: 'proxy',
      }
    } catch (err) {
      if (minimumLevel > 0) {
        // A timed-out native start may still create a listener after its IPC result.
        this.retirementUncertain = true
        this.listener = null
        this.lifecycleState = 'stopped'
        throw new ConnectionError(`Minimum connection level could not be established: ${err instanceof Error ? err.message : String(err)}`, 'connection-policy', { cause: err })
      }
      if (this.nativeOnly || certificateApproval) {
        this.retirementUncertain = true
        this.listener = null
        this.lifecycleState = 'stopped'
        throw new ConnectionError(`A trusted certificate requires native TLS, which could not start: ${err instanceof Error ? err.message : String(err)}`, 'connection-policy', { cause: err })
      }
      // Only No minimum, for an account without a trusted certificate, retains the WebSocket recovery path.
      const errorMsg = redactWebSocketUrls(err instanceof Error ? err.message : String(err))
      this.deps.console.addEvent(`Failed to start proxy: ${errorMsg}, falling back to WebSocket`, 'error')
      this.listener = null
      this.lifecycleState = 'stopped'

      const resolvedServer = shouldSkipDiscovery(server, skipDiscovery)
        ? getWebSocketUrl(server, domain)
        : await resolveWebSocketUrl(server, domain, this.deps.console)

      return {
        server: resolvedServer,
        connectionMethod: 'websocket',
      }
    }
  }

  // Extra arguments are passed only when they carry something, so an adapter that knows
  // neither a minimum nor an account is called exactly as before.
  private startProxyWithPolicy(adapter: ProxyAdapter, target: string, minimumLevel: number, certificateApproval?: string): Promise<{ url: string }> {
    const account = this.account ? { account: this.account, ...(certificateApproval ? { certificateApproval } : {}) } : undefined
    if (certificateApproval && !account) throw new Error('Certificate approval has no account')
    if (minimumLevel === 0) {
      return account ? adapter.startProxy(target, undefined, account) : adapter.startProxy(target)
    }
    return account ? adapter.startProxy(target, { minimumLevel }, account) : adapter.startProxy(target, { minimumLevel })
  }

  /**
   * Force a proxy restart and return a fresh connection target.
   *
   * Useful for recovery after local proxy/socket failures where a cached
   * localhost WebSocket URL may no longer be valid.
   */
  async restartProxy(
    server: string,
    domain: string,
    skipDiscovery?: boolean
  ): Promise<ServerResult> {
    const target = server || domain
    const minimumLevel = this.minimumLevel
    return this.runSerialized(`restartProxy(${endpointForDiagnostics(target)})`, async () => {
      if (!this.deps.proxyAdapter) {
        throw new Error('No proxy adapter available')
      }

      this.deps.console.addEvent(`Restarting proxy for: ${endpointForDiagnostics(target)}`, 'connection')

      try {
        await this.stopProxyUnlocked(minimumLevel > 0)
      } catch (err) {
        if (minimumLevel > 0) {
          throw new ConnectionError('Minimum connection level could not retire the previous connection; retry without lowering it', 'connection-policy', { cause: err })
        }
        const errorMsg = redactWebSocketUrls(err instanceof Error ? err.message : String(err))
        this.deps.console.addEvent(`Failed to stop proxy during restart: ${errorMsg}`, 'error')
      }

      return this.ensureProxyUnlocked(target, domain, skipDiscovery, minimumLevel)
    })
  }
}
