/**
 * XEP-0490 (Message Displayed Synchronization) remote-read-position
 * resolution — shared by chatStore and roomStore, whose applyRemoteDisplayed
 * implementations were ~100-line twins that had to be kept in sync by hand.
 *
 * The stores keep their map fan-out and apply the returned read-state
 * resolution; divider placement stays outside this state machine.
 */

import { getRoomModerationId } from '../../utils/roomStanzaId'
import { getStorageScopeJid } from '../../utils/storageScope'
import type { NotificationMessage } from './notificationState'
import * as notifState from './notificationState'
import { mayAdvanceTo, exactPosition } from './readState'
import { hasUnresolvedContent } from '../../utils/encryptedSource'
import { isCorrectionStamp, makeReadPointer, pointerRowRef, type ReadPointer } from './readPointer'
import {
  chatArchivePair,
  findMessageRowIndex,
  messageRowRef,
  sameMessageRow,
  selectChatArchiveRow,
  type MessageRowRef,
} from '../../utils/messageIdentity'

/** The notification-relevant slice of a conversation/room metadata entry. */
export interface ReadMarkerMeta {
  unreadCount: number
  mentionsCount: number
  /** The entity's read position — the sole representation of it (#1081). */
  readPointer?: ReadPointer
  pendingRemoteDisplayedStanzaId?: string
}

export type RemoteDisplayedResolution = (
  /**
   * The loaded slice cannot yet order the remote marker against the local read
   * pointer — remember the stanza-id as a pending high-water mark for a later
   * merge or activation fold.
   */
  | { kind: 'stash-pending'; checkingLegacyAlias?: true }
  /** No advance and nothing stale to clean up — state untouched. */
  | { kind: 'unchanged' }
  /**
   * No advance (local position at or past the marker), but the marker is now
   * resolved — clear the stale pending mark so it doesn't re-fire a no-op on
   * every merge.
   */
  | { kind: 'clear-pending' }
  /**
   * The marker resolved but sits at or behind the local read pointer, on an ACTIVE entity that
   * still shows a divider. No pointer moves — but the line might: the marker is another device
   * stating it read that far, and the line may still stand in front of what it read. It carries the
   * MARKER's own position, not ours, because that is the boundary the line is compared against.
   */
  | { kind: 'resolved-active'; markerPointer: ReadPointer }
  /**
   * Forward advance. The whole read position travels as one `readPointer`
   * (#1081); divider placement remains owned by activation.
   */
  | { kind: 'advanced'; readPointer: ReadPointer }
  /**
   * Forward advance on the active entity. Kept distinct so callers can run the
   * active archive recount without coupling read synchronization to divider
   * placement.
   */
  | { kind: 'advanced-active'; readPointer: ReadPointer }
) & { verifiedMarker?: ReadPointer }

/**
 * Decide whether the remote marker `match` is a forward advance over `current`.
 *
 * Three branches, because the no-pointer case is NOT the
 * same as the floor one:
 *
 * - **No pointer** — any resolvable marker is an advance. Stated explicitly,
 *   rather than falling out of a vacuously-true residency check, so it cannot
 *   be lost by refactoring.
 * - **Exact pointer** — decide by cache position, with no residency
 *   requirement. An exact order certifies that the pointer's timestamp is its
 *   named message's own, which is exactly the guarantee the old comment here
 *   said we lacked.
 * - **Floor (migrated) pointer** — delegate to {@link notifState.onMessageSeen}'s
 *   floor advancement contract when its named row is resident. When the
 *   cache's answer (`cacheAnswer`) shows the row is not cached at all, the
 *   floor's timestamp is the only position it has: it is the boundary the count
 *   uses, so a marker strictly after it is a forward advance. Otherwise stash.
 *
 * `match` is the resolved local row for an inbound XEP-0490 marker, so it
 * carries the archive id we just matched on: `makeReadPointer` mints an
 * `addressable` pointer from it directly. That archive id is bound by IDENTITY
 * — it is the very id this row was found by — never by position.
 */
