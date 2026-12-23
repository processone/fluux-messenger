/**
 * Messages read only through the archive must not make a session unreadable, and must stay
 * readable until they are stored.
 */
import { describe, expect, it } from 'vitest'
import { ARCHIVE_CHECKPOINT_STEP, OmemoAccount } from './OmemoAccount'
import { MemoryStore } from '../store/MemoryStore'
import type { OmemoMessage } from '../omemo2/codec'
import type { OmemoProtocol } from '../protocol'
import { concatBytes } from '../primitives/bytes'
import { hmacSha256 } from '../primitives/hash'
import { deserializeRatchet, serializeRatchet } from '../ratchet/ratchet'

const enc = (text: string) => new TextEncoder().encode(text)
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const rng = (size: number) => crypto.getRandomValues(new Uint8Array(size))

class CountingStore extends MemoryStore {
  saves = 0
  override async saveSession(...args: Parameters<MemoryStore['saveSession']>) {
    this.saves++
    return super.saveSession(...args)
  }
}

async function pair(protocol: OmemoProtocol) {
  const aliceStore = new MemoryStore()
  const alice = await OmemoAccount.create(aliceStore, rng)
  const store = new CountingStore()
  const bob = await OmemoAccount.create(store, rng)
  const from = alice.publishableDeviceId()
  const to = bob.publishableDeviceId()
  await alice.processBundle('bob@x', to, await bob.publishableBundleAsync(protocol), { protocol })
  const send = (text: string) => alice.encrypt([{ jid: 'bob@x', deviceIds: [to] }], enc(text), { protocol })
  const read = async (message: OmemoMessage, archive = true) => dec(await bob.decrypt('alice@x', from, message, { archive, protocol }))
  /** Both sides have answered each other, so messages stop carrying the key exchange. */
  const establish = async () => {
    await read(await send('hello'), false)
    await alice.decrypt('bob@x', to, await bob.encrypt([{ jid: 'alice@x', deviceIds: [from] }], enc('hi'), { protocol }), { protocol })
  }
  const sendMany = async (count: number) => {
    const sent: OmemoMessage[] = []
    for (let i = 0; i < count; i++) sent.push(await send(`message ${i}`))
    return sent
  }
  return { alice, aliceStore, bob, store, from, to, send, sendMany, read, establish }
}

