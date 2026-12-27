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
// An erase this page recorded that the app has not confirmed: the record may
// never have reached it, or reached it without being kept across a restart.
const STORAGE_KEY_UNCONFIRMED_ERASE = 'xmpp-unconfirmed-credential-erase'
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
 * and by this page while the app has not confirmed an erase record.
 */
const EARLIER_ERASE_PENDING_PREFIX = 'earlier-erase-pending:'

// Set once this launch could not reach the keychain. Later reads in the same
// launch answer null without asking again, so a locked keyring prompts once
// per launch instead of again when the login form opens. A save that reaches
// the keychain clears it.
let keychainUnavailableThisLaunch = false

// Erases this page asked for. A save asked for before one of them never
// counts as remembered, even when its native answer arrives after the erase's.
let erasesAsked = 0

// The ids of the saves asked for that the app has not answered yet. The app
// orders saves and erases as their messages arrive, and separate messages can
// arrive in any order, so a later save or erase record names these: one of
// them arriving after it saves nothing.
const unansweredSaves = new Set<string>()

// The most ids one message names as overtaken (`OVERTAKEN_IDS` in
// `src-tauri/src/credentials.rs`).
const OVERTAKEN_IDS = 32

// The send of the latest erase record, while it runs: confirming that record
// waits for it, and sends the record again only if it failed.
let recordSending: { id: string; confirmed: Promise<boolean> } | null = null

/** Reset the per-launch keychain state between tests. */
export function resetKeychainLaunchStateForTesting(): void {
  keychainUnavailableThisLaunch = false
  latestSave = Promise.resolve()
  unansweredSaves.clear()
  recordSending = null
  erasesAsked = 0
}

/**
 * The arguments of `record_credential_erase`. The app records each id once:
 * this page sends a record again until it sees it confirmed, also after a
 * reload or a restart, by which time a later save may have landed.
 * `overtakes` names the saves asked for before it that had no answer yet and
 * the unconfirmed record it replaces, with what that one named: the app
 * takes nothing from one of them that reaches it after this one.
 */
interface EraseRecord {
  id: string
  explicit: boolean
  accounts: string[]
  overtakes: string[]
}

function keepUnconfirmed(record: EraseRecord): void {
  localStorage.setItem(STORAGE_KEY_UNCONFIRMED_ERASE, JSON.stringify(record))
}

function unconfirmedErase(): EraseRecord | null {
  const kept = localStorage.getItem(STORAGE_KEY_UNCONFIRMED_ERASE)
  if (kept === null) return null
  let parsed: Partial<EraseRecord> = {}
  try {
    const value: unknown = JSON.parse(kept)
    if (value !== null && typeof value === 'object') parsed = value as Partial<EraseRecord>
  } catch {
    // Unreadable, it still marks an erase: one with no accounts reaches the
    // keychain's own list of sign-ins.
  }
  const record: EraseRecord = {
    id: typeof parsed.id === 'string' && parsed.id !== '' ? parsed.id : crypto.randomUUID(),
    explicit: parsed.explicit === true,
    accounts: Array.isArray(parsed.accounts) ? parsed.accounts.filter((account) => typeof account === 'string') : [],
    overtakes: Array.isArray(parsed.overtakes) ? parsed.overtakes.filter((id) => typeof id === 'string').slice(0, OVERTAKEN_IDS) : [],
  }
  // Kept with the id it is sent under, so sending it again repeats that id.
  if (record.id !== parsed.id) keepUnconfirmed(record)
  return record
}

function withinDeadline<T>(work: Promise<T>, timeoutMs: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(late), timeoutMs) })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

/**
 * Sends an erase record, kept as unconfirmed beforehand, to the app; true once
 * the app confirms it within the keychain deadline. A failure, or an answer
 * after the deadline, leaves it unconfirmed for the next save, read or erase
 * to send again; a confirmation after the deadline still settles it, unless a
 * newer record, with an id of its own, replaced it.
 */
function sendEraseRecord(record: EraseRecord): Promise<boolean> {
  const recording = (async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('record_credential_erase', { ...record })
  })().then(
    () => {
      if (unconfirmedErase()?.id === record.id) {
        localStorage.removeItem(STORAGE_KEY_UNCONFIRMED_ERASE)
      }
      return true
    },
    (error) => {
      console.error('[Fluux] Keychain: failed to record the erase; the next save, read or erase sends it again:', error)
      return false
    },
  )
  const confirmed = withinDeadline(recording, KEYCHAIN_DELETE_TIMEOUT_MS, false)
  const sending = { id: record.id, confirmed }
  recordSending = sending
  void confirmed.finally(() => { if (recordSending === sending) recordSending = null })
  return confirmed
}

