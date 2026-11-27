import { describe, expect, it } from 'vitest'
import { client, xml, type Element } from '@xmpp/client'
import { createPresenceReader } from '../presenceReader'
import type { ModuleDependencies } from './BaseModule'
import { RoomReadPreference, ROOM_READ_PREFERENCE_NODE } from './RoomReadPreference'
import fixture from './fixtures/roomReadMarkers.json'

// Intent: the approved shared-room-switch plan requires independent private
// items, confirmed saves, no On replay, and rejection of stale session results.
const PUBSUB = 'http://jabber.org/protocol/pubsub'
const OWNER = `${PUBSUB}#owner`
const DATA = 'jabber:x:data'
const room = fixture.room
const id = JSON.stringify([room, 'read-position'])
const field = (name: string, value: string) => xml('field', { var: name }, xml('value', {}, value))
const item = (value: string, itemRoom = room) => xml('item', { id: JSON.stringify([itemRoom, 'read-position']) },
  xml('setting', { xmlns: ROOM_READ_PREFERENCE_NODE, room: itemRoom, key: 'read-position', value }))
const result = (iq: Element, child: Element) => xml('iq', { type: 'result', id: iq.attrs.id }, child)
function configuration(iq: Element, options: Record<string, string> = {}) {
  return result(iq, xml('pubsub', { xmlns: OWNER }, xml('configure', { node: ROOM_READ_PREFERENCE_NODE },
    xml('x', { xmlns: DATA, type: 'form' }, ...Object.entries({
      FORM_TYPE: `${PUBSUB}#node_config`, 'pubsub#persist_items': '1',
      'pubsub#access_model': 'whitelist', 'pubsub#max_items': '1000', ...options,
    }).map(([key, value]) => field(key, value))))))
}
function setup(respond: (iq: Element) => Promise<Element> | Element) {
  let jid: string | null = 'alice@localhost/first'
  let connection: ReturnType<ModuleDependencies['getXmpp']> = null
  const sent: Element[] = []
  const deps: ModuleDependencies = {
    stores: null, presence: createPresenceReader(), sendStanza: async () => {},
    sendIQ: async iq => { sent.push(iq); return respond(iq) },
    getCurrentJid: () => jid, getXmpp: () => connection, emit: () => {}, emitSDK: () => {},
  }
  return { preference: new RoomReadPreference(deps), sent,
    setJid: (value: string | null) => { jid = value },
    replaceConnection: () => { connection = client({ service: 'ws://127.0.0.1:5287/ws', domain: 'localhost', username: 'alice' }) },
  }
}
function items(iq: Element, ...entries: Element[]) {
  return result(iq, xml('pubsub', { xmlns: PUBSUB }, xml('items', { node: ROOM_READ_PREFERENCE_NODE }, ...entries)))
}

