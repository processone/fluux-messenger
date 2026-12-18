/**
 * Pinned conversations in the app bar (docs/APP_BAR.md): where the chips sit, where they do
 * not show, and how much of the bar stays free. Intent: the approved plan for pinned shortcuts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useStore } from 'zustand'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { pinnedStore, chatStore, roomStore, rosterStore } from '@fluux/sdk'
import { setPlatformForTesting } from '@/platform'
import { setCustomWindowChromeForTesting } from '@/platform/windowChrome'

vi.mock('@fluux/sdk', async (importOriginal) => await importOriginal<typeof import('@fluux/sdk')>())
vi.mock('@fluux/sdk/react', async () => {
  const sdk = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
  return {
    usePinnedStore: (sel: (s: never) => unknown) => useStore(sdk.pinnedStore, sel as never),
    useChatStore: (sel: (s: never) => unknown) => useStore(sdk.chatStore, sel as never),
    useConnectionStore: (sel: (s: never) => unknown) => useStore(sdk.connectionStore, sel as never),
    useRoomStore: (sel: (s: never) => unknown) => useStore(sdk.roomStore, sel as never),
    useRosterStore: (sel: (s: never) => unknown) => useStore(sdk.rosterStore, sel as never),
  }
})
vi.mock('./Avatar', () => ({ Avatar: () => null }))
vi.mock('./RoomAvatar', () => ({ RoomAvatar: () => null }))
let mockIsDesktop = true
vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => mockIsDesktop }))
vi.mock('@/hooks/useHasHover', () => ({ useHasHover: () => true, hasHover: () => true }))
vi.mock('@/hooks/useFullscreen', () => ({ useFullscreen: () => false }))
vi.mock('@/stores/modalStore', () => ({
  useModalStore: (selector: (s: { toggle: () => void }) => unknown) => selector({ toggle: () => {} }),
}))
const setTitle = vi.fn(async (_title: string) => {})
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ setTitle, startDragging: async () => {}, toggleMaximize: async () => {} }),
}))

import { AppBar } from './AppBar'
import { WINDOW_CONTROLS_WIDTH } from './WindowControls'
import { ARROWS_WIDTH, BAR_ITEM_GAP, MIN_DRAGGABLE_PX, PALETTE_PILL_WIDTH, CHIP_GAP, estimateChipWidth, MORE_BUTTON_WIDTH } from '@/utils/pinnedBar'

let restorePlatform: (() => void) | undefined
const usePlatform = (shell: 'desktop' | 'web', os: 'macos' | 'windows' | 'linux' = 'macos') => {
  restorePlatform?.()
  restorePlatform = setPlatformForTesting({ shell, os })
}

const NAMES = ['Emma Wilson', 'Team Chat', 'Sophia Chen', 'Design', 'James Brown', 'Board', 'Ops room', 'Alice Lee', 'Maya Ortiz', 'Release']
const jids = NAMES.map((_, i) => `pin${i}@example.com`)

function pinAll(count = NAMES.length) {
  chatStore.setState({ conversations: new Map(jids.map((jid, i) => [jid, { id: jid, name: NAMES[i], type: 'chat', unreadCount: 0 }])) as never })
  pinnedStore.setState({ pins: jids.slice(0, count).map((jid) => ({ jid, kind: 'chat' as const })) })
}
const chipJids = () => Array.from(document.querySelectorAll('[data-testid="pinned-chips"] button[data-pin-jid]')).map((b) => b.getAttribute('data-pin-jid'))

const rect = (width: number) => ({ width, height: 40, left: 0, right: width, top: 0, bottom: 40, x: 0, y: 0, toJSON: () => ({}) })
/** Lays the bar out at `width`; the chip row measures what `chipRowWidth` says (zero in jsdom, which lays out nothing). */
function barWidth(width: number, chipRowWidth?: (row: HTMLElement) => number) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('window-drag-region')) return rect(width)
    if (chipRowWidth && this.getAttribute('data-testid') === 'pinned-chips') return rect(chipRowWidth(this))
    return rect(0)
  })
}
const open = vi.fn()
const renderBar = () => render(<MemoryRouter><AppBar onOpenPinned={open} /></MemoryRouter>)

