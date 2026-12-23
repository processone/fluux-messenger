import 'fake-indexeddb/auto'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatStore, connectionStore, roomStore } from '@fluux/sdk/stores'
import type { NotificationEventHandlers } from '@fluux/sdk'
import { setPlatformForTesting } from '@/platform'
import { dismissNotification } from '@/utils/dismissNotification'
import { messageRowId, messageRowRefFromRowId } from '@/components/conversation/messageRowIdentity'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { FOREGROUND_DEADLINE_MS } from '@/utils/windowsForeground'
import { queueWindowsMessageToast, reportWindowsLiveEdgeRead, type WindowsMessageToastKind } from '@/utils/windowsMessageToastQueue'
import { getNotificationAvatarUrl } from '@/utils/notificationAvatar'
import { chatNotificationFixture, resetNotificationFixtures, roomNotificationFixture } from './notification.testHelpers'
import { useDesktopNotifications } from './useDesktopNotifications'
import { prepareMessageCacheLogout } from '../../../../packages/fluux-sdk/src/utils/messageCache'
import { setStorageScopeJid } from '../../../../packages/fluux-sdk/src/utils/storageScope'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
type CapturedEvents = Omit<NotificationEventHandlers, 'onConversationMessage' | 'onRoomMessage'> & {
  onConversationMessage?: (...args: ReturnType<typeof chatNotificationFixture>) => Promise<unknown>
  onRoomMessage?: (...args: ReturnType<typeof roomNotificationFixture>) => Promise<unknown>
}
let events: CapturedEvents
let settled: (event: { kind: 'chat' | 'room'; conversationId: string }) => void
let status: 'reconnecting' | 'online'
let observeStore: boolean

vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))
vi.mock('@fluux/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@fluux/sdk')>(),
  usePresence: () => ({ presenceStatus: 'online' }),
  useConnectionStatus: () => ({ status }),
  subscribeSettledReads: (listener: typeof settled) => { settled = listener; return () => {} },
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('./useNavigateToTarget', () => ({ useNavigateToTarget: () => ({}) }))
vi.mock('./useNotificationEvents', async importOriginal => {
  const actual = await importOriginal<typeof import('./useNotificationEvents')>()
  return {
    useNotificationEvents: (handlers: CapturedEvents) => {
      events = handlers
      actual.useNotificationEvents(observeStore ? handlers : {})
    },
  }
})
vi.mock('./useNotificationPermission', () => ({ useNotificationPermission: () => {}, getNotificationPermissionGranted: () => true }))
vi.mock('@/utils/notificationAvatar', () => ({ getNotificationAvatarUrl: vi.fn() }))

const peer = 'morgan@example.org'
const room = 'design@conference.example.org'
const accountId = 'alex@example.org'
const postCommand = 'post_windows_message_alert'
const clearCommand = 'dismiss_notifications'
const operations = () => invoke.mock.calls.filter(([command]) => command === postCommand || command === clearCommand)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise, resolve }
}

function deliverChat(id: string, body: string) {
  const [conv, message] = chatNotificationFixture({ id: peer, name: 'Morgan Lee' }, { id, body })
  return events.onConversationMessage?.(conv, message)
}

function deliverRoom() {
  const [entity, message] = roomNotificationFixture({ jid: room, name: 'Design' }, { id: 'agenda', body: 'The review agenda is ready.' })
  return events.onRoomMessage?.(entity, message)
}

function readChat() {
  chatStore.getState().markReadToNewest(peer)
  settled({ kind: 'chat', conversationId: peer })
}

/**
 * Wait until every operation already queued for this target has been submitted.
 * A clear waits for all earlier posts and clears in its group, so an empty one marks the point
 * after which none of them can still arrive. Flushing `act` is not enough: a queued post can
 * be waiting for an IndexedDB lookup, which takes several event-loop turns.
 */
async function drainQueuedAlerts(kind: WindowsMessageToastKind, target: string) {
  await act(async () => { await queueWindowsMessageToast(accountId, kind, target, 'clear', async () => {}) })
}

