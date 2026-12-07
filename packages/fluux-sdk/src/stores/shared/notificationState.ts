/**
 * Notification state machine — pure transition functions.
 *
 * This module is the single source of truth for all notification-related
 * state transitions (unread counts, new message markers, last seen position).
 * Both chatStore and roomStore delegate their notification logic here.
 *
 * All functions are pure: (state, event) → newState, with no side effects.
 * This makes them trivially testable and guarantees consistency across stores.
 *
 * Key invariant: unreadCount, firstNewMessageRow and readPointer are always
 * updated atomically through these transition functions.
 *
 * Read position (#1081): `readPointer` is the ONE representation. It replaced a
 * `lastSeenMessageId` + `lastReadAt` pair that described one fact with two
 * independently writable fields, and drifted. A transition either moves the
 * whole pointer or moves nothing; there is no half-write to express. A position
 * that cannot be resolved to a message in the supplied slice is not advanced to
 * at all — under-advancing costs a few re-read messages, over-advancing is
 * permanent (the pointer is forward-only).
 */

import {
  advance,
  hasFloorResolutionEvidence,
  makeReadPointer,
  pointerRowRef,
  resolveRoomReadPointerOrder,
  type PointerSource,
  type ReadPointer,
} from './readPointer'
import {
  archiveIdentityConflict,
  findMessageRowIndex,
  identityKeys,
  isFirstDelivery,
  isMessageRow,
  messageRowRef,
  sameLogicalMessage,
  sameMessageRow,
  selectRoomMergeTargets,
  type IdentityFields,
  type IdentityScope,
  type MessageRowRef,
} from '../../utils/messageIdentity'
import {
  isAfterBoundary,
  mayAdvanceTo,
  computeFloor,
  isRenderableStoredMessage,
  exactPosition,
  type ExactPosition,
  type PointerOrder,
  type RenderabilityCheckFields,
} from './readState'
import { isSpamModerated } from '../../utils/moderation'
import type { NotifyLevel } from '../../core/notifyLevel'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Notification state for a single entity (conversation or room).
 *
 * This is the canonical representation of all notification-related metadata.
 * chatStore and roomStore delegate ALL notification state transitions to
 * the pure functions in this module to guarantee consistency.
 */
export interface EntityNotificationState {
  /** Number of unread messages. Always 0 when user is actively viewing. */
  unreadCount: number
  /** Number of @-mentions (rooms only, 0 for conversations). */
  mentionsCount: number
  /**
   * Where the user has read to — the sole read position (#1081).
   *
   * Advances forward only, and only to a message present in the slice the
   * transition was given, so a pointer THESE transitions produce carries that
   * message's own timestamp — so it is an `exact` order. Not a universal
   * invariant of the type: migrated floors follow the contract in
   * `core/types/readState.ts` (`FloorPosition`). Only `order` is used for ordering.
   * `undefined` until the entity is first read.
   *
   * REQUIRED, not optional, deliberately: several transitions build a fresh
   * object literal rather than spreading `state`, and an optional property
   * would let one of them silently ship a pointerless state. Declared
   * `ReadPointer | undefined` so "no read position yet" still has to be
   * written down.
   */
  readPointer: ReadPointer | undefined
  /** Entity-creation watermark. Not a read position. */
  historyFloor?: Date
  /**
   * The ROW the visual "new messages" divider sits above.
   * Set when the user opens an entity holding messages after the read pointer.
   * Cleared on: entity deactivation, outgoing message, or explicit clear.
   *
   * A {@link MessageRowRef}, not a bare id: the divider is drawn above one
   * rendered row, and after a MUC nick reassignment a client id can name two of
   * them. A consumer that resolved a bare id would pick whichever came first,
   * which is how the divider lands above a message the pointer is already past.
   */
  firstNewMessageRow?: MessageRowRef
}

/**
 * Minimal message shape needed for notification decisions.
 *
 * Extends {@link RenderabilityCheckFields} (content fields, all optional) so
 * the increment branch of {@link onMessageReceived} can gate on
 * `isRenderableStoredMessage` directly — every existing caller already
 * constructs these objects from a real `Message`/`RoomMessage`, or omits the
 * content fields entirely (falling back to "not renderable", which is only
 * consulted by the one branch that needs it).
 */
