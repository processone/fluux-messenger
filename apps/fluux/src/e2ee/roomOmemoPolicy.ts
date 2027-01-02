import { useSyncExternalStore } from 'react'

import { nativeStorageReadFailed } from '@/utils/nativeLocalStorage'
import { roomOmemoOffered } from './omemoAvailability'

export const ROOM_OMEMO_PREFIX = 'fluux:room-omemo:'
// The demo shares an origin with the app but never accesses its protection choices.
const storage = () => window.location.pathname.endsWith('/demo.html') ? sessionStorage : localStorage
const key = (account: string, room: string) => ROOM_OMEMO_PREFIX + JSON.stringify([account, room])
const changed = 'fluux:room-omemo-changed'

export type RoomProtocol = 'omemo2' | 'legacy'
function read(account: string, room: string): RoomProtocol | 'off' | 'required' | 'unknown' {
  // Where rooms are never protected, an unreadable store cannot block ordinary room sends.
  if (!roomOmemoOffered()) return 'off'
  try {
    const store = storage()
    if (nativeStorageReadFailed(store)) return 'unknown'
    const value = store.getItem(key(account, room))
    if (value === 'legacy' || value === 'omemo2') return value
    return value === null ? 'off' : value === 'required' ? 'required' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** An unavailable preference store never grants permission to send plaintext. */
export function requiresRoomOmemo(account: string, room: string): boolean {
  return read(account, room) !== 'off'
}

/** OMEMO is turned on for the room on this device; false too when the choice cannot be read. */
export function roomOmemoOn(account: string, room: string): boolean {
  const value = read(account, room)
  return value !== 'off' && value !== 'unknown'
}

export function roomProtocol(account: string, room: string) {
  const value = read(account, room)
  if (value === 'unknown') return 'blocked'
  return value === 'legacy' || value === 'omemo2' ? value : undefined
}

export function setRoomOmemo(account: string, room: string, required: boolean, protocol?: RoomProtocol) {
  if (!account || !room) throw new Error('Missing room or account')
  if (required) storage().setItem(key(account, room), protocol ?? 'required')
  else storage().removeItem(key(account, room))
  window.dispatchEvent(new Event(changed))
}

function subscribe(listener: () => void) {
  window.addEventListener(changed, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(changed, listener)
    window.removeEventListener('storage', listener)
  }
}

export function useRoomOmemoPolicy(account?: string | null, room?: string) {
  return useSyncExternalStore(subscribe, () => account && room ? read(account, room) : 'off')
}
