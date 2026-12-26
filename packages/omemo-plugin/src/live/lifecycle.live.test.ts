import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { liveMessagingFixture, loopbackWebSocket, unlockBurst, type LivePeer } from './messagingFixture'
import type { Protocol } from './messagingPeer'

const ws = loopbackWebSocket(process.env.OMEMO_LIVE_WS)
const phrases = [
  'The reading group meets at the library.',
  'The north entrance is open until six.',
  'I reserved the table by the window.',
  'Please bring the new reading list.',
  'I will bring a copy of the agenda.',
  'The library has confirmed our reservation.',
]

describe.runIf(ws)('session 06: OMEMO lifecycle through ejabberd', () => {
  const observations: unknown[] = []
  afterAll(async () => {
    const directory = process.env.OMEMO_LIVE_EVIDENCE
    if (!directory) return
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'omemo-lifecycle-observations.json'), JSON.stringify(observations, null, 2))
  })

  describe.each<Protocol>(['omemo2', 'legacy'])('%s', (protocol) => {
    function scenario(name: string, prefix: string, run: (lab: Awaited<ReturnType<typeof start>>) => Promise<object>) {
      it(name, async () => {
        const lab = await start(prefix)
        try {
          observations.push({ scenario: name, protocol, ...await run(lab) })
        } finally {
          try { await lab.fixture.close() } finally { await rm(lab.root, { recursive: true, force: true }) }
        }
      }, 120_000)
    }

    async function start(prefix: string) {
      const root = await mkdtemp(join(process.env.OMEMO_LIVE_STATE ?? tmpdir(), 'omemo-lifecycle-'))
      const fixture = liveMessagingFixture(ws!)
      const pair = `${prefix}${protocol === 'omemo2' ? 'm' : 'l'}`
      const owner = `${pair}b`
      const connect = (resource = 'desktop', reuseDeviceId?: number, manualArchive = false) =>
        fixture.connect(owner, resource, [protocol], { stateRoot: root, reuseDeviceId, manualArchive })
      try {
        const sender = await fixture.connect(`${pair}a`, 'sender', [protocol], { stateRoot: root, opportunistic: true, desktopOutbox: prefix === 'unlock' })
        return {
          fixture, root, sender, connect, owner,
          async send(index: number, ...intended: LivePeer[]) {
            const body = phrases[index]
            const result = await sender.send({ to: `${owner}@localhost`, body })
            expect(result.code).toBeUndefined()
            expect(typeof result.id).toBe('string')
            expect(result.outgoing).toHaveLength(1)
            const [wire] = result.outgoing
            expect(wire).toMatchObject({ format: [protocol], hasClearContent: false, hasClearAttachment: false })
            expect(wire.recipients[protocol].map(({ device }) => device).sort())
              .toEqual(intended.map(({ device }) => device).sort())
            return { id: result.id!, body }
          },
        }
      } catch (error) {
        try { await fixture.close() } finally { await rm(root, { recursive: true, force: true }) }
        throw error
      }
    }

    async function exactlyOnce(peer: LivePeer, message: { id: string; body: string }) {
      await peer.wait(message)
      const observed = await peer.observe(message)
      expect(observed).toMatchObject({ events: 1, delivered: 1 })
      expect(observed.wire).toHaveLength(1)
    }

    function summarizeTrust(list: Awaited<ReturnType<LivePeer['trust']>>, fingerprint: string) {
      const row = list.identities.find((identity) => identity.fingerprint === fingerprint)
      return row && { version: row.version, trust: row.trust, used: row.usedForEncryption, reason: row.notUsedReason,
        inactive: row.inactiveSince !== undefined }
    }

    scenario('keychain-unlock', 'unlock', async ({ connect, send, sender }) => {
      const recipient = await connect()
      await recipient.focus(sender.jid)
      const first = await send(0, recipient)
      await exactlyOnce(recipient, first)
      const to = recipient.jid
      const bodies = phrases.slice(1, 5)
      const { ids, outgoing } = await unlockBurst(sender, to, bodies, async () => {
        expect(await recipient.receivedIds(sender.jid)).toEqual([first.id])
      })
      expect(outgoing).toMatchObject(bodies.map(() => ({ format: [protocol], hasClearContent: false })))
      const last = await send(5, recipient)
      await exactlyOnce(recipient, last)
      const expected = [first, ...bodies.map((body, i) => ({ body, id: ids[i] })), last]
      for (const entry of expected) await exactlyOnce(recipient, entry)
      expect(await recipient.receivedIds(sender.jid)).toEqual(expected.map(row => row.id))
      const timeline = await recipient.timeline({ peer: sender.jid, expected })
      expect(timeline).toEqual([1, 2, 3, 4, 5, 6])
      return { queued: bodies.length, timeline }
    })

    scenario('offline-catch-up', 'offline', async ({ connect, send, sender }) => {
      const before = await connect()
      await before.logout()
      const first = await send(0, before)
      const second = await send(1, before)
      const after = await connect()
      expect(after.device).toBe(before.device)
      const query = { peer: sender.jid, expected: [first, second] }
      await after.focus(sender.jid)
      const { readable: archived } = await after.archive(query)
      expect(archived).toEqual([1, 2])
      const next = await send(2, after)
      await exactlyOnce(after, next)
      const timeline = await after.timeline({ ...query, expected: [...query.expected, next] })
      expect(timeline).toEqual([1, 2, 3])
      const offlineLive = await Promise.all(query.expected.map(async (entry) => {
        const { wire, events } = await after.observe(entry)
        return { wireCopies: wire.length, events }
      }))
      expect(offlineLive).toEqual([{ wireCopies: 0, events: 0 }, { wireCopies: 0, events: 0 }])
      return { archived, timeline, offlineLive, subsequentLiveCopies: 1 }
    })

    scenario('archive-first', 'archive', async ({ connect, send, sender }) => {
      const initial = await connect()
      await initial.logout()
      const earlier = await send(0, initial)
      const recipient = await connect()
      await recipient.focus(sender.jid)
      const { readable: archiveFirst } = await recipient.archive({ peer: sender.jid, expected: [earlier] })
      expect(archiveFirst).toEqual([1])
      const live = await send(1, recipient)
      await exactlyOnce(recipient, live)
      const query = { peer: sender.jid, expected: [earlier, live] }
      const beforeReplay = await recipient.timeline(query)
      expect(beforeReplay).toEqual([1, 2])
      const { wire: replayWire } = await recipient.archive(query)
      expect(replayWire.filter((ordinal) => ordinal === 1)).toEqual([1])
      const afterReplay = await recipient.timeline(query)
      expect(afterReplay).toEqual([1, 2])
      return { archiveFirst, beforeReplay, replayWire, afterReplay }
    })

    scenario('persistent-restart', 'restart', async ({ connect, fixture, owner, send, sender }) => {
      const original = await connect()
      const sibling = await connect('sibling')
      const warmup = await send(0, original, sibling)
      await Promise.all([exactlyOnce(original, warmup), exactlyOnce(sibling, warmup)])
      const before = await original.trust(sender.jid)
      expect(summarizeTrust(before, sender.fingerprint)?.used).toBe(true)
      await original.decide({ peer: sender.jid, fingerprint: sender.fingerprint, decision: 'verified' })
      await original.logout()
      const unread = await send(1, original, sibling)
      await exactlyOnce(sibling, unread)
      const restarted = await connect()
      expect(restarted.device).toBe(original.device)
      expect(restarted.fingerprint === original.fingerprint).toBe(true)
      expect(summarizeTrust(await restarted.trust(sender.jid), sender.fingerprint)?.trust).toBe('verified')
      await restarted.focus(sender.jid)
      const { readable: result } = await restarted.archive({ peer: sender.jid, expected: [warmup, unread] })
      expect(result.filter(Boolean)).toContain(2)
      const next = await send(2, restarted, sibling)
      await Promise.all([exactlyOnce(restarted, next), exactlyOnce(sibling, next)])
      const timeline = await restarted.timeline({ peer: sender.jid, expected: [warmup, unread, next] })
      expect(timeline.filter((order) => order >= 2)).toEqual([2, 3])
      await restarted.disable()
      await restarted.logout()
      await fixture.eraseLoggedOutInstallation(owner, 'desktop')
      const erased = await connect()
      expect(erased.fingerprint === original.fingerprint).toBe(false)
      expect(summarizeTrust(await erased.trust(sender.jid), sender.fingerprint)?.trust).not.toBe('verified')
      await exactlyOnce(sibling, await send(3, erased, sibling))
      return { workerReopened: true, identityAndVerificationRetained: true,
        previouslyReadArchiveReadable: timeline.includes(1), unreadThenLive: [2, 3], explicitErasureChangedIdentity: true,
        siblingRetainedDelivery: true }
    })

    scenario('trust-lifecycle', 'trust', async ({ connect, send, sender }) => {
      const original = await connect()
      await exactlyOnce(original, await send(0, original))
      const decide = (peer: LivePeer, decision: 'verified' | 'untrusted') =>
        sender.decide({ peer: peer.jid, fingerprint: peer.fingerprint, decision })
      const state = async (peer: LivePeer) => summarizeTrust(await sender.trust(peer.jid), peer.fingerprint)
      await decide(original, 'verified')
      const added = await connect('second')
      expect(await state(added)).toMatchObject({ reason: 'awaiting-decision', used: false })
      const onlyOriginal = await send(1, original)
      await exactlyOnce(original, onlyOriginal)
      expect((await added.observe(onlyOriginal)).delivered).toBe(0)
      await decide(added, 'verified')
      await original.disable()
      await original.logout()
      const replacement = await connect('replacement', original.device)
      expect(replacement.device).toBe(original.device)
      expect(replacement.fingerprint === original.fingerprint).toBe(false)
      expect(await state(replacement)).toMatchObject({ reason: 'awaiting-decision', used: false })
      expect(await sender.previousTrust({ jid: original.jid, deviceId: String(original.device), fingerprint: original.fingerprint })).toBe('verified')
      const onlyAdded = await send(2, added)
      await exactlyOnce(added, onlyAdded)
      expect((await replacement.observe(onlyAdded)).delivered).toBe(0)
      await decide(replacement, 'untrusted')
      await replacement.disable()
      expect(await state(replacement)).toMatchObject({ trust: 'untrusted', inactive: true, used: false })
      const returned = await replacement.enable(false)
      expect(returned.fingerprint === replacement.fingerprint).toBe(true)
      expect(await state(replacement)).toMatchObject({ trust: 'untrusted', reason: 'distrusted', inactive: false, used: false })
      const refused = await send(3, added)
      await exactlyOnce(added, refused)
      expect((await replacement.observe(refused)).delivered).toBe(0)
      await added.disable()
      const from = await sender.sentCursor()
      const blocked = await sender.send({ to: replacement.jid, body: phrases[4] })
      expect(blocked.code).toBeDefined()
      expect(blocked.id).toBeUndefined()
      expect(blocked.outgoing).toEqual([])
      await added.enable(false)
      const next = await send(5, added)
      await exactlyOnce(added, next)
      const unexpectedHandoffs = await sender.sentSince({ from, to: replacement.jid, allow: next.id })
      expect(unexpectedHandoffs).toBe(0)
      return { addition: 'held', replacement: 'held at the same device number', previousDecision: 'verified',
        refusal: 'retained after departure and return', trustedSiblingCopies: 1, unexpectedHandoffs }
    })

    scenario('withdraw-reenable', 'withdraw', async ({ connect, send, sender }) => {
      const original = await connect()
      const sibling = await connect('sibling')
      await original.focus(sender.jid)
      const first = await send(0, original, sibling)
      await Promise.all([exactlyOnce(original, first), exactlyOnce(sibling, first)])
      expect(await original.timeline({ peer: sender.jid, expected: [first] })).toEqual([1])
      await original.decide({ peer: sender.jid, fingerprint: sender.fingerprint, decision: 'verified' })
      await sender.decide({ peer: original.jid, fingerprint: original.fingerprint, decision: 'verified' })
      await sender.decide({ peer: sibling.jid, fingerprint: sibling.fingerprint, decision: 'verified' })
      await original.logout()
      const unread = await send(1, original, sibling)
      await exactlyOnce(sibling, unread)
      const target = await connect('desktop', undefined, true)
      await target.focus(sender.jid)
      const resident = await send(2, target, sibling)
      await Promise.all([exactlyOnce(target, resident), exactlyOnce(sibling, resident)])
      expect(await target.observe(unread)).toMatchObject({ wire: [], events: 0 })

      // These dual publications are intentional. A verified identity still
      // needs separate consent each time its modern advertisement disappears.
      const downgradeApprovals: number[] = []
      async function restoreFormat(...peers: LivePeer[]) {
        const to = peers[0].jid
        const dual = await sender.trust(to)
        expect(dual.listUnavailable).toBe(false)
        for (const peer of peers) {
          expect(summarizeTrust(dual, peer.fingerprint)).toMatchObject({
            trust: 'verified', version: 'omemo2', used: true,
          })
          await peer.mask(peer.device)
        }
        if (protocol !== 'legacy') return

        const from = await sender.sentCursor()
        const blocked = await sender.send({ to, body: phrases[5] })
        expect(blocked.code).toBe('omemo-protocol-downgrade')
        expect(blocked.id).toBeUndefined()
        expect(blocked.outgoing).toEqual([])
        for (const peer of peers) {
          expect(summarizeTrust(await sender.trust(to), peer.fingerprint)).toMatchObject({
            trust: 'verified', version: 'legacy', reason: 'protocol-downgrade', used: false,
          })
          await sender.decide({ peer: to, fingerprint: peer.fingerprint, decision: 'accept-downgrade' })
        }
        expect(await sender.sentSince({ from, to, allow: '' })).toBe(0)
        downgradeApprovals.push(peers.length)
      }

      await target.publishBoth()
      await sibling.publishBoth()
      const devices = [target.device, sibling.device]
      const bothPresent = { listed: [...devices].sort(), bundles: [true, true] }
      const onlySibling = { listed: [sibling.device], bundles: [false, true] }
      expect(await sibling.publication(devices)).toEqual({ omemo2: bothPresent, legacy: bothPresent })
      await target.disable()
      expect(await sibling.publication(devices)).toEqual({ omemo2: onlySibling, legacy: onlySibling })
      expect(summarizeTrust(await sender.trust(target.jid), target.fingerprint)).toMatchObject({
        trust: 'verified', inactive: true, used: false,
      })
      expect(await target.timeline({ peer: sender.jid, expected: [resident] })).toEqual([1])
      await restoreFormat(sibling)
      const during = await send(3, sibling)
      await exactlyOnce(sibling, during)

      await sibling.publishBoth()
      const returned = await target.enable(true)
      expect(returned.device).toBe(target.device)
      expect(returned.fingerprint === target.fingerprint).toBe(true)
      expect(await sibling.publication(devices)).toEqual({ omemo2: bothPresent, legacy: bothPresent })
      expect(await target.previousTrust({ jid: sender.jid, deviceId: String(sender.device), fingerprint: sender.fingerprint })).toBe('verified')
      const { readable, earlierWire, wire } = await target.archive({ peer: sender.jid, expected: [unread, resident, during] })
      expect(earlierWire).not.toContain(1)
      expect(wire.filter((ordinal) => ordinal === 1)).toEqual([1])
      expect(readable.filter(Boolean)).toContain(1)
      expect(summarizeTrust(await sender.trust(target.jid), target.fingerprint)).toMatchObject({
        trust: 'verified', inactive: false, used: true,
      })
      await restoreFormat(target, sibling)
      const after = await send(4, target, sibling)
      await Promise.all([exactlyOnce(target, after), exactlyOnce(sibling, after)])
      expect((await target.observe(during)).delivered).toBe(0)
      return { downgradeApprovals, publishedDevicesAndBundlesPerProtocol: [2, 1, 2], noEarlierArchiveCopy: true, readableHistoryWhileDisabled: 1,
        previouslyUnreadArchiveDecrypted: true, localAndPeerVerificationRetained: true, siblingContinued: true }
    })

    scenario('list-recovery', 'list', async ({ connect, send, sender }) => {
      const recipient = await connect()
      await exactlyOnce(recipient, await send(0, recipient))
      await sender.decide({ peer: recipient.jid, fingerprint: recipient.fingerprint, decision: 'verified' })
      await sender.fault({ peer: recipient.jid, version: protocol })
      const failedList = await sender.trust(recipient.jid)
      expect(failedList.listUnavailable).toBe(true)
      expect(summarizeTrust(failedList, recipient.fingerprint)).toMatchObject({ trust: 'verified', inactive: false, used: false })
      const from = await sender.sentCursor()
      const blocked = await sender.send({ to: recipient.jid, body: phrases[1] })
      expect(blocked.code).toBeDefined()
      expect(blocked.id).toBeUndefined()
      expect(blocked.outgoing).toEqual([])
      await sender.fault(null)
      const recovered = await sender.trust(recipient.jid)
      expect(recovered.listUnavailable).toBe(false)
      expect(summarizeTrust(recovered, recipient.fingerprint)).toMatchObject({ trust: 'verified', inactive: false, used: true })
      const next = await send(2, recipient)
      await exactlyOnce(recipient, next)
      const unexpectedHandoffs = await sender.sentSince({ from, to: recipient.jid, allow: next.id })
      expect(unexpectedHandoffs).toBe(0)
      return { unavailable: true, decision: 'verified before and after recovery', protectedCopiesAfterRecovery: 1, unexpectedHandoffs }
    })
  })
})
