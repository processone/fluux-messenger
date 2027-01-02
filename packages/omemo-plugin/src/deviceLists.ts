// Read and remove entries of the account's OWN OMEMO device lists, with no
// plugin and no Fluux device involved. Used by the device-management screen,
// which must work before OMEMO is turned on.
//
// A device list is shared with every other client of the account, so a write
// here must change nothing but the removed ids: other devices keep their
// label, `labelsig` and any attribute or child this code does not know. For
// that reason removal edits the element the server returned instead of
// rebuilding the list from ids. Elements are matched by expanded name
// (namespace + local name), because clients may serialize prefixed XML.
import type { PEPItem, PEPPublishOptions, XMLElementData } from '@fluux/sdk'
import { NS_OMEMO, NS_DEVICES, NS_BUNDLES, NS_LEGACY_OMEMO, NS_LEGACY_DEVICELIST, NS_LEGACY_BUNDLES_PREFIX } from './namespaces'

export type DeviceListProtocol = 'omemo2' | 'legacy'

/** One entry of a device list as another client published it. */
export interface OwnDevice {
  id: number
  /** A published name; OMEMO 2 names require verification against the device bundle. */
  label?: string
  /**
   * Its identity key as the plugin shows it: the 32-byte Curve25519 form in hex, for both protocols, from the
   * device's own bundle (an OMEMO 2 Ed25519 key is converted).
   * Absent when the bundle is missing or unreadable; the device stays listed.
   */
  fingerprint?: string
}

/** What this module needs from the account's PEP: reads and writes of its own nodes. */
export interface OwnPepAccess {
  query(jid: string, node: string, maxItems?: number): Promise<PEPItem[]>
  publish(node: string, item: PEPItem, options?: PEPPublishOptions): Promise<void>
}

/** One list's read: its devices, or why it could not be read. Never an empty list for a failure. */
export type DeviceListRead = { ok: true; devices: OwnDevice[] } | { ok: false; error: Error }

export interface OwnDeviceLists {
  omemo2: DeviceListRead
  legacy: DeviceListRead
}

export interface RemoveResult {
  /** Ids that were in the list and are no longer. */
  removed: number[]
  /** Ids asked for that were not in the list; nothing was published for them. */
  missing: number[]
}

const LISTS = {
  omemo2: { node: NS_DEVICES, root: 'devices', xmlns: NS_OMEMO },
  legacy: { node: NS_LEGACY_DEVICELIST, root: 'list', xmlns: NS_LEGACY_OMEMO },
} as const

const parseId = (raw: string | undefined): number | null => (raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : null)

/** `item-not-found` is how servers say the node was never created; any other error is a real failure. */
export function isNodeAbsent(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const condition = (err as Error & { condition?: string }).condition
  return (condition ?? err.message) === 'item-not-found'
}

/** Prefix (`''` for the default namespace) to namespace URI, in scope at an element. */
type Scope = Readonly<Record<string, string>>

/** The namespaces `el` declares, added to those inherited from its parent. */
function scopeOf(el: XMLElementData, inherited: Scope): Scope {
  let scope = inherited
  for (const [name, value] of Object.entries(el.attrs)) {
    if (name === 'xmlns') scope = { ...scope, '': value }
    else if (name.startsWith('xmlns:')) scope = { ...scope, [name.slice(6)]: value }
  }
  return scope
}

/** True when `el`, in `inherited` scope, is the element `local` in namespace `ns`, whatever prefix it was written with. */
function isElement(el: XMLElementData, inherited: Scope, local: string, ns: string): boolean {
  const colon = el.name.indexOf(':')
  const prefix = colon < 0 ? '' : el.name.slice(0, colon)
  return el.name.slice(colon + 1) === local && scopeOf(el, inherited)[prefix] === ns
}

const elementChildren = (el: XMLElementData): XMLElementData[] =>
  el.children.filter((c): c is XMLElementData => typeof c !== 'string')

/** The newest item, `null` for an existing empty node, or `undefined` if the server says the node is absent. */
async function readItem(
  pep: OwnPepAccess,
  jid: string,
  node: string,
  maxItems?: number,
): Promise<PEPItem | null | undefined> {
  let items: PEPItem[]
  try {
    items = await pep.query(jid, node, maxItems)
  } catch (err) {
    if (isNodeAbsent(err)) return undefined
    throw err
  }
  if (maxItems !== undefined && items.length > maxItems) throw new Error('ambiguous OMEMO publication')
  return items[items.length - 1] ?? null
}

