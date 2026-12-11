import { xml, type Element } from '@xmpp/client'
import type { ModuleDependencies } from './BaseModule'
import { getBareJid } from '../jid'
import { generateUUID } from '../../utils/uuid'
import { RoomReadMarkers, captureRoomReadErasure, ROOM_READ_MARKERS_CLEAR_GENERATION_KEY, onRoomReadMarkersLocalClear, retireRoomReadMarkersConsent, type RoomReadConsent } from './RoomReadMarkers'
import { RoomReadConsentController } from './RoomReadConsentController'
import { RoomReadPreference, canonicalRoomPreferenceJid, ROOM_READ_PREFERENCE_NS } from './RoomReadPreference'

const PUBSUB = 'http://jabber.org/protocol/pubsub'
const EVENT = `${PUBSUB}#event`
const RETRY_MS = 30_000
interface Interest {
  room: string
  users: number
  node?: string
  active: boolean
  pending?: Promise<void>
  timer?: ReturnType<typeof setTimeout>
}

/** Shared consent owns permission; the marker engine still owns room eligibility and ordering. */
export class SharedRoomReadMarkers extends RoomReadMarkers {
  private readonly consent: RoomReadConsentController
  private readonly preference: RoomReadPreference
  private readonly interests = new Map<string, Interest>()
  private readonly subscriptions = new Map<string, { current: () => boolean; task: Promise<boolean> }>()
  private readonly knownNodes = new Map<string, string>()
  private foreground?: { task: Promise<void>; current: () => boolean }
  private readonly foregroundRooms = new Set<string>()
  private stopClear?: () => void
  private stopped = false
  private session = 0
  private permission: RoomReadConsent = { enabled: false, rooms: [] }

  constructor(deps: ModuleDependencies) {
    super(deps)
    const sharedDeps = { ...deps, ensureRoomReadSubscription: async (node: string, current: () => boolean, newNode = false, room?: string) => {
      if (!current()) return false
      if (room) this.knownNodes.set(node, room)
      if (newNode) this.subscriptions.delete(node)
      const ready = await this.subscribeNode(node)
      return current() && ready
    } }
    this.preference = new RoomReadPreference(sharedDeps)
    this.consent = new RoomReadConsentController(sharedDeps, retireRoomReadMarkersConsent, captureRoomReadErasure)
    this.attachLifecycle()
  }

