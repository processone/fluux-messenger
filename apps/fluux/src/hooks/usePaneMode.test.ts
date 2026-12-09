import { afterEach, describe, expect, it, vi } from 'vitest'
import { installPaneMode, resolvePaneMode, uninstallPaneMode, type PaneInputs, type PaneMode } from './usePaneMode'

// FLM-1179 answer D: two panes when the width between the notch margins holds the rail, the list
// (13.65 rem) and 26 rem of conversation; otherwise the list slides over the conversation.
// Thresholds worked out by hand: 56 + (13.65 + 26) * rem = 730.05 px at 17 px, 809.35 at 19, 967.95 at 23.
const landscapePhone = (usable: number, rem: number): PaneInputs => ({
  width: usable + 2 * 50, height: 390, insetLeft: 50, insetRight: 50, rem,
  touch: true, desktopShell: false, folded: false,
})

// Usable widths of the plan's phones: Pro Max, Air, Plus-size, 6.3-inch, 14 Pro/15/16, 12-14 mini-size, 11 Pro, mini.
const usableWidths = [832, 814, 776, 750, 734, 724, 712, 706]
const expected: Record<number, PaneMode[]> = {
  17: ['two', 'two', 'two', 'two', 'two', 'slide-over', 'slide-over', 'slide-over'],
  19: ['two', 'two', 'slide-over', 'slide-over', 'slide-over', 'slide-over', 'slide-over', 'slide-over'],
  23: ['slide-over', 'slide-over', 'slide-over', 'slide-over', 'slide-over', 'slide-over', 'slide-over', 'slide-over'],
}

describe('resolvePaneMode on a landscape touch screen', () => {
  for (const rem of [17, 19, 23]) {
    it(`decides each phone's panes at ${rem} px text`, () => {
      expect(usableWidths.map((w) => resolvePaneMode(landscapePhone(w, rem)))).toEqual(expected[rem])
    })
  }

  it('counts the notch margins: one 844 px window is two panes at 47 px margins and a slide-over at 60 px', () => {
    const window844 = { ...landscapePhone(844, 17), width: 844, height: 390 }
    expect(resolvePaneMode({ ...window844, insetLeft: 0, insetRight: 0 })).toBe('two')
    expect(resolvePaneMode({ ...window844, insetLeft: 47, insetRight: 47 })).toBe('two')
    expect(resolvePaneMode({ ...window844, insetLeft: 60, insetRight: 60 })).toBe('slide-over')
  })
})

describe('resolvePaneMode where the landscape rule does not apply', () => {
  const base = landscapePhone(750, 17)
  it('keeps the 768 px rule for a mouse, whatever the height', () => {
    expect(resolvePaneMode({ ...base, touch: false, width: 700 })).toBe('one')
    expect(resolvePaneMode({ ...base, touch: false, width: 768 })).toBe('two')
  })
  it('keeps the 768 px rule in the desktop shell', () => {
    expect(resolvePaneMode({ ...base, desktopShell: true, width: 700 })).toBe('one')
  })
  it('keeps the 768 px rule in portrait, even when the keyboard leaves under 500 px', () => {
    expect(resolvePaneMode({ ...base, width: 390, height: 420, insetLeft: 0, insetRight: 0 })).toBe('one')
  })
  it('keeps the 768 px rule for a tablet at 500 px or taller', () => {
    expect(resolvePaneMode({ ...base, width: 700, height: 500 })).toBe('one')
    expect(resolvePaneMode({ ...base, width: 1024, height: 744, insetLeft: 0, insetRight: 0 })).toBe('two')
  })
  it('keeps the fold layout of a half-open foldable', () => {
    expect(resolvePaneMode({ ...base, folded: true, width: 951, height: 450 })).toBe('two')
  })
})

describe('installPaneMode', () => {
  afterEach(() => uninstallPaneMode())

  it('marks <html> and follows the window', () => {
    Object.defineProperty(window, 'innerWidth', { value: 500, writable: true, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 800, writable: true, configurable: true })
    installPaneMode()
    expect(document.documentElement.dataset.panes).toBe('one')
    expect(document.documentElement.dataset.compactLandscape).toBeUndefined()

    window.innerWidth = 1000
    window.dispatchEvent(new Event('resize'))
    expect(document.documentElement.dataset.panes).toBe('two')
  })

  // Batch #2224: on Linux WebKit, Playwright's setViewportSize reached the 768 px media query
  // but not the window's resize event, so the mode stayed 'two' at 320 px.
  it('follows a width media-query change when no resize event arrives', () => {
    const listeners: Array<() => void> = []
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: (_: string, fn: () => void) => { if (query === '(min-width: 768px)') listeners.push(fn) },
      removeEventListener: () => {},
    }))
    try {
      Object.defineProperty(window, 'innerWidth', { value: 1000, writable: true, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 800, writable: true, configurable: true })
      installPaneMode()
      expect(document.documentElement.dataset.panes).toBe('two')

      expect(listeners.length).toBeGreaterThan(0)
      window.innerWidth = 320
      listeners.forEach((fn) => fn())
      expect(document.documentElement.dataset.panes).toBe('one')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // Review of the batch repair: pinch zoom changes innerWidth on iOS without a window resize,
  // and must not switch the layout.
  it('keeps its layout while the visual viewport is zoomed', () => {
    const handlers: Array<() => void> = []
    const viewport = { scale: 2, addEventListener: (_: string, fn: () => void) => { handlers.push(fn) }, removeEventListener: () => {} }
    Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true })
    try {
      Object.defineProperty(window, 'innerWidth', { value: 1000, writable: true, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 800, writable: true, configurable: true })
      installPaneMode()
      window.innerWidth = 500
      handlers.forEach((fn) => fn())
      expect(document.documentElement.dataset.panes).toBe('two')

      viewport.scale = 1
      handlers.forEach((fn) => fn())
      expect(document.documentElement.dataset.panes).toBe('one')
    } finally {
      Object.defineProperty(window, 'visualViewport', { value: undefined, configurable: true })
    }
  })

  // Batch #2224 repair: Linux WebKit stayed on two panes at 320 px when the guard published
  // at scale 1 only; the likely cause is a scale below 1 while the window shrinks.
  it('follows a visual viewport resize reported below scale 1', () => {
    const handlers: Array<() => void> = []
    const viewport = { scale: 1, addEventListener: (_: string, fn: () => void) => { handlers.push(fn) }, removeEventListener: () => {} }
    Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true })
    try {
      Object.defineProperty(window, 'innerWidth', { value: 1000, writable: true, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 800, writable: true, configurable: true })
      installPaneMode()

      viewport.scale = 0.25
      window.innerWidth = 320
      handlers.forEach((fn) => fn())
      expect(document.documentElement.dataset.panes).toBe('one')
    } finally {
      Object.defineProperty(window, 'visualViewport', { value: undefined, configurable: true })
    }
  })
})
