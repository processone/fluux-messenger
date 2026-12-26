import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useTanstackMessageVirtualizer } from './tanstackMessageVirtualizer'

// Intent: in virtual-core 3.22.2 `_startScroll` clears the command and flushes a held WebKit wheel
// correction through `scrollToFn` before it creates and writes the jump. That flush is a preparatory
// write: the jump's receipt must report the jump's own write, not the flush's offset.
//
// The engine's order is reproduced by a stand-in: before the real `scrollToIndex` runs, the test
// issues the flush through the adapter's own `scrollToFn`, with no command held, which is the state
// `_startScroll` leaves before the jump is written. Everything else is the real library.

const CORRECTION_OFFSET = 1234
// Row 500 at a 60 px estimate, aligned to the start: the jump's own destination.
const JUMP_OFFSET = 500 * 60
const MAX_SCROLL = 59400

const prelude = vi.hoisted(() => ({ pending: undefined as { offset: number } | undefined }))

vi.mock('@tanstack/react-virtual', async importOriginal => {
  const actual = await importOriginal<typeof import('@tanstack/react-virtual')>()
  const wrapped = new WeakSet<object>()
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) => {
      const virtualizer = actual.useVirtualizer(options)
      if (!wrapped.has(virtualizer)) {
        wrapped.add(virtualizer)
        const scrollToIndex = virtualizer.scrollToIndex
        virtualizer.scrollToIndex = (index, opts) => {
          const flush = prelude.pending
          if (flush) {
            prelude.pending = undefined
            virtualizer.options.scrollToFn(flush.offset, {}, virtualizer)
          }
          return scrollToIndex(index, opts)
        }
      }
      return virtualizer
    },
  }
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
  prelude.pending = undefined
})

it('settles a jump receipt from the jump write when a correction is flushed first', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const scroller = document.body.appendChild(document.createElement('div'))
  Object.defineProperties(scroller, {
    offsetHeight: { value: 600 }, offsetWidth: { value: 800 },
    clientHeight: { value: 600 }, scrollHeight: { value: 60000 },
  })
  const writes: number[] = []
  scroller.scrollTo = o => {
    const top = Math.min(MAX_SCROLL, Math.max(0, (o as ScrollToOptions).top ?? 0))
    writes.push(top)
    scroller.scrollTop = top
  }
  const items = Array.from({ length: 1000 }, (_, index) => ({ key: `row-${index}` }))
  const { result } = renderHook(() => useTanstackMessageVirtualizer({
    items, indexById: new Map(items.map((item, index) => [item.key, index])),
    scrollRef: { current: scroller }, estimateSize: 60,
  }))
  const virtualizer = result.current

  writes.length = 0
  act(() => { prelude.pending = { offset: CORRECTION_OFFSET } })
  const write = virtualizer.scrollToIndex(500, { align: 'start' })

  expect(writes).toEqual([CORRECTION_OFFSET, JUMP_OFFSET])
  expect(write.outcome()).toEqual({ status: 'applied', offset: JUMP_OFFSET })
})
