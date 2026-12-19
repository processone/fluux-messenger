// @vitest-environment node
// Intent: OMEMO roadmap session 02. Use the app's send preference with both real plugins.
import { E2EEManager, InMemoryStorageBackend, serializePayloadEnvelope } from '@fluux/sdk'
import { xml } from '@fluux/sdk/xmpp'
import { OmemoPlugin } from '@fluux/omemo-plugin'
import { clearSessionPassphrase, setSessionPassphrase } from '@fluux/openpgp-plugin'
import { WebOpenPGPPlugin } from '@fluux/openpgp-plugin/web'
import { expect, it, vi } from 'vitest'
import { publishDeviceList } from '../../../../packages/omemo-plugin/src/pep'
import { createMockPluginContext, type MockNetwork } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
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
  setSessionPassphrase('disposable test session passphrase')
  try {
    await sender.pgp.ensureIdentity()
    await peer.pgp.ensureIdentity()
    await peer.omemo.ensureIdentity()
    await publishDeviceList(peer.xmpp, [])
    installOmemoProtocolPreference(sender.manager, () => true)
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

    sender.manager.setPinnedStrategy(target, OMEMO_ID)
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({
      status: 'unsupported', code: 'omemo-legacy-text-only',
    })
    sender.manager.setForcedPlaintext(target, true)
    await expect(sender.manager.checkAttachmentEligibility(target)).resolves.toEqual({
      status: 'not-encrypted', reason: 'forced-plaintext',
    })
  } finally {
    await Promise.all([sender.manager.shutdown(), peer.manager.shutdown()])
    clearSessionPassphrase()
  }
}, 15_000)
