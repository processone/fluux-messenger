import { describe, expect, it, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { E2EEManager } from './E2EEManager'
import { InMemoryStorageBackend } from './PluginStorage'
import { dataToElement } from './stanzaAdapter'
import { SasCheck } from '../modules/SasCheck'
import type { ModuleDependencies } from '../modules/BaseModule'
import type {
  BareJID,
  ConversationHandle,
  ConversationTarget,
  E2EEPlugin,
  PeerIdentity,
  PluginContext,
  TrustState,
  VerificationFlow,
  XMLElementData,
  XMPPPrimitives,
} from './types'
import type { SasSession } from './SasExchange'

// Source: FLM-2145's plan, "a two-client SDK journey": two managers, each behind a SasCheck module,
// exchanging real stanzas. The manager records nothing; the app records after the people agree.

const FP_ALICE = 'AAAA1111'.repeat(5)
const FP_BOB = 'BBBB2222'.repeat(5)

class KeyPlugin implements E2EEPlugin {
  readonly descriptor = {
    id: 'openpgp',
    displayName: 'OpenPGP',
    securityLevel: 30,
    features: { forwardSecrecy: false, postCompromiseSecurity: false, multiDevice: true, groupChat: false, asynchronous: true, deniability: false },
  }
  readonly decisions: Array<[string, string, string]> = []
  constructor(private readonly own: string, private readonly peers: Record<string, { id: string; fingerprint: string }>) {}
  async init(_ctx: PluginContext): Promise<void> {}
  async shutdown(): Promise<void> {}
  async ensureIdentity() { return { fingerprint: this.own } }
  async getOwnFingerprint() { return this.own }
  async probePeer() { return { supported: true, ttl: 60 } }
  async openConversation(target: ConversationTarget): Promise<ConversationHandle> { return { protocolId: 'openpgp', state: { target } } }
  async closeConversation(): Promise<void> {}
  async encrypt(): Promise<never> { throw new Error('unused') }
  async decrypt(): Promise<never> { throw new Error('unused') }
  getVerificationMethods() { return [] }
  async startVerification(): Promise<VerificationFlow> { throw new Error('unused') }
  async getPeerTrust(): Promise<TrustState> { return 'unknown' }
  async getDeviceTrust(): Promise<TrustState> { return 'unknown' }
  tryClaimInbound(): null { return null }
  async listPeerIdentities(peer: BareJID): Promise<PeerIdentity[]> {
    const key = this.peers[peer]
    return key
      ? [{ id: key.id, fingerprint: key.fingerprint, trust: 'unknown', usedForEncryption: true, allowedDecisions: ['verified'] }]
      : []
  }
  async setIdentityTrust(peer: BareJID, id: string, decision: string): Promise<void> { this.decisions.push([peer, id, decision]) }
}

async function client(own: string, full: string, plugin: KeyPlugin, deliver: (from: string, data: XMLElementData) => void) {
  const xmpp: XMPPPrimitives = {
    sendStanza: async (data) => deliver(full, data),
    queryDisco: async () => ({ features: [], identities: [] }),
    publishPEP: async () => {},
    retractPEP: async () => {},
    deletePEP: async () => {},
    queryPEP: async () => [],
    subscribePEP: () => ({ unsubscribe: () => {} }),
  }
  const manager = new E2EEManager({
    storage: new InMemoryStorageBackend(),
    xmpp,
    account: { jid: own },
    getFullJid: () => full,
    isContact: () => true,
  })
  await manager.register(plugin)
  const module = new SasCheck({ getE2EEManager: () => manager } as unknown as ModuleDependencies)
  return { manager, module, plugin, full }
}

describe('live key check between two clients', () => {
  async function twoClients() {
    const clients: Record<string, Awaited<ReturnType<typeof client>>> = {}
    const wire: XMLElementData[] = []
    const deliver = (from: string, data: XMLElementData) => {
      wire.push(data)
      const to = data.attrs.to
      const target = Object.values(clients).filter((c) => c.full === to || (!to.includes('/') && c.full.startsWith(`${to}/`)))
      for (const c of target) {
        const stanza = dataToElement({ ...data, attrs: { ...data.attrs, from } })
        c.module.handle(stanza)
      }
    }
    const alicePlugin = new KeyPlugin(FP_ALICE, { 'bob@example.com': { id: 'bob-key', fingerprint: FP_BOB } })
    const bobPlugin = new KeyPlugin(FP_BOB, { 'alice@example.com': { id: 'alice-key', fingerprint: FP_ALICE } })
    clients.alice = await client('alice@example.com', 'alice@example.com/phone', alicePlugin, deliver)
    clients.bob = await client('bob@example.com', 'bob@example.com/laptop', bobPlugin, deliver)
    return { alice: clients.alice, bob: clients.bob, wire }
  }

  it('shows both people the same code, and records nothing by itself', async () => {
    const { alice, bob, wire } = await twoClients()
    const aliceSessions: SasSession[] = []
    const bobSessions: SasSession[] = []
    alice.manager.onSasSession((s) => aliceSessions.push(s))
    bob.manager.onSasSession((s) => bobSessions.push(s))
    const incoming = new Promise<SasSession>((resolve) => bob.manager.onSasRequest(resolve))

    const started = await alice.manager.startSasCheck('openpgp', 'bob@example.com')
    const request = await incoming
    expect(request).toMatchObject({ id: started.id, peer: 'alice@example.com', peerIdentityId: 'alice-key' })
    await bob.manager.acceptSasCheck('alice@example.com', request.id)
    await vi.waitFor(() => {
      expect(aliceSessions.at(-1)?.state).toBe('code')
      expect(bobSessions.at(-1)?.state).toBe('code')
    })

    const a = aliceSessions.at(-1)!
    const b = bobSessions.at(-1)!
    expect(a.code!.mine).toBe(b.code!.theirs)
    expect(a.code!.theirs).toBe(b.code!.mine)
    expect(alice.plugin.decisions).toEqual([])
    expect(bob.plugin.decisions).toEqual([])

    // The app, once the people agree, records through the manager with the session's identity id.
    await alice.manager.setIdentityTrust('openpgp', a.peer, a.peerIdentityId, 'verified')
    expect(alice.plugin.decisions).toEqual([['bob@example.com', 'bob-key', 'verified']])
    alice.manager.releaseSasCheck(a.peer, a.id)

    expect(wire.map((s) => (s.children[0] as XMLElementData).attrs.type)).toEqual(['request', 'answer', 'open'])
    expect(wire.every((s) => s.attrs.type === 'headline')).toBe(true)
  })

  it('leaves a request from a non-matching key unanswered by the app and ends it with no decision', async () => {
    const { alice, bob } = await twoClients()
    const requests: SasSession[] = []
    bob.manager.onSasRequest((s) => requests.push(s))
    // Bob's plugin does not list the key this stanza names.
    bob.module.handle(
      xml('message', { type: 'headline', from: 'alice@example.com/phone' },
        xml('sas-mca', { xmlns: 'urn:xmpp:fluux:sas-mca:0', type: 'request', sid: 'a'.repeat(32), fingerprint: 'DDDD4444'.repeat(5), commitment: 'b'.repeat(64) })),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests).toEqual([])
    expect(bob.plugin.decisions).toEqual([])
    expect(alice.manager.getSasCheck('bob@example.com')).toBeNull()
  })
})
