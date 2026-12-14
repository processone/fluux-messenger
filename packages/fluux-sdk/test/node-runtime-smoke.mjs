import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import test from 'node:test'
import { parse } from 'ltx'
import { WebSocketServer } from 'ws'

Object.defineProperty(globalThis, 'localStorage', {
  value: undefined,
  configurable: true,
})

const {
  XMPPClient,
  createInMemoryFastTokenStorage,
  setLogSink,
} = await import('../dist/core/index.js')

setLogSink(() => {})

function exerciseFastHooks(fastTokenStorage) {
  const sdkClient = new XMPPClient({ fastTokenStorage })
  const xmppClient = sdkClient.connection.createXmppClient({
    jid: 'bot@example.com',
    password: 'secret',
    rememberSession: true,
  }, 'wss://example.com/ws')
  assert.equal(xmppClient.options.service, 'wss://example.com/ws')

  assert.equal(xmppClient.fast.fetchToken(), null)
  xmppClient.fast.saveToken({
    mechanism: 'HT-SHA-256-NONE',
    token: 'node-token',
  })
  assert.equal(xmppClient.fast.fetchToken()?.token, 'node-token')
  xmppClient.fast.deleteToken()
  assert.equal(xmppClient.fast.fetchToken(), null)

  sdkClient.destroy()
}

test('the core client FAST hooks run without browser globals', () => {
  exerciseFastHooks(undefined)
})

test('the core client uses an injected FAST token storage adapter', () => {
  exerciseFastHooks(createInMemoryFastTokenStorage())
})

const require = createRequire(import.meta.url)
const loadCore = { ESM: () => import('@fluux/sdk/core'), CommonJS: () => require('@fluux/sdk/core') }
const jid = 'bot@example.com'
const recipient = 'user@example.com'
const body = 'Hello from bot!'
const framing = 'urn:ietf:params:xml:ns:xmpp-framing'
const bind = 'urn:ietf:params:xml:ns:xmpp-bind'
const sasl = 'urn:ietf:params:xml:ns:xmpp-sasl'

function startXmppServer() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  server.on('connection', socket => {
    let authenticated = false
    socket.on('message', data => {
      const stanza = parse(data.toString())
      if (stanza.is('open', framing)) {
        socket.send(`<open xmlns="${framing}" from="example.com" id="sdk-smoke" version="1.0"/>`)
        const feature = authenticated ? `<bind xmlns="${bind}"/>`
          : `<mechanisms xmlns="${sasl}"><mechanism>PLAIN</mechanism></mechanisms>`
        socket.send(`<stream:features xmlns:stream="http://etherx.jabber.org/streams">${feature}</stream:features>`)
      } else if (stanza.is('auth', sasl)) {
        authenticated = true
        socket.send(`<success xmlns="${sasl}"/>`)
      } else if (stanza.is('close', framing)) {
        socket.send(`<close xmlns="${framing}"/>`)
        socket.close()
      } else if (stanza.name === 'iq' && ['get', 'set'].includes(stanza.attrs.type)) {
        const boundJid = stanza.getChild('bind', bind) ? `<bind xmlns="${bind}"><jid>${jid}/cli</jid></bind>` : ''
        socket.send(`<iq xmlns="jabber:client" type="result" id="${stanza.attrs.id}">${boundJid}</iq>`)
      } else if (stanza.name === 'message' && stanza.attrs.type === 'chat' && stanza.getChild('body')) {
        server.emit('chat', { to: stanza.attrs.to, body: stanza.getChildText('body') })
      }
    })
  })
  return server
}

// The README's Headless Usage example reads the client-updated stores without React.
for (const [loader, load] of Object.entries(loadCore)) {
  test(`${loader}: headless README stores follow the core client`, { timeout: 15_000 }, async t => {
    const { XMPPClient, connectionStore, chatStore, setLogSink } = await load()
    const initialStatus = connectionStore.getState().status
    setLogSink(() => {})
    const client = new XMPPClient({ debug: false })
    const server = startXmppServer()
    t.after(async () => {
      try {
        await client.disconnect()
      } finally {
        // The ws server's close callback can run before its upgraded sockets close.
        await Promise.all([...server.clients].map(socket => new Promise(resolve => {
          socket.once('close', resolve)
          socket.terminate()
        })))
        await new Promise(resolve => server.close(resolve))
        client.destroy()
      }
    })
    await once(server, 'listening', { signal: t.signal })
    const discovery = Promise.withResolvers()
    t.after(client.subscribe('admin:commands', discovery.resolve))

    await client.connect({ jid, password: 'secret', server: `ws://127.0.0.1:${server.address().port}`, skipDiscovery: true })
    const connectedStatus = connectionStore.getState().status
    const received = once(server, 'chat', { signal: t.signal })
    const [id, [wireMessage]] = await Promise.all([client.messages.sendMessage(recipient, body), received])
    const storedBody = chatStore.getState().messages.get(recipient)?.find(message => message.id === id)?.body
    t.diagnostic(JSON.stringify({ initialStatus, connectedStatus, wireMessage, storedBody: storedBody ?? null }))
    // Admin discovery is sent last on sign-in; wait for its reply so disconnect
    // does not strand startup IQs in xmpp.js until their 30-second deadlines.
    await discovery.promise

    assert.equal(initialStatus, 'disconnected')
    assert.deepEqual({ status: connectedStatus, storedBody }, { status: 'online', storedBody: body })
    assert.deepEqual(wireMessage, { to: recipient, body })
  })
}
