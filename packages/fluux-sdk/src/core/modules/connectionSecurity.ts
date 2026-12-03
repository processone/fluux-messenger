import type { ConnectionMethod } from '../types/connection'
import type { ConnectionSecurity, ProxyAdapter, ProxyTlsSnapshot } from '../types/proxy'

/** Reporting observes an attempt; it never gates or changes negotiation. */
export class ConnectionSecurityTracker {
  private stopObserving?: () => void
  private generation = 0

  constructor(
    private adapter: ProxyAdapter | undefined,
    private publish: (report: ConnectionSecurity | null) => void,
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
    const generation = this.generation
    // getRandomValues also works in embedded views without secure-context-only randomUUID.
    const attempt = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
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
      this.publish(snapshot.phase === 'connected' ? snapshot.report : null)
    })
    const url = new URL(server)
    url.searchParams.set('fluux-attempt', attempt)
    return url.toString()
  }

  clear(): void {
    this.generation += 1
    this.stopObserving?.()
    this.stopObserving = undefined
    this.publish(null)
  }
}
