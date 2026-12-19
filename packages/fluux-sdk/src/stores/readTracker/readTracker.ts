import { badgeMessageKey, createBadgeMessageKey } from '../../diagnostics/badgeIdentity'
import { publishDiagnostic } from '../../diagnostics/channel'
import { emitLocalRead, hasLocalReadListeners } from '../localReadEvents'
import { emitSettledRead } from '../settledReadEvents'
import { getStorageScopeJid } from '../../utils/storageScope'
import { findMessageRowIndex } from '../../utils/messageIdentity'
import type { MessageRowRef } from '../../core/types/messageRow'
import { getBareJid } from '../../core/jid'
import { getRoomModerationId } from '../../utils/roomStanzaId'
import { isMessageRow, matchesMessageRowAlias, occupantConflict } from '../../utils/messageIdentity'
import {
  compareExact,
  exactPosition,
  isAfterBoundary,
  normalizeRoomRowOrder,
  type ExactPosition,
  type PointerOrder,
} from '../shared/readState'
import type { Message } from '../../core/types/chat'
import type { RoomMessage } from '../../core/types/room'
import { locallyPublishedDisplayed } from '../../core/localMdsPublishes'
import { connectionStore } from '../connectionStore'
import {
  onMarkAsRead,
  onMessageSeen,
  type EntityNotificationState,
  type NotificationMessage,
} from '../shared/notificationState'
import {
  advance,
  hasFloorResolutionEvidence,
  pointerRowRef,
  isAhead,
  isCorrectionStamp,
  makeReadPointer,
  type PointerSource,
  type ReadPointer,
} from '../shared/readPointer'
import { hasUnresolvedContent } from '../../utils/encryptedSource'
import { countOnlyClear, recountLedger, reportUnreadCleared } from '../shared/recountDiagnostics'
import type { RecountDeferralReason } from '../../diagnostics/channel'
import type { CoverageRecord } from '../../core/types/pagination'
import type { CoverageBottom } from '../shared/mamCoverage'
import { computeFloor, pointerlessDefers, worthReconcilingOnDeactivate } from '../shared/readState'
import { forgetSupersededMarker, isMarkerSuperseded } from '../shared/purgedMarkers'
import { noteTransient, removeTransient, transientCounts } from '../shared/transientUnread'
import { sameMessageRow } from '../../utils/messageIdentity'
import { isUnseenIncomingMessage, onActivate, onMessageReceived } from '../shared/notificationState'
import { isRenderableStoredMessage } from '../../utils/messageRenderability'
import { getStorageScopeJid as currentStorageScope } from '../../utils/storageScope'
import { beginViewportGeneration } from '../shared/viewportEvidence'
import { resolveRoomReadPointerOrder, rowRefOfPointer } from '../shared/readPointer'
import { findMessageRowIndex as findRow } from '../../utils/messageIdentity'
import { createPendingEntityWrites } from '../shared/pendingEntityWrites'
import { createRecountRetryScheduler } from '../shared/recountRetry'
import {
  createMdsSessionGate,
  resolveRemoteDisplayed,
  resolveStashedRemoteDisplayed,
  supersededPendingMarker,
} from '../shared/readMarkerSync'
import { createRemoteDividerAdvanceTracker } from '../shared/dividerAdvance'
import { clearTransientEntity, clearTransientScope, pruneTransient } from '../shared/transientUnread'
import { clearViewportEvidence, currentViewportEvidence, onViewportAtEdge } from '../shared/viewportEvidence'
import { clearPurgedMarkers, isMarkerPurged, notePurgedMarker, noteSupersededMarker } from '../shared/purgedMarkers'

export type ReadTrackerKind = 'chat' | 'room'

/**
 * Keys the account-scoped read-state registries (transient overlay, viewport
 * evidence, purged markers). A bare entity id can collide across accounts, so
 * every key carries the account JID.
 */
export interface ReadTrackerScopeKey {
  accountScope: string
  kind: ReadTrackerKind
  entityId: string
}

/** What the tracker reads of one entity, taken from a single store snapshot. */
export interface ReadStateView {
  readPointer: ReadPointer | undefined
  unreadCount: number
  /** Always 0 for 1:1 conversations. */
  mentionsCount: number
  /** The resident slice, in display order. */
  messages: NotificationMessage[]
  /** Whether the resident slice reaches the newest message. */
  atLiveEdge: boolean
  isActive: boolean
  /** The row the new-message divider sits above, if one is parked. */
  divider: MessageRowRef | undefined
  /** The entity's newest known message, for when the resident slice is empty. */
  lastMessage: PointerSource | undefined
  /** A remote XEP-0490 marker no loaded slice could order yet. */
  pendingRemoteMarker: string | undefined
  displacedRemoteMarker?: string
  /** When the entity entered this client's world. Not a read position. */
  historyFloor: Date | undefined
}

/** A write to one entity. Absent fields are left as they are. */
export interface ReadStatePatch {
  readPointer?: ReadPointer
  unreadCount?: number
  mentionsCount?: number
  /** Stashes a remote marker; `null` drops the stashed one. */
  pendingRemoteMarker?: string | null
  displacedRemoteMarker?: string | null
  /** Moves the new-message divider; `null` removes it. */
  divider?: MessageRowRef | null
  /**
   * The entity becomes the one being viewed, in this same transaction. Activation derives the
   * divider from the read position, and a store that marked the entity active in a separate
   * write would render it once without the line the reader is about to be shown.
   */
  becomesActive?: true
}

/**
 * The store side of the tracker: one adapter per entity kind, because chats and
 * rooms keep their read fields in different maps.
 */
export interface ReadTrackerStorage {
  /**
   * Reads the entity and applies `change`'s patch in one store transaction.
   * Skips the entity when the store does not hold it, and writes nothing when
   * `change` returns `undefined`.
   */
  update(entityId: string, change: (view: ReadStateView) => ReadStatePatch | undefined): void
  /** The entity's current view, or `undefined` when the store does not hold it. */
  read(entityId: string): ReadStateView | undefined
}

/** A read position that XEP-0490 can publish: an archive id, and the pointer it names. */
export interface PublishPosition {
  stanzaId: string
  readPointer: ReadPointer
}

/**
 * One arrival, threaded through the three steps it takes: the overlay entry noted before the
 * store's write, the read fields that write commits, and the cleanup once the message is durable
 * (or was refused). Created by {@link ReadTracker.beginArrival}.
 */
export interface ArrivalNote {
  readonly entityId: string
  readonly diagnosticMessageKey?: string
  readonly diagnosticUnreadBefore?: number
  readonly pointerBefore?: ReadPointer
  /** How much the transient overlay grew: this arrival's contribution to the count. */
  readonly unreadDelta: number
  /** The overlay change only an archive-derived recount can fold back into the stored count. */
  readonly requiresRecount: boolean
  /** Whether the arrival was noted in the overlay, which suppresses the live increment. */
  readonly noted: boolean
  /** What names the overlay entry, for the removal that ends this arrival. */
  readonly settlementKey?: string
}

export interface ReadTrackerPorts {
  /** Client-side filtering affects counts without changing protocol read positions. */
  shouldCountMessage?: (entityId: string, message: NotificationMessage) => boolean
  storage: ReadTrackerStorage
  /**
   * Starts the archive-backed unread recount. The resident slice may be one
   * page of a longer walk, so no read-state change derives the count from it.
   * The recount skips the entity being viewed unless `allowActive` is set.
   */
  recount(entityId: string, options?: { allowActive?: boolean }): void
  /**
   * Cached rows that can order a stashed remote marker: the marker's own row
   * and, for a floor pointer, the pointer's row. An empty chat result permits
   * a resident legacy alias; `null` does not confirm a miss.
   */
  loadStashedMarkerRows(entityId: string, stanzaId: string): Promise<NotificationMessage[] | null>
  /** A removed encrypted placeholder can leave a saved pointer to an action. */
  hasArchivedAction?(entityId: string, archiveId: string): Promise<boolean>
  pendingArchiveWrite?(entityId: string): Promise<boolean> | undefined
  /** Returns a check that the cache and the entity are still those of this call. */
  captureCacheRead(entityId: string): () => boolean
  /**
   * Cached rows that could carry the archive id for `pointer`: for a room, the rows sharing the
   * pointer's message id; for a chat, a bounded window of rows at or behind it. `null` when the
   * cache could not be read — which is not the same answer as "no such row", and never resolves
   * a position.
   */
  loadPublishCandidates(entityId: string, pointer: ReadPointer): Promise<NotificationMessage[] | null>
  /** Whether catch-up has reached the point where the archive can be counted. */
  historyCaughtUp(entityId: string): boolean
  /** The proof of contiguous history a count is ordered against, if the entity has one. */
  coverageRecord(entityId: string): CoverageRecord | undefined
  /** The oldest position `record` proves contiguous with the live edge. */
  resolveCoverageBottom(entityId: string, record: CoverageRecord | undefined): Promise<CoverageBottom>
  /** Drops a coverage record whose bottom no longer resolves, so a later merge re-establishes it. */
  invalidateCoverage(entityId: string, record: CoverageRecord): void
  /** The archive's unread count at or after `floor`. `null` when the cache is unavailable. */
  countUnreadFromArchive(
    entityId: string,
    range: { floor: Date; pointer: PointerOrder | undefined },
  ): Promise<{ unread: number } | null>
  /**
   * Whether the entity's archive is settled enough to count unread from it:
   * no archive page write in flight and catch-up far enough along. Owned by the
   * store because archive saves and MAM state belong to history, not read state.
   */
  archiveReadyForCounting(entityId: string): boolean
}