/** The current list item, checked to be the protocol's list element. */
async function readCurrent(pep: OwnPepAccess, jid: string, protocol: DeviceListProtocol): Promise<PEPItem | null | undefined> {
  const { node, root, xmlns } = LISTS[protocol]
  const item = await readItem(pep, jid, node, 1)
  if (item && !isElement(item.payload, {}, root, xmlns)) {
    throw new Error(`unexpected ${protocol} device list payload <${item.payload.name}>`)
  }
  return item
}

/** The `<device>` entries of a list, with their ids; anything else in the list is not a device. */
function deviceEntries(list: XMLElementData, protocol: DeviceListProtocol): { el: XMLElementData; id: number | null }[] {
  const { xmlns } = LISTS[protocol]
  const scope = scopeOf(list, {})
  return elementChildren(list)
    .filter((c) => isElement(c, scope, 'device', xmlns))
    .map((el) => ({ el, id: parseId(el.attrs.id) }))
}

function fromBase64(text: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

interface DeviceIdentity {
  fingerprint: string
  verifyLabel?: (label: string, signature: Uint8Array) => boolean
}

/**
 * The common fingerprint uses Curve25519. OMEMO 2 label signatures instead use the original Ed25519 key
 * from the same bundle, not the converted fingerprint or an identity saved for an earlier key.
 */
async function readIdentity(bundle: XMLElementData, protocol: DeviceListProtocol): Promise<DeviceIdentity | null> {
  const ns = protocol === 'omemo2' ? NS_OMEMO : NS_LEGACY_OMEMO
  if (!isElement(bundle, {}, 'bundle', ns)) return null
  const scope = scopeOf(bundle, {})
  const key = elementChildren(bundle).find((c) => isElement(c, scope, protocol === 'omemo2' ? 'ik' : 'identityKey', ns))
  const text = key?.children.filter((c): c is string => typeof c === 'string').join('')
  const identity = text ? fromBase64(text) : null
  if (!identity) return null
  const asHex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  if (protocol === 'legacy') {
    const bytes = identity.length === 33 && identity[0] === 0x05 ? identity.slice(1) : identity
    return bytes.length === 32 ? { fingerprint: asHex(bytes) } : null
  }
  if (identity.length !== 32) return null
  try {
    const { fingerprint, verifyDeviceLabel } = await import('@fluux/omemo')
    return {
      fingerprint: asHex(fingerprint(identity)),
      verifyLabel: (label, signature) => verifyDeviceLabel(identity, label, signature),
    }
  } catch {
    return null
  }
}

async function readDeviceIdentities(
  pep: OwnPepAccess,
  jid: string,
  protocol: DeviceListProtocol,
  ids: number[],
): Promise<Map<number, DeviceIdentity>> {
  const found = new Map<number, DeviceIdentity>()
  if (ids.length === 0) return found
  if (protocol === 'omemo2') {
    // One shared node holds every device's bundle, as the item whose id is the device id.
    const items = await pep.query(jid, NS_BUNDLES).catch(() => [] as PEPItem[])
    for (const item of items) {
      const id = parseId(item.id)
      const identity = id !== null && ids.includes(id) ? await readIdentity(item.payload, protocol) : null
      if (id !== null && identity) found.set(id, identity)
    }
  } else {
    await Promise.all(
      ids.map(async (id) => {
        const item = await readItem(pep, jid, `${NS_LEGACY_BUNDLES_PREFIX}${id}`, 1).catch(() => null)
        const identity = item ? await readIdentity(item.payload, protocol) : null
        if (identity) found.set(id, identity)
      }),
    )
  }
  return found
}

async function readList(
  pep: OwnPepAccess,
  jid: string,
  protocol: DeviceListProtocol,
  withFingerprints: boolean,
): Promise<DeviceListRead> {
  try {
    const current = await readCurrent(pep, jid, protocol)
    const entries = current ? deviceEntries(current.payload, protocol) : []
    const identities = withFingerprints
      ? await readDeviceIdentities(pep, jid, protocol, entries.flatMap(({ id }) => id === null ? [] : [id]))
      : undefined
    const devices: OwnDevice[] = []
    for (const { el, id } of entries) {
      if (id === null) continue
      const identity = identities?.get(id)
      const device: OwnDevice = { id, ...(identity && { fingerprint: identity.fingerprint }) }
      const { label, labelsig } = el.attrs
      if (label) {
        const signature = protocol === 'omemo2' && labelsig ? fromBase64(labelsig) : null
        if (protocol === 'legacy' || (signature && identity?.verifyLabel?.(label, signature))) device.label = label
      }
      devices.push(device)
    }
    return { ok: true, devices }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err : new Error(String(err)) }
  }
}

