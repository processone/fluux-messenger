// A server can deliver any stored ciphertext again, at any time and under any key-exchange wrapper.
// A message this device has consumed must never open a second time, nor disturb the working session.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CROSSED_START_WINDOW_MS, MemoryStore, OmemoAccount, type OmemoMessage, type OmemoProtocol } from '../index'
import { ARCHIVE_CHECKPOINT_STEP } from './OmemoAccount'
import { decodeKeyExchange, encodeAuthMessage, encodeKeyExchange } from '../omemo2/wire'
import { payloadEncrypt } from '../primitives/aead'
import { concatBytes } from '../primitives/bytes'
import { initRatchetInitiator, ratchetEncrypt } from '../ratchet/ratchet'
import { x3dhInitiator } from '../x3dh/x3dh'

const enc = (s: string) => new TextEncoder().encode(s)
const protocols = ['omemo2', 'legacy'] as const

const seeded = (seed: string) => {
  let draw = 0
  return (n: number) => Uint8Array.from(createHash('shake256', { outputLength: n }).update(`${seed}:${draw++}`).digest())
}

async function endpoint(jid: string, clock: { t: number }) {
  const store = new MemoryStore()
  const account = await OmemoAccount.create(store, seeded(jid), { now: () => clock.t })
  return { jid, store, account, rid: account.deviceId() }
}
type Endpoint = Awaited<ReturnType<typeof endpoint>>

const connect = async (from: Endpoint, to: Endpoint, protocol: OmemoProtocol, replace = false) =>
  from.account.processBundle(to.jid, to.rid, await to.account.publishableBundleAsync(protocol), { protocol, replace })
const send = (from: Endpoint, to: Endpoint, text: string, protocol: OmemoProtocol) =>
  from.account.encrypt([{ jid: to.jid, deviceIds: [to.rid] }], enc(text), { protocol })
const read = async (at: Endpoint, from: Endpoint, msg: OmemoMessage, protocol: OmemoProtocol, archive = false) =>
  new TextDecoder().decode(await at.account.decrypt(from.jid, msg.sid, msg, { protocol, archive }))

/** The endpoint whose key exchange wins a crossed start, then the one whose exchange loses. */
async function pair(protocol: OmemoProtocol, clock: { t: number }) {
  const [a, b] = [await endpoint('alice@example.org', clock), await endpoint('bob@example.org', clock)]
  const [aKey, bKey] = await Promise.all([a, b].map(async ({ account }) => (await account.publishableBundleAsync(protocol)).ik))
  const [winner, loser] = Buffer.compare(aKey, bKey) > 0 ? [a, b] : [b, a]
  return { winner, loser }
}

async function expectWorkingSession(winner: Endpoint, loser: Endpoint, protocol: OmemoProtocol) {
  expect(await read(loser, winner, await send(winner, loser, 'still here', protocol), protocol)).toBe('still here')
  expect(await read(winner, loser, await send(loser, winner, 'me too', protocol), protocol)).toBe('me too')
}

