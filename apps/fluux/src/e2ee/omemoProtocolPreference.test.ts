import { afterEach, expect, it, vi } from 'vitest'
import { E2EEManager, InMemoryStorageBackend, type PeerIdentity, type OutboundEncryptionOptions } from '@fluux/sdk'
import { DummyPlaintextPlugin } from '../../../../packages/fluux-sdk/src/core/e2ee/DummyPlaintextPlugin'
import { createMockPluginContext } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { dismissProtocolSwitch, installOmemoProtocolPreference, OMEMO_ID, recordProtocolSelection } from './omemoProtocolPreference'

class AvailableMethod extends DummyPlaintextPlugin {
  declare readonly descriptor: DummyPlaintextPlugin['descriptor']
  devices: PeerIdentity[] = []

  constructor(id: string, securityLevel: number) {
    super()
    this.descriptor = { ...this.descriptor, id, securityLevel }
  }

  async listPeerIdentities() { return this.devices }
  override encrypt(handle: Parameters<DummyPlaintextPlugin['encrypt']>[0], plaintext: Uint8Array, _options?: OutboundEncryptionOptions) {
    return super.encrypt(handle, plaintext)
  }
}

afterEach(() => localStorage.clear())

it('pins OMEMO over an unverified OpenPGP key, but keeps verified OpenPGP until an OMEMO device is verified', async () => {
  // FLM-1201 protocol_choice=omemo-except-verified, including a one-time notice of a change.
  const account = 'camille@example.org'
  const target = { kind: 'direct' as const, peer: 'robin@example.org' }
  const { ctx } = createMockPluginContext(account)
  const manager = new E2EEManager({ xmpp: ctx.xmpp, account: ctx.account, storage: new InMemoryStorageBackend() })
  const pgp = new AvailableMethod('openpgp', 100)
  const omemo = new AvailableMethod(OMEMO_ID, 80)
  const key = `fluux:encryption-method:${JSON.stringify([account, target.peer])}`
  installOmemoProtocolPreference(manager, () => true)
  await manager.register(pgp)
  const baseline = await manager.selectStrategy(target)
  expect(baseline).toBe(pgp)
  expect(localStorage.getItem(key)).toBeNull()
  recordProtocolSelection(account, target.peer, baseline!.descriptor.id)
  await manager.register(omemo)
  expect(await manager.selectStrategy(target)).toBe(omemo)
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({ current: 'openpgp' })
  pgp.devices = [
    { id: 'existing', fingerprint: 'cd'.repeat(32), trust: 'verified', usedForEncryption: true, allowedDecisions: ['untrusted'] },
    { id: 'new', fingerprint: '1c'.repeat(32), trust: 'unknown', usedForEncryption: false, allowedDecisions: ['tofu'] },
  ]
  expect(await manager.selectStrategy(target)).toBe(pgp)
  const list = vi.spyOn(omemo, 'listPeerIdentities').mockRejectedValueOnce(new Error('Sealed identities unavailable'))
  expect(await manager.selectStrategy(target)).toBe(pgp)
  list.mockRestore()
  const verified = { id: '1099', fingerprint: '1a'.repeat(32), trust: 'verified', usedForEncryption: true, allowedDecisions: ['untrusted'] } as const
  omemo.devices = [{ ...verified, allowedDecisions: ['untrusted'] }]
  const chosen = await manager.selectStrategy(target)
  expect(chosen).toBe(omemo)
  const encrypt = vi.spyOn(omemo, 'encrypt')
  await manager.encryptOutbound(target, new TextEncoder().encode('Meeting notes'))
  expect(encrypt.mock.calls[0]?.[2]).toMatchObject({ requireVerifiedRecipient: true })
  recordProtocolSelection(account, target.peer, chosen!.descriptor.id)
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({ current: 'omemo:2', previous: 'openpgp' })
  dismissProtocolSwitch(account, target.peer)
  recordProtocolSelection(account, target.peer, chosen!.descriptor.id)
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({ current: 'omemo:2' })
  omemo.devices = [{ ...verified, usedForEncryption: false, allowedDecisions: ['untrusted'] }]
  expect(await manager.selectStrategy(target)).toBe(pgp)
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({ current: 'omemo:2' })
})
