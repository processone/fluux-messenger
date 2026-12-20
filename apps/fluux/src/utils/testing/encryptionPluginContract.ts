import { afterEach, describe, expect, it } from 'vitest'
import {
  E2EEManager,
  InMemoryStorageBackend,
  isE2EEPluginError,
  parsePayloadEnvelope,
  serializePayloadEnvelope,
  type E2EEPlugin,
  type VerificationMethod,
} from '@fluux/sdk'
import { xml } from '@fluux/sdk/xmpp'
import {
  createMockPluginContext,
  newMockNetwork,
} from '../../../../../packages/omemo-plugin/src/testing/MockPluginContext'

const aliceJid = 'alice@example.test'
const bobJid = 'bob@example.test'
const toBob = { kind: 'direct', peer: bobJid } as const
const toAlice = { kind: 'direct', peer: aliceJid } as const

interface ContractFixture {
  create: () => E2EEPlugin
  interactiveMethods: readonly VerificationMethod['id'][]
  retiredMethodIds?: readonly VerificationMethod['id'][]
  peerIdentityTrust?: true
  ownFingerprint?: true
  selfSealing?: true
  attachmentEligibility?: 'direct-check' | 'probe'
  probeVerification?: true
}

/** Session P2: exercise the public contract without inspecting plugin state or network node names. */
export function describeEncryptionPluginContract(name: string, setup: () => ContractFixture) {
  describe(`${name} SDK plugin contract`, () => {
    const hosts = new Set<E2EEManager>()
    const observe = (scenario: string, reading: Record<string, unknown>) => {
      if (process.env.FLUUX_PLUGIN_CONTRACT_TRANSCRIPT === '1') {
        console.info(JSON.stringify({ adapter: name, scenario, ...reading }))
      }
    }

    afterEach(async () => {
      const closed = await Promise.allSettled([...hosts].map(host => host.shutdown()))
      hosts.clear()
      const errors = closed.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, 'Conformance hosts could not shut down')
    })

    function session(fixture: ContractFixture, net = newMockNetwork()) {
      async function start(jid: string, storage = new InMemoryStorageBackend()) {
        const plugin = fixture.create()
        const { ctx } = createMockPluginContext(jid, net)
        const host = new E2EEManager({
          account: { jid }, storage,
          xmpp: {
            ...ctx.xmpp,
            queryDisco: async () => ({
              features: [{ var: 'http://jabber.org/protocol/pubsub' }],
              identities: [{ category: 'pubsub', type: 'pep' }],
            }),
          },
        })
        hosts.add(host)
        await host.register(plugin)
        const identity = await plugin.ensureIdentity()
        return { host, storage, plugin, identity, id: plugin.descriptor.id }
      }
      return { net, start }
    }

    async function peerIdentities(host: E2EEManager, id: string) {
      const group = (await host.listPeerIdentities(bobJid)).find(group => group.protocolId === id)
      return group?.identities.map(({ id, fingerprint, trust }) => ({ id, fingerprint, trust })) ?? []
    }

    async function peerIdentity(host: E2EEManager, id: string) {
      const group = (await host.listPeerIdentities(bobJid)).find(group => group.protocolId === id)
      expect(group?.identities).toHaveLength(1)
      return group!.identities[0]
    }

    it('advertises only implemented flows and rejects unknown and retired methods without changing trust', async () => {
      const fixture = setup()
      const { start } = session(fixture)
      const alice = await start(aliceJid)
      await start(bobJid)
      const { plugin } = alice
      const methods = plugin.getVerificationMethods()
      expect(methods.map(method => method.id).sort()).toEqual([...fixture.interactiveMethods].sort())
      const before = await peerIdentities(alice.host, alice.id)
      if (fixture.peerIdentityTrust) expect(before).not.toHaveLength(0)
      const peerTrust = await plugin.getPeerTrust(bobJid)
      for (const id of ['outside-the-advertised-methods', ...fixture.retiredMethodIds ?? []]) {
        const rejected = await plugin.startVerification(bobJid, {
          id, displayName: 'Unadvertised method',
        }).then(() => null, (error: unknown) => error)
        if (!isE2EEPluginError(rejected)) throw new Error(`Unadvertised method ${id} did not reject with an E2EEPluginError`, { cause: rejected })
        expect(rejected).toMatchObject({ kind: 'permanent', code: 'verification-method-unsupported' })
        const after = await peerIdentities(alice.host, alice.id)
        expect(after).toEqual(before)
        expect(await plugin.getPeerTrust(bobJid)).toBe(peerTrust)
        observe('verification-discovery', {
          methods: methods.map(method => method.id), requested: id, rejection: rejected.code,
          trustBefore: before.map(row => row.trust), trustAfter: after.map(row => row.trust),
        })
      }
      for (const method of methods) {
        const flow = await plugin.startVerification(bobJid, method)
        try {
          expect(flow.method.id).toBe(method.id)
          expect(flow.result).toBeInstanceOf(Promise)
        } finally {
          await flow.cancel()
        }
      }
    }, 30_000)

    it('registers, discovers a published identity, and releases host subscriptions on shutdown', async () => {
      const { net, start } = session(setup())
      const alice = await start(aliceJid)
      expect(alice.host.getPlugin(alice.id)).toBe(alice.plugin)
      expect(alice.identity.fingerprint).not.toBe('')
      expect((await alice.plugin.ensureIdentity()).fingerprint).toBe(alice.identity.fingerprint)
      const absent = await alice.plugin.probePeer(bobJid)
      expect(absent.supported).toBe(false)
      expect(absent.ttl).toBeGreaterThanOrEqual(0)
      const bob = await start(bobJid)
      const available = await bob.plugin.probePeer(aliceJid)
      expect(available.supported).toBe(true)
      expect(available.ttl).toBeGreaterThanOrEqual(0)
      await alice.host.shutdown()
      await bob.host.shutdown()
      hosts.delete(alice.host)
      hosts.delete(bob.host)
      const registeredAfterShutdown = [alice, bob].filter(({ host, id }) => host.getPlugin(id) !== null).length
      const liveSubscriptions = [...net.subs.values()].flat().length
      expect(registeredAfterShutdown).toBe(0)
      expect(liveSubscriptions).toBe(0)
      observe('lifecycle-and-discovery', {
        absent: absent.supported, available: available.supported, ttl: available.ttl,
        registeredAfterShutdown, liveSubscriptions,
      })
    }, 30_000)

    it('opens opaque handles for a direct conversation and round-trips a payload', async () => {
      const { start } = session(setup())
      const alice = await start(aliceJid)
      const bob = await start(bobJid)
      const send = await alice.plugin.openConversation(toBob)
      try {
        const receive = await bob.plugin.openConversation(toAlice)
        try {
          expect(send.protocolId).toBe(alice.id)
          expect(receive.protocolId).toBe(bob.id)
          const text = 'Could you check the revised meeting notes?'
          const bytes = new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, text)]))
          const payload = await alice.plugin.encrypt(send, bytes)
          expect(payload.protocolId).toBe(alice.id)
          const claimed = bob.plugin.tryClaimInbound(payload.stanzaElement)
          expect(claimed).not.toBeNull()
          const decrypted = await bob.plugin.decrypt(receive, claimed!)
          expect(decrypted.securityContext.protocolId).toBe(bob.id)
          const parsed = parsePayloadEnvelope(new TextDecoder().decode(decrypted.plaintext))
          const received = parsed?.find(item => item.name === 'body')?.text()
          expect(received).toBe(text)
          observe('conversation', { sendingHandle: send.protocolId, receivingHandle: receive.protocolId, received })
        } finally {
          await bob.plugin.closeConversation(receive)
        }
      } finally {
        await alice.plugin.closeConversation(send)
      }
    }, 30_000)

    it('restores its identity and exercises the declared trust and optional operation profiles', async () => {
      const fixture = setup()
      const { net, start } = session(fixture)
      const bob = await start(bobJid)
      // Neither restart can recover Alice's decision from synced trust.
      const peerPublications = structuredClone(net.nodes)
      const isolatedSession = () => session(fixture, {
        ...newMockNetwork(), nodes: structuredClone(peerPublications),
      })
      const alice = await start(aliceJid)
      const { plugin, host, id } = alice
      if (fixture.selfSealing) {
        const sealState = plugin.selfSealState?.()
        expect(sealState).toBe('ready')
        const text = 'Reminder: update the meeting notes.'
        const armored = await plugin.sealToSelf!(text)
        const opened = await plugin.openFromSelf!(armored)
        expect(opened).toBe(text)
        observe('self-sealing', { sealState, opened })
      }
      const ownFingerprint = fixture.ownFingerprint ? await bob.host.getOwnFingerprint(id) : undefined
      if (fixture.ownFingerprint) expect(ownFingerprint?.toLowerCase()).toBe(bob.identity.fingerprint.toLowerCase())
      const row = fixture.peerIdentityTrust ? await peerIdentity(host, id) : undefined
      if (row && fixture.ownFingerprint) expect(row.fingerprint.toLowerCase()).toBe(ownFingerprint?.toLowerCase())

      async function checkAttachment(verified: boolean) {
        const before = await peerIdentities(host, id)
        if (fixture.attachmentEligibility === 'direct-check') {
          const result = await plugin.checkAttachmentEligibility?.(bobJid, { requireVerifiedRecipient: true })
          expect(result?.status).toBe(verified ? 'supported' : 'unresolved')
          observe('attachment-check', { verified, result })
        } else if (fixture.attachmentEligibility === 'probe') {
          const probe = await plugin.probeAttachmentPeer?.(bobJid)
          expect(probe).toMatchObject({ supported: true, incomplete: false })
          const verifiedRecipient = probe?.hasVerifiedRecipient?.()
          if (fixture.probeVerification) expect(verifiedRecipient).toBe(verified)
          const result = await probe?.check()
          expect(result).toEqual({ status: 'supported' })
          observe('attachment-probe', { verified, verifiedRecipient, result })
        } else return
        const after = await peerIdentities(host, id)
        expect(after).toEqual(before)
        observe('attachment-trust', { verified, before: before.map(row => row.trust), after: after.map(row => row.trust) })
      }

      await checkAttachment(false)
      if (row) {
        expect(row.trust).not.toBe('verified')
        expect(row.allowedDecisions).toContain('verified')
        await host.setIdentityTrust(id, bobJid, row.id, 'verified')
        const decided = await peerIdentity(host, id)
        expect(decided).toMatchObject({ id: row.id, trust: 'verified' })
        observe('host-fingerprint-comparison', {
          fingerprintsMatch: fixture.ownFingerprint ? row.fingerprint.toLowerCase() === ownFingerprint?.toLowerCase() : undefined,
          initialTrust: row.trust, recordedTrust: decided.trust,
        })
        await checkAttachment(true)
      }

      await host.shutdown()
      hosts.delete(host)
      const restored = await isolatedSession().start(aliceJid, alice.storage)
      expect(restored.identity.fingerprint).toBe(alice.identity.fingerprint)
      if (row) {
        const saved = await peerIdentity(restored.host, id)
        expect(saved).toMatchObject({ id: row.id, fingerprint: row.fingerprint, trust: 'verified' })
        const fresh = await isolatedSession().start(aliceJid)
        const isolated = await peerIdentity(fresh.host, id)
        expect(isolated).toMatchObject({ id: row.id, fingerprint: row.fingerprint, trust: row.trust })
        observe('storage-isolation', {
          identityRestored: restored.identity.fingerprint === alice.identity.fingerprint,
          samePeerIdentity: isolated.id === saved.id && isolated.fingerprint === saved.fingerprint,
          restoredTrust: saved.trust, freshTrust: isolated.trust,
        })
      }
    }, 30_000)
  })
}
