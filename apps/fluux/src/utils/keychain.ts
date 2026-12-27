/**
 * Keychain utilities for storing credentials securely
 * Uses the native OS keychain through Tauri commands (macOS and iOS Keychain, Windows Credential Manager,
 * a file sealed with an Android Keystore key, etc.)
 */

// Note: invoke is imported dynamically inside functions to avoid loading Tauri APIs in web mode

import { platform } from '@/platform'
import { savedPasswordKept } from '@/utils/savedPasswordNotice'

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
}

// Flag to track if credentials exist without triggering keychain prompt
const STORAGE_KEY_HAS_CREDENTIALS = 'xmpp-has-saved-credentials'
const KEYCHAIN_DELETE_TIMEOUT_MS = 2500
const MACOS_LOGOUT_AUTHORIZATION_TIMEOUT_MS = 120_000

/**
 * Starts a native credential error raised because the keychain could not be
 * reached: locked, its unlock prompt dismissed, or (Linux) no Secret Service
 * running. Set by the desktop credential commands outside macOS
 * (`credential_error` in `src-tauri/src/main.rs`), and by Android's credential
 * plugin for any read that fails short of finding nothing saved.
 */
const KEYCHAIN_UNAVAILABLE_PREFIX = 'keychain-unavailable:'

// Set once this launch could not reach the keychain. Later reads in the same
// launch answer null without asking again, so a locked keyring prompts once
// per launch instead of again when the login form opens. A save that reaches
// the keychain clears it.
let keychainUnavailableThisLaunch = false

function isKeychainUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.startsWith(KEYCHAIN_UNAVAILABLE_PREFIX)
}

/**
 * Check if credentials might be saved (without triggering keychain prompt)
 * This allows showing the login form immediately on first run
 */
export function hasSavedCredentials(): boolean {
  if (localStorage.getItem(STORAGE_KEY_HAS_CREDENTIALS) !== 'true') return false
  // Android: a save asked before an unticked Remember me sign-in can land after
  // that sign-in's erase gave up waiting, and set the flag again. The choice
  // the sign-in form saved (xmpp-remember-me) still says not to use it.
  return !usesAndroidCredentialStore() || localStorage.getItem('xmpp-remember-me') === 'true'
}

/**
 * Thrown on Android when its native store could not confirm an erase (refused
 * or timed out), so logout and a Remember me opt-out can say the password may
 * still be on the phone.
 */
export class SavedCredentialsNotErasedError extends Error {
  constructor(cause: unknown) {
    super('The saved sign-in could not be confirmed erased', { cause })
  }
}

// Android's store (CredentialStorePlugin.kt) erases without a prompt and
// confirms each erase, unlike a keychain; deleteCredentials relies on both.
function usesAndroidCredentialStore(): boolean {
  const host = platform()
  return host.shell === 'mobile' && host.os === 'android'
}

// Android's saves and erases, each settled either way, chained in the order
// they were asked: an erase then lands after every earlier save and before
// every later one.
let androidStoreQueue: Promise<unknown> = Promise.resolve()

function inAndroidStoreOrder<T>(task: () => Promise<T>): Promise<T> {
  const turn = androidStoreQueue.then(task)
  androidStoreQueue = turn.catch(() => {})
  return turn
}

// The latest keychain save, settled either way (see credentialSaveSettled).
let latestSave: Promise<unknown> = Promise.resolve()

/** Reset the per-launch keychain state between tests. */
export function resetKeychainLaunchStateForTesting(): void {
  keychainUnavailableThisLaunch = false
  androidStoreQueue = Promise.resolve()
  latestSave = Promise.resolve()
  savedPasswordKept.setState(false, true)
}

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
  const save = usesAndroidCredentialStore()
    ? inAndroidStoreOrder(() => writeCredentials(jid, password, server))
    : writeCredentials(jid, password, server)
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

  console.log('[Fluux] Keychain: saving credentials')
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('save_credentials', { jid, password, server })
  // Set flag so we know to check keychain on next launch
  localStorage.setItem(STORAGE_KEY_HAS_CREDENTIALS, 'true')
  keychainUnavailableThisLaunch = false
  savedPasswordKept.setState(false, true)
  console.log('[Fluux] Keychain: credentials saved')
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
 * Delete credentials from the OS keychain (native apps only).
 * Skips the keychain call if no credentials were previously saved,
 * avoiding unnecessary macOS auth dialogs. Android erases whatever the flag
 * says, since its erase shows no prompt and the flag lags a save still
 * running, and rejects with SavedCredentialsNotErasedError when the erase is
 * not confirmed, which also raises the sign-in form's notice
 * (savedPasswordNotice.ts); elsewhere a failure is only logged.
 */
export async function deleteCredentials(options: DeleteCredentialsOptions = {}): Promise<void> {
  const { force = false, purpose } = options
  const host = platform()
  const timeoutMs = purpose === 'logout' && host.shell === 'desktop' && host.os === 'macos'
    ? MACOS_LOGOUT_AUTHORIZATION_TIMEOUT_MS
    : KEYCHAIN_DELETE_TIMEOUT_MS
  const android = usesAndroidCredentialStore()
  // If no credentials were saved, skip the keychain call to avoid unnecessary
  // macOS auth dialogs. Clear the local flag in this skip path to recover from
  // stale local state.
  const hadCredentials = localStorage.getItem(STORAGE_KEY_HAS_CREDENTIALS) === 'true'

  if (!host.nativeKeychain || (!hadCredentials && !force && !android)) {
    localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
    console.log('[Fluux] Keychain: delete skipped (no credentials flag, not Tauri, or not forced)')
    return
  }

  try {
    console.log('[Fluux] Keychain: deleting credentials')
    const erase = async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      return force ? invoke('delete_credentials', { force: true }) : invoke('delete_credentials')
    }
    // Queued before any await, so a save asked after this call waits for it.
    // The flag follows the queue too: a save that finishes after the deadline
    // below sets it again, and this erase clears it after that save. An erase
    // confirmed after that deadline also withdraws the notice it raised.
    const native = android
      ? inAndroidStoreOrder(async () => {
        try {
          await erase()
          savedPasswordKept.setState(false, true)
        } finally {
          localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
        }
      })
      : erase()
    const deleteOp = native.then(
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
    console.error('[Fluux] Keychain: failed to delete credentials:', error)
    if (android) {
      savedPasswordKept.setState(true, true)
      throw new SavedCredentialsNotErasedError(error)
    }
  } finally {
    // Clear the local flag even when native keychain access fails/times out.
    // This prevents the app from repeatedly waiting on a broken keychain backend.
    localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
  }
}
