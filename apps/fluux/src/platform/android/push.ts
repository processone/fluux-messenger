import { connectionStore, type PushAppServerRegistration } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { requestNotificationPermission } from '@/hooks/useNotificationPermission'
import type { XmppPushRegistration } from '@/hooks/nativePushSession'
import { useSettingsStore } from '@/stores/settingsStore'

/** A qualified adapter owns endpoint registration/revocation, not XMPP enable/disable. */
export interface AndroidPushProvider {
  readonly route: string
  register(generation: string): Promise<PushAppServerRegistration>
  revoke(generation: string, timeoutMs: number): Promise<void>
  onChange?(callback: () => void): void
}

interface Registration {
  generation: string
  registration: PushAppServerRegistration
}

interface NativeStatus extends Partial<Registration> {
  available: boolean
  route?: string
  lease?: string
  permission?: boolean
  optedIn?: boolean
  registered?: boolean
  activated?: boolean
  consumed?: boolean
}

export interface AndroidPushStatus {
  provider: string | null
  optedIn: boolean
  phase: 'unavailable' | 'off' | 'permission' | 'offline' | 'unsupported' | 'pending' | 'active' | 'failed'
}

const unavailable: AndroidPushStatus = { provider: null, optedIn: false, phase: 'unavailable' }
let status = unavailable
const subscribers = new Set<() => void>()
export const readAndroidPushStatus = () => status
export function subscribeAndroidPushStatus(callback: () => void): () => void {
  subscribers.add(callback)
  return () => { subscribers.delete(callback) }
}

function publish(next: AndroidPushStatus) {
  if (next.provider === status.provider && next.optedIn === status.optedIn && next.phase === status.phase) return
  status = next
  subscribers.forEach(callback => callback())
}

let provider: AndroidPushProvider | undefined
interface AndroidPushClient {
  push: XmppPushRegistration & Pick<XMPPClient['push'], 'checkSupport'>
  subscribe: XMPPClient['subscribe']
}
let push: AndroidPushClient['push'] | undefined
let quiet: { account: string; enabled: boolean } | undefined
let current: ReturnType<typeof newAccount> | undefined
const bare = (jid?: string | null) => jid?.split('/')[0]
type Invalidation = 'disarm' | 'revoke' | 'preference'
const newAccount = (account: string) => ({
  account, revision: 0, ending: false, busy: false, requested: 0, handled: 0,
  resumed: false, checking: false, unsupported: false, failed: false, disarming: false,
  invalidation: undefined as { operation: Invalidation; failed: boolean } | undefined,
  enabling: undefined as { attempt: Registration; previous?: Registration; requested: number; uncertainLease?: string } | undefined,
  retired: new Map<string, Registration>(),
  retirement: undefined as Promise<void> | undefined,
})
type Account = ReturnType<typeof newAccount>

/** A build that declares a native route must install its adapter before mounting the app. */
export function installAndroidPushProvider(adapter: AndroidPushProvider): void {
  if (provider) throw new Error('Android push provider already installed')
  provider = adapter
  adapter.onChange?.(() => {
    if (!current) return
    current.requested++
    void refresh(true)
  })
  void refresh(true)
}

const NATIVE_DEADLINE_MS = 1500
export class AndroidPushInvalidationError extends Error {}

let nativeQueue = Promise.resolve()
function native(operation: string, account?: string, args?: object): Promise<NativeStatus> {
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      reject(new Error('Android push bridge did not respond'))
    }, NATIVE_DEADLINE_MS)
  })
  const command = nativeQueue.then(async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    if (expired) throw new Error('Android push command expired before dispatch')
    return invoke<NativeStatus>('android_push_update', { args: { operation, account, ...args } })
  })
  const bounded = Promise.race([command, deadline]).finally(() => clearTimeout(timer))
  nativeQueue = bounded.then(() => {}, () => {})
  return bounded
}

const online = (account: string) => {
  const state = connectionStore.getState()
  return state.status === 'online' && bare(state.jid) === account
}
const isRegistration = (record: Partial<Registration>): record is Registration =>
  Boolean(record.generation && record.registration)

