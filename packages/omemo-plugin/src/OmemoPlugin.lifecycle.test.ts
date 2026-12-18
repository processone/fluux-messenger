// Intent: the approved OMEMO device trust lifecycle keeps decisions, departure times and late messages.
import { readFileSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { E2EEManager, InMemoryStorageBackend, parsePayloadEnvelope, serializePayloadEnvelope } from '@fluux/sdk'
import { xml } from '@xmpp/client'
import { OmemoPlugin } from './OmemoPlugin'
import { parseEncrypted } from './encryptedElement'
import { NS_BUNDLES, NS_DEVICES, NS_OMEMO } from './namespaces'
import { dataToElement, elementToData, parseXml } from './stanzaData'
import { createMockPluginContext, type MockNetwork } from './testing/MockPluginContext'

const fixture = (JSON.parse(readFileSync(new URL('./fixtures/own_devices.json', import.meta.url), 'utf8')) as {
  omemo2: { devices: string; bundles: Record<string, string>; fingerprints: Record<string, string> }
}).omemo2
const [laptop, phone, tablet] = Object.keys(fixture.bundles).map(Number)
const aliceJid = 'alice@example.org'
const bobJid = 'bob@example.org'
const observations: Record<string, unknown> = {}

afterAll(() => {
  if (process.env.OMEMO_LIFECYCLE_EVIDENCE) {
    writeFileSync(process.env.OMEMO_LIFECYCLE_EVIDENCE, JSON.stringify(observations, null, 2))
  }
})

function target(peer = bobJid) { return { kind: 'direct' as const, peer } }
const body = (message: string) => new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, message)]))

async function ready(owner: string, network?: MockNetwork) {
  const { ctx, net } = createMockPluginContext(owner, network)
  const storage = new InMemoryStorageBackend()
  const manager = new E2EEManager({ storage, xmpp: ctx.xmpp, account: ctx.account })
  const plugin = new OmemoPlugin()
  await manager.register(plugin)
  const restart = async () => {
    await manager.unregister(plugin.descriptor.id)
    const next = new OmemoPlugin()
    await manager.register(next)
    return next
  }
  return { ctx, net, manager, plugin, restart }
}

function referencePublisher(network: MockNetwork, owner = bobJid) {
  const { ctx } = createMockPluginContext(owner, network)
  const bundle = (id: number, refId = id) => ctx.xmpp.publishPEP(NS_BUNDLES, {
    id: String(id), payload: elementToData(parseXml(fixture.bundles[refId])),
  }, { maxItems: 'max' })
  const list = (ids: number[], aliases: Record<number, number> = {}) => {
    const ref = parseXml(fixture.devices)
    const entries = ids.map((id) => {
      const template = ref.getChildren('device', NS_OMEMO).find((d) => Number(d.attrs.id) === (aliases[id] ?? id))
      if (!template) throw new Error(`Missing reference device ${id}`)
      return xml(template.name, { ...template.attrs, id: String(id) }, ...template.children)
    })
    return ctx.xmpp.publishPEP(NS_DEVICES, {
      id: 'current', payload: elementToData(xml(ref.name, { ...ref.attrs }, ...entries)),
    })
  }
  return { bundle, list }
}

async function send(alice: Awaited<ReturnType<typeof ready>>, text: string) {
  const sent = await alice.manager.encryptOutbound(target(), body(text))
  if (!sent) throw new Error('SDK did not select OMEMO')
  return sent.payload.stanzaElement
}

function recipients(stanza: Awaited<ReturnType<typeof send>>) {
  return parseEncrypted(dataToElement(stanza)).keys.map(({ jid, rid }) => ({ jid, rid }))
}

