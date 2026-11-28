import type { ModuleDependencies } from './BaseModule'
import { getBareJid } from '../jid'
import { generateUUID } from '../../utils/uuid'
import { withConsentStorage, holdConsentAttempt, consentAttemptIdle } from './roomReadConsentStorage'
import { canonicalRoomPreferenceJid, RoomReadPreference, type RoomReadPreferenceResult } from './RoomReadPreference'

export const ROOM_READ_SUPPRESSION_PREFIX = 'fluux-room-read-suppression:'
export interface SharedRoomReadConsentState {
  enabled: boolean
  saving: boolean
  server: 'on' | 'off' | 'unknown'
  suppressionSaved: boolean
  legacyRetired: boolean
  error?: 'remote' | 'local' | 'upgrade'
}
interface Slot { revision: number; noticeRevision: number; state: SharedRoomReadConsentState; current?: () => boolean }
interface DenialSnapshot { stored: string | null | undefined; memory: string | undefined }
type DenialClear = 'cleared' | 'changed' | 'failed'
const denialId = (raw: string | null | undefined) => /^[pfa]:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(raw ?? '') ? raw?.slice(2) : undefined
const token = (raw: string) => denialId(raw) === undefined ? 'raw:' + raw : 'id:' + denialId(raw)
function records(raw: string | null | undefined): string[] {
  if (raw == null) return []
  try {
    const values: unknown = JSON.parse(raw)
    if (Array.isArray(values) && values.length && values.every(value => typeof value === 'string')
      && new Set(values.map(token)).size === values.length) return values
  } catch { /* Legacy single-attempt records are not JSON. */ }
  return [raw]
}
const acceptedRecord = (raw: string | null | undefined) => raw?.startsWith('a:') === true && denialId(raw) !== undefined
const acceptedOff = (raw: string | null | undefined) => records(raw).length > 0 && records(raw).every(acceptedRecord)
function storeRecords(key: string, values: string[]) {
  if (!values.length) localStorage.removeItem(key)
  else localStorage.setItem(key, values.length === 1 ? values[0] : JSON.stringify(values))
}
const attemptName = (raw: string) => 'fluux-room-read-attempt:' + denialId(raw)
function sameDenial(left: string | null | undefined, right: string | null | undefined) {
  const id = denialId(left)
  // A receipt advances the same Off; only another token represents a newer choice.
  return left === right || id !== undefined && id === denialId(right)
}
const initial = (): SharedRoomReadConsentState => ({ enabled: false, saving: false, server: 'unknown', suppressionSaved: true, legacyRetired: false })
const unavailable = Object.freeze(initial())
// A replacement module must join native ownership release, not the old wire reply.
let releasingSaves: Promise<void> = Promise.resolve()

/** Server grants are memory-only; the only durable state is a failed or pending Off. */
export class RoomReadConsentController {
  private readonly preference: RoomReadPreference
  private slots = new Map<string, Slot>()
  private denied = new Map<string, { raw: string; erased: () => boolean }>()
  private saves = new Set<{ current: () => boolean; stop: () => void; done: () => Promise<boolean> }>()
  private listeners = new Set<() => void>()
  private identity: string | null | undefined
  private connection: ReturnType<ModuleDependencies['getXmpp']> | undefined
  private epoch = 0
  private disposed = false
  private retirement?: { account: string; current: () => boolean; task: Promise<boolean> }