async function retire(records: Registration[], owner: Account, adapter: AndroidPushProvider, xmpp: XmppPushRegistration, next?: PushAppServerRegistration, enableSent = true) {
  const canRetire = () => current === owner && online(owner.account)
  if (!canRetire()) return
  const deadline = Date.now() + NATIVE_DEADLINE_MS
  const disables = new Map<string, Promise<void>>()
  await Promise.all(records.map(async ({ registration, generation }) => {
    const { jid, node } = registration
    let disabled: Promise<void> | undefined
    if (enableSent && (!next || next.jid !== jid || next.node !== node)) {
      const key = JSON.stringify([jid, node])
      disabled = disables.get(key) ?? xmpp.disable(registration, 1000, { preserveStatus: true }).catch(() => {})
      disables.set(key, disabled)
    }
    // The disable has been dispatched; a slow reply must not withhold the
    // generation-scoped revocation or let it escape the logout deadline.
    const revoked = canRetire() && Date.now() < deadline ? adapter.revoke(generation, deadline - Date.now()).catch(() => {}) : undefined
    await Promise.all([disabled, revoked])
  }))
}

function trackRetirement(owner: Account, next?: Registration) {
  const adapter = provider
  const xmpp = push
  if (!adapter || !xmpp || current !== owner || !online(owner.account) || owner.retired.size === 0) return owner.retirement
  const records = [...owner.retired.values()].filter(record => record.generation !== next?.generation)
  owner.retired.clear()
  const prior = owner.retirement
  const retiring = Promise.all([prior, retire(records, owner, adapter, xmpp, next?.registration)]).then(() => {})
  owner.retirement = retiring
  void retiring.finally(() => { if (owner.retirement === retiring) owner.retirement = undefined })
  return retiring
}

async function waitForRetirement(retiring?: Promise<void>) {
  if (!retiring) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([retiring, new Promise<void>(resolve => { timer = setTimeout(resolve, NATIVE_DEADLINE_MS) })])
  } finally { clearTimeout(timer) }
}

async function reconcile(owner: Account, requested: number, previous: NativeStatus, adapter: AndroidPushProvider, xmpp: XmppPushRegistration) {
  const { account, revision } = owner
  const generation = crypto.randomUUID()
  const stillCurrent = () => owner === current && owner.revision === revision && online(account)
  try {
    if (!stillCurrent()) return
    const registration = await adapter.register(generation)
    if (!stillCurrent()) {
      await retire([{ registration, generation }], owner, adapter, xmpp, undefined, false)
      return
    }
    const attempt = { registration, generation }
    const enabling: NonNullable<Account['enabling']> = {
      attempt, previous: isRegistration(previous) ? previous : undefined, requested,
    }
    let activated = false
    // enable dispatches before awaiting its IQ reply. A retirement can send
    // disable on the same stream once native invalidation acknowledges.
    owner.enabling = enabling
    try {
      await xmpp.enable(registration)
      if (!stillCurrent()) return
      enabling.uncertainLease = previous.lease
      const result = await native('activate', account, {
        lease: previous.lease, generation, registration: { jid: registration.jid, node: registration.node },
      })
      enabling.uncertainLease = undefined
      activated = result.activated === true
      if (!activated && stillCurrent()) throw new Error('Android push owner changed')
      return activated && stillCurrent()
    } finally {
      if (owner.enabling === enabling && !owner.invalidation && !enabling.uncertainLease) {
        const retired = activated ? enabling.previous : attempt
        if (retired) owner.retired.set(retired.generation, retired)
        owner.enabling = undefined
        await waitForRetirement(trackRetirement(owner, activated ? attempt : enabling.previous))
      }
    }
  } catch {
    if (stillCurrent()) owner.failed = true
  }
}

