// @vitest-environment node
import { createHmac, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { client as createXmppClient, xml } from '@xmpp/client'
import { parse } from 'ltx'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { WebSocketServer } from 'ws'
import { FastTokenLogoutError } from './errors'
import { invalidateFastTokenOnServer } from './fastTokenInvalidation'
import { createInMemoryFastTokenStorage, setDefaultFastTokenStorage } from './fastTokenStorage'
import { bindStoresForTesting, XMPPClient } from './XMPPClient'
import { createMockStores } from './test-utils'
import { localStorageMock } from './sideEffects.testHelpers'

vi.mock('@xmpp/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xmpp/client')>()
  return { ...actual, client: vi.fn(actual.client) }
})

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const JID = 'alice@localhost'
const USER_AGENT_ID = '11111111-2222-4333-8444-555555555555'
const SASL2 = 'urn:xmpp:sasl:2'
const FAST = 'urn:xmpp:fast:0'
const FRAMING = 'urn:ietf:params:xml:ns:xmpp-framing'
const MECHANISM = 'HT-SHA-256-NONE'
const token = { mechanism: MECHANISM, token: randomUUID(), expiry: new Date(Date.now() + 86_400_000).toISOString() }
const proof = createHmac('sha256', token.token).update('Responder').digest('base64')
const features = `<stream:features xmlns:stream="http://etherx.jabber.org/streams"><authentication xmlns="${SASL2}"><mechanism>PLAIN</mechanism><inline><bind xmlns="urn:xmpp:bind:0"/><fast xmlns="${FAST}"><mechanism>${MECHANISM}</mechanism></fast></inline></authentication></stream:features>`

function success(responder: string | null, bound: boolean) {
  return `<success xmlns="${SASL2}">${responder === null ? '' : `<additional-data>${responder}</additional-data>`}${bound ? '<bound xmlns="urn:xmpp:bind:0"/>' : ''}<authorization-identifier>${JID}${bound ? '/test' : ''}</authorization-identifier></success>`
}

const mockClientFactory = vi.mocked(createXmppClient)

function standIn(start = vi.fn(async () => {})) {
  const instance = Object.assign(new EventEmitter(), {
    fast: { auth: async () => false }, connect: vi.fn(async () => {}), start, stop: vi.fn(async () => {}),
  })
  mockClientFactory.mockReturnValueOnce(instance as unknown as ReturnType<typeof createXmppClient>)
  return instance
}

beforeEach(() => mockClientFactory.mockReset())
afterEach(() => {
  vi.useRealTimers()
  setDefaultFastTokenStorage(null)
})

describe('FAST logout setup and deadline (XEP-0484 §6)', () => {
  it('does not open a client when no stored token exists', async () => {
    await expect(invalidateFastTokenOnServer({ jid: JID, server: 'localhost' }))
      .resolves.toEqual({ ok: false, reason: 'no-token' })
    expect(mockClientFactory).not.toHaveBeenCalled()
  })

  it('does not open a client for an address without a localpart', async () => {
    await expect(invalidateFastTokenOnServer({ jid: 'localhost', server: 'localhost', token }))
      .resolves.toEqual({ ok: false, reason: 'invalid-jid' })
    expect(mockClientFactory).not.toHaveBeenCalled()
  })

  it('tries the secure WebSocket endpoint for a bare host', async () => {
    const attempt = standIn()
    const pending = invalidateFastTokenOnServer({ jid: JID, server: 'localhost', token })
    expect(mockClientFactory.mock.calls[0][0].service).toBe('wss://localhost/ws')
    attempt.emit('error', new Error('test transport unavailable'))
    await pending
  })

  it('preserves the error reason when starting the transient client fails', async () => {
    standIn(vi.fn().mockRejectedValue(new Error('DNS failure')))
    await expect(invalidateFastTokenOnServer({ jid: JID, server: 'localhost', token }))
      .resolves.toEqual({ ok: false, reason: 'DNS failure' })
  })

  it.each([false, true])('times out without proof even if online was reported: %s', async reportedOnline => {
    vi.useFakeTimers()
    const attempt = standIn()
    const pending = invalidateFastTokenOnServer({ jid: JID, server: 'localhost', token, timeoutMs: 100 })
    if (reportedOnline) attempt.emit('online')
    await vi.advanceTimersByTimeAsync(100)
    await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout' })
    expect(attempt.stop).toHaveBeenCalledOnce()
  })

  it('reports the socket error and stops the transient client once despite later events', async () => {
    const attempt = standIn()
    const pending = invalidateFastTokenOnServer({ jid: JID, server: 'localhost', token })
    attempt.emit('error', new Error('socket closed'))
    attempt.emit('online')
    attempt.emit('error', new Error('late socket error'))
    await expect(pending).resolves.toEqual({ ok: false, reason: 'socket closed' })
    expect(attempt.stop).toHaveBeenCalledOnce()
  })
})

