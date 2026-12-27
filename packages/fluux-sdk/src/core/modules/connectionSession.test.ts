import { describe, expect, it } from 'vitest'
import { normalizeServerScheme } from './connectionSession'

// A phone keyboard can capitalize the first letter of a typed Server address, and URI
// schemes are case-insensitive (RFC 3986), so tcp://, tls://, ws:// and wss:// match in any case.
describe('normalizeServerScheme', () => {
  it.each([
    ['Tcp://10.0.2.2:25222', 'tcp://10.0.2.2:25222'],
    ['TLS://chat.example.com:5223', 'tls://chat.example.com:5223'],
    ['Ws://127.0.0.1:5280/ws', 'ws://127.0.0.1:5280/ws'],
    ['wSS://Chat.Example.com/XMPP-WebSocket', 'wss://Chat.Example.com/XMPP-WebSocket'],
  ])('lowercases the scheme of %s and keeps the rest as typed', (server, expected) => {
    expect(normalizeServerScheme(server)).toBe(expected)
  })

  it.each([
    'Chat.Example.com',
    'chat.example.com:5222',
    'HTTPS://chat.example.com/http-bind',
    'Tcp:/chat.example.com',
    ' Tcp://chat.example.com',
    '',
  ])('returns %j unchanged', (server) => {
    expect(normalizeServerScheme(server)).toBe(server)
  })
})
