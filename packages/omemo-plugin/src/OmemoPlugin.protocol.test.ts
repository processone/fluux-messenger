// Protocol-level behaviour of the OMEMO adapter that a standards-compliant peer or a
// concurrent host depends on: SCE content namespaces, multi-device PEP discovery,
// blind-trust-before-verification on the SEND side, failure classification (only a real
// session break may trigger repair) and SCE affix scoping. Each case drives two or more
// real plugin instances over the shared in-memory PEP network, with the host's actual
// payload shape (a `<body>` that carries no xmlns of its own).
import { describe, it, expect, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { serializePayloadEnvelope, parsePayloadEnvelope } from '@fluux/sdk'
import type { ConversationHandle, EncryptedPayload } from '@fluux/sdk'
import { OmemoAccount, MemoryStore } from '@fluux/omemo'
import { OmemoPlugin } from './OmemoPlugin'
import { createMockPluginContext, type MockNetwork } from './testing/MockPluginContext'
import { PluginStorageOmemoStore } from './store'
import { fetchBundle, fetchDeviceList, publishDeviceList, publishBundle } from './pep'
import { buildEnvelope } from './sce'
import { parseXml } from './stanzaData'
import { setVerified } from './verifiedDevices'
import { bundlesNode, NS_LEGACY_BUNDLES_PREFIX } from './namespaces'
import { buildEncrypted } from './encryptedElement'
import { dataToElement, elementToData } from './stanzaData'

async function ready(jid: string, net?: MockNetwork) {
  const c = createMockPluginContext(jid, net)
  const p = new OmemoPlugin()
  await p.init(c.ctx)
  const id = await p.ensureIdentity()
  return { p, c, deviceId: Number(id.devices![0].deviceId) }
}

/** The host's real payload shape: a body with no xmlns, inheriting jabber:client from <payload>. */
const bodyPayload = (text: string): Uint8Array =>
  new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, text)]))

const textOf = (plaintext?: Uint8Array): string => new TextDecoder().decode(plaintext)

async function send(from: Awaited<ReturnType<typeof ready>>, peer: string, text: string) {
  const handle = await from.p.openConversation({ kind: 'direct', peer })
  return from.p.encrypt(handle, bodyPayload(text))
}

const claim = (p: OmemoPlugin, e: EncryptedPayload): EncryptedPayload => p.tryClaimInbound(e.stanzaElement)!

describe('SCE content namespace', () => {
  it('keeps a body that inherited jabber:client in jabber:client inside the envelope', () => {
    const [body] = parsePayloadEnvelope(serializePayloadEnvelope([xml('body', {}, 'hi')]))!
    const env = buildEnvelope([body], {}, (n) => new Uint8Array(n).fill(1))
    const reparsed = parseXml(env.toString())
    expect(reparsed.getChild('content')!.getChild('body')!.getNS()).toBe('jabber:client')
  })

  it('delivers the host body to the peer in jabber:client end to end', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const enc = await send(alice, 'bob@x', 'hello')
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const res = await bob.p.decrypt(handle, claim(bob.p, enc), {})
    const [body] = parsePayloadEnvelope(textOf(res.plaintext))!
    expect(body.name).toBe('body')
    expect(body.getNS()).toBe('jabber:client')
  })
})

describe('multi-device PEP discovery', () => {
  it('publishes each device bundle as an item of the shared bundles node and fetches the right one', async () => {
    const alice = await ready('alice@x')
    const bob1 = await ready('bob@x', alice.c.net)
    const bob2 = await ready('bob@x', alice.c.net)

    expect(await fetchDeviceList(alice.c.ctx.xmpp, 'bob@x')).toEqual([bob1.deviceId, bob2.deviceId])
    const items = alice.c.net.nodes.get(`bob@x ${bundlesNode()}`)!
    expect(items.map((i) => i.id).sort()).toEqual([String(bob1.deviceId), String(bob2.deviceId)].sort())
    expect((await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob1.deviceId))!.ik).not.toEqual(
      (await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob2.deviceId))!.ik,
    )

    // One message reaches both of the peer's devices.
    const enc = await send(alice, 'bob@x', 'to both')
    for (const bob of [bob1, bob2]) {
      const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
      const res = await bob.p.decrypt(handle, claim(bob.p, enc), {})
      expect(textOf(res.plaintext)).toContain('to both')
    }
  })

  it('exchanges messages in both directions', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const aHandle = await alice.p.openConversation({ kind: 'direct', peer: 'bob@x' })
    const bHandle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const m1 = await send(alice, 'bob@x', 'ping')
    expect(textOf((await bob.p.decrypt(bHandle, claim(bob.p, m1), {})).plaintext)).toContain('ping')
    const m2 = await send(bob, 'alice@x', 'pong')
    expect(textOf((await alice.p.decrypt(aHandle, claim(alice.p, m2), {})).plaintext)).toContain('pong')
  })

  it('still encrypts to the reachable device when another device bundle is malformed', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const ghost = 4242
    await publishDeviceList(bob.c.ctx.xmpp, [bob.deviceId, ghost])
    // A bundle item whose XML is structurally wrong (missing every child).
    const node = `bob@x ${bundlesNode()}`
    alice.c.net.nodes.set(node, [
      ...alice.c.net.nodes.get(node)!,
      { id: String(ghost), payload: { name: 'bundle', attrs: { xmlns: 'urn:xmpp:omemo:2' }, children: [] } },
    ])

    const enc = await send(alice, 'bob@x', 'still delivered')
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    expect(textOf((await bob.p.decrypt(handle, claim(bob.p, enc), {})).plaintext)).toContain('still delivered')
  })
})

