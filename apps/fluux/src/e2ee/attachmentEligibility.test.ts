// @vitest-environment node
// Intent: OMEMO roadmap session 02. Use the app's send preference with both real plugins.
import { E2EEManager, InMemoryStorageBackend, serializePayloadEnvelope } from '@fluux/sdk'
import { NS_FLUUX_VERIFICATION_SETS, xml } from '@fluux/sdk/xmpp'
import { OmemoPlugin } from '@fluux/omemo-plugin'
import { clearSessionPassphrase, setSessionPassphrase } from '@fluux/openpgp-plugin'
import { WebOpenPGPPlugin } from '@fluux/openpgp-plugin/web'
import { expect, it, vi } from 'vitest'
import { publishDeviceList } from '../../../../packages/omemo-plugin/src/pep'
import { createMockPluginContext, seedPeer, type MockNetwork } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { installOmemoProtocolPreference, OMEMO_ID } from './omemoProtocolPreference'

async function account(jid: string, network?: MockNetwork) {
  const { ctx, net } = createMockPluginContext(jid, network)
  ctx.xmpp.queryDisco = async () => ({
    identities: [{ category: 'pubsub', type: 'pep' }],
    features: [{ var: 'http://jabber.org/protocol/pubsub' }, { var: 'http://jabber.org/protocol/pubsub#publish-options' }],
  })
  const manager = new E2EEManager({ xmpp: ctx.xmpp, account: ctx.account, storage: new InMemoryStorageBackend() })
  const pgp = new WebOpenPGPPlugin()
  await manager.register(pgp)
  const omemo = new OmemoPlugin()
  await manager.register(omemo)
  return { manager, omemo, pgp, net, xmpp: ctx.xmpp }
}

it('checks verified OpenPGP rather than a legacy OMEMO route unless explicitly overridden', async () => {
  const target = { kind: 'direct', peer: 'robin@example.org' } as const
  const sender = await account('camille@example.org')
  const peer = await account(target.peer, sender.net)
  const replacement = await account(target.peer)
  setSessionPassphrase('disposable test session passphrase')
  try {
    await sender.pgp.ensureIdentity()
    await peer.pgp.ensureIdentity()
    await peer.omemo.ensureIdentity()
    await publishDeviceList(peer.xmpp, [])
    installOmemoProtocolPreference(sender.manager, () => true)
    const query = sender.xmpp.queryPEP
    const metadata = vi.spyOn(sender.xmpp, 'queryPEP').mockImplementation(async (jid, node, ...options) => {
      if (jid === target.peer && node === publicKeys) throw new Error('PEP unavailable')
      return query(jid, node, ...options)
    })
    await expect.soft(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'unresolved' })
    sender.manager.setPinnedStrategy(target, OMEMO_ID)
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({
      status: 'unsupported', code: 'omemo-legacy-text-only',
    })
    sender.manager.setPinnedStrategy(target, null)
    metadata.mockRestore()
    await sender.pgp.probePeer(target.peer)
    const [identity] = await sender.pgp.listPeerIdentities(target.peer)
    await sender.pgp.setIdentityTrust(target.peer, identity.id, 'verified')
    const pgpEncrypt = vi.spyOn(sender.pgp, 'encrypt')

    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'supported' })
    expect(pgpEncrypt).not.toHaveBeenCalled()
    expect(await sender.omemo.getLocalDeviceId()).toBeNull()
    const attachment = serializePayloadEnvelope([xml('x', { xmlns: 'jabber:x:oob' },
      xml('url', {}, 'https://uploads.example.org/agenda.pdf'))])
    const encrypted = await sender.manager.encryptOutbound(target, new TextEncoder().encode(attachment))
    expect(encrypted?.payload.stanzaElement.name).toBe('openpgp')

    const [original] = await query(target.peer, publicKeys, 1)
    const { fingerprint } = await replacement.pgp.ensureIdentity()
    const bundleNode = `${publicKeys}:${fingerprint.toUpperCase()}`
    const [bundle] = await replacement.xmpp.queryPEP(target.peer, bundleNode, 1)
    const [changed] = await replacement.xmpp.queryPEP(target.peer, publicKeys, 1)
    seedPeer(sender.net, target.peer, bundleNode, bundle.payload, bundle.id)
    seedPeer(sender.net, target.peer, publicKeys, changed.payload, changed.id)
    await expect.soft(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'unresolved' })
    expect(await sender.manager.selectStrategy(target)).toBe(sender.pgp)
    seedPeer(sender.net, target.peer, publicKeys, original.payload, original.id)

    sender.manager.invalidateCapability(target.peer, OMEMO_ID)
    const probeOmemo = sender.omemo.probePeer.bind(sender.omemo)
    vi.spyOn(sender.omemo, 'probePeer').mockImplementationOnce(async (jid) => {
      await sender.pgp.setIdentityTrust(target.peer, identity.id, 'tofu')
      return probeOmemo(jid)
    })
    await expect.soft(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({
      status: 'unsupported', code: 'omemo-legacy-text-only',
    })
    expect(await sender.manager.selectStrategy(target)).toBe(sender.omemo)
    await sender.pgp.setIdentityTrust(target.peer, identity.id, 'verified')
    clearSessionPassphrase()
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({
      status: 'unresolved', code: 'key-locked',
    })

    sender.manager.setPinnedStrategy(target, OMEMO_ID)
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({
      status: 'unsupported', code: 'omemo-legacy-text-only',
    })
    sender.manager.setForcedPlaintext(target, true)
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({
      status: 'not-encrypted', reason: 'forced-plaintext',
    })
  } finally {
    await Promise.all([sender.manager.shutdown(), peer.manager.shutdown(), replacement.manager.shutdown()])
    clearSessionPassphrase()
  }
}, 15_000)

