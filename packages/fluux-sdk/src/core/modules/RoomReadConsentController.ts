import type { ModuleDependencies } from './BaseModule'
import { getBareJid } from '../jid'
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
interface Slot { revision: number; state: SharedRoomReadConsentState }
const initial = (): SharedRoomReadConsentState => ({ enabled: false, saving: false, server: 'unknown', suppressionSaved: true, legacyRetired: false })
const unavailable = Object.freeze(initial())

/** Server grants are memory-only; the only durable state is a failed or pending Off. */
export class RoomReadConsentController {
  private readonly preference: RoomReadPreference
  private slots = new Map<string, Slot>()
  private denied = new Set<string>()
  private listeners = new Set<() => void>()
  private identity: string | null | undefined
  private connection: ReturnType<ModuleDependencies['getXmpp']> | undefined
  private epoch = 0
  private disposed = false
  private retirement?: { account: string; task: Promise<boolean> }

  constructor(private readonly deps: ModuleDependencies, private readonly retireLegacy: (account: string) => Promise<boolean>) {
    this.preference = new RoomReadPreference(deps)
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage)
  }

  private onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) {
      this.invalidate()
      void this.refreshAll()
    }
  }
  private syncSession() {
    const identity = this.deps.getCurrentJid()
    const connection = this.deps.getXmpp()
    if (identity !== this.identity || connection !== this.connection) {
      const sameAccount = getBareJid(identity ?? '') === getBareJid(this.identity ?? '')
      this.identity = identity; this.connection = connection; this.epoch++; this.retirement = undefined
      if (!sameAccount) this.slots.clear()
      else for (const slot of this.slots.values()) { slot.revision++; slot.state = initial() }
    }
    return getBareJid(identity ?? '')
  }
  private key(account: string, room: string) { return ROOM_READ_SUPPRESSION_PREFIX + JSON.stringify([account, room]) }
  private slot(room: string): Slot {
    let slot = this.slots.get(room)
    if (!slot) { slot = { revision: 0, state: initial() }; this.slots.set(room, slot) }
    return slot
  }
  private suppresses(account: string, room: string): { denied: boolean; saved: boolean } {
    const key = this.key(account, room)
    try {
      const raw = localStorage.getItem(key)
      return { denied: this.denied.has(key) || raw !== null, saved: raw !== null || !this.denied.has(key) }
    } catch { return { denied: true, saved: false } }
  }
  private persistSuppression(account: string, room: string, denied: boolean): boolean {
    const key = this.key(account, room)
    if (denied) this.denied.add(key)
    try {
      if (denied) localStorage.setItem(key, 'off')
      else localStorage.removeItem(key)
      if (localStorage.getItem(key) !== (denied ? 'off' : null)) return false
      if (!denied) this.denied.delete(key)
      return true
    } catch { return false }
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
    return () => !this.disposed && identity === this.deps.getCurrentJid() && connection === this.deps.getXmpp()
      && epoch === this.epoch && this.slots.get(room) === slot && revision === slot.revision && isCurrent()
  }
  private async retire(account: string): Promise<boolean> {
    if (this.retirement?.account === account) return this.retirement.task
    const entry = { account, task: Promise.resolve(false) }
    entry.task = Promise.resolve().then(() => this.retireLegacy(account)).catch(() => false).finally(() => {
      if (this.retirement === entry) this.retirement = undefined
    })
    this.retirement = entry
    return entry.task
  }
  private apply(account: string, room: string, slot: Slot, result: RoomReadPreferenceResult, legacyRetired: boolean) {
    const suppression = this.suppresses(account, room)
    const server = result.status === 'confirmed' ? result.enabled ? 'on' : 'off' : result.status === 'absent' ? 'off' : 'unknown'
    this.update(slot, {
      enabled: legacyRetired && server === 'on' && !suppression.denied,
      saving: false, server, suppressionSaved: suppression.saved, legacyRetired,
      error: !suppression.saved ? 'local' : !legacyRetired ? 'upgrade'
        : server === 'unknown' || suppression.denied && server !== 'off' ? 'remote' : undefined,
    })
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  state(roomAddress: string): Readonly<SharedRoomReadConsentState> {
    const account = this.syncSession()
    const room = canonicalRoomPreferenceJid(roomAddress)
    if (!room || !account || this.disposed) return unavailable
    const slot = this.slot(room)
    const suppression = this.suppresses(account, room)
    if (suppression.denied && (slot.state.enabled || !slot.state.saving && slot.state.server !== 'off' && slot.state.error === undefined))
      slot.state = { ...slot.state, enabled: false, error: slot.state.saving ? undefined : 'remote' }
    if (!suppression.saved && slot.state.error !== 'local') slot.state = { ...slot.state, enabled: false, suppressionSaved: false, error: 'local' }
    return slot.state
  }
  isEnabledFor(room: string) { return this.state(room).enabled }
  rooms(): string[] {
    this.syncSession()
    return [...this.slots.keys()].filter(room => this.isEnabledFor(room))
  }
  async refresh(roomAddress: string, isCurrent: () => boolean = () => true): Promise<boolean> {
    const account = this.syncSession()
    const room = canonicalRoomPreferenceJid(roomAddress)
    if (!account || !room || this.disposed || !isCurrent()) return false
    const slot = this.slot(room)
    if (slot.state.saving) return false
    const current = this.boundary(room, slot, isCurrent)
    const legacyRetired = await this.retire(account)
    if (!current()) return false
    if (!legacyRetired) { this.apply(account, room, slot, { status: 'unavailable' }, false); return false }
    const result = await this.preference.read(room, current)
    if (!current()) return false
    // Server-confirmed absence is Off; retaining its denial would create a device override.
    const off = result.status === 'absent' || result.status === 'confirmed' && !result.enabled
    const localSaved = !off || this.persistSuppression(account, room, false)
    this.apply(account, room, slot, result, true)
    if (!localSaved) this.update(slot, { ...slot.state, enabled: false, suppressionSaved: false, error: 'local' })
    return this.isEnabledFor(room)
  }
  async setRoomEnabled(roomAddress: string, enabled: boolean, isCurrent: () => boolean = () => true): Promise<boolean> {
    const account = this.syncSession()
    const room = canonicalRoomPreferenceJid(roomAddress)
    if (!account || !room || this.disposed || !isCurrent()) return false
    const slot = this.slot(room)
    const current = this.boundary(room, slot, isCurrent)
    const revision = slot.revision
    const suppressionSaved = enabled ? this.suppresses(account, room).saved : this.persistSuppression(account, room, true)
    this.update(slot, { ...slot.state, enabled: false, saving: true, suppressionSaved, error: undefined })
    try {
      const legacyRetired = await this.retire(account)
      if (!current()) return false
      if (enabled && !legacyRetired) {
        this.update(slot, { ...slot.state, saving: false, legacyRetired: false, error: 'upgrade' })
        return false
      }
      const { result, accepted } = await this.preference.writeWithReceipt(room, enabled, current)
      if (!current()) return false
      const matches = result.status === 'confirmed' && result.enabled === enabled || !enabled && result.status === 'absent'
      const settled = matches || accepted && result.status !== 'unavailable'
      const localSaved = settled ? this.persistSuppression(account, room, false) : suppressionSaved
      this.apply(account, room, slot, result, legacyRetired)
      if (!settled || !localSaved) this.update(slot, { ...slot.state, enabled: false, suppressionSaved: localSaved, error: !localSaved ? 'local' : 'remote' })
      return settled && localSaved && legacyRetired
    } finally {
      if (this.slots.get(room) === slot && slot.revision === revision && slot.state.saving)
        this.update(slot, { ...slot.state, enabled: false, saving: false, server: 'unknown' })
    }
  }
  invalidate(clearSuppression = false) {
    const account = this.syncSession()
    this.epoch++; this.retirement = undefined
    if (clearSuppression) {
      const prefix = ROOM_READ_SUPPRESSION_PREFIX + JSON.stringify([account]).slice(0, -1) + ','
      for (const key of this.denied) if (key.startsWith(prefix)) this.denied.delete(key)
    }
    for (const slot of this.slots.values()) { slot.revision++; slot.state = initial() }
    for (const listener of this.listeners) listener()
  }
  async refreshAll() {
    this.syncSession()
    await Promise.all([...this.slots.keys()].map(room => this.refresh(room)))
  }
  dispose() {
    this.disposed = true; this.invalidate()
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage)
    this.listeners.clear()
  }
}
