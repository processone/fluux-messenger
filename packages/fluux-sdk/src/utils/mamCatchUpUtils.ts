/**
 * Shared MAM catch-up utilities.
 *
 * Extracted from chatSideEffects, roomSideEffects, MAM, and backgroundSync
 * to provide a single source of truth for catch-up logic, constants, and
 * error classification.
 *
 * @module Utils/MAMCatchUp
 */

import { isNoLocalStore } from '../core/types/message-internal'
import type { Message } from '../core/types/chat'
import type { RoomMessage } from '../core/types/room'
import type { GapInterval } from '../core/types/pagination'

// ============================================================================
// Constants
// ============================================================================

/** Max messages per forward catch-up query (used by the MAM catch-up orchestrator
 *  and the "Load missing messages" continue-catch-up hook). */
export const MAM_CATCHUP_FORWARD_MAX = 100

/** Max messages for backward queries when no cached messages exist. */
export const MAM_CATCHUP_BACKWARD_MAX = 50

/** Max concurrent MAM queries during background sync. */
export const MAM_BACKGROUND_CONCURRENCY = 2

/** Number of messages to load from IndexedDB cache before a MAM query. */
export const MAM_CACHE_LOAD_LIMIT = 100

/** Delay (ms) before room catch-up starts, to let rooms finish joining. */
export const MAM_ROOM_CATCHUP_DELAY_MS = 10_000

/** The `queryRoomArchive` forward default (used when a caller doesn't pass its
 *  own `maxAutoPages`): 50 × 100 = 5 000 stanzas, high enough to close a room
 *  gap after long offline periods since room traffic typically outpaces 1:1.
 *  The loop still breaks early on `complete=true`. Callers that want a
 *  different bound (e.g. a one-page bounded context fetch) pass `maxAutoPages`
 *  explicitly rather than relying on this default. */
export const MAM_ROOM_FORWARD_MAX_PAGES = 50

/** Max auto-pagination pages for a USER-INITIATED forward catch-up (manual "Catch up
 *  all rooms" repair and the "Load missing messages" continue action). Far higher than
 *  the background cap (500 × 100 = 50 000 stanzas) so a deliberate repair paginates to
 *  completion instead of silently stopping mid-gap. The loop still breaks on
 *  `complete=true`; this is only a runaway backstop. */
export const MAM_ROOM_FORWARD_MAX_PAGES_MANUAL = 500

/** Max BACKWARD pages a FETCH-LATEST walk (`before: ''`) retries past
 *  signal-only pages (reactions/receipts — zero displayable messages) before
 *  giving up. Shared by the 1:1 and room paths so both retry the same distance:
 *  a conversation/room whose newest page is all signals must not render empty
 *  (or be marked caught-up-to-live) while older real messages exist. The walk
 *  extent persists as the coverage record, so the next fetch-latest resumes
 *  below it instead of re-walking the same pages. */
export const MAM_BACKWARD_SIGNAL_RETRY_PAGES = 5

/** Runaway backstop for a SCROLL-UP backward walk (`before` is an archive
 *  cursor). Unlike a fetch-latest, a scroll-up has no persisted resume point:
 *  its caller restarts from the same resident oldest row on every "Load earlier
 *  messages", so a walk that gave up after a few signal-only pages would re-walk
 *  the same pages on every click and never get past a long run of receipts or
 *  chat markers. The walk therefore continues until it reaches displayable
 *  messages or the archive start; it still stops on `complete`, on a page
 *  without an RSM cursor and on a cursor that does not advance. This cap
 *  (500 × 50 = 25 000 entries per click) only bounds a misbehaving server. */
export const MAM_BACKWARD_SCROLL_UP_MAX_PAGES = 500

/** Max auto-pages for the INITIAL forward catch-up phase before bailing to a
 *  fetch-latest (3 × 100 = 300 messages fetched exactly). Beyond this the
 *  orchestrator jumps the window to the live edge and leaves the hole as a
 *  recorded seam, closed lazily (scroll-up / "Load missing"). Manual repair
 *  paths keep MAM_ROOM_FORWARD_MAX_PAGES_MANUAL and never bail. */
export const MAM_CATCHUP_FORWARD_BAIL_PAGES = 3

/** Max backward pages per catch-up pass while growing the window down to an
 *  unresolved XEP-0490 read pointer (10 × 100 = 1000 messages). A deeper
 *  pointer stays pending and later passes resume from the (deeper) cache —
 *  the seam marker keeps the remaining hole honest meanwhile. */
export const MAM_POINTER_STITCH_MAX_PAGES = 10

/** Oldest-N probe size for seeding the pointer-stitch walk from the TRUE cache
 *  bottom when Phase A ended forward-complete (no fetch-latest → no window
 *  bottom). Small: only the first message WITH a stanza-id is needed; the
 *  margin absorbs leading id-less rows (own-sent never archived). */
export const MAM_POINTER_SEED_PROBE_LIMIT = 25

// ============================================================================
// Functions
// ============================================================================

