// Server prerequisites for XEP-0384 §5.8. Use a fresh loopback server without roster subscriptions.
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { parse } from 'ltx'
import { OmemoAccount, MemoryStore } from '@fluux/omemo'
import { OmemoPlugin } from '../OmemoPlugin'
import { buildEncrypted, parseEncrypted } from '../encryptedElement'
import { buildEnvelope, parseEnvelope } from '../sce'
import { buildLegacyEncrypted, buildLegacyBundle, parseLegacyEncrypted } from '../legacyWire'
import { bundleToXml, deviceListToXml } from '../pep'
import { XMPPClient, type RoomMessage } from '@fluux/sdk/core'
import { NS_OMEMO, NS_BUNDLES, NS_DEVICES, NS_LEGACY_BUNDLES_PREFIX, NS_LEGACY_DEVICELIST, NS_LEGACY_OMEMO } from '../namespaces'
import { loopbackWebSocket } from './messagingFixture'

const service = loopbackWebSocket(process.env.OMEMO_MUC_LIVE_WS)
const muc = 'http://jabber.org/protocol/muc'
const admin = muc + '#admin'
const disco = 'http://jabber.org/protocol/disco#info'
const pubsub = 'http://jabber.org/protocol/pubsub'
const mam = 'urn:xmpp:mam:2'

interface Peer {
  start(): Promise<unknown>
  stop(): Promise<unknown>
  send(stanza: Element): Promise<void>
  iqCaller: { request(iq: Element): Promise<Element> }
  on(event: 'stanza', fn: (s: Element) => void): void
  off(event: 'stanza', fn: (s: Element) => void): void
}

async function exchangeFrom(peer: Peer, sender: Peer, stanza: Element, matches: (s: Element) => boolean) {
  let answer: Element | undefined
  const receive = (s: Element) => { if (matches(s)) answer = s }
  peer.on('stanza', receive)
  try {
    await sender.send(stanza)
    await expect.poll(() => !!answer, { timeout: 5000 }).toBe(true)
    return answer!
  } finally {
    peer.off('stanza', receive)
  }
}

async function publishDevices(peer: Peer) {
  type Side = { devices: string; bundles: Record<string, string> }
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/own_devices.json', import.meta.url), 'utf8')) as Record<'omemo2' | 'legacy', Side>
  const items = [
    { node: NS_DEVICES, id: 'current', payload: fixture.omemo2.devices },
    { node: NS_LEGACY_DEVICELIST, id: 'current', payload: fixture.legacy.devices },
    ...Object.entries(fixture.omemo2.bundles).map(([id, payload]) => ({ node: NS_BUNDLES, id, payload })),
    ...Object.entries(fixture.legacy.bundles).map(([id, payload]) => ({ node: NS_LEGACY_BUNDLES_PREFIX + id, id: 'current', payload })),
  ]
  await publishItems(peer, items)
  return items
}

async function publishPeer(peer: Peer, legacy: boolean) {
  const account = await OmemoAccount.create(new MemoryStore(), n => crypto.getRandomValues(new Uint8Array(n)))
  const deviceId = account.publishableDeviceId()
  const bundle = await account.publishableBundleAsync(legacy ? 'legacy' : 'omemo2')
  const list = legacy ? xml('list', { xmlns: NS_LEGACY_OMEMO }, xml('device', { id: String(deviceId) })) : deviceListToXml([deviceId])
  await publishItems(peer, [
    { node: legacy ? NS_LEGACY_DEVICELIST : NS_DEVICES, id: 'current', payload: list.toString() },
    { node: legacy ? NS_LEGACY_BUNDLES_PREFIX + deviceId : NS_BUNDLES, id: legacy ? 'current' : String(deviceId),
      payload: (legacy ? buildLegacyBundle(bundle) : bundleToXml(bundle)).toString() },
  ])
  return account
}

async function publishItems(peer: Peer, items: Array<{ node: string; id: string; payload: string }>) {
  for (const { node, id, payload } of items) {
    const field = (name: string, value: string) => xml('field', { var: name }, xml('value', {}, value))
    const options = xml('publish-options', {}, xml('x', { xmlns: 'jabber:x:data', type: 'submit' },
      xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, pubsub + '#publish-options')),
      field('pubsub#access_model', 'open'), field('pubsub#persist_items', 'true'), field('pubsub#max_items', 'max')))
    await peer.iqCaller.request(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: pubsub },
      xml('publish', { node }, xml('item', { id }, parse(payload))), options)))
  }
}

