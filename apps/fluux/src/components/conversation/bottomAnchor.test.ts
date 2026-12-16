import { expect, it, vi } from 'vitest'
import { findBottomAnchor, readViewport, readViewportGeometry } from './bottomAnchor'

function fixture() {
  const scroller = document.createElement('div')
  Object.defineProperties(scroller, {
    scrollTop: { value: 500 }, scrollHeight: { value: 2000 },
    clientHeight: { value: 400 }, clientTop: { value: 2 },
  })
  scroller.getBoundingClientRect = vi.fn(() => new DOMRect(0, 100, 600, 404))
  function row(id: string, top: number, height = 100) {
    const node = scroller.appendChild(document.createElement('div'))
    node.dataset.messageRowId = id
    const layoutHeight = vi.fn(() => height)
    Object.defineProperty(node, 'offsetHeight', { get: layoutHeight })
    const rect = vi.fn(() => new DOMRect(0, top, 600, height))
    node.getBoundingClientRect = rect
    return { node, rect, layoutHeight }
  }
  return { scroller, row }
}

it('reads each rectangle once, including a preferred row distinct from the visible row', () => {
  const { scroller, row } = fixture()
  const visible = row('visible', 450)
  const preferred = row('preferred', -80)
  preferred.node.dataset.messageRowAlias = 'pending'
  row('below', 510)
  expect(readViewportGeometry(scroller, 'pending')).toMatchObject({
    visibleAnchor: { rowId: 'visible', top: 848 },
    anchor: { rowId: 'pending', top: 318 },
  })
  expect(scroller.getBoundingClientRect).toHaveBeenCalledTimes(1)
  expect(visible.rect).toHaveBeenCalledTimes(1)
  expect(preferred.rect).toHaveBeenCalledTimes(1)
})

it('only checks layout height for potential anchors and remeasures on the next observation', () => {
  const { scroller, row } = fixture()
  const above = row('above', 230)
  const visible = row('visible', 450)
  row('hidden', 480, 0)
  row('below', 510)
  expect(findBottomAnchor(scroller)).toEqual({ messageId: 'visible', fraction: 0.5 })
  expect(above.layoutHeight).not.toHaveBeenCalled()
  visible.rect.mockReturnValue(new DOMRect(0, 520, 600, 100))
  expect(findBottomAnchor(scroller)).toEqual({ messageId: 'above', fraction: 1 })
})

it('keeps the first equal-top row and resolves duplicate handles in DOM order', () => {
  const { scroller, row } = fixture()
  row('same', 220)
  row('same', 460)
  row('other', 460)
  const { geometry, bottomAnchor } = readViewport(scroller)
  expect(bottomAnchor).toEqual({ messageId: 'same', fraction: 0.4 })
  expect(geometry.visibleAnchor).toEqual({ rowId: 'same', top: 618 })
  expect(geometry.anchor).toEqual(geometry.visibleAnchor)
})

it('keeps the last mounted row as a fallback without claiming it is visible', () => {
  const { scroller, row } = fixture()
  expect(readViewport(scroller).bottomAnchor).toBeNull()
  row('below', 520)
  row('last', 640)
  const { geometry, bottomAnchor } = readViewport(scroller, 'missing')
  expect(bottomAnchor).toEqual({ messageId: 'last', fraction: 0 })
  expect(geometry.visibleAnchor).toBeNull()
  expect(geometry.anchor).toEqual({ rowId: 'last', top: 1038 })
})
