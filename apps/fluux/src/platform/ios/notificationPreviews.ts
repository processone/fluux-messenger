import { canonicalAccount, connectionMinimumRevision, readConnectionMinimum, setMinimumRetirement, subscribeConnectionMinimum } from '@/utils/connectionMinimum'
import { connectionStore } from '@fluux/sdk'
import i18n from 'i18next'
import { setPreviewLedgerSession, clearPreviewLedgerSession, startIOSReadLedger } from './previewReadLedger'
import type { XMPPClient } from '@fluux/sdk/core'
import { platform } from '@/platform'
import { getCredentials } from '@/utils/keychain'
import { getSession } from '@/utils/sessionStorage'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { subscribeOpenPGPKeyChanges } from '@/e2ee/openpgpTrustView'
import { useIOSPreviewSettingsStore, type PreviewFailure, type PreviewProblem } from './previewSettings'

export interface PreviewState {
  account: string | null
  enabled: boolean
  ready: boolean
  peers: Record<string, { fingerprint: string; publicArmored: string }[]>
  /** The account's saved minimum when the snapshot was prepared; a later change makes the snapshot stale. */
  minimum?: number
}
export interface PreviewDependencies {
  state: () => PreviewState
  /** `live` turns false for good once the authority this refresh started under is retired. */
  prepare: (account: string, live: () => boolean) => Promise<Record<string, unknown>>
  write: (snapshot: Record<string, unknown> | null, purge?: boolean) => Promise<void>
}
export type { PreviewProblem }
export class PreviewProvisioningError extends Error {
  constructor(readonly problem: PreviewProblem, readonly detail?: string) {
    super(`Notification preview provisioning failed: ${problem}`)
  }
}
/** The native command reports these codes; anything else is not actionable by the user. */
const NATIVE_PROBLEMS: Record<string, PreviewProblem> = {
  'key-unavailable': 'key', 'server-unreachable': 'server', 'credential-refused': 'refused', 'minimum-level': 'policy',
  'minimum-unsupported': 'unsupported', 'certificate-untrusted': 'untrusted',
}
/** The attempt was dropped locally because the floor changed; a refresh follows, so nothing is shown. */
const SUPERSEDED = 'policy-changed'
function problemOf(error: unknown): PreviewProblem {
  if (error instanceof PreviewProvisioningError) return error.problem
  return (typeof error === 'string' && NATIVE_PROBLEMS[error]) || 'unavailable'
}
/** Native errors name a step and a status code, never a credential or key. */
function failureOf(error: unknown): PreviewFailure {
  if (error === SUPERSEDED) return { problem: 'unavailable' }
  if (error instanceof PreviewProvisioningError) return { problem: error.problem, detail: error.detail }
  const problem = problemOf(error)
  if (problem !== 'unavailable') return { problem }
  const detail = typeof error === 'string' ? error : error instanceof Error ? error.message : undefined
  return { problem, detail: detail?.slice(0, 200) }
}
export interface ExtensionToken { account: string; userAgentId: string; token: string; expiry?: string }
export interface CredentialDependencies {
  saved: (account: string) => Promise<{ password: string; server?: string | null } | null>
  /** The extension's user agent, and whether it already holds a FAST token for `account`. */
  tokenStatus: (account: string) => Promise<{ userAgentId: string; present: boolean }>
  provision: (request: { account: string; server: string; password: string; userAgentId: string }) => Promise<{ token: string; expiry: string }>
  storeToken: (token: ExtensionToken) => Promise<void>
  /** False once this attempt's authority is retired: its answers then describe nothing current. */
  live?: () => boolean
}
/** A password typed under the setting, kept for this app session only. */
let entered: { account: string; password: string } | null = null
/** The last password the server refused, so a refresh does not sign in with it again. */
let refused: { account: string; password: string } | null = null
/**
 * Makes sure the notification extension holds its own FAST token and returns the password the
 * snapshot carries, which may be empty: the extension then signs in with its token alone.
 */