export interface NotificationMessage extends PointerSource, RenderabilityCheckFields {
  nick?: string
  replyTo?: { to?: string }
  /** XEP-0359 origin-id, one identity tier of the row ({@link identityKeys}). */
  originId?: string
  isOutgoing: boolean
  isDelayed?: boolean
  /** The receipt instant a room row carries; the `from+id` rung reads it. */
  receivedAt?: Date
  isMention?: boolean
  isModerated?: boolean
  moderationReason?: string
}

/** Context about the entity's current visibility and unread state. */
export interface EntityContext {
  isActive: boolean
  windowVisible: boolean
  /** Current unread count for the entity; used to decide notify-worthiness. */
  unreadCount?: number
  /** The entity's read position; suppresses re-notify of already-seen content. */
  readPointer?: ReadPointer
  /**
   * Whether the viewport is DEMONSTRABLY at the live edge, for the CURRENT
   * activation generation — derived by the store as
   * `currentViewportEvidence(key) === 'at-edge'` (see `viewportEvidence.ts`).
   *
   * `undefined` (and any non-`true` value) is the safe default and means "not
   * at the edge": missing / stale / unknown viewport evidence must never
   * authorize {@link onMessageReceived} to advance the read pointer — an
   * active, focused conversation scrolled up into history is exactly the case
   * this field exists to distinguish from one genuinely parked at the bottom.
   */
  viewportAtLiveEdge?: boolean
}

/** Options for message-received notification handling. */
export interface MessageReceivedOptions {
  /** Whether to increment unreadCount (default: true for incoming non-delayed) */
  incrementUnread?: boolean
  /** Whether to increment mentionsCount (rooms only) */
  incrementMentions?: boolean
  /**
   * If true, treat delayed messages as regular incoming messages for unread counting.
   * Needed for 1:1 chats where isDelayed means "offline delivery" (new messages
   * sent while user was offline), unlike rooms where isDelayed usually means "MUC
   * history replay". A room message gets it too when it arrived during a resumed
   * stream's replay and only the account's own server stamped its delay: the
   * resend of a live message the client missed.
   */
  treatDelayedAsNew?: boolean
}

// ---------------------------------------------------------------------------
// Transition Functions
// ---------------------------------------------------------------------------

/**
 * Compute new notification state when a message arrives.
 *
 * Rules:
 * - Delayed/historical: no changes (preserve existing state) unless treatDelayedAsNew
 * - Incoming or outgoing + user sees message: no unread, advance the pointer
 * - Incoming + user doesn't see + entity active + window hidden: set marker if not set
 * - Incoming + user doesn't see + entity not active: increment unread (renderable only)
 * - Outgoing: never increments unread or mentions, and always clears the divider on the
 *   branches it reaches
 *
 * There is NO outgoing early return. "I sent this, so I must have
 * read up to here" is an inference, and `isOutgoing` is true for a carbon from another
 * device and for a nick-misattributed MUC reflection — the vector #1081 exists to close.
 * An outgoing message advances the pointer only via `userSeesMessage`, i.e. for the
 * same reason any VISIBLE message does. Note the consequence for a DELAYED outgoing
 * message: it returns at the delayed guard, so a MUC history replay of our own message
 * does not dismiss the divider (deliberate — see the spec's D1 table).
 *
 * "User sees message" requires all three of: the entity is active,
 * the window is visible/focused, AND the viewport is demonstrably at the live
 * edge for the CURRENT activation generation (`ctx.viewportAtLiveEdge ===
 * true`). An active, focused conversation the user has scrolled UP in is
 * exactly the case this precondition exists to catch: `isActive &&
 * windowVisible` alone would advance the pointer there, silently marking
 * unseen history as read. Missing/stale/unknown viewport evidence (the
 * `undefined` default) is treated conservatively as NOT at the edge — see
 * `EntityContext.viewportAtLiveEdge` and `viewportEvidence.ts`.
 */
