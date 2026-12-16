import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useTanstackMessageVirtualizer } from './tanstackMessageVirtualizer'
import { ViewportSession } from './viewportSession'
import { LiveEdgeBrowserAdapter } from './liveEdgeBrowserAdapter'
import { PositioningController } from './positioningController'
import { deriveEntryPositionFacts } from './scrollPositionFacts'
import { getScrollShadowSnapshot, resetScrollShadowDiagnostics } from './scrollPositionShadow'

let frames: Map<number, FrameRequestCallback>
let nextFrame: number
let resizeCallbacks: Map<Element, ResizeObserverCallback>
beforeEach(() => {
  resetScrollShadowDiagnostics()
  frames = new Map()
  nextFrame = 1
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id) })
  resizeCallbacks = new Map()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly deliver: ResizeObserverCallback) {}
    observe(target: Element) { resizeCallbacks.set(target, this.deliver) }
    unobserve(target: Element) { resizeCallbacks.delete(target) }
    disconnect() {
      for (const [target, deliver] of resizeCallbacks) if (deliver === this.deliver) this.unobserve(target)
    }
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren() })

function fixture({
  count = 80,
  size = 20,
  client = 400,
  height = 4000,
  initialMeasurements,
}: {
  count?: number
  size?: number
  client?: number
  height?: number
  initialMeasurements?: ReadonlyMap<string, number>
} = {}) {
  const scroller = document.body.appendChild(document.createElement('div'))
  vi.spyOn(scroller.ownerDocument.defaultView!, 'requestAnimationFrame').mockImplementation(callback => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  })
  vi.spyOn(scroller.ownerDocument.defaultView!, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id) })
  Object.defineProperties(scroller, {
    offsetHeight: { value: client }, offsetWidth: { value: 800 },
    clientHeight: { value: client }, scrollHeight: { get: () => height },
  })
  scroller.scrollTo = options => {
    const top = (options as ScrollToOptions).top ?? 0
    scroller.scrollTop = Math.max(0, Math.min(top, scroller.scrollHeight - scroller.clientHeight))
  }
  const items = Array.from({ length: count }, (_, index) => ({ key: `row-${index}` }))
  const measured = vi.fn()
  let renderedItems: ReturnType<ReturnType<typeof useTanstackMessageVirtualizer>['getVirtualItems']> = []
  const renders = vi.fn()
  const hook = renderHook(({ items }) => {
    renders()
    const indexById = new Map(items.map((item, index) => [item.key, index]))
    const virtualizer = useTanstackMessageVirtualizer({
      items, indexById, scrollRef: { current: scroller }, estimateSize: size, onMeasured: measured, initialMeasurements,
    })
    renderedItems = virtualizer.getVirtualItems()
    return virtualizer
  }, { initialProps: { items } })
  const measure = (index: number, height: number) => {
    const row = scroller.appendChild(document.createElement('div'))
    row.dataset.index = String(index)
    Object.defineProperty(row, 'offsetHeight', { value: height })
    row.getBoundingClientRect = () => new DOMRect(0, 0, 800, height)
    act(() => hook.result.current.measureElement(row))
    return row
  }
  return {
    ...hook,
    renders,
    items,
    paintedStart: (index: number) => renderedItems.find(item => item.index === index)?.start,
    scroller,
    measure,
    measured,
    prepend: (keys: string[]) => hook.rerender({ items: [...keys.map(key => ({ key })), ...items] }),
    grow: (amount: number) => { height += amount },
  }
}

function paintFrame() {
  act(() => {
    for (const [id, callback] of [...frames]) {
      if (frames.delete(id)) callback(performance.now())
    }
  })
}

it('skips motion-only renders but still mounts a changed window and measures growth', () => {
  const scope = fixture({ client: 390 })
  paintFrame()
  paintFrame()
  const scroll = (top: number) => act(() => {
    scope.scroller.scrollTop = top
    scope.scroller.dispatchEvent(new Event('scroll'))
  })
  scope.renders.mockClear()
  // The viewport still covers rows 0–19. The native event begins motion,
  // then the programmatic read-back reports rest at the same offset.
  scroll(4)
  act(() => scope.result.current.scrollToOffset(4))
  expect(scope.renders).not.toHaveBeenCalled()

  expect(scope.paintedStart(50)).toBeUndefined()
  scroll(800)
  expect(scope.paintedStart(50)).toBe(1000)
  scope.measure(49, 30)
  expect(scope.paintedStart(50)).toBe(1010)
})

