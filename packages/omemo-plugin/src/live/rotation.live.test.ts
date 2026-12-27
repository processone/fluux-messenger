import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { liveMessagingFixture, loopbackWebSocket, type LivePeer } from './messagingFixture'
import type { Protocol } from './messagingPeer'

const ws = loopbackWebSocket(process.env.OMEMO_LIVE_WS)
const modern = 'urn:xmpp:omemo:2:bundles'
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

  scenario('recovers the same legacy key after rejection, lost acknowledgement and restart', async ({ fixture, root, connect }) => {
    const peer = await connect('legacyobserver', undefined, ['legacy'])
    const open = (rotationClock: number) => fixture.connect('legacyreceiver', 'desktop', ['legacy'], {
      stateRoot: root, manualArchive: true, legacyRotation: true, rotationClock, opportunistic: true,
    })
    const target = await open(start)
    const original = await bundle(peer, target, 'legacy')
    await target.rotationFault('reject')
    await target.rotateAt(start + period)
    expect(await target.rotationSnapshot()).toMatchObject({ active: 1, pending: 2, originalSlot: false })
    expect(await bundle(peer, target, 'legacy')).toEqual(original)
    await target.rotationFault('lose-ack')
    await target.rotateAt(start + period + 1)
    const visible = await bundle(peer, target, 'legacy')
    expect(visible).toMatchObject({ signed: 2, item: 'current', preKeys: original.preKeys })
    expect((await target.rotationSnapshot()).expiresAt).toBeUndefined()
    await target.logout()
    const confirmedAt = start + period + day
    const resumed = await open(confirmedAt)
    expect(resumed.device).toBe(target.device)
    expect(await bundle(peer, resumed, 'legacy')).toEqual(visible)
    expect(await resumed.rotationSnapshot()).toMatchObject({ active: 2, previous: 1, confirmedAt, expiresAt: confirmedAt + period })
    await exactlyOnce(resumed, await protectedSend(peer, resumed, 'The library opens at noon.', 'legacy'))
    await resumed.rotateAt(confirmedAt + period)
    expect(await resumed.rotationSnapshot()).toMatchObject({ active: 3, previous: 2 })
    const reply = await protectedSend(resumed, peer, 'I will see you there.', 'legacy')
    expect(reply.wire.recipients.legacy).toContainEqual({ device: peer.device, keyExchange: false })
    await exactlyOnce(peer, reply)
    return { original: original.signed, recovered: visible.signed, confirmedAt, expiresAt: confirmedAt + period }
  })

  // FLM-2002: a rejected or ambiguous write never starts grace. An inbound
  // first exchange must work with a visible candidate even without its ack.
  scenario('keeps both keys across rejection and lost acknowledgement, and republishes a concurrent refill', async ({ connect }) => {
    const peer = await connect('publishsender')
    const target = await connect('publishreceiver', start)
    const before = await bundle(peer, target)
    expect(before.preKeys).toHaveLength(100)
    const due = start + period
    await target.rotateAt(due - 1)
    expect(await bundle(peer, target)).toEqual(before)
    const cursor = (await target.rotationSnapshot()).attempts.length
    await target.rotationFault('reject')
    await target.rotateAt(due)
    const rejected = await target.rotationSnapshot()
    expect(rejected).toMatchObject({ active: before.signed, confirmedAt: start, originalSlot: false })
    expect(rejected.pending).toBeGreaterThan(0)
    expect(rejected.pending).not.toBe(before.signed)
    expect(rejected.expiresAt).toBeUndefined()
    // The pre-deadline timer can stage the key in its final read and leave the write to its next pass.
    await expect.poll(async () => (await target.rotationSnapshot()).attempts.slice(cursor))
      .toContainEqual({ node: modern, item: before.item, signed: rejected.pending })
    expect(await bundle(peer, target)).toEqual(before)

    await target.rotationFault('lose-ack')
    await target.rotateAt(due + 1)
    const visible = await bundle(peer, target)
    expect(visible).toMatchObject({ item: before.item, preKeys: before.preKeys, signed: rejected.pending })
    expect(visible.signedDigest).not.toBe(before.signedDigest)
    expect(await target.rotationSnapshot()).toMatchObject({ active: before.signed, pending: visible.signed, confirmedAt: start })
    expect((await target.rotationSnapshot()).expiresAt).toBeUndefined()

    await target.rotationFault('hold-ack')
    const confirmation = due + 2
    const retry = target.rotateAt(confirmation)
    try {
      await expect.poll(async () => (await target.rotationSnapshot()).awaitingAcknowledgement).toBe(true)
      const first = await protectedSend(peer, target, 'Please reserve the meeting room for Wednesday.')
      // Decryption must finish even while the server acknowledgement is held.
      // Publishing the replacement pool runs independently of message delivery.
      await exactlyOnce(target, first)
      const during = await target.rotationSnapshot()
      expect(during).toMatchObject({ active: before.signed, pending: visible.signed })
      expect(during.awaitingAcknowledgement).toBe(true)
      expect(during.expiresAt).toBeUndefined()
      expect(during.preKeys).toHaveLength(100)
      expect(during.preKeys.filter(id => !visible.preKeys.includes(id))).toHaveLength(1)
      expect(await bundle(peer, target)).toEqual(visible)
      const consumed = visible.preKeys.find((id) => !during.preKeys.includes(id))
      expect(consumed).toBeDefined()
      await target.rotationFault(null)
      await retry
      // Wait for the independent PEP reader to see the exact refill. The
      // earlier rotation acknowledgement alone only confirms the old pool.
      const replenished = { ...visible, preKeys: during.preKeys }
      await expect.poll(() => bundle(peer, target)).toEqual(replenished)
      await exactlyOnce(target, first)
      const final = await bundle(peer, target)
      expect(final).toEqual(replenished)
      expect(final.preKeys).toHaveLength(100)
      expect(final.preKeys).not.toContain(consumed)
      const state = await target.rotationSnapshot()
      expect(state).toMatchObject({ active: visible.signed, previous: before.signed,
        confirmedAt: confirmation, expiresAt: confirmation + period })
      expect(state.pending).toBeUndefined()
      const attempts = state.attempts.slice(cursor)
      expect(attempts.length).toBeGreaterThanOrEqual(4)
      expect(attempts).toEqual(attempts.map(() => ({ node: modern, item: before.item, signed: visible.signed })))
      return { item: before.item, original: before.signed, candidate: final.signed, rejectedVisible: before.signed,
        ambiguousVisible: visible.signed, confirmedAt: state.confirmedAt, expiry: state.expiresAt, consumed,
        finalPoolSize: final.preKeys.length, firstDelivered: true, attempts: state.attempts }
    } finally { await target.rotationFault(null); await retry }
  })

  // FLM-2002: the old key age is unknown at migration, retry does not need a
  // received message, and a pending key can be read after a process restart.
  scenario('recovers the same pending item after restart and retries without inbound traffic', async ({ connect }) => {
    const observer = await connect('retryobserver')
    const old = await connect('retryreceiver')
    const original = await bundle(observer, old)
    await old.logout()
    const target = await connect('retryreceiver', start)
    expect(await bundle(observer, target)).toEqual(original)
    expect(await target.rotationSnapshot()).toMatchObject({ active: original.signed, confirmedAt: start, originalSlot: false })
    await target.rotateAt(start + 3 * day)
    await target.publishBoth()
    expect((await target.rotationSnapshot()).confirmedAt).toBe(start)

    const due = start + period
    await target.rotationFault('reject')
    await target.rotateAt(due)
    const staged = await target.rotationSnapshot()
    expect(staged.pending).toBeGreaterThan(0)
    expect(staged.expiresAt).toBeUndefined()
    await target.rotationFault(null)
    await expect.poll(async () => (await target.rotationSnapshot()).active, { timeout: 8_000 }).toBe(staged.pending)
    expect(await bundle(observer, target)).toMatchObject({ item: original.item, signed: staged.pending })

    // Go overdue by several intervals before the restart; one replacement is sufficient.
    const overdue = due + 3 * period
    await target.rotationFault('lose-ack')
    const reconnect = await target.reconnectAt(overdue)
    expect(reconnect).toEqual({ sameManager: true, observedDisconnect: true })
    const pending = await target.rotationSnapshot()
    expect(pending).toMatchObject({ active: staged.pending, confirmedAt: due })
    expect(pending.pending).toBeGreaterThan(staged.pending!)
    expect(pending.previous).toBeUndefined()
    expect(await bundle(observer, target)).toMatchObject({ item: original.item, signed: pending.pending })
    await target.logout()

    const confirmedAt = overdue + day
    const restarted = await connect('retryreceiver', confirmedAt, ['omemo2'], true)
    const rejected = await restarted.rotationSnapshot()
    expect(rejected).toMatchObject({ active: pending.active, pending: pending.pending, registrationReady: false })
    expect(rejected.expiresAt).toBeUndefined()
    await restarted.rotationFault(null)
    await expect.poll(async () => (await restarted.rotationSnapshot()).registrationReady, { timeout: 8_000 }).toBe(true)
    const recovered = await restarted.rotationSnapshot()
    expect(restarted.device).toBe(target.device)
    expect(restarted.fingerprint).toBe(target.fingerprint)
    expect(recovered).toMatchObject({ active: pending.pending, previous: pending.active,
      confirmedAt, expiresAt: confirmedAt + period })
    const attempts = recovered.attempts.filter(({ node }) => node === modern)
    expect(attempts).toHaveLength(2)
    expect(attempts).toEqual(attempts.map(() => ({ node: modern, item: original.item, signed: pending.pending })))
    expect(await bundle(observer, restarted)).toMatchObject({ item: original.item, signed: pending.pending })
    return { original: original.signed, idleRetry: staged.pending, recovered: recovered.active,
      retained: recovered.previous, expiresAt: recovered.expiresAt, sameDeviceAndFingerprint: true,
      reconnect, rejectedRestartPublicationStayedPending: true, restartAttempts: attempts.length }
  })

  // FLM-2002: use actual first-message keys, not a cached session, across
  // restart and expiration; archive processing must not republish or consume.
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