export function onMessageReceived(
  state: EntityNotificationState,
  msg: NotificationMessage,
  ctx: EntityContext,
  kind: 'chat' | 'room',
  options?: MessageReceivedOptions
): EntityNotificationState {
  const { incrementUnread = true, incrementMentions = false, treatDelayedAsNew = false } = options ?? {}
  const userSeesMessage = ctx.isActive && ctx.windowVisible && ctx.viewportAtLiveEdge === true

  // Delayed/historical: preserve existing state unchanged
  // Exception: treatDelayedAsNew allows delayed messages to be treated as new
  // (used for 1:1 offline delivery where isDelayed means "sent while offline")
  if (msg.isDelayed && !treatDelayedAsNew) {
    return state
  }

  // User sees the message: advance the read pointer, keep unread at 0.
  // Advancing here ensures the "new messages" marker is correctly positioned (or
  // absent) when the user leaves and re-enters the entity — without relying
  // solely on the IntersectionObserver, which may lag due to throttling.
  if (userSeesMessage) {
    return {
      unreadCount: 0,
      mentionsCount: 0,
      readPointer: advance(state.readPointer, makeReadPointer(msg, kind)),
      firstNewMessageRow: msg.isOutgoing ? undefined : state.firstNewMessageRow,
    }
  }

  // User doesn't see the message. A message with nothing to display (a stray
  // XEP-0333 marker, a XEP-0428-fallback-only body — see
  // `isRenderableStoredMessage`) never becomes a visible bubble, so it must
  // never inflate the badge either: that phantom `+1` is exactly the class of
  // bug this guard closes. `noLocalStore` messages (never archived) are
  // EXCLUDED from this ad hoc `+1` by the caller passing `incrementUnread:
  // false` for them — their contribution comes entirely from the transient
  // overlay (`stores/shared/transientUnread.ts`), wired at the chatStore/
  // roomStore call sites, so it is never double-counted here.
  const newUnreadCount =
    incrementUnread && !msg.isOutgoing && isRenderableStoredMessage(msg)
      ? state.unreadCount + 1
      : state.unreadCount
  const newMentionsCount = incrementMentions && !msg.isOutgoing ? state.mentionsCount + 1 : state.mentionsCount

  // Set marker if: entity is active AND window hidden AND no existing marker
  const newFirstNewMessageRow = msg.isOutgoing
    ? undefined
    : ctx.isActive && !ctx.windowVisible && !state.firstNewMessageRow
      ? messageRowRef(msg)
      : state.firstNewMessageRow

  return {
    unreadCount: newUnreadCount,
    mentionsCount: newMentionsCount,
    // Read position untouched — carried through explicitly because this branch
    // builds a fresh object rather than spreading `state`.
    readPointer: state.readPointer,
    firstNewMessageRow: newFirstNewMessageRow,
  }
}

/**
 * Whether {@link onMessageReceived} would reach its final "user doesn't see
 * the message" branch — i.e. treat `msg` as a genuine unseen arrival rather
 * than short-circuiting on outgoing, delayed-historical, or seen-live.
 *
 * Exported so a caller that needs to gate a SIDE EFFECT on that exact same
 * condition (the transient overlay's `noteTransient`, in chatStore/roomStore —
 * see `stores/shared/transientUnread.ts`) mirrors this pure transition's own
 * branching instead of re-deriving a similar-but-possibly-different check
 * inline, which is exactly the kind of drift this module exists to prevent.
 *
 * `ctx.viewportAtLiveEdge` mirrors {@link onMessageReceived}'s own
 * `userSeesMessage` three-way check EXACTLY, viewport-evidence dimension
 * included rather than the coarser `isActive && windowVisible`. An active,
 * focused, but SCROLLED-UP conversation correctly counts as unseen here
 * too: `onMessageReceived` already does the live `+1` for it (it never
 * advances the pointer without `viewportAtLiveEdge === true`), but a
 * `noLocalStore` message can ONLY ever be represented by the transient
 * overlay — it is never archived, so nothing else records it, and a later
 * exact recount (deriving purely from the archive) would otherwise silently
 * drop its contribution the moment it commits.
 */
export function isUnseenIncomingMessage(
  msg: Pick<NotificationMessage, 'isOutgoing' | 'isDelayed'>,
  ctx: Pick<EntityContext, 'isActive' | 'windowVisible' | 'viewportAtLiveEdge'>,
  options?: { treatDelayedAsNew?: boolean }
): boolean {
  if (msg.isOutgoing) return false
  if (msg.isDelayed && !(options?.treatDelayedAsNew ?? false)) return false
  if (ctx.isActive && ctx.windowVisible && ctx.viewportAtLiveEdge === true) return false
  return true
}

