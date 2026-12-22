import {
  buildAesgcmUri, encryptFile, decryptFile, parseAesgcmUri,
  E2EEManager, InMemoryStorageBackend, createPluginStorage, parsePayloadEnvelope, serializePayloadEnvelope, type XMLElementData,
} from '@fluux/sdk'
import { xml } from '@xmpp/client'
import { describe, expect, it, vi } from 'vitest'
import { OmemoPlugin, OMEMO_PLUGIN_ID } from './OmemoPlugin'
import type { OwnerTrust } from './deviceTrust'
import { NS_LEGACY_DEVICELIST, NS_LEGACY_OMEMO, NS_OMEMO } from './namespaces'
import { publishDeviceList } from './pep'
import { createMockPluginContext, withoutOmemo2, type MockNetwork } from './testing/MockPluginContext'

const alice = 'alice@example.org'
const bob = 'bob@example.org'
const direct = { kind: 'direct', peer: bob } as const
const payload = (...children: ReturnType<typeof xml>[]) => new TextEncoder().encode(serializePayloadEnvelope(children))
const unencryptedOob = payload(xml('body', {}, 'Meeting agenda'), xml('x', { xmlns: 'jabber:x:oob' },
  xml('url', {}, 'https://uploads.example.org/agenda.pdf')))
const deviceTrust = async (storage: ReturnType<typeof createPluginStorage>): Promise<OwnerTrust['keys']> => {
  const bytes = await storage.get(`device-trust/2/${bob}`)
  return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as OwnerTrust).keys : {}
}

async function device(jid: string, network?: MockNetwork, publish = true, legacyOnly = false) {
  const { ctx, net, publishes } = createMockPluginContext(jid, network)
  if (legacyOnly) withoutOmemo2(ctx)
  const sendStanza = vi.spyOn(ctx.xmpp, 'sendStanza')
  const storage = new InMemoryStorageBackend()
  const manager = new E2EEManager({ xmpp: ctx.xmpp, account: ctx.account, storage })
  const plugin = new OmemoPlugin()
  await manager.register(plugin)
  const identity = publish ? await plugin.ensureIdentity() : undefined
  return { xmpp: ctx.xmpp, manager, plugin, backend: storage, storage: createPluginStorage(storage, `e2ee/${OMEMO_PLUGIN_ID}`),
    net, publishes, sendStanza, id: Number(identity?.devices?.[0]?.deviceId) }
}

async function recoveredText(receiver: Awaited<ReturnType<typeof device>>, envelope: XMLElementData) {
  const result = await receiver.manager.decryptInbound(envelope, { kind: 'direct', peer: alice })
  return result?.plaintext && parsePayloadEnvelope(new TextDecoder().decode(result.plaintext))?.[0]?.text()
}

