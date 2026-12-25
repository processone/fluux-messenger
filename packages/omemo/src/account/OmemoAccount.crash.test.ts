// The app can stop between any two writes. A message is only gone once it was handed over, so
// whichever write is the last to happen, the server's next delivery of it must still open, once.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CROSSED_START_WINDOW_MS, MemoryStore, OmemoAccount, type OmemoMessage, type OmemoProtocol } from '../index'
import { decodeKeyExchange } from '../omemo2/wire'
import { decodeLegacyKeyExchange } from '../legacy/wire'
import type { PreKeyRecord, SessionRecord, TrustRecord } from '../store/types'

const enc = (s: string) => new TextEncoder().encode(s)

const seeded = (seed: string) => {
  let draw = 0
  return (n: number) => Uint8Array.from(createHash('shake256', { outputLength: n }).update(`${seed}:${draw++}`).digest())
}

/** Stops accepting writes after `writesLeft` more of them, until it is set again. */
class CrashingStore extends MemoryStore {
  writesLeft = Infinity
  private write(apply: () => Promise<void>): Promise<void> {
    if (this.writesLeft <= 0) return Promise.reject(new Error('the app stopped'))
    this.writesLeft--
    return apply()
  }
  override savePreKey(id: number, r: PreKeyRecord) { return this.write(() => super.savePreKey(id, r)) }
  override removePreKey(id: number) { return this.write(() => super.removePreKey(id)) }
  override saveSession(peer: string, id: number, s: SessionRecord) { return this.write(() => super.saveSession(peer, id, s)) }
  override saveTrust(peer: string, id: number, t: TrustRecord) { return this.write(() => super.saveTrust(peer, id, t)) }
}

/** An account with its keys for both versions. Making those is slow, so each test works on a copy. */
const prepared = new Map<string, Promise<CrashingStore>>()
async function prepare(jid: string) {
  const store = new CrashingStore()
  const account = await OmemoAccount.create(store, seeded(jid))
  await account.publishableBundleAsync('legacy')
  return store
}

