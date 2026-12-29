/**
 * Messages read only through the archive must not make a session unreadable, and must stay
 * readable until they are stored.
 */
import { describe, expect, it } from 'vitest'
import { ARCHIVE_CHECKPOINT_STEP, OmemoAccount } from './OmemoAccount'
import { MemoryStore } from '../store/MemoryStore'
import type { OmemoMessage } from '../omemo2/codec'
import type { OmemoProtocol } from '../protocol'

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

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('a device read only through the archive (%s)', (protocol) => {
  it('saves at the checkpoint and remains readable live', async () => {
    const { establish, sendMany, read, send, store } = await pair(protocol)
    await establish()
    const sent = await sendMany(ARCHIVE_CHECKPOINT_STEP + 1)
    store.saves = 0
    for (const [i, message] of sent.entries()) expect(await read(message)).toBe(`message ${i}`)
    expect(store.saves).toBe(1)
    expect(await read(await send('live'), false)).toBe('live')
  }, 30_000)

  it('stays readable while the sender still repeats its key exchange, without using up the prekey', async () => {
    const { sendMany, read, send, store, bob } = await pair(protocol)
    const before = await bob.publishableBundleAsync(protocol)
    const sent = await sendMany(ARCHIVE_CHECKPOINT_STEP + 1)
    store.saves = 0
    for (const index of [0, ARCHIVE_CHECKPOINT_STEP]) expect(await read(sent[index])).toBe(`message ${index}`)
    expect(store.saves).toBe(0)
    expect(await bob.publishableBundleAsync(protocol)).toEqual(before)
    expect(await read(await send('live'), false)).toBe('live')
  }, 30_000)

  // The host stores a walk only once it is complete, so an interruption makes it read everything again.
  it('can be read again after an interruption, and once more live', async () => {
    const { establish, sendMany, read, store, bob } = await pair(protocol)
    await establish()
    const sent = await sendMany(ARCHIVE_CHECKPOINT_STEP + 1)
    for (const message of sent) await read(message)
    const restarted = await OmemoAccount.load(store, rng)
    for (const archive of [true, false]) {
      for (const [i, message] of sent.entries()) {
        expect(dec(await restarted.decrypt('alice@x', message.sid, message, { archive, protocol }))).toBe(`message ${i}`)
      }
    }
    await expect(bob.decrypt('alice@x', sent[0].sid, sent[0], { protocol })).rejects.toMatchObject({ code: 'duplicate' })
  }, 30_000)

  it('reads a backlog newest first', async () => {
    const count = ARCHIVE_CHECKPOINT_STEP + 1
    const { establish, sendMany, read } = await pair(protocol)
    await establish()
    const sent = await sendMany(count)
    for (let i = count - 1; i >= 0; i--) expect(await read(sent[i])).toBe(`message ${i}`)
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
