import { fireEvent } from '@testing-library/react'
import { vi } from 'vitest'

export function scrollAnchorUp(scroller: Document | Element, anchor: Element) {
  // jsdom dispatches scroll events without laying out the moved content.
  const { x, y, width, height } = anchor.getBoundingClientRect()
  const bounds = vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(x, y - 32, width, height))
  try {
    fireEvent.scroll(scroller)
  } finally {
    bounds.mockRestore()
  }
}