it('commits the next visible row position in the same resize batch as a late reply quote', () => {
  const scope = fixture({ count: 3, size: 106 })
  const reply = scope.measure(0, 106)
  const next = scope.measure(1, 115)
  expect(scope.paintedStart(1)).toBe(106)
  const deliver = resizeCallbacks.get(reply)!
  expect(resizeCallbacks.get(next)).toBe(deliver)
  const resizeEntry = (target: Element, blockSize: number): ResizeObserverEntry => {
    const inlineSize = target.getBoundingClientRect().width
    const size = [{ blockSize, inlineSize }]
    return {
      target,
      borderBoxSize: size,
      contentBoxSize: size,
      contentRect: new DOMRectReadOnly(0, 0, inlineSize, blockSize),
      devicePixelContentBoxSize: size,
    }
  }
  const entries = [resizeEntry(reply, 180), resizeEntry(next, 115)]
  act(() => {
    deliver(entries, {} as ResizeObserver)
    // Read the rendered offsets before act can flush an ordinary async render.
    expect(scope.paintedStart(1)).toBe(180)
  })
  expect(scope.scroller.scrollTop).toBe(0)
})

it('renders visible rows immediately and fills the offscreen buffer after a paint', () => {
  const scope = fixture({ count: 60, size: 100, client: 600, height: 6000 })
  const initial = scope.result.current.getVirtualItems().map(row => row.index)
  expect(initial).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  const total = scope.result.current.getTotalSize()

  paintFrame()
  expect(scope.result.current.getVirtualItems().map(row => row.index)).toEqual(initial)
  paintFrame()

  expect(scope.result.current.getVirtualItems().map(row => row.index)).toEqual(
    Array.from({ length: 18 }, (_, index) => index),
  )
  expect(scope.result.current.getTotalSize()).toBe(total)
  expect(scope.scroller.scrollTop).toBe(0)
})

it('starts the entry buffer when history arrives and preserves measured and retained rows', () => {
  const scope = fixture({ count: 0, size: 100, client: 600, height: 6000 })
  paintFrame()
  paintFrame()
  const items = Array.from({ length: 60 }, (_, index) => ({ key: `row-${index}` }))
  scope.rerender({ items })
  expect(scope.result.current.getVirtualItems()).toHaveLength(8)
  scope.measure(1, 140)
  act(() => scope.result.current.retainMessage?.('row-40'))
  const size = scope.result.current.getTotalSize()
  const offset = scope.result.current.getOffsetForMessageId('row-40')

  paintFrame()
  paintFrame()

  expect(scope.result.current.getTotalSize()).toBe(size)
  expect(scope.result.current.getOffsetForMessageId('row-40')).toBe(offset)
  expect(scope.result.current.getVirtualItems().find(row => row.key === 'row-1')?.size).toBe(140)
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-40')).toBe(true)
})

it.each([0, 1])('cancels the deferred entry buffer when unmounted after %i frames', painted => {
  const scope = fixture()
  for (let i = 0; i < painted; i += 1) paintFrame()
  expect(frames.size).toBeGreaterThan(0)
  scope.unmount()
  expect(frames.size).toBe(0)
})

it('measures a seeded row at its rendered height, not the seed', () => {
  const scope = fixture({ initialMeasurements: new Map([['row-3', 72]]) })
  expect(scope.result.current.getTotalSize()).toBe(80 * 20 + 52)

  scope.measure(3, 68)

  expect(scope.result.current.getVirtualItems().find(row => row.key === 'row-3')?.size).toBe(68)
  expect(scope.result.current.getTotalSize()).toBe(80 * 20 + 48)
})

