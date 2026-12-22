/** Empty messages sent on our own initiative: to whom, how often, and never at the reader's expense. */
import { describe, expect, it, vi } from 'vitest'
import { OmemoAccount, type OmemoProtocol } from '@fluux/omemo'
import { parsePayloadEnvelope, serializePayloadEnvelope, type XMLElementData } from '@fluux/sdk'
import { xml } from '@xmpp/client'
import { OmemoPlugin } from './OmemoPlugin'
import { NS_HINTS, NS_LEGACY_OMEMO, NS_OMEMO } from './namespaces'
import { publishDeviceList } from './pep'
import { dataToElement } from './stanzaData'
import { PluginStorageOmemoStore } from './store'
import { createMockPluginContext, type MockNetwork } from './testing/MockPluginContext'

// Sixty real encrypted messages take a while on a busy machine.
vi.setConfig({ testTimeout: 30_000 })

const alice = 'alice@example.org'
const bob = 'bob@example.org'
const text = (value: string) => new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, value)]))
const body = (value?: Uint8Array) => parsePayloadEnvelope(new TextDecoder().decode(value))?.[0]?.text()

async function ready(jid: string, version: OmemoProtocol, net?: MockNetwork, takeOver?: string) {
  const { ctx, net: network } = createMockPluginContext(jid, net)
  if (takeOver) {
    const store = new PluginStorageOmemoStore(ctx.storage)
    await OmemoAccount.create(store, (size) => crypto.getRandomValues(new Uint8Array(size)))
    await store.saveIdentity({ ...(await store.loadIdentity())!, deviceId: Number(takeOver) })
  }
  const outbox: XMLElementData[] = []
  ctx.xmpp.sendStanza = async (stanza) => { outbox.push(stanza) }
  const plugin = new OmemoPlugin()
  await plugin.init(ctx)
  const id = (await plugin.ensureIdentity()).devices![0].deviceId
  if (version === 'legacy') await publishDeviceList(ctx.xmpp, [])
  const chat = (peer: string) => plugin.openConversation({ kind: 'direct', peer })
  const send = async (peer: string, value: string) => (await plugin.encrypt(await chat(peer), text(value))).stanzaElement
  const read = async (peer: string, element: XMLElementData, context = {}) =>
    plugin.decrypt(await chat(peer), plugin.tryClaimInbound(element)!, context)
  return { ctx, network, plugin, outbox, id, chat, send, read }
}

const encryptedIn = (stanza: XMLElementData) =>
  stanza.children.find((child): child is XMLElementData => typeof child !== 'string' && child.name === 'encrypted')!
