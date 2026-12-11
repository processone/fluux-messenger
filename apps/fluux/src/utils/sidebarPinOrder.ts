import type { PinnedConversation } from '@fluux/sdk'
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

/** Decode the SDK's section-encoded rows without changing the order within each section. */
export function roomSidebarOrder(entries: string[], pins: readonly PinnedConversation[]) {
  const rows = entries.map((entry) => {
    const separator = entry.indexOf(' ')
    return { section: entry.slice(0, separator) as RoomSection, jid: entry.slice(separator + 1) }
  })
  const { pinned, remaining } = partitionByPins(rows, pins, 'room', (row) => row.jid)
  return {
    ids: [...pinned, ...remaining].map((row) => row.jid),
    pinned,
    quick: remaining.filter((row) => row.section === 'quick').map((row) => row.jid),
    joined: remaining.filter((row) => row.section === 'joined').map((row) => row.jid),
    bookmarked: remaining.filter((row) => row.section === 'bookmarked').map((row) => row.jid),
  }
}
