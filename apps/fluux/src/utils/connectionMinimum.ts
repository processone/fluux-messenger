import { ConnectionError, getBareJid, validateBareJid } from '@fluux/sdk'
import { platform } from '@/platform'
import { nativeStorageReadFailed, persistNativeLocalItem } from './nativeLocalStorage'

const minimumChanged = 'fluux:tls-minimum-changed'
/** Starts each account's saved minimum, followed by its encoded canonical account. */
export const MINIMUM_KEY_PREFIX = 'fluux:tls-minimum:'
export const MINIMUM_STORAGE_ERROR = 'Minimum connection level could not be read: Storage unavailable'
export const MINIMUM_STORAGE_UNAVAILABLE = -2

export function minimumReadFailure(error: unknown): -1 | typeof MINIMUM_STORAGE_UNAVAILABLE {
  return error instanceof Error && error.message === MINIMUM_STORAGE_ERROR ? MINIMUM_STORAGE_UNAVAILABLE : -1
}

export function subscribeConnectionMinimum(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(MINIMUM_KEY_PREFIX)) onChange()
  }
  window.addEventListener(minimumChanged, onChange)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(minimumChanged, onChange)
    window.removeEventListener('storage', onStorage)
  }
}

/** The one spelling of an account that the saved floor, native policy and retirement all key on. */
export function canonicalAccount(jid: string): string {
  const bare = getBareJid(jid.trim()).normalize('NFC').toLowerCase()
  if (!validateBareJid(bare).valid) throw new ConnectionError('Minimum connection level requires a valid account address', 'connection-policy')
  const at = bare.lastIndexOf('@')
  const domain = new URL(`https://${bare.slice(at + 1)}`)
  if (domain.port || domain.username || domain.password || domain.pathname !== '/' || domain.search || domain.hash) {
    throw new ConnectionError('Minimum connection level requires a valid account domain', 'connection-policy')
  }
  return `${bare.slice(0, at)}@${domain.hostname.replace(/\.$/, '')}`
}
function accountKey(jid: string): string {
  return `${MINIMUM_KEY_PREFIX}${encodeURIComponent(canonicalAccount(jid))}`
}

export function readStoredConnectionMinimum(jid: string): number | null {
  const key = accountKey(jid)
  let stored: string | null
  try {
    const storage = localStorage
    if (nativeStorageReadFailed(storage)) throw new Error('Native storage did not load')
    stored = storage.getItem(key)
  } catch {
    throw new ConnectionError(MINIMUM_STORAGE_ERROR, 'connection-policy')
  }
  if (stored === null) return null
  if (!/^[0-3]$/.test(stored)) {
    throw new ConnectionError('Minimum connection level is invalid or unsupported; choose a supported minimum explicitly', 'connection-policy', { settled: true })
  }
  return Number(stored)
}

export function readConnectionMinimum(jid: string): number {
  return readStoredConnectionMinimum(jid) ?? 0
}

export function saveConnectionMinimum(jid: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    throw new ConnectionError('Minimum connection level is invalid or unsupported', 'connection-policy')
  }
  localStorage.setItem(accountKey(jid), String(value))
  window.dispatchEvent(new Event(minimumChanged))
}

interface Retirement {
  /** Retires what the platform holds under the old floor; a rejection refuses the change. */
  begin: (account: string) => Promise<void>
  /** The change has been saved or refused: what `begin` held off may report the saved floor again. */
  end: (account: string) => void
}
let retirement: Retirement | undefined
/** A platform that keeps credentials or snapshots elsewhere registers how to retire them first. */
export function setMinimumRetirement(hook: Retirement | undefined): void { retirement = hook }

const pendingSaves = new Map<string, Promise<void>>()
const failedSaves = new Map<string, number>()
// A refused change leaves saved a floor the person asked to leave, so nothing authenticates under
// it, not even an attempt already started, until a person saves a level or presses Connect.
const refusedChanges = new Set<string>()
const notSaved = 'Minimum connection level was not saved; choose it again before connecting'
// Moves when a change starts and when one is recovered from, so work that began before either
// never authenticates with the floor that is readable afterwards.
const revisions = new Map<string, number>()
function retireStarted(account: string): void { revisions.set(account, (revisions.get(account) ?? 0) + 1) }
export function connectionMinimumRevision(jid: string): number {
  try { return revisions.get(canonicalAccount(jid)) ?? 0 } catch { return 0 }
}
const saveStarted = 'fluux:tls-minimum-saving'