describe('direct attachment eligibility', () => {
  it.each(['legacy', 'mixed', 'sibling'])('delivers the same encrypted file through %s routes', async (scenario) => {
    const sender = await device(alice)
    const modern = scenario === 'legacy' ? undefined : await device(bob, sender.net)
    const own = scenario === 'sibling'
    const legacy = await device(own ? alice : bob, sender.net, true, true)
    const bytes = new TextEncoder().encode('private file')
    const encrypted = await encryptFile(bytes)
    const httpsUrl = 'https://uploads.example.org/123.bin?a=1&b=2'
    const uri = buildAesgcmUri({ httpsUrl, ...encrypted })
    const file = payload(xml('body', {}, httpsUrl), xml('x', { xmlns: 'jabber:x:oob' }, xml('url', {}, uri)),
      xml('file', { xmlns: 'urn:xmpp:file:metadata:0' }, xml('name', {}, 'agenda.pdf')))
    const result = await sender.manager.encryptOutbound(direct, file)
    const envelopes = [result!.payload.stanzaElement, ...(result!.payload.additionalStanzaElements ?? [])]
    expect(envelopes).toHaveLength(modern ? 2 : 1)
    for (const secret of [httpsUrl, 'agenda.pdf', 'aesgcm://', uri.split('#')[1]]) {
      expect(JSON.stringify(envelopes)).not.toContain(secret)
    }
    for (const receiver of [legacy, ...(modern ? [modern] : [])]) {
      const version = receiver === legacy ? NS_LEGACY_OMEMO : NS_OMEMO
      const envelope = envelopes.find(({ attrs }) => attrs.xmlns === version)!
      const decrypted = await receiver.manager.decryptInbound(envelope, { kind: 'direct', peer: alice })
      const parts = parsePayloadEnvelope(new TextDecoder().decode(decrypted!.plaintext))!
      expect(parts[0].text()).toBe(httpsUrl)
      const received = parts.find(el => el.is('x', 'jabber:x:oob'))!.getChildText('url')!
      expect(received).toBe(uri)
      const { key, iv } = parseAesgcmUri(received)
      expect(await decryptFile(encrypted.ciphertext, key, iv)).toEqual(bytes)
      expect(parts.find(el => el.name === 'file')?.getChildText('name')).toBe(receiver === modern ? 'agenda.pdf' : undefined)
    }
    if (!own && modern) {
      const row = (await sender.plugin.listPeerIdentities(bob)).find(({ deviceId }) => deviceId === legacy.id)!
      await sender.plugin.setIdentityTrust(bob, row.id, 'untrusted')
      const next = await sender.manager.encryptOutbound(direct, file)
      expect(next!.payload.stanzaElement.attrs.xmlns).toBe(NS_OMEMO)
      expect(next!.payload.additionalStanzaElements).toBeUndefined()
    }
  })

  it.each(['legacy', 'mixed', 'modern'])('encrypts the caption once on %s routes', async scenario => {
    const sender = await device(alice)
    const modern = scenario !== 'legacy' ? await device(bob, sender.net) : undefined
    const legacy = scenario !== 'modern' ? await device(bob, sender.net) : undefined
    if (legacy) await publishDeviceList(legacy.xmpp, modern ? [modern.id] : [])
    const url = 'https://uploads.example.org/123.bin'
    const uri = buildAesgcmUri({ httpsUrl: url, ...await encryptFile(new Uint8Array([5])) })
    const caption = 'Résumé & photos 📷\nDeuxième ligne'
    const combined = caption + '\n' + url
    const file = payload(xml('body', {}, combined), xml('x', { xmlns: 'jabber:x:oob' }, xml('url', {}, uri)))
    const sent = (await sender.manager.encryptOutbound(direct, file, { attachmentCaption: caption }))!.payload
    expect(Boolean(sent.separateCaption)).toBe(Boolean(legacy))
    for (const receiver of [modern, legacy]) {
      if (!receiver) continue
      const version = receiver === legacy ? NS_LEGACY_OMEMO : NS_OMEMO
      const read = async (item: typeof sent) => {
        const envelope = [item.stanzaElement, ...(item.additionalStanzaElements ?? [])].find(el => el.attrs.xmlns === version)!
        const result = await receiver.manager.decryptInbound(envelope, { kind: 'direct', peer: alice })
        return parsePayloadEnvelope(new TextDecoder().decode(result!.plaintext))!
      }
      const parts = await read(sent)
      expect(parts[0].text()).toBe(legacy ? url : combined)
      expect(parts[1].getChildText('url')).toBe(uri)
      if (legacy) {
        const followup = await read(sent.separateCaption!)
        expect(followup).toHaveLength(1)
        expect(followup[0].text()).toBe(caption)
      }
    }
  })

  it('supports a legacy-only contact without blocking their next text message', async () => {
    const sender = await device(alice)
    const peer = await device(bob, sender.net)
    await publishDeviceList(peer.xmpp, [])

    await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({
      status: 'supported',
    })
    const message = 'Meet at the station.'
    const result = await sender.manager.encryptOutbound(direct, payload(xml('body', {}, message)))
    expect(result?.payload.stanzaElement.attrs.xmlns).toBe(NS_LEGACY_OMEMO)
    expect(await recoveredText(peer, result!.payload.stanzaElement)).toBe(message)
  })

  it.each(['modern-only', 'dual-capable', 'own legacy sibling'])(
    'preserves ordinary OOB for %s without sending it to a legacy sibling', async (scenario) => {
      const sender = await device(alice)
      const peer = await device(bob, sender.net)
      if (scenario === 'modern-only') await peer.xmpp.retractPEP(NS_LEGACY_DEVICELIST, 'current')
      if (scenario === 'own legacy sibling') {
        await device(alice, sender.net)
        await publishDeviceList(sender.xmpp, [sender.id])
      }
      await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({ status: 'supported' })
      const result = await sender.manager.encryptOutbound(direct, unencryptedOob)
      expect(result?.payload.stanzaElement.attrs.xmlns).toBe(NS_OMEMO)
      expect(result?.payload.additionalStanzaElements).toBeUndefined()
    },
  )

  it('rejects unencrypted OOB on mixed routes but still delivers text', async () => {
    const sender = await device(alice)
    const peer = await device(bob, sender.net)
    const legacy = await device(bob, sender.net)
    await publishDeviceList(peer.xmpp, [peer.id])
    await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({
      status: 'supported',
    })
    await expect(sender.manager.encryptOutbound(direct, unencryptedOob)).rejects.toMatchObject({ code: 'omemo-legacy-text-only' })
    const message = 'The schedule is ready.'
    const { payload: sent } = (await sender.manager.encryptOutbound(direct, payload(xml('body', {}, message))))!
    const envelopes = [sent.stanzaElement, ...(sent.additionalStanzaElements ?? [])]
    const modernEnvelope = envelopes.find(({ attrs }) => attrs.xmlns === NS_OMEMO)!
    const legacyEnvelope = envelopes.find(({ attrs }) => attrs.xmlns === NS_LEGACY_OMEMO)!
    expect(await recoveredText(peer, modernEnvelope)).toBe(message)
    expect(await recoveredText(legacy, legacyEnvelope)).toBe(message)
    const row = (await sender.plugin.listPeerIdentities(bob)).find(({ deviceId }) => deviceId === legacy.id)!
    await sender.plugin.setIdentityTrust(bob, row.id, 'untrusted')
    await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({ status: 'supported' })
  })

  it('cannot use a positive snapshot for final encryption after the contact is only listed for legacy OMEMO', async () => {
    const sender = await device(alice)
    const peer = await device(bob, sender.net)
    await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({ status: 'supported' })
    await publishDeviceList(peer.xmpp, [])
    await expect(sender.manager.encryptOutbound(direct, unencryptedOob)).rejects.toMatchObject({ code: 'omemo-protocol-downgrade' })
  })

  it('distinguishes an unreadable list from a fresh list with no eligible recipient', async () => {
    const sender = await device(alice)
    const peer = await device(bob, sender.net)
    const query = sender.xmpp.queryPEP
    vi.spyOn(sender.xmpp, 'queryPEP').mockImplementation((owner, node, ...options) => {
      if (owner === bob && node === NS_LEGACY_DEVICELIST) return Promise.reject(new Error('PEP unavailable'))
      return query(owner, node, ...options)
    })
    sender.manager.setPinnedStrategy(direct, OMEMO_PLUGIN_ID)
    await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({
      status: 'unresolved', code: 'omemo-device-list-unavailable',
    })
    vi.mocked(sender.xmpp.queryPEP).mockRestore()
    const [row] = await sender.plugin.listPeerIdentities(bob)
    await sender.plugin.setIdentityTrust(bob, row.id, 'untrusted')
    expect(row.deviceId).toBe(peer.id)
    await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({
      status: 'unresolved', code: 'omemo-no-trusted-devices',
    })
  })

  it('discards an in-flight result when the account manager is shut down', async () => {
    const sender = await device(alice)
    const peer = await device(bob, sender.net)
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    let releaseRead!: () => void
    const resume = new Promise<void>((resolve) => { releaseRead = resolve })
    const query = sender.xmpp.queryPEP
    vi.spyOn(sender.xmpp, 'queryPEP').mockImplementation(async (owner, node, ...options) => {
      if (owner === bob && node === NS_LEGACY_DEVICELIST) {
        markEntered()
        await resume
      }
      return query(owner, node, ...options)
    })
    const old = sender.manager.checkAttachmentEligibility(direct)
    await entered
    await sender.manager.shutdown()
    releaseRead()
    expect(await old).toMatchObject({ status: 'unresolved' })
    const next = await device('charlie@example.org', peer.net)
    await expect(next.manager.checkAttachmentEligibility(direct)).resolves.toEqual({ status: 'supported' })
  })

  it.each(['automatic', 'pinned'])('does not start discovery after shutdown interrupts a %s check', async (selection) => {
    const sender = await device(alice, undefined, false)
    await device(bob, sender.net)
    if (selection === 'pinned') sender.manager.setPinnedStrategy(direct, OMEMO_PLUGIN_ID)
    const readKey = selection === 'pinned' ? 'identity' : `device-trust/2/${bob}`
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    let releaseRead!: () => void
    const resume = new Promise<void>((resolve) => { releaseRead = resolve })
    const get = sender.backend.get.bind(sender.backend)
    vi.spyOn(sender.backend, 'get').mockImplementation(async (key) => {
      if (key.endsWith(`\u0000${readKey}`)) {
        markEntered()
        await resume
      }
      return get(key)
    })
    const query = vi.spyOn(sender.xmpp, 'queryPEP')
    const subscribe = vi.spyOn(sender.xmpp, 'subscribePEP')
    const pending = sender.manager.checkAttachmentEligibility(direct)
    await entered
    const closed = sender.manager.shutdown()
    releaseRead()
    await closed
    expect(await pending).toEqual({ status: 'unresolved' })
    expect(query).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('checks a cold sender and a sender with an existing session without sending or accepting keys', async () => {
    const sender = await device(alice, undefined, false)
    const peer = await device(bob, sender.net)
    const sessions = async () => Promise.all((await sender.storage.list('session/'))
      .sort().map(async (key) => [key, await sender.storage.get(key)]))

    await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({ status: 'supported' })
    expect(await sender.plugin.getLocalDeviceId()).toBeNull()
    expect(await sessions()).toEqual([])
    expect(await deviceTrust(sender.storage)).toEqual({})
    expect(sender.publishes).toEqual([])
    expect(sender.sendStanza).not.toHaveBeenCalled()

    const message = 'Meet at the station.'
    const result = await sender.manager.encryptOutbound(direct, payload(xml('body', {}, message)))
    expect(await recoveredText(peer, result!.payload.stanzaElement)).toBe(message)
    await sender.plugin.getPeerTrust(bob)
    const established = await sessions()
    expect(established).toHaveLength(1)
    const decisions = await deviceTrust(sender.storage)
    expect(Object.values(decisions)).toEqual([{ decision: 'tofu', by: 'blind-trust' }])
    await expect(sender.manager.checkAttachmentEligibility(direct)).resolves.toEqual({ status: 'supported' })
    expect(await sessions()).toEqual(established)
    expect(await deviceTrust(sender.storage)).toEqual(decisions)
  })
})
