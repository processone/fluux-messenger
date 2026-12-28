/**
 * Keychain utilities for storing credentials securely
 * Uses the native OS keychain through Tauri commands (macOS and iOS Keychain, Windows Credential Manager,
 * a file sealed with an Android Keystore key, etc.)
 */

// Note: invoke is imported dynamically inside functions to avoid loading Tauri APIs in web mode

import { platform } from '@/platform'
import { knownLoginAccounts } from '@/utils/loginMinimum'
import { savedPasswordKept } from '@/utils/savedPasswordNotice'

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
  /**
   * Android: a full wipe's erase. Elsewhere a full wipe says so when it
   * records its erase (CredentialEraseOptions).
   */
  force?: boolean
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
  /**
   * Whether Windows may sweep, once per PC, the passwords earlier versions
   * left for accounts nothing names, which takes a listing of every saved
   * credential. A logout or a sign-in with Remember me unticked may (the
   * default); the full wipe `--clear-storage` asks for at startup does not.
   */
  sweep?: boolean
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

/**
 * Starts the error of a save refused because an erase asked for before it has
 * not finished: no password is saved until every older one is erased. Set by
 * the app (`EARLIER_ERASE_PENDING_PREFIX` in `src-tauri/src/credentials.rs`)
 * and by this page while the app has not answered an erase record.
 */
const EARLIER_ERASE_PENDING_PREFIX = 'earlier-erase-pending:'

/**
 * Present while the app has answered that it recorded the latest erase this
 * window asked for, or the window asked for none. A page removes it before
 * it sends an erase record, which a full sessionStorage still allows, and
 * writes it back once the app answers. A reload, such as the one logout's
 * sign-in form makes on desktop, keeps it and an app restart drops it.
 * clearLocalData leaves it, since it removes only `fluux:` keys.
 */
const SESSION_KEY_ERASE_SETTLED = 'xmpp-credential-erase-settled'

/**
 * The ids of the pages this window loaded, each written before that page's
 * first save or erase record. Every request names those before it, so the
 * app refuses one of theirs that reaches it late (see
 * `credentials::Coordinator`). A page sends nothing before it has added
 * itself, since no later page could name it, and tries again at its next
 * request.
 */
const SESSION_KEY_PAGES = 'xmpp-credential-pages'

/**
 * Set in the history entry's state just before the sign-in form reloads the
 * page on desktop, when the app has not answered that it recorded the latest
 * erase this page asked for. The page the reload loads takes it out: a full
 * sessionStorage can refuse the writes that would otherwise tell it, as when
 * the first page of a launch adds itself to its window's list at logout.
 */
const HISTORY_KEY_ERASE_NOT_KEPT = 'fluuxCredentialEraseNotKept'

function readSession(key: string): string | null {
  try { return sessionStorage.getItem(key) } catch { return null }
}

function historyState(): Record<string, unknown> {
  const state: unknown = history.state
  return state !== null && typeof state === 'object' ? { ...state } : {}
}

function takeEraseNotKeptFromReload(): boolean {
  try {
    const state = historyState()
    if (state[HISTORY_KEY_ERASE_NOT_KEPT] !== true) return false
    delete state[HISTORY_KEY_ERASE_NOT_KEPT]
    history.replaceState(state, '')
    return true
  } catch {
    return false
  }
}

function writeSession(key: string, value: string | null): boolean {
  try {
    if (value === null) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, value)
    return true
  } catch (error) {
    console.warn('[Fluux] Keychain: could not keep window state:', error)
    return false
  }
}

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

// The pages this window loaded before this one, read once this page added
// itself to the window's list (registeredPages).
let earlier: string[] | undefined

const eraseNotKeptBeforeReload = takeEraseNotKeptFromReload()

// Whether the app answered that it recorded the latest erase this window
// asked for. Until it does, that erase may never run. A page that loads
// after one that named itself to the app, or after the sign-in form's
// reload of one that could not, inherits the answer still owed.
let latestRecordKept = !eraseNotKeptBeforeReload
  && (readSession(SESSION_KEY_PAGES) === null || readSession(SESSION_KEY_ERASE_SETTLED) !== null)

// Resolves to latestRecordKept once the app answered the latest erase record
// this window sent, or refused it: a save asked for after that erase waits
// for a recorded answer, since a record reaching the app after the save would
// erase it, and one the app never recorded leaves an earlier password.
let latestRecord: Promise<boolean> = Promise.resolve(latestRecordKept)

