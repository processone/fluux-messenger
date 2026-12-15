/**
 * XEP-0490 markers proven unusable for the requested entity, and markers the
 * node has superseded. The proof can be absence from the archive or an exact
 * account-archive result that belongs to a different chat.
 *
 * A remote read marker the loaded slice cannot order is stashed as
 * `pendingRemoteDisplayedStanzaId`, and every later merge retries it. That is
 * correct while the marker is merely deep. It is a permanent lock once the
 * server has purged the message it names: the retry can never succeed, the
 * unread recount defers on it forever, and `publishDecision` answers `retry`
 * forever — so the entity stops publishing its read position at all. The same
 * lock arises when the exact entry exists but belongs to another chat.
 *
 * The catch-up derives the proof: the archive answering a lookup by id with
 * nothing, or a backward walk reaching the archive start without finding the
 * marker where nothing above the walk could hold it. This module is where that
 * proof is kept, so the discard
 * it authorises cannot be undone by the next thing that re-applies the same
 * dead marker.
 *
 * A superseded marker is weaker than a purged one: a later marker the resolver
 * could order has replaced it on the node (see `supersededPendingMarker`). It
 * stays stashed and retried; the record only stops the recount deferring on it.
 *
 * SESSION-SCOPED, deliberately. The rejected marker is still on the MDS node until
 * our replacement publish lands, so the `online` seed re-applies it on every
 * reconnect; without this record the entity would re-stash and re-lock before
 * the publish went out. The proof is not persisted and must not outlive a wipe
 * of local state.
 *
 * These are NEGATIVE caches and nothing more. Each records that one id no
 * longer holds the entity; it never asserts a read POSITION, and nothing here
 * can move a read pointer. A record for an id that is not the stash is inert.
 *
 * Scoped by `{accountScope, kind, entityId}` — same shape and rationale as
 * `viewportEvidence.ts` and `transientUnread.ts`: a bare entity id can collide
 * across accounts sharing the same room/chat id.
 *
 * @module Stores/Shared/PurgedMarkers
 */

export interface PurgedMarkerKey {
  kind: 'chat' | 'room'
  entityId: string
  accountScope: string
}

// U+0000 separator: account scopes/kinds/entity ids cannot contain it, so joins never collide.
const SEP = String.fromCharCode(0)

function keyString(key: PurgedMarkerKey): string {
  return `${key.accountScope}${SEP}${key.kind}${SEP}${key.entityId}`
}

/**
 * entity key → the one stanza-id recorded for it.
 *
 * One id per entity: a newer marker supersedes an older one, and only the
 * marker currently stashed can ever be proven absent or superseded, so there is
 * never a second live candidate to remember.
 */
function createMarkerRecord() {
  const records = new Map<string, { stanzaId: string; sessionCurrent?: () => boolean }>()
  return {
    note(key: PurgedMarkerKey, stanzaId: string, sessionCurrent?: () => boolean): void {
      records.set(keyString(key), { stanzaId, sessionCurrent })
    },
    has(key: PurgedMarkerKey, stanzaId: string): boolean {
      const id = keyString(key)
      const record = records.get(id)
      if (record?.sessionCurrent?.() === false) {
        records.delete(id)
        return false
      }
      return record?.stanzaId === stanzaId
    },
    forget(key: PurgedMarkerKey, stanzaId: string): void {
      const id = keyString(key)
      if (records.get(id)?.stanzaId === stanzaId) records.delete(id)
    },
    clear(accountScope: string): void {
      const prefix = `${accountScope}${SEP}`
      for (const key of records.keys()) {
        if (key.startsWith(prefix)) records.delete(key)
      }
    },
    reset(): void {
      records.clear()
    },
  }
}

const purged = createMarkerRecord()
const superseded = createMarkerRecord()

/** Record that `stanzaId` has been proven not to name a row for this entity. */
export function notePurgedMarker(key: PurgedMarkerKey, stanzaId: string, sessionCurrent?: () => boolean): void {
  purged.note(key, stanzaId, sessionCurrent)
}

/** Has `stanzaId` been proven unusable for this entity this session? */
export function isMarkerPurged(key: PurgedMarkerKey, stanzaId: string): boolean {
  return purged.has(key, stanzaId)
}

/** Record that the node replaced the stashed `stanzaId` with a marker the resolver ordered. */
export function noteSupersededMarker(key: PurgedMarkerKey, stanzaId: string): void {
  superseded.note(key, stanzaId)
}

/** Has the stashed `stanzaId` been superseded on the node this session? */
export function isMarkerSuperseded(key: PurgedMarkerKey, stanzaId: string): boolean {
  return superseded.has(key, stanzaId)
}

/** A new authoritative node observation can make a superseded marker current again. */
export function forgetSupersededMarker(key: PurgedMarkerKey, stanzaId: string): void {
  superseded.forget(key, stanzaId)
}

/** Forget one account's records, purged and superseded alike — account switch, mirroring `clearViewportEvidence`. */
export function clearPurgedMarkers(accountScope: string): void {
  purged.clear(accountScope)
  superseded.clear(accountScope)
}

/** Test-only. */
export function _resetPurgedMarkersForTesting(): void {
  purged.reset()
  superseded.reset()
}
