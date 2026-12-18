import { afterEach, expect, it } from 'vitest'
import { E2EEManager, InMemoryStorageBackend, type PeerIdentity, type TrustState } from '@fluux/sdk'
import { DummyPlaintextPlugin } from '../../../../packages/fluux-sdk/src/core/e2ee/DummyPlaintextPlugin'
import { createMockPluginContext } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { dismissProtocolSwitch, installOmemoProtocolPreference, OMEMO_ID } from './omemoProtocolPreference'

class AvailableMethod extends DummyPlaintextPlugin {
  declare readonly descriptor: DummyPlaintextPlugin['descriptor']
  trust: TrustState = 'tofu'
  devices: PeerIdentity[] = []

  constructor(id: string, securityLevel: number) {
    super()
    this.descriptor = { ...this.descriptor, id, securityLevel }
  }

  override async getPeerTrust() { return this.trust }
  async listPeerIdentities() { return this.devices }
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
  await manager.register(pgp)
  await manager.register(omemo)
  installOmemoProtocolPreference(manager, () => true)
  expect(await manager.selectStrategy(target)).toBe(omemo)
  pgp.trust = 'verified'
  expect(await manager.selectStrategy(target)).toBe(pgp)
  omemo.trust = 'untrusted'
  omemo.devices = [
    { id: '832', fingerprint: 'cd'.repeat(32), trust: 'untrusted', usedForEncryption: false, allowedDecisions: ['tofu'] },
    { id: '1099', fingerprint: '1a'.repeat(32), trust: 'verified', usedForEncryption: true, allowedDecisions: ['untrusted'] },
  ]
  expect(await manager.selectStrategy(target)).toBe(omemo)
  const key = `fluux:encryption-method:${JSON.stringify([account, target.peer])}`
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({ current: 'omemo:2', previous: 'openpgp' })
  dismissProtocolSwitch(account, target.peer)
  expect(await manager.selectStrategy(target)).toBe(omemo)
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({ current: 'omemo:2' })
})
