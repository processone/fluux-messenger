import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { useEffect, type ReactNode } from 'react'
import { useNavigateToTarget } from './useNavigateToTarget'

// Shared mock state that tests can modify
const mockState = {
  activateConversation: vi.fn(),
  activateRoom: vi.fn(),
  setChatTargetMessageId: vi.fn(),
  setRoomTargetMessageId: vi.fn(),
}

// Mock SDK (no React hooks needed here)
vi.mock('@fluux/sdk', () => ({}))

// Mock React store hooks (from @fluux/sdk/react)
vi.mock('@fluux/sdk/react', () => ({
  useChatStore: (selector: (s: unknown) => unknown) => {
    const state = {
      activateConversation: mockState.activateConversation,
      setTargetMessageId: mockState.setChatTargetMessageId,
    }
    return selector(state)
  },
  useRoomStore: (selector: (s: unknown) => unknown) => {
    const state = {
      activateRoom: mockState.activateRoom,
      setTargetMessageId: mockState.setRoomTargetMessageId,
    }
    return selector(state)
  },
  useConnectionStore: (selector: (s: { status: string }) => unknown) =>
    selector({ status: 'online' }),
  useContactTime: () => null, useLastActivity: vi.fn(),
}))

// Mock the per-conversation dismissal helper
const { dismissNotification } = vi.hoisted(() => ({ dismissNotification: vi.fn() }))
vi.mock('@/utils/dismissNotification', () => ({ dismissNotification }))

// Track location changes
const currentLocation = { current: { pathname: '/', search: '' } }

function LocationTracker() {
  const location = useLocation()
  useEffect(() => {
    currentLocation.current = { pathname: location.pathname, search: location.search }
  })
  return null
}

// Router wrapper for testing
function createWrapper(initialPath = '/') {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MemoryRouter initialEntries={[initialPath]}>
        <LocationTracker />
        {children}
      </MemoryRouter>
    )
  }
}

describe('useNavigateToTarget', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentLocation.current = { pathname: '/', search: '' }
    mockState.activateConversation = vi.fn()
    mockState.activateRoom = vi.fn()
    mockState.setChatTargetMessageId = vi.fn()
    mockState.setRoomTargetMessageId = vi.fn()
  })

  it.each([
    ['messages', 'navigateToConversation', 'activateConversation'],
    ['rooms', 'navigateToRoom', 'activateRoom'],
  ] as const)('forwards both explicit jumps on the same %s route', (view, navigate, activate) => {
    const jid = 'target@example.org'
    const { result } = renderHook(() => useNavigateToTarget(), {
      wrapper: createWrapper(`/${view}/${encodeURIComponent(jid)}`),
    })
    const target = { id: '42', stanzaId: 'other-copy' }
    act(() => {
      result.current[navigate](jid, '42')
      result.current[navigate](jid, target)
    })
    expect(mockState[activate].mock.calls).toEqual([[jid, '42'], [jid, target]])
  })

  describe('navigateToConversation', () => {
    it('should navigate to messages URL with encoded JID', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToConversation('alice@example.com')
      })

      expect(currentLocation.current.pathname).toBe('/messages/alice%40example.com')
      expect(mockState.activateConversation).toHaveBeenCalledWith('alice@example.com')
    })

    it('should navigate from any view to messages', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToConversation('bob@example.com')
      })

      expect(currentLocation.current.pathname).toBe('/messages/bob%40example.com')
      expect(mockState.activateConversation).toHaveBeenCalledWith('bob@example.com')
    })

    it('should handle JIDs with special characters', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToConversation('user+tag@example.com/resource')
      })

      // URL should be properly encoded
      expect(currentLocation.current.pathname).toContain('/messages/')
      expect(mockState.activateConversation).toHaveBeenCalledWith('user+tag@example.com/resource')
    })

    it('dismisses the conversation notification', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/messages'),
      })
      act(() => {
        result.current.navigateToConversation('alice@example.com')
      })
      expect(dismissNotification).toHaveBeenCalledWith('conversation', 'alice@example.com')
    })
  })

  describe('navigateToRoom', () => {
    it('should navigate to rooms URL with encoded JID', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToRoom('general@conference.example.com')
      })

      expect(currentLocation.current.pathname).toBe('/rooms/general%40conference.example.com')
      expect(mockState.activateRoom).toHaveBeenCalledWith('general@conference.example.com')
    })

    it('should navigate from any view to rooms', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToRoom('dev@conference.example.com')
      })

      expect(currentLocation.current.pathname).toBe('/rooms/dev%40conference.example.com')
      expect(mockState.activateRoom).toHaveBeenCalledWith('dev@conference.example.com')
    })

    it('passes the jump to activation without exposing it to the outgoing room', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToRoom('general@conference.example.com', 'msg-456')
      })

      expect(mockState.setRoomTargetMessageId).not.toHaveBeenCalled()
      expect(mockState.activateRoom).toHaveBeenCalledWith('general@conference.example.com', 'msg-456')
    })

    it('should not set targetMessageId when messageId is omitted', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/rooms'),
      })

      act(() => {
        result.current.navigateToRoom('general@conference.example.com')
      })

      expect(mockState.setRoomTargetMessageId).not.toHaveBeenCalled()
    })

    it('dismisses the room notification', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/rooms'),
      })
      act(() => {
        result.current.navigateToRoom('general@conference.example.com')
      })
      expect(dismissNotification).toHaveBeenCalledWith('room', 'general@conference.example.com')
    })
  })

  describe('navigateToContact', () => {
    it('should navigate to contacts URL with encoded JID', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/events'),
      })

      act(() => {
        result.current.navigateToContact('alice@example.com')
      })

      expect(currentLocation.current.pathname).toBe('/contacts/alice%40example.com')
    })

    it('should clear active conversation and room', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToContact('bob@example.com')
      })

      expect(mockState.activateConversation).toHaveBeenCalledWith(null)
      expect(mockState.activateRoom).toHaveBeenCalledWith(null)
      expect(currentLocation.current.pathname).toBe('/contacts/bob%40example.com')
    })

    it('does not dismiss any notification (not a conversation read)', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/messages'),
      })
      act(() => {
        result.current.navigateToContact('bob@example.com')
      })
      expect(dismissNotification).not.toHaveBeenCalled()
    })
  })

  describe('navigateToConversation with messageId', () => {
    it('passes the target to chat activation without publishing it to the outgoing chat', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToConversation('alice@example.com', 'msg-123')
      })

      expect(mockState.setChatTargetMessageId).not.toHaveBeenCalled()
      expect(mockState.activateConversation).toHaveBeenCalledWith('alice@example.com', 'msg-123')
      expect(currentLocation.current.pathname).toBe('/messages/alice%40example.com')
    })

    it('should not set targetMessageId when messageId is omitted', () => {
      const { result } = renderHook(() => useNavigateToTarget(), {
        wrapper: createWrapper('/messages'),
      })

      act(() => {
        result.current.navigateToConversation('alice@example.com')
      })

      expect(mockState.setChatTargetMessageId).not.toHaveBeenCalled()
    })
  })

})
