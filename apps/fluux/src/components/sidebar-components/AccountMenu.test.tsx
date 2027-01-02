/**
 * The sidebar account row (FLM-508 layout B): one row opens one menu holding presence, the
 * status message, Profile, the former three-dot items and Log out. Ported from the UserMenu,
 * PresenceSelector and StatusOrPresence tests, whose rules still stand: console gating,
 * Escape closes only the overlay on top, degraded states surface after a grace delay, the
 * retry countdown ticks, and the healthy row ignores reconnect churn.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Profiler, useRef, useSyncExternalStore } from 'react'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { AccountMenu, DEGRADED_STATUS_GRACE_MS } from './AccountMenu'
import { setPlatformForTesting } from '@/platform'
import { EscapeModal } from '@/test-utils/escapeModal'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { useModalStore } from '@/stores/modalStore'

interface ConnState {
  status: string
  isVerifying: boolean
  reconnectTargetTime: number | null
  reconnectAttempt: number
  jid: string
  ownNickname: string
  ownAvatar: string | null
}

const initialState: ConnState = {
  status: 'online',
  isVerifying: false,
  reconnectTargetTime: null,
  reconnectAttempt: 0,
  jid: 'me@example.com',
  ownNickname: 'Mickaël',
  ownAvatar: null,
}

const store = {
  state: { ...initialState },
  listeners: new Set<() => void>(),
  setState(partial: Partial<ConnState>) {
    store.state = { ...store.state, ...partial }
    store.listeners.forEach((l) => l())
  },
  subscribe(listener: () => void) {
    store.listeners.add(listener)
    return () => store.listeners.delete(listener)
  },
}

let mobile = false
let consoleIsOpen = false
let presence = 'online'
let alerts: unknown[] = []
let statusMessage = ''
const toggleConsoleSpy = vi.fn()
const setPresence = vi.fn()
const cancelReconnect = vi.fn()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}|${JSON.stringify(opts)}` : key),
  }),
}))

vi.mock('@fluux/sdk/react', () => ({
  useConnectionStore: <T,>(selector: (s: ConnState) => T): T =>
    useSyncExternalStore(store.subscribe, () => selector(store.state)),
  useEventsStore: (selector: (s: { systemNotifications: unknown[] }) => unknown) =>
    selector({ systemNotifications: alerts }),
}))

vi.mock('@fluux/sdk', () => ({
  useConsole: () => ({ toggle: toggleConsoleSpy, isOpen: consoleIsOpen }),
  useXMPP: () => ({ client: { cancelReconnect } }),
  usePresence: () => ({ presenceStatus: presence, statusMessage, setPresence }),
  getLocalPart: (jid: string) => jid.split('@')[0],
}))

vi.mock('@/hooks', () => ({
  useClickOutside: () => {},
  useIsMobileWeb: () => mobile,
  useAnchoredMenu: () => ({
    triggerRef: useRef(null),
    menuRef: useRef(null),
    position: { x: 0, y: 0 },
  }),
}))

vi.mock('../Avatar', () => ({ Avatar: () => null }))
vi.mock('../Tooltip', () => ({
  Tooltip: ({ children, content }: { children: React.ReactNode; content: string }) => <div data-tooltip={content}>{children}</div>,
}))

const row = () => screen.getByTestId('account-row')

/** The main page: help and About, presence, status message, then the account actions. */
function expectAccountMenuOrder(menu: HTMLElement) {
  const { getByRole } = within(menu)
  expect(Array.from(menu.querySelectorAll('button, a[href], input'))).toEqual([
    getByRole('menuitem', { name: 'menu.helpAndInfo' }),
    getByRole('menuitem', { name: 'menu.about' }),
    getByRole('menuitemradio', { name: 'presence.online' }),
    getByRole('menuitemradio', { name: 'presence.away' }),
    getByRole('menuitemradio', { name: 'presence.dnd' }),
    getByRole('textbox', { name: 'presence.statusMessage' }),
    getByRole('button', { name: 'common.save' }),
    getByRole('button', { name: 'common.clear' }),
    getByRole('menuitem', { name: 'sidebar.viewProfile' }),
    getByRole('menuitem', { name: 'menu.logOut' }),
  ])
}