const isKex = (element: XMLElementData) => {
  const header = dataToElement(element).getChild('header')!
  const keys = [...header.getChildren('key'), ...header.getChildren('keys').flatMap((group) => group.getChildren('key'))]
  return keys.some(({ attrs }) => attrs.kex === 'true' || attrs.prekey === 'true')
}
/** Long enough for a reply to go out; used only where none may. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('empty replies (%s)', (version) => {
  it('confirms a key exchange once for a burst, so the sender stops repeating it', async () => {
    const sender = await ready(alice, version)
    const reader = await ready(bob, version, sender.network)
    const burst = [await sender.send(bob, 'one'), await sender.send(bob, 'two'), await sender.send(bob, 'three')]
    expect(burst.every(isKex)).toBe(true)
    expect(burst[0].attrs.xmlns).toBe(version === 'legacy' ? NS_LEGACY_OMEMO : NS_OMEMO)
    const results = await Promise.all(burst.map((element) => reader.read(alice, element)))
    expect(results.map(({ plaintext }) => body(plaintext))).toEqual(['one', 'two', 'three'])
    await vi.waitFor(() => expect(reader.outbox).toHaveLength(1))
    await settle()
    expect(reader.outbox).toHaveLength(1)

    const [stanza] = reader.outbox
    expect(stanza.attrs).toEqual({ to: alice, type: 'chat' })
    expect(stanza.children).toContainEqual({ name: 'store', attrs: { xmlns: NS_HINTS }, children: [] })
    expect(dataToElement(encryptedIn(stanza)).getChild('payload')).toBeUndefined()
    expect((await sender.read(bob, encryptedIn(stanza))).status).toBe('control-message')
    await settle()
    expect(sender.outbox).toEqual([])
    expect(isKex(await sender.send(bob, 'four'))).toBe(false)
  })

  it('sends one heartbeat to an own device that only we listen to', async () => {
    const phone = await ready(alice, version)
    const desktop = await ready(alice, version, phone.network)
    await ready(bob, version, phone.network)
    if (version === 'legacy') await publishDeviceList(phone.ctx.xmpp, [])
    const carbon = { isSelfOutgoing: true }
    for (let i = 0; i < 60; i++) {
      expect(body((await desktop.read(bob, await phone.send(bob, `message ${i}`), carbon)).plaintext)).toBe(`message ${i}`)
      if (i === 0) {
        await vi.waitFor(() => expect(desktop.outbox).toHaveLength(1))
        await phone.read(alice, encryptedIn(desktop.outbox[0]), carbon)
      }
    }
    await vi.waitFor(() => expect(desktop.outbox).toHaveLength(2))
    await settle()
    expect(desktop.outbox).toHaveLength(2)
    const heartbeat = desktop.outbox[1]
    expect(heartbeat.attrs.to).toBe(alice)
    expect((await phone.read(alice, encryptedIn(heartbeat), carbon)).status).toBe('control-message')
    // The server delivers a message to our own address back to this device as well.
    expect((await desktop.read(alice, encryptedIn(heartbeat), carbon)).status).toBe('control-message')
  })

  it('sends nothing to a refused device until it is trusted', async () => {
    const sender = await ready(alice, version)
    const reader = await ready(bob, version, sender.network)
    await reader.plugin.readPeerIdentities(alice)
    await reader.plugin.setIdentityTrust(alice, sender.id, 'untrusted')
    expect(body((await reader.read(alice, await sender.send(bob, 'one'))).plaintext)).toBe('one')
    await settle()
    expect(reader.outbox).toEqual([])
    await reader.plugin.setIdentityTrust(alice, sender.id, 'verified')
    await reader.read(alice, await sender.send(bob, 'two'))
    await vi.waitFor(() => expect(reader.outbox).toHaveLength(1))
  })

  it('does not answer the replacement device for a late message from the key it replaced', async () => {
    const old = await ready(alice, version)
    const reader = await ready(bob, version, old.network)
    const query = reader.ctx.xmpp.queryPEP
    reader.ctx.xmpp.queryPEP = async () => { throw new Error('offline') }
    const late = [await old.send(bob, 'one'), await old.send(bob, 'two')]
    await reader.read(alice, late[0])
    await settle()
    reader.ctx.xmpp.queryPEP = query

    const replacement = await ready(alice, version, old.network, old.id)
    expect(replacement.id).toBe(old.id)
    await reader.plugin.readPeerIdentities(alice)
    const fingerprint = (await replacement.plugin.getOwnFingerprint())!
    const listed = (await reader.plugin.listPeerIdentities(alice)).find((row) => row.fingerprint === fingerprint)!
    await reader.plugin.setIdentityTrust(alice, listed.id, 'verified')
    expect(body((await replacement.read(bob, await reader.send(alice, 'hello'))).plaintext)).toBe('hello')

    expect(body((await reader.read(alice, late[1])).plaintext)).toBe('two')
    await settle()
    expect(reader.outbox).toEqual([])
  })

  it('sends nothing to a sender who may not see our presence, until they may', async () => {
    const sender = await ready(alice, version)
    const reader = await ready(bob, version, sender.network)
    expect(body((await reader.read(alice, await sender.send(bob, 'one'), { presenceHidden: true })).plaintext)).toBe('one')
    await settle()
    expect(reader.outbox).toEqual([])
    await reader.read(alice, await sender.send(bob, 'two'))
    await vi.waitFor(() => expect(reader.outbox).toHaveLength(1))
  })

  it('sends nothing for an archive read or after shutdown', async () => {
    const sender = await ready(alice, version)
    const reader = await ready(bob, version, sender.network)
    const element = await sender.send(bob, 'one')
    await reader.plugin.decryptArchive(await reader.chat(alice), reader.plugin.tryClaimInbound(element)!)
    await settle()
    expect(reader.outbox).toEqual([])
    const query = reader.ctx.xmpp.queryPEP
    let online!: () => void
    const held = new Promise<void>((resolve) => { online = resolve })
    const queried = vi.fn(async (...args: Parameters<typeof query>) => { await held; return query(...args) })
    reader.ctx.xmpp.queryPEP = queried
    await reader.read(alice, element)
    await vi.waitFor(() => expect(queried).toHaveBeenCalled())
    await reader.plugin.shutdown()
    online()
    await settle()
    expect(reader.outbox).toEqual([])
  })

  it('still shows the message when the reply cannot be sent, and tries again later', async () => {
    const sender = await ready(alice, version)
    const reader = await ready(bob, version, sender.network)
    const query = reader.ctx.xmpp.queryPEP
    const element = await sender.send(bob, 'one')
    const queried = vi.fn().mockRejectedValue(new Error('offline'))
    reader.ctx.xmpp.queryPEP = queried
    expect(body((await reader.read(alice, element)).plaintext)).toBe('one')
    await vi.waitFor(() => expect(queried).toHaveBeenCalled())
    await settle()
    expect(reader.outbox).toEqual([])
    reader.ctx.xmpp.queryPEP = query
    await reader.read(alice, await sender.send(bob, 'two'))
    await vi.waitFor(() => expect(reader.outbox).toHaveLength(1))
  })
})
