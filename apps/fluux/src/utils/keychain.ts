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
  /** Only explicit macOS logout gets time to answer old-item authorization. */
  purpose?: 'logout'
}

export interface CredentialEraseOptions {
  /** A full wipe: on macOS, its erase also retries a cached startup denial once. */
  force?: boolean
}

// Flag to track if credentials exist without triggering keychain prompt
const STORAGE_KEY_HAS_CREDENTIALS = 'xmpp-has-saved-credentials'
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

// Erases this page asked for. A save asked for before one of them never
// counts as remembered, even when its native answer arrives after the erase's.
let erasesAsked = 0

/** Reset the per-launch keychain state between tests. */
export function resetKeychainLaunchStateForTesting(): void {
  keychainUnavailableThisLaunch = false
  latestSave = Promise.resolve()
  erasesAsked = 0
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
  const save = writeCredentials(jid, password, server)
  latestSave = save.catch(() => {})
  return save
}

async function writeCredentials(
  jid: string,
  password: string,
  server: string | null
): Promise<void> {
  if (!platform().nativeKeychain) {
    console.warn('Keychain storage is only available in the native apps')
    return
  }

  const erasesBefore = erasesAsked
  console.log('[Fluux] Keychain: saving credentials')
  const { invoke } = await import('@tauri-apps/api/core')
  // The app orders this save after every erase asked for before it, and an
  // erase asked for after it removes it: false when that erase, or a later
  // save of this account, already took its place.
  const saved = await invoke<boolean>('save_credentials', { jid, password, server })
  // Set flag so we know to check keychain on next launch
  if (saved && erasesAsked === erasesBefore) localStorage.setItem(STORAGE_KEY_HAS_CREDENTIALS, 'true')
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

/**
 * Record an erase of every saved sign-in (logout, or a sign-in with Remember
 * me unticked) before this page reaches the keychain: the app keeps it,
 * across a reload or a restart, until an erase runs it, and orders it after
 * every save asked for before it. The keychain is reached even when this page
 * knows of no save, since an earlier version may have left one.
 */
export async function markCredentialErasePending(options: CredentialEraseOptions = {}): Promise<void> {
  if (!platform().nativeKeychain) return
  erasesAsked += 1
  // Nothing reads a password this erase removes, whatever the keychain answers.
  localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    // A keychain that cannot list its items (Windows) finds the sign-ins of
    // these accounts, which a full wipe removes from local data next.
    await invoke('record_credential_erase', { explicit: options.force === true, accounts: knownLoginAccounts() })
  } catch (error) {
    console.error('[Fluux] Keychain: failed to record the erase:', error)
  }
}

/**
 * Run the erase markCredentialErasePending recorded (native apps only).
 * Without one, the app asks nothing of the keychain, avoiding unnecessary
 * macOS auth dialogs. An erase that fails or outlasts its deadline stays
 * recorded: the next erase, or the next read of the saved sign-in, runs it.
 * Its native call goes on after the deadline.
 */
export async function deleteCredentials(options: DeleteCredentialsOptions = {}): Promise<void> {
  const { purpose } = options
  const host = platform()
  const timeoutMs = purpose === 'logout' && host.shell === 'desktop' && host.os === 'macos'
    ? MACOS_LOGOUT_AUTHORIZATION_TIMEOUT_MS
    : KEYCHAIN_DELETE_TIMEOUT_MS

  if (!host.nativeKeychain) {
    localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
    console.log('[Fluux] Keychain: delete skipped (no native keychain)')
    return
  }

  try {
    console.log('[Fluux] Keychain: deleting credentials')
    const { invoke } = await import('@tauri-apps/api/core')

    const deleteOp = invoke('delete_credentials').then(
      () => ({ ok: true as const }),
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
