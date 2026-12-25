import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { CROSSED_START_WINDOW_MS, OmemoAccount, MemoryStore, fingerprint, sameIdentity, type OmemoProtocol } from '../index'
import { decodeLegacyKeyExchange, encodeLegacyKeyExchange } from '../legacy/wire'

const ALICE = 'alice@example.org'
const BOB = 'bob@example.org'
const enc = (s: string) => new TextEncoder().encode(s)

async function endpoint(jid: string, store = new MemoryStore(), now?: () => number) {
  let draw = 0
  const account = await OmemoAccount.create(store, (n) =>
    Uint8Array.from(createHash('sha256').update(`${jid}: fixture draw ${draw++}`).digest().subarray(0, n)), { now })
  return { account, jid, rid: account.deviceId(), store }
}

type Endpoint = Awaited<ReturnType<typeof endpoint>>

async function connect(from: Endpoint, to: Endpoint, protocol?: OmemoProtocol) {
  return from.account.processBundle(to.jid, to.rid, await to.account.publishableBundleAsync(protocol), { protocol })
}

function send(from: Endpoint, to: Endpoint, text: string, protocol?: OmemoProtocol) {
  return from.account.encrypt([{ jid: to.jid, deviceIds: [to.rid] }], enc(text), { protocol })
}

// FLM-1201 part 4: a fingerprint is a trust identity, not a session or prekey-pool id.
it('keeps one trust decision while both version-specific sessions are active', async () => {
  const alice = await endpoint(ALICE)
  const bob = await endpoint(BOB)
  const modern = await bob.account.publishableBundleAsync()
  const legacy = await bob.account.publishableBundleAsync('legacy')
  expect(fingerprint(legacy.ik)).toEqual(fingerprint(modern.ik))
  expect(legacy.spk.subarray(1)).not.toEqual(modern.spk)

  await connect(alice, bob)
  await alice.store.saveTrust(BOB, bob.rid, { identityKey: modern.ik, state: 'trusted' })
  expect(await connect(alice, bob, 'legacy')).toBe(true)
  expect(await alice.store.loadTrust(BOB, bob.rid)).toEqual({ identityKey: modern.ik, state: 'trusted' })
  const authorize = async (jid: string, rid: number, authenticatedKey: Uint8Array) => {
    const decision = await alice.store.loadTrust(jid, rid)
    return decision?.state === 'trusted' && sameIdentity(decision.identityKey, authenticatedKey)
  }
  const recipients = [{ jid: BOB, deviceIds: [bob.rid] }]
  const v2 = await alice.account.encrypt(recipients, enc('The venue has moved.'), { authorize })
  const v1 = await alice.account.encrypt(recipients, enc('The venue has moved.'), { protocol: 'legacy', authorize })
  expect(v1.iv).toHaveLength(12)
  expect(await bob.account.decrypt(ALICE, v2.sid, v2)).toEqual(enc('The venue has moved.'))
  await expect(bob.account.decrypt(ALICE, v1.sid, v1)).rejects.toMatchObject({ code: 'malformed' })
  expect(await bob.account.decrypt(ALICE, v1.sid, v1, { protocol: 'legacy' })).toEqual(enc('The venue has moved.'))

  const newBob = await endpoint('new-key@example.org')
  const replacement = await newBob.account.publishableBundleAsync('legacy')
  await alice.account.processBundle(BOB, bob.rid, replacement, { protocol: 'legacy', replace: true })
  expect((await alice.account.encrypt(recipients, enc('Meet at the entrance.'), { protocol: 'legacy', authorize })).keys).toEqual([])
  const stillTrusted = await alice.account.encrypt(recipients, enc('Meet at the entrance.'), { authorize })
  expect(await bob.account.decrypt(ALICE, stillTrusted.sid, stillTrusted)).toEqual(enc('Meet at the entrance.'))
})

