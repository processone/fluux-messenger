// Disposable servers for the certificate-review journey that Prosody cannot be: TLS listeners that only handshake
// (wrong name, expired, TLS 1.2 only) and a loopback DNS server answering the SRV records of one test domain.
// Usage: node fixture.mjs tls SPEC.json EVENTS.jsonl | node fixture.mjs dns DOMAIN DNS_PORT DIRECT_PORT STARTTLS_PORT EVENTS.jsonl
import dgram from 'node:dgram'
import { appendFileSync, readFileSync } from 'node:fs'
import tls from 'node:tls'

const [mode, ...args] = process.argv.slice(2)
const log = (file, event) => appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)

if (mode === 'tls') {
  const [specFile, eventsFile] = args
  // Each entry: { name, port, cert, key, maxVersion } with file paths; the server never speaks XMPP, so any byte it reads came after a completed handshake.
  for (const spec of JSON.parse(readFileSync(specFile, 'utf8'))) {
    const server = tls.createServer({ cert: readFileSync(spec.cert), key: readFileSync(spec.key), maxVersion: spec.maxVersion }, socket => {
      log(eventsFile, { event: 'secure', name: spec.name, protocol: socket.getProtocol() })
      socket.on('data', chunk => log(eventsFile, { event: 'data', name: spec.name, bytes: chunk.length }))
      socket.on('error', () => {})
    })
    server.on('tlsClientError', error => log(eventsFile, { event: 'client-error', name: spec.name, message: error.message }))
    server.on('connection', () => log(eventsFile, { event: 'accepted', name: spec.name }))
    server.listen(spec.port, '127.0.0.1', () => log(eventsFile, { event: 'listening', name: spec.name, port: spec.port }))
  }
} else if (mode === 'dns') {
  const [domain, dnsPort, directPort, starttlsPort, eventsFile] = args
  const host = `host.${domain}`
  const name = text => Buffer.concat([...text.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0])])
  const srv = port => { const b = Buffer.alloc(6); b.writeUInt16BE(0, 0); b.writeUInt16BE(5, 2); b.writeUInt16BE(port, 4); return Buffer.concat([b, name(host)]) }
  const answers = {
    [`_xmpps-client._tcp.${domain}`]: { 33: srv(Number(directPort)) },
    [`_xmpp-client._tcp.${domain}`]: { 33: srv(Number(starttlsPort)) },
    [host]: { 1: Buffer.from([127, 0, 0, 1]) },
  }
  const socket = dgram.createSocket('udp4')
  socket.on('message', (query, remote) => {
    let offset = 12
    const labels = []
    while (query[offset]) { labels.push(query.toString('latin1', offset + 1, offset + 1 + query[offset])); offset += query[offset] + 1 }
    const qname = labels.join('.').toLowerCase()
    const qtype = query.readUInt16BE(offset + 1)
    const rdata = answers[qname]?.[qtype]
    log(eventsFile, { event: 'query', qname, qtype, answered: !!rdata })
    const question = query.subarray(12, offset + 5)
    const head = Buffer.alloc(12)
    query.copy(head, 0, 0, 2)
    head.writeUInt16BE(0x8400, 2)
    head.writeUInt16BE(1, 4)
    head.writeUInt16BE(rdata ? 1 : 0, 6)
    const parts = [head, question]
    if (rdata) {
      const record = Buffer.alloc(10)
      record.writeUInt16BE(qtype, 0); record.writeUInt16BE(1, 2); record.writeUInt32BE(60, 4); record.writeUInt16BE(rdata.length, 8)
      parts.push(Buffer.from([0xc0, 0x0c]), record, rdata)
    }
    socket.send(Buffer.concat(parts), remote.port, remote.address)
  })
  socket.bind(Number(dnsPort), '127.0.0.1', () => log(eventsFile, { event: 'listening', port: Number(dnsPort) }))
} else {
  console.error('Choose tls or dns')
  process.exit(2)
}
