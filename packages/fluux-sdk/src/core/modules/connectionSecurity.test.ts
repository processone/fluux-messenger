import { describe, expect, it, vi } from 'vitest'
import { ConnectionSecurityTracker } from './connectionSecurity'
import type { ProxyAdapter, ProxyTlsSnapshot } from '../types/proxy'

// A verified full handshake reading from the disposable rustls/OpenSSL fixture.
const measured: NonNullable<ProxyTlsSnapshot['report']> = {
  status: 'level3', route: 'direct-tls', identity: 'verified',
  version: { id: 0x0304, name: 'TLSv1_3' },
  group: { id: 0x11ec, name: 'X25519MLKEM768' },
  suite: { id: 0x1302, name: 'TLS13_AES_256_GCM_SHA384' }, obsolete: [],
}

function harness() {
  const observers: { attempt: string; notify: (event: ProxyTlsSnapshot) => void; stop: ReturnType<typeof vi.fn> }[] = []
  const publish = vi.fn()
  const adapter: ProxyAdapter = {
    startProxy: async () => ({ url: 'ws://127.0.0.1:12345' }),
    stopProxy: async () => {},
    observeTls: (attempt, notify) => {
      const stop = vi.fn()
      observers.push({ attempt, notify, stop })
      return stop
    },
  }
  const tracker = new ConnectionSecurityTracker(adapter, publish)
  const send = (index: number, connectionId: number, phase: ProxyTlsSnapshot['phase'], report = measured) => {
    const observer = observers[index]
    observer.notify({ attempt: observer.attempt, connectionId, phase, report: phase === 'connected' ? report : null })
  }
  return { tracker, observers, publish, send }
}

describe('approved live connection reporting contract', () => {
  it('correlates a fresh token with the socket URL without changing the proxy target', () => {
    const h = harness()
    const url = new URL(h.tracker.start('proxy', 'ws://127.0.0.1:12345/'))
    expect(url.origin).toBe('ws://127.0.0.1:12345')
    expect(url.searchParams.get('fluux-attempt')).toBe(h.observers[0].attempt)
    h.send(0, 40, 'connected')
    expect(h.publish).toHaveBeenLastCalledWith(measured)
    h.tracker.clear()
    expect(h.publish).toHaveBeenLastCalledWith(null)
    expect(h.observers[0].stop).toHaveBeenCalledOnce()
  })

  it('ignores a retired attempt after reconnect or an account switch', () => {
    const h = harness()
    h.tracker.start('proxy', 'ws://127.0.0.1:12345')
    h.send(0, 40, 'connected')
    h.tracker.start('proxy', 'ws://127.0.0.1:12345')
    expect(h.observers[1].attempt).not.toBe(h.observers[0].attempt)
    h.send(0, 40, 'connected')
    expect(h.publish).toHaveBeenLastCalledWith(null)
    h.send(1, 41, 'connected')
    expect(h.publish).toHaveBeenLastCalledWith(measured)
    h.tracker.clear()
    h.send(1, 41, 'connected')
    expect(h.publish).toHaveBeenLastCalledWith(null)
  })

  it('ignores older upstream sockets and never revives a closed socket', () => {
    const h = harness()
    h.tracker.start('proxy', 'ws://127.0.0.1:12345')
    h.send(0, 41, 'checking')
    h.send(0, 40, 'connected')
    expect(h.publish).toHaveBeenLastCalledWith(null)
    h.send(0, 41, 'connected')
    h.send(0, 40, 'closed')
    expect(h.publish).toHaveBeenLastCalledWith(measured)
    h.send(0, 41, 'closed')
    expect(h.publish).toHaveBeenLastCalledWith({ status: 'disconnected' })
    h.send(0, 41, 'connected')
    expect(h.publish).toHaveBeenLastCalledWith({ status: 'disconnected' })
    h.observers[0].notify({ attempt: 'a-different-attempt', connectionId: 42, phase: 'connected', report: measured })
    expect(h.publish).toHaveBeenLastCalledWith({ status: 'disconnected' })
    h.tracker.clear()
  })

  // Optional reporting must not change the approved sign-in or teardown behavior.
  it.each(['random', 'observer'])('leaves the original route usable when %s setup throws', failure => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const publish = vi.fn()
    const observeTls = vi.fn(() => { throw new Error('observer unavailable') })
    const tracker = new ConnectionSecurityTracker({ startProxy: async () => ({ url: 'ws://127.0.0.1:12345' }), stopProxy: async () => {}, observeTls }, publish)
    const server = 'ws://127.0.0.1:12345'
    const random = vi.spyOn(globalThis.crypto, 'getRandomValues')
    if (failure === 'random') random.mockImplementationOnce(() => { throw new Error('random unavailable') })
    let route: string | undefined
    expect(() => { route = tracker.start('proxy', server) }).not.toThrow()
    expect(route).toBe(server)
    if (failure === 'random') expect(observeTls).not.toHaveBeenCalled()
    else expect(observeTls).toHaveBeenCalledOnce()
    expect(publish).toHaveBeenLastCalledWith(null)
    random.mockRestore()
    warning.mockRestore()
  })

  it('clears evidence and ignores retired callbacks even when disposal throws', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = harness()
    h.tracker.start('proxy', 'ws://127.0.0.1:12345')
    h.send(0, 40, 'connected')
    h.observers[0].stop.mockImplementation(() => { throw new Error('cleanup unavailable') })
    expect(() => h.tracker.clear()).not.toThrow()
    h.send(0, 40, 'connected')
    expect(h.publish).toHaveBeenLastCalledWith(null)
    h.tracker.clear()
    expect(h.observers[0].stop).toHaveBeenCalledOnce()
    warning.mockRestore()
  })

  it('does not let a custom reporting setter interrupt connection setup or teardown', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const tracker = new ConnectionSecurityTracker(undefined, () => { throw new Error('store unavailable') })
    let route: string | undefined
    expect(() => { route = tracker.start('websocket', 'wss://chat.example.test/xmpp-websocket') }).not.toThrow()
    expect(route).toBe('wss://chat.example.test/xmpp-websocket')
    expect(() => tracker.clear()).not.toThrow()
    warning.mockRestore()
  })

  it('never assigns algorithm evidence to direct WebSocket or a legacy proxy adapter', () => {
    const h = harness()
    const server = 'wss://chat.example.test/xmpp-websocket'
    expect(h.tracker.start('websocket', server)).toBe(server)
    expect(h.publish).toHaveBeenLastCalledWith({ status: 'unknown', route: 'websocket', identity: 'browser', version: null, group: null, suite: null, obsolete: [] })
    h.tracker.start('websocket', 'ws://127.0.0.1:5280/xmpp-websocket')
    expect(h.publish).toHaveBeenLastCalledWith({ status: 'plaintext', route: 'websocket', identity: 'unknown', version: null, group: null, suite: null, obsolete: [] })
    expect(h.observers).toEqual([])
    const legacy = new ConnectionSecurityTracker(undefined, h.publish)
    expect(legacy.start('proxy', 'ws://127.0.0.1:12345')).toBe('ws://127.0.0.1:12345')
    expect(h.publish).toHaveBeenLastCalledWith(null)
    legacy.clear()
    h.tracker.clear()
  })
})