it('keeps the active modern identity trusted after an authenticated legacy key change', async () => {
  const alice = await endpoint(ALICE)
  const bob = await endpoint(BOB)
  await connect(alice, bob)
  const oldKey = (await bob.account.publishableBundleAsync()).ik
  await alice.store.saveTrust(BOB, bob.rid, { identityKey: oldKey, state: 'trusted' })
  const replacement = await endpoint('replacement@example.org')
  const newIdentity = (await replacement.store.loadIdentity())!
  await replacement.store.saveIdentity({ ...newIdentity, deviceId: bob.rid })
  const replacedBob = { ...bob, account: await OmemoAccount.load(replacement.store, (n) => crypto.getRandomValues(new Uint8Array(n))) }
  await connect(replacedBob, alice, 'legacy')
  const change = await send(replacedBob, alice, 'I switched phones.', 'legacy')
  const { senderIdentityKey } = await alice.account.decryptAuthenticated(BOB, change.sid, change, { protocol: 'legacy' })
  const decision = await alice.store.loadTrust(BOB, bob.rid)
  expect(decision).toEqual({ identityKey: oldKey, state: 'trusted' })
  expect(sameIdentity(decision!.identityKey, senderIdentityKey)).toBe(false)
})

// A legacy packet without a body can be a key transport, not a way to consume a chat unseen.
it('rejects a stripped legacy chat and then accepts its intact key exchange and a genuine key transport', async () => {
  const alice = await endpoint(ALICE)
  const bob = await endpoint(BOB)
  await connect(alice, bob, 'legacy')
  const options = { protocol: 'legacy' } as const
  const chat = await send(alice, bob, 'The tickets are at reception.', 'legacy')
  const before = await bob.store.listPreKeyIds()
  await expect(bob.account.decrypt(ALICE, chat.sid, { ...chat, payload: undefined }, options))
    .rejects.toMatchObject({ code: 'malformed' })
  expect(await bob.store.listPreKeyIds()).toEqual(before)
  expect(await bob.account.sessionPeerKey(ALICE, chat.sid, 'legacy')).toBeNull()
  expect(await bob.account.decrypt(ALICE, chat.sid, chat, options)).toEqual(enc('The tickets are at reception.'))
  const control = await bob.account.encrypt([{ jid: ALICE, deviceIds: [alice.rid] }], new Uint8Array(), options)
  await expect(alice.account.decrypt(BOB, control.sid, { ...control, iv: undefined }, options))
    .rejects.toMatchObject({ code: 'malformed' })
  expect(await alice.account.decrypt(BOB, control.sid, control, options)).toHaveLength(0)
})

it('rejects legacy bundle IDs that cannot uniquely name the keys used for X3DH', async () => {
  const alice = await endpoint(ALICE)
  const bob = await endpoint(BOB)
  const bundle = await bob.account.publishableBundleAsync('legacy')
  const options = { protocol: 'legacy' } as const
  const badOneTimeId = (id: number) => ({ ...bundle, preKeys: [{ ...bundle.preKeys[0], id }] })
  for (const invalid of [
    { ...bundle, spkId: 2 ** 32 }, badOneTimeId(-1), badOneTimeId(1.5),
    { ...bundle, preKeys: [bundle.preKeys[0], { ...bundle.preKeys[1], id: bundle.preKeys[0].id }] },
  ]) {
    await expect(alice.account.processBundle(BOB, bob.rid, invalid, options)).rejects.toThrow('prekey id')
    expect(await alice.account.sessionPeerKey(BOB, bob.rid, 'legacy')).toBeNull()
  }
  expect(await alice.account.processBundle(BOB, bob.rid, bundle, options)).toBe(true)
})

