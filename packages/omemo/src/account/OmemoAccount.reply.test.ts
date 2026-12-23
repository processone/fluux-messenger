// When a device must be answered with an empty message: to confirm its key exchange, and as a
// heartbeat that lets its ratchet turn (XEP-0384 "Business Rules").
import { describe, expect, it, vi } from 'vitest'
import { OmemoAccount } from './OmemoAccount'
import type { OmemoMessage } from '../omemo2/codec'
import { MemoryStore } from '../store/MemoryStore'
import type { OmemoProtocol } from '../protocol'

// Hundreds of real key agreements take a while on a busy machine.
vi.setConfig({ testTimeout: 30_000 })

const rng = (n: number) => crypto.getRandomValues(new Uint8Array(n))
const enc = (text: string) => new TextEncoder().encode(text)

async function pair(protocol: OmemoProtocol) {
  const alice = await OmemoAccount.create(new MemoryStore(), rng)
  const bob = await OmemoAccount.create(new MemoryStore(), rng)
  const from = alice.publishableDeviceId()
  const to = bob.publishableDeviceId()
  await alice.processBundle('bob@x', to, await bob.publishableBundleAsync(protocol), { protocol })
  const send = (text = 'hi') => alice.encrypt([{ jid: 'bob@x', deviceIds: [to] }], enc(text), { protocol })
  const due = async (message: OmemoMessage, archive = false) =>
    (await bob.decryptAuthenticated('alice@x', from, message, { archive, protocol })).replyDue
  /** Bob answers with an empty message; whether it reaches Alice is up to the test. */
  const reply = () => bob.encrypt([{ jid: 'alice@x', deviceIds: [from] }], new Uint8Array(0), { protocol })
  const receive = (message: OmemoMessage) => alice.decryptAuthenticated('bob@x', to, message, { protocol })
  return { alice, bob, from, to, send, due, reply, receive }
}

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('empty replies (%s)', (protocol) => {
  it('is due for a key exchange until it is sent, and ends the exchange', async () => {
    const { send, due, reply, receive } = await pair(protocol)
    expect(await due(await send())).toBe(true)
    expect(await due(await send())).toBe(true)
    const answer = await reply()
    expect(await due(await send())).toBe(false)
    expect((await receive(answer)).replyDue).toBe(false)
    const next = await send()
    expect(next.keys[0].kex).toBe(false)
    expect(await due(next)).toBe(false)
  })

  it('is due at counter 53, and turning the ratchet restarts the count', async () => {
    const { send, due, reply, receive } = await pair(protocol)
    await due(await send())
    await receive(await reply())
    for (let round = 0; round < 2; round++) {
      for (let counter = 0; counter < 53; counter++) expect(await due(await send())).toBe(false)
      expect(await due(await send())).toBe(true)
      expect((await receive(await reply())).replyDue).toBe(false)
    }
  })

  it('is due again every 53 messages when the answer never arrives', async () => {
    const { send, due, reply } = await pair(protocol)
    const at: number[] = []
    for (let counter = 0; counter < 170; counter++) {
      if (await due(await send())) {
        at.push(counter)
        await reply()
      }
    }
    expect(at).toEqual([0, 53, 106, 159])
  })

  it('is due when messages lost on the way hide counter 53', async () => {
    const { send, due, reply, receive } = await pair(protocol)
    await due(await send())
    await receive(await reply())
    const sent = []
    for (let i = 0; i < 71; i++) sent.push(await send())
    expect(await due(sent[70])).toBe(true)
    await reply()
    expect(await due(sent[60])).toBe(false)
  })

  it('is not due for archive reads, but for the live message that follows them', async () => {
    const { send, due, reply, receive } = await pair(protocol)
    expect(await due(await send(), true)).toBe(false)
    expect(await due(await send())).toBe(true)
    await receive(await reply())
    for (let i = 0; i < 300; i++) expect(await due(await send(), true)).toBe(false)
    expect(await due(await send())).toBe(true)
  })

  it('is never due from both sides of a crossed start', async () => {
    const { alice, bob, from, to, send } = await pair(protocol)
    await bob.processBundle('alice@x', from, await alice.publishableBundleAsync(protocol), { protocol })
    const fromAlice = await send()
    const fromBob = await bob.encrypt([{ jid: 'alice@x', deviceIds: [from] }], enc('hi'), { protocol })
    const results = [
      await alice.decryptAuthenticated('bob@x', to, fromBob, { protocol }),
      await bob.decryptAuthenticated('alice@x', from, fromAlice, { protocol }),
    ]
    // A legacy device still sends on its own start then, where a reply would confirm nothing.
    expect(results.filter(({ replyDue }) => replyDue)).toHaveLength(protocol === 'legacy' ? 0 : 1)
  })
})
