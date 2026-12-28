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
// The number of the latest page that asked for a save or an erase (see
// pageWithin): the next page takes a later one.
const STORAGE_KEY_LAST_PAGE = 'xmpp-credential-page'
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

// The place of the erase record this page asked for that neither the app
// confirmed nor native storage stored (see CredentialErase), until the app
// confirms it.
let unkeptErase: string | null = null

/**
 * This page's number: later than every page's before it, also across
 * restarts, and not below the clock in milliseconds. Every save and erase
 * record this page asks for carries it, with its place among this page's
 * requests, and nothing else orders them: a record a page keeps can reach the
 * app after a save asked for after it, whose entry that record then leaves.
 */
interface CredentialPage {
  page: number
  /**
   * Whether the app numbered it after reading the place in every saved
   * sign-in it finds, so it stays later when the app lost what it kept. An
   * erase from a page without that proof erases what is older, and leaves
   * pending what may be later instead of keeping it as a later save.
   */
  proven: boolean
}

// The number the app gives this page, asked for by its first save or erase.
let appPage: Promise<CredentialPage | undefined> | undefined

// This page's number, once a save or an erase needed it.
let pageNumber: CredentialPage | undefined

// The place of the latest save or erase this page asked for among its own,
// in the order its callers asked: an erase leaves an entry a save asked for
// after it wrote.
let asked = 0

/** Reset the per-launch keychain state between tests. */
export function resetKeychainLaunchStateForTesting(): void {
  keychainUnavailableThisLaunch = false
  latestSave = Promise.resolve()
  erasesAsked = 0
  unkeptErase = null
  appPage = undefined
  pageNumber = undefined
  asked = 0
}

/** A count the app reads as an unsigned integer, or undefined. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * This page's number, asked of the app by the first save or erase, which
 * waits for it at most `timeoutMs`: numbering reads every saved sign-in, so
 * an ordinary start asks nothing of the keychain. The app is told the
 * accounts this page remembers, which a keychain that lists nothing
 * (Windows) finds by name. Without the app's number in time, the clock in
 * milliseconds stands in, as the app's own lowest number, unproven; either
 * way it comes after the last page's, and stays for this page.
 */
async function pageWithin(timeoutMs: number): Promise<CredentialPage> {
  if (pageNumber !== undefined) return pageNumber
  appPage ??= import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke<CredentialPage>('begin_credential_page', { accounts: knownLoginAccounts() }))
    .catch((error: unknown) => {
      console.error('[Fluux] Keychain: the app gave this page no number:', error)
      return undefined
    })
  const given = await withinDeadline(appPage, timeoutMs, undefined)
  // Another request may have settled it during the wait.
  if (pageNumber !== undefined) return pageNumber
  const last = count(Number(localStorage.getItem(STORAGE_KEY_LAST_PAGE))) ?? 0
  const page = count(given?.page)
  pageNumber = page === undefined
    ? { page: Math.max(Date.now(), last + 1), proven: false }
    : { page: Math.max(page, last + 1), proven: given?.proven === true }
  localStorage.setItem(STORAGE_KEY_LAST_PAGE, String(pageNumber.page))
  return pageNumber
}

/**
 * The arguments of `record_credential_erase`. This page sends a record again
 * until it sees it confirmed, also after a reload or a restart, by which time
 * a later save may have landed: the place it carries keeps that save.
 */
interface EraseRecord {
  explicit: boolean
  accounts: string[]
  /** The number of the page that asked for it (see CredentialPage). */
  page: number
  /** Its place among its page's requests. */
  seq: number
  /** Whether its page's number is proven (see CredentialPage). */
  proven: boolean
}

/** A kept record, whose place may be unreadable. */
type KeptErase = Omit<EraseRecord, 'page' | 'seq'> & Partial<Pick<EraseRecord, 'page' | 'seq'>>

function placeOf(record: Pick<EraseRecord, 'page' | 'seq'>): string {
  return `${record.page}:${record.seq}`
}

function keepUnconfirmed(record: EraseRecord): void {
  localStorage.setItem(STORAGE_KEY_UNCONFIRMED_ERASE, JSON.stringify(record))
}