describe('OMEMO trust lifecycle at the SDK and PEP boundaries', () => {
  it('keeps a departure and restores the same key; holds a replacement and repairs only after approval', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    const [first] = await alice.plugin.listPeerIdentities(bobJid)
    expect(first).toMatchObject({ fingerprint: fixture.fingerprints[laptop], trust: 'tofu', decisionSource: 'blind-trust' })
    await alice.plugin.setIdentityTrust(bobJid, first.id, 'verified')
    expect(recipients(await send(alice, 'Before the device leaves'))).toEqual([{ jid: bobJid, rid: laptop }])

    const bundleQuery = alice.ctx.xmpp.queryPEP
    alice.ctx.xmpp.queryPEP = (owner, node, count) => owner === bobJid && node === NS_BUNDLES
      ? Promise.resolve([]) : bundleQuery(owner, node, count)
    const [withoutBundle] = await alice.plugin.listPeerIdentities(bobJid)
    expect(withoutBundle).toMatchObject({ fingerprint: first.fingerprint, trust: 'verified', usedForEncryption: true })
    expect(withoutBundle.inactiveSince).toBeUndefined()
    alice.ctx.xmpp.queryPEP = bundleQuery
    const before = Date.now()
    await bob.list([])
    const [inactive] = await alice.plugin.listPeerIdentities(bobJid)
    expect(inactive).toMatchObject({ fingerprint: first.fingerprint, trust: 'verified', decisionSource: 'user', usedForEncryption: false })
    expect(inactive.inactiveSince).toBeGreaterThanOrEqual(before)
    await bob.list([laptop])
    const [returning] = await alice.plugin.listPeerIdentities(bobJid)
    expect(returning).toMatchObject({ fingerprint: first.fingerprint, trust: 'verified', usedForEncryption: true })
    expect(returning.inactiveSince).toBeUndefined()

    await bob.list([])
    await bob.bundle(laptop, phone)
    await bob.list([laptop])
    const [rotated] = await alice.plugin.listPeerIdentities(bobJid)
    expect(rotated).toMatchObject({ fingerprint: fixture.fingerprints[phone], trust: 'unknown', notUsedReason: 'awaiting-decision' })
    expect(await alice.plugin.getStoredDeviceTrust({ jid: bobJid, deviceId: first.id, fingerprint: first.fingerprint })).toBe('verified')
    await expect(send(alice, 'Waiting for the new key')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    await alice.plugin.setIdentityTrust(bobJid, rotated.id, 'tofu')
    expect(recipients(await send(alice, 'Approved replacement'))).toEqual([{ jid: bobJid, rid: laptop }])
    observations['device-returns'] = { first, withoutBundle, inactive, returning, rotated, approved: await alice.plugin.listPeerIdentities(bobJid) }
  })

  it('retains a refusal under a new ID and a hold after the last verified device leaves and reloads', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.bundle(phone)
    await bob.list([laptop, phone])
    await alice.plugin.setIdentityTrust(bobJid, String(laptop), 'verified')
    await alice.plugin.setIdentityTrust(bobJid, String(phone), 'untrusted')
    const newId = 683051126
    await bob.bundle(newId, phone)
    await bob.bundle(tablet)
    await bob.list([laptop, newId, tablet], { [newId]: phone })
    expect(await alice.plugin.listPeerIdentities(bobJid)).toContainEqual(expect.objectContaining({ deviceId: tablet, notUsedReason: 'awaiting-decision' }))
    await bob.list([newId, tablet], { [newId]: phone })
    const reloaded = await alice.restart()
    // Removing verification must not turn a stored hold into blind trust either.
    await reloaded.setIdentityTrust(bobJid, String(laptop), 'untrusted')
    const rows = await reloaded.listPeerIdentities(bobJid)
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: newId, fingerprint: fixture.fingerprints[phone], trust: 'untrusted', decisionSource: 'user', notUsedReason: 'distrusted' }),
      expect.objectContaining({ deviceId: tablet, fingerprint: fixture.fingerprints[tablet], trust: 'unknown', decisionSource: 'policy', notUsedReason: 'awaiting-decision' }),
    ]))
    await expect(send(alice, 'Neither device may receive')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    observations['refusal-and-hold'] = rows
  })

  it('fails closed on a PEP list error and on confirmed departure, without trusting a stale reply', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    await alice.plugin.setIdentityTrust(bobJid, String(laptop), 'verified')
    const query = alice.ctx.xmpp.queryPEP
    alice.ctx.xmpp.queryPEP = async (owner, node, count) => {
      if (owner === bobJid && node === NS_DEVICES) throw new Error('service-unavailable')
      return query(owner, node, count)
    }
    const readError = await send(alice, 'No fallback while the list fails').catch((err) => err)
    expect(readError).toMatchObject({ name: 'E2EEPluginError', code: 'omemo-device-list-unavailable' })
    await expect(alice.manager.assertPlaintextPermitted(target())).rejects.toThrow()
    const [unreadable] = await alice.plugin.listPeerIdentities(bobJid)
    expect(unreadable.inactiveSince).toBeUndefined()
    expect(unreadable.trust).toBe('verified')
    const callbacks = alice.net.subs.get(`${bobJid} ${NS_DEVICES}`) ?? []
    for (const deliver of callbacks) deliver({ id: 'current', payload: elementToData(xml('devices', { xmlns: NS_OMEMO })), delayed: true })
    const [afterDelayed] = await alice.plugin.listPeerIdentities(bobJid)
    expect(afterDelayed.inactiveSince).toBeUndefined()

    const stale = await query(bobJid, NS_DEVICES, 1)
    let started!: () => void
    const inFlight = new Promise<void>((resolve) => { started = resolve })
    let finish!: () => void
    const release = new Promise<void>((resolve) => { finish = resolve })
    alice.ctx.xmpp.queryPEP = async (owner, node, count) => {
      if (owner !== bobJid || node !== NS_DEVICES) return query(owner, node, count)
      started()
      await release
      return stale
    }
    const reading = alice.plugin.listPeerIdentities(bobJid)
    await inFlight
    await bob.list([])
    finish()
    const [afterStale] = await reading
    expect(afterStale.inactiveSince).toEqual(expect.any(Number))
    alice.ctx.xmpp.queryPEP = query
    const departureError = await send(alice, 'No fallback after departure').catch((err) => err)
    expect(departureError).toMatchObject({ name: 'E2EEPluginError', code: 'omemo-no-active-devices' })
    await expect(alice.manager.assertPlaintextPermitted(target())).rejects.toThrow()
    observations['fail-closed'] = { unreadable, afterDelayed, afterStale, readError: readError.code, departureError: departureError.code }
  })

  it('filters wrapped keys for the account’s own refused devices and resumes after acceptance', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    const own = referencePublisher(alice.net, aliceJid)
    await bob.bundle(laptop)
    await bob.list([laptop])
    const self = Number((await alice.plugin.ensureIdentity()).devices![0].deviceId)
    await own.bundle(phone)
    await own.list([self, phone], { [self]: tablet })
    const [thisDevice, sibling] = await alice.plugin.listPeerIdentities(aliceJid)
    expect(thisDevice).toMatchObject({ deviceId: self, isThisDevice: true, usedForEncryption: false, allowedDecisions: [] })
    await alice.plugin.setIdentityTrust(aliceJid, sibling.id, 'untrusted')
    const refused = recipients(await send(alice, 'Send without the refused sibling'))
    expect(refused).toEqual([{ jid: bobJid, rid: laptop }])
    await alice.plugin.setIdentityTrust(aliceJid, sibling.id, 'tofu')
    const accepted = recipients(await send(alice, 'Include the sibling again'))
    expect(accepted).toEqual([{ jid: bobJid, rid: laptop }, { jid: aliceJid, rid: phone }])
    observations['own-devices'] = { thisDevice, refused, accepted }
  })

  it('decrypts a late archive message with the old fingerprint decision after departure and reload', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.net)
    await alice.plugin.ensureIdentity()
    const sender = (await bob.plugin.ensureIdentity()).devices![0].deviceId
    const bobRef = referencePublisher(alice.net)
    await bobRef.bundle(laptop)
    await bobRef.list([Number(sender), laptop], { [Number(sender)]: phone })
    await alice.plugin.setIdentityTrust(bobJid, sender, 'verified')
    const sent = await bob.manager.encryptOutbound(target(aliceJid), body('First message, delivered live'))
    expect(await alice.manager.decryptInbound(sent!.payload.stanzaElement, target())).toMatchObject({ status: 'ok' })
    const late = await bob.manager.encryptOutbound(target(aliceJid), body('A late message from the archive'))
    await bobRef.list([laptop])
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 45 * 24 * 60 * 60 * 1_000)
    try {
      const reloaded = await alice.restart()
      const rows = await reloaded.listPeerIdentities(bobJid)
      expect(rows).toContainEqual(expect.objectContaining({ deviceId: Number(sender), inactiveSince: expect.any(Number), trust: 'verified' }))
      const archived = await alice.manager.decryptArchive(late!.payload.stanzaElement, target())
      expect(archived).toMatchObject({ status: 'ok', securityContext: { trust: 'verified' } })
      const [message] = parsePayloadEnvelope(new TextDecoder().decode(archived?.plaintext))!
      expect(message.text()).toBe('A late message from the archive')
      observations['late-archive'] = { daysLater: 45, rows, body: message.text(), trust: archived?.securityContext.trust }
    } finally {
      clock.mockRestore()
    }
  })

  it('compacts the oldest excess undecided inactive listing but keeps its ID and fingerprint evidence', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    const { ctx: owner } = createMockPluginContext(bobJid, alice.net)
    const incomplete = parseXml(fixture.bundles[laptop])
    incomplete.getChild('prekeys', NS_OMEMO)!.children.length = 0
    const ids = [laptop, 793096574, 1547654014, 1619460216, 132568772, 189196325]
    for (const id of ids) {
      await owner.xmpp.publishPEP(NS_BUNDLES, { id: String(id), payload: elementToData(incomplete) }, { maxItems: 'max' })
      await bob.list([id], { [id]: laptop })
      expect(await alice.plugin.listPeerIdentities(bobJid)).toContainEqual(expect.objectContaining({ deviceId: id, trust: 'unknown' }))
      await bob.list([])
    }
    const reloaded = await alice.restart()
    const before = await reloaded.listPeerIdentities(bobJid)
    expect(before.map((row) => row.deviceId)).toEqual(expect.arrayContaining(ids.slice(1)))
    expect(before).toHaveLength(5)
    await bob.list([laptop])
    // The compacted fingerprint is remembered even if the device returns without its bundle.
    await owner.xmpp.deletePEP(NS_BUNDLES)
    const after = await reloaded.listPeerIdentities(bobJid)
    expect(after[0]).toMatchObject({ id: String(laptop), fingerprint: fixture.fingerprints[laptop], usedForEncryption: false })
    observations.maintenance = { retainedListings: before, remembered: after[0] }
  })
})
