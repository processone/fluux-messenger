import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { liveMessagingFixture, loopbackWebSocket, type LivePeer } from './messagingFixture'
import { recoveryPlan } from './recoveryPlan'

const seed = process.env.OMEMO_STRESS_SEED
const plan = recoveryPlan(Number(seed ?? 0))

// Hold the actual replacement transport past the fixture's one-second SM
// window. A fresh stream invalidates any retry suspended on its predecessor.
async function disconnect(sender: LivePeer) {
  const prior = await sender.network('pause')
  const online = sender.reconnectAt(Date.now()).catch((error: unknown) => error)
  try {
    await expect.poll(async () => (await sender.network('status')).offline).toBe(true)
    await sleep(2200)
  } finally { await sender.network('resume') }
  expect(await online).toEqual({ sameManager: true, observedDisconnect: true })
  expect((await sender.network('status')).sessions.slice(prior.sessions.length)).toEqual(['fresh'])
}

it.runIf(seed !== undefined)(`recovery seed ${seed} ${JSON.stringify(plan)}`, async () => {
  const ws = loopbackWebSocket(process.env.OMEMO_LIVE_WS)
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!ws || !stateRoot || process.env.OMEMO_LIVE_CLAIMS !== '1') throw new Error('Requires disposable claims fixture')
  const { protocol, count, cut } = plan
  const fixture = liveMessagingFixture(ws)
  const open = () => fixture.connect('sender', 'desktop', ['omemo2', 'legacy'], {
    stateRoot, manualArchive: true, opportunistic: true, rotationClock: Date.now(),
  })
  try {
    let sender = await open()
    const user = protocol === 'legacy' ? 'legacy' : 'modern'
    const receiver = await fixture.connect(user, 'phone', [protocol])
    const refused = await fixture.connect(user, 'refused', [protocol])
    const to = receiver.jid
    const from = sender.jid
    await sender.decide({ peer: to, fingerprint: receiver.fingerprint, decision: 'verified' })
    await sender.decide({ peer: to, fingerprint: refused.fingerprint, decision: 'untrusted' })
    const trust = async (blocked = false) => {
      // Check persisted decisions before any discovery can refresh the listing.
      for (const phone of [receiver, refused]) {
        const stored = await sender.previousTrust({ jid: to, deviceId: String(phone.device), fingerprint: phone.fingerprint })
        expect(stored).toBe(phone === receiver ? 'verified' : 'untrusted')
      }
      // PEP notifications can invalidate an in-flight list read after reconnect.
      // Check every snapshot, including the ones that cannot authorize a route.
      for (let attempt = 0; attempt < 10; attempt++) {
        const { identities, listUnavailable } = await sender.trust(to)
        expect(identities).toHaveLength(2)
        for (const phone of [receiver, refused]) {
          const row = identities.find(item => item.deviceId === phone.device)
          expect(row?.fingerprint === phone.fingerprint).toBe(true)
          expect(row?.trust).toBe(phone === receiver ? 'verified' : 'untrusted')
          expect(row?.usedForEncryption).toBe(!listUnavailable && phone === receiver)
        }
        if (blocked) {
          expect(listUnavailable).toBe(true)
          return
        }
        if (!listUnavailable) return
        await sleep(100)
      }
      throw new Error('Device lists never became authoritative')
    }
    await trust()
    const secure = { format: [protocol], hasClearContent: false, recipients: {
      omemo2: protocol === 'omemo2' ? [{ device: receiver.device, jid: to }] : [],
      legacy: protocol === 'legacy' ? [{ device: receiver.device }] : [],
    } }
    const bodies = Array.from({ length: count }, () => randomUUID())
    const [sent] = await Promise.all([
      sender.burst({ to, bodies, cutAfter: cut, persist: true }),
      (async () => {
        await expect.poll(() => receiver.receivedIds(from), { timeout: 15_000 }).toHaveLength(cut)
        await sender.network('cut')
      })(),
    ])
    const ids = sent.ids
    expect(new Set(ids).size).toBe(count)
    expect(sent.wireIds).toEqual(ids)
    expect(sent.outgoing).toMatchObject(ids.map(() => secure))
    const expected = ids.map((id, i) => ({ id, body: bodies[i] }))
    const checkpoint = async (after: number) => {
      const rows = await sender.outbox(to)
      expect(rows.map(row => row.id)).toEqual(ids)
      expect(rows.every((row, i) => row.body === bodies[i])).toBe(true)
      await trust()
      expect(await receiver.receivedIds(from)).toEqual(ids.slice(0, after))
    }
    const withholdList = async (after: number) => {
      if (after !== plan.unavailableAfter) return
      const cursor = await sender.sentCursor()
      await sender.fault({ peer: to, version: protocol })
      try {
        await expect(sender.reconcile({ to })).rejects.toThrow('device list could not be read')
        await trust(true)
        expect(await sender.sentSince({ from: cursor, to, allow: '' })).toBe(0)
      } finally { await sender.fault(null) }
      await checkpoint(after)
    }
    await disconnect(sender)
    await checkpoint(cut)
    await withholdList(cut)

    // The test chooses the failure boundary only. The worker must load its
    // own outbox, claim recovery and derive every retry from the real MAM.
    const interrupt = async (after: number, fault: 'crash' | 'disconnect', reading = false) => {
      if (reading) await sender.recovery('hold')
      const pending = sender.reconcile({ to, pauseAt: reading ? undefined : after })
        .then(() => 'unexpected completion', (err: Error) => err.message)
      await expect.poll(() => sender.recovery('status'), { timeout: 15_000 }).toMatchObject(
        reading ? { reading: true } : { paused: true })
      await expect.poll(() => receiver.receivedIds(from)).toEqual(ids.slice(0, after))
      if (fault === 'crash') {
        const prior = sender
        await prior.crash()
        expect(await pending).toContain('Peer worker exited')
        sender = await open()
        expect(sender.device).toBe(prior.device)
        expect(sender.fingerprint === prior.fingerprint).toBe(true)
      } else {
        const cursor = await sender.sentCursor()
        await disconnect(sender)
        await sender.recovery('release')
        expect(await pending).toContain('Recovery stream changed')
        expect(await sender.sentSince({ from: cursor, to, allow: '' })).toBe(0)
      }
      await checkpoint(after)
    }
    if (plan.crashDuringRead) await interrupt(cut, 'crash', true)
    for (const { after, fault } of plan.retries) {
      await interrupt(after, fault)
      await withholdList(after)
    }
    const last = plan.retries[1].after
    const suffix = ids.slice(last)
    expect(await sender.reconcile({ to })).toMatchObject({
      archived: ids.slice(0, last), retried: suffix, wireIds: suffix, outgoing: suffix.map(() => secure),
    })
    await receiver.wait(expected[count - 1])
    expect(await sender.reconcile({ to })).toEqual({ archived: ids, retried: [], wireIds: [], outgoing: [] })
    expect(await sender.claims()).toEqual([])
    await checkpoint(count)
    const ordinals = ids.map((_, i) => i + 1)
    expect((await sender.archive({ peer: to })).wire.filter(Boolean)).toEqual(ordinals)
    expect(await receiver.timeline({ peer: from, expected })).toEqual(ordinals)
    for (const sample of expected) {
      expect(await receiver.observe(sample)).toMatchObject({ events: 1, delivered: 1, wire: [secure] })
      expect(await refused.observe(sample)).toMatchObject({ exposed: 0, delivered: 0 })
    }
    await sender.retireOutbox(to)
  } finally { await fixture.close() }
}, 150_000)