describe('blind trust before verification on send', () => {
  it('stops encrypting to a newly advertised device once another device is verified', async () => {
    const alice = await ready('alice@x')
    const bob1 = await ready('bob@x', alice.c.net)
    // Alice verifies Bob's first device.
    const bundle1 = (await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob1.deviceId))!
    const store = new PluginStorageOmemoStore(alice.c.ctx.storage)
    await store.saveTrust('bob@x', bob1.deviceId, { state: 'trusted', identityKey: bundle1.ik })
    const { fingerprint } = await import('@fluux/omemo')
    const hex = [...fingerprint(bundle1.ik)].map((b) => b.toString(16).padStart(2, '0')).join('')
    await setVerified(alice.c.ctx.storage, 'bob@x', bob1.deviceId, hex)

    // Bob adds a second device afterwards.
    const bob2 = await ready('bob@x', alice.c.net)
    // A device waiting for a decision reads unknown and is not used, while the contact still reads untrusted.
    expect(await alice.p.getDeviceTrust('bob@x', String(bob2.deviceId))).toBe('unknown')
    expect(await alice.p.getPeerTrust('bob@x')).toBe('untrusted')

    const enc = await send(alice, 'bob@x', 'only the verified device')
    const keys = (enc.stanzaElement.children as Array<{ name: string; children: unknown[] }>)[0]
    const rids = JSON.stringify(keys)
    expect(rids).toContain(`"rid":"${bob1.deviceId}"`)
    expect(rids).not.toContain(`"rid":"${bob2.deviceId}"`)
  })

  it('still blind-trusts new devices while nothing is verified', async () => {
    const alice = await ready('alice@x')
    await ready('bob@x', alice.c.net)
    const bob2 = await ready('bob@x', alice.c.net)
    const enc = await send(alice, 'bob@x', 'both')
    expect(JSON.stringify(enc.stanzaElement)).toContain(`"rid":"${bob2.deviceId}"`)
  })
})

