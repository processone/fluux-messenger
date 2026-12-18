import { connectionStore, type PushAppServerRegistration } from '@fluux/sdk'
import { requestNotificationPermission } from '@/hooks/useNotificationPermission'
import { enqueuePushChange, newPushSession, registrationNeeded, type XmppPushRegistration } from '@/hooks/nativePushSession'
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
let push: XmppPushRegistration | undefined
let current: ReturnType<typeof newAccount> | undefined
const bare = (jid?: string | null) => jid?.split('/')[0]
const newAccount = (account: string) => ({ account, queue: newPushSession(), busy: false, dirty: false, failed: false })
type Account = ReturnType<typeof newAccount>

/** Installed by an explicitly enabled build's adapter, before it can register. */
export function installAndroidPushProvider(adapter: AndroidPushProvider): void {
  if (provider) throw new Error('Android push provider already installed')
  provider = adapter
  adapter.onChange?.(() => {
    if (!current) return
    current.dirty = true
    void refresh(true)
  })
  void refresh(true)
}

let nativeQueue = Promise.resolve()
function native(operation: string, account?: string, args?: object): Promise<NativeStatus> {
  const command = nativeQueue.then(async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<NativeStatus>('android_push_update', { args: { operation, account, ...args } })
  })
  nativeQueue = command.then(() => {}, () => {})
  return command
}

const online = (account: string) => {
  const state = connectionStore.getState()
  return state.status === 'online' && bare(state.jid) === account
}
const isRegistration = (record: Partial<Registration>): record is Registration =>
  Boolean(record.generation && record.registration)

async function retire(record: Registration, owner: Account, adapter: AndroidPushProvider, xmpp: XmppPushRegistration, next?: PushAppServerRegistration) {
  const canRetire = () => (!current || current === owner) && online(owner.account)
  if (!canRetire()) return
  const deadline = Date.now() + 1500
  const { registration, generation } = record
  if (!next || next.jid !== registration.jid || next.node !== registration.node) {
    await xmpp.disable(registration, 1000, { preserveStatus: true }).catch(() => {})
  }
  if (canRetire() && Date.now() < deadline) {
    await adapter.revoke(generation, deadline - Date.now()).catch(() => {})
  }
}

async function reconcile(owner: Account, previous: NativeStatus, adapter: AndroidPushProvider, xmpp: XmppPushRegistration) {
  const { account, queue } = owner
  const generation = crypto.randomUUID()
  const revision = queue.generation
  const stillCurrent = () => owner === current && queue.generation === revision && online(account)
  let registration: PushAppServerRegistration | undefined
  let activated = false
  try {
    if (!stillCurrent()) return
    registration = await adapter.register(generation)
    if (!stillCurrent()) return
    await xmpp.enable(registration)
    if (!stillCurrent()) return
    const result = await native('activate', account, {
      lease: previous.lease, generation, registration: { jid: registration.jid, node: registration.node },
    })
    activated = result.activated === true
    if (!activated) throw new Error('Android push owner changed')
    if (isRegistration(previous)) await retire(previous, owner, adapter, xmpp, registration)
  } catch {
    if (stillCurrent()) owner.failed = true
  } finally {
    if (registration && !activated) {
      await retire({ registration, generation }, owner, adapter, xmpp, previous.registration)
    }
  }
}

