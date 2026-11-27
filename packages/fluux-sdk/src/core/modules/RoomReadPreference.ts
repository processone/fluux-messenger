import { xml, type Element } from '@xmpp/client'
import type { ModuleDependencies } from './BaseModule'
import { PepNode, type PepCodec } from './PepNode'
import { getBareJid } from '../jid'
import { generateUUID } from '../../utils/uuid'
import { hasErrorCondition } from '../../utils/xmppError'

export const ROOM_READ_PREFERENCE_NODE = 'urn:fluux:room-preferences:0'
const OWNER = 'http://jabber.org/protocol/pubsub#owner'
const DATA = 'jabber:x:data'
const SETTING = 'read-position'
const itemId = (room: string) => JSON.stringify([room, SETTING])
interface Preference { room: string; enabled: boolean }
export type RoomReadPreferenceResult =
  | { status: 'confirmed'; enabled: boolean; capacity: number | 'max' }
  | { status: 'absent' | 'unavailable' }

const codec: PepCodec<Preference> = {
  encode: ({ room, enabled }) => xml('setting', {
    xmlns: ROOM_READ_PREFERENCE_NODE, room, key: SETTING, value: enabled ? 'on' : 'off',
  }),
  decode: item => {
    const payload = item.getChild('setting', ROOM_READ_PREFERENCE_NODE)
    if (!payload || item.children.filter(child => typeof child !== 'string').length !== 1 || payload.children.length !== 0) return undefined
    const { room, key, value } = payload.attrs
    if (!room || getBareJid(room) !== room || key !== SETTING || item.attrs.id !== itemId(room)
      || (value !== 'on' && value !== 'off')) return undefined
    return { room, enabled: value === 'on' }
  },
}

/** Independent PEP items prevent unrelated bookmark replacements from restoring On. */
export class RoomReadPreference {
  private readonly node: PepNode<Preference>

  constructor(private readonly deps: ModuleDependencies) {
    this.node = new PepNode(deps, ROOM_READ_PREFERENCE_NODE, codec, {
      persistItems: true, accessModel: 'whitelist', maxItems: 'max',
      sendLastPublishedItem: 'never', deliverPayloads: true,
    })
  }

  private capture(isCurrent: () => boolean) {
    const account = this.deps.getCurrentJid()
    const connection = this.deps.getXmpp()
    return () => !!account && account === this.deps.getCurrentJid()
      && connection === this.deps.getXmpp() && isCurrent()
  }

  async read(room: string, isCurrent: () => boolean): Promise<RoomReadPreferenceResult> {
    if (!room || getBareJid(room) !== room) return { status: 'unavailable' }
    const current = this.capture(isCurrent)
    if (!current()) return { status: 'unavailable' }
    // Configuration must be confirmed too: an old or externally-created public
    // node must never become trusted just because its payload says On.
    const capacity = await this.capacity()
    if (!current()) return { status: 'unavailable' }
    if (capacity === 'absent') return { status: 'absent' }
    if (capacity === undefined) return { status: 'unavailable' }
    const result = await this.node.get({ itemId: itemId(room) })
    if (!current()) return { status: 'unavailable' }
    if (result.status === 'absent') return { status: 'absent' }
    if (result.status !== 'ok') return { status: 'unavailable' }
    if (result.items.length === 0) return { status: 'absent' }
    if (result.items.length !== 1 || result.items[0].room !== room) return { status: 'unavailable' }
    return { status: 'confirmed', enabled: result.items[0].enabled, capacity }
  }

  async write(room: string, enabled: boolean, isCurrent: () => boolean): Promise<RoomReadPreferenceResult> {
    if (!room || getBareJid(room) !== room) return { status: 'unavailable' }
    const current = this.capture(isCurrent)
    if (!current()) return { status: 'unavailable' }
    try {
      await this.node.publish(itemId(room), { room, enabled })
    } catch {
      // A timeout can follow an accepted write. Resolve by reading, never by
      // replaying On; the server's latest accepted explicit choice wins.
    }
    if (!current()) return { status: 'unavailable' }
    return this.read(room, current)
  }

  private async capacity(): Promise<number | 'max' | 'absent' | undefined> {
    const jid = this.deps.getCurrentJid()
    if (!jid) return undefined
    let result: Element
    try {
      result = await this.deps.sendIQ(xml('iq', {
        type: 'get', to: getBareJid(jid), id: `room_pref_config_${generateUUID()}`,
      }, xml('pubsub', { xmlns: OWNER }, xml('configure', { node: ROOM_READ_PREFERENCE_NODE }))))
    } catch (error) {
      // A missing node is Off, never permission to create storage or import a
      // previous device-local grant.
      return hasErrorCondition(error, 'item-not-found') ? 'absent' : undefined
    }
    const configure = result.getChild('pubsub', OWNER)?.getChild('configure')
    const form = configure?.getChild('x', DATA)
    if (configure?.attrs.node !== ROOM_READ_PREFERENCE_NODE || form?.attrs.type !== 'form') return undefined
    const fields = form.getChildren('field')
    const value = (name: string) => {
      const matches = fields.filter(field => field.attrs.var === name)
      const values = matches[0]?.getChildren('value')
      return matches.length === 1 && values?.length === 1 ? values[0].getText() : undefined
    }
    if (value('FORM_TYPE') !== 'http://jabber.org/protocol/pubsub#node_config'
      || !['1', 'true'].includes(value('pubsub#persist_items') ?? '')
      || value('pubsub#access_model') !== 'whitelist') return undefined
    const max = value('pubsub#max_items')
    if (max === 'max') return max
    if (!max || !/^[1-9][0-9]*$/.test(max) || !Number.isSafeInteger(Number(max))) return undefined
    return Number(max)
  }
}
