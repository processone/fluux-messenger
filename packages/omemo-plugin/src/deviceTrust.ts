import type { OmemoProtocol } from '@fluux/omemo'
import type { PeerIdentity, PluginStorage } from '@fluux/sdk'
import { fingerprint } from '@fluux/omemo'
import { PluginStorageOmemoStore } from './store'
import { loadVerified } from './verifiedDevices'
import { allowsEncryption, resolveKeyDecision, surface, type KeyDecision } from './trust'

export const canonicalOwner = (jid: string): string => jid.split('/')[0].toLowerCase()
export const keyFingerprint = (ik: Uint8Array): string => [...fingerprint(ik)].map((b) => b.toString(16).padStart(2, '0')).join('')

interface Device {
  fingerprint?: string
  version?: OmemoProtocol
  /** Listed for or used with OMEMO 2 at least once. Never cleared: a server can withhold that list. */
  omemo2?: true
  /** The key the user lets receive legacy OMEMO although it supports OMEMO 2. Ends when that is listed again. */
  legacyAccepted?: string
  firstFingerprint?: string
  previousFingerprints?: string[]
  inactiveSince?: number
  inactiveOrder?: number
  compacted?: true
  /** A notice alone must never let a retired key replace the current binding. */
  needsBundle?: true | 'notice'
  /** Omissions since the last complete read, including superseded notifications. */
  omittedFrom?: Partial<Record<OmemoProtocol, true>>
  /** Only an explicit trust decision can authorize a returning device. */
  pendingReturn?: true
  holdFirstKey?: true
  legacyRefusal?: true
}

export interface OwnerTrust {
  ids: number[]
  lists?: Partial<Record<OmemoProtocol, number[]>>
  departureSequence?: number
  hadLegacySession?: true
  devices: Record<string, Device>
  keys: Record<string, KeyDecision>
  ownLegacyRows?: Record<string, { deviceId: number; label?: string; inactiveSince?: number }>
}

export interface OmemoPeerIdentity extends PeerIdentity {
  /** Wire device ID. The inherited id is an opaque trust-decision handle. */
  deviceId: number
  version?: OmemoProtocol
  /** Milliseconds since epoch, present only after an authoritative list omitted the device. */
  inactiveSince?: number
  /** Older stores did not distinguish an explicit acceptance from blind trust. */
  decisionSource?: KeyDecision['by']
  isThisDevice?: true
}

export function hasStoredTrust(state: OwnerTrust): boolean {
  return !!state.hadLegacySession || Object.keys(state.keys).length > 0 || Object.values(state.devices).some((d) => d.legacyRefusal)
}

export function hasVerification(state: OwnerTrust): boolean {
  return Object.values(state.keys).some((r) => r.decision === 'verified')
}

/** Whether our decisions let this device receive messages, whatever version it is listed for. */
function allowsDevice(state: OwnerTrust, device: Device): boolean {
  if (device.legacyRefusal || device.pendingReturn) return false
  const record = device.fingerprint ? state.keys[device.fingerprint] : undefined
  return record ? allowsEncryption(record) : !device.holdFirstKey && !hasVerification(state)
}

export function canSend(state: OwnerTrust, id: number, fp: string): boolean {
  const device = state.devices[id]
  if (!state.ids.includes(id) || !device || device.needsBundle || device.fingerprint !== fp) return false
  return allowsDevice(state, device) && !isDowngraded(state, id)
}

/** Whether this key was seen with OMEMO 2, under any device id: a server can list a legacy bundle under a new one. */
export function usesOmemo2(state: OwnerTrust, fp: string): boolean {
  return Object.values(state.devices).some((d) => d.omemo2 && (d.fingerprint === fp || d.previousFingerprints?.includes(fp)))
}

/**
 * Whether a device known to support OMEMO 2 is now listed for legacy OMEMO only. The server can
 * cause that by withholding a list, so the device receives nothing unless the user accepts it.
 */
export function isDowngraded(state: OwnerTrust, id: number): boolean {
  const device = state.devices[id]
  if (device?.version !== 'legacy' || (device.legacyAccepted && device.legacyAccepted === device.fingerprint)) return false
  return !!device.omemo2 || (!!device.fingerprint && usesOmemo2(state, device.fingerprint))
}

/** Whether a listed device would receive messages if its version were not a downgrade. */
export function isHeldByDowngrade(state: OwnerTrust, id: number): boolean {
  return state.ids.includes(id) && isDowngraded(state, id) && allowsDevice(state, state.devices[id])
}

