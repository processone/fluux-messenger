import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { setPlatformForTesting } from '@/platform'

type Listener = () => void
function store<T>(initial: T) {
  let state = initial
  const listeners = new Set<Listener>()
  return {
    getState: () => state,
    subscribe: (listener: Listener) => { listeners.add(listener); return () => void listeners.delete(listener) },
    set: (next: T) => { state = next; listeners.forEach(listener => listener()) },
  }
}

const stores = vi.hoisted(() => ({ room: null as unknown, roster: null as unknown, connection: null as unknown }))
vi.mock('@fluux/sdk', async () => ({
  resolveNotifyLevel: (await import('../../../../packages/fluux-sdk/src/core/notifyLevel')).resolveNotifyLevel,
  get roomStore() { return stores.room },
  get rosterStore() { return stores.roster },
  get connectionStore() { return stores.connection },
}))
const persist = vi.fn().mockResolvedValue(undefined)
const clear = vi.fn().mockResolvedValue(undefined)
vi.mock('@/utils/pushQuietRooms', () => ({
  persistPushQuietRooms: (...args: unknown[]) => persist(...args),
  clearPushQuietRooms: () => clear(),
}))

import { usePushQuietRooms } from './usePushQuietRooms'

type Room = { jid: string; notifyOffPersistent?: boolean; notifyOff?: boolean; notifyAll?: boolean }
const rooms = (...list: Room[]) => ({ rooms: new Map(list.map(room => [room.jid, room])) })

describe('usePushQuietRooms', () => {
  // Intent: the service worker learns which rooms are Off, so closed-app pushes are quiet.
  let roomState: ReturnType<typeof store<ReturnType<typeof rooms>>>
  let rosterState: ReturnType<typeof store<{ accountJid: string; isLoaded: boolean }>>
  let connectionState: ReturnType<typeof store<{ jid: string | null }>>
  let restore: () => void

  beforeEach(() => {
    persist.mockClear()
    clear.mockClear()
    roomState = store(rooms())
    rosterState = store({ accountJid: 'me@example.com', isLoaded: true as boolean })
    connectionState = store({ jid: 'me@example.com/web' as string | null })
    stores.room = roomState
    stores.roster = rosterState
    stores.connection = connectionState
    restore = setPlatformForTesting({ shell: 'web' })
  })
  afterEach(() => restore())

  it('shares every known room and the Off ones, saved or for the session', () => {
    roomState.set(rooms(
      { jid: 'saved@muc.example.com', notifyOffPersistent: true },
      { jid: 'session@muc.example.com', notifyOff: true },
      { jid: 'all@muc.example.com', notifyOffPersistent: true, notifyAll: true },
      { jid: 'plain@muc.example.com' },
    ))
    renderHook(() => usePushQuietRooms())
    expect(persist).toHaveBeenLastCalledWith(
      ['saved@muc.example.com', 'session@muc.example.com', 'all@muc.example.com', 'plain@muc.example.com'],
      ['saved@muc.example.com', 'session@muc.example.com'],
    )
  })

  it('shares again when a room leaves Off and not when nothing changed', () => {
    roomState.set(rooms({ jid: 'saved@muc.example.com', notifyOffPersistent: true }))
    renderHook(() => usePushQuietRooms())
    roomState.set(rooms({ jid: 'saved@muc.example.com', notifyOffPersistent: true }))
    expect(persist).toHaveBeenCalledTimes(1)
    roomState.set(rooms({ jid: 'saved@muc.example.com' }))
    expect(persist).toHaveBeenLastCalledWith(['saved@muc.example.com'], [])
  })

  it('shares nothing before the account roster has loaded', () => {
    rosterState.set({ accountJid: 'me@example.com', isLoaded: false })
    roomState.set(rooms({ jid: 'saved@muc.example.com', notifyOffPersistent: true }))
    renderHook(() => usePushQuietRooms())
    expect(persist).not.toHaveBeenCalled()
  })

  it('forgets the Off rooms when the account signs out', () => {
    renderHook(() => usePushQuietRooms())
    connectionState.set({ jid: null })
    expect(clear).toHaveBeenCalledTimes(1)
  })
})
