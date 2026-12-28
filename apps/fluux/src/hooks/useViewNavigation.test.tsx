import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { useEffect, type ReactNode } from 'react'
import { useViewNavigation } from './useViewNavigation'

// Use vi.hoisted() so mock functions are available when vi.mock factory runs
const {
  mockSetActiveConversation,
  mockSetActiveRoom,
  mockActivateConversation,
  mockActivateRoom,
  mockMarkChatAsRead,
  mockMarkRoomAsRead,
  mockClearChatFirstNewMessageId,
  mockClearRoomFirstNewMessageId,
  getMockState,
  setMockState,
  mockChatStoreState,
  mockRoomStoreState,
} = vi.hoisted(() => {
  const state = {
    activeConversationId: null as string | null,
    chatOpening: null as string | null,
    activeRoomJid: null as string | null,
    roomOpening: null as string | null,
    conversations: new Map<string, { id: string }>(),
    isArchived: (() => false) as (id: string) => boolean,
    joinedRooms: [] as { jid: string }[],
    isSmallScreen: false,
  }
  const mocks = {
    mockSetActiveConversation: vi.fn(),
    mockSetActiveRoom: vi.fn(),
    // Hydrating activation actions (used for non-null restores)
    mockActivateConversation: vi.fn(),
    mockActivateRoom: vi.fn(),
    mockMarkChatAsRead: vi.fn(),
    mockMarkRoomAsRead: vi.fn(),
    mockClearChatFirstNewMessageId: vi.fn(),
    mockClearRoomFirstNewMessageId: vi.fn(),
    getMockState: () => state,
    setMockState: (updates: Partial<typeof state>) => Object.assign(state, updates),
    // State getter functions - must be in hoisted block to be available in vi.mock factories
    mockChatStoreState: () => ({
      activeConversationId: state.activeConversationId,
      activationPending: state.chatOpening !== null,
      activationTarget: state.chatOpening,
      setActiveConversation: mocks.mockSetActiveConversation,
      activateConversation: mocks.mockActivateConversation,
      markAsRead: mocks.mockMarkChatAsRead,
      clearFirstNewMessageId: mocks.mockClearChatFirstNewMessageId,
      conversations: state.conversations,
      isArchived: state.isArchived,
    }),
    mockRoomStoreState: () => ({
      activeRoomJid: state.activeRoomJid,
      activationPending: state.roomOpening !== null,
      activationTarget: state.roomOpening,
      setActiveRoom: mocks.mockSetActiveRoom,
      activateRoom: mocks.mockActivateRoom,
      markAsRead: mocks.mockMarkRoomAsRead,
      clearFirstNewMessageId: mocks.mockClearRoomFirstNewMessageId,
      joinedRooms: () => state.joinedRooms,
    }),
  }
  return mocks
})

// A small screen is the one-pane layout, where the list is the starting point
vi.mock('./usePaneMode', () => ({
  getPaneMode: () => (getMockState().isSmallScreen ? 'one' : 'two'),
  isListFirst: () => getMockState().isSmallScreen,
}))

// Mock SDK hooks and stores
vi.mock('@fluux/sdk', () => ({
  useChat: () => ({
    setActiveConversation: mockSetActiveConversation,
  }),
  useRoom: () => ({
    setActiveRoom: mockSetActiveRoom,
  }),
  // Vanilla stores (for imperative .getState() access)
  chatStore: { getState: mockChatStoreState },
  roomStore: { getState: mockRoomStoreState },
}))

// Mock React store hooks (from @fluux/sdk/react)
vi.mock('@fluux/sdk/react', () => ({
  useChatStore: Object.assign(
     
    (selector: (state: ReturnType<typeof mockChatStoreState>) => unknown) => selector(mockChatStoreState()),
    { getState: mockChatStoreState }
  ),
  useRoomStore: Object.assign(
     
    (selector: (state: ReturnType<typeof mockRoomStoreState>) => unknown) => selector(mockRoomStoreState()),
    { getState: mockRoomStoreState }
  ),
  useConnectionStore: (selector: (state: { status: string }) => unknown) =>
    selector({ status: 'online' }),
  useContactTime: () => null, useLastActivity: vi.fn(),
}))

// Track location changes
const currentLocation = { current: { pathname: '/' } }