export async function ensureExtensionCredential(account: string, deps: CredentialDependencies): Promise<{ password: string; server: string }> {
  const settings = useIOSPreviewSettingsStore.getState()
  const typed = entered?.account === account ? entered.password : null
  const saved = await deps.saved(account)
  const password = typed ?? saved?.password ?? ''
  const server = saved?.server || account.split('@')[1]
  const status = await deps.tokenStatus(account)
  // Checked after each wait, before a request goes out or what it answered reaches the settings.
  const held = () => { if (deps.live && !deps.live()) throw SUPERSEDED }
  held()
  if (!status.present) {
    if (!password || (refused?.account === account && refused.password === password)) {
      settings.setMissingCredential(true)
      throw new PreviewProvisioningError('credential')
    }
    let issued: { token: string; expiry: string }
    try { issued = await deps.provision({ account, server, password, userAgentId: status.userAgentId }) }
    catch (error) {
      held()
      if (problemOf(error) === 'refused') {
        refused = { account, password }
        if (typed) entered = null
        settings.setMissingCredential(true)
      }
      throw error
    }
    await deps.storeToken({ account, userAgentId: status.userAgentId, ...issued })
    held()
  }
  settings.setMissingCredential(false)
  return { password, server }
}
let writeQueue = Promise.resolve()
function enqueue(write: () => Promise<void>): Promise<void> {
  const next = writeQueue.then(write)
  writeQueue = next.catch(() => {})
  return next
}
export function createPreviewController(deps: PreviewDependencies) {
  let generation = 0
  // Apart from `generation`: a newer refresh supersedes a publication, not a token already issued.
  let retirements = 0
  let stopped = false
  let account: string | null = deps.state().account
  return {
    async refresh() {
      const version = ++generation
      const authority = retirements
      const state = deps.state()
      // Delete first: changed trust or identity cannot leave an older capability active.
      const purge = state.account != null && (!state.enabled || (account != null && state.account !== account))
      await enqueue(() => deps.write(null, purge))
      account = state.account
      const live = () => !stopped && authority === retirements && deps.state().account === state.account && deps.state().enabled && deps.state().minimum === state.minimum
      const current = () => version === generation && live()
      if (!state.account || !state.enabled || !state.ready || !current()) return
      const material = await deps.prepare(state.account, live)
      if (!current()) return
      await enqueue(async () => {
        if (current()) await deps.write({ ...material, account: state.account, opt_in: true, peers: state.peers })
      })
    },
    /** Ends any refresh in flight: its material was prepared under a floor that is being retired. */
    invalidate() { generation++; retirements++ },
    async stop(purge = false) { stopped = true; generation++; await enqueue(() => deps.write(null, purge)) },
  }
}
let refreshActive: (() => Promise<void>) | undefined
let invalidateActive: (() => void) | undefined
let stopActive: (() => Promise<void>) | undefined
/** Accounts the native side holds a policy for; a floor change must reach every one of them. */
const reported = new Set<string>()
/** Accounts whose floor is being changed: nothing may report their old floor until it is saved or refused. */
const retiring = new Set<string>()
/**
 * Reports the account's saved floor to the native side and returns the generation that owns it,
 * which every app-side attempt names and retires against. An unreadable or unsupported floor drops the account's
 * policy there, so no attempt can go on under an older floor, and throws.
 */
async function syncPolicy(spelling: string): Promise<number> {
  const { invoke } = await import('@tauri-apps/api/core')
  let account = spelling
  let minimumLevel: number
  try {
    account = canonicalAccount(spelling)
    // A report that raced a floor change must not give the floor being retired a new generation.
    if (retiring.has(account)) throw SUPERSEDED
    minimumLevel = readConnectionMinimum(account)
  } catch (error) {
    await invoke('ios_notification_preview_policy', { accountJid: account, minimumLevel: null })
    throw error
  }
  reported.add(account)
  return invoke<number>('ios_notification_preview_policy', { accountJid: account, minimumLevel })
}
let unsubscribePolicyRetirement: (() => void) | undefined
/**
 * Retires everything held under the old floor before the new one is saved: the in-flight
 * refresh, the shared snapshot (the only authority the extension process reads) and the
 * native generation (the app's own attempts). Any failure refuses the save, because a floor that
 * took effect beside a live older authority would not be enforced.
 */
