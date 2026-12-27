/**
 * Keychain utilities for storing credentials securely
 * Uses the native OS keychain through Tauri commands (macOS and iOS Keychain, Windows Credential Manager, etc.)
 */

// Note: invoke is imported dynamically inside functions to avoid loading Tauri APIs in web mode

import { platform } from '@/platform'
import { knownLoginAccounts } from '@/utils/loginMinimum'
import { keepsNativeLocalWrites, storeNativeLocalWrites } from '@/utils/nativeLocalStorage'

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
  /**
   * Whether the erase outlasts this page: the app confirmed its record or, on
   * iPhone, native storage stored this page's copy, which is sent again after
   * a restart. True where there is no keychain.
   */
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
// An erase this page recorded that the app has not confirmed: the record may
// never have reached it, or reached it without being kept across a restart.
const STORAGE_KEY_UNCONFIRMED_ERASE = 'xmpp-unconfirmed-credential-erase'
// The id of the latest erase this page, or one before a reload or restart,
// asked for. Every save and erase request names it: the app refuses one that
// does not name the latest erase it recorded, since its page asked for it
// before that erase.
const STORAGE_KEY_LATEST_ERASE = 'xmpp-latest-credential-erase'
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

/**
 * Starts the error of a save or erase request the app refused because it
 * recorded an erase the request did not name; that erase's id follows. Set by
 * the app (`LATER_ERASE_PREFIX` in `src-tauri/src/credentials.rs`).
 */
const LATER_ERASE_PREFIX = 'later-erase:'

// Set once this launch could not reach the keychain. Later reads in the same
// launch answer null without asking again, so a locked keyring prompts once
// per launch instead of again when the login form opens. A save that reaches
// the keychain clears it.
let keychainUnavailableThisLaunch = false

// Erases this page asked for. A save asked for before one of them never
// counts as remembered, even when its native answer arrives after the erase's.
let erasesAsked = 0

// The erase record this page asked for that neither the app confirmed nor
// native storage stored (see CredentialErase), until the app confirms it.
let unkeptErase: string | null = null

// This page's number, once asked for (see beginCredentialPage).
let pageNumber: Promise<number | undefined> | undefined

// The place of the latest save or erase this page asked for among its own,
// in the order its callers asked: an erase leaves an entry a save asked for
// after it wrote.
let asked = 0

// The erase record this page asked for without a number, which it sends
// again without one, as asked for now.
let askedWithoutNumber: string | null = null

/** Reset the per-launch keychain state between tests. */
export function resetKeychainLaunchStateForTesting(): void {
  keychainUnavailableThisLaunch = false
  latestSave = Promise.resolve()
  erasesAsked = 0
  unkeptErase = null
  pageNumber = undefined
  asked = 0
  askedWithoutNumber = null
}

/**
 * Asks the app for this page's number, later than every page's before it,
 * also across restarts, as the app starts: every save and erase record this
 * page asks for carries it, with its place among this page's requests. A
 * record a page keeps can reach the app after a save asked for after it,
 * whose entry that record then leaves. Without a number, which the app
 * cannot give when it cannot keep it, a request is ordered when it arrives,
 * and an erase this page keeps is no safe handoff across a restart.
 */
export function beginCredentialPage(): void {
  if (!platform().nativeKeychain || pageNumber !== undefined) return
  pageNumber = import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke<number>('begin_credential_page'))
    .catch((error: unknown) => {
      console.error('[Fluux] Keychain: the app gave this page no number:', error)
      return undefined
    })
}

/**
 * The arguments of `record_credential_erase`. The app records each id once:
 * this page sends a record again until it sees it confirmed, also after a
 * reload or a restart, by which time a later save may have landed.
 */
interface EraseRecord {
  id: string
  explicit: boolean
  accounts: string[]
  /** The latest erase this page knew of when it asked for this one. */
  after: string | null
  /** The erase the app named when it refused this record, which came before it. */
  follows?: string
  /**
   * The number of the page that asked for it (see beginCredentialPage); 0
   * for one sent again from a page without a number, which leaves every
   * entry a numbered page saved.
   */
  page?: number
  /** Its place among its page's requests. */
  seq?: number
}

/** The number of this page, waiting for it at most `timeoutMs`. */
function pageWithin(timeoutMs: number): Promise<number | undefined> {
  return pageNumber === undefined ? Promise.resolve(undefined) : withinDeadline(pageNumber, timeoutMs, undefined)
}

function keepUnconfirmed(record: EraseRecord): void {
  localStorage.setItem(STORAGE_KEY_UNCONFIRMED_ERASE, JSON.stringify(record))
}

function latestErase(): string | null {
  return localStorage.getItem(STORAGE_KEY_LATEST_ERASE)
}

