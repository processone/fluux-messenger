/**
 * Keychain utilities for storing credentials securely
 * Uses the native OS keychain through Tauri commands (macOS and iOS Keychain, Windows Credential Manager, etc.)
 */

// Note: invoke is imported dynamically inside functions to avoid loading Tauri APIs in web mode

import { platform } from '@/platform'
import { knownLoginAccounts } from '@/utils/loginMinimum'

export interface StoredCredentials {
  jid: string
  password: string
  server: string | null
}

export interface DeleteCredentialsOptions {
  /**
   * Force a keychain deletion attempt even when the local "has credentials" flag
   * is missing. Useful for full data wipes where localStorage may be cleared first.
   * On macOS, explicit erase also retries a cached startup denial once.
   */
  force?: boolean
  /** Only explicit macOS logout gets time to answer old-item authorization. */
  purpose?: 'logout'
  /**
   * Accounts whose sign-ins to erase beside those the keychain finds, read
   * before a full wipe removed the local data naming them.
   */
  accounts?: string[]
}

// Flag to track if credentials exist without triggering keychain prompt
const STORAGE_KEY_HAS_CREDENTIALS = 'xmpp-has-saved-credentials'
// The request time of a save not yet confirmed: the keychain may hold a
// sign-in the flag above does not count yet. A reload or quit can end this
// page while the native save goes on, so the next erase reads this.
const STORAGE_KEY_SAVE_UNCONFIRMED = 'xmpp-credential-save-unconfirmed'
// An erase the keychain has not confirmed yet, as a PendingErase. A failure,
// a deadline or a reload leaves it, and each later erase reaches the keychain
// with its request time, in the strongest mode asked for, until one succeeds.
// Unlike the flag above, it never makes the login form read the keychain.
const STORAGE_KEY_ERASE_PENDING = 'xmpp-credential-erase-pending'
// The latest request time handed out. The native commands outlive a desktop
// page reload and order changes by these times, so a page after a reload, or
// a clock set back, must not hand out an earlier one.
const STORAGE_KEY_REQUEST_ORDER = 'xmpp-credential-order'
const KEYCHAIN_DELETE_TIMEOUT_MS = 2500
const MACOS_LOGOUT_AUTHORIZATION_TIMEOUT_MS = 120_000

/**
 * Starts a native credential error raised because the keychain could not be
 * reached: locked, its unlock prompt dismissed, or (Linux) no Secret Service
 * running. Set by the desktop credential commands outside macOS
 * (`credential_error` in `src-tauri/src/main.rs`).
 */
const KEYCHAIN_UNAVAILABLE_PREFIX = 'keychain-unavailable:'

// Set once this launch could not reach the keychain. Later reads in the same
// launch answer null without asking again, so a locked keyring prompts once
// per launch instead of again when the login form opens. A save that reaches
// the keychain clears it.
let keychainUnavailableThisLaunch = false

/** Reset the per-launch keychain state between tests. */
export function resetKeychainLaunchStateForTesting(): void {
  keychainUnavailableThisLaunch = false
  latestSave = Promise.resolve()
  lastRequestedAt = 0
  latestEraseRequestedAt = 0
  latestSaveRequestedAt = 0
}

// The native commands apply saves and erases in the order of these times,
// whichever reaches the keychain first: a save a reload or a deadline left
// behind cannot land after a later logout, and a logout cannot erase a
// sign-in saved after it. Strictly increasing, across reloads too.
let lastRequestedAt = 0
let latestEraseRequestedAt = 0
let latestSaveRequestedAt = 0

function requestTime(): number {
  const kept = Number(localStorage.getItem(STORAGE_KEY_REQUEST_ORDER))
  const floor = Math.max(lastRequestedAt, Number.isSafeInteger(kept) ? kept : 0)
  lastRequestedAt = Math.max(Date.now(), floor + 1)
  localStorage.setItem(STORAGE_KEY_REQUEST_ORDER, String(lastRequestedAt))
  return lastRequestedAt
}

/**
 * An erase asked for and not yet confirmed. Its request time goes with it to
 * every caller that asks again, so a retry spares a sign-in saved after the
 * logout. Its accounts are those the device remembered when it was asked,
 * which a full wipe can remove from local data before the erase runs.
 */
interface PendingErase {
  mode: 'force' | 'logout'
  at: number
  accounts: string[]
}