/** Move a sender's chain forward as `count` sent messages would, without encrypting them. */
async function fastForward(store: MemoryStore, peer: string, deviceId: number, count: number) {
  const blob = (await store.loadSession(peer, deviceId))!
  const head = 4 + new DataView(blob.buffer, blob.byteOffset).getUint32(0)
  const state = deserializeRatchet(blob.slice(head))
  for (let i = 0; i < count; i++) state.sendChain = hmacSha256(state.sendChain!, new Uint8Array([0x02]))
  state.ns += count
  await store.saveSession(peer, deviceId, concatBytes(blob.slice(0, head), serializeRatchet(state)))
}

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('a device read only through the archive (%s)', (protocol) => {
  it('stays readable past a thousand messages, then live', async () => {
    const { establish, sendMany, read, send, store } = await pair(protocol)
    await establish()
    const sent = await sendMany(1_300)
    store.saves = 0
    for (const [i, message] of sent.entries()) expect(await read(message)).toBe(`message ${i}`)
    expect(store.saves).toBe(Math.floor(1_300 / ARCHIVE_CHECKPOINT_STEP))
    expect(await read(await send('live'), false)).toBe('live')
  }, 30_000)

  it('stays readable while the sender still repeats its key exchange, without using up the prekey', async () => {
    const { sendMany, read, send, store, bob } = await pair(protocol)
    const before = await bob.publishableBundleAsync(protocol)
    const sent = await sendMany(1_100)
    store.saves = 0
    for (const index of [0, 500, 1_000, 1_099]) expect(await read(sent[index])).toBe(`message ${index}`)
    expect(store.saves).toBe(0)
    expect(await bob.publishableBundleAsync(protocol)).toEqual(before)
    expect(await read(await send('live'), false)).toBe('live')
  }, 30_000)

  // The host stores a walk only once it is complete, so an interruption makes it read everything again.
  it('can be read again after an interruption, and once more live', async () => {
    const { establish, sendMany, read, store, bob } = await pair(protocol)
    await establish()
    const sent = await sendMany(600)
    for (const message of sent) await read(message)
    const restarted = await OmemoAccount.load(store, rng)
    for (const archive of [true, false]) {
      for (const [i, message] of sent.entries()) {
        expect(dec(await restarted.decrypt('alice@x', message.sid, message, { archive, protocol }))).toBe(`message ${i}`)
      }
    }
    await expect(bob.decrypt('alice@x', sent[0].sid, sent[0], { protocol })).rejects.toMatchObject({ code: 'duplicate' })
  }, 30_000)

  it.each([900, 1_200])('reads a backlog of %i messages newest first', async (count) => {
    const { establish, sendMany, read } = await pair(protocol)
    await establish()
    const sent = await sendMany(count)
    for (let i = count - 1; i >= 0; i--) expect(await read(sent[i])).toBe(`message ${i}`)
  }, 30_000)

  it('recovers a session left thousands of messages behind, by archive or live', async () => {
    const { establish, read, send, store, aliceStore, from, to } = await pair(protocol)
    const slot = (jid: string) => protocol === 'legacy' ? `@legacy/${jid}` : jid
    await establish()
    const behind = (await store.loadSession(slot('alice@x'), from))!
    await fastForward(aliceStore, slot('bob@x'), to, 13_000)
    const message = await send('far ahead')
    expect(await read(message, false)).toBe('far ahead')

    await store.saveSession(slot('alice@x'), from, behind)
    store.saves = 0
    expect(await read(message)).toBe('far ahead')
    expect(store.saves).toBe(1)
    await fastForward(aliceStore, slot('bob@x'), to, 13_000)
    expect(await read(await send('further still'))).toBe('further still')
  }, 30_000)

  it('keeps working in both directions after a checkpoint', async () => {
    const { alice, bob, establish, sendMany, read, send, from, to } = await pair(protocol)
    await establish()
    for (const message of await sendMany(300)) await read(message)
    const reply = await bob.encrypt([{ jid: 'alice@x', deviceIds: [from] }], enc('reply'), { protocol })
    expect(reply.keys[0].kex).toBe(false)
    expect(dec(await alice.decrypt('bob@x', to, reply, { protocol }))).toBe('reply')
    expect(await read(await send('after'), false)).toBe('after')
  }, 30_000)

  it('ends our own key exchange once an archived answer is far enough to be saved', async () => {
    const { bob, to } = await pair(protocol)
    const carol = await OmemoAccount.create(new MemoryStore(), rng)
    const dev = carol.publishableDeviceId()
    await bob.processBundle('carol@x', dev, await carol.publishableBundleAsync(protocol), { protocol })
    const start = await bob.encrypt([{ jid: 'carol@x', deviceIds: [dev] }], enc('start'), { protocol })
    await carol.decrypt('bob@x', to, start, { protocol })
    for (let i = 0; i < ARCHIVE_CHECKPOINT_STEP; i++) {
      const answer = await carol.encrypt([{ jid: 'bob@x', deviceIds: [to] }], enc(`answer ${i}`), { protocol })
      expect(dec(await bob.decrypt('carol@x', dev, answer, { archive: true, protocol }))).toBe(`answer ${i}`)
    }
    const next = await bob.encrypt([{ jid: 'carol@x', deviceIds: [dev] }], enc('next'), { protocol })
    expect(next.keys[0].kex).toBe(false)
    expect(dec(await carol.decrypt('bob@x', to, next, { protocol }))).toBe('next')
  }, 30_000)

  it('saves its position while it keeps its own start from a crossed start, so later messages still open', async () => {
    // Both devices start at once. The device whose start loses accepts the other's and keeps its own
    // as a spare until the other answers; meanwhile it reads that device only through the archive.
    const [first, second] = await Promise.all([0, 1].map(async () => {
      const store = new MemoryStore()
      const account = await OmemoAccount.create(store, rng)
      return { store, account, id: account.publishableDeviceId(), ik: (await account.publishableBundleAsync(protocol)).ik }
    }))
    const [high, low] = Buffer.compare(first.ik, second.ik) > 0 ? [{ ...first, jid: 'high@x' }, { ...second, jid: 'low@x' }]
      : [{ ...second, jid: 'high@x' }, { ...first, jid: 'low@x' }]
    await low.account.processBundle(high.jid, high.id, await high.account.publishableBundleAsync(protocol), { protocol })
    await high.account.processBundle(low.jid, low.id, await low.account.publishableBundleAsync(protocol), { protocol })
    const send = (text: string) => high.account.encrypt([{ jid: low.jid, deviceIds: [low.id] }], enc(text), { protocol })
    const read = async (message: OmemoMessage, archive = true) =>
      dec(await low.account.decrypt(high.jid, high.id, message, { archive, protocol }))
    expect(await read(await send('start'), false)).toBe('start')
    const slot = protocol === 'legacy' ? `@legacy/${low.jid}` : low.jid
    // Each archived message is farther ahead than half the skip limit, so reading it saves the position.
    await fastForward(high.store, slot, low.id, 20_000)
    expect(await read(await send('far ahead'))).toBe('far ahead')
    await fastForward(high.store, slot, low.id, 20_000)
    expect(await read(await send('further still'))).toBe('further still')
    expect(await read(await send('live'), false)).toBe('live')
    const reply = await low.account.encrypt([{ jid: high.jid, deviceIds: [high.id] }], enc('reply'), { protocol })
    expect(dec(await high.account.decrypt(low.jid, low.id, reply, { protocol }))).toBe('reply')
    expect(await read(await send('after'), false)).toBe('after')
  }, 30_000)

  it('saves nothing for a message that fails authentication', async () => {
    const { establish, sendMany, read, store } = await pair(protocol)
    await establish()
    const sent = await sendMany(400)
    const forged = structuredClone(sent[399])
    forged.payload![0] ^= 0xff
    store.saves = 0
    await expect(read(forged)).rejects.toMatchObject({ code: 'malformed' })
    expect(store.saves).toBe(0)
    expect(await read(sent[0])).toBe('message 0')
  }, 30_000)
})
