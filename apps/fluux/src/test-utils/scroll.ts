import { fireEvent } from '@testing-library/react'
import { vi } from 'vitest'

export function scrollAnchorUp(scroller: Document | Element, anchor: Element) {
  // Dispatching a synthetic scroll does not move the anchor’s bounds.
  const { x, y, width, height } = anchor.getBoundingClientRect()
  const bounds = vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(x, y - 32, width, height))
  try {
    fireEvent.scroll(scroller)
  } finally {
    bounds.mockRestore()
  }
}