describe.each(protocols)('a crossed start in %s', (protocol) => {
  async function crossed(clock: { t: number }) {
    const { winner, loser } = await pair(protocol, clock)
    await connect(winner, loser, protocol)
    await connect(loser, winner, protocol)
    const won = await send(winner, loser, 'winning start', protocol)
    const lost = await send(loser, winner, 'losing start', protocol)
    return { winner, loser, won, lost }
  }

  it.each([['at once', 0], ['after the crossing window', CROSSED_START_WINDOW_MS + 1]])(
    'opens the losing first message once when it is delivered again %s', async (_when, delay) => {
      const clock = { t: 1_000_000 }
      const { winner, loser, won, lost } = await crossed(clock)
      expect(await read(winner, loser, lost, protocol)).toBe('losing start')
      expect(await read(loser, winner, won, protocol)).toBe('winning start')
      await expectWorkingSession(winner, loser, protocol)
      clock.t += delay
      await expect(read(winner, loser, lost, protocol)).rejects.toMatchObject({ name: 'OmemoError' })
      await expect(read(winner, loser, lost, protocol, true)).rejects.toMatchObject({ name: 'OmemoError' })
      await expectWorkingSession(winner, loser, protocol)
    })

  it.each([['at once', 0], ['after the crossing window', CROSSED_START_WINDOW_MS + 1]])(
    'opens a losing first message that arrives after the reply once, when it is delivered again %s', async (_when, delay) => {
      const clock = { t: 1_000_000 }
      const { winner, loser, won, lost } = await crossed(clock)
      expect(await read(loser, winner, won, protocol)).toBe('winning start')
      expect(await read(winner, loser, await send(loser, winner, 'reply', protocol), protocol)).toBe('reply')
      expect(await read(winner, loser, lost, protocol)).toBe('losing start')
      clock.t += delay
      await expect(read(winner, loser, lost, protocol)).rejects.toMatchObject({ name: 'OmemoError' })
      await expectWorkingSession(winner, loser, protocol)
    })

  it('replaces the prekey a losing first message used', async () => {
    const clock = { t: 1_000_000 }
    const { winner, loser, lost } = await crossed(clock)
    const before = await winner.store.listPreKeyIds()
    await read(winner, loser, lost, protocol, true)
    expect(await winner.store.listPreKeyIds()).toEqual(before)
    await read(winner, loser, lost, protocol)
    const after = await winner.store.listPreKeyIds()
    expect(before.filter((id) => !after.includes(id))).toHaveLength(1)
    expect(after).toHaveLength(before.length)
    expect(winner.account.isBundleDirty(protocol)).toBe(true)
  })

  it('adopts the exchange of a device that lost its state, from where reading stopped', async () => {
    const clock = { t: 1_000_000 }
    const { winner, loser } = await pair(protocol, clock)
    await connect(winner, loser, protocol)
    await read(loser, winner, await send(winner, loser, 'hello', protocol), protocol)
    await read(winner, loser, await send(loser, winner, 'hello back', protocol), protocol)

    await connect(loser, winner, protocol, true)
    const first = await send(loser, winner, 'after reinstall', protocol)
    const second = await send(loser, winner, 'anyone there', protocol)
    expect(await read(winner, loser, first, protocol)).toBe('after reinstall')
    clock.t += CROSSED_START_WINDOW_MS + 1
    await expect(read(winner, loser, first, protocol)).rejects.toMatchObject({ code: 'duplicate' })
    expect(await read(winner, loser, second, protocol)).toBe('anyone there')
    await expect(read(winner, loser, second, protocol)).rejects.toMatchObject({ code: 'duplicate' })
    await expectWorkingSession(winner, loser, protocol)
  })
})

it.each(protocols)('drops the %s trust decision when the restarted device has another identity key', async (protocol) => {
  const clock = { t: 1_000_000 }
  const { winner, loser } = await pair(protocol, clock)
  await connect(winner, loser, protocol)
  await read(loser, winner, await send(winner, loser, 'hello', protocol), protocol)
  await read(winner, loser, await send(loser, winner, 'hello back', protocol), protocol)
  await winner.store.saveTrust(loser.jid, loser.rid, { ...(await winner.store.loadTrust(loser.jid, loser.rid))!, state: 'trusted' })

  // Only an identity key that sorts below the winner's can be mistaken for a crossed start.
  const ownKey = (await winner.account.publishableBundleAsync(protocol)).ik
  let reinstalled = await endpoint('reinstalled 0', clock)
  for (let i = 1; Buffer.compare((await reinstalled.account.publishableBundleAsync(protocol)).ik, ownKey) > 0; i++) {
    reinstalled = await endpoint(`reinstalled ${i}`, clock)
  }
  await reinstalled.store.saveIdentity({ ...(await reinstalled.store.loadIdentity())!, deviceId: loser.rid })
  const account = await OmemoAccount.load(reinstalled.store, seeded('after reinstall'), { now: () => clock.t })
  const device = { ...reinstalled, jid: loser.jid, rid: loser.rid, account }
  await connect(device, winner, protocol)
  expect(await read(winner, device, await send(device, winner, 'new phone', protocol), protocol)).toBe('new phone')
  clock.t += CROSSED_START_WINDOW_MS + 1
  expect(await read(winner, device, await send(device, winner, 'new phone again', protocol), protocol)).toBe('new phone again')
  expect(await winner.store.loadTrust(loser.jid, loser.rid)).toMatchObject({ state: 'untrusted' })
})

describe('a losing OMEMO 2 exchange', () => {
  it('stays readable, once, for as long as its sender has not seen the winning one', async () => {
    const clock = { t: 1_000_000 }
    const { winner, loser } = await pair('omemo2', clock)
    await connect(winner, loser, 'omemo2')
    await connect(loser, winner, 'omemo2')
    await send(winner, loser, 'never delivered', 'omemo2')
    for (const text of ['one', 'two', 'three']) {
      const msg = await send(loser, winner, text, 'omemo2')
      expect(await read(winner, loser, msg, 'omemo2')).toBe(text)
      await expect(read(winner, loser, msg, 'omemo2')).rejects.toMatchObject({ code: 'duplicate' })
      clock.t += CROSSED_START_WINDOW_MS + 1
    }
  })
})

