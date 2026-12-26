import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { renderHook } from '@testing-library/react'
import { BottomNav, useBottomNav } from './BottomNav'
import { setPlatformForTesting } from '@/platform'
import { useModalStore } from '@/stores/modalStore'

const paneMode = vi.hoisted(() => ({ value: 'one' as 'one' | 'two' | 'slide-over' }))
const LABELS: Record<string, string> = {
  'sidebar.chats': 'Chats', 'sidebar.rooms': 'Rooms', 'sidebar.search': 'Search', 'sidebar.saved': 'Saved',
  'sidebar.more': 'More', 'sidebar.contacts': 'Contacts', 'sidebar.settings': 'Settings', 'sidebar.admin': 'Admin',
  'sidebar.navigation': 'Main navigation',
}
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => LABELS[key] ?? key, i18n: { language: 'en' } }) }))
vi.mock('@/hooks/usePaneMode', () => ({ usePaneMode: () => paneMode.value }))

function renderNav(props: Partial<React.ComponentProps<typeof BottomNav>> = {}, path = '/messages') {
  const onNavigate = vi.fn()
  render(
    <MemoryRouter initialEntries={[path]}>
      <BottomNav onNavigate={onNavigate} isAdmin={false} unreadChats={false} roomTone="none" pendingRequests={0} {...props} />
    </MemoryRouter>,
  )
  return onNavigate
}

describe('BottomNav (FLM-757: thumb-friendly phone navigation, Saved in the bar)', () => {
  let restore: (() => void) | undefined
  afterEach(() => { restore?.(); restore = undefined; paneMode.value = 'one' })

  it('shows the five targets and marks the open section', () => {
    renderNav({}, '/saved')
    const labels = ['Chats', 'Rooms', 'Search', 'Saved', 'More']
    for (const l of labels) expect(screen.getByRole('button', { name: l })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Saved' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('button', { name: 'Chats' }).getAttribute('aria-current')).toBeNull()
  })

  it('navigates from a tab', () => {
    const onNavigate = renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'Rooms' }))
    expect(onNavigate).toHaveBeenCalledWith('rooms')
  })

  it('marks More current while Settings is open', () => {
    renderNav({}, '/settings/profile')
    expect(screen.getByRole('button', { name: 'More' }).getAttribute('aria-current')).toBe('page')
  })

  it('opens More with Contacts and Settings, and Admin only for administrators', () => {
    const onNavigate = renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(onNavigate).toHaveBeenCalledWith('settings')
    expect(screen.queryByTestId('more-sheet')).toBeNull()
  })

  it('lists Admin for administrators', () => {
    renderNav({ isAdmin: true })
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.getByRole('button', { name: 'Admin' })).toBeTruthy()
  })

  it('opens the account menu from the top row of More', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByTestId('more-account'))
    expect(useModalStore.getState().presenceMenu).toBe(true)
    useModalStore.getState().close('presenceMenu')
  })

  it('shows a red dot for unread chats, a neutral dot for quiet room activity and red for a mention', () => {
    renderNav({ unreadChats: true, roomTone: 'neutral', pendingRequests: 2 })
    const dot = (name: string) => screen.getByRole('button', { name }).querySelector('[data-testid="bottom-nav-dot"]')?.getAttribute('data-tone')
    expect(dot('Chats')).toBe('strong')
    expect(dot('Rooms')).toBe('neutral')
    expect(dot('More (2)')).toBe('strong')
    expect(dot('Search')).toBeUndefined()
  })

  it('shows no dot when nothing is pending, and a red one for a room mention', () => {
    const { unmount } = render(<div />)
    unmount()
    renderNav({ roomTone: 'accent' })
    expect(screen.getByRole('button', { name: 'Rooms' }).querySelector('[data-tone="strong"]')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Chats' }).querySelector('[data-testid="bottom-nav-dot"]')).toBeNull()
  })

  it('is used only on a native phone below the two-pane width', () => {
    restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    expect(renderHook(() => useBottomNav()).result.current).toBe(true)
    paneMode.value = 'two'
    expect(renderHook(() => useBottomNav()).result.current).toBe(false)
    paneMode.value = 'one'
    restore()
    restore = setPlatformForTesting({ shell: 'web' })
    expect(renderHook(() => useBottomNav()).result.current).toBe(false)
    restore()
    restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    expect(renderHook(() => useBottomNav()).result.current).toBe(false)
  })
})