/**
 * Compute new notification state when the user opens/activates an entity.
 *
 * The divider is **the first message the canonical count would count**:
 * incoming, renderable, and strictly after the read boundary in
 * `(timestamp, tiebreak)` order. Sharing the count's exact predicate AND
 * its exact floor is what makes "the divider labels the count" true by
 * construction rather than by coincidence — see `countUnreadInArchive`.
 *
 * `isDelayed` plays no part: with a timestamp floor, a delayed message after the
 * boundary simply IS new. That is why this function does not take
 * `treatDelayedAsNew` (the live arrival paths do — chat and room genuinely
 * differ there; see `onMessageReceived`).
 *
 * This function NEVER moves the read pointer and never changes `unreadCount`.
 * No fallback ladder stands behind it — no `lastReadAt` timestamp probe, no
 * Nth-from-end placement driven by `unreadCount`, no resume-preserving snap: a
 * durably reconstructible `tiebreak` locates the pointer outside the resident
 * slice, and a snap would be a pointer write inside a function whose job is to
 * place a divider.
 *
 * With neither a pointer nor a `historyFloor` there is no boundary, so there is
 * no divider — the same stand-down the count makes when `computeFloor` yields
 * nothing.
 */
export function onActivate(
  state: EntityNotificationState,
  messages: NotificationMessage[],
  kind: 'chat' | 'room'
): EntityNotificationState {
  const floor = computeFloor(state.readPointer, state.historyFloor)

  let firstNewMessageRow: MessageRowRef | undefined = undefined
  if (floor) {
    // The pointer's own order when there is one, so the comparison is not blind
    // to a message sharing its exact millisecond; a historyFloor-derived
    // boundary knows only a millisecond and says so.
    const floorPos: PointerOrder = state.readPointer?.order ?? { role: 'floor', timestamp: floor.getTime() }

    for (const m of messages) {
      if (m.isOutgoing) continue
      if (!isRenderableStoredMessage(m)) continue
      // The DIVIDER question: a `floor` boundary means at-or-after its
      // millisecond, placing the divider conservatively early (#1173).
      if (isAfterBoundary(exactPosition(m, kind), floorPos)) {
        firstNewMessageRow = messageRowRef(m)
        break
      }
    }
  }

  // mentionsCount stays zeroed here: clearing the @-mention badge on open is
  // pre-existing behaviour, unrelated to the read pointer. unreadCount is
  // DELIBERATELY left unchanged — the canonical count is archive-derived and
  // converges to 0 only through genuine live-edge convergence.
  return {
    unreadCount: state.unreadCount,
    mentionsCount: 0,
    readPointer: state.readPointer,
    historyFloor: state.historyFloor,
    firstNewMessageRow,
  }
}

/**
 * Display state of the "new messages" divider: the row it sits above and the
 * messages counted under it. Session-only, never persisted.
 *
 * Counted rows are incoming and renderable, excluding permanently hidden spam.
 * Ordinary retractions and non-spam moderations retain counted deletion placeholders.
 *
 * Not the canonical unread count, and not derived from the read pointer. The
 * divider stays where it was placed while the viewport moves the pointer under
 * it, so the count is seeded from the rows below the anchor when the anchor is
 * placed, and any incoming renderable row that later lands below the anchor adds
 * one, whatever brought it: a live arrival, a forward or gap-filling archive
 * merge, an interior placement. A row is counted once by identity, so reloading
 * evicted rows and duplicates never count twice. Reading, scrolling and archive
 * recounts leave it alone. A spam-hidden row is removed once its tombstone is
 * observed; absence from the loaded window alone never removes a counted row.
 */
export interface DividerCount {
  anchor: MessageRowRef
  anchorPosition: ExactPosition
  /** The identity of each row counted under the divider; the label is its length. */
  counted: readonly CountedRow[]
  /** Indexes into `counted` by every identity key ({@link identityKeys}) the row was seen with. */
  countedByKey: ReadonlyMap<string, readonly number[]>
}

export type CountedRow = Pick<IdentityFields, 'from' | 'id' | 'stanzaId' | 'originId' | 'occupantId' | 'timestamp' | 'receivedAt' | 'isDelayed' | 'isOutgoing'>

function isDividerRow(m: NotificationMessage): boolean {
  return !m.isOutgoing && isRenderableStoredMessage(m) && !isSpamModerated(m)
}

function findCountedRow(
  counted: readonly CountedRow[],
  countedByKey: ReadonlyMap<string, readonly number[]>,
  row: CountedRow,
  scope: IdentityScope,
  keys = identityKeys(scope, row)
): number | undefined {
  const candidates = [...new Set(keys.flatMap((key) => countedByKey.get(key) ?? []))]
    .filter((index) => sameLogicalMessage(scope, counted[index], row) && !archiveIdentityConflict(counted[index], row))
    .map((index) => ({ ...counted[index], index }))
  return selectRoomMergeTargets(scope, row, candidates)[0]?.index
}