describe('failure classification', () => {
  // FLM-2007: only a complete OMEMO 2 envelope for other recipients establishes omission.
  it('distinguishes omitted content, malformed copies, empty transport, and a sending-device reflection', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const enc = await send(alice, 'bob@x', 'encrypted for the original installation')
    const added = await ready('bob@x', alice.c.net)
    const handle = await added.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const account = await OmemoAccount.create(new PluginStorageOmemoStore(alice.c.ctx.storage), (n) =>
      crypto.getRandomValues(new Uint8Array(n)))
    const transport = await account.encrypt([{ jid: 'bob@x', deviceIds: [bob.deviceId] }], new Uint8Array())
    const payload = (element: ReturnType<typeof dataToElement>) => claim(added.p, { ...enc, stanzaElement: elementToData(element) })

    const result = await added.p.decrypt(handle, claim(added.p, enc))
    expect(result.status).toBe('not-addressed')
    expect(result.plaintext).toBeUndefined()
    const anotherAccount = dataToElement(enc.stanzaElement)
    const otherKeys = anotherAccount.getChild('header')!.getChild('keys')!
    otherKeys.attrs.jid = 'carol@x'
    otherKeys.getChild('key')!.attrs.rid = String(added.deviceId)
    expect((await added.p.decrypt(handle, payload(anotherAccount))).status).toBe('not-addressed')

    const empty = await added.p.decrypt(handle, payload(buildEncrypted(transport)))
    expect(empty.status).toBe('control-message')
    expect(empty.plaintext).toBeUndefined()
    // XEP-0384 §5.5.2 wraps different quantities of key material for content and transport.
    const transportWithPayload = buildEncrypted(transport)
    transportWithPayload.append(dataToElement(enc.stanzaElement).getChild('payload')!)
    const contentWithoutPayload = dataToElement(enc.stanzaElement)
    contentWithoutPayload.children = contentWithoutPayload.children.filter(child =>
      typeof child === 'string' || child.name !== 'payload')
    for (const inconsistent of [transportWithPayload, contentWithoutPayload]) {
      await expect(added.p.decrypt(handle, payload(inconsistent)))
        .rejects.toMatchObject({ kind: 'permanent', code: 'malformed-data' })
    }

    const reflected = await alice.p.openConversation({ kind: 'direct', peer: 'bob@x' })
    await expect(alice.p.decrypt(reflected, claim(alice.p, enc), { isSelfOutgoing: true }))
      .rejects.toMatchObject({ kind: 'permanent', code: 'malformed-data', message: expect.stringContaining('same-device outgoing reflection') })

    const malformedCopies = {
      'duplicate header': (el: ReturnType<typeof dataToElement>) => el.append(xml('header', { sid: String(alice.deviceId) })),
      'foreign header namespace': (el: ReturnType<typeof dataToElement>) => { el.getChild('header')!.attrs.xmlns = 'urn:other' },
      'missing recipient groups': (el: ReturnType<typeof dataToElement>) => { el.getChild('header')!.children = [] },
      'resource in recipient JID': (el: ReturnType<typeof dataToElement>) => { el.getChild('header')!.getChild('keys')!.attrs.jid = 'bob@x/desktop' },
      'empty recipient group': (el: ReturnType<typeof dataToElement>) => { el.getChild('header')!.getChild('keys')!.children = [] },
      'invalid recipient ID': (el: ReturnType<typeof dataToElement>) => { el.getChild('header')!.getChild('keys')!.getChild('key')!.attrs.rid = '' },
      'invalid wrapped key': (el: ReturnType<typeof dataToElement>) => { el.getChild('header')!.getChild('keys')!.getChild('key')!.children = ['AA=='] },
      'empty payload': (el: ReturnType<typeof dataToElement>) => { el.getChild('payload')!.children = [] },
      'partial payload block': (el: ReturnType<typeof dataToElement>) => { el.getChild('payload')!.children = ['AA=='] },
    }
    for (const [description, corrupt] of Object.entries(malformedCopies)) {
      const element = dataToElement(enc.stanzaElement)
      corrupt(element)
      await expect(added.p.decrypt(handle, payload(element)), description)
        .rejects.toMatchObject({ kind: 'permanent', code: 'malformed-data' })
    }
  })

  it('reports a redelivered message as a silent control message, not a broken session', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const enc = await send(alice, 'bob@x', 'once')
    expect((await bob.p.decrypt(handle, claim(bob.p, enc), {})).status).toBe('ok')
    const again = await bob.p.decrypt(handle, claim(bob.p, enc), {})
    expect(again.status).toBe('control-message')
    expect(again.plaintext).toBeUndefined()
    // The session still works afterwards.
    const next = await send(alice, 'bob@x', 'twice')
    expect(textOf((await bob.p.decrypt(handle, claim(bob.p, next), {})).plaintext)).toContain('twice')
  })

  it('rejects a stanza with no readable <header> as malformed without touching the session', async () => {
    const bob = await ready('bob@x')
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    await expect(
      bob.p.decrypt(handle, { protocolId: 'omemo:2', stanzaElement: { name: 'encrypted', attrs: { xmlns: 'urn:xmpp:omemo:2' }, children: [] } }, {}),
    ).rejects.toMatchObject({ kind: 'permanent', code: 'malformed-data' })
  })

  it('reports the failed wire version after session loss so repair cannot switch versions (FLM-1201 part 5)', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const aliceHandle = await alice.p.openConversation({ kind: 'direct', peer: 'bob@x' })
    await bob.p.decrypt(handle, claim(bob.p, await send(alice, 'bob@x', 'establish')), {})
    // Bob answers, so Alice's next message is an ordinary ratchet message, not a key exchange.
    await alice.p.decrypt(aliceHandle, claim(alice.p, await send(bob, 'alice@x', 'reply')), {})
    const followUp = await send(alice, 'bob@x', 'after loss')
    for (const key of await bob.c.ctx.storage.list(`session/alice@x/${alice.deviceId}/`)) await bob.c.ctx.storage.delete(key)
    const res = await bob.p.decrypt(handle, claim(bob.p, followUp), {})
    expect(res).toMatchObject({ status: 'broken-session', senderDevice: { jid: 'alice@x', deviceId: String(alice.deviceId), version: 'omemo2' } })
  })

  it('treats a forged message as unreadable input, never as a reason to repair the session', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const aliceHandle = await alice.p.openConversation({ kind: 'direct', peer: 'bob@x' })
    await bob.p.decrypt(handle, claim(bob.p, await send(alice, 'bob@x', 'establish')), {})
    await alice.p.decrypt(aliceHandle, claim(alice.p, await send(bob, 'alice@x', 'reply')), {})
    const real = await send(alice, 'bob@x', 'genuine')
    // Flip the last character of the base64 key data: the MAC no longer verifies.
    const keyEl = JSON.parse(JSON.stringify(real.stanzaElement)) as typeof real.stanzaElement
    const walk = (n: unknown): void => {
      const el = n as { name?: string; children?: unknown[] }
      if (el.name === 'key' && typeof el.children?.[0] === 'string') {
        const t = el.children[0] as string
        el.children[0] = t.slice(0, 2) + (t[2] === 'A' ? 'B' : 'A') + t.slice(3)
      }
      el.children?.forEach(walk)
    }
    walk(keyEl)
    await expect(bob.p.decrypt(handle, claim(bob.p, { ...real, stanzaElement: keyEl }), {})).rejects.toMatchObject({
      kind: 'permanent',
      code: 'malformed-data',
    })
    // The session is intact: the genuine message still opens.
    expect(textOf((await bob.p.decrypt(handle, claim(bob.p, real), {})).plaintext)).toContain('genuine')
  })
})

