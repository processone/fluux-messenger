// Client-port tests replace @xmpp/client; server fixtures must retain real XML.
import { xml } from '@xmpp/xml'
import type { Element } from '@xmpp/client'
import { parse } from 'ltx'
import { ROOM_READ_PREFERENCE_NS } from '../RoomReadPreference'
import fixture from './roomReadMarkers.json'

export const PUBSUB = 'http://jabber.org/protocol/pubsub'
export const OWNER = `${PUBSUB}#owner`
export const DATA = 'jabber:x:data'
export const NODE = 'urn:fluux:room-preferences:0:4df6fef4791e67be3d4ad3d02c24ef8556a642abf3af5897371049099d619ebc'
export const OTHER_NODE = 'urn:fluux:room-preferences:0:8265bbef7b46a210dadda940b749115871def8e3a929e4f809c3725d915f7aef'
export const room = fixture.room
export const id = JSON.stringify([room, 'read-position'])
export const field = (name: string, value: string) => xml('field', { var: name, ...(name === 'FORM_TYPE' ? { type: 'hidden' } : {}) }, xml('value', {}, value))
export const item = (value: string, itemRoom = room) => xml('item', { id: JSON.stringify([itemRoom, 'read-position']) },
  xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room: itemRoom, key: 'read-position', value }))
export const result = (iq: Element, child: Element) => xml('iq', { type: 'result', id: iq.attrs.id }, child)
export function configuration(iq: Element, options: Record<string, string> = {}, node = NODE) {
  return result(iq, xml('pubsub', { xmlns: OWNER }, xml('configure', { node },
    xml('x', { xmlns: DATA, type: 'form' }, ...Object.entries({
      FORM_TYPE: `${PUBSUB}#node_config`, 'pubsub#persist_items': '1',
      'pubsub#access_model': 'whitelist', 'pubsub#publish_model': 'publishers', 'pubsub#max_items': '1',
      'pubsub#send_last_published_item': 'never', 'pubsub#deliver_payloads': 'true', ...options,
    }).map(([key, value]) => field(key, value))))))
}
export const creation = (node = NODE) => xml('pubsub', { xmlns: PUBSUB }, xml('create', { node }),
  xml('configure', {}, xml('x', { xmlns: DATA, type: 'submit' },
    ...Object.entries({
      FORM_TYPE: `${PUBSUB}#node_config`, 'pubsub#persist_items': 'true', 'pubsub#access_model': 'whitelist',
      'pubsub#publish_model': 'publishers', 'pubsub#max_items': '1',
      'pubsub#send_last_published_item': 'never', 'pubsub#deliver_payloads': 'true',
    }).map(([key, value]) => field(key, value)))))

export function createFixture(options: Record<string, string> = {}) {
  let exists = false
  let enabled: boolean | undefined
  return (iq: Element) => {
    const pubsub = iq.getChild('pubsub', PUBSUB)
    if (iq.attrs.type === 'set' && pubsub?.getChild('create', PUBSUB)) {
      if ((iq.attrs.to !== undefined && iq.attrs.to !== 'alice@localhost') || pubsub.toString() !== creation().toString()) throw Object.assign(new Error('Invalid creation request'), { condition: 'bad-request' })
      exists = true
      return xml('iq', { type: 'result' })
    }
    if (!exists) throw Object.assign(new Error('Absent'), { condition: 'item-not-found' })
    if (iq.getChild('pubsub', OWNER)) return configuration(iq, options)
    const publish = pubsub?.getChild('publish', PUBSUB)
    if (publish) {
      enabled = publish.getChild('item', PUBSUB)!.getChild('setting', ROOM_READ_PREFERENCE_NS)!.attrs.value === 'on'
      return xml('iq', { type: 'result' })
    }
    return items(iq, ...(enabled === undefined ? [] : [item(enabled ? 'on' : 'off')]))
  }
}

export function ownerAffiliations(iq: Element, node = NODE, account = 'alice@localhost') {
  return result(iq, xml('pubsub', { xmlns: OWNER }, xml('affiliations', { node },
    xml('affiliation', { jid: account, affiliation: 'owner' }))))
}
export function items(iq: Element, ...entries: Element[]) {
  return itemsForNode(iq, NODE, ...entries)
}
export function itemsForNode(iq: Element, node: string, ...entries: Element[]) {
  return result(iq, xml('pubsub', { xmlns: PUBSUB }, xml('items', { node }, ...entries)))
}

export function isolatedStorageFixture(refuseOtherCreation = false, account = 'alice@localhost') {
  const nodes = new Set<string>()
  const retained = new Map<string, Element>()
  const subscriptions = new Set<string>()
  const listeners = new Set<(event: Element) => void>()
  const events: Element[] = []
  const respond = (iq: Element): Element => {
    const pubsub = iq.getChild('pubsub')!
    const command = pubsub.children.find((child): child is Element => typeof child !== 'string')!
    const node = command.attrs.node
    if (command.is('create', PUBSUB)) {
      if ((node !== NODE && node !== OTHER_NODE) || pubsub.toString() !== creation(node).toString())
        throw Object.assign(new Error('Invalid room-node creation'), { condition: 'bad-request' })
      if (refuseOtherCreation && node === OTHER_NODE)
        throw Object.assign(new Error('Creation refused'), { condition: 'resource-constraint' })
      nodes.add(node)
      return xml('iq', { type: 'result' })
    }
    if (!nodes.has(node)) throw Object.assign(new Error('Absent'), { condition: 'item-not-found' })
    if (command.is('configure', OWNER)) return configuration(iq, {}, node)
    if (command.is('affiliations', OWNER)) return ownerAffiliations(iq, node, account)
    if (command.is('subscribe', PUBSUB)) {
      if (command.attrs.jid !== account || iq.attrs.to !== account)
        throw Object.assign(new Error('Expected own bare-account subscription'), { condition: 'forbidden' })
      subscriptions.add(node)
      return result(iq, xml('pubsub', { xmlns: PUBSUB }, xml('subscription', {
        node, jid: account, subscription: 'subscribed', subid: 'owner-subscription',
      })))
    }
    if (command.is('publish', PUBSUB)) {
      const entry = command.getChild('item', PUBSUB)!
      retained.set(node, entry)
      if (subscriptions.has(node)) {
        const event = xml('message', { from: account, type: 'headline' },
          xml('event', { xmlns: `${PUBSUB}#event` }, xml('items', { node }, parse(entry.toString()))))
        events.push(event)
        for (const listener of listeners) listener(event)
      }
      return xml('iq', { type: 'result' })
    }
    if (command.is('items', PUBSUB)) {
      const entry = retained.get(node)
      return itemsForNode(iq, node, ...(entry && entry.attrs.id === command.getChild('item', PUBSUB)?.attrs.id ? [entry] : []))
    }
    throw Object.assign(new Error('Unsupported request'), { condition: 'feature-not-implemented' })
  }
  return { respond, nodes, events,
    listen: (listener: (event: Element) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
