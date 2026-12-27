/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'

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
  AccountMenu: ({ onLogout }: { onLogout: (clear: boolean) => void }) => (
    <button type="button" onClick={() => onLogout(true)}>Log out and clear data</button>
  ),
  ConversationList: () => <div data-testid="active-list" />,
  ArchiveList: () => <div data-testid="archived-list" />,
  ContactList: () => null,
  RoomsList: () => null,
  SearchView: () => null,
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

vi.mock('@/hooks', () => ({
  useClickOutside: vi.fn(),
  useWindowDrag: () => ({ dragRegionProps: {} }),
  useRouteSync: () => ({
    sidebarView: 'messages',
    settingsCategory: null,
    navigateToSettings: vi.fn(),
    navigateToContacts: vi.fn(),
    navigateToMessages: vi.fn(),
  }),
  useFollowUnarchivedActive: vi.fn(),
}))

import React from 'react'
import { Sidebar } from './Sidebar'
import { PartialLogoutCleanupError, performLogout } from '@/utils/performLogout'
import { SavedCredentialsNotErasedError } from '@/utils/keychain'
import { ToastContainer } from './ToastContainer'
import { useToastStore } from '@/stores/toastStore'

describe('Sidebar archive toggle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    // Provide a matchMedia stub
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: query.includes('min-width: 768px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    })
  })

  it('tells the user what was removed and what to retry after partial cleanup', async () => {
    vi.mocked(performLogout).mockRejectedValueOnce(new PartialLogoutCleanupError(new Error('Search purge failed')))
    render(
      <MemoryRouter initialEntries={['/messages']}>
        <Sidebar onViewChange={vi.fn()} savedOpener={{ problems: {}, open: vi.fn() }} />
        <ToastContainer />
      </MemoryRouter>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Log out and clear data' }))
    await waitFor(() => expect(screen.getByText('Cached messages cleared. Search index remains. Retry with Clear local data.')).toBeInTheDocument())
  })

  // FLM-2167 review: the sign-in form that logout opened shows an unconfirmed
  // Android erase; a toast for it would only appear after the next sign-in.
  it('leaves an unconfirmed Android erase to the sign-in form, with no toast', async () => {
    useToastStore.setState({ toasts: [] })
    const logout = Promise.reject(new SavedCredentialsNotErasedError(new Error('Saved sign-in could not be erased (IOException)')))
    logout.catch(() => {})
    vi.mocked(performLogout).mockReturnValueOnce(logout)
    render(
      <MemoryRouter initialEntries={['/messages']}>
        <Sidebar onViewChange={vi.fn()} savedOpener={{ problems: {}, open: vi.fn() }} />
      </MemoryRouter>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Log out and clear data' }))
    await waitFor(() => expect(performLogout).toHaveBeenCalled())
    // One task later, every handler of the settled logout has run.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(useToastStore.getState().toasts).toEqual([])
  })

  it('toggles between active and archived conversation lists from the Messages header', () => {
    render(
      <MemoryRouter initialEntries={['/messages']}>
        <Sidebar onViewChange={vi.fn()} savedOpener={{ problems: {}, open: vi.fn() }} />
      </MemoryRouter>
    )

    // Initially shows the active list
    expect(screen.getByTestId('active-list')).toBeInTheDocument()

    // Click the archive toggle button
    fireEvent.click(screen.getByLabelText('Show archived conversations'))
    expect(screen.getByTestId('archived-list')).toBeInTheDocument()

    // Click again to switch back to active
    fireEvent.click(screen.getByLabelText('Show active conversations'))
    expect(screen.getByTestId('active-list')).toBeInTheDocument()
  })
})