/** Accept legacy OMEMO for the key behind this handle. It does not change whether the key is trusted. */
export function acceptDowngrade(state: OwnerTrust, handle: string): boolean {
  const id = Number(handle.split(':')[0])
  const fp = decisionFingerprint(state, handle)
  if (!fp || state.devices[id].fingerprint !== fp || !isHeldByDowngrade(state, id)) return false
  state.devices[id].legacyAccepted = fp
  return true
}

/**
 * Whether this owner lists a device that reads legacy OMEMO only, unless its key is refused or still
 * waits for a decision. A key not fetched yet counts when we would accept it on sight. The lists come
 * from the server, so a device or key ever seen with OMEMO 2 counts only once the user accepted that.
 */
export function hasTextOnlyDevice(state: OwnerTrust, ownDevice?: number): boolean {
  return state.ids.some((id) => {
    const device = state.devices[id]
    return id !== ownDevice && device?.version === 'legacy' && allowsDevice(state, device) && !isDowngraded(state, id)
  })
}

export function observeKey(state: OwnerTrust, id: number, fp: string, source: 'bundle' | 'live' | 'archive'): void {
  const device = state.devices[id] ??= {}
  const changed = device.fingerprint !== undefined && device.fingerprint !== fp
  const retired = device.previousFingerprints?.includes(fp)
  // Late traffic and bundles for an old binding cannot undo a live rotation.
  // After confirmed departure, a fresh bundle can reannounce an old key.
  const announcesCurrentKey = source === 'live' && !retired || source === 'bundle' && (!retired || device.needsBundle === true)
  if (source !== 'archive' && (!device.fingerprint || announcesCurrentKey)) {
    device.firstFingerprint ??= fp
    if (device.fingerprint && changed) {
      device.previousFingerprints = [...new Set([...(device.previousFingerprints ?? []), device.fingerprint])]
    }
    // A confirmed departure permits a retired key to be listed again, but
    // its earlier approval must not reactivate a superseded session. Keep
    // explicit refusals and leave ordinary same-key reconnects unchanged.
    if (changed && retired && state.keys[fp]?.decision !== 'untrusted') {
      state.keys[fp] = { decision: 'held', by: 'policy' }
    }
    device.fingerprint = fp
  }
  if (source === 'bundle' && device.fingerprint === fp) delete device.needsBundle
  if (device.legacyRefusal && source !== 'archive') {
    state.keys[fp] = { decision: 'untrusted', by: 'legacy' }
    delete device.legacyRefusal
  }
  const existing = state.keys[fp]
  const mustWait = !existing && (device.legacyRefusal || device.holdFirstKey || changed || hasVerification(state))
  const record = resolveKeyDecision(existing, mustWait, source !== 'bundle')
  if (record) state.keys[fp] = record
  if (device.fingerprint === fp) delete device.holdFirstKey
}

export function holdOtherDevices(state: OwnerTrust): void {
  for (const id of state.ids) {
    const device = state.devices[id]
    if (!device.fingerprint) device.holdFirstKey = true
    else state.keys[device.fingerprint] ??= { decision: 'held', by: 'policy' }
  }
}

export function candidateDevices(ids: number[], cap: number, ownDevice?: number): number[] {
  return ids.filter((id) => id !== ownDevice).slice(0, cap)
}

// A device may be listed on both nodes. Keep the evidence per protocol until
// a complete read distinguishes a return from a migration or a partial removal.
export function recordOmissions(state: OwnerTrust, version: OmemoProtocol, announced: number[]): void {
  const present = new Set(announced)
  const previous = state.lists?.[version] ?? (version === 'omemo2' ? state.ids : [])
  for (const id of previous) {
    if (!present.has(id)) (state.devices[id].omittedFrom ??= {})[version] = true
  }
}

export function holdNotifiedReturns(state: OwnerTrust, lists: Record<OmemoProtocol, number[]>): boolean {
  const modern = new Set(lists.omemo2)
  const legacy = new Set(lists.legacy)
  const previousModern = new Set(state.lists?.omemo2 ?? state.ids)
  const previousLegacy = new Set(state.lists?.legacy)
  let changed = false
  for (const id of state.ids) {
    const device = state.devices[id]
    const omitted = device.omittedFrom
    if (!omitted) continue
    delete device.omittedFrom
    // A new listing on another node cannot vouch for a returning device.
    // Only an uninterrupted listing can. Leave migrations and complete
    // departures to the normal version and downgrade checks.
    const returned = (modern.has(id) && omitted.omemo2) || (legacy.has(id) && omitted.legacy)
    if (!returned) continue
    if (modern.has(id) && previousModern.has(id) && !omitted.omemo2) continue
    if (legacy.has(id) && previousLegacy.has(id) && !omitted.legacy) continue
    device.pendingReturn = true
    device.needsBundle ??= 'notice'
    changed = true
  }
  return changed
}

