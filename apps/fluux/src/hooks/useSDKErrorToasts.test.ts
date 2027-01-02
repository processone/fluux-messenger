import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { roomStore } from '@fluux/sdk'
import { useRoomRetryStore, roomRetryKey, showRoomRetries } from '@/stores/roomRetryStore'
import { useToastStore } from '@/stores/toastStore'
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
      if (key === 'rooms.omemoRetryKept') return `${params?.room ?? ''}: Delivery unconfirmed. You can retry it from the room.`
      if (key === 'rooms.deliveryUnconfirmed') return `${params?.room ?? ''}: Delivery unconfirmed`
      return key
    },
  }),
}))

/** The toasts on screen, as their kind and text. */
const shown = () => useToastStore.getState().toasts.map(item => [item.type, item.message])

describe('useSDKErrorToasts', () => {
  const room = 'team@conference.example.com'

  beforeEach(() => {
    vi.clearAllMocks()
    mockSubscribe.mockReturnValue(vi.fn())
    mockAccount = 'me@example.com'
    roomStore.getState().clearDraft(room)
    roomStore.getState().removeRoom(room)
    useRoomRetryStore.setState({ retries: {} })
    for (const item of useToastStore.getState().toasts) useToastStore.getState().removeToast(item.id)
  })

  it('should subscribe to the unattended failures on mount', () => {
    renderHook(() => useSDKErrorToasts())

    expect(mockSubscribe).toHaveBeenCalledTimes(3)
    expect(mockSubscribe).toHaveBeenCalledWith('room:invite-error', expect.any(Function))
    expect(mockSubscribe).toHaveBeenCalledWith('room:autojoin-error', expect.any(Function))
  })

  // The toast can appear while another conversation is open, so it names the room as people see it.
  it('reports unconfirmed encrypted room delivery by the room name, without message content', () => {
    roomStore.getState().addRoom({ jid: room, name: 'Team planning', nickname: 'me', joined: true, isBookmarked: true,
      occupants: new Map(), typingUsers: new Set(), unreadCount: 0, mentionsCount: 0 } as never)
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    callback({ roomJid: room, id: 'm1' })
    expect(shown()).toEqual([['error', 'Team planning: Delivery unconfirmed']])
    expect(useRoomRetryStore.getState().retries).toEqual({})
  })

  // An interrupted protected send keeps its text for a checked retry, and that text stays out of
  // the room's draft, whose Send button could put it on the wire in cleartext.
  it('keeps the text of an unsent encrypted room message for its account, apart from the draft', () => {
    roomStore.getState().setDraft(room, 'newer draft')
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    callback({ roomJid: room, id: 'm1', body: 'private words' })
    expect(useRoomRetryStore.getState().retries).toEqual({ [roomRetryKey('me@example.com', room)]: [{ id: 'm1', body: 'private words' }] })
    expect(roomStore.getState().getDraft(room)).toBe('newer draft')
    expect(shown()).toEqual([['error', 'team: Delivery unconfirmed. You can retry it from the room.']])
    expect(shown().flat().join(' ')).not.toContain('private words')
  })

  // The room's notice, with Retry beside the text, is then the only report.
  it('leaves kept text to the room notice while that notice is on screen', () => {
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    const place = document.body.appendChild(document.createElement('div'))
    const release = showRoomRetries('me@example.com', room, place)
    try {
      callback({ roomJid: room, id: 'm1', body: 'private words' })
      callback({ roomJid: room, id: 'm2' })
    } finally {
      release()
      place.remove()
    }
    expect(useRoomRetryStore.getState().retries).toEqual({ [roomRetryKey('me@example.com', room)]: [{ id: 'm1', body: 'private words' }] })
    expect(shown()).toEqual([['error', 'team: Delivery unconfirmed']])
    callback({ roomJid: room, id: 'm3', body: 'later words' })
    expect(shown().at(-1)).toEqual(['error', 'team: Delivery unconfirmed. You can retry it from the room.'])
  })

  // At compact width the member list covers the still-mounted room, which the layout makes inert and hidden.
  // Uncovered before the toast expires, the notice takes over its report; a failure that kept no text stays reported.
  it('names the room while its notice is covered, and leaves the text to the notice once uncovered', async () => {
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    const roomPane = document.body.appendChild(document.createElement('div'))
    roomPane.setAttribute('inert', '')
    roomPane.setAttribute('aria-hidden', 'true')
    const release = showRoomRetries('me@example.com', room, roomPane.appendChild(document.createElement('div')))
    try {
      callback({ roomJid: room, id: 'm1', body: 'private words' })
      callback({ roomJid: room, id: 'm2' })
      expect(shown()).toEqual([['error', 'team: Delivery unconfirmed. You can retry it from the room.'], ['error', 'team: Delivery unconfirmed']])
      roomPane.removeAttribute('inert')
      roomPane.removeAttribute('aria-hidden')
      await waitFor(() => expect(shown()).toEqual([['error', 'team: Delivery unconfirmed']]))
      callback({ roomJid: room, id: 'm3', body: 'later words' })
    } finally {
      release()
      roomPane.remove()
    }
    expect(shown()).toEqual([['error', 'team: Delivery unconfirmed']])
    expect(useRoomRetryStore.getState().retries[roomRetryKey('me@example.com', room)]).toHaveLength(2)
  })

  // Another conversation was open when the text was kept; opening the room shows its notice, which then reports it alone.
  it('leaves the text to the room’s notice once the room opens', () => {
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    callback({ roomJid: room, id: 'm1', body: 'private words' })
    expect(shown()).toEqual([['error', 'team: Delivery unconfirmed. You can retry it from the room.']])
    const place = document.body.appendChild(document.createElement('div'))
    const release = showRoomRetries('me@example.com', room, place)
    try {
      expect(shown()).toEqual([])
    } finally {
      release()
      place.remove()
    }
  })

  it('says only that delivery is unconfirmed when no account holds the text', () => {
    mockAccount = null
    renderHook(() => useSDKErrorToasts())
    const callback = mockSubscribe.mock.calls.find(([name]) => name === 'room:omemo-retry-required')![1]
    callback({ roomJid: room, id: 'm1', body: 'private words' })
    expect(useRoomRetryStore.getState().retries).toEqual({})
    expect(shown()).toEqual([['error', 'team: Delivery unconfirmed']])
  })

  it('should show error toast when room:invite-error fires', () => {
    renderHook(() => useSDKErrorToasts())

    const callback = mockSubscribe.mock.calls[0][1]
    callback({ error: 'Forbidden', condition: 'forbidden', errorType: 'auth' })

    expect(shown()).toEqual([['error', 'Invitation rejected: Forbidden']])
  })

  it('should show server text when available in error field', () => {
    renderHook(() => useSDKErrorToasts())

    const callback = mockSubscribe.mock.calls[0][1]
    callback({ error: 'You are not allowed to invite users', condition: 'forbidden', errorType: 'auth' })

    expect(shown()).toEqual([['error', 'Invitation rejected: You are not allowed to invite users']])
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

    expect(shown()).toEqual([['error', 'Could not rejoin team: Nickname already in use']])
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

    expect(shown()).toEqual([['error', 'Could not rejoin team: The service is going down for maintenance']])
  })

  it('should unsubscribe every subscription on unmount', () => {
    const mockUnsubscribe = vi.fn()
    mockSubscribe.mockReturnValue(mockUnsubscribe)

    const { unmount } = renderHook(() => useSDKErrorToasts())
    expect(mockUnsubscribe).not.toHaveBeenCalled()

    unmount()
    expect(mockUnsubscribe).toHaveBeenCalledTimes(3)
  })

  it('shows no toast before an event fires', () => {
    renderHook(() => useSDKErrorToasts())

    expect(shown()).toEqual([])
  })
})
