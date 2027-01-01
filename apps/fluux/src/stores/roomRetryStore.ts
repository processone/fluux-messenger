import { create } from 'zustand'

/** An encrypted room message an interrupted connection left unconfirmed. */
export interface RoomRetry {
  /** The id of the stanza that was never confirmed; a retry sends a new one. */
  id: string
  body: string
}

/**
 * Kept in memory only, per account and room, and never merged into the room's draft: sent from
 * the composer, the text could go out in cleartext once the room's protection is off. It leaves
 * only through the send that requires room encryption.
 */
interface RoomRetryState {
  retries: Record<string, RoomRetry[]>
  add: (account: string, room: string, retry: RoomRetry) => void
  remove: (account: string, room: string, id: string) => void
  forgetAccount: (account: string) => void
}

const NONE: RoomRetry[] = []

export function roomRetryKey(account: string, room: string): string {
  return `${account}\n${room}`
}

export const useRoomRetryStore = create<RoomRetryState>((set) => ({
  retries: {},
  add: (account, room, retry) => set((state) => {
    const key = roomRetryKey(account, room)
    const kept = state.retries[key] ?? NONE
    if (kept.some(item => item.id === retry.id)) return state
    return { retries: { ...state.retries, [key]: [...kept, retry] } }
  }),
  remove: (account, room, id) => set((state) => {
    const key = roomRetryKey(account, room)
    const kept = state.retries[key]
    if (!kept?.some(item => item.id === id)) return state
    const rest = kept.filter(item => item.id !== id)
    const retries = { ...state.retries }
    if (rest.length) retries[key] = rest
    else delete retries[key]
    return { retries }
  }),
  forgetAccount: (account) => set((state) => ({
    retries: Object.fromEntries(Object.entries(state.retries).filter(([key]) => !key.startsWith(`${account}\n`))),
  })),
}))

export function selectRoomRetries(account: string | null, room: string) {
  return (state: RoomRetryState): RoomRetry[] => account ? state.retries[roomRetryKey(account, room)] ?? NONE : NONE
}