export function applyVersionedLists(state: OwnerTrust, lists: Partial<Record<OmemoProtocol, number[]>>, now: number): void {
  state.lists = { ...(state.lists ?? (state.ids.length > 0 ? { omemo2: state.ids } : {})), ...lists }
  const modern = state.lists.omemo2 ?? []
  const legacy = state.lists.legacy ?? []
  const ids = [...new Set([...modern, ...legacy])]
  for (const id of ids) {
    const device = state.devices[id]
    if (device?.inactiveSince !== undefined) device.pendingReturn = true
  }
  applyDeviceList(state, ids, now, (device) =>
    state.lists?.[device.version ?? 'omemo2'] !== undefined)
  const modernIds = new Set(modern)
  for (const id of state.ids) {
    const device = state.devices[id]
    const version = modernIds.has(id) ? 'omemo2' : 'legacy'
    if ((device.version ?? 'omemo2') !== version && device.fingerprint) device.needsBundle = true
    // A device recorded before versions were kept was an OMEMO 2 one.
    if (version === 'omemo2' || device.version === 'omemo2' || (!device.version && device.fingerprint)) device.omemo2 = true
    if (version === 'omemo2') delete device.legacyAccepted
    device.version = version
  }
}

export function applyDeviceList(state: OwnerTrust, ids: number[], now: number, canDepart = (_device: Device) => true): void {
  const listed = new Set(ids)
  const verified = hasVerification(state)
  for (const id of ids) {
    const device = state.devices[id] ??= {}
    if (!device.fingerprint && verified) device.holdFirstKey = true
    if (device.inactiveSince !== undefined) device.needsBundle = true
    delete device.inactiveSince
    delete device.inactiveOrder
    delete device.compacted
  }
  for (const [id, device] of Object.entries(state.devices)) {
    if (!listed.has(Number(id)) && device.inactiveSince === undefined && canDepart(device)) {
      delete device.pendingReturn
      device.inactiveSince = now
      device.inactiveOrder = state.departureSequence = (state.departureSequence ?? 0) + 1
    }
  }
  state.ids = ids
  const undecided = Object.values(state.devices)
    .filter((d) => d.inactiveSince !== undefined && !d.compacted && !d.holdFirstKey && !d.legacyRefusal && (!d.fingerprint || !state.keys[d.fingerprint]))
    .sort((a, b) => (a.inactiveOrder ?? 0) - (b.inactiveOrder ?? 0))
  for (const device of undecided.slice(0, Math.max(0, undecided.length - 5))) device.compacted = true
}

/** Explain a hold from device history, independently of the contact's verification status. */
export function decisionReason(device: Device, held: boolean): NonNullable<PeerIdentity['decisionReason']> {
  if (held && device.previousFingerprints?.length) return 'changed-key'
  if (device.pendingReturn) return 'returning-device'
  return device.previousFingerprints?.length ? 'changed-key' : 'new-key'
}

function identityId(id: number, device: Device): string {
  // Old numeric handles stay bound to the first key, even if an open dialog outlives a rotation.
  return device.fingerprint === device.firstFingerprint ? String(id) : `${id}:${device.fingerprint}`
}

export function decisionFingerprint(state: OwnerTrust, handle: string): string | undefined {
  if (!/^\d+(?::[a-f0-9]{64})?$/.test(handle)) return undefined
  const [id, fp] = handle.split(':')
  const device = state.devices[id]
  if (!device) return undefined
  if (!fp) return device.firstFingerprint
  return fp === device.fingerprint || device.previousFingerprints?.includes(fp) ? fp : undefined
}

