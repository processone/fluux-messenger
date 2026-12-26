import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SasExchange,
  SasExchangeError,
  type SasAnnouncedKey,
  type SasSession,
} from './SasExchange'
import type { SasWireMessage } from './sasWire'

// Source of every case: FLM-2145's plan for the live short-code check (GitHub #611).

const FP_ALICE = 'AAAA1111'.repeat(5)
const FP_BOB = 'BBBB2222'.repeat(5)
const FP_RELAY = 'CCCC3333'.repeat(5)
const ALICE = 'alice@example.com'
const BOB = 'bob@example.com'
const PHONE = `${ALICE}/phone`
const LAPTOP = `${BOB}/laptop`
const TABLET = `${BOB}/tablet`

interface Sent { from: string; to: string; message: SasWireMessage }

/** Delivers moves like a server: a bare address reaches every device of the account, a full one reaches that device. */
class Net {
  readonly devices = new Map<string, SasExchange>()
  readonly log: Sent[] = []
  private pending: Promise<void>[] = []
  /** Return the move to deliver, or null to drop it. */
  tamper: (sent: Sent, target: string) => SasWireMessage | null = (sent) => sent.message

  add(full: string, own: { fingerprint: string; contacts: Record<string, SasAnnouncedKey[]>; isContact?: (p: string) => boolean }): SasExchange {
    const bareJid = full.split('/')[0]
    const exchange = new SasExchange({
      ownBareJid: bareJid,
      ownFullJid: () => full,
      send: async (to, message) => {
        const sent = { from: full, to, message }
        this.log.push(sent)
        const targets = to.includes('/') ? [to] : [...this.devices.keys()].filter((k) => k.startsWith(`${to}/`))
        for (const target of targets) {
          const delivered = this.tamper(sent, target)
          if (delivered) this.pending.push(this.devices.get(target)!.receive(full, delivered))
        }
      },
      ownFingerprint: async () => own.fingerprint,
      announcedKeys: async (peer) => own.contacts[peer] ?? [],
      ...(own.isContact && { isContact: own.isContact }),
    })
    this.devices.set(full, exchange)
    return exchange
  }

  async settle(): Promise<void> {
    while (this.pending.length) await Promise.all(this.pending.splice(0))
  }

  of(type: SasWireMessage['type']): Sent[] {
    return this.log.filter((s) => s.message.type === type)
  }
}

const bobKey = (fingerprint = FP_BOB): SasAnnouncedKey[] => [{ protocolId: 'openpgp', identityId: 'bob-key', fingerprint }]
const aliceKey = (fingerprint = FP_ALICE): SasAnnouncedKey[] => [{ protocolId: 'openpgp', identityId: 'alice-key', fingerprint }]

function setup(options: { bobAnnouncedToAlice?: SasAnnouncedKey[]; aliceAnnouncedToBob?: SasAnnouncedKey[]; secondBobDevice?: boolean } = {}) {
  const net = new Net()
  const alice = net.add(PHONE, { fingerprint: FP_ALICE, contacts: { [BOB]: options.bobAnnouncedToAlice ?? bobKey() } })
  const bob = net.add(LAPTOP, { fingerprint: FP_BOB, contacts: { [ALICE]: options.aliceAnnouncedToBob ?? aliceKey() } })
  const tablet = options.secondBobDevice
    ? net.add(TABLET, { fingerprint: FP_BOB, contacts: { [ALICE]: options.aliceAnnouncedToBob ?? aliceKey() } })
    : undefined
  const seen = { alice: [] as SasSession[], bob: [] as SasSession[], bobRequests: [] as SasSession[], tabletRequests: [] as SasSession[] }
  alice.onSession((s) => seen.alice.push(s))
  bob.onSession((s) => seen.bob.push(s))
  bob.onRequest((s) => seen.bobRequests.push(s))
  tablet?.onRequest((s) => seen.tabletRequests.push(s))
  return { net, alice, bob, tablet, seen }
}