beforeEach(() => {
  mockIsDesktop = true
  open.mockClear()
  localStorage.clear()
  pinnedStore.getState().reset()
  chatStore.setState({ conversations: new Map(), activeConversationId: null })
  roomStore.setState({ rooms: new Map(), activeRoomJid: null })
  rosterStore.setState({ contacts: new Map() })
  usePlatform('web')
  window.history.replaceState(null, '')
})
afterEach(() => {
  restorePlatform?.()
  restorePlatform = undefined
  vi.restoreAllMocks()
})

describe('AppBar pinned conversations', () => {
  it('puts the chips right after back and forward, before the command palette', () => {
    pinAll(2)
    renderBar()
    const forward = screen.getByRole('button', { name: 'Forward' })
    const first = document.querySelector(`[data-pin-jid="${jids[0]}"]`)!
    const palette = screen.getByRole('button', { name: 'Open command palette' })
    expect(forward.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(first.compareDocumentPosition(palette) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('opens a pin through the handler the layout provides', () => {
    pinAll(1)
    renderBar()
    fireEvent.click(document.querySelector(`[data-pin-jid="${jids[0]}"]`)!)
    expect(open).toHaveBeenCalledWith('messages', jids[0])
  })

  it('shows no chips, and no bar, on narrow web', () => {
    pinAll(2)
    mockIsDesktop = false
    const { container } = renderBar()
    expect(container).toBeEmptyDOMElement()
  })

  it('shows chips in the desktop app even in a narrow window', () => {
    usePlatform('desktop')
    mockIsDesktop = false
    pinAll(2)
    renderBar()
    expect(chipJids()).toEqual([jids[0], jids[1]])
  })

  it('shows no pin group when nothing is pinned', () => {
    renderBar()
    expect(screen.queryByTestId('pinned-chips')).toBeNull()
  })

  describe('keeping the bar draggable', () => {
    const cases: Array<[string, 'desktop' | 'web', 'macos' | 'windows' | 'linux', number, number, boolean]> = [
      ['macOS app, 1,280 px', 'desktop', 'macos', 1280, 84, true],
      ['macOS app, 900 px', 'desktop', 'macos', 900, 84, true],
      ['Linux app, 700 px', 'desktop', 'linux', 700, 8, true],
      ['web, 1,100 px', 'web', 'linux', 1100, 8, true],
    ]
    it.each(cases)('leaves at least 160 px free on %s', (_name, shell, os, width, inset, pill) => {
      usePlatform(shell, os)
      barWidth(width)
      pinAll()
      renderBar()
      const visible = chipJids().length
      const chipsWidth = Array.from({ length: visible }, (_, i) => estimateChipWidth(NAMES[i])).reduce((a, b) => a + b, 0)
        + CHIP_GAP * Math.max(0, visible - 1)
      const more = visible < NAMES.length ? MORE_BUTTON_WIDTH + CHIP_GAP : 0
      const free = width - inset - 8 - ARROWS_WIDTH - 2 * BAR_ITEM_GAP - chipsWidth - more - (pill ? PALETTE_PILL_WIDTH : 0)
      expect(free).toBeGreaterThanOrEqual(MIN_DRAGGABLE_PX)
      if (visible < NAMES.length) expect(document.querySelector('[data-pin-more]')).toHaveTextContent(`+${NAMES.length - visible}`)
    })

    // Intent: the plan's adverse case: in the narrowest macOS window (360 px) the 160 px cannot be kept,
    // so nothing but +N shows and the free width is reported, not claimed as 160.
    it('shows only +N in the 360 px macOS window, leaving 102 px between +N and the palette button', () => {
      usePlatform('desktop', 'macos')
      barWidth(360)
      pinAll()
      renderBar()
      expect(chipJids()).toEqual([])
      expect(document.querySelector('[data-pin-more]')).toHaveTextContent(`+${NAMES.length}`)
      // Traffic-light inset 84 + end padding 8 + arrows 58 + gap 8 + +N 40 + palette button 60 = 258 of 360.
      expect(360 - 84 - 8 - ARROWS_WIDTH - BAR_ITEM_GAP - MORE_BUTTON_WIDTH - PALETTE_PILL_WIDTH).toBe(102)
    })

    it('folds more pins into +N when the window narrows', () => {
      usePlatform('desktop', 'macos')
      barWidth(1280)
      pinAll()
      const { unmount } = renderBar()
      const wide = chipJids().length
      unmount()
      barWidth(800)
      renderBar()
      expect(chipJids().length).toBeLessThan(wide)
    })
  })

  describe('as the Windows title bar', () => {
    let restoreChrome: (() => void) | undefined
    beforeEach(() => {
      usePlatform('desktop', 'windows')
      restoreChrome = setCustomWindowChromeForTesting(true)
    })
    afterEach(() => restoreChrome?.())

    // Unmounting the native title owner resets the OS title to the bare app name.
    it('keeps the native title and no caption while pins appear, overflow and are removed', async () => {
      let resizeBar: (() => void) | undefined
      vi.stubGlobal('ResizeObserver', class {
        constructor(private readonly callback: () => void) {}
        observe(element: Element) {
          if (element.classList.contains('window-drag-region')) resizeBar = this.callback
        }
        disconnect() {}
      })
      try {
        setTitle.mockClear()
        barWidth(1000)
        pinAll(2)
        const pins = pinnedStore.getState().pins
        pinnedStore.setState({ pins: [] })
        chatStore.setState({ activeConversationId: jids[0] })
        const { container } = renderBar()
        const bar = container.firstElementChild!
        const expectNoCaption = () => {
          const pinRow = screen.queryByTestId('pinned-chips')
          const textOutsidePins = Array.from(bar.childNodes)
            .filter((node) => node !== pinRow)
            .map((node) => node.textContent)
            .join('')
          expect(textOutsidePins).not.toContain('Fluux Messenger')
          expect(textOutsidePins).not.toContain('Emma Wilson')
        }
        await waitFor(() => expect(setTitle).toHaveBeenLastCalledWith('Fluux Messenger — Emma Wilson'))
        setTitle.mockClear()

        await act(async () => pinnedStore.setState({ pins }))
        expect(chipJids()).toEqual(jids.slice(0, 2))
        expectNoCaption()
        expect(bar).toHaveStyle({ paddingInlineEnd: `${WINDOW_CONTROLS_WIDTH}px` })

        barWidth(360)
        await act(async () => resizeBar?.())
        expect(chipJids()).toEqual([])
        expect(container.querySelector('[data-pin-more]')).toHaveTextContent('+2')
        expectNoCaption()

        await act(async () => pinnedStore.setState({ pins: [] }))
        expect(screen.queryByTestId('pinned-chips')).not.toBeInTheDocument()
        expectNoCaption()
        expect(setTitle).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('leaves 160 px for the drag area', () => {
      barWidth(1000)
      pinAll()
      renderBar()
      const visible = chipJids().length
      const chipsWidth = Array.from({ length: visible }, (_, i) => estimateChipWidth(NAMES[i])).reduce((a, b) => a + b, 0) + CHIP_GAP * Math.max(0, visible - 1)
      const more = visible < NAMES.length ? MORE_BUTTON_WIDTH + CHIP_GAP : 0
      expect(1000 - 8 - WINDOW_CONTROLS_WIDTH - ARROWS_WIDTH - 2 * BAR_ITEM_GAP - chipsWidth - more).toBeGreaterThanOrEqual(MIN_DRAGGABLE_PX)
    })
  })

  // Intent: a name wider than the estimate must not eat the 160 px drag area; measured overflow folds one more chip.
  it('folds another chip when the chips measure wider than estimated', () => {
    usePlatform('desktop', 'macos')
    barWidth(1280)
    pinAll()
    const { unmount } = renderBar()
    const estimated = chipJids().length
    unmount()
    barWidth(1280, (row) => row.querySelectorAll('[data-pin-jid]').length * 200)
    // jsdom has no layout engine to notify a resize: report one when an element is observed.
    vi.stubGlobal('ResizeObserver', class { cb: () => void; constructor(cb: () => void) { this.cb = cb } observe() { this.cb() } disconnect() {} unobserve() {} })
    renderBar()
    expect(chipJids().length).toBeLessThan(estimated)
    expect(document.querySelector('[data-pin-more]')).not.toBeNull()
    vi.unstubAllGlobals()
  })

  it('re-measures when the bar is resized', () => {
    usePlatform('desktop', 'macos')
    const observed: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { observed.push(cb) } observe() {} disconnect() {} unobserve() {} })
    barWidth(1400)
    pinAll()
    renderBar()
    const wide = chipJids().length
    barWidth(700)
    act(() => observed.forEach((cb) => cb()))
    expect(chipJids().length).toBeLessThan(wide)
    vi.unstubAllGlobals()
  })
})