async function endpoint(jid: string, clock: { t: number }) {
  if (!prepared.has(jid)) prepared.set(jid, prepare(jid))
  const store = Object.assign(new CrashingStore(), structuredClone({ ...await prepared.get(jid)! }))
  const account = await OmemoAccount.create(store, seeded(`${jid} running`), { now: () => clock.t })
  return { jid, store, account, rid: account.publishableDeviceId(), clock }
}
type Endpoint = Awaited<ReturnType<typeof endpoint>>

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('stopping while a new session is saved (%s)', (protocol) => {
  const connect = async (from: Endpoint, to: Endpoint, replace = false) =>
    from.account.processBundle(to.jid, to.rid, await to.account.publishableBundleAsync(protocol), { protocol, replace })
  const send = (from: Endpoint, to: Endpoint, text: string) =>
    from.account.encrypt([{ jid: to.jid, deviceIds: [to.rid] }], enc(text), { protocol })
  const read = async (at: Endpoint, from: Endpoint, msg: OmemoMessage, archive = false) =>
    new TextDecoder().decode(await at.account.decrypt(from.jid, msg.sid, msg, { protocol, archive }))

  const repair = async (from: Endpoint, to: Endpoint, _replace = true) => from.account.repairSession(
    to.jid, to.rid, await to.account.publishableBundleAsync(protocol), async () => true, { protocol, replace: async () => true })
  const failToRecord = (at: Endpoint, from: Endpoint, msg: OmemoMessage) => at.account.decryptAuthenticated(from.jid, msg.sid, msg, {
    protocol, onAuthenticated: async () => { throw new Error('not recorded') },
  })

  const heldPreKeys = async (at: Endpoint) => (await at.store.listPreKeyIds()).filter((id) => (id > 0xffffffff) === (protocol === 'legacy'))

  /** Reads `msg` with only `writes` writes going through, then starts the app again. */
  async function crashReading(at: Endpoint, from: Endpoint, msg: OmemoMessage, writes: number): Promise<boolean> {
    at.store.writesLeft = writes
    const finished = await read(at, from, msg).then(() => true, (err: Error) => {
      expect(err.message).toBe('the app stopped')
      return false
    })
    at.store.writesLeft = Infinity
    at.account = await OmemoAccount.create(at.store, seeded(`${at.jid} restarted ${writes}`), { now: () => at.clock.t })
    return finished
  }

  async function strangers() {
    const clock = { t: 1_000_000 }
    const [a, b] = [await endpoint('alice@example.org', clock), await endpoint('bob@example.org', clock)]
    const [aKey, bKey] = await Promise.all([a, b].map(async ({ account }) => (await account.publishableBundleAsync(protocol)).ik))
    // `low` is the device whose start loses when both start at once.
    const [low, high] = Buffer.compare(aKey, bKey) < 0 ? [a, b] : [b, a]
    return { low, high }
  }

  interface Arrival { at: Endpoint; from: Endpoint; msg: OmemoMessage }
  const arrivals: Record<string, () => Promise<Arrival>> = {
    'a first message': async () => {
      const { low: from, high: at } = await strangers()
      await connect(from, at)
      return { at, from, msg: await send(from, at, 'the message') }
    },
    'a crossed start that loses': async () => {
      const { low: from, high: at } = await strangers()
      await connect(from, at)
      await connect(at, from)
      await send(at, from, 'crossing')
      return { at, from, msg: await send(from, at, 'the message') }
    },
    'a crossed start that loses to a replacement': async () => {
      const { low: from, high: at } = await strangers()
      await connect(from, at)
      await connect(at, from)
      await send(at, from, 'crossing')
      await connect(at, from, true)
      return { at, from, msg: await send(from, at, 'the message') }
    },
    'a crossed start that wins': async () => {
      const { low: at, high: from } = await strangers()
      await connect(from, at)
      await connect(at, from)
      await send(at, from, 'crossing')
      return { at, from, msg: await send(from, at, 'the message') }
    },
    'a new session that replaces a working one': async () => {
      const { low: from, high: at } = await strangers()
      await connect(from, at)
      await read(at, from, await send(from, at, 'hi'))
      await read(from, at, await send(at, from, 'hello'))
      await connect(from, at, true)
      return { at, from, msg: await send(from, at, 'the message') }
    },
  }

  describe.each(Object.keys(arrivals))('%s', (name) => {
    /** Runs `check` once for each write the reading makes, with the app stopped just before it. */
    async function atEveryWrite(check: (arrival: Arrival, writes: number) => Promise<void>) {
      let writes = 0
      for (;; writes++) {
        const arrival = await arrivals[name]()
        if (await crashReading(arrival.at, arrival.from, arrival.msg, writes)) break
        await check(arrival, writes)
      }
      expect(writes).toBeGreaterThanOrEqual(3)
    }

    it.each([['soon after', 0], ['much later', 2 * CROSSED_START_WINDOW_MS]])('opens once when the server delivers it again %s', (_when, delay) => atEveryWrite(async ({ at, from, msg }, writes) => {
      at.clock.t += delay
      await expect(failToRecord(at, from, msg), `after ${writes} writes`).rejects.toThrow('not recorded')
      expect(await read(at, from, msg), `after ${writes} writes`).toBe('the message')
      await expect(read(at, from, msg), `after ${writes} writes`).rejects.toMatchObject({ name: 'OmemoError' })
      expect(await heldPreKeys(at)).toHaveLength(100)
      expect(await at.store.loadTrust(from.jid, from.rid)).toBeTruthy()
      expect(await read(from, at, await send(at, from, 'answer'))).toBe('answer')
      expect(await read(at, from, await send(from, at, 'and on'))).toBe('and on')
    }))

    it('opens from the archive as often as it is read, then once live', () => atEveryWrite(async ({ at, from, msg }, writes) => {
      expect(await read(at, from, msg, true), `after ${writes} writes`).toBe('the message')
      expect(await read(at, from, msg, true), `after ${writes} writes`).toBe('the message')
      expect(await read(at, from, msg), `after ${writes} writes`).toBe('the message')
    }))

    it('stays closed to a copy sent long after the conversation went on', () => atEveryWrite(async ({ at, from, msg }, writes) => {
      const next = await send(from, at, 'next')
      expect(await read(at, from, next), `after ${writes} writes`).toBe('next')
      await connect(from, at, true)
      expect(await read(at, from, await send(from, at, 'another session'))).toBe('another session')
      expect(await read(from, at, await send(at, from, 'answer'))).toBe('answer')
      at.clock.t += 2 * CROSSED_START_WINDOW_MS
      expect(await read(at, from, await send(from, at, 'later'))).toBe('later')
      const used = await heldPreKeys(at)
      await read(at, from, msg).catch(() => undefined)
      await expect(read(at, from, msg), `after ${writes} writes`).rejects.toMatchObject({ name: 'OmemoError' })
      expect(used).toHaveLength(100)
      expect(await read(at, from, await send(from, at, 'undisturbed'))).toBe('undisturbed')
    }))

    it.each([['replaces', connect], ['repairs', repair]] as const)(
      'deletes the key when this device %s the session instead', (_how, startOver) => atEveryWrite(async ({ at, from }, writes) => {
        await startOver(at, from, true)
        expect(await heldPreKeys(at), `after ${writes} writes`).toHaveLength(100)
      }))

    it('deletes the key when the other device starts over instead', () => atEveryWrite(async ({ at, from }, writes) => {
      await connect(from, at, true)
      expect(await read(at, from, await send(from, at, 'new session'))).toBe('new session')
      expect(await heldPreKeys(at), `after ${writes} writes`).toHaveLength(100)
    }))
  })

  it('does not give the key to another exchange that names it', async () => {
    const { at, from, msg } = await arrivals['a first message']()
    const exchangeOf = (m: OmemoMessage) => (protocol === 'legacy' ? decodeLegacyKeyExchange : decodeKeyExchange)(m.keys[0].data)
    const published = await at.account.publishableBundleAsync(protocol)
    // The starting device picks a prekey at random, so offer as few as it accepts.
    const named = published.preKeys.filter(({ id }) => id === exchangeOf(msg).pkId)
    const bundle = { ...published, preKeys: [...named, ...published.preKeys.filter((key) => key !== named[0]).slice(0, 24)] }
    expect(await crashReading(at, from, msg, 2)).toBe(false)
    // A replacement never names the prekey of the start it replaces, but the same device restored
    // from a backup taken before that start no longer knows which prekey it named.
    let other: OmemoMessage
    let attempt = 0
    do {
      const restored = await endpoint(from.jid, at.clock)
      restored.account = await OmemoAccount.create(restored.store, seeded(`${from.jid} restored ${attempt++}`), { now: () => at.clock.t })
      await restored.account.processBundle(at.jid, at.rid, bundle, { protocol })
      other = await send(restored, at, 'same key')
    } while (exchangeOf(other).pkId !== exchangeOf(msg).pkId)
    await expect(read(at, from, other)).rejects.toMatchObject({ code: 'malformed' })
  })

  it('still asks for the reply the interrupted reading never sent', async () => {
    const { at, from, msg } = await arrivals['a first message']()
    expect(await crashReading(at, from, msg, 2)).toBe(false)
    expect(await at.account.decryptAuthenticated(from.jid, msg.sid, msg, { protocol })).toMatchObject({ replyDue: true })
  })

  it('keeps a later message on a losing start until its reader has recorded it', async () => {
    const { at, from, msg } = await arrivals['a crossed start that loses']()
    expect(await read(at, from, msg)).toBe('the message')
    const later = await send(from, at, 'later')
    await expect(failToRecord(at, from, later)).rejects.toThrow('not recorded')
    expect(await read(at, from, later)).toBe('later')
  })
})