/**
 * Find the newest message in an array (regardless of delay status).
 *
 * Walks the array backwards (most recent first) and returns the first
 * entry that has a `timestamp`. Including delayed messages ensures the
 * catch-up always uses a forward query, which merges correctly via full
 * sort. If every cached message is delayed, skipping them leaves no cursor and
 * yields a backward query whose prepend-based merge puts newer messages at the
 * wrong position.
 */
export function findNewestMessage(messages: Array<{ timestamp?: Date }>): { timestamp: Date } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].timestamp) return messages[i] as { timestamp: Date }
  }
  return undefined
}

/**
 * Pick the forward catch-up cursor message: the newest message that predates
 * the current session.
 *
 * Forward catch-up fetches everything *after* a cursor, so the cursor must be
 * the end of the history we already hold contiguously — NOT the global newest
 * message. After a long offline period the cache ends at the last pre-offline
 * message, but a live message arriving in the catch-up window (or any message
 * received this session) is newer. Using `findNewestMessage` there would start
 * the forward query from "now", return zero results, complete immediately, and
 * **silently skip the entire offline gap** (no gap marker, because a completed
 * forward query clears every recorded gap at or above its walk origin).
 *
 * By excluding messages with `timestamp >= sessionStartTime`, the cursor stays
 * on the pre-session edge, so the forward query fills the gap up to live.
 *
 * Robust to unsorted input: scans for the maximum timestamp strictly before
 * `sessionStartTime`.
 *
 * @param messages - Candidate messages (cache + live), any order
 * @param sessionStartTime - Epoch ms when the current session connected; messages
 *   at or after this are treated as this-session traffic and excluded
 * @returns The newest pre-session message, or undefined if none predate the session
 */
export function findCatchUpCursorMessage(
  messages: Array<{ timestamp?: Date }>,
  sessionStartTime: number
): { timestamp: Date } | undefined {
  let cursor: { timestamp: Date } | undefined
  for (const message of messages) {
    const ts = message.timestamp?.getTime()
    if (ts === undefined || ts >= sessionStartTime) continue
    if (!cursor || ts > cursor.timestamp.getTime()) {
      cursor = message as { timestamp: Date }
    }
  }
  return cursor
}

/**
 * Find the oldest-timestamped message that CARRIES an archive stanza-id —
 * the deepest usable RSM `before:` cursor in a cached slice.
 *
 * Distinct from `mamGap.oldestMessageStanzaId`, which returns the id of the
 * oldest message (undefined when that message has none — seam correctness
 * needs the true edge). Here a message without a stanza-id (e.g. own-sent
 * never archived) is simply skipped: any archived message is a valid cursor
 * to resume the backward pointer-stitch walk from.
 *
 * Fallback seed for the pointer-stitch walk when Phase A ended
 * forward-complete (no fetch-latest, so no window bottom) while the XEP-0490
 * pointer is still pending AND the true-cache-bottom probe returned nothing
 * (cache unavailable): the walk then resumes from the deepest id in the slice
 * at hand (typically the newest-100 peek) instead of stalling forever.
 */
export function oldestMessageWithStanzaId<T extends { timestamp?: Date; stanzaId?: string }>(
  messages: T[],
): T | undefined {
  let oldest: T | undefined
  for (const message of messages) {
    if (!message.stanzaId) continue
    const ts = message.timestamp?.getTime()
    if (ts === undefined) continue
    if (!oldest || ts < oldest.timestamp!.getTime()) oldest = message
  }
  return oldest
}

/**
 * The bottom of a walk's own extent: the oldest message it carried that can
 * anchor durable coverage. Messages without archive ids and messages excluded
 * from the local cache cannot provide a resolvable bottom.
 */
export function walkExtentBottomId(messages: Array<Message | RoomMessage>): string | undefined {
  return oldestMessageWithStanzaId(messages.filter((message) => !isNoLocalStore(message)))?.stanzaId
}

/** Result of {@link selectCatchUpQuery}: an id-exact forward `after` cursor
 *  (the COVERAGE pointer — newest contiguously-downloaded archive id), a
 *  timestamp `start` fallback, or a backward `before: ''` fetch-latest when
 *  there is no local edge to resume from. */
export interface CatchUpQuery {
  after?: string
  start?: string
  before?: string
  /** Epoch ms of the forward cursor (gap start or cursor message), which the
   *  walk's pages use to heal the recorded gaps at or above it. Set exactly
   *  when the query is forward. */
  walkOriginTs?: number
}

/** Optional inputs for {@link selectCatchUpQuery}. */
export interface CatchUpQueryOptions {
  /** Epoch ms the session connected. The cached cursor excludes this-session
   *  messages so a live message can't poison it. Omitted → use the global newest. */
  sessionStartTime?: number
  /** A recorded gap to fill. When set it WINS over the cached edge: resume from
   *  its `start`, id-exact through its `startId` when present. Catch-up passes
   *  the open gap (nothing held above it); "Load missing messages" passes the
   *  gap the user chose. Closed gaps below the top of held history are never
   *  the catch-up's business — aligning to live starts above them. */
  resumeGap?: Pick<GapInterval, 'start' | 'startId'>
}