it('jumps to a measured row using measured offsets before and inside the target', () => {
  const scope = fixture({ size: 100, height: 8000 })
  scope.measure(3, 160)
  scope.measure(10, 180)
  scope.measure(60, 140)
  const expected = scope.result.current.getOffsetForMessageId('row-60')!
    - (scope.scroller.clientHeight - 140) / 2
  const writer = vi.spyOn(scope.scroller, 'scrollTo')

  act(() => scope.result.current.scrollToIndex(60, { align: 'center' }))

  expect(writer).toHaveBeenCalledWith(expect.objectContaining({ top: expected }))
  expect(scope.scroller.scrollTop).toBe(expected)
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-60')).toBe(true)
})

it('measures a re-rendered row at its new height, not the cached one', () => {
  const scope = fixture()
  scope.measure(3, 72)
  expect(scope.result.current.getVirtualItems().find(row => row.key === 'row-3')?.size).toBe(72)

  scope.measure(3, 68)

  expect(scope.result.current.getVirtualItems().find(row => row.key === 'row-3')?.size).toBe(68)
})

it('retains a selected resident row outside the recalculated overscan', () => {
  const scope = fixture()
  act(() => {
    scope.result.current.scrollToOffset(800)
    scope.result.current.setAutomaticScrollAdjustmentEnabled!(false)
    scope.result.current.retainMessage?.('row-59')
  })
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-59')).toBe(true)
  scope.measure(41, 1200)
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-59')).toBe(true)
  expect(scope.scroller.scrollTop).toBe(800)
  act(() => scope.result.current.retainMessage?.(null))
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-59')).toBe(false)
})

it('retains the selected row when prepended history shifts its index', () => {
  const scope = fixture()
  act(() => {
    scope.result.current.scrollToOffset(800)
    scope.result.current.retainMessage?.('row-10')
  })
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-10')).toBe(true)

  act(() => scope.prepend(['older-0', 'older-1', 'older-2', 'older-3', 'older-4']))

  expect(scope.result.current.getIndexForMessageId('row-10')).toBe(15)
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-10')).toBe(true)
})

it('attributes navigation reconciler writes before the next session observation', () => {
  const scope = fixture()
  const session = new ViewportSession('room')
  const geometry = () => ({ top: scope.scroller.scrollTop, height: 4000, client: 400 })
  const sources: string[] = []
  act(() => {
    scope.result.current.setScrollWriteObserver?.(write => {
      if (write.phase === 'after') {
        sources.push(write.source)
        session.recordProgrammaticWrite('room', 1000, geometry())
      }
    })
    scope.result.current.scrollToIndex(59, { align: 'center' })
    scope.result.current.setAutomaticScrollAdjustmentEnabled!(false)
  })
  session.recordProgrammaticWrite('room', 1000, geometry())
  const before = scope.scroller.scrollTop
  sources.length = 0
  scope.measure(41, 100)
  expect(scope.result.current.getTotalSize()).toBe(1680)
  act(() => {
    const callbacks = [...frames.entries()]
    for (const [id, callback] of callbacks) if (frames.delete(id)) callback(0)
  })
  expect(scope.scroller.scrollTop).toBe(before + 80)
  expect(sources).toContain('reconcile')
  expect(session.observeGeometry('room', geometry(), { now: 1020, controllerOwnsPixels: true })?.userDelta).toBe(0)
})

it('retires the selected index reconciler when the reader takes over', () => {
  const scope = fixture()
  act(() => {
    scope.result.current.retainMessage?.('row-59')
    scope.result.current.scrollToIndex(59, { align: 'center' })
    scope.result.current.setAutomaticScrollAdjustmentEnabled!(false)
    scope.scroller.scrollTop -= 50
    scope.result.current.retainMessage?.(null)
  })
  const userTop = scope.scroller.scrollTop
  scope.measure(41, 100)
  expect(scope.result.current.getTotalSize()).toBe(1680)
  act(() => {
    for (const [id, callback] of [...frames.entries()]) if (frames.delete(id)) callback(0)
  })
  expect(scope.scroller.scrollTop).toBe(userTop)
})


