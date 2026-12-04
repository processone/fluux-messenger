/**
 * How much the stores hold, as one fluux.log line once they have loaded and one
 * line in a diagnostics export. Counts only: no address, name or message text.
 */
import { chatStore, roomStore, rosterStore } from '@fluux/sdk'
import { isFeatureEnabled } from './featureFlags'
import { logToFile } from './startupDiagnostics'
import { platform } from '@/platform'

/** How long the stores must stay loaded, with no join pending, before they are counted. */
export const STORES_SETTLE_MS = 3000

export function formatStoreLine(label: string): string {
  const virtualization = isFeatureEnabled('enableMessageVirtualization') ? 'on' : 'off'
  return (
    `${label} virtualization=${virtualization} ` +
    `conversations=${chatStore.getState().conversations.size} ` +
    `joined_rooms=${roomStore.getState().joinedRooms().length} ` +
    `contacts=${rosterStore.getState().contacts.size}`
  )
}

/**
 * Roster and bookmarks arrive separately, and bookmarked rooms are joined after
 * that, so the roster alone would count no room.
 */
function storesLoaded(): boolean {
  if (!rosterStore.getState().isLoaded) return false
  const rooms = roomStore.getState()
  return rooms.bookmarksLoaded && !Array.from(rooms.rooms.values()).some((room) => room.isJoining)
}

/**
 * Log `[StoreDiagnostics]` once, however late the person signs in. Returns a
 * function that stops watching.
 */
export function startStoreDiagnostics(): () => void {
  if (!platform().hasNativeLogFiles) return () => {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const unsubscribers: Array<() => void> = []
  const stop = () => {
    clearTimeout(timer)
    timer = undefined
    unsubscribers.splice(0).forEach((unsubscribe) => unsubscribe())
  }
  const check = () => {
    if (!storesLoaded()) {
      clearTimeout(timer)
      timer = undefined
      return
    }
    // Not restarted by later changes: arriving messages would postpone it for ever.
    timer ??= setTimeout(() => {
      stop()
      logToFile(formatStoreLine('[StoreDiagnostics]'))
    }, STORES_SETTLE_MS)
  }
  unsubscribers.push(rosterStore.subscribe(check), roomStore.subscribe(check))
  check()
  return stop
}
