import type { ConnectionMethod } from '../types/connection'
import type { ConnectionSecurity, ProxyAdapter, ProxyTlsSnapshot } from '../types/proxy'

/** Reporting observes an attempt; it never gates or changes negotiation. */
export class ConnectionSecurityTracker {
  private stopObserving?: () => void
  private generation = 0

  constructor(
    private adapter: ProxyAdapter | undefined,
    private setReport: (report: ConnectionSecurity | null) => void,
  ) {}

  start(method: ConnectionMethod | null, server: string): string {
    this.clear()
    if (method !== 'proxy') {
      if (method === 'websocket') {
        this.publish({
          status: server.startsWith('wss:') ? 'unknown' : 'plaintext',
          route: 'websocket',
          identity: server.startsWith('wss:') ? 'browser' : 'unknown',
          version: null, group: null, suite: null, obsolete: [],
        })
      }
      return server
    }
    if (!this.adapter?.observeTls) return server
    try {
      const generation = this.generation
      const url = new URL(server)
      // getRandomValues also works in embedded views without secure-context-only randomUUID.
      const attempt = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
      url.searchParams.set('fluux-attempt', attempt)
      let newestSocket = -1
      let retired = false
      this.stopObserving = this.adapter.observeTls(attempt, (snapshot: ProxyTlsSnapshot) => {
        if (this.generation !== generation || snapshot.attempt !== attempt) return
        if (snapshot.connectionId < newestSocket) return
        if (snapshot.connectionId > newestSocket) {
          newestSocket = snapshot.connectionId
          retired = false
        }
        if (retired) return
        retired = snapshot.phase === 'closed'
        this.publish(snapshot.phase === 'closed' ? { status: 'disconnected' }
          : snapshot.phase === 'connected' ? snapshot.report : null)
      })
      return url.toString()
    } catch {
      this.clear()
      console.warn('Connection security reporting unavailable')
      return server
    }
  }

  clear(): void {
    this.generation += 1
    const stop = this.stopObserving
    this.stopObserving = undefined
    try {
      stop?.()
    } catch {
      console.warn('Connection security observer cleanup unavailable')
    }
    this.publish(null)
  }

  private publish(report: ConnectionSecurity | null): void {
    try {
      this.setReport(report)
    } catch {
      console.warn('Connection security report could not be stored')
    }
  }
}