function resolveAdvance<T extends NotificationMessage & { stanzaId?: string }>(
  current: ReadPointer | undefined,
  match: T,
  messages: T[],
  meta: ReadMarkerMeta,
  currentFirstNewMessageRow: MessageRowRef | undefined,
  kind: 'chat' | 'room',
  cacheAnswer: boolean,
): ReadPointer | 'no-advance' | 'undecidable' {
  if (!current) return makeReadPointer(match, kind)

  if (current.order.role === 'exact') {
    // The ADVANCE question — never overtake at a shared millisecond (#1173).
    const ahead = mayAdvanceTo(exactPosition(match, kind), current.order)
    return ahead ? makeReadPointer(match, kind) : 'no-advance'
  }

  if (findMessageRowIndex(messages, pointerRowRef(current)) === -1) {
    // A marker at or before the floor would move the counted boundary back, so it stays undecided.
    return cacheAnswer && mayAdvanceTo(exactPosition(match, kind), current.order)
      ? makeReadPointer(match, kind)
      : 'undecidable'
  }

  const updated = notifState.onMessageSeen(
    {
      unreadCount: meta.unreadCount,
      mentionsCount: meta.mentionsCount,
      readPointer: current,
      firstNewMessageRow: currentFirstNewMessageRow,
    },
    messageRowRef(match),
    messages,
    kind
  )
  const next = updated.readPointer
  return next && !sameMessageRow(pointerRowRef(next), pointerRowRef(current)) ? next : 'no-advance'
}

export function resolveRemoteDisplayed<T extends NotificationMessage & { stanzaId?: string }>(
  meta: ReadMarkerMeta,
  messages: T[],
  currentFirstNewMessageRow: MessageRowRef | undefined,
  stanzaId: string,
  kind: 'chat' | 'room',
  options: {
    isActive: boolean
    roomJid?: string
    /**
     * `messages` is the message cache's answer for the marker: the marker's row and, for a floor
     * pointer, the floor's own row whenever the cache holds it. A floor row missing from it is not
     * cached at all, not merely off the resident slice.
     */
    cacheAnswer?: boolean
    /** The resident slice cannot rule out a verified account archive row in the cache. */
    requireVerifiedChatArchive?: boolean
  }
): RemoteDisplayedResolution {
  // Re-recording the stanza already stashed changes nothing, and the stores rebuild an entry for
  // every resolution that is not `unchanged`. A duplicate notification, a reconnect seed and a
  // stream-management replay all deliver the same marker again, so saying so costs a re-render each.
  const alreadyStashed = meta.pendingRemoteDisplayedStanzaId === stanzaId
  const stash = (): RemoteDisplayedResolution =>
    alreadyStashed ? { kind: 'unchanged' } : { kind: 'stash-pending' }

  const scope = getStorageScopeJid()
  const match = kind === 'chat' ? selectChatArchiveRow(messages, stanzaId, scope)
    : messages.find(m => m.stanzaId === stanzaId && !!options.roomJid && m.roomJid === options.roomJid && !!m.from &&
      getRoomModerationId({ ...m, roomJid: m.roomJid, from: m.from }) === stanzaId)
  if (!match) return stash()
  if (kind === 'chat' && scope && options.requireVerifiedChatArchive && !chatArchivePair(match)) {
    return alreadyStashed ? stash() : { kind: 'stash-pending', checkingLegacyAlias: true }
  }

  // The cache can still contain the stand-alone replacement that produced
  // an older client's marker. Its delivery time is not a read boundary.
  if (isCorrectionStamp(match, stanzaId)) {
    return alreadyStashed ? { kind: 'clear-pending' } : { kind: 'unchanged' }
  }

  if (hasUnresolvedContent(match)) return stash()

  const outcome = resolveAdvance(meta.readPointer, match, messages, meta, currentFirstNewMessageRow, kind, options.cacheAnswer ?? false)
  if (outcome === 'undecidable') return stash()
  const evidence = kind === 'chat' && scope && match.ownArchiveId === stanzaId && match.ownArchiveBy === scope
    ? { verifiedMarker: makeReadPointer(match, kind) } : undefined
  if (outcome === 'no-advance') {
    if (options.isActive && currentFirstNewMessageRow !== undefined) {
      return { kind: 'resolved-active', markerPointer: evidence?.verifiedMarker ?? makeReadPointer(match, kind), ...evidence }
    }
    return meta.pendingRemoteDisplayedStanzaId === stanzaId
      ? { kind: 'clear-pending', ...evidence }
      : { kind: 'unchanged', ...evidence }
  }
  return { kind: options.isActive ? 'advanced-active' : 'advanced', readPointer: outcome, ...evidence }
}

/**
 * The DIFFERENT stashed marker that applying `stanzaId` supersedes, if any.
 *
 * The MDS node holds one item per conversation, so a marker delivered after the stash was
 * published after it: the node no longer states the stashed position. Once the resolver has
 * ordered that later marker, nothing the node holds for the entity is unorderable any more. A
 * later marker the resolver could NOT order supersedes nothing — it replaces the stash instead.
 *
 * Superseding releases what waited on the node's statement, the unread recount. The stash itself
 * is kept and retried: a later marker can still sit behind it when another device's publish raced
 * the one that set it, and dropping it would lose a read position that is genuinely ahead.
 */