async function refresh(register = false): Promise<void> {
  const owner = current
  const adapter = provider
  const xmpp = push
  if (!owner || !adapter || !xmpp) return
  const { account, queue } = owner
  const revision = queue.generation
  try {
    // Cold restore and warm foreground already drive the SDK's SM/MAM path.
    // A generic tap is acknowledged, not a second connection or archive request.
    if (!document.hidden) await native('consume', account)
    const snapshot = await native('status', account)
    if (owner !== current || revision !== queue.generation) return
    if (!snapshot.available || snapshot.route !== adapter.route) { publish(unavailable); return }
    const { pushStatus } = connectionStore.getState()
    const optedIn = snapshot.optedIn === true
    const permission = snapshot.permission === true
    const connected = online(account)
    const phase = !optedIn ? 'off' : !permission ? 'permission' : !connected ? 'offline' :
      pushStatus === 'unsupported' ? 'unsupported' : owner.failed ? 'failed' :
        owner.busy || !snapshot.registered || pushStatus !== 'enabled' ? 'pending' : 'active'
    publish({ provider: adapter.route, optedIn, phase })
    if (!register || owner.busy || !permission || !connected || !snapshot.lease ||
      !registrationNeeded(pushStatus, optedIn, owner.dirty || !snapshot.registered)) return
    owner.busy = true
    owner.dirty = false
    owner.failed = false
    publish({ provider: adapter.route, optedIn, phase: 'pending' })
    try {
      await enqueuePushChange(queue, () => queue.generation === revision
        ? reconcile(owner, snapshot, adapter, xmpp) : Promise.resolve())
    } finally { owner.busy = false }
    await refresh(owner.dirty)
  } catch {
    if (owner === current && revision === queue.generation) publish(unavailable)
  }
}

export function connectAndroidPush(xmpp: XmppPushRegistration): () => void {
  push = xmpp
  const unsubscribe = connectionStore.subscribe(
    state => state.pushStatus,
    next => { void refresh(next === 'available') },
  )
  const onReturn = () => { if (!document.hidden) void refresh(status.phase === 'permission') }
  document.addEventListener('visibilitychange', onReturn)
  window.addEventListener('focus', onReturn)
  const syncSound = () => {
    if (current && provider) void native('sound', current.account, {
      sound: useSettingsStore.getState().soundEnabled,
    }).catch(() => {})
  }
  const unsubscribeSound = useSettingsStore.subscribe((next, prev) => {
    if (next.soundEnabled !== prev.soundEnabled) syncSound()
  })
  syncSound()
  void refresh(true)
  return () => {
    unsubscribe()
    unsubscribeSound()
    document.removeEventListener('visibilitychange', onReturn)
    window.removeEventListener('focus', onReturn)
    if (push === xmpp) push = undefined
  }
}

let accountChange = 0
export async function prepareAndroidPushAccount(jid: string): Promise<void> {
  const account = bare(jid)
  if (!account || current?.account === account) return
  const ending = current ? endAndroidPushAccount() : undefined
  const change = ++accountChange
  await ending
  if (change !== accountChange) return
  const owner = newAccount(account)
  current = owner
  // Even without a JS adapter this clears stale ownership before another account can connect.
  await native('prepare', account).catch(() => {})
  if (provider && owner === current) {
    await native('sound', account, { sound: useSettingsStore.getState().soundEnabled }).catch(() => {})
    void refresh(true)
  }
}

async function revokeAfterLocal(owner: Account, snapshot: NativeStatus) {
  const adapter = provider
  const xmpp = push
  if (!adapter || !xmpp || !isRegistration(snapshot) || !online(owner.account)) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      enqueuePushChange(owner.queue, () => retire(snapshot, owner, adapter, xmpp)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 1500) }),
    ])
  } finally { clearTimeout(timer) }
}

export async function endAndroidPushAccount(): Promise<void> {
  accountChange++
  const owner = current
  current = undefined
  if (owner) owner.queue.generation++
  publish(unavailable)
  const snapshot = await native('revoke', owner?.account).catch(() => undefined)
  if (owner && snapshot) await revokeAfterLocal(owner, snapshot)
}

export async function setAndroidPushOptIn(optedIn: boolean): Promise<void> {
  const owner = current
  const adapter = provider
  if (!owner || !adapter || status.provider !== adapter.route) return
  const revision = ++owner.queue.generation
  if (owner !== current || revision !== owner.queue.generation) return
  const result = await native('preference', owner.account, { optedIn })
  if (!optedIn) await revokeAfterLocal(owner, result)
  else if (!result.permission) await requestNotificationPermission()
  void refresh(optedIn)
}

export function retryAndroidPush(): void { void refresh(true) }