/** The help items, in a flyout on desktop and on the sheet's second page on a phone. */
function expectHelpItemsOrder(
  menu: HTMLElement,
  { onPhone, advanced, narrowDesktop = false }: { onPhone: boolean; advanced: boolean; narrowDesktop?: boolean },
) {
  const { getByRole } = within(menu)
  expect(Array.from(menu.querySelectorAll('button, a[href], input'))).toEqual([
    ...(onPhone ? [getByRole('menuitem', { name: 'common.back' })] : []),
    getByRole('menuitem', { name: 'menu.whatsNew' }),
    ...(onPhone && !narrowDesktop ? [] : [getByRole('menuitem', { name: 'menu.keyboardShortcuts' })]),
    getByRole('menuitem', { name: 'menu.reportIssue' }),
    ...((!onPhone || narrowDesktop) && advanced ? [getByRole('menuitem', { name: 'menu.showConsole' })] : []),
  ])
}

const helpRow = () => screen.getByRole('menuitem', { name: 'menu.helpAndInfo' })
const helpFlyout = () => screen.getByRole('menu', { name: 'menu.helpAndInfo' })
const openHelp = () => fireEvent.click(helpRow(), { detail: 1 })

beforeEach(() => {
  mobile = false
  consoleIsOpen = false
  presence = 'online'
  alerts = []
  statusMessage = ''
  store.state = { ...initialState }
  toggleConsoleSpy.mockClear()
  setPresence.mockClear()
  cancelReconnect.mockClear()
  useAdvancedModeStore.setState({ advancedMode: false })
  useModalStore.getState().closeAll()
})

