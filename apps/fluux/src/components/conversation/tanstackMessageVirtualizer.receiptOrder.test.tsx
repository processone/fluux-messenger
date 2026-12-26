import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useTanstackMessageVirtualizer } from './tanstackMessageVirtualizer'

// Intent: the reviewer's finding on FLM-2133 (fix forward, captain's choice on the review card). In
// virtual-core 3.22.2 `_startScroll` clears the command and flushes a held WebKit wheel correction
// through `scrollToFn` before it creates and writes the jump. That flush is a preparatory write: the
// jump's receipt must report the jump's own write, not the flush's offset.
//
// The engine's order is reproduced by a stand-in: before the real `scrollToIndex` runs, the test
// issues the flush through the adapter's own `scrollToFn`, with no command held, which is the state
// `_startScroll` leaves before the jump is written. Everything else is the real library.

const PRELUDE_OFFSET = 1234
const MAX_SCROLL = 59400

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
          const prelude = (globalThis as { __preludeWrite?: { offset: number } }).__preludeWrite
          if (prelude) {
            ;(globalThis as { __preludeWrite?: { offset: number } }).__preludeWrite = undefined
            virtualizer.options.scrollToFn(prelude.offset, {}, virtualizer)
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
  vi.restoreAllMocks()
  document.body.replaceChildren()
  delete (globalThis as { __preludeWrite?: unknown }).__preludeWrite
})

it('settles a jump receipt from the jump write when a correction is flushed first', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const scroller = document.body.appendChild(document.createElement('div'))
  Object.defineProperties(scroller, {
    offsetHeight: { value: 600 }, offsetWidth: { value: 800 },
    clientHeight: { value: 600 }, scrollHeight: { value: 60000 },
  })
  scroller.scrollTo = o => { scroller.scrollTop = Math.min(MAX_SCROLL, Math.max(0, (o as ScrollToOptions).top ?? 0)) }
  const items = Array.from({ length: 1000 }, (_, index) => ({ key: `row-${index}` }))
  const { result } = renderHook(() => useTanstackMessageVirtualizer({
    items, indexById: new Map(items.map((item, index) => [item.key, index])),
    scrollRef: { current: scroller }, estimateSize: 60,
  }))
  const virtualizer = result.current

  act(() => { (globalThis as { __preludeWrite?: { offset: number } }).__preludeWrite = { offset: PRELUDE_OFFSET } })
  const write = virtualizer.scrollToIndex(500, { align: 'start' })

  expect(scroller.scrollTop).not.toBe(PRELUDE_OFFSET)
  expect(write.outcome()).toEqual({ status: 'applied', offset: scroller.scrollTop })
})
