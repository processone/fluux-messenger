import { describe, it, expect, vi } from 'vitest'
import { noteListScroll, listRestoreTop, originFor, canPopToSource, popToMore } from './listOrigin'

vi.mock('@/hooks/usePaneMode', () => ({ getPaneMode: () => 'one' }))
vi.mock('@/platform', () => ({ platform: () => ({ shell: 'mobile' }) }))

const search = { list: 'search', idx: 3 } as const
const at = (pathname: string, state: unknown = null) => ({ pathname, state })

// FLM-757: Back from a chat opened out of Search or Saved returns to that list entry at its position.
describe('Back origin of a conversation opened from a list', () => {
  it('is recorded when opened from the source entry itself', () => {
    expect(originFor(search, at('/search'), '/messages/a', 3)).toEqual(search)
  })

  it('is not recorded for a navigation that arrives after the user left the list', () => {
    expect(originFor(search, at('/messages/a'), '/messages/a', 4)).toBeUndefined()
  })

  it('carries over to the same target only for the open that recorded it', () => {
    const recorded = at('/rooms/r', { fromList: search })
    expect(originFor(search, recorded, '/rooms/r', 4)).toEqual(search)
    expect(originFor(search, recorded, '/rooms/other', 4)).toBeUndefined()
    expect(originFor({ list: 'search', idx: 9 }, recorded, '/rooms/r', 10)).toBeUndefined()
  })

  it('pops only when the entry below is the recorded source', () => {
    expect(canPopToSource({ fromList: search }, 4)).toBe(true)
    expect(canPopToSource({ fromList: search }, 6)).toBe(false)
    expect(canPopToSource(null, 4)).toBe(false)
  })
})

describe('Back from pages opened out of More', () => {
  it('pops every page above the More entry, however deep', () => {
    expect(popToMore(2, 3)).toBe(-1)
    expect(popToMore(2, 4)).toBe(-2)
  })

  it('knows no entry to pop to when none was recorded or More is not below', () => {
    expect(popToMore(null, 4)).toBeNull()
    expect(popToMore(4, 4)).toBeNull()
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