/**
 * Reads the account's OMEMO 2 and legacy device lists. A failure on one list leaves the other readable.
 * `withFingerprints: false` reads only the lists, so it cannot return verified OMEMO 2 names.
 */
export async function readOwnDeviceLists(
  pep: OwnPepAccess,
  accountJid: string,
  options: { withFingerprints?: boolean } = {},
): Promise<OwnDeviceLists> {
  const withFingerprints = options.withFingerprints ?? true
  const [omemo2, legacy] = await Promise.all([
    readList(pep, accountJid, 'omemo2', withFingerprints),
    readList(pep, accountJid, 'legacy', withFingerprints),
  ])
  return { omemo2, legacy }
}

/**
 * Removes `ids` from one of the account's device lists. The list is read again
 * just before the write, so a change another client made since the screen
 * loaded is kept. Nothing is published when none of the ids is in the list.
 * When removal was confirmed in the UI, recheck the key before editing. The same ID with a different
 * key on the other version is not the confirmed device. An unreadable key cannot prove a match.
 */
export async function removeOwnDevices(
  pep: OwnPepAccess,
  accountJid: string,
  protocol: DeviceListProtocol,
  ids: readonly number[],
  confirmed?: { fingerprint?: string; otherVersion: boolean },
): Promise<RemoveResult> {
  const wanted = new Set(ids)
  // Read the list after the key lookup so the edit starts from any changes made during that lookup.
  const identities = confirmed && await readDeviceIdentities(pep, accountJid, protocol, [...wanted])
  const current = await readCurrent(pep, accountJid, protocol)
  const entries = current ? deviceEntries(current.payload, protocol) : []
  const present = new Set(entries.flatMap(({ id }) => id !== null && wanted.has(id) ? [id] : []))
  if (confirmed && identities) {
    for (const id of present) {
      const currentFingerprint = identities.get(id)?.fingerprint
      if (confirmed.fingerprint && currentFingerprint === confirmed.fingerprint) continue
      if (!confirmed.otherVersion && !confirmed.fingerprint && !currentFingerprint) continue
      if (confirmed.otherVersion && confirmed.fingerprint && currentFingerprint) present.delete(id)
      else throw new Error('Could not confirm the listed device identity')
    }
  }
  const missing = [...wanted].filter((id) => !present.has(id))
  if (!current || !present.size) return { removed: [], missing }
  const doomed = new Set(entries.flatMap(({ el, id }) => id !== null && present.has(id) ? [el] : []))
  // The root keeps its attributes, so every prefix declared on it still resolves for what stays.
  const next: XMLElementData = {
    ...current.payload,
    children: current.payload.children.filter((c) => typeof c === 'string' || !doomed.has(c)),
  }
  await pep.publish(LISTS[protocol].node, { id: current.id, payload: next })
  return { removed: [...present], missing }
}

/**
 * Adds one device to the account's OMEMO 2 list for the plugin's own publication, keeping every entry already
 * there as published (labels included). Does nothing when the id is listed. Throws when the list cannot be
 * read or is malformed, rather than replacing it. `options` apply when the list does not exist yet or is written.
 */
export async function addOwnOmemo2Device(
  pep: OwnPepAccess,
  accountJid: string,
  deviceId: number,
  options?: PEPPublishOptions,
): Promise<void> {
  return addOwnDevice(pep, accountJid, deviceId, 'omemo2', options)
}

export async function addOwnDevice(
  pep: OwnPepAccess, accountJid: string, deviceId: number, protocol: DeviceListProtocol, options?: PEPPublishOptions,
): Promise<void> {
  const { root: name, xmlns, node } = LISTS[protocol]
  const current = await readCurrent(pep, accountJid, protocol)
  const root: XMLElementData = current?.payload ?? { name, attrs: { xmlns }, children: [] }
  if (deviceEntries(root, protocol).some((e) => e.id === deviceId)) return
  const colon = root.name.indexOf(':')
  const device: XMLElementData = {
    name: colon < 0 ? 'device' : `${root.name.slice(0, colon)}:device`,
    attrs: { id: String(deviceId) },
    children: [],
  }
  await pep.publish(node, { id: current?.id ?? 'current', payload: { ...root, children: [...root.children, device] } },
    protocol === 'legacy' && current !== undefined ? undefined : options)
}
