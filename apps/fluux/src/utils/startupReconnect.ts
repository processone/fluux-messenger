import { getBareJid, getDomain, hasFastToken } from '@fluux/sdk'
import { platform } from '@/platform'
import { getConnectionServerOptions } from '@/config/wellKnownServers'
import { hasSavedCredentials } from '@/utils/keychain'

/**
 * What a cold start that has no tab session (the tab or the app was reopened)
 * can still reconnect with, without asking the user anything.
 *
 * `useSessionPersistence` performs that reconnect and reports it as pending
 * from the first render, so the login form is never painted ahead of it.
 */
export type StandaloneStartupReconnect =
  | { kind: 'fast-token'; jid: string; server: string }
  | { kind: 'keychain' }

export function standaloneStartupReconnect(): StandaloneStartupReconnect | null {
  // FAST token (XEP-0484) remembered with "Remember Me": valid up to 14 days.
  const rememberMe = localStorage.getItem('xmpp-remember-me') === 'true'
  const savedJid = localStorage.getItem('xmpp-last-jid')
  const savedServer = localStorage.getItem('xmpp-last-server')
  // Fallback: derive server from JID domain when savedServer is empty
  // (backward compat with older sessions that stored '' for the server field)
  const effectiveServer = savedServer || (savedJid ? getDomain(savedJid) : null)
  if (rememberMe && savedJid && effectiveServer && hasFastToken(savedJid)) {
    return { kind: 'fast-token', jid: savedJid, server: effectiveServer }
  }
  // Password saved in the OS keychain (desktop, iOS, Android), no FAST token.
  if (platform().nativeKeychain && hasSavedCredentials()) return { kind: 'keychain' }
  return null
}

// A host name ignores case (DNS); the scheme is lowercase already, and a port,
// path or query stays as written, since it can lead somewhere else.
const TARGET_HOST = /^((?:tcp|tls|wss?):\/\/)?(\[[^\]]*\]|[^/:?#@]*)(?=[/:?#]|$)/

function connectionTarget(jid: string, server: string): string {
  return getConnectionServerOptions(jid.trim(), server).server
    .replace(TARGET_HOST, (_, scheme: string | undefined, host: string) => (scheme ?? '') + host.toLowerCase())
}

/**
 * Whether a saved sign-in may sign in to the account and server given. A saved
 * password is bound to the account and the server it was saved for, servers
 * compared as the connection targets both resolve to, so changing either asks
 * for the password again.
 */
export function savedSignInFits(saved: { jid: string; server: string | null }, jid: string, server: string): boolean {
  if (getBareJid(saved.jid.trim()) !== getBareJid(jid.trim())) return false
  return connectionTarget(saved.jid, saved.server || '') === connectionTarget(jid, server)
}
