import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { chatStore, roomStore, rosterStore } from '@fluux/sdk'
import { setPlatformForTesting } from '@/platform'
import { startStoreDiagnostics, STORES_SETTLE_MS } from './storeDiagnostics'

// The line reads the real stores: the shared stand-ins have no joins to wait for.
vi.unmock('@fluux/sdk')

// The approved plan's part 1: a second line, once stores load, with the
// virtualization setting and counts of conversations and joined rooms.
describe('store diagnostics line', () => {
  let restorePlatform: () => void
  let stop: () => void
  const info = vi.fn()
  const lines = () => info.mock.calls.map(([line]) => line).filter((line) => String(line).startsWith('[StoreDiagnostics]'))
  const room = (jid: string, joined: boolean, isJoining = false) =>
    ({ jid, name: jid, nickname: 'me', joined, isJoining, isBookmarked: true, occupants: new Map(), typingUsers: new Set(), unreadCount: 0, mentionsCount: 0 }) as never

  beforeEach(() => {
    vi.useFakeTimers()
    restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    vi.spyOn(console, 'info').mockImplementation(info)
    ;(window as { __consoleForwardingActive?: boolean }).__consoleForwardingActive = true
    chatStore.getState().reset()
    roomStore.getState().reset()
    rosterStore.getState().reset()
    info.mockClear()
    stop = startStoreDiagnostics()
  })

  afterEach(() => {
    stop()
    restorePlatform()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('waits for a late sign-in and its joins, and counts joined rooms only', () => {
    vi.advanceTimersByTime(60 * 60_000)
    rosterStore.getState().setContacts([], 'me@example.org')
    vi.advanceTimersByTime(STORES_SETTLE_MS * 2)
    expect(lines()).toEqual([])

    roomStore.getState().addRoom(room('bookmark@conference.example.org', false))
    roomStore.getState().addRoom(room('dev@conference.example.org', false, true))
    roomStore.getState().markBookmarksLoaded()
    vi.advanceTimersByTime(STORES_SETTLE_MS * 2)
    expect(lines()).toEqual([])

    roomStore.getState().setRoomJoined('dev@conference.example.org', true)
    vi.advanceTimersByTime(STORES_SETTLE_MS)
    expect(lines()).toEqual(['[StoreDiagnostics] virtualization=on conversations=0 joined_rooms=1 contacts=0'])

    roomStore.getState().setRoomJoined('bookmark@conference.example.org', true)
    vi.advanceTimersByTime(STORES_SETTLE_MS * 2)
    expect(lines()).toHaveLength(1)
  })
})