async function refresh(register = false): Promise<void> {
  const owner = current
  const adapter = provider
  const xmpp = push
  if (!owner || owner.ending || !adapter || !xmpp) return
  const { account, revision } = owner
  try {
    // Cold restore and warm foreground already drive the SDK's SM/MAM path.
    // A generic tap is acknowledged, not a second connection or archive request.
    if (!document.hidden && (await native('consume', account)).consumed) {
      console.debug('[AndroidPush] Notification tap acknowledged')
    }
    const unresolved = owner.busy || owner.invalidation ? undefined : owner.enabling
    const snapshot = await native('status', account, unresolved?.uncertainLease ? { fenceActivation: unresolved.uncertainLease } : undefined)
    if (owner !== current || revision !== owner.revision) return
    if (!snapshot.available || snapshot.route !== adapter.route) { publish(unavailable); return }
    const { pushStatus } = connectionStore.getState()
    const optedIn = snapshot.optedIn === true
    const permission = snapshot.permission === true
    const connected = online(account)
    if (connected && owner.unsupported && !owner.invalidation && !owner.disarming) {
      publish({ provider: adapter.route, optedIn, phase: optedIn ? 'unsupported' : 'off' })
      return
    }
    const active = isRegistration(snapshot) ? snapshot : undefined
    if (!owner.invalidation) {
      // A lost activate reply does not say which record Android armed.
      if (unresolved && owner.enabling === unresolved) {
        for (const record of [unresolved.attempt, unresolved.previous]) {
          if (record && record.generation !== active?.generation) owner.retired.set(record.generation, record)
        }
        owner.enabling = undefined
        if (active?.generation === unresolved.attempt.generation) {
          owner.handled = unresolved.requested
          owner.failed = false
        }
      }
      trackRetirement(owner, active)
    }
    const validRegistration = snapshot.registered === true
    const discoveryFailed = pushStatus === 'unsupported' && !validRegistration
    const recoveringOptOut = owner.invalidation?.operation === 'preference' && owner.invalidation.failed
    const phase = recoveringOptOut ? 'failed' : !optedIn ? 'off' : !permission ? 'permission' : !connected ? 'offline' :
      owner.failed || discoveryFailed || owner.invalidation?.failed ? 'failed' : owner.busy || !validRegistration ? 'pending' : 'active'
    publish({ provider: adapter.route, optedIn, phase })
    if (!register || owner.busy || owner.enabling || owner.invalidation || !permission || !connected || !snapshot.lease || !optedIn) return
    if (pushStatus === 'unknown' || pushStatus === 'unsupported') {
      if ((!validRegistration || owner.requested > owner.handled) && !owner.checking && (owner.resumed || pushStatus === 'unsupported')) {
        owner.checking = true
        try { await xmpp.checkSupport(() => current === owner && revision === owner.revision && online(account)) }
        finally { owner.checking = false }
      }
      return
    }
    const requested = owner.requested
    if (validRegistration && requested === owner.handled && !owner.failed) return
    owner.busy = true
    owner.failed = false
    publish({ provider: adapter.route, optedIn, phase: 'pending' })
    try {
      const activated = await reconcile(owner, requested, snapshot, adapter, xmpp)
      if (activated) owner.handled = requested
    } finally { owner.busy = false }
    await refresh(owner.requested !== requested)
  } catch {
    if (owner === current && revision === owner.revision) {
      publish(owner.enabling || owner.invalidation ? { ...status, phase: 'failed' } : unavailable)
    }
  }
}

function syncPolicy(owner: Account) {
  if (!provider || owner.ending) return
  return native('policy', owner.account, {
    sound: useSettingsStore.getState().soundEnabled,
    quiet: quiet?.account === owner.account ? quiet.enabled : undefined,
  }).catch(() => {})
}

export function setAndroidPushQuiet(jid: string | null, enabled: boolean): void {
  const account = bare(jid)
  if (!account || current?.account !== account || !provider) return
  quiet = { account, enabled }
  void syncPolicy(current)
}

function supersedeDisarm(owner: Account) {
  owner.unsupported = false
  if (owner.invalidation?.operation === 'disarm' && owner.invalidation.failed) owner.invalidation = undefined
}

export function connectAndroidPush(client: AndroidPushClient): () => void {
  push = client.push
  const unsubscribe = client.subscribe(
    'connection:push-status',
    ({ status: next, confirmedUnsupported }) => {
      const owner = current
      if (!owner || !provider || owner.ending) return
      if (next === 'available') {
        supersedeDisarm(owner)
        if (!owner.checking) owner.requested++
      }
      if (confirmedUnsupported && (!owner.unsupported || owner.invalidation?.operation === 'disarm')) {
        owner.unsupported = true
        void disarmUnsupported(owner)
        return
      }
      void refresh(next === 'available')
    },
  )
  const unsubscribeSession = client.subscribe('connection:session', ({ kind }) => {
    if (!current || current.ending) return
    current.resumed = kind === 'resumed'
    if (kind === 'resumed') void refresh(true)
    else {
      supersedeDisarm(current)
      current.revision++
      current.requested++
    }
  })
  const onReturn = () => { if (!document.hidden) void refresh(status.phase === 'permission') }
  document.addEventListener('visibilitychange', onReturn)
  window.addEventListener('focus', onReturn)
  const unsubscribeSound = useSettingsStore.subscribe((next, prev) => {
    if (current && next.soundEnabled !== prev.soundEnabled) void syncPolicy(current)
  })
  if (current) void syncPolicy(current)
  void refresh(true)
  return () => {
    unsubscribe()
    unsubscribeSession()
    unsubscribeSound()
    document.removeEventListener('visibilitychange', onReturn)
    window.removeEventListener('focus', onReturn)
    if (push === client.push) push = undefined
  }
}

