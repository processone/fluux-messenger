import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { noteListScroll, captureListOrigin, clearListOrigin, peekListOrigin, takeListRestore } from './listOrigin'
import { setPlatformForTesting } from '@/platform'

vi.mock('@/hooks/usePaneMode', () => ({ getPaneMode: () => 'one' }))

// FLM-757: Back from a chat opened out of Search or Saved returns to that list at its scroll position.
describe('list origin', () => {
  let restore: () => void
  beforeEach(() => { clearListOrigin(); restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' }) })
  afterEach(() => restore())

  it('returns the list a target opened from, and its scroll position once', () => {
    noteListScroll('saved', 480)
    captureListOrigin('saved', 'a@example.org')
    noteListScroll('saved', 0)
    expect(peekListOrigin('a@example.org')).toBe('saved')
    expect(takeListRestore('search')).toBeNull()
    expect(takeListRestore('saved')).toBe(480)
    expect(takeListRestore('saved')).toBeNull()
    expect(peekListOrigin('a@example.org')).toBeNull()
  })

  it('finds no origin for a different thread, so a notification falls back to the list', () => {
    captureListOrigin('search', 'a@example.org')
    expect(peekListOrigin('b@example.org')).toBeNull()
    expect(peekListOrigin(null)).toBeNull()
  })

  it('records nothing outside the native phone shell', () => {
    restore(); restore = setPlatformForTesting({ shell: 'web' })
    captureListOrigin('search', 'a@example.org')
    expect(peekListOrigin('a@example.org')).toBeNull()
  })
})
