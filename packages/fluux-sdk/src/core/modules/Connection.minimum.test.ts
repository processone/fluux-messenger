import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConnectionCancelledError } from '../errors'
import { XMPPClient, bindStoresForTesting } from '../XMPPClient'
import { createMockXmppClient, createMockStores } from '../test-utils'
import type { ProxyAdapter } from '../types'

const boundary = vi.hoisted(() => ({ factory: vi.fn<(options: { service: string }) => unknown>(), discovery: vi.fn() }))
const listenerEpoch = '550e8400-e29b-41d4-a716-446655440000'
vi.mock('@xmpp/client', async importOriginal => ({
  ...await importOriginal<typeof import('@xmpp/client')>(), client: boundary.factory,
}))
vi.mock('../../utils/websocketDiscovery', () => ({ discoverWebSocket: boundary.discovery }))

// The accepted desktop minimum contract owns routing and attempt isolation here;
// negotiated algorithm classification belongs exclusively to the Rust policy tests.
/** The app's own bundle builds its refusals; the SDK must recognize them by the flag, not its class. */
class SettledElsewhere extends Error {
  readonly settled = true
  readonly kind = 'connection-policy'
  constructor(message: string) { super(message); this.name = 'e' }
}

describe('approved minimum connection routing contract', () => {
  let client: XMPPClient
  let socket: ReturnType<typeof createMockXmppClient> & { connect: ReturnType<typeof vi.fn<(service: string) => Promise<void>>> }
  let adapter: ProxyAdapter
  let stores: ReturnType<typeof createMockStores>
  let floor: number
  let refusal: Error | undefined
  const options = { jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'xmpp.fixture.test', fallbackWebSocketUrl: 'wss://xmpp.fixture.test/ws' }

  beforeEach(() => {
    vi.useFakeTimers()
    floor = 3
    refusal = undefined
    socket = Object.assign(createMockXmppClient(), { connect: vi.fn<(service: string) => Promise<void>>().mockResolvedValue(undefined) })
    boundary.factory.mockReset().mockImplementation(() => socket)
    boundary.discovery.mockReset().mockResolvedValue('wss://xmpp.fixture.test/ws')
    adapter = {
      supportsMinimumConnectionLevel: true,
      startProxy: vi.fn().mockResolvedValue({ url: `ws://127.0.0.1:12345/?fluux-listener=${listenerEpoch}` }),
      stopProxy: vi.fn().mockResolvedValue(undefined),
    }
  })

  function setup(proxyAdapter: ProxyAdapter | undefined = adapter) {
    client = new XMPPClient({ debug: false, proxyAdapter, getMinimumConnectionLevel: () => { if (refusal) throw refusal; return floor } })
    stores = createMockStores()
    bindStoresForTesting(client, stores)
  }

  afterEach(() => { client?.cancelReconnect(); vi.useRealTimers() })

  // Source: FLM-1215: a trusted certificate is honored by native TLS only, so such an account
  // never discovers or uses a WebSocket, even with no minimum and a WebSocket address.
  it('signs a trusted-certificate account in over native TLS without WebSocket discovery', async () => {
    floor = 0
    adapter.hasTrustedCertificate = vi.fn().mockResolvedValue(true)
    setup()
    const pending = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await pending
    expect(boundary.discovery).not.toHaveBeenCalled()
    expect(adapter.startProxy).toHaveBeenCalledWith('xmpp.fixture.test', undefined, { account: options.jid })
    expect(socket.connect.mock.calls.every(([service]) => !/^wss?:\/\/(?!127\.0\.0\.1)/.test(service))).toBe(true)
  })

  it('refuses a WebSocket address for a trusted-certificate account', async () => {
    floor = 0
    adapter.hasTrustedCertificate = vi.fn().mockResolvedValue(true)
    setup()
    await expect(client.connect({ ...options, server: 'wss://xmpp.fixture.test/ws' })).rejects.toThrow('native TCP endpoint')
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  // FLM-1215 phone retry: an expired approval is a refusal, not permission to discover WSS.
  it('carries a specific phone approval and refuses transport fallback when it is lost', async () => {
    floor = 0
    adapter.hasTrustedCertificate = vi.fn().mockResolvedValue(false)
    vi.mocked(adapter.startProxy).mockRejectedValueOnce(new Error('Certificate approval expired'))
    setup()
    await expect(client.connect({ ...options, certificateApproval: 'review-id' }))
      .rejects.toMatchObject({ kind: 'connection-policy' })
    expect(adapter.startProxy).toHaveBeenCalledExactlyOnceWith('xmpp.fixture.test', undefined, {
      account: options.jid, certificateApproval: 'review-id',
    })
    expect(boundary.discovery).not.toHaveBeenCalled()
    expect(socket.connect).not.toHaveBeenCalled()
  })

  // The approved plan keeps a level unavailable where the native provider cannot offer it:
  // the saved floor then fails before any client or proxy exists, never weakening.
  it('refuses a saved floor the native provider cannot offer', async () => {
    adapter.supportsMinimumLevel = level => level < 3
    setup()
    await expect(client.connect(options)).rejects.toThrow('supported native')
    expect(boundary.factory).not.toHaveBeenCalled()
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  // The approved plan keeps the saved floor and the attempt: a capability reply that arrives late
  // decides the attempt, so it is neither refused as unsupported nor started unchecked meanwhile.
  it('waits for a late native capability reply before judging the saved floor', async () => {
    let answer!: () => void
    let supported = false
    adapter.supportsMinimumConnectionLevel = false
    Object.defineProperty(adapter, 'supportsMinimumConnectionLevel', { get: () => supported })
    adapter.minimumLevelsKnown = () => new Promise<void>(resolve => { answer = () => { supported = true; resolve() } })
    setup()
    const pending = client.connect(options)
    const settled = vi.fn()
    void pending.then(settled, settled)
    await vi.advanceTimersByTimeAsync(5000)
    expect(settled).not.toHaveBeenCalled()
    expect(adapter.startProxy).not.toHaveBeenCalled()
    answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.startProxy).toHaveBeenCalled()
    client.cancelReconnect()
  })
  // A floor changed while the native answer is pending leaves the waiting attempt stale: it must
  // not start under the floor it began with.
  it('does not continue a waiting attempt after the saved floor changed', async () => {
    let answer!: () => void
    adapter.minimumLevelsKnown = () => new Promise<void>(resolve => { answer = resolve })
    setup()
    const pending = client.connect(options)
    const rejected = expect(pending).rejects.toThrow('changed')
    await vi.advanceTimersByTimeAsync(5000)
    floor = 2
    answer()
    await rejected
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })
  it('still refuses the saved floor when the late reply says it is unsupported', async () => {
    let answer!: () => void
    adapter.supportsMinimumConnectionLevel = false
    adapter.minimumLevelsKnown = () => new Promise<void>(resolve => { answer = resolve })
    setup()
    const pending = client.connect(options)
    const rejected = expect(pending).rejects.toThrow('supported native')
    await vi.advanceTimersByTimeAsync(5000)
    answer()
    await rejected
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  // A numbered attempt that was cancelled while waiting for the capability reply no longer owns the
  // shared proxy policy: its late answer must not write the floor a replacement sign-in relies on.
  it('does not let a cancelled attempt write the proxy policy after its late reply', async () => {
    let answer!: () => void
    adapter.minimumLevelsKnown = () => new Promise<void>(resolve => { answer = resolve })
    setup()
    const pending = client.connect(options)
    void pending.catch(() => {})
    await vi.advanceTimersByTimeAsync(10)
    await client.disconnect()
    answer()
    await vi.advanceTimersByTimeAsync(0)
    const proxyManager = (client as unknown as { connection: { proxyManager: { getMinimumLevel(): number } } }).connection.proxyManager
    expect(proxyManager.getMinimumLevel()).toBe(0)
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  // The approved plan ignores retired attempts. "Cancel reconnection" is its own action, not a
  // disconnect, and a capability reply after it must leave the shared proxy policy untouched.
  it('does not let a reconnect cancelled while waiting write the proxy policy', async () => {
    floor = 0
    setup()
    const first = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await first
    const write = vi.spyOn((client as unknown as { connection: { proxyManager: { setMinimumLevel(level: number): void } } }).connection.proxyManager, 'setMinimumLevel')
    let answer!: () => void
    const waiting = vi.fn(() => new Promise<void>(resolve => { answer = resolve }))
    adapter.minimumLevelsKnown = waiting
    floor = 3
    socket._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(waiting).toHaveBeenCalled()
    client.cancelReconnect()
    answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(write).not.toHaveBeenCalled()
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  // Source: FLM-1215: a changed trusted certificate stops automatic reconnection; other refusals keep retrying.
  it.each([
    ['certificate-changed', false],
    ['certificate-expired', true],
  ])('after a reconnect refused as %s, retrying again is %s', async (reason, retries) => {
    floor = 0
    setup()
    const first = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await first
    vi.mocked(socket.start).mockRejectedValue(new Error(`tls-error: ${reason}`))
    const before = boundary.factory.mock.calls.length
    socket._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const attempts = boundary.factory.mock.calls.length - before
    expect(attempts > 3).toBe(retries)
  })

  it.each([-1, 4, NaN])('refuses invalid persisted floor %s before creating any client', async value => {
    floor = value
    setup()
    await expect(client.connect(options)).rejects.toThrow('Minimum connection level')
    expect(boundary.factory).not.toHaveBeenCalled()
    expect(adapter.startProxy).not.toHaveBeenCalled()
    expect(boundary.discovery).not.toHaveBeenCalled()
  })

  // The approved plan keeps recovery usable: a floor saved while a first sign-in is still preparing
  // returns it to sign-in, releases its capability wait, and the next attempt proceeds.
  it('returns a first sign-in to disconnected when its floor is changed, and lets the next one run', async () => {
    let released: AbortSignal | undefined
    adapter.minimumLevelsKnown = (_jid, retired) => new Promise<void>(resolve => {
      released = retired
      retired.addEventListener('abort', () => resolve())
    })
    setup()
    const pending = client.connect(options)
    const rejected = expect(pending).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    floor = 0
    client.connection.reconnectForPolicyChange()
    await rejected
    expect(released?.aborted).toBe(true)
    expect(stores.connection.setStatus).toHaveBeenLastCalledWith('disconnected')
    expect(boundary.factory).not.toHaveBeenCalled()
    void client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    expect(boundary.factory).toHaveBeenCalledTimes(1)
  })

  // The same recovery while sign-in is still reading stored session state, before any capability
  // wait exists: the retired attempt must not carry on once the read returns.
  it('does not carry on a first sign-in retired while its session state was loading', async () => {
    let loaded!: () => void
    const storageAdapter = {
      getSessionState: () => new Promise<null>(resolve => { loaded = () => resolve(null) }),
      setSessionState: vi.fn(async () => {}),
      clearSessionState: vi.fn(async () => {}),
    }
    client = new XMPPClient({ debug: false, proxyAdapter: adapter, getMinimumConnectionLevel: () => floor, storageAdapter: storageAdapter as never })
    stores = createMockStores()
    bindStoresForTesting(client, stores)
    const pending = client.connect(options)
    const rejected = expect(pending).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    floor = 0
    client.connection.reconnectForPolicyChange()
    expect(stores.connection.setStatus).toHaveBeenLastCalledWith('disconnected')
    loaded()
    await rejected
    expect(boundary.factory).not.toHaveBeenCalled()
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  // The same recovery before the connection machine starts: the retired request ends as cancelled,
  // never as the success of the sign-in that replaced it.
  it('cancels a sign-in retired during its snapshot read while its replacement carries on', async () => {
    let loaded: (() => void) | undefined
    const storageAdapter = {
      getRoster: () => loaded ? Promise.resolve(null) : new Promise<null>(resolve => { loaded = () => resolve(null) }),
      getSessionState: async () => null,
      setSessionState: vi.fn(async () => {}),
      clearSessionState: vi.fn(async () => {}),
    }
    client = new XMPPClient({ debug: false, proxyAdapter: adapter, getMinimumConnectionLevel: () => floor, storageAdapter: storageAdapter as never })
    stores = createMockStores()
    bindStoresForTesting(client, stores)
    const rejected = expect(client.connect(options)).rejects.toThrow(ConnectionCancelledError)
    await vi.advanceTimersByTimeAsync(0)
    client.connection.reconnectForPolicyChange()
    void client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    expect(boundary.factory).toHaveBeenCalledTimes(1)
    loaded!()
    await rejected
    expect(boundary.factory).toHaveBeenCalledTimes(1)
  })

  it('keeps startup policy refusal recoverable when automatic retry was requested', async () => {
    floor = 4
    setup()
    await expect(client.connect({ ...options, autoRetryOnTransientFailure: true })).rejects.toThrow('Minimum connection level')
    expect(boundary.factory).not.toHaveBeenCalled()
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  it('preserves the native minimum refusal when disconnect settles the handshake first', async () => {
    setup()
    const pending = client.connect(options)
    const rejected = expect(pending).rejects.toThrow('Minimum connection level')
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('disconnect', {
      clean: true,
      reason: { code: 1000, reason: 'Bridge closed: tls-error minimum-level', wasClean: true },
    })
    await rejected
  })

  it.each([
    ['minimum-level', 'connection-policy'],
    ['certificate-expired', 'tls-certificate'],
    ['timeout', 'timeout'],
    ['refused', 'connection-refused'],
  ])('carries the native %s category through the rejected error, event and store', async (transportClass, kind) => {
    setup()
    const onStatus = vi.fn()
    client.subscribe('connection:status', onStatus)
    const pending = client.connect(options)
    const rejected = expect(pending).rejects.toMatchObject({ kind })
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('disconnect', {
      clean: true, reason: { code: 1000, reason: `Bridge closed: tls-error ${transportClass}`, wasClean: true },
    })
    await rejected
    expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', errorKind: kind }))
    expect(stores.connection.setError).toHaveBeenCalledWith(expect.any(String), kind)
  })

  it('refuses disabled or unsupported native enforcement before client creation', async () => {
    setup({ startProxy: adapter.startProxy, stopProxy: adapter.stopProxy })
    await expect(client.connect(options)).rejects.toThrow('supported native TCP')
    expect(boundary.factory).not.toHaveBeenCalled()
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  it('refuses an explicit WebSocket even with a capable native adapter', async () => {
    setup()
    await expect(client.connect({ ...options, server: 'wss://xmpp.fixture.test/ws' })).rejects.toThrow('not WebSocket')
    expect(boundary.factory).not.toHaveBeenCalled()
    expect(adapter.startProxy).not.toHaveBeenCalled()
  })

  it('never discovers or creates a fallback client when strict proxy startup fails', async () => {
    vi.mocked(adapter.startProxy).mockRejectedValue(new Error('native connector unavailable'))
    setup()
    await expect(client.connect(options)).rejects.toThrow('Minimum connection level')
    expect(boundary.factory).not.toHaveBeenCalled()
    expect(boundary.discovery).not.toHaveBeenCalled()
  })

  it('does not silently replace an explicit WebSocket target when a live floor is raised', async () => {
    floor = 0
    setup()
    const pending = client.connect({ ...options, server: 'wss://xmpp.fixture.test/ws' })
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await pending
    floor = 3
    client.connection.reconnectForPolicyChange()
    await vi.advanceTimersByTimeAsync(1000)
    expect(adapter.startProxy).not.toHaveBeenCalled()
    expect(boundary.factory).toHaveBeenCalledOnce()
    expect(stores.console.addEvent).toHaveBeenCalledWith(expect.stringContaining('not WebSocket'), 'error')
  })

  it('does not inherit another account’s cached strict policy on No minimum WebSocket reconnect', async () => {
    setup()
    const first = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await first
    await client.disconnect()
    floor = 0
    socket = Object.assign(createMockXmppClient(), { connect: vi.fn<(service: string) => Promise<void>>().mockResolvedValue(undefined) })
    const second = client.connect({ ...options, jid: 'second@xmpp.fixture.test', server: 'wss://xmpp.fixture.test/ws' })
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await second
    socket._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(1000)
    expect(adapter.startProxy).toHaveBeenCalledOnce()
    expect(boundary.factory).toHaveBeenCalledTimes(3)
    expect(boundary.factory).toHaveBeenLastCalledWith(expect.objectContaining({ service: 'wss://xmpp.fixture.test/ws' }))
  })

  it('rejects a stale listener result when the saved floor increases during setup', async () => {
    floor = 1
    let complete: ((result: { url: string }) => void) | undefined
    vi.mocked(adapter.startProxy).mockReturnValue(new Promise(resolve => { complete = resolve }))
    setup()
    const pending = client.connect(options)
    const refused = expect(pending).rejects.toThrow('changed during setup')
    await vi.advanceTimersByTimeAsync(0)
    floor = 3
    if (!complete) throw new Error('Native startup did not reach its completion boundary')
    complete({ url: 'ws://127.0.0.1:12345' })
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await refused
    expect(boundary.factory).not.toHaveBeenCalled()
    expect(boundary.discovery).not.toHaveBeenCalled()
  })

  it('does not open another strict client until uncertain retirement succeeds', async () => {
    setup()
    const pending = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await pending
    vi.mocked(adapter.stopProxy).mockRejectedValue(new Error('native retirement unavailable'))
    client.connection.reconnectForPolicyChange()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(vi.mocked(adapter.stopProxy).mock.calls.length).toBeGreaterThan(1)
    expect(adapter.startProxy).toHaveBeenCalledOnce()
    expect(boundary.factory).toHaveBeenCalledOnce()
    expect(boundary.discovery).not.toHaveBeenCalled()
  })

  // FLM-1001 separates policy from network failure: an outcome only the person can change ends the
  // automatic retries and returns to sign-in; anything that can pass on its own keeps them.
  it.each([
    ['a choice that was not saved', () => { refusal = new SettledElsewhere('Minimum connection level was not saved; choose it again before connecting') }, 'error'],
    ['a level this build cannot offer', () => { adapter.supportsMinimumLevel = () => false }, 'error'],
    ['a save still running', () => { refusal = new Error('Minimum connection level is being saved; connect again once it is') }, 'reconnecting'],
    ['a server that cannot meet it for now', () => { vi.mocked(adapter.startProxy).mockRejectedValue(new Error('tls-error minimum-level')) }, 'reconnecting'],
  ] as const)('settles a reconnect as %s requires', async (_case, arrange, outcome) => {
    setup()
    const pending = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await pending
    arrange()
    socket._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(vi.mocked(stores.connection.setStatus).mock.lastCall).toEqual([outcome])
    expect(stores.console.addEvent).toHaveBeenCalledWith(expect.stringContaining('Reconnect attempt failed: '), 'error')
    const attempts = vi.mocked(stores.console.addEvent).mock.calls.filter(([message]) => message.startsWith('Reconnect attempt failed')).length
    if (outcome === 'error') {
      expect(attempts).toBe(1)
      expect(stores.connection.setError).toHaveBeenLastCalledWith(expect.stringContaining('Minimum connection level'), 'connection-policy')
    } else {
      expect(attempts).toBeGreaterThan(1)
    }
  })

  const refused = () => new SettledElsewhere('Minimum connection level was not saved; choose it again before connecting')

  // FLM-1001's explicit recovery must stay reachable when a wake overtakes a held reconnect: the
  // refusal ends at sign-in or the choice made since signs in, never an endless reconnecting view.
  it.each([
    ['still stands', 'error'],
    ['has been saved since', 'online'],
  ] as const)('settles a reconnect whose refusal arrived after a wake and %s', async (_case, outcome) => {
    setup()
    const pending = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await pending
    let complete!: (result: { url: string }) => void
    vi.mocked(adapter.startProxy).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    socket._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(adapter.startProxy).toHaveBeenCalledTimes(2)
    void client.notifySystemState('awake', 1_000)
    await vi.advanceTimersByTimeAsync(0)
    refusal = refused()
    complete({ url: 'ws://127.0.0.1:12345' })
    await vi.advanceTimersByTimeAsync(0)
    if (outcome === 'online') refusal = undefined
    await vi.advanceTimersByTimeAsync(10_000)
    if (outcome === 'online') {
      socket._emit('online')
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(vi.mocked(stores.connection.setStatus).mock.lastCall).toEqual([outcome])
  })

  it('leaves the outcome to the newer attempt when an overtaken one is refused', async () => {
    setup()
    const pending = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await pending
    let answer!: () => void
    adapter.minimumLevelsKnown = vi.fn()
      .mockReturnValueOnce(new Promise<void>(resolve => { answer = resolve }))
      .mockResolvedValue(undefined)
    socket._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(5_000)
    let complete!: (result: { url: string }) => void
    vi.mocked(adapter.startProxy).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    void client.notifySystemState('awake', 1_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(adapter.startProxy).toHaveBeenCalledTimes(2)
    refusal = refused()
    answer()
    await vi.advanceTimersByTimeAsync(0)
    refusal = undefined
    complete({ url: 'ws://127.0.0.1:12345' })
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(stores.connection.setStatus).mock.lastCall).toEqual(['online'])
  })

  const newSocket = () => Object.assign(createMockXmppClient(), { connect: vi.fn<(service: string) => Promise<void>>().mockResolvedValue(undefined) })

  // The project's review checklist gives each reconnect one owner: a setup that succeeds after a
  // wake retired it writes no endpoint and starts no client, with the saved floor unchanged.
  it.each(['before', 'after'] as const)('discards a setup that succeeds %s the wake starts its replacement', async (when) => {
    setup()
    const pending = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    socket._emit('online')
    await pending
    let complete!: (result: { url: string }) => void
    vi.mocked(adapter.startProxy).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const started = () => vi.mocked(stores.console.addEvent).mock.calls.filter(([message]) => message.startsWith('Reconnect attempt starting')).length
    socket._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(adapter.startProxy).toHaveBeenCalledTimes(2)
    socket = newSocket()
    void client.notifySystemState('awake', 1_000)
    // Short of the bound on the held native call, which would reject it instead.
    await vi.advanceTimersByTimeAsync(when === 'after' ? 3_000 : 0)
    expect(started()).toBe(when === 'after' ? 2 : 1)
    complete({ url: `ws://127.0.0.1:1/?fluux-listener=${listenerEpoch}` })
    await vi.advanceTimersByTimeAsync(0)
    if (when === 'before') expect(boundary.factory).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    socket._emit('online')
    await vi.advanceTimersByTimeAsync(0)
    expect(boundary.factory).toHaveBeenCalledTimes(2)
    expect(boundary.factory.mock.lastCall?.[0].service).toContain('127.0.0.1:12345')
    expect(vi.mocked(stores.connection.setStatus).mock.lastCall).toEqual(['online'])
  })

  // Same rule for No minimum's proxy fallback: the retired handshake's timeout must not close
  // the replacement's socket or move it onto another transport.
  it('leaves the replacement socket alone when a retired handshake times out', async () => {
    floor = 0
    const sockets: Array<typeof socket> = []
    boundary.factory.mockImplementation(() => { sockets.push(newSocket()); return sockets[sockets.length - 1] })
    setup()
    const pending = client.connect({ ...options, server: 'wss://xmpp.fixture.test/ws' })
    await vi.advanceTimersByTimeAsync(0)
    sockets[0]._emit('online')
    await pending
    sockets[0]._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sockets).toHaveLength(2)
    void client.notifySystemState('awake', 1_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(3)
    // Past the retired handshake's timeout, while the replacement is still inside its own.
    await vi.advanceTimersByTimeAsync(18_000)
    sockets[2]._emit('online')
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.startProxy).not.toHaveBeenCalled()
    expect(sockets).toHaveLength(3)
    expect(vi.mocked(stores.connection.setStatus).mock.lastCall).toEqual(['online'])
  })

  // The same owner rule for a setup that fails: a numbered retry queued behind a held No minimum
  // fallback is refused only after a wake, and the retry that wake scheduled must settle it.
  it('leaves a refusal that follows a wake to the retry, which ends at sign-in', async () => {
    floor = 0
    const sockets: Array<typeof socket> = []
    boundary.factory.mockImplementation(() => { sockets.push(newSocket()); return sockets[sockets.length - 1] })
    setup()
    const pending = client.connect({ ...options, server: 'wss://xmpp.fixture.test/ws' })
    await vi.advanceTimersByTimeAsync(0)
    sockets[0]._emit('online')
    await pending
    let complete!: (result: { url: string }) => void
    vi.mocked(adapter.startProxy).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const started = () => vi.mocked(stores.console.addEvent).mock.calls.filter(([message]) => message.startsWith('Reconnect attempt starting')).length
    sockets[0]._emit('disconnect', { clean: false })
    await vi.advanceTimersByTimeAsync(1_500)
    sockets[1]._emit('disconnect', { clean: false, reason: 'socket closed' })
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.startProxy).toHaveBeenCalledOnce()
    floor = 2
    void client.notifySystemState('awake', 1_000)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(started()).toBe(2)
    void client.notifySystemState('awake', 1_000)
    await vi.advanceTimersByTimeAsync(0)
    complete({ url: 'ws://127.0.0.1:12345' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(started()).toBe(3)
    expect(vi.mocked(stores.connection.setStatus).mock.lastCall).toEqual(['error'])
    expect(stores.connection.setError).toHaveBeenLastCalledWith(expect.stringContaining('requires a native TCP endpoint'), 'connection-policy')
  })

  it('selects native routing, re-reads the saved floor on reconnect and blocks library redirects', async () => {
    setup()
    const pending = client.connect(options)
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.startProxy).toHaveBeenCalledExactlyOnceWith(options.server, { minimumLevel: 3 })
    expect(boundary.discovery).not.toHaveBeenCalled()
    expect(socket.start).toHaveBeenCalledOnce()
    const endpoint = new URL(boundary.factory.mock.calls[0][0].service)
    expect(endpoint.searchParams.get('fluux-minimum')).toBe('3')
    expect(endpoint.searchParams.get('fluux-listener')).toBe(listenerEpoch)
    await expect(socket.connect('wss://xmpp.fixture.test/ws')).rejects.toThrow('server-directed')
    socket._emit('online')
    await pending
    socket._emit('disconnect', { clean: false })
    floor = 2
    socket = Object.assign(createMockXmppClient(), { connect: vi.fn<(service: string) => Promise<void>>().mockResolvedValue(undefined) })
    await vi.advanceTimersByTimeAsync(1000)
    expect(adapter.startProxy).toHaveBeenLastCalledWith(options.server, { minimumLevel: 2 })
    expect(adapter.stopProxy).toHaveBeenCalledOnce()
    expect(socket.start).toHaveBeenCalledOnce()
    expect(boundary.discovery).not.toHaveBeenCalled()
    socket._emit('online')
    await vi.advanceTimersByTimeAsync(0)
  })
})