const openPgpId = 'openpgp'
const publicKeys = 'urn:xmpp:openpgp:0:public-keys'

it('discards an automatic no-route snapshot when a key arrives during OMEMO discovery', async () => {
  const target = { kind: 'direct', peer: 'robin@notification.example.org' } as const
  const sender = await account('camille@notification.example.org')
  const peer = await account(target.peer, sender.net)
  setSessionPassphrase('disposable test session passphrase')
  try {
    const probe = sender.omemo.probePeer.bind(sender.omemo)
    vi.spyOn(sender.omemo, 'probePeer').mockImplementationOnce(async (jid) => {
      await peer.pgp.ensureIdentity()
      sender.manager.notifyPeerKeysChanged(target.peer, openPgpId)
      return probe(jid)
    })
    const eligibility = await sender.manager.checkAttachmentEligibility(target)
    expect(await sender.manager.selectStrategy(target)).toBe(sender.pgp)
    expect(eligibility).toEqual({ status: 'unresolved' })
  } finally {
    await Promise.all([sender.manager.shutdown(), peer.manager.shutdown()])
    clearSessionPassphrase()
  }
})

it.each(['automatic', 'pinned'])('does not save or publish a newly discovered OpenPGP hold during %s selection', async (selection) => {
  const target = { kind: 'direct', peer: `robin@${selection}.example.org` } as const
  setSessionPassphrase('disposable test session passphrase')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const sender = await account(`camille@${selection}.example.org`)
  const peer = await account(target.peer, sender.net)
  const sibling = await account(target.peer)
  try {
    const body = serializePayloadEnvelope([xml('body', {}, 'The schedule is ready.')])
    await sender.manager.encryptOutbound(target, new TextEncoder().encode(body))
    const [trusted] = await sender.pgp.listPeerIdentities(target.peer)
    let markPublished!: () => void
    const verified = new Promise<void>((resolve) => { markPublished = resolve })
    const publishPeer = sender.xmpp.publishPEP
    const setupPublish = vi.spyOn(sender.xmpp, 'publishPEP').mockImplementation(async (node, ...args) => {
      await publishPeer(node, ...args)
      if (node === NS_FLUUX_VERIFICATION_SETS) markPublished()
    })
    await sender.pgp.setIdentityTrust(target.peer, trusted.id, 'verified')
    await vi.runOnlyPendingTimersAsync()
    await verified
    setupPublish.mockRestore()
    const { fingerprint } = await sibling.pgp.ensureIdentity()
    const bundleNode = `${publicKeys}:${fingerprint.toUpperCase()}`
    const [bundle] = await sibling.xmpp.queryPEP(target.peer, bundleNode, 1)
    const [additional] = await sibling.xmpp.queryPEP(target.peer, publicKeys, 1)
    const [original] = await peer.xmpp.queryPEP(target.peer, publicKeys, 1)
    await peer.xmpp.publishPEP(bundleNode, bundle)
    await peer.xmpp.publishPEP(publicKeys, {
      ...original, payload: { ...original.payload, children: [...original.payload.children, ...additional.payload.children] },
    })

    await sender.manager.unregister(openPgpId)
    const pgp = new WebOpenPGPPlugin()
    await sender.manager.register(pgp)
    if (selection === 'pinned') sender.manager.setPinnedStrategy(target, openPgpId)
    await vi.runOnlyPendingTimersAsync()
    const publish = vi.spyOn(sender.xmpp, 'publishPEP')
    const query = vi.spyOn(sender.xmpp, 'queryPEP')
    expect(Object.values(pgp.getKeyDecisions(target.peer))).toEqual(['verified'])
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'supported' })
    await vi.runOnlyPendingTimersAsync()
    expect(query).toHaveBeenCalledWith(target.peer, bundleNode, 1)
    expect(Object.values(pgp.getKeyDecisions(target.peer))).toEqual(['verified'])
    expect(publish.mock.calls.length).toBe(0)

    expect(await sender.manager.encryptOutbound(target, new TextEncoder().encode(body))).not.toBeNull()
    expect(Object.values(pgp.getKeyDecisions(target.peer)).sort()).toEqual(['held', 'verified'])
  } finally {
    await Promise.all([sender.manager.shutdown(), peer.manager.shutdown(), sibling.manager.shutdown()])
    clearSessionPassphrase()
    vi.useRealTimers()
  }
}, 15_000)