/** The store maps {@link nextDividerCounts} reads. */
export interface DividerCountSources<M extends NotificationMessage> {
  markers: Map<string, MessageRowRef>
  messages: Map<string, M[]>
  lastArrivedMessage: Map<string, M>
}

/**
 * Adds the incoming renderable rows below the anchor that are not counted yet:
 * resident rows, and the last live arrival, which a window off the live edge does
 * not hold. A row is already counted when it is the same logical message as a
 * counted row and no archive id separates them; a shared `from`+`id` alone does
 * not make two rows one (docs/MESSAGE_IDENTIFIERS.md). Explicit spam tombstones
 * remove their matching counted rows, including rows outside the loaded window.
 */
export function updateRowsUnderDivider(
  entry: DividerCount,
  rows: readonly NotificationMessage[],
  scope: IdentityScope,
  kind: 'chat' | 'room'
): DividerCount {
  let counted: CountedRow[] | undefined
  let countedByKey: Map<string, readonly number[]> | undefined
  for (const m of rows) {
    if (!isDividerRow(m)) continue
    if (isAfterBoundary(entry.anchorPosition, exactPosition(m, kind))) continue
    const row: CountedRow = {
      from: m.from ?? '', id: m.id, stanzaId: m.stanzaId, originId: m.originId, occupantId: m.occupantId,
      timestamp: m.timestamp, receivedAt: m.receivedAt, isDelayed: m.isDelayed, isOutgoing: m.isOutgoing,
    }
    const keys = identityKeys(scope, row)
    const rowsNow = counted ?? entry.counted
    const indexNow = countedByKey ?? entry.countedByKey
    const match = findCountedRow(rowsNow, indexNow, row, scope, keys)
    const unseenKeys = keys.filter((key) => match === undefined || !indexNow.get(key)?.includes(match))
    if (unseenKeys.length === 0) continue

    counted ??= [...entry.counted]
    countedByKey ??= new Map(entry.countedByKey)
    let index = match
    if (index === undefined) {
      index = counted.length
      counted.push(row)
    } else {
      const known = counted[index]
      const delivery = isFirstDelivery(known) || !isFirstDelivery(row) ? known : row
      counted[index] = {
        from: known.from,
        id: known.id,
        stanzaId: known.stanzaId ?? row.stanzaId,
        originId: known.originId ?? row.originId,
        occupantId: known.occupantId ?? row.occupantId,
        timestamp: delivery.timestamp,
        receivedAt: delivery.receivedAt,
        isDelayed: delivery.isDelayed,
        isOutgoing: delivery.isOutgoing,
      }
    }
    for (const key of unseenKeys) countedByKey.set(key, [...(countedByKey.get(key) ?? []), index])
  }

  const removed = new Set<number>()
  for (const m of rows) {
    if (!isSpamModerated(m)) continue
    const match = findCountedRow(counted ?? entry.counted, countedByKey ?? entry.countedByKey, { ...m, from: m.from ?? '' }, scope)
    if (match !== undefined) removed.add(match)
  }
  if (removed.size > 0) {
    const remapped = new Map<number, number>()
    counted = (counted ?? entry.counted).filter((_, index) => {
      if (removed.has(index)) return false
      remapped.set(index, remapped.size)
      return true
    })
    // Preserve every learned identity alias while compacting the row indexes.
    countedByKey = new Map([...(countedByKey ?? entry.countedByKey)].flatMap(([key, indexes]) => {
      const kept = indexes.flatMap(index => remapped.has(index) ? [remapped.get(index)!] : [])
      return kept.length ? [[key, kept] as const] : []
    }))
  }
  return counted && countedByKey ? { ...entry, counted, countedByKey } : entry
}

/**
 * Brings the divider counts in line with the markers: drops the count of a
 * cleared divider, seeds it when a divider is placed or moves to another row, and
 * reconciles rows added or permanently hidden since. An entity whose marker,
 * resident rows and last arrival are all unchanged since `previous` is not
 * rescanned. Returns `counts` itself when nothing changes.
 */
