import { describe, it, expect, vi } from 'vitest'
import { noteListScroll, listRestoreTop, originFor, canPopToParent, noteOpener, openerFor, restoreScroll, parentIs } from './listOrigin'

vi.mock('@/hooks/usePaneMode', () => ({ getPaneMode: () => 'one' }))
vi.mock('@/platform', () => ({ platform: () => ({ shell: 'mobile' }) }))

const search = { list: 'search', idx: 3, key: 'k-search' } as const
const at = (pathname: string, key: string, state: unknown = null) => ({ pathname, key, state })

// FLM-757: Back from a chat opened out of Search or Saved returns to that list entry at its position.
describe('Back origin of a conversation opened from a list', () => {
  it('is recorded when opened from the source entry itself', () => {
    expect(originFor(search, at('/search', 'k-search'), '/messages/a')).toEqual(search)
  })

  it('is not recorded for an open that finishes after the user left the list, even into its reused index', () => {
    // Back from Search, then Rooms is pushed into the vacated index: the entry differs by key.
    expect(originFor(search, at('/rooms', 'k-rooms'), '/messages/a')).toBeUndefined()
  })

  it('carries over to the same target only for the open that recorded it', () => {
    const recorded = at('/rooms/r', 'k-join', { back: search })
    expect(originFor(search, recorded, '/rooms/r')).toEqual(search)
    expect(originFor(search, recorded, '/rooms/other')).toBeUndefined()
    expect(originFor({ ...search, key: 'k-other' }, recorded, '/rooms/r')).toBeUndefined()
  })

  it('pops only when the entry below is the recorded parent', () => {
    expect(canPopToParent({ back: search }, 4)).toBe(true)
    expect(canPopToParent({ back: search }, 6)).toBe(false)
    expect(canPopToParent(null, 4)).toBe(false)
  })
})

describe('More opener per visit', () => {
  it('is remembered for the visit that opened the page and unknown to a later visit', () => {
    noteOpener('more-visit-1', 'settings')
    expect(openerFor('more-visit-1')).toBe('settings')
    expect(openerFor('more-visit-2')).toBeUndefined()
  })
})

describe('list scroll restore', () => {
  it('restores each history entry its own position, only after a history Back', () => {
    noteListScroll('search', 'older', 120)
    noteListScroll('search', 'newer', 640)
    expect(listRestoreTop('search', 'older', 'POP')).toBe(120)
    expect(listRestoreTop('search', 'newer', 'POP')).toBe(640)
    expect(listRestoreTop('search', 'newer', 'PUSH')).toBeNull()
    expect(listRestoreTop('search', 'unseen', 'POP')).toBeNull()
  })
})

describe('restoring scroll under a hidden list', () => {
  it('applies the offset once the list gets a height, as Android history Back shows it late', () => {
    let notify: () => void = () => {}
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { notify = cb } observe() {} disconnect() {} })
    const el = { clientHeight: 0, scrollTop: 0 }
    restoreScroll(el as HTMLElement, 480)
    el.scrollTop = 0 // a hidden element ignores the assignment
    el.clientHeight = 600
    notify()
    vi.unstubAllGlobals()
    expect(el.scrollTop).toBe(480)
  })
})

// FLM-757: a notification about the thread on screen is a no-op only with its Chats or Rooms list directly below.
describe('parentIs', () => {
  it('matches only a recorded parent route that sits directly below', () => {
    const state = { back: { idx: 4, key: 'k', path: '/messages' } }
    expect(parentIs(state, 5, '/messages')).toBe(true)
    expect(parentIs(state, 5, '/rooms')).toBe(false)
    expect(parentIs(state, 7, '/messages')).toBe(false)
    expect(parentIs({ back: { idx: 4, key: 'k', path: '/search', list: 'search' } }, 5, '/messages')).toBe(false)
  })
})
