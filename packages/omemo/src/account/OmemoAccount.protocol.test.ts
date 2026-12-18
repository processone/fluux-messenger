import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { OmemoAccount, MemoryStore, fingerprint, sameIdentity, type OmemoProtocol } from '../index'

const ALICE = 'alice@example.org'
const BOB = 'bob@example.org'
const enc = (s: string) => new TextEncoder().encode(s)

async function endpoint(jid: string) {
  const store = new MemoryStore()
  let draw = 0
  const account = await OmemoAccount.create(store, (n) =>
    Uint8Array.from(createHash('sha256').update(`${jid}: fixture draw ${draw++}`).digest().subarray(0, n)))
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
  const aNext = await send(alice, bob, 'See you there.', protocol)
  expect(await bob.account.decrypt(ALICE, aNext.sid, aNext, options)).toEqual(enc('See you there.'))
  const bNext = await send(bob, alice, 'See you soon.', protocol)
  expect(bNext.keys[0].kex).toBe(false)
  expect(await alice.account.decrypt(BOB, bNext.sid, bNext, options)).toEqual(enc('See you soon.'))
})
