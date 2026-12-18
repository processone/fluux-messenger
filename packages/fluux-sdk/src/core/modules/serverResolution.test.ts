import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  shouldSkipDiscovery,
  getWebSocketUrl,
  discoverWebSocketUrl,
  FAST_XEP0156_DISCOVERY_TIMEOUT_MS,
  resolveWebSocketUrl,
  defaultWebSocketUrl,
  reportDiscoveryFallback,
} from './serverResolution'

// Mock the discovery module
vi.mock('../../utils/websocketDiscovery', () => ({
  discoverWebSocket: vi.fn(),
}))

import { discoverWebSocket } from '../../utils/websocketDiscovery'

const mockDiscover = vi.mocked(discoverWebSocket)

describe('serverResolution', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // Support diagnostics identify the fallback host without altering the endpoint used by sign-in.
  it.each([
    ['configured', 'wss://relay:fixture-password@fallback.example:5443/tenant?access=fixture', 'configured WebSocket URL wss://fallback.example:5443'],
    ['guess', 'wss://fallback.example/ws', 'guessed WebSocket URL wss://fallback.example'],
    ['native-tcp', 'tls://fallback.example:5223', 'native TCP/SRV for tls://fallback.example:5223'],
  ] as const)('explains the %s fallback and each URL outcome', (kind, target, text) => {
    const logger = { addEvent: vi.fn() }
    const failure = reportDiscoveryFallback('example.com', {
      endpoints: {},
      attempts: [
        { url: 'https://example.com/.well-known/host-meta.json', outcome: 'http-error', status: 404 },
        { url: 'https://example.com/.well-known/host-meta', outcome: 'request-failed' },
      ],
    }, target, kind, logger)
    expect(logger.addEvent).toHaveBeenCalledExactlyOnceWith(
      `XEP-0156 discovery for example.com: https://example.com/.well-known/host-meta.json: HTTP 404; https://example.com/.well-known/host-meta: request failed (network error, possibly blocked by CORS). Falling back to ${text}. Host-meta must send Access-Control-Allow-Origin for web clients.`,
      'connection'
    )
    expect(failure).toEqual({ domain: 'example.com', target, transport: kind === 'native-tcp' ? kind : 'websocket' })
  })

  it.each([
    ['no-websocket', 'document read; no usable secure WebSocket endpoint'],
    ['invalid-document', 'unreadable or unparsable document'],
    ['timeout', 'request timed out'],
  ] as const)('logs %s without conflating absence with failure', (outcome, text) => {
    const logger = { addEvent: vi.fn() }
    const failure = reportDiscoveryFallback('example.com', {
      endpoints: {}, attempts: [{ url: 'https://example.com/.well-known/host-meta', outcome }],
    }, 'wss://example.com/ws', 'guess', logger)
    expect(logger.addEvent).toHaveBeenCalledWith(expect.stringContaining(text), 'connection')
    expect(failure === null).toBe(outcome === 'no-websocket')
  })

  it('logs the fallback even without a failure observer', async () => {
    mockDiscover.mockImplementationOnce(async (_domain, _timeout, report) => {
      report?.({ endpoints: {}, attempts: [{ url: 'https://example.com/.well-known/host-meta.json', outcome: 'timeout' }] })
      return null
    })
    const logger = { addEvent: vi.fn() }
    await resolveWebSocketUrl('example.com', 'example.com', logger)
    expect(logger.addEvent).toHaveBeenCalledWith(expect.stringContaining(
      'request timed out. Falling back to guessed WebSocket URL wss://example.com.'
    ), 'connection')
  })

  it('passes failure context for the selected fallback to the connection caller', async () => {
    mockDiscover.mockImplementationOnce(async (_domain, _timeout, report) => {
      report?.({ endpoints: {}, attempts: [{ url: 'https://example.com/.well-known/host-meta.json', outcome: 'timeout' }] })
      return null
    })
    const onFallback = vi.fn()
    expect(await resolveWebSocketUrl('example.com', 'example.com', undefined, 'wss://configured.example/ws', onFallback))
      .toBe('wss://configured.example/ws')
    expect(onFallback).toHaveBeenCalledWith({ domain: 'example.com', target: 'wss://configured.example/ws', transport: 'websocket' })
  })

  describe('shouldSkipDiscovery', () => {
    it('should return true when skipDiscovery is explicitly set', () => {
      expect(shouldSkipDiscovery('example.com', true)).toBe(true)
    })

    it('should return false when skipDiscovery is not set', () => {
      expect(shouldSkipDiscovery('example.com')).toBe(false)
      expect(shouldSkipDiscovery('example.com', false)).toBe(false)
    })

    it('should return true for ws:// URLs', () => {
      expect(shouldSkipDiscovery('ws://example.com/ws')).toBe(true)
    })

    it('should return true for wss:// URLs', () => {
      expect(shouldSkipDiscovery('wss://example.com/ws')).toBe(true)
    })

    it('should return false for plain domain names', () => {
      expect(shouldSkipDiscovery('example.com')).toBe(false)
    })
  })

  describe('getWebSocketUrl', () => {
    it('should return the server as-is for ws:// URLs', () => {
      expect(getWebSocketUrl('ws://localhost:5280/ws', 'example.com')).toBe('ws://localhost:5280/ws')
    })

    it('should return the server as-is for wss:// URLs', () => {
      expect(getWebSocketUrl('wss://chat.example.com/ws', 'example.com')).toBe('wss://chat.example.com/ws')
    })

    it('should construct wss URL from server domain', () => {
      expect(getWebSocketUrl('chat.example.com', 'example.com')).toBe('wss://chat.example.com/ws')
    })

    it('should fall back to JID domain when server is empty', () => {
      expect(getWebSocketUrl('', 'example.com')).toBe('wss://example.com/ws')
    })
  })

  describe('resolveWebSocketUrl', () => {
    it('should return discovered URL when discovery succeeds', async () => {
      mockDiscover.mockResolvedValue('wss://discovered.example.com/ws')

      const result = await resolveWebSocketUrl('example.com', 'example.com')
      expect(result).toBe('wss://discovered.example.com/ws')
      expect(mockDiscover).toHaveBeenCalledWith('example.com', 5000, expect.any(Function))
    })

    it('should fall back to default URL when discovery returns null', async () => {
      mockDiscover.mockResolvedValue(null)

      const result = await resolveWebSocketUrl('example.com', 'example.com')
      expect(result).toBe('wss://example.com/ws')
    })

    it('should fall back to default URL when discovery throws', async () => {
      mockDiscover.mockRejectedValue(new Error('Network error'))

      const result = await resolveWebSocketUrl('example.com', 'example.com')
      expect(result).toBe('wss://example.com/ws')
    })

    it('should use server param as discovery domain when available', async () => {
      mockDiscover.mockResolvedValue('wss://srv.example.com/ws')

      await resolveWebSocketUrl('srv.example.com', 'example.com')
      expect(mockDiscover).toHaveBeenCalledWith('srv.example.com', 5000, expect.any(Function))
    })

    it('should use JID domain when server is empty', async () => {
      mockDiscover.mockResolvedValue(null)

      const result = await resolveWebSocketUrl('', 'example.com')
      expect(result).toBe('wss://example.com/ws')
      expect(mockDiscover).toHaveBeenCalledWith('example.com', 5000, expect.any(Function))
    })

    it.each([
      ['wss://found.example.com:5443/tenant/xmpp?access=fixture', 'wss://found.example.com:5443'],
      ['https://found.example.com:5443/private tenant/xmpp?access=fixture', 'https://found.example.com:5443'],
    ])('logs only the origin of a discovered WebSocket without changing its address (%s)', async (endpoint, origin) => {
      mockDiscover.mockResolvedValue(endpoint)
      const logger = { addEvent: vi.fn() }

      await expect(resolveWebSocketUrl('example.com', 'example.com', logger)).resolves.toBe(endpoint)
      expect(logger.addEvent.mock.calls).toEqual([
        ['Attempting XEP-0156 WebSocket discovery for example.com...', 'connection'],
        [`XEP-0156 discovery successful: ${origin}`, 'connection'],
      ])
    })

    it('should log discovery failure via logger', async () => {
      mockDiscover.mockRejectedValue(new Error('DNS failed'))
      const logger = { addEvent: vi.fn() }

      await resolveWebSocketUrl('example.com', 'example.com', logger)

      expect(logger.addEvent).toHaveBeenCalledWith(
        expect.stringContaining('discovery failed: DNS failed'),
        'connection'
      )
    })
  })

  describe('discoverWebSocketUrl', () => {
    it('should return discovered URL without default fallback', async () => {
      mockDiscover.mockResolvedValue('wss://discovered.example.com/ws')

      const result = await discoverWebSocketUrl('example.com', 'example.com')
      expect(result).toBe('wss://discovered.example.com/ws')
    })

    it('should return null when discovery returns null', async () => {
      mockDiscover.mockResolvedValue(null)

      const result = await discoverWebSocketUrl('example.com', 'example.com')
      expect(result).toBeNull()
    })

    it('should return null when discovery throws', async () => {
      mockDiscover.mockRejectedValue(new Error('Discovery failed'))

      const result = await discoverWebSocketUrl('example.com', 'example.com')
      expect(result).toBeNull()
    })

    it('should allow custom timeout values', async () => {
      mockDiscover.mockResolvedValue(null)

      await discoverWebSocketUrl(
        'example.com',
        'example.com',
        undefined,
        FAST_XEP0156_DISCOVERY_TIMEOUT_MS
      )

      expect(mockDiscover).toHaveBeenCalledWith('example.com', FAST_XEP0156_DISCOVERY_TIMEOUT_MS, undefined)
    })
  })
  describe('resolveWebSocketUrl precedence', () => {
    it('prefers a discovered endpoint over the configured fallback', async () => {
      mockDiscover.mockResolvedValue('wss://discovered.example/ws')

      const result = await resolveWebSocketUrl(
        'example.com',
        'example.com',
        undefined,
        'wss://configured.example/xmpp'
      )

      expect(result).toBe('wss://discovered.example/ws')
    })

    it('uses the configured fallback when discovery advertises nothing', async () => {
      mockDiscover.mockResolvedValue(null)

      const result = await resolveWebSocketUrl(
        'example.com',
        'example.com',
        undefined,
        'wss://configured.example/xmpp'
      )

      expect(result).toBe('wss://configured.example/xmpp')
    })

    it('ignores a fallback that is not a WebSocket URL', async () => {
      mockDiscover.mockResolvedValue(null)

      const result = await resolveWebSocketUrl(
        'example.com',
        'example.com',
        undefined,
        'chat.example.com'
      )

      expect(result).toBe('wss://example.com/ws')
    })

    it('synthesises the default URL when nothing else applies', async () => {
      mockDiscover.mockResolvedValue(null)

      expect(await resolveWebSocketUrl('example.com', 'example.com')).toBe('wss://example.com/ws')
    })
  })

  describe('defaultWebSocketUrl', () => {
    it('is the URL synthesised for a domain that advertises nothing', () => {
      expect(defaultWebSocketUrl('example.com')).toBe('wss://example.com/ws')
    })
  })
})
