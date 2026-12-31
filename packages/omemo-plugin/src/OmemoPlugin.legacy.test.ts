// Intent: approved OMEMO wiring, part 5. Exercise the plugin with real bundles and ratchets over shared test PEP.
import { describe, expect, it } from 'vitest'
import { fingerprint, OmemoAccount, type OmemoProtocol } from '@fluux/omemo'
import { parsePayloadEnvelope, serializePayloadEnvelope } from '@fluux/sdk'
import { xml } from '@xmpp/client'
import { OmemoPlugin } from './OmemoPlugin'
import { removeOwnDevices } from './deviceLists'
import { parseEncrypted } from './encryptedElement'
import { buildLegacyEncrypted, parseLegacyBundle, parseLegacyEncrypted } from './legacyWire'
import { NS_LEGACY_DEVICELIST, NS_LEGACY_OMEMO, NS_OMEMO, bundlesNode, devicesNode } from './namespaces'
import { bundleFromXml, fetchDeviceList, legacyBundleNode, publishDeviceList } from './pep'
import { dataToElement, elementToData } from './stanzaData'
import { PluginStorageOmemoStore } from './store'
import { setVerified } from './verifiedDevices'
import { createMockPluginContext, withoutOmemo2, type MockNetwork } from './testing/MockPluginContext'

const aliceJid = 'alice@example.org'
const bobJid = 'bob@example.org'
const text = (value: string) => new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, value)]))
const body = (value?: Uint8Array) => parsePayloadEnvelope(new TextDecoder().decode(value))?.[0]?.text()
const direct = (peer: string) => ({ kind: 'direct' as const, peer })
const rng = (size: number) => crypto.getRandomValues(new Uint8Array(size))

async function ready(owner: string, net?: MockNetwork, reads: 'both' | 'legacy only' = 'both') {
  const { ctx, net: network } = createMockPluginContext(owner, net)
  if (reads === 'legacy only') withoutOmemo2(ctx)
  const plugin = new OmemoPlugin()
  await plugin.init(ctx)
  const identity = await plugin.ensureIdentity()
  const id = Number(identity.devices?.[0]?.deviceId)
  return { ctx, network, plugin, identity, id, owner }
}

type Device = Awaited<ReturnType<typeof ready>>

async function list(device: Device, version: OmemoProtocol, ids: number[]) {
  if (version === 'omemo2') return publishDeviceList(device.ctx.xmpp, ids)
  return device.ctx.xmpp.publishPEP(NS_LEGACY_DEVICELIST, { id: 'current', payload: elementToData(
    xml('list', { xmlns: NS_LEGACY_OMEMO }, ...ids.map((id) => xml('device', { id: String(id) }))),
  ) })
}

async function send(device: Device, peer: string, message: string) {
  return device.plugin.encrypt(await device.plugin.openConversation(direct(peer)), text(message))
}

function requireClaim(plugin: OmemoPlugin, element: Awaited<ReturnType<typeof send>>['stanzaElement']) {
  const claimed = plugin.tryClaimInbound(element)
  if (!claimed) throw new Error('plugin declined the encrypted envelope')
  return claimed
}

