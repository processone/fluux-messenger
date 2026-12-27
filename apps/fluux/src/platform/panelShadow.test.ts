import { afterEach, describe, expect, it, vi } from 'vitest'
import { needsCachedWebPanelShadow, setPlatformForTesting } from './index'

const webkit = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'
const blink = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'

describe('web panel shadow', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['web', 'linux', webkit, true],
    ['web', 'linux', blink + ' Chrome/137.0 Safari/537.36', false],
    ['web', 'linux', blink + ' HeadlessChrome/137.0 Safari/537.36', false],
    ['web', 'linux', blink + ' Chromium/137.0', false],
    ['web', 'linux', 'Gecko/20100101 Firefox/130.0', false],
    ['web', 'linux', 'Mozilla/5.0 (Linux; Android) AppleWebKit/537.36', false],
    ['web', 'linux', '', false],
    ['web', 'macos', webkit, false],
    ['desktop', 'linux', webkit, false],
  ] as const)('selects %s %s %s', (shell, os, userAgent, expected) => {
    const restore = setPlatformForTesting({ shell, os })
    try {
      vi.stubGlobal('navigator', { userAgent })
      expect(needsCachedWebPanelShadow()).toBe(expected)
    } finally {
      restore()
    }
  })
})