/** Runs `onStart` when a floor change for `jid` begins, before its outcome is known. */
export function subscribeMinimumSaveStart(jid: string, onStart: () => void): () => void {
  let account: string
  try { account = canonicalAccount(jid) } catch { return () => {} }
  const listener = (event: Event) => { if ((event as CustomEvent<string>).detail === account) onStart() }
  window.addEventListener(saveStarted, listener)
  return () => window.removeEventListener(saveStarted, listener)
}

/**
 * Taken when a sign-in starts. The returned function, awaited immediately before connecting,
 * waits out every floor change for the account and rejects if one failed since the sign-in
 * began, so a refused raise never lets the credentials go out under the lower floor.
 */
export function holdForMinimumSaves(jid: string): () => Promise<void> {
  let account: string
  try { account = canonicalAccount(jid) } catch { return async () => {} }
  const failuresBefore = failedSaves.get(account) ?? 0
  return async () => {
    while (pendingSaves.has(account)) await pendingSaves.get(account)
    if ((failedSaves.get(account) ?? 0) !== failuresBefore) {
      throw new Error(notSaved)
    }
  }
}

/** A person pressed Connect: sign in under the saved floor, even after a refused change. */
export function acceptSavedMinimum(jid: string): void {
  try {
    const account = canonicalAccount(jid)
    if (refusedChanges.delete(account)) retireStarted(account)
  } catch { /* the sign-in reports the address */ }
}

/** The floor an authentication may use now: during and after an unsaved change there is none. */
export function connectionMinimumForSignIn(jid: string): number {
  const account = canonicalAccount(jid)
  if (pendingSaves.has(account)) {
    throw new Error('Minimum connection level is being saved; connect again once it is')
  }
  if (refusedChanges.has(account)) throw new ConnectionError(notSaved, 'connection-policy', { settled: true })
  return readConnectionMinimum(jid)
}

/**
 * Applies a floor chosen in the interface. Whatever the platform holds under the old floor is
 * retired first, and a retirement that cannot be confirmed refuses the change, so the new floor
 * never takes effect while an older authority can still act. Meanwhile, and after a refusal,
 * `connectionMinimumForSignIn` refuses every authentication; `holdForMinimumSaves` holds the form.
 */
export function commitConnectionMinimum(jid: string, value: number): Promise<void> {
  let account: string
  try { account = canonicalAccount(jid) } catch (error) { return Promise.reject(error) }
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    return Promise.reject(new Error('Minimum connection level is invalid or unsupported'))
  }
  const previous = pendingSaves.get(account)
  let tracked: Promise<void> | undefined = undefined
  const run: Promise<void> = (async () => {
    await previous
    try {
      await retirement?.begin(account)
      if (platform().nativeLocalStorage) {
        await persistNativeLocalItem(localStorage, accountKey(account), String(value))
        window.dispatchEvent(new Event(minimumChanged))
      } else {
        saveConnectionMinimum(jid, value)
      }
      refusedChanges.delete(account)
      retireStarted(account)
    } catch (error) {
      refusedChanges.add(account)
      failedSaves.set(account, (failedSaves.get(account) ?? 0) + 1)
      throw error
    } finally {
      // Cleared before the caller hears the outcome, so its reconnect can authenticate at once.
      if (pendingSaves.get(account) === tracked) pendingSaves.delete(account)
      retirement?.end(account)
    }
  })()
  tracked = run.catch(() => {})
  pendingSaves.set(account, tracked)
  retireStarted(account)
  window.dispatchEvent(new CustomEvent(saveStarted, { detail: account }))
  return run
}

export function connectionMinimumForDisplay(jid: string): number {
  // No level can be saved for an address the floor cannot key, so none is shown as broken; the
  // sign-in refusal asks for the address to be corrected instead.
  try { canonicalAccount(jid) } catch { return 0 }
  try { return readConnectionMinimum(jid) } catch (error) { return minimumReadFailure(error) }
}

/** Test-only: tests that share this module start with no change pending, failed or refused. */
export function resetConnectionMinimumForTesting(): void {
  retirement = undefined
  pendingSaves.clear()
  failedSaves.clear()
  refusedChanges.clear()
  revisions.clear()
}
