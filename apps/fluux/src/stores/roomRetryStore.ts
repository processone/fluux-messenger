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

// Not in the store's state: nothing renders from it. The failure handler reads it when the text arrives, and a
// toast waiting for the notice reads it when the notice may have come into view. A mounted room can still be out
// of sight, under the compact member list or behind a loading pane; the layout then makes it inert or hidden.
const shownNotices = new Map<string, Set<Element>>()

/** Registers where a room's notice of kept text shows, until the returned release runs. */
export function showRoomRetries(account: string, room: string, place: Element): () => void {
  const key = roomRetryKey(account, room)
  const places = shownNotices.get(key) ?? new Set<Element>()
  places.add(place)
  shownNotices.set(key, places)
  if (waiting.size) runWaiting()
  return () => {
    places.delete(place)
    if (places.size === 0 && shownNotices.get(key) === places) shownNotices.delete(key)
  }
}

function noticeShown(key: string): boolean {
  for (const place of shownNotices.get(key) ?? []) {
    if (place.isConnected && !place.closest('[inert], [aria-hidden="true"]')) return true
  }
  return false
}

export function roomRetriesShown(account: string, room: string): boolean {
  return noticeShown(roomRetryKey(account, room))
}

const waiting = new Map<string, Set<() => void>>()
// Watched only while something waits: the layout sets and lifts these attributes often.
let watcher: MutationObserver | undefined

function stopWatchingWhenIdle() {
  if (waiting.size) return
  watcher?.disconnect()
  watcher = undefined
}

function runWaiting() {
  for (const [key, runs] of waiting) {
    if (!noticeShown(key)) continue
    waiting.delete(key)
    for (const run of runs) run()
  }
  stopWatchingWhenIdle()
}

/**
 * Runs `run` once the room's notice of kept text comes into view, unless the returned release runs first.
 * The notice comes into view when it mounts, or when the layout lifts inert or aria-hidden from above it.
 */
export function whenRoomRetriesShown(account: string, room: string, run: () => void): () => void {
  const key = roomRetryKey(account, room)
  const runs = waiting.get(key) ?? new Set<() => void>()
  runs.add(run)
  waiting.set(key, runs)
  if (!watcher) {
    watcher = new MutationObserver(runWaiting)
    watcher.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['inert', 'aria-hidden'] })
  }
  return () => {
    runs.delete(run)
    if (runs.size === 0 && waiting.get(key) === runs) waiting.delete(key)
    stopWatchingWhenIdle()
  }
}

export function selectRoomRetries(account: string | null, room: string) {
  return (state: RoomRetryState): RoomRetry[] => account ? state.retries[roomRetryKey(account, room)] ?? NONE : NONE
}