/**
 * The pages this window loaded before this one, or null while this page
 * cannot add itself to the window's list. A call adds it, before any request
 * of its own leaves; once it could, later calls write nothing.
 */
function registeredPages(): string[] | null {
  if (earlier === undefined) {
    let listed: unknown
    try { listed = JSON.parse(readSession(SESSION_KEY_PAGES) ?? '[]') } catch { listed = [] }
    const pages = Array.isArray(listed) ? listed.filter((id): id is string => typeof id === 'string' && id !== page) : []
    if (!writeSession(SESSION_KEY_PAGES, JSON.stringify([...pages, page]))) return null
    earlier = pages
    // From now on a later page reads its window's erase as settled only
    // where this mark says so; failing to write it only makes that page wary.
    if (latestRecordKept) writeSession(SESSION_KEY_ERASE_SETTLED, 'true')
  }
  return earlier
}

// So that a later reload, whatever makes it, still finds the erase owed
// where sessionStorage takes writes again.
if (eraseNotKeptBeforeReload) {
  writeSession(SESSION_KEY_ERASE_SETTLED, null)
  registeredPages()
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
  if (localStorage.getItem(STORAGE_KEY_HAS_CREDENTIALS) !== 'true') return false
  // Android: a save asked before an unticked Remember me sign-in can land after
  // that sign-in's erase gave up waiting, and set the flag again. The choice
  // the sign-in form saved (xmpp-remember-me) still says not to use it.
  return !usesAndroidCredentialStore() || localStorage.getItem('xmpp-remember-me') === 'true'
}

// Android's store (CredentialStorePlugin.kt) erases without a prompt and
// confirms each erase, unlike a keychain; deleteCredentials relies on both.
function usesAndroidCredentialStore(): boolean {
  const host = platform()
  return host.shell === 'mobile' && host.os === 'android'
}

// Android's saves and erases, each settled either way, chained in the order
// they were asked: an erase then lands after every earlier save and before
// every later one. Each one sets the erase notice (savedPasswordNotice.ts) when
// it finishes, so the notice follows the latest change the store made.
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
  page = drawPageId()
  asked = 0
  erasesAsked = 0
  earlier = undefined
  writeSession(SESSION_KEY_PAGES, null)
  writeSession(SESSION_KEY_ERASE_SETTLED, null)
  takeEraseNotKeptFromReload()
  latestRecord = Promise.resolve(true)
  latestRecordKept = true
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
  if (usesAndroidCredentialStore()) return writeAndroidCredentials(jid, password, server)

  const pages = registeredPages()
  if (pages === null) throw new Error('This window cannot keep the order of its keychain changes')
  const erasesBefore = erasesAsked
  const recordBefore = latestRecord
  asked += 1
  const seq = asked
  console.log('[Fluux] Keychain: saving credentials')
  const recorded = await withinDeadline(recordBefore, KEYCHAIN_DELETE_TIMEOUT_MS, false)
  if (!recorded) {
    throw new Error(`${EARLIER_ERASE_PENDING_PREFIX}the app has not recorded an earlier erase`)
  }
  const { invoke } = await import('@tauri-apps/api/core')
  // False when this page recorded an erase asked for after it first, or a
  // later page of this window already reached the app.
  const saved = await invoke<boolean>('save_credentials', { page, seq, earlier: pages, jid, password, server })
  // Set flag so we know to check keychain on next launch
  if (saved && erasesAsked === erasesBefore) localStorage.setItem(STORAGE_KEY_HAS_CREDENTIALS, 'true')
  keychainUnavailableThisLaunch = false
  console.log(saved ? '[Fluux] Keychain: credentials saved' : '[Fluux] Keychain: save overtaken by a later erase')
}

