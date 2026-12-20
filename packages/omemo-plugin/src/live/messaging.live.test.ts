import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { liveMessagingFixture, loopbackWebSocket, type LivePeer } from './messagingFixture'
import type { Protocol } from './messagingPeer'

const ws = loopbackWebSocket(process.env.OMEMO_LIVE_WS)
const modern: Protocol = 'omemo2'
const legacy: Protocol = 'legacy'
const matrix = [
  { name: 'modern', advertised: [[modern]], routes: [modern], acceptsAttachment: true },
  { name: 'legacy', advertised: [[legacy]], routes: [legacy], acceptsAttachment: false },
  { name: 'dual', advertised: [[modern, legacy]], routes: [modern], acceptsAttachment: true },
  { name: 'mixed', advertised: [[modern], [legacy]], routes: [modern, legacy], acceptsAttachment: false },
]

describe.runIf(ws)('direct OMEMO delivery through ejabberd', () => {
  const fixture = liveMessagingFixture(ws!)
  const evidence: unknown[] = []
  let sender: LivePeer
  let sibling: LivePeer

  beforeAll(async () => {
    sender = await fixture.connect('sender', 'desktop', [modern, legacy])
    sibling = await fixture.connect('sender', 'sibling', [legacy])
  }, 60_000)

  afterAll(async () => {
    await fixture.close()
    const directory = process.env.OMEMO_LIVE_EVIDENCE
    if (!directory) return
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'omemo-messaging-observations.json'), JSON.stringify(evidence, null, 2))
  }, 40_000)

  // Session 05: wire routes and SDK delivery must agree for each recipient, including a sent carbon.
  it.each(matrix)('$name: protected text, sibling copy and attachment handling', async (scenario) => {
    const peers: LivePeer[] = []
    for (const [index, formats] of scenario.advertised.entries()) {
      peers.push(await fixture.connect(scenario.name, `device-${index + 1}`, formats))
    }
    const to = peers[0].jid
    const devices = [sender.device, sibling.device, ...peers.map((peer) => peer.device)]
    expect(new Set(devices).size).toBe(devices.length)
    const targets = [...peers, sibling]
    const text = { to, body: 'Meet at the library after lunch.' }
    const primary = await sender.send(text)
    expect(primary.code).toBeUndefined()
    expect(primary.outgoing).toHaveLength(1)
    expect(primary.outgoing[0]).toMatchObject({
      format: [...new Set([...scenario.routes, legacy])],
      hasClearContent: false, hasClearAttachment: false,
    })
    const modernRecipients = peers.filter((_, index) => scenario.routes[index] === modern)
    const legacyRecipients = [...peers.filter((_, index) => scenario.routes[index] === legacy), sibling]
    expect(primary.outgoing[0].recipients.omemo2).toEqual(modernRecipients.map(({ device, jid }) => ({ device, jid })))
    expect(primary.outgoing[0].recipients.legacy.map(({ device }) => device).sort()).toEqual(legacyRecipients.map(({ device }) => device).sort())
    expect(primary.id).toBeDefined()
    await Promise.all(targets.map((peer) => peer.wait({ id: primary.id!, ...text })))

    const file = { to, body: 'Here is the agenda.', attachment: {
      url: 'https://upload.example.invalid/reading-group/agenda.pdf',
      name: 'agenda.pdf', size: 14336, mediaType: 'application/pdf',
    } }
    const attached = await sender.send(file)
    if (scenario.acceptsAttachment) {
      expect(attached.code).toBeUndefined()
      expect(attached.id).toBeDefined()
      expect(attached.outgoing).toEqual([{
        carbon: null, format: [modern], hasClearContent: false, hasClearAttachment: false,
        recipients: { omemo2: modernRecipients.map(({ device, jid }) => ({ device, jid })), legacy: [] },
      }])
      await Promise.all(peers.map((peer) => peer.wait({ id: attached.id!, ...file })))
    } else {
      expect(attached).toEqual({ code: 'omemo-legacy-text-only', id: undefined, outgoing: [] })
    }

    // A later message on each stream bounds the observations without sleeping to look for duplicates.
    const followup = { to, body: 'I will bring the schedule.' }
    const final = await sender.send(followup)
    expect(final.code).toBeUndefined()
    expect(final.id).toBeDefined()
    await Promise.all(targets.map((peer) => peer.wait({ id: final.id!, ...followup })))

    expect(final.outgoing).toEqual(primary.outgoing)
    const observe = (id: string, content: Parameters<LivePeer['send']>[0]) =>
      Promise.all(targets.map((peer) => peer.observe({ id, ...content })))
    const observed = await observe(primary.id!, text)
    const later = await observe(final.id!, followup)
    for (const copies of [observed, later]) {
      for (const [index, result] of copies.entries()) {
        const own = index === peers.length
        expect(result).toMatchObject({ events: 1, delivered: 1, outgoing: own ? 1 : 0 })
        expect(result.wire).toHaveLength(1)
        expect(result.wire[0]).toMatchObject({
          format: primary.outgoing[0].format, recipients: primary.outgoing[0].recipients,
          hasClearContent: false, hasClearAttachment: false,
        })
        if (own) expect(result.wire[0].carbon).toBe('sent')
      }
    }
    const fileCopies = attached.id ? await observe(attached.id, file) : []
    for (const [index, copy] of fileCopies.entries()) {
      const own = index === peers.length
      if (own) {
        expect(copy.events).toBeLessThanOrEqual(1)
        expect(copy.notAddressedWithoutAttachment).toBe(copy.events)
      } else expect(copy.events).toBe(1)
      expect(copy).toMatchObject({ delivered: own ? 0 : 1, attachment: own ? 0 : 1 })
      expect(copy.wire).toHaveLength(1)
      expect(copy.wire[0]).toMatchObject({
        format: [modern], recipients: attached.outgoing[0].recipients, hasClearContent: false, hasClearAttachment: false,
        ...(own && { carbon: 'sent' }),
      })
    }
    const counts = (sent: typeof primary, copies: typeof observed) => ({
      handoffs: sent.outgoing.length,
      envelopes: sent.outgoing.flatMap(({ format }) => format),
      devicesPerEnvelope: sent.outgoing.map(({ recipients }) => ({ modern: recipients.omemo2.length, legacy: recipients.legacy.length })),
      copies: copies.map(({ wire, events, delivered, attachment, notAddressedWithoutAttachment }, index) => ({
        role: index === peers.length ? 'sender sibling' : 'contact device',
        wireCount: wire.length, sentCarbons: wire.filter(({ carbon }) => carbon === 'sent').length,
        events, delivered, attachment, notAddressedWithoutAttachment,
      })),
    })
    evidence.push({ scenario: scenario.name, peerImplementation: 'Fluux SDK (simulated capability profiles)',
      text: counts(primary, observed), followup: counts(final, later),
      attachment: counts(attached, fileCopies), attachmentBlock: attached.code ?? null })
  }, 120_000)
})
