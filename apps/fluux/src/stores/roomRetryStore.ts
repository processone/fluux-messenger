import { create } from 'zustand'

/** An encrypted room message an interrupted connection left unconfirmed. */
export interface RoomRetry {
  /** The id of the stanza that was never confirmed; a retry sends a new one. */
  id: string
  body: string
  /** A retry of this text is under way; set in the store, so it outlasts the room view that began it. */
  sending?: boolean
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
  /** Reserves the text for one retry; false when a retry of it is already under way or it is gone. */
  begin: (account: string, room: string, id: string) => boolean
  /** Ends that retry: sent text leaves, refused text stays for a later try. */
  settle: (account: string, room: string, id: string, sent: boolean) => void
  forgetAccount: (account: string) => void
}

const NONE: RoomRetry[] = []

export function roomRetryKey(account: string, room: string): string {
  return `${account}\n${room}`
}

function markSending(retries: Record<string, RoomRetry[]>, key: string, id: string, sending: boolean) {
  const kept = retries[key]
  if (!kept?.some(item => item.id === id)) return retries
  return { ...retries, [key]: kept.map(item => item.id === id ? { ...item, sending } : item) }
}

export const useRoomRetryStore = create<RoomRetryState>((set, get) => ({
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
  begin: (account, room, id) => {
    const key = roomRetryKey(account, room)
    const item = get().retries[key]?.find(kept => kept.id === id)
    if (!item || item.sending) return false
    set((state) => ({ retries: markSending(state.retries, key, id, true) }))
    return true
  },
  settle: (account, room, id, sent) => {
    if (sent) get().remove(account, room, id)
    else set((state) => ({ retries: markSending(state.retries, roomRetryKey(account, room), id, false) }))
  },
  forgetAccount: (account) => set((state) => ({
    retries: Object.fromEntries(Object.entries(state.retries).filter(([key]) => !key.startsWith(`${account}\n`))),
  })),
}))

// Not in the store's state: nothing renders from it, and the failure handler reads it only when the text arrives.
// A mounted room can still be out of sight, under the compact member list or behind a loading pane; the
// layout then makes it inert or hidden, so that is read when the text arrives.
const shownNotices = new Map<string, Set<Element>>()

/** Registers where a room's notice of kept text shows, until the returned release runs. */
export function showRoomRetries(account: string, room: string, place: Element): () => void {
  const key = roomRetryKey(account, room)
  const places = shownNotices.get(key) ?? new Set<Element>()
  places.add(place)
  shownNotices.set(key, places)
  return () => {
    places.delete(place)
    if (places.size === 0 && shownNotices.get(key) === places) shownNotices.delete(key)
  }
}

export function roomRetriesShown(account: string, room: string): boolean {
  for (const place of shownNotices.get(roomRetryKey(account, room)) ?? []) {
    if (place.isConnected && !place.closest('[inert], [aria-hidden="true"]')) return true
  }
  return false
}

export function selectRoomRetries(account: string | null, room: string) {
  return (state: RoomRetryState): RoomRetry[] => account ? state.retries[roomRetryKey(account, room)] ?? NONE : NONE
}
