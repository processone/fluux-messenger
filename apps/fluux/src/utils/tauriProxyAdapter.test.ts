import { afterEach, describe, expect, it, vi } from 'vitest'
import { tauriProxyAdapter } from './tauriProxyAdapter'

const { invoke, shell } = vi.hoisted(() => ({ invoke: vi.fn(), shell: { current: 'desktop' } }))
vi.mock('@/platform', () => ({ platform: () => ({ shell: shell.current }) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

describe('native proxy IPC contract (mocked native boundary)', () => {
  afterEach(() => vi.resetAllMocks())

  it('preserves the endpoint and XMPP identity through the native boundary', async () => {
    invoke.mockResolvedValue({ url: 'ws://127.0.0.1:12345' })
    const server = 'tls://chat.example.test:5223?domain=example.test'
    await expect(tauriProxyAdapter.startProxy(server)).resolves.toEqual({ url: 'ws://127.0.0.1:12345' })
    expect(invoke).toHaveBeenCalledWith('start_xmpp_proxy', { server })
  })

  it('propagates failure and permits a subsequent successful start', async () => {
    const error = new Error('native startup failed')
    invoke.mockRejectedValueOnce(error).mockResolvedValueOnce({ url: 'ws://127.0.0.1:23456' })
    await expect(tauriProxyAdapter.startProxy('example.test')).rejects.toBe(error)
    await expect(tauriProxyAdapter.startProxy('example.test')).resolves.toEqual({ url: 'ws://127.0.0.1:23456' })
  })

  it('awaits stop completion and surfaces stop failure', async () => {
    let finish!: () => void
    invoke.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    let stopped = false
    const pending = tauriProxyAdapter.stopProxy().then(() => { stopped = true })
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('stop_xmpp_proxy'))
    expect(stopped).toBe(false)
    finish()
    await pending
    expect(stopped).toBe(true)
    invoke.mockRejectedValueOnce(new Error('stop failed'))
    await expect(tauriProxyAdapter.stopProxy()).rejects.toThrow('stop failed')
  })

  // Source: FLM-1215: the account reaches the native start, and stays separate from the minimum.
  it('passes the account with the start and keeps the minimum separate', async () => {
    invoke.mockResolvedValue({ url: 'ws://127.0.0.1:1' })
    await tauriProxyAdapter.startProxy('example.test', { minimumLevel: 2 }, { account: 'me@example.test' })
    expect(invoke).toHaveBeenCalledWith('start_xmpp_proxy', { server: 'example.test', minimumLevel: 2, account: 'me@example.test' })
  })

  it('reads the native TLS requirement for the phone account', async () => {
    shell.current = 'desktop'
    invoke.mockResolvedValueOnce({ domain: 'example.test' }).mockResolvedValueOnce(null)
    expect(await tauriProxyAdapter.hasTrustedCertificate!('me@example.test')).toBe(true)
    expect(invoke).toHaveBeenCalledWith('get_trusted_certificate', { account: 'me@example.test' })
    expect(await tauriProxyAdapter.hasTrustedCertificate!('me@example.test')).toBe(false)
    invoke.mockClear()
    shell.current = 'mobile'
    invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await tauriProxyAdapter.hasTrustedCertificate!('me@example.test')).toBe(true)
    expect(invoke).toHaveBeenCalledWith('requires_native_certificate_tls', { account: 'me@example.test' })
    expect(await tauriProxyAdapter.hasTrustedCertificate!('other@example.test')).toBe(false)
    shell.current = 'desktop'
  })

  // FLM-1215 phone retry: the native start must get the same specific approval as this sign-in.
  it('passes a phone retry approval only to its own native start', async () => {
    invoke.mockResolvedValue({ url: 'ws://127.0.0.1:12345' })
    const route = 'tls://127.0.0.1:5223?domain=example.test'
    const account = 'me@example.test'
    await tauriProxyAdapter.startProxy(route, { minimumLevel: 2 }, { account, certificateApproval: 'review-id' })
    await tauriProxyAdapter.startProxy(route, { minimumLevel: 2 }, { account })
    expect(invoke).toHaveBeenNthCalledWith(1, 'start_xmpp_proxy', { server: route, minimumLevel: 2, account, certificateApproval: 'review-id' })
    expect(invoke).toHaveBeenNthCalledWith(2, 'start_xmpp_proxy', { server: route, minimumLevel: 2, account })
  })

  it('stops sign-in when the saved record cannot be read', async () => {
    invoke.mockRejectedValueOnce(new Error('unreadable'))
    await expect(tauriProxyAdapter.hasTrustedCertificate!('me@example.test')).rejects.toThrow('unreadable')
  })
})