describe('SCE affix scoping', () => {
  async function craft(
    sender: Awaited<ReturnType<typeof ready>>,
    recipient: { jid: string; deviceIds: number[] }[],
    affixes: { from: string; to: string },
    extra: Parameters<typeof buildEnvelope>[0] = [],
  ) {
    const acc = await OmemoAccount.create(new PluginStorageOmemoStore(sender.c.ctx.storage), (n) =>
      crypto.getRandomValues(new Uint8Array(n)),
    )
    for (const r of recipient) {
      for (const id of r.deviceIds) await acc.processBundle(r.jid, id, (await fetchBundle(sender.c.ctx.xmpp, r.jid, id))!)
    }
    const [body] = parsePayloadEnvelope(serializePayloadEnvelope([xml('body', {}, 'redirected')]))!
    const env = buildEnvelope([body, ...extra], { ...affixes, timeIso: new Date().toISOString() }, (n) =>
      crypto.getRandomValues(new Uint8Array(n)),
    )
    const msg = await acc.encrypt(recipient, new TextEncoder().encode(env.toString()))
    return { protocolId: 'omemo:2', stanzaElement: elementToData(buildEncrypted(msg)) } satisfies EncryptedPayload
  }

  it.each(['origin-id', 'stanza-id'])('scopes encrypted %s metadata in room text', async name => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const room = 'team@conference.x'
    const handle = await bob.p.openConversation({ kind: 'muc', room, participants: [] })
    const enc = await craft(alice, [{ jid: 'bob@x', deviceIds: [bob.deviceId] }],
      { from: 'alice@x', to: room }, [xml(name, { xmlns: 'urn:xmpp:sid:0', id: 'peer-id' })])
    const result = bob.p.decrypt(handle, enc, { roomSender: 'alice@x' })
    if (name === 'stanza-id') {
      await expect(result).rejects.toMatchObject({ code: 'malformed-data' })
      return
    }
    const content = parsePayloadEnvelope(new TextDecoder().decode((await result).plaintext))
    expect(content?.map(child => [child.name, child.text()])).toEqual([['body', 'redirected']])
  })

  it('rejects an authenticated message whose <to> names a different conversation', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    // Alice really sends to Bob but the envelope claims it was addressed to carol.
    const enc = await craft(alice, [{ jid: 'bob@x', deviceIds: [bob.deviceId] }], { from: 'alice@x', to: 'carol@x' })
    await expect(bob.p.decrypt(handle, enc, {})).rejects.toMatchObject({ code: 'malformed-data' })
  })

  it('rejects an authenticated message whose <from> is not the session partner', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const enc = await craft(alice, [{ jid: 'bob@x', deviceIds: [bob.deviceId] }], { from: 'mallory@x', to: 'bob@x' })
    await expect(bob.p.decrypt(handle, enc, {})).rejects.toMatchObject({ code: 'malformed-data' })
  })

  it('accepts matching affixes and matching resources-bearing JIDs', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const enc = await craft(alice, [{ jid: 'bob@x', deviceIds: [bob.deviceId] }], { from: 'alice@x/phone', to: 'bob@x' })
    expect((await bob.p.decrypt(handle, enc, {})).status).toBe('ok')
  })
})

describe('verified inbound security', () => {
  it('reports a verified device as verified, not tofu', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const aliceBundle = (await fetchBundle(bob.c.ctx.xmpp, 'alice@x', alice.deviceId))!
    const { fingerprint } = await import('@fluux/omemo')
    const hex = [...fingerprint(aliceBundle.ik)].map((b) => b.toString(16).padStart(2, '0')).join('')
    await setVerified(bob.c.ctx.storage, 'alice@x', alice.deviceId, hex)

    const enc = await send(alice, 'bob@x', 'from a verified device')
    const res = await bob.p.decrypt(handle, claim(bob.p, enc), {})
    expect(res.securityContext.trust).toBe('verified')
    expect(await bob.p.getDeviceTrust('alice@x', String(alice.deviceId))).toBe('verified')
  })
})

describe('inbound message from a device waiting for a decision', () => {
  it('reads untrusted for that message but leaves the device waiting, not refused', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    // Bob verified another device of Alice, so her new device must wait for a decision.
    const sibling = await ready('alice@x', alice.c.net)
    await bob.p.setIdentityTrust('alice@x', String(sibling.deviceId), 'verified')

    const res = await bob.p.decrypt(handle, claim(bob.p, await send(alice, 'bob@x', 'hello')), {})
    expect(res.securityContext.trust).toBe('untrusted')

    const device = (await bob.p.listPeerIdentities('alice@x')).find((i) => i.id === String(alice.deviceId))
    expect(device).toMatchObject({ trust: 'unknown', decisionSource: 'policy', usedForEncryption: false, notUsedReason: 'awaiting-decision' })

    // Only the user's choice changes it.
    await bob.p.setIdentityTrust('alice@x', String(alice.deviceId), 'tofu')
    const approved = (await bob.p.listPeerIdentities('alice@x')).find((i) => i.id === String(alice.deviceId))
    expect(approved).toMatchObject({ trust: 'tofu', usedForEncryption: true })
  })
})

describe('own-account initialisation', () => {
  it('creates one identity when several calls race on first use', async () => {
    const c = createMockPluginContext('alice@x')
    const p = new OmemoPlugin()
    await p.init(c.ctx)
    const ids = await Promise.all([p.ensureIdentity(), p.ensureIdentity(), p.getOwnFingerprint()])
    expect(new Set([ids[0].fingerprint, ids[1].fingerprint, ids[2]]).size).toBe(1)
    expect(await fetchDeviceList(c.ctx.xmpp, 'alice@x')).toHaveLength(1)
  })

  it('republishes the bundle without the prekey a peer consumed', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const before = (await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob.deviceId))!
    const enc = await send(alice, 'bob@x', 'uses a prekey')
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    await bob.p.decrypt(handle, claim(bob.p, enc), {})
    const after = (await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob.deviceId))!
    const gone = before.preKeys.filter((p) => !after.preKeys.some((q) => q.id === p.id))
    expect(gone).toHaveLength(1)
    expect(after.preKeys).toHaveLength(before.preKeys.length)
  })
})

