/**
 * FAST Token Invalidation (XEP-0484 §6)
 *
 * Invalidation is strictly an authentication-time operation: the client
 * must successfully authenticate with the token and include an
 * `invalidate='true'` attribute on the `<fast/>` element inside the
 * `<authenticate/>` stanza. Once the server confirms, it drops the token
 * and MUST NOT issue a replacement.
 *
 * This module opens a short-lived SASL2 session for that purpose.
 * xmpp.js's built-in FAST module is monkey-patched so the outgoing
 * `<fast/>` carries `invalidate='true'` on this one auth exchange.
 *
 * @see https://xmpp.org/extensions/xep-0484.html#invalidation
 */

import { client, type Client, type FastModule } from '@xmpp/client'
import { fetchFastToken, type FastToken } from './fastTokenStorage'
import { getBareJid, getDomain, getLocalPart } from './jid'
import { logInfo, logWarn } from './logger'
import { FAST_TOKEN_INVALIDATION_TIMEOUT_MS } from './modules/connectionTimeouts'
import { buildUserAgentElement } from './userAgent'
import { gateAuthenticationWrites } from './authenticationWriteGate'
import { FastExchangeEndedError, requireFastServerProof, retireFastExchange } from './fastServerProof'

export interface InvalidateFastTokenOptions {
  /** Full or bare JID of the account whose token should be invalidated */
  jid: string
  /** WebSocket URL (ws://, wss://) or host for the XMPP server */
  server: string
  /** Override the default invalidation timeout (ms) */
  timeoutMs?: number
  /** Stable XEP-0388 identity used when the FAST token was issued */
  userAgentId?: string
  /**
   * Pre-fetched token to use for the invalidation session. When provided,
   * this function does not read the runtime's default FAST storage — letting
   * the caller delete the client-side token synchronously (e.g. before a
   * webview reload) while still invalidating it server-side. Falls back to the
   * default FAST storage when omitted.
   */
  token?: FastToken | null
  /** Asked immediately before the token is sent; false abandons the session without sending it. */
  mayAuthenticate?: () => boolean
}

export interface InvalidateFastTokenResult {
  ok: boolean
  /** Short reason code for diagnostics (e.g., 'no-token', 'timeout') */
  reason?: string
}

function requireVerifiedInvalidation(client: Client, fast: FastModule): void {
  requireFastServerProof(client, fast)
  const authWithProof = fast.auth.bind(fast)
  fast.auth = async (args) => {
    const accepted = await authWithProof({
      ...args,
      authenticate: (inner) => {
        const request = inner.streamFeatures.find(element => element?.is('fast', 'urn:xmpp:fast:0'))
        if (!request) throw new Error('FAST invalidation element missing')
        request.attrs.invalidate = 'true'
        return args.authenticate(inner)
      },
    })
    // In xmpp.js, returning false would continue with non-FAST SASL2 on this stream.
    if (!accepted) throw new Error('Server did not accept FAST invalidation')
    return true
  }
}

/**
 * Open a short-lived SASL2 session to invalidate a stored FAST token on
 * the server. Best-effort: returns a structured result rather than
 * throwing, so the caller can proceed with logout regardless.
 *
 * The client-side storage entry is NOT deleted here — that remains the
 * caller's responsibility, so this function can be re-tried safely.
 */
export async function invalidateFastTokenOnServer(
  options: InvalidateFastTokenOptions
): Promise<InvalidateFastTokenResult> {
  const { jid, server, timeoutMs = FAST_TOKEN_INVALIDATION_TIMEOUT_MS } = options

  const bareJid = getBareJid(jid)
  const token: FastToken | null = options.token ?? fetchFastToken(bareJid)
  if (!token) {
    return { ok: false, reason: 'no-token' }
  }

  const domain = getDomain(jid)
  // Lowercase to match the stream header and the sign-in identity (see Connection.createXmppClient).
  const username = getLocalPart(jid).toLowerCase()
  if (!domain || !username) {
    return { ok: false, reason: 'invalid-jid' }
  }

  const wsUrl = server.startsWith('ws') ? server : `wss://${server}/ws`

  return new Promise<InvalidateFastTokenResult>((resolve) => {
    let xmppClient: Client | undefined
    let settled = false
    const settle = (result: InvalidateFastTokenResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (xmppClient) {
        retireFastExchange(xmppClient)
        void xmppClient.stop().catch(() => logWarn('FAST invalidation: could not stop the transient client'))
      }
      if (result.ok) logInfo('FAST invalidation: verified SASL2 success — server dropped the token')
      resolve(result)
    }
    const fail = (error: unknown) => {
      if (settled) return
      const message = error instanceof Error ? error.message : String(error)
      const condition = typeof error === 'object' && error !== null && 'condition' in error ? error.condition : null
      logWarn(`FAST invalidation: failed (${message})`)
      settle({ ok: false, reason: typeof condition === 'string' ? condition : message })
    }

    const timer = setTimeout(() => {
      logWarn(`FAST invalidation: timed out after ${timeoutMs}ms`)
      settle({ ok: false, reason: 'timeout' })
    }, timeoutMs)

    try {
      xmppClient = client({
        service: wsUrl,
        domain,
        username,
        credentials: async (authenticate, _mechanisms, fast) => {
          if (!fast) throw new Error('FAST not advertised by server')
          try {
            await authenticate({ username, token }, token.mechanism, buildUserAgentElement(options.userAgentId))
          } catch (error) {
            // An error emitted while xmpp.js waits for the old socket to close cancels its redirect.
            if (error instanceof FastExchangeEndedError) return
            throw error
          }
          // SASL2 is enough: XEP-0484 revokes the token during authentication, not resource binding.
          settle({ ok: true })
        },
      })

      xmppClient.reconnect?.stop()
      const connect = xmppClient.connect.bind(xmppClient)
      // Redirects call connect directly, even with xmpp.js reconnect disabled.
      xmppClient.connect = async service => {
        if (settled) throw new Error('FAST invalidation already ended')
        return connect(service)
      }
      gateAuthenticationWrites(xmppClient, () => {
        if (settled || (options.mayAuthenticate && !options.mayAuthenticate())) {
          throw new Error('Authentication no longer permitted')
        }
      })

      const fastModule = xmppClient.fast
      if (!fastModule) {
        settle({ ok: false, reason: 'no-fast-module' })
        return
      }

      // Override token accessors so xmpp.js uses the token we have and does
      // not touch its own token store during this transient session.
      fastModule.fetchToken = async () => token
      fastModule.saveToken = () => {
        /* server MUST NOT issue a new token on invalidation (XEP-0484 §6) */
      }
      fastModule.deleteToken = () => {
        /* storage cleanup is handled by the caller */
      }

      requireVerifiedInvalidation(xmppClient, fastModule)
      xmppClient.on('error', fail)
      void xmppClient.start().catch(fail)
    } catch (error) {
      fail(error)
    }
  })
}