/**
 * The single, shared FIRST-query policy for BOTH 1:1 and MUC catch-up
 * (background sync + active-entity side effects), latest-first model built on
 * the per-device COVERAGE pointer:
 *
 * - the gap to resume, else newest pre-session cached message → forward
 *   from that local edge, id-exact (`after: <archive id>`) whenever
 *   the edge carries a stanza-id — RSM ordering is defined by id, so this is
 *   immune to same-millisecond timestamp collisions and gets an explicit
 *   item-not-found signal when the anchor was purged. Timestamp `start` is the
 *   fallback for edges without a stanza-id (e.g. own-sent never archived);
 * - no usable local edge → `{ before: '' }` fetch-latest, so the entity always
 *   renders recent history in one round-trip.
 *
 * The XEP-0490 READ pointer never drives this anchor (that conflation was
 * #869's bug): the orchestrator grows the window BACKWARD to it afterwards
 * (see MAM.catchUpConversationHistory), and the #1019 seam machinery records
 * any disjoint edge for lazy healing.
 */
export function selectCatchUpQuery(
  messages: Array<{ timestamp?: Date; stanzaId?: string }>,
  options: CatchUpQueryOptions = {},
): CatchUpQuery {
  const { sessionStartTime, resumeGap } = options

  if (resumeGap) {
    const walkOriginTs = resumeGap.start
    return resumeGap.startId
      ? { after: resumeGap.startId, walkOriginTs }
      : { start: buildCatchUpStartTime(new Date(walkOriginTs)), walkOriginTs }
  }

  const cursor = sessionStartTime !== undefined
    ? findCatchUpCursorMessage(messages, sessionStartTime)
    : findNewestMessage(messages)
  if (cursor?.timestamp) {
    const stanzaId = (cursor as { stanzaId?: string }).stanzaId
    const walkOriginTs = cursor.timestamp.getTime()
    return stanzaId
      ? { after: stanzaId, walkOriginTs }
      : { start: buildCatchUpStartTime(cursor.timestamp), walkOriginTs }
  }

  return { before: '' }
}

/**
 * Pick the joined rooms that need a MAM catch-up on SM resumption.
 *
 * The delayed fresh-session background room pass runs only on a
 * fresh `'online'` event, never on an SM `'resumed'` one. So a room not caught up
 * to live this session — an autojoined room the user never opened, or a room whose
 * forward catch-up left an open gap — keeps an empty or stale sidebar preview (and
 * stale ordering) until the user opens it manually. This picks exactly those rooms
 * so a resume handler can catch them up.
 *
 * Stays out of Stream Management's way: it targets ONLY rooms NOT caught up to live
 * (`isCaughtUpToLive` false). A room already synced to the live edge is skipped — SM
 * replays undelivered stanzas for it — so a caught-up room is never re-queried on
 * every resume. Both a never-fetched room and a gap-open room qualify; a
 * genuinely-empty room caught up via a completed `before:''` query has
 * `isCaughtUpToLive` true and is skipped.
 *
 * @param rooms - Candidate rooms (typically `roomStore.joinedRooms()`)
 * @param isCaughtUpToLive - Predicate: is this room synced to the live edge with no
 *   open forward gap (`getRoomMAMQueryState(jid).isCaughtUpToLive`)? Session-scoped,
 *   so it resets false on each app load and a reload correctly re-catches-up.
 * @param activeRoomJid - The active room, skipped here because roomSideEffects
 *   drives its own catch-up.
 * @returns The subset of `rooms` needing catch-up, preserving element type.
 */
export function selectRoomsNeedingResumeSeed<
  R extends {
    jid: string
    joined?: boolean
    supportsMAM?: boolean
    isQuickChat?: boolean
  },
>(
  rooms: R[],
  isCaughtUpToLive: (jid: string) => boolean,
  activeRoomJid: string | null | undefined,
): R[] {
  return rooms.filter((r) => {
    if (!r.joined) return false
    if (!r.supportsMAM) return false
    if (r.isQuickChat) return false
    if (r.jid === activeRoomJid) return false
    if (isCaughtUpToLive(r.jid)) return false
    return true
  })
}

/**
 * Build a MAM `start` filter value from the newest cached message.
 *
 * Queries from the EXACT anchor timestamp (XEP-0313 `start` is inclusive):
 * the anchor message is re-fetched and deduplicated by the merge's XEP-0359
 * identity keys (stanzaId / originId / from+id — an id-less resident echo is
 * patched via archive-id backfill). The former +1 ms offset skipped the
 * anchor but could also silently skip any OTHER message sharing the anchor's
 * millisecond. This timestamp path is only the fallback anchor — id-exact
 * `after:` is preferred whenever the edge carries a stanza-id
 * (see {@link selectCatchUpQuery}).
 */
export function buildCatchUpStartTime(newestTimestamp: Date): string {
  return newestTimestamp.toISOString()
}

/**
 * Classify whether an error is a transient connection error.
 *
 * Connection errors are expected during reconnection cycles and should
 * be logged at info level rather than error level.
 */
export function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const msg = error.message
  return (
    msg.includes('disconnected') ||
    msg.includes('Not connected') ||
    msg.includes('Socket not available')
  )
}
