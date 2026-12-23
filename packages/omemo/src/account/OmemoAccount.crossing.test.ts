// Two devices can start a session with each other at the same moment, and either can replace its
// session before it has heard from the other. Whatever the order, a server delivers each device's
// messages in the order they were sent, and then all of them must open.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CROSSED_START_WINDOW_MS, MemoryStore, OmemoAccount, type OmemoMessage, type OmemoProtocol } from '../index'
import { ARCHIVE_CHECKPOINT_STEP } from './OmemoAccount'

const seeded = (seed: string) => {
  let draw = 0
  return (n: number) => Uint8Array.from(createHash('shake256', { outputLength: n }).update(`${seed}:${draw++}`).digest())
}

/** An account with its keys for both versions. Making those is slow, so each test works on a copy. */
const prepared = new Map<string, Promise<MemoryStore>>()
async function prepare(jid: string) {
  const store = new MemoryStore()
  await (await OmemoAccount.create(store, seeded(jid))).publishableBundleAsync('legacy')
  return store
}

async function endpoint(jid: string, clock: { t: number }) {
  if (!prepared.has(jid)) prepared.set(jid, prepare(jid))
  const store = Object.assign(new MemoryStore(), structuredClone({ ...await prepared.get(jid)! }))
  const account = await OmemoAccount.create(store, seeded(`${jid} running`), { now: () => clock.t })
  return { jid, account, store, rid: account.publishableDeviceId(), inbox: [] as Array<{ msg: OmemoMessage; text: string }>, started: false }
}
type Endpoint = Awaited<ReturnType<typeof endpoint>>

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('replacing a session during a crossed start (%s)', (protocol) => {
  const connect = async (from: Endpoint, to: Endpoint, replace = false) => {
    from.started = true
    await from.account.processBundle(to.jid, to.rid, await to.account.publishableBundleAsync(protocol), { protocol, replace })
  }
  /** The new session is announced with an empty message. */
  const announced = async (from: Endpoint, to: Endpoint) => from.account.repairSession(
    to.jid, to.rid, await to.account.publishableBundleAsync(protocol),
    async (msg) => { to.inbox.push({ msg, text: '' }); return true }, { protocol, replace: async () => true })
  /** The new session starts with the next message sent. */
  const silent = (from: Endpoint, to: Endpoint) => connect(from, to, true)

  const send = async (from: Endpoint, to: Endpoint, text: string) => {
    if (!from.started) await connect(from, to)
    const msg = await from.account.encrypt([{ jid: to.jid, deviceIds: [to.rid] }], new TextEncoder().encode(text), { protocol })
    to.inbox.push({ msg, text })
    return msg
  }
  const open = async (at: Endpoint, from: Endpoint, msg: OmemoMessage) =>
    new TextDecoder().decode(await at.account.decrypt(from.jid, msg.sid, msg, { protocol }))
  const record = async (at: Endpoint, from: Endpoint) =>
    (await at.store.loadSession(protocol === 'legacy' ? `@legacy/${from.jid}` : from.jid, from.rid))!
  /** Every ratchet `at` stores for its session with `from`: the session's own first, then those it keeps beside it. */
  const kept = async (at: Endpoint, from: Endpoint) => {
    const blob = await record(at, from)
    const head = 4 + new DataView(blob.buffer, blob.byteOffset).getUint32(0)
    const ratchets = [Array.from(blob.slice(head))]
    JSON.parse(new TextDecoder().decode(blob.slice(4, head)), (key, value) => {
      if (key === 'ratchet') ratchets.push(value)
      return value
    })
    return ratchets.map((ratchet) => JSON.stringify(ratchet))
  }
  const readNext = async (at: Endpoint, from: Endpoint) => {
    const { msg, text } = at.inbox.shift()!
    expect(await open(at, from, msg).catch((err: Error) => `(${err.message})`), `message "${text}"`).toBe(text)
  }

  async function strangers() {
    const clock = { t: 1_000_000 }
    const [a, b] = [await endpoint('alice@example.org', clock), await endpoint('bob@example.org', clock)]
    const [aKey, bKey] = await Promise.all([a, b].map(async ({ account }) => (await account.publishableBundleAsync(protocol)).ik))
    // `high` is the device whose start wins when both start at once.
    const [high, low] = Buffer.compare(aKey, bKey) > 0 ? [a, b] : [b, a]
    return { high, low, clock }
  }

  /**
   * Plays `order`, one letter per step. Capitals are the winning device, small letters the losing one:
   * `S`/`s` sends a message, `R`/`r` reads the next one it was sent, `N`/`n` starts a new session.
   */
  async function play(order: string, replace: typeof announced) {
    const ends = await strangers()
    let sent = 0
    for (const step of order) {
      const [self, other] = step === step.toUpperCase() ? [ends.high, ends.low] : [ends.low, ends.high]
      if (step.toUpperCase() === 'S') await send(self, other, `${step}${sent++}`)
      else if (step.toUpperCase() === 'R') await readNext(self, other)
      else await replace(self, other)
    }
    return ends
  }

  async function finish({ high, low, clock }: Awaited<ReturnType<typeof strangers>>) {
    while (high.inbox.length + low.inbox.length) {
      if (high.inbox.length) await readNext(high, low)
      if (low.inbox.length) await readNext(low, high)
    }
    let last: OmemoMessage[] = []
    for (let round = 0; round < 4; round++) {
      last = [await send(high, low, `high ${round}`)]
      await readNext(low, high)
      last.push(await send(low, high, `low ${round}`))
      await readNext(high, low)
      clock.t += 2 * CROSSED_START_WINDOW_MS
    }
    return last
  }

  describe.each([['announced', announced], ['silent', silent]] as const)('%s', (_how, replace) => {
    it.each([
      ['the winner, with a message on its way', 'SsRsN'],
      ['the winner, before that message is sent', 'SsRNs'],
      ['the winner, before it hears of the other start', 'SSNsrs'],
      ['the winner, once its start was answered', 'SsrsNRs'],
      ['the loser, before it hears of the other start', 'SsnsRr'],
      ['the loser, after the winner read its start', 'SsRnsr'],
      ['the loser, between messages of the winner', 'SSsRnrs'],
    ])('opens everything and settles when one side does: %s', async (_who, order) => {
      const last = await finish(await play(order, replace))
      expect(last.map(({ keys }) => keys[0].kex)).toEqual([false, false])
    })

    it.each([
      ['before either hears of it', 'sSSNnsSrs'],
      ['the loser first', 'SSSsnNssRr'],
      ['the winner first', 'SSNssSns'],
    ])('opens everything when both sides do, %s', async (_when, order) => {
      await finish(await play(order, replace))
    })
  })

  it('opens what the other device sends on our first start, however long we stay silent', async () => {
    // The winner accepts the new session, which the loser gives up on reading the winner's start.
    const { high, low, clock } = await play('SsnRRr', announced)
    for (let i = 0; i < 3; i++) {
      await send(low, high, `one way ${i}`)
      await readNext(high, low)
      clock.t += 2 * CROSSED_START_WINDOW_MS
    }
    const late = protocol === 'omemo2' ? await send(low, high, 'late') : undefined
    high.inbox = []
    await send(high, low, 'answer')
    await readNext(low, high)
    await send(low, high, 'settled')
    await readNext(high, low)
    clock.t += CROSSED_START_WINDOW_MS + 1
    if (late) await expect(open(high, low, late)).rejects.toMatchObject({ code: 'malformed' })
    await send(low, high, 'still fine')
    await readNext(high, low)
  })

  describe.each([['announced', announced], ['silent', silent]] as const)('replaced again, %s', (_how, replace) => {
    /**
     * The winner replaces an answered session, the loser answers the new one, and a message the loser
     * sent on the first session before it heard of the new one is held back.
     */
    async function replacedOnce() {
      const ends = await play('sRSr', replace)
      const { high, low } = ends
      const late = await send(low, high, 'late')
      high.inbox.pop()
      const [first] = await kept(high, low)
      await replace(high, low)
      await send(high, low, 'new session')
      while (low.inbox.length) await readNext(low, high)
      await send(low, high, 'answer')
      await readNext(high, low)
      return { ...ends, late, first }
    }

    it('still opens a delayed message on the first session until that session\'s own hour ends', async () => {
      const { high, low, late } = await replacedOnce()
      await replace(high, low)
      expect(await open(high, low, late)).toBe('late')
    })

    it('keeps the first session through another replacement before any answer, within its hour', async () => {
      const { high, low, late, first } = await replacedOnce()
      await replace(high, low)
      await replace(high, low)
      expect(await kept(high, low)).toContain(first)
      expect(await open(high, low, late)).toBe('late')
    })

    it('drops the first session at a replacement before any answer once its hour ended', async () => {
      const { high, low, clock, late, first } = await replacedOnce()
      await replace(high, low)
      clock.t += CROSSED_START_WINDOW_MS + 1
      await replace(high, low)
      expect(await kept(high, low)).not.toContain(first)
      await expect(open(high, low, late)).rejects.toThrow()
    })

    it('does not open a delayed message on the first session once its own hour ended', async () => {
      const { high, low, clock, late } = await replacedOnce()
      clock.t += CROSSED_START_WINDOW_MS / 2
      await replace(high, low)
      clock.t += CROSSED_START_WINDOW_MS / 2 + 1
      await expect(open(high, low, late)).rejects.toThrow()
    })

    it('drops a first session that had already expired, and no longer opens its delayed message', async () => {
      const { high, low, clock, late, first } = await replacedOnce()
      expect(await kept(high, low)).toContain(first)
      clock.t += CROSSED_START_WINDOW_MS + 1
      await replace(high, low)
      expect(await kept(high, low)).not.toContain(first)
      await expect(open(high, low, late)).rejects.toThrow()
    })
  })

  describe('a lost start, when the other device starts over', () => {
    /** The winner reads the loser's start as the exchange that lost, while a later message on it is held back. */
    async function lostStart() {
      const ends = await strangers()
      const { high, low } = ends
      await send(high, low, 'winner start')
      await send(low, high, 'loser start')
      const late = await send(low, high, 'late')
      high.inbox.pop()
      await readNext(high, low)
      const [, lost] = await kept(high, low)
      return { ...ends, late, lost }
    }
    /** The loser gives up on its start and the winner accepts the new one. */
    const startOver = async (high: Endpoint, low: Endpoint) => {
      await announced(low, high)
      await readNext(high, low)
    }
    // A legacy exchange that lost reads for an hour; an OMEMO 2 one for as long as its sender uses it.
    const readsLate = protocol === 'omemo2'

    it('still opens a delayed message on the lost start just after', async () => {
      const { high, low, late, lost } = await lostStart()
      await startOver(high, low)
      expect(await kept(high, low)).toContain(lost)
      expect(await open(high, low, late)).toBe('late')
    })

    it('reads a delayed message on the lost start only as long as it would have without the new start', async () => {
      const { high, low, clock, late } = await lostStart()
      clock.t += CROSSED_START_WINDOW_MS - 1000
      await startOver(high, low)
      clock.t += 2000
      if (readsLate) expect(await open(high, low, late)).toBe('late')
      else await expect(open(high, low, late)).rejects.toThrow()
    })

    it('keeps a lost start that ended before the new start only while it would still read it', async () => {
      const { high, low, clock, late, lost } = await lostStart()
      clock.t += CROSSED_START_WINDOW_MS + 1
      await startOver(high, low)
      expect((await kept(high, low)).includes(lost)).toBe(readsLate)
      if (readsLate) expect(await open(high, low, late)).toBe('late')
      else await expect(open(high, low, late)).rejects.toThrow()
    })
  })

  it.each([['announced', announced], ['silent', silent]] as const)(
    'reads an archived message the other device sent on our own start without switching to it (%s)', async (_how, replace) => {
      const ends = await play('SsnsRr', replace)
      const { high, low } = ends
      // The winner accepts the loser's new start, which the loser still keeps as its own beside the winner's.
      while (high.inbox.length) await readNext(high, low)
      const before = Array.from(await record(low, high))
      // Read from the archive, a message this far ahead saves the position of the session it continues.
      let far!: OmemoMessage
      for (let i = 0; i < ARCHIVE_CHECKPOINT_STEP; i++) far = await send(high, low, `far ${i}`)
      low.inbox = []
      const archived = await low.account.decrypt(high.jid, far.sid, far, { protocol, archive: true })
      expect(new TextDecoder().decode(archived)).toBe(`far ${ARCHIVE_CHECKPOINT_STEP - 1}`)
      expect(Array.from(await record(low, high))).toEqual(before)
      await send(high, low, 'live')
      await readNext(low, high)
      await finish(ends)
    })
})