it('retires an entry on user takeover and allows a later explicit index navigation', () => {
  // PR #1727 updates TanStack, which also cancels stale targets itself now.
  // Own the application contract, not a negative control requiring its old snap-back bug.
  const scope = fixture({ count: 50, size: 100, client: 500, height: 5000 })
  const controller = new PositioningController(undefined, undefined,
    () => scope.result.current.cancelPendingScroll?.())
  const session = new ViewportSession('room')
  const geometry = () => ({ top: scope.scroller.scrollTop, height: scope.scroller.scrollHeight, client: 500 })
  const record = () => { session.recordProgrammaticWrite('room', 1000, geometry()) }
  const observe = () => {
    const movement = session.observeGeometry('room', geometry(), { now: 1000, controllerOwnsPixels: true })
    if (movement?.userDelta) controller.observeUserScroll('room', movement.userDelta, false)
  }
  let controllerFrame: (() => void) | undefined
  const adapter = new LiveEdgeBrowserAdapter({
    getScroller: () => scope.scroller,
    getVirtualizer: () => scope.result.current,
    getActiveConversationId: () => 'room',
    getWindowFacts: () => ({ hasRows: true, windowAtLiveEdge: true }),
    isLoadingOlder: () => false,
    beginLoop: () => ({
      schedule: callback => { controllerFrame = callback }, recordFrame() {},
      finish: () => { controllerFrame = undefined },
    }),
    setMeasuredAtBottom() {}, observeGeometry: observe, recordProgrammaticWrite: record,
    readRepaintMode: () => 'off', now: () => 1000,
  })
  act(() => {
    scope.result.current.setScrollWriteObserver?.(write => { if (write.phase === 'after') record() })
    scope.result.current.setAutomaticScrollAdjustmentEnabled?.(false)
    const request = controller.beginLiveEdgeEntry({
      conversationId: 'room',
      entryFacts: deriveEntryPositionFacts({ syncedLiveEdge: false, savedAnchor: null, savedOffsetPx: null }),
      executor: adapter.createExecutor({ trigger: 'new-message', rememberBottomIntent() {}, canRecenter: false }),
    })
    expect(request).not.toBeNull()
  })
  expect(scope.scroller.scrollTop).toBe(4500)
  expect(controllerFrame).toBeDefined()
  act(() => { scope.scroller.scrollTop = 1000; observe() })
  expect(controller.snapshot().active).toBeNull()
  expect(controllerFrame).toBeUndefined()
  scope.grow(100)
  scope.measure(0, 200)
  act(() => {
    for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(0)
  })
  expect(scope.scroller.scrollTop).toBe(1000)
  expect(getScrollShadowSnapshot().instrumentationErrors).toEqual([])

  act(() => scope.result.current.scrollToIndex(49, { align: 'end' }))
  expect(scope.scroller.scrollTop).toBe(4600)
  scope.grow(100)
  scope.measure(0, 300)
  act(() => {
    for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(0)
  })
  expect(scope.scroller.scrollTop).toBe(4700)
})

// FLM-219: cancellation leaves the reader's viewport intact without issuing or publishing
// another navigation write. FLM-231's boundary still publishes only writes that actually land.
it.each(['offset', 'index', 'mount'] as const)('keeps the viewport without publishing a cancelled %s write', command => {
  const scope = fixture()
  act(() => scope.result.current.scrollToOffset(800))
  const before = scope.result.current.getVirtualItems().map(row => row.key)
  const writer = vi.spyOn(scope.scroller, 'scrollTo')
  let cancelled = false
  const after = vi.fn()
  act(() => {
    scope.result.current.setScrollWriteObserver?.(write => {
      if (write.phase === 'after') { after(); return }
      if (cancelled) return
      cancelled = true
      scope.result.current.cancelPendingScroll?.()
      return false
    })
    if (command === 'offset') scope.result.current.scrollToOffset(200)
    else if (command === 'index') scope.result.current.scrollToIndex(5, { align: 'start' })
    else void scope.result.current.ensureMessageMounted('row-5')
  })
  expect(cancelled).toBe(true)
  expect(scope.scroller.scrollTop).toBe(800)
  expect(scope.result.current.getVirtualItems().map(row => row.key)).toEqual(before)
  expect(writer).not.toHaveBeenCalled()
  expect(after).not.toHaveBeenCalled()
  scope.measure(0, 100)
  act(() => {
    for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(0)
  })
  expect(scope.scroller.scrollTop).toBe(880)
  act(() => scope.result.current.scrollToOffset(200))
  expect(scope.scroller.scrollTop).toBe(200)
})

