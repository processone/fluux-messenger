import { resolveNotifyLevel } from '@fluux/sdk'

/** Bare JIDs of the rooms whose notification level in effect is Off, sorted. */
export function quietRoomJids(rooms: Iterable<{ jid: string } & Parameters<typeof resolveNotifyLevel>[0]>): string[] {
  const quiet: string[] = []
  for (const room of rooms) {
    if (resolveNotifyLevel(room) === 'none') quiet.push(room.jid)
  }
  return quiet.sort()
}

/**
 * Bare JIDs of the rooms whose notification level in effect is Mentions only, sorted. The iPhone
 * extension drops a readable push from these rooms that mentions neither the user nor everyone.
 */
export function mentionsOnlyRoomJids(rooms: Iterable<{ jid: string } & Parameters<typeof resolveNotifyLevel>[0]>): string[] {
  const jids: string[] = []
  for (const room of rooms) {
    if (resolveNotifyLevel(room) === 'mentions') jids.push(room.jid)
  }
  return jids.sort()
}
