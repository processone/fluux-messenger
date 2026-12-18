import { connectionStore, type PushAppServerRegistration } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { requestNotificationPermission } from '@/hooks/useNotificationPermission'
import { enqueuePushChange, newPushSession, type XmppPushRegistration } from '@/hooks/nativePushSession'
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
interface AndroidPushClient {
  push: XmppPushRegistration & Pick<XMPPClient['push'], 'checkSupport'>
  subscribe: XMPPClient['subscribe']
}
let push: AndroidPushClient['push'] | undefined
let quiet: { account: string; enabled: boolean } | undefined
let current: ReturnType<typeof newAccount> | undefined
const bare = (jid?: string | null) => jid?.split('/')[0]
const newAccount = (account: string) => ({ account, queue: newPushSession(), busy: false, requested: 0, handled: 0, resumed: false, checking: false, unsupported: false, failed: false })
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

async function retire(record: Registration, owner: Account, adapter: AndroidPushProvider, xmpp: XmppPushRegistration, next?: PushAppServerRegistration, enableSent = true) {
  const canRetire = () => (!current || current === owner) && online(owner.account)
  if (!canRetire()) return
  const deadline = Date.now() + 1500
  const { registration, generation } = record
  if (enableSent && (!next || next.jid !== registration.jid || next.node !== registration.node)) {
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
  try {
    if (!stillCurrent()) return
    const registration = await adapter.register(generation)
    if (!stillCurrent()) {
      await retire({ registration, generation }, owner, adapter, xmpp, undefined, false)
      return
    }
    // Endpoint acquisition is not on the XMPP stream. Only queue the part
    // whose enable must settle before retirement can disable it.
    return await enqueuePushChange(queue, async () => {
      let enableSent = false
      let activated = false
      try {
        if (!stillCurrent()) return
        enableSent = true
        await xmpp.enable(registration)
        if (!stillCurrent()) return
        const result = await native('activate', account, {
          lease: previous.lease, generation, registration: { jid: registration.jid, node: registration.node },
        })
        activated = result.activated === true
        if (!activated) throw new Error('Android push owner changed')
        if (isRegistration(previous)) await retire(previous, owner, adapter, xmpp, registration)
        return true
      } finally {
        if (!activated) await retire({ registration, generation }, owner, adapter, xmpp, previous.registration, enableSent)
      }
    })
  } catch {
    if (stillCurrent()) owner.failed = true
  }
}

async function refresh(register = false): Promise<void> {
  const owner = current
  const adapter = provider
  const xmpp = push
  if (!owner || owner.queue.ending || !adapter || !xmpp) return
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
    if (connected && owner.unsupported) {
      publish({ provider: adapter.route, optedIn, phase: optedIn ? 'unsupported' : 'off' })
      return
    }
    const validRegistration = snapshot.registered === true
    const discoveryFailed = pushStatus === 'unsupported' && !validRegistration
    const phase = !optedIn ? 'off' : !permission ? 'permission' : !connected ? 'offline' :
      owner.failed || discoveryFailed ? 'failed' : owner.busy || !validRegistration ? 'pending' : 'active'
    publish({ provider: adapter.route, optedIn, phase })
    if (!register || owner.busy || !permission || !connected || !snapshot.lease || !optedIn) return
    if (pushStatus === 'unknown' || pushStatus === 'unsupported') {
      if ((!validRegistration || owner.requested > owner.handled) && !owner.checking && (owner.resumed || pushStatus === 'unsupported')) {
        owner.checking = true
        try { await xmpp.checkSupport(() => current === owner && revision === queue.generation && online(account)) }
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
      const activated = await reconcile(owner, snapshot, adapter, xmpp)
      if (activated) owner.handled = requested
    } finally { owner.busy = false }
    await refresh(owner.requested !== requested)
  } catch {
    if (owner === current && revision === queue.generation) publish(unavailable)
  }
}

function syncPolicy(owner: Account) {
  if (!provider || owner.queue.ending) return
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

export function connectAndroidPush(client: AndroidPushClient): () => void {
  push = client.push
  const unsubscribe = client.subscribe(
    'connection:push-status',
    ({ status: next, confirmedUnsupported }) => {
      const owner = current
      if (!owner || !provider || owner.queue.ending) return
      if (next === 'available') {
        owner.unsupported = false
        if (!owner.checking) owner.requested++
      }
      if (confirmedUnsupported && !owner.unsupported) {
        owner.unsupported = true
        // Invalidate work already in flight before issuing the native disarm.
        owner.queue.generation++
        void native('disarm', owner.account).then(retired => {
          if (isRegistration(retired)) void revokeAfterLocal(owner, retired)
          void refresh()
        }).catch(() => {
          if (current === owner) publish({ provider: provider?.route ?? null, optedIn: status.optedIn, phase: 'failed' })
        })
        return
      }
      void refresh(next === 'available')
    },
  )
  const unsubscribeSession = client.subscribe('connection:session', ({ kind }) => {
    if (!current || current.queue.ending) return
    current.resumed = kind === 'resumed'
    if (kind === 'resumed') void refresh(true)
    else {
      current.unsupported = false
      current.queue.generation++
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
  if (!account || (current?.account === account && !current.queue.ending)) return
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
  if (!provider) return
  const change = ++accountChange
  const owner = current
  if (owner) {
    owner.queue.ending = true
    owner.queue.generation++
  }
  let snapshot: NativeStatus | undefined
  try { snapshot = await native('revoke', owner?.account) }
  catch {
    throw new AndroidPushInvalidationError('Could not confirm Android push logout')
  }
  if (change === accountChange) {
    current = undefined
    quiet = undefined
    publish(unavailable)
  }
  if (owner && snapshot) await revokeAfterLocal(owner, snapshot)
}

export async function setAndroidPushOptIn(optedIn: boolean): Promise<void> {
  const owner = current
  const adapter = provider
  if (!owner || owner.queue.ending || !adapter || status.provider !== adapter.route) return
  const revision = ++owner.queue.generation
  if (owner !== current || revision !== owner.queue.generation) return
  const result = await native('preference', owner.account, { optedIn })
  if (!optedIn) await revokeAfterLocal(owner, result)
  else {
    owner.requested++
    if (!result.permission) await requestNotificationPermission()
  }
  void refresh(optedIn)
}

export function retryAndroidPush(): void { void refresh(true) }
