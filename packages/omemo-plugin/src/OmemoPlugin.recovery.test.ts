// A session whose two ends no longer match cannot heal on its own: every later message fails. It has
// to be replaced, but anyone who can inject a stanza can fake such a failure, so replacing it must
// take repeated evidence, happen rarely, and never cost a message that would have opened.
import { describe, expect, it } from 'vitest'
import { xml } from '@xmpp/client'
import { parsePayloadEnvelope, serializePayloadEnvelope, type InboundDecryptContext, type XMLElementData } from '@fluux/sdk'
import { OmemoPlugin } from './OmemoPlugin'
import type { OmemoProtocol } from '@fluux/omemo'
import { createMockPluginContext, withoutOmemo2, type MockNetwork } from './testing/MockPluginContext'

const ALICE = 'alice@x'
const BOB = 'bob@x'
const DAY = 24 * 60 * 60 * 1000

async function ready(jid: string, version: OmemoProtocol, clock: { t: number }, net?: MockNetwork) {
  const c = createMockPluginContext(jid, net)
  if (version === 'legacy') withoutOmemo2(c.ctx)
  const p = new OmemoPlugin({ now: () => clock.t })
  await p.init(c.ctx)
  const deviceId = (await p.ensureIdentity()).devices![0].deviceId
  const sent: XMLElementData[] = []
  c.ctx.xmpp.sendStanza = async (stanza) => { sent.push(stanza) }
  return { jid, p, c, deviceId, sent }
}
type Peer = Awaited<ReturnType<typeof ready>>

async function write(from: Peer, to: Peer, text: string): Promise<XMLElementData> {
  const handle = await from.p.openConversation({ kind: 'direct', peer: to.jid })
  const body = new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, text)]))
  return (await from.p.encrypt(handle, body)).stanzaElement
}

/** The text a stanza carries, or its status, or the code it failed with. The test operator approves repairs unless presence is hidden. */
async function receive(at: Peer, from: Peer, stanzaElement: XMLElementData, context: InboundDecryptContext & { archive?: true } = {}) {
  const handle = await at.p.openConversation({ kind: 'direct', peer: from.jid })
  const payload = { protocolId: 'omemo:2', stanzaElement }
  try {
    const result = await (context.archive ? at.p.decryptArchive(handle, payload, context) : at.p.decrypt(handle, payload, context))
    if (result.status === 'broken-session' && !context.presenceHidden) {
      await at.p.repairSession(handle, from.jid, result.senderDevice, { userConfirmed: true }).catch(() => {})
    }
    return result.plaintext ? parsePayloadEnvelope(new TextDecoder().decode(result.plaintext))![0].text() : result.status
  } catch (err) {
    return (err as { code?: string }).code
  }
}

/** The key exchanges sent on their own, among the replies and heartbeats. */
const openings = (peer: Peer) => peer.sent.filter((stanza) => /"(kex|prekey)":"true"/.test(JSON.stringify(stanza)))
const encryptedIn = (stanza: XMLElementData) =>
  stanza.children.find((child): child is XMLElementData => typeof child !== 'string' && child.name === 'encrypted')!

async function connected(version: OmemoProtocol) {
  const clock = { t: 1_800_000_000_000 }
  const alice = await ready(ALICE, version, clock)
  const bob = await ready(BOB, version, clock, alice.c.net)
  expect(await receive(bob, alice, await write(alice, bob, 'one'))).toBe('one')
  expect(await receive(alice, bob, await write(bob, alice, 'two'))).toBe('two')
  return { alice, bob, clock }
}

/** An established session of which Alice went back to an earlier copy, as after restoring a backup. */
async function diverged(version: OmemoProtocol) {
  const { alice, bob, clock } = await connected(version)
  const { storage } = alice.c.ctx
  const saved = new Map(await Promise.all((await storage.list('session/')).map(async (key) => [key, (await storage.get(key))!] as const)))
  for (const text of ['three', 'four']) {
    await receive(bob, alice, await write(alice, bob, text))
    await receive(alice, bob, await write(bob, alice, text))
  }
  for (const [key, value] of saved) await storage.put(key, value)
  return { alice, bob, clock }
}

/** A copy with one byte changed in every element called `name`, as anyone on the path can make. */
function tamper(element: XMLElementData, name: 'key' | 'payload'): XMLElementData {
  const copy = structuredClone(element)
  const walk = (node: XMLElementData): void => {
    if (node.name === name) {
      const bytes = Buffer.from(node.children[0] as string, 'base64')
      bytes[name === 'key' ? bytes.length - 1 : 0] ^= 0xff
      node.children[0] = bytes.toString('base64')
    }
    for (const child of node.children) if (typeof child !== 'string') walk(child)
  }
  walk(copy)
  return copy
}

