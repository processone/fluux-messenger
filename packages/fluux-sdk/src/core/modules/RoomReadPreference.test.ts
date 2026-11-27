import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { client, xml, type Element } from '@xmpp/client'
import { createPresenceReader } from '../presenceReader'
import type { ModuleDependencies } from './BaseModule'
import { RoomReadPreference, ROOM_READ_PREFERENCE_NS } from './RoomReadPreference'
import fixture from './fixtures/roomReadMarkers.json'
import replayFixture from './fixtures/roomReadReplay.json'

// Intent: the approved shared-room-switch plan requires independent private
// items, confirmed saves, no On replay, and rejection of stale session results.
const PUBSUB = 'http://jabber.org/protocol/pubsub'
const OWNER = `${PUBSUB}#owner`
const DATA = 'jabber:x:data'
const NODE = 'urn:fluux:room-preferences:0:4df6fef4791e67be3d4ad3d02c24ef8556a642abf3af5897371049099d619ebc'
const OTHER_NODE = 'urn:fluux:room-preferences:0:8265bbef7b46a210dadda940b749115871def8e3a929e4f809c3725d915f7aef'
const room = fixture.room
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.unstubAllGlobals() })
const id = JSON.stringify([room, 'read-position'])
const field = (name: string, value: string) => xml('field', { var: name, ...(name === 'FORM_TYPE' ? { type: 'hidden' } : {}) }, xml('value', {}, value))
const item = (value: string, itemRoom = room) => xml('item', { id: JSON.stringify([itemRoom, 'read-position']) },
  xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room: itemRoom, key: 'read-position', value }))
const result = (iq: Element, child: Element) => xml('iq', { type: 'result', id: iq.attrs.id }, child)
function configuration(iq: Element, options: Record<string, string> = {}, node = NODE) {
  return result(iq, xml('pubsub', { xmlns: OWNER }, xml('configure', { node },
    xml('x', { xmlns: DATA, type: 'form' }, ...Object.entries({
      FORM_TYPE: `${PUBSUB}#node_config`, 'pubsub#persist_items': '1',
      'pubsub#access_model': 'whitelist', 'pubsub#publish_model': 'publishers', 'pubsub#max_items': '1',
      'pubsub#send_last_published_item': 'never', 'pubsub#deliver_payloads': 'true', ...options,
    }).map(([key, value]) => field(key, value))))))
}
const creation = (node = NODE) => xml('pubsub', { xmlns: PUBSUB }, xml('create', { node }),
  xml('configure', {}, xml('x', { xmlns: DATA, type: 'submit' },
    ...Object.entries({
      FORM_TYPE: `${PUBSUB}#node_config`, 'pubsub#persist_items': 'true', 'pubsub#access_model': 'whitelist',
      'pubsub#publish_model': 'publishers', 'pubsub#max_items': '1',
      'pubsub#send_last_published_item': 'never', 'pubsub#deliver_payloads': 'true',
    }).map(([key, value]) => field(key, value)))))

function createFixture(options: Record<string, string> = {}) {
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

function ownerAffiliations(iq: Element, node = NODE) {
  return result(iq, xml('pubsub', { xmlns: OWNER }, xml('affiliations', { node },
    xml('affiliation', { jid: 'alice@localhost', affiliation: 'owner' }))))
}
function setup(respond: (iq: Element) => Promise<Element> | Element,
  affiliations: (iq: Element) => Promise<Element> | Element = ownerAffiliations) {
  let jid: string | null = 'alice@localhost/first'
  let connection: ReturnType<ModuleDependencies['getXmpp']> = null
  const sent: Element[] = []
  const deps: ModuleDependencies = {
    stores: null, presence: createPresenceReader(), sendStanza: async () => {},
    sendIQ: async iq => { sent.push(iq); return iq.getChild('pubsub', OWNER)?.getChild('affiliations') ? affiliations(iq) : respond(iq) },
    getCurrentJid: () => jid, getXmpp: () => connection, emit: () => {}, emitSDK: () => {},
  }
  return { preference: new RoomReadPreference(deps), sent,
    setJid: (value: string | null) => { jid = value },
    replaceConnection: () => { connection = client({ service: 'ws://127.0.0.1:5287/ws', domain: 'localhost', username: 'alice' }) },
  }
}
function items(iq: Element, ...entries: Element[]) {
  return itemsForNode(iq, NODE, ...entries)
}
function itemsForNode(iq: Element, node: string, ...entries: Element[]) {
  return result(iq, xml('pubsub', { xmlns: PUBSUB }, xml('items', { node }, ...entries)))
}

function isolatedStorageFixture(refuseOtherCreation = false) {
  const nodes = new Set<string>()
  const retained = new Map<string, Element>()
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
    if (command.is('affiliations', OWNER)) return ownerAffiliations(iq, node)
    if (command.is('publish', PUBSUB)) {
      retained.set(node, command.getChild('item', PUBSUB)!)
      return xml('iq', { type: 'result' })
    }
    if (command.is('items', PUBSUB)) {
      const entry = retained.get(node)
      return itemsForNode(iq, node, ...(entry && entry.attrs.id === command.getChild('item', PUBSUB)?.attrs.id ? [entry] : []))
    }
    throw Object.assign(new Error('Unsupported request'), { condition: 'feature-not-implemented' })
  }
  return { respond, nodes }
}