export function identities(state: OwnerTrust, cap: number, ownDevice?: number): OmemoPeerIdentity[] {
  const listed = new Set(state.ids)
  const others = Object.keys(state.devices).map(Number).filter((id) => !listed.has(id))
  const candidates = new Set(candidateDevices(state.ids, cap, ownDevice))
  return [...state.ids, ...others].flatMap((deviceId) => {
    const d = state.devices[deviceId]
    const fp = d.fingerprint ?? ''
    const record = state.keys[fp]
    if (d.compacted && !record) return []
    const trust = d.legacyRefusal || record?.decision === 'untrusted' ? 'untrusted'
      : d.pendingReturn ? 'unknown' : surface(record)
    const notUsedReason = d.inactiveSince !== undefined || !listed.has(deviceId) ? 'no-key'
      : trust === 'untrusted' ? 'distrusted'
      : d.pendingReturn && d.needsBundle ? 'no-key'
      : record?.decision === 'held' || d.pendingReturn ? 'awaiting-decision'
      : deviceId !== ownDevice && isHeldByDowngrade(state, deviceId) ? 'protocol-downgrade'
      : !candidates.has(deviceId) && deviceId !== ownDevice ? 'over-limit'
      : !fp || d.needsBundle ? 'no-key' : undefined
    return [{
      id: identityId(deviceId, d), deviceId, fingerprint: fp, trust,
      ...(d.version && { version: d.version }),
      ...(d.inactiveSince === undefined ? {} : { inactiveSince: d.inactiveSince }),
      ...(record ? { decisionSource: record.by } : {}),
      usedForEncryption: !notUsedReason,
      ...(notUsedReason ? { notUsedReason } : {}),
      ...(notUsedReason === 'awaiting-decision' && { decisionReason: decisionReason(d, record?.decision === 'held') }),
      allowedDecisions: fp ? [
        ...(notUsedReason === 'protocol-downgrade' ? ['accept-downgrade' as const] : []),
        ...(['verified', 'tofu', 'untrusted'] as const).filter((v) => v !== trust),
      ] : [],
    }]
  })
}

const OWNER_PREFIX = 'device-trust/2/'

/** Serializes list transitions, migrations and decisions for one owner without holding a lock during PEP reads. */
export class DeviceTrustStore {
  private readonly tails = new Map<string, Promise<unknown>>()

  constructor(private readonly storage: PluginStorage) {}

  /** Restore local PEP listeners without loading every contact's keys. */
  async knownOwners(): Promise<string[]> {
    const paths = await this.storage.list(OWNER_PREFIX)
    return paths.map(path => path.slice(OWNER_PREFIX.length))
      .filter(owner => owner && owner === canonicalOwner(owner))
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.tails.values())
  }

  async read(owner: string): Promise<OwnerTrust> {
    return this.update(owner, () => undefined)
  }

  async finishMigration(owner: string): Promise<void> {
    // Ratchet operations still write legacy trust rows; they must never be treated as pre-migration history.
    await this.update(owner, () => undefined, true)
  }

  update(owner: string, change: (state: OwnerTrust) => void, persistEmpty = false): Promise<OwnerTrust> {
    const key = OWNER_PREFIX + owner
    const run = (this.tails.get(owner) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const bytes = await this.storage.get(key)
      const state = bytes ? JSON.parse(new TextDecoder().decode(bytes)) as OwnerTrust : await this.migrate(owner)
      const before = bytes ? JSON.stringify(state) : undefined
      change(state)
      const after = JSON.stringify(state)
      if (before !== after && (bytes || persistEmpty || Object.keys(state.devices).length > 0)) {
        await this.storage.put(key, new TextEncoder().encode(after))
      }
      return state
    })
    this.tails.set(owner, run)
    const release = () => { if (this.tails.get(owner) === run) this.tails.delete(owner) }
    void run.then(release, release)
    return run
  }

  private async migrate(owner: string): Promise<OwnerTrust> {
    const state: OwnerTrust = { ids: [], devices: {}, keys: {} }
    const store = new PluginStorageOmemoStore(this.storage)
    const prefix = `trust/${owner}/`
    for (const key of await this.storage.list(prefix)) {
      const id = key.slice(prefix.length)
      if (!/^\d+$/.test(id)) continue
      const record = await store.loadTrust(owner, Number(id))
      if (!record?.identityKey.length) {
        if (record?.state === 'untrusted') state.devices[id] = { legacyRefusal: true }
        continue
      }
      const fp = keyFingerprint(record.identityKey)
      state.devices[id] = { firstFingerprint: fp, fingerprint: fp }
      if (record.state === 'untrusted') state.keys[fp] = { decision: 'untrusted', by: 'legacy' }
      else if (record.state === 'trusted' && !state.keys[fp]) state.keys[fp] = { decision: 'tofu', by: 'legacy' }
    }
    const sessions = `session/${owner}/`
    for (const path of await this.storage.list(sessions)) {
      const id = path.slice(sessions.length).split('/')[0]
      if (!/^\d+$/.test(id)) continue
      state.hadLegacySession = true
      state.devices[id] ??= {}
    }
    for (const [id, fp] of Object.entries(await loadVerified(this.storage, owner))) {
      if (!/^\d+$/.test(id) || !/^[a-f0-9]{64}$/.test(fp)) continue
      const device = state.devices[id] ??= {}
      device.firstFingerprint ??= fp
      device.fingerprint ??= fp
      // Conflicting old devices shared a fingerprint but not a decision. A refusal must not become an approval.
      if (state.keys[fp]?.decision !== 'untrusted') state.keys[fp] = { decision: 'verified', by: 'user' }
    }
    return state
  }
}
