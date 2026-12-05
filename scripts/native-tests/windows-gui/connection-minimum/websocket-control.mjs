import assert from 'node:assert/strict'
import {appendFileSync} from 'node:fs'
import {join} from 'node:path'
import {once} from 'node:events'
import {WebSocketServer} from 'ws'
import {client as xmppClient} from '@xmpp/client'

export async function wsControl(evidence, domain) {
  const events = []
  const log = event => { events.push(event); appendFileSync(join(evidence,'websocket.jsonl'),JSON.stringify(event)+'\n') }
  const server = new WebSocketServer({ host:'127.0.0.1', port:0 })
  await once(server,'listening')
  server.on('connection', socket => {
    let authenticated = false
    log({event:'connected'})
    socket.on('message', data => {
      const text = String(data)
      const send = value => socket.send(value)
      if (text.startsWith('<open')) {
        send(`<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' from='${domain}' id='ws-control' version='1.0'/>`)
        send(authenticated ? "<stream:features xmlns:stream='http://etherx.jabber.org/streams'><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'/></stream:features>" : "<stream:features xmlns:stream='http://etherx.jabber.org/streams'><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>PLAIN</mechanism></mechanisms></stream:features>")
      } else if (text.startsWith('<auth')) {
        const encoded = text.match(/>([^<]+)</)?.[1]
        const decoded = Buffer.from(encoded ?? '', 'base64').toString().split('\0')
        if (decoded.at(-2) === 'alex' && decoded.at(-1) === 'fixture-password') { authenticated = true; log({event:'authenticated'}); send("<success xmlns='urn:ietf:params:xml:ns:xmpp-sasl'/>") }
        else send("<failure xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><not-authorized/></failure>")
      } else if (text.startsWith('<iq')) {
        const id = text.match(/\bid=['"]([^'"]+)['"]/)?.[1]
        if (text.includes('urn:ietf:params:xml:ns:xmpp-bind')) send(`<iq xmlns='jabber:client' id='${id}' type='result'><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'><jid>alex@${domain}/websocket-control</jid></bind></iq>`)
        else send(`<iq xmlns='jabber:client' id='${id}' type='result'/>`)
      } else if (text.startsWith('<close')) { send("<close xmlns='urn:ietf:params:xml:ns:xmpp-framing'/>"); socket.close() }
      else if (text.startsWith('<resume') || text.startsWith('<message')) log({event:'sensitive-frame',kind:text.startsWith('<resume')?'resume':'message'})
    })
  })
  const url = `ws://127.0.0.1:${server.address().port}/xmpp-websocket`
  const probe = xmppClient({ service:url, domain, username:'alex', password:'fixture-password', resource:'usable-control' })
  probe.on('error', error => log({event:'probe-error',message:error.message}))
  try { await probe.start(); assert.equal(events.filter(e=>e.event==='authenticated').length,1); log({event:'control-online',jid:probe.jid.toString()}) }
  finally { await probe.stop() }
  return {url,events,close:async()=>{ for(const socket of server.clients)socket.terminate(); await new Promise(resolve=>server.close(resolve)) }}
}
