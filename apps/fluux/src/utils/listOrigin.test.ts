import { describe, it, expect, beforeEach } from 'vitest'
import { noteListScroll, captureListOrigin, clearListOrigin, takeListOrigin, takeListRestore } from './listOrigin'

// FLM-757: Back from a chat opened out of Search or Saved returns to that list at its scroll position.
describe('list origin', () => {
  beforeEach(() => { clearListOrigin(); takeListOrigin(); takeListRestore('search'); takeListRestore('saved') })

  it('returns the list a chat opened from and its scroll position once', () => {
    noteListScroll('saved', 480)
    captureListOrigin('saved')
    noteListScroll('saved', 0)
    expect(takeListOrigin()).toBe('saved')
    expect(takeListRestore('search')).toBeNull()
    expect(takeListRestore('saved')).toBe(480)
    expect(takeListRestore('saved')).toBeNull()
    expect(takeListOrigin()).toBeNull()
  })

  it('has no origin for an entry that did not come from a list, or after the origin is cleared', () => {
    expect(takeListOrigin()).toBeNull()
    captureListOrigin('search')
    clearListOrigin()
    expect(takeListOrigin()).toBeNull()
  })

  it('ignores scroll of other views', () => {
    noteListScroll('messages', 900)
    captureListOrigin('search')
    expect(takeListOrigin()).toBe('search')
    expect(takeListRestore('search')).toBe(0)
  })
})
