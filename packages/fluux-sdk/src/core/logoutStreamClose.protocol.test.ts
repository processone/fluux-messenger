// @vitest-environment node
/**
 * Logging out must end the XMPP session on the server at once. A server keeps a Stream
 * Management session open for resumption when the transport just drops, so contacts went on
 * seeing the user online for the whole resumption timeout (300 s on ejabberd) after Log out:
 * disconnect() closed the WebSocket before xmpp.js got to write `<close/>`, which the native
 * proxy turns into `</stream:stream>`.
 *
 * The real XMPPClient and xmpp.js talk to a scripted server that grants resumable Stream
 * Management, as ejabberd does, over a real WebSocket.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { parse } from 'ltx'
import type { AddressInfo } from 'node:net'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { createMockStores } from './test-utils'
import { localStorageMock } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const ME = 'alice@example.com/web'
const SM = 'urn:xmpp:sm:3'
const STREAM_CLOSE = '<close xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 10_000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition')
    await sleep(20)
  }
}

describe('logout against a server that keeps sessions for resumption', { timeout: 30_000 }, () => {
  let server: WebSocketServer
  let client: XMPPClient
  /** What the server read from the client, in order, ending with the socket closing. */
  let received: string[]
  /** What the client asked of its WebSocket, in order. */
  let transport: string[]

  beforeEach(async () => {
    received = []
    transport = []
    vi.stubGlobal('WebSocket', class extends globalThis.WebSocket {
      send(data: string) {
        transport.push(`send ${data}`)
        super.send(data)
      }
      close(code?: number, reason?: string) {
        transport.push('close')
        super.close(code, reason)
      }
    })
    server = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: () => 'xmpp' })
    server.on('connection', ws => {
      let authed = false
      ws.on('close', () => received.push('(socket closed)'))
      ws.on('message', data => {
        const text = data.toString()
        received.push(text)
        const el = parse(text)
        if (el.name === 'open') {
          ws.send('<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" from="example.com" id="s1" version="1.0" xml:lang="en"/>')
          ws.send(authed
            ? `<stream:features xmlns:stream="http://etherx.jabber.org/streams"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/><sm xmlns="${SM}"/></stream:features>`
            : '<stream:features xmlns:stream="http://etherx.jabber.org/streams"><mechanisms xmlns="urn:ietf:params:xml:ns:xmpp-sasl"><mechanism>PLAIN</mechanism></mechanisms></stream:features>')
        } else if (el.name === 'auth') {
          authed = true
          ws.send('<success xmlns="urn:ietf:params:xml:ns:xmpp-sasl"/>')
        } else if (el.name === 'enable') {
          ws.send(`<enabled xmlns="${SM}" id="sm-1" resume="true" max="300"/>`)
        } else if (el.name === 'r') {
          ws.send(`<a xmlns="${SM}" h="0"/>`)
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
    vi.unstubAllGlobals()
  })

  it('writes the stream close before closing the socket, before logout yields', async () => {
    await client.connect({
      jid: 'alice@example.com', password: 'secret', skipDiscovery: true, resource: 'web',
      server: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    })
    await until(() => client.getStreamManagementState() !== null)

    const loggingOut = client.disconnect({ invalidateFastToken: true })
    // Before disconnect() first yields: on macOS the sign-in screen reloads the page as soon as
    // the status turns disconnected, and a reload drops whatever the client has not queued yet.
    expect(transport.slice(-2)).toEqual([`send ${STREAM_CLOSE}`, 'close'])
    await loggingOut

    await until(() => received.includes('(socket closed)'))
    expect(received.slice(-2)).toEqual([STREAM_CLOSE, '(socket closed)'])
  })
})