export function nextDividerCounts<M extends NotificationMessage>(
  counts: Map<string, DividerCount>,
  current: DividerCountSources<M>,
  previous: DividerCountSources<M>,
  kind: 'chat' | 'room'
): Map<string, DividerCount> {
  let next = counts
  const write = (id: string, value: DividerCount | undefined) => {
    if (next === counts) next = new Map(counts)
    if (value) next.set(id, value)
    else next.delete(id)
  }

  for (const id of counts.keys()) {
    if (!current.markers.has(id)) write(id, undefined)
  }

  for (const [id, anchor] of current.markers) {
    const messages = current.messages.get(id) ?? []
    const arrival = current.lastArrivedMessage.get(id)
    if (anchor === previous.markers.get(id)
      && current.messages.get(id) === previous.messages.get(id)
      && arrival === previous.lastArrivedMessage.get(id)) continue

    const entry = counts.get(id)
    let base = entry && sameMessageRow(entry.anchor, anchor) ? entry : undefined
    if (!base) {
      const anchorIndex = findMessageRowIndex(messages, anchor)
      base = anchorIndex === -1
        ? undefined
        : { anchor, anchorPosition: exactPosition(messages[anchorIndex], kind), counted: [], countedByKey: new Map() }
    }
    const scope: IdentityScope = kind === 'room' ? { kind: 'room', roomJid: id } : { kind: 'chat' }
    // An unchanged arrival may predate a resident moderation tombstone. Its
    // identity is already counted, so replaying it could resurrect a hidden row.
    const includeArrival = arrival && (base !== entry || arrival !== previous.lastArrivedMessage.get(id))
    const updated = base && updateRowsUnderDivider(base, includeArrival ? [...messages, arrival] : messages, scope, kind)
    if (updated !== entry) write(id, updated)
  }

  return next
}

/**
 * Compute new notification state when user leaves/deactivates an entity.
 * Clears the firstNewMessageRow marker.
 *
 * This replaces the useNewMessageMarker React hook's cleanup effect.
 */
export function onDeactivate(
  state: EntityNotificationState
): EntityNotificationState {
  if (!state.firstNewMessageRow) return state
  return {
    ...state,
    firstNewMessageRow: undefined,
  }
}

/**
 * Compute new notification state when an entity is explicitly marked as read.
 *
 * Clears unreadCount and mentionsCount. Preserves firstNewMessageRow — the marker
 * has a separate lifecycle (set on activate, cleared on deactivate or explicit
 * clear).
 *
 * The newest loaded message is a pointer candidate ONLY when the loaded window
 * and the current-generation viewport are both at the live edge. Otherwise the
 * counts clear but the position stays where the user actually read, so the
 * XEP-0490 publisher never speaks past what they saw.
 *
 * Candidate handling follows {@link advance} and {@link hasFloorResolutionEvidence}.
 * Floor resolution here also requires {@link mayAdvanceTo}. Without advancement,
 * the pointer keeps its reference, and zero counts preserve the state reference.
 * Same-position floor resolution belongs to the stores' `markAsRead` callers.
 */
export function onMarkAsRead(
  state: EntityNotificationState,
  messages: Array<PointerSource>,
  kind: 'chat' | 'room',
  options: { windowAtLiveEdge: boolean; viewportAtLiveEdge: boolean }
): EntityNotificationState {
  const newest =
    options.windowAtLiveEdge && options.viewportAtLiveEdge
      ? messages[messages.length - 1]
      : undefined
  let readPointer = state.readPointer
  if (newest) {
    const candidate = makeReadPointer(newest, kind)
    readPointer = state.readPointer
      && mayAdvanceTo(candidate.order, state.readPointer.order)
      && hasFloorResolutionEvidence(state.readPointer, messages, messages.length - 1, kind)
      ? { order: candidate.order, identity: state.readPointer.identity }
      : advance(state.readPointer, candidate)
  }
  const seenUnchanged = readPointer === state.readPointer
  if (state.unreadCount === 0 && state.mentionsCount === 0 && seenUnchanged) {
    return state
  }
  return {
    ...state,
    unreadCount: 0,
    mentionsCount: 0,
    readPointer,
  }
}

/**
 * Clear the firstNewMessageRow marker.
 * Called when the user scrolls past the marker or explicitly dismisses it.
 */
export function onClearMarker(
  state: EntityNotificationState
): EntityNotificationState {
  if (!state.firstNewMessageRow) return state
  return {
    ...state,
    firstNewMessageRow: undefined,
  }
}

/**
 * Compute new notification state when the window becomes visible/focused
 * while this entity is active.
 *
 * When the user returns to the window and the entity is active,
 * we mark it as read (the user is now seeing the messages).
 */
