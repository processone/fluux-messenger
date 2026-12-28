// Use the real Chat retry path, plugin and trust storage. Only the server and archive prefix are simulated.
import { expect, it, vi } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { MemoryStore, OmemoAccount } from '@fluux/omemo'
import { E2EEManager, InMemoryStorageBackend } from '../../fluux-sdk/src/core/e2ee'
import type { ModuleDependencies } from '../../fluux-sdk/src/core/modules/BaseModule'
import { Chat } from '../../fluux-sdk/src/core/modules/Chat'
import { MAM } from '../../fluux-sdk/src/core/modules/MAM'
import { OmemoPlugin } from '../src/OmemoPlugin'
import { NS_LEGACY_OMEMO, NS_OMEMO, bundlesNode } from '../src/namespaces'
import { addDeviceToOwnList, legacyBundleNode, publishBundle } from '../src/pep'
import { createMockPluginContext } from '../src/testing/MockPluginContext'

const own = 'alice@example.org'
const peer = 'bob@example.org'
const device = 712
const batch = ['archived', 'missing-one', 'missing-two'].map(id => ({ id, body: 'private text ' + id }))

it.each(['legacy', 'omemo2'] as const)('protects the pending suffix through %s key loss and replacement', async protocol => {
  const { ctx, net } = createMockPluginContext(own)
  const { xmpp } = createMockPluginContext(peer, net).ctx
  const bundle = async () => (await OmemoAccount.create(new MemoryStore(), n => crypto.getRandomValues(new Uint8Array(n))))
    .publishableBundleAsync(protocol)
  const storage = new InMemoryStorageBackend()
  const wire: Element[] = []
  async function open() {
    const manager = new E2EEManager({ account: ctx.account, storage, xmpp: ctx.xmpp })
    manager.setSendPolicy('opportunistic')
    const plugin = new OmemoPlugin()
    await manager.register(plugin)
    const deps: ModuleDependencies = {
      stores: null, presence: {} as ModuleDependencies['presence'],
      getCurrentJid: () => own + '/desktop', getXmpp: () => null, getE2EEManager: () => manager,
      getBurstStorage: () => storage, sendIQ: async () => xml('iq', { type: 'result' }),
      sendStanza: async (stanza, before) => { before?.(); wire.push(stanza) },
      emit() {}, emitSDK() {},
    }
    const mam = new MAM(deps)
    vi.spyOn(mam, 'archivedBurstPrefix').mockResolvedValue(1)
    const chat = new Chat(deps, mam)
    const recover = async () => chat.reconcileEncryptedBurst(peer, await chat.loadEncryptedOutbox(peer))
    return { manager, plugin, chat, recover }
  }

  await addDeviceToOwnList(xmpp, peer, device, undefined, protocol)
  await publishBundle(xmpp, device, await bundle(), protocol)
  const first = await open()
  const [original] = await first.plugin.listPeerIdentities(peer)
  await first.plugin.setIdentityTrust(peer, original.id, 'verified')
  await first.chat.saveEncryptedOutbox(peer, batch)
  await first.manager.shutdown()

  const current = await open()
  try {
    const blocked = async (error: object) => {
      await expect(current.recover()).rejects.toMatchObject(error)
      expect(wire).toHaveLength(0)
      expect(await current.chat.loadEncryptedOutbox(peer)).toEqual(batch)
      expect(await current.plugin.getStoredDeviceTrust({
        jid: peer, deviceId: String(device), fingerprint: original.fingerprint,
      })).toBe('verified')
    }
    await xmpp.deletePEP(protocol === 'legacy' ? legacyBundleNode(device) : bundlesNode())
    await blocked({ code: 'omemo-no-reachable-devices' })
    const replacement = await bundle()
    await publishBundle(xmpp, device, replacement, protocol)
    await blocked({ code: 'omemo-no-trusted-devices' })
    const [held] = await current.plugin.listPeerIdentities(peer)
    expect(held.fingerprint).not.toBe(original.fingerprint)
    expect(held.notUsedReason).toBe('awaiting-decision')
    await current.plugin.setIdentityTrust(peer, held.id, 'untrusted')
    await blocked({ code: 'omemo-no-trusted-devices' })
    await current.plugin.setIdentityTrust(peer, held.id, 'verified')
    const target = { kind: 'direct' as const, peer }
    current.manager.setForcedPlaintext(target, true)
    await blocked({ name: 'E2EEEncryptionRequiredError' })
    current.manager.setForcedPlaintext(target, false)
    expect(await current.recover()).toEqual({ archived: [batch[0].id], retried: batch.slice(1).map(row => row.id) })
    expect(wire.map(stanza => stanza.attrs.id)).toEqual(batch.slice(1).map(row => row.id))
    for (const stanza of wire) {
      expect(stanza.getChild('encrypted', protocol === 'legacy' ? NS_LEGACY_OMEMO : NS_OMEMO)?.getChild('payload')).toBeTruthy()
      for (const row of batch) expect(stanza.toString()).not.toContain(row.body)
    }
  } finally { await current.manager.shutdown() }
})