async function retireAuthorities(account: string): Promise<void> {
  retiring.add(account)
  invalidateActive?.()
  await enqueue(async () => {
    // Each authority is retired whether or not the other's retirement could be confirmed.
    try {
      await write(null)
    } finally {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('ios_notification_preview_policy', { accountJid: account, minimumLevel: null })
    }
  })
}
/**
 * After the new floor is saved, whether from this app or another window, the native generation
 * is reported again for every known account and the snapshot is republished under it. Each step
 * reads the floor when it runs, so queued changes apply in order and an older value never lands last.
 */
export function installIOSPolicyRetirement(): void {
  if (unsubscribePolicyRetirement || !platform().usesNativePush || platform().os !== 'ios') return
  setMinimumRetirement({
    begin: retireAuthorities,
    end: account => {
      retiring.delete(account)
      void enqueue(async () => { await syncPolicy(account) }).catch(() => {}).finally(() => { void refreshActive?.().catch(() => {}) })
    },
  })
  unsubscribePolicyRetirement = subscribeConnectionMinimum(() => {
    const active = connectionStore.getState().jid?.split('/')[0]
    invalidateActive?.()
    void enqueue(async () => {
      try {
        await write(null)
      } finally {
        await Promise.allSettled([...new Set([...reported, ...(active ? [active] : [])])].map(syncPolicy))
      }
    }).catch(() => {}).finally(() => { void refreshActive?.().catch(() => {}) })
  })
}
export function resetIOSPolicyRetirementForTesting(): void {
  unsubscribePolicyRetirement?.()
  unsubscribePolicyRetirement = undefined
  setMinimumRetirement(undefined)
  reported.clear()
  retiring.clear()
}
async function write(snapshot: Record<string, unknown> | null, purge = false): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  if (purge) clearPreviewLedgerSession()
  type Session = { account?: string; epoch?: string; released?: ExtensionToken }
  let session: Session | undefined
  if (snapshot) {
    const { policyGeneration, ...material } = snapshot
    session = await invoke<Session>('ios_notification_preview_publish', { snapshot: material, policyGeneration })
  } else {
    session = await invoke<Session>('plugin:push|set_notification_preview', { snapshot, operation: purge ? 'purge' : 'revoke' })
  }
  if (snapshot && session?.account && session.epoch) setPreviewLedgerSession({ account: session.account, epoch: session.epoch })
  // Best effort: an unreachable server keeps the token until it expires unused.
  const released = session?.released
  if (released) {
    const revision = connectionMinimumRevision(released.account)
    void syncPolicy(released.account).then((policyGeneration) => {
      // A floor change since the release retired this invalidation with the rest.
      if (connectionMinimumRevision(released.account) !== revision) return
      return invoke('ios_notification_preview_invalidate', {
        accountJid: released.account, policyAccount: canonicalAccount(released.account), policyGeneration,
        server: getSession(released.account)?.server ?? '', userAgentId: released.userAgentId, token: released.token,
      })
    }).catch(() => {})
  }
}
export async function purgeIOSNotificationPreviews(): Promise<void> {
  if (!platform().usesNativePush || platform().os !== 'ios') return
  entered = null; refused = null
  if (stopActive) await stopActive()
  else await enqueue(() => write(null, true))
}
/** `password` is one the user just typed because no saved password could issue a token. */
export async function setIOSNotificationPreviews(enabled: boolean, password?: string): Promise<void> {
  const account = useIOSPreviewSettingsStore.getState().account
  if (password && account) entered = { account, password }
  // A failure leaves the user's choice in place: the setting explains it and later refreshes retry.
  useIOSPreviewSettingsStore.getState().setEnabled(enabled)
  try { await refreshActive?.() }
  catch (error) {
    const { problem, detail } = failureOf(error)
    throw new PreviewProvisioningError(problem, detail)
  }
}
/** One guarded entry point owns provisioning for the current app session. */
export function startIOSNotificationPreviews(client: XMPPClient): () => void {
  if (!platform().usesNativePush || platform().os !== 'ios') return () => {}
  type PreviewPlugin = { getOwnFingerprint?: () => string | null; notificationVerifierSnapshot?: (account: string) => PreviewState['peers'] | null }
  const state = (): PreviewState => {
    const account = connectionStore.getState().jid?.split('/')[0] ?? null
    const plugin = client.e2ee?.getPlugin('openpgp') as PreviewPlugin | undefined
    const settings = useIOSPreviewSettingsStore.getState()
    const peers = account ? plugin?.notificationVerifierSnapshot?.(account) : null
    let minimum: number | undefined
    try { minimum = account ? readConnectionMinimum(account) : undefined } catch { minimum = -1 }
    return { account, minimum, enabled: settings.account === account && settings.enabled,
      ready: useEncryptionSettingsStore.getState().openpgpEnabled && !!plugin?.getOwnFingerprint?.() && peers != null,
      peers: peers ?? {} }
  }
  const controller = createPreviewController({ state, write, prepare: async (account, live) => {
    const { invoke } = await import('@tauri-apps/api/core')
    // Native admission refuses this generation once it is dropped; `live` covers a retirement
    // that finished before the report, which then answered with a newer one.
    const policyGeneration = await syncPolicy(account)
    const session = getSession(account)
    const found = session?.jid.split('/')[0] === account && session.password ? session : await getCredentials()
    const credentials = found?.jid.split('/')[0] === account ? found : null
    const material = await invoke<Record<string, unknown>>('ios_notification_preview_material', {
      accountJid: account, policyAccount: canonicalAccount(account), server: credentials?.server || account.split('@')[1],
    })
    const { password } = await ensureExtensionCredential(account, {
      saved: async () => credentials,
      tokenStatus: (account) => invoke('plugin:push|set_notification_preview', { operation: 'fastToken', account }),
      provision: ({ account, ...request }) => invoke('ios_notification_preview_provision', { accountJid: account, policyAccount: canonicalAccount(account), policyGeneration, ...request }),
      // Queued with retirement and purge, so a retired attempt's token is never stored after them.
      storeToken: (fastToken) => enqueue(async () => {
        if (live()) await invoke('plugin:push|set_notification_preview', { operation: 'storeFastToken', fastToken })
      }),
      live,
    })
    return { ...material, policyGeneration, password, words: i18n.getResourceBundle(i18n.resolvedLanguage || 'en', 'translation')?.notificationPreview }
  } })
  let latest = 0
  const refresh = () => {
    const attempt = ++latest
    const settle = (failure: PreviewFailure | null) => {
      if (attempt === latest) useIOSPreviewSettingsStore.getState().setFailure(failure)
    }
    return controller.refresh().then(() => settle(null), (error: unknown) => { settle(failureOf(error)); throw error })
  }
  // Retirement, purge and unmount also end a refresh's claim on the settings, which every
  // controller shares: its late outcome must not overwrite what a later one reported.
  const retire = () => { latest++ }
  refreshActive = refresh
  invalidateActive = () => { retire(); controller.invalidate() }
  stopActive = () => { retire(); return controller.stop(true) }
  const schedule = () => { void refresh().catch(() => {}) }
  const updateAccount = () => {
    const account = connectionStore.getState().jid?.split('/')[0] ?? null
    if (account !== useIOSPreviewSettingsStore.getState().account) {
      useIOSPreviewSettingsStore.getState().setAccount(account)
      schedule()
    }
  }
  const stopReadLedger = startIOSReadLedger()
  updateAccount()
  // The snapshot holds the keys that receive messages: refresh when a contact's
  // keys, a key decision or the trust-state verdict changes.
  const unsubscribes = [connectionStore.subscribe(updateAccount),
    useEncryptionSettingsStore.subscribe(schedule), subscribeOpenPGPKeyChanges(schedule)]
  installIOSPolicyRetirement()
  let listening = true
  let stopCertificateListener: (() => void) | undefined
  void import('@tauri-apps/api/event').then(({ listen }) => listen<string>('notification-preview-certificate-changed', ({ payload }) => {
    const account = state().account
    if (account && canonicalAccount(account) === payload) {
      invalidateActive?.()
      schedule()
    }
  })).then(stop => { if (listening) stopCertificateListener = stop; else stop() }).catch(() => {})
  i18n.on('languageChanged', schedule)
  schedule()
  return () => {
    listening = false
    stopCertificateListener?.()
    i18n.off('languageChanged', schedule)
    stopReadLedger()
    unsubscribes.forEach(unsubscribe => unsubscribe())
    if (refreshActive === refresh) { refreshActive = undefined; stopActive = undefined; invalidateActive = undefined }
    retire()
    void controller.stop().catch(() => {})
  }
}
