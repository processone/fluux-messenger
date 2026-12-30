import { useSyncExternalStore } from 'react'

import { nativeStorageReadFailed } from '@/utils/nativeLocalStorage'

export const ROOM_OMEMO_PREFIX = 'fluux:room-omemo:'
// The demo shares an origin with the app but never accesses its protection choices.
const storage = () => window.location.pathname.endsWith('/demo.html') ? sessionStorage : localStorage
const key = (account: string, room: string) => ROOM_OMEMO_PREFIX + JSON.stringify([account, room])
const changed = 'fluux:room-omemo-changed'

function read(account: string, room: string) {
  try {
    const store = storage()
    if (nativeStorageReadFailed(store)) return 'unknown'
    const value = store.getItem(key(account, room))
    return value === null ? 'off' : value === 'required' ? 'required' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** An unavailable preference store never grants permission to send plaintext. */
export function requiresRoomOmemo(account: string, room: string): boolean {
  return read(account, room) !== 'off'
}

export function setRoomOmemo(account: string, room: string, required: boolean) {
  if (!account || !room) throw new Error('Missing room or account')
  if (required) storage().setItem(key(account, room), 'required')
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
