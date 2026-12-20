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
      hasClearContent: false,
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
        carbon: null, format: [modern], hasClearContent: false,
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

    const observed = await Promise.all(targets.map((peer) => peer.observe({ id: primary.id!, ...text })))
    for (const [index, result] of observed.entries()) {
      const own = index === peers.length
      expect(result).toMatchObject({ delivered: 1, outgoing: own ? 1 : 0 })
      expect(result.wire).toHaveLength(1)
      expect(result.wire[0]).toMatchObject({
        format: primary.outgoing[0].format, recipients: primary.outgoing[0].recipients, hasClearContent: false,
      })
      if (own) expect(result.wire[0].carbon).toBe('sent')
    }
    const later = await Promise.all(targets.map((peer) => peer.observe({ id: final.id!, ...followup })))
    expect(later.map(({ delivered }) => delivered)).toEqual(targets.map(() => 1))
    let attachments: number[] = []
    if (attached.id) {
      const fileCopies = await Promise.all(targets.map((peer) => peer.observe({ id: attached.id!, ...file })))
      attachments = fileCopies.map(({ attachment }) => attachment)
      expect(fileCopies.map(({ delivered }) => delivered)).toEqual([...peers.map(() => 1), 0])
      expect(attachments).toEqual([...peers.map(() => 1), 0])
      for (const copy of fileCopies.slice(0, peers.length)) {
        expect(copy.wire).toEqual([expect.objectContaining({ format: [modern], hasClearContent: false })])
      }
    }
    evidence.push({ scenario: scenario.name, peerImplementation: 'Fluux SDK (simulated capability profiles)',
      recipientProtocols: scenario.routes, sentCarbonProtocol: legacy, delivered: observed.map((row) => row.delivered),
      followupDelivered: later.map((row) => row.delivered), attachmentDeliveries: attachments, attachmentBlock: attached.code ?? null })
  }, 120_000)
})
