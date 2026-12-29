import { describe, it, expect } from 'vitest'
import { savedSignInFits } from './startupReconnect'

// A saved password goes only to the account and server it was saved for. A
// host name is the same server whatever its case; anything else that changes
// where the connection goes asks for the password again.
describe('savedSignInFits', () => {
  const saved = (server: string | null) => ({ jid: 'alice@example.com', password: 'unused', server })

  it.each([
    ['the host typed in capitals, field cleared', 'EXAMPLE.COM', ''],
    ['the host in other capitals', 'Example.Com', 'example.COM'],
    ['a WebSocket address whose host differs in case', 'wss://Chat.Example.com/ws', 'wss://chat.example.com/ws'],
    ['a direct TLS address whose host differs in case', 'tls://XMPP.example.com:5223', 'tls://xmpp.example.com:5223'],
  ])('keeps it for %s', (_, savedServer, server) => {
    expect(savedSignInFits(saved(savedServer), 'alice@example.com', server)).toBe(true)
  })

  it.each([
    ['another host', 'example.com', 'other.example.net'],
    ['another port', 'tls://xmpp.example.com:5223', 'tls://xmpp.example.com:5224'],
    ['another route kind', 'tls://xmpp.example.com:5223', 'tcp://xmpp.example.com:5223'],
    ['another WebSocket path', 'wss://chat.example.com/ws', 'wss://chat.example.com/WS'],
    ['another WebSocket query', 'wss://chat.example.com/ws?team=a', 'wss://chat.example.com/ws?team=b'],
  ])('asks again for %s', (_, savedServer, server) => {
    expect(savedSignInFits(saved(savedServer), 'alice@example.com', server)).toBe(false)
  })
})