export function supersededPendingMarker(
  pending: string | undefined,
  stanzaId: string,
  resolution: RemoteDisplayedResolution
): string | undefined {
  return pending !== undefined && pending !== stanzaId && resolution.kind !== 'stash-pending'
    ? pending
    : undefined
}

/**
 * Order a stashed marker against the message cache.
 *
 * The cache is the same archive without the resident window. `lookup` returns the marker's row
 * and, for a floor pointer, its own row if cached. A chat lookup can return an empty array to
 * confirm a miss and let `apply` consider a resident legacy alias. An unreadable cache does not
 * authorize that fallback.
 *
 * `isCurrent` must be captured before the read. The stash must still name this marker afterwards:
 * a newer one may have replaced it during the read.
 *
 * Resolves to whether the cache holds the marker, applied or not.
 */
export async function resolveStashedRemoteDisplayed<T>(
  stanzaId: string,
  isCurrent: () => boolean,
  getPending: () => string | undefined,
  lookup: () => Promise<T[] | null>,
  apply: (rows: T[]) => void
): Promise<boolean> {
  const rows = await lookup()
  if (!rows) return false
  if (isCurrent() && getPending() === stanzaId) apply(rows)
  return rows.length > 0
}

// ============================================================================
// First-open-per-session gate for the activation fold
// ============================================================================

/**
 * XEP-0490 markers broadcast live over PEP, so the activation fold applies a
 * pending marker only ONCE per distinct value per session — re-folding the same
 * marker on every open would reposition the divider on each return, and the live
 * `read:displayed-synced` notifies already keep LOADED entities current.
 *
 * The gate keys on (id, stanzaId), not just id: a live notify that arrives while
 * an entity is INACTIVE has no resident message array to advance against (memory
 * windowing evicts it), so it can only stash the position as
 * `pendingRemoteDisplayedStanzaId`. The next activation fold is then the only way
 * to apply it. Keying on id alone would suppress that fold (the entity was opened
 * before), leaving reads synced from another device stuck as unread. Keying on
 * the stanza-id instead re-arms for a genuinely newer marker while still skipping
 * the identical one.
 *
 * Only RESOLVED folds are recorded (via `markFolded`, called by
 * {@link foldPendingRemoteDisplayed} when the apply actually advanced or cleared
 * the marker). A fold that stashed — the loaded slice could not order the marker
 * against the local pointer — never took effect, so recording it would strand
 * the marker: the next activation would skip the fold as "already consumed"
 * while no merge may ever retry it. Each store owns one gate instance; `reset()`
 * on account switch.
 */
export interface MdsSessionGate {
  /**
   * True when `stanzaId` has not been folded-and-RESOLVED for `id` this
   * session — the first marker, any newer/different one, or a marker whose
   * earlier fold attempts all stashed.
   */
  shouldFold(id: string, stanzaId: string): boolean
  /** Record a fold that actually resolved (advanced or cleared the marker). */
  markFolded(id: string, stanzaId: string): void
  reset(): void
}

export function createMdsSessionGate(): MdsSessionGate {
  const folded = new Map<string, string>()
  return {
    shouldFold(id: string, stanzaId: string): boolean {
      return folded.get(id) !== stanzaId
    },
    markFolded(id: string, stanzaId: string): void {
      folded.set(id, stanzaId)
    },
    reset(): void {
      folded.clear()
    },
  }
}

/** Outcome of one activation-fold attempt, for the caller's debug logging. */
export interface ActivationFoldResult {
  /** The pending stanza-id that was considered (undefined = nothing pending). */
  pending?: string
  /** True when the fold ran (a marker was pending and the gate allowed it). */
  attempted: boolean
  /** True when the fold resolved the marker (advanced or cleared) — the pending mark is gone. */
  resolved: boolean
}

/**
 * One activation-fold attempt: apply the pending XEP-0490 marker (if any and
 * not already resolved this session) and record it on the gate ONLY when it
 * actually resolved. Shared by chatStore.activateConversation and
 * roomStore.activateRoom, which call it twice per activation:
 * once against the freshly loaded latest slice, and again after a load-around
 * may have brought the marker and local pointer into one orderable slice.
 */
export function foldPendingRemoteDisplayed(
  gate: MdsSessionGate,
  id: string,
  getPending: () => string | undefined,
  apply: (stanzaId: string) => void
): ActivationFoldResult {
  const pending = getPending()
  if (pending === undefined) return { attempted: false, resolved: false }
  if (!gate.shouldFold(id, pending)) return { pending, attempted: false, resolved: false }
  apply(pending)
  const resolved = getPending() !== pending
  if (resolved) gate.markFolded(id, pending)
  return { pending, attempted: true, resolved }
}
