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
  /**
   * The erase the same action recorded: its wait comes off this deadline, so
   * the two hold that action no longer than the deadline.
   */
  recorded?: CredentialErase
}

/** What recording an erase came to. */
export interface CredentialErase {
  /** Whether the app answered that it recorded the erase. True where there is no keychain. */
  kept: boolean
  /** How long recording waited, at most one keychain deadline. */
  waitedMs: number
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

/**
 * Starts the error of a save refused because an erase asked for before it has
 * not finished: no password is saved until every older one is erased. Set by
 * the app (`EARLIER_ERASE_PENDING_PREFIX` in `src-tauri/src/credentials.rs`)
 * and by this page while the app has not answered an erase record.
 */
const EARLIER_ERASE_PENDING_PREFIX = 'earlier-erase-pending:'

// Set once this launch could not reach the keychain. Later reads in the same
// launch answer null without asking again, so a locked keyring prompts once
// per launch instead of again when the login form opens. A save that reaches
// the keychain clears it.
let keychainUnavailableThisLaunch = false

function drawPageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// The app orders this page's saves and erases by this id and the place each
// takes among them; a reload draws a new id.
let page = drawPageId()

// The place of the latest save or erase this page asked for, in the order its
// callers asked.
let asked = 0

// Erases this page asked for. A save asked for before one of them never
// counts as remembered, even when its native answer arrives after the erase's.
let erasesAsked = 0

// Settles once the app answered the latest erase record this page sent, or
// refused it: a save asked for after that erase waits for it, since a record
// reaching the app after the save would erase it.
let latestRecord: Promise<unknown> = Promise.resolve()

// Whether the app answered that it recorded the latest erase this page asked
// for. Until it does, that erase may never run.
let latestRecordKept = true

/** Reset the per-launch keychain state between tests. */
export function resetKeychainLaunchStateForTesting(): void {
  keychainUnavailableThisLaunch = false
  latestSave = Promise.resolve()
  page = drawPageId()
  asked = 0
  erasesAsked = 0
  latestRecord = Promise.resolve()
  latestRecordKept = true
}

function withinDeadline<T>(work: Promise<T>, timeoutMs: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(late), timeoutMs) })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isKeychainUnavailable(error: unknown): boolean {
  return errorMessage(error).startsWith(KEYCHAIN_UNAVAILABLE_PREFIX)
}

/**
 * Whether a save failed because an erase asked for before it, such as of a
 * password an earlier version or another account left, has not finished: the
 * next save, read or erase tries that erase again.
 */
export function isEarlierErasePending(error: unknown): boolean {
  return errorMessage(error).startsWith(EARLIER_ERASE_PENDING_PREFIX)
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
  const recordBefore = latestRecord
  asked += 1
  const seq = asked
  console.log('[Fluux] Keychain: saving credentials')
  const settled = await withinDeadline(recordBefore.then(() => true), KEYCHAIN_DELETE_TIMEOUT_MS, false)
  if (!settled) {
    throw new Error(`${EARLIER_ERASE_PENDING_PREFIX}the app has not answered an earlier erase record`)
  }
  const { invoke } = await import('@tauri-apps/api/core')
  // False when this page recorded an erase asked for after it first.
  const saved = await invoke<boolean>('save_credentials', { page, seq, jid, password, server })
  // Set flag so we know to check keychain on next launch
  if (saved && erasesAsked === erasesBefore) localStorage.setItem(STORAGE_KEY_HAS_CREDENTIALS, 'true')
  keychainUnavailableThisLaunch = false
  console.log(saved ? '[Fluux] Keychain: credentials saved' : '[Fluux] Keychain: save overtaken by a later erase')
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
 * me unticked) before this page reaches the keychain: the app keeps it while
 * it runs, starts it, and runs it again on the next save, read or erase until
 * it succeeds, also after a reload of this page, though not after the app
 * quits. A save this page asked for before it writes nothing, whenever it
 * reaches the app. The keychain is reached even when this page knows of no
 * save, since an earlier version may have left one. Waits, within the
 * keychain deadline, for the app to answer; the deleteCredentials of the same
 * action takes that wait off its own deadline.
 */
export async function markCredentialErasePending(options: CredentialEraseOptions = {}): Promise<CredentialErase> {
  if (!platform().nativeKeychain) return { kept: true, waitedMs: 0 }
  // Elapsed time on a clock no correction of the date moves, so one deadline holds.
  const started = performance.now()
  asked += 1
  erasesAsked += 1
  const erase = erasesAsked
  // Nothing reads a password this erase removes, whatever the keychain answers.
  localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
  const record = {
    explicit: options.force === true,
    // A keychain that cannot list its items (Windows) finds the sign-ins of
    // these accounts, which a full wipe removes from local data next.
    accounts: knownLoginAccounts(),
    page,
    seq: asked,
  }
  const answered = import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('record_credential_erase', record))
    .then(
      () => true,
      (error: unknown) => {
        console.error('[Fluux] Keychain: the app did not record the erase:', error)
        return false
      },
    )
  latestRecord = answered
  latestRecordKept = false
  // An answer after the deadline still counts: the app starts the erase then.
  void answered.then((kept) => {
    if (erase === erasesAsked) latestRecordKept = kept
  })
  const kept = await withinDeadline(answered, KEYCHAIN_DELETE_TIMEOUT_MS, false)
  return { kept, waitedMs: performance.now() - started }
}

/**
 * Run the erase markCredentialErasePending recorded (native apps only). With
 * no erase recorded, the app asks nothing of the keychain, avoiding
 * unnecessary macOS auth dialogs; a save still running when it arrives
 * finishes first. An erase that fails or outlasts its deadline stays
 * recorded while the app runs: the next erase, or the next read of the saved
 * sign-in, runs it. Its native call goes on after the deadline. Resolves,
 * once this attempt is over, to whether the latest erase this page asked for
 * is done; when it is not, a password it removes may stay until a later
 * attempt.
 */
export async function deleteCredentials(options: DeleteCredentialsOptions = {}): Promise<boolean> {
  const { purpose, recorded } = options
  const host = platform()
  const deadlineMs = purpose === 'logout' && host.shell === 'desktop' && host.os === 'macos'
    ? MACOS_LOGOUT_AUTHORIZATION_TIMEOUT_MS
    : KEYCHAIN_DELETE_TIMEOUT_MS
  const timeoutMs = Math.max(0, deadlineMs - (recorded?.waitedMs ?? 0))

  if (!host.nativeKeychain) {
    localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
    console.log('[Fluux] Keychain: delete skipped (no native keychain)')
    return true
  }
  // Without its record, the app has no erase to run: asking it to would
  // report an erase that did not happen.
  if (recorded && !recorded.kept) {
    console.error('[Fluux] Keychain: the app did not record the erase, so it may not run')
    return false
  }

  // The saved-sign-in flag stays as markCredentialErasePending left it: a
  // save asked for after that erase may have set it again since.
  let erased = false
  try {
    console.log('[Fluux] Keychain: deleting credentials')
    const erasing = import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('delete_credentials'))
      .then(() => true)
    erased = await withinDeadline(erasing, timeoutMs, false)
    if (!erased) throw new Error(`delete_credentials timed out after ${timeoutMs}ms`)
    console.log('[Fluux] Keychain: credentials deleted')
  } catch (error) {
    console.error('[Fluux] Keychain: failed to delete credentials; the next erase tries again:', error)
  }
  return erased && latestRecordKept
}