/** The erase a refused request did not name, or null for any other error. */
function laterErase(error: unknown): string | null {
  const message = errorMessage(error)
  return message.startsWith(LATER_ERASE_PREFIX) ? message.slice(LATER_ERASE_PREFIX.length) : null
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
  const keptId = typeof parsed.id === 'string' && parsed.id !== '' ? parsed.id : null
  const record: EraseRecord = {
    id: keptId ?? crypto.randomUUID(),
    explicit: parsed.explicit === true,
    accounts: Array.isArray(parsed.accounts) ? parsed.accounts.filter((account) => typeof account === 'string') : [],
    after: keptId === null ? latestErase() : typeof parsed.after === 'string' ? parsed.after : null,
    ...(keptId !== null && typeof parsed.follows === 'string' ? { follows: parsed.follows } : {}),
    ...keptPlace(keptId, parsed),
  }
  if (keptId === null) {
    // Kept with the id it is sent under, so sending it again repeats that id,
    // and as the latest erase this page asked for, which it now is.
    keepUnconfirmed(record)
    localStorage.setItem(STORAGE_KEY_LATEST_ERASE, record.id)
  }
  return record
}

/**
 * Where a kept record was asked for. One without a number, from a page that
 * had none or unreadable, came before this page; when this page has asked
 * for its own number, it goes as page 0, before every numbered page, rather
 * than as asked for now, which would erase a later save.
 */
function keptPlace(keptId: string | null, parsed: Partial<EraseRecord>): Pick<EraseRecord, 'page' | 'seq'> {
  if (keptId !== null && typeof parsed.page === 'number') {
    return { page: parsed.page, seq: typeof parsed.seq === 'number' ? parsed.seq : undefined }
  }
  const sentAsAskedNow = pageNumber === undefined || (keptId !== null && keptId === askedWithoutNumber)
  return { page: sentAsAskedNow ? undefined : 0, seq: undefined }
}

function withinDeadline<T>(work: Promise<T>, timeoutMs: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(late), timeoutMs) })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

/**
 * Sends an erase record, kept as unconfirmed beforehand, to the app; true once
 * the app confirms it kept it within the deadline. A failure, or an answer
 * after the deadline, leaves it unconfirmed for the next save, read or erase
 * to send again; a confirmation after the deadline still settles it, unless a
 * newer record, with an id of its own, replaced it.
 */
function sendEraseRecord(record: EraseRecord, timeoutMs = KEYCHAIN_DELETE_TIMEOUT_MS): Promise<boolean> {
  const recording = (async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    try {
      await invoke('record_credential_erase', { ...record })
    } catch (error) {
      const later = laterErase(error)
      // Another failure; or a newer record of this page, carrying its
      // accounts, replaced this one.
      if (later === null || latestErase() !== record.id) throw error
      // Still the latest this page knows of, this record came after an erase
      // a page before a reload or restart asked for, which this page lost.
      // One a later record replaced, still kept where native storage lost
      // that later one (iPhone writes it in batches), is not refused: the app
      // recorded it as the later one's `after`.
      const following: EraseRecord = { ...record, follows: later }
      if (unconfirmedErase()?.id === record.id) keepUnconfirmed(following)
      await invoke('record_credential_erase', { ...following })
    }
  })().then(
    () => {
      if (unconfirmedErase()?.id === record.id) {
        localStorage.removeItem(STORAGE_KEY_UNCONFIRMED_ERASE)
      }
      if (unkeptErase === record.id) unkeptErase = null
      return true
    },
    (error) => {
      console.error('[Fluux] Keychain: failed to record the erase; the next save, read or erase sends it again:', error)
      return false
    },
  )
  return withinDeadline(recording, timeoutMs, false)
}

/**
 * Has the app confirm the erase record left unconfirmed when this is called,
 * before anything else reaches the saved sign-in: the app orders a save after
 * it only if it arrives first. True when the app confirmed it, or none was
 * left; the app records a record sent twice once.
 */
async function confirmUnconfirmedErase(timeoutMs?: number): Promise<boolean> {
  const unconfirmed = unconfirmedErase()
  if (unconfirmed === null) return true
  return sendEraseRecord(unconfirmed, timeoutMs)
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
  asked += 1
  const seq = asked
  console.log('[Fluux] Keychain: saving credentials')
  // Only an erase recorded before this save was asked for. Reading the
  // unconfirmed record, before its first wait, settles which erase is latest.
  const confirming = confirmUnconfirmedErase()
  // The latest erase asked for before this save: the app refuses the save
  // once it recorded a later one, which removes what the save would write.
  let after = latestErase()
  if (!(await confirming)) {
    throw new Error(`${EARLIER_ERASE_PENDING_PREFIX}the app has not confirmed an earlier erase of the saved sign-in`)
  }
  const page = await pageWithin(KEYCHAIN_DELETE_TIMEOUT_MS)
  const place = page === undefined ? {} : { page, seq }
  const { invoke } = await import('@tauri-apps/api/core')
  let saved = false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // False when this message arrives a second time.
      saved = await invoke<boolean>('save_credentials', { id: crypto.randomUUID(), after, ...place, jid, password, server })
      break
    } catch (error) {
      const later = laterErase(error)
      if (later === null) throw error
      // An erase this page did not know of, such as one a page before a reload
      // or restart asked for, came before this save if this page asked for
      // none since; otherwise this page's own later erase overtook it.
      if (attempt > 0 || latestErase() !== after) break
      localStorage.setItem(STORAGE_KEY_LATEST_ERASE, later)
      after = later
    }
  }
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
 * across a reload or a restart, starts it, and runs it again until it
 * succeeds; a save asked for before it, arriving after it, saves nothing. The
 * keychain is reached even when this page knows of no save, since an earlier
 * version may have left one. Waits, within the keychain deadline, until the
 * erase outlasts this page (see CredentialErase); the deleteCredentials of the
 * same action takes that wait off its own deadline. A record the app does not
 * confirm is sent again before the next save, read or erase, and until the
 * app confirms it, nothing is saved or read.
 */
