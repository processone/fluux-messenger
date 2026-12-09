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

  // Batch #2224: on Linux WebKit the script-set <html data-panes> lagged seconds behind a window
  // resize. The mode follows the same width media query as the style sheet, and its changes.
  it('follows the width media query with no resize event, whatever innerWidth still reads', () => {
    const listeners: Array<() => void> = []
    let wide = true
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() { return query === '(min-width: 768px)' && wide },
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
      wide = false
      listeners.forEach((fn) => fn())
      expect(document.documentElement.dataset.panes).toBe('one')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