it('reports unreadable OpenPGP discovery as unresolved even after an ordinary negative probe', async () => {
  const target = { kind: 'direct', peer: 'robin@unavailable.example.org' } as const
  const sender = await account('camille@unavailable.example.org')
  const peer = await account(target.peer, sender.net)
  setSessionPassphrase('disposable test session passphrase')
  try {
    await sender.manager.unregister(OMEMO_ID)
    await sender.pgp.ensureIdentity()
    await peer.pgp.ensureIdentity()
    const query = sender.xmpp.queryPEP
    const unreadable = vi.spyOn(sender.xmpp, 'queryPEP').mockImplementation(async (peer, node, ...options) => {
      if (peer === target.peer && node === publicKeys) throw new Error('PEP unavailable')
      return query(peer, node, ...options)
    })
    expect(await sender.manager.selectStrategy(target)).toBeNull()
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'unresolved' })
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'unresolved' })
    expect(unreadable).toHaveBeenCalledWith(target.peer, publicKeys, 1, { strict: true })
    unreadable.mockImplementation(query)
    await expect.soft(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'unresolved' })
    expect(await sender.manager.selectStrategy(target)).toBeNull()
    sender.manager.invalidateCapability(target.peer, openPgpId)
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'supported' })

    unreadable.mockImplementation(async (peer, node, ...options) => peer === target.peer && node === publicKeys
      ? [{ id: 'current', payload: { name: 'public-key-list', attrs: { xmlns: 'urn:xmpp:openpgp:0' }, children: [] } }]
      : query(peer, node, ...options))
    await expect.soft(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({ status: 'unresolved' })
    unreadable.mockImplementation(async (peer, node, ...options) => {
      if (peer === target.peer && node === publicKeys) {
        throw Object.assign(new Error('item-not-found'), { name: 'StanzaError', condition: 'item-not-found' })
      }
      return query(peer, node, ...options)
    })
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({
      status: 'not-encrypted', reason: 'no-strategy',
    })
  } finally {
    await Promise.all([sender.manager.shutdown(), peer.manager.shutdown()])
    clearSessionPassphrase()
  }
})
