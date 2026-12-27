import { roomActivityTone } from '@fluux/sdk'

type Entity = Parameters<typeof roomActivityTone>[0]
type Meta = { mentionsCount: number }

/**
 * Whether the Rooms tab's accent dot is for an @ mention. It reuses the per-room predicate behind
 * the dot, so a muted, Off or not-joined room with old mentions never raises the cue; a
 * notify-all room with plain unread messages stays an accent dot without the mention mark.
 */
export function hasEligibleRoomMention(
  entities: ReadonlyMap<string, Partial<Entity>>,
  meta: ReadonlyMap<string, Entity & Meta>,
): boolean {
  for (const [jid, entity] of entities) {
    const m = meta.get(jid)
    if (m && m.mentionsCount > 0 && roomActivityTone({ ...entity, ...m }) === 'accent') return true
  }
  return false
}