describe('session repair', () => {
  it('rebuilds a session with a fresh key exchange the peer accepts, via a spec-shaped key transport', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const sibling = await ready('bob@x', alice.c.net)
    const aliceStore = new PluginStorageOmemoStore(alice.c.ctx.storage)
    const bHandle: ConversationHandle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const aHandle = await alice.p.openConversation({ kind: 'direct', peer: 'bob@x' })
    await bob.p.decrypt(bHandle, claim(bob.p, await send(alice, 'bob@x', 'one')), {})
    await alice.p.decrypt(aHandle, claim(alice.p, await send(bob, 'alice@x', 'two')), {})

    const siblingSessions = await aliceStore.listSessions('bob@x', sibling.deviceId)
    expect(siblingSessions).toHaveLength(1)
    const missing = await send(bob, 'alice@x', 'after the session is lost')
    for (const key of await alice.c.ctx.storage.list(`session/bob@x/${bob.deviceId}/`)) await alice.c.ctx.storage.delete(key)
    const broken = await alice.p.decrypt(aHandle, claim(alice.p, missing), {})
    expect(broken.status).toBe('broken-session')
    const storage = alice.c.ctx.storage
    const put = storage.put.bind(storage)
    storage.put = async (key, value) => {
      if (key.startsWith(`session/bob@x/${bob.deviceId}/`)) throw new Error('ratchet write failed')
      await put(key, value)
    }
    let attemptedTransport: unknown
    alice.c.ctx.xmpp.sendStanza = async (stanza) => {
      attemptedTransport = stanza
      throw new Error('connection lost before send')
    }
    await expect(alice.p.repairSession(aHandle, 'bob@x', broken.senderDevice, { userConfirmed: true })).rejects.toThrow('ratchet write failed')
    expect(attemptedTransport).toBeUndefined()
    storage.put = put
    await expect(alice.p.repairSession(aHandle, 'bob@x', broken.senderDevice, { userConfirmed: true })).rejects.toThrow('connection lost before send')
    expect(await aliceStore.listSessions('bob@x', bob.deviceId)).toHaveLength(1)
    await expect(alice.p.decrypt(aHandle, claim(alice.p, missing), {})).rejects.toMatchObject({ code: 'malformed-data' })
    expect(await aliceStore.listSessions('bob@x', sibling.deviceId)).toEqual(siblingSessions)
    const reply = await send(alice, 'bob@x', 'Resume the pending exchange with the next authorized send')
    expect(textOf((await bob.p.decrypt(bHandle, claim(bob.p, reply), {})).plaintext)).toContain('Resume the pending exchange')
    const siblingAfterSend = await aliceStore.listSessions('bob@x', sibling.deviceId)
    const sent: unknown[] = []
    alice.c.ctx.xmpp.sendStanza = async (stanza) => { sent.push(stanza) }
    await alice.p.repairSession(aHandle, 'bob@x', broken.senderDevice, { userConfirmed: true })
    expect(sent).toEqual([attemptedTransport])
    const stanza = sent[0] as { children: Array<{ name: string; children: Array<{ name: string }> }> }
    const encrypted = stanza.children[0]
    expect(encrypted.children.map((c) => c.name)).toEqual(['header']) // key transport: no <payload>

    const repaired = await bob.p.decrypt(bHandle, claim(bob.p, { protocolId: 'omemo:2', stanzaElement: encrypted as never }), {})
    expect(await aliceStore.listSessions('bob@x', sibling.deviceId)).toEqual(siblingAfterSend)
    expect(repaired.status).toBe('control-message')

    // The replacement session carries content in both directions.
    expect(textOf((await bob.p.decrypt(bHandle, claim(bob.p, await send(alice, 'bob@x', 'three')), {})).plaintext)).toContain('three')
    expect(textOf((await alice.p.decrypt(aHandle, claim(alice.p, await send(bob, 'alice@x', 'four')), {})).plaintext)).toContain('four')
  })
})


describe('trust follows the key that authenticated the message', () => {
  it('retains the authenticated key’s decision for archive messages after the sender rotates', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const first = await send(alice, 'bob@x', 'one')
    const second = await send(alice, 'bob@x', 'two')
    expect((await bob.p.decrypt(handle, claim(bob.p, first), {})).securityContext.trust).toBe('tofu')
    const next = await OmemoAccount.create(new MemoryStore(), (n) => crypto.getRandomValues(new Uint8Array(n)))
    await publishBundle(alice.c.ctx.xmpp, alice.deviceId, await next.publishableBundleAsync())
    expect((await bob.p.listPeerIdentities('alice@x'))[0]).toMatchObject({ trust: 'unknown', notUsedReason: 'awaiting-decision' })
    const archived = await bob.p.decryptArchive(handle, claim(bob.p, second), {})
    expect(archived).toMatchObject({ status: 'ok', securityContext: { trust: 'tofu' } })
    expect((await bob.p.listPeerIdentities('alice@x'))[0]).toMatchObject({ trust: 'unknown', notUsedReason: 'awaiting-decision' })
  })
})

