/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter, useNavigate, useLocation } from 'react-router'

const routed = vi.hoisted(() => ({ view: 'more' as string }))

// Mock ConversationList and ArchiveList before importing Sidebar
vi.mock('./sidebar-components/ConversationList', () => ({
  ConversationList: () => <div data-testid="active-list" />,
  ArchiveList: () => <div data-testid="archived-list" />,
}))

// Mock heavy sidebar sub-components
vi.mock('./sidebar-components', () => ({
  SidebarZoneContext: { Provider: ({ children }: { children: React.ReactNode }) => <>{children}</> },
  SIDEBAR_MIN_WIDTH: 200,
  SIDEBAR_MAX_WIDTH: 480,
  SIDEBAR_DEFAULT_WIDTH: 280,
  SIDEBAR_WIDTH_KEY: 'sidebar-width',
  IconRailNavLink: () => null,
  BottomNav: ({ current }: { current?: string }) => <nav data-testid="bar" data-current={current} />,
  useBottomNav: () => true,
  MoreList: ({ onNavigate, account }: { onNavigate: (v: string) => void; account: React.ReactNode }) => (
    <div><div data-more-row="account">{account}</div><button type="button" data-more-row="settings" onClick={() => onNavigate('settings')}>Settings row</button></div>
  ),
  AccountMenu: ({ onOpenProfile }: { onOpenProfile: () => void }) => (
    <>
      <button type="button">Account menu</button>
      <button type="button" onClick={onOpenProfile}>Profile entry</button>
    </>
  ),
  ConversationList: () => <div data-testid="active-list" />,
  ArchiveList: () => <div data-testid="archived-list" />,
  ContactList: () => null,
  RoomsList: () => null,
  SearchView: () => null,
  SavedView: () => null,
  // Header action clusters. Only the Messages one needs to be interactive here:
  // this test exercises Sidebar's showArchived → list-swap wiring, so the stub
  // exposes the archive toggle (aria-label reflects state) and calls back.
  MessagesHeaderActions: ({ showArchived, onToggleArchived }: { showArchived: boolean; onToggleArchived: () => void }) => (
    <button
      type="button"
      aria-label={showArchived ? 'Show active conversations' : 'Show archived conversations'}
      onClick={onToggleArchived}
    />
  ),
  ContactsHeaderActions: () => null,
  RoomsHeaderActions: () => null,
}))

vi.mock('./AdminDashboard', () => ({ AdminDashboard: () => null }))
vi.mock('./BrowseRoomsModal', () => ({ BrowseRoomsModal: () => null }))
vi.mock('./JoinRoomModal', () => ({ JoinRoomModal: () => null }))
vi.mock('./Avatar', () => ({ Avatar: () => null }))
vi.mock('./Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('./AddContactModal', () => ({ AddContactModal: () => null }))
vi.mock('./CreateRoomModal', () => ({ CreateRoomModal: () => null }))
vi.mock('./CreateQuickChatModal', () => ({ CreateQuickChatModal: () => null }))
vi.mock('./NewMessageModal', () => ({ NewMessageModal: () => null }))
vi.mock('./settings-components', () => ({
  SettingsSidebar: () => null,
  DEFAULT_SETTINGS_CATEGORY: 'profile',
}))
vi.mock('@/utils/performLogout', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/performLogout')>(), performLogout: vi.fn(),
}))

// Mock SDK stores and hooks
vi.mock('@fluux/sdk', () => ({
  useXMPP: () => ({ client: { disconnect: vi.fn() } }),
  useRoomActions: () => ({ markAllRoomsRead: vi.fn() }),
}))
vi.mock('@fluux/sdk/react', () => ({
  useConnectionStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({ jid: 'user@example.com', ownAvatar: null, ownNickname: 'User', status: 'online' }),
  useChatStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({
      conversationMeta: new Map(),
      activeConversationId: null,
      archivedConversations: new Set(),
      typingStates: new Map(),
      drafts: new Map(),
      conversations: new Map(),
      conversationSidebarIds: () => [],
      archivedConversationSidebarIds: () => [],
    }),
  useRoomStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({
      roomTabIndicator: () => 'none',
      totalMentionsCount: () => 0,
      roomEntities: new Map(),
      roomMeta: new Map(),
    }),
  useEventsStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({ subscriptionRequests: [] }),
  useAdminStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({ isAdmin: false }),
  useRosterStore: () => ({}),
}))

vi.mock('@/stores/modalStore', () => ({
  useModalStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({
      quickChat: false,
      addContact: false,
      newMessage: false,
      presenceMenu: false,
      open: vi.fn(),
      close: vi.fn(),
    }),
}))

vi.mock('@/hooks', async () => {
  const { useLocation } = await import('react-router')
  return {
  useClickOutside: vi.fn(),
  useWindowDrag: () => ({ dragRegionProps: {} }),
  useRouteSync: () => ({
    sidebarView: useLocation().pathname === '/more' ? routed.view : 'messages',
    settingsCategory: null,
    navigateToSettings: vi.fn(),
    navigateToContacts: vi.fn(),
    navigateToMessages: vi.fn(),
  }),
  useFollowUnarchivedActive: vi.fn(),
  }
})

