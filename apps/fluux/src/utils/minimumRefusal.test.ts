import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { humanizeTransportError, type ProxyAdapter } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import {
  commitConnectionMinimum, connectionMinimumForSignIn, readConnectionMinimum, saveConnectionMinimum, setMinimumRetirement,
} from './connectionMinimum'
import { minimumRefusal } from './minimumRefusal'

const account = 'alex@xmpp.fixture.test'

function refusalOf(run: () => unknown) {
  try { run() } catch (error) { return minimumRefusal(error instanceof Error ? error.message : String(error)) }
  throw new Error('expected a refusal')
}

let clients: XMPPClient[] = []
async function signInRefusal(minimum: number, server: string, proxyAdapter?: ProxyAdapter) {
  const client = new XMPPClient({ getMinimumConnectionLevel: () => minimum, proxyAdapter })
  clients.push(client)
  const failure = await client.connect({ jid: account, password: 'fixture-password', server, skipDiscovery: true }).then(
    () => { throw new Error('expected a refusal') },
    (error: unknown) => error,
  )
  return minimumRefusal(failure instanceof Error ? failure.message : String(failure))
}

function nativeProxy(startProxy: ProxyAdapter['startProxy']): ProxyAdapter {
  return { startProxy, stopProxy: async () => {}, supportsMinimumConnectionLevel: true }
}

beforeEach(() => localStorage.clear())
afterEach(async () => {
  setMinimumRetirement(undefined)
  await Promise.all(clients.map(client => client.disconnect()))
  clients = []
})

// Each panel promises a different way out, so each refusal is produced here by the code that
// writes it: the app's saved floor, the SDK's sign-in and the native bridge's close reason.
describe('minimum refusal reasons', () => {
  it('reads a stored value it cannot use as an unreadable level', () => {
    saveConnectionMinimum(account, 2)
    localStorage.setItem(localStorage.key(0)!, '7')
    expect(refusalOf(() => readConnectionMinimum(account))).toBe('invalid')
  })

  it('uses the storage refusal instead of asking for another level when storage cannot be read', () => {
    const spy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new DOMException('Storage unavailable', 'SecurityError') })
    try { expect(refusalOf(() => readConnectionMinimum(account))).toBe('storage') }
    finally { spy.mockRestore() }
  })

  it('tells a refused save apart from a save still in progress', async () => {
    let release!: () => void
    const retired = new Promise<void>(resolve => { release = resolve })
    setMinimumRetirement({ begin: () => retired, end: () => {} })
    const pending = commitConnectionMinimum(account, 2)
    expect(refusalOf(() => connectionMinimumForSignIn(account))).toBe('changed')
    release()
    await pending
    setMinimumRetirement({ begin: () => Promise.reject(new Error('synthetic keychain write failure')), end: () => {} })
    await expect(commitConnectionMinimum(account, 3)).rejects.toThrow('synthetic keychain write failure')
    expect(refusalOf(() => connectionMinimumForSignIn(account))).toBe('notSaved')
  })

  // The form accepts an address with a port, but the floor cannot be keyed on it, with or without one saved.
  it.each(['sam@xmpp.fixture.test:5222', 'not an address'])(
    'asks to correct the account address %s', async address => {
      expect(refusalOf(() => connectionMinimumForSignIn(address))).toBe('account')
      const refused = await commitConnectionMinimum(address, 1).then(() => 'saved', (error: Error) => minimumRefusal(error.message))
      expect(refused).toBe('account')
    })

  it('asks for a direct connection when the server address is a WebSocket', async () => {
    const startProxy = vi.fn<ProxyAdapter['startProxy']>()
    expect(await signInRefusal(1, 'wss://127.0.0.1:1/ws', nativeProxy(startProxy))).toBe('endpoint')
    expect(startProxy).not.toHaveBeenCalled()
  })

  it('names the device when it has no native connection to offer', async () => {
    expect(await signInRefusal(1, 'tls://127.0.0.1:5223')).toBe('unavailable')
  })

  it('names the device when the native connection cannot be configured for the level', async () => {
    const refused = nativeProxy(async () => { throw new Error('Minimum connection level is unsupported by this TLS provider') })
    expect(await signInRefusal(1, 'tls://127.0.0.1:5223', refused)).toBe('unavailable')
  })

  it('falls back to connecting again when the native connection fails for another reason', async () => {
    const timedOut = nativeProxy(async () => { throw new Error('start_xmpp_proxy timed out after 10s') })
    expect(await signInRefusal(1, 'tls://127.0.0.1:5223', timedOut)).toBe('setup')
  })

  it('blames the server for the native bridge refusing its handshake', () => {
    const reason = 'Bridge closed: tls-error minimum-level'
    expect(minimumRefusal(reason)).toBe('server')
    expect(minimumRefusal(humanizeTransportError(reason)!)).toBe('server')
  })

  it('never gives server advice for text it does not recognize', () => {
    expect(minimumRefusal('Authentication failed')).toBe('setup')
  })
})