describe('sending only to the identity that backs the session', () => {
  it('drops a verified device whose replacement bundle carries another identity key', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const { fingerprint } = await import('@fluux/omemo')
    const hexOf = (u: Uint8Array) => [...fingerprint(u)].map((b) => b.toString(16).padStart(2, '0')).join('')
    const original = (await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob.deviceId))!
    // Alice has verified the device and holds its identity key, but has no session yet.
    const aliceStore = new PluginStorageOmemoStore(alice.c.ctx.storage)
    await aliceStore.saveTrust('bob@x', bob.deviceId, { state: 'undecided', identityKey: original.ik })
    await setVerified(alice.c.ctx.storage, 'bob@x', bob.deviceId, hexOf(original.ik))
    // The device's bundle is then replaced by one under a different identity.
    const imposter = await OmemoAccount.create(new MemoryStore(), (n) => crypto.getRandomValues(new Uint8Array(n)))
    await publishBundle(bob.c.ctx.xmpp, bob.deviceId, await imposter.publishableBundleAsync())

    await expect(send(alice, 'bob@x', 'secret')).rejects.toThrow(/no usable OMEMO devices/)
    expect(await aliceStore.listSessions('bob@x', bob.deviceId)).toEqual([])
    expect((await alice.p.listPeerIdentities('bob@x'))[0]).toMatchObject({ trust: 'unknown', notUsedReason: 'awaiting-decision' })
  })
})

describe('send authorization at key wrapping', () => {
  it('refuses a device whose stored session is under a different key than the one authorized', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const { fingerprint } = await import('@fluux/omemo')
    const hexOf = (u: Uint8Array) => [...fingerprint(u)].map((b) => b.toString(16).padStart(2, '0')).join('')
    const original = (await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob.deviceId))!
    // A session for Bob's device exists, but it was built from another identity's bundle
    // (a replacement whose trust write never landed): the record still names the verified key.
    const imposter = await OmemoAccount.create(new MemoryStore(), (n) => crypto.getRandomValues(new Uint8Array(n)))
    const aliceStore = new PluginStorageOmemoStore(alice.c.ctx.storage)
    const acc = await OmemoAccount.create(aliceStore, (n) => crypto.getRandomValues(new Uint8Array(n)))
    await acc.processBundle('bob@x', bob.deviceId, await imposter.publishableBundleAsync())
    await aliceStore.saveTrust('bob@x', bob.deviceId, { state: 'undecided', identityKey: original.ik })
    await setVerified(alice.c.ctx.storage, 'bob@x', bob.deviceId, hexOf(original.ik))

    await bob.c.ctx.xmpp.deletePEP(bundlesNode())
    await expect(send(alice, 'bob@x', 'secret')).rejects.toThrow(/no usable OMEMO devices/)
  })
})