import React from 'react'
import { Sidebar } from './Sidebar'
import { openerFor } from '@/utils/listOrigin'

describe('Sidebar on a phone (FLM-757)', () => {
  beforeEach(() => {
    routed.view = 'more'
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({ matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() }),
    })
  })
  const mount = (previewList?: { list: 'saved' | 'search'; key: string }) => render(
    <MemoryRouter initialEntries={['/more']}>
      <Sidebar onViewChange={vi.fn()} savedOpener={{ problems: {}, open: vi.fn() }} previewList={previewList} />
    </MemoryRouter>
  )

  it('remembers the account only when Profile opens, not when the account menu is just used', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    expect(openerFor('default')).toBeUndefined()
    fireEvent.click(screen.getByRole('button', { name: 'Profile entry' }))
    expect(openerFor('default')).toBe('account')
  })

  it('marks the list an edge swipe reveals as the current tab, not the route it covers', () => {
    routed.view = 'messages'
    mount({ list: 'saved', key: 'saved-entry' })
    expect(screen.getByTestId('bar')).toHaveAttribute('data-current', 'saved')
  })

  // FLM-757: the opener row regains focus only on the return from the page it opened, and once.
  describe('focus after returning to More', () => {
    let go: ReturnType<typeof useNavigate>
    let here: ReturnType<typeof useLocation>
    const Probe = () => { go = useNavigate(); here = useLocation(); return null }
    const open = (to: string, parentKey = here.key) => act(() => { void go(to, { state: { back: { idx: 0, key: parentKey } } }) })
    const back = () => act(() => { void go(-1) })
    const mountRouted = () => render(
      <MemoryRouter initialEntries={['/more']}>
        <div className="chrome-shell" tabIndex={-1} data-testid="shell">
          <Sidebar onViewChange={vi.fn()} savedOpener={{ problems: {}, open: vi.fn() }} />
        </div>
        <Probe />
      </MemoryRouter>
    )

    it('focuses the row that opened the page when Back returns from it', () => {
      mountRouted()
      fireEvent.click(screen.getByRole('button', { name: 'Settings row' }))
      open('/settings')
      expect(screen.queryByRole('button', { name: 'Settings row' })).toBeNull()
      back()
      expect(screen.getByRole('button', { name: 'Settings row' })).toHaveFocus()
    })

    it('uses an opener once: a second return to the same More visit leaves focus alone', () => {
      mountRouted()
      fireEvent.click(screen.getByRole('button', { name: 'Settings row' }))
      open('/settings')
      back()
      screen.getByRole('button', { name: 'Settings row' }).blur()
      open('/saved')
      back()
      expect(screen.getByRole('button', { name: 'Settings row' })).not.toHaveFocus()
    })

    // The account row is refocused after the frame only when focus is on the page or the app shell, never over a control.
    describe('account retry after the frame paints', () => {
      let frames: FrameRequestCallback[]
      let rafSpy: ReturnType<typeof vi.spyOn>
      beforeEach(() => {
        frames = []
        rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { frames.push(cb); return frames.length })
      })
      afterEach(() => rafSpy.mockRestore())
      const returnFromProfile = () => {
        mountRouted()
        fireEvent.click(screen.getByRole('button', { name: 'Profile entry' }))
        open('/settings')
        back()
      }
      const runFrames = () => act(() => { frames.splice(0).forEach((cb) => cb(0)) })

      it('refocuses the account row when focus fell back to the page', () => {
        returnFromProfile()
        const account = screen.getByRole('button', { name: 'Account menu' })
        act(() => { account.blur() })
        expect(document.body).toHaveFocus()
        runFrames()
        expect(account).toHaveFocus()
      })

      it('refocuses the account row when focus fell to the app shell', () => {
        returnFromProfile()
        const account = screen.getByRole('button', { name: 'Account menu' })
        act(() => { screen.getByTestId('shell').focus() })
        expect(screen.getByTestId('shell')).toHaveFocus()
        runFrames()
        expect(account).toHaveFocus()
      })

      it('leaves focus on another control that took it before the frame', () => {
        returnFromProfile()
        const other = screen.getByRole('button', { name: 'Settings row' })
        act(() => { other.focus() })
        runFrames()
        expect(other).toHaveFocus()
        expect(screen.getByRole('button', { name: 'Account menu' })).not.toHaveFocus()
      })
    })

    it('ignores an unused opener when More is reached by Back from a page it did not open', () => {
      mountRouted()
      fireEvent.click(screen.getByRole('button', { name: 'Settings row' }))
      open('/saved', 'another-entry')
      back()
      expect(screen.getByRole('button', { name: 'Settings row' })).not.toHaveFocus()
    })
  })
})
