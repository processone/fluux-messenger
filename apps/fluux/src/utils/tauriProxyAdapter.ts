import type { ProxyAdapter, ProxyTlsSnapshot } from '@fluux/sdk'
import { platform } from '@/platform'
import { availableMinimumLevels, whenNativeLevelsKnown } from './nativeMinimumLevels'

/**
 * Tauri proxy adapter for native TCP/TLS XMPP connections.
 *
 * Uses the Rust-side `start_xmpp_proxy` / `stop_xmpp_proxy` commands
 * to bridge between a local WebSocket (used by xmpp.js) and a remote
 * TCP/TLS connection to the XMPP server.
 *
 * No minimum reuses the listener; numbered floors isolate each new attempt.
 * DNS/SRV resolution happens per WebSocket connection in Rust.
 */
let proxyCommandOpId = 0

export const tauriProxyAdapter: ProxyAdapter = {
  get supportsMinimumConnectionLevel() { return availableMinimumLevels().length > 0 },
  minimumLevelsKnown: (jid, retired) => whenNativeLevelsKnown(jid, retired),
  supportsMinimumLevel: level => availableMinimumLevels().includes(level),
  async hasTrustedCertificate(jid: string) {
    if (platform().shell === 'mobile') {
      const { invoke } = await import('@tauri-apps/api/core')
      return invoke<boolean>('requires_native_certificate_tls', { account: jid })
    }
    const { getTrustedCertificate } = await import('./certificateTrust')
    // A failed read rejects, so an unreadable record stops sign-in instead of reading as none.
    return (await getTrustedCertificate(jid)) !== null
  },
  async startProxy(server: string, policy, context) {
    const { invoke } = await import('@tauri-apps/api/core')
    const startedAt = Date.now()
    const opId = ++proxyCommandOpId
    console.info(`[ProxyAdapter] op#${opId} start_xmpp_proxy start server=${server}`)
    try {
      const result = await invoke<{ url: string }>(
        'start_xmpp_proxy',
        { server, ...(policy ? { minimumLevel: policy.minimumLevel } : {}), ...(context ? { account: context.account } : {}), ...(context?.certificateApproval ? { certificateApproval: context.certificateApproval } : {}) },
      )
      console.info(
        `[ProxyAdapter] op#${opId} start_xmpp_proxy ok in ${Date.now() - startedAt}ms url=${result.url}`
      )
      return { url: result.url }
    } catch (err) {
      console.warn(
        `[ProxyAdapter] op#${opId} start_xmpp_proxy failed after ${Date.now() - startedAt}ms`,
        err
      )
      throw err
    }
  },

  observeTls(attempt, onStatus) {
    let disposed = false
    let unlisten: (() => void) | undefined
    let eventSeen = false
    void (async () => {
      const [{ listen }, { invoke }] = await Promise.all([
        import('@tauri-apps/api/event'), import('@tauri-apps/api/core'),
      ])
      if (disposed) return
      unlisten = await listen<ProxyTlsSnapshot>('proxy-tls-status', event => {
        if (disposed || event.payload.attempt !== attempt) return
        eventSeen = true
        onStatus(event.payload)
      })
      if (disposed) { unlisten(); return }
      // Listening first closes the handshake race; a late snapshot cannot overwrite an event.
      const snapshot = await invoke<ProxyTlsSnapshot | null>('get_xmpp_tls_status', { attempt })
      if (!disposed && !eventSeen && snapshot?.attempt === attempt) onStatus(snapshot)
    })().catch(error => console.warn('Could not read live TLS details', error))
    return () => { disposed = true; unlisten?.() }
  },

  async stopProxy() {
    const { invoke } = await import('@tauri-apps/api/core')
    const startedAt = Date.now()
    const opId = ++proxyCommandOpId
    console.info(`[ProxyAdapter] op#${opId} stop_xmpp_proxy start`)
    try {
      await invoke('stop_xmpp_proxy')
      console.info(`[ProxyAdapter] op#${opId} stop_xmpp_proxy ok in ${Date.now() - startedAt}ms`)
    } catch (err) {
      console.warn(
        `[ProxyAdapter] op#${opId} stop_xmpp_proxy failed after ${Date.now() - startedAt}ms`,
        err
      )
      throw err
    }
  },
}
