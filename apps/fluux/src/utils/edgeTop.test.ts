import { afterEach, describe, expect, it, vi } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { installEdgeTop } from './edgeTop'

// FLM-1175 ios-top-edge: only the native iPhone app lets screens paint under the status bar.
describe('installEdgeTop', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete document.documentElement.dataset.edgeTop
  })

  const run = (host: Parameters<typeof setPlatformForTesting>[0], userAgent: string) => {
    const restore = setPlatformForTesting(host)
    vi.stubGlobal('navigator', { userAgent })
    installEdgeTop()
    restore()
    return document.documentElement.dataset.edgeTop
  }

  it('marks the native iPhone app', () => {
    expect(run({ shell: 'mobile', os: 'ios' }, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('true')
  })

  it.each([
    ['the native iPad app, which reports a Mac user agent', { shell: 'mobile', os: 'ios' }, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'],
    ['the iPhone web app and Safari', { shell: 'web', os: 'other' }, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'],
    ['the native Android app', { shell: 'mobile', os: 'android' }, 'Mozilla/5.0 (Linux; Android 14)'],
    ['the desktop app', { shell: 'desktop', os: 'macos' }, 'Mozilla/5.0 (Macintosh)'],
  ] as const)('leaves %s alone', (_name, host, userAgent) => {
    expect(run(host, userAgent)).toBeUndefined()
  })
})
