// @vitest-environment node
/**
 * Each incoming stanza reaches every `client.onStanza` subscriber exactly once. The real
 * XMPPClient and xmpp.js talk to a scripted server over a real WebSocket, so each stanza takes
 * every path xmpp.js gives it: a roster push reaches both its IQ handler and its 'stanza' event.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { WebSocketServer } from 'ws'
import { parse, type Element } from 'ltx'
import type { AddressInfo } from 'node:net'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { createMockStores } from './test-utils'
import { localStorageMock } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const ME = 'alice@example.com/web'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 10_000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition')
    await sleep(20)
  }
}

// What a server sends a signed-in client, ending with a message that marks the end. The roster
// push carries no `from`, as a server sends it (RFC 6121 §2.1.6).
const SERVER_SENDS: Array<[id: string, xml: string]> = [
  ['chat-1', `<message xmlns="jabber:client" type="chat" from="bob@example.com/phone" to="${ME}" id="chat-1"><body>hello</body></message>`],
  ['presence-1', `<presence xmlns="jabber:client" from="bob@example.com/phone" to="${ME}" id="presence-1"><show>away</show></presence>`],
  ['groupchat-1', `<message xmlns="jabber:client" type="groupchat" from="team@conference.example.com/bob" to="${ME}" id="groupchat-1"><body>hi room</body></message>`],
  ['ping-1', `<iq xmlns="jabber:client" type="get" from="example.com" to="${ME}" id="ping-1"><ping xmlns="urn:xmpp:ping"/></iq>`],
  ['push-1', `<iq xmlns="jabber:client" type="set" to="${ME}" id="push-1"><query xmlns="jabber:iq:roster" ver="v2"><item jid="carol@example.com" name="Carol" subscription="both"/></query></iq>`],
  ['end-1', `<message xmlns="jabber:client" type="chat" from="bob@example.com/phone" to="${ME}" id="end-1"><body>end</body></message>`],
]

describe('the raw stanza feed against a scripted XMPP server', { timeout: 30_000 }, () => {
  let server: WebSocketServer
  let client: XMPPClient

  beforeEach(async () => {
    server = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: () => 'xmpp' })
    server.on('connection', ws => {
      let authed = false
      ws.on('message', data => {
        const el = parse(data.toString())
        if (el.name === 'open') {
          ws.send('<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" from="example.com" id="s1" version="1.0" xml:lang="en"/>')
          ws.send(authed
            ? '<stream:features xmlns:stream="http://etherx.jabber.org/streams"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/></stream:features>'
            : '<stream:features xmlns:stream="http://etherx.jabber.org/streams"><mechanisms xmlns="urn:ietf:params:xml:ns:xmpp-sasl"><mechanism>PLAIN</mechanism></mechanisms></stream:features>')
        } else if (el.name === 'auth') {
          authed = true
          ws.send('<success xmlns="urn:ietf:params:xml:ns:xmpp-sasl"/>')
        } else if (el.name === 'iq' && (el.attrs.type === 'get' || el.attrs.type === 'set')) {
          ws.send(el.getChild('bind', 'urn:ietf:params:xml:ns:xmpp-bind')
            ? `<iq xmlns="jabber:client" type="result" id="${el.attrs.id}"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><jid>${ME}</jid></bind></iq>`
            : `<iq xmlns="jabber:client" type="result" id="${el.attrs.id}" to="${ME}"/>`)
        }
      })
    })
    await new Promise(resolve => server.on('listening', resolve))
    client = new XMPPClient({ debug: false })
    bindStoresForTesting(client, createMockStores())
  })

  afterEach(async () => {
    await client.disconnect().catch(() => {})
    await new Promise(resolve => server.close(resolve))
  })

  const signInAndReceive = async (received: (id: string) => boolean) => {
    await client.connect({
      jid: 'alice@example.com', password: 'secret', skipDiscovery: true, resource: 'web',
      server: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    })
    for (const [, xml] of SERVER_SENDS) for (const ws of server.clients) ws.send(xml)
    // Every copy of a stanza is handed out within its own dispatch, and xmpp.js dispatches them in
    // order, so once end-1 has arrived a copy of any of them would have too.
    await until(() => received('end-1'))
  }

  it('hands each stanza to every subscriber once, the roster push included', async () => {
    const subscribers = Array.from({ length: 2 }, () => ({ ids: [] as string[], copies: new Map<Element, number>() }))
    for (const subscriber of subscribers) {
      client.onStanza(stanza => {
        subscriber.ids.push(String(stanza.attrs.id))
        subscriber.copies.set(stanza, (subscriber.copies.get(stanza) ?? 0) + 1)
      })
    }

    await signInAndReceive(id => subscribers.every(s => s.ids.includes(id)))

    for (const { ids, copies } of subscribers) {
      expect(ids.filter(id => SERVER_SENDS.some(([sent]) => sent === id)))
        .toEqual(['chat-1', 'presence-1', 'groupchat-1', 'ping-1', 'push-1', 'end-1'])
      // The answers to the client's own sign-in requests reach the feed too, also once each.
      expect([...copies.values()].filter(n => n > 1)).toEqual([])
    }
  })

  // xmpp.js hands a roster push to its IQ handler and emits it as a stanza; the contacts take it once.
  it('applies a roster push to the contacts once', async () => {
    const contacts: string[] = []
    const seen: string[] = []
    client.subscribe('contacts:contact', ({ contact }) => contacts.push(contact.jid))
    client.onStanza(stanza => seen.push(String(stanza.attrs.id)))

    await signInAndReceive(id => seen.includes(id))

    expect(contacts).toEqual(['carol@example.com'])
  })
})