it.each(['identity', 'ephemeral'] as const)('classifies a low-order legacy %s key as malformed', async (field) => {
  const alice = await endpoint(ALICE)
  const bob = await endpoint(BOB)
  await connect(alice, bob, 'legacy')
  const chat = await send(alice, bob, 'Meet by the doors.', 'legacy')
  const [key] = chat.keys
  const exchange = decodeLegacyKeyExchange(key.data)
  const lowOrder = new Uint8Array(32)
  const data = encodeLegacyKeyExchange({ ...exchange, pkId: exchange.pkId!,
    ...(field === 'identity' ? { ik: Uint8Array.of(0x05, ...lowOrder) } : { ek: lowOrder }) })
  await expect(bob.account.decrypt(ALICE, chat.sid, { ...chat, keys: [{ ...key, data }] }, { protocol: 'legacy' }))
    .rejects.toMatchObject({ code: 'malformed' })
  expect(await bob.account.decrypt(ALICE, chat.sid, chat, { protocol: 'legacy' })).toEqual(enc('Meet by the doors.'))
})

// FLM-2119: Conversations can promote its archived session after reading a prekey message in flight.
it('reads the revived legacy session after the peer starts over, without sending on it', async () => {
  const protocol = 'legacy'
  let now = Date.UTC(2026, 11, 18)
  const [alice, bob] = await Promise.all([ALICE, BOB].map((jid) => endpoint(jid, new MemoryStore(), () => now)))
  const [aliceKey, bobKey] = await Promise.all([alice, bob].map(async ({ account }) => (await account.publishableBundleAsync(protocol)).ik))
  const [ours, peer] = Buffer.compare(aliceKey, bobKey) < 0 ? [alice, bob] : [bob, alice]
  const read = (at: Endpoint, from: Endpoint, msg: Awaited<ReturnType<typeof send>>) =>
    at.account.decrypt(from.jid, from.rid, msg, { protocol })
  const slot = `@legacy/${ours.jid}`

  await connect(ours, peer, protocol)
  await read(peer, ours, await send(ours, peer, 'I’m on my way.', protocol))
  const inFlight = await send(ours, peer, 'Meet at the north entrance.', protocol)
  expect(inFlight.keys[0].kex).toBe(true)
  await read(ours, peer, await send(peer, ours, '', protocol))
  const old = (await peer.store.loadSession(slot, ours.rid))!

  await peer.account.processBundle(ours.jid, ours.rid, await ours.account.publishableBundleAsync(protocol), { protocol, replace: true })
  const newStart = await send(peer, ours, '', protocol)
  const replacement = (await peer.store.loadSession(slot, ours.rid))!
  await read(ours, peer, newStart)

  // Model libsignal’s promotion at the store boundary; both sessions and all messages are real.
  await peer.store.saveSession(slot, ours.rid, old)
  expect(await read(peer, ours, inFlight)).toEqual(enc('Meet at the north entrance.'))
  const transport = await send(peer, ours, '', protocol)
  const reply = await send(peer, ours, 'I’ll meet you there.', protocol)
  const late = await send(peer, ours, 'I’m outside.', protocol)
  now += CROSSED_START_WINDOW_MS
  await expect(read(ours, peer, transport)).resolves.toHaveLength(0)
  await expect(read(ours, peer, reply)).resolves.toEqual(enc('I’ll meet you there.'))

  const answer = await send(ours, peer, 'See you in a minute.', protocol)
  await expect(read(peer, ours, answer)).rejects.toMatchObject({ noMatchingKey: true })
  await peer.store.saveSession(slot, ours.rid, replacement)
  await expect(read(peer, ours, answer)).resolves.toEqual(enc('See you in a minute.'))
  now += 1
  await expect(read(ours, peer, late)).rejects.toMatchObject({ noMatchingKey: true })
  await expect(read(ours, peer, await send(peer, ours, 'I see you.', protocol))).resolves.toEqual(enc('I see you.'))
})

