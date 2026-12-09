// @vitest-environment node
/**
 * The approved plan sends no credential under a floor being retired. The real XMPPClient and
 * xmpp.js talk to a controlled server over a real WebSocket, and the floor changes while
 * xmpp.js is calculating the FAST token proof: after the credentials callback, before the send.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { parse } from 'ltx'
import type { AddressInfo } from 'node:net'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { createMockStores } from './test-utils'
import { createInMemoryFastTokenStorage } from './fastTokenStorage'
import { invalidateFastTokenOnServer } from './fastTokenInvalidation'
import { localStorageMock } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const FEATURES = '<stream:features xmlns:stream="http://etherx.jabber.org/streams"><authentication xmlns="urn:xmpp:sasl:2"><mechanism>PLAIN</mechanism><inline><fast xmlns="urn:xmpp:fast:0"><mechanism>HT-SHA-256-NONE</mechanism></fast></inline></authentication></stream:features>'
const token = { mechanism: 'HT-SHA-256-NONE', token: 'synthetic-token', expiry: '2099-01-01T00:00:00Z' }

describe('authentication at the moment of the send', () => {
  let server: WebSocketServer
  let url: string
  let received: string[]
  let changed: boolean

  beforeEach(async () => {
    received = []
    changed = false
    server = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: () => 'xmpp' })
    server.on('connection', ws => ws.on('message', data => {
      const element = parse(data.toString())
      received.push(element.name)
      if (element.name !== 'open') return
      ws.send('<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" from="localhost" id="s1" version="1.0"/>')
      ws.send(FEATURES)
    }))
    await new Promise(resolve => server.on('listening', resolve))
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    // A close handshake, so the client's socket does not report an abnormal end after its test.
    await Promise.all([...server.clients].map(socket => new Promise(resolve => {
      socket.once('close', resolve)
      socket.close(1000)
    })))
    await new Promise(resolve => server.close(resolve))
  })

  function changeFloorDuringTokenProof() {
    const sign = crypto.subtle.sign.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => {
      changed = true
      return sign(...args)
    })
  }

  it('sends no sign-in when a floor save starts after the credentials were chosen', async () => {
    changeFloorDuringTokenProof()
    const fastTokenStorage = createInMemoryFastTokenStorage()
    fastTokenStorage.setToken('alice@localhost', token)
    const client = new XMPPClient({
      debug: false,
      fastTokenStorage,
      getMinimumConnectionLevel: () => {
        if (changed) throw new Error('Minimum connection level is being saved; connect again once it is')
        return 0
      },
    })
    bindStoresForTesting(client, createMockStores())
    await expect(client.connect({ jid: 'alice@localhost', password: 'synthetic-password', server: url }))
      .rejects.toThrow('being saved')
    expect(changed).toBe(true)
    expect(received).not.toContain('authenticate')
    expect(fastTokenStorage.getToken('alice@localhost')).toEqual(token)
    await client.disconnect()
  })

  // A refused change that a person then recovers from leaves the same level readable, so the host's
  // revision is what keeps the sign-in that was already under way from using it.
  it.each(['during its token proof', 'while its session state was loading'])('sends no sign-in for an attempt the host retired %s', async when => {
    let revision = 0
    const sign = crypto.subtle.sign.bind(crypto.subtle)
    if (when === 'during its token proof') {
      vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => {
        revision = 1
        return sign(...args)
      })
    }
    const fastTokenStorage = createInMemoryFastTokenStorage()
    fastTokenStorage.setToken('alice@localhost', token)
    let loaded = () => {}
    const snapshot = new Promise<null>(resolve => { loaded = () => resolve(null) })
    const client = new XMPPClient({
      debug: false,
      fastTokenStorage,
      getMinimumConnectionLevel: () => 0,
      getMinimumConnectionRevision: () => revision,
      storageAdapter: {
        getRoster: () => snapshot,
        getSessionState: async () => null,
        setSessionState: async () => {},
        clearSessionState: async () => {},
      } as never,
    })
    bindStoresForTesting(client, createMockStores())
    const pending = client.connect({ jid: 'alice@localhost', password: 'synthetic-password', server: url })
    const refused = expect(pending).rejects.toThrow('Minimum connection level changed')
    if (when === 'while its session state was loading') revision = 1
    loaded()
    await refused
    expect(revision).toBe(1)
    expect(received).not.toContain('authenticate')
    await client.disconnect()
  })

  it('does not send a logout invalidation once the floor rose during the token proof', async () => {
    changeFloorDuringTokenProof()
    const result = await invalidateFastTokenOnServer({
      jid: 'alice@localhost', server: url, token, mayAuthenticate: () => !changed, timeoutMs: 3000,
    })
    expect(result.ok).toBe(false)
    expect(changed).toBe(true)
    expect(received).toContain('open')
    expect(received).not.toContain('authenticate')
  })

  // Positive control: the same server does receive the sign-in when nothing changes.
  it('sends the invalidation while the floor still permits it', async () => {
    await invalidateFastTokenOnServer({
      jid: 'alice@localhost', server: url, token, mayAuthenticate: () => true, timeoutMs: 500,
    })
    expect(received).toContain('authenticate')
  })
})
