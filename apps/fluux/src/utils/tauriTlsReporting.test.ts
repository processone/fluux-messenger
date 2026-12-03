import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProxyTlsSnapshot } from '@fluux/sdk'
import { tauriProxyAdapter } from './tauriProxyAdapter'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))

// The approved socket contract requires subscribe-before-snapshot ordering and retired-listener cleanup.
describe('Tauri live TLS observation', () => {
  const connected: ProxyTlsSnapshot = {
    attempt: 'active-attempt', connectionId: 40, phase: 'connected',
    report: {
      status: 'level2', route: 'starttls', identity: 'verified',
      version: { id: 0x0304, name: 'TLSv1_3' }, group: { id: 0x001d, name: 'X25519' },
      suite: { id: 0x1302, name: 'TLS13_AES_256_GCM_SHA384' }, obsolete: [],
    },
  }
  let notify: (event: { payload: ProxyTlsSnapshot }) => void
  const unlisten = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks()
    native.listen.mockImplementation(async (_name, callback) => { notify = callback; return unlisten })
    native.invoke.mockResolvedValue(connected)
  })

  it('reads the active socket that completed before the listener was installed', async () => {
    const received = vi.fn()
    const stop = tauriProxyAdapter.observeTls!('active-attempt', received)
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith(connected))
    expect(native.listen).toHaveBeenCalledWith('proxy-tls-status', expect.any(Function))
    expect(native.invoke).toHaveBeenCalledWith('get_xmpp_tls_status', { attempt: 'active-attempt' })
    stop()
    expect(unlisten).toHaveBeenCalledOnce()
    notify({ payload: connected })
    expect(received).toHaveBeenCalledOnce()
  })

  it('does not restore a socket from a stale snapshot after its closed event', async () => {
    let complete!: (snapshot: ProxyTlsSnapshot) => void
    native.invoke.mockImplementation(() => new Promise<ProxyTlsSnapshot>(resolve => { complete = resolve }))
    const received = vi.fn()
    const stop = tauriProxyAdapter.observeTls!('active-attempt', received)
    await vi.waitFor(() => expect(native.invoke).toHaveBeenCalled())
    notify({ payload: { ...connected, attempt: 'other-attempt' } })
    expect(received).not.toHaveBeenCalled()
    const closed: ProxyTlsSnapshot = { ...connected, phase: 'closed', report: null }
    notify({ payload: closed })
    complete(connected)
    await Promise.resolve()
    expect(received).toHaveBeenCalledExactlyOnceWith(closed)
    stop()
  })

  it('removes a listener whose registration finishes after retirement', async () => {
    let register!: (stop: () => void) => void
    native.listen.mockImplementation(() => new Promise<() => void>(resolve => { register = resolve }))
    const received = vi.fn()
    const stop = tauriProxyAdapter.observeTls!('active-attempt', received)
    await vi.waitFor(() => expect(native.listen).toHaveBeenCalled())
    stop()
    register(unlisten)
    await vi.waitFor(() => expect(unlisten).toHaveBeenCalledOnce())
    expect(native.invoke).not.toHaveBeenCalled()
    expect(received).not.toHaveBeenCalled()
  })
})
