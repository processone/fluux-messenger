import { jid, xml, type Element } from '@xmpp/client'
import type { ModuleDependencies } from './BaseModule'
import { PepNode, type PepCodec } from './PepNode'
import { getBareJid } from '../jid'
import { generateUUID } from '../../utils/uuid'
import { hasErrorCondition } from '../../utils/xmppError'

export const ROOM_READ_PREFERENCE_NS = 'urn:fluux:room-preferences:0'
const PUBSUB = 'http://jabber.org/protocol/pubsub'
const OWNER = `${PUBSUB}#owner`
const DATA = 'jabber:x:data'
const SETTING = 'read-position'
const itemId = (room: string) => JSON.stringify([room, SETTING])
interface Preference { room: string; enabled: boolean }
export type RoomReadPreferenceResult =
  | { status: 'confirmed'; enabled: boolean }
  | { status: 'absent' | 'unavailable' }

export interface RoomReadPreferenceWriteReceipt {
  result: RoomReadPreferenceResult
  accepted: boolean
  /** An older On cannot confirm a refused or unattempted publication. */
  confirmable: boolean
}

export function canonicalRoomPreferenceJid(address: string): string | undefined {
  if (!address || address.trim() !== address || address.includes('/')) return undefined
  try {
    const prepared = String(jid(address.normalize('NFC')))
    const at = prepared.indexOf('@')
    if (at <= 0) return undefined
    const domain = new URL(`https://${prepared.slice(at + 1)}`)
    if (domain.username || domain.password || domain.port || domain.pathname !== '/' || domain.search || domain.hash) return undefined
    return `${prepared.slice(0, at)}@${domain.hostname.replace(/\.$/, '')}`
  } catch { return undefined }
}

const elements = (parent: Element) => parent.children.filter((child): child is Element => typeof child !== 'string')
function onlyChild(parent: Element, name: string, namespace: string): Element | undefined {
  const children = elements(parent)
  return children.length === 1 && children[0].is(name, namespace) ? children[0] : undefined
}

const codec: PepCodec<Preference> = {
  encode: ({ room, enabled }) => xml('setting', {
    xmlns: ROOM_READ_PREFERENCE_NS, room, key: SETTING, value: enabled ? 'on' : 'off',
  }),
  decode: item => {
    const payload = onlyChild(item, 'setting', ROOM_READ_PREFERENCE_NS)
    if (!payload || payload.children.length !== 0) return undefined
    const { room, key, value } = payload.attrs
    if (!room || canonicalRoomPreferenceJid(room) !== room || key !== SETTING || item.attrs.id !== itemId(room)
      || (value !== 'on' && value !== 'off')) return undefined
    return { room, enabled: value === 'on' }
  },
}

/** Per-room nodes prevent item eviction in one room from removing another room’s choice. */
export class RoomReadPreference {
  constructor(private readonly deps: ModuleDependencies) {}

