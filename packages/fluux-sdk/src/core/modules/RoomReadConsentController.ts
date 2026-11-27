import type { ModuleDependencies } from './BaseModule'
import { getBareJid } from '../jid'
import { generateUUID } from '../../utils/uuid'
import { withConsentStorage } from './roomReadConsentStorage'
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
interface Slot { revision: number; noticeRevision: number; state: SharedRoomReadConsentState }
interface DenialSnapshot { stored: string | null | undefined; memory: string | undefined }
type DenialClear = 'cleared' | 'changed' | 'failed'
const denialId = (raw: string | null | undefined) => /^[pfa]:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(raw ?? '') ? raw?.slice(2) : undefined
const acceptedOff = (raw: string | null | undefined) => raw?.startsWith('a:') === true && denialId(raw) !== undefined
const pendingOff = (raw: string | null | undefined) => raw?.startsWith('p:') === true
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
  private denied = new Map<string, string>()
  private saves = new Set<{ current: () => boolean; stop: () => void; done: () => Promise<boolean> }>()
  private listeners = new Set<() => void>()
  private identity: string | null | undefined
  private connection: ReturnType<ModuleDependencies['getXmpp']> | undefined
  private epoch = 0
  private disposed = false
  private retirement?: { account: string; task: Promise<boolean> }

  constructor(private readonly deps: ModuleDependencies,
    private readonly retireLegacy: (account: string, isCurrent: () => boolean) => Promise<boolean>) {
    this.preference = new RoomReadPreference(deps)
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage)
  }

  private onStorage = (event: StorageEvent) => {
    if (event.key === null) { this.invalidate(); void this.refreshAll(); return }
    if (!event.key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) return
    let affected: unknown
    try { affected = JSON.parse(event.key.slice(ROOM_READ_SUPPRESSION_PREFIX.length)) } catch { return }
    const account = this.syncSession()
    if (!Array.isArray(affected) || affected.length !== 2 || typeof affected[0] !== 'string' || typeof affected[1] !== 'string') return
    const room = canonicalRoomPreferenceJid(affected[1])
    if (!room) return
    const memory = this.denied.get(event.key)
    if (sameDenial(memory, event.oldValue) && (event.newValue === null
      || denialId(event.newValue) !== undefined && !sameDenial(memory, event.newValue))) this.denied.delete(event.key)
    if (affected[0] !== account) return
    const slot = this.slots.get(room)
    // Another tab's denial is not a cancellation of this explicit save.
    if (!slot) return
    if (slot.state.saving) { slot.noticeRevision++; return }
    slot.revision++; slot.state = initial()
    for (const listener of this.listeners) listener()
    void this.refresh(room)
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
    return { stored, memory: this.denied.get(key) }
  }
  private suppresses(account: string, room: string) {
    const { stored, memory } = this.snapshot(this.key(account, room))
    const sameChoice = memory !== undefined && stored !== undefined && (stored === null || sameDenial(stored, memory))
    return {
      denied: memory !== undefined || stored !== null,
      saved: stored !== undefined && (memory === undefined || stored === memory),
      accepted: memory === undefined ? acceptedOff(stored) : acceptedOff(memory) && (sameChoice || acceptedOff(stored)),
    }
  }
  private async storeDenial(key: string, raw: string, current: () => boolean): Promise<boolean> {
    try {
      return await withConsentStorage(() => {
        if (!current() || this.denied.get(key) !== raw) return false
        localStorage.setItem(key, raw)
        return localStorage.getItem(key) === raw
      })
    } catch { return false }
  }
  private async settleOff(key: string, pending: string, phase: 'a' | 'f', current: () => boolean) {
    if (!current() || this.denied.get(key) !== pending) return
    const settled = phase + ':' + pending.slice(2)
    this.denied.set(key, settled)
    try {
      await withConsentStorage(() => {
        if (!current() || this.denied.get(key) !== settled || localStorage.getItem(key) !== pending) return
        localStorage.setItem(key, settled)
      })
    } catch { /* Memory stays fail-closed when its settled denial cannot be saved. */ }
  }
  private cancelExpiredSaves(): Promise<void> {
    const stopped: Promise<boolean>[] = []
    for (const save of this.saves) if (!save.current()) { save.stop(); stopped.push(save.done()) }
    if (stopped.length) releasingSaves = Promise.all([releasingSaves, Promise.allSettled(stopped)]).then(() => {})
    return releasingSaves
  }
  private async saveOwned(key: string, current: () => boolean, action: () => Promise<boolean>): Promise<boolean> {
    const abort = new AbortController()
    let stop = () => abort.abort()
    let request = Promise.resolve(false)
    const save = { current, stop: () => stop(), done: () => request }
    this.saves.add(save)
    try {
      request = Promise.resolve(navigator.locks.request(key, { signal: abort.signal }, async () => {
        if (!current()) return false
        const cancelled = new Promise<boolean>(resolve => { stop = () => resolve(false) })
        // Releasing ownership on invalidation does not replay or cancel a wire write;
        // its continuation still has to pass the original lifecycle guard.
        return Promise.race([action(), cancelled])
      }))
      return await request
    } catch { return false }
    finally { this.saves.delete(save) }
  }
  private async captureDenial(key: string): Promise<{ snapshot: DenialSnapshot; canRetire: boolean }> {
    let captured: { snapshot: DenialSnapshot; canRetire: boolean } | undefined
    await releasingSaves
    try {
      await navigator.locks.request(key, { ifAvailable: true }, lock => {
        // Capture abandonment before the server read: a live writer might settle
        // while an older read is held, which cannot then confirm that writer.
        captured = { snapshot: this.snapshot(key), canRetire: lock !== null }
      })
    } catch { /* Unknown ownership cannot authorize retiring a pending denial. */ }
    const snapshot = captured?.snapshot ?? this.snapshot(key)
    return captured ?? { snapshot, canRetire: !pendingOff(snapshot.stored) && !pendingOff(snapshot.memory) }
  }
  private async clearDenial(key: string, snapshot: DenialSnapshot, current: () => boolean, canRetire: boolean): Promise<DenialClear> {
    try {
      return await withConsentStorage<DenialClear>(() => {
        // The same lock orders every denial write, so compare/remove cannot erase a newer tab's Off.
        if (!canRetire || !current() || snapshot.stored === undefined || !sameDenial(this.denied.get(key), snapshot.memory)) return 'changed'
        const stored = localStorage.getItem(key)
        if (stored !== null && !sameDenial(stored, snapshot.stored)) return 'changed'
        localStorage.removeItem(key)
        if (localStorage.getItem(key) !== null) return 'failed'
        this.denied.delete(key)
        return 'cleared'
      })
    } catch { return 'failed' }
  }
  private update(slot: Slot, state: SharedRoomReadConsentState) {
    if (JSON.stringify(slot.state) === JSON.stringify(state)) return
    slot.state = state
    for (const listener of this.listeners) listener()
  }
  private boundary(room: string, slot: Slot, isCurrent: () => boolean) {
    const identity = this.identity
    const connection = this.connection
    const epoch = this.epoch
    const revision = ++slot.revision
    this.cancelExpiredSaves()
    return () => !this.disposed && identity === this.deps.getCurrentJid() && connection === this.deps.getXmpp()
      && epoch === this.epoch && this.slots.get(room) === slot && revision === slot.revision && isCurrent()
  }
  private async retire(account: string): Promise<boolean> {
    if (this.retirement?.account === account) return this.retirement.task
    const identity = this.identity, connection = this.connection, epoch = this.epoch
    const current = () => !this.disposed && identity === this.deps.getCurrentJid() && connection === this.deps.getXmpp()
      && epoch === this.epoch && account === getBareJid(this.deps.getCurrentJid() ?? '')
    const entry = { account, task: Promise.resolve(false) }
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
    const current = this.boundary(room, slot, isCurrent), key = this.key(account, room)
    const { snapshot, canRetire } = await this.captureDenial(key)
    if (!current()) return false
    const suppression = this.suppresses(account, room)
    const legacyRetired = await this.retire(account)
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
  async setRoomEnabled(roomAddress: string, enabled: boolean, isCurrent: () => boolean = () => true): Promise<boolean> {
    const account = this.syncSession(), room = canonicalRoomPreferenceJid(roomAddress)
    if (!account || !room || this.disposed || !isCurrent()) return false
    const slot = this.slot(room), key = this.key(account, room)
    const current = this.boundary(room, slot, isCurrent), revision = slot.revision
    const pending = enabled ? undefined : 'p:' + generateUUID()
    if (pending) this.denied.set(key, pending)
    this.update(slot, { ...slot.state, enabled: false, saving: true, error: undefined })
    try {
      let started = false
      const result = await this.saveOwned(key, current, async () => {
        started = true
        let snapshot = this.snapshot(key)
        if (pending) await this.storeDenial(key, pending, current)
        if (!current()) return false
        if (pending) snapshot = this.snapshot(key)
        const legacyRetired = await this.retire(account)
        if (!current()) return false
        if (enabled && !legacyRetired) { this.apply(account, room, slot, { status: 'unavailable' }, false); return false }
        const receipt = async (phase: 'a' | 'f') => {
          if (!pending) return
          await this.settleOff(key, pending, phase, current)
          const latest = this.snapshot(key)
          // A different denial is newer; only this attempt's settlement or a removed row can advance its snapshot.
          if (latest.stored === null || sameDenial(latest.stored, pending)) snapshot.stored = latest.stored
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
            const latest = this.snapshot(key)
            if (latest.stored === null || acceptedOff(latest.stored)) snapshot = latest
            // Adopting a pending Off would let this older On erase it; replaying the write could overwrite the peer's newer choice.
            result = await this.preference.read(room, current)
            continue
          }
          const matches = result.status === 'confirmed' && result.enabled === enabled || !enabled && result.status === 'absent'
          const settled = (!enabled || confirmable) && (matches || accepted && result.status === 'confirmed')
          const cleared = settled ? await this.clearDenial(key, snapshot, current, true) : 'cleared'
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
        if (pending) {
          const failed = 'f:' + pending.slice(2)
          this.denied.set(key, failed)
          await this.storeDenial(key, failed, current)
        }
        if (current()) this.apply(account, room, slot, { status: 'unavailable' }, false, false, false)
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
      const prefix = ROOM_READ_SUPPRESSION_PREFIX + JSON.stringify([account]).slice(0, -1) + ','
      for (const key of this.denied.keys()) if (key.startsWith(prefix)) this.denied.delete(key)
    }
    for (const slot of this.slots.values()) { slot.revision++; slot.state = initial() }
    for (const listener of this.listeners) listener()
    return released
  }
  async refreshAll() {
    this.syncSession()
    await Promise.all([...this.slots.keys()].map(room => this.refresh(room)))
  }
  dispose() {
    this.disposed = true
    const released = this.invalidate()
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage)
    this.listeners.clear()
    return released
  }
}