describe('FAST logout on the wire (XEP-0484 §6 and the proof requirement)', () => {
  let server: WebSocketServer
  let redirector: WebSocketServer | undefined
  let url: string
  let replyToInvalidation: string
  let requests: ReturnType<typeof parse>[]
  let invalidationClosed: Promise<void>
  let noteInvalidationClosed: () => void

  beforeEach(async () => {
    replyToInvalidation = success(proof, false)
    requests = []
    invalidationClosed = new Promise(resolve => { noteInvalidationClosed = resolve })
    server = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: () => 'xmpp' })
    server.on('connection', socket => {
      let invalidating = false
      socket.on('close', () => { if (invalidating) noteInvalidationClosed() })
      socket.on('message', data => {
        const element = parse(data.toString())
        if (element.is('open', FRAMING)) {
          socket.send(`<open xmlns="${FRAMING}" from="localhost" id="s1" version="1.0"/>`)
          socket.send(features)
        } else if (element.is('authenticate', SASL2)) {
          requests.push(element)
          invalidating ||= element.getChild('fast', FAST)?.attrs.invalidate === 'true'
          socket.send(invalidating ? replyToInvalidation : success(proof, true))
        } else if (element.name === 'iq' && ['get', 'set'].includes(element.attrs.type)) {
          const { id, to } = element.attrs
          socket.send(xml('iq', { xmlns: 'jabber:client', type: 'result', id, ...(to ? { from: to } : {}) }).toString())
        } else if (element.is('close', FRAMING)) {
          socket.send(`<close xmlns="${FRAMING}"/>`)
        }
      })
    })
    await once(server, 'listening')
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`
  })

  afterEach(async () => {
    for (const peer of redirector ? [server, redirector] : [server]) {
      for (const socket of peer.clients) socket.terminate()
      await new Promise<void>(resolve => peer.close(() => resolve()))
    }
    redirector = undefined
  })

  async function redirectDuringInvalidation(mayClose = Promise.resolve()) {
    let noteClosing!: () => void
    const closing = new Promise<void>(resolve => { noteClosing = resolve })
    const destination = new URL(url).host
    redirector = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: () => 'xmpp' })
    redirector.on('connection', socket => {
      let closingStream = false
      socket.on('message', data => {
        const element = parse(data.toString())
        if (element.is('open', FRAMING)) {
          socket.send(`<open xmlns="${FRAMING}" from="localhost" id="redirect" version="1.0"/>`)
          socket.send(features)
        } else if (element.is('authenticate', SASL2) && element.getChild('fast', FAST)?.attrs.invalidate === 'true') {
          socket.send(`<stream:error xmlns:stream="http://etherx.jabber.org/streams"><see-other-host xmlns="urn:ietf:params:xml:ns:xmpp-streams">${destination}</see-other-host></stream:error>`)
        } else if (element.is('close', FRAMING) && !closingStream) {
          closingStream = true
          noteClosing()
          void mayClose.then(() => {
            if (socket.readyState === socket.OPEN) socket.send(`<close xmlns="${FRAMING}"/>`)
          })
        }
      })
    })
    await once(redirector, 'listening')
    return { source: `ws://127.0.0.1:${(redirector.address() as AddressInfo).port}/ws`, closing }
  }

  it.each([true, false])('requires the destination’s FAST proof after a redirect: %s', async verified => {
    const { source } = await redirectDuringInvalidation()
    replyToInvalidation = success(verified ? proof : null, false)
    const result = await invalidateFastTokenOnServer({ jid: JID, server: source, token, timeoutMs: 1_000 })
    expect(result.ok).toBe(verified)
    if (!verified) expect(result.reason).toContain('missing FAST responder proof')
    await invalidationClosed
    expect(requests.map(request => request.attrs.mechanism)).toEqual([MECHANISM])
  })

  it('does not open a redirected connection after the original logout deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let allowClose!: () => void
    const mayClose = new Promise<void>(resolve => { allowClose = resolve })
    const { source, closing } = await redirectDuringInvalidation(mayClose)
    const pending = invalidateFastTokenOnServer({ jid: JID, server: source, token, timeoutMs: 1_000 })
    const transient = mockClientFactory.mock.results[0].value as ReturnType<typeof createXmppClient>
    const openedReplacement = new Promise<boolean>(resolve => {
      transient.on('connecting', () => resolve(true))
      transient.on('error', () => resolve(false))
    })
    try {
      await closing
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout' })
    } finally {
      allowClose()
    }
    await expect(openedReplacement).resolves.toBe(false)
  })

  it('confirms a valid responder proof without waiting for resource binding', async () => {
    const storage = createInMemoryFastTokenStorage()
    const readStoredToken = vi.spyOn(storage, 'getToken')
    setDefaultFastTokenStorage(storage)

    const result = await invalidateFastTokenOnServer({
      jid: 'Alice@localhost', server: url, userAgentId: USER_AGENT_ID, token, timeoutMs: 1_000,
    })
    expect(result).toEqual({ ok: true })
    await invalidationClosed

    // Remembered mixed-case addresses still use the issued identity (FLM-405).
    expect(requests).toHaveLength(1)
    expect(requests[0].attrs.mechanism).toBe(MECHANISM)
    expect(requests[0].getChild('fast', FAST)?.attrs.invalidate).toBe('true')
    expect(requests[0].getChild('user-agent', SASL2)?.attrs.id).toBe(USER_AGENT_ID)
    const initialResponse = Buffer.from(requests[0].getChildText('initial-response') ?? '', 'base64')
    expect(initialResponse.subarray(0, initialResponse.indexOf(0)).toString()).toBe('alice')
    expect(readStoredToken).not.toHaveBeenCalled()
  })

  it('does not retry or report revocation when the server declines the token', async () => {
    replyToInvalidation = `<failure xmlns="${SASL2}"><not-authorized xmlns="urn:ietf:params:xml:ns:xmpp-sasl"/></failure>`
    await expect(invalidateFastTokenOnServer({ jid: JID, server: url, token }))
      .resolves.toMatchObject({ ok: false })
    await invalidationClosed
    expect(requests.map(request => request.attrs.mechanism)).toEqual([MECHANISM])
  })

  it.each([
    { reply: 'missing', responder: null, localDeletion: false },
    { reply: 'wrong', responder: createHmac('sha256', randomUUID()).update('Responder').digest('base64'), localDeletion: false },
    { reply: 'malformed', responder: 'not-base64!', localDeletion: false },
    { reply: 'missing', responder: null, localDeletion: true },
  ])('does not confirm server cleanup with $reply proof (local deletion: $localDeletion)', async ({ responder, localDeletion }) => {
    replyToInvalidation = success(responder, true)
    const storage = createInMemoryFastTokenStorage()
    storage.setToken(JID, token)
    const client = new XMPPClient({
      debug: false,
      fastTokenStorage: localDeletion ? storage : { ...storage, deleteToken: () => { throw new Error('Storage unavailable') } },
      userAgentId: USER_AGENT_ID,
    })
    const stores = createMockStores()
    bindStoresForTesting(client, stores)
    await client.connect({ jid: JID, server: url, skipDiscovery: true })

    const logout = client.disconnect({ invalidateFastToken: true })
    if (localDeletion) await expect(logout).resolves.toBeUndefined()
    else await expect(logout).rejects.toBeInstanceOf(FastTokenLogoutError)

    expect(stores.connection.setStatus).toHaveBeenCalledWith('disconnected')
    expect(stores.console.addEvent).not.toHaveBeenCalledWith('FAST token invalidated on server', 'connection')
    await invalidationClosed
    expect(requests.map(request => request.attrs.mechanism)).toEqual([MECHANISM, MECHANISM])
    expect(storage.getToken(JID)).toEqual(localDeletion ? null : token)
  })
})
