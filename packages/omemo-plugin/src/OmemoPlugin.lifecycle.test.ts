// Intent: the approved OMEMO device trust lifecycle keeps decisions, departure times and late messages.
import { readFileSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { E2EEManager, InMemoryStorageBackend, createPluginStorage, parsePayloadEnvelope, serializePayloadEnvelope } from '@fluux/sdk'
import { xml } from '@xmpp/client'
import { MemoryStore, OmemoAccount } from '@fluux/omemo'
import { OmemoPlugin } from './OmemoPlugin'
import { DeviceTrustStore } from './deviceTrust'
import { PluginStorageOmemoStore } from './store'
import { bundleFromXml, fetchBundle, publishBundle } from './pep'
import { buildEncrypted, parseEncrypted } from './encryptedElement'
import { buildEnvelope } from './sce'
import { NS_BUNDLES, NS_DEVICES, NS_LEGACY_DEVICELIST, NS_OMEMO } from './namespaces'
import { dataToElement, elementToData, parseXml } from './stanzaData'
import { createMockPluginContext, type MockNetwork } from './testing/MockPluginContext'

const fixture = (JSON.parse(readFileSync(new URL('./fixtures/own_devices.json', import.meta.url), 'utf8')) as {
  omemo2: { devices: string; bundles: Record<string, string>; fingerprints: Record<string, string> }
}).omemo2
const [laptop, phone, tablet] = Object.keys(fixture.bundles).map(Number)
const rng = (size: number) => crypto.getRandomValues(new Uint8Array(size))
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
  return { ctx, net, manager, plugin, restart, storage, persisted: new PluginStorageOmemoStore(createPluginStorage(storage, 'e2ee/omemo:2')) }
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
  return { bundle, list, withdrawBundles: () => ctx.xmpp.deletePEP(NS_BUNDLES) }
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
  it('withdraws only this desktop device and republishes its retained identity after a restart', async () => {
    // FLM-1201 part 3: Turn off OMEMO edits only this device's PEP entries and does not erase its keys.
    const alice = await ready(aliceJid)
    const otherDevice = referencePublisher(alice.net, aliceJid)
    await otherDevice.bundle(phone)
    await otherDevice.list([phone])
    const first = await alice.plugin.ensureIdentity()
    const ownId = first.devices?.[0]?.deviceId
    if (!ownId) throw new Error('The active OMEMO identity did not publish a device ID')
    await alice.plugin.withdrawIdentity()
    const remaining = await alice.ctx.xmpp.queryPEP(aliceJid, NS_DEVICES, 1)
    expect(dataToElement(remaining[0].payload).getChildren('device', NS_OMEMO).map(({ attrs }) => attrs.id))
      .toEqual([String(phone)])
    const bundles = await alice.ctx.xmpp.queryPEP(aliceJid, NS_BUNDLES)
    expect(bundles.map(({ id }) => id)).toEqual([String(phone)])
    const reopened = await alice.restart()
    expect(await reopened.ensureIdentity()).toEqual(first)
    expect((await alice.ctx.xmpp.queryPEP(aliceJid, NS_BUNDLES)).map(({ id }) => id)).toEqual([String(phone), ownId])
  })

  it('keeps an unlisted legacy own-device refusal reversible through reload (FLM-1229)', async () => {
    const alice = await ready(aliceJid)
    await alice.plugin.ensureIdentity()
    const fp = fixture.fingerprints[String(phone)]
    const inactiveSince = Date.parse('2026-12-01T10:00:00Z')
    await alice.plugin.refuseOwnFingerprint(fp, { deviceId: phone, label: 'Old phone' })
    expect(await alice.plugin.listLegacyOwnIdentities()).toEqual([expect.not.objectContaining({ inactiveSince: expect.any(Number) })])
    vi.spyOn(Date, 'now').mockReturnValueOnce(inactiveSince)
    await alice.plugin.listLegacyOwnIdentities([])
    const reopened = await alice.restart()
    expect(await reopened.listLegacyOwnIdentities()).toEqual([expect.objectContaining({
      deviceId: phone, fingerprint: fp, trust: 'untrusted', inactiveSince, allowedDecisions: ['tofu'],
    })])
    await reopened.setOwnFingerprintDecision(fp, 'tofu', { deviceId: phone, label: 'Old phone', inactiveSince })
    expect(await reopened.listLegacyOwnIdentities()).toEqual([expect.objectContaining({
      deviceId: phone, fingerprint: fp, trust: 'tofu', inactiveSince, allowedDecisions: ['untrusted'],
    })])
  })

  it('blocks an OMEMO send if the verified recipient left after protocol selection (FLM-1201 part 3)', async () => {
    const alice = await ready(aliceJid)
    const publisher = referencePublisher(alice.net)
    await publisher.bundle(laptop)
    await publisher.bundle(phone)
    await publisher.list([laptop, phone])
    const devices = await alice.plugin.listPeerIdentities(bobJid)
    const verified = devices.find((row) => row.deviceId === laptop)!
    const accepted = devices.find((row) => row.deviceId === phone)!
    await alice.plugin.setIdentityTrust(bobJid, accepted.id, 'tofu')
    await alice.plugin.setIdentityTrust(bobJid, verified.id, 'verified')
    const chosen = await alice.plugin.openConversation(target())
    await publisher.list([phone])
    await expect(alice.plugin.encrypt(chosen, body('Protected notes'), { requireVerifiedRecipient: true }))
      .rejects.toMatchObject({ code: 'omemo-device-list-changed' })
    expect(recipients(await send(alice, 'Allowed without verified-method policy'))).toEqual([{ jid: bobJid, rid: phone }])
  })

  it('notifies the conversation only after a departure is committed (FLM-1201 part 3)', async () => {
    const alice = await ready(aliceJid)
    const publisher = referencePublisher(alice.net)
    await publisher.bundle(laptop)
    await publisher.list([laptop])
    await alice.plugin.listPeerIdentities(bobJid)
    const trust = new DeviceTrustStore(createPluginStorage(alice.storage, 'e2ee/omemo:2'))
    const notified = vi.fn()
    const stop = alice.manager.onConversationSecurityChanged((peer) => {
      if (peer === bobJid) notified(trust.read(bobJid))
    })
    try {
      await publisher.list([])
      await vi.waitFor(() => expect(notified).toHaveBeenCalledOnce())
      await expect(notified.mock.calls[0][0]).resolves.toMatchObject({ ids: [], devices: {
        [laptop]: { inactiveSince: expect.any(Number) },
      } })
    } finally { stop() }
  })

  it('refuses the shown own-device fingerprint without deciding about a replacement', async () => {
    // FLM-1229: Remove refuses the fingerprint on the dialog, even if the device changes keys before confirmation.
    const alice = await ready(aliceJid)
    await alice.plugin.ensureIdentity()
    const sibling = referencePublisher(alice.net, aliceJid)
    await sibling.bundle(laptop)
    await sibling.list([laptop])
    const shown = (await alice.plugin.listPeerIdentities(aliceJid)).find((row) => row.deviceId === laptop)
    if (!shown) throw new Error('The reference device was not listed')
    await sibling.bundle(laptop, phone)
    const replacement = (await alice.plugin.listPeerIdentities(aliceJid)).find((row) => row.deviceId === laptop)
    if (!replacement) throw new Error('The replacement was not listed')
    await alice.plugin.refuseOwnFingerprint(shown.fingerprint)
    expect(await alice.plugin.getStoredDeviceTrust({ jid: aliceJid, deviceId: shown.id, fingerprint: fixture.fingerprints[laptop] }))
      .toBe('untrusted')
    expect(await alice.plugin.getStoredDeviceTrust({ jid: aliceJid, deviceId: replacement.id, fingerprint: fixture.fingerprints[phone] }))
      .toBe('unknown')
  })
  it('requires approval for a returning sibling device after restart', async () => {
    const alice = await ready(aliceJid)
    const sibling = referencePublisher(alice.net, aliceJid)
    await sibling.bundle(laptop)
    await sibling.list([laptop])
    const ownId = Number((await alice.plugin.ensureIdentity()).devices?.[0]?.deviceId)
    await alice.plugin.listPeerIdentities(aliceJid)
    await sibling.list([ownId], { [ownId]: phone })
    await alice.plugin.listPeerIdentities(aliceJid)
    await sibling.list([ownId, laptop], { [ownId]: phone })
    await alice.plugin.listPeerIdentities(aliceJid)
    const reopened = await alice.restart()
    const rows = await reopened.listPeerIdentities(aliceJid)
    expect(rows.find(row => row.isThisDevice)?.allowedDecisions).toEqual([])
    expect(rows.find(row => row.deviceId === laptop)).toMatchObject({
      usedForEncryption: false, decisionReason: 'returning-device', allowedDecisions: expect.arrayContaining(['tofu']),
    })
    await reopened.setIdentityTrust(aliceJid, String(laptop), 'tofu')
    expect((await reopened.listPeerIdentities(aliceJid)).find(row => row.deviceId === laptop)?.usedForEncryption).toBe(true)
  })

  it('requires confirmation before sending to a withdrawn device seen only in IQ replies', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher({ nodes: alice.net.nodes, subs: new Map() })
    await bob.bundle(laptop)
    await bob.list([laptop])
    await send(alice, 'Before removal')
    await bob.list([])
    await alice.plugin.listPeerIdentities(bobJid)
    await bob.list([laptop])
    await expect(send(alice, 'Unconfirmed')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    const plugin = await alice.restart()
    const [row] = await plugin.listPeerIdentities(bobJid)
    expect(row).toMatchObject({ usedForEncryption: false, notUsedReason: 'awaiting-decision', decisionReason: 'returning-device' })
    await plugin.setIdentityTrust(bobJid, row.id, 'verified')
    expect(recipients(await send(alice, 'Confirmed'))).toEqual([{ jid: bobJid, rid: laptop }])
  })

  it('remembers a withdrawal received before reopening a known contact after restart', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.bundle(phone)
    await bob.list([laptop, phone])
    await send(alice, 'Before restart')

    const query = vi.spyOn(alice.ctx.xmpp, 'queryPEP')
    await alice.restart()
    expect(query).not.toHaveBeenCalled()
    await bob.list([laptop])
    await bob.list([laptop, phone])

    expect(recipients(await send(alice, 'After restart'))).toEqual([{ jid: bobJid, rid: laptop }])
    for (const node of [NS_DEVICES, NS_LEGACY_DEVICELIST]) {
      expect(alice.net.subs.get(bobJid + ' ' + node)).toHaveLength(1)
    }
  })

  it('records a withdrawal during transport recovery without querying while paused', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    await send(alice, 'Before disconnect')
    alice.plugin.pauseSignedPreKeyMaintenance()
    const query = vi.spyOn(alice.ctx.xmpp, 'queryPEP')
    await bob.list([])
    await bob.list([laptop])
    expect(query).not.toHaveBeenCalled()
    await alice.plugin.resumeSignedPreKeyMaintenance()
    await expect(send(alice, 'After reconnect')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
  })

  it('requires approval when republication overtakes the withdrawal notification read', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    await send(alice, 'Before removal')
    const [listed] = await alice.ctx.xmpp.queryPEP(bobJid, NS_DEVICES, 1)
    const [notify] = alice.net.subs.get(bobJid + ' ' + NS_DEVICES)!
    notify({ id: 'current', payload: elementToData(xml('devices', { xmlns: NS_OMEMO })) })
    notify(listed)
    await expect(send(alice, 'Unconfirmed')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    const [row] = await alice.plugin.listPeerIdentities(bobJid)
    expect(row).toMatchObject({ decisionReason: 'returning-device', usedForEncryption: false })
    expect(row.inactiveSince).toBeUndefined()
    await alice.plugin.setIdentityTrust(bobJid, row.id, 'verified')
    expect(recipients(await send(alice, 'Confirmed'))).toEqual([{ jid: bobJid, rid: laptop }])
  })

  it('requires explicit approval after removal even when the announcement and IQ agree', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    const [first] = await alice.plugin.listPeerIdentities(bobJid)
    expect(first).toMatchObject({ fingerprint: fixture.fingerprints[laptop], trust: 'tofu' })
    expect(first.decisionSource).toBeUndefined()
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
    expect(returning).toMatchObject({
      fingerprint: first.fingerprint, trust: 'unknown', usedForEncryption: false,
      notUsedReason: 'awaiting-decision', decisionReason: 'returning-device',
    })
    expect(returning.inactiveSince).toBeUndefined()
    await expect(send(alice, 'Waiting for approval')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    await alice.plugin.setIdentityTrust(bobJid, returning.id, 'verified')
    const sameKeyRecipients = recipients(await send(alice, 'Same key back on the list'))
    expect(sameKeyRecipients).toEqual([{ jid: bobJid, rid: laptop }])

    await bob.list([])
    await bob.bundle(laptop, phone)
    await bob.list([laptop])
    const [rotated] = await alice.plugin.listPeerIdentities(bobJid)
    expect(rotated).toMatchObject({ fingerprint: fixture.fingerprints[phone], decisionReason: 'changed-key', trust: 'unknown', notUsedReason: 'awaiting-decision' })
    expect(await alice.plugin.getStoredDeviceTrust({ jid: bobJid, deviceId: first.id, fingerprint: first.fingerprint })).toBe('verified')
    await expect(send(alice, 'Waiting for the new key')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    await alice.plugin.setIdentityTrust(bobJid, rotated.id, 'tofu')
    expect(recipients(await send(alice, 'Approved replacement'))).toEqual([{ jid: bobJid, rid: laptop }])
    observations['device-returns'] = { first, withoutBundle, inactive, returning, sameKeyRecipients, rotated, approved: await alice.plugin.listPeerIdentities(bobJid) }
  })

  it.each(['verified', 'tofu', 'untrusted'] as const)('holds or refuses a superseded %s key after confirmed departure', async decision => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.list([laptop])
    for (const key of [laptop, phone]) {
      await bob.bundle(laptop, key)
      const [row] = await alice.plugin.listPeerIdentities(bobJid)
      expect(row.fingerprint).toBe(fixture.fingerprints[key])
      await alice.plugin.setIdentityTrust(bobJid, row.id, key === laptop ? decision : 'verified')
      if (key !== laptop || decision !== 'untrusted') {
        expect(recipients(await send(alice, 'Approved session'))).toEqual([{ jid: bobJid, rid: laptop }])
      }
    }
    await bob.list([])
    const [departed] = await alice.plugin.listPeerIdentities(bobJid)
    expect(departed.inactiveSince).toBeDefined()
    await bob.bundle(laptop)
    await bob.list([laptop])
    const [returned] = await alice.plugin.listPeerIdentities(bobJid)
    expect(returned).toMatchObject({
      fingerprint: fixture.fingerprints[laptop], usedForEncryption: false,
      trust: decision === 'untrusted' ? 'untrusted' : 'unknown',
      notUsedReason: decision === 'untrusted' ? 'distrusted' : 'awaiting-decision',
    })
    expect(returned.inactiveSince).toBeUndefined()
    const reopened = await alice.restart()
    expect(await reopened.getPeerTrust(bobJid)).toBe('untrusted')
    await expect(send(alice, 'Still held')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    await reopened.setIdentityTrust(bobJid, returned.id, 'verified')
    expect(recipients(await send(alice, 'Approved again'))).toEqual([{ jid: bobJid, rid: laptop }])
  })

  it('blocks the retired outbound key after a live exchange even while bundles are unavailable', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    const localId = Number((await alice.plugin.ensureIdentity()).devices![0].deviceId)
    const [original] = await alice.plugin.listPeerIdentities(bobJid)
    await alice.plugin.setIdentityTrust(bobJid, original.id, 'verified')
    await send(alice, 'Establish a session with the original key')
    await bob.withdrawBundles()
    const store = new MemoryStore()
    await OmemoAccount.create(store, rng)
    await store.saveIdentity({ ...(await store.loadIdentity())!, deviceId: laptop })
    const replacement = await OmemoAccount.create(store, rng)
    await replacement.processBundle(aliceJid, localId, (await fetchBundle(alice.ctx.xmpp, aliceJid, localId))!)
    const text = xml('body', {}, 'Authenticated live rotation')
    const envelope = buildEnvelope([text], { from: bobJid, to: aliceJid, timeIso: new Date().toISOString() }, rng)
    const msg = await replacement.encrypt([{ jid: aliceJid, deviceIds: [localId] }], new TextEncoder().encode(envelope.toString()))
    const decrypted = await alice.manager.decryptInbound(elementToData(buildEncrypted(msg)), target())
    expect(decrypted).toMatchObject({ status: 'ok', securityContext: { trust: 'untrusted' } })
    const [held] = await alice.plugin.listPeerIdentities(bobJid)
    expect(held).toMatchObject({ deviceId: laptop, notUsedReason: 'awaiting-decision' })
    expect(held.inactiveSince).toBeUndefined()
    expect(held.fingerprint).not.toBe(original.fingerprint)
    const blocked = await send(alice, 'Do not wrap to the retired key').catch((err) => err)
    expect(blocked).toMatchObject({ code: 'omemo-no-trusted-devices' })
    await bob.bundle(laptop)
    await expect(send(alice, 'An old published bundle must not restore the retired key')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    expect(await alice.plugin.getStoredDeviceTrust({ jid: bobJid, deviceId: original.id, fingerprint: original.fingerprint })).toBe('verified')
    expect(await alice.persisted.listSessions(bobJid, laptop)).toHaveLength(2)
    observations['device-returns-live'] = { original, held, blocked: blocked.code }
  })

  it('holds a valid replacement with no one-time prekeys and ignores an invalid signed bundle', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    const { ctx } = createMockPluginContext(bobJid, alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    await send(alice, 'Use the laptop key first')
    const replacement = bundleFromXml(parseXml(fixture.bundles[phone]))
    const wrongSignature = bundleFromXml(parseXml(fixture.bundles[tablet])).spkSig
    await publishBundle(ctx.xmpp, laptop, { ...replacement, spkSig: wrongSignature })
    expect(await alice.plugin.listPeerIdentities(bobJid)).toContainEqual(expect.objectContaining({ deviceId: laptop, fingerprint: fixture.fingerprints[laptop], trust: 'tofu' }))
    expect(await alice.plugin.getStoredDeviceTrust({ jid: bobJid, deviceId: String(laptop), fingerprint: fixture.fingerprints[phone] })).toBe('unknown')
    await publishBundle(ctx.xmpp, laptop, { ...replacement, preKeys: [] })
    expect(await alice.plugin.listPeerIdentities(bobJid)).toContainEqual(expect.objectContaining({ deviceId: laptop, fingerprint: fixture.fingerprints[phone], decisionSource: 'policy', notUsedReason: 'awaiting-decision' }))
    await expect(send(alice, 'Do not wrap for the former laptop key')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    const [held] = await alice.plugin.listPeerIdentities(bobJid)
    await alice.plugin.setIdentityTrust(bobJid, held.id, 'tofu')
    await bob.bundle(laptop)
    expect(await alice.plugin.listPeerIdentities(bobJid)).toContainEqual(expect.objectContaining({
      deviceId: laptop, fingerprint: held.fingerprint, trust: 'tofu', usedForEncryption: false,
    }))
    await expect(send(alice, 'The available bundle is for the retired key')).rejects.toMatchObject({ code: 'omemo-no-reachable-devices' })
  })

  it('retains a refusal under a new ID and a hold after the last verified device leaves and reloads', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.bundle(phone)
    await bob.list([laptop, phone])
    const groups = await alice.manager.listPeerIdentities(bobJid)
    const [listedLaptop, listedPhone] = groups.find((group) => group.protocolId === 'omemo:2')!.identities
    expect(listedPhone.trust).toBe('tofu')
    await alice.manager.setIdentityTrust('omemo:2', bobJid, listedLaptop.id, 'verified')
    const provisionalRecipients = recipients(await send(alice, 'Verify one key without accepting the unused sibling'))
    expect(provisionalRecipients).toEqual([{ jid: bobJid, rid: laptop }])
    await alice.plugin.setIdentityTrust(bobJid, listedPhone.id, 'untrusted')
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
    observations['refusal-and-hold'] = { provisionalRecipients, rows }
  })

  it('holds an unmarked return without rebinding a retired key from a stale bundle', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.list([laptop])
    for (const key of [laptop, phone]) {
      await bob.bundle(laptop, key)
      const [row] = await alice.plugin.listPeerIdentities(bobJid)
      await alice.plugin.setIdentityTrust(bobJid, row.id, 'verified')
      await send(alice, 'Establish a session')
    }

    // Only the old bundle returns. The server never withdraws the device.
    await bob.bundle(laptop)
    const callbacks = alice.net.subs.get(`${bobJid} ${NS_DEVICES}`)!
    const [listed] = await alice.ctx.xmpp.queryPEP(bobJid, NS_DEVICES)
    const empty = { id: 'current', payload: elementToData(xml('devices', { xmlns: NS_OMEMO })) }
    expect(callbacks).toHaveLength(1)
    const query = vi.spyOn(alice.ctx.xmpp, 'queryPEP')
    callbacks[0]({ ...empty, delayed: true })
    await Promise.resolve()
    expect(query).not.toHaveBeenCalled()
    query.mockRestore()
    callbacks[0](listed)
    const [unchanged] = await alice.plugin.listPeerIdentities(bobJid)
    expect(unchanged).toMatchObject({ trust: 'verified', usedForEncryption: true })
    callbacks[0](empty)
    callbacks[0](listed)
    const [current] = await alice.plugin.listPeerIdentities(bobJid)
    expect(current).toMatchObject({
      deviceId: laptop, fingerprint: fixture.fingerprints[phone], trust: 'unknown',
      usedForEncryption: false, notUsedReason: 'no-key',
    })
    expect(current.inactiveSince).toBeUndefined()
    await alice.plugin.setIdentityTrust(bobJid, current.id, 'verified')
    const reopened = await alice.restart()
    await expect(send(alice, 'Stale bundle')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    await bob.bundle(laptop, phone)
    const [restored] = await reopened.listPeerIdentities(bobJid)
    expect(restored).toMatchObject({ fingerprint: fixture.fingerprints[phone], decisionReason: 'returning-device' })
    await reopened.setIdentityTrust(bobJid, restored.id, 'verified')
    expect(recipients(await send(alice, 'Replacement only'))).toEqual([{ jid: bobJid, rid: laptop }])
  })

  it('discards an older notification read that completes after a newer confirmation', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    await alice.plugin.listPeerIdentities(bobJid)
    const stored = new DeviceTrustStore(createPluginStorage(alice.storage, 'e2ee/omemo:2'))
    const query = alice.ctx.xmpp.queryPEP
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    alice.ctx.xmpp.queryPEP = async (...args) => {
      const result = await query(...args)
      if (args[0] === bobJid && args[1] === NS_DEVICES) {
        start()
        await blocked
      }
      return result
    }
    await bob.list([])
    await started
    alice.ctx.xmpp.queryPEP = query
    await bob.bundle(phone)
    const confirmed = new Promise<void>(resolve => {
      alice.manager.onConversationSecurityChanged(peer => { if (peer === bobJid) resolve() })
    })
    await bob.list([laptop, phone])
    await confirmed
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    const snapshot = await stored.read(bobJid)
    expect(snapshot.ids).toEqual([laptop, phone])
    expect(snapshot.devices[laptop].inactiveSince).toBeUndefined()
    expect(snapshot.devices[laptop].pendingReturn).toBe(true)
    expect(snapshot.devices[phone].pendingReturn).toBeUndefined()
  })

  it('invalidates prepared device routes on stream resumption without a desktop pause', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    const prepared = await alice.manager.encryptOutbound(target(), body('Before'))
    prepared!.assertCurrent()
    await referencePublisher({ nodes: alice.net.nodes, subs: new Map() }).list([])
    alice.manager.notifyReconnected({ resumed: true })
    expect(() => prepared!.payload.assertCurrent!()).toThrow('device list or trust changed')
    await expect(alice.manager.encryptOutbound(target(), body('After'))).rejects.toMatchObject({
      code: 'omemo-no-active-devices',
    })
  })

  it.each([bobJid, aliceJid])('discards pre-disconnect routes when %s misses a withdrawal', async owner => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    const publisher = referencePublisher(alice.net, owner)
    await publisher.bundle(phone)
    await publisher.list(owner === bobJid ? [laptop, phone] : [phone])
    const survivor = (await alice.plugin.listPeerIdentities(bobJid)).find(row => row.deviceId === laptop)!
    await alice.plugin.setIdentityTrust(bobJid, survivor.id, 'verified')
    const rows = await alice.plugin.listPeerIdentities(owner)
    const withdrawn = rows.find(row => row.deviceId === phone)!
    await alice.plugin.setIdentityTrust(owner, withdrawn.id, 'verified')
    expect(recipients(await send(alice, 'Before disconnect'))).toContainEqual({ jid: owner, rid: phone })

    let validate!: () => void
    await alice.plugin.checkAttachmentEligibility(bobJid, undefined, check => { validate = check })
    const query = alice.ctx.xmpp.queryPEP
    function holdReply(node: string) {
      let release!: () => void
      const blocked = new Promise<void>(resolve => { release = resolve })
      let captured!: () => void
      const started = new Promise<void>(resolve => { captured = resolve })
      alice.ctx.xmpp.queryPEP = async (...args) => {
        const result = await query(...args)
        if (args[0] === owner && args[1] === node) {
          captured()
          await blocked
        }
        return result
      }
      return { started, release }
    }
    const handle = await alice.plugin.openConversation(target())
    const before = holdReply(NS_DEVICES)
    const pending = alice.plugin.encrypt(handle, body('Interrupted'))
    await before.started
    alice.plugin.pauseSignedPreKeyMaintenance()
    await expect(alice.plugin.encrypt(handle, body('Offline'))).rejects.toMatchObject({ code: 'omemo-device-list-unavailable' })
    // Change the server's list without delivering a PEP notification.
    await referencePublisher({ nodes: alice.net.nodes, subs: new Map() }, owner)
      .list(owner === bobJid ? [laptop] : [])
    await alice.plugin.resumeSignedPreKeyMaintenance()
    const after = holdReply(NS_LEGACY_DEVICELIST)
    const wrapping = vi.spyOn(OmemoAccount.prototype, 'encrypt')
    try {
      const first = send(alice, 'After reconnect')
      await after.started
      before.release()
      await expect(pending).rejects.toMatchObject({ code: 'omemo-device-list-changed' })
      expect(validate).toThrow()
      expect(wrapping).not.toHaveBeenCalled()
      after.release()
      expect(recipients(await first)).toEqual([{ jid: bobJid, rid: laptop }])
      expect(wrapping).toHaveBeenCalledTimes(1)
    } finally {
      before.release()
      after.release()
      alice.ctx.xmpp.queryPEP = query
      wrapping.mockRestore()
    }
    expect(await alice.plugin.listPeerIdentities(owner)).toContainEqual(expect.objectContaining({
      deviceId: phone, trust: 'verified', inactiveSince: expect.any(Number), usedForEncryption: false,
    }))
  })

  it.each(['change', 'duplicates'])('refreshes an interrupted conversation read after a PEP update (%s)', async kind => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.bundle(phone)
    await bob.list([laptop])
    await alice.plugin.listPeerIdentities(bobJid)

    let resume!: () => void
    const blocked = new Promise<void>(resolve => { resume = resolve })
    const query = alice.ctx.xmpp.queryPEP
    alice.ctx.xmpp.queryPEP = async (...args) => {
      const result = await query(...args)
      if (args[0] === bobJid && args[1] === NS_DEVICES) await blocked
      return result
    }
    const stale = alice.plugin.readPeerIdentities(bobJid)
    alice.ctx.xmpp.queryPEP = query
    const changed = new Promise<void>(resolve => {
      alice.manager.onConversationSecurityChanged(peer => { if (peer === bobJid) resolve() })
    })
    const ids = kind === 'change' ? [laptop, phone] : [laptop]
    if (kind === 'duplicates') await Promise.all([bob.list(ids), bob.list(ids)])
    else await bob.list(ids)
    await changed
    const current = alice.plugin.readPeerIdentities(bobJid)
    resume()
    expect((await stale).listUnavailable).toBe(true)
    const listing = await current
    expect(listing.listUnavailable).toBeFalsy()
    expect(listing.identities.map(row => row.deviceId)).toEqual(ids)
    await expect(alice.manager.getConversationSecurity(target())).resolves.toMatchObject({ kind: 'encrypted' })
  })

  describe('partial synchronization', () => {
    async function verifiedPair() {
      const alice = await ready(aliceJid)
      const bob = referencePublisher(alice.net)
      await bob.bundle(laptop)
      await bob.bundle(phone)
      await bob.list([laptop, phone])
      for (const row of await alice.plugin.listPeerIdentities(bobJid)) {
        await alice.plugin.setIdentityTrust(bobJid, row.id, 'verified')
      }
      await send(alice, 'Established sessions')
      return alice
    }

    it.each([
      [bobJid, NS_DEVICES], [bobJid, NS_LEGACY_DEVICELIST],
      [aliceJid, NS_DEVICES], [aliceJid, NS_LEGACY_DEVICELIST],
    ])('rechecks both lists after losing %s %s and wraps only once', async (owner, missing) => {
      const alice = await verifiedPair()
      const query = alice.ctx.xmpp.queryPEP
      const attempts: string[] = []
      const wrapping = vi.spyOn(OmemoAccount.prototype, 'encrypt')
      let failures = 0
      alice.ctx.xmpp.queryPEP = async (...args) => {
        if (args[0] === owner && [NS_DEVICES, NS_LEGACY_DEVICELIST].includes(args[1])) {
          attempts.push(args[1])
          if (args[1] === missing && failures < 2) {
            failures++
            throw new Error('service-unavailable')
          }
        }
        return query(...args)
      }
      vi.useFakeTimers()
      try {
        const pending = send(alice, 'One send').catch((err: Error) => err)
        await vi.advanceTimersByTimeAsync(0)
        expect(failures).toBe(1)
        expect(wrapping).not.toHaveBeenCalled()
        // Miss a withdrawal while the unavailable node is being retried.
        await referencePublisher({ nodes: alice.net.nodes, subs: new Map() }).list([laptop])
        await vi.advanceTimersToNextTimerAsync()
        expect(failures).toBe(2)
        expect(wrapping).not.toHaveBeenCalled()
        await vi.advanceTimersToNextTimerAsync()
        const result = await pending
        if (result instanceof Error) throw result
        expect(attempts).toEqual(Array(3).fill([NS_DEVICES, NS_LEGACY_DEVICELIST]).flat())
        expect(recipients(result)).toEqual([{ jid: bobJid, rid: laptop }])
        expect(wrapping).toHaveBeenCalledTimes(1)
      } finally {
        wrapping.mockRestore()
        vi.useRealTimers()
      }
    })

    it('never combines successful halves from alternating failures on first contact', async () => {
      const alice = await ready(aliceJid)
      const bob = referencePublisher(alice.net)
      await bob.bundle(laptop)
      await bob.list([laptop])
      const query = alice.ctx.xmpp.queryPEP
      let attempt = 0
      alice.ctx.xmpp.queryPEP = async (...args) => {
        if (args[0] === bobJid) {
          if (args[1] === NS_DEVICES) attempt++
          if (attempt === 1 && args[1] === NS_LEGACY_DEVICELIST) throw Object.assign(new Error('IQ timeout'), { name: 'TimeoutError' })
          if (attempt === 2 && args[1] === NS_DEVICES) throw Object.assign(new Error('Busy'), { condition: 'resource-constraint' })
        }
        return query(...args)
      }
      const trust = new DeviceTrustStore(createPluginStorage(alice.storage, 'e2ee/omemo:2'))
      vi.useFakeTimers()
      try {
        const pending = alice.plugin.probePeer(bobJid)
        await vi.advanceTimersByTimeAsync(999)
        expect(attempt).toBe(2)
        expect((await trust.read(bobJid)).ids).toEqual([])
        await vi.advanceTimersByTimeAsync(1)
        await expect(pending).resolves.toMatchObject({ supported: true })
        expect(attempt).toBe(3)
        expect((await trust.read(bobJid)).ids).toEqual([laptop])
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([bobJid, aliceJid])('shares recovery for %s and hands off a concurrent burst in order', async owner => {
      const alice = await ready(aliceJid)
      const bob = await ready(bobJid, alice.net)
      await alice.plugin.ensureIdentity()
      await bob.plugin.ensureIdentity()
      expect(await bob.manager.decryptInbound(await send(alice, 'Warm up'), target(aliceJid))).toMatchObject({ status: 'ok' })

      const query = alice.ctx.xmpp.queryPEP
      const counts = new Map<string, number>()
      let failures = 0
      alice.ctx.xmpp.queryPEP = async (...args) => {
        const [jid, node] = args
        const key = jid + node
        counts.set(key, (counts.get(key) ?? 0) + 1)
        if (jid === owner && node === NS_LEGACY_DEVICELIST && failures < 2) {
          failures++
          throw new Error('service-unavailable')
        }
        return query(...args)
      }
      const expected = Array.from({ length: 32 }, (_, i) => String(i))
      const wire: Awaited<ReturnType<typeof send>>[] = []
      const wave = (start: number, end: number) => expected.slice(start, end).map(text =>
        send(alice, text).then(stanza => { wire.push(stanza) }))
      vi.useFakeTimers()
      try {
        const pending = wave(0, 8)
        await vi.advanceTimersByTimeAsync(100)
        pending.push(...wave(8, 16))
        await vi.advanceTimersByTimeAsync(400)
        pending.push(...wave(16, 32))
        await vi.advanceTimersByTimeAsync(499)
        expect(wire).toHaveLength(0)
        await vi.advanceTimersByTimeAsync(1)
        await Promise.all(pending)
      } finally {
        vi.useRealTimers()
      }
      for (const jid of [bobJid, aliceJid]) {
        const attempts = jid === bobJid || owner === aliceJid ? 3 : 1
        expect(counts.get(jid + NS_DEVICES)).toBe(attempts)
        expect(counts.get(jid + NS_LEGACY_DEVICELIST)).toBe(attempts)
      }
      expect(counts.get(bobJid + NS_BUNDLES)).toBe(owner === bobJid ? 1 : 3)
      const received = []
      for (const stanza of wire) {
        const result = await bob.manager.decryptInbound(stanza, target(aliceJid))
        expect(result?.status).toBe('ok')
        received.push(parsePayloadEnvelope(new TextDecoder().decode(result?.plaintext))![0].text())
      }
      expect(received).toEqual(expected)
    })

    it('does not let concurrent sends pass a stalled first wrap or reuse a revoked route', async () => {
      const alice = await verifiedPair()
      const [first, second] = await alice.plugin.listPeerIdentities(bobJid)
      const original = OmemoAccount.prototype.encrypt
      let release!: () => void
      const blocked = new Promise<void>(resolve => { release = resolve })
      const wrapping = vi.spyOn(OmemoAccount.prototype, 'encrypt').mockImplementationOnce(async function (this: OmemoAccount, ...args) {
        await blocked
        return original.apply(this, args)
      })
      const pending = Promise.allSettled(Array.from({ length: 8 }, (_, i) => send(alice, String(i))))
      try {
        await vi.waitFor(() => expect(wrapping).toHaveBeenCalled())
        await alice.plugin.setIdentityTrust(bobJid, first.id, 'untrusted')
        release()
        const outcomes = await pending
        expect(outcomes.every(outcome => outcome.status === 'rejected')).toBe(true)
        expect(wrapping).toHaveBeenCalledTimes(1)
      } finally {
        release()
        wrapping.mockRestore()
      }
      expect(recipients(await send(alice, 'Fresh discovery'))).toEqual([{ jid: bobJid, rid: second.deviceId }])
    })

    it('shares retry exhaustion without blocking a different peer or replaying the failed burst', async () => {
      const alice = await verifiedPair()
      const other = 'carol@example.org'
      const carol = referencePublisher(alice.net, other)
      await carol.bundle(tablet)
      await carol.list([tablet])
      const query = alice.ctx.xmpp.queryPEP
      let failures = 0
      alice.ctx.xmpp.queryPEP = async (...args) => {
        if (args[0] === bobJid && args[1] === NS_DEVICES) {
          failures++
          throw new Error('service-unavailable')
        }
        return query(...args)
      }
      const wrapping = vi.spyOn(OmemoAccount.prototype, 'encrypt')
      vi.useFakeTimers()
      try {
        const failed = Promise.allSettled(Array.from({ length: 16 }, (_, i) => send(alice, String(i))))
        await vi.advanceTimersByTimeAsync(100)
        const independent = await alice.manager.encryptOutbound(target(other), body('Independent'))
        expect(recipients(independent!.payload.stanzaElement)).toEqual([{ jid: other, rid: tablet }])
        expect(failures).toBe(1)
        await vi.advanceTimersByTimeAsync(1_000)
        for (const result of await failed) {
          expect(result).toMatchObject({ status: 'rejected', reason: { code: 'omemo-device-list-unavailable' } })
        }
        expect(failures).toBe(3)
        alice.ctx.xmpp.queryPEP = query
        await send(alice, 'New send after recovery')
        await vi.advanceTimersByTimeAsync(60_000)
        expect(wrapping).toHaveBeenCalledTimes(2)
      } finally {
        wrapping.mockRestore()
        vi.useRealTimers()
      }
    })

    it.each(['exhaustion', 'disconnect', 'denial'])('stops retrying on %s without a late send', async reason => {
      const alice = await verifiedPair()
      const query = alice.ctx.xmpp.queryPEP
      let failures = 0
      alice.ctx.xmpp.queryPEP = async (...args) => {
        if (args[0] === bobJid && args[1] === NS_LEGACY_DEVICELIST) {
          failures++
          throw new Error(reason === 'denial' ? 'forbidden' : 'service-unavailable')
        }
        return query(...args)
      }
      const wrapping = vi.spyOn(OmemoAccount.prototype, 'encrypt')
      vi.useFakeTimers()
      try {
        const outcome = send(alice, 'Do not replay').catch((error: Error) => error)
        await vi.advanceTimersByTimeAsync(0)
        if (reason === 'disconnect') {
          alice.plugin.pauseSignedPreKeyMaintenance()
          await alice.plugin.resumeSignedPreKeyMaintenance()
        }
        await vi.advanceTimersByTimeAsync(10_000)
        expect(await outcome).toMatchObject({ code: 'omemo-device-list-unavailable' })
        expect(failures).toBe(reason === 'exhaustion' ? 3 : 1)
        alice.ctx.xmpp.queryPEP = query
        await vi.advanceTimersByTimeAsync(60_000)
        expect(wrapping).not.toHaveBeenCalled()
        expect((await alice.plugin.listPeerIdentities(bobJid)).map(row => row.trust)).toEqual(['verified', 'verified'])
      } finally {
        wrapping.mockRestore()
        vi.useRealTimers()
      }
    })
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

    const malformed = { id: 'current', payload: elementToData(xml('devices', { xmlns: NS_OMEMO },
      xml('device', { id: String(laptop), xmlns: 'urn:xmpp:omemo:1' }))) }
    alice.ctx.xmpp.queryPEP = (owner, node, count, options) => owner === bobJid && node === NS_DEVICES
      ? Promise.resolve([malformed]) : query(owner, node, count, options)
    for (const deliver of callbacks) deliver(malformed)
    const malformedRead = await send(alice, 'Malformed device entries do not authorize a departure').catch((err) => err)
    expect(malformedRead).toMatchObject({ code: 'omemo-device-list-unavailable' })
    const [afterMalformed] = await alice.plugin.listPeerIdentities(bobJid)
    expect(afterMalformed).toEqual(unreadable)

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
    // Only the already-started query is stale. The notification must
    // confirm the departure with a separate read before that reply lands.
    alice.ctx.xmpp.queryPEP = query
    const confirmed = new Promise<void>(resolve => {
      alice.manager.onConversationSecurityChanged(peer => { if (peer === bobJid) resolve() })
    })
    await bob.list([])
    await confirmed
    finish()
    const [afterStale] = await reading
    expect(afterStale.inactiveSince).toEqual(expect.any(Number))
    const departureError = await send(alice, 'No fallback after departure').catch((err) => err)
    expect(departureError).toMatchObject({ name: 'E2EEPluginError', code: 'omemo-no-active-devices' })
    await expect(alice.manager.assertPlaintextPermitted(target())).rejects.toThrow()
    observations['fail-closed'] = { unreadable, afterDelayed, afterMalformed, afterStale, malformedRead: malformedRead.code, readError: readError.code, departureError: departureError.code }
  })

  it('does not accept an unused key when the own list changes after wrapping', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    const own = referencePublisher(alice.net, aliceJid)
    await bob.bundle(laptop)
    await bob.bundle(phone)
    await bob.list([laptop, phone])
    const self = Number((await alice.plugin.ensureIdentity()).devices![0].deviceId)
    const encrypt = OmemoAccount.prototype.encrypt
    const wrapping = vi.spyOn(OmemoAccount.prototype, 'encrypt').mockImplementationOnce(async function (this: OmemoAccount, ...args) {
      const wrapped = await encrypt.apply(this, args)
      await own.list([self], { [self]: tablet })
      return wrapped
    })
    try {
      await expect(send(alice, 'This ciphertext must not reach the caller')).rejects.toMatchObject({ code: 'omemo-device-list-changed' })
    } finally {
      wrapping.mockRestore()
    }
    await alice.plugin.setIdentityTrust(bobJid, String(laptop), 'verified')
    expect(recipients(await send(alice, 'The never-used sibling must still wait'))).toEqual([{ jid: bobJid, rid: laptop }])
  })

  it.each(['refusal', 'omission', 'replacement'] as const)('rejects a send on a concurrent %s between the two final trust reads', async (change) => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    await bob.bundle(laptop)
    await bob.list([laptop])
    const [row] = await alice.plugin.listPeerIdentities(bobJid)
    const encrypt = OmemoAccount.prototype.encrypt
    const get = alice.storage.get.bind(alice.storage)
    let waiting!: () => void
    const readingOwn = new Promise<void>((resolve) => { waiting = resolve })
    let resume!: () => void
    const release = new Promise<void>((resolve) => { resume = resolve })
    let restoreGet: (() => void) | undefined
    const wrapping = vi.spyOn(OmemoAccount.prototype, 'encrypt').mockImplementationOnce(async function (this: OmemoAccount, ...args) {
      const wrapped = await encrypt.apply(this, args)
      const reading = vi.spyOn(alice.storage, 'get').mockImplementation(async (key) => {
        if (key.endsWith(`/2/${aliceJid}`)) {
          waiting()
          await release
        }
        return get(key)
      })
      restoreGet = () => reading.mockRestore()
      return wrapped
    })
    const outbound = send(alice, 'An authoritative trust change must win before handoff')
    try {
      await Promise.race([readingOwn, outbound.then(() => { throw new Error('send completed before the final own-list trust read') })])
      if (change === 'refusal') {
        await alice.plugin.setIdentityTrust(bobJid, row.id, 'untrusted')
      } else {
        const query = alice.ctx.xmpp.queryPEP
        alice.ctx.xmpp.queryPEP = (owner, node, count, options) => {
          if (owner === bobJid && change === 'omission' && node === NS_DEVICES) return Promise.resolve([])
          if (owner === bobJid && change === 'replacement' && node === NS_BUNDLES) {
            return Promise.resolve([{ id: String(laptop), payload: elementToData(parseXml(fixture.bundles[phone])) }])
          }
          return query(owner, node, count, options)
        }
        const [updated] = await alice.plugin.listPeerIdentities(bobJid)
        if (change === 'omission') expect(updated.inactiveSince).toEqual(expect.any(Number))
        else expect(updated).toMatchObject({ fingerprint: fixture.fingerprints[phone], notUsedReason: 'awaiting-decision' })
      }
      resume()
      await expect(outbound).rejects.toMatchObject({ code: 'omemo-device-list-changed' })
    } finally {
      resume()
      restoreGet?.()
      wrapping.mockRestore()
    }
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
    const query = alice.ctx.xmpp.queryPEP
    alice.ctx.xmpp.queryPEP = (owner, node, count, options) => owner === aliceJid && node === NS_DEVICES
      ? Promise.reject(new Error('service-unavailable')) : query(owner, node, count, options)
    const ownReadFailure = await send(alice, 'Do not silently skip an unreadable own list').catch((err) => err)
    expect(ownReadFailure).toMatchObject({ name: 'E2EEPluginError', code: 'omemo-device-list-unavailable' })
    observations['own-devices'] = { thisDevice, refused, accepted, ownReadFailure: ownReadFailure.code }
  })

  it('excludes this device before applying the own-device recipient cap', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    const own = referencePublisher(alice.net, aliceJid)
    const self = Number((await alice.plugin.ensureIdentity()).devices![0].deviceId)
    const unbundled = Array.from({ length: 51 }, (_, i) => tablet + i + 1)
      .filter((id) => id !== self && id !== phone).slice(0, 49)
    await bob.bundle(laptop)
    await bob.list([laptop])
    await own.bundle(phone)
    await own.list([self, ...unbundled, phone], Object.fromEntries([self, ...unbundled].map((id) => [id, tablet])))
    expect(await alice.plugin.listPeerIdentities(aliceJid)).toContainEqual(expect.objectContaining({ deviceId: phone, usedForEncryption: true }))
    expect(recipients(await send(alice, 'The fiftieth other device still receives a copy'))).toEqual([
      { jid: bobJid, rid: laptop }, { jid: aliceJid, rid: phone },
    ])
  })

  it('decrypts a late ordinary archive message after accepting and sending to the replacement key', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.net)
    const local = (await alice.plugin.ensureIdentity()).devices![0].deviceId
    const sender = (await bob.plugin.ensureIdentity()).devices![0].deviceId
    const bobRef = referencePublisher(alice.net)
    await bobRef.bundle(laptop)
    await bobRef.list([Number(sender), laptop], { [Number(sender)]: phone })
    await alice.plugin.setIdentityTrust(bobJid, sender, 'verified')
    const first = await bob.manager.encryptOutbound(target(aliceJid), body('First message, delivered live'))
    expect(await alice.manager.decryptInbound(first!.payload.stanzaElement, target())).toMatchObject({ status: 'ok' })
    expect(await bob.manager.decryptInbound(await send(alice, 'Live reply'), target(aliceJid))).toMatchObject({ status: 'ok' })
    const late = await bob.manager.encryptOutbound(target(aliceJid), body('A late message from the archive'))
    expect(parseEncrypted(dataToElement(late!.payload.stanzaElement)).keys).toContainEqual(expect.objectContaining({ rid: Number(local), kex: false }))
    await bobRef.list([laptop])
    await bob.ctx.xmpp.deletePEP(NS_LEGACY_DEVICELIST)
    const departed = (await alice.plugin.listPeerIdentities(bobJid)).find((row) => row.id === sender)
    expect(departed).toMatchObject({ inactiveSince: expect.any(Number), trust: 'verified' })

    const replacementStore = new MemoryStore()
    await OmemoAccount.create(replacementStore, rng)
    await replacementStore.saveIdentity({ ...(await replacementStore.loadIdentity())!, deviceId: Number(sender) })
    const replacement = await OmemoAccount.create(replacementStore, rng)
    await publishBundle(bob.ctx.xmpp, Number(sender), await replacement.publishableBundleAsync())
    await bobRef.list([Number(sender), laptop], { [Number(sender)]: phone })
    const rotated = (await alice.plugin.listPeerIdentities(bobJid)).find((row) => row.deviceId === Number(sender))!
    expect(rotated).toMatchObject({ notUsedReason: 'awaiting-decision' })
    await alice.plugin.setIdentityTrust(bobJid, rotated.id, 'verified')
    const toReplacement = parseEncrypted(dataToElement(await send(alice, 'Only the approved replacement can read this')))
    const replacementPlain = await replacement.decrypt(aliceJid, toReplacement.sid, toReplacement, { ownJid: bobJid })
    expect(new TextDecoder().decode(replacementPlain)).toContain('Only the approved replacement can read this')

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 45 * 24 * 60 * 60 * 1_000)
    try {
      await alice.restart()
      const archived = await alice.manager.decryptArchive(late!.payload.stanzaElement, target())
      expect(archived).toMatchObject({ status: 'ok', securityContext: { trust: 'verified', authenticatedDevice: { fingerprint: departed!.fingerprint } } })
      const [message] = parsePayloadEnvelope(new TextDecoder().decode(archived?.plaintext))!
      expect(message.text()).toBe('A late message from the archive')
      observations['late-archive'] = { daysLater: 45, departed, rotated, body: message.text(), trust: archived?.securityContext.trust,
        replacementRecipients: toReplacement.keys.map(({ jid, rid }) => ({ jid, rid })) }
    } finally {
      clock.mockRestore()
    }
  })

  it('preserves a keyless legacy refusal and blocks plaintext after a legacy session leaves the list', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    const old = new MemoryStore()
    const account = await OmemoAccount.create(old, rng)
    await account.processBundle(bobJid, laptop, bundleFromXml(parseXml(fixture.bundles[laptop])))
    await alice.persisted.saveSession(bobJid, laptop, (await old.loadSession(bobJid, laptop))!)
    await alice.persisted.saveTrust(bobJid, laptop, (await old.loadTrust(bobJid, laptop))!)
    await alice.persisted.saveTrust(bobJid, phone, { state: 'untrusted', identityKey: new Uint8Array() })

    await bob.bundle(phone)
    await bob.list([phone])
    const rows = await alice.plugin.listPeerIdentities(bobJid)
    expect(rows).toContainEqual(expect.objectContaining({ deviceId: phone, trust: 'untrusted', decisionSource: 'legacy', fingerprint: fixture.fingerprints[phone] }))
    await bob.list([])
    await expect(send(alice, 'No plaintext after an old device leaves')).rejects.toMatchObject({ code: 'omemo-no-active-devices' })
    const second = await ready(aliceJid)
    await second.persisted.saveSession(bobJid, laptop, (await old.loadSession(bobJid, laptop))!)
    await expect(send(second, 'No plaintext without a migrated decision either')).rejects.toMatchObject({ code: 'omemo-no-active-devices' })
  })

  it('compacts the oldest excess undecided inactive listing but keeps its ID and fingerprint evidence', async () => {
    const alice = await ready(aliceJid)
    const bob = referencePublisher(alice.net)
    const peer = await ready(bobJid, alice.net)
    const sessionId = Number((await peer.plugin.ensureIdentity()).devices![0].deviceId)
    await alice.plugin.setIdentityTrust(bobJid, String(sessionId), 'verified')
    await bob.bundle(phone)
    await bob.bundle(tablet)
    await bob.list([sessionId, phone, tablet], { [sessionId]: laptop })
    await alice.plugin.listPeerIdentities(bobJid)
    await alice.plugin.setIdentityTrust(bobJid, String(tablet), 'untrusted')
    await alice.plugin.setIdentityTrust(bobJid, String(sessionId), 'tofu')
    await send(alice, 'Ratchet retained during listing compaction')
    const sessions = await alice.persisted.listSessions(bobJid, sessionId)
    expect(sessions).toHaveLength(1)
    const { ctx: owner } = createMockPluginContext(bobJid, alice.net)
    const incomplete = parseXml(fixture.bundles[laptop])
    incomplete.getChild('prekeys', NS_OMEMO)!.children.length = 0
    await owner.xmpp.deletePEP(NS_LEGACY_DEVICELIST)
    const ids = [laptop, 793096574, 1547654014, 1619460216, 132568772, 189196325]
    for (const id of ids) {
      await owner.xmpp.publishPEP(NS_BUNDLES, { id: String(id), payload: elementToData(incomplete) }, { maxItems: 'max' })
      await bob.list([id], { [id]: laptop })
      expect(await alice.plugin.listPeerIdentities(bobJid)).toContainEqual(expect.objectContaining({ deviceId: id, trust: 'unknown' }))
      await bob.list([])
    }
    const reloaded = await alice.restart()
    const before = await reloaded.listPeerIdentities(bobJid)
    const undecided = before.filter((row) => !row.decisionSource)
    expect(undecided.map((row) => row.deviceId)).toEqual(expect.arrayContaining(ids.slice(1)))
    expect(undecided).toHaveLength(5)
    expect(before).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: phone, decisionSource: 'policy', trust: 'unknown', inactiveSince: expect.any(Number) }),
      expect.objectContaining({ deviceId: tablet, decisionSource: 'user', trust: 'untrusted', inactiveSince: expect.any(Number) }),
      expect.objectContaining({ deviceId: sessionId, trust: 'tofu', inactiveSince: expect.any(Number) }),
    ]))
    expect(await alice.persisted.listSessions(bobJid, sessionId)).toEqual(sessions)
    await bob.list([laptop])
    // The compacted fingerprint is remembered even if the device returns without its bundle.
    await owner.xmpp.deletePEP(NS_BUNDLES)
    const after = await reloaded.listPeerIdentities(bobJid)
    expect(after[0]).toMatchObject({ id: String(laptop), fingerprint: fixture.fingerprints[laptop], usedForEncryption: false })
    observations.maintenance = { retainedListings: before, remembered: after[0], retainedSessionCount: sessions.length }
  })
})