const last = (list: SasSession[]): SasSession => list[list.length - 1]

describe('SasExchange', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  describe('an honest run', () => {
    it('gives both people the same eight digits, split so each reads the half the other types', async () => {
      const { net, alice, bob, seen } = setup()
      const started = await alice.start('openpgp', BOB)
      await net.settle()
      expect(seen.bobRequests).toHaveLength(1)
      expect(seen.bobRequests[0]).toMatchObject({ id: started.id, peer: ALICE, state: 'incoming', peerIdentityId: 'alice-key', peerFingerprint: FP_ALICE })

      await bob.accept(ALICE, started.id)
      await net.settle()

      const a = last(seen.alice)
      const b = last(seen.bob)
      expect(a).toMatchObject({ state: 'code', peerIdentityId: 'bob-key', peerFingerprint: FP_BOB })
      expect(b).toMatchObject({ state: 'code', peerIdentityId: 'alice-key', peerFingerprint: FP_ALICE })
      expect(a.code!.mine).toMatch(/^\d{4}$/)
      expect(a.code!.mine).toBe(b.code!.theirs)
      expect(a.code!.theirs).toBe(b.code!.mine)
    })

    it('sends the request to the contact\'s bare address and every later move device to device', async () => {
      const { net, alice, bob } = setup()
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.accept(ALICE, id)
      await net.settle()
      expect(net.of('request').map((s) => s.to)).toEqual([BOB])
      expect(net.of('answer').map((s) => [s.from, s.to])).toEqual([[LAPTOP, PHONE]])
      expect(net.of('open').map((s) => [s.from, s.to])).toEqual([[PHONE, LAPTOP]])
    })

    it('refuses a second check with the same contact on this device', async () => {
      const { alice } = setup()
      await alice.start('openpgp', BOB)
      await expect(alice.start('openpgp', BOB)).rejects.toMatchObject({ code: 'session-exists' })
    })

    it('refuses to check the account against itself', async () => {
      const { alice } = setup()
      await expect(alice.start('openpgp', ALICE)).rejects.toBeInstanceOf(SasExchangeError)
    })

    it('frees the contact once the app releases the session', async () => {
      const { net, alice, bob } = setup()
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.accept(ALICE, id)
      await net.settle()
      alice.release(BOB, id)
      expect(alice.getSession(BOB)).toBeNull()
      await expect(alice.start('openpgp', BOB)).resolves.toMatchObject({ state: 'requested' })
    })
  })

  describe('refused openings', () => {
    async function answered() {
      const ctx = setup()
      const { id } = await ctx.alice.start('openpgp', BOB)
      await ctx.net.settle()
      // Hold the opening back so the tests can substitute their own.
      const real = ctx.net.tamper
      ctx.net.tamper = (sent, target) => (sent.message.type === 'open' ? null : real(sent, target))
      await ctx.bob.accept(ALICE, id)
      await ctx.net.settle()
      ctx.net.tamper = real
      return { ...ctx, id, secret: ctx.net.of('open')[0].message as Extract<SasWireMessage, { type: 'open' }> }
    }

    it('ends with no code when the opening is not the committed secret', async () => {
      const { net, bob, seen, id } = await answered()
      await bob.receive(PHONE, { type: 'open', sid: id, secret: '00'.repeat(32) })
      await net.settle()
      expect(last(seen.bob)).toMatchObject({ state: 'ended', endReason: 'bad-opening' })
      expect(seen.bob.some((s) => s.code)).toBe(false)
      expect(net.of('cancel').at(-1)).toMatchObject({ from: LAPTOP, to: PHONE })
    })

    it('ignores an opening from another device of the contact', async () => {
      const { net, bob, seen, secret } = await answered()
      await bob.receive(`${ALICE}/other`, secret)
      await net.settle()
      expect(last(seen.bob).state).toBe('answered')
    })

    it('ignores an opening for another session id', async () => {
      const { net, bob, seen, secret } = await answered()
      await bob.receive(PHONE, { ...secret, sid: 'f'.repeat(32) })
      await net.settle()
      expect(last(seen.bob).state).toBe('answered')
    })

    it('ends the session when the opening arrives before the request was accepted', async () => {
      const { net, alice, bob, seen } = setup()
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.receive(PHONE, { type: 'open', sid: id, secret: '11'.repeat(32) })
      await net.settle()
      expect(last(seen.bob)).toMatchObject({ state: 'ended', endReason: 'protocol-error' })
    })

    it('ends the session when the opening comes twice', async () => {
      const { net, bob, seen, secret } = await answered()
      await bob.receive(PHONE, secret)
      await net.settle()
      expect(last(seen.bob).state).toBe('code')
      await bob.receive(PHONE, secret)
      await net.settle()
      expect(last(seen.bob)).toMatchObject({ state: 'ended', endReason: 'protocol-error' })
    })

    it('ends the session when the contact\'s key is no longer announced at opening', async () => {
      const ctx = setup()
      const keys = { current: aliceKey() }
      // Replace Bob with a device whose view of Alice's keys changes after the request.
      const net = ctx.net
      const bob = new SasExchange({
        ownBareJid: BOB,
        ownFullJid: () => LAPTOP,
        send: async (to, message) => { net.log.push({ from: LAPTOP, to, message }); net.devices.get(to)?.receive(LAPTOP, message) },
        ownFingerprint: async () => FP_BOB,
        announcedKeys: async () => keys.current,
      })
      const events: SasSession[] = []
      bob.onSession((s) => events.push(s))
      const { id } = await ctx.alice.start('openpgp', BOB)
      const request = net.of('request')[0].message
      await bob.receive(PHONE, request)
      await bob.accept(ALICE, id)
      keys.current = []
      await bob.receive(PHONE, { type: 'open', sid: id, secret: '22'.repeat(32) })
      expect(last(events).state).toBe('ended')
    })
  })

  describe('a relay that swaps a key', () => {
    it('ends Alice\'s session when the answer names a key Bob does not announce', async () => {
      const { net, alice, bob, seen } = setup()
      net.tamper = (sent) => (sent.message.type === 'answer' ? { ...sent.message, fingerprint: FP_RELAY } : sent.message)
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.accept(ALICE, id)
      await net.settle()
      expect(last(seen.alice)).toMatchObject({ state: 'ended', endReason: 'unannounced-key' })
      expect(seen.alice.some((s) => s.code)).toBe(false)
      expect(net.of('open')).toHaveLength(0)
    })

    it('ends Bob\'s session before any code when the request names a key Alice does not announce', async () => {
      const { net, alice, seen } = setup()
      net.tamper = (sent) => (sent.message.type === 'request' ? { ...sent.message, fingerprint: FP_RELAY } : sent.message)
      await alice.start('openpgp', BOB)
      await net.settle()
      expect(seen.bobRequests).toHaveLength(0)
      expect(net.of('cancel')[0]).toMatchObject({ from: LAPTOP, to: PHONE, message: { reason: 'unannounced-key' } })
    })

    it('gives the two people different codes when the relay swaps Bob\'s key for one it also publishes', async () => {
      // Worst case for the swap: Alice believes the relay's key is one of Bob's.
      const { net, alice, bob, seen } = setup({ bobAnnouncedToAlice: [...bobKey(), ...bobKey(FP_RELAY).map((k) => ({ ...k, identityId: 'relay-key' }))] })
      net.tamper = (sent) => (sent.message.type === 'answer' ? { ...sent.message, fingerprint: FP_RELAY } : sent.message)
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.accept(ALICE, id)
      await net.settle()
      const a = last(seen.alice)
      const b = last(seen.bob)
      expect(a).toMatchObject({ state: 'code', peerIdentityId: 'relay-key' })
      expect(b.state).toBe('code')
      expect(`${a.code!.mine}${a.code!.theirs}`.length).toBe(8)
      expect(a.code!.mine === b.code!.theirs && a.code!.theirs === b.code!.mine).toBe(false)
    })

    it('refuses the opening when the relay swaps Alice\'s key for one Bob also sees announced', async () => {
      const { net, alice, bob, seen } = setup({ aliceAnnouncedToBob: [...aliceKey(), ...aliceKey(FP_RELAY).map((k) => ({ ...k, identityId: 'relay-key' }))] })
      net.tamper = (sent) => (sent.message.type === 'request' ? { ...sent.message, fingerprint: FP_RELAY } : sent.message)
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.accept(ALICE, id)
      await net.settle()
      expect(last(seen.bob)).toMatchObject({ state: 'ended', endReason: 'bad-opening' })
      expect(seen.bob.some((s) => s.code)).toBe(false)
    })
  })

  describe('message order and replays', () => {
    it('ignores an answer when no request is open', async () => {
      const { net, alice, seen } = setup()
      await alice.receive(LAPTOP, { type: 'answer', sid: 'a'.repeat(32), fingerprint: FP_BOB, number: 5 })
      await net.settle()
      expect(seen.alice).toHaveLength(0)
    })

    it('answers only after a request: accept has nothing to answer without one', async () => {
      const { bob } = setup()
      await expect(bob.accept(ALICE, 'a'.repeat(32))).rejects.toMatchObject({ code: 'no-session' })
    })

    it('opens once, to the first answer, and cancels a second device that answers', async () => {
      const { net, alice, bob, tablet, seen } = setup({ secondBobDevice: true })
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      expect(seen.bobRequests).toHaveLength(1)
      expect(seen.tabletRequests).toHaveLength(1)
      await bob.accept(ALICE, id)
      await net.settle()
      await tablet!.accept(ALICE, id)
      await net.settle()
      expect(net.of('open').map((s) => s.to)).toEqual([LAPTOP])
      expect(net.of('cancel').filter((s) => s.to === TABLET)).toHaveLength(1)
      expect(last(seen.alice).state).toBe('code')
    })

    it('ends the session when the same device answers twice', async () => {
      const { net, alice, bob, seen } = setup()
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.accept(ALICE, id)
      await net.settle()
      const answer = net.of('answer')[0].message
      await alice.receive(LAPTOP, answer)
      await net.settle()
      expect(last(seen.alice)).toMatchObject({ state: 'ended', endReason: 'protocol-error' })
    })

    it('ignores a replayed request after the session ended', async () => {
      const { net, alice, bob, seen } = setup()
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      const request = net.of('request')[0].message
      await bob.decline(ALICE, id)
      await net.settle()
      await bob.receive(PHONE, request)
      await net.settle()
      expect(seen.bobRequests).toHaveLength(1)
      expect(bob.getSession(ALICE)).toBeNull()
    })

    it('refuses a second request from the same contact while one is open', async () => {
      const { net, alice, bob } = setup()
      await alice.start('openpgp', BOB)
      await net.settle()
      await bob.receive(PHONE, { type: 'request', sid: 'e'.repeat(32), fingerprint: FP_ALICE, commitment: '0'.repeat(64) })
      await net.settle()
      expect(net.of('cancel').at(-1)).toMatchObject({ from: LAPTOP, to: PHONE, message: { sid: 'e'.repeat(32), reason: 'busy' } })
    })

    it('ends the session when the contact cancels it', async () => {
      const { net, alice, seen } = setup()
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await alice.receive(LAPTOP, { type: 'cancel', sid: id, reason: 'declined' })
      expect(last(seen.alice)).toMatchObject({ state: 'ended', endReason: 'peer-declined' })
    })

    it('drops requests from anyone who is not a contact, without an answer', async () => {
      const net = new Net()
      net.add(PHONE, { fingerprint: FP_ALICE, contacts: { [BOB]: bobKey() } })
      const bob = net.add(LAPTOP, { fingerprint: FP_BOB, contacts: { [ALICE]: aliceKey() }, isContact: () => false })
      const seen: SasSession[] = []
      bob.onRequest((s) => seen.push(s))
      await net.devices.get(PHONE)!.start('openpgp', BOB)
      await net.settle()
      expect(seen).toHaveLength(0)
      expect(net.of('cancel')).toHaveLength(0)
    })
  })

  describe('crossing requests', () => {
    it('keeps the lower session id on both devices', async () => {
      const { net, alice, bob } = setup()
      // Bob also knows Alice's key as an announced one, and Alice Bob's: both start at once.
      net.tamper = () => null
      const fromAlice = await alice.start('openpgp', BOB)
      const fromBob = await bob.start('openpgp', ALICE)
      net.tamper = (sent) => sent.message
      await alice.receive(LAPTOP, net.of('request').find((s) => s.from === LAPTOP)!.message)
      await bob.receive(PHONE, net.of('request').find((s) => s.from === PHONE)!.message)
      await net.settle()
      const lower = fromAlice.id < fromBob.id ? fromAlice.id : fromBob.id
      const aliceSession = alice.getSession(BOB)!
      const bobSession = bob.getSession(ALICE)!
      expect(aliceSession.id).toBe(lower)
      expect(bobSession.id).toBe(lower)
      // The device holding the lower id keeps its request; the other answers it as a responder.
      expect([aliceSession.role, bobSession.role].sort()).toEqual(['initiator', 'responder'])
    })
  })

  describe('timeouts', () => {
    it('ends an unanswered request after two minutes and tells the contact', async () => {
      const { net, alice, seen } = setup()
      await alice.start('openpgp', BOB)
      await net.settle()
      await vi.advanceTimersByTimeAsync(2 * 60_000 - 1)
      expect(last(seen.alice).state).toBe('requested')
      await vi.advanceTimersByTimeAsync(1)
      await net.settle()
      expect(last(seen.alice)).toMatchObject({ state: 'ended', endReason: 'expired' })
      expect(net.of('cancel').at(-1)).toMatchObject({ from: PHONE, to: BOB })
    })

    it('closes an incoming request nobody accepted after two minutes', async () => {
      const { net, alice, seen } = setup()
      // Alice's own expiry would cancel first; this checks Bob's timer alone.
      net.tamper = (sent) => (sent.message.type === 'cancel' ? null : sent.message)
      await alice.start('openpgp', BOB)
      await net.settle()
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      await net.settle()
      expect(last(seen.bob)).toMatchObject({ state: 'ended', endReason: 'expired' })
    })

    it('ends the responder\'s session when no opening comes within sixty seconds', async () => {
      const { net, alice, bob, seen } = setup()
      net.tamper = (sent) => (sent.message.type === 'open' ? null : sent.message)
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.accept(ALICE, id)
      await net.settle()
      await vi.advanceTimersByTimeAsync(60_000 - 1)
      expect(last(seen.bob).state).toBe('answered')
      await vi.advanceTimersByTimeAsync(1)
      expect(last(seen.bob)).toMatchObject({ state: 'ended', endReason: 'expired' })
      expect(seen.bob.some((s) => s.code)).toBe(false)
    })
  })

  describe('local cancel', () => {
    it('tells the contact\'s device that answered', async () => {
      const { net, alice, bob, seen } = setup()
      const { id } = await alice.start('openpgp', BOB)
      await net.settle()
      await bob.accept(ALICE, id)
      await net.settle()
      await alice.cancel(BOB, id)
      await net.settle()
      expect(last(seen.alice)).toMatchObject({ state: 'ended', endReason: 'cancelled' })
      expect(last(seen.bob)).toMatchObject({ state: 'ended', endReason: 'peer-cancelled' })
    })
  })
})
