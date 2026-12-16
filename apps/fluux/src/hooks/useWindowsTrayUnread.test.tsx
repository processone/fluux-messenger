import { act, cleanup, renderHook } from '@testing-library/react'
import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { chatStore, connectionStore, XMPPProvider } from '@fluux/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { useNotificationBadge } from './useNotificationBadge'

vi.unmock('@fluux/sdk')
vi.unmock('@fluux/sdk/react')

const alice = 'alice@example.test'
const bob = 'bob@example.test'
const ipc = vi.fn()
const trayUpdates = () => ipc.mock.calls.filter(([command]) => command === 'set_tray_unread')
const windowBadge = () => ipc.mock.calls.filter(([command]) => command === 'plugin:window|set_badge_count').at(-1)?.[1]

function receive(jid: string, id: string, body: string) {
  act(() => chatStore.getState().addMessage({
    type: 'chat', id, originId: id, stanzaId: undefined, conversationId: jid, from: `${jid}/phone`, body,
    timestamp: new Date('2026-12-15T10:00:00Z'), isOutgoing: false,
  }))
}

function read(jid: string) {
  act(() => chatStore.getState().markAsRead(jid))
}

describe('Windows tray unread mark (issue #1125)', () => {
  const restores: (() => void)[] = []

  beforeEach(() => {
    ipc.mockReset()
    mockIPC(ipc)
    mockWindows('main')
    const connection = connectionStore.getState()
    const wasVisible = connection.windowVisible
    connection.setWindowVisible(false)
    restores.push(() => connection.setWindowVisible(wasVisible))
    for (const [id, name] of [[alice, 'Alice'], [bob, 'Bob']]) {
      chatStore.getState().addConversation({ id, name, type: 'chat', unreadCount: 0 })
    }
  })

  afterEach(() => {
    cleanup()
    clearMocks()
    chatStore.getState().reset()
    while (restores.length) restores.pop()?.()
  })

  it('marks the tray at the first unread chat and clears it only after the last read', async () => {
    restores.push(setPlatformForTesting({ shell: 'desktop', os: 'windows' }))
    renderHook(useNotificationBadge, { wrapper: XMPPProvider })
    expect(trayUpdates()).toEqual([])

    receive(alice, 'train-time', 'The train arrives at 10:30.')
    await vi.waitFor(() => expect(trayUpdates()).toEqual([['set_tray_unread', { unread: true }]]))

    receive(bob, 'platform-number', 'I will meet you on platform 3.')
    await vi.waitFor(() => expect(windowBadge()).toEqual({ label: 'main', value: 2 }))
    read(alice)
    await vi.waitFor(() => expect(windowBadge()).toEqual({ label: 'main', value: 1 }))
    expect(trayUpdates()).toEqual([['set_tray_unread', { unread: true }]])

    read(bob)
    await vi.waitFor(() => expect(trayUpdates()).toEqual([
      ['set_tray_unread', { unread: true }],
      ['set_tray_unread', { unread: false }],
    ]))
    await vi.waitFor(() => expect(windowBadge()).toEqual({ label: 'main', value: undefined }))
  })

  it('clears the mark when leaving the signed-in layout with an unread chat', async () => {
    restores.push(setPlatformForTesting({ shell: 'desktop', os: 'windows' }))
    const { unmount } = renderHook(useNotificationBadge, { wrapper: XMPPProvider })
    receive(alice, 'train-time', 'The train arrives at 10:30.')
    await vi.waitFor(() => expect(trayUpdates()).toEqual([['set_tray_unread', { unread: true }]]))
    unmount()
    await vi.waitFor(() => expect(trayUpdates()).toEqual([
      ['set_tray_unread', { unread: true }],
      ['set_tray_unread', { unread: false }],
    ]))
  })

  it('waits for the pending tray mark before sending a newer clear', async () => {
    restores.push(setPlatformForTesting({ shell: 'desktop', os: 'windows' }))
    let completeMark!: () => void
    const pendingMark = new Promise<void>((resolve) => { completeMark = resolve })
    ipc.mockImplementation((command, args) => {
      if (command === 'set_tray_unread' && args.unread) return pendingMark
    })

    renderHook(useNotificationBadge, { wrapper: XMPPProvider })
    receive(alice, 'train-time', 'The train arrives at 10:30.')
    try {
      await vi.waitFor(() => expect(trayUpdates()).toEqual([['set_tray_unread', { unread: true }]]))
      await vi.waitFor(() => expect(windowBadge()).toEqual({ label: 'main', value: 1 }))
      read(alice)
      await vi.waitFor(() => expect(windowBadge()).toEqual({ label: 'main', value: undefined }))
      expect(trayUpdates()).toEqual([['set_tray_unread', { unread: true }]])
    } finally {
      completeMark()
    }

    await vi.waitFor(() => expect(trayUpdates()).toEqual([
      ['set_tray_unread', { unread: true }],
      ['set_tray_unread', { unread: false }],
    ]))
  })

  it('leaves other desktop trays alone', async () => {
    restores.push(setPlatformForTesting({ shell: 'desktop', os: 'linux' }))
    renderHook(useNotificationBadge, { wrapper: XMPPProvider })
    receive(alice, 'train-time', 'The train arrives at 10:30.')
    await vi.waitFor(() => expect(windowBadge()).toEqual({ label: 'main', value: 1 }))
    expect(trayUpdates()).toEqual([])
  })
})