describe('a key exchange naming a prekey this device does not hold', () => {
  /** A sender that skips the one-time prekey but still names one, which leaves nothing to consume. */
  async function withoutOneTimeKey(to: Endpoint, pkId: number) {
    const rng = seeded('sender without a one-time prekey')
    const identity = (await (await endpoint('carol@example.org', { t: 0 })).store.loadIdentity())!
    const bundle = await to.account.publishableBundleAsync()
    const start = x3dhInitiator({ identitySeed: identity.edSeed, rng, remoteIdentityEd: bundle.ik, remoteSignedPreKey: bundle.spk })
    const key = rng(32)
    const { ciphertext, tag } = payloadEncrypt(key, enc('no prekey used'))
    const { authMessage } = ratchetEncrypt(initRatchetInitiator(start.sharedSecret, bundle.spk, rng), concatBytes(key, tag),
      concatBytes(identity.edPub, bundle.ik))
    const data = encodeKeyExchange({ pkId, spkId: bundle.spkId, ik: identity.edPub, ek: start.ephemeralPub, message: encodeAuthMessage(authMessage) })
    return { sid: identity.deviceId, keys: [{ jid: to.jid, rid: to.rid, kex: true, data }], payload: ciphertext }
  }

  it('is refused and leaves no session behind', async () => {
    const bob = await endpoint('bob@example.org', { t: 0 })
    const msg = await withoutOneTimeKey(bob, 0x7ffffff0)
    await expect(bob.account.decrypt('carol@example.org', msg.sid, msg)).rejects.toMatchObject({ code: 'malformed' })
    expect(await bob.store.loadSession('carol@example.org', msg.sid)).toBeNull()
  })

  it('cannot bring back a session that has been replaced', async () => {
    const clock = { t: 0 }
    const { winner: sender, loser: receiver } = await pair('omemo2', clock)
    await connect(sender, receiver, 'omemo2')
    const old = await send(sender, receiver, 'old session', 'omemo2')
    expect(decodeKeyExchange(old.keys[0].data).pkId).toBeGreaterThan(0)
    expect(await read(receiver, sender, old, 'omemo2')).toBe('old session')
    await connect(sender, receiver, 'omemo2', true)
    expect(await read(receiver, sender, await send(sender, receiver, 'new session', 'omemo2'), 'omemo2')).toBe('new session')
    for (const archive of [false, true]) await expect(read(receiver, sender, old, 'omemo2', archive)).rejects.toMatchObject({ code: 'malformed' })
    await expectWorkingSession(sender, receiver, 'omemo2')
  })
})

describe('an archive read while a losing exchange is kept', () => {
  it('still moves the working session forward', async () => {
    const clock = { t: 1_000_000 }
    const { winner, loser } = await pair('omemo2', clock)
    await connect(winner, loser, 'omemo2')
    await connect(loser, winner, 'omemo2')
    const won = await send(winner, loser, 'winning start', 'omemo2')
    await read(winner, loser, await send(loser, winner, 'losing start', 'omemo2'), 'omemo2')
    await read(loser, winner, won, 'omemo2')
    await read(winner, loser, await send(loser, winner, 'reply', 'omemo2'), 'omemo2')
    clock.t += CROSSED_START_WINDOW_MS + 1
    const saved = async () => Array.from((await winner.store.loadSession(loser.jid, loser.rid))!)
    const before = await saved()
    for (let i = 0; i < ARCHIVE_CHECKPOINT_STEP; i++) {
      await read(winner, loser, await send(loser, winner, `${i}`, 'omemo2'), 'omemo2', true)
    }
    expect(await saved()).not.toEqual(before)
  })

  it.each(protocols)('does not adopt a restarted %s device', async (protocol) => {
    const clock = { t: 1_000_000 }
    const { winner, loser } = await pair(protocol, clock)
    await connect(winner, loser, protocol)
    await read(loser, winner, await send(winner, loser, 'hello', protocol), protocol)
    await read(winner, loser, await send(loser, winner, 'hello back', protocol), protocol)
    await connect(loser, winner, protocol, true)
    await read(winner, loser, await send(loser, winner, 'restarted', protocol), protocol)
    clock.t += CROSSED_START_WINDOW_MS + 1
    const slot = protocol === 'legacy' ? `@legacy/${loser.jid}` : loser.jid
    const saved = async () => Array.from((await winner.store.loadSession(slot, loser.rid))!)
    const before = await saved()
    for (let i = 0; i <= ARCHIVE_CHECKPOINT_STEP; i++) {
      expect(await read(winner, loser, await send(loser, winner, `${i}`, protocol), protocol, true)).toBe(`${i}`)
    }
    expect(await saved()).toEqual(before)
  })
})