it.each(['before', 'after', 'clock rollback'] as const)('handles queued legacy delivery around selection (%s)', async (delivery) => {
  // Model the peer replacing its pending session with the incoming exchange. The separate
  // interoperability harness verifies this behavior with an actual oldmemo manager.
  class ReplacePendingStore extends MemoryStore {
    replacePending = false
    override async loadSession(peer: string, deviceId: number) {
      return this.replacePending ? null : super.loadSession(peer, deviceId)
    }
  }
  const leftStore = new ReplacePendingStore()
  const rightStore = new ReplacePendingStore()
  let time = Date.UTC(2026, 11, 18)
  const left = await endpoint(ALICE, leftStore, () => time)
  const right = await endpoint(BOB, rightStore, () => time)
  const protocol = 'legacy'
  const options = { protocol } as const
  const leftKey = (await left.account.publishableBundleAsync(protocol)).ik
  const rightKey = (await right.account.publishableBundleAsync(protocol)).ik
  const leftLower = Buffer.compare(leftKey, rightKey) < 0
  const [ours, peer] = leftLower ? [left, right] : [right, left]
  const peerStorage = leftLower ? rightStore : leftStore
  await connect(ours, peer, protocol)
  await connect(peer, ours, protocol)
  const aFirst = await send(ours, peer, 'I picked up the tickets.', protocol)
  const bFirst = await send(peer, ours, 'I am waiting outside.', protocol)
  const queued = await send(peer, ours, 'I moved to the doors.', protocol)
  const expires = await send(peer, ours, 'I am under the sign.', protocol)
  peerStorage.replacePending = true
  expect(await peer.account.decrypt(ours.jid, aFirst.sid, aFirst, options)).toEqual(enc('I picked up the tickets.'))
  peerStorage.replacePending = false
  expect(await ours.account.decrypt(peer.jid, bFirst.sid, bFirst, options)).toEqual(enc('I am waiting outside.'))
  if (delivery === 'before') {
    expect(await ours.account.decrypt(peer.jid, queued.sid, queued, options)).toEqual(enc('I moved to the doors.'))
  }
  const firstReply = await send(ours, peer, 'I am walking over.', protocol)
  expect(await peer.account.decrypt(ours.jid, firstReply.sid, firstReply, options)).toEqual(enc('I am walking over.'))
  const ack = await send(peer, ours, 'I see you.', protocol)
  const corrupt = Uint8Array.from(ack.payload!)
  corrupt[0] ^= 1
  await expect(ours.account.decrypt(peer.jid, ack.sid, { ...ack, payload: corrupt }, options))
    .rejects.toMatchObject({ code: 'malformed' })
  expect(await ours.account.decrypt(peer.jid, ack.sid, ack, options)).toEqual(enc('I see you.'))
  if (delivery !== 'before') {
    expect(await ours.account.decrypt(peer.jid, queued.sid, queued, options)).toEqual(enc('I moved to the doors.'))
    time += delivery === 'clock rollback' ? -1 : CROSSED_START_WINDOW_MS + 1
    await expect(ours.account.decrypt(peer.jid, expires.sid, expires, options)).rejects.toMatchObject({ code: 'malformed' })
  }
  const normal = await send(ours, peer, 'See you at the doors.', protocol)
  expect(normal.keys[0].kex).toBe(false)
  expect(await peer.account.decrypt(ours.jid, normal.sid, normal, options)).toEqual(enc('See you at the doors.'))
})

