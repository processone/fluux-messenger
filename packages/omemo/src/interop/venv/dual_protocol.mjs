import assert from 'node:assert/strict'
import { OmemoAccount, MemoryStore, sameIdentity, fingerprint } from '../../../dist/index.js'

const rng = (n) => crypto.getRandomValues(new Uint8Array(n))
const aliceJid = 'alice@localhost'
const bobJid = 'bob@localhost'
const aliceStore = new MemoryStore()
const alice = await OmemoAccount.create(aliceStore, rng)
const bob = await OmemoAccount.create(new MemoryStore(), rng)
const toBob = [{ jid: bobJid, deviceIds: [bob.deviceId()] }]
const toAlice = [{ jid: aliceJid, deviceIds: [alice.deviceId()] }]
const enc = (s) => new TextEncoder().encode(s)
const dec = (u) => new TextDecoder('utf-8', { fatal: true }).decode(u)

const bobModern = await bob.publishableBundleAsync()
const bobLegacy = await bob.publishableBundleAsync('legacy')
assert.deepEqual(fingerprint(bobLegacy.ik), fingerprint(bobModern.ik))
await aliceStore.saveTrust(bobJid, bob.deviceId(), { state: 'trusted', identityKey: bobModern.ik })
const authorize = async (jid, rid, key) => {
  const trust = await aliceStore.loadTrust(jid, rid)
  return trust?.state === 'trusted' && sameIdentity(trust.identityKey, key)
}

const crossed = []
for (const protocol of ['omemo2', 'legacy']) {
  assert(await alice.processBundle(bobJid, bob.deviceId(), protocol === 'legacy' ? bobLegacy : bobModern, { protocol }))
  assert(await bob.processBundle(aliceJid, alice.deviceId(), await alice.publishableBundleAsync(protocol), { protocol }))
  const aFirst = await alice.encrypt(toBob, enc('I moved our reservation.'), { protocol, authorize })
  const bFirst = await bob.encrypt(toAlice, enc('I booked the train.'), { protocol })
  assert(aFirst.keys[0].kex && bFirst.keys[0].kex)
  crossed.push({ protocol, aFirst, bFirst })
}
assert.deepEqual(await aliceStore.loadTrust(bobJid, bob.deviceId()), { state: 'trusted', identityKey: bobModern.ik })
console.log('Same device: one fingerprint and one stored trust decision authorize both sessions')

const { aFirst: wrongVersion } = crossed.find(({ protocol }) => protocol === 'legacy')
await assert.rejects(bob.decrypt(aliceJid, wrongVersion.sid, wrongVersion), { code: 'malformed' })
console.log('Wrong version: OMEMO 2 rejected a legacy message before its valid delivery')

for (const { protocol, aFirst, bFirst } of crossed) {
  const options = { protocol }
  assert.equal(dec(await alice.decrypt(bobJid, bFirst.sid, bFirst, options)), 'I booked the train.')
  assert.equal(dec(await bob.decrypt(aliceJid, aFirst.sid, aFirst, options)), 'I moved our reservation.')
  const reply = await alice.encrypt(toBob, enc('See you outside the station.'), { protocol, authorize })
  assert.equal(dec(await bob.decrypt(aliceJid, reply.sid, reply, options)), 'See you outside the station.')
  const back = await bob.encrypt(toAlice, enc('See you there.'), options)
  assert.equal(dec(await alice.decrypt(bobJid, back.sid, back, options)), 'See you there.')
  const followup = await alice.encrypt(toBob, enc('I am by the entrance.'), { protocol, authorize })
  assert(!followup.keys[0].kex)
  assert.equal(dec(await bob.decrypt(aliceJid, followup.sid, followup, options)), 'I am by the entrance.')
  console.log(`${protocol}: authenticated both crossed starts; the same session carries replies both ways`)
}

const unknown = await OmemoAccount.create(new MemoryStore(), rng)
await alice.processBundle(bobJid, bob.deviceId(), await unknown.publishableBundleAsync('legacy'), { protocol: 'legacy', replace: true })
const excluded = await alice.encrypt(toBob, enc('See you outside the station.'), { protocol: 'legacy', authorize })
assert.equal(excluded.keys.length, 0)
console.log('Replacement identity: the old trust decision did not authorize the new key')
