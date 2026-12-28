import { MINIMUM_KEY_PREFIX, canonicalAccount, minimumReadFailure, readStoredConnectionMinimum } from './connectionMinimum'
import { storageKeys } from './nativeLocalStorage'

export const LAST_LOGIN_JID = 'xmpp-last-jid'
const legacyPrefix = 'fluux:tls-legacy-account:'
const replacedPrefix = 'fluux:replaced-login:'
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

function decodedOrNull(encoded: string): string | null {
  try { return decodeURIComponent(encoded) } catch { return null }
}

/**
 * Every account this device's stored data names: the login prefill, a login
 * another account replaced, a saved minimum, and the per-account local and
 * session data. A keychain that cannot list its items (Windows) erases the
 * sign-ins of these accounts. It finds one only under the exact spelling it
 * was saved with, so each account comes as stored and in canonical form, and
 * a replaced prefill also as it was typed (retainReplacedLogin).
 */
export function knownLoginAccounts(): string[] {
  const accounts = new Set<string>()
  const add = (jid: string | null) => {
    const account = accountOrNull(jid)
    if (account && jid) accounts.add(account).add(jid)
  }
  add(localStorage.getItem(LAST_LOGIN_JID))
  for (const key of storageKeys(localStorage)) {
    if (key.startsWith(legacyPrefix)) add(decodedOrNull(key.slice(legacyPrefix.length)))
    else if (key.startsWith(replacedPrefix)) add(decodedOrNull(key.slice(replacedPrefix.length)))
    else if (key.startsWith(MINIMUM_KEY_PREFIX)) add(decodedOrNull(key.slice(MINIMUM_KEY_PREFIX.length)))
    else {
      const prefix = legacyLocalScopes.find(prefix => key.startsWith(prefix))
      if (prefix) add(key.slice(prefix.length))
    }
  }
  for (const key of storageKeys(sessionStorage)) {
    if (key.startsWith(legacySessionScope)) add(key.slice(legacySessionScope.length))
  }
  return [...accounts]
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
  const account = accountOrNull(jid)
  for (const key of storageKeys(localStorage)) {
    if (key.startsWith(replacedPrefix)) {
      if (allAccounts || (account && accountOrNull(decodedOrNull(key.slice(replacedPrefix.length))) === account)) localStorage.removeItem(key)
    } else if (allAccounts && key.startsWith(legacyPrefix)) localStorage.removeItem(key)
  }
  if (!allAccounts && account) localStorage.removeItem(legacyKey(account))
}

/**
 * Keep the exact name the login prefill held when a sign-in under another
 * name replaces it, for Windows alone: it finds a saved sign-in only under
 * the name it was saved with, which the prefill alone held, so a later
 * explicit erase names it from here (knownLoginAccounts) until its account's
 * local data is cleared. The other keychains list their items.
 */
export function retainReplacedLogin(nextJid: string): void {
  const replaced = localStorage.getItem(LAST_LOGIN_JID)
  if (replaced && replaced !== nextJid && accountOrNull(replaced)) {
    localStorage.setItem(replacedPrefix + encodeURIComponent(replaced), '')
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