// Captain-approved FLM-231 F2: publish what the element actually did, at the accepted writer
// boundary. No synthetic/native scroll event is needed for offset, index or mounting writes.
it.each(['offset', 'index', 'mount'] as const)('re-windows the actual landed %s write without a scroll event', command => {
  const size = 100
  const scope = fixture({ size, height: 8000 })
  act(() => scope.result.current.scrollToOffset(800))
  const targetId = 'row-60'
  const destination = scope.result.current.getOffsetForMessageId(targetId)!
    - (scope.scroller.clientHeight - size) / 2
  const writer = vi.spyOn(scope.scroller, 'scrollTo')

  act(() => {
    if (command === 'offset') scope.result.current.scrollToOffset(destination)
    else if (command === 'index') scope.result.current.scrollToIndex(60, { align: 'center' })
    else void scope.result.current.ensureMessageMounted(targetId)
  })

  expect(writer).toHaveBeenCalledWith(expect.objectContaining({ top: destination }))
  expect(scope.scroller.scrollTop).toBe(destination)
  expect(scope.result.current.getVirtualItems().some(row => row.key === targetId)).toBe(true)
})

it('publishes the bounded index write when the spacer shrinks during the authority check', () => {
  const scope = fixture({ size: 100, height: 8000 })
  const originalMax = scope.scroller.scrollHeight - scope.scroller.clientHeight
  const writer = vi.spyOn(scope.scroller, 'scrollTo')
  act(() => {
    scope.result.current.setScrollWriteObserver?.(({ phase }) => {
      if (phase === 'before') scope.grow(-1000)
    })
    scope.result.current.scrollToIndex(79, { align: 'end' })
  })
  expect(writer).toHaveBeenCalledWith(expect.objectContaining({ top: originalMax }))
  // The element lands at the reduced range, not the destination decided before the shrink.
  const landed = scope.scroller.scrollHeight - scope.scroller.clientHeight
  expect(scope.scroller.scrollTop).toBe(landed)
  const visible = scope.result.current.getVirtualItems()
  expect(visible.some(row => row.start <= landed && row.start + row.size > landed)).toBe(true)
  expect(visible.some(row => row.key === 'row-79')).toBe(false)
})

it('does not publish the destination of a smooth index write before the animation reaches it', () => {
  const scope = fixture({ size: 100, height: 8000 })
  act(() => scope.result.current.scrollToOffset(800))
  const write = scope.scroller.scrollTo.bind(scope.scroller)
  scope.scroller.scrollTo = options => {
    const target = (options as ScrollToOptions).top ?? 0
    const start = scope.scroller.scrollTop
    // Model a real animation step: it moves on the next frame and reports its actual progress.
    requestAnimationFrame(() => {
      write({ top: (start + target) / 2 })
      scope.scroller.dispatchEvent(new Event('scroll'))
    })
  }
  act(() => scope.result.current.scrollToIndex(60, { align: 'center', behavior: 'smooth' }))
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-60')).toBe(false)
  paintFrame()
  const currentIndex = Math.floor(scope.scroller.scrollTop / 100)
  expect(scope.scroller.scrollTop).toBeGreaterThan(800)
  expect(scope.result.current.getVirtualItems().some(row => row.index === currentIndex)).toBe(true)
  expect(scope.result.current.getVirtualItems().some(row => row.key === 'row-60')).toBe(false)
})

it('still re-lands a navigation issued after a cancel as its rows measure', () => {
  const scope = fixture()
  act(() => {
    scope.result.current.setAutomaticScrollAdjustmentEnabled?.(false)
    scope.result.current.scrollToOffset(800)
    scope.result.current.cancelPendingScroll?.()
    scope.result.current.scrollToIndex(79, { align: 'end' })
  })
  const landed = scope.scroller.scrollTop
  scope.grow(100)
  scope.measure(0, 120)
  act(() => {
    for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(0)
  })
  expect(scope.scroller.scrollTop).toBe(landed + 100)
})