describe('AccountMenu row and menu', () => {
  it('is one button with name and status and a spoken label, and no separate three-dot button', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(row()).toHaveAccessibleName('Mickaël, presence.online')
    expect(row()).toHaveAttribute('aria-haspopup', 'menu')
    expect(row()).toHaveAttribute('aria-expanded', 'false')
    expect(row().textContent).toContain('Mickaël')
    expect(row().textContent).toContain('presence.online')
  })

  it('shows the status message in place of the presence label', () => {
    statusMessage = 'In a meeting'
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(row().textContent).toContain('In a meeting')
    expect(row()).toHaveAccessibleName('Mickaël, In a meeting')
  })

  it('opens one menu with a single help row first and the profile beside log out', () => {
    statusMessage = 'In a meeting'
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    expectAccountMenuOrder(screen.getByRole('menu'))
    expect(helpRow()).toHaveAttribute('aria-haspopup', 'menu')
    expect(helpRow()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('menu.whatsNew')).not.toBeInTheDocument()
  })

  it.each([false, true])('opens the help flyout with its items in order, console only with advanced mode (advanced %s)', (advanced) => {
    useAdvancedModeStore.getState().setAdvancedMode(advanced)
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    openHelp()
    expect(helpRow()).toHaveAttribute('aria-expanded', 'true')
    expectHelpItemsOrder(helpFlyout(), { onPhone: false, advanced })
  })

  it('opens the help flyout when the pointer reaches the row and closes it when the pointer moves to another row', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    fireEvent.mouseEnter(helpRow())
    expect(helpFlyout()).toBeInTheDocument()
    fireEvent.mouseOver(screen.getByRole('menuitem', { name: 'menu.logOut' }))
    expect(screen.queryByRole('menu', { name: 'menu.helpAndInfo' })).not.toBeInTheDocument()
  })

  it.each(['Enter', ' ', 'ArrowRight'])('opens the help flyout from the keyboard with %j and focuses its first item', async (key) => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    helpRow().focus()
    fireEvent.keyDown(helpRow(), { key })
    // No frame wait: an immediate next key must already find focus inside the flyout.
    expect(document.activeElement).toBe(within(helpFlyout()).getByRole('menuitem', { name: 'menu.whatsNew' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(helpRow())
  })

  it('swaps the opening and closing arrows in a right-to-left script', () => {
    render(<div dir="rtl" style={{ direction: 'rtl' }}><AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} /></div>)
    fireEvent.click(row())
    helpRow().focus()
    fireEvent.keyDown(helpRow(), { key: 'ArrowRight' })
    expect(screen.queryByRole('menu', { name: 'menu.helpAndInfo' })).not.toBeInTheDocument()
    fireEvent.keyDown(helpRow(), { key: 'ArrowLeft' })
    const first = within(helpFlyout()).getByRole('menuitem', { name: 'menu.whatsNew' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'ArrowLeft' })
    expect(helpFlyout()).toBeInTheDocument()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    expect(screen.queryByRole('menu', { name: 'menu.helpAndInfo' })).not.toBeInTheDocument()
    expect(document.activeElement).toBe(helpRow())
  })

  it('hands focus back to the help row when pointer movement dismisses a flyout that owns it', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    fireEvent.keyDown(helpRow(), { key: 'Enter' })
    expect(helpFlyout().contains(document.activeElement)).toBe(true)
    fireEvent.mouseOver(screen.getByRole('menuitem', { name: 'menu.logOut' }))
    expect(screen.queryByRole('menu', { name: 'menu.helpAndInfo' })).not.toBeInTheDocument()
    expect(document.activeElement).toBe(helpRow())
  })

  it('walks the flyout with the arrow keys, closes it with ArrowLeft and keeps the menu open', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    fireEvent.keyDown(helpRow(), { key: 'ArrowRight' })
    const [first, , last] = within(helpFlyout()).getAllByRole('menuitem')
    fireEvent.keyDown(first, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(last, { key: 'Home' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'ArrowLeft' })
    expect(screen.queryByRole('menu', { name: 'menu.helpAndInfo' })).not.toBeInTheDocument()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(document.activeElement).toBe(helpRow())
  })

  it('closes only the flyout on the first Escape and the menu on the second', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    row().focus()
    fireEvent.click(row())
    openHelp()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: 'menu.helpAndInfo' })).not.toBeInTheDocument()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(document.activeElement).toBe(helpRow())
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(row())
  })

  /** jsdom has no layout: give the open menu a measured box, as the browser would. */
  const stubMenuBox = (left: number, width: number) =>
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isMenu = this.getAttribute('role') === 'menu' && this.getAttribute('aria-label') !== 'menu.helpAndInfo'
      const w = isMenu ? width : 0
      return { left: isMenu ? left : 0, right: isMenu ? left + w : 0, width: w, top: 0, bottom: 0, height: 0, x: left, y: 0, toJSON: () => ({}) }
    })

  describe('in a desktop window where a second panel fits on neither side of the menu', () => {
    const wide = window.innerWidth
    beforeEach(() => { statusMessage = 'In a meeting' })
    afterEach(() => {
      window.innerWidth = wide
      vi.restoreAllMocks()
    })

    it.each([
      ['a 360 px window', 360, 0, 256],
      ['150% text in a 768 px window', 768, 65, 384],
    ])('shows help and info as a second page of the same menu, with Back first, and no flyout (%s)', (_name, innerWidth, left, width) => {
      window.innerWidth = innerWidth
      stubMenuBox(left, width)
      useAdvancedModeStore.getState().setAdvancedMode(true)
      render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
      fireEvent.click(row())
      fireEvent.mouseEnter(helpRow())
      expect(screen.getAllByRole('menu')).toHaveLength(1)
      fireEvent.click(helpRow())
      expect(screen.getAllByRole('menu')).toHaveLength(1)
      // Shortcuts and console stay on desktop; only the page differs from a wide window.
      expectHelpItemsOrder(helpFlyout(), { onPhone: true, advanced: true, narrowDesktop: true })
      expect(document.activeElement).toBe(within(helpFlyout()).getByRole('menuitem', { name: 'common.back' }))
      fireEvent.click(within(helpFlyout()).getByRole('menuitem', { name: 'common.back' }))
      expectAccountMenuOrder(screen.getByRole('menu'))
      expect(document.activeElement).toBe(helpRow())
    })

    it('keeps the flyout when the same 384 px panels do fit side by side', () => {
      window.innerWidth = 1280
      stubMenuBox(65, 384)
      render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
      fireEvent.click(row())
      fireEvent.click(helpRow())
      expect(screen.getAllByRole('menu')).toHaveLength(2)
    })

    it('goes back from the help page with Escape or the closing arrow, keeping the menu open', () => {
      window.innerWidth = 360
      stubMenuBox(0, 256)
      render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
      row().focus()
      fireEvent.click(row())
      fireEvent.keyDown(helpRow(), { key: 'Enter' })
      expect(document.activeElement).toBe(within(helpFlyout()).getByRole('menuitem', { name: 'common.back' }))
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
      expectAccountMenuOrder(screen.getByRole('menu'))
      expect(document.activeElement).toBe(helpRow())
      fireEvent.click(helpRow())
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expectAccountMenuOrder(screen.getByRole('menu'))
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it('uses the right-to-left closing arrow on the Back page too', () => {
      window.innerWidth = 360
      stubMenuBox(0, 256)
      render(<div dir="rtl" style={{ direction: 'rtl' }}><AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} /></div>)
      fireEvent.click(row())
      fireEvent.keyDown(helpRow(), { key: 'ArrowLeft' })
      const back = within(helpFlyout()).getByRole('menuitem', { name: 'common.back' })
      expect(document.activeElement).toBe(back)
      fireEvent.keyDown(back, { key: 'ArrowLeft' })
      expect(helpFlyout()).toBeInTheDocument()
      fireEvent.keyDown(back, { key: 'ArrowRight' })
      expectAccountMenuOrder(screen.getByRole('menu'))
    })

    it('hands focus to the replacement list when a resize swaps the flyout and the page', () => {
      window.innerWidth = 1280
      const spy = stubMenuBox(65, 256)
      render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
      fireEvent.click(row())
      fireEvent.keyDown(helpRow(), { key: 'Enter' })
      const item = within(helpFlyout()).getByRole('menuitem', { name: 'menu.whatsNew' })
      expect(document.activeElement).toBe(item)
      // Narrow the window: the flyout item unmounts, the Back row takes focus.
      spy.mockRestore()
      window.innerWidth = 360
      stubMenuBox(0, 256)
      act(() => { window.dispatchEvent(new Event('resize')) })
      expect(document.activeElement).toBe(within(helpFlyout()).getByRole('menuitem', { name: 'common.back' }))
      // Widen again: the Back row unmounts, the flyout's first item takes focus.
      vi.restoreAllMocks()
      window.innerWidth = 1280
      stubMenuBox(65, 256)
      act(() => { window.dispatchEvent(new Event('resize')) })
      expect(document.activeElement).toBe(within(helpFlyout()).getByRole('menuitem', { name: 'menu.whatsNew' }))
    })
  })

  it.each(['Enter', ' ', 'ArrowRight'])('focuses the flyout when %j reaches a row whose flyout hover already opened', (key) => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    helpRow().focus()
    fireEvent.mouseEnter(helpRow())
    expect(document.activeElement).toBe(helpRow())
    fireEvent.keyDown(helpRow(), { key })
    expect(document.activeElement).toBe(within(helpFlyout()).getByRole('menuitem', { name: 'menu.whatsNew' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
    expect(screen.queryByRole('menu', { name: 'menu.helpAndInfo' })).not.toBeInTheDocument()
    expect(document.activeElement).toBe(helpRow())
  })

  // Review: an activation delivered as a click alone, as assistive technology sends it.
  it.each([false, true])('focuses the flyout on a click with no pointer behind it (hover first %s)', (hoverFirst) => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    helpRow().focus()
    if (hoverFirst) fireEvent.mouseEnter(helpRow())
    fireEvent.click(helpRow(), { detail: 0 })
    expect(document.activeElement).toBe(within(helpFlyout()).getByRole('menuitem', { name: 'menu.whatsNew' }))
  })

  it('leaves focus on the row for a pointer click', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    helpRow().focus()
    fireEvent.click(helpRow(), { detail: 1 })
    expect(helpFlyout()).toBeInTheDocument()
    expect(document.activeElement).toBe(helpRow())
  })

  it('runs a help item from the flyout and closes the whole menu', () => {
    useAdvancedModeStore.getState().setAdvancedMode(true)
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    openHelp()
    fireEvent.click(within(helpFlyout()).getByRole('menuitem', { name: 'menu.showConsole' }))
    expect(toggleConsoleSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('marks Report an issue as an outside link', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    openHelp()
    const link = within(helpFlyout()).getByRole('menuitem', { name: 'menu.reportIssue' })
    expect(link).toHaveAttribute('target', '_blank')
    expect(link.querySelector('svg.lucide-external-link')).not.toBeNull()
  })

  it('hands What\'s New to the dialog host and leaves the account row as opener', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    openHelp()
    fireEvent.click(within(helpFlyout()).getByRole('menuitem', { name: 'menu.whatsNew' }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(row()).toHaveFocus()
    expect(useModalStore.getState().changelog).toBe(true)
  })

  it('opens when the Alt+Y shortcut opens the presence menu', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    act(() => useModalStore.getState().toggle('presenceMenu'))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(row()).toHaveAttribute('aria-expanded', 'true')
  })

  it('moves focus into the menu on the current presence, walks it with the arrow keys, and Escape returns focus to the row', async () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    row().focus()
    fireEvent.click(row())
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))) })
    const [online, away] = screen.getAllByRole('menuitemradio')
    expect(document.activeElement).toBe(online)
    fireEvent.keyDown(online, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(away)
    fireEvent.keyDown(away, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(online)
    fireEvent.keyDown(online, { key: 'ArrowUp' })
    const about = screen.getByRole('menuitem', { name: 'menu.about' })
    expect(about).toHaveFocus()
    fireEvent.keyDown(about, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(helpRow())
    fireEvent.keyDown(helpRow(), { key: 'End' })
    const logOut = screen.getByRole('menuitem', { name: 'menu.logOut' })
    expect(document.activeElement).toBe(logOut)
    fireEvent.keyDown(logOut, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'sidebar.viewProfile' }))
    fireEvent.keyDown(logOut, { key: 'Home' })
    expect(document.activeElement).toBe(helpRow())
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(row())
  })

  it('sets presence from a menu item, keeping the status message, then closes', () => {
    statusMessage = 'Busy'
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'presence.away' }))
    expect(setPresence).toHaveBeenCalledWith('away', 'Busy')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('saves a trimmed status message', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    fireEvent.change(screen.getByLabelText('presence.statusMessage'), { target: { value: '  Lunch ' } })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
    expect(setPresence).toHaveBeenCalledWith('online', 'Lunch')
  })

  it('opens the profile from the menu', () => {
    const onOpenProfile = vi.fn()
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={onOpenProfile} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.viewProfile' }))
    expect(onOpenProfile).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('requires fresh consent to remove the OMEMO device and keys at logout', () => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    try {
      const onLogout = vi.fn()
      render(<AccountMenu onLogout={onLogout} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
      const open = () => {
        fireEvent.click(row())
        fireEvent.click(screen.getByRole('menuitem', { name: 'menu.logOut' }))
      }
      open()
      const clean = screen.getByLabelText('menu.cleanLocalData')
      if (!(clean as HTMLInputElement).checked) fireEvent.click(clean)
      expect(screen.getByText('menu.omemoCacheWarning')).toBeInTheDocument()
      const remove = () => screen.getByLabelText('menu.removeOmemoDevice')
      expect(remove()).not.toBeChecked()
      fireEvent.click(remove())
      expect(screen.getByText('settings.encryption.omemo.eraseWarning')).toBeInTheDocument()
      fireEvent.click(clean)
      expect(screen.queryByLabelText('menu.removeOmemoDevice')).toBeNull()
      fireEvent.click(clean)
      expect(remove()).not.toBeChecked()
      fireEvent.click(remove())
      fireEvent.click(screen.getByRole('button', { name: 'menu.disconnect' }))
      expect(onLogout).toHaveBeenCalledWith(true, true)
    } finally { restore() }
  })

  it('logs out only after confirming', () => {
    const onLogout = vi.fn()
    render(<AccountMenu onLogout={onLogout} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    fireEvent.click(screen.getByRole('menuitem', { name: 'menu.logOut' }))
    expect(onLogout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'menu.disconnect' }))
    expect(onLogout).toHaveBeenCalledTimes(1)
  })

  it('opens as a bottom sheet on a phone whose help row opens a second page without console and shortcuts', () => {
    mobile = true
    statusMessage = 'In a meeting'
    useAdvancedModeStore.getState().setAdvancedMode(true)
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    const sheet = () => within(screen.getByRole('dialog'))
    expectAccountMenuOrder(sheet().getByRole('menu'))
    fireEvent.click(sheet().getByRole('menuitem', { name: 'menu.helpAndInfo' }))
    expectHelpItemsOrder(sheet().getByRole('menu', { name: 'menu.helpAndInfo' }), { onPhone: true, advanced: true })
    expect(document.activeElement).toBe(sheet().getByRole('menuitem', { name: 'common.back' }))
    fireEvent.click(sheet().getByRole('menuitem', { name: 'common.back' }))
    expectAccountMenuOrder(sheet().getByRole('menu'))
    expect(document.activeElement).toBe(sheet().getByRole('menuitem', { name: 'menu.helpAndInfo' }))
  })

  it('reopens the phone sheet on its main page after closing from the help page', () => {
    mobile = true
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    fireEvent.click(helpRow())
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(row())
    expect(within(screen.getByRole('dialog')).getByRole('menuitem', { name: 'menu.helpAndInfo' })).toBeInTheDocument()
  })
})