  override resumeLifecycle() {
    if (!this.stopped) return
    this.stopped = false
    super.resumeLifecycle()
    this.consent.resumeLifecycle()
    this.attachLifecycle()
    void this.refreshSession(false)
  }
  private attachLifecycle() {
    this.consent.subscribe(() => this.consentChanged())
    this.stopClear = onRoomReadMarkersLocalClear(async (account, allAccounts) => {
      this.eraseAccountSnapshots(allAccounts ? null : account)
      this.consent.clearSuppression(account, allAccounts)
      if (allAccounts || account === getBareJid(this.deps.getCurrentJid() ?? '')) await this.invalidateSession()
    })
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onProfileClear)
  }

  private onProfileClear = (event: StorageEvent) => {
    const active = this.eraseStorageSnapshots(event)
    if (active === undefined) return
    void this.consent.retireErased()
    if (active) void this.reload()
  }
  protected override acceptsArchiveReplay(current: () => boolean) { return current() }
  override getConsent = (): RoomReadConsent => {
    const rooms = this.consent.rooms().sort()
    if (JSON.stringify(rooms) !== JSON.stringify(this.permission.rooms))
      this.permission = { enabled: rooms.length > 0, rooms }
    return this.permission
  }
  override isEnabledFor(room: string) { return this.consent.isEnabledFor(room) }
  override sharingState(room: string) {
    const state = this.consent.state(room)
    if (this.foregroundRooms.size && state.server === 'unknown' && !state.saving && !state.error) {
      if (this.foregroundRooms.has(room) || this.foregroundRooms.has(canonicalRoomPreferenceJid(room) ?? '')) {
        return { ...state, foregroundPending: true }
      }
    }
    return state
  }
  override async refreshConsent(room: string): Promise<void> {
    await this.consent.refresh(room, this.captureConsentBoundary())
  }
  protected override storageChanged(event: StorageEvent) {
    this.resetConsentData()
    if (event.key !== null && event.key !== ROOM_READ_MARKERS_CLEAR_GENERATION_KEY && this.consentStorageChanged(event))
      void this.reload()
  }
  override async reload(): Promise<boolean> {
    const suspended = this.suspendConsent(false), viewing = this.captureViewingBoundary(), boundary = this.captureConsentBoundary()
    await suspended
    await this.refreshPermissions(() => viewing() && boundary())
    return !this.stopped
  }
  override async setRoomEnabled(room: string, enabled: boolean): Promise<boolean> {
    const current = this.captureConsentBoundary(true)
    const saved = await this.consent.setRoomEnabled(room, enabled, current)
    const interest = this.interests.get(canonicalRoomPreferenceJid(room) ?? '')
    if (current() && interest && !interest.active) void this.connectInterest(interest)
    return saved
  }
  override async setEnabled(enabled: boolean): Promise<boolean> {
    if (enabled) return false
    const rooms = [...new Set([...this.interests.keys(), ...this.consent.rooms()])]
    return (await Promise.all(rooms.map(room => this.setRoomEnabled(room, false)))).every(Boolean)
  }
  protected override confirmRoomConsent(room: string, current: () => boolean): Promise<boolean> {
    return this.consent.refresh(room, current)
  }

  override watchConsent(address: string): () => void {
    const room = canonicalRoomPreferenceJid(address)
    if (!room) return () => {}
    let interest = this.interests.get(room)
    if (!interest) {
      interest = { room, users: 0, active: false }
      this.interests.set(room, interest)
      if (!this.stopped) { void this.refreshConsent(room); void this.connectInterest(interest) }
    }
    interest.users++
    const watched = interest
    let watching = true
    return () => {
      if (!watching) return
      watching = false
      if (--watched.users !== 0) return
      clearTimeout(watched.timer)
      if (this.interests.get(room) === watched) this.interests.delete(room)
    }
  }

  private subscribeNode(node: string): Promise<boolean> {
    const existing = this.subscriptions.get(node)
    if (existing?.current()) return existing.task
    const jid = this.deps.getCurrentJid(), connection = this.deps.getXmpp(), session = this.session
    if (!jid || !connection || this.stopped) return Promise.resolve(false)
    // The login address may be bare; replies target the resource bound on this connection.
    const account = getBareJid(jid), recipient = connection.jid?.toString() ?? jid
    const current = (): boolean => !this.stopped && session === this.session && jid === this.deps.getCurrentJid()
      && connection === this.deps.getXmpp() && this.subscriptions.get(node) === subscription
    // Install the cache entry before checking its identity; deletion must expire an in-flight reply too.
    const task = Promise.resolve().then(async () => {
      try {
        if (!current()) return false
        // One bare-account subscription reaches all own resources. Removing it
        // on teardown would also disconnect another client's notifications.
        const iq = xml('iq', { type: 'set', to: account, id: `room_pref_subscribe_${generateUUID()}` },
          xml('pubsub', { xmlns: PUBSUB }, xml('subscribe', { node, jid: account })))
        const reply = await this.deps.sendIQ(iq)
        if (!current() || !reply.is('iq') || reply.attrs.type !== 'result' || reply.attrs.id !== iq.attrs.id
          || reply.attrs.from && getBareJid(reply.attrs.from) !== account
          || reply.attrs.to && reply.attrs.to !== recipient && reply.attrs.to !== account) return false
        const pubsubs = reply.getChildren('pubsub', PUBSUB), pubsub = pubsubs[0]
        if (pubsubs.length !== 1 || reply.children.some(child => typeof child !== 'string' && child !== pubsub)) return false
        const subscriptions = pubsub.getChildren('subscription', PUBSUB), subscription = subscriptions[0]
        return subscriptions.length === 1 && !pubsub.children.some(child => typeof child !== 'string' && child !== subscription)
          && subscription.attrs.node === node && subscription.attrs.jid === account
          && subscription.attrs.subscription === 'subscribed'
      } catch { return false }
    })
    const subscription = { current, task }
    this.subscriptions.set(node, subscription)
    void task.then(ready => { if (!ready && this.subscriptions.get(node) === subscription) this.subscriptions.delete(node) })
    return task
  }

  private connectInterest(interest: Interest): Promise<void> {
    if (interest.pending) return interest.pending
    clearTimeout(interest.timer)
    const boundary = this.captureConsentBoundary(), session = this.session
    const current = () => !this.stopped && boundary() && session === this.session
      && this.interests.get(interest.room) === interest
    const task = (async () => {
      try {
        const node = await this.preference.nodeName(interest.room, current)
        if (!node || !current()) return
        interest.node = node
        this.knownNodes.set(node, interest.room)
        const ready = await this.subscribeNode(node)
        if (!current()) return
        interest.active = ready
        if (ready) await this.refreshConsent(interest.room)
      } finally {
        if (current() && !interest.active) interest.timer = setTimeout(() => { void this.connectInterest(interest) }, RETRY_MS)
      }
    })()
    interest.pending = task
    void task.finally(() => { if (interest.pending === task) interest.pending = undefined })
    return task
  }

  protected override captureConsentBoundary(allowUnbound = false) {
    const current = super.captureConsentBoundary(allowUnbound), session = this.session
    return Object.assign(() => !this.stopped && session === this.session && current(), { bound: current.bound })
  }
  private endForegroundPending() {
    if (!this.foregroundRooms.size) return
    this.foregroundRooms.clear()
    this.notify()
  }
  override suspendViewing(): Promise<void> { return this.suspendConsent(true) }
  private async suspendConsent(holdLayout: boolean): Promise<void> {
    this.foreground = undefined
    if (!holdLayout) this.endForegroundPending()
    else if (!this.stopped) {
      // Blur and foreground reread can both expire consent. Keep the rooms
      // from before the first expiry without mounting badges in Off rooms.
      for (const room of this.consent.rooms()) this.foregroundRooms.add(room)
    }
    const released = this.consent.expirePermissions()
    await this.endViewing(() => super.invalidateSession())
    await released
  }
  override refreshForegroundConsent(): Promise<void> {
    if (this.foreground?.current()) return this.foreground.task
    const suspended = this.suspendViewing(), viewing = this.captureViewingBoundary(), boundary = this.captureConsentBoundary()
    const current = () => viewing() && boundary()
    const task = suspended.then(() => this.refreshPermissions(current))
    const pending = { task, current }
    this.foreground = pending
    const clear = () => {
      if (this.foreground !== pending) return
      this.foreground = undefined
      this.endForegroundPending()
    }
    void task.then(clear, clear)
    return task
  }
  /** New transport and foreground boundaries never create viewport evidence. */
  override async refreshSession(invalidate = true): Promise<void> {
    if (invalidate) await this.invalidateSession()
    else this.endForegroundPending()
    if (this.stopped) return
    const viewing = this.captureViewingBoundary(), boundary = this.captureConsentBoundary()
    await this.refreshPermissions(() => viewing() && boundary())
  }
  private async refreshPermissions(current: () => boolean): Promise<void> {
    if (this.stopped || !current()) return
    const account = getBareJid(this.deps.getCurrentJid() ?? '')
    if (account) await retireRoomReadMarkersConsent(account, current)
    if (!current() || this.stopped) return
    await this.consent.refreshAll()
    if (current()) await Promise.all([...this.interests.values()].map(interest => this.connectInterest(interest)))
  }
  override async invalidateSession(clearSuppression = false): Promise<void> {
    this.foregroundRooms.clear()
    this.session++
    this.subscriptions.clear()
    const released = this.consent.invalidate(clearSuppression)
    const invalidated = super.invalidateSession(clearSuppression)
    for (const interest of this.interests.values()) {
      clearTimeout(interest.timer)
      interest.active = false
      interest.pending = undefined
    }
    await invalidated
    await released
  }

  override observe(stanza: Element): boolean {
    if (stanza.is('message') && getBareJid(stanza.attrs.from ?? '') === getBareJid(this.deps.getCurrentJid() ?? '')) {
      const event = stanza.getChild('event', EVENT)
      if (event) {
        for (const child of event.children) {
          if (typeof child === 'string' || !child.attrs.node?.startsWith(`${ROOM_READ_PREFERENCE_NS}:`)) continue
          const lost = child.is('delete', EVENT) || child.is('subscription', EVENT)
            && child.attrs.jid === getBareJid(this.deps.getCurrentJid() ?? '') && child.attrs.subscription !== 'subscribed'
          if (lost) this.subscriptions.delete(child.attrs.node)
          const room = this.knownNodes.get(child.attrs.node)
          if (room) this.consent.notice(room)
          for (const interest of this.interests.values()) if (interest.node === child.attrs.node) {
            if (lost) { interest.active = false; void this.connectInterest(interest) }
          }
        }
      }
    }
    return super.observe(stanza)
  }

  override cancelPending() {
    if (this.stopped) return
    this.stopped = true
    this.foregroundRooms.clear()
    for (const interest of this.interests.values()) clearTimeout(interest.timer)
    this.interests.clear(); this.subscriptions.clear(); this.knownNodes.clear()
    this.stopClear?.()
    this.stopClear = undefined
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onProfileClear)
    void this.consent.dispose()
    super.cancelPending()
  }
}