  constructor(private readonly deps: ModuleDependencies,
    private readonly retireLegacy: (account: string, isCurrent: () => boolean) => Promise<boolean>,
    private readonly captureErasure: (account: string) => (() => boolean) & { bound?: () => boolean } = () => () => false) {
    this.preference = new RoomReadPreference(deps)
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage)
  }

  private onStorage = (event: StorageEvent) => {
    if (event.key === null) { void this.retireErased(); return }
    if (!event.key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) return
    let affected: unknown
    try { affected = JSON.parse(event.key.slice(ROOM_READ_SUPPRESSION_PREFIX.length)) } catch { return }
    const account = this.syncSession()
    if (!Array.isArray(affected) || affected.length !== 2 || typeof affected[0] !== 'string' || typeof affected[1] !== 'string') return
    const room = canonicalRoomPreferenceJid(affected[1])
    if (!room) return
    const memory = this.memory(event.key)
    if (memory !== undefined && records(event.oldValue).some(raw => sameDenial(memory, raw))
      && !records(event.newValue).some(raw => sameDenial(memory, raw))) this.denied.delete(event.key)
    if (affected[0] !== account) return
    const slot = this.slots.get(room)
    // Another tab's denial is not a cancellation of this explicit save.
    if (!slot) return
    this.notice(room)
  }
  notice(roomAddress: string) {
    this.syncSession()
    const room = canonicalRoomPreferenceJid(roomAddress)
    if (!room) return
    const slot = this.slots.get(room)
    if (!slot) return
    if (slot.state.saving) { slot.noticeRevision++; return }
    slot.revision++
    this.update(slot, initial())
    void this.refresh(room)
  }
  clearSuppression(account: string | null, allAccounts = false) {
    const prefix = ROOM_READ_SUPPRESSION_PREFIX + JSON.stringify([account]).slice(0, -1) + ','
    for (const key of this.denied.keys()) if (allAccounts || account && key.startsWith(prefix)) this.denied.delete(key)
  }
  private memory(key: string): string | undefined {
    const entry = this.denied.get(key)
    if (entry?.erased()) { this.denied.delete(key); return undefined }
    return entry?.raw
  }
  private remember(key: string, raw: string) {
    const entry = this.denied.get(key)
    if (entry && !entry.erased()) entry.raw = raw
  }
  expirePermissions() {
    this.syncSession()
    for (const slot of this.slots.values()) {
      if (slot.state.saving && slot.current?.()) continue
      slot.revision++
      this.update(slot, initial())
    }
    return this.cancelExpiredSaves()
  }
  retireErased() {
    for (const key of this.denied.keys()) this.memory(key)
    this.syncSession()
    for (const slot of this.slots.values()) if (slot.current && !slot.current()) {
      slot.revision++
      this.update(slot, initial())
    }
    return this.cancelExpiredSaves()
  }
  private syncSession() {
    const identity = this.deps.getCurrentJid()
    const connection = this.deps.getXmpp()
    if (identity !== this.identity || connection !== this.connection) {
      const sameAccount = getBareJid(identity ?? '') === getBareJid(this.identity ?? '')
      this.identity = identity; this.connection = connection; this.epoch++; this.retirement = undefined
      if (!sameAccount) this.slots.clear()
      else for (const slot of this.slots.values()) { slot.revision++; slot.state = initial() }
      this.cancelExpiredSaves()
    }
    return getBareJid(identity ?? '')
  }
  private key(account: string, room: string) { return ROOM_READ_SUPPRESSION_PREFIX + JSON.stringify([account, room]) }
  private slot(room: string): Slot {
    let slot = this.slots.get(room)
    if (!slot) { slot = { revision: 0, noticeRevision: 0, state: initial() }; this.slots.set(room, slot) }
    return slot
  }
  private snapshot(key: string): DenialSnapshot {
    let stored: string | null | undefined
    try { stored = localStorage.getItem(key) } catch { /* Unreadable denial cannot be retired. */ }
    return { stored, memory: this.memory(key) }
  }
  private suppresses(account: string, room: string) {
    const { stored, memory } = this.snapshot(this.key(account, room))
    const values = records(stored)
    return {
      denied: memory !== undefined || stored !== null,
      saved: stored !== undefined && (memory === undefined || values.includes(memory)),
      accepted: memory === undefined ? acceptedOff(stored) : acceptedRecord(memory) && stored !== undefined
        && values.every(raw => sameDenial(raw, memory) || acceptedRecord(raw)),
    }
  }
  private async storeDenial(key: string, raw: string, current: () => boolean): Promise<boolean> {
    try {
      return await withConsentStorage(() => {
        if (!current() || this.memory(key) !== raw) return false
        const values = records(localStorage.getItem(key)).filter(value => !sameDenial(value, raw))
        storeRecords(key, [...values, raw])
        return records(localStorage.getItem(key)).includes(raw)
      })
    } catch { return false }
  }
  private async settleOff(key: string, pending: string, phase: 'a' | 'f', current: () => boolean) {
    if (!current() || this.memory(key) !== pending) return
    const settled = phase + ':' + pending.slice(2)
    this.remember(key, settled)
    try {
      await withConsentStorage(() => {
        if (!current() || this.memory(key) !== settled) return
        const values = records(localStorage.getItem(key))
        if (!values.includes(pending)) return
        storeRecords(key, values.map(raw => raw === pending ? settled : raw))
      })
    } catch { /* Memory stays fail-closed when its settled denial cannot be saved. */ }
  }
  private cancelExpiredSaves(): Promise<void> {
    const stopped: Promise<boolean>[] = []
    for (const save of this.saves) if (!save.current()) { save.stop(); stopped.push(save.done()) }
    if (stopped.length) releasingSaves = Promise.all([releasingSaves, Promise.allSettled(stopped)]).then(() => {})
    return releasingSaves
  }
  private async saveOwned(key: string, pending: string | undefined, current: () => boolean, action: (current: () => boolean) => Promise<boolean>): Promise<boolean> {
    let stop!: () => void
    const cancelled = new Promise<boolean>(resolve => { stop = () => resolve(false) })
    let request = Promise.resolve(false)
    let alive = true
    const ownedCurrent = () => alive && current()
    const save = { current: ownedCurrent, stop, done: () => request }
    this.saves.add(save)
    request = (async () => {
      let release: (() => Promise<boolean>) | undefined
      let started = false
      const preserve = async (raw: string) => {
        if (pending && this.memory(key) === pending) {
          this.remember(key, raw)
          // Cancellation cannot discard an Off intent; an explicit clear or
          // superseding choice still removes its memory generation first.
          await this.storeDenial(key, raw, () => this.memory(key) === raw)
        }
      }
      try {
        if (pending) {
          release = await holdConsentAttempt(attemptName(pending), () => { alive = false; stop() })
          await preserve(ownedCurrent() ? pending : 'f:' + pending.slice(2))
        }
        if (!ownedCurrent()) return false
        started = true
        // The connection outlives the action, not a shared room mutex. Other
        // attempts can persist their own denial while this wire reply is held.
        return await Promise.race([action(ownedCurrent), cancelled])
      } catch {
        if (!started && pending) await preserve('f:' + pending.slice(2))
        return false
      } finally { await release?.() }
    })()
    try { return await request } finally { this.saves.delete(save) }
  }
  private async captureDenial(key: string, current: () => boolean, own?: string): Promise<{ snapshot: DenialSnapshot; canRetire: Set<string> }> {
    await releasingSaves
    const snapshot = current() ? this.snapshot(key) : { stored: undefined, memory: undefined }, canRetire = new Set<string>()
    const stored = records(snapshot.stored), position = stored.findIndex(raw => sameDenial(raw, own))
    for (const raw of new Set([...stored, ...records(snapshot.memory)])) {
      // Across realms, a queued native probe may wait for its owner. Only wait
      // for earlier intents; two overlapping Off attempts must not wait on each other.
      if (own !== undefined && !sameDenial(raw, own) && (position < 0 || stored.indexOf(raw) > position)) continue
      if (!current()) break
      try {
        if (denialId(raw) === undefined || sameDenial(raw, own) || await consentAttemptIdle(attemptName(raw))) canRetire.add(token(raw))
      } catch { /* Unknown ownership cannot authorize retiring this denial. */ }
    }
    return { snapshot, canRetire }
  }
  private async clearDenial(key: string, snapshot: DenialSnapshot, current: () => boolean, canRetire: Set<string>): Promise<DenialClear> {
    try {
      return await withConsentStorage<DenialClear>(() => {
        // The same lock orders every denial write, so compare/remove cannot erase a newer tab's Off.
        if (!current() || snapshot.stored === undefined || !sameDenial(this.memory(key), snapshot.memory)) return 'changed'
        const captured = records(snapshot.stored)
        const stored = records(localStorage.getItem(key))
        const remaining = stored.filter(raw => !captured.some(old => sameDenial(raw, old) && canRetire.has(token(old))))
        storeRecords(key, remaining)
        if (localStorage.getItem(key) !== (remaining.length === 0 ? null : remaining.length === 1 ? remaining[0] : JSON.stringify(remaining))) return 'failed'
        if (snapshot.memory !== undefined && canRetire.has(token(snapshot.memory))
          && !remaining.some(raw => sameDenial(raw, snapshot.memory))) this.denied.delete(key)
        return 'cleared'
      })
    } catch { return 'failed' }
  }
  private update(slot: Slot, state: SharedRoomReadConsentState) {
    if (JSON.stringify(slot.state) === JSON.stringify(state)) return
    slot.state = state
    for (const listener of this.listeners) listener()
  }
  private boundary(room: string, slot: Slot, isCurrent: () => boolean, erased = this.captureErasure(getBareJid(this.identity ?? ''))) {
    const identity = this.identity
    const connection = this.connection
    const epoch = this.epoch
    const revision = ++slot.revision
    this.cancelExpiredSaves()
    const current = () => !this.disposed && identity === this.deps.getCurrentJid() && connection === this.deps.getXmpp()
      && epoch === this.epoch && this.slots.get(room) === slot && revision === slot.revision && isCurrent() && !erased()
    slot.current = current
    return current
  }
  private async retire(account: string, erased: (() => boolean) & { bound?: () => boolean }): Promise<boolean> {
    if (this.retirement?.account === account && this.retirement.current()) return this.retirement.task
    const identity = this.identity, connection = this.connection, epoch = this.epoch
    const current = () => !this.disposed && identity === this.deps.getCurrentJid() && connection === this.deps.getXmpp()
      && epoch === this.epoch && account === getBareJid(this.deps.getCurrentJid() ?? '') && !erased() && erased.bound?.() !== false
    const entry = { account, current, task: Promise.resolve(false) }
    // The retiree must recheck this guard inside its commit, after any coordination await.
    entry.task = Promise.resolve().then(() => current() ? this.retireLegacy(account, current) : false).catch(() => false).finally(() => {
      if (this.retirement === entry) this.retirement = undefined
    })
    this.retirement = entry
    return entry.task
  }
  private apply(account: string, room: string, slot: Slot, result: RoomReadPreferenceResult, legacyRetired: boolean, settled = true, localSaved = true) {
    const suppression = this.suppresses(account, room)
    const server = result.status === 'confirmed' ? result.enabled ? 'on' : 'off' : result.status === 'absent' ? 'off' : 'unknown'
    const saved = localSaved && suppression.saved
    this.update(slot, {
      enabled: settled && saved && legacyRetired && server === 'on' && !suppression.denied,
      saving: false, server, suppressionSaved: saved, legacyRetired,
      error: !saved ? 'local' : !legacyRetired ? 'upgrade'
        : !settled || server === 'unknown' || suppression.denied && server !== 'off' ? 'remote' : undefined,
    })
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  state(roomAddress: string): Readonly<SharedRoomReadConsentState> {
    const account = this.syncSession()
    const room = canonicalRoomPreferenceJid(roomAddress)
    if (!room || !account || this.disposed) return unavailable
    const slot = this.slot(room)
    const suppression = this.suppresses(account, room)
    if (suppression.denied && slot.state.enabled) slot.state = { ...slot.state, enabled: false }
    if (!slot.state.saving && !suppression.saved && slot.state.error !== 'local')
      slot.state = { ...slot.state, enabled: false, suppressionSaved: false, error: 'local' }
    if (!slot.state.saving && suppression.denied && slot.state.server !== 'off' && slot.state.error === undefined)
      slot.state = { ...slot.state, error: 'remote' }
    return slot.state
  }
  isEnabledFor(room: string) { return this.state(room).enabled }
  rooms(): string[] {
    this.syncSession()
    return [...this.slots.keys()].filter(room => this.isEnabledFor(room))
  }
  async refresh(roomAddress: string, isCurrent: () => boolean = () => true): Promise<boolean> {
    const account = this.syncSession(), room = canonicalRoomPreferenceJid(roomAddress)
    if (!account || !room || this.disposed || !isCurrent()) return false
    const slot = this.slot(room)
    if (slot.state.saving) { slot.noticeRevision++; return false }
    const erased = this.captureErasure(account)
    const current = this.boundary(room, slot, isCurrent, erased), key = this.key(account, room)
    const { snapshot, canRetire } = await this.captureDenial(key, current)
    if (!current()) return false
    const suppression = this.suppresses(account, room)
    const legacyRetired = await this.retire(account, erased)
    if (!current()) return false
    if (!legacyRetired) { this.apply(account, room, slot, { status: 'unavailable' }, false); return false }
    const result = await this.preference.read(room, current)
    if (!current()) return false
    const off = result.status === 'absent' || result.status === 'confirmed' && !result.enabled
    const resolve = off || result.status === 'confirmed' && suppression.accepted
    const cleared = resolve ? await this.clearDenial(key, snapshot, current, canRetire) : 'cleared'
    if (!current()) return false
    this.apply(account, room, slot, result, true, true, cleared !== 'failed')
    return this.isEnabledFor(room)
  }
  async setRoomEnabled(roomAddress: string, enabled: boolean, isCurrent: (() => boolean) & { bound?: () => boolean } = () => true): Promise<boolean> {
    const account = this.syncSession(), room = canonicalRoomPreferenceJid(roomAddress)
    if (!account || !room || this.disposed || !isCurrent()) return false
    const slot = this.slot(room), key = this.key(account, room)
    const erased = this.captureErasure(account)
    const current = this.boundary(room, slot, () => isCurrent() && (!enabled || isCurrent.bound?.() !== false), erased), revision = slot.revision
    const pending = enabled ? undefined : 'p:' + generateUUID()
    if (pending) this.denied.set(key, { raw: pending, erased })
    this.update(slot, { ...slot.state, enabled: false, saving: true, error: undefined })
    try {
      if (enabled && isCurrent.bound?.() === false) {
        if (isCurrent() && !erased()) this.apply(account, room, slot, { status: 'unavailable' }, false)
        return false
      }
      let started = false
      const result = await this.saveOwned(key, pending, current, async current => {
        started = true
        let { snapshot, canRetire } = await this.captureDenial(key, current, pending)
        if (!current()) return false
        const legacyRetired = await this.retire(account, erased)
        if (!current()) return false
        if (enabled && !legacyRetired) { this.apply(account, room, slot, { status: 'unavailable' }, false); return false }
        const receipt = async (phase: 'a' | 'f') => {
          if (!pending) return
          await this.settleOff(key, pending, phase, current)
          const latest = this.snapshot(key)
          // A different denial is newer; only this attempt's settlement or a removed row can advance its snapshot.
          if (latest.stored === null || records(latest.stored).every(raw => records(snapshot.stored).some(old => sameDenial(old, raw)))) snapshot.stored = latest.stored
          snapshot.memory = latest.memory
        }
        let observed = slot.noticeRevision
        const { result: savedResult, accepted, confirmable } = await this.preference.writeWithReceipt(room, enabled, current, () => receipt('a'))
        if (pending && !accepted) await receipt('f')
        if (!current()) return false
        let result = savedResult
        while (current()) {
          if (observed !== slot.noticeRevision) {
            observed = slot.noticeRevision
            const captured = await this.captureDenial(key, current, pending)
            if (captured.snapshot.stored === null || acceptedOff(captured.snapshot.stored)) ({ snapshot, canRetire } = captured)
            // Adopting a pending Off would let this older On erase it; replaying the write could overwrite the peer's newer choice.
            result = await this.preference.read(room, current)
            continue
          }
          const matches = result.status === 'confirmed' && result.enabled === enabled || !enabled && result.status === 'absent'
          const settled = (!enabled || confirmable) && (matches || accepted && result.status === 'confirmed')
          const cleared = settled ? await this.clearDenial(key, snapshot, current, canRetire) : 'cleared'
          if (!current()) return false
          if (observed !== slot.noticeRevision) continue
          this.apply(account, room, slot, result, legacyRetired, settled, cleared !== 'failed')
          const state = this.state(room)
          return current() && settled && cleared !== 'failed' && state.legacyRetired && state.suppressionSaved
            && (state.server === 'off' || state.enabled)
        }
        return false
      })
      if (!started && current()) {
        const { saved } = this.suppresses(account, room)
        this.update(slot, { ...initial(), suppressionSaved: saved, error: saved ? 'remote' : 'local' })
      }
      return result
    } finally {
      if (this.slots.get(room) === slot && slot.revision === revision && slot.state.saving)
        this.update(slot, { ...slot.state, enabled: false, saving: false, server: 'unknown' })
    }
  }
  /** Invalidation is immediate; the promise also joins native ownership cleanup. */
  invalidate(clearSuppression = false) {
    const account = this.syncSession()
    this.epoch++; this.retirement = undefined
    const released = this.cancelExpiredSaves()
    if (clearSuppression) {
      this.clearSuppression(account)
    }
    for (const slot of this.slots.values()) { slot.revision++; slot.state = initial() }
    for (const listener of this.listeners) listener()
    return released
  }
  async refreshAll() {
    this.syncSession()
    await Promise.all([...this.slots.keys()].map(room => this.refresh(room)))
  }
  // Provider bindings resume the same instance after development-mode effect cleanup.
  resumeLifecycle() {
    if (!this.disposed) return
    this.disposed = false
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage)
  }
  dispose() {
    this.disposed = true
    const released = this.invalidate()
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage)
    this.listeners.clear()
    return released
  }
}
