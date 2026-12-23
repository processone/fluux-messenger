// Replacing a session is only safe if the one it replaces keeps reading what was sent before the
// other device heard of the change, however late it hears, and never takes over again.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CROSSED_START_WINDOW_MS, MemoryStore, OmemoAccount, type OmemoMessage, type OmemoProtocol } from '../index'

const enc = (s: string) => new TextEncoder().encode(s)

const seeded = (seed: string) => {
  let draw = 0
  return (n: number) => Uint8Array.from(createHash('shake256', { outputLength: n }).update(`${seed}:${draw++}`).digest())
}

async function endpoint(jid: string, clock: { t: number }) {
  const store = new MemoryStore()
  const account = await OmemoAccount.create(store, seeded(jid), { now: () => clock.t })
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
})