export function onWindowBecameVisible(
  state: EntityNotificationState,
  isActive: boolean
): EntityNotificationState {
  if (!isActive) return state
  if (state.unreadCount === 0 && state.mentionsCount === 0) return state

  // Counts only. This transition never knew WHICH message the user had reached,
  // so it never moved the read position and still does not — clearing the badge
  // is not evidence of a new read position (#1076).
  return {
    ...state,
    unreadCount: 0,
    mentionsCount: 0,
  }
}

/**
 * Update the read pointer when a message becomes visible in the viewport.
 *
 * An exact pointer advances only to a later cache position. A floor may also
 * become exact on the message it already names when the evidence below proves
 * the identity; this refines the position without moving it to another message.
 *
 * A `messageId` that is absent from `messages` is NEVER advanced to (#1081).
 * The pointer is one object: its timestamp has to be the named message's own,
 * and a caller reporting a message it does not hold gives us no honest
 * timestamp to pair with the id. The previous two-field shape had no way to
 * express that — it moved the id and left the timestamp behind, producing a
 * pair that disagreed about the same read position. Refusing to move
 * under-counts at worst (the next viewport report or activation re-derives it);
 * moving on a fabricated timestamp would push a forward-only floor past unread
 * messages for good.
 *
 * An EXACT current pointer (`order.role === 'exact'`) is ordered by cache
 * POSITION via `mayAdvanceTo`, not by array index — its position is provable
 * without being resident in `messages`. The off-slice guard, the `atLiveEdge`
 * escape hatch and the same-message resolution below apply only to a FLOOR
 * (migrated) pointer, whose bare timestamp cannot certify a position.
 *
 * A FLOOR advances to a different row only when `mayAdvanceTo` accepts its
 * position, even if the floor's named row is resident. The reported row must
 * also follow that row in the slice; if the named row is absent, only the
 * live-edge tail is eligible. The same guard serves viewport reports and
 * resident XEP-0490 markers (see `chatStore.residentFloor.test.ts`).
 *
 * A floor reported on the message it already NAMES may instead resolve to an
 * exact position with {@link hasFloorResolutionEvidence}. Resolution preserves
 * the pointer's identity and replaces only its approximate order.
 *
 * @param state - Current notification state
 * @param row - The ROW that became visible. A {@link MessageRowRef} rather than a
 *   client id, because that is what the viewport actually saw: after a MUC nick
 *   reassignment one client id can name two rendered rows, and resolving the
 *   bare id would put this position on whichever came first — a message the
 *   reader may never have reached.
 * @param messages - Full messages array, for ordering and for the timestamp the
 *   updated pointer is built from. Every caller already holds full messages.
 * @returns Updated state (or same reference if no change)
 */
export function onMessageSeen(
  state: EntityNotificationState,
  row: MessageRowRef,
  messages: Array<PointerSource>,
  kind: 'chat' | 'room',
  options?: { atLiveEdge?: boolean }
): EntityNotificationState {
  const newIdx = findMessageRowIndex(messages, row)
  // Unresolvable target — see the note above. Checked before everything else so
  // no branch below can advance to a position it cannot name.
  if (newIdx === -1) return state
  const advanced = (): EntityNotificationState => ({
    ...state,
    readPointer: makeReadPointer(messages[newIdx], kind),
  })

  // No read position yet: any resolvable message is an advancement.
  if (!state.readPointer) return advanced()

  // EXACT pointer: compare cache POSITIONS. The pointer does not have to be
  // resident, and a same-millisecond sibling that sorts after it is a genuine
  // advance. Safe against the resident array because `messageArrayUtils`
  // uses the same tie-break, so array index and cache order
  // agree.
  const current = state.readPointer.order
  if (current.role === 'exact') {
    // The ADVANCE question: never overtake at a shared millisecond (#1173).
    const reportedPosition = exactPosition(messages[newIdx], kind)
    if (mayAdvanceTo(reportedPosition, current)) return advanced()
    if (kind === 'room') {
      const readPointer = resolveRoomReadPointerOrder(state.readPointer, messages, newIdx)
      if (readPointer !== state.readPointer) return { ...state, readPointer }
    }
    return state
  }

  // FLOOR (migrated) pointer: a later resident row must also be ahead of the
  // floor's timestamp, which can be newer than its named row (#1381). Off the
  // slice, only a reported live-edge tail can advance it.
  const currentIdx = findMessageRowIndex(messages, pointerRowRef(state.readPointer))
  if (currentIdx === -1) {
    // The tail is safe only when it is ahead of the floor. `mayAdvanceTo` also
    // refuses a shared millisecond: a floor has no tie-break to prove its place
    // within that millisecond.
    if (
      options?.atLiveEdge &&
      newIdx === messages.length - 1 &&
      mayAdvanceTo(exactPosition(messages[newIdx], kind), current)
    ) {
      return advanced()
    }
    return state
  }
  if (newIdx > currentIdx && mayAdvanceTo(exactPosition(messages[newIdx], kind), current)) {
    return advanced()
  }

  // RESOLVE, do not advance. Server identity proof or constrained local evidence
  // licenses replacing only the floor's approximate order; the pointer's
  // existing identity remains the authority.
  //
  // Without this, a floor naming the NEWEST message is unreachable: the divider
  // and the count are at-or-after (`isAfterBoundary`), so that message reads as
  // unread, while the advance rule is strictly-after (`mayAdvanceTo`), so no
  // read of it can move past. Both rules are right; the pointer resolves the
  // deadlock, not the comparators.
  //
  if (newIdx !== currentIdx) return state
  if (!hasFloorResolutionEvidence(state.readPointer, messages, newIdx, kind)) return state

  const reportedPosition = exactPosition(messages[newIdx], kind)
  const identity = state.readPointer.identity
  return {
    ...state,
    readPointer: { order: reportedPosition, identity },
  }
}

