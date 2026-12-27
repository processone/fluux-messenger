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

/**
 * Whether a saved sign-in may sign in to the account and server given. Android
 * binds the saved password to the server it was saved for as well, compared as
 * the connection targets both resolve to, so changing the server asks for the
 * password again; the other platforms match the account only.
 */
export function savedSignInFits(saved: { jid: string; server: string | null }, jid: string, server: string): boolean {
  if (getBareJid(saved.jid.trim()) !== getBareJid(jid.trim())) return false
  const host = platform()
  if (host.shell !== 'mobile' || host.os !== 'android') return true
  return getConnectionServerOptions(saved.jid.trim(), saved.server || '').server === getConnectionServerOptions(jid.trim(), server).server
}
