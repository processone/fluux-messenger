import { describe, it, expect } from 'vitest'
import { noteListScroll, listRestoreTop } from './listOrigin'

// FLM-757: Back from a chat opened out of Search or Saved returns to that list at its scroll position.
describe('list scroll restore', () => {
  it('restores the last position only when history Back brings the list back', () => {
    noteListScroll('saved', 480)
    expect(listRestoreTop('saved', 'POP')).toBe(480)
    expect(listRestoreTop('saved', 'PUSH')).toBeNull()
    expect(listRestoreTop('search', 'POP')).toBe(0)
  })

  it('ignores lists that are not Search or Saved', () => {
    noteListScroll('messages', 99)
    expect(listRestoreTop('messages', 'POP')).toBeNull()
  })
})