it.skipIf(!service)('exposes all MUC affiliations, offline OMEMO devices and archived authors to a member', async () => {
  const { client } = await import('@xmpp/client') as unknown as { client(options: object): Peer }
  const room = 'private-' + crypto.randomUUID() + '@conference.localhost'
  const peers = new Set<Peer>()
  async function connect(username: string) {
    const peer = client({ service, domain: 'localhost', username, password: `pw-${username}-1`, resource: 'muc' })
    peers.add(peer)
    await peer.start()
    await peer.send(xml('presence'))
    return peer
  }
  async function join(peer: Peer, nick: string) {
    const to = room + '/' + nick
    const self = await exchangeFrom(peer, peer, xml('presence', { to }, xml('x', { xmlns: muc })),
      s => s.is('presence') && s.attrs.from === to)
    expect(self.attrs.type).not.toBe('error')
    return self
  }
  try {
    const offline = await connect('dave')
    const devices = await publishDevices(offline)
    await offline.stop()
    peers.delete(offline)
    const owner = await connect('alice')
    const alice = await publishPeer(owner, false)
    const modernId = alice.publishableDeviceId()
    await join(owner, 'a')
    await owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: muc + '#owner' },
      xml('x', { xmlns: 'jabber:x:data', type: 'submit' }))))
    for (const [jid, affiliation] of [['bob@localhost', 'admin'], ['carol@localhost', 'member'], ['dave@localhost', 'member']]) {
      await owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: admin },
        xml('item', { jid, affiliation }))))
    }
    const moderator = await connect('bob')
    const bob = await publishPeer(moderator, true)
    const legacyId = bob.publishableDeviceId()
    await join(moderator, 'b')
    const member = await connect('carol')
    let author: string | undefined
    const observe = (s: Element) => {
      if (s.is('presence') && s.attrs.from === room + '/a') {
        author = s.getChild('x', muc + '#user')?.getChild('item')?.attrs.jid?.split('/')[0]
      }
    }
    member.on('stanza', observe)
    const self = await join(member, 'c')
    member.off('stanza', observe)
    expect(author).toBe('alice@localhost')
    expect(self.getChild('x', muc + '#user')?.getChild('item')?.attrs.affiliation).toBe('member')
    for (const peer of [owner, moderator, member]) {
      const info = await peer.iqCaller.request(xml('iq', { type: 'get', to: room }, xml('query', { xmlns: disco })))
      const features = info.getChild('query', disco)?.getChildren('feature').map(f => f.attrs.var)
      expect(features).toEqual(expect.arrayContaining(['muc_hidden', 'muc_membersonly', 'muc_nonanonymous']))
      for (const [affiliation, expected] of Object.entries({
        member: ['carol@localhost', 'dave@localhost'], admin: ['bob@localhost'], owner: ['alice@localhost'],
      })) {
        const response = await peer.iqCaller.request(xml('iq', { type: 'get', to: room },
          xml('query', { xmlns: admin }, xml('item', { affiliation }))))
        expect(response.getChild('query', admin)?.getChildren('item').map(i => i.attrs.jid).sort(), affiliation).toEqual(expected)
      }
      for (const { node, id } of devices) {
        const result = await peer.iqCaller.request(xml('iq', { type: 'get', to: 'dave@localhost' },
          xml('pubsub', { xmlns: pubsub }, xml('items', { node }, xml('item', { id })))))
        expect(result.getChild('pubsub', pubsub)?.getChild('items')?.getChild('item')?.attrs.id, node).toBe(id)
      }
    }
    const body = crypto.randomUUID()
    const live = await exchangeFrom(member, owner, xml('message', { type: 'groupchat', to: room }, xml('body', {}, body)),
      s => s.attrs.from === room + '/a' && s.getChildText('body') === body)
    expect(live.attrs.type).toBe('groupchat')
    const archived: Element[] = []
    const collect = (s: Element) => {
      const msg = s.getChild('result', mam)?.getChild('forwarded', 'urn:xmpp:forward:0')?.getChild('message')
      if (msg?.getChildText('body') === body) archived.push(msg)
    }
    member.on('stanza', collect)
    try {
      await member.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: mam })))
    } finally { member.off('stanza', collect) }
    expect(archived).toHaveLength(1)
    expect(archived[0].getChild('x', muc + '#user')?.getChild('item')?.attrs.jid?.split('/')[0]).toBe('alice@localhost')

    await member.stop()
    peers.delete(member)
    const sdk = new XMPPClient({ requiresRoomOmemo: (account, jid) => account === 'carol@localhost' && jid === room })
    try {
      await sdk.connect({ jid: 'carol@localhost/sdk', password: 'pw-carol-1', server: service!, skipDiscovery: true })
      await sdk.rooms.joinRoom(room, 'sdk')
      await sdk.rooms.joinResult(room)
      await expect(sdk.messages.sendMessage(room, 'before registration'))
        .rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
      await expect(sdk.rooms.sendWhisper(room, 'a', 'private message'))
        .rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
      const plugin = new OmemoPlugin({ experimentalMixedRoomText: true })
      await sdk.e2ee!.register(plugin)
      await plugin.ensureIdentity()
      const snapshot = await sdk.rooms.resolveOmemoDevices(room)
      expect(snapshot).toMatchObject({
        status: 'ready', account: 'carol@localhost',
        devices: expect.arrayContaining([
          expect.objectContaining({ jid: 'alice@localhost', deviceId: modernId, version: 'omemo2' }),
          expect.objectContaining({ jid: 'bob@localhost', deviceId: legacyId, version: 'legacy' }),
          expect.objectContaining({ jid: 'dave@localhost', version: 'omemo2' }),
          expect.objectContaining({ jid: 'dave@localhost', version: 'legacy' }),
        ]),
      })
      if (snapshot.status !== 'ready') throw new Error(snapshot.reason)
      expect(snapshot.isCurrent()).toBe(true)
      await owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: admin },
        xml('item', { jid: 'dave@localhost', affiliation: 'none' }))))
      await expect.poll(snapshot.isCurrent, { timeout: 3000 }).toBe(false)
      const refreshed = await sdk.rooms.resolveOmemoDevices(room)
      expect(refreshed).toMatchObject({ status: 'ready', devices: [
        { jid: 'alice@localhost', deviceId: modernId }, { jid: 'bob@localhost', deviceId: legacyId },
      ] })
      const secret = 'privé 🔐 ' + crypto.randomUUID()
      const copies: Element[] = []
      const rows: RoomMessage[] = []
      const unsubscribe = sdk.subscribe('room:message', ({ message }) => { rows.push(message) })
      const receive = (s: Element) => {
        if (s.attrs.type === 'groupchat' && s.attrs.from === room + '/sdk') copies.push(s)
      }
      owner.on('stanza', receive)
      moderator.on('stanza', receive)
      try {
        const id = await sdk.messages.sendMessage(room, secret)
        await expect.poll(() => copies.length, { timeout: 5000 }).toBe(2)
        for (const copy of copies) {
          expect(copy.attrs.id).toBe(id)
          expect(copy.toString()).not.toContain(secret)
          expect(copy.getChildren('encrypted')).toHaveLength(2)
        }
        const modern = parseEncrypted(copies[0].getChild('encrypted', NS_OMEMO)!)
        expect(modern.keys).toMatchObject([{ jid: 'alice@localhost', rid: modernId }])
        const legacyElement = copies[1].getChild('encrypted', NS_LEGACY_OMEMO)!
        expect(legacyElement.getChild('header')!.getChildren('key')).toHaveLength(1)
        const legacy = parseLegacyEncrypted(legacyElement, 'bob@localhost', legacyId)
        const decode = new TextDecoder()
        const clear = await alice.decrypt('carol@localhost', modern.sid, modern, { ownJid: 'alice@localhost', protocol: 'omemo2' })
        const envelope = parseEnvelope(parse(decode.decode(clear)))
        expect(envelope).toMatchObject({ to: room, from: 'carol@localhost' })
        expect(envelope.content[0].text()).toBe(secret)
        expect(decode.decode(await bob.decrypt('carol@localhost', legacy.sid, legacy,
          { ownJid: 'bob@localhost', protocol: 'legacy' }))).toBe(secret)
        await expect.poll(() => rows.find(row => row.id === id)?.body).toBe(secret)
        expect(rows.filter(row => row.id === id)).toMatchObject([{ isOutgoing: true, contentAvailability: { state: 'ready' } }])
        const recipients = [{ jid: 'carol@localhost', deviceIds: [modern.sid] }]
        const reply = buildEnvelope([xml('body', { xmlns: 'jabber:client' }, 'modern reply')],
          { to: room, from: 'alice@localhost' }, n => crypto.getRandomValues(new Uint8Array(n)))
        await owner.send(xml('message', { type: 'groupchat', to: room, id: 'modern' },
          xml('body', {}, '[encrypted]'), xml('store', { xmlns: 'urn:xmpp:hints' }),
          buildEncrypted(await alice.encrypt(recipients, new TextEncoder().encode(reply.toString()), { protocol: 'omemo2' }))))
        await moderator.send(xml('message', { type: 'groupchat', to: room, id: 'legacy' },
          xml('body', {}, '[encrypted]'), xml('store', { xmlns: 'urn:xmpp:hints' }),
          buildLegacyEncrypted(await bob.encrypt(recipients, new TextEncoder().encode('legacy reply'), { protocol: 'legacy' }))))
        await expect.poll(() => rows.length).toBe(3)
        expect(rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ body: 'modern reply', isOutgoing: false }),
          expect.objectContaining({ body: 'legacy reply', isOutgoing: false }),
        ]))
        const page = await sdk.messages.queryRoomMAM({ roomJid: room })
        for (const row of rows) {
          expect(page.messages.filter(m => m.stanzaId === row.stanzaId)).toMatchObject([
            { body: row.body, isOutgoing: row.isOutgoing, contentAvailability: { state: 'ready' } },
          ])
        }
      } finally {
        unsubscribe()
        owner.off('stanza', receive)
        moderator.off('stanza', receive)
      }
      await sdk.rooms.leaveRoom(room)
      if (refreshed.status === 'ready') expect(refreshed.isCurrent()).toBe(false)
    } finally {
      await sdk.disconnect()
      sdk.destroy()
    }
  } finally {
    await Promise.all([...peers].map(peer => peer.stop()))
  }
}, 30_000)