export async function markCredentialErasePending(options: CredentialEraseOptions = {}): Promise<CredentialErase> {
  if (!platform().nativeKeychain) return { kept: true, waitedMs: 0 }
  const started = Date.now()
  asked += 1
  const seq = asked
  const page = await pageWithin(KEYCHAIN_DELETE_TIMEOUT_MS)
  const remainingMs = Math.max(0, KEYCHAIN_DELETE_TIMEOUT_MS - (Date.now() - started))
  // Nothing reads a password this erase removes, whatever the keychain answers.
  localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
  const unconfirmed = unconfirmedErase()
  const record: EraseRecord = {
    id: crypto.randomUUID(),
    explicit: options.force === true || unconfirmed?.explicit === true,
    // A keychain that cannot list its items (Windows) finds the sign-ins of
    // these accounts, which a full wipe removes from local data next. A
    // record still unconfirmed is replaced by this one, so it carries its
    // accounts too.
    accounts: [...new Set([...(unconfirmed?.accounts ?? []), ...knownLoginAccounts()])],
    after: latestErase(),
    ...(page === undefined ? {} : { page, seq }),
  }
  // Kept before it is sent: a page that ends before the answer leaves it too.
  // Both keys are set in one step, so the record is the latest erase whenever
  // it is kept.
  keepUnconfirmed(record)
  localStorage.setItem(STORAGE_KEY_LATEST_ERASE, record.id)
  erasesAsked += 1
  // This page asked for a number and got none in time.
  const unnumbered = pageNumber !== undefined && page === undefined
  askedWithoutNumber = unnumbered ? record.id : null
  const storing = withinDeadline(storeNativeLocalWrites(localStorage), remainingMs, false)
  // A copy without a number goes as page 0 after a restart: it may leave
  // passwords saved before it, so only the app's own record keeps it.
  const stored = unnumbered ? storing.then(() => false) : storing
  const kept = await eitherTrue(sendEraseRecord(record, remainingMs), stored)
  unkeptErase = kept ? null : record.id
  return { kept, waitedMs: Date.now() - started }
}

/**
 * Whether every erase this page asked for outlasts it: the app confirmed its
 * record, or native storage keeps it (iPhone) and stored this page's copy.
 */
function erasesKept(): boolean {
  if (localStorage.getItem(STORAGE_KEY_UNCONFIRMED_ERASE) === null) return true
  return keepsNativeLocalWrites(localStorage) && unkeptErase === null
}

/** True as soon as either is true; false once both are false. */
function eitherTrue(first: Promise<boolean>, second: Promise<boolean>): Promise<boolean> {
  return new Promise((resolve) => {
    let pending = 2
    const settle = (value: boolean) => {
      pending -= 1
      if (value || pending === 0) resolve(value)
    }
    void first.then(settle)
    void second.then(settle)
  })
}

/**
 * Run the erase markCredentialErasePending recorded (native apps only), once
 * the app confirmed its record, sending the record again first if needed;
 * while the app has not confirmed it, the app is asked nothing. Without a
 * recorded erase, the app asks nothing of the keychain, avoiding unnecessary
 * macOS auth dialogs; a save still running when it arrives finishes first.
 * An erase that fails or outlasts its deadline stays recorded: the next
 * erase, or the next read of the saved sign-in, runs it. Its native call goes
 * on after the deadline. Resolves, once this attempt is over, to whether every
 * erase this page asked for outlasts it (see CredentialErase); when one may
 * not, a password it removes may stay until a later attempt.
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

  try {
    console.log('[Fluux] Keychain: deleting credentials')
    const confirmed = confirmUnconfirmedErase(timeoutMs)
    const deleteOp = (async () => {
      // Without its record, the app has no erase to run: asking it to would
      // report an erase that did not happen.
      if (!(await confirmed)) throw new Error('the app has not confirmed the erase record')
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
  return erasesKept()
}