/** Three live messages from Bob that Alice cannot open. */
async function failThree(alice: Peer, bob: Peer, context = {}) {
  const results = []
  for (const text of ['x', 'y', 'z']) results.push(await receive(alice, bob, await write(bob, alice, text), context))
  return results
}

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('a session that no longer matches the other device (%s)', (version) => {
  it('is replaced after three messages fail, and both sides can write again', async () => {
    const { alice, bob } = await diverged(version)
    expect(await failThree(alice, bob)).toEqual(['malformed-data', 'malformed-data', 'broken-session'])
    expect(openings(alice)).toHaveLength(1)
    // It has no body, so a server keeps it for an offline device only when asked to.
    expect(openings(alice)[0].children).toContainEqual({ name: 'store', attrs: { xmlns: 'urn:xmpp:hints' }, children: [] })
    expect(await receive(bob, alice, encryptedIn(openings(alice)[0]))).toBe('control-message')
    expect(await receive(alice, bob, await write(bob, alice, 'readable'))).toBe('readable')
    expect(await receive(bob, alice, await write(alice, bob, 'both ways'))).toBe('both ways')
  })

  it('counts a message delivered again once', async () => {
    const { alice, bob } = await diverged(version)
    const lost = await write(bob, alice, 'lost')
    for (let i = 0; i < 4; i++) expect(await receive(alice, bob, lost)).toBe('malformed-data')
    expect(openings(alice)).toHaveLength(0)
  })

  it.each([['the archive', { archive: true }], ['delayed delivery', { historicalDelivery: true }], ['a retry', { fromRetry: true }]] as const)(
    'does not count messages from %s', async (_name, context) => {
      const { alice, bob } = await diverged(version)
      expect(await failThree(alice, bob, context)).toEqual(['malformed-data', 'malformed-data', 'malformed-data'])
      expect(openings(alice)).toHaveLength(0)
    })

  it('starts counting again when a message opens', async () => {
    const { alice, bob } = await connected(version)
    for (const text of ['x', 'y', 'z']) {
      const message = await write(bob, alice, text)
      expect(await receive(alice, bob, tamper(message, 'key'))).toBe('malformed-data')
      expect(await receive(alice, bob, tamper(tamper(message, 'key'), 'payload'))).toBe('malformed-data')
      expect(await receive(alice, bob, message)).toBe(text)
    }
    expect(openings(alice)).toHaveLength(0)
  })

  it('does not count a message its session opened but whose content was changed', async () => {
    const { alice, bob } = await connected(version)
    for (const text of ['x', 'y', 'z', 'w']) {
      expect(await receive(alice, bob, tamper(await write(bob, alice, text), 'payload'))).toBe('malformed-data')
    }
    expect(openings(alice)).toHaveLength(0)
  })

  it('loses no message when the failures were faked, and is replaced once a day at most', async () => {
    const { alice, bob, clock } = await connected(version)
    const fake = async () => {
      for (const text of ['x', 'y', 'z', 'w']) await receive(alice, bob, tamper(await write(bob, alice, text), 'key'))
    }
    const onItsWay = await write(bob, alice, 'sent before the reset')
    await fake()
    expect(openings(alice)).toHaveLength(1)
    expect(await receive(alice, bob, onItsWay)).toBe('sent before the reset')
    expect(await receive(alice, bob, await write(bob, alice, 'sent on the old session'))).toBe('sent on the old session')
    expect(await receive(bob, alice, encryptedIn(openings(alice)[0]))).toBe('control-message')
    expect(await receive(alice, bob, await write(bob, alice, 'sent on the new one'))).toBe('sent on the new one')
    await fake()
    clock.t += DAY - 1
    await fake()
    expect(openings(alice)).toHaveLength(1)
    clock.t += 1
    await fake()
    expect(openings(alice)).toHaveLength(2)
  })

  it('remembers failures and repairs across a restart', async () => {
    const { alice, bob, clock } = await diverged(version)
    const restart = async () => {
      await alice.p.shutdown()
      alice.p = new OmemoPlugin({ now: () => clock.t })
      await alice.p.init(alice.c.ctx)
    }
    const results = []
    for (const text of ['x', 'y', 'z', 'w', 'v', 'u']) {
      results.push(await receive(alice, bob, await write(bob, alice, text)))
      await restart()
    }
    expect(results.filter((result) => result === 'broken-session')).toHaveLength(1)
    expect(openings(alice)).toHaveLength(1)
  })

  it('is not replaced for a device the user refused', async () => {
    const { alice, bob } = await diverged(version)
    const [identity] = await alice.p.listPeerIdentities(BOB)
    await alice.p.setIdentityTrust(BOB, identity.id, 'untrusted')
    await failThree(alice, bob)
    expect(openings(alice)).toHaveLength(0)
    await expect(alice.p.resetSession(BOB, identity.id)).rejects.toMatchObject({ code: 'omemo-session-not-reset' })
    expect(openings(alice)).toHaveLength(0)
  })

  it('does not start a missing session on send while confirmation is pending', async () => {
    const { alice, bob } = await connected(version)
    const { storage } = bob.c.ctx
    for (const key of await storage.list('session/')) await storage.delete(key)
    bob.c.ctx.sessionRepairPending = device => device.jid === ALICE && device.version === version
    await expect(write(bob, alice, 'wait')).rejects.toMatchObject({ code: 'omemo-repair-pending' })
    expect(await storage.list('session/')).toHaveLength(0)
  })

  it('does not replace a failed session implicitly on the next send', async () => {
    const { alice, bob } = await diverged(version)
    expect((await failThree(alice, bob, { presenceHidden: true })).at(-1)).toBe('broken-session')
    expect(alice.sent).toHaveLength(0)
    const message = await write(alice, bob, 'hello again')
    expect(JSON.stringify(message)).not.toMatch(/"(kex|prekey)":"true"/)
    expect(openings(alice)).toHaveLength(0)
  })

  it('sends the same key exchange again when the first could not be handed over', async () => {
    const { alice, bob } = await diverged(version)
    const { xmpp } = alice.c.ctx
    const working = xmpp.sendStanza
    const attempted: XMLElementData[] = []
    xmpp.sendStanza = async (stanza) => { attempted.push(stanza); throw new Error('connection lost') }
    await failThree(alice, bob)
    xmpp.sendStanza = working
    expect(await receive(alice, bob, await write(bob, alice, 'w'))).toBe('broken-session')
    expect(attempted).toHaveLength(1)
    const keys = (stanza: XMLElementData) => JSON.stringify(encryptedIn(stanza)).match(/"children":\["[^"]{60,}"\]/g)
    expect(keys(openings(alice)[0])).toEqual(keys(attempted[0]))
    expect(await receive(bob, alice, encryptedIn(openings(alice)[0]))).toBe('control-message')
    expect(await receive(alice, bob, await write(bob, alice, 'readable'))).toBe('readable')
  })

  it('shows a message even when its record of failures cannot be saved', async () => {
    const { alice, bob } = await connected(version)
    const { storage } = alice.c.ctx
    const put = storage.put.bind(storage)
    await receive(alice, bob, tamper(await write(bob, alice, 'x'), 'key'))
    storage.put = async (key, value) => {
      if (key.startsWith('session-failures/')) throw new Error('disk full')
      await put(key, value)
    }
    expect(await receive(alice, bob, await write(bob, alice, 'still shown'))).toBe('still shown')
  })
})

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('resetting a session by hand (%s)', (version) => {
  it('works without waiting for failures and keeps the trust decision', async () => {
    const { alice, bob } = await diverged(version)
    const [identity] = await alice.p.listPeerIdentities(BOB)
    expect(identity.canResetSession).toBe(true)
    await alice.p.setIdentityTrust(BOB, identity.id, 'verified')
    await alice.p.resetSession(BOB, identity.id)
    expect(openings(alice)).toHaveLength(1)
    expect(await receive(bob, alice, encryptedIn(openings(alice)[0]))).toBe('control-message')
    expect(await receive(alice, bob, await write(bob, alice, 'readable'))).toBe('readable')
    expect((await alice.p.listPeerIdentities(BOB))[0]).toMatchObject({ trust: 'verified', fingerprint: identity.fingerprint })
  })

  it('reports a reset that could not be sent', async () => {
    const { alice } = await connected(version)
    const [identity] = await alice.p.listPeerIdentities(BOB)
    alice.c.ctx.xmpp.sendStanza = async () => { throw new Error('connection lost') }
    await expect(alice.p.resetSession(BOB, identity.id)).rejects.toThrow('connection lost')
  })

  it('is not offered before there is a session, nor for this device', async () => {
    const clock = { t: 1_800_000_000_000 }
    const alice = await ready(ALICE, version, clock)
    await ready(BOB, version, clock, alice.c.net)
    const [bobs] = await alice.p.listPeerIdentities(BOB)
    const [own] = await alice.p.listPeerIdentities(ALICE)
    for (const [peer, row] of [[BOB, bobs], [ALICE, own]] as const) {
      expect(row.canResetSession).toBeUndefined()
      await expect(alice.p.resetSession(peer, row.id)).rejects.toMatchObject({ code: 'omemo-session-not-reset' })
    }
    expect(alice.sent).toHaveLength(0)
  })
})

it('can replace an unanswered OMEMO 2 opening after local session loss', async () => {
  const { alice, bob } = await connected('omemo2')
  const { storage } = bob.c.ctx
  for (const key of await storage.list('session/')) await storage.delete(key)
  expect(await receive(bob, alice, await write(alice, bob, 'lost'))).toBe('broken-session')
  expect(openings(bob)).toHaveLength(1)
  // Alice continues to send on the previous session.
  await failThree(bob, alice)
  expect(openings(bob)).toHaveLength(2)
  await failThree(bob, alice)
  expect(openings(bob)).toHaveLength(2)
})