describe('bundle publication', () => {
  it('keeps the bundle dirty when a republish fails and retries it on the next decrypt', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const realPublish = bob.c.ctx.xmpp.publishPEP.bind(bob.c.ctx.xmpp)
    let failNext = true
    bob.c.ctx.xmpp.publishPEP = async (...args) => {
      if (failNext) {
        failNext = false
        throw new Error('server unavailable')
      }
      return realPublish(...args)
    }
    const before = (await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob.deviceId))!
    const first = await send(alice, 'bob@x', 'one')
    await bob.p.decrypt(handle, claim(bob.p, first), {}) // consumes a prekey; the republish fails
    expect((await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob.deviceId))!.preKeys).toEqual(before.preKeys)
    await bob.p.decrypt(handle, claim(bob.p, await send(alice, 'bob@x', 'two')), {})
    const after = (await fetchBundle(alice.c.ctx.xmpp, 'bob@x', bob.deviceId))!
    expect(before.preKeys.filter((p) => !after.preKeys.some((q) => q.id === p.id))).toHaveLength(1)
  })

  it('does not publish an unsaved replacement or promote it after publication is paused (FLM-2002)', async () => {
    const alice = await ready('alice@x')
    const bob = createMockPluginContext('bob@x', alice.c.net)
    const start = Date.UTC(2026, 9, 1, 12)
    let now = start
    const plugin = new OmemoPlugin({ rotationGuard: () => undefined, now: () => now })
    await plugin.init(bob.ctx)
    const identity = await plugin.ensureIdentity()
    const device = Number(identity.devices?.[0]?.deviceId)
    const readBundle = () => fetchBundle(alice.c.ctx.xmpp, 'bob@x', device)
    const store = new PluginStorageOmemoStore(bob.ctx.storage)
    const put = bob.ctx.storage.put.bind(bob.ctx.storage)
    const publish = bob.ctx.xmpp.publishPEP.bind(bob.ctx.xmpp)
    const original = await readBundle()
    let counted = 0
    try {
      bob.ctx.xmpp.publishPEP = async (...args) => { counted++; return publish(...args) }
      bob.ctx.storage.put = async (key, value) => {
        if (key === 'omemo2/signed-prekeys') throw new Error('signed prekey record could not be committed')
        return put(key, value)
      }
      now += 28 * 24 * 60 * 60 * 1000
      await plugin.resumeSignedPreKeyMaintenance()
      expect(counted).toBe(0)
      expect(await readBundle()).toEqual(original)

      bob.ctx.storage.put = put
      bob.ctx.xmpp.publishPEP = async (...args) => {
        const state = await store.signedPreKeyRotation.load()
        expect(state?.pending?.id).toBeGreaterThan(original!.spkId)
        await publish(...args)
        plugin.pauseSignedPreKeyMaintenance()
      }
      await plugin.resumeSignedPreKeyMaintenance()
      const visible = await readBundle()
      const pending = await store.signedPreKeyRotation.load()
      expect(visible?.spkId).toBeGreaterThan(original!.spkId)
      expect(pending?.pending?.id).toBe(visible?.spkId)
      expect(pending?.active.id).toBe(original?.spkId)
      expect(pending?.confirmedAt).toBe(start)
      expect(pending?.previous).toBeUndefined()
    } finally {
      await plugin.shutdown()
      await alice.p.shutdown()
    }
  })

  it.each(['pending recovery', 'registration'])('retires a key confirmed by %s even if legacy registration fails (FLM-2002)', async (confirmationPath) => {
    const host = createMockPluginContext('camille@example.org')
    const plugin = new OmemoPlugin({ rotationGuard: () => undefined, now: () => Date.now() })
    const readState = () => new PluginStorageOmemoStore(host.ctx.storage).signedPreKeyRotation.load()
    const start = Date.UTC(2026, 9, 1, 12)
    const period = 28 * 24 * 60 * 60 * 1000
    vi.useFakeTimers()
    vi.setSystemTime(start)
    try {
      await plugin.init(host.ctx)
      await plugin.ensureIdentity()
      const initial = await readState()
      expect(initial?.confirmedAt).toBe(start)
      const writes: string[] = []
      const publish = host.ctx.xmpp.publishPEP.bind(host.ctx.xmpp)
      let rejectModern = true
      host.ctx.xmpp.publishPEP = async (node, ...args) => {
        writes.push(node)
        if (node === bundlesNode() && rejectModern) throw new Error('PEP bundle rejected')
        if (node.startsWith(NS_LEGACY_BUNDLES_PREFIX)) throw new Error('Legacy bundle rejected')
        await publish(node, ...args)
      }
      vi.setSystemTime(start + period)
      await plugin.resumeSignedPreKeyMaintenance()
      plugin.pauseSignedPreKeyMaintenance()
      const pending = await readState()
      expect(pending?.pending?.id).toBeGreaterThan(initial!.active.id)
      rejectModern = false
      let failedRegistration: Promise<unknown> | undefined
      const finishRegistration = () => {
        failedRegistration = plugin.ensureIdentity().catch((error: unknown) => error)
      }
      if (confirmationPath === 'registration') finishRegistration()
      else await plugin.resumeSignedPreKeyMaintenance(finishRegistration)
      expect(await failedRegistration).toEqual(new Error('Legacy bundle rejected'))
      const confirmed = await readState()
      expect(confirmed?.active.id).toBe(pending?.pending?.id)
      expect(confirmed?.previous).toMatchObject({ key: { id: initial?.active.id }, expiresAt: start + 2 * period })
      expect(writes.filter((node) => node === bundlesNode())).toHaveLength(2)
      // A host resumes after failed registration, even when no pending ID remains.
      if (confirmationPath === 'registration') await plugin.resumeSignedPreKeyMaintenance(finishRegistration)
      await vi.advanceTimersByTimeAsync(period - 1)
      expect((await readState())?.previous?.key.id).toBe(initial?.active.id)
      await vi.advanceTimersByTimeAsync(1)
      expect((await readState())?.previous).toBeUndefined()
      expect((await readState())?.pending).toBeUndefined()
      expect(writes.filter((node) => node === bundlesNode())).toHaveLength(2)
    } finally {
      await plugin.shutdown()
      vi.useRealTimers()
    }
  })

  it.each(['rejection', 'acknowledgement'])('continues registration once after a live refill, then handles legacy %s (FLM-2002)', async (legacy) => {
    const alice = await ready('alice@example.org')
    const host = createMockPluginContext('camille@example.org', alice.c.net)
    const plugin = new OmemoPlugin({ rotationGuard: () => undefined, now: () => Date.now() })
    const readState = () => new PluginStorageOmemoStore(host.ctx.storage).signedPreKeyRotation.load()
    const start = Date.UTC(2026, 9, 1, 12)
    const period = 28 * 24 * 60 * 60 * 1000
    let enteredLegacy = () => {}
    const legacyWrite = new Promise<void>((resolve) => { enteredLegacy = resolve })
    let releaseLegacy = () => {}
    const heldLegacy = new Promise<void>((resolve) => { releaseLegacy = resolve })
    vi.useFakeTimers()
    vi.setSystemTime(start)
    try {
      await plugin.init(host.ctx)
      const identity = await plugin.ensureIdentity()
      const device = Number(identity.devices?.[0]?.deviceId)
      const readBundle = () => fetchBundle(alice.c.ctx.xmpp, 'camille@example.org', device)
      const original = await readBundle()
      const publish = host.ctx.xmpp.publishPEP.bind(host.ctx.xmpp)
      let fault: 'lose-ack' | 'reject' | null = 'lose-ack'
      const writes: string[] = []
      host.ctx.xmpp.publishPEP = async (node, ...args) => {
        writes.push(node)
        if (node.startsWith(NS_LEGACY_BUNDLES_PREFIX)) {
          if (legacy === 'rejection') throw new Error('Legacy bundle rejected')
          enteredLegacy()
          await heldLegacy
        }
        if (node === bundlesNode() && fault === 'reject') throw new Error('PEP bundle rejected')
        await publish(node, ...args)
        if (node === bundlesNode() && fault === 'lose-ack') throw new Error('PEP acknowledgement lost')
      }
      vi.setSystemTime(start + period)
      await plugin.resumeSignedPreKeyMaintenance()
      const candidate = await readBundle()
      expect(candidate?.spkId).toBeGreaterThan(original!.spkId)
      expect((await readState())?.pending?.id).toBe(candidate?.spkId)
      expect((await readState())?.confirmedAt).toBe(start)
      fault = 'reject'
      const continuations: Promise<unknown>[] = []
      await plugin.resumeSignedPreKeyMaintenance(() => {
        continuations.push(plugin.ensureIdentity().then(async () => {
          await plugin.resumeSignedPreKeyMaintenance()
          return 'ready'
        }).catch((error: unknown) => error))
      })
      expect(continuations).toHaveLength(0)
      expect((await readState())?.pending?.id).toBe(candidate?.spkId)

      fault = null
      const message = 'The reading group meets at the library.'
      const incoming = await send(alice, 'camille@example.org', message)
      const handle = await plugin.openConversation({ kind: 'direct', peer: 'alice@example.org' })
      const delivered = await plugin.decrypt(handle, claim(plugin, incoming), {})
      expect(parsePayloadEnvelope(textOf(delivered.plaintext))?.[0].text()).toBe(message)
      expect(continuations).toHaveLength(1)
      expect(await readState()).toMatchObject({ active: { id: candidate?.spkId }, confirmedAt: start + period,
        previous: { key: { id: original?.spkId }, expiresAt: start + 2 * period } })
      expect((await readState())?.pending).toBeUndefined()
      expect((await readBundle())?.preKeys.filter((key) => !candidate?.preKeys.some(({ id }) => id === key.id))).toHaveLength(1)
      if (legacy === 'rejection') {
        expect(await continuations[0]).toEqual(new Error('Legacy bundle rejected'))
        await vi.advanceTimersByTimeAsync(60_000)
        expect(writes.filter((node) => node === bundlesNode())).toHaveLength(3)
      } else {
        await legacyWrite
        expect(writes.filter((node) => node.startsWith(NS_LEGACY_BUNDLES_PREFIX))).toHaveLength(1)
        // Queue the recovery timer behind registration before allowing registration to finish.
        await vi.advanceTimersByTimeAsync(2_000)
        releaseLegacy()
        expect(await continuations[0]).toBe('ready')
        await vi.advanceTimersByTimeAsync(period - 2_001)
        expect((await readBundle())?.spkId).toBe(candidate?.spkId)
        await vi.advanceTimersByTimeAsync(1)
        expect((await readBundle())?.spkId).toBeGreaterThan(candidate!.spkId)
        expect((await readState())?.previous?.key.id).toBe(candidate?.spkId)
        expect(writes.filter((node) => node === bundlesNode())).toHaveLength(4)
      }
      expect(continuations).toHaveLength(1)
    } finally {
      releaseLegacy()
      await plugin.shutdown()
      await alice.p.shutdown()
      vi.useRealTimers()
    }
  })

  it('never runs two bundle publications at once', async () => {
    const alice = await ready('alice@x')
    const bob = await ready('bob@x', alice.c.net)
    const handle = await bob.p.openConversation({ kind: 'direct', peer: 'alice@x' })
    const realPublish = bob.c.ctx.xmpp.publishPEP.bind(bob.c.ctx.xmpp)
    let active = 0
    let peak = 0
    bob.c.ctx.xmpp.publishPEP = async (node, item, options) => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 15))
      try {
        return await realPublish(node, item, options)
      } finally {
        active--
      }
    }
    const msgs = await Promise.all(['a', 'b', 'c'].map((t) => send(alice, 'bob@x', t)))
    await Promise.all([...msgs.map((m) => bob.p.decrypt(handle, claim(bob.p, m), {})), bob.p.ensureIdentity()])
    expect(peak).toBe(1)
  })
})

describe('bundle downloads', () => {
  it('downloads the shared bundles node once per jid for a send to many devices', async () => {
    const alice = await ready('alice@x')
    await ready('bob@x', alice.c.net)
    await ready('bob@x', alice.c.net)
    await ready('bob@x', alice.c.net)
    let bundleQueries = 0
    const realQuery = alice.c.ctx.xmpp.queryPEP.bind(alice.c.ctx.xmpp)
    alice.c.ctx.xmpp.queryPEP = async (peer, node, max) => {
      if (node === bundlesNode()) bundleQueries++
      return realQuery(peer, node, max)
    }
    await send(alice, 'bob@x', 'to three devices')
    expect(bundleQueries).toBeLessThanOrEqual(2) // the peer's node and our own node, once each
  })
})