describe('RoomReadPreference', () => {
  it('owns the wire contract: one room/key item, private persistent max-capacity publication, no position data', async () => {
    const { preference, sent } = setup(iq => iq.attrs.type === 'set' ? xml('iq', { type: 'result' })
      : iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item('on')))
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'confirmed', enabled: true, capacity: 1000 })
    const publish = sent[0].getChild('pubsub', PUBSUB)!
    const published = publish.getChild('publish')!
    expect(published.attrs.node).toBe(ROOM_READ_PREFERENCE_NODE)
    expect(published.getChildren('item')).toHaveLength(1)
    expect(published.getChild('item')!.attrs).toEqual({ id })
    expect(published.getChild('item')!.getChild('setting')!.attrs).toEqual({
      xmlns: ROOM_READ_PREFERENCE_NODE, room, key: 'read-position', value: 'on',
    })
    const options = Object.fromEntries(publish.getChild('publish-options')!.getChild('x', DATA)!.getChildren('field')
      .map(entry => [entry.attrs.var, entry.getChildText('value')]))
    expect(options).toEqual({ FORM_TYPE: `${PUBSUB}#publish-options`, 'pubsub#persist_items': 'true',
      'pubsub#access_model': 'whitelist', 'pubsub#max_items': 'max',
      'pubsub#send_last_published_item': 'never', 'pubsub#deliver_payloads': 'true' })
    expect(sent[1].attrs.to).toBe('alice@localhost')
    expect(sent[2].attrs.to).toBe('alice@localhost')
    expect(sent[2].getChild('pubsub', PUBSUB)!.getChild('items')!.getChild('item')!.attrs.id).toBe(id)
  })

  it.each(['on', 'off'])('confirms the server value %s independently of any requested value', async value => {
    const { preference } = setup(iq => iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item(value)))
    expect(await preference.read(room, () => true)).toEqual({ status: 'confirmed', enabled: value === 'on', capacity: 1000 })
  })

  const incompatibleConfigurations: Record<string, string>[] = [
    { 'pubsub#access_model': 'open' }, { 'pubsub#persist_items': '0' },
    { 'pubsub#max_items': '0' }, { 'pubsub#max_items': 'unlimited' },
    { 'pubsub#max_items': '9007199254740992' }, { FORM_TYPE: 'unrelated' },
  ]
  it.each(incompatibleConfigurations)('fails closed on incompatible node configuration %j', async options => {
    const { preference, sent } = setup(iq => configuration(iq, options))
    expect(await preference.read(room, () => true)).toEqual({ status: 'unavailable' })
    expect(sent).toHaveLength(1)
  })

  it('accepts a server-reported maximum without inventing a numerical ceiling', async () => {
    const { preference } = setup(iq => iq.getChild('pubsub', OWNER)
      ? configuration(iq, { 'pubsub#max_items': 'max' }) : items(iq, item('on')))
    expect(await preference.read(room, () => true)).toEqual({ status: 'confirmed', enabled: true, capacity: 'max' })
  })

  it.each(['item-not-found', 'forbidden', 'timeout'])('does not create storage when a read returns %s', async condition => {
    const { preference, sent } = setup(() => { throw Object.assign(new Error(condition), { condition }) })
    expect(await preference.read(room, () => true)).toEqual({ status: condition === 'item-not-found' ? 'absent' : 'unavailable' })
    expect(sent.map(iq => iq.attrs.type)).toEqual(['get'])
  })

  it.each([
    () => [], () => [item('true')], () => [item('on', 'another@conference.localhost')],
    () => [xml('item', { id }, xml('setting', { xmlns: ROOM_READ_PREFERENCE_NODE, room, key: 'notification', value: 'on' }))],
    () => [xml('item', { id: 'wrong-key' }, item('on').getChild('setting')!)],
  ])('never trusts missing, malformed or unrelated settings', async entries => {
    const { preference } = setup(iq => iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, ...entries()))
    const observed = await preference.read(room, () => true)
    expect(observed.status === 'confirmed' && observed.enabled).toBe(false)
  })

  it('resolves an uncertain accepted On by reading, never repeating its publication', async () => {
    const { preference, sent } = setup(iq => {
      if (iq.attrs.type === 'set') throw new Error('Connection lost after write')
      return iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item('on'))
    })
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'confirmed', enabled: true, capacity: 1000 })
    expect(sent.map(iq => iq.attrs.type)).toEqual(['set', 'get', 'get'])
  })

  it('does not report Off confirmed when the server still says On after a failed write', async () => {
    const { preference, sent } = setup(iq => {
      if (iq.attrs.type === 'set') throw Object.assign(new Error('Forbidden'), { condition: 'forbidden' })
      return iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item('on'))
    })
    expect(await preference.write(room, false, () => true)).toEqual({ status: 'confirmed', enabled: true, capacity: 1000 })
    expect(sent.filter(iq => iq.attrs.type === 'set')).toHaveLength(1)
  })

  it.each(['account', 'caller guard', 'connection'])('rejects a response after its %s boundary expires', async boundary => {
    let release!: () => void
    let reached!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const reading = new Promise<void>(resolve => { reached = resolve })
    const { preference, setJid, replaceConnection, sent } = setup(async iq => {
      if (iq.getChild('pubsub', OWNER)) return configuration(iq)
      reached()
      await held
      return items(iq, item('on'))
    })
    let current = true
    const pending = preference.read(room, () => current)
    await reading
    if (boundary === 'account') setJid('bob@localhost/second')
    else if (boundary === 'connection') replaceConnection()
    else current = false
    release()
    expect(await pending).toEqual({ status: 'unavailable' })
    expect(sent).toHaveLength(2)
  })

  it('does not send without a signed-in account or for a room resource', async () => {
    const { preference, sent, setJid } = setup(() => { throw new Error('Unexpected IQ') })
    expect(await preference.write(room + '/Alice', true, () => true)).toEqual({ status: 'unavailable' })
    setJid(null)
    expect(await preference.read(room, () => true)).toEqual({ status: 'unavailable' })
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'unavailable' })
    expect(sent).toEqual([])
  })
})
