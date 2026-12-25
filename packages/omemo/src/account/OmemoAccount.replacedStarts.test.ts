import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CROSSED_START_WINDOW_MS, MemoryStore, OmemoAccount, type OmemoMessage } from '../index'
import { decodeLegacyKeyExchange } from '../legacy/wire'

const protocol = 'legacy'
const options = { protocol } as const
const init = (store: MemoryStore, seed: string, clock: { t: number }) => {
  let draw = 0
  return OmemoAccount.create(store, (n) => createHash('shake256', { outputLength: n }).update(`${seed}:${draw++}`).digest(),
    { now: () => clock.t })
}

const pair = (async () => {
  const clock = { t: 1_000_000 }
  const prepared = await Promise.all(['alice@example.org', 'bob@example.org'].map(async (jid) => {
    const store = new MemoryStore()
    const account = await init(store, jid, clock)
    const bundle = await account.publishableBundleAsync(protocol)
    return { jid, bundle, store, rid: account.publishableDeviceId() }
  }))
  return prepared.sort((a, b) => Buffer.compare(a.bundle.ik, b.bundle.ik))
})()

async function endpoints(fluuxOrder: 'higher' | 'lower') {
  const [lower, higher] = await pair
  const clock = { t: 1_000_000 }
  type Prepared = typeof lower
  const openEndpoint = async (endpoint: Prepared, label: string) => {
    const store = Object.assign(new MemoryStore(), structuredClone({ ...endpoint.store }))
    return { ...endpoint, store, account: await init(store, `${endpoint.jid} ${label}`, clock) }
  }
  const [local, remote] = fluuxOrder === 'higher' ? [higher, lower] : [lower, higher]
  return { fluux: await openEndpoint(local, 'local'), peer: await openEndpoint(remote, 'peer'), clock,
    crossedPeer: () => openEndpoint(remote, 'crossed start') }
}

type Endpoint = Awaited<ReturnType<typeof endpoints>>['fluux']
const start = (from: Endpoint, to: Endpoint, replace = false) =>
  from.account.processBundle(to.jid, to.rid, to.bundle, { ...options, replace })
const send = (from: Endpoint, to: Endpoint, text: string) =>
  from.account.encrypt([{ jid: to.jid, deviceIds: [to.rid] }], new TextEncoder().encode(text), options)
const open = (at: Endpoint, from: Endpoint, msg: OmemoMessage, archive = false) =>
  at.account.decryptAuthenticated(from.jid, from.rid, msg, { ...options, archive })
const body = async (...args: Parameters<typeof open>) => new TextDecoder().decode((await open(...args)).content)

describe.each(['higher', 'lower'] as const)('Fluux sorts %s in legacy OMEMO', (order) => {
  it('reads replies on each replaced start without selecting it for sending', async () => {
    const { fluux, peer } = await endpoints(order)
    await start(fluux, peer)
    const first = await send(fluux, peer, 'First start')
    await start(fluux, peer, true)
    const second = await send(fluux, peer, 'Second start')
    await start(fluux, peer, true)
    const third = await send(fluux, peer, 'Third start')

    expect(await body(peer, fluux, first)).toBe('First start')
    expect(await body(fluux, peer, await send(peer, fluux, 'Reply on first'))).toBe('Reply on first')
    expect(await body(peer, fluux, second)).toBe('Second start')
    const secondReply = await send(peer, fluux, 'Reply on second')
    expect(await body(fluux, peer, secondReply, true)).toBe('Reply on second')
    const live = await open(fluux, peer, secondReply)
    expect(new TextDecoder().decode(live.content)).toBe('Reply on second')
    expect(live.replyDue).toBe(false)
    await expect(open(fluux, peer, secondReply)).rejects.toMatchObject({ code: 'duplicate' })

    const pending = await send(fluux, peer, 'Still starting the third session')
    expect(pending.keys[0].kex).toBe(true)
    expect(decodeLegacyKeyExchange(pending.keys[0].data).ek).toEqual(decodeLegacyKeyExchange(third.keys[0].data).ek)
    expect(await body(peer, fluux, third)).toBe('Third start')
    expect(await body(peer, fluux, pending)).toBe('Still starting the third session')
    expect(await body(fluux, peer, await send(peer, fluux, 'Reply on third'))).toBe('Reply on third')
    const followUp = await send(fluux, peer, 'Still using the third start')
    expect(followUp.keys[0].kex).toBe(false)
    expect(await body(peer, fluux, followUp)).toBe('Still using the third start')
  })

  // A legacy client can accept our first start while its own is still in flight. Separate
  // branches of the same peer profile drive those two ratchets without changing either wire engine.
  it.each(['before', 'after'] as const)('reads a reply when the peer sees our first start %s we see theirs', async (when) => {
    const { fluux, peer, crossedPeer } = await endpoints(order)
    const initiatingPeer = await crossedPeer()
    await start(initiatingPeer, fluux)
    const crossing = await send(initiatingPeer, fluux, 'Contact also started')
    await start(fluux, peer)
    const first = await send(fluux, peer, 'Earlier start')
    await start(fluux, peer, true)
    const second = await send(fluux, peer, 'Second start')
    await start(fluux, peer, true)
    const third = await send(fluux, peer, 'Replacement start')

    if (when === 'after') expect(await body(fluux, peer, crossing)).toBe('Contact also started')
    expect(await body(peer, fluux, first)).toBe('Earlier start')
    const reply = await send(peer, fluux, 'Reply to earlier start')
    if (when === 'before') expect(await body(fluux, peer, crossing)).toBe('Contact also started')
    expect(await body(fluux, peer, reply)).toBe('Reply to earlier start')
    expect(await body(peer, fluux, second)).toBe('Second start')
    expect(await body(fluux, peer, await send(peer, fluux, 'Reply to second start'))).toBe('Reply to second start')
    expect(await body(peer, fluux, third)).toBe('Replacement start')
    expect(await body(fluux, peer, await send(peer, fluux, 'Reply to replacement'))).toBe('Reply to replacement')
  })
})

it('starts the old local start’s receive deadline only when the replacement is answered', async () => {
  const { fluux, peer, clock } = await endpoints('higher')
  await start(fluux, peer)
  const first = await send(fluux, peer, 'First start')
  await start(fluux, peer, true)
  const second = await send(fluux, peer, 'Second start')
  await start(fluux, peer, true)
  const third = await send(fluux, peer, 'Third start')
  expect(await body(peer, fluux, first)).toBe('First start')
  expect(await body(peer, fluux, second)).toBe('Second start')
  const early = await send(peer, fluux, 'Before confirmation')
  const draining = await send(peer, fluux, 'Within the receive window')
  const late = await send(peer, fluux, 'After its receive window')
  clock.t += 2 * CROSSED_START_WINDOW_MS
  expect(await body(fluux, peer, early)).toBe('Before confirmation')
  expect(await body(peer, fluux, third)).toBe('Third start')
  expect(await body(fluux, peer, await send(peer, fluux, 'Confirm the newest start'))).toBe('Confirm the newest start')
  clock.t += CROSSED_START_WINDOW_MS - 1
  expect(await body(fluux, peer, draining)).toBe('Within the receive window')
  await start(fluux, peer, true)
  clock.t += 2
  await expect(open(fluux, peer, late)).rejects.toMatchObject({ code: 'malformed' })
})