it.each(['omemo2', 'legacy'] as const)('converges crossed %s initiations and keeps the winner for replies', async (protocol) => {
  const alice = await endpoint(ALICE)
  const bob = await endpoint(BOB)
  await connect(alice, bob, protocol)
  await connect(bob, alice, protocol)

  const aFirst = await send(alice, bob, 'I picked up the tickets.', protocol)
  const bFirst = await send(bob, alice, 'I booked a table.', protocol)
  const aLate = await send(alice, bob, 'I have both tickets.', protocol)
  const bLate = await send(bob, alice, 'The table is near the window.', protocol)
  const options = { protocol }
  expect(await alice.account.decrypt(BOB, bFirst.sid, bFirst, options)).toEqual(enc('I booked a table.'))
  expect(await bob.account.decrypt(ALICE, aFirst.sid, aFirst, options)).toEqual(enc('I picked up the tickets.'))
  expect(await alice.account.decrypt(BOB, bLate.sid, bLate, options)).toEqual(enc('The table is near the window.'))
  expect(await bob.account.decrypt(ALICE, aLate.sid, aLate, options)).toEqual(enc('I have both tickets.'))
  if (protocol === 'legacy') {
    await expect(alice.account.decrypt(BOB, bLate.sid, bLate, options)).rejects.toMatchObject({ code: 'duplicate' })
    await expect(bob.account.decrypt(ALICE, aLate.sid, aLate, options)).rejects.toMatchObject({ code: 'duplicate' })
  }
  const aNext = await send(alice, bob, 'See you there.', protocol)
  expect(await bob.account.decrypt(ALICE, aNext.sid, aNext, options)).toEqual(enc('See you there.'))
  const bNext = await send(bob, alice, 'See you soon.', protocol)
  expect(await alice.account.decrypt(BOB, bNext.sid, bNext, options)).toEqual(enc('See you soon.'))
  const confirmed = await send(alice, bob, 'I am by the entrance.', protocol)
  expect(confirmed.keys[0].kex).toBe(false)
  expect(await bob.account.decrypt(ALICE, confirmed.sid, confirmed, options)).toEqual(enc('I am by the entrance.'))
})

// FLM-1199: timing alone cannot make an authenticated replacement permanently ineligible.
it('recovers a legacy session after the original crossing window expires', async () => {
  let time = Date.UTC(2026, 11, 18)
  const alice = await endpoint(ALICE, new MemoryStore(), () => time)
  const bob = await endpoint(BOB, new MemoryStore(), () => time)
  const protocol = 'legacy'
  const options = { protocol } as const
  const bundle = (peer: Endpoint) => peer.account.publishableBundleAsync(protocol)
  const [aKey, bKey] = await Promise.all([bundle(alice), bundle(bob)])
  const [winner, restarting] = Buffer.compare(aKey.ik, bKey.ik) > 0 ? [alice, bob] : [bob, alice]
  await connect(winner, restarting, protocol)
  const first = await send(winner, restarting, 'I have both tickets.', protocol)
  expect(await restarting.account.decrypt(winner.jid, first.sid, first, options)).toEqual(enc('I have both tickets.'))
  const reply = await send(restarting, winner, 'I am waiting outside.', protocol)
  expect(await winner.account.decrypt(restarting.jid, reply.sid, reply, options)).toEqual(enc('I am waiting outside.'))

  await restarting.account.processBundle(winner.jid, winner.rid, await bundle(winner), { protocol, replace: true })
  time += CROSSED_START_WINDOW_MS / 2
  const restart = await send(restarting, winner, 'I am by the entrance.', protocol)
  expect(await winner.account.decrypt(restarting.jid, restart.sid, restart, options)).toEqual(enc('I am by the entrance.'))
  await expect(winner.account.decrypt(restarting.jid, restart.sid, restart, options)).rejects.toMatchObject({ code: 'duplicate' })

  time += CROSSED_START_WINDOW_MS / 2 + 1
  const retry = await send(restarting, winner, 'The line is moving.', protocol)
  expect(await winner.account.decrypt(restarting.jid, retry.sid, retry, options)).toEqual(enc('The line is moving.'))
  const welcome = await send(winner, restarting, 'I see you.', protocol)
  expect(await restarting.account.decrypt(winner.jid, welcome.sid, welcome, options)).toEqual(enc('I see you.'))
  const followUp = await send(restarting, winner, 'Meet by the doors.', protocol)
  expect(await winner.account.decrypt(restarting.jid, followUp.sid, followUp, options)).toEqual(enc('Meet by the doors.'))
  // Promoting a crossed start must not leave an earlier copy of its ratchet that can reopen messages.
  for (const replay of [retry, followUp]) {
    await expect(winner.account.decrypt(restarting.jid, replay.sid, replay, options)).rejects.toMatchObject({ code: 'duplicate' })
  }
})
