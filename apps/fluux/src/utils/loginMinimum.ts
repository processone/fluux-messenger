import { canonicalAccount, minimumReadFailure, readStoredConnectionMinimum } from './connectionMinimum'
import { storageKeys } from './nativeLocalStorage'

export const LAST_LOGIN_JID = 'xmpp-last-jid'
const legacyPrefix = 'fluux:tls-legacy-account:'
const legacyLocalScopes = ['xmpp-chat-storage:', 'fluux-room-drafts:', 'fluux:fast-token:']
const legacySessionScope = 'xmpp-session:'

function accountOrNull(jid: string | null): string | null {
  try { return jid ? canonicalAccount(jid) : null } catch { return null }
}

function legacyKey(account: string): string {
  return legacyPrefix + encodeURIComponent(account)
}

function hasAccountScope(keys: string[], prefixes: string[], account: string): boolean {
  return keys.some(key => {
    const prefix = prefixes.find(prefix => key.startsWith(prefix))
    return prefix !== undefined && accountOrNull(key.slice(prefix.length)) === account
  })
}

/** A null result is an unrecognized account, not the legacy No minimum or a saved zero. */
export function loginMinimum(jid: string): number | null {
  const account = accountOrNull(jid)
  if (!account) return 0
  try {
    const saved = readStoredConnectionMinimum(jid)
    if (saved !== null) return saved
    const known = account === accountOrNull(localStorage.getItem(LAST_LOGIN_JID))
      || localStorage.getItem(legacyKey(account)) !== null
      || hasAccountScope(storageKeys(localStorage), legacyLocalScopes, account)
      || hasAccountScope(storageKeys(sessionStorage), [legacySessionScope], account)
    return known ? 0 : null
  } catch (error) { return minimumReadFailure(error) }
}

export function clearLegacyLoginHistory(jid: string | null, allAccounts: boolean): void {
  if (allAccounts) {
    for (const key of storageKeys(localStorage)) {
      if (key.startsWith(legacyPrefix)) localStorage.removeItem(key)
    }
  } else {
    const account = accountOrNull(jid)
    if (account) localStorage.removeItem(legacyKey(account))
  }
}

/** Keep the old login prefill's account recognizable when another account replaces it. */
export function retainPreviousLoginMinimum(nextJid: string): void {
  const previous = accountOrNull(localStorage.getItem(LAST_LOGIN_JID))
  if (previous && previous !== accountOrNull(nextJid) && loginMinimum(previous) === 0
    && readStoredConnectionMinimum(previous) === null) {
    localStorage.setItem(legacyKey(previous), '')
  }
}