function LocationTracker() {
  const location = useLocation()
  useEffect(() => {
    currentLocation.current = { pathname: location.pathname }
  })
  return null
}

// Helper to decode URI component for pathname assertions
function getDecodedPath() {
  return decodeURIComponent(currentLocation.current.pathname)
}

// Router wrapper for testing
function createWrapper(initialPath = '/messages') {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MemoryRouter initialEntries={[initialPath]}>
        <LocationTracker />
        {children}
      </MemoryRouter>
    )
  }
}

describe('useViewNavigation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentLocation.current = { pathname: '/' }
    // Reset mock state using setter
    setMockState({
      activeConversationId: null,
      chatOpening: null,
      activeRoomJid: null,
      roomOpening: null,
      conversations: new Map(),
      isArchived: () => false,
      joinedRooms: [],
      isSmallScreen: false, // Default to desktop/large screen mode
    })
  })

  describe('initial state', () => {
    it('should return initial state with null per-tab memory', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      expect(result.current.perTabMemory).toEqual({
        lastMessagesConversation: null,
        lastRoomsRoom: null,
        lastDirectoryContact: null,
      })
    })

    it('should derive sidebarView from URL', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      expect(result.current.sidebarView).toBe('rooms')
    })
  })

  describe('navigateToView', () => {
    describe.each([
      ['messages', 'chatOpening', mockActivateConversation, mockActivateRoom],
      ['rooms', 'roomOpening', mockActivateRoom, mockActivateConversation],
    ] as const)('%s during cache loading', (view, opening, activate, leaveOther) => {
      const jid = 'target@example.org'

      it('ignores a repeated selection when the URL and pending destination agree', () => {
        setMockState({ [opening]: jid })
        const { result } = renderHook(() => useViewNavigation(null), {
          wrapper: createWrapper(`/${view}/${encodeURIComponent(jid)}`),
        })
        act(() => result.current.navigateToView(view, jid))
        expect(activate).not.toHaveBeenCalled()
        expect(leaveOther).not.toHaveBeenCalled()
      })

      it('updates a different URL without restarting the same pending read', () => {
        setMockState({ [opening]: jid })
        const { result } = renderHook(() => useViewNavigation(null), {
          wrapper: createWrapper(`/${view}/previous`),
        })
        act(() => result.current.navigateToView(view, jid))
        expect(getDecodedPath()).toBe(`/${view}/${jid}`)
        expect(activate).not.toHaveBeenCalled()
      })

      it('supersedes a different pending destination even when the URL already matches', () => {
        setMockState({ [opening]: 'other@example.org' })
        const { result } = renderHook(() => useViewNavigation(null), {
          wrapper: createWrapper(`/${view}/${encodeURIComponent(jid)}`),
        })
        act(() => result.current.navigateToView(view, jid))
        expect(activate).toHaveBeenCalledExactlyOnceWith(jid)
      })
    })

    it('should navigate to messages view', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      expect(currentLocation.current.pathname).toBe('/messages')
      expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
    })

    it('should navigate to rooms view', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('rooms')
      })

      expect(currentLocation.current.pathname).toBe('/rooms')
      expect(mockSetActiveConversation).toHaveBeenCalledWith(null)
    })

    it('should navigate to directory view', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('contacts')
      })

      expect(currentLocation.current.pathname).toBe('/contacts')
      expect(mockSetActiveConversation).toHaveBeenCalledWith(null)
      expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
    })

    it('should navigate to admin view', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('admin')
      })

      expect(currentLocation.current.pathname).toBe('/admin')
      expect(mockSetActiveConversation).toHaveBeenCalledWith(null)
      expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
    })
  })

  describe('history stack (standard back behaviour)', () => {
    it('pushes a history entry when switching tabs so Back returns to the previous view', () => {
      const { result } = renderHook(
        () => ({ nav: useViewNavigation(null), navigate: useNavigate() }),
        { wrapper: createWrapper('/messages') }
      )

      act(() => {
        result.current.nav.navigateToView('rooms')
      })
      expect(currentLocation.current.pathname).toBe('/rooms')

      // Going back must return to Messages — a replace would have discarded it.
      act(() => {
        result.current.navigate(-1)
      })
      expect(currentLocation.current.pathname).toBe('/messages')
    })
  })

  describe('settings view navigation', () => {
    it('should navigate to settings view', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('settings')
      })

      expect(currentLocation.current.pathname).toBe('/settings/profile')
      expect(mockSetActiveConversation).toHaveBeenCalledWith(null)
      expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
    })
  })

  describe('auto-select first item', () => {
    it('should auto-select first non-archived conversation when navigating to messages with no previous selection', () => {
      // Set up conversations in store
      setMockState({
        conversations: new Map([
          ['user1@example.com', { id: 'user1@example.com' }],
          ['user2@example.com', { id: 'user2@example.com' }],
        ]),
      })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      // Should navigate to URL with first conversation (URL-encoded)
      expect(getDecodedPath()).toBe('/messages/user1@example.com')
      // Should also set store state (via the hydrating activation action)
      expect(mockActivateConversation).toHaveBeenCalledWith('user1@example.com')
    })

    it('should skip archived conversations when auto-selecting', () => {
      setMockState({
        conversations: new Map([
          ['archived@example.com', { id: 'archived@example.com' }],
          ['active@example.com', { id: 'active@example.com' }],
        ]),
        isArchived: (id: string) => id === 'archived@example.com',
      })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      // Should skip archived and select the active one
      expect(getDecodedPath()).toBe('/messages/active@example.com')
      expect(mockActivateConversation).toHaveBeenCalledWith('active@example.com')
    })

    it('should auto-select first joined room when navigating to rooms with no previous selection', () => {
      setMockState({
        joinedRooms: [
          { jid: 'room1@conference.example.com' },
          { jid: 'room2@conference.example.com' },
        ],
      })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('rooms')
      })

      // Should navigate to URL with first room
      expect(getDecodedPath()).toBe('/rooms/room1@conference.example.com')
      // Should also set store state (via the hydrating activation action)
      expect(mockActivateRoom).toHaveBeenCalledWith('room1@conference.example.com')
    })

    it('should navigate without selection when no conversations exist', () => {
      setMockState({ conversations: new Map() })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      // Should navigate to messages without a specific conversation
      expect(currentLocation.current.pathname).toBe('/messages')
      // Activation should not happen with a value (only called with null for clearing)
      expect(mockActivateConversation).not.toHaveBeenCalledWith(expect.stringContaining('@'))
    })

    it('should navigate without selection when no rooms exist', () => {
      setMockState({ joinedRooms: [] })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('rooms')
      })

      expect(currentLocation.current.pathname).toBe('/rooms')
      // Room activation should not happen with a value
      expect(mockActivateRoom).not.toHaveBeenCalledWith(expect.stringContaining('@'))
    })
  })

  describe('per-tab memory', () => {
    it('should save conversation id when leaving messages tab', () => {
      setMockState({ activeConversationId: 'user@example.com' })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages/user@example.com'),
      })

      // Navigate away from messages - this should save the conversation and mark as read
      act(() => {
        result.current.navigateToView('rooms')
      })

      // The per-tab memory should have saved the conversation and marked as read
      expect(mockMarkChatAsRead).toHaveBeenCalledWith('user@example.com')
    })

    it('should save room jid when leaving rooms tab', () => {
      setMockState({ activeRoomJid: 'room@conference.example.com' })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms/room@conference.example.com'),
      })

      // Navigate away from rooms
      act(() => {
        result.current.navigateToView('messages')
      })

      // Should have marked the room as read
      expect(mockMarkRoomAsRead).toHaveBeenCalledWith('room@conference.example.com')
    })

    it('should restore per-tab memory when returning to messages', () => {
      // Set up with existing conversations
      setMockState({
        conversations: new Map([
          ['user1@example.com', { id: 'user1@example.com' }],
          ['user2@example.com', { id: 'user2@example.com' }],
        ]),
        activeConversationId: 'user2@example.com',
      })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages/user2@example.com'),
      })

      // Navigate away (saves user2 to per-tab memory)
      act(() => {
        result.current.navigateToView('rooms')
      })

      // Reset active conversation to simulate store state
      setMockState({ activeConversationId: null })

      // Navigate back to messages
      act(() => {
        result.current.navigateToView('messages')
      })

      // Should restore user2, not auto-select user1
      expect(getDecodedPath()).toBe('/messages/user2@example.com')
    })

    it('should restore per-tab memory when returning to rooms', () => {
      setMockState({
        joinedRooms: [
          { jid: 'room1@conference.example.com' },
          { jid: 'room2@conference.example.com' },
        ],
        activeRoomJid: 'room2@conference.example.com',
      })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms/room2@conference.example.com'),
      })

      // Navigate away (saves room2 to per-tab memory)
      act(() => {
        result.current.navigateToView('messages')
      })

      // Reset active room
      setMockState({ activeRoomJid: null })

      // Navigate back to rooms
      act(() => {
        result.current.navigateToView('rooms')
      })

      // Should restore room2, not auto-select room1
      expect(getDecodedPath()).toBe('/rooms/room2@conference.example.com')
    })
  })

  describe('mark as read on leave', () => {
    it('should not mark as read when no active conversation', () => {
      setMockState({ activeConversationId: null })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('rooms')
      })

      expect(mockMarkChatAsRead).not.toHaveBeenCalled()
    })

    it('leaves the open thread unread-neutral when a tab tap departs from it', () => {
      setMockState({ activeConversationId: 'user2@example.com' })
      const { result } = renderHook(() => useViewNavigation(null), { wrapper: createWrapper('/messages/user2@example.com') })
      act(() => { result.current.navigateToView('search', undefined, { listRoot: true }) })
      expect(mockMarkChatAsRead).not.toHaveBeenCalled()
      expect(mockClearChatFirstNewMessageId).not.toHaveBeenCalled()
    })

    it('should not mark as read when no active room', () => {
      setMockState({ activeRoomJid: null })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      expect(mockMarkRoomAsRead).not.toHaveBeenCalled()
    })

    it('should clear new message marker when leaving messages tab', () => {
      setMockState({ activeConversationId: 'user@example.com' })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages/user@example.com'),
      })

      act(() => {
        result.current.navigateToView('rooms')
      })

      expect(mockClearChatFirstNewMessageId).toHaveBeenCalledWith('user@example.com')
    })

    it('should clear new message marker when leaving rooms tab', () => {
      setMockState({ activeRoomJid: 'room@conference.example.com' })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms/room@conference.example.com'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      expect(mockClearRoomFirstNewMessageId).toHaveBeenCalledWith('room@conference.example.com')
    })

    it('should not clear new message marker when no active conversation', () => {
      setMockState({ activeConversationId: null })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('rooms')
      })

      expect(mockClearChatFirstNewMessageId).not.toHaveBeenCalled()
    })

    it('should not clear new message marker when no active room', () => {
      setMockState({ activeRoomJid: null })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      expect(mockClearRoomFirstNewMessageId).not.toHaveBeenCalled()
    })
  })

  describe('clear conflicting state', () => {
    it('should clear activeRoom when navigating to messages', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
    })

    it('should clear activeConversation when navigating to rooms', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('rooms')
      })

      expect(mockSetActiveConversation).toHaveBeenCalledWith(null)
    })

    it('should clear both when navigating to admin', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('admin')
      })

      expect(mockSetActiveConversation).toHaveBeenCalledWith(null)
      expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
    })

    it('should clear both when navigating to settings', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('settings')
      })

      expect(mockSetActiveConversation).toHaveBeenCalledWith(null)
      expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
    })

    it('should clear both when navigating to directory', () => {
      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('contacts')
      })

      expect(mockSetActiveConversation).toHaveBeenCalledWith(null)
      expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
    })
  })

  describe('small screen behavior', () => {
    beforeEach(() => {
      setMockState({ isSmallScreen: true })
    })

    // FLM-757: on a phone, tapping the Chats or Rooms tab shows the list, even when a thread was
    // open before the window narrowed. Opening it would also mark it read.
    it('shows the Chats list on a tab tap with a remembered thread, and reads nothing', () => {
      setMockState({ activeConversationId: 'user2@example.com' })
      const { result } = renderHook(() => useViewNavigation(null), { wrapper: createWrapper('/messages/user2@example.com') })
      act(() => { result.current.navigateToView('rooms', undefined, { listRoot: true }) })
      setMockState({ activeConversationId: null })
      mockActivateConversation.mockClear()
      mockMarkChatAsRead.mockClear()
      act(() => { result.current.navigateToView('messages', undefined, { listRoot: true }) })
      expect(getDecodedPath()).toBe('/messages')
      expect(mockActivateConversation).toHaveBeenCalledWith(null)
      expect(mockMarkChatAsRead).not.toHaveBeenCalled()
    })

    it('shows the Rooms list on a tab tap with a remembered room', () => {
      setMockState({ activeRoomJid: 'room@conference.example.com' })
      const { result } = renderHook(() => useViewNavigation(null), { wrapper: createWrapper('/rooms/room@conference.example.com') })
      act(() => { result.current.navigateToView('messages', undefined, { listRoot: true }) })
      setMockState({ activeRoomJid: null })
      act(() => { result.current.navigateToView('rooms', undefined, { listRoot: true }) })
      expect(getDecodedPath()).toBe('/rooms')
      expect(mockActivateRoom).toHaveBeenLastCalledWith(null)
    })

    it('still restores the remembered thread without the list-root intent', () => {
      setMockState({ activeConversationId: 'user2@example.com' })
      const { result } = renderHook(() => useViewNavigation(null), { wrapper: createWrapper('/messages/user2@example.com') })
      act(() => { result.current.navigateToView('rooms') })
      setMockState({ activeConversationId: null })
      act(() => { result.current.navigateToView('messages') })
      expect(getDecodedPath()).toBe('/messages/user2@example.com')
    })

    it('opens the phone More list', () => {
      const { result } = renderHook(() => useViewNavigation(null), { wrapper: createWrapper('/messages') })
      act(() => { result.current.navigateToView('more') })
      expect(getDecodedPath()).toBe('/more')
    })

    it('should skip auto-selection when navigating to messages on small screen', () => {
      setMockState({
        conversations: new Map([
          ['user1@example.com', { id: 'user1@example.com' }],
          ['user2@example.com', { id: 'user2@example.com' }],
        ]),
      })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToView('messages')
      })

      // Should navigate to /messages without auto-selecting a conversation
      expect(currentLocation.current.pathname).toBe('/messages')
      // Activation should NOT happen with a JID
      expect(mockActivateConversation).not.toHaveBeenCalledWith('user1@example.com')
    })

    it('should skip auto-selection when navigating to rooms on small screen', () => {
      setMockState({
        joinedRooms: [
          { jid: 'room1@conference.example.com' },
          { jid: 'room2@conference.example.com' },
        ],
      })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToView('rooms')
      })

      // Should navigate to /rooms without auto-selecting a room
      expect(currentLocation.current.pathname).toBe('/rooms')
      // Room activation should NOT happen with a JID
      expect(mockActivateRoom).not.toHaveBeenCalledWith('room1@conference.example.com')
    })

    it('should skip auto-restoring last contact when navigating to directory on small screen', () => {
      const mockContact = { jid: 'contact@example.com', name: 'Test Contact' }

      // Start with a selected contact on directory
      setMockState({
        activeConversationId: null,
        activeRoomJid: null,
      })

      const { result } = renderHook(
        ({ contact }) => useViewNavigation(contact),
        {
          wrapper: createWrapper('/contacts/contact@example.com'),
          initialProps: { contact: mockContact as any },
        }
      )

      // Navigate away (saves contact to per-tab memory)
      act(() => {
        result.current.navigateToView('messages')
      })

      // Now navigate back to directory
      act(() => {
        result.current.navigateToView('contacts')
      })

      // On mobile, should navigate to /contacts without auto-restoring the contact
      expect(currentLocation.current.pathname).toBe('/contacts')
    })

    it('should still use per-tab memory on small screen if previously selected', () => {
      setMockState({
        conversations: new Map([
          ['user1@example.com', { id: 'user1@example.com' }],
          ['user2@example.com', { id: 'user2@example.com' }],
        ]),
        activeConversationId: 'user2@example.com',
      })

      const { result } = renderHook(() => useViewNavigation(null), {
        wrapper: createWrapper('/messages/user2@example.com'),
      })

      // Navigate away (saves user2 to per-tab memory)
      act(() => {
        result.current.navigateToView('rooms')
      })

      setMockState({ activeConversationId: null })

      // Navigate back to messages
      act(() => {
        result.current.navigateToView('messages')
      })

      // On mobile, per-tab memory should still be used (user manually selected before)
      expect(getDecodedPath()).toBe('/messages/user2@example.com')
    })
  })

})