let accountChange = 0
export async function prepareAndroidPushAccount(jid: string): Promise<void> {
  if (!provider) return
  const account = bare(jid)
  if (!account || (current?.account === account && !current.ending)) return
  const ending = current ? endAndroidPushAccount() : undefined
  const change = ++accountChange
  await ending
  if (change !== accountChange) return
  const owner = newAccount(account)
  try { await native('prepare', account) }
  catch {
    throw new AndroidPushInvalidationError('Could not confirm Android push account change')
  }
  if (change !== accountChange) return
  current = owner
  await syncPolicy(owner)
  void refresh(true)
}

async function invalidate(owner: Account, operation: Invalidation): Promise<void> {
  const pending = { operation, failed: false }
  owner.invalidation = pending
  owner.revision++
  let snapshot: NativeStatus
  try {
    // The mutating call may commit and lose its reply, including the retired node.
    const active = await native('status', owner.account)
    if (owner.invalidation !== pending) return
    if (operation === 'disarm' && !owner.unsupported) {
      owner.invalidation = undefined
      return
    }
    if (isRegistration(active)) owner.retired.set(active.generation, active)
    snapshot = await native(operation, owner.account, operation === 'preference' ? { optedIn: false } : undefined)
  }
  catch (error) {
    pending.failed = true
    throw error
  }
  const enabling = owner.enabling
  owner.enabling = undefined
  for (const record of [isRegistration(snapshot) ? snapshot : undefined, enabling?.previous, enabling?.attempt]) {
    if (record) owner.retired.set(record.generation, record)
  }
  // Concurrent opt-out and logout share retirement already sent, not a held enable reply.
  await waitForRetirement(trackRetirement(owner))
  if (owner.invalidation === pending) owner.invalidation = undefined
}

async function disarmUnsupported(owner: Account) {
  if (owner.disarming || owner.ending || !owner.unsupported || owner.invalidation?.operation === 'preference') return
  owner.disarming = true
  try { await invalidate(owner, 'disarm') }
  catch {
    if (owner.unsupported) {
      if (current === owner && !owner.ending) publish({ provider: provider?.route ?? null, optedIn: status.optedIn, phase: 'failed' })
      return
    }
    supersedeDisarm(owner)
  } finally { owner.disarming = false }
  if (current === owner) void refresh(!owner.unsupported)
}

let logout: Promise<void> | undefined
export function endAndroidPushAccount(): Promise<void> {
  if (!provider) return Promise.resolve()
  return logout ??= retireAndroidAccount().finally(() => { logout = undefined })
}

async function retireAndroidAccount(): Promise<void> {
  const change = ++accountChange
  const owner = current
  if (owner) owner.ending = true
  try {
    if (owner) await invalidate(owner, 'revoke')
    else await native('revoke')
  } catch {
    throw new AndroidPushInvalidationError('Could not confirm Android push logout')
  }
  if (change === accountChange) {
    current = undefined
    quiet = undefined
    publish(unavailable)
  }
}

export async function setAndroidPushOptIn(optedIn: boolean): Promise<void> {
  const owner = current
  const adapter = provider
  if (!owner || owner.ending || !adapter || status.provider !== adapter.route) return
  if (!optedIn) {
    try { await invalidate(owner, 'preference') }
    catch (error) {
      if (current === owner && !owner.ending) publish({ ...status, phase: 'failed' })
      throw error
    }
  }
  else {
    if (owner.invalidation) return
    owner.revision++
    const result = await native('preference', owner.account, { optedIn })
    owner.requested++
    if (!result.permission) await requestNotificationPermission()
  }
  void refresh(optedIn)
}

export async function retryAndroidPush(): Promise<void> {
  const owner = current
  if (!owner || owner.ending) return
  const pending = owner.invalidation
  if (pending?.operation === 'preference' && pending.failed) await setAndroidPushOptIn(false)
  else if (pending?.operation === 'disarm' && owner.unsupported) await disarmUnsupported(owner)
  else void refresh(true)
}
