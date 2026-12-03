import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { getReconnectIntent, isStartupReconnectAllowed, markConnectActive, markReconnectCancelled } from './reconnectIntent'

// Cancel's desktop reload must stop startup, not other tabs, launches or explicit retries.
describe('desktop cancellation scope', () => {
  let restore: () => void
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  })
  afterEach(() => restore())

  it('blocks automatic startup without disabling explicit connection recovery', () => {
    markReconnectCancelled()
    expect(isStartupReconnectAllowed()).toBe(false)
    expect(getReconnectIntent()).toBe('active')
    markConnectActive()
    expect(isStartupReconnectAllowed()).toBe(true)
  })

  it('leaves startup eligible in a fresh desktop session or another tab', () => {
    markReconnectCancelled()
    sessionStorage.clear()
    expect(isStartupReconnectAllowed()).toBe(true)
  })

  it('does not change cancellation policy for web tabs', () => {
    restore()
    restore = setPlatformForTesting({ shell: 'web', os: 'linux' })
    markReconnectCancelled()
    expect(isStartupReconnectAllowed()).toBe(true)
    expect(getReconnectIntent()).toBe('active')
  })
})