function unconfirmedErase(): KeptErase | null {
  const kept = localStorage.getItem(STORAGE_KEY_UNCONFIRMED_ERASE)
  if (kept === null) return null
  let parsed: Partial<Record<keyof EraseRecord, unknown>> = {}
  try {
    const value: unknown = JSON.parse(kept)
    if (value !== null && typeof value === 'object') parsed = value as typeof parsed
  } catch {
    // Unreadable, it still marks an erase: one with no accounts reaches the
    // keychain's own list of sign-ins.
  }
  const page = count(parsed.page)
  const seq = count(parsed.seq)
  return {
    explicit: parsed.explicit === true,
    accounts: Array.isArray(parsed.accounts)
      ? parsed.accounts.filter((account): account is string => typeof account === 'string')
      : [],
    ...(page !== undefined && seq !== undefined ? { page, seq } : {}),
    proven: parsed.proven === true,
  }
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
 * newer record, with a place of its own, replaced it.
 */
function sendEraseRecord(record: EraseRecord, timeoutMs = KEYCHAIN_DELETE_TIMEOUT_MS): Promise<boolean> {
  const recording = import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('record_credential_erase', { ...record }))
    .then(
      () => {
        const kept = unconfirmedErase()
        if (kept?.page === record.page && kept.seq === record.seq) {
          localStorage.removeItem(STORAGE_KEY_UNCONFIRMED_ERASE)
        }
        if (unkeptErase === placeOf(record)) unkeptErase = null
        return true
      },
      (error: unknown) => {
        console.error('[Fluux] Keychain: failed to record the erase; the next save, read or erase sends it again:', error)
        return false
      },
    )
  return withinDeadline(recording, timeoutMs, false)
}

/**
 * Has the app confirm the erase record left unconfirmed when this is called,
 * before anything else reaches the saved sign-in. True when the app confirmed
 * it, or none was left. A record sent again keeps its place, so it erases no
 * save asked for after it. One whose place is unreadable is not sent, since
 * nothing else tells which saves it erases: it stays unconfirmed, so nothing
 * is saved or read, until the next logout or unticked sign-in replaces it
 * with a record of its own place that carries its accounts.
 */
async function confirmUnconfirmedErase(timeoutMs = KEYCHAIN_DELETE_TIMEOUT_MS): Promise<boolean> {
  const unconfirmed = unconfirmedErase()
  if (unconfirmed === null) return true
  if (unconfirmed.page === undefined || unconfirmed.seq === undefined) return false
  return sendEraseRecord({ ...unconfirmed, page: unconfirmed.page, seq: unconfirmed.seq }, timeoutMs)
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
  console.log('[Fluux] Keychain: saving credentials')
  // Only an erase recorded before this save was asked for.
  const confirming = confirmUnconfirmedErase()
  asked += 1
  const seq = asked
  if (!(await confirming)) {
    throw new Error(`${EARLIER_ERASE_PENDING_PREFIX}the app has not confirmed an earlier erase of the saved sign-in`)
  }
  const { page } = await pageWithin(KEYCHAIN_DELETE_TIMEOUT_MS)
  const { invoke } = await import('@tauri-apps/api/core')
  // False when an erase or a save of the account asked for after it came first.
  const saved = await invoke<boolean>('save_credentials', { page, seq, jid, password, server })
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
  // Elapsed time on a clock no correction of the date moves, so one deadline
  // holds; the page number keeps the date's clock (see pageWithin).
  const started = performance.now()
  asked += 1
  const seq = asked
  erasesAsked += 1
  // Nothing reads a password this erase removes, whatever the keychain answers.
  localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
  const { page, proven } = await pageWithin(KEYCHAIN_DELETE_TIMEOUT_MS)
  const remainingMs = Math.max(0, KEYCHAIN_DELETE_TIMEOUT_MS - (performance.now() - started))
  const unconfirmed = unconfirmedErase()
  const record: EraseRecord = {
    explicit: options.force === true || unconfirmed?.explicit === true,
    // A keychain that cannot list its items (Windows) finds the sign-ins of
    // these accounts, which a full wipe removes from local data next. A
    // record still unconfirmed is replaced by this later one, so it carries
    // its accounts too.
    accounts: [...new Set([...(unconfirmed?.accounts ?? []), ...knownLoginAccounts()])],
    page,
    seq,
    proven,
  }
  // Kept before it is sent: a page that ends before the answer leaves it too.
  keepUnconfirmed(record)
  const stored = withinDeadline(storeNativeLocalWrites(localStorage), remainingMs, false)
  const kept = await eitherTrue(sendEraseRecord(record, remainingMs), stored)
  unkeptErase = kept ? null : placeOf(record)
  return { kept, waitedMs: performance.now() - started }
}

/**
 * Whether every erase this page asked for outlasts it: the app confirmed its
 * record, or native storage keeps it (iPhone) and stored this page's copy. A
 * kept record whose place is unreadable is never sent (see
 * confirmUnconfirmedErase), so native storage keeping it erases nothing.
 */
function erasesKept(): boolean {
  const unconfirmed = unconfirmedErase()
  if (unconfirmed === null) return true
  return unconfirmed.page !== undefined && keepsNativeLocalWrites(localStorage) && unkeptErase === null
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
