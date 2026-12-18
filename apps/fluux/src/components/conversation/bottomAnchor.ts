import type { ScrollAnchor } from '@/utils/scrollStateManager'
import { findMessageRowElement, messageRowElements, readMessageRowId } from './messageRowIdentity'
import type { ViewportGeometry } from './viewportSession'

const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n)

// Keep the measurement local to this observation. An intervening scroll write
// or a row resize can invalidate every rectangle even within the same frame.
export function readViewport(scroller: HTMLElement, preferredRowId?: string) {
  return measureViewport(scroller, preferredRowId)
}

// Only observeGeometry can use this shortcut. It needs the visible row and bottom
// fraction only for user movement, which requires a change in scrollTop.
export function readViewportForMovement(
  scroller: HTMLElement,
  preferredRowId: string | undefined,
  previousTop: number | undefined,
) {
  return measureViewport(scroller, preferredRowId, previousTop)
}

function measureViewport(scroller: HTMLElement, preferredRowId?: string, previousTop?: number) {
  const geometry: ViewportGeometry = {
    top: scroller.scrollTop,
    height: scroller.scrollHeight,
    client: scroller.clientHeight,
  }
  const preferred = preferredRowId ? findMessageRowElement(scroller, preferredRowId) : null
  if (preferred && preferredRowId && geometry.top === previousTop) {
    // Each mounted row can trigger a measurement. Its siblings may have resized
    // even at a fixed scroll offset, so always read the retained row's live position.
    const origin = scroller.getBoundingClientRect().top + scroller.clientTop
    geometry.anchor = { rowId: preferredRowId, top: preferred.getBoundingClientRect().top - origin + geometry.top }
    return { geometry, bottomAnchor: null }
  }
  const { bottomAnchor, row, rect, scrollerTop, preferredRect } = measureBottomRow(scroller, geometry.client, preferred)
  const visibleId = bottomAnchor?.messageId
  // Different occurrences can share a handle. Keep the same first-match
  // resolution as saved positions, reusing the measured rectangle when possible.
  const visible = visibleId === preferredRowId && preferred ? preferred
    : visibleId ? findMessageRowElement(scroller, visibleId) : null
  const visibleRect = visible === row ? rect
    : preferred && visible === preferred ? preferredRect : visible?.getBoundingClientRect()
  const origin = scrollerTop + scroller.clientTop
  geometry.visibleAnchor = visibleId && visibleRect && visibleRect.bottom > origin &&
    visibleRect.top < origin + geometry.client
    ? { rowId: visibleId, top: visibleRect.top - origin + geometry.top } : null
  const rowId = preferred ? preferredRowId : visibleId
  const anchorRect = preferred ? preferredRect ?? preferred.getBoundingClientRect() : visibleRect
  if (rowId && anchorRect) {
    geometry.anchor = { rowId, top: anchorRect.top - origin + geometry.top }
  }
  return { geometry, bottomAnchor }
}

export function readViewportGeometry(scroller: HTMLElement, preferredRowId?: string): ViewportGeometry {
  return readViewport(scroller, preferredRowId).geometry
}

/**
 * Capture a CONTENT anchor: the bottom-most visible message and the FRACTION (0..1) of its
 * height at which the viewport bottom sits. fraction=1 → the message's bottom edge is at the
 * window bottom; 0.5 → the window bottom cuts its middle.
 *
 * Storing a fraction (not a pixel gap) makes the position INDEPENDENT OF RENDERING: on return we
 * re-derive pixels from the message's CURRENT measured height, so a re-measure, a width change, or
 * a virtualization re-window can't corrupt it. A pixel gap found via a BINARY SEARCH over
 * `offsetTop` would assume rows are in sorted document order — false under virtualization (the
 * DOM holds an unsorted/stale window), producing a wildly wrong gap that flings the view to the
 * bottom on return. This is a linear max-scan over the small rendered window using each row's
 * bounding rectangle relative to the scroller, so DOM order does not matter.
 */
export function findBottomAnchor(scroller: HTMLElement, viewportH = scroller.clientHeight): ScrollAnchor | null {
  return measureBottomRow(scroller, viewportH).bottomAnchor
}

function measureBottomRow(scroller: HTMLElement, viewportH: number, preferred?: HTMLElement | null) {
  const rows = messageRowElements(scroller)
  const scrollerTop = rows.length || preferred ? scroller.getBoundingClientRect().top : 0
  let row: HTMLElement | undefined
  let rect: DOMRect | undefined
  let preferredRect: DOMRect | undefined
  let bestTop = -Infinity
  // Absolute wrappers make offsetTop local to each row. Scan all screen
  // positions, starting at the usual bottom so most rows need no height read.
  // Equal tops keep the first DOM occurrence, as in a forward maximum scan.
  for (let i = rows.length - 1; i >= 0; i--) {
    const node = rows[i]
    const bounds = node.getBoundingClientRect()
    if (node === preferred) preferredRect = bounds
    const top = bounds.top - scrollerTop
    if (top < viewportH && top >= bestTop && node.offsetHeight > 0) {
      row = node
      rect = bounds
      bestTop = top
    } else if (!row) {
      // Preserve the last mounted row as fallback when none qualifies.
      row = node
      rect = bounds
    }
  }
  const messageId = row && readMessageRowId(row)
  const bottomAnchor = messageId && rect
    ? { messageId, fraction: clamp01((viewportH - (rect.top - scrollerTop)) / (rect.height || 1)) }
    : null
  return { bottomAnchor, row, rect, scrollerTop, preferredRect }
}