// FLM-1906: only confirmed reads clear the matching Windows conversation toast group.
describe('Windows message alert cleanup', () => {
  let restorePlatform: () => void
  beforeEach(() => {
    resetNotificationFixtures()
    status = 'online'
    observeStore = false
    chatStore.getState().resetMAMStates()
    roomStore.getState().resetRoomMAMStates()
    connectionStore.setState({ jid: `${accountId}/laptop` })
    invoke.mockReset().mockResolvedValue(false)
    vi.mocked(getNotificationAvatarUrl).mockReset().mockResolvedValue(undefined)
    useSettingsStore.setState({ inAppBannerEnabled: true })
    useToastStore.setState({ toasts: [] })
    restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
  })

  afterEach(() => { cleanup(); restorePlatform(); vi.useRealTimers() })

  it('does not clear from navigation, but clears only the room after a settled read', async () => {
    renderHook(() => useDesktopNotifications())
    await act(async () => { await deliverChat('meeting', 'The meeting moved to 3 PM.'); await deliverRoom() })
    await dismissNotification('room', room)
    expect(operations().map(([command]) => command)).toEqual([postCommand, postCommand])

    act(() => {
      roomStore.getState().markReadToNewest(room)
      settled({ kind: 'room', conversationId: room })
    })
    await waitFor(() => expect(operations().slice(2)).toEqual([[clearCommand, { navType: 'room', navTarget: room, accountId }]]))
  })

  it.each(['chat', 'room'] as const)('keeps the Windows %s toast when departure only resets the badge', async kind => {
    observeStore = true
    const address = kind === 'chat' ? peer : room
    renderHook(() => useDesktopNotifications())
    const [entity, latest] = kind === 'chat'
      ? chatNotificationFixture({ id: peer }, { id: 'notes', body: 'The notes are ready.' })
      : roomNotificationFixture({ jid: room }, { id: 'notes', body: 'The notes are ready.' })
    await waitFor(() => expect(operations().map(([command]) => command)).toEqual([postCommand]))
    const current = () => kind === 'chat' ? chatStore.getState().conversations.get(peer) : roomStore.getState().rooms.get(room)
    expect(entity.unreadCount).toBe(1)
    const pointerBefore = current()?.readPointer
    await act(async () => {
      // Tab departure uses markAsRead even when viewport evidence cannot advance the pointer.
      if (kind === 'chat') {
        chatStore.setState({ activeConversationId: peer })
        chatStore.getState().markAsRead(peer)
        chatStore.setState({ activeConversationId: null })
      } else {
        roomStore.setState({ activeRoomJid: room })
        roomStore.getState().markAsRead(room)
        roomStore.setState({ activeRoomJid: null })
      }
    })
    expect(current()?.unreadCount).toBe(0)
    expect(current()?.readPointer).toBe(pointerBefore)
    expect(operations().map(([command]) => command)).toEqual([postCommand])

    const covered = { isLoading: false, error: null, hasQueried: true, isHistoryComplete: false, isCaughtUpToLive: true }
    const row = messageRowId(latest)!
    await act(async () => {
      connectionStore.setState({ windowVisible: true })
      if (kind === 'chat') {
        chatStore.setState({ activeConversationId: peer, mamQueryStates: new Map([[peer, covered]]) })
        chatStore.getState().advanceReadPointer(peer, messageRowRefFromRowId(row))
      } else {
        roomStore.setState({ activeRoomJid: room, mamQueryStates: new Map([[room, covered]]) })
        roomStore.getState().advanceReadPointer(room, messageRowRefFromRowId(row))
      }
      reportWindowsLiveEdgeRead(kind, address, row, () => true)
    })
    expect(current()?.readPointer).not.toBe(pointerBefore)
    expect(operations().slice(1)).toEqual([[clearCommand, {
      navType: kind === 'chat' ? 'conversation' : 'room', navTarget: address, accountId,
    }]])
  })

  // The chosen no-archive behavior keeps earlier-process alerts even in the same Windows group.
  it.each([
    ['chat', false], ['room', false], ['chat', true], ['room', true],
  ] as const)('clears only proven Windows %s tags after row replacement (ambiguous: %s)', async (kind, ambiguous) => {
    observeStore = true
    const address = kind === 'chat' ? peer : room
    const navType = kind === 'chat' ? 'conversation' : 'room'
    const earlierProcess = renderHook(() => useDesktopNotifications())
    const receive = (id: string, body: string) => kind === 'chat'
      ? chatNotificationFixture({ id: peer }, { id, body })[1]
      : roomNotificationFixture({ jid: room }, { id, body })[1]
    await act(async () => { receive('schedule', 'The schedule is in the shared folder.') })
    await waitFor(() => expect(operations()).toHaveLength(1))
    const earlierTag = operations()[0][1].tag
    earlierProcess.unmount()

    const posting = deferred<boolean>()
    invoke.mockImplementation((command, data) => command === postCommand && data.notification.target.messageId === 'notes'
      ? posting.promise : Promise.resolve(false))
    renderHook(() => useDesktopNotifications())
    try {
      const message = receive('notes', 'The design review notes are ready.')
      await waitFor(() => expect(operations()).toHaveLength(2))
      const currentTag = operations()[1][1].tag
      expect(earlierTag).toMatch(/^[A-Za-z0-9_-]{16}$/)
      expect(currentTag).toMatch(/^[A-Za-z0-9_-]{16}$/)
      expect(currentTag).not.toBe(earlierTag)
      const replacement = { ...message, body: 'The updated design review notes are ready.' }
      const sameReceipt = { ...replacement, body: 'The review starts at three.' }
      const row = messageRowId(replacement)!
      await act(async () => {
        connectionStore.setState({ windowVisible: true })
        if (replacement.type === 'chat' && sameReceipt.type === 'chat') {
          chatStore.setState(state => ({ activeConversationId: peer, messages: new Map(state.messages).set(peer, ambiguous ? [sameReceipt, replacement] : [replacement]) }))
        } else if (replacement.type === 'groupchat' && sameReceipt.type === 'groupchat') {
          roomStore.setState(state => ({ activeRoomJid: room, messages: new Map(state.messages).set(room, ambiguous ? [sameReceipt, replacement] : [replacement]) }))
        }
        if (kind === 'chat') chatStore.getState().markReadToNewest(peer)
        else roomStore.getState().markReadToNewest(room)
        reportWindowsLiveEdgeRead(kind, address, row, () => true)
      })
      expect(operations().map(([command]) => command)).toEqual([postCommand, postCommand])
      posting.resolve(false)
      // The second mount announces 'schedule' again, and its replaced row is looked up in IndexedDB.
      await drainQueuedAlerts(navType, address)
      expect(operations().slice(2)).toEqual(ambiguous ? [] : [[clearCommand, {
        navType, navTarget: address, accountId, tags: [currentTag],
      }]])
    } finally { posting.resolve(false) }
  })

  it('orders a clear after the old native post and before a newer unread post', async () => {
    const oldPost = deferred<boolean>()
    invoke.mockImplementation((command, data) => command === postCommand && data.notification.target.messageId === 'draft'
      ? oldPost.promise : Promise.resolve(false))
    renderHook(() => useDesktopNotifications())
    const first = deliverChat('draft', 'The draft is ready.')
    await waitFor(() => expect(operations()).toHaveLength(1))
    act(readChat)
    const next = deliverChat('review', 'Please review the new version.')
    try {
      await act(async () => { await deliverRoom() })
      // Independent targets can post even when Windows has not acknowledged the first chat toast.
      expect(operations().map(([command, data]) => [command, data.notification?.target.messageId])).toEqual([
        [postCommand, 'draft'], [postCommand, 'agenda'],
      ])
    } finally { oldPost.resolve(false) }
    await act(async () => { await Promise.all([first, next]) })
    await waitFor(() => expect(operations().slice(2)).toEqual([
      [clearCommand, { navType: 'conversation', navTarget: peer, accountId }],
      [postCommand, expect.objectContaining({ notification: expect.objectContaining({ target: expect.objectContaining({ messageId: 'review', accountId }) }) })],
    ]))
  })

  it('gives the native foreground reply its own deadline after earlier cleanup', async () => {
    const clear = deferred<void>()
    invoke.mockImplementation((command, data) => command === clearCommand ? clear.promise :
      Promise.resolve(command === postCommand && data.notification.target.messageId === 'correction'))
    renderHook(() => useDesktopNotifications())
    await act(async () => { await deliverChat('meeting', 'The meeting moved to 3 PM.') })
    act(readChat)
    await waitFor(() => expect(operations().at(-1)?.[0]).toBe(clearCommand))
    vi.useFakeTimers()
    let next: Promise<unknown> | undefined
    try {
      await act(async () => {
        next = deliverChat('correction', 'The meeting is now at 4 PM.')
        await vi.advanceTimersByTimeAsync(FOREGROUND_DEADLINE_MS + 1)
      })
      expect(operations().map(([command]) => command)).toEqual([postCommand, clearCommand])
    } finally { clear.resolve(undefined) }
    await act(async () => { await next })
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ message: expect.stringContaining('The meeting is now at 4 PM.') }),
    ])
  })

  it.each([false, true])('tries the room while the newest chat is still clearing (room active: %s)', async roomActive => {
    const clear = deferred<void>()
    invoke.mockImplementation((command, data) => command === clearCommand ? clear.promise :
      Promise.resolve(command === postCommand && data.notification.target.messageId !== 'draft'))
    const { rerender } = renderHook(() => useDesktopNotifications())
    await act(async () => { await deliverChat('draft', 'The room draft is ready.') })
    act(readChat)
    await waitFor(() => expect(operations().at(-1)?.[0]).toBe(clearCommand))

    vi.useFakeTimers()
    try {
      act(() => {
        connectionStore.setState({ windowVisible: true })
        status = 'reconnecting'
        rerender()
      })
      act(() => { status = 'online'; rerender() })
      if (roomActive) roomStore.setState({ activeRoomJid: room })
      await act(async () => {
        await deliverRoom()
        await vi.advanceTimersByTimeAsync(1)
        await deliverChat('revision', 'The revised draft is ready.')
        await vi.advanceTimersByTimeAsync(3000 + FOREGROUND_DEADLINE_MS)
      })
      expect(operations().map(([command, data]) => [command, data.notification?.target.messageId])).toEqual([
        [postCommand, 'draft'], [clearCommand, undefined], [postCommand, 'agenda'],
      ])
    } finally { clear.resolve(undefined) }
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(operations().at(-1)?.[1].notification.target.messageId).toBe('revision')
    const banners = useToastStore.getState().toasts
    expect(banners).toHaveLength(1)
    if (roomActive) expect(banners[0].message).toContain('The revised draft is ready.')
    else expect(banners[0].roomBanner?.body).toBe('The review agenda is ready.')
  })

  it('continues catch-up when clean logout retires a pending room alert lookup', async () => {
    // FLM-1908: a cancelled room lookup must not stop delivery to another target.
    setStorageScopeJid(accountId)
    let releaseCache: (() => void) | undefined
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      invoke.mockImplementation(command => Promise.resolve(command === postCommand))
      connectionStore.setState({ windowVisible: true })
      status = 'reconnecting'
      const { rerender } = renderHook(() => useDesktopNotifications())
      act(() => { status = 'online'; rerender() })
      const [chat, earlier] = chatNotificationFixture({ id: peer }, {
        id: 'release-notes', body: 'The release notes are ready.', timestamp: new Date('2026-12-18T15:00:00Z'),
      })
      const [entity, pending] = roomNotificationFixture({ jid: room }, {
        id: 'review', stanzaId: 'design-review', body: 'The review starts at four.', timestamp: new Date('2026-12-18T15:01:00Z'),
      })
      await act(async () => {
        await events.onConversationMessage?.(chat, earlier)
        await events.onRoomMessage?.(entity, pending)
      })
      roomNotificationFixture({ jid: room }, {
        id: 'agenda', stanzaId: 'design-agenda', body: 'The agenda is available.', timestamp: new Date('2026-12-18T15:02:00Z'),
      })
      releaseCache = await prepareMessageCacheLogout(accountId)
      await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
      expect(operations().map(([command, data]) => [command, data.notification?.target.messageId])).toEqual([[postCommand, 'release-notes']])
      expect(useToastStore.getState().toasts.map(({ message }) => message)).toEqual([expect.stringContaining('The release notes are ready.')])
    } finally {
      releaseCache?.()
      setStorageScopeJid(null)
    }
  })

  it.each([
    ['chat', true], ['room', true], ['room', false],
  ] as const)('rechecks a zero-count %s read after coverage completes (row still visible: %s)', async (kind, staysVisible) => {
    const address = kind === 'chat' ? peer : room
    const [entity, latest] = kind === 'chat'
      ? chatNotificationFixture({ id: peer, unreadCount: 0 }, { id: 'notes', body: 'The notes are ready.' })
      : roomNotificationFixture({ jid: room, unreadCount: 0 }, { id: 'notes', body: 'The notes are ready.' })
    expect(entity.unreadCount).toBe(0)
    if (kind === 'chat') chatStore.setState({ activeConversationId: peer })
    else roomStore.setState({ activeRoomJid: room })
    invoke.mockImplementation(command => Promise.resolve(command === 'get_windows_foreground'))
    renderHook(() => useDesktopNotifications())
    const row = messageRowId(latest)!
    if (kind === 'chat') chatStore.getState().markReadToNewest(peer)
    else roomStore.getState().markReadToNewest(room)
    let visible = true
    // The already-read cached tail is visible, but may be older than a retained toast.
    reportWindowsLiveEdgeRead(kind, address, row, () => visible)
    await act(async () => {})
    expect(operations()).toEqual([])

    const caughtUp = { isLoading: false, error: null, hasQueried: true, isHistoryComplete: false, isCaughtUpToLive: true }
    visible = staysVisible
    await act(async () => {
      if (kind === 'chat') chatStore.setState({ mamQueryStates: new Map([[address, caughtUp]]) })
      else roomStore.setState({ mamQueryStates: new Map([[address, caughtUp]]) })
    })
    expect(invoke).toHaveBeenCalledWith('get_windows_foreground')
    expect(operations()).toEqual(staysVisible ? [[clearCommand, {
      navType: kind === 'chat' ? 'conversation' : 'room', navTarget: address, accountId,
    }]] : [])
  })

  it('does not resurrect a message whose avatar preparation completed after reading', async () => {
    const avatar = deferred<undefined>()
    vi.mocked(getNotificationAvatarUrl).mockReturnValueOnce(avatar.promise)
    renderHook(() => useDesktopNotifications())
    const stale = deliverChat('old-agenda', 'The agenda is available.')
    await waitFor(() => expect(getNotificationAvatarUrl).toHaveBeenCalled())
    act(readChat)
    avatar.resolve(undefined)
    await act(async () => { await stale })
    expect(operations()).toEqual([[clearCommand, { navType: 'conversation', navTarget: peer, accountId }]])
  })

  it('drops a queued clear when the account changes before native submission', async () => {
    const oldPost = deferred<boolean>()
    invoke.mockImplementation(command => command === postCommand ? oldPost.promise : Promise.resolve(false))
    renderHook(() => useDesktopNotifications())
    const first = deliverChat('lunch', 'Lunch is at noon.')
    await waitFor(() => expect(operations()).toHaveLength(1))
    act(() => { readChat(); connectionStore.setState({ jid: 'taylor@example.net/desktop' }) })
    oldPost.resolve(false)
    await act(async () => { await first })
    expect(operations().map(([command]) => command)).toEqual([postCommand])
  })
})