describe('legacy OMEMO one-to-one messaging', () => {
  it('publishes the same identity on both versions and withdraws only this desktop', async () => {
    const alice = await ready(aliceJid)
    const sibling = await ready(aliceJid, alice.network)
    const { xmpp } = alice.ctx
    const modernItems = await xmpp.queryPEP(aliceJid, bundlesNode())
    const modern = bundleFromXml(dataToElement(modernItems.find((item) => item.id === String(alice.id))!.payload))
    const [item] = await xmpp.queryPEP(aliceJid, legacyBundleNode(alice.id))
    const legacy = parseLegacyBundle(dataToElement(item.payload))
    expect(Buffer.from(fingerprint(modern.ik)).toString('hex')).toBe(alice.identity.fingerprint)
    expect(Buffer.from(fingerprint(legacy.ik)).toString('hex')).toBe(alice.identity.fingerprint)
    expect(await fetchDeviceList(xmpp, aliceJid, 'legacy')).toEqual([alice.id, sibling.id])
    await alice.plugin.withdrawIdentity()
    expect(await fetchDeviceList(xmpp, aliceJid)).toEqual([sibling.id])
    expect(await fetchDeviceList(xmpp, aliceJid, 'legacy')).toEqual([sibling.id])
    expect(await xmpp.queryPEP(aliceJid, legacyBundleNode(alice.id))).toHaveLength(0)
    expect(await xmpp.queryPEP(aliceJid, legacyBundleNode(sibling.id))).toHaveLength(1)
    await alice.plugin.shutdown()
    const restarted = new OmemoPlugin()
    await restarted.init(alice.ctx)
    expect(await restarted.ensureIdentity()).toEqual(alice.identity)
  })

  it.each(['populated', 'empty'])('appends to a legacy node (%s) without imposing creation options (FLM-1201 part 5)', async (state) => {
    const alice = await ready(aliceJid)
    if (state === 'empty') await alice.ctx.xmpp.retractPEP(NS_LEGACY_DEVICELIST, 'current')
    const { ctx } = createMockPluginContext(aliceJid, alice.network)
    const publish = ctx.xmpp.publishPEP.bind(ctx.xmpp)
    ctx.xmpp.publishPEP = async (node, item, options) => {
      if (node === NS_LEGACY_DEVICELIST && options) throw new Error('conflicting node configuration')
      await publish(node, item, options)
    }
    const sibling = new OmemoPlugin()
    await sibling.init(ctx)
    const identity = await sibling.ensureIdentity()
    const prior = state === 'empty' ? [] : [alice.id]
    expect(await fetchDeviceList(ctx.xmpp, aliceJid, 'legacy')).toEqual([...prior, Number(identity.devices?.[0]?.deviceId)])
  })

  it('unlists a confirmed identity from both versions and keeps the other device (FLM-1201 part 5)', async () => {
    const alice = await ready(aliceJid)
    const sibling = await ready(aliceJid, alice.network)
    const { xmpp } = alice.ctx
    const pep = { query: xmpp.queryPEP, publish: xmpp.publishPEP }
    await Promise.all((['omemo2', 'legacy'] as const).map((version) =>
      removeOwnDevices(pep, aliceJid, version, [sibling.id], {
        fingerprint: sibling.identity.fingerprint,
        otherVersion: version === 'legacy',
      })))
    expect(await fetchDeviceList(xmpp, aliceJid)).toEqual([alice.id])
    expect(await fetchDeviceList(xmpp, aliceJid, 'legacy')).toEqual([alice.id])
  })

  it('keeps the bundle for a version whose list withdrawal fails', async () => {
    const alice = await ready(aliceJid)
    const { xmpp } = alice.ctx
    const publish = xmpp.publishPEP.bind(xmpp)
    xmpp.publishPEP = async (node, item, options) => {
      if (node === NS_LEGACY_DEVICELIST) throw new Error('legacy list write forbidden')
      await publish(node, item, options)
    }
    await expect(alice.plugin.withdrawIdentity()).rejects.toMatchObject({ code: 'omemo-withdraw-list' })
    expect(await fetchDeviceList(xmpp, aliceJid, 'legacy')).toEqual([alice.id])
    expect((await xmpp.queryPEP(aliceJid, legacyBundleNode(alice.id))).map(({ id }) => id)).toEqual(['current'])
    expect(await xmpp.queryPEP(aliceJid, bundlesNode())).toEqual([])
    expect((await xmpp.queryPEP(aliceJid, devicesNode()))[0].payload.children).toEqual([])
  })

  it('sends protected OMEMO 2 content when only an own legacy sibling cannot read it', async () => {
    const alice = await ready(aliceJid)
    await ready(aliceJid, alice.network, 'legacy only')
    const bob = await ready(bobJid, alice.network)
    const carolJid = 'carol@example.org'
    await ready(carolJid, alice.network, 'legacy only')
    const retraction = xml('retract', { xmlns: 'urn:xmpp:message-retract:1', id: 'm1' })
    const message = 'I left the tickets at the front desk.'
    const plaintext = new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, message), retraction]))
    const sent = await alice.plugin.encrypt(await alice.plugin.openConversation(direct(bobJid)), plaintext)
    expect(sent.stanzaElement.attrs.xmlns).toBe(NS_OMEMO)
    expect(sent.additionalStanzaElements).toBeUndefined()
    const received = await bob.plugin.decrypt(await bob.plugin.openConversation(direct(aliceJid)), requireClaim(bob.plugin, sent.stanzaElement))
    expect(body(received.plaintext)).toBe(message)
    expect(parsePayloadEnvelope(new TextDecoder().decode(received.plaintext))?.[1]?.toString()).toBe(retraction.toString())
    await expect(alice.plugin.encrypt(await alice.plugin.openConversation(direct(carolJid)), plaintext))
      .rejects.toMatchObject({ code: 'omemo-legacy-text-only' })
  })

  it.each([
    { bobReads: ['omemo2'], siblingReads: ['omemo2'], legacyEnvelope: false },
    { bobReads: ['omemo2'], siblingReads: [], legacyEnvelope: true },
    { bobReads: [], siblingReads: [], legacyEnvelope: true },
  ] as const)('protects the correction marker for OMEMO 2 and still delivers the edit to legacy devices (%#)',
    async ({ bobReads, siblingReads, legacyEnvelope }) => {
      const alice = await ready(aliceJid)
      const sibling = await ready(aliceJid, alice.network, siblingReads.length ? 'both' : 'legacy only')
      const bob = await ready(bobJid, alice.network, bobReads.length ? 'both' : 'legacy only')
      const correction = xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: 'm1' })
      const message = 'I left the tickets at reception.'
      const plaintext = new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, message), correction]))
      const sent = await alice.plugin.encrypt(await alice.plugin.openConversation(direct(bobJid)), plaintext)
      expect(sent.needsOuterCorrection).toBe(legacyEnvelope || undefined)
      const envelopes = [sent.stanzaElement, ...sent.additionalStanzaElements ?? []]
      for (const [receiver, peer, isSelfOutgoing] of [[bob, aliceJid, false], [sibling, bobJid, true]] as const) {
        const addressed = await receiver.plugin.selectInboundEnvelope(envelopes)
        const inbound = await receiver.plugin.decrypt(await receiver.plugin.openConversation(direct(peer)),
          requireClaim(receiver.plugin, addressed), { isSelfOutgoing })
        const [text, marker] = parsePayloadEnvelope(new TextDecoder().decode(inbound.plaintext)) ?? []
        expect(text.text()).toBe(message)
        expect(marker?.toString()).toBe(addressed.attrs.xmlns === NS_OMEMO ? correction.toString() : undefined)
      }
    })

  it.each([
    { textOnly: 'nobody', expected: undefined },
    { textOnly: 'contact', expected: [bobJid] },
    { textOnly: 'own device', expected: [aliceJid] },
  ])('reports who can only react and retract in cleartext, whoever sent the message ($textOnly)', async ({ textOnly, expected }) => {
    const alice = await ready(aliceJid)
    const sibling = await ready(aliceJid, alice.network)
    const bob = await ready(bobJid, alice.network, textOnly === 'contact' ? 'legacy only' : 'both')
    if (textOnly === 'own device') {
      // Another app of ours, known by its legacy bundle alone.
      const other = await ready('carol@example.org', alice.network)
      const [bundle] = await alice.ctx.xmpp.queryPEP(other.owner, legacyBundleNode(other.id))
      await alice.ctx.xmpp.publishPEP(legacyBundleNode(4242), bundle)
      await list(alice, 'legacy', [alice.id, sibling.id, 4242])
    }
    const toBob = await send(alice, bobJid, 'hello')
    expect(toBob.cleartextSignalsFrom).toEqual(expected)
    const receive = async (device: Device, peer: string, sent: typeof toBob, isSelfOutgoing = false) => {
      const envelope = await device.plugin.selectInboundEnvelope([sent.stanzaElement, ...sent.additionalStanzaElements ?? []])
      return device.plugin.decrypt(await device.plugin.openConversation(direct(peer)), requireClaim(device.plugin, envelope), { isSelfOutgoing })
    }
    // Our other device has to reach the same answer from a carbon, once it knows the contact's devices.
    await send(sibling, bobJid, 'learn the devices')
    expect((await receive(sibling, bobJid, toBob, true)).securityContext.cleartextSignalsFrom).toEqual(expected)
    expect((await receive(alice, bobJid, await send(bob, aliceJid, 'hi'))).securityContext.cleartextSignalsFrom).toEqual(expected)
  }, 30_000)

  it.each(['contact', 'own account'])('does not take a device for text-only once its OMEMO 2 listing is withheld (%s)', async (owner) => {
    const alice = await ready(aliceJid)
    const sibling = await ready(aliceJid, alice.network)
    const bob = await ready(bobJid, alice.network)
    const other = await ready(bobJid, alice.network)
    expect((await send(alice, bobJid, 'hello')).cleartextSignalsFrom).toBeUndefined()
    // Fluux publishes the same key for legacy OMEMO, so a server can withhold the other list or relabel the device.
    // Bob keeps a second device, so that there is still someone to send to.
    if (owner === 'contact') await list(bob, 'omemo2', [other.id])
    else await list(alice, 'omemo2', [alice.id])
    expect((await send(alice, bobJid, 'hello again')).cleartextSignalsFrom).toBeUndefined()
    if (owner === 'contact') await list(bob, 'legacy', [other.id])
    else await list(alice, 'legacy', [alice.id])
    const relabelled = owner === 'contact' ? bob : sibling
    const [bundle] = await alice.ctx.xmpp.queryPEP(relabelled.owner, legacyBundleNode(relabelled.id))
    await relabelled.ctx.xmpp.publishPEP(legacyBundleNode(4242), bundle)
    await list(relabelled, 'legacy', owner === 'contact' ? [other.id, 4242] : [alice.id, 4242])
    expect((await send(alice, bobJid, 'once more')).cleartextSignalsFrom).toBeUndefined()
  }, 30_000)

  it('does not take its own device for text-only when its OMEMO 2 listing is withheld', async () => {
    const alice = await ready(aliceJid)
    await ready(bobJid, alice.network)
    await list(alice, 'omemo2', [])
    expect((await send(alice, bobJid, 'hello')).cleartextSignalsFrom).toBeUndefined()
  }, 30_000)

  it('keeps an uninterrupted OMEMO 2 listing when only the legacy listing returns', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    await send(alice, bobJid, 'Before the legacy withdrawal')
    await alice.plugin.setIdentityTrust(bobJid, String(bob.id), 'verified')
    await list(bob, 'legacy', [])
    await list(bob, 'legacy', [bob.id])
    const [row] = await alice.plugin.listPeerIdentities(bobJid)
    expect(row).toMatchObject({ version: 'omemo2', trust: 'verified', usedForEncryption: true })
  })

  describe('a device whose OMEMO 2 listing disappears', () => {
    async function downgraded(owner: 'contact' | 'own account' = 'contact') {
      const alice = await ready(aliceJid)
      const sibling = await ready(aliceJid, alice.network)
      const bob = await ready(bobJid, alice.network)
      const device = owner === 'contact' ? bob : sibling
      await send(alice, bobJid, 'hello')
      await alice.plugin.setIdentityTrust(device.owner, String(device.id), 'verified')
      const hide = () => list(device, 'omemo2', owner === 'contact' ? [] : [alice.id])
      await hide()
      const row = async () => (await alice.plugin.listPeerIdentities(device.owner)).find(({ deviceId }) => deviceId === device.id)!
      return { alice, sibling, bob, device, hide, row }
    }

    it('receives nothing over legacy OMEMO and says why', async () => {
      const { alice, row } = await downgraded()
      await expect(send(alice, bobJid, 'secret')).rejects.toMatchObject({ code: 'omemo-protocol-downgrade' })
      expect(await row()).toMatchObject({ trust: 'verified', version: 'legacy', usedForEncryption: false, notUsedReason: 'protocol-downgrade' })
      expect((await row()).allowedDecisions).toContain('accept-downgrade')
      expect(await alice.plugin.checkAttachmentEligibility(bobJid)).toEqual({ status: 'unresolved', code: 'omemo-protocol-downgrade' })
      expect(await alice.plugin.getPeerTrust(bobJid)).toBe('untrusted')
    }, 30_000)

    it('is left out for our own device while the contact still receives', async () => {
      const { alice, sibling, row } = await downgraded('own account')
      const sent = await send(alice, bobJid, 'secret')
      expect(sent.additionalStanzaElements).toBeUndefined()
      expect(parseEncrypted(dataToElement(sent.stanzaElement)).keys.map(({ rid }) => rid)).not.toContain(sibling.id)
      expect(await row()).toMatchObject({ usedForEncryption: false, notUsedReason: 'protocol-downgrade' })
    }, 30_000)

    it('is recognised by its key when the server lists it under another id', async () => {
      const alice = await ready(aliceJid)
      const bob = await ready(bobJid, alice.network)
      await send(alice, bobJid, 'hello')
      const [bundle] = await alice.ctx.xmpp.queryPEP(bobJid, legacyBundleNode(bob.id))
      await bob.ctx.xmpp.publishPEP(legacyBundleNode(4242), bundle)
      await list(bob, 'omemo2', [])
      await list(bob, 'legacy', [4242])
      await expect(send(alice, bobJid, 'secret')).rejects.toMatchObject({ code: 'omemo-protocol-downgrade' })
    }, 30_000)

    it('receives again without a decision once OMEMO 2 is listed again', async () => {
      const { alice, bob, row } = await downgraded()
      await expect(send(alice, bobJid, 'secret')).rejects.toMatchObject({ code: 'omemo-protocol-downgrade' })
      await list(bob, 'omemo2', [bob.id])
      expect((await send(alice, bobJid, 'back')).stanzaElement.attrs.xmlns).toBe(NS_OMEMO)
      expect(await row()).toMatchObject({ trust: 'verified', usedForEncryption: true })
    }, 30_000)

    it('receives over legacy OMEMO only after the user accepts it, and until OMEMO 2 returns', async () => {
      const { alice, bob, hide, row } = await downgraded()
      for (const decision of ['tofu', 'verified'] as const) {
        await alice.plugin.setIdentityTrust(bobJid, (await row()).id, decision)
        await expect(send(alice, bobJid, 'secret')).rejects.toMatchObject({ code: 'omemo-protocol-downgrade' })
      }
      await alice.plugin.setIdentityTrust(bobJid, (await row()).id, 'accept-downgrade')
      const sent = await send(alice, bobJid, 'accepted')
      expect(sent.stanzaElement.attrs.xmlns).toBe(NS_LEGACY_OMEMO)
      // The user now treats it as a legacy device, which can only react and retract in cleartext.
      expect(sent.cleartextSignalsFrom).toEqual([bobJid])
      expect(await row()).toMatchObject({ trust: 'verified', usedForEncryption: true })
      expect((await row()).allowedDecisions).not.toContain('accept-downgrade')
      await list(bob, 'omemo2', [bob.id])
      await send(alice, bobJid, 'back')
      await hide()
      await expect(send(alice, bobJid, 'secret')).rejects.toMatchObject({ code: 'omemo-protocol-downgrade' })
    }, 30_000)

    it('does not lift a refusal when the downgrade is accepted', async () => {
      const { alice, row } = await downgraded()
      await alice.plugin.setIdentityTrust(bobJid, (await row()).id, 'untrusted')
      expect(await row()).toMatchObject({ notUsedReason: 'distrusted' })
      expect((await row()).allowedDecisions).not.toContain('accept-downgrade')
      await alice.plugin.setIdentityTrust(bobJid, (await row()).id, 'accept-downgrade')
      await alice.plugin.setIdentityTrust(bobJid, (await row()).id, 'verified')
      await expect(send(alice, bobJid, 'secret')).rejects.toMatchObject({ code: 'omemo-protocol-downgrade' })
    }, 30_000)

    it('is known from an OMEMO 2 message it sent, even if that list was always hidden from us', async () => {
      const alice = await ready(aliceJid)
      const bob = await ready(bobJid, alice.network)
      const sent = await send(bob, aliceJid, 'hi')
      await list(bob, 'omemo2', [])
      expect((await alice.plugin.listPeerIdentities(bobJid))[0]).toMatchObject({ version: 'legacy', usedForEncryption: true })
      const envelope = await alice.plugin.selectInboundEnvelope([sent.stanzaElement, ...sent.additionalStanzaElements ?? []])
      expect((await alice.plugin.decrypt(await alice.plugin.openConversation(direct(bobJid)), requireClaim(alice.plugin, envelope))).status).toBe('ok')
      await expect(send(alice, bobJid, 'secret')).rejects.toMatchObject({ code: 'omemo-protocol-downgrade' })
    }, 30_000)

    it('is not assumed for a device that only ever used legacy OMEMO', async () => {
      const alice = await ready(aliceJid)
      await ready(bobJid, alice.network, 'legacy only')
      expect((await send(alice, bobJid, 'hello')).stanzaElement.attrs.xmlns).toBe(NS_LEGACY_OMEMO)
      expect((await alice.plugin.listPeerIdentities(bobJid))[0]).toMatchObject({ usedForEncryption: true })
    }, 30_000)
  })

  it('ignores a legacy device added to the list of a contact whose device is verified', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    await setVerified(alice.ctx.storage, bobJid, bob.id, bob.identity.fingerprint)
    const added = await ready(bobJid, alice.network)
    await list(bob, 'omemo2', [bob.id])
    expect(await fetchDeviceList(alice.ctx.xmpp, bobJid, 'legacy')).toContain(added.id)
    expect((await send(alice, bobJid, 'hello')).cleartextSignalsFrom).toBeUndefined()
  }, 30_000)

  it('does not ask for an outer correction marker on an ordinary message', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    await list(bob, 'omemo2', [])
    expect((await send(alice, bobJid, 'hello')).needsOuterCorrection).toBeUndefined()
  })

  it('delivers once to each selected version, including a legacy sibling carbon and consumed archive replay', async () => {
    const alice = await ready(aliceJid)
    const sibling = await ready(aliceJid, alice.network, 'legacy only')
    const bob = await ready(bobJid, alice.network)
    const bobPhone = await ready(bobJid, alice.network, 'legacy only')
    const message = 'I left the tickets at reception.'
    const sent = await send(alice, bobJid, message)
    expect(sent.stanzaElement.attrs.xmlns).toBe(NS_OMEMO)
    expect(sent.additionalStanzaElements).toHaveLength(1)
    const legacy = sent.additionalStanzaElements![0]
    expect(parseEncrypted(dataToElement(sent.stanzaElement)).keys.map((key) => key.rid)).toEqual([bob.id])
    expect(parseLegacyEncrypted(dataToElement(legacy), bobJid, bobPhone.id).keys.map((key) => key.rid))
      .toEqual([bobPhone.id, sibling.id])
    expect(JSON.stringify(sent)).not.toContain(message)
    for (const [receiver, peer, selfOutgoing, expectedNamespace] of [
      [bob, aliceJid, false, NS_OMEMO], [bobPhone, aliceJid, false, NS_LEGACY_OMEMO],
      [sibling, bobJid, true, NS_LEGACY_OMEMO],
    ] as const) {
      const addressed = await receiver.plugin.selectInboundEnvelope([sent.stanzaElement, legacy])
      expect(addressed.attrs.xmlns).toBe(expectedNamespace)
      const handle = await receiver.plugin.openConversation(direct(peer))
      const claim = requireClaim(receiver.plugin, addressed)
      const inbound = await receiver.plugin.decrypt(handle, claim, { isSelfOutgoing: selfOutgoing })
      expect(body(inbound.plaintext)).toBe(message)
      expect(inbound.securityContext.authenticatedDevice?.fingerprint).toBe(alice.identity.fingerprint)
      if (expectedNamespace === NS_LEGACY_OMEMO) {
        expect((await receiver.plugin.decryptArchive(handle, claim, { isSelfOutgoing: selfOutgoing })).status).toBe('control-message')
      }
    }
  })

  it('identifies archive-first legacy content without consuming the live exchange (FLM-1870)', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    await list(bob, 'omemo2', [])
    const message = 'I left the tickets at reception.'
    const sent = await send(alice, bobJid, message)
    const claim = requireClaim(bob.plugin, sent.stanzaElement)
    const handle = await bob.plugin.openConversation(direct(aliceJid))

    const archived = await bob.plugin.decryptArchive(handle, claim)
    const delivered = await bob.plugin.decrypt(handle, claim)
    expect(body(archived.plaintext)).toBe(message)
    expect(body(delivered.plaintext)).toBe(message)
    expect(archived.securityContext.legacyReplayKey).toMatch(/^[A-Za-z0-9+/]{43}=$/)
    expect(delivered.securityContext.legacyReplayKey).toBe(archived.securityContext.legacyReplayKey)
    const consumed = await bob.plugin.decryptArchive(handle, claim)
    expect(consumed).toMatchObject({ status: 'control-message', securityContext: {
      legacyReplayCandidate: archived.securityContext.legacyReplayKey,
    } })
    expect(consumed.securityContext).not.toHaveProperty('legacyReplayKey')

    const next = await send(alice, bobJid, message)
    const received = await bob.plugin.decrypt(handle, requireClaim(bob.plugin, next.stanzaElement))
    expect(body(received.plaintext)).toBe(message)
    expect(received.securityContext.legacyReplayKey).not.toBe(archived.securityContext.legacyReplayKey)
  })

  it('authenticates a legacy key transport without manufacturing a message', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    const sibling = await ready(aliceJid, alice.network)
    const reference = await OmemoAccount.create(new PluginStorageOmemoStore(bob.ctx.storage), rng)
    const [item] = await alice.ctx.xmpp.queryPEP(aliceJid, legacyBundleNode(alice.id))
    await reference.processBundle(aliceJid, alice.id, parseLegacyBundle(dataToElement(item.payload)), { protocol: 'legacy' })
    const transport = await reference.encrypt([{ jid: aliceJid, deviceIds: [alice.id] }], new Uint8Array(), { protocol: 'legacy' })
    const payload = requireClaim(alice.plugin, elementToData(buildLegacyEncrypted(transport)))
    const result = await alice.plugin.decrypt(await alice.plugin.openConversation(direct(bobJid)), payload)
    const archived = await sibling.plugin.decryptArchive(await sibling.plugin.openConversation(direct(bobJid)), payload)
    expect(archived.status).toBe('control-message')
    expect(archived.plaintext).toBeUndefined()
    expect(result).toMatchObject({ status: 'control-message', senderDevice: { jid: bobJid, deviceId: String(bob.id) } })
    expect(result.plaintext).toBeUndefined()
  })

  it('holds a replacement modern key after first authenticating the same device on legacy', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    await bob.ctx.xmpp.retractPEP(bundlesNode(), String(bob.id))
    const [listed] = await alice.plugin.listPeerIdentities(bobJid)
    expect(listed).toMatchObject({ deviceId: bob.id, version: 'omemo2', fingerprint: '' })

    const reference = await OmemoAccount.create(new PluginStorageOmemoStore(bob.ctx.storage), rng)
    const [aliceBundle] = await alice.ctx.xmpp.queryPEP(aliceJid, legacyBundleNode(alice.id))
    await reference.processBundle(aliceJid, alice.id, parseLegacyBundle(dataToElement(aliceBundle.payload)), { protocol: 'legacy' })
    const message = 'I left your book at the front desk.'
    const inbound = await reference.encrypt([{ jid: aliceJid, deviceIds: [alice.id] }], new TextEncoder().encode(message), { protocol: 'legacy' })
    const claim = requireClaim(alice.plugin, elementToData(buildLegacyEncrypted(inbound)))
    const result = await alice.plugin.decrypt(await alice.plugin.openConversation(direct(bobJid)), claim)
    expect(body(result.plaintext)).toBe(message)
    const [original] = await alice.plugin.listPeerIdentities(bobJid)
    expect(original).toMatchObject({ fingerprint: bob.identity.fingerprint, version: 'omemo2' })
    await alice.plugin.setIdentityTrust(bobJid, original.id, 'untrusted')

    const replacement = await ready(bobJid, alice.network)
    const bundles = await bob.ctx.xmpp.queryPEP(bobJid, bundlesNode())
    const bundle = bundles.find((item) => item.id === String(replacement.id))!
    await bob.ctx.xmpp.publishPEP(bundlesNode(), { ...bundle, id: String(bob.id) })
    await list(bob, 'omemo2', [bob.id])
    await list(bob, 'legacy', [bob.id])
    const [held] = await alice.plugin.listPeerIdentities(bobJid)
    expect(held).toMatchObject({ fingerprint: replacement.identity.fingerprint, notUsedReason: 'awaiting-decision' })
    await expect(send(alice, bobJid, 'I can pick it up tomorrow.')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    await alice.plugin.setIdentityTrust(bobJid, held.id, 'tofu')
    expect(parseEncrypted(dataToElement((await send(alice, bobJid, 'I can pick it up tomorrow.')).stanzaElement))
      .keys.map(({ rid }) => rid)).toEqual([bob.id])

    await list(bob, 'omemo2', [])
    const [returned] = await alice.plugin.listPeerIdentities(bobJid)
    expect(returned).toMatchObject({ fingerprint: bob.identity.fingerprint, version: 'legacy', trust: 'untrusted' })
  })

  // FLM-1201 part 5: a failed read is not an authoritative departure.
  it('preserves verified trust but does not advertise an eligible key after a denied list read', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    const [original] = await alice.plugin.listPeerIdentities(bobJid)
    await alice.plugin.setIdentityTrust(bobJid, original.id, 'verified')
    const xmpp = alice.ctx.xmpp
    const query = xmpp.queryPEP.bind(xmpp)
    xmpp.queryPEP = (owner, node, maxItems, options) => {
      if (owner === bobJid && node === devicesNode()) return Promise.reject(new Error('not-allowed'))
      return query(owner, node, maxItems, options)
    }

    const unavailable = await alice.plugin.readPeerIdentities(bobJid)
    expect(unavailable).toMatchObject({ listUnavailable: true, identities: [{
      id: original.id, fingerprint: bob.identity.fingerprint, trust: 'verified', usedForEncryption: false,
    }] })
    expect(unavailable.identities[0].inactiveSince).toBeUndefined()
    expect(unavailable.identities[0].notUsedReason).toBeUndefined()
    await expect(send(alice, bobJid, 'The library opens again on Tuesday.')).rejects.toMatchObject({ code: 'omemo-device-list-unavailable' })

    xmpp.queryPEP = query
    expect((await alice.plugin.listPeerIdentities(bobJid))[0]).toMatchObject({
      id: original.id, trust: 'verified', usedForEncryption: true,
    })
  })

  it('distinguishes unconfirmed and confirmed departures after a denied list read (FLM-1201 part 5)', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    await setVerified(alice.ctx.storage, bobJid, bob.id, bob.identity.fingerprint)
    const xmpp = alice.ctx.xmpp
    const query = xmpp.queryPEP.bind(xmpp)
    const denied: typeof query = (owner, node, ...args) =>
      owner === bobJid && (node === devicesNode() || node === NS_LEGACY_DEVICELIST)
        ? Promise.reject(new Error('not-allowed')) : query(owner, node, ...args)

    xmpp.queryPEP = denied
    const unconfirmed = await alice.plugin.readPeerIdentities(bobJid)
    expect(unconfirmed).toMatchObject({ listUnavailable: true, identities: [{
      deviceId: bob.id, fingerprint: bob.identity.fingerprint, trust: 'verified', usedForEncryption: false,
    }] })
    expect(unconfirmed.identities[0].inactiveSince).toBeUndefined()
    expect(unconfirmed.identities[0].notUsedReason).toBeUndefined()

    xmpp.queryPEP = query
    expect((await alice.plugin.readPeerIdentities(bobJid)).identities[0].usedForEncryption).toBe(true)
    await list(bob, 'omemo2', [])
    await list(bob, 'legacy', [])
    const [departed] = (await alice.plugin.readPeerIdentities(bobJid)).identities
    expect(departed).toMatchObject({ inactiveSince: expect.any(Number), trust: 'verified' })
    xmpp.queryPEP = denied
    expect(await alice.plugin.readPeerIdentities(bobJid)).toEqual({ listUnavailable: true, identities: [departed] })
  })

  it('does not reactivate an inactive legacy device from a stale addition when confirmation fails', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    await list(bob, 'omemo2', [])
    const [active] = await alice.plugin.listPeerIdentities(bobJid)
    await alice.plugin.setIdentityTrust(bobJid, active.id, 'verified')
    const [addition] = await alice.ctx.xmpp.queryPEP(bobJid, NS_LEGACY_DEVICELIST)
    await list(bob, 'legacy', [])
    const [inactive] = await alice.plugin.listPeerIdentities(bobJid)
    expect(inactive.inactiveSince).toBeDefined()

    const query = alice.ctx.xmpp.queryPEP
    alice.ctx.xmpp.queryPEP = (owner, node, count, options) => {
      if (owner === bobJid && node === NS_LEGACY_DEVICELIST) throw new Error('unavailable')
      return query(owner, node, count, options)
    }
    const notified = new Promise<void>(resolve => {
      alice.ctx.reportPeerIdentitiesChanged = peer => { if (peer === bobJid) resolve() }
    })
    const callbacks = alice.network.subs.get(`${bobJid} ${NS_LEGACY_DEVICELIST}`)!
    for (const deliver of callbacks) deliver(addition)
    await notified
    expect(await alice.plugin.readPeerIdentities(bobJid)).toMatchObject({
      listUnavailable: true, identities: [inactive],
    })
    await expect(send(alice, bobJid, 'Still absent')).rejects.toMatchObject({ code: 'omemo-device-list-unavailable' })
    alice.ctx.xmpp.queryPEP = query
    await expect(send(alice, bobJid, 'Confirmed absent')).rejects.toMatchObject({ code: 'omemo-no-active-devices' })
  })

  it('retains a refusal when a key moves lists and marks it Inactive only after its last departure', async () => {
    const alice = await ready(aliceJid)
    const bob = await ready(bobJid, alice.network)
    const [initial] = await alice.plugin.listPeerIdentities(bobJid)
    await alice.plugin.setIdentityTrust(bobJid, initial.id, 'untrusted')
    await list(bob, 'omemo2', [])
    const [moved] = await alice.plugin.listPeerIdentities(bobJid)
    expect(moved).toMatchObject({ id: initial.id, fingerprint: initial.fingerprint, version: 'legacy', trust: 'untrusted' })
    expect(moved.inactiveSince).toBeUndefined()
    await expect(send(alice, bobJid, 'Please keep this private.')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
    await list(bob, 'legacy', [])
    const [departed] = await alice.plugin.listPeerIdentities(bobJid)
    expect(departed).toMatchObject({ fingerprint: initial.fingerprint, trust: 'untrusted', inactiveSince: expect.any(Number) })
    await list(bob, 'legacy', [bob.id])
    const [returned] = await alice.plugin.listPeerIdentities(bobJid)
    expect(returned).toMatchObject({ fingerprint: initial.fingerprint, trust: 'untrusted', version: 'legacy' })
    expect(returned.inactiveSince).toBeUndefined()
    const reassigned = bob.id === 2147483647 ? 1 : bob.id + 1
    const [bundle] = await bob.ctx.xmpp.queryPEP(bobJid, legacyBundleNode(bob.id))
    await bob.ctx.xmpp.publishPEP(legacyBundleNode(reassigned), bundle)
    await list(bob, 'legacy', [reassigned])
    const [alias] = await alice.plugin.listPeerIdentities(bobJid)
    expect(alias).toMatchObject({ deviceId: reassigned, fingerprint: initial.fingerprint, trust: 'untrusted' })
    await expect(send(alice, bobJid, 'Please keep this private.')).rejects.toMatchObject({ code: 'omemo-no-trusted-devices' })
  })
})
