// OMEMO 2 (XEP-0384) device-list + bundle PEP mapping, published/fetched over
// the host-provided `XMPPPrimitives`. This module owns the Bundle/DeviceList
// <-> XML mapping and never talks to `@xmpp/client` directly except to build
// or read the payload `Element` at the plugin trait boundary.
import { xml } from '@xmpp/client'
import type { Element } from '@xmpp/client'
import type { XMPPPrimitives, E2EESubscription, PEPItem } from '@fluux/sdk'
import type { Bundle } from '@fluux/omemo'
import { b64encode, b64decode } from '@fluux/omemo'
import { elementToData, dataToElement } from './stanzaData'
import { NS_OMEMO, devicesNode, bundlesNode } from './namespaces'
import { addOwnOmemo2Device } from './deviceLists'

const CURRENT_ITEM_ID = 'current'
const PUBLISH_OPTIONS = { accessModel: 'open' as const, maxItems: 1 }
// XEP-0384: the bundles node holds one item per device (item id = device id), so it must retain many.
const BUNDLE_PUBLISH_OPTIONS = { accessModel: 'open' as const, maxItems: 'max' as const }

/** Parses a stanza `id` attribute as a non-negative integer, or `null` if malformed. */
function parseDeviceId(raw: string | undefined): number | null {
  if (raw === undefined) return null
  return /^\d+$/.test(raw) ? Number(raw) : null
}

export function deviceListToXml(ids: number[]): Element {
  return xml('devices', { xmlns: NS_OMEMO }, ...ids.map((id) => xml('device', { id: String(id) })))
}

export function deviceListFromXml(el: Element): number[] {
  return el
    .getChildren('device')
    .map((d) => parseDeviceId(d.attrs.id as string | undefined))
    .filter((n): n is number => n !== null)
}

export function bundleToXml(b: Bundle): Element {
  return xml(
    'bundle',
    { xmlns: NS_OMEMO },
    xml('ik', {}, b64encode(b.ik)),
    xml('spk', { id: String(b.spkId) }, b64encode(b.spk)),
    xml('spks', {}, b64encode(b.spkSig)),
    xml('prekeys', {}, ...b.preKeys.map((p) => xml('pk', { id: String(p.id) }, b64encode(p.key)))),
  )
}

export function bundleFromXml(el: Element): Bundle {
  const spk = el.getChild('spk')
  const ik = el.getChild('ik')
  const spks = el.getChild('spks')
  const prekeys = el.getChild('prekeys')
  if (!spk || !ik || !spks) {
    throw new Error('malformed OMEMO 2 bundle: missing ik/spk/spks')
  }
  const spkId = parseDeviceId(spk.attrs.id as string | undefined)
  if (spkId === null) {
    throw new Error(`malformed OMEMO 2 bundle: non-numeric spk id "${String(spk.attrs.id)}"`)
  }
  return {
    ik: b64decode(ik.text()),
    spkId,
    spk: b64decode(spk.text()),
    spkSig: b64decode(spks.text()),
    preKeys: (prekeys?.getChildren('pk', NS_OMEMO) ?? [])
      .map((p) => ({ id: parseDeviceId(p.attrs.id as string | undefined), key: b64decode(p.text()) }))
      .filter((p): p is { id: number; key: Uint8Array } => p.id !== null),
  }
}

export async function publishDeviceList(xmpp: XMPPPrimitives, deviceIds: number[]): Promise<void> {
  await xmpp.publishPEP(
    devicesNode(),
    { id: CURRENT_ITEM_ID, payload: elementToData(deviceListToXml(deviceIds)) },
    PUBLISH_OPTIONS,
  )
}

/**
 * Adds our device to our own device list, leaving the other devices' entries (names included) as their
 * clients published them. `publishDeviceList` rebuilds a list from ids and so drops names: never use it on a
 * list that may hold devices this code did not create.
 */
export function addDeviceToOwnList(xmpp: XMPPPrimitives, jid: string, deviceId: number, beforePublish?: () => void): Promise<void> {
  return addOwnOmemo2Device(
    { query: (j, node, max) => xmpp.queryPEP(j, node, max, { strict: true }), publish: (node, item, options) => {
      beforePublish?.()
      return xmpp.publishPEP(node, item, options)
    } },
    jid,
    deviceId,
    PUBLISH_OPTIONS,
  )
}

export async function fetchDeviceList(xmpp: XMPPPrimitives, jid: string): Promise<number[]> {
  const items = await xmpp.queryPEP(jid, devicesNode(), 1, { strict: true })
  return items[0] ? parseCurrentList(dataToElement(items[0].payload)) : []
}

export function subscribeDeviceList(
  xmpp: XMPPPrimitives,
  jid: string,
  cb: (ids: number[]) => void,
): E2EESubscription {
  return xmpp.subscribePEP(jid, devicesNode(), (item) => {
    if (item.delayed) return
    let ids: number[]
    try {
      ids = parseCurrentList(dataToElement(item.payload))
    } catch {
      return // A malformed notification is not a confirmed empty list.
    }
    cb(ids)
  })
}

function parseCurrentList(el: Element): number[] {
  if (!el.is('devices', NS_OMEMO)) throw new Error('unexpected OMEMO device list payload')
  const entries = el.getChildren('device')
  if (entries.some((d) => !d.is('device', NS_OMEMO))) throw new Error('invalid OMEMO device namespace')
  const ids = entries.map((d) => parseDeviceId(d.attrs.id))
  const validated: number[] = []
  for (const id of ids) {
    if (id === null || !Number.isSafeInteger(id) || id > 0x7fff_ffff) throw new Error('invalid OMEMO device id')
    validated.push(id)
  }
  return [...new Set(validated)]
}

export async function publishBundle(xmpp: XMPPPrimitives, deviceId: number, bundle: Bundle): Promise<void> {
  await xmpp.publishPEP(
    bundlesNode(),
    { id: String(deviceId), payload: elementToData(bundleToXml(bundle)) },
    BUNDLE_PUBLISH_OPTIONS,
  )
}

/** Looks up one device's bundle; see {@link bundleSource}. */
export type BundleLookup = (deviceId: number) => Promise<Bundle | null>

/**
 * A bundle lookup for one JID that downloads the shared bundles node ONCE, however many
 * devices are looked up. The node holds every device's bundle, so a per-device download
 * would cost devices x node-size for a single send.
 */
export function bundleSource(xmpp: XMPPPrimitives, jid: string): BundleLookup {
  let items: Promise<Map<string, PEPItem>> | undefined
  return async (deviceId) => {
    items ??= xmpp.queryPEP(jid, bundlesNode()).then((published) => new Map(published.map((item) => [item.id, item])))
    const item = (await items).get(String(deviceId))
    return item ? bundleFromXml(dataToElement(item.payload)) : null
  }
}

export function fetchBundle(xmpp: XMPPPrimitives, jid: string, deviceId: number): Promise<Bundle | null> {
  return bundleSource(xmpp, jid)(deviceId)
}