function readPendingErase(): PendingErase | null {
  try {
    const { mode, at, accounts } = JSON.parse(localStorage.getItem(STORAGE_KEY_ERASE_PENDING) ?? 'null') ?? {}
    if ((mode === 'force' || mode === 'logout') && Number.isSafeInteger(at) && Array.isArray(accounts)) {
      return { mode, at, accounts: accounts.filter((account: unknown) => typeof account === 'string') }
    }
  } catch {
    // Unreadable: mayHoldCredentials still counts it, and the erase replaces it.
  }
  return null
}

function writePendingErase(pending: PendingErase): void {
  localStorage.setItem(STORAGE_KEY_ERASE_PENDING, JSON.stringify(pending))
}

function isKeychainUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.startsWith(KEYCHAIN_UNAVAILABLE_PREFIX)
}

/**
 * Check if credentials might be saved (without triggering keychain prompt)
 * This allows showing the login form immediately on first run
 */
export function hasSavedCredentials(): boolean {
  return localStorage.getItem(STORAGE_KEY_HAS_CREDENTIALS) === 'true'
}

// The latest keychain save, settled either way (see credentialSaveSettled).
let latestSave: Promise<unknown> = Promise.resolve()

/**
 * Resolves once the latest keychain save has finished, whether it worked or
 * not; `hasSavedCredentials()` then says whether a password is saved.
 *
 * The login form saves the password ("Remember me") when the server accepts
 * the sign-in, and that save can still be running when a password change is
 * accepted: waiting for it lets the new password replace the old one, instead
 * of the old one landing last.
 */
export async function credentialSaveSettled(): Promise<void> {
  await latestSave
}

/**
 * Save credentials to the OS keychain (native apps only)
 */
export function saveCredentials(
  jid: string,
  password: string,
  server: string | null
): Promise<void> {
  latestSaveRequestedAt = requestTime()
  const save = writeCredentials(jid, password, server, latestSaveRequestedAt)
  latestSave = save.catch(() => {})
  return save
}

async function writeCredentials(
  jid: string,
  password: string,
  server: string | null,
  requestedAt: number
): Promise<void> {
  if (!platform().nativeKeychain) {
    console.warn('Keychain storage is only available in the native apps')
    return
  }

  console.log('[Fluux] Keychain: saving credentials')
  localStorage.setItem(STORAGE_KEY_SAVE_UNCONFIRMED, String(requestedAt))
  const { invoke } = await import('@tauri-apps/api/core')
  // False when a later erase, or a later save of this account, already ran.
  const saved = await invoke<boolean>('save_credentials', { jid, password, server, requestedAt })
  // Set flag so we know to check keychain on next launch, unless an erase
  // asked for since removes this save or already has.
  if (saved && latestEraseRequestedAt < requestedAt) {
    localStorage.setItem(STORAGE_KEY_HAS_CREDENTIALS, 'true')
  }
  if (localStorage.getItem(STORAGE_KEY_SAVE_UNCONFIRMED) === String(requestedAt)) {
    localStorage.removeItem(STORAGE_KEY_SAVE_UNCONFIRMED)
  }
  keychainUnavailableThisLaunch = false
  console.log(saved ? '[Fluux] Keychain: credentials saved' : '[Fluux] Keychain: save overtaken by a later change')
}

/**
 * Stop using the saved password, without asking the keychain again.
 *
 * For when a new password could not be saved over it: the keychain then still
 * holds the old password, which no longer signs in. With the flag cleared,
 * startup and the login form no longer read it, so nothing tries it; the next
 * successful save replaces it.
 */
export function forgetStaleSavedCredentials(): void {
  localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
}

/**
 * Get credentials from the OS keychain (native apps only)
 * Returns null if no credentials are stored or if no keychain is available
 */
export async function getCredentials(): Promise<StoredCredentials | null> {
  if (!platform().nativeKeychain) {
    return null
  }
  if (keychainUnavailableThisLaunch) {
    console.log('[Fluux] Keychain: unavailable earlier in this launch, not asking again')
    return null
  }

  try {
    console.log('[Fluux] Keychain: loading credentials')
    const { invoke } = await import('@tauri-apps/api/core')
    const result = await invoke<StoredCredentials | null>('get_credentials')
    // If credentials were expected but not found, clear the flag to stay in sync
    if (result === null) {
      console.log('[Fluux] Keychain: no credentials found, clearing flag')
      localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
    } else {
      console.log('[Fluux] Keychain: credentials loaded')
    }
    return result
  } catch (error) {
    if (isKeychainUnavailable(error)) {
      // A locked or missing keychain says nothing about what it holds: keep
      // the flag so a later launch with the keychain available signs in.
      keychainUnavailableThisLaunch = true
      console.warn('[Fluux] Keychain: unavailable, keeping saved credentials for a later launch:', error)
      return null
    }
    console.error('[Fluux] Keychain: failed to get credentials:', error)
    // Clear flag on error to prevent repeated failed attempts
    localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
    return null
  }
}