/**
 * Read state for one kind of entity (1:1 conversations or rooms): the
 * bookkeeping every read-state writer consults.
 *
 * The recount, unread-input and pending-write registries are per entity and
 * per session: {@link forgetEntity} drops one entity, the two resets drop all.
 */
export function createReadTracker(kind: ReadTrackerKind, ports: ReadTrackerPorts) {
  // Latest-wins ordering for competing recounts of one entity. A recount bumps
  // this before it awaits and re-checks it before committing, so an older
  // recount that resolves last is discarded instead of overwriting a newer one.
  const recountVersions = new Map<string, number>()
  // Bumped whenever an input of the unread count changes outside a recount
  // (a transient entry added or removed, a stashed remote marker), so a
  // recount computed from older inputs defers instead of committing.
  const unreadInputVersions = new Map<string, number>()
  const pendingUnreadWrites = createPendingEntityWrites()
  const recountsInFlight = createPendingEntityWrites()
  const recountRetry = createRecountRetryScheduler((error) => {
    console.warn(`Unread recount retry failed for a ${kind === 'chat' ? 'conversation' : 'room'}:`, error)
  })
  const mdsGate = createMdsSessionGate()
  const remoteDividerAdvances = createRemoteDividerAdvanceTracker()
  // The account scope this tracker last filed registry entries under. Tracked
  // separately from `getStorageScopeJid()` because XMPPClient flips the global
  // scope to the incoming account before the store's `switchAccount` runs, so
  // at teardown the global scope already names the new account.
  let lastScope: string | null = null

  const scopeKey = (entityId: string): ReadTrackerScopeKey =>
    ({ accountScope: getStorageScopeJid() ?? '', kind, entityId })

  // A delayed 1:1 message is always one the user has not seen (offline
  // storage, a resumed stream). A delayed room message is usually the room's
  // join-time history, so it counts only when its sender says it is a missed
  // live message, such as the account's own server resending it after a
  // resumed stream.
  const delayedCountsAsNew = (senderSaysNew: boolean | undefined): boolean =>
    kind === 'chat' || senderSaysNew === true

  const ownBareJid = (): string => {
    const jid = connectionStore.getState().jid
    return jid ? getBareJid(jid) : ''
  }

  const publishableChatPointer = (readPointer: ReadPointer): PublishPosition | undefined => {
    const identity = readPointer.identity
    if (identity.state !== 'addressable' ||
      (identity.archiveBy && identity.archiveBy !== getStorageScopeJid())) return undefined
    return { stanzaId: identity.archiveId, readPointer }
  }

  /**
   * The newest message carrying an archive id at or behind `boundary`.
   *
   * In a 1:1 the pointer normally comes to rest on the user's OWN send, which never acquires an
   * archive id: the server does not echo our own messages back, so the only id it ever has is the
   * client-generated origin-id, which XEP-0490 cannot publish. Without this fallback such a
   * position is unresolvable permanently, and 1:1 read positions stop reaching the account's other
   * devices as soon as the user replies.
   *
   * It can never publish ahead of the read position: candidates after the pointer are filtered
   * out, by the pointer's own order rather than its index, so its message need not be resident.
   * What it gives up is precision over the user's own trailing sends, which no receiver derives
   * anything from — unread counting excludes outgoing messages everywhere.
   */
  const newestResolvableAtOrBehind = (
    messages: readonly PointerSource[],
    boundary: PointerOrder,
  ): PublishPosition | undefined => {
    let best: { pos: ExactPosition; publish: PublishPosition } | undefined
    for (const message of messages) {
      const publish = publishableChatPointer(makeReadPointer(message, 'chat'))
      if (!publish) continue
      const pos = exactPosition(message, 'chat')
      // A BOUNDARY test: a floor pointer reads as at-or-after its millisecond, so withhold that
      // millisecond rather than publish past it (#1173).
      if (isAfterBoundary(pos, boundary)) continue
      if (!best || compareExact(pos, best.pos) > 0) {
        best = { pos, publish }
      }
    }
    return best?.publish
  }

  /** Whether `candidate` is the very row `pointer` names, by this account, in this room. */
  const matchesRoomPointer = (roomJid: string, pointer: ReadPointer, candidate: RoomMessage): boolean => {
    const { order } = pointer
    if (pointer.identity.state === 'addressable' && pointer.identity.archiveScope &&
      (pointer.identity.archiveScope.roomJid !== roomJid || pointer.identity.archiveScope.accountJid !== ownBareJid())) return false
    if (candidate.roomJid !== roomJid || getStorageScopeJid() !== ownBareJid() ||
      !getRoomModerationId(candidate, ownBareJid())) return false
    const row = pointerRowRef(pointer)
    if (order.role !== 'exact' || order.tiebreak.kind !== 'room' || !order.tiebreak.from ||
      candidate.from !== order.tiebreak.from || candidate.id !== row.id ||
      occupantConflict(candidate, row) || +candidate.timestamp !== order.timestamp ||
      !isMessageRow(candidate, row)) return false
    // A placeholder with a room archive stamp already has the exact row
    // discriminator in its order. Unstamped local rows still require an alias.
    if (pointer.identity.state === 'local' && order.tiebreak.row === undefined &&
      !matchesMessageRowAlias(candidate.localRowRef, { ...row, occupantId: row.occupantId ?? candidate.occupantId })) return false
    const position = exactPosition(candidate, 'room')
    return position.tiebreak.kind === 'room' && position.tiebreak.id === order.tiebreak.id &&
      (order.tiebreak.occupantId === undefined || position.tiebreak.occupantId === order.tiebreak.occupantId) &&
      (order.tiebreak.row === undefined || normalizeRoomRowOrder(position.tiebreak.row) === normalizeRoomRowOrder(order.tiebreak.row))
  }

  const resolveRoomPublishPosition = async (
    roomJid: string, pointer: ReadPointer, view: ReadStateView,
  ): Promise<PublishPosition | undefined> => {
    if (pointer.order.role !== 'exact' || pointer.order.tiebreak.kind !== 'room' || !pointer.order.tiebreak.from) return undefined
    const cached = await ports.loadPublishCandidates(roomJid, pointer)
    if (cached === null) return undefined
    const rows = [...view.messages, ...(view.lastMessage ? [view.lastMessage] : []), ...cached] as RoomMessage[]
    const matches = rows.filter(message => matchesRoomPointer(roomJid, pointer, message))
    // One row, or the pointer does not name a single row of this room: publishing the wrong
    // occupant's row would name a foreign position.
    const candidates = [...new Map(matches.map(message => [getRoomModerationId(message, ownBareJid()), message])).values()]
    if (candidates.length !== 1) return undefined
    const message = candidates[0]
    const { identity } = makeReadPointer(message, 'room')
    if (identity.state !== 'addressable') return undefined
    return { stanzaId: identity.archiveId, readPointer: { order: pointer.order, identity } }
  }

  const resolveChatPublishPosition = async (
    conversationId: string, pointer: ReadPointer, view: ReadStateView,
  ): Promise<PublishPosition | undefined> => {
    const seenId = pointer.identity.messageId
    const resident = view.messages.find(message => message.id === seenId)
    // Same eviction fallback for a backgrounded conversation, which keeps no resident rows.
    const last = view.lastMessage
    return (resident && publishableChatPointer(makeReadPointer(resident, 'chat')))
      ?? (last?.id === seenId ? publishableChatPointer(makeReadPointer(last, 'chat')) : undefined)
      ?? newestResolvableAtOrBehind(view.messages, pointer.order)
      // The cache is the same archive without the memory windowing, so it closes the gap a
      // backgrounded conversation leaves (#1175).
      ?? newestResolvableAtOrBehind(await ports.loadPublishCandidates(conversationId, pointer) ?? [], pointer.order)
  }

  /**
   * The divider a recount leaves behind, or `undefined` when it stays as it is.
   *
   * The entity being viewed keeps the divider the reader is looking at: it marks where the
   * unread messages began when the view was opened, and re-deriving it from the pointer would
   * walk the line down the screen as the reader reads. A background entity has a stale marker
   * retired instead.
   */
  const retiredDivider = (view: ReadStateView): MessageRowRef | null | undefined => {
    const parked = view.divider
    if (parked === undefined || view.isActive) return undefined
    const rederived = onActivate(
      { unreadCount: 0, mentionsCount: 0, readPointer: view.readPointer, firstNewMessageRow: undefined },
      view.messages,
      kind,
    ).firstNewMessageRow
    if (sameMessageRow(rederived, parked)) return undefined
    return rederived ?? null
  }

  const notificationInput = (view: ReadStateView): EntityNotificationState => ({
    unreadCount: view.unreadCount,
    mentionsCount: view.mentionsCount,
    readPointer: view.readPointer,
    firstNewMessageRow: view.divider,
  })

  const bumpRecountVersion = (entityId: string): number => {
    const next = (recountVersions.get(entityId) ?? 0) + 1
    recountVersions.set(entityId, next)
    return next
  }

  const bumpUnreadInputVersion = (entityId: string): void => {
    unreadInputVersions.set(entityId, (unreadInputVersions.get(entityId) ?? 0) + 1)
  }

  // One cache lookup in flight per (entity, stash): every session seed, activation fold and catch-up
  // re-delivers the same marker, and each would otherwise read the cache again.
  const stashLookups = new Map<string, Promise<boolean>>()
  const observedChatMarkers = new Map<string, { stanzaId: string; verified?: ReadPointer }>()
  const observeChatMarker = (entityId: string, stanzaId: string): void => {
    if (observedChatMarkers.get(entityId)?.stanzaId !== stanzaId) observedChatMarkers.set(entityId, { stanzaId })
    const scope = scopeKey(entityId)
    const restoresLock = isMarkerSuperseded(scope, stanzaId) && ports.storage.read(entityId)?.pendingRemoteMarker === stanzaId
    forgetSupersededMarker(scope, stanzaId)
    if (restoresLock) bumpUnreadInputVersion(entityId)
  }
  const noteSupersededStash = (entityId: string, stanzaId: string): void => {
    if (observedChatMarkers.get(entityId)?.stanzaId !== stanzaId) noteSupersededMarker(scopeKey(entityId), stanzaId)
  }
  const noteVerifiedChatMarker = (entityId: string, marker: ReadPointer): void => {
    const identity = marker.identity
    if (kind === 'chat' && marker.order.role === 'exact' && identity.state === 'addressable' &&
      identity.archiveBy && identity.archiveBy === getStorageScopeJid()) {
      observeChatMarker(entityId, identity.archiveId)
      observedChatMarkers.set(entityId, { stanzaId: identity.archiveId, verified: marker })
    }
  }

  /**
   * Order the stashed `stanzaId` against the message cache. The marker can be cached while no
   * resident slice holds it, so this runs every time the stash is delivered, not only when it is
   * first recorded. Resolves to whether the cache holds the marker.
   */
  const lookUpStashInCache = (entityId: string, stanzaId: string): Promise<boolean> => {
    const key = JSON.stringify([entityId, stanzaId])
    const inFlight = stashLookups.get(key)
    if (inFlight) return inFlight
    const lookup = resolveStashedRemoteDisplayed(
      stanzaId,
      ports.captureCacheRead(entityId),
      () => ports.storage.read(entityId)?.pendingRemoteMarker,
      () => ports.loadStashedMarkerRows(entityId, stanzaId),
      (rows) => applyRemoteDisplayed(entityId, stanzaId, rows, true),
    ).finally(() => {
      if (stashLookups.get(key) === lookup) stashLookups.delete(key)
    })
    stashLookups.set(key, lookup)
    return lookup
  }

  const retryRestoredMarker = async (entityId: string, stanzaId: string, rows?: NotificationMessage[]): Promise<void> => {
    if (ports.storage.read(entityId)?.pendingRemoteMarker !== stanzaId) return
    applyRemoteDisplayed(entityId, stanzaId, rows ?? ports.storage.read(entityId)?.messages ?? [])
    if (ports.storage.read(entityId)?.pendingRemoteMarker !== stanzaId) return
    const stillCurrent = ports.captureCacheRead(entityId)
    // A background page may have found the restored marker without mounting it.
    await Promise.all([ports.pendingArchiveWrite?.(entityId), stashLookups.get(JSON.stringify([entityId, stanzaId]))])
    if (stillCurrent() && ports.storage.read(entityId)?.pendingRemoteMarker === stanzaId) {
      await lookUpStashInCache(entityId, stanzaId)
    }
  }

  type OpeningEvidence = { marker: string; rows: NotificationMessage[]; cacheAnswer: boolean; pointer?: ReadPointer; positionOnly?: true }
  let openingChat: {
    entityId: string
    evidence: Map<string, OpeningEvidence>
    unusable?: { marker: string; sessionCurrent?: () => boolean }
  } | undefined
  const heldOpeningEvidence = (entityId: string) => {
    if (openingChat?.entityId !== entityId) return undefined
    const view = ports.storage.read(entityId)
    const pending = openingChat.unusable?.marker === view?.pendingRemoteMarker ? undefined
      : openingChat.evidence.get(view?.pendingRemoteMarker ?? '')
    let best = pending
    for (const evidence of openingChat.evidence.values()) {
      if (evidence.marker !== openingChat.unusable?.marker && evidence.pointer && isAhead(evidence.pointer, best?.pointer)) best = evidence
    }
    return best
  }

  /**
   * XEP-0490: another device (or this one, echoed back) published how far the
   * account has read. Advances the pointer forward-only when the marker can be
   * ordered against it, and otherwise stashes the marker until a loaded slice
   * or the cache can order it. Pending and ordering rules live in
   * `shared/readMarkerSync`.
   *
   * `messagesOverride` is the slice to order against when the entity keeps no
   * resident messages (a background entity whose archive page just merged).
   * `cacheAnswer` marks it as the cache's own answer for the marker and the
   * read pointer (see `resolveRemoteDisplayed`).
   */
  const applyRemoteDisplayed = (
    entityId: string,
    stanzaId: string,
    messagesOverride?: NotificationMessage[],
    cacheAnswer = false,
    write = ports.storage.update,
    positionOnly?: true,
  ): void => {
    // A marker proven not to name a row for this entity cannot be ordered here.
    // The node keeps serving it until a valid position replaces it; re-stashing
    // would re-arm the lock its discard released.
    if (isMarkerPurged(scopeKey(entityId), stanzaId)) return
    let advancedBackground = false
    let advancedActive = false
    let releasedStash = false
    let stashed = false
    let redelivered = false
    let supersededStash: string | undefined
    let restoredStash: string | undefined
    write(entityId, (view) => {
      const confirmedCacheMiss = cacheAnswer && messagesOverride?.length === 0
      const messages = confirmedCacheMiss ? view.messages : messagesOverride ?? view.messages
      const resolution = resolveRemoteDisplayed(
        {
          unreadCount: view.unreadCount,
          mentionsCount: view.mentionsCount,
          readPointer: view.readPointer,
          pendingRemoteDisplayedStanzaId: view.pendingRemoteMarker,
        },
        messages,
        view.divider,
        stanzaId,
        kind,
        kind === 'room' ? { isActive: view.isActive, roomJid: entityId, cacheAnswer } : {
          isActive: view.isActive && openingChat?.entityId !== entityId,
          cacheAnswer: cacheAnswer && !confirmedCacheMiss,
          requireVerifiedChatArchive: !cacheAnswer,
        },
      )
      const markPositionOnly = (pointer: ReadPointer): ReadPointer => positionOnly ? { ...pointer, positionOnly } : pointer
      if (openingChat?.entityId === entityId &&
        (resolution.kind === 'advanced' || resolution.kind === 'clear-pending')) {
        openingChat.evidence.set(stanzaId, { marker: stanzaId, rows: messages, cacheAnswer, positionOnly,
          pointer: resolution.kind === 'advanced' ? markPositionOnly(resolution.readPointer) : undefined })
        // Proven rows can wait separately; they cannot evict an unresolved notification.
        if (view.pendingRemoteMarker || view.displacedRemoteMarker) return undefined
        return { pendingRemoteMarker: stanzaId }
      }
      if (resolution.verifiedMarker && observedChatMarkers.get(entityId)?.stanzaId === stanzaId) {
        noteVerifiedChatMarker(entityId, resolution.verifiedMarker)
      }
      supersededStash = supersededPendingMarker(view.pendingRemoteMarker, stanzaId, resolution)
      if (resolution.kind === 'unchanged') {
        redelivered = view.pendingRemoteMarker === stanzaId
        return undefined
      }

      const clearsPending = view.pendingRemoteMarker === stanzaId
      releasedStash = clearsPending
      const patch: ReadStatePatch = {}
      if (clearsPending) {
        patch.pendingRemoteMarker = view.displacedRemoteMarker ?? null
        if (view.displacedRemoteMarker !== undefined) {
          restoredStash = supersededStash = view.displacedRemoteMarker
          patch.displacedRemoteMarker = null
        }
      }
      switch (resolution.kind) {
        case 'stash-pending': {
          stashed = true
          const prior = view.displacedRemoteMarker ?? (resolution.checkingLegacyAlias ? view.pendingRemoteMarker : undefined)
          if (prior !== undefined) patch.displacedRemoteMarker = prior === stanzaId ? null : prior
          patch.pendingRemoteMarker = stanzaId
          break
        }
        case 'clear-pending':
        case 'resolved-active':
          break
        case 'advanced':
        case 'advanced-active':
          // The pointer moves now; the count is re-derived from the archive
          // below, which defers while coverage cannot support it.
          patch.readPointer = markPositionOnly(resolution.readPointer)
          if (resolution.kind === 'advanced') advancedBackground = true
          else advancedActive = true
          break
      }

      // The divider follows a marker only when it reaches further than anything
      // this client published: publishing reaches every resource of the
      // account, so a marker at or behind our own position is our own scroll
      // coming back, and following it would let scrolling move the divider.
      if (resolution.kind === 'advanced-active' || resolution.kind === 'resolved-active') {
        const markerPointer = resolution.kind === 'resolved-active' ? resolution.markerPointer : resolution.readPointer
        const claimed = locallyPublishedDisplayed(getBareJid(connectionStore.getState().jid ?? ''), entityId)
        if (claimed === undefined || isAhead(markerPointer, claimed)) {
          const dividerAdvance = remoteDividerAdvances.apply(entityId, view.divider, markerPointer, messages, kind)
          if (dividerAdvance.kind === 'advanced') patch.divider = dividerAdvance.divider
        }
      }
      // A `resolved-active` that moved no divider and released no stash changed
      // nothing; writing anyway would re-render every consumer on each echo of
      // this client's own scrolling.
      return Object.keys(patch).length > 0 ? patch : undefined
    })

    if (stashed) bumpUnreadInputVersion(entityId)
    if (supersededStash !== undefined) noteSupersededStash(entityId, supersededStash)
    if (advancedBackground) {
      ports.recount(entityId)
    } else if (advancedActive || releasedStash || supersededStash !== undefined) {
      // The active entity needs the same re-derivation; a released or
      // superseded stash re-derives the count that deferred on it.
      ports.recount(entityId, { allowActive: true })
    }
    // A slice override is itself the result of a lookup; looking again from it would loop.
    if (restoredStash !== undefined) {
      // A landing commits the evidence it staged; do not move it with a second lookup.
      if (write === ports.storage.update) void retryRestoredMarker(entityId, restoredStash, cacheAnswer ? undefined : messagesOverride)
    } else if (stashed || (redelivered && !messagesOverride)) void lookUpStashInCache(entityId, stanzaId)
  }

  const clearSessionRegistries = (): void => {
    recountVersions.clear()
    unreadInputVersions.clear()
    pendingUnreadWrites.clear()
    recountsInFlight.clear()
    recountRetry.clear()
    remoteDividerAdvances.reset()
    stashLookups.clear()
    observedChatMarkers.clear()
    openingChat = undefined
  }

  const clearAccountRegistries = (accountScope: string): void => {
    clearTransientScope(accountScope)
    clearViewportEvidence(accountScope)
    clearPurgedMarkers(accountScope)
  }

  const readPointerForLocalReport = (entityId: string): ReadPointer | undefined =>
    hasLocalReadListeners(kind) ? ports.storage.read(entityId)?.readPointer : undefined

  const reportLocalRead = (entityId: string, before: ReadPointer | undefined): void => {
    if (!hasLocalReadListeners(kind)) return
    const pointer = ports.storage.read(entityId)?.readPointer
    const account = getBareJid(connectionStore.getState().jid ?? '')
    if (account && pointer && pointer !== before) emitLocalRead({ account, kind, conversationId: entityId, pointer })
  }

  const tracker = {
    kind,
    scopeKey,
    mdsGate,



    recountReady(entityId: string): boolean {
      return !pendingUnreadWrites.has(entityId) && ports.archiveReadyForCounting(entityId)
    },

    /**
     * The viewport reports that the user has seen `row`. Advances the read
     * pointer forward to it, and clears the counts when the row is the newest
     * one and both the resident slice and the measured viewport sit at the live
     * edge of the entity being viewed.
     *
     * Ignored while the window is hidden: the viewport reports what is painted,
     * and the list follows arriving messages whether or not anyone is looking.
     * Painted is not seen (#1076).
     */
    advance(entityId: string, row: MessageRowRef): void {
      if (!connectionStore.getState().windowVisible) return

      const before = readPointerForLocalReport(entityId)
      let pointerAdvanced = false
      let readThrough = false
      ports.storage.update(entityId, (view) => {
        const seen = onMessageSeen(notificationInput(view), row, view.messages, kind, { atLiveEdge: view.atLiveEdge })
        // Seeing the newest row with the resident slice and the viewport both at
        // the live edge is direct read evidence, even while the archive recount
        // defers. A mounted row alone is not. A complete zero also proves that
        // no unread mention remains.
        readThrough = view.atLiveEdge
          && view.isActive
          && currentViewportEvidence(scopeKey(entityId)) === 'at-edge'
          && view.messages.length > 0
          && findMessageRowIndex(view.messages, row) === view.messages.length - 1
        const unreadCount = readThrough ? 0 : view.unreadCount
        const mentionsCount = readThrough ? 0 : view.mentionsCount
        pointerAdvanced = seen.readPointer !== view.readPointer
        if (!pointerAdvanced && unreadCount === view.unreadCount && mentionsCount === view.mentionsCount) {
          return undefined
        }

        // A count-only clear must also invalidate a recount already in flight;
        // the recount's pointer-reference guard cannot detect this transition.
        if (readThrough) bumpRecountVersion(entityId)
        if (pointerAdvanced && seen.readPointer) pruneTransient(scopeKey(entityId), seen.readPointer.order)

        return { ...(seen.readPointer && { readPointer: seen.readPointer }), unreadCount, mentionsCount }
      })

      if (pointerAdvanced) reportLocalRead(entityId, before)
      else if (hasLocalReadListeners(kind)) {
        const view = ports.storage.read(entityId)
        const index = view ? findMessageRowIndex(view.messages, row) : -1
        const account = getBareJid(connectionStore.getState().jid ?? '')
        if (account && view?.isActive && index >= 0) {
          emitLocalRead({ account, kind, conversationId: entityId, pointer: makeReadPointer(view.messages[index], kind), messageOnly: true })
        }
      }
      // A witnessed live tail already committed its zero and needs no archive round trip.
      if (pointerAdvanced && !readThrough) ports.recount(entityId, { allowActive: true })
    },

    /**
     * The user marked the entity read (opening it, focusing it, or the store's
     * read-on-view paths). Clears the counts, and moves the pointer to the
     * newest row only when the resident slice and the viewport both sit at the
     * live edge. The divider stays: it marks where this visit's unread began.
     */
    markAsRead(entityId: string): void {
      const diagnosticBefore = ports.storage.read(entityId)
      const before = readPointerForLocalReport(entityId)
      // Published after the update, never from inside the store transaction.
      let clearedFrom: number | undefined
      ports.storage.update(entityId, (view) => {
        const input = notificationInput(view)
        const windowAtLiveEdge = view.atLiveEdge
        const viewportAtLiveEdge = currentViewportEvidence(scopeKey(entityId)) === 'at-edge'
        let updated = onMarkAsRead(input, view.messages, kind, { windowAtLiveEdge, viewportAtLiveEdge })

        // Recounts need an exact boundary for a proven, already-read newest row.
        const lastIndex = view.messages.length - 1
        const newest = view.messages[lastIndex]
        if (windowAtLiveEdge && viewportAtLiveEdge && newest && updated.readPointer
          && hasFloorResolutionEvidence(updated.readPointer, view.messages, lastIndex, kind)) {
          updated = {
            ...updated,
            readPointer: { order: makeReadPointer(newest, kind).order, identity: updated.readPointer.identity },
          }
        }
        if (updated === input) return undefined

        clearedFrom = countOnlyClear(input, updated)
        if (updated.readPointer && updated.readPointer !== input.readPointer) {
          pruneTransient(scopeKey(entityId), updated.readPointer.order)
        }
        return {
          ...(updated.readPointer && { readPointer: updated.readPointer }),
          unreadCount: updated.unreadCount,
          mentionsCount: updated.mentionsCount,
        }
      })
      const diagnosticAfter = ports.storage.read(entityId)
      publishDiagnostic('badge-decision', () => ({ kind: 'badge-decision', phase: 'read-decision', status: 'observed',
        entityKind: kind, entityId, accountScope: currentStorageScope() ?? '',
        active: diagnosticBefore?.isActive, visible: connectionStore.getState().windowVisible,
        viewportAtEdge: currentViewportEvidence(scopeKey(entityId)) === 'at-edge',
        unreadBefore: diagnosticBefore?.unreadCount, unreadAfter: diagnosticAfter?.unreadCount,
        pointerChanged: diagnosticBefore?.readPointer !== diagnosticAfter?.readPointer,
      }), undefined)
      reportLocalRead(entityId, before)
      if (clearedFrom !== undefined) reportUnreadCleared(kind, entityId, clearedFrom)
    },

    /**
     * Mark-all-read (Esc, or the bulk action): reads up to the newest message
     * the entity holds, resident or not, zeroes the counts and removes the
     * divider. A pointer that already names the newest message only has its
     * order resolved; otherwise it advances, never back.
     */
    markReadToNewest(entityId: string): void {
      const before = readPointerForLocalReport(entityId)
      remoteDividerAdvances.clear(entityId)
      ports.storage.update(entityId, (view) => {
        const lastIndex = view.messages.length - 1
        const newest = view.messages[lastIndex] ?? view.lastMessage
        if (!newest) return undefined

        const current = view.readPointer
        const candidate = makeReadPointer(newest, kind)
        const resolvesCurrent = current && (
          current.identity.state === 'addressable'
            ? hasFloorResolutionEvidence(current, [newest], 0, kind)
            : hasFloorResolutionEvidence(current, view.messages, lastIndex, kind)
        )
        const readPointer = current && resolvesCurrent
          ? { order: candidate.order, identity: current.identity }
          : advance(current, candidate)
        if (readPointer === current && view.unreadCount === 0 && view.mentionsCount === 0 && !view.divider) {
          return undefined
        }

        pruneTransient(scopeKey(entityId), readPointer.order)
        return { readPointer, unreadCount: 0, mentionsCount: 0, divider: null }
      })
      reportLocalRead(entityId, before)
    },

    beginChatOpening(entityId: string): void {
      openingChat = { entityId, evidence: new Map() }
    },
    cancelChatOpening(): void {
      openingChat = undefined
    },
    chatOpeningEvidence: heldOpeningEvidence,
    async stageDisplacedChatMarker(entityId: string, marker: string, stillOpening: () => boolean): Promise<void> {
      const opening = openingChat
      if (opening?.entityId !== entityId) return
      const current = ports.captureCacheRead(entityId)
      const rows = await ports.loadStashedMarkerRows(entityId, marker)
      if (current() && stillOpening() && opening === openingChat && rows?.length && ports.storage.read(entityId)?.displacedRemoteMarker === marker) {
        applyRemoteDisplayed(entityId, marker, rows, true)
      }
    },

    applyRemoteDisplayed,

    receiveChatDisplayed(entityId: string, stanzaId: string): void {
      observeChatMarker(entityId, stanzaId)
      applyRemoteDisplayed(entityId, stanzaId)
    },
    noteVerifiedChatMarker,

    /** A verified node position can still order a publish after its row leaves the window. */
    verifiedChatMarker(entityId: string, stanzaId: string, archiveBy: string): ReadPointer | undefined {
      const marker = observedChatMarkers.get(entityId)?.verified
      const identity = marker?.identity
      return identity?.state === 'addressable' && identity.archiveId === stanzaId && identity.archiveBy === archiveBy
        ? marker : undefined
    },

    /**
     * Order the entity's stashed XEP-0490 marker against the message cache, if one is stashed.
     * Resolves once the lookup has been applied, to whether the cache holds the marker, so a
     * caller deciding whether to search the archive can read the stash afterwards.
     */
    async resolvePendingFromCache(entityId: string, options?: { afterWrite?: boolean }): Promise<boolean> {
      const stanzaId = ports.storage.read(entityId)?.pendingRemoteMarker
      if (stanzaId === undefined) return false
      if (options?.afterWrite) {
        const stillCurrent = ports.captureCacheRead(entityId)
        // A pre-write miss must finish before starting a read of the committed cache.
        await stashLookups.get(JSON.stringify([entityId, stanzaId]))
        if (!stillCurrent() || ports.storage.read(entityId)?.pendingRemoteMarker !== stanzaId) return false
      }
      return await lookUpStashInCache(entityId, stanzaId)
    },

    /**
     * The reader opened this entity. Places the new-message divider at the first message the
     * canonical count would count, and hands the viewport a fresh evidence generation so reports
     * from the previous visit cannot be taken for this one.
     *
     * Returns false when the store does not hold the entity, which leaves marking it active to
     * the caller.
     */
    activate(entityId: string, dividerThrough?: number): boolean {
      const staged = heldOpeningEvidence(entityId)
      const checked = openingChat?.entityId === entityId ? openingChat.unusable : undefined
      const discarded = checked?.marker === ports.storage.read(entityId)?.pendingRemoteMarker &&
        (checked?.sessionCurrent?.() ?? true) ? checked : undefined
      if (openingChat?.entityId === entityId) openingChat = undefined
      remoteDividerAdvances.clear(entityId)
      // Synchronously, before the write below makes this activation visible to renders: the view
      // only ever reports against the generation this produces.
      beginViewportGeneration(scopeKey(entityId))
      let unreadCount = 0
      let found = false
      const activateView = (view: ReadStateView, remote?: ReadStatePatch): ReadStatePatch => {
        found = true
        // A room resolves the order of a pointer whose row is now loaded, so the divider is
        // placed against the position the pointer actually names.
        const readPointer = kind === 'room' && view.readPointer
          ? resolveRoomReadPointerOrder(view.readPointer, view.messages, findRow(view.messages, pointerRowRef(view.readPointer)))
          : remote?.readPointer ?? view.readPointer
        // `onActivate` re-derives the divider from the read boundary; the parked one is passed
        // for completeness, not as an input it reads.
        const activated = onActivate(
          {
            unreadCount: view.unreadCount,
            mentionsCount: view.mentionsCount,
            readPointer,
            historyFloor: view.historyFloor,
            firstNewMessageRow: view.divider,
          },
          dividerThrough === undefined ? view.messages : view.messages.filter(row => +row.timestamp <= dividerThrough),
          kind,
        )
        unreadCount = activated.unreadCount
        return {
          ...(discarded && { pendingRemoteMarker: view.displacedRemoteMarker ?? null, displacedRemoteMarker: null }),
          ...remote,
          ...(activated.readPointer && { readPointer: activated.readPointer }),
          unreadCount: activated.unreadCount,
          mentionsCount: activated.mentionsCount,
          divider: activated.firstNewMessageRow ?? null,
          becomesActive: true,
        }
      }
      if (staged && !isMarkerPurged(scopeKey(entityId), staged.marker)) {
        applyRemoteDisplayed(entityId, staged.marker, staged.rows, staged.cacheAnswer,
          (id, reconcile) => ports.storage.update(id, view => {
            // A legacy alias may have temporarily parked the farther marker.
            const markerView = view.displacedRemoteMarker === staged.marker
              ? { ...view, pendingRemoteMarker: staged.marker, displacedRemoteMarker: discarded ? undefined : view.pendingRemoteMarker }
              : view.pendingRemoteMarker === staged.marker ? view
              : { ...view, pendingRemoteMarker: undefined, displacedRemoteMarker: undefined }
            const remote = reconcile({ ...markerView, isActive: false })
            // Evidence outside the stash can advance the pointer but cannot replace the stash.
            return activateView(view, markerView.pendingRemoteMarker === staged.marker ? remote
              : remote?.readPointer ? { readPointer: remote.readPointer } : undefined)
          }), staged.positionOnly)
      } else ports.storage.update(entityId, activateView)
      // The live-edge convergence advances the pointer, and nothing else re-derives the count for
      // an entity already at the newest message: opening one would strand a stale badge for as
      // long as it stays open. A derivation against the current pointer, never an unconditional
      // zero — real unread keeps a real count, and the divider is repositioned, not retired.
      if (found && discarded) {
        notePurgedMarker(scopeKey(entityId), discarded.marker, discarded.sessionCurrent)
        const restored = ports.storage.read(entityId)?.pendingRemoteMarker
        if (restored) noteSupersededStash(entityId, restored)
      }
      const observed = observedChatMarkers.get(entityId)
      const retained = ports.storage.read(entityId)?.pendingRemoteMarker
      const verifiedReplacement = !!staged && !!observed?.verified && observed.stanzaId === staged.marker &&
        !!retained && retained !== observed.stanzaId
      if (found && verifiedReplacement) noteSupersededStash(entityId, retained)
      if (found && (unreadCount > 0 || discarded || verifiedReplacement)) ports.recount(entityId, { allowActive: true })
      return found
    },

    /**
     * The reader left this entity. Drops the divider that belonged to that visit and re-derives
     * the count the visit advanced the pointer through. Call it once the store no longer names
     * this entity as the one being viewed, so the recount is not skipped as active.
     */
    deactivate(entityId: string): void {
      remoteDividerAdvances.clear(entityId)
      let reconcile = false
      ports.storage.update(entityId, (view) => {
        // A truly fresh entity — never read, nothing unread — has nothing a recount could
        // correct, and asking for one would cost a cache read on every close.
        reconcile = worthReconcilingOnDeactivate({ readPointer: view.readPointer, unreadCount: view.unreadCount })
        return view.divider === undefined ? undefined : { divider: null }
      })
      if (reconcile) ports.recount(entityId)
    },

    /**
     * XEP-0490: the position to publish for this entity, or `undefined` while it cannot be named
     * on the wire. The pointer's own archive id is published as it stands; otherwise the row it
     * names is looked up among the resident rows, the preview, and the cache.
     */
    async resolvePublishPosition(entityId: string): Promise<PublishPosition | undefined> {
      const view = ports.storage.read(entityId)
      const pointer = view?.readPointer
      if (!view || !pointer) return undefined
      // An addressable pointer already carries the archive id to publish. A room needs one more
      // thing: that the id was that room's own assignment for this account, recorded when the
      // pointer was minted. Requiring a row on top would stop publishing a certain position
      // whenever the row is evicted or the cache is unavailable.
      if (kind === 'chat') {
        // Older pointers can name stand-alone edits or encrypted placeholders.
        // Consult the journal only when the original row is no longer present.
        const saved = publishableChatPointer(pointer)
        if (saved) {
          const unsafe = (row: PointerSource) => row.id === pointer.identity.messageId &&
            (hasUnresolvedContent(row) || isCorrectionStamp(row, saved.stanzaId))
          if (!view.messages.some(unsafe) && !(view.lastMessage && unsafe(view.lastMessage))) {
            const matches = (row: PointerSource) => row.id === pointer.identity.messageId &&
              (row.ownArchiveId ?? row.stanzaId) === saved.stanzaId
            if (view.messages.some(matches) || (view.lastMessage && matches(view.lastMessage))) return saved
            const [action, rows] = await Promise.all([
              ports.hasArchivedAction?.(entityId, saved.stanzaId),
              ports.loadStashedMarkerRows(entityId, saved.stanzaId),
            ])
            if (!action && !rows?.some(unsafe)) return saved
          }
        }
        return resolveChatPublishPosition(entityId, pointer, view)
      }
      if (pointer.identity.state === 'addressable' && pointer.identity.unconfirmed === false &&
        pointer.identity.archiveScope?.roomJid === entityId &&
        pointer.identity.archiveScope.accountJid === ownBareJid() && getStorageScopeJid() === ownBareJid()) {
        const id = pointer.identity.archiveId
        const unsafe = (row: PointerSource) => row.stanzaId === id && (hasUnresolvedContent(row) || isCorrectionStamp(row, id))
        if (view.messages.some(unsafe) || (view.lastMessage && unsafe(view.lastMessage))) return undefined
        if (!view.messages.some(row => row.stanzaId === id) && view.lastMessage?.stanzaId !== id &&
            (await ports.loadStashedMarkerRows(entityId, id))?.some(unsafe)) return undefined
        return { stanzaId: id, readPointer: pointer }
      }
      return resolveRoomPublishPosition(entityId, pointer, view)
    },

    /**
     * XEP-0490: drops a stashed marker proven unusable for this entity. A
     * direct chat can reject a row verified in a different chat even though
     * the row still exists in the account archive. Moves no read pointer.
     */
    discardPurgedRemoteDisplayed(entityId: string, stanzaId: string, sessionCurrent?: () => boolean): void {
      if (openingChat?.entityId === entityId && ports.storage.read(entityId)?.pendingRemoteMarker === stanzaId) {
        openingChat.unusable = { marker: stanzaId, sessionCurrent }
        return
      }
      let discarded = false
      let displaced: string | undefined
      ports.storage.update(entityId, (view) => {
        if (view.pendingRemoteMarker !== stanzaId) return undefined
        discarded = true
        displaced = view.displacedRemoteMarker
        return { pendingRemoteMarker: displaced ?? null, ...(displaced !== undefined && { displacedRemoteMarker: null }) }
      })
      if (!discarded) return
      notePurgedMarker(scopeKey(entityId), stanzaId, sessionCurrent)
      if (displaced !== undefined) noteSupersededStash(entityId, displaced)
      // The count was deferring on the stash.
      ports.recount(entityId, { allowActive: true })
      if (displaced !== undefined) void retryRestoredMarker(entityId, displaced)
    },

    /**
     * Re-derives the unread count from the durable archive, the only count that survives a
     * reload. Every uncertain branch defers instead of committing a number: a count derived
     * from a slice that may be one page of a longer walk would undercount, and the badge it
     * would overwrite was accumulated live.
     *
     * Never writes the read pointer. Snapping a pointerless entity to the newest row, or
     * advancing onto an outgoing message, are inferences about what the user has read, and the
     * pointer is forward-only, so a wrong one is unrecoverable.
     */
    async recompute(entityId: string, options?: { allowActive?: boolean }): Promise<void> {
      const allowActive = options?.allowActive ?? false
      // Every exit below goes through `defer` or `counted`; the `finally` publishes.
      const ledger = recountLedger(kind, entityId, () =>
        recountRetry.schedule(
          entityId,
          allowActive,
          (retryOptions) => this.recompute(entityId, retryOptions),
          () => this.recountReady(entityId),
        ))
      const { defer, counted } = ledger
      try {
        const view = ports.storage.read(entityId)
        if (!view) return defer('no-meta')
        // The active entity's count is reconciled by its own synchronous path (the live-edge
        // convergence) unless the caller opted into the guarded archive derivation.
        if (!allowActive && view.isActive) return defer('active-skipped')

        // ONE snapshot, read once, and every defer below decided against it — the same view the
        // derivation computes from. A second read would make "which snapshot did we check?"
        // answerable two ways, and each copy unfalsifiable (#1174). Every guard here sits ABOVE
        // the first await, so nothing moves underneath them; what moves after is caught by
        // `contextDeferral()` and by the pointer re-check at the commit. The pointerless guard
        // sits at the commit because it compares the derivation with the count it replaces.
        if (view.pendingRemoteMarker !== undefined &&
          !isMarkerSuperseded(scopeKey(entityId), view.pendingRemoteMarker)) {
          return defer('pending-remote-displayed')
        }

        const recountToken = recountsInFlight.begin(entityId)
        try {
          // Latest-wins, bumped once this call is committed to running — after the defers above,
          // so a call that stands down cannot cancel a recount already in flight — and re-checked
          // before every commit, so a slow recount that resolves after a newer one is discarded.
          const version = bumpRecountVersion(entityId)
          const stillCurrent = ports.captureCacheRead(entityId)
          const record = ports.coverageRecord(entityId)
          const inputVersionAtStart = unreadInputVersions.get(entityId) ?? 0
          const contextDeferral = (): RecountDeferralReason | undefined => {
            if (!stillCurrent()) return 'context-changed'
            if (recountVersions.get(entityId) !== version) return 'recount-superseded'
            if (ports.coverageRecord(entityId) !== record) return 'input-version-changed'
            if ((unreadInputVersions.get(entityId) ?? 0) !== inputVersionAtStart) return 'input-version-changed'
            return undefined
          }

          const pointerAtCompute = view.readPointer
          const floor = computeFloor(view.readPointer, view.historyFloor)
          if (!floor) return defer('no-floor')
          if (!ports.historyCaughtUp(entityId)) return defer('history-not-caught-up')

          const bottom = await ports.resolveCoverageBottom(entityId, record)
          const coverageDeferral = contextDeferral()
          if (coverageDeferral) return defer(coverageDeferral)
          if (bottom === 'missing') return defer('coverage-missing')
          if (bottom === 'unresolvable') {
            if (record) ports.invalidateCoverage(entityId, record)
            return defer('coverage-unresolvable')
          }

          // The boundary: the pointer's own order when there is one, so the comparison is not
          // blind to a coverage bottom sharing its exact millisecond; a historyFloor-derived
          // boundary knows only a millisecond and says so.
          const floorPos: PointerOrder = view.readPointer?.order ?? { role: 'floor', timestamp: floor.getTime() }
          // This recompute is one of the "pointer advance / content settled" triggers, and not
          // every trigger path prunes the overlay itself.
          pruneTransient(scopeKey(entityId), floorPos)
          // A BOUNDARY test: a floor boundary reads as at-or-after its millisecond, so an
          // equal-millisecond bottom counts as not reaching it (#1173).
          if (isAfterBoundary(bottom, floorPos)) return defer('coverage-short-of-floor')

          const counts = await ports.countUnreadFromArchive(entityId, { floor, pointer: view.readPointer?.order })
          const countDeferral = contextDeferral()
          if (countDeferral) return defer(countDeferral)
          if (counts === null) return defer('cache-unavailable')

          const transient = transientCounts(scopeKey(entityId), floorPos,
            ports.shouldCountMessage && (message => ports.shouldCountMessage?.(entityId, message) !== false))
          const unreadCount = Math.min(999, counts.unread + transient.unread)

          let settled = false
          ports.storage.update(entityId, (committed) => {
            const commitDeferral = contextDeferral()
            if (commitDeferral) { defer(commitDeferral); return undefined }
            if (!allowActive && committed.isActive) { defer('active-skipped'); return undefined }
            // The count belongs to the pointer captured before the archive awaits. Compare the
            // whole reference: a floor resolving to exact changes the count even when the
            // message identity stays the same.
            if (committed.readPointer !== pointerAtCompute) { defer('pointer-changed'); return undefined }
            // Judged against the count this write would replace, so it needs the derivation:
            // a pointerless entity's badge may rise from the archive but never fall.
            if (pointerlessDefers(committed.readPointer, committed.unreadCount, unreadCount)) {
              defer('pointerless-defer'); return undefined
            }

            // Past the last guard: this count is the badge's value from here, whether or not the
            // write below changes anything.
            counted(unreadCount, committed.unreadCount)
            settled = unreadCount === 0
            // A complete zero proves no unread mention remains; otherwise mentions are left alone.
            const mentionsCount = unreadCount === 0 ? 0 : committed.mentionsCount
            const divider = retiredDivider(committed)
            const dividerChanged = divider !== undefined
            if (committed.unreadCount === unreadCount && committed.mentionsCount === mentionsCount && !dividerChanged) {
              return undefined
            }
            return { unreadCount, mentionsCount, ...(dividerChanged ? { divider } : {}) }
          })
          if (settled) emitSettledRead({ kind, conversationId: entityId })
        } finally {
          recountsInFlight.finish(entityId, recountToken)
        }
      } finally {
        ledger.publish()
      }
    },

    /**
     * A message arrived. Records it in the transient overlay when the reader has not seen it —
     * an unread message that is not yet in the archive is invisible to a recount, and for a
     * message that is never stored locally it is the only record there will ever be.
     *
     * Runs before the store's write, so the overlay entry is made exactly once per arrival.
     * Pair it with {@link arrivalCounts} inside that write, and {@link endArrival} after it.
     */
    beginArrival(
      entityId: string,
      message: Message | RoomMessage,
      evidence: { isActive: boolean; windowVisible: boolean },
      options: { increment?: boolean; diagnosticKey?: string; treatDelayedAsNew?: boolean } = {},
    ): ArrivalNote {
      bumpUnreadInputVersion(entityId)
      const view = ports.storage.read(entityId)
      const diagnosticNote = { diagnosticMessageKey: options.diagnosticKey ?? badgeMessageKey(message), diagnosticUnreadBefore: view?.unreadCount }
      publishDiagnostic('badge-decision', () => {
        diagnosticNote.diagnosticMessageKey ??= createBadgeMessageKey(message)
        return {
          kind: 'badge-decision', phase: 'arrival', status: 'pending', entityKind: kind,
          entityId, messageKey: diagnosticNote.diagnosticMessageKey, accountScope: currentStorageScope() ?? '',
          active: evidence.isActive, visible: evidence.windowVisible,
          viewportAtEdge: currentViewportEvidence(scopeKey(entityId)) === 'at-edge',
          outgoing: message.isOutgoing, delayed: !!message.isDelayed,
          retryPayloadRetained: !!message.encryptedPayload, unreadBefore: view?.unreadCount,
        }
      }, undefined)
      // The same evidence `onMessageReceived` reads below, so "unseen" here means what "seen"
      // means there: an entity that is open and focused but scrolled up has NOT seen it.
      const unseen = isUnseenIncomingMessage(
        message,
        {
          isActive: evidence.isActive,
          windowVisible: evidence.windowVisible && !connectionStore.getState().requireViewportReadEvidence,
          viewportAtLiveEdge: currentViewportEvidence(scopeKey(entityId)) === 'at-edge',
        },
        { treatDelayedAsNew: delayedCountsAsNew(options.treatDelayedAsNew) },
      )
      const noted = (options.increment ?? true) && unseen && isRenderableStoredMessage(message)
        && (!ports.shouldCountMessage || ports.shouldCountMessage(entityId, message))
      if (!noted || !view) return { entityId, ...diagnosticNote, pointerBefore: view?.readPointer, unreadDelta: 0, requiresRecount: false, noted: false }

      const key = scopeKey(entityId)
      // No boundary: the arrival is already established as unread, so only the delta matters.
      // A real floor would be riskier — a fresh entity's watermark is stamped at creation, and a
      // message arriving in that same millisecond would tie rather than sort after it.
      const before = transientCounts(key, undefined).unread
      const result = noteTransient(key, { position: exactPosition(message, kind) }, message)
      const unreadDelta = result.added
        ? Math.max(0, transientCounts(key, undefined).unread - before)
        : 0
      return { entityId, ...diagnosticNote, pointerBefore: view.readPointer, unreadDelta, requiresRecount: result.requiresRecount, noted: true, settlementKey: result.settlementKey }
    },

    /**
     * The read fields the arrival's own store write commits, read from the entity as that write
     * sees it. The count is the pure transition's plus the overlay's contribution: an arrival
     * noted in the overlay does not also increment here, so neither path counts it twice.
     */
    arrivalCounts(
      note: ArrivalNote,
      message: NotificationMessage,
      evidence: { isActive: boolean; windowVisible: boolean },
      options?: { increment?: boolean; incrementMentions?: boolean; treatDelayedAsNew?: boolean },
    ): { unreadCount: number; mentionsCount: number; readPointer: ReadPointer | undefined; divider: MessageRowRef | null } | undefined {
      const view = ports.storage.read(note.entityId)
      if (!view) return undefined
      const countable = !ports.shouldCountMessage || ports.shouldCountMessage(note.entityId, message)
      const updated = onMessageReceived(
        notificationInput(view),
        message,
        {
          isActive: evidence.isActive,
          windowVisible: evidence.windowVisible && !connectionStore.getState().requireViewportReadEvidence,
          // The on-arrival pointer advance requires demonstrable live-edge evidence for the
          // current activation: unknown or stale evidence resolves to false, conservatively.
          viewportAtLiveEdge: currentViewportEvidence(scopeKey(note.entityId)) === 'at-edge',
        },
        kind,
        {
          treatDelayedAsNew: delayedCountsAsNew(options?.treatDelayedAsNew),
          incrementUnread: countable && (options?.increment ?? true) && !note.noted,
          incrementMentions: countable && options?.incrementMentions,
        },
      )
      // A recreated divider must start at the unread boundary, just as on activation.
      // Scrolling can dismiss the old divider while an unfocused window cannot advance
      // the read pointer. Anchoring on this arrival would then omit earlier unread rows.
      // Keep an existing visit divider parked, even if the read pointer has moved on.
      // A renderable arrival still needs its own divider if no boundary is known or
      // sender clock skew puts every resident row at or before the read pointer.
      const divider = !view.divider && updated.firstNewMessageRow
        ? onActivate(
            { ...updated, historyFloor: view.historyFloor },
            [...view.messages, message].sort((a, b) => compareExact(exactPosition(a, kind), exactPosition(b, kind))),
            kind,
          ).firstNewMessageRow ?? (isRenderableStoredMessage(message) ? updated.firstNewMessageRow : undefined)
        : updated.firstNewMessageRow
      return {
        unreadCount: Math.min(999, updated.unreadCount + note.unreadDelta),
        mentionsCount: updated.mentionsCount,
        readPointer: updated.readPointer,
        divider: divider ?? null,
      }
    },

    /**
     * Closes the arrival: an overlay entry for a message the store refused is dropped at once,
     * and one for a message being written to the archive is dropped when that write commits —
     * until then the overlay is the only place it is counted.
     */
    endArrival(note: ArrivalNote, outcome: { accepted: boolean; durableWrite?: Promise<boolean> }): void {
      const key = scopeKey(note.entityId)
      const view = ports.storage.read(note.entityId)
      const identity = { entityKind: kind, entityId: note.entityId,
        messageKey: note.diagnosticMessageKey, accountScope: currentStorageScope() ?? '' }
      publishDiagnostic('badge-decision', () => ({
        kind: 'badge-decision', ...identity, phase: 'arrival',
        status: outcome.accepted ? 'accepted' : 'refused',
        unreadBefore: note.diagnosticUnreadBefore, unreadAfter: view?.unreadCount,
        pointerChanged: view?.readPointer !== note.pointerBefore,
      }), undefined)
      if (outcome.accepted) {
        if (outcome.durableWrite) {
          void outcome.durableWrite.then((saved) => {
            publishDiagnostic('badge-decision', () => ({ kind: 'badge-decision', ...identity,
              phase: 'storage', status: saved ? 'succeeded' : 'failed' }), undefined)
          }, () => {
            publishDiagnostic('badge-decision', () => ({ kind: 'badge-decision', ...identity,
              phase: 'storage', status: 'failed' }), undefined)
          })
        } else {
          publishDiagnostic('badge-decision', () => ({ kind: 'badge-decision', ...identity,
            phase: 'storage', status: 'unavailable' }), undefined)
        }
      }
      if (!outcome.accepted) {
        if (note.unreadDelta > 0 && note.settlementKey) removeTransient(key, note.settlementKey)
      } else if (outcome.durableWrite) {
        const scopeAtSave = currentStorageScope()
        const writeToken = pendingUnreadWrites.begin(note.entityId)
        void outcome.durableWrite.then((committed) => {
          const owned = pendingUnreadWrites.finish(note.entityId, writeToken)
          if (!owned || currentStorageScope() !== scopeAtSave) return
          if (committed && note.settlementKey && removeTransient(key, note.settlementKey).removed) {
            bumpUnreadInputVersion(note.entityId)
          }
          recountRetry.resume(note.entityId)
        })
      }
      if (outcome.accepted) reportLocalRead(note.entityId, note.pointerBefore)
      // Only the archive-derived recount can fold an overlay change back into the stored count.
      if (note.requiresRecount) ports.recount(note.entityId)
    },

    /**
     * The reader dismissed the new-message divider. Also drops a remote divider advance still
     * waiting for messages to load: the reader has answered the question it was asked about.
     */
    clearDivider(entityId: string): void {
      remoteDividerAdvances.clear(entityId)
      ports.storage.update(entityId, (view) => (view.divider === undefined ? undefined : { divider: null }))
    },

    /**
     * A message is gone — retracted, corrected into nothing, or dropped — so it stops being
     * counted. Returns whether it was counted in the transient overlay at all.
     */
    dropUnreadMessage(entityId: string, source: Message | RoomMessage): boolean {
      const removed = removeTransient(scopeKey(entityId), source).removed
      if (removed) bumpUnreadInputVersion(entityId)
      return removed
    },

    /**
     * Something the unread count is derived from has changed — an archive page merged, a message
     * removed. A recount computed from older inputs defers instead of committing.
     */
    noteUnreadInputsChanged(entityId: string): void {
      bumpUnreadInputVersion(entityId)
    },

    /** Lets recounts that stood down while history was loading, or a write was in flight, run. */
    resumeDeferredRecounts(entityId: string): void {
      recountRetry.resume(entityId)
    },

    /** Asks for a recount as soon as the entity is ready to be counted from the archive. */
    scheduleRecount(entityId: string): void {
      recountRetry.schedule(
        entityId,
        true,
        (options) => this.recompute(entityId, options),
        () => this.recountReady(entityId),
        'initial',
      )
    },

    /**
     * Captures the unread inputs as they are now. The returned check answers whether they still
     * are — an archive walk that took a while must not commit against inputs that have moved.
     */
    captureUnreadInputs(entityId: string): () => boolean {
      const version = unreadInputVersions.get(entityId)
      return () => unreadInputVersions.get(entityId) === version
    },

    /**
     * Retries a remote divider advance that no loaded slice could place. Called when the entity's
     * messages change, which is the only thing that can make it placeable.
     */
    retryRemoteDivider(entityId: string): void {
      if (!remoteDividerAdvances.has(entityId)) return
      const view = ports.storage.read(entityId)
      const parked = view?.divider
      if (!view || parked === undefined) {
        // No line to advance: the reader cleared it, and the marker has nothing left to say.
        remoteDividerAdvances.clear(entityId)
        return
      }
      const result = remoteDividerAdvances.retry(
        entityId,
        parked,
        view.messages,
        kind,
        locallyPublishedDisplayed(getBareJid(connectionStore.getState().jid ?? ''), entityId),
      )
      if (result.kind === 'advanced') ports.storage.update(entityId, () => ({ divider: result.divider }))
    },

    /**
     * Repositions an existing divider onto the first message still unread from the read position.
     * Only forward, and only onto a real unread message: when there is none, the line stays where
     * it is, so the jump-to-last-read pill can still offer the way back after a jump to the
     * present. Clearing belongs to the read-through and mark-read paths.
     */
    resyncDivider(entityId: string): void {
      ports.storage.update(entityId, (view) => {
        // Never resurrect a line the reader has cleared.
        if (view.divider === undefined) return undefined
        const divider = onActivate(
          {
            unreadCount: 0,
            mentionsCount: 0,
            readPointer: view.readPointer,
            // A pointerless entity reaches this too — an arrival can park the line while the
            // window is hidden — and the creation watermark is then its only boundary.
            historyFloor: view.historyFloor,
            firstNewMessageRow: undefined,
          },
          view.messages,
          kind,
        ).firstNewMessageRow
        if (!divider || sameMessageRow(divider, view.divider)) return undefined
        return { divider }
      })
    },

    /**
     * Folds a read position recovered by the #1081 migration into the pointer. Forward-only, like
     * every other advance: a migrated position that is behind the live one changes nothing.
     */
    applyMigratedPointer(entityId: string, migrated: ReadPointer): void {
      ports.storage.update(entityId, (view) => {
        const next = advance(view.readPointer, migrated)
        return next === view.readPointer ? undefined : { readPointer: next }
      })
    },

    /** Drops one entity's read-state bookkeeping when the entity is invalidated. */
    forgetEntity(entityId: string): void {
      pendingUnreadWrites.cancel(entityId)
      recountsInFlight.cancel(entityId)
      recountRetry.cancel(entityId)
      recountVersions.delete(entityId)
      unreadInputVersions.delete(entityId)
      observedChatMarkers.delete(entityId)
      clearTransientEntity(scopeKey(entityId))
    },

    /**
     * Account switch. Must run after the global storage scope has flipped to
     * the incoming account: it tears down the outgoing account's registries by
     * the scope recorded at the previous switch, then records the new one.
     */
    resetForAccountSwitch(): void {
      clearSessionRegistries()
      if (lastScope !== null) clearAccountRegistries(lastScope)
      lastScope = getStorageScopeJid()
    },

    /**
     * Logout. Nothing flips the global scope before logout, so the current
     * scope is still the account being logged out. A new session may fold the
     * XEP-0490 synced read marker again on first open.
     */
    resetForLogout(): void {
      clearSessionRegistries()
      clearAccountRegistries(getStorageScopeJid() ?? '')
      lastScope = null
      mdsGate.reset()
    },
  }

  // Opening an entity can report "seen newest row" before "at the live edge", and the
  // first report then clears nothing. Replay the already-seen row once the edge is known.
  onViewportAtEdge((key) => {
    if (key.kind !== kind || key.accountScope !== (getStorageScopeJid() ?? '')) return
    const view = ports.storage.read(key.entityId)
    const seen = rowRefOfPointer(view?.readPointer)
    if (!view?.isActive || !view.atLiveEdge || view.unreadCount === 0 || !seen) return
    if (findMessageRowIndex(view.messages, seen) === view.messages.length - 1) tracker.advance(key.entityId, seen)
  })

  return tracker
}

