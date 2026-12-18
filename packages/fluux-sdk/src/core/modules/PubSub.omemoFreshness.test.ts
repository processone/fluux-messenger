// Intent: only a current, well-formed PEP list is evidence that an OMEMO device left.
import { expect, it, vi } from 'vitest'
import { parse } from 'ltx'
import type { PEPItem } from '../e2ee'
import { createPresenceReader } from '../presenceReader'
import { createMockStores } from '../test-utils'
import { PubSub } from './PubSub'

const owner = 'contact@example.com'
const node = 'urn:xmpp:omemo:2:devices'
const current = '<devices xmlns="urn:xmpp:omemo:2"><device id="88394539"/></devices>'
const empty = '<devices xmlns="urn:xmpp:omemo:2"/>'

function fixture() {
  const stores = createMockStores()
  const replay = vi.fn(() => false)
  stores.connection.isReceivingReplay = replay
  const answer = vi.fn<() => Promise<ReturnType<typeof parse>>>()
  const pubsub = new PubSub({
    stores, presence: createPresenceReader(), sendStanza: async () => {}, sendIQ: answer,
    getCurrentJid: () => 'me@example.com', emit: () => {}, emitSDK: () => {}, getXmpp: () => null,
  })
  return { pubsub, replay, answer }
}

it('marks a delayed or stream-replayed PEP item as stale, but not a current notification', () => {
  const { pubsub, replay } = fixture()
  const items: PEPItem[] = []
  const sub = pubsub.subscribe(owner, node, (item) => items.push(item))
  const message = (payload: string, delay = '') => parse(`<message from="${owner}/phone"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="${node}"><item id="current">${payload}</item></items></event>${delay}</message>`)
  try {
    pubsub.handle(message(empty, '<delay xmlns="urn:xmpp:delay" stamp="2026-07-22T09:00:00Z"/>'))
    replay.mockReturnValueOnce(true)
    pubsub.handle(message(empty))
    pubsub.handle(message(current))
    expect(items.map((item) => item.delayed)).toEqual([true, true, undefined])
    expect(items[2].payload.children).toEqual([expect.objectContaining({ name: 'device', attrs: { id: '88394539' } })])
  } finally {
    sub.unsubscribe()
  }
})

it('rejects a missing, wrong-node, or payloadless response rather than reporting an empty list', async () => {
  const { pubsub, answer } = fixture()
  const reply = (items: string) => parse(`<iq type="result"><pubsub xmlns="http://jabber.org/protocol/pubsub">${items}</pubsub></iq>`)
  for (const invalid of ['', '<items node="urn:xmpp:avatar:metadata"/>', `<items node="${node}"><item id="current"/></items>`]) {
    answer.mockResolvedValueOnce(reply(invalid))
    await expect(pubsub.query(owner, node, 1, { strict: true })).rejects.toThrow(/PEP item/)
  }
  answer.mockResolvedValueOnce(reply(`<items node="${node}"/>`))
  await expect(pubsub.query(owner, node, 1, { strict: true })).resolves.toEqual([])
})
