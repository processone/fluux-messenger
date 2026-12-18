import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { chatStore, connectionStore, currentViewportGeneration, getStorageScopeJid, reportViewport, roomStore } from '@fluux/sdk'
import { setPlatformForTesting } from '@/platform'
import { registerViewportBottomRef, _resetViewportRegistryForTesting } from '@/utils/viewportAtBottom'
import { FOREGROUND_DEADLINE_MS } from '@/utils/windowsForeground'
import { resetNotificationFixtures } from './notification.testHelpers'
import { useDesktopNotifications } from './useDesktopNotifications'
import { useWindowVisibility } from './useWindowVisibility'
import { THROTTLE_MS, useViewportObserver } from './useViewportObserver'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { messageRowId, messageRowRefFromRowId } from '@/components/conversation/messageRowIdentity'

vi.mock('@fluux/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@fluux/sdk')>(),
  usePresence: () => ({ presenceStatus: 'online' }),
  useConnectionStatus: () => ({ status }),
}))
vi.unmock('@fluux/sdk/stores')
vi.mock('@/utils/dismissNotification', () => ({ dismissNotification: vi.fn() }))
vi.mock('@/utils/tauriPlatform', () => ({ isMobileTauri: async () => false }))
vi.mock('@/utils/notificationAvatar', () => ({ getNotificationAvatarUrl: prepareAvatar }))
vi.mock('./useNavigateToTarget', () => ({ useNavigateToTarget: () => ({}) }))
vi.mock('./useNotificationPermission', () => ({ useNotificationPermission: () => {}, getNotificationPermissionGranted: () => true }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

let onForeground: ((event: { payload: boolean }) => void) | undefined
let status: 'disconnected' | 'online'
const { readForeground, invoke, prepareAvatar } = vi.hoisted(() => ({
  readForeground: vi.fn<() => Promise<boolean>>(),
  invoke: vi.fn(),
  prepareAvatar: vi.fn<() => Promise<string | undefined>>(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: typeof onForeground) => {
    if (name === 'windows-foreground-changed') onForeground = handler
    return () => { if (onForeground === handler) onForeground = undefined }
  },
}))

const PEER = 'morgan@example.test'
const ROOM = 'studio@conference.example.test'
const inFront = () => connectionStore.getState().windowVisible
const alerts = () => invoke.mock.calls.filter(([name]) => name === 'post_windows_message_alert')
let restorePlatform: () => void

beforeEach(() => {
  restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  resetNotificationFixtures()
  status = 'disconnected'
  useSettingsStore.setState({ inAppBannerEnabled: true })
  useToastStore.setState({ toasts: [] })
  prepareAvatar.mockReset().mockResolvedValue(undefined)
  readForeground.mockReset().mockResolvedValue(true)
  invoke.mockReset().mockImplementation(async (name: string) => name === 'get_windows_foreground' ? readForeground() : null)
})

afterEach(() => {
  cleanup()
  _resetViewportRegistryForTesting()
  resetNotificationFixtures()
  useToastStore.setState({ toasts: [] })
  restorePlatform()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const mount = async () => {
  const hooks = renderHook(() => { useWindowVisibility(); useDesktopNotifications() })
  await act(async () => {})
  expect(inFront()).toBe(true)
  return hooks
}
const foregroundEvent = async (payload: boolean) => {
  await act(async () => { onForeground?.({ payload }) })
}

function openThread(kind: 'chat' | 'room') {
  const activeChat = kind === 'chat'
  if (activeChat) {
    chatStore.getState().addConversation({ id: PEER, name: 'Morgan', type: 'chat', unreadCount: 0 })
    chatStore.getState().setActiveConversation(PEER)
  } else {
    roomStore.getState().addRoom({ jid: ROOM, name: 'Studio', nickname: 'alex', joined: true, isBookmarked: false,
      occupants: new Map(), unreadCount: 0, mentionsCount: 0, typingUsers: new Set(), notifyAll: true })
    roomStore.getState().setActiveRoom(ROOM)
  }
  const bottom = { current: true }
  registerViewportBottomRef(activeChat ? 'conversation' : 'room', activeChat ? PEER : ROOM, bottom)
  const key = { kind, entityId: activeChat ? PEER : ROOM, accountScope: getStorageScopeJid() ?? '' }
  reportViewport(key, currentViewportGeneration(key), 'at-edge')
  const entity = () => activeChat ? chatStore.getState().conversations.get(PEER) : roomStore.getState().rooms.get(ROOM)
  const now = Date.now()
  const deliver = async (id: string, seconds: number, body: string) => {
    const message = { id, stanzaId: id, originId: undefined, timestamp: new Date(now + seconds * 1000), body, isOutgoing: false }
    await act(async () => {
      if (activeChat) chatStore.getState().addMessage({ ...message, type: 'chat', conversationId: PEER, from: PEER }, { isLiveArrival: true })
      else await roomStore.getState().addMessage(ROOM, { ...message, type: 'groupchat', roomJid: ROOM,
        from: `${ROOM}/morgan`, nick: 'morgan', occupantId: 'morgan-occupant' }, { isLiveArrival: true })
    })
  }
  return { bottom, entity, deliver, key }
}

// FLM-1765: a Windows minimize must not drop an alert or mark the active chat or room read.
it.each(['chat', 'room'] as const)('leaves a live-edge %s unread and alerts before the loss event arrives', async kind => {
  await mount()
  const { entity, deliver } = openThread(kind)
  const pointer = entity()?.readPointer
  readForeground.mockResolvedValue(false)
  await deliver('desk-190', 1, 'I left the tickets at the front desk.')
  expect(inFront()).toBe(true)
  expect(entity()?.unreadCount).toBe(1)
  expect(entity()?.readPointer).toEqual(pointer)
  expect(alerts()).toEqual([['post_windows_message_alert', expect.objectContaining({
    notification: expect.objectContaining({ target: expect.objectContaining({ messageId: 'desk-190' }) }),
  })]])
})

// FLM-1767: a missing focus reply cannot block later message delivery.
it('delivers both messages unread while the native reply is missing', async () => {
  vi.useFakeTimers()
  await mount()
  const { entity, deliver } = openThread('chat')
  let release!: (value: boolean) => void
  const heldReply = new Promise<boolean>(resolve => { release = resolve })
  invoke.mockImplementation((name: string) => name === 'get_windows_foreground' || name === 'post_windows_message_alert' ? heldReply : Promise.resolve(null))
  try {
    await foregroundEvent(true)
    await deliver('desk-191', 0, 'Meet me in the lobby.')
    await deliver('desk-192', 1, 'I am by the north entrance.')
    expect(entity()?.unreadCount).toBe(2)
    expect(entity()?.lastMessage?.id).toBe('desk-192')
    expect(alerts()).toHaveLength(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(FOREGROUND_DEADLINE_MS) })
    expect(inFront()).toBe(false)
    expect(entity()?.unreadCount).toBe(2)
    expect(alerts()).toHaveLength(2)
  } finally { await act(async () => { release(false) }) }
})

// FLM-1767: a reply sampled before focus loss must not suppress the alert.
it('keeps an arrival unread and alerts if a pending positive sample is invalidated', async () => {
  await mount()
  const { entity, deliver } = openThread('chat')
  let resolveProbe!: (value: boolean) => void
  readForeground.mockReturnValueOnce(new Promise(resolve => { resolveProbe = resolve })).mockResolvedValue(false)
  await foregroundEvent(true)
  await deliver('desk-193', 0, 'The lobby doors are open now.')
  await foregroundEvent(false)
  await act(async () => { resolveProbe(true) })
  expect(inFront()).toBe(false)
  expect(entity()?.unreadCount).toBe(1)
  expect(alerts()).toHaveLength(1)
})

function mountRows(kind: 'chat' | 'room', onVisibleRows?: (rows: readonly string[], isCurrent: () => boolean) => void) {
  const conversationId = kind === 'chat' ? PEER : ROOM
  const store = kind === 'chat' ? chatStore : roomStore
  const message = store.getState().messages.get(conversationId)![0]
  const scrollContainer = document.createElement('div')
  scrollContainer.getBoundingClientRect = () => new DOMRect(0, 0, 400, 250)
  const row = document.createElement('div')
  row.dataset.messageId = message.id
  row.dataset.messageRowId = messageRowId(message)
  const moveRow = (top: number) => { row.getBoundingClientRect = () => new DOMRect(0, top, 400, 50) }
  moveRow(390)
  scrollContainer.append(row)
  document.body.append(scrollContainer)
  let observeRows!: (entries: IntersectionObserverEntry[]) => void
  class ViewportIntersection implements IntersectionObserver {
    readonly root = scrollContainer
    readonly rootMargin = '0px'
    readonly thresholds = [0.5]
    constructor(callback: IntersectionObserverCallback) {
      observeRows = entries => callback(entries, this)
    }
    observe() {}
    unobserve() {}
    takeRecords() { return [] }
    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', ViewportIntersection)
  const observer = renderHook(() => useViewportObserver({
    conversationId,
    scrollContainerRef: { current: scrollContainer },
    onMessageSeen: rowId => store.getState().advanceReadPointer(conversationId, messageRowRefFromRowId(rowId)),
    onVisibleRows,
  }))
  return {
    moveRow,
    visible: (isIntersecting: boolean) => {
      const boundingClientRect = row.getBoundingClientRect()
      const rootBounds = scrollContainer.getBoundingClientRect()
      const top = Math.max(boundingClientRect.top, rootBounds.top)
      const height = isIntersecting ? Math.max(0, Math.min(boundingClientRect.bottom, rootBounds.bottom) - top) : 0
      observeRows([{
        target: row,
        time: performance.now(),
        isIntersecting,
        boundingClientRect,
        rootBounds,
        intersectionRect: new DOMRect(boundingClientRect.left, top, boundingClientRect.width, height),
        intersectionRatio: height / boundingClientRect.height,
      }])
    },
    scroll: () => scrollContainer.dispatchEvent(new Event('scroll')),
    close: () => { observer.unmount(); scrollContainer.remove() },
  }
}

// FLM-1765: restore alone must not read the tail; the view must confirm it.
it('keeps the chat unread after a scrolled-up restore until the live row is visible', async () => {
  await mount()
  const { bottom, entity, deliver, key } = openThread('chat')
  readForeground.mockResolvedValue(false)
  await foregroundEvent(false)
  await deliver('desk-194', 0, 'I put the tickets in your mailbox.')
  bottom.current = false
  reportViewport(key, currentViewportGeneration(key), 'away')
  const view = mountRows('chat')
  try {
    readForeground.mockResolvedValue(true)
    await foregroundEvent(true)
    await act(async () => { view.visible(false) })
    expect(inFront()).toBe(true)
    expect(entity()?.unreadCount).toBe(1)
    expect(entity()?.readPointer?.identity.messageId).not.toBe('desk-194')

    bottom.current = true
    reportViewport(key, currentViewportGeneration(key), 'at-edge')
    view.moveRow(200)
    await act(async () => { view.visible(true) })
    expect(entity()?.unreadCount).toBe(0)
    expect(entity()?.readPointer?.identity.messageId).toBe('desk-194')
  } finally {
    view.close()
  }
})

// FLM-1767: a measured row cannot borrow foreground from before a scroll and minimize.
it.each(['chat', 'room'] as const)('rejects a pending foreground sample after the mounted %s viewport moves', async kind => {
  await mount()
  const { entity, deliver } = openThread(kind)
  await deliver('desk-195', 0, 'I moved the tickets to the counter.')
  const view = mountRows(kind)
  try {
    const pointer = entity()?.readPointer
    let resolveProbe!: (value: boolean) => void
    readForeground.mockReturnValueOnce(new Promise(resolve => { resolveProbe = resolve })).mockResolvedValue(false)
    const samples = readForeground.mock.calls.length
    view.moveRow(220)
    await act(async () => { view.visible(true) })
    expect(readForeground.mock.calls).toHaveLength(samples + 1)

    // Geometry changes as Windows leaves foreground, ahead of the renderer's loss event.
    view.moveRow(200)
    await act(async () => { view.scroll(); resolveProbe(true) })
    expect(inFront()).toBe(true)
    expect(entity()?.unreadCount).toBe(1)
    expect(entity()?.readPointer).toEqual(pointer)
  } finally {
    view.close()
  }
})

// FLM-1767: a second sighting of the same visible row can replace a stale probe.
it('accepts a fresh foreground observation of the same bottom row without another scroll', async () => {
  vi.useFakeTimers()
  await mount()
  const { entity, deliver } = openThread('chat')
  await deliver('desk-200', 0, 'The replacement key is at reception.')
  const view = mountRows('chat')
  try {
    let resolveProbe!: (value: boolean) => void
    readForeground.mockReturnValueOnce(new Promise(resolve => { resolveProbe = resolve }))
    view.moveRow(200)
    await act(async () => { view.visible(true) })
    await act(async () => { view.visible(true); resolveProbe(true) })
    expect(entity()?.unreadCount).toBe(1)

    await act(async () => { await vi.advanceTimersByTimeAsync(THROTTLE_MS) })
    expect(entity()?.unreadCount).toBe(0)
    expect(entity()?.readPointer?.identity.messageId).toBe('desk-200')
  } finally {
    view.close()
  }
})

// FLM-1767: room viewing evidence must follow the matching private read.
it('reports the room view only after the pending private read advances', async () => {
  vi.useFakeTimers()
  await mount()
  const { entity, deliver } = openThread('room')
  await deliver('desk-196', 0, 'I left a spare key with reception.')
  const published: { pointer: string | undefined; current: boolean }[] = []
  const view = mountRows('room', (_rows, isCurrent) => {
    published.push({ pointer: entity()?.readPointer?.identity.messageId, current: isCurrent() })
  })
  try {
    let resolveProbe!: (value: boolean) => void
    readForeground.mockReturnValueOnce(new Promise(resolve => { resolveProbe = resolve }))
    act(() => { view.visible(false) })
    await act(async () => { await vi.advanceTimersByTimeAsync(THROTTLE_MS - 1) })
    view.moveRow(200)
    await act(async () => { view.visible(true); await vi.advanceTimersByTimeAsync(1) })
    expect(published).toEqual([])

    await act(async () => { resolveProbe(true) })
    expect(published).toEqual([{ pointer: 'desk-196', current: true }])
  } finally {
    view.close()
  }
})

// FLM-1767: native foreground is not enough to show a banner for a now-read message.
it('discards a positive native reply after the conversation was read', async () => {
  await mount()
  const { deliver } = openThread('chat')
  chatStore.getState().setActiveConversation(null)
  let resolveAlert!: (value: boolean) => void
  const nativeAlert = new Promise<boolean>(resolve => { resolveAlert = resolve })
  invoke.mockImplementation((name: string) => name === 'post_windows_message_alert' ? nativeAlert : readForeground())
  await deliver('desk-197', 0, 'I have the spare key.')
  expect(alerts()).toHaveLength(1)
  act(() => chatStore.getState().markReadToNewest(PEER))
  await act(async () => { resolveAlert(true) })
  expect(useToastStore.getState().toasts).toEqual([])
  expect(alerts()).toHaveLength(1)
})

// FLM-1767: a stalled optional avatar cannot suppress a Windows catch-up alert.
it('submits both Windows catch-up alerts even if the first avatar never finishes', async () => {
  vi.useFakeTimers()
  const hooks = await mount()
  status = 'online'
  hooks.rerender()
  const older = openThread('chat')
  const newer = openThread('room')
  prepareAvatar.mockReturnValueOnce(new Promise(() => {}))
  await older.deliver('desk-198', 0, 'I have the ticket envelope.')
  await newer.deliver('desk-199', 1, 'The desk closes at six.')
  expect(alerts()).toHaveLength(0)
  await act(async () => { await vi.advanceTimersByTimeAsync(3000 + FOREGROUND_DEADLINE_MS) })
  expect(alerts().map(([, payload]) => payload.notification.target.messageId)).toEqual(['desk-199', 'desk-198'])
  expect(alerts()[0][1].notification.avatarPath).toBeNull()
})