  private async forRoom(room: string, current: () => boolean): Promise<PepNode<Preference> | undefined> {
    try {
      // Avoid literal room addresses in node discovery; hashing is not encryption.
      const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(itemId(room)))
      if (!current()) return undefined
      const suffix = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      return new PepNode(this.deps, `${ROOM_READ_PREFERENCE_NS}:${suffix}`, codec, {
        persistItems: true, accessModel: 'whitelist', publishModel: 'publishers',
      })
    } catch { return undefined }
  }

  async nodeName(address: string, current: () => boolean): Promise<string | undefined> {
    const room = canonicalRoomPreferenceJid(address)
    if (!room || !current()) return undefined
    return (await this.forRoom(room, current))?.node
  }

  private capture(isCurrent: () => boolean) {
    const account = this.deps.getCurrentJid()
    const connection = this.deps.getXmpp()
    return () => !!account && account === this.deps.getCurrentJid()
      && connection === this.deps.getXmpp() && isCurrent()
  }

  async read(address: string, isCurrent: () => boolean): Promise<RoomReadPreferenceResult> {
    const room = canonicalRoomPreferenceJid(address)
    const current = this.capture(isCurrent)
    if (!room || !current()) return { status: 'unavailable' }
    const node = await this.forRoom(room, current)
    if (!node || !current()) return { status: 'unavailable' }
    const state = await this.inspect(node.node, current)
    if (!current() || state === 'unavailable') return { status: 'unavailable' }
    if (state === 'absent') return { status: 'absent' }
    const result = await this.readItem(room, node.node, current)
    if (result.status === 'confirmed' && result.enabled && !await this.subscriptionReady(room, node.node, current))
      return { status: 'unavailable' }
    return current() ? result : { status: 'unavailable' }
  }

  private async subscriptionReady(room: string, node: string, current: () => boolean, newNode = false): Promise<boolean> {
    if (!current()) return false
    try { return await this.deps.ensureRoomReadSubscription?.(node, current, newNode, room) ?? true }
    catch { return false }
  }

  private async readItem(room: string, node: string, current: () => boolean): Promise<RoomReadPreferenceResult> {
    let result: Element
    try {
      result = await this.deps.sendIQ(this.request(PUBSUB, xml('items', { node }, xml('item', { id: itemId(room) }))))
    } catch (error) {
      return current() && hasErrorCondition(error, 'item-not-found') ? { status: 'absent' } : { status: 'unavailable' }
    }
    if (!current()) return { status: 'unavailable' }
    // PepNode's general read filters malformed items; consent must instead
    // reject the whole ambiguous response before interpreting any On value.
    const pubsub = onlyChild(result, 'pubsub', PUBSUB)
    const items = pubsub && onlyChild(pubsub, 'items', PUBSUB)
    if (!items || items.attrs.node !== node) return { status: 'unavailable' }
    const entries = elements(items)
    if (!entries.length) return { status: 'absent' }
    if (entries.length !== 1 || !entries[0].is('item', PUBSUB) || entries[0].attrs.id !== itemId(room)) return { status: 'unavailable' }
    const preference = codec.decode(entries[0])
    return preference?.room === room ? { status: 'confirmed', enabled: preference.enabled } : { status: 'unavailable' }
  }

  async write(address: string, enabled: boolean, isCurrent: () => boolean): Promise<RoomReadPreferenceResult> {
    const receipt = await this.writeWithReceipt(address, enabled, isCurrent)
    return enabled && !receipt.confirmable ? { status: 'unavailable' } : receipt.result
  }

  // An accepted Off can already have been superseded by another resource.
  // Keep its receipt so the caller does not mistake that later On for a failed Off.
  async writeWithReceipt(address: string, enabled: boolean, isCurrent: () => boolean, onAccepted?: () => Promise<void>): Promise<RoomReadPreferenceWriteReceipt> {
    let accepted = false
    let confirmable = false
    const finish = (result: RoomReadPreferenceResult): RoomReadPreferenceWriteReceipt => ({ result, accepted, confirmable })
    const room = canonicalRoomPreferenceJid(address)
    const current = this.capture(isCurrent)
    if (!room || !current()) return finish({ status: 'unavailable' })
    const node = await this.forRoom(room, current)
    if (!node || !current()) return finish({ status: 'unavailable' })
    let state = await this.inspect(node.node, current)
    if (!current() || state === 'unavailable') return finish({ status: 'unavailable' })
    const newNode = state === 'absent'
    if (newNode) {
      try { await this.create(node.node) } catch { /* Creation carries no consent; read its possibly accepted configuration. */ }
      if (!current()) return finish({ status: 'unavailable' })
      state = await this.inspect(node.node, current)
      if (!current() || state !== 'ready') return finish({ status: 'unavailable' })
    }
    // Re-creation expires old observation even when Off cannot wait for its replacement.
    const observation = this.subscriptionReady(room, node.node, current, newNode)
    if (enabled && !await observation) return finish({ status: 'unavailable' })
    if (!current()) return finish({ status: 'unavailable' })
    confirmable = true
    try {
      await node.publish(itemId(room), { room, enabled })
      accepted = true
    } catch (error) {
      // IQ stanza errors are refusals; transport loss leaves delivery uncertain.
      confirmable = typeof (error as { condition?: unknown } | null)?.condition !== 'string'
      // A timeout can follow an accepted write. Resolve by reading, never by
      // replaying On; the server's latest accepted explicit choice wins.
    }
    if (!current()) return finish({ status: 'unavailable' })
    if (accepted) await onAccepted?.()
    if (!current()) return finish({ status: 'unavailable' })
    return finish(await this.read(room, current))
  }

  private request(namespace: string, child: Element): Element {
    return xml('iq', {
      type: 'get', to: getBareJid(this.deps.getCurrentJid() ?? ''), id: `room_pref_${generateUUID()}`,
    }, xml('pubsub', { xmlns: namespace }, child))
  }

  private async create(node: string): Promise<void> {
    const fields = {
      FORM_TYPE: `${PUBSUB}#node_config`, 'pubsub#persist_items': 'true',
      'pubsub#access_model': 'whitelist', 'pubsub#publish_model': 'publishers', 'pubsub#max_items': '1',
      'pubsub#send_last_published_item': 'never', 'pubsub#deliver_payloads': 'true',
    }
    await this.deps.sendIQ(xml('iq', { type: 'set', id: `room_pref_create_${generateUUID()}` },
      xml('pubsub', { xmlns: PUBSUB }, xml('create', { node }),
        xml('configure', {}, xml('x', { xmlns: DATA, type: 'submit' },
          ...Object.entries(fields).map(([key, value]) => xml('field', { var: key, ...(key === 'FORM_TYPE' ? { type: 'hidden' } : {}) }, xml('value', {}, value))))))))
  }

  private async inspect(node: string, current: () => boolean): Promise<'ready' | 'absent' | 'unavailable'> {
    let result: Element
    try {
      result = await this.deps.sendIQ(this.request(OWNER, xml('configure', { node })))
    } catch (error) {
      return current() && hasErrorCondition(error, 'item-not-found') ? 'absent' : 'unavailable'
    }
    if (!current()) return 'unavailable'
    const pubsub = onlyChild(result, 'pubsub', OWNER)
    const configure = pubsub && onlyChild(pubsub, 'configure', OWNER)
    const form = configure && onlyChild(configure, 'x', DATA)
    if (configure?.attrs.node !== node || form?.attrs.type !== 'form') return 'unavailable'
    const fields = form.getChildren('field')
    if (fields.some(field => !field.is('field', DATA))) return 'unavailable'
    const value = (name: string) => {
      const matches = fields.filter(field => field.attrs.var === name)
      const values = matches[0]?.getChildren('value')
      return matches.length === 1 && values?.length === 1 && values[0].is('value', DATA)
        && !elements(values[0]).length ? values[0].getText() : undefined
    }
    if (value('FORM_TYPE') !== `${PUBSUB}#node_config`
      || !['1', 'true'].includes(value('pubsub#persist_items') ?? '')
      || value('pubsub#access_model') !== 'whitelist'
      || value('pubsub#publish_model') !== 'publishers') return 'unavailable'
    const max = value('pubsub#max_items')
    if (max !== 'max' && (!max || !/^[1-9][0-9]*$/.test(max) || !Number.isSafeInteger(Number(max)))) return 'unavailable'
    // Whitelist also permits explicitly affiliated outsiders. Configuration
    // alone does not establish that only this account can read its choice.
    let affiliations: Element
    try {
      affiliations = await this.deps.sendIQ(this.request(OWNER, xml('affiliations', { node })))
    } catch { return 'unavailable' }
    if (!current()) return 'unavailable'
    const owner = onlyChild(affiliations, 'pubsub', OWNER)
    const list = owner && onlyChild(owner, 'affiliations', OWNER)
    if (!list || list.attrs.node !== node) return 'unavailable'
    const entries = elements(list)
    const account = canonicalRoomPreferenceJid(getBareJid(this.deps.getCurrentJid() ?? ''))
    if (!account || entries.length !== 1 || !entries[0].is('affiliation', OWNER)
      || canonicalRoomPreferenceJid(entries[0].attrs.jid) !== account || entries[0].attrs.affiliation !== 'owner') return 'unavailable'
    return 'ready'
  }
}