function mayHoldCredentials(): boolean {
  return localStorage.getItem(STORAGE_KEY_HAS_CREDENTIALS) === 'true'
    || localStorage.getItem(STORAGE_KEY_SAVE_UNCONFIRMED) !== null
    || localStorage.getItem(STORAGE_KEY_ERASE_PENDING) !== null
}

/**
 * Commit an explicit erase (logout, or a sign-in with Remember me unticked)
 * before this page reaches it. The keychain is asked even when this page
 * knows of no save, since an earlier version may have left one. On desktop,
 * logout opens the login form, whose reload can end this page first; the
 * form's own erase after logout then runs with this erase's order and mode.
 */
export function markCredentialErasePending(options: Pick<DeleteCredentialsOptions, 'force'> = {}): void {
  if (!platform().nativeKeychain) return
  const pending = readPendingErase()
  const at = requestTime()
  latestEraseRequestedAt = at
  writePendingErase({
    mode: options.force === true || pending?.mode === 'force' ? 'force' : 'logout',
    at,
    accounts: [...new Set([...(pending?.accounts ?? []), ...knownLoginAccounts()])],
  })
}

/**
 * Delete every saved sign-in from the OS keychain (native apps only).
 * Skips the keychain call if no save was started and no erase is pending,
 * avoiding unnecessary macOS auth dialogs. A pending erase keeps its request
 * time. An erase that fails or outlasts its deadline stays pending; its
 * native call goes on after the deadline.
 */
export async function deleteCredentials(options: DeleteCredentialsOptions = {}): Promise<void> {
  const { purpose } = options
  const host = platform()
  const pending = readPendingErase()
  const force = options.force === true || pending?.mode === 'force'
  const timeoutMs = purpose === 'logout' && host.shell === 'desktop' && host.os === 'macos'
    ? MACOS_LOGOUT_AUTHORIZATION_TIMEOUT_MS
    : KEYCHAIN_DELETE_TIMEOUT_MS

  if (!host.nativeKeychain || (!mayHoldCredentials() && !force)) {
    localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
    console.log('[Fluux] Keychain: delete skipped (no credentials flag, not Tauri, or not forced)')
    return
  }
  const requestedAt = pending?.at ?? requestTime()
  latestEraseRequestedAt = Math.max(latestEraseRequestedAt, requestedAt)
  const accounts = [...new Set([...(pending?.accounts ?? []), ...(options.accounts ?? []), ...knownLoginAccounts()])]
  writePendingErase({ mode: force ? 'force' : 'logout', at: requestedAt, accounts })
  // Whatever the keychain answers, nothing reads a password this erase was
  // asked to remove. A save asked for after it stays counted.
  if (latestSaveRequestedAt < requestedAt) localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)

  try {
    console.log('[Fluux] Keychain: deleting credentials')
    const { invoke } = await import('@tauri-apps/api/core')

    const erase = force
      ? invoke('delete_credentials', { force: true, requestedAt, accounts })
      : invoke('delete_credentials', { requestedAt, accounts })
    const deleteOp = erase.then(
      () => {
        // Saves asked for before this erase went with it. An erase asked for
        // since then, or in a stronger mode, confirms itself.
        const unconfirmed = Number(localStorage.getItem(STORAGE_KEY_SAVE_UNCONFIRMED))
        if (unconfirmed <= requestedAt) localStorage.removeItem(STORAGE_KEY_SAVE_UNCONFIRMED)
        const still = readPendingErase()
        if (still?.at === requestedAt && (force || still.mode === 'logout')) {
          localStorage.removeItem(STORAGE_KEY_ERASE_PENDING)
        }
        return { ok: true as const }
      },
      (error) => ({ ok: false as const, error })
    )

    const timeoutSentinel = Symbol('keychain-delete-timeout')
    const result = await Promise.race([
      deleteOp,
      new Promise<typeof timeoutSentinel>((resolve) => {
        setTimeout(() => resolve(timeoutSentinel), timeoutMs)
      }),
    ])

    if (result === timeoutSentinel) {
      throw new Error(`delete_credentials timed out after ${timeoutMs}ms`)
    }

    if (!result.ok) {
      throw result.error
    }

    console.log('[Fluux] Keychain: credentials deleted')
  } catch (error) {
    console.error('[Fluux] Keychain: failed to delete credentials; the next erase tries again:', error)
  }
}
