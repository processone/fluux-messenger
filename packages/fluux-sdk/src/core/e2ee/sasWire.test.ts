import { describe, expect, it } from 'vitest'
import { NS_HINTS, NS_SAS_MCA } from '../namespaces'
import { buildSasStanza, parseSasStanza, type SasWireMessage } from './sasWire'

// Source: FLM-2145's plan: the request is a headline with no-store hints; nothing of the exchange may be archived.

const sid = '0123456789abcdef0123456789abcdef'

describe('sasWire', () => {
  it('builds a headline carrying the no-store hints', () => {
    const stanza = buildSasStanza('bob@example.com', 'm1', { type: 'request', sid, fingerprint: 'AAAA1111'.repeat(5), commitment: 'ab'.repeat(32) })
    expect(stanza.attrs).toEqual({ to: 'bob@example.com', type: 'headline', id: 'm1' })
    const hints = stanza.children.filter((c): c is Exclude<typeof c, string> => typeof c !== 'string' && c.attrs.xmlns === NS_HINTS)
    expect(hints.map((h) => h.name)).toEqual(['no-store', 'no-permanent-store', 'no-copy'])
  })

  it('round-trips each move', () => {
    const moves: SasWireMessage[] = [
      { type: 'request', sid, fingerprint: 'AAAA1111'.repeat(5), commitment: 'ab'.repeat(32) },
      { type: 'answer', sid, fingerprint: 'BBBB2222'.repeat(5), number: 42 },
      { type: 'open', sid, secret: '00'.repeat(32) },
      { type: 'cancel', sid, reason: 'declined' },
      { type: 'cancel', sid },
    ]
    for (const move of moves) expect(parseSasStanza(buildSasStanza('x@y', 'i', move))).toEqual(move)
  })

  it('writes the answer number as eight digits', () => {
    const stanza = buildSasStanza('x@y', 'i', { type: 'answer', sid, fingerprint: 'BBBB2222'.repeat(5), number: 42 })
    const el = stanza.children[0]
    expect(typeof el !== 'string' && el.attrs.number).toBe('00000042')
  })

  const wrap = (attrs: Record<string, string>) => ({
    name: 'message', attrs: { type: 'headline' }, children: [{ name: 'sas-mca', attrs: { xmlns: NS_SAS_MCA, ...attrs }, children: [] }],
  })

  it.each([
    ['a short session id', { type: 'cancel', sid: 'abcd' }],
    ['an upper-case session id', { type: 'cancel', sid: sid.toUpperCase() }],
    ['an unknown type', { type: 'hello', sid }],
    ['a request without a commitment', { type: 'request', sid, fingerprint: 'AAAA1111'.repeat(5) }],
    ['an answer number past eight digits', { type: 'answer', sid, fingerprint: 'BBBB2222'.repeat(5), number: '123456789' }],
    ['an opening of the wrong length', { type: 'open', sid, secret: '00' }],
  ])('refuses %s', (_name, attrs) => {
    expect(parseSasStanza(wrap(attrs as Record<string, string>))).toBeNull()
  })

  it.each([
    ['a chat message', { type: 'chat' }],
    ['a normal message', {}],
    ['an error reply', { type: 'error' }],
  ])('refuses a well-formed move carried by %s', (_name, attrs) => {
    const stanza = { ...wrap({ type: 'cancel', sid }), attrs }
    expect(parseSasStanza(stanza)).toBeNull()
  })

  it('refuses a headline a server replayed from a store', () => {
    const live = { ...wrap({ type: 'cancel', sid }), attrs: { type: 'headline' } }
    expect(parseSasStanza(live)).toEqual({ type: 'cancel', sid })
    const replayed = { ...live, children: [...live.children, { name: 'delay', attrs: { xmlns: 'urn:xmpp:delay', stamp: '2026-12-27T00:00:00Z' }, children: [] }] }
    expect(parseSasStanza(replayed)).toBeNull()
  })

  it('ignores a stanza without the element', () => {
    expect(parseSasStanza({ name: 'message', attrs: {}, children: [] })).toBeNull()
  })
})
