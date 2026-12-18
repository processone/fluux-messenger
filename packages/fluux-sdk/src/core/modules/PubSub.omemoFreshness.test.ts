// Intent: a delayed PEP list is not current evidence that an OMEMO device left.
import { expect, it } from 'vitest'
import { parse } from 'ltx'
import type { PEPItem } from '../e2ee'
import { XMPPClient, getInternalSurfaceForTesting } from '../XMPPClient'

it('distinguishes delayed PEP items from a current notification for OMEMO device trust', () => {
  const pubsub = getInternalSurfaceForTesting(new XMPPClient()).pubsub
  const items: PEPItem[] = []
  const sub = pubsub.subscribe('contact@example.com', 'urn:xmpp:omemo:2:devices', (item) => items.push(item))
  const event = '<event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:omemo:2:devices"><item id="current">'
  const end = '</item></items></event>'
  try {
    pubsub.handle(parse(`<message from="contact@example.com/phone">${event}<devices xmlns="urn:xmpp:omemo:2"/>${end}<delay xmlns="urn:xmpp:delay" stamp="2026-07-22T09:00:00Z"/></message>`))
    pubsub.handle(parse(`<message from="contact@example.com/phone">${event}<devices xmlns="urn:xmpp:omemo:2"><device id="88394539"/></devices>${end}</message>`))
    expect(items).toEqual([
      expect.objectContaining({ id: 'current', delayed: true, payload: expect.objectContaining({ children: [] }) }),
      expect.not.objectContaining({ delayed: true }),
    ])
    expect(items[1].payload.children).toEqual([expect.objectContaining({ name: 'device', attrs: { id: '88394539' } })])
  } finally {
    sub.unsubscribe()
  }
})