// ---------------------------------------------------------------------------
// Should-Notify Functions
// ---------------------------------------------------------------------------

/**
 * Should a conversation message trigger a notification?
 *
 * Notify-worthiness mirrors unread-worthiness: notify for an incoming message the
 * user has not yet seen, when they can't currently see it (not active, or window
 * hidden). Delivery mechanism (isDelayed) and message age are intentionally NOT
 * discriminators — an offline/replayed message delivered on reconnect is "new to me".
 * The unseen check (unreadCount + read pointer) keeps MAM history backfill and
 * re-synced duplicates silent and is self-limiting (the pointer only advances).
 */
export function shouldNotifyConversation(
  msg: NotificationMessage,
  ctx: EntityContext
): boolean {
  if (msg.isOutgoing) return false
  if (ctx.isActive && ctx.windowVisible) return false
  if ((ctx.unreadCount ?? 0) <= 0) return false
  if (ctx.readPointer && isMessageRow(msg, pointerRowRef(ctx.readPointer))) return false
  return true
}

/**
 * Room freshness threshold: MUC messages older than 5 minutes never trigger
 * notifications. Rooms (unlike conversations) still gate on age to suppress
 * history replay; conversations use the unseen check instead.
 */
const ROOM_FRESHNESS_THRESHOLD_MS = 5 * 60 * 1000

/**
 * Should a room message trigger a notification?
 *
 * Returns { shouldNotify, isMention } for the notification handler.
 * Notifies for mentions (level `mentions`), every message (`all`) or nothing
 * (`none`, Off — mentions and @all included), but only when the user can't
 * see the room.
 */
export function shouldNotifyRoom(
  msg: NotificationMessage,
  ctx: EntityContext,
  level: NotifyLevel
): { shouldNotify: boolean; isMention: boolean } {
  const isMention = msg.isMention ?? false
  if (level === 'none') return { shouldNotify: false, isMention }
  if (msg.isOutgoing || msg.isDelayed) return { shouldNotify: false, isMention }
  if (Date.now() - msg.timestamp.getTime() > ROOM_FRESHNESS_THRESHOLD_MS) return { shouldNotify: false, isMention }
  if (ctx.isActive && ctx.windowVisible) return { shouldNotify: false, isMention }

  return { shouldNotify: isMention || level === 'all', isMention }
}

// ---------------------------------------------------------------------------
// Badge Computation
// ---------------------------------------------------------------------------

export interface BadgeInput {
  conversationsUnreadCount: number
  roomsWithUnreadCount: number
  eventsPendingCount: number
}

/**
 * Compute the total badge count from all notification sources.
 *
 * This is a simple sum because onWindowBecameVisible keeps store unreadCounts
 * accurate, eliminating the need for independent focus tracking in the badge.
 */
export function computeBadgeCount(input: BadgeInput): number {
  return input.conversationsUnreadCount + input.roomsWithUnreadCount + input.eventsPendingCount
}

// ---------------------------------------------------------------------------
// Initial State
// ---------------------------------------------------------------------------

/**
 * Create initial notification state for a new entity.
 */
export function createInitialNotificationState(): EntityNotificationState {
  return {
    unreadCount: 0,
    mentionsCount: 0,
    readPointer: undefined,
    firstNewMessageRow: undefined,
  }
}