describe('AccountMenu disclosure and phone sheet keys', () => {
  it('discloses the full name and status in the row tooltip', () => {
    statusMessage = 'A very long status message that the row truncates'
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(row().parentElement).toHaveAttribute('data-tooltip', 'Mickaël · A very long status message that the row truncates')
  })

  it.each([true, false])('wraps Tab at both ends of the real phone sheet once (online: %s)', async (online) => {
    mobile = true
    store.state = { ...store.state, status: online ? 'online' : 'reconnecting' }
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))) })
    const sheet = screen.getByRole('dialog')
    const items = Array.from(sheet.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled)'))
    const last = items[items.length - 1]
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(items[0], { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
  })
})

describe('AccountMenu disclosure follows the displayed status', () => {
  const tip = () => row().parentElement
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('carries the retry countdown into tooltip and spoken name', () => {
    store.setState({ status: 'reconnecting', reconnectTargetTime: Date.now() + DEGRADED_STATUS_GRACE_MS + 5000, reconnectAttempt: 2 })
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    act(() => vi.advanceTimersByTime(DEGRADED_STATUS_GRACE_MS))
    expect(tip()?.getAttribute('data-tooltip')).toContain('status.reconnectingIn')
    expect(row().getAttribute('aria-label')).toContain('"attempt":2')
    expect(row().getAttribute('aria-label')).toContain(row().textContent!.split('Mickaël')[1])
  })

  it.each([
    ['error', 'status.connectionError'],
    ['disconnected', 'status.disconnected'],
  ])('says %s in tooltip and spoken name', (status, text) => {
    statusMessage = 'Custom'
    store.setState({ status })
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(tip()).toHaveAttribute('data-tooltip', `Mickaël · ${text}`)
    expect(row()).toHaveAccessibleName(`Mickaël, ${text}`)
  })

  it('says the persistent sign-in alert in tooltip and spoken name', () => {
    alerts = [{ type: 'auth-error', title: 'Sign-in expired', message: 'm' }]
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(tip()).toHaveAttribute('data-tooltip', 'Mickaël · Sign-in expired')
    expect(row()).toHaveAccessibleName('Mickaël, Sign-in expired')
  })
})

