import { describe, expect, it, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { E2EEManager } from './E2EEManager'
import { InMemoryStorageBackend } from './PluginStorage'
import { dataToElement } from './stanzaAdapter'
import { SasCheck } from '../modules/SasCheck'
import type { ModuleDependencies } from '../modules/BaseModule'
import type { XMLElementData, XMPPPrimitives } from './types'
import type { SasSession } from './SasExchange'
import { FP_ALICE, FP_BOB, KeyPlugin, type ListedKey } from './SasCheck.testHelpers'

// Source: FLM-2145's plan, "a two-client SDK journey": two managers, each behind a SasCheck module,
// exchanging real stanzas. The manager records nothing; the app records after the people agree.

const FP_RELAY = 'CCCC3333'.repeat(5)
const ALICE = 'alice@example.com'
const BOB = 'bob@example.com'

async function client(own: string, full: string, plugins: KeyPlugin[], deliver: (from: string, data: XMLElementData) => void) {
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
  for (const plugin of plugins) await manager.register(plugin)
  const module = new SasCheck({ getE2EEManager: () => manager } as unknown as ModuleDependencies)
  const sessions: SasSession[] = []
  const requests: SasSession[] = []
  manager.onSasSession((s) => sessions.push(s))
  manager.onSasRequest((s) => requests.push(s))
  return { manager, module, plugin: plugins[0], full, sessions, requests }
}

interface Options {
  /** What a relay does to a stanza in transit: return the stanza to deliver, or null to drop it. */
  relay?: (data: XMLElementData) => XMLElementData | null
  aliceListsBob?: ListedKey
  bobListsAlice?: ListedKey
  bobExtraPlugins?: KeyPlugin[]
}

async function twoClients(options: Options = {}) {
  const clients: Record<string, Awaited<ReturnType<typeof client>>> = {}
  const wire: XMLElementData[] = []
  const deliver = (from: string, data: XMLElementData) => {
    wire.push(data)
    const relayed = options.relay ? options.relay(data) : data
    if (!relayed) return
    const to = relayed.attrs.to
    const target = Object.values(clients).filter((c) => c.full === to || (!to.includes('/') && c.full.startsWith(`${to}/`)))
    for (const c of target) c.module.handle(dataToElement({ ...relayed, attrs: { ...relayed.attrs, from } }))
  }
  const alicePlugin = new KeyPlugin(FP_ALICE, { [BOB]: options.aliceListsBob ?? { id: 'bob-key', fingerprint: FP_BOB } })
  const bobPlugin = new KeyPlugin(FP_BOB, { [ALICE]: options.bobListsAlice ?? { id: 'alice-key', fingerprint: FP_ALICE } })
  clients.alice = await client(ALICE, `${ALICE}/phone`, [alicePlugin], deliver)
  clients.bob = await client(BOB, `${BOB}/laptop`, [bobPlugin, ...(options.bobExtraPlugins ?? [])], deliver)
  return { alice: clients.alice, bob: clients.bob, wire }
}

const moveTypes = (wire: XMLElementData[]) => wire.map((s) => (s.children[0] as XMLElementData).attrs.type)
const swapFingerprint = (type: string, fingerprint: string) => (data: XMLElementData): XMLElementData => {
  const el = data.children[0] as XMLElementData
  return el.attrs.type === type ? { ...data, children: [{ ...el, attrs: { ...el.attrs, fingerprint } }, ...data.children.slice(1)] } : data
}

describe('live key check between two clients', () => {
  it('shows both people the same code, and records nothing by itself', async () => {
    const { alice, bob, wire } = await twoClients()
    const started = await alice.manager.startSasCheck('openpgp', BOB)
    await vi.waitFor(() => expect(bob.requests).toHaveLength(1))
    expect(bob.requests[0]).toMatchObject({ id: started.id, peer: ALICE, peerIdentityId: 'alice-key' })
    await bob.manager.acceptSasCheck(ALICE, started.id)
    await vi.waitFor(() => {
      expect(alice.sessions.at(-1)?.state).toBe('code')
      expect(bob.sessions.at(-1)?.state).toBe('code')
    })

    const a = alice.sessions.at(-1)!
    const b = bob.sessions.at(-1)!
    expect(a.code!.mine).toBe(b.code!.theirs)
    expect(a.code!.theirs).toBe(b.code!.mine)
    expect(alice.plugin.decisions).toEqual([])
    expect(bob.plugin.decisions).toEqual([])

    // The app, once the people agree, records through the manager with the session's identity id.
    await alice.manager.setIdentityTrust('openpgp', a.peer, a.peerIdentityId, 'verified')
    expect(alice.plugin.decisions).toEqual([[BOB, 'bob-key', 'verified']])
    alice.manager.releaseSasCheck(a.peer, a.id)

    expect(moveTypes(wire)).toEqual(['request', 'answer', 'open'])
    expect(wire.every((s) => s.attrs.type === 'headline')).toBe(true)
  })

  it('refuses a check against a protocol other than OpenPGP', async () => {
    const { alice } = await twoClients()
    await expect(alice.manager.startSasCheck('omemo:2', BOB)).rejects.toMatchObject({ code: 'unsupported-protocol' })
  })

  describe('a relay that alters a key', () => {
    it('is refused by Bob before any code when it puts a key in the request he does not see announced', async () => {
      const { alice, bob, wire } = await twoClients({ relay: swapFingerprint('request', FP_RELAY) })
      await alice.manager.startSasCheck('openpgp', BOB)
      await vi.waitFor(() => expect(wire).toHaveLength(2))
      expect(wire[1].attrs.to).toBe(`${ALICE}/phone`)
      expect((wire[1].children[0] as XMLElementData).attrs).toMatchObject({ type: 'cancel', reason: 'unannounced-key' })
      // Bob's refusal is automatic, so Alice keeps waiting for another device of his.
      expect(alice.sessions.at(-1)).toMatchObject({ state: 'requested' })
      expect(bob.requests).toEqual([])
      expect(bob.sessions).toEqual([])
      expect(alice.plugin.decisions).toEqual([])
      expect(bob.plugin.decisions).toEqual([])
    })

    it('is refused by Alice before any code when it puts a key in the answer she does not see announced', async () => {
      const { alice, bob, wire } = await twoClients({ relay: swapFingerprint('answer', FP_RELAY) })
      const { id } = await alice.manager.startSasCheck('openpgp', BOB)
      await vi.waitFor(() => expect(bob.requests).toHaveLength(1))
      await bob.manager.acceptSasCheck(ALICE, id)
      await vi.waitFor(() => expect(alice.sessions.at(-1)?.endReason).toBe('unannounced-key'))
      expect(alice.sessions.some((s) => s.code)).toBe(false)
      expect(moveTypes(wire)).not.toContain('open')
      expect(alice.plugin.decisions).toEqual([])
    })

    it('gives the two people different codes when the key it puts in the answer is one Alice also sees announced, and records nothing', async () => {
      const { alice, bob } = await twoClients({
        relay: swapFingerprint('answer', FP_RELAY),
        aliceListsBob: { id: 'bob-key', fingerprint: FP_RELAY },
      })
      const { id } = await alice.manager.startSasCheck('openpgp', BOB)
      await vi.waitFor(() => expect(bob.requests).toHaveLength(1))
      await bob.manager.acceptSasCheck(ALICE, id)
      await vi.waitFor(() => {
        expect(alice.sessions.at(-1)?.state).toBe('code')
        expect(bob.sessions.at(-1)?.state).toBe('code')
      })
      const a = alice.sessions.at(-1)!
      const b = bob.sessions.at(-1)!
      expect(a.code!.mine === b.code!.theirs && a.code!.theirs === b.code!.mine).toBe(false)
      expect(alice.plugin.decisions).toEqual([])
      expect(bob.plugin.decisions).toEqual([])
    })
  })

  describe('which keys count as announced', () => {
    it.each([
      ['a key the contact no longer publishes', { id: 'alice-key', fingerprint: FP_ALICE, notUsedReason: 'no-key' as const }],
      ['a key that failed validation', { id: 'alice-key', fingerprint: FP_ALICE, notUsedReason: 'invalid-key' as const }],
      ['a key with a problem', { id: 'alice-key', fingerprint: FP_ALICE, problem: { code: 'rejected', detail: '' } }],
    ])('does not surface a request for %s', async (_name, listed) => {
      const { alice, bob, wire } = await twoClients({ bobListsAlice: listed })
      await alice.manager.startSasCheck('openpgp', BOB)
      await vi.waitFor(() => expect(moveTypes(wire)).toEqual(['request', 'cancel']))
      expect(bob.requests).toEqual([])
    })

    it('does not count a device key of another protocol that happens to match', async () => {
      const omemoOnly = new KeyPlugin(FP_BOB, { [ALICE]: { id: 'alice-device', fingerprint: FP_ALICE } }, 'omemo:2')
      const { alice, bob, wire } = await twoClients({ bobListsAlice: { id: 'other', fingerprint: FP_RELAY }, bobExtraPlugins: [omemoOnly] })
      await alice.manager.startSasCheck('openpgp', BOB)
      await vi.waitFor(() => expect(moveTypes(wire)).toEqual(['request', 'cancel']))
      expect(bob.requests).toEqual([])
    })
  })

  it('does not treat a chat message that carries a move as one', async () => {
    const { bob } = await twoClients()
    const chat = xml('message', { type: 'chat', from: `${ALICE}/phone` },
      xml('sas-mca', { xmlns: 'urn:xmpp:fluux:sas-mca:0', type: 'request', sid: 'a'.repeat(32), fingerprint: FP_ALICE, commitment: 'b'.repeat(64) }))
    expect(bob.module.handle(chat)).toBe(false)
    await new Promise((r) => setTimeout(r, 20))
    expect(bob.requests).toEqual([])
  })
})