/**
 * Has the app confirm the erase record left unconfirmed when this is called,
 * before anything else reaches the saved sign-in: the app orders a save after
 * it only if it arrives first. Waits for its send if one still runs, and
 * sends it again unless that send confirmed it. True when the app confirmed
 * it, or none was left.
 */
async function confirmUnconfirmedErase(): Promise<boolean> {
  const unconfirmed = unconfirmedErase()
  if (unconfirmed === null) return true
  if (recordSending?.id === unconfirmed.id && (await recordSending.confirmed)) return true
  return sendEraseRecord(unconfirmed)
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
  const id = crypto.randomUUID()
  const overtakes = [...unansweredSaves].slice(-OVERTAKEN_IDS)
  unansweredSaves.add(id)
  console.log('[Fluux] Keychain: saving credentials')
  try {
    // Only an erase recorded before this save was asked for: one asked for
    // after it names it, and removes it.
    if (!(await confirmUnconfirmedErase())) {
      throw new Error(`${EARLIER_ERASE_PENDING_PREFIX}the app has not confirmed an earlier erase of the saved sign-in`)
    }
    const { invoke } = await import('@tauri-apps/api/core')
    // The app orders this save after every erase asked for before it, and an
    // erase asked for after it removes it: false when that erase, or a later
    // save, already took its place.
    const saved = await invoke<boolean>('save_credentials', { id, overtakes, jid, password, server })
    // Set flag so we know to check keychain on next launch
    if (saved && erasesAsked === erasesBefore) localStorage.setItem(STORAGE_KEY_HAS_CREDENTIALS, 'true')
    keychainUnavailableThisLaunch = false
    console.log(saved ? '[Fluux] Keychain: credentials saved' : '[Fluux] Keychain: save overtaken by a later change')
  } finally {
    unansweredSaves.delete(id)
  }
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
    if (!(await confirmUnconfirmedErase())) {
      console.warn('[Fluux] Keychain: an erase is not confirmed yet, loading no saved sign-in')
      return null
    }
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
 * every save asked for before it, even one whose answer never comes. The
 * keychain is reached even when this page knows of no save, since an earlier
 * version may have left one. Sends it at once and returns without waiting for
 * the app, whose answer counts against the deadline of the deleteCredentials
 * that follows; an erase the app does not confirm is sent again before the
 * next save, read or erase, and until the app confirms it, nothing is saved
 * or read.
 */
export async function markCredentialErasePending(options: CredentialEraseOptions = {}): Promise<void> {
  if (!platform().nativeKeychain) return
  erasesAsked += 1
  // Nothing reads a password this erase removes, whatever the keychain answers.
  localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
  const unconfirmed = unconfirmedErase()
  const record: EraseRecord = {
    id: crypto.randomUUID(),
    explicit: options.force === true || unconfirmed?.explicit === true,
    // A keychain that cannot list its items (Windows) finds the sign-ins of
    // these accounts, which a full wipe removes from local data next.
    accounts: [...new Set([...(unconfirmed?.accounts ?? []), ...knownLoginAccounts()])],
    overtakes: [...new Set([
      ...unansweredSaves,
      ...(unconfirmed ? [unconfirmed.id, ...unconfirmed.overtakes] : []),
    ])].slice(0, OVERTAKEN_IDS),
  }
  // Kept before it is sent: a page that ends before the answer leaves it too.
  keepUnconfirmed(record)
  void sendEraseRecord(record)
}

/**
 * Run the erase markCredentialErasePending recorded (native apps only), once
 * the app confirmed its record, sending the record again first if needed.
 * Without one, the app asks nothing of the keychain, avoiding unnecessary
 * macOS auth dialogs; a save still running when it arrives finishes first.
 * An erase that fails or outlasts its deadline stays recorded: the next
 * erase, or the next read of the saved sign-in, runs it. Its native call goes
 * on after the deadline.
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
    const confirmed = confirmUnconfirmedErase()
    const deleteOp = (async () => {
      await confirmed
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('delete_credentials')
    })().then(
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
