import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { roomStore } from '@fluux/sdk'
import { useRoomRetryStore, roomRetryKey } from '@/stores/roomRetryStore'
import { useSDKErrorToasts } from './useSDKErrorToasts'

const mockSubscribe = vi.fn()
let mockAccount: string | null = 'me@example.com'

// The real room store holds the draft the kept text must stay out of.
vi.mock('@fluux/sdk', async () => ({
  ...await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk'),
  getStorageScopeJid: () => mockAccount,
  useXMPP: () => ({
    client: {
      subscribe: mockSubscribe,
    },
  }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === 'rooms.inviteRejected') {
        return `Invitation rejected: ${params?.error ?? ''}`
      }
      if (key === 'rooms.couldNotRejoin') {
        return `Could not rejoin ${params?.room ?? ''}: ${params?.reason ?? ''}`
      }
      if (key === 'rooms.nicknameInUse') return 'Nickname already in use'
      return key
    },
  }),
}))

const mockAddToast = vi.fn()
vi.mock('@/stores/toastStore', () => ({
  useToastStore: (selector: (state: { addToast: typeof mockAddToast }) => unknown) =>
    selector({ addToast: mockAddToast }),
}))

describe('useSDKErrorToasts', () => {
  const room = 'team@conference.example.com'

  beforeEach(() => {
    vi.clearAllMocks()
    mockSubscribe.mockReturnValue(vi.fn())
    mockAccount = 'me@example.com'
    roomStore.getState().clearDraft(room)
    useRoomRetryStore.setState({ retries: {} })
  })

  it('should subscribe to the unattended failures on mount', () => {
    renderHook(() => useSDKErrorToasts())

    expect(mockSubscribe).toHaveBeenCalledTimes(3)
    expect(mockSubscribe).toHaveBeenCalledWith('room:invite-error', expect.any(Function))
    expect(mockSubscribe).toHaveBeenCalledWith('room:autojoin-error', expect.any(Function))
  })

  it('reports unconfirmed encrypted room delivery without showing message content', () => {
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    callback({ roomJid: room, id: 'm1' })
    expect(mockAddToast).toHaveBeenCalledWith('error', 'team@conference.example.com · chat.deliveryUnconfirmed')
    expect(useRoomRetryStore.getState().retries).toEqual({})
  })

  // Review findings: an interrupted protected send keeps its text for a checked retry, and that
  // text stays out of the room's draft, whose Send button could put it on the wire in cleartext.
  it('keeps the text of an unsent encrypted room message for its account, apart from the draft', () => {
    roomStore.getState().setDraft(room, 'newer draft')
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    callback({ roomJid: room, id: 'm1', body: 'private words' })
    expect(useRoomRetryStore.getState().retries).toEqual({ [roomRetryKey('me@example.com', room)]: [{ id: 'm1', body: 'private words' }] })
    expect(roomStore.getState().getDraft(room)).toBe('newer draft')
    expect(mockAddToast).toHaveBeenCalledWith('error', 'team@conference.example.com · rooms.omemoRetryKept')
    expect(mockAddToast.mock.calls.flat().join(' ')).not.toContain('private words')
  })

  it('says only that delivery is unconfirmed when no account holds the text', () => {
    mockAccount = null
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    callback({ roomJid: room, id: 'm1', body: 'private words' })
    expect(useRoomRetryStore.getState().retries).toEqual({})
    expect(mockAddToast).toHaveBeenCalledWith('error', 'team@conference.example.com · chat.deliveryUnconfirmed')
  })

  it('should show error toast when room:invite-error fires', () => {
    renderHook(() => useSDKErrorToasts())

    const callback = mockSubscribe.mock.calls[0][1]
    callback({ error: 'Forbidden', condition: 'forbidden', errorType: 'auth' })

    expect(mockAddToast).toHaveBeenCalledWith('error', 'Invitation rejected: Forbidden')
  })

  it('should show server text when available in error field', () => {
    renderHook(() => useSDKErrorToasts())

    const callback = mockSubscribe.mock.calls[0][1]
    callback({ error: 'You are not allowed to invite users', condition: 'forbidden', errorType: 'auth' })

    expect(mockAddToast).toHaveBeenCalledWith(
      'error',
      'Invitation rejected: You are not allowed to invite users',
    )
  })

  it('should translate the reason of a failed rejoin', () => {
    renderHook(() => useSDKErrorToasts())

    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:autojoin-error')![1]
    callback({
      roomJid: 'team@conference.example.com',
      reason: 'nickname-taken',
      error: 'Room join failed: conflict',
      condition: 'conflict',
    })

    expect(mockAddToast).toHaveBeenCalledWith('error', 'Could not rejoin team: Nickname already in use')
  })

  it('should fall back to the server text on an unrecognized reason', () => {
    renderHook(() => useSDKErrorToasts())

    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:autojoin-error')![1]
    callback({
      roomJid: 'team@conference.example.com',
      reason: 'unknown',
      error: 'The service is going down for maintenance',
      condition: 'system-shutdown',
    })

    expect(mockAddToast).toHaveBeenCalledWith(
      'error',
      'Could not rejoin team: The service is going down for maintenance',
    )
  })

  it('should unsubscribe every subscription on unmount', () => {
    const mockUnsubscribe = vi.fn()
    mockSubscribe.mockReturnValue(mockUnsubscribe)

    const { unmount } = renderHook(() => useSDKErrorToasts())
    expect(mockUnsubscribe).not.toHaveBeenCalled()

    unmount()
    expect(mockUnsubscribe).toHaveBeenCalledTimes(3)
  })

  it('should not call addToast before an event fires', () => {
    renderHook(() => useSDKErrorToasts())

    expect(mockAddToast).not.toHaveBeenCalled()
  })
})