describe('AccountMenu console gating', () => {
  it('hides the console toggle when advanced mode is off and shows it when on', () => {
    const { unmount } = render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    openHelp()
    expect(screen.queryByText('menu.showConsole')).not.toBeInTheDocument()
    unmount()
    act(() => useModalStore.getState().close('presenceMenu'))
    useAdvancedModeStore.getState().setAdvancedMode(true)
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    fireEvent.click(row())
    openHelp()
    expect(screen.getByText('menu.showConsole')).toBeInTheDocument()
  })

  it('closes the console when advanced mode is turned off while it is open', () => {
    consoleIsOpen = true
    useAdvancedModeStore.getState().setAdvancedMode(true)
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(toggleConsoleSpy).not.toHaveBeenCalled()
    act(() => useAdvancedModeStore.getState().setAdvancedMode(false))
    expect(toggleConsoleSpy).toHaveBeenCalledTimes(1)
  })
})

// The captain's rulings on review R1 and R3: Escape closes the menu and goes no further,
// and with stacked overlays it closes only the one on top.
describe('AccountMenu Escape', () => {
  it('closes shortcut help opened over it first, then closes and consumes Escape', () => {
    const closeHelp = vi.fn()
    const windowKeydown = vi.fn()
    const Page = ({ help }: { help: boolean }) => (
      <>
        <AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />
        {help && <EscapeModal onClose={closeHelp} />}
      </>
    )
    const { rerender } = render(<Page help={false} />)
    fireEvent.click(row())
    rerender(<Page help />)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(closeHelp).toHaveBeenCalledTimes(1)
    expect(screen.getByText('menu.helpAndInfo')).toBeInTheDocument()
    rerender(<Page help={false} />)
    window.addEventListener('keydown', windowKeydown)
    try {
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(screen.queryByText('menu.helpAndInfo')).not.toBeInTheDocument()
      expect(windowKeydown).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', windowKeydown)
    }
  })
})

