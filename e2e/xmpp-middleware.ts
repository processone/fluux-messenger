import { expect, test } from '@playwright/test'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { WebSocketServer, type WebSocket } from 'ws'

type Element = {
  name: string
  attrs: Record<string, string>
  getChild(name: string, xmlns?: string): Element | undefined
  toString(): string
}

const require = createRequire(import.meta.url)
const { parse } = require('ltx') as { parse: (data: string) => Element }
const { xml } = require('@xmpp/xml') as {
  xml: (name: string, attrs: Record<string, string>, ...children: (Element | string)[]) => Element
}

const domain = 'localhost'
const account = `alice@${domain}`
const boundJid = `${account}/browser`
const client = 'jabber:client'
const framing = 'urn:ietf:params:xml:ns:xmpp-framing'
const streams = 'http://etherx.jabber.org/streams'
const sasl = 'urn:ietf:params:xml:ns:xmpp-sasl'
const bind = 'urn:ietf:params:xml:ns:xmpp-bind'
const ping = xml('iq', { xmlns: client, type: 'get', from: domain, to: boundJid, id: 'server-ping' },
  xml('ping', { xmlns: 'urn:xmpp:ping' }))

test.use({ locale: 'en-US', serviceWorkers: 'block' })

test('incoming XMPP ping has a successful IQ reply without unhandled page errors', async ({ page, context, baseURL, browser }, testInfo) => {
  // Regress the development page error from a detached incoming middleware promise.
  if (!baseURL) throw new Error('The XMPP loopback test needs a local web app URL')
  const app = new URL(baseURL)
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/xmpp' })
  const pageErrors: string[] = []
  const middlewareDiagnostics: string[] = []
  const wire: string[] = []
  let peer: WebSocket | undefined
  let pingReply: Element | undefined
  let signedIn = false
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback XMPP server has no TCP address')
    const url = `ws://127.0.0.1:${address.port}/xmpp`
    server.on('connection', socket => {
      let authenticated = false
      const send = (stanza: Element) => socket.send(stanza.toString())
      socket.on('message', data => {
        const stanza = parse(data.toString())
        const { type, id, to } = stanza.attrs
        switch (stanza.name) {
          case 'open':
            send(xml('open', { xmlns: framing, from: domain, id: 'loopback', version: '1.0' }))
            send(xml('stream:features', { 'xmlns:stream': streams }, authenticated
              ? xml('bind', { xmlns: bind })
              : xml('mechanisms', { xmlns: sasl }, xml('mechanism', {}, 'PLAIN'))))
            break
          case 'auth':
            wire.push(`received SASL auth mechanism: ${stanza.attrs.mechanism}`)
            authenticated = true
            send(xml('success', { xmlns: sasl }))
            break
          case 'iq': {
            if (id === ping.attrs.id) {
              pingReply = stanza
              wire.push(`received ${stanza}`)
              break
            }
            if (type !== 'get' && type !== 'set') break
            let payload: Element | undefined
            if (stanza.getChild('bind', bind)) {
              peer = socket
              payload = xml('bind', { xmlns: bind }, xml('jid', {}, boundJid))
              wire.push(`received ${stanza}`)
            } else {
              for (const ns of ['jabber:iq:roster', 'http://jabber.org/protocol/disco#info', 'http://jabber.org/protocol/disco#items']) {
                if (stanza.getChild('query', ns)) payload = xml('query', { xmlns: ns })
              }
            }
            const result = xml('iq', { xmlns: client, type: 'result', id, ...(to ? { from: to } : {}) }, ...(payload ? [payload] : []))
            if (payload?.name === 'bind') wire.push(`sent ${result}`)
            send(result)
            break
          }
        }
      })
    })

    page.on('pageerror', error => pageErrors.push(error.stack ?? error.message))
    // Once the outer middleware returns its chain, it can catch and log an inner binding diagnostic.
    page.on('console', message => {
      if (/process\.emitWarning|Middleware resolved before downstream/.test(message.text())) {
        middlewareDiagnostics.push(message.text())
      }
    })
    await context.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort())
    await context.routeWebSocket(address => address.href !== url && address.host !== app.host, socket => socket.close())
    await page.goto('/')
    await page.locator('#jid').fill(account)
    await page.locator('#password').fill('disposable-fixture')
    await page.locator('#login-advanced-mode').click()
    await page.locator('#server').fill(url)
    await page.locator('form[name=login] button[type=submit]').click()
    await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible({ timeout: 30_000 })
    signedIn = true

    if (!peer) throw new Error('No legacy resource bind on the signed-in connection')
    wire.push(`sent ${ping}`)
    peer.send(ping.toString())
    await expect.poll(() => pingReply?.attrs, { timeout: 10_000 }).toMatchObject({ id: ping.attrs.id, type: 'result' })
    // Let the browser report any rejection from the socket message task before reading the error list.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    expect(pageErrors).toEqual([])
    expect(middlewareDiagnostics).toEqual([])
  } finally {
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await testInfo.attach('xmpp-wire', {
      body: JSON.stringify({ browser: browser.version(), signedIn, wire, pageErrors, middlewareDiagnostics }, null, 2),
      contentType: 'application/json',
    })
  }
})
