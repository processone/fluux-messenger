import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { liveMessagingFixture, loopbackWebSocket, type LivePeer } from './messagingFixture'
import type { Protocol } from './messagingPeer'

const ws = loopbackWebSocket(process.env.OMEMO_LIVE_WS)
const day = 24 * 60 * 60 * 1000
const period = 28 * day
const start = Date.UTC(2026, 9, 1, 12)

function firstExchangeIds(encoded: string) {
  const wire = Buffer.from(encoded, 'base64')
  let offset = 0
  function field(tag: number): number {
    if (wire[offset++] !== tag) throw new Error('Expected canonical XEP-0384 key-exchange ID field')
    let value = 0
    for (let shift = 0; shift <= 28 && offset < wire.length; shift += 7) {
      const byte = wire[offset++]
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw new Error('Missing XEP-0384 key-exchange ID')
  }
  return { pkId: field(8), spkId: field(16) }
}

describe.runIf(ws)('desktop signed prekey rotation over ejabberd', () => {
  const observations: Record<string, unknown> = {}
  afterAll(async () => {
    const directory = process.env.OMEMO_LIVE_EVIDENCE
    if (!directory) return
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'omemo-rotation-observations.json'), JSON.stringify(observations, null, 2))
  })

  function scenario(name: string, run: (lab: Awaited<ReturnType<typeof setup>>) => Promise<object>) {
    it(name, async () => {
      const lab = await setup()
      try { observations[name] = await run(lab) } finally {
        try { await lab.fixture.close() } finally { await rm(lab.root, { recursive: true, force: true }) }
      }
    }, 120_000)
  }

  async function setup() {
    const root = await mkdtemp(join(process.env.OMEMO_LIVE_STATE ?? tmpdir(), 'omemo-rotation-'))
    const fixture = liveMessagingFixture(ws!)
    return { root, fixture, connect: (user: string, rotationClock?: number, formats: Protocol[] = ['omemo2'], rejectInitialRotationPublish = false) =>
      fixture.connect(user, 'desktop', formats, { stateRoot: root, opportunistic: true, manualArchive: true,
        rotationClock, rejectInitialRotationPublish }) }
  }

  async function protectedSend(from: LivePeer, to: LivePeer, body: string, version: Protocol = 'omemo2') {
    const result = await from.send({ to: to.jid, body, inspectExchange: true })
    expect(result.code).toBeUndefined()
    expect(result.id).toBeTruthy()
    expect(result.outgoing).toHaveLength(1)
    expect(result.outgoing[0]).toMatchObject({ format: [version], hasClearContent: false })
    expect(result.outgoing[0].recipients[version]).toContainEqual(expect.objectContaining({ device: to.device }))
    return { id: result.id!, body, wire: result.outgoing[0] }
  }

  async function exactlyOnce(peer: LivePeer, sample: { id: string; body: string }) {
    await peer.wait(sample)
    const observed = await peer.observe(sample)
    expect(observed.wire).toHaveLength(1)
    expect(observed).toMatchObject({ events: 1, delivered: 1 })
  }

  const bundle = (observer: LivePeer, owner: LivePeer, version: Protocol = 'omemo2') =>
    observer.bundle({ owner: owner.jid, device: owner.device, version })

  scenario('delivers an old first exchange just before expiry and rejects a different one after pruning', async ({ connect }) => {
    const stable = await connect('rotationstable')
    const legacy = await connect('rotationlegacy', undefined, ['legacy'])
    const target = await connect('rotationtarget', start, ['omemo2', 'legacy'])
    const send = (from: LivePeer, to: LivePeer, body: string, version?: Protocol) =>
      protectedSend(from, to, body, version).then((sample) => exactlyOnce(to, sample))
    await send(target, legacy, 'The library ordered another copy.', 'legacy')
    await send(stable, target, 'The reading group meets at the library.')
    await send(target, stable, 'I reserved the table by the window.')
    await target.decide({ peer: stable.jid, fingerprint: stable.fingerprint, decision: 'verified' })
    // Select delayed starts only from the pool published after the warm-up.
    const warmPool = (await target.rotationSnapshot()).preKeys
    await expect.poll(async () => (await bundle(stable, target)).preKeys).toEqual(warmPool)
    const original = await bundle(stable, target)
    const legacyBefore = await bundle(legacy, target, 'legacy')
    expect(legacyBefore.preKeys).toHaveLength(100)
    expect(original.preKeys).toHaveLength(100)
    const delayed = await connect('rotationdelayed')
    const expired = await connect('rotationexpired')
    const archivePeer = await connect('rotationarchive')
    async function hold(peer: LivePeer, body: string, select: number[]) {
      const message = await peer.holdFirst({ to: target.jid, device: target.device, body, select })
      const { spkId, pkId } = firstExchangeIds(message.exchange)
      expect(spkId).toBe(original.signed)
      expect(select).toContain(pkId)
      expect(message.wire).toMatchObject({ format: ['omemo2'], hasClearContent: false })
      return { id: message.id, body, spkId, pkId }
    }
    const held = await hold(delayed, 'The north entrance is open until six.', original.preKeys.slice(0, 30))
    const later = await hold(expired, 'Please bring the new reading list.', original.preKeys.slice(30, 60))
    const archived = await hold(archivePeer, 'I will bring a copy of the agenda.', original.preKeys.slice(60, 90))
    const due = start + period
    await target.rotateAt(due)
    const newBundle = await bundle(stable, target)
    expect(newBundle.signed).not.toBe(original.signed)
    expect(newBundle.item).toBe(original.item)
    expect(await bundle(legacy, target, 'legacy')).toEqual(legacyBefore)
    const grace = await target.rotationSnapshot()
    expect(grace).toMatchObject({ previous: original.signed, confirmedAt: due, expiresAt: due + period })
    await target.logout()
    await archivePeer.releaseFirst(archived.id)

    const exactExpiry = due + period
    const resumed = await connect('rotationtarget', exactExpiry - 1, ['omemo2', 'legacy'])
    expect(resumed.device).toBe(target.device)
    expect(resumed.fingerprint).toBe(target.fingerprint)
    expect((await resumed.trust(stable.jid)).identities.find((row) => row.fingerprint === stable.fingerprint)?.trust).toBe('verified')
    const persisted = await resumed.rotationSnapshot()
    expect(persisted).toMatchObject({ active: newBundle.signed, previous: original.signed, expiresAt: exactExpiry, originalSlot: false })
    expect(persisted.preKeys).toEqual(expect.arrayContaining([held.pkId, later.pkId, archived.pkId]))
    const { archiveIds, ...read } = await resumed.archive({ peer: archivePeer.jid, expected: [archived] })
    expect(archiveIds).toEqual([expect.stringMatching(/\S/)])
    expect(read).toEqual({ readable: [1], wire: [1], earlierWire: [] })
    const afterArchive = await resumed.rotationSnapshot()
    const archiveSessionWrites = afterArchive.sessionWrites - persisted.sessionWrites
    expect(archiveSessionWrites).toBe(0)
    expect(afterArchive).toEqual(persisted)
    expect(await bundle(stable, resumed)).toEqual(newBundle)

    await delayed.releaseFirst(held.id)
    await exactlyOnce(resumed, held)
    const afterDelayed = await resumed.rotationSnapshot()
    expect(afterDelayed.sessionWrites).toBeGreaterThan(persisted.sessionWrites)
    expect(afterDelayed.preKeys).not.toContain(held.pkId)
    expect(afterDelayed.preKeys).toEqual(expect.arrayContaining([later.pkId, archived.pkId]))
    await send(resumed, delayed, 'Thanks, I will use that entrance.')
    const fresh = await connect('rotationfresh')
    const freshFirst = await fresh.holdFirst({ to: target.jid, device: target.device, body: 'The library has confirmed our reservation.' })
    const freshId = firstExchangeIds(freshFirst.exchange).spkId
    expect(freshId).toBe(newBundle.signed)
    await fresh.releaseFirst(freshFirst.id)
    await exactlyOnce(resumed, { id: freshFirst.id, body: 'The library has confirmed our reservation.' })

    await resumed.rotateAt(exactExpiry)
    const pruned = await resumed.rotationSnapshot()
    expect(pruned.previous).toBe(newBundle.signed)
    expect(pruned.originalSlot).toBe(false)
    expect(pruned.preKeys).toContain(later.pkId)
    const publishedAtExpiry = await bundle(stable, resumed)
    expect(publishedAtExpiry.preKeys).toEqual(pruned.preKeys)
    const beforeTrust = await resumed.previousTrust({ jid: expired.jid, deviceId: String(expired.device), fingerprint: expired.fingerprint })
    const cursor = await resumed.sentCursor()
    await expired.releaseFirst(later.id)
    const refused = await resumed.observe(later)
    expect(refused.wire).toHaveLength(1)
    expect(refused.wire[0]).toMatchObject({ format: ['omemo2'], hasClearContent: false })
    expect(refused.delivered).toBe(0)
    expect(refused.exposed).toBe(0)
    const afterExpiry = await resumed.rotationSnapshot()
    const expiredSessionWrites = afterExpiry.sessionWrites - pruned.sessionWrites
    expect(expiredSessionWrites).toBe(0)
    expect(afterExpiry).toEqual(pruned)
    expect(await bundle(stable, resumed)).toEqual(publishedAtExpiry)
    expect(await resumed.sentSince({ from: cursor, to: expired.jid, allow: '' })).toBe(0)
    expect(await resumed.previousTrust({ jid: expired.jid, deviceId: String(expired.device), fingerprint: expired.fingerprint })).toEqual(beforeTrust)
    const [stableCursor, resumedCursor] = await Promise.all([stable.sentCursor(), resumed.sentCursor()])
    const ongoing = await protectedSend(stable, resumed, 'We can keep our regular timeslot.')
    await exactlyOnce(resumed, ongoing)
    const reply = await protectedSend(resumed, stable, 'I will keep the reservation.')
    await exactlyOnce(stable, reply)
    expect(ongoing.wire.recipients.omemo2).toContainEqual(expect.objectContaining({ device: resumed.device, keyExchange: false }))
    expect(reply.wire.recipients.omemo2).toContainEqual(expect.objectContaining({ device: stable.device, keyExchange: false }))
    expect(await stable.sentSince({ from: stableCursor, to: resumed.jid, allow: ongoing.id })).toBe(0)
    expect(await resumed.sentSince({ from: resumedCursor, to: stable.jid, allow: reply.id })).toBe(0)
    await send(resumed, legacy, 'The legacy copy is still available.', 'legacy')
    expect(await bundle(legacy, resumed, 'legacy')).toEqual(legacyBefore)
    return { oldSigned: original.signed, replacement: newBundle.signed, heldOneTime: held.pkId,
      expiredOneTime: later.pkId, archiveOneTime: archived.pkId, archive: read, freshSigned: freshId,
      oldMessageDeliveries: 1, expiredMessageDeliveries: refused.delivered, expiresAt: persisted.expiresAt,
      legacySigned: legacyBefore.signed, legacySignedDigest: legacyBefore.signedDigest, legacyPool: legacyBefore.preKeys.length,
      archiveSessionWrites, expiredSessionWrites, expiredBodyExposures: refused.exposed,
      preservedDeviceFingerprintTrustAndProtectedFollowUp: true, freshExchangesOrRepairsInEstablishedSession: 0 }
  })
})