describe('AccountMenu connection states', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('keeps the presence line during the grace window, then shows the reconnect line', () => {
    store.setState({ status: 'reconnecting' })
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    act(() => vi.advanceTimersByTime(DEGRADED_STATUS_GRACE_MS - 500))
    expect(row().textContent).toContain('presence.online')
    expect(row().querySelector('.animate-spin')).toBeNull()
    act(() => vi.advanceTimersByTime(500))
    expect(row().querySelector('.animate-spin')).not.toBeNull()
    expect(row().textContent).toContain('status.reconnecting')
  })

  it('never flashes when the connection recovers within the grace window', () => {
    store.setState({ status: 'reconnecting' })
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    act(() => vi.advanceTimersByTime(DEGRADED_STATUS_GRACE_MS - 500))
    act(() => store.setState({ status: 'online' }))
    act(() => vi.advanceTimersByTime(10_000))
    expect(row().textContent).toContain('presence.online')
    expect(row().querySelector('.animate-spin')).toBeNull()
  })

  it('gives every flapping drop a full fresh grace window', () => {
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    act(() => store.setState({ status: 'reconnecting' }))
    act(() => vi.advanceTimersByTime(DEGRADED_STATUS_GRACE_MS - 200))
    act(() => store.setState({ status: 'online' }))
    act(() => store.setState({ status: 'reconnecting' }))
    act(() => vi.advanceTimersByTime(DEGRADED_STATUS_GRACE_MS - 200))
    expect(row().textContent).toContain('presence.online')
    act(() => vi.advanceTimersByTime(200))
    expect(row().textContent).toContain('status.reconnecting')
  })

  it('surfaces a stalled post-wake verification while status stays online', () => {
    store.setState({ isVerifying: true })
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(row().querySelector('.animate-spin')).toBeNull()
    act(() => vi.advanceTimersByTime(DEGRADED_STATUS_GRACE_MS))
    expect(row().textContent).toContain('status.verifying')
  })

  it.each([
    ['error', 'status.connectionError'],
    ['disconnected', 'status.disconnected'],
  ])('shows terminal state %s at once', (status, text) => {
    store.setState({ status })
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(row().textContent).toContain(text)
  })

  it('ticks the retry countdown each second and saturates at zero', () => {
    store.setState({ status: 'reconnecting', reconnectTargetTime: Date.now() + DEGRADED_STATUS_GRACE_MS + 5000, reconnectAttempt: 2 })
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    act(() => vi.advanceTimersByTime(DEGRADED_STATUS_GRACE_MS))
    expect(row().textContent).toContain('"seconds":5')
    expect(row().textContent).toContain('"attempt":2')
    act(() => vi.advanceTimersByTime(2000))
    expect(row().textContent).toContain('"seconds":3')
    act(() => vi.advanceTimersByTime(10_000))
    expect(row().textContent).toContain('"seconds":0')
  })

  it('offers Cancel reconnection beside the row, and keeps log out reachable with presence disabled', () => {
    store.setState({ status: 'reconnecting' })
    render(<AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'status.cancelReconnection' })).toBeNull()
    act(() => vi.advanceTimersByTime(DEGRADED_STATUS_GRACE_MS))
    fireEvent.click(screen.getByRole('button', { name: 'status.cancelReconnection' }))
    expect(cancelReconnect).toHaveBeenCalledTimes(1)
    fireEvent.click(row())
    for (const radio of screen.getAllByRole('menuitemradio')) expect(radio).toBeDisabled()
    expect(screen.getByRole('menuitem', { name: 'menu.logOut' })).toBeEnabled()
  })

  it('ignores reconnect-metadata churn while healthy', () => {
    let commits = 0
    render(
      <Profiler id="row" onRender={() => commits++}>
        <AccountMenu onLogout={vi.fn()} onOpenProfile={vi.fn()} onOpenAbout={vi.fn()} />
      </Profiler>,
    )
    const baseline = commits
    act(() => store.setState({ reconnectTargetTime: Date.now() + 5000, reconnectAttempt: 1 }))
    act(() => store.setState({ reconnectTargetTime: null, reconnectAttempt: 0 }))
    expect(commits).toBe(baseline)
  })
})
