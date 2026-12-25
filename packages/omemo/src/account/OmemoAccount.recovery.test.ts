// Replacing a session is only safe if the one it replaces keeps reading what was sent before the
// other device heard of the change, however late it hears, and never takes over again.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CROSSED_START_WINDOW_MS, MemoryStore, OmemoAccount, type OmemoMessage, type OmemoProtocol, type Rng } from '../index'
import { decodeKeyExchange } from '../omemo2/wire'
import { decodeLegacyKeyExchange } from '../legacy/wire'

const enc = (s: string) => new TextEncoder().encode(s)

const seeded = (seed: string) => {
  let draw = 0
  return (n: number) => Uint8Array.from(createHash('shake256', { outputLength: n }).update(`${seed}:${draw++}`).digest())
}

async function endpoint(jid: string, clock: { t: number }, rng: Rng = seeded(jid)) {
  const store = new MemoryStore()
  const account = await OmemoAccount.create(store, rng, { now: () => clock.t })
  return { jid, store, account, rid: account.publishableDeviceId() }
}
type Endpoint = Awaited<ReturnType<typeof endpoint>>

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('replacing a session (%s)', (protocol) => {
  const send = (from: Endpoint, to: Endpoint, text: string) =>
    from.account.encrypt([{ jid: to.jid, deviceIds: [to.rid] }], enc(text), { protocol })
  const read = async (at: Endpoint, from: Endpoint, msg: OmemoMessage) =>
    new TextDecoder().decode(await at.account.decrypt(from.jid, msg.sid, msg, { protocol }))

  async function replace(from: Endpoint, to: Endpoint, allowed: () => Promise<boolean> = async () => true) {
    const sent: OmemoMessage[] = []
    await from.account.repairSession(to.jid, to.rid, await to.account.publishableBundleAsync(protocol),
      async (msg) => { sent.push(msg); return true }, { protocol, replace: allowed })
    return sent
  }

  async function connected() {
    const clock = { t: 1_000_000 }
    const [alice, bob] = [await endpoint('alice@example.org', clock), await endpoint('bob@example.org', clock)]
    await alice.account.processBundle(bob.jid, bob.rid, await bob.account.publishableBundleAsync(protocol), { protocol })
    expect(await read(bob, alice, await send(alice, bob, 'hi'))).toBe('hi')
    expect(await read(alice, bob, await send(bob, alice, 'hello'))).toBe('hello')
    return { alice, bob, clock }
  }

  it.each([['the side that started it', true], ['the side that answered', false]])(
    'still opens what was on its way, for %s', async (_who, starter) => {
      const { alice, bob } = await connected()
      const [at, from] = starter ? [alice, bob] : [bob, alice]
      const late = [await send(from, at, 'one'), await send(from, at, 'two')]
      const [opening] = await replace(at, from)
      expect(await read(at, from, late[1])).toBe('two')
      expect(await read(from, at, opening)).toBe('')
      expect(await read(at, from, await send(from, at, 'new session'))).toBe('new session')
      expect(await read(at, from, late[0])).toBe('one')
      await expect(read(at, from, late[0])).rejects.toMatchObject({ name: 'OmemoError' })
      expect(await read(from, at, await send(at, from, 'and back'))).toBe('and back')
    })

  it('waits for the other device to answer before the old session ends, then lets it end', async () => {
    const { alice, bob, clock } = await connected()
    const [opening] = await replace(alice, bob)
    clock.t += 30 * CROSSED_START_WINDOW_MS
    expect(await read(alice, bob, await send(bob, alice, 'back after a day'))).toBe('back after a day')
    const [soon, tooLate] = [await send(bob, alice, 'soon'), await send(bob, alice, 'too late')]
    await read(bob, alice, opening)
    await read(alice, bob, await send(bob, alice, 'answer'))
    clock.t += CROSSED_START_WINDOW_MS
    expect(await read(alice, bob, soon)).toBe('soon')
    clock.t += 1
    await expect(read(alice, bob, tooLate)).rejects.toMatchObject({ code: 'malformed', noMatchingKey: true })
    expect(await read(alice, bob, await send(bob, alice, 'still fine'))).toBe('still fine')
  })

  it('keeps the session the other device is on through a second unanswered replacement', async () => {
    const { alice, bob } = await connected()
    await replace(alice, bob)
    const [opening] = await replace(alice, bob)
    expect(await read(alice, bob, await send(bob, alice, 'never saw the first'))).toBe('never saw the first')
    await read(bob, alice, opening)
    expect(await read(alice, bob, await send(bob, alice, 'answer'))).toBe('answer')
  })

  it('never returns to the replaced session when its first message is delivered again', async () => {
    const clock = { t: 1_000_000 }
    const [alice, bob] = [await endpoint('alice@example.org', clock), await endpoint('bob@example.org', clock)]
    await bob.account.processBundle(alice.jid, alice.rid, await alice.account.publishableBundleAsync(protocol), { protocol })
    const first = [await send(bob, alice, 'first'), await send(bob, alice, 'second')]
    expect(await read(alice, bob, first[0])).toBe('first')
    await read(bob, alice, await send(alice, bob, 'reply'))
    clock.t += CROSSED_START_WINDOW_MS + 1
    const [opening] = await replace(alice, bob)
    await read(bob, alice, opening)
    await read(alice, bob, await send(bob, alice, 'answer'))
    clock.t += CROSSED_START_WINDOW_MS + 1
    for (const msg of first) await expect(read(alice, bob, msg)).rejects.toMatchObject({ code: 'malformed' })
    expect(await read(alice, bob, await send(bob, alice, 'unchanged'))).toBe('unchanged')
    expect(await read(bob, alice, await send(alice, bob, 'both ways'))).toBe('both ways')
  })

  it('leaves the session alone unless replacing is allowed, and asks one repair at a time', async () => {
    const { alice, bob } = await connected()
    expect(await replace(alice, bob, async () => false)).toEqual([])
    let due = true
    const once = async () => { const was = due; due = false; return was }
    const sent = await Promise.all([replace(alice, bob, once), replace(alice, bob, once)])
    expect(sent.flat()).toHaveLength(1)
  })

  it.each([['sorts higher', true], ['sorts lower', false]])(
    'reaches a device whose own start we can never open, when its key %s', async (_order, higher) => {
      const clock = { t: 1_000_000 }
      const ends = [await endpoint('alice@example.org', clock), await endpoint('bob@example.org', clock)]
      const keys = await Promise.all(ends.map(async ({ account }) => (await account.publishableBundleAsync(protocol)).ik))
      const [high, low] = Buffer.compare(keys[0], keys[1]) > 0 ? ends : [ends[1], ends[0]]
      const [stuck, reader] = higher ? [high, low] : [low, high]
      const bundle = await reader.account.publishableBundleAsync(protocol)
      await stuck.account.processBundle(reader.jid, reader.rid, bundle, { protocol })
      // The reader lost every prekey the start could name, as after restoring an older backup.
      const removed = reader.store
      for (const id of await removed.listPreKeyIds()) await removed.removePreKey(id)
      await expect(read(reader, stuck, await send(stuck, reader, 'x'))).rejects.toMatchObject({ noMatchingKey: true })
      for (let attempt = 0; attempt < 2; attempt++) {
        const [opening] = await replace(reader, stuck)
        await read(stuck, reader, opening)
        expect(await read(stuck, reader, await send(reader, stuck, 'hi'))).toBe('hi')
      }
      expect(await read(reader, stuck, await send(stuck, reader, 'readable'))).toBe('readable')
    })

  it('is accepted at the second attempt by a device that takes the first for a crossed start', async () => {
    const clock = { t: 1_000_000 }
    const ends = [await endpoint('alice@example.org', clock), await endpoint('bob@example.org', clock)]
    const keys = await Promise.all(ends.map(async ({ account }) => (await account.publishableBundleAsync(protocol)).ik))
    const [high, low] = Buffer.compare(keys[0], keys[1]) > 0 ? ends : [ends[1], ends[0]]
    await high.account.processBundle(low.jid, low.rid, await low.account.publishableBundleAsync(protocol), { protocol })
    await read(low, high, await send(high, low, 'x'))
    await read(high, low, await send(low, high, 'y'))
    // A session its peer answered on no longer repeats its key exchange.
    const answeredAfterReset = async () => {
      const [opening] = await replace(low, high)
      await read(high, low, opening)
      expect(await read(low, high, await send(high, low, 'answer'))).toBe('answer')
      const next = await send(low, high, 'next')
      expect(await read(high, low, next)).toBe('next')
      return !next.keys[0].kex
    }
    expect(await answeredAfterReset()).toBe(false)
    expect(await answeredAfterReset()).toBe(true)
    expect(await read(high, low, await send(low, high, 'and back'))).toBe('and back')
  })

  it('settles on one session when both sides replace it at once', async () => {
    const { alice, bob } = await connected()
    const [[fromAlice], [fromBob]] = [await replace(alice, bob), await replace(bob, alice)]
    await read(bob, alice, fromAlice)
    await read(alice, bob, fromBob)
    for (const text of ['a', 'b', 'c']) {
      expect(await read(bob, alice, await send(alice, bob, text))).toBe(text)
      expect(await read(alice, bob, await send(bob, alice, text))).toBe(text)
    }
  })

  // A device deletes a one-time prekey when it reads the first start naming it, and a start it has
  // not read yet keeps that prekey published. Conversations', Gajim's and Dino's libraries failed
  // every message of a replacement that named it again.
  describe('before the other device read the start it replaces', () => {
    const exchangeOf = (m: OmemoMessage) => (protocol === 'legacy' ? decodeLegacyKeyExchange : decodeKeyExchange)(m.keys[0].data)
    // Each prekey pick draws 4 bytes. Repeating them sends every start to the same place in an
    // unchanged bundle: the 1-in-100 collision, made certain.
    const picks = (seed: string) => {
      const rng = seeded(seed)
      const control: { repeat: boolean; rng: Rng } = { repeat: false, rng: (n) => control.repeat && n === 4 ? new Uint8Array(4) : rng(n) }
      return control
    }

    async function unread() {
      const clock = { t: 1_000_000 }
      const alicePicks = picks('alice@example.org')
      const alice = await endpoint('alice@example.org', clock, alicePicks.rng)
      alicePicks.repeat = true
      const bob = await endpoint('bob@example.org', clock)
      const bundle = await bob.account.publishableBundleAsync(protocol)
      await alice.account.processBundle(bob.jid, bob.rid, bundle, { protocol })
      const first = await send(alice, bob, 'first start')
      expect(exchangeOf(first).pkId).toBe(bundle.preKeys[0].id)
      return { alice, bob, first, clock }
    }

    it.each([
      ['repairs', (from: Endpoint, to: Endpoint) => replace(from, to)],
      ['replaces', async (from: Endpoint, to: Endpoint) => {
        await from.account.processBundle(to.jid, to.rid, await to.account.publishableBundleAsync(protocol), { protocol, replace: true })
        return []
      }],
    ] as const)('opens the new start after the old one when this device %s the session', async (_how, startOver) => {
      const { alice, bob, first } = await unread()
      const opening = await startOver(alice, bob)
      const next = await send(alice, bob, 'on the new start')
      expect(await read(bob, alice, first)).toBe('first start')
      for (const msg of opening) expect(await read(bob, alice, msg)).toBe('')
      expect(await read(bob, alice, next)).toBe('on the new start')
      expect(await read(alice, bob, await send(bob, alice, 'answer'))).toBe('answer')
    })

    it('opens each of four starts in order when this device replaces three times', async () => {
      const { alice, bob, first } = await unread()
      const openings = [...await replace(alice, bob), ...await replace(alice, bob), ...await replace(alice, bob)]
      const next = await send(alice, bob, 'on the fourth start')
      expect(await read(bob, alice, first)).toBe('first start')
      for (const opening of openings) expect(await read(bob, alice, opening)).toBe('')
      expect(await read(bob, alice, next)).toBe('on the fourth start')
      expect(await read(alice, bob, await send(bob, alice, 'answer'))).toBe('answer')
    })

    it('opens each start in order when the other device took over with its own start in between', async () => {
      const clock = { t: 1_000_000 }
      const controls = [picks('alice@example.org'), picks('bob@example.org')]
      const ends = [await endpoint('alice@example.org', clock, controls[0].rng), await endpoint('bob@example.org', clock, controls[1].rng)]
      const keys = await Promise.all(ends.map(async ({ account }) => (await account.publishableBundleAsync(protocol)).ik))
      // A start from a device whose key sorts higher takes over from ours; a lower one loses the crossing.
      const low = Buffer.compare(keys[0], keys[1]) < 0 ? 0 : 1
      const [at, other] = [ends[low], ends[1 - low]]
      controls[low].repeat = true
      await at.account.processBundle(other.jid, other.rid, await other.account.publishableBundleAsync(protocol), { protocol })
      const first = await send(at, other, 'first start')
      const [second] = await replace(at, other)
      await other.account.processBundle(at.jid, at.rid, await at.account.publishableBundleAsync(protocol), { protocol })
      expect(await read(at, other, await send(other, at, 'its own start'))).toBe('its own start')
      const [third] = await replace(at, other)
      const next = await send(at, other, 'on the third start')
      expect(await read(other, at, first)).toBe('first start')
      expect(await read(other, at, second)).toBe('')
      expect(await read(other, at, third)).toBe('')
      expect(await read(other, at, next)).toBe('on the third start')
      expect(await read(at, other, await send(other, at, 'answer'))).toBe('answer')
    })

    it('opens each start in order when the replaced session was saved before it listed named prekeys', async () => {
      const { alice, bob, first } = await unread()
      const [second] = await replace(alice, bob)
      // Such a record keeps the first start only as the session's spare, as the previous release saved it.
      const slot = protocol === 'legacy' ? `@legacy/${bob.jid}` : bob.jid
      const blob = (await alice.store.loadSession(slot, bob.rid))!
      const head = 4 + new DataView(blob.buffer, blob.byteOffset).getUint32(0)
      const meta = JSON.parse(new TextDecoder().decode(blob.slice(4, head)))
      expect(meta.unansweredPreKeys).toBeDefined()
      delete meta.unansweredPreKeys
      const json = enc(JSON.stringify(meta))
      const length = new Uint8Array(4)
      new DataView(length.buffer).setUint32(0, json.length)
      await alice.store.saveSession(slot, bob.rid, Uint8Array.from([...length, ...json, ...blob.slice(head)]))
      const [third] = await replace(alice, bob)
      const next = await send(alice, bob, 'on the third start')
      expect(await read(bob, alice, first)).toBe('first start')
      expect(await read(bob, alice, second)).toBe('')
      expect(await read(bob, alice, third)).toBe('')
      expect(await read(bob, alice, next)).toBe('on the third start')
      expect(await read(alice, bob, await send(bob, alice, 'answer'))).toBe('answer')
    })

    // A legacy bundle may list a single prekey; an OMEMO 2 bundle lists at least 25.
    if (protocol === 'legacy') {
      it('keeps the old start when the bundle offers no other prekey', async () => {
        const { alice, bob, first } = await unread()
        const published = await bob.account.publishableBundleAsync(protocol)
        const spent = { ...published, preKeys: published.preKeys.filter(({ id }) => id === exchangeOf(first).pkId) }
        await expect(alice.account.processBundle(bob.jid, bob.rid, spent, { protocol, replace: true }))
          .rejects.toThrow('named by an earlier start')
        const sent: OmemoMessage[] = []
        await expect(alice.account.repairSession(bob.jid, bob.rid, spent, async (msg) => { sent.push(msg); return true },
          { protocol, replace: async () => true })).rejects.toThrow('named by an earlier start')
        expect(sent).toEqual([])
        const next = await send(alice, bob, 'still the first start')
        expect(exchangeOf(next).pkId).toBe(exchangeOf(first).pkId)
        expect(await read(bob, alice, first)).toBe('first start')
        expect(await read(bob, alice, next)).toBe('still the first start')
        expect(await read(alice, bob, await send(bob, alice, 'answer'))).toBe('answer')
      })

      it('names the prekey of a start the other device never read once it answered a later one', async () => {
        const { alice, bob, first, clock } = await unread()
        const [opening] = await replace(alice, bob)
        expect(await read(bob, alice, opening)).toBe('')
        expect(await read(alice, bob, await send(bob, alice, 'answer'))).toBe('answer')
        clock.t += CROSSED_START_WINDOW_MS + 1
        expect(await read(bob, alice, await send(alice, bob, 'after the replaced session ended'))).toBe('after the replaced session ended')
        const published = await bob.account.publishableBundleAsync(protocol)
        const unused = { ...published, preKeys: published.preKeys.filter(({ id }) => id === exchangeOf(first).pkId) }
        const sent: OmemoMessage[] = []
        await alice.account.repairSession(bob.jid, bob.rid, unused, async (msg) => { sent.push(msg); return true }, { protocol, replace: async () => true })
        expect(await read(bob, alice, sent[0])).toBe('')
        expect(await read(bob, alice, await send(alice, bob, 'on the new start'))).toBe('on the new start')
      })
    }
  })
})
