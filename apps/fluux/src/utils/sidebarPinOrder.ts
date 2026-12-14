import type { PinnedConversation, roomStore } from '@fluux/sdk'
import { getBareJid } from '@fluux/sdk/core'

/** Project pins onto eligible rows; the store's order and the list's eligibility are independent. */
function partitionByPins<T>(
  rows: readonly T[],
  pins: readonly PinnedConversation[],
  kind: PinnedConversation['kind'],
  getJid: (row: T) => string,
): { pinned: T[]; remaining: readonly T[] } {
  if (pins.length === 0) return { pinned: [], remaining: rows }
  const rowsByJid = new Map<string, T>()
  for (const row of rows) {
    const jid = getBareJid(getJid(row))
    if (!rowsByJid.has(jid)) rowsByJid.set(jid, row)
  }
  const pinned: T[] = []
  for (const pin of pins) {
    if (pin.kind !== kind) continue
    const jid = getBareJid(pin.jid)
    const row = rowsByJid.get(jid)
    if (row === undefined) continue
    pinned.push(row)
    rowsByJid.delete(jid)
  }
  const promoted = new Set(pinned)
  return { pinned, remaining: rows.filter((row) => !promoted.has(row)) }
}

export function messageSidebarOrder(ids: string[], pins: readonly PinnedConversation[]): string[] {
  if (!pins.some((pin) => pin.kind === 'chat')) return ids
  const { pinned, remaining } = partitionByPins(ids, pins, 'chat', (id) => id)
  return [...pinned, ...remaining]
}

type RoomSection = 'quick' | 'joined' | 'bookmarked'

export function roomSidebarEntries(
  rooms: Pick<ReturnType<typeof roomStore.getState>, 'roomSidebarJids' | 'getRoom'>,
  pins: readonly PinnedConversation[],
): string[] {
  const entries = rooms.roomSidebarJids()
  const pendingFavorites = new Map<string, string>()
  for (const pin of pins) {
    if (pin.kind !== 'room') continue
    const room = rooms.getRoom(getBareJid(pin.jid))
    // The store groups pending joins with Joined; a pinned favorite stays put until confirmation.
    if (room?.isBookmarked && room.isJoining && !room.joined) {
      pendingFavorites.set(`joined ${room.jid}`, `bookmarked ${room.jid}`)
    }
  }
  return pendingFavorites.size ? entries.map((entry) => pendingFavorites.get(entry) ?? entry) : entries
}

export function roomSidebarOrder(entries: string[], pins: readonly PinnedConversation[]) {
  const rows = entries.map((entry) => {
    const separator = entry.indexOf(' ')
    return { section: entry.slice(0, separator) as RoomSection, jid: entry.slice(separator + 1) }
  })
  const { pinned, remaining } = partitionByPins(rows, pins, 'room', (row) => row.jid)
  const sections: Record<RoomSection, string[]> = { quick: [], joined: [], bookmarked: [] }
  for (const { section, jid } of [...pinned, ...remaining]) sections[section].push(jid)
  return { ids: [...sections.quick, ...sections.joined, ...sections.bookmarked], ...sections }
}