export type ReadTracker = ReturnType<typeof createReadTracker>

/** The fields of a patch that a store keeps on the entity itself. */
export interface ReadFields {
  readPointer?: ReadPointer
  unreadCount?: number
  mentionsCount?: number
  pendingRemoteDisplayedStanzaId?: string
  displacedRemoteDisplayedStanzaId?: string
}

/** Picks the entity fields out of a patch, or `undefined` when it carries none. */
export function readFieldsOf(patch: ReadStatePatch): ReadFields | undefined {
  const fields: ReadFields = {}
  if (patch.readPointer) fields.readPointer = patch.readPointer
  if (patch.unreadCount !== undefined) fields.unreadCount = patch.unreadCount
  if (patch.mentionsCount !== undefined) fields.mentionsCount = patch.mentionsCount
  if (patch.pendingRemoteMarker !== undefined) fields.pendingRemoteDisplayedStanzaId = patch.pendingRemoteMarker ?? undefined
  if (patch.displacedRemoteMarker !== undefined) fields.displacedRemoteDisplayedStanzaId = patch.displacedRemoteMarker ?? undefined
  return Object.keys(fields).length > 0 ? fields : undefined
}

/** The divider map with one entity's divider moved (`null` removes it). */
export function withDivider(
  dividers: Map<string, MessageRowRef>,
  entityId: string,
  divider: MessageRowRef | null,
): Map<string, MessageRowRef> {
  const next = new Map(dividers)
  if (divider === null) next.delete(entityId)
  else next.set(entityId, divider)
  return next
}