describe('RoomReadPreference', () => {
  it('owns the wire contract: one room/key item, private persistent per-room publication, no position data', async () => {
    const { preference, sent } = setup(iq => iq.attrs.type === 'set' ? xml('iq', { type: 'result' })
      : iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item('on')))
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'confirmed', enabled: true })
    const publish = sent.find(iq => iq.attrs.type === 'set')!.getChild('pubsub', PUBSUB)!
    const published = publish.getChild('publish')!
    expect(published.attrs.node).toBe(NODE)
    expect(published.getChildren('item').map(entry => entry.toString())).toEqual([
      xml('item', { id: JSON.stringify([room, 'read-position']) }, xml('setting', {
        xmlns: 'urn:fluux:room-preferences:0', room, key: 'read-position', value: 'on',
      })).toString(),
    ])
    const options = Object.fromEntries(publish.getChild('publish-options')!.getChild('x', DATA)!.getChildren('field')
      .map(entry => [entry.attrs.var, entry.getChildText('value')]))
    expect(options).toEqual({ FORM_TYPE: `${PUBSUB}#publish-options`, 'pubsub#persist_items': 'true',
      'pubsub#access_model': 'whitelist', 'pubsub#publish_model': 'publishers' })
    expect(sent[0].attrs.to).toBe('alice@localhost')
    const request = sent.at(-1)!
    expect(request.attrs.to).toBe('alice@localhost')
    expect(request.getChild('pubsub', PUBSUB)!.getChild('items')!.getChild('item')!.attrs.id).toBe(id)
  })

  it.each(['on', 'off'])('confirms the server value %s independently of any requested value', async value => {
    const { preference } = setup(iq => iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item(value)))
    expect(await preference.read(room, () => true)).toEqual({ status: 'confirmed', enabled: value === 'on' })
  })

  const incompatibleConfigurations: Record<string, string>[] = [
    { 'pubsub#access_model': 'open' }, { 'pubsub#persist_items': '0' },
    { 'pubsub#max_items': '0' }, { 'pubsub#max_items': 'unlimited' },
    { 'pubsub#max_items': '9007199254740992' }, { FORM_TYPE: 'unrelated' },
    { 'pubsub#publish_model': 'open' }, { 'pubsub#publish_model': 'subscribers' },
  ]
  it.each(incompatibleConfigurations)('fails closed on incompatible node configuration %j', async options => {
    const { preference, sent } = setup(iq => iq.getChild('pubsub', OWNER) ? configuration(iq, options) : items(iq, item('on')))
    expect(await preference.read(room, () => true)).toEqual({ status: 'unavailable' })
    expect(sent).toHaveLength(1)
  })

  it('accepts a per-room node reporting the server maximum', async () => {
    const { preference } = setup(iq => iq.getChild('pubsub', OWNER)
      ? configuration(iq, { 'pubsub#max_items': 'max' }) : items(iq, item('on')))
    expect(await preference.read(room, () => true)).toEqual({ status: 'confirmed', enabled: true })
  })

  it.each(['item-not-found', 'forbidden', 'timeout'])('does not create storage when a read returns %s', async condition => {
    const { preference, sent } = setup(() => { throw Object.assign(new Error(condition), { condition }) })
    expect(await preference.read(room, () => true)).toEqual({ status: condition === 'item-not-found' ? 'absent' : 'unavailable' })
    expect(sent.map(iq => iq.attrs.type)).toEqual(['get'])
  })

  it.each(['item-not-found', 'forbidden', 'timeout'])('classifies an exact-item read failure %s without publishing', async condition => {
    const { preference, sent } = setup(iq => {
      if (iq.getChild('pubsub', OWNER)) return configuration(iq)
      throw Object.assign(new Error(condition), { condition })
    })
    expect(await preference.read(room, () => true)).toEqual({ status: condition === 'item-not-found' ? 'absent' : 'unavailable' })
    expect(sent.map(iq => iq.attrs.type)).toEqual(['get', 'get', 'get'])
  })

  it.each([
    () => [], () => [item('true')], () => [item('on', 'another@conference.localhost')],
    () => [xml('item', { id }, xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room, key: 'notification', value: 'on' }))],
    () => [xml('item', { id: 'wrong-key' }, item('on').getChild('setting')!)],
    () => [xml('item', { id }, xml('setting', { xmlns: 'urn:fluux:room-preferences:1', room, key: 'read-position', value: 'on' }))],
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
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'confirmed', enabled: true })
    expect(sent.map(iq => iq.attrs.type)).toEqual(['get', 'get', 'set', 'get', 'get', 'get'])
  })

  it('does not report Off confirmed when the server still says On after a failed write', async () => {
    const { preference, sent } = setup(iq => {
      if (iq.attrs.type === 'set') throw Object.assign(new Error('Forbidden'), { condition: 'forbidden' })
      return iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item('on'))
    })
    expect(await preference.write(room, false, () => true)).toEqual({ status: 'confirmed', enabled: true })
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
    expect(sent).toHaveLength(3)
  })

  it.each(['read', 'write'] as const)('verifies owner-only affiliations before %s', async operation => {
    const { preference, sent } = setup(iq => iq.getChild('pubsub', OWNER) ? configuration(iq)
      : iq.attrs.type === 'set' ? xml('iq', { type: 'result' }) : items(iq, item('on')), iq => result(iq,
      xml('pubsub', { xmlns: OWNER }, xml('affiliations', { node: NODE },
        xml('affiliation', { jid: 'alice@localhost', affiliation: 'owner' }),
        xml('affiliation', { jid: 'bob@localhost', affiliation: 'member' })))))
    expect(await (operation === 'read' ? preference.read(room, () => true) : preference.write(room, true, () => true)))
      .toEqual({ status: 'unavailable' })
    expect(sent.map(iq => iq.attrs.type)).toEqual(['get', 'get'])
  })

  it.each(['missing', 'foreign-owner', 'wrong-node', 'unreadable'])('rejects unconfirmed ownership: %s', async failure => {
    const { preference, sent } = setup(iq => iq.getChild('pubsub', OWNER) ? configuration(iq)
      : iq.attrs.type === 'set' ? xml('iq', { type: 'result' }) : items(iq, item('on')), iq => {
      if (failure === 'unreadable') throw Object.assign(new Error('Denied'), { condition: 'forbidden' })
      return result(iq, xml('pubsub', { xmlns: OWNER }, xml('affiliations', {
        node: failure === 'wrong-node' ? 'urn:fluux:another-node:0' : NODE,
      }, ...(failure === 'missing' ? [] : [xml('affiliation', {
        jid: failure === 'foreign-owner' ? 'bob@localhost' : 'alice@localhost', affiliation: 'owner',
      })]))))
    })
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'unavailable' })
    expect(sent.every(iq => iq.attrs.type === 'get')).toBe(true)
  })

  it('canonicalizes equivalent room addresses to one item for On and Off', async () => {
    const stored = new Map<string, Element>()
    const { preference } = setup(iq => {
      const publish = iq.getChild('pubsub', PUBSUB)?.getChild('publish')
      if (publish) {
        const entry = publish.getChild('item')!
        stored.set(entry.attrs.id, entry)
        return xml('iq', { type: 'result' })
      }
      return iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, ...stored.values())
    })
    expect(await preference.write(room.toUpperCase(), true, () => true)).toEqual({ status: 'confirmed', enabled: true })
    expect(await preference.write(room.replace('localhost', 'LOCALHOST.'), false, () => true)).toEqual({ status: 'confirmed', enabled: false })
    expect(await preference.read(room, () => true)).toEqual({ status: 'confirmed', enabled: false })
    expect([...stored.keys()]).toEqual([JSON.stringify([room, 'read-position'])])
  })

  it('preserves different rooms when resources save concurrently at a one-item node limit', async () => {
    const server = isolatedStorageFixture()
    const first = setup(server.respond, server.respond)
    const second = setup(server.respond, server.respond)
    second.setJid('alice@localhost/second')
    expect(await first.preference.write(room, true, () => true)).toEqual({ status: 'confirmed', enabled: true })
    expect(await Promise.all([
      second.preference.write(replayFixture.room, true, () => true),
      first.preference.write(room, false, () => true),
    ])).toEqual([
      { status: 'confirmed', enabled: true },
      { status: 'confirmed', enabled: false },
    ])
    expect(await second.preference.read(room, () => true)).toEqual({ status: 'confirmed', enabled: false })
    expect(await first.preference.read(replayFixture.room, () => true)).toEqual({ status: 'confirmed', enabled: true })
    expect([...server.nodes].sort()).toEqual([NODE, OTHER_NODE].sort())
  })

  it('leaves earlier room choices readable and replaceable when another room cannot create its node', async () => {
    const server = isolatedStorageFixture(true)
    const first = setup(server.respond, server.respond)
    const second = setup(server.respond, server.respond)
    second.setJid('alice@localhost/second')
    expect(await first.preference.write(room, true, () => true)).toEqual({ status: 'confirmed', enabled: true })
    expect(await second.preference.write(replayFixture.room, true, () => true)).toEqual({ status: 'unavailable' })
    expect(second.sent.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB))).toEqual([])
    expect(await first.preference.read(room, () => true)).toEqual({ status: 'confirmed', enabled: true })
    expect(await first.preference.write(room, false, () => true)).toEqual({ status: 'confirmed', enabled: false })
    expect([...server.nodes]).toEqual([NODE])
  })

  it('does not request storage when the room-node identity cannot be computed', async () => {
    const provider = globalThis.crypto
    vi.stubGlobal('crypto', undefined)
    try {
      const { preference, sent } = setup(iq => iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item('on')))
      expect(await preference.read(room, () => true)).toEqual({ status: 'unavailable' })
      expect(await preference.write(room, true, () => true)).toEqual({ status: 'unavailable' })
      expect(sent).toEqual([])
    } finally { vi.stubGlobal('crypto', provider) }
  })

  it.each(['account', 'caller guard', 'connection'])('does not start storage requests after its %s expires during room-node hashing', async boundary => {
    const { preference, sent, setJid, replaceConnection } = setup(iq => configuration(iq))
    let current = true
    const pending = preference.read(room, () => current)
    if (boundary === 'account') setJid('bob@localhost/second')
    else if (boundary === 'connection') replaceConnection()
    else current = false
    expect(await pending).toEqual({ status: 'unavailable' })
    expect(sent).toEqual([])
  })

  for (const operation of ['read', 'write', 'save readback'] as const)
    it.each(['account', 'caller guard', 'connection'])(`${operation} rechecks its %s after the hashing continuation returns`, async boundary => {
      const { preference, sent, setJid, replaceConnection } = setup(iq => iq.getChild('pubsub', OWNER)
        ? configuration(iq) : iq.attrs.type === 'set' ? xml('iq', { type: 'result' }) : items(iq, item('on')))
      let current = true
      let hashes = 0
      const digest = webcrypto.subtle.digest.bind(webcrypto.subtle)
      const expire = () => {
        if (boundary === 'account') setJid('bob@localhost/second')
        else if (boundary === 'connection') replaceConnection()
        else current = false
      }
      const spy = vi.spyOn(webcrypto.subtle, 'digest').mockImplementation((algorithm, bytes) => digest(algorithm, bytes).then(buffer => {
        // Expire after forRoom’s guard but before its caller resumes, using the real digest.
        if (++hashes === (operation === 'save readback' ? 2 : 1)) queueMicrotask(() => queueMicrotask(expire))
        return buffer
      }))
      try {
        const result = operation === 'read' ? await preference.read(room, () => current) : await preference.write(room, true, () => current)
        expect(result).toEqual({ status: 'unavailable' })
        expect(sent.map(iq => iq.attrs.type)).toEqual(operation === 'save readback' ? ['get', 'get', 'set'] : [])
      } finally { spy.mockRestore() }
    })

  const ambiguousReplies: { name: string; reply: (iq: Element) => Element }[] = [
    { name: 'wrong node', reply: iq => result(iq, xml('pubsub', { xmlns: PUBSUB }, xml('items', { node: 'another-node' }, item('on')))) },
    { name: 'valid On plus malformed item', reply: iq => items(iq, item('on'), xml('item', { id: 'broken' })) },
    { name: 'duplicate valid item', reply: iq => items(iq, item('on'), item('on')) },
    { name: 'two item lists', reply: iq => result(iq, xml('pubsub', { xmlns: PUBSUB },
      xml('items', { node: NODE }, item('on')), xml('items', { node: NODE }))) },
    { name: 'two pubsub results', reply: () => xml('iq', { type: 'result' },
      xml('pubsub', { xmlns: PUBSUB }, xml('items', { node: NODE }, item('on'))), xml('pubsub', { xmlns: PUBSUB })) },
    { name: 'nested metadata', reply: iq => items(iq, xml('item', { id }, xml('setting', {
      xmlns: ROOM_READ_PREFERENCE_NS, room, key: 'read-position', value: 'on',
    }, xml('displayed', { xmlns: 'urn:xmpp:chat-markers:0', id: fixture.marker.match(/<displayed[^>]* id="([^"]+)"/)![1] })))) },
  ]
  for (const operation of ['read', 'write'] as const) it.each(ambiguousReplies)(`rejects $name during ${operation}`, async ({ reply }) => {
    const { preference } = setup(iq => iq.getChild('pubsub', OWNER) ? configuration(iq)
      : iq.attrs.type === 'set' ? xml('iq', { type: 'result' }) : reply(iq))
    expect(await (operation === 'read' ? preference.read(room, () => true) : preference.write(room, true, () => true)))
      .toEqual({ status: 'unavailable' })
  })

  it('sets the single-item limit only on explicit room-node creation and checks access before its first preference', async () => {
    const { preference, sent } = setup(createFixture())
    expect(await preference.write(room, false, () => true)).toEqual({ status: 'confirmed', enabled: false })
    const request = sent.find(iq => iq.getChild('pubsub', PUBSUB)?.getChild('create'))!
    expect(request.getChild('pubsub', PUBSUB)!.toString()).toBe(creation().toString())
    const form = request.getChild('pubsub', PUBSUB)!.getChild('configure', PUBSUB)!.getChild('x', DATA)!
    expect(form.getChildren('field', DATA).find(entry => entry.attrs.var === 'FORM_TYPE')?.attrs.type).toBe('hidden')
    const types = sent.map(iq => iq.getChild('pubsub', PUBSUB)?.getChild('create') ? 'create'
      : iq.getChild('pubsub', PUBSUB)?.getChild('publish') ? 'publish'
        : iq.getChild('pubsub', OWNER)?.getChild('affiliations') ? 'affiliations' : 'read')
    expect(types).toEqual(['read', 'create', 'read', 'affiliations', 'publish', 'read', 'affiliations', 'read'])
    const publish = sent.find(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish'))!
    expect(publish.getChild('pubsub', PUBSUB)!.getChild('publish-options')!.getChild('x', DATA)!.getChildren('field')
      .find(entry => entry.attrs.var === 'pubsub#max_items')).toBeUndefined()
  })

  it('verifies access after creation before publishing any preference', async () => {
    const { preference, sent } = setup(createFixture({ 'pubsub#access_model': 'open' }))
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'unavailable' })
    expect(sent.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish'))).toEqual([])
  })

  for (const operation of ['read', 'write', 'first-save'] as const)
    it.each(['open', 'subscribers'])(`${operation} refuses outside publication policy %s`, async model => {
      const options = { 'pubsub#publish_model': model }
      const respond = operation === 'first-save' ? createFixture(options) : (iq: Element) => iq.getChild('pubsub', OWNER)
        ? configuration(iq, options) : iq.attrs.type === 'set' ? xml('iq', { type: 'result' }) : items(iq, item('on'))
      const { preference, sent } = setup(respond)
      expect(await (operation === 'read' ? preference.read(room, () => true) : preference.write(room, true, () => true)))
        .toEqual({ status: 'unavailable' })
      expect(sent.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB))).toEqual([])
    })

  it('rejects missing publication policy before accepting On', async () => {
    const { preference, sent } = setup(iq => {
      if (!iq.getChild('pubsub', OWNER)) return items(iq, item('on'))
      const reply = configuration(iq)
      const form = reply.getChild('pubsub', OWNER)!.getChild('configure', OWNER)!.getChild('x', DATA)!
      form.children = form.children.filter(child => typeof child === 'string' || child.attrs.var !== 'pubsub#publish_model')
      return reply
    })
    expect(await preference.read(room, () => true)).toEqual({ status: 'unavailable' })
    expect(sent).toHaveLength(1)
  })

  const deliveryConfigurations: Record<string, string>[] = [
    { 'pubsub#send_last_published_item': 'on_sub' },
    { 'pubsub#deliver_payloads': 'false' },
    { 'pubsub#send_last_published_item': 'on_sub_and_presence', 'pubsub#deliver_payloads': 'false' },
  ]
  it.each(deliveryConfigurations)('can save Off despite compatible delivery configuration %j', async options => {
    let enabled = true
    const { preference } = setup(iq => {
      if (iq.getChild('pubsub', OWNER)) return configuration(iq, options)
      const pubsub = iq.getChild('pubsub', PUBSUB)!
      const publish = pubsub.getChild('publish', PUBSUB)
      if (publish) {
        const preconditions = pubsub.getChild('publish-options', PUBSUB)!.getChild('x', DATA)!.getChildren('field', DATA)
        for (const entry of preconditions) {
          const configured = options[entry.attrs.var]
          if (configured !== undefined && entry.getChildText('value') !== configured)
            throw Object.assign(new Error('Conflicting precondition'), { condition: 'conflict' })
        }
        enabled = publish.getChild('item', PUBSUB)!.getChild('setting', ROOM_READ_PREFERENCE_NS)!.attrs.value === 'on'
        return xml('iq', { type: 'result' })
      }
      return items(iq, item(enabled ? 'on' : 'off'))
    })
    expect(await preference.write(room, false, () => true)).toEqual({ status: 'confirmed', enabled: false })
    expect(enabled).toBe(false)
  })

  const wrongNamespaceTargets = ['items', 'item', 'configure', 'field', 'value', 'affiliations', 'affiliation'] as const
  function wrongNamespace(reply: Element, name: typeof wrongNamespaceTargets[number]): Element {
    const pubsub = reply.getChild('pubsub')
    const form = pubsub?.getChild('configure')?.getChild('x', DATA)
    const target = name === 'item' ? pubsub?.getChild('items')?.getChild('item')
      : name === 'field' ? form?.getChildren('field').find(entry => entry.attrs.var === 'pubsub#access_model')
        : name === 'value' ? form?.getChildren('field').find(entry => entry.attrs.var === 'pubsub#access_model')?.getChild('value')
          : name === 'affiliation' ? pubsub?.getChild('affiliations')?.getChild('affiliation')
            : pubsub?.getChild(name)
    if (target) {
      if (name === 'items') for (const entry of target.getChildren('item')) entry.attrs.xmlns = PUBSUB
      if (name === 'field') for (const entry of target.getChildren('value')) entry.attrs.xmlns = DATA
      if (name === 'affiliations') for (const entry of target.getChildren('affiliation')) entry.attrs.xmlns = OWNER
      target.attrs.xmlns = 'urn:fluux:unexpected-protocol:0'
    }
    return reply
  }
  for (const operation of ['read', 'write', 'first-save'] as const)
    it.each(wrongNamespaceTargets)(`${operation} rejects wrong namespace on %s`, async name => {
      const respond = operation === 'first-save' ? createFixture() : (iq: Element) => iq.getChild('pubsub', OWNER)
        ? configuration(iq) : iq.attrs.type === 'set' ? xml('iq', { type: 'result' }) : items(iq, item('on'))
      const { preference } = setup(iq => wrongNamespace(respond(iq), name), iq => wrongNamespace(ownerAffiliations(iq), name))
      expect(await (operation === 'read' ? preference.read(room, () => true) : preference.write(room, true, () => true)))
        .toEqual({ status: 'unavailable' })
    })

  it('does not send without a signed-in account or for a room resource', async () => {
    const { preference, sent, setJid } = setup(() => { throw new Error('Unexpected IQ') })
    expect(await preference.write(room + '/Alice', true, () => true)).toEqual({ status: 'unavailable' })
    setJid(null)
    expect(await preference.read(room, () => true)).toEqual({ status: 'unavailable' })
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'unavailable' })
    expect(sent).toEqual([])
  })

  it.each(['forbidden', 'not-allowed', 'resource-constraint'])('does not confirm On from the earlier value after a definite %s refusal', async condition => {
    const { preference, sent } = setup(iq => {
      if (iq.attrs.type === 'set') throw Object.assign(new Error('Publication refused'), { condition })
      return iq.getChild('pubsub', OWNER) ? configuration(iq) : items(iq, item('on'))
    })
    expect(await preference.write(room, true, () => true)).toEqual({ status: 'unavailable' })
    expect(sent.filter(iq => iq.attrs.type === 'set')).toHaveLength(1)
  })

})
