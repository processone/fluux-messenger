import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  ProxyManager,
  type ProxyManagerDeps,
  PROXY_START_TIMEOUT_MS,
  PROXY_STOP_TIMEOUT_MS,
} from './proxyManager'
import type { ProxyAdapter, ProxyStartResult } from '../types'

function createMockProxyAdapter(): ProxyAdapter {
  return {
    startProxy: vi.fn(),
    stopProxy: vi.fn().mockResolvedValue(undefined),
  }
}

function createDeps(overrides?: Partial<ProxyManagerDeps>): ProxyManagerDeps {
  return {
    proxyAdapter: createMockProxyAdapter(),
    console: { addEvent: vi.fn() },
    ...overrides,
  }
}

const PROXY_RESULT: ProxyStartResult = {
  url: 'ws://127.0.0.1:12345',
}

describe('ProxyManager', () => {
  let deps: ProxyManagerDeps
  let proxyAdapter: ProxyAdapter

  beforeEach(() => {
    vi.clearAllMocks()
    deps = createDeps()
    proxyAdapter = deps.proxyAdapter!
  })

  describe('hasProxy', () => {
    it('should return true when proxy adapter is provided', () => {
      const pm = new ProxyManager(deps)
      expect(pm.hasProxy).toBe(true)
    })

    it('should return false when no proxy adapter', () => {
      const pm = new ProxyManager(createDeps({ proxyAdapter: undefined }))
      expect(pm.hasProxy).toBe(false)
    })
  })

  describe('ensureProxy', () => {
    // Refusals must remain useful for diagnosis without copying the refused WebSocket URL.
    it('logs only the origin when a numbered minimum refuses WebSocket', async () => {
      proxyAdapter.supportsMinimumConnectionLevel = true
      const pm = new ProxyManager(deps)
      pm.setMinimumLevel(1)

      await expect(pm.ensureProxy('wss://relay:fixture-password@edge.example:5443/tenant?access=fixture#route', 'example.com'))
        .rejects.toMatchObject({ kind: 'connection-policy' })
      expect(proxyAdapter.startProxy).not.toHaveBeenCalled()
      expect(deps.console.addEvent).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^Proxy op#\d+ failed: ensureProxy\(wss:\/\/edge\.example:5443\) after \d+ms \(Minimum connection level requires a native TCP endpoint, not WebSocket\)$/),
        'error'
      )
    })

    it('should start proxy and return server result', async () => {
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      const pm = new ProxyManager(deps)

      const result = await pm.ensureProxy('example.com', 'example.com')

      expect(proxyAdapter.startProxy).toHaveBeenCalledWith('example.com')
      expect(result).toEqual({
        server: 'ws://127.0.0.1:12345',
        connectionMethod: 'proxy',
      })
    })

    it('should cache proxy URL and reuse on subsequent calls', async () => {
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      const pm = new ProxyManager(deps)

      await pm.ensureProxy('example.com', 'example.com')
      vi.clearAllMocks()

      const result = await pm.ensureProxy('example.com', 'example.com')

      // Should not call startProxy again (cached)
      expect(proxyAdapter.startProxy).not.toHaveBeenCalled()
      expect(result).toEqual({
        server: 'ws://127.0.0.1:12345',
        connectionMethod: 'proxy',
      })
    })

    it('should start new proxy when server changes', async () => {
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      const pm = new ProxyManager(deps)

      await pm.ensureProxy('example.com', 'example.com')
      vi.clearAllMocks()

      const newResult: ProxyStartResult = { url: 'ws://127.0.0.1:12346' }
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(newResult)

      const result = await pm.ensureProxy('other.com', 'other.com')

      expect(proxyAdapter.startProxy).toHaveBeenCalledWith('other.com')
      expect(result.server).toBe('ws://127.0.0.1:12346')
    })

    it('should fall back to WebSocket when proxy fails', async () => {
      vi.mocked(proxyAdapter.startProxy).mockRejectedValue(new Error('proxy failed'))
      const pm = new ProxyManager(deps)

      const result = await pm.ensureProxy('example.com', 'example.com', true)

      expect(result).toEqual({
        server: 'wss://example.com/ws',
        connectionMethod: 'websocket',
      })
    })

    it('should use domain when server is empty', async () => {
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      const pm = new ProxyManager(deps)

      await pm.ensureProxy('', 'example.com')

      expect(proxyAdapter.startProxy).toHaveBeenCalledWith('example.com')
    })

    it('should throw when no proxy adapter', async () => {
      const pm = new ProxyManager(createDeps({ proxyAdapter: undefined }))
      await expect(pm.ensureProxy('example.com', 'example.com')).rejects.toThrow('No proxy adapter')
    })

    it('should serialize concurrent ensureProxy calls for same target', async () => {
      let resolveStart: ((value: ProxyStartResult) => void) | undefined
      const startPromise = new Promise<ProxyStartResult>((resolve) => {
        resolveStart = resolve
      })
      vi.mocked(proxyAdapter.startProxy).mockReturnValue(startPromise)

      const pm = new ProxyManager(deps)

      const first = pm.ensureProxy('example.com', 'example.com')
      const second = pm.ensureProxy('example.com', 'example.com')

      resolveStart!(PROXY_RESULT)

      await expect(first).resolves.toEqual({
        server: 'ws://127.0.0.1:12345',
        connectionMethod: 'proxy',
      })
      await expect(second).resolves.toEqual({
        server: 'ws://127.0.0.1:12345',
        connectionMethod: 'proxy',
      })
      expect(proxyAdapter.startProxy).toHaveBeenCalledTimes(1)
    })

    it('should fall back when startProxy hangs past timeout', async () => {
      vi.useFakeTimers()
      vi.mocked(proxyAdapter.startProxy).mockReturnValue(new Promise(() => {}))
      const pm = new ProxyManager(deps)

      const resultPromise = pm.ensureProxy('example.com', 'example.com', true)
      await vi.advanceTimersByTimeAsync(PROXY_START_TIMEOUT_MS + 1)

      await expect(resultPromise).resolves.toEqual({
        server: 'wss://example.com/ws',
        connectionMethod: 'websocket',
      })
      expect(pm.getLifecycleState()).toBe('stopped')

      vi.useRealTimers()
    })
  })

  // Source: FLM-1215: a trusted certificate is honored only by native TLS, so such an account never
  // reaches a WebSocket, and a failing native start is never recovered by one.
  describe('trusted certificate', () => {
    const withTrust = (trusted: boolean) => {
      proxyAdapter.hasTrustedCertificate = vi.fn().mockResolvedValue(trusted)
      return new ProxyManager(deps)
    }

    it('passes the account to the native start and marks the attempt native only', async () => {
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      const pm = withTrust(true)
      expect(await pm.refreshTrustedCertificate('me@example.com')).toBe(true)
      await pm.ensureProxy('example.com', 'example.com')
      expect(proxyAdapter.startProxy).toHaveBeenCalledWith('example.com', undefined, { account: 'me@example.com' })
      expect(pm.isNativeOnly()).toBe(true)
    })

    it('refuses a WebSocket target', async () => {
      const pm = withTrust(true)
      await pm.refreshTrustedCertificate('me@example.com')
      await expect(pm.ensureProxy('wss://example.com/ws', 'example.com')).rejects.toMatchObject({ kind: 'connection-policy' })
      expect(proxyAdapter.startProxy).not.toHaveBeenCalled()
    })

    it('does not fall back to a WebSocket when the native start fails', async () => {
      vi.mocked(proxyAdapter.startProxy).mockRejectedValue(new Error('boom'))
      const pm = withTrust(true)
      await pm.refreshTrustedCertificate('me@example.com')
      await expect(pm.ensureProxy('example.com', 'example.com')).rejects.toMatchObject({ kind: 'connection-policy' })
      expect(pm.getProxyUrl()).toBeNull()
    })

    it('starts with the account and keeps WebSocket recovery when no certificate is trusted', async () => {
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      const pm = withTrust(false)
      expect(await pm.refreshTrustedCertificate('me@example.com')).toBe(false)
      await pm.ensureProxy('example.com', 'example.com')
      expect(proxyAdapter.startProxy).toHaveBeenCalledWith('example.com', undefined, { account: 'me@example.com' })
      expect(pm.isNativeOnly()).toBe(false)
    })

    it('does not reuse a listener started for another account', async () => {
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      const pm = withTrust(false)
      await pm.refreshTrustedCertificate('a@example.com')
      await pm.ensureProxy('example.com', 'example.com')
      await pm.refreshTrustedCertificate('b@example.com')
      await pm.ensureProxy('example.com', 'example.com')
      expect(proxyAdapter.startProxy).toHaveBeenCalledTimes(2)
    })

    it('reads no record when the adapter has none to offer', async () => {
      const pm = new ProxyManager(deps)
      expect(await pm.refreshTrustedCertificate('me@example.com')).toBe(false)
    })
  })

  describe('stopProxy', () => {
    it('should stop proxy and clear cached URL', async () => {
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      const pm = new ProxyManager(deps)

      await pm.ensureProxy('example.com', 'example.com')
      expect(pm.getProxyUrl()).toBe('ws://127.0.0.1:12345')

      await pm.stopProxy()

      expect(proxyAdapter.stopProxy).toHaveBeenCalledTimes(1)
      expect(pm.getProxyUrl()).toBeNull()
    })

    it('should no-op when no proxy adapter exists', async () => {
      const pm = new ProxyManager(createDeps({ proxyAdapter: undefined }))
      await expect(pm.stopProxy()).resolves.toBeUndefined()
    })

    it('should timeout a hung stopProxy call and still clear local state', async () => {
      vi.useFakeTimers()
      vi.mocked(proxyAdapter.startProxy).mockResolvedValue(PROXY_RESULT)
      vi.mocked(proxyAdapter.stopProxy).mockReturnValue(new Promise(() => {}))
      const pm = new ProxyManager(deps)

      await pm.ensureProxy('example.com', 'example.com')
      const stopPromise = pm.stopProxy()
      const stopAssertion = expect(stopPromise).rejects.toThrow(
        `stopProxy timed out after ${PROXY_STOP_TIMEOUT_MS}ms`
      )
      await vi.advanceTimersByTimeAsync(PROXY_STOP_TIMEOUT_MS + 1)

      await stopAssertion
      expect(pm.getProxyUrl()).toBeNull()
      expect(pm.getLifecycleState()).toBe('stopped')

      vi.useRealTimers()
    })
  })
})