// Android orders its saves and erases itself (androidStoreQueue), so the app
// gets no page id or place for them.
async function writeAndroidCredentials(
  jid: string,
  password: string,
  server: string | null
): Promise<void> {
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
 * Record an erase of every saved sign-in (logout, or a sign-in with Remember
 * me unticked) before this page reaches the keychain: the app keeps it while
 * it runs, starts it, and runs it again on the next save, read or erase until
 * it succeeds, also after a reload of this page, though not after the app
 * quits. A save this page asked for before it writes nothing, whenever it
 * reaches the app. The keychain is reached even when this page knows of no
 * save, since an earlier version may have left one. Waits, within the
 * keychain deadline, for the app to answer; the deleteCredentials of the same
 * action takes that wait off its own deadline. Until the app answers that it
 * recorded the erase, this window, also after a reload, saves no password and
 * reports its erases not done. A page that cannot keep that state in
 * sessionStorage sends no record, so nothing it asked for can outlive a
 * reload unannounced; its next erase tries again. Android records nothing:
 * its erase takes its place among its saves in androidStoreQueue instead.
 */
export async function markCredentialErasePending(options: CredentialEraseOptions = {}): Promise<CredentialErase> {
  if (!platform().nativeKeychain || usesAndroidCredentialStore()) return { kept: true, waitedMs: 0 }
  // Elapsed time on a clock no correction of the date moves, so one deadline holds.
  const started = performance.now()
  asked += 1
  erasesAsked += 1
  const erase = erasesAsked
  // Nothing reads a password this erase removes, whatever the keychain answers.
  localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
  latestRecordKept = false
  const pages = registeredPages()
  // Removed also when no record goes, so a page a reload loads still warns.
  const unsettled = writeSession(SESSION_KEY_ERASE_SETTLED, null)
  if (pages === null || !unsettled) {
    console.error('[Fluux] Keychain: this window cannot keep the erase across a reload, so it sends none')
    latestRecord = Promise.resolve(false)
    return { kept: false, waitedMs: performance.now() - started }
  }
  const record = {
    explicit: options.force === true,
    // A keychain that cannot list its items (Windows) finds the sign-ins of
    // these accounts, which a full wipe removes from local data next; its
    // one sweep of what earlier versions left does not replace them.
    accounts: knownLoginAccounts(),
    page,
    seq: asked,
    earlier: pages,
    sweep: options.sweep ?? true,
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
  // An answer after the deadline still counts: the app starts the erase then.
  void answered.then((kept) => {
    if (erase !== erasesAsked || !kept) return
    latestRecordKept = true
    writeSession(SESSION_KEY_ERASE_SETTLED, 'true')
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
 * once this attempt is over, to whether the latest erase this window asked
 * for is done; when it is not, a password it removes may stay until a later
 * attempt, also when an erase a page of this window asked for before a
 * reload has no answer from the app. Android erases its store whatever the
 * flag says, since its erase shows no prompt and the flag lags a save still
 * running, and resolves true: its erase notice (savedPasswordNotice.ts) shows
 * a failure.
 */
export async function deleteCredentials(options: DeleteCredentialsOptions = {}): Promise<boolean> {
  const { purpose, recorded, force = false } = options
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
  if (usesAndroidCredentialStore()) {
    await eraseAndroidCredentials(force, timeoutMs)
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

/**
 * Before the sign-in form reloads the page (desktop): when the app has not
 * answered that it recorded the latest erase this page asked for, the page the
 * reload loads reports its erases not done and saves no password until it
 * records an erase of its own, also when sessionStorage refuses writes. It
 * carries no account and asks the app for nothing.
 */
export function keepEraseOutcomeAcrossReload(): void {
  if (latestRecordKept) return
  try {
    history.replaceState({ ...historyState(), [HISTORY_KEY_ERASE_NOT_KEPT]: true }, '')
  } catch (error) {
    console.warn('[Fluux] Keychain: could not carry an unrecorded erase across the reload:', error)
  }
}

async function eraseAndroidCredentials(force: boolean, timeoutMs: number): Promise<void> {
  try {
    console.log('[Fluux] Keychain: deleting credentials')
    // Queued before any await, so a save asked after this call waits for it.
    // The flag follows the queue too: a save that finishes after the deadline
    // below sets it again, and this erase clears it after that save. The
    // notice is set when the erase itself finishes, not at that deadline,
    // which an earlier save still running can outlast.
    const native = inAndroidStoreOrder(async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        await (force ? invoke('delete_credentials', { force: true }) : invoke('delete_credentials'))
        savedPasswordKept.setState(false, true)
      } catch (error) {
        savedPasswordKept.setState(true, true)
        throw error
      } finally {
        localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
      }
    })
    const settled = await withinDeadline(native.then(() => true), timeoutMs, false)
    if (!settled) throw new Error(`delete_credentials timed out after ${timeoutMs}ms`)
    console.log('[Fluux] Keychain: credentials deleted')
  } catch (error) {
    console.error('[Fluux] Keychain: failed to delete credentials:', error)
  } finally {
    // Clear the local flag even when native keychain access fails/times out.
    // This prevents the app from repeatedly waiting on a broken keychain backend.
    localStorage.removeItem(STORAGE_KEY_HAS_CREDENTIALS)
  }
}
