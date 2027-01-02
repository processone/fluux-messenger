import { MAM_CACHE_LOAD_LIMIT } from '../utils/mamCatchUpUtils'
import { saveDateLookupPage } from './shared/dateLookupCache'
import { badgeMessageKey } from '../diagnostics/badgeIdentity'
import { handoffMessageUpdate, messageUpdateFields } from './shared/messageUpdateHandoff'
import { clearMessageIngressVersions } from './shared/messageIngress'
import { isSpamModerated, moderationMetadata, roomRetractionAuthorized, type ModerationMetadata } from '../utils/moderation'
import { backfillRoomStanzaId, roomStanzaIdsMergeable } from '../utils/roomStanzaId'
import { mergeJoinHistoryOrder } from '../utils/roomJoinHistoryOrder'
import { createStore } from 'zustand/vanilla'
import { subscribeWithSelector } from 'zustand/middleware'
import { containSubscriberErrors } from './shared/containSubscriberErrors'
import type {
  Room,
  RoomEntity,
  RoomMetadata,
  RoomRuntime,
  RoomOccupant,
  RoomAffiliation,
  RoomMember,
  RoomMessage,
  RoomMessageTarget,
  HistoryQueryState,
  PageInfo,
} from '../core/types'
import type { RoomAudience } from '../core/types/room'
import type { ReadStateGeneration } from '../core/types/readStateGeneration'
import { isNoLocalStore, refusesCleartextEdit, resolveCorrectionUpdates, correctionContent, sameCorrection, type StoredRoomMessage } from '../core/types/message-internal'
import { setTypingTimeout, clearTypingTimeout } from './typingTimeout'
import {
  archiveReference,
  findMessageById,
  findMessageIndexById,
  findMessageRowIndex,
  findRoomMessageIndex,
  identityKeys,
  mergeableOccupantCandidates,
  adoptDeliveryEvidence,
  selectRoomMergeTargets,
  resolveMessageReference,
  messageReferences,
  correctionReferences,
  type CorrectionReferences,
  resolveRoomReference,
  roomMessageAuthor,
  roomReferenceCandidates,
  roomScope,
  sameLogicalMessage,
  sameRoomAudience,
  type MessageRowRef,
  type MessageActor,
} from '../utils/messageIdentity'
import { getBareJid, getResource } from '../core/jid'
import { logInfo, logWarn } from '../core/logger'
import * as messageCache from '../utils/messageCache'
import { hasInboundRecovery, holdInboundRecovery, shareInboundRecovery } from '../core/modules/inboundRecovery'
import * as searchIndex from '../utils/searchIndex'
import type { GetMessagesOptions } from '../utils/messageCache'
import * as mamState from './shared/mamState'
import type { HistoryQueryDirection } from './shared/mamState'
import { serializeGaps, deserializeGaps, setGapList, getGapList, type GapMap } from './shared/mamGap'
import {
  isCaughtUpForCounting,
  serializeCoverage,
  deserializeCoverage,
  type CoverageRecord,
  type CoverageTransition,
} from './shared/mamCoverage'
import {
} from './shared/viewportEvidence'
import {
  matchesCorrectionTarget, reconcileCachedCorrections, reconcileCorrectionHandoff,
} from './shared/correctionHandoff'
import { createArchiveSaveChain } from './shared/archiveSaveChain'
import * as draftState from './shared/draftState'
import { decideActivation } from './shared/activationDecision'
import * as timeline from './shared/messageTimeline'
import { shouldUpdateLastMessage, shouldReplaceLastMessage, isPreviewableMessage, findLastNonIgnoredMessage, isResolvedSamePreview } from './shared/lastMessageUtils'
import { derivePreviewAfterMerge } from './shared/previewState'
import { addPendingRetraction, applyPendingRetractions, removePendingRetraction, type PendingRetraction } from './shared/pendingRetractions'
import { persistPendingRetractionTombstones, retractRoomMessageInStorage, retractUnresidentRoomTarget } from './shared/retractionStorage'
import { rowRefOfPointer } from './shared/readPointer'
import {
  foldPendingRemoteDisplayed,
} from './shared/readMarkerSync'
import { advance, pointerRowRef, refreshRoomReplayPointer } from './shared/readPointer'
import { loadRoomReadState, saveRoomReadState, clearRoomReadState, _clearAllRoomReadStateForTesting, type RoomReadState } from './shared/readStateStorage'
import { ignoreStore, isMessageFromIgnoredUser, isReplyToIgnoredUser, type IgnoredUser } from './ignoreStore'
import { roomActivityTone } from './roomSelectors'
import * as notifState from './shared/notificationState'
import { hasBadgeActivity, notifiesForAllMessages, notifyLevelUpdates, type NotifyLevel } from '../core/notifyLevel'
import { markerDebugLog } from '../utils/markerDebug'
import { connectionStore } from './connectionStore'
import { buildScopedStorageKey, captureStorageScope, getStorageScopeJid } from '../utils/storageScope'
import { resolveCoverageBottom } from './shared/mamCoverage'
import { createArchiveMerge, type ArchiveMergeOptions } from './archiveMerge'
import { createReadTracker, readFieldsOf, withDivider, type ReadStateView } from './readTracker'
import { schedule, cancel, flushKey, flush as flushThrottledStorage } from './shared/throttledStorage'
import { ensureRetractionLedgerForArrival, isRetractionLedgerReady } from '../utils/retractedIdentities'
import { scheduleDurableMaps, cancelDurableMaps, forgetAllDurableMapBaselines, noteCoverageTransition } from './shared/durableMapPersist'
// Sliding-window bound (messages kept resident per room; rest live in IndexedDB + MAM). Read via
// getResidentWindowSize() so a DEV/DEMO/TEST caller can shrink it — see shared/residentWindow.ts.
import { getResidentWindowSize } from './shared/residentWindow'
import { withoutRowsPastSlice } from './shared/aroundTail'
import { createCacheLoaders, type CacheLoaderAdapter } from './shared/cacheLoaders'
import { lastMessageTimestamp, clearCoverageEntry, clearGapAnchor } from './shared/keyedMapEdits'
import { sortMessagesByTimestamp } from './shared/messageArrayUtils'
import { noteSavedCopyChanged } from './savedStore'
import { isDiagnosticObserved, publishDiagnostic, type RoomOpenStageDiagnostic } from '../diagnostics/channel'
import { timedActivation } from '../utils/measure'

/**
 * Carry a previously-resolved avatar across a presence update.
 *
 * Presence stanzas only carry the XEP-0153 avatar *hash*; the resolved avatar URL
 * arrives asynchronously and is written via `updateOccupantAvatar`. Without this,
 * every plain presence refresh (status/role change) would overwrite the occupant
 * with the freshly-parsed object lacking an avatar. Message rows survive via
 * `nickToAvatarCache`, but the members panel reads `occupant.avatar` directly,
 * so the avatar would vanish there until the hash next changes.
 *
 * Keep the existing avatar URL when the incoming presence has no URL and its hash is
 * unchanged or absent. Drop it only when the hash actually changed, so the async
 * XEP-0398 fetch repopulates a fresh one.
 */
function preserveOccupantAvatar(existing: RoomOccupant | undefined, incoming: RoomOccupant): RoomOccupant {
  if (!existing?.avatar || incoming.avatar) return incoming
  const hashUnchanged = !incoming.avatarHash || incoming.avatarHash === existing.avatarHash
  if (!hashUnchanged) return incoming
  return { ...incoming, avatar: existing.avatar, avatarHash: incoming.avatarHash ?? existing.avatarHash }
}

/**
 * localStorage key for persisting room drafts.
 * Room drafts are stored separately from the main room state because
 * room data is restored from server bookmarks on reconnect, but drafts
 * should survive page reloads.
 */
const ROOM_DRAFTS_STORAGE_KEY_BASE = 'fluux-room-drafts'

function getRoomDraftsStorageKey(jid?: string | null): string {
  return buildScopedStorageKey(ROOM_DRAFTS_STORAGE_KEY_BASE, jid)
}

const PUBLIC_DRAFT_MARKER = 'public'

function loadDraftsFromStorage(jid?: string | null): Pick<RoomState, 'drafts' | 'ordinaryDrafts'> {
  const storageKey = getRoomDraftsStorageKey(jid)
  try {
    const stored = localStorage.getItem(storageKey)
    if (stored) {
      const entries = JSON.parse(stored) as [string, string, unknown?][]
      const drafts = new Map<string, string>()
      const ordinaryDrafts = new Set<string>()
      for (const [id, text, marker] of entries) {
        drafts.set(id, text)
        if (marker === PUBLIC_DRAFT_MARKER) ordinaryDrafts.add(id)
        else ordinaryDrafts.delete(id)
      }
      return { drafts, ordinaryDrafts }
    }
  } catch {
    // Unreadable local drafts must not prevent opening rooms.
  }
  return { drafts: new Map(), ordinaryDrafts: new Set() }
}

function saveDraftsToStorage(drafts: Map<string, string>, ordinaryDrafts: Set<string>, jid?: string | null): void {
  // The third tuple element is ignored by older Map-based readers; losing it safely withholds a draft.
  schedule(getRoomDraftsStorageKey(jid), () => JSON.stringify(Array.from(drafts, ([id, text]) =>
    ordinaryDrafts.has(id) ? [id, text, PUBLIC_DRAFT_MARKER] : [id, text])))
}

/**
 * localStorage persistence helpers for poll state.
 *
 * Two separate maps are persisted:
 * - votedPollIds: polls the user has voted on (set by SDK after successful vote)
 * - dismissedPollIds: polls the user dismissed with X (UI preference)
 *
 */
const ROOM_VOTED_POLLS_STORAGE_KEY_BASE = 'fluux-room-voted-polls'
const ROOM_DISMISSED_POLLS_STORAGE_KEY_BASE = 'fluux-room-dismissed-polls'

function getRoomVotedPollsStorageKey(jid?: string | null): string {
  return buildScopedStorageKey(ROOM_VOTED_POLLS_STORAGE_KEY_BASE, jid)
}

function getRoomDismissedPollsStorageKey(jid?: string | null): string {
  return buildScopedStorageKey(ROOM_DISMISSED_POLLS_STORAGE_KEY_BASE, jid)
}

function loadPollIdsFromStorage(storageKey: string): Map<string, Set<string>> {
  try {
    const stored = localStorage.getItem(storageKey)
    if (stored) {
      const entries = JSON.parse(stored) as [string, string[]][]
      return new Map(entries.map(([k, v]) => [k, new Set(v)]))
    }
  } catch {
    // Ignore parse errors
  }
  return new Map()
}

function savePollIdsToStorage(pollIds: Map<string, Set<string>>, storageKey: string): void {
  schedule(storageKey, () =>
    JSON.stringify(
      Array.from(pollIds.entries()).map(([k, v]) => [k, Array.from(v)] as [string, string[]])
    )
  )
}

function loadVotedPollsFromStorage(jid?: string | null): Map<string, Set<string>> {
  return loadPollIdsFromStorage(getRoomVotedPollsStorageKey(jid))
}

function saveVotedPollsToStorage(votedPolls: Map<string, Set<string>>, jid?: string | null): void {
  savePollIdsToStorage(votedPolls, getRoomVotedPollsStorageKey(jid))
}

function loadDismissedPollsFromStorage(jid?: string | null): Map<string, Set<string>> {
  return loadPollIdsFromStorage(getRoomDismissedPollsStorageKey(jid))
}

function saveDismissedPollsToStorage(dismissedPolls: Map<string, Set<string>>, jid?: string | null): void {
  savePollIdsToStorage(dismissedPolls, getRoomDismissedPollsStorageKey(jid))
}

/**
 * localStorage persistence for room history gaps (a `GapList` per room).
 * Persisted separately (like drafts) so the "Load missing messages" marker
 * survives a reload — the next session's catch-up cursor sits above the gap and
 * would not re-detect it.
 */
const ROOM_GAPS_STORAGE_KEY_BASE = 'fluux-room-gaps'

function getRoomGapsStorageKey(jid?: string | null): string {
  return buildScopedStorageKey(ROOM_GAPS_STORAGE_KEY_BASE, jid)
}

function loadGapsFromStorage(jid?: string | null): GapMap {
  try {
    const stored = localStorage.getItem(getRoomGapsStorageKey(jid))
    if (stored) return deserializeGaps(stored)
  } catch {
    // Ignore parse/storage errors
  }
  return new Map()
}

function saveGapsToStorage(gaps: GapMap, jid?: string | null): void {
  // A gap FORMATION must not sit in the throttle window — nothing re-detects
  // it next session. Shrink/close/removal stays throttled. See durableMapPersist.
  const key = getRoomGapsStorageKey(jid)
  scheduleDurableMaps(key, { gaps }, () => serializeGaps(gaps))
}

/**
 * localStorage persistence for room coverage records (contiguous-with-live
 * bottom per room — positive twin of the gap map). Survives
 * fresh sessions and gap closure so Phase B and the signal-only walk resume
 * id-exactly across reloads.
 */
const ROOM_COVERAGE_STORAGE_KEY_BASE = 'fluux-room-coverage'

function getRoomCoverageStorageKey(jid?: string | null): string {
  return buildScopedStorageKey(ROOM_COVERAGE_STORAGE_KEY_BASE, jid)
}

function loadCoverageFromStorage(jid?: string | null): Map<string, CoverageRecord> {
  try {
    const stored = localStorage.getItem(getRoomCoverageStorageKey(jid))
    if (stored) return deserializeCoverage(stored)
  } catch {
    // Ignore parse/storage errors
  }
  return new Map()
}

/**
 * @param transition - What the merge that produced `coverage` did to
 *   `transition.roomJid`'s record. `durableMapPersist` owns the policy of which
 *   transitions must escape the throttle window (#1138); this only reports.
 *   Removal IS derivable there, so the clear paths pass nothing.
 */
function saveCoverageToStorage(
  coverage: Map<string, CoverageRecord>,
  jid?: string | null,
  transition?: { roomJid: string; kind: CoverageTransition },
): void {
  // A record being invalidated must not sit in the throttle window: the stale
  // one on disk asserts a contiguity that was just disproven. Creation, a
  // `bottomId` deepening and a `topId`-only refresh all stay throttled.
  const key = getRoomCoverageStorageKey(jid)
  if (transition) noteCoverageTransition(key, transition.roomJid, transition.kind)
  scheduleDurableMaps(key, { coverage }, () => serializeCoverage(coverage))
}

/**
 * Durable room read state (see shared/readStateStorage). Rooms had none: the
 * read position was rebuilt every session from MAM catch-up plus the XEP-0490
 * marker, so a restart lost it (issue #1081).
 *
 * The map lives here rather than in `roomMeta` because rooms arrive from
 * bookmarks LONG after the store initialises — `addRoom` is what folds a
 * persisted row back into `roomMeta`, and until then the row has to wait
 * somewhere. Hydrating `roomMeta` with placeholder entries instead would put
 * rooms that may never be re-added in front of every `roomMeta` iterator (the
 * XEP-0490 publisher walks `roomMeta.keys()`).
 *
 * Reloaded on `switchAccount`, dropped on `reset` (logout).
 */
let persistedRoomReadState = loadRoomReadState()

/**
 * Persist the read state, projecting the CURRENT `roomMeta` over the map above.
 *
 * Projecting the whole map (rather than writing the one room that changed)
 * means `roomMeta` stays the single source of truth for every room the session
 * knows about: a write site that forgets to call this loses nothing permanently,
 * because the next call from any other room picks its pointer up too.
 *
 * Rooms absent from `roomMeta` keep their persisted row — at startup a pointer
 * can advance before every bookmark has landed, and a room that is not loaded
 * yet must not be garbage-collected by another room's save. `removeRoom` is
 * what drops a row for good.
 */
function persistRoomReadState(roomMeta: Map<string, RoomMetadata>): void {
  for (const [roomJid, meta] of roomMeta) {
    if (!meta.readPointer && !meta.historyFloor) continue
    persistedRoomReadState.set(roomJid, {
      ...(meta.readPointer ? { readPointer: meta.readPointer } : {}),
      ...(meta.historyFloor ? { historyFloor: meta.historyFloor } : {}),
    })
  }
  saveRoomReadState(persistedRoomReadState)
}

/**
 * The read position a room should start (or restart) with, resolved from ONE
 * source and written as a whole.
 *
 * Priority: what the store already holds → then the LATER of what the caller
 * supplied and what survived the last run. Never a field-by-field merge across
 * sources: a read position is one `readPointer`, and mixing halves of two of
 * them is exactly the drift #1081 undid — `advance` picks one whole pointer.
 *
 * The store's own value wins because `addRoom` runs again on rejoin and on
 * bookmark reload, and those Room objects are rebuilt from presence/bookmark
 * data that carries no read state — taking them at face value would wipe a
 * live pointer.
 *
 * Between the other two, neither can be ahead of the user's true position, so
 * the later one is right. They are two mirrors of the same store and either can
 * be the stale one: the SDK state snapshot is debounced by 500 ms and the
 * durable `readStateStorage` row is throttled by 1000 ms, so after a crash
 * EITHER can be the older. Taking one at face value would then have
 * `persistRoomReadState` write an older position back over the row.
 *
 * The rule holds because both are LAGGING mirrors — throttling the row makes it
 * lag more, never lead — so "later" only ever recovers the freshest one.
 *
 * INVARIANT this "take the later" rule depends on: both `room` (from the state
 * snapshot) and `restored` (the durable row) are lagging MIRRORS of one store
 * pointer, so neither can be ahead of the user's true position — "later" only
 * ever recovers the freshest mirror. If a later PR makes either an INDEPENDENT
 * writer, this precedence is no longer safe and must be revisited: "later" would
 * then be able to pick a genuinely-ahead position, the unrecoverable direction.
 */
function resolveRoomReadPosition(
  existingMeta: RoomMetadata | undefined,
  room: Room,
  restored: RoomReadState | undefined
): Pick<RoomMetadata, 'readPointer'> {
  if (existingMeta?.readPointer) return { readPointer: existingMeta.readPointer }
  // `advance` is forward-only and keeps `restored` on a tie — the direction that
  // shows more unread, which is the recoverable one.
  if (room.readPointer) return { readPointer: advance(restored?.readPointer, room.readPointer) }
  return { readPointer: restored?.readPointer }
}

/**
 * localStorage persistence for XEP-0424 retractions still waiting for their
 * target to load. Scoped per account like the gap/coverage maps.
 */
const ROOM_PENDING_RETRACTIONS_STORAGE_KEY_BASE = 'fluux-room-pending-retractions'

function getRoomPendingRetractionsStorageKey(jid?: string | null): string {
  return buildScopedStorageKey(ROOM_PENDING_RETRACTIONS_STORAGE_KEY_BASE, jid)
}

function loadPendingRetractionsFromStorage(jid?: string | null): Map<string, PendingRetraction[]> {
  try {
    const stored = localStorage.getItem(getRoomPendingRetractionsStorageKey(jid))
    if (stored) return new Map(JSON.parse(stored) as [string, PendingRetraction[]][])
  } catch {
    // Ignore parse/storage errors
  }
  return new Map()
}

interface PendingRoomRecovery {
  scope: string | null
  roomJid: string
  record: PendingRetraction
  onSnapshot: (containsRecord: boolean) => void
  finish: () => void
}

const pendingRoomRecoveries = new Set<PendingRoomRecovery>()
let roomPendingWriteKey: string | undefined

function cancelRoomPendingRecovery(): void {
  pendingRoomRecoveries.clear()
  if (roomPendingWriteKey) cancel(roomPendingWriteKey)
  roomPendingWriteKey = undefined
}

function coversRoomRetraction(saved: PendingRetraction, requested: PendingRetraction): boolean {
  return saved.targetId === requested.targetId && saved.actorJid === requested.actorJid
    && saved.actorOccupantId === requested.actorOccupantId && !!saved.isPrivate === !!requested.isPrivate
    && (!requested.moderation || !!saved.moderation)
}

/** The resident row a received XEP-0444 reference names by the room's archive ID, which no other row can share. */
function residentArchiveTarget(roomJid: string, reference: string, audience: RoomAudience = {}): RoomMessage | undefined {
  const resolution = resolveRoomReference(
    roomReferenceCandidates(roomStore.getState().messages.get(roomJid) ?? [], reference, 'reaction'), { audience })
  return resolution.status === 'unique' && resolution.authoritative ? resolution.row : undefined
}

/**
 * The one row a received XEP-0444 reference names among the resident and saved messages of its
 * audience ({@link resolveRoomReference}); undefined when none or several do, or the saved history
 * cannot be read.
 */
async function roomReactionTarget(roomJid: string, reference: string, audience: RoomAudience = {}): Promise<RoomMessage | undefined> {
  const isCurrent = captureRoomCacheRead(roomJid)
  const saved = await messageCache.getRoomReferenceCandidates(roomJid, reference)
  if (!saved || !isCurrent()) return undefined
  const tiers = new Map(saved.map(entry => [entry.row, entry.tiers]))
  const resolution = resolveRoomReference([
    ...roomReferenceCandidates(roomStore.getState().messages.get(roomJid) ?? [], reference, 'reaction'),
    ...roomReferenceCandidates(saved.map(entry => entry.row), reference, 'reaction', row => tiers.get(row) ?? []),
  ], { audience })
  return resolution.status === 'unique' ? resolution.row : undefined
}

function savePendingRetractionsToStorage(pending: Map<string, PendingRetraction[]>, scope = getStorageScopeJid()): void {
  const key = getRoomPendingRetractionsStorageKey(scope)
  const produce = () => JSON.stringify([...pending.entries()])
  // Cleanup of a retired account must not queue a write that can outlive its data.
  if (scope !== getStorageScopeJid()) {
    try { localStorage.setItem(key, produce()) } catch { /* Leave the already-saved record. */ }
    return
  }
  roomPendingWriteKey = key
  schedule(key, produce, () => {
    for (const recovery of pendingRoomRecoveries) {
      if (recovery.scope !== scope) continue
      recovery.onSnapshot(pending.get(recovery.roomJid)?.some(record => coversRoomRetraction(record, recovery.record)) ?? false)
    }
  })
  flushKey(key)
}

// Serializes this store's archive-page writes; see shared/archiveSaveChain.ts.
const roomArchiveSaves = createArchiveSaveChain()
const roomMessageArrivals = new Map<string, Promise<void>>()
// Each room's reactions that wait on a lookup, so a later one is applied after them.
const roomReactionTurns = new Map<string, Promise<void>>()

// Cache epoch: bumped whenever the room cache lifecycle resets
// (logout reset or account switch). Deferred gap/coverage commits
// capture the epoch at merge time and no-op when it moved — a gate that was
// already in flight when the state was torn down must not resurrect entries.
let roomCacheEpoch = 0

/** Test-only: drop all per-room archive-save chain entries. */
export function _resetRoomArchiveSavesForTesting(): void {
  roomArchiveSaves.clear()
  roomMessageArrivals.clear()
  roomReactionTurns.clear()
  roomCacheEpoch++
}

const roomEntityEpoch = new Map<string, number>()
function roomReadView(state: RoomState, roomJid: string): ReadStateView | undefined {
  const existing = state.rooms.get(roomJid)
  const meta = state.roomMeta.get(roomJid)
  if (!existing && !meta) return undefined
  return {
    readPointer: meta?.readPointer ?? existing?.readPointer,
    unreadCount: meta?.unreadCount ?? existing?.unreadCount ?? 0,
    mentionsCount: meta?.mentionsCount ?? existing?.mentionsCount ?? 0,
    messages: state.messages.get(roomJid) ?? [],
    atLiveEdge: state.windowAtLiveEdge.get(roomJid) !== false,
    isActive: state.activeRoomJid === roomJid,
    divider: state.firstNewMessageMarkers.get(roomJid),
    lastMessage: meta?.lastMessage ?? existing?.lastMessage,
    pendingRemoteMarker: meta?.pendingRemoteDisplayedStanzaId ?? existing?.pendingRemoteDisplayedStanzaId,
    historyFloor: meta?.historyFloor ?? existing?.historyFloor,
  }
}

/**
 * The rows that order a marker against the read pointer. An exact pointer orders by position and
 * needs only the marker; a floor needs its own named row too, read from the cache when it holds it.
 */
async function withFloorPointerRow(roomJid: string, marker: RoomMessage): Promise<RoomMessage[]> {
  const pointer = roomStore.getState().roomMeta.get(roomJid)?.readPointer
  if (pointer?.order.role !== 'floor') return [marker]
  const pointerRow = await messageCache.getRoomMessageByRowRef(roomJid, pointerRowRef(pointer))
  return sortMessagesByTimestamp(pointerRow && pointerRow.id !== marker.id ? [marker, pointerRow] : [marker], 'room')
}

function matchesRoomVisibility(
  message: Pick<notifState.NotificationMessage, 'from' | 'nick' | 'occupantId' | 'replyTo'>,
  users: IgnoredUser[], cache?: Map<string, string>,
): boolean {
  return !isMessageFromIgnoredUser(users, { ...message, nick: message.nick ?? getResource(message.from ?? '') ?? '' }, cache)
    && !isReplyToIgnoredUser(users, message.replyTo, cache)
}

function roomMessageVisible(roomJid: string, message: Parameters<typeof matchesRoomVisibility>[0]): boolean {
  return matchesRoomVisibility(message, ignoreStore.getState().getIgnoredForRoom(roomJid),
    roomStore.getState().roomRuntime.get(roomJid)?.nickToJidCache)
}

export const roomReadTracker = createReadTracker('room', {
  shouldCountMessage: roomMessageVisible,
  storage: {
    read: (roomJid) => roomReadView(roomStore.getState(), roomJid),
    update: (roomJid, change) => roomStore.setState((state) => {
      const view = roomReadView(state, roomJid)
      if (!view) return state
      const patch = change(view)
      if (!patch) return state
      const next: Partial<RoomState> = {}
      const read = readFieldsOf(patch)
      const existingRoom = state.rooms.get(roomJid)
      if (read) {
        // Read state lives on both the room and its metadata; the metadata is
        // what gets persisted, and only a read pointer is persisted from it.
        const existing = existingRoom
        if (existing) {
          next.rooms = new Map(state.rooms)
          next.rooms.set(roomJid, { ...existing, ...read })
        }
        const meta = state.roomMeta.get(roomJid) ?? { unreadCount: 0, mentionsCount: 0, typingUsers: new Set<string>() }
        next.roomMeta = new Map(state.roomMeta)
        next.roomMeta.set(roomJid, { ...meta, ...read })
        if (patch.readPointer) persistRoomReadState(next.roomMeta)
      }
      if (patch.divider !== undefined) {
        next.firstNewMessageMarkers = withDivider(state.firstNewMessageMarkers, roomJid, patch.divider)
      }
      if (patch.becomesActive) {
        next.activeRoomJid = roomJid
        next.targetMessageId = activationJump(state, roomJid)
        // Opening a room is an interaction: the sidebar orders by it.
        const lastInteractedAt = view.lastMessage?.timestamp ?? existingRoom?.lastInteractedAt
        if (lastInteractedAt !== undefined) {
          next.roomMeta = new Map(next.roomMeta ?? state.roomMeta)
          const meta = next.roomMeta.get(roomJid)
          if (meta) next.roomMeta.set(roomJid, { ...meta, lastInteractedAt })
          if (existingRoom) {
            next.rooms = new Map(next.rooms ?? state.rooms)
            next.rooms.set(roomJid, { ...(next.rooms.get(roomJid) ?? existingRoom), lastInteractedAt })
          }
        }
      }
      return next
    }),
  },
  recount: (roomJid, options) => {
    const store = roomStore.getState()
    void (options ? store.recomputeUnreadForRoom(roomJid, options) : store.recomputeUnreadForRoom(roomJid))
  },
  loadStashedMarkerRows: async (roomJid, stanzaId) => {
    const marker = await messageCache.getMessageByStanzaId('room', roomJid, stanzaId)
    return marker ? withFloorPointerRow(roomJid, marker) : null
  },
  captureCacheRead: captureRoomCacheRead,
  loadPublishCandidates: (roomJid, pointer) =>
    messageCache.getRoomMessageCandidates(roomJid, pointer.identity.messageId),
  historyCaughtUp: (roomJid) =>
    isCaughtUpForCounting(mamState.getMAMQueryState(roomStore.getState().mamQueryStates, roomJid)),
  coverageRecord: (roomJid) => roomStore.getState().roomCoverage.get(roomJid),
  resolveCoverageBottom: (roomJid, record) => resolveCoverageBottom(roomJid, record, true),
  invalidateCoverage: (roomJid, record) => roomStore.setState((state) => {
    if (state.roomCoverage.get(roomJid) !== record) return state
    const next = clearCoverageEntry(state.roomCoverage, roomJid)
    if (!next) return state
    roomArchiveMerge.noteCountingCoverageInvalidated(roomJid, record)
    saveCoverageToStorage(next)
    return { roomCoverage: next }
  }),
  countUnreadFromArchive: (roomJid, range) => {
    const users = ignoreStore.getState().getIgnoredForRoom(roomJid)
    const cache = roomStore.getState().roomRuntime.get(roomJid)?.nickToJidCache
    return messageCache.countUnreadInArchive('room', roomJid, range,
      users.length ? (message => matchesRoomVisibility(message, users, cache)) : undefined)
  },
  archiveReadyForCounting: (roomJid) => {
    const mam = mamState.getMAMQueryState(roomStore.getState().mamQueryStates, roomJid)
    return !roomArchiveSaves.has(roomJid) && isCaughtUpForCounting(mam)
  },
})

const roomArchiveMerge = createArchiveMerge<RoomMessage>('room', {
  // The cache and the entity, not the account scope: a deferred commit is guarded exactly as the
  // merge that computed it was.
  captureEntity: (roomJid) => {
    const cacheEpoch = roomCacheEpoch
    const entityEpoch = currentRoomEntityEpoch(roomJid)
    return () => roomCacheEpoch === cacheEpoch && currentRoomEntityEpoch(roomJid) === entityEpoch
  },
  applyDeferred: (roomJid, change, guards, transition) => roomStore.setState((state) => {
    // A later merge may have moved the gap or the record on; only the exact value this merge
    // computed from may be transitioned, and reference equality is what proves it. A lost race
    // leaves a lagging cursor, never a skipping one.
    const out: Partial<RoomState> = {}
    if ('gaps' in change && state.roomGaps.get(roomJid) === guards.gap) {
      const next = new Map(state.roomGaps)
      if (change.gaps) next.set(roomJid, change.gaps)
      else next.delete(roomJid)
      saveGapsToStorage(next)
      out.roomGaps = next
    }
    if (change.coverage && state.roomCoverage.get(roomJid) === guards.coverage) {
      const next = new Map(state.roomCoverage).set(roomJid, change.coverage)
      // This is the write that first carries the new record.
      saveCoverageToStorage(next, undefined, { roomJid, kind: transition })
      out.roomCoverage = next
    }
    return Object.keys(out).length > 0 ? out : state
  }),
  // A room writes its gaps and coverage itself; the chat twin rides a persisted blob instead.
  noteApplied: (roomJid, applied) => {
    if (applied.gaps) saveGapsToStorage(applied.gaps)
    if (applied.coverage) saveCoverageToStorage(applied.coverage, undefined, { roomJid, kind: applied.transition })
  },
  // Guarded on the room existing: the merge no-ops for an unknown room, and consuming the record
  // against a page that is never stored would lose it.
  replayRetractions: (roomJid, page) => {
    if (!roomStore.getState().rooms.has(roomJid)) return page
    const replay = resolveRoomPendingRetractions(roomStore.getState(), roomJid, page, { persist: false })
    return replay.messages
  },
  lastHeldTimestamp: (roomJid) => roomStore.getState().getRoomLastTimestamp(roomJid),
  saveRows: (rows) => messageCache.saveMessages('room', rows),
  saves: roomArchiveSaves,
  readTracker: roomReadTracker,
  pendingRemoteMarker: (roomJid) => roomReadView(roomStore.getState(), roomJid)?.pendingRemoteMarker,
  coverageOf: (roomJid) => roomStore.getState().roomCoverage.get(roomJid),
  subscribeCoverage: (roomJid, listener) => roomStore.subscribe((state, previous) => {
    const next = state.roomCoverage.get(roomJid)
    const prior = previous.roomCoverage.get(roomJid)
    if (next !== prior) listener(next, prior)
  }),
})

function currentRoomEntityEpoch(roomJid: string): number {
  return roomEntityEpoch.get(roomJid) ?? 0
}

/**
 * This store's half of `readStateGeneration`, which is what consumers call. Kept
 * here because both counters are module scope, bumped by this store's own teardown.
 */
export function roomReadStateGeneration(roomJid: string): ReadStateGeneration {
  return { store: roomCacheEpoch, entity: currentRoomEntityEpoch(roomJid) }
}

function invalidateRoomEntity(roomJid: string): void {
  roomEntityEpoch.set(roomJid, currentRoomEntityEpoch(roomJid) + 1)
  roomArchiveSaves.cancel(roomJid)
  roomMessageArrivals.delete(roomJid)
  roomReactionTurns.delete(roomJid)
  roomReadTracker.forgetEntity(roomJid)
}

/**
 * Test-only: forget every persisted room read position, in memory and on disk.
 *
 * Room read state is durable, so wiping `roomMeta` with a bare `setState` does
 * not give a test a clean room: the next `addRoom` folds the previous test's
 * pointer back in — which is the whole point in production. A test that resets
 * the store by hand needs this too.
 *
 * Clears the rows for EVERY account scope written this session, not just the
 * ambient one: callers reset the storage scope first, so the ambient key at this
 * moment is the unscoped one, which nothing writes once an account is set.
 */
export function _resetRoomReadStateForTesting(): void {
  persistedRoomReadState = new Map()
  _clearAllRoomReadStateForTesting()
}

/**
 * localStorage persistence for rooms the user has acknowledged as non-anonymous
 * (issue #37). Once a user accepts joining a room that exposes their real JID, we
 * record it here so the warning is shown once per room, not on every reconnect.
 * Persisted separately (like drafts) and scoped per account.
 */
const ROOM_NONANON_ACK_STORAGE_KEY_BASE = 'fluux-room-nonanon-ack'

function getRoomNonAnonAckStorageKey(jid?: string | null): string {
  return buildScopedStorageKey(ROOM_NONANON_ACK_STORAGE_KEY_BASE, jid)
}

function loadNonAnonAckFromStorage(jid?: string | null): Set<string> {
  try {
    const stored = localStorage.getItem(getRoomNonAnonAckStorageKey(jid))
    if (stored) {
      const entries = JSON.parse(stored) as string[]
      return new Set(entries)
    }
  } catch {
    // Ignore parse errors
  }
  return new Set()
}

function saveNonAnonAckToStorage(acked: Set<string>, jid?: string | null): void {
  try {
    localStorage.setItem(getRoomNonAnonAckStorageKey(jid), JSON.stringify(Array.from(acked)))
  } catch {
    // Ignore storage errors (quota exceeded, etc.)
  }
}

/**
 * Stable empty array references to prevent infinite re-renders.
 * When computed selectors return empty results, they should return these
 * constants instead of creating new [] instances each time.
 */
const EMPTY_ROOM_ARRAY: Room[] = []
const EMPTY_SIDEBAR_JIDS: string[] = []

// Monotonic token so a slow cache read from a superseded activateRoom call
// can't overwrite a newer activation when it finally resolves
let activationToken = 0

// Hand the latest slice to the synchronous active-room subscriber only. A
// pointer-centred load may have replaced the resident window in the meantime.
// Key by operation, never by JID: even an empty slice belongs to just one open.
const activationSlices = new WeakMap<NonNullable<RoomState['pendingActivation']>, RoomMessage[]>()

// Removing a room deletes its pending open. Both hydration reads check this
// operation's identity before activating, so clearing the owner stops a late
// jump; recreating the room at the same JID must not revive it.
function cancelRoomActivation(state: RoomState, roomJid: string): Partial<RoomState> {
  if (state.pendingActivation?.roomJid !== roomJid) return {}
  return { pendingActivation: null, activationPending: false, activationTarget: null }
}

export function latestRoomActivationSlice(roomJid: string): RoomMessage[] | undefined {
  const activation = roomStore.getState().pendingActivation
  return activation?.roomJid === roomJid ? activationSlices.get(activation) : undefined
}

// The outgoing list remains mounted during hydration. Publish a jump only in
// the same snapshot as its destination, including rooms without a read tracker.
function activationJump(state: RoomState, roomJid: string | null) {
  const pending = state.pendingActivation
  return pending?.roomJid === roomJid ? pending.targetMessageId ?? null : null
}

const roomOpenStageEvent = (event: RoomOpenStageDiagnostic) => event

// Selector memoization caches.
// Store selectors (joinedRooms, allRooms, etc.) are called on every Zustand subscription check.
// Without caching, each call runs O(n) filter + O(n log n) sort even when the rooms Map hasn't changed.
// Since Zustand creates new Map references on mutations, we can cache by Map identity.
let _cachedJoinedRooms: Room[] = EMPTY_ROOM_ARRAY
let _cachedJoinedRoomsSource: Map<string, Room> | null = null
let _cachedBookmarkedRooms: Room[] = EMPTY_ROOM_ARRAY
let _cachedBookmarkedRoomsSource: Map<string, Room> | null = null
let _cachedAllRooms: Room[] = EMPTY_ROOM_ARRAY
let _cachedAllRoomsSource: Map<string, Room> | null = null
let _cachedQuickChatRooms: Room[] = EMPTY_ROOM_ARRAY
let _cachedQuickChatRoomsSource: Map<string, Room> | null = null
const EMPTY_MESSAGE_ARRAY: RoomMessage[] = []
const EMPTY_SET: Set<string> = new Set()

/**
 * Extract deduplication keys from a room message.
 * Room messages use three tiers of identity (XEP-0359):
 * - stanzaId: server/MUC-assigned canonical ID (most reliable, from MAM)
 * - originId: sender-assigned stable ID (survives archiving, for echo dedup)
 * - from+id: stanza attribute combo (fallback for legacy/bridge messages)
 */
function getRoomMessageKeys(m: RoomMessage): string[] {
  return identityKeys(roomScope(m.roomJid), m)
}

/** Timeline config for the shared resident-window machine (see shared/messageTimeline.ts). */
function roomTimelineConfig(): timeline.TimelineConfig<RoomMessage> {
  return {
    getKeys: getRoomMessageKeys,
    sameMessage: (a, b) => sameLogicalMessage(roomScope(a.roomJid), a, b) && roomStanzaIdsMergeable(a, b),
    getMergeCandidates: (incoming, candidates) => {
      const mergeable = mergeableOccupantCandidates(incoming, candidates).filter(candidate => roomStanzaIdsMergeable(incoming, candidate))
      return selectRoomMergeTargets(roomScope(incoming.roomJid), incoming, mergeable)
    },
    mergeIdentity: (current, donor) => {
      const identified = backfillRoomStanzaId(current, donor)
      const merged = donor.isRetracted
        ? reconcileCachedCorrections([identified], [donor], getStorageScopeJid())[0]
        : identified
      const joinHistoryOrder = mergeJoinHistoryOrder(merged.timestamp, current, donor)
      return joinHistoryOrder === merged.joinHistoryOrder ? merged : { ...merged, joinHistoryOrder }
    },
    windowSize: getResidentWindowSize(),
    kind: 'room',
    isHidden: isSpamModerated,
  }
}

// ============================================================================
// Split-map field routing (single source of truth for the entity/meta/runtime
// fan-out). Exhaustive by construction: the `satisfies Record<keyof X, …>`
// clauses error when a field is missing or extra, so adding a field to a type
// forces a routing decision here. The previous hand-maintained lists silently
// went stale — `lastMessage` was missing, so `updateRoom({ lastMessage })`
// never reached roomMeta, and the full-projection rebuild wiped the fields the
// list didn't know about.
// ============================================================================

const ROOM_ENTITY_FIELDS = Object.keys({
  jid: true, name: true, nickname: true, joined: true, isJoining: true,
  subject: true, avatar: true, avatarHash: true, avatarFromPresence: true, avatarDiscovery: true,
  isBookmarked: true, autojoin: true, password: true, bookmarkNick: true, bookmarkExtensions: true, isQuickChat: true,
  supportsMAM: true, supportsReactions: true, supportsHats: true,
  supportsModeration: true, isIrcGateway: true, isNonAnonymous: true, omemoEligible: true,
  isPrivate: true, muted: true,
} satisfies Record<keyof RoomEntity, true>) as readonly (keyof RoomEntity)[]

const ROOM_META_FIELDS = Object.keys({
  unreadCount: true, mentionsCount: true, typingUsers: true, notifyAll: true,
  notifyAllPersistent: true, notifyOff: true, notifyOffPersistent: true, readPointer: true, historyFloor: true,
  pendingRemoteDisplayedStanzaId: true, lastMessage: true, lastInteractedAt: true,
} satisfies Record<keyof RoomMetadata, true>) as readonly (keyof RoomMetadata)[]

const ROOM_RUNTIME_FIELD_ROUTING = {
  occupants: 'sync', nickToJidCache: 'sync', occupantIdToJidCache: 'sync',
  occupantIdToNick: 'sync', nickToAvatarCache: 'sync', occupantIdToAvatarCache: 'sync',
  affiliatedMembers: 'sync', selfOccupant: 'sync',
} satisfies Record<keyof RoomRuntime, 'sync' | 'preserve'>

const ROOM_RUNTIME_FIELDS = (Object.keys(ROOM_RUNTIME_FIELD_ROUTING) as readonly (keyof RoomRuntime)[])
  .filter((key) => ROOM_RUNTIME_FIELD_ROUTING[key] === 'sync')

/** The subset of `source`'s own keys that appear in `fields`. */
function pickFields<T extends object>(source: object, fields: readonly (keyof T & string)[]): Partial<T> {
  const picked: Record<string, unknown> = {}
  for (const field of fields) {
    if (field in source) picked[field] = (source as Record<string, unknown>)[field]
  }
  return picked as Partial<T>
}

function clearEmptyRoomArchiveProof(states: Map<string, HistoryQueryState>, roomJid: string): Map<string, HistoryQueryState> {
  const current = states.get(roomJid)
  if (!current?.emptyArchiveProof && !current?.emptyArchiveMembership) return states
  const next = new Map(states)
  next.set(roomJid, { ...current, emptyArchiveProof: undefined, emptyArchiveMembership: undefined })
  return next
}

/**
 * Fan a Partial<Room> update out to the four room maps: the combined `rooms`
 * map always, and each split map only when the patch carries one of its
 * fields — merging the patched fields onto the EXISTING split value (never a
 * full projection from the combined map, which regresses fresher split state
 * and wipes fields the projection forgets).
 *
 * Returns the partial state update, or null when the room is unknown.
 */
function commitRoomUpdate(
  state: RoomState,
  roomJid: string,
  update: Partial<Room>
): Partial<RoomState> | null {
  const existing = state.rooms.get(roomJid)
  if (!existing) return null

  const newRooms = new Map(state.rooms)
  newRooms.set(roomJid, { ...existing, ...update })
  const result: Partial<RoomState> = { rooms: newRooms }
  if (update.joined === false) result.mamQueryStates = clearEmptyRoomArchiveProof(state.mamQueryStates, roomJid)

  const entityPatch = pickFields<RoomEntity>(update, ROOM_ENTITY_FIELDS as readonly (keyof RoomEntity & string)[])
  if (Object.keys(entityPatch).length > 0) {
    const existingEntity = state.roomEntities.get(roomJid)
    if (existingEntity) {
      const newEntities = new Map(state.roomEntities)
      newEntities.set(roomJid, { ...existingEntity, ...entityPatch })
      result.roomEntities = newEntities
    }
  }

  const metaPatch = pickFields<RoomMetadata>(update, ROOM_META_FIELDS as readonly (keyof RoomMetadata & string)[])
  if (Object.keys(metaPatch).length > 0) {
    const existingMeta = state.roomMeta.get(roomJid)
    if (existingMeta) {
      const newMeta = new Map(state.roomMeta)
      newMeta.set(roomJid, { ...existingMeta, ...metaPatch })
      result.roomMeta = newMeta
      // Same placement as saveGapsToStorage after a gap mutation: persist from
      // inside the commit, so every caller routing a read-state field through
      // updateRoom/markReadToNewest is covered without each one remembering to.
      if ('readPointer' in metaPatch || 'historyFloor' in metaPatch) {
        persistRoomReadState(newMeta)
      }
    }
  }

  const runtimePatch = pickFields<RoomRuntime>(update, ROOM_RUNTIME_FIELDS as readonly (keyof RoomRuntime & string)[])
  if (Object.keys(runtimePatch).length > 0) {
    const existingRuntime = state.roomRuntime.get(roomJid)
    if (existingRuntime) {
      const newRuntime = new Map(state.roomRuntime)
      newRuntime.set(roomJid, { ...existingRuntime, ...runtimePatch })
      result.roomRuntime = newRuntime
    }
  }

  return result
}

function commitRoomCorrectionPreview(state: RoomState, roomJid: string, message: StoredRoomMessage): Partial<RoomState> | null {
  const existing = state.roomMeta.get(roomJid)?.lastMessage ?? state.rooms.get(roomJid)?.lastMessage ?? state.messages.get(roomJid)?.at(-1)
  const preview = reconcileCorrectionHandoff(existing, message, getStorageScopeJid())
  return preview ? commitRoomUpdate(state, roomJid, { lastMessage: preview }) : null
}

/** Retract the one resident message a room retraction was checked to name, keeping the row selected. */
function retractCheckedRoomRow(roomJid: string, row: RoomMessage, record: PendingRetraction, arrival?: object): void {
  // updateMessage carries the write-through to IndexedDB and the search-index removal.
  const updates = { ...record.moderation, isRetracted: true, retractedAt: row.retractedAt ?? new Date(record.retractedAt) }
  if (arrival) shareInboundRecovery(arrival, updates)
  void roomStore.getState().updateMessage(roomJid, row, updates, record.targetId, row)
}

/**
 * Room twin of chatStore's resolvePendingRetractions: replay a room's pending
 * retractions against a slice, writing every tombstone through to the durable
 * cache. `persist: false` is for a message not yet saved — its own write carries
 * the tombstone, and a concurrent update would race it.
 */
function resolveRoomPendingRetractions(
  state: RoomState,
  roomJid: string,
  slice: StoredRoomMessage[],
  options: { persist?: boolean } = {}
): { messages: StoredRoomMessage[] } {
  const pending = state.pendingRetractions.get(roomJid)
  if (!pending || pending.length === 0) return { messages: slice }

  const { messages, resolved, remaining } = applyPendingRetractions(
    slice,
    pending,
    roomRetractionAuthorized,
    true,
  )
  if (remaining.length === pending.length) return { messages }

  const accountScope = getStorageScopeJid()
  const isCurrent = captureRoomCacheRead(roomJid)
  const resolvedRecords = new Set(pending.filter(record => !remaining.includes(record)))
  const durability = options.persist === false
    ? persistPendingRetractionTombstones({ kind: 'room', entityId: roomJid, accountScope }, resolved)
    : Promise.all(resolved.map(({ message, retractedAt }) =>
        retractRoomMessageInStorage(roomJid, message, { retractedAt, ...moderationMetadata(message) }, accountScope, true, true)
      )).then(results => results.every(Boolean))
  void durability.then(confirmed => {
    if (!confirmed || !isCurrent()) return
    const retired = [...resolvedRecords]
    for (const recovery of pendingRoomRecoveries) {
      if (recovery.scope === accountScope && recovery.roomJid === roomJid
        && retired.some(record => coversRoomRetraction(record, recovery.record))) recovery.finish()
    }
    roomStore.setState(current => {
      const existing = current.pendingRetractions.get(roomJid)
      if (!existing) return current
      const retained = existing.filter(record => !resolvedRecords.has(record))
      if (retained.length === existing.length) return current
      const next = new Map(current.pendingRetractions)
      if (retained.length) next.set(roomJid, retained)
      else next.delete(roomJid)
      savePendingRetractionsToStorage(next, accountScope)
      return { pendingRetractions: next }
    })
  }, error => logWarn(`Failed to confirm retraction tombstone: ${String(error)}`))
  return { messages }
}

/**
 * The single writer for a room's resident message window.
 *
 * It changes `rooms` only for the caller's `roomPatch`, and keeps the `messages`
 * map reference stable when the requested slice is already resident.
 *
 * @returns the maps to return from `set()`, or `null` when the room is unknown
 *   — the same miss the call sites already guarded on.
 */
function withRoomMessageWindow(
  state: Pick<RoomState, 'rooms' | 'messages' | 'windowAtLiveEdge' | 'mamQueryStates'>,
  roomJid: string,
  messages: RoomMessage[],
  options: {
    /** Fields to patch on the room entry alongside the window, e.g. a preview. */
    roomPatch?: Partial<Room>
    /** Move the live-edge flag. Absent leaves it as it was. */
    atLiveEdge?: boolean
    /** MAM states to test for a stale "reached the start" claim; defaults to the state's own. */
    mamStates?: RoomState['mamQueryStates']
  } = {}
): (Pick<RoomState, 'rooms' | 'messages' | 'windowAtLiveEdge'> & Partial<Pick<RoomState, 'mamQueryStates'>>) | null {
  const existing = state.rooms.get(roomJid)
  if (!existing) return null

  // `rooms` is touched only for the caller's own patch. The resident window
  // itself lives in `messages` and nowhere else.
  const rooms = options.roomPatch
    ? new Map(state.rooms).set(roomJid, { ...existing, ...options.roomPatch })
    : state.rooms

  const current = state.messages.get(roomJid)
  const sameSlice =
    current === messages || ((current?.length ?? 0) === 0 && messages.length === 0)
  if (sameSlice && options.atLiveEdge === undefined) {
    return { rooms, messages: state.messages, windowAtLiveEdge: state.windowAtLiveEdge }
  }

  const nextMessages = sameSlice ? state.messages : new Map(state.messages).set(roomJid, messages)
  const nextEdge =
    options.atLiveEdge === undefined
      ? state.windowAtLiveEdge
      : new Map(state.windowAtLiveEdge).set(roomJid, options.atLiveEdge)
  // A trim that evicted the oldest resident row makes "reached the start" stale.
  const reopened = sameSlice ? null : mamState.clearHistoryCompleteIfOldestDropped(
    options.mamStates ?? state.mamQueryStates, roomJid, current, messages, roomTimelineConfig().sameMessage
  )
  return { rooms, messages: nextMessages, windowAtLiveEdge: nextEdge, ...(reopened ? { mamQueryStates: reopened } : {}) }
}

/**
 * Merge a latest-N batch of cached room messages into a room's resident array, returning the
 * partial state update (or `null` when the room is not present): dedupe, sort, keep-newest trim,
 * and refresh the sidebar preview. {@link mergeCachedRoomAround} is the load-around counterpart.
 */
function mergeCachedRoomMessages(
  state: RoomState,
  roomJid: string,
  cachedMessages: RoomMessage[]
): Partial<Pick<RoomState, 'rooms' | 'messages' | 'windowAtLiveEdge' | 'roomMeta' | 'pendingRetractions'>> | null {
  const newRooms = new Map(state.rooms)
  const existing = newRooms.get(roomJid)
  if (!existing) return null

  // Reconcile edit revisions before deduplicating and trimming the window.
  const resident = state.messages.get(roomJid) ?? []
  const { merged: rawMerged } = timeline.latestSlice(
    reconcileCachedCorrections(resident, cachedMessages, getStorageScopeJid()),
    cachedMessages,
    roomTimelineConfig()
  )
  return commitCachedRoomMessages(state, roomJid, rawMerged)
}

/**
 * Merge the cache slice around `anchorRow` so the anchor stays resident, leaving the live edge
 * when the resident bound cuts the newer tail.
 */
function mergeCachedRoomAround(
  state: RoomState,
  roomJid: string,
  cachedMessages: RoomMessage[],
  anchorRow: MessageRowRef,
  contextBefore: number,
  tailTruncated = false
): Partial<Pick<RoomState, 'rooms' | 'messages' | 'windowAtLiveEdge' | 'roomMeta' | 'pendingRetractions'>> | null {
  if (!state.rooms.has(roomJid)) return null
  const resident = withoutRowsPastSlice(state.messages.get(roomJid) ?? [], cachedMessages, tailTruncated)
  const { merged, newestEvicted } = timeline.aroundSlice(
    reconcileCachedCorrections(resident, cachedMessages, getStorageScopeJid()),
    cachedMessages,
    (messages) => findMessageRowIndex(messages, anchorRow),
    contextBefore,
    roomTimelineConfig()
  )
  return commitCachedRoomMessages(state, roomJid, merged, newestEvicted || tailTruncated ? false : undefined)
}

function captureRoomCacheRead(roomJid: string) {
  const scope = captureStorageScope()
  const epoch = roomCacheEpoch
  const entityEpoch = currentRoomEntityEpoch(roomJid)
  const sameAccount = () => scope.isCurrent() && epoch === roomCacheEpoch
  const sameRoom = () => entityEpoch === currentRoomEntityEpoch(roomJid)
  return Object.assign(() => sameAccount() && sameRoom(), {
    discarded: () => sameAccount() && !sameRoom(),
  })
}

function commitCachedRoomMessages(state: RoomState, roomJid: string, rawMerged: RoomMessage[], atLiveEdge?: boolean) {
  const existing = state.rooms.get(roomJid)
  if (!existing) return null

  // XEP-0424: a retraction recorded while this room was unloaded applies here when
  // its target becomes resident, only if it names the target by its archive ID.
  const resolvedRetractions = resolveRoomPendingRetractions(state, roomJid, rawMerged)
  const merged = resolvedRetractions.messages

  // Sidebar preview via the shared policy: only replace when the merged set's
  // newest non-ignored message genuinely supersedes (or heals) the current
  // preview — a deep-history slice (scroll-position restore) must not regress it.
  const current = existing.lastMessage
    ? reconcileCachedCorrections([existing.lastMessage], merged, getStorageScopeJid())[0]
    : undefined
  const { lastMessage } = derivePreviewAfterMerge(current, merged, (msgs) =>
    findLastNonIgnoredMessage(msgs, roomJid, existing.nickToJidCache)
  )

  const written = withRoomMessageWindow(state, roomJid, merged, { roomPatch: { lastMessage }, atLiveEdge })
  if (!written) return null

  // Update metadata with lastMessage for sidebar
  const newMeta = new Map(state.roomMeta)
  const existingMeta = newMeta.get(roomJid)
  if (existingMeta) {
    newMeta.set(roomJid, { ...existingMeta, lastMessage })
  }

  return {
    ...written,
    roomMeta: newMeta,
  }
}

/** Plugs the room window into the shared cache loaders (see shared/cacheLoaders.ts). */
const roomCacheLoaderAdapter: CacheLoaderAdapter<RoomMessage, RoomState> = {
  kind: 'room',
  captureRead: captureRoomCacheRead,
  cacheUnavailable: () => !messageCache.isMessageCacheAvailable(),
  unknown: (state, id) => !state.rooms.has(id),
  residentOf: (state, id) => state.messages.get(id) ?? [],
  timelineConfig: roomTimelineConfig,
  reconcileAround: (resident, cached) => reconcileCachedCorrections(resident, cached, getStorageScopeJid()),
  reconcilePage: (resident, cached) => reconcileCachedCorrections(resident, cached, getStorageScopeJid()),
  mergeLatest: mergeCachedRoomMessages,
  mergeAround: mergeCachedRoomAround,
  commit: commitCachedRoomMessages,
  // The flag is forced true even when the merge changed nothing.
  reachLiveEdge: (state, id, update) => {
    const base = update?.windowAtLiveEdge ?? state.windowAtLiveEdge
    if (base.get(id) === true) return update
    return { ...(update ?? {}), windowAtLiveEdge: new Map(base).set(id, true) }
  },
  parked: (state, id) => timeline.isParkedOffLiveEdge(state.messages.get(id) ?? [], state.windowAtLiveEdge.get(id) !== false),
  beforePublish: flushPendingRoomOccupants,
  isHidden: isSpamModerated,
  failure: (operation, error) => {
    const what = { latest: 'room messages', around: 'room messages around anchor', older: 'older room messages', newer: 'newer room messages' }[operation]
    console.error(`Failed to load ${what} from IndexedDB:`, error)
  },
}

/**
 * Room state interface for Multi-User Chat (MUC) rooms.
 *
 * Manages group chat rooms, occupants, messages, bookmarks, typing indicators,
 * and notification settings. Room data is ephemeral (not persisted) as it's
 * restored from server bookmarks and MAM on reconnect.
 *
 * @remarks
 * Most applications should use the `useRoom` hook instead of accessing this
 * store directly. The hook provides a cleaner API with memoized actions.
 *
 * @example Direct store access (advanced)
 * ```ts
 * import { roomStore } from '@fluux/sdk'
 *
 * // Get all bookmarked rooms
 * const bookmarked = roomStore.getState().bookmarkedRooms()
 *
 * // Subscribe to room updates
 * roomStore.subscribe(
 *   (state) => state.rooms,
 *   (rooms) => console.log('Rooms updated:', rooms.size)
 * )
 *
 * // Get total unread mentions
 * const mentions = roomStore.getState().totalMentionsCount()
 * ```
 *
 * @category Stores
 */
export interface RoomState {
  /** @deprecated Use roomEntities, roomMeta, and roomRuntime for fine-grained subscriptions */
  rooms: Map<string, Room>
  /** Stable room identity - changes on bookmark/join operations */
  roomEntities: Map<string, RoomEntity>
  /** Frequently-changing room state (unread counts, typing, etc.) */
  roomMeta: Map<string, RoomMetadata>
  /** Runtime room data - occupants, messages (rebuilt on join) */
  roomRuntime: Map<string, RoomRuntime>
  /**
   * The resident message window per room: the slice of history currently held
   * in memory. Top-level maps, like `chatStore`'s — the window is not
   * MUC-specific, and a per-room subscriber to occupancy should not re-render
   * when a message lands. `withRoomMessageWindow` is the only writer.
   */
  messages: Map<string, RoomMessage[]>
  /** Newest accepted live arrival per room. Ephemeral and never persisted. */
  lastArrivedMessage: Map<string, RoomMessage>
  /**
   * Whether a room's resident window still holds the newest history, so an
   * incoming live message can be appended. See docs/MAM_CATCHUP.md under
   * "Resident windows away from the live edge" for the transition rules.
   *
   * EPHEMERAL: never persisted. On reload the resident array is rebuilt from the
   * newest window (= live edge), so a stored "scrolled-up" value would wrongly
   * gate live messages.
   *
   * A missing entry means "at the live edge"; only an explicit `false` gates.
   */
  windowAtLiveEdge: Map<string, boolean>
  activeRoomJid: string | null
  // True while activateRoom() is hydrating a room's cache before it becomes active.
  // Lets the UI hold a neutral loading surface during the async gap instead of
  // flashing the "nothing selected" empty state on tab switch.
  activationPending: boolean
  /** Requested room during hydration; never part of persisted room data. */
  activationTarget: string | null
  /** Identity lets observers capture operation guards before either hydration read. */
  pendingActivation: { roomJid: string; targetMessageId?: string | MessageRowRef } | null
  // Easter egg animation state (ephemeral)
  activeAnimation: { roomJid: string; animation: string; senderName?: string } | null
  // Message drafts per room (persisted to localStorage separately)
  drafts: Map<string, string>
  /** Only confirmed public text may be advertised as an ordinary draft. */
  ordinaryDrafts: Set<string>
  // Poll state per room (persisted to localStorage separately)
  // votedPollIds: polls the local user has voted on — safety net when reactions are not yet loaded from MAM
  // dismissedPollIds: polls the user dismissed with X — UI preference
  votedPollIds: Map<string, Set<string>>
  dismissedPollIds: Map<string, Set<string>>
  // MAM query states per room (for rooms with MAM enabled)
  mamQueryStates: Map<string, HistoryQueryState>
  // Persisted history-gap intervals per room (survives reload; drives the gap marker)
  roomGaps: GapMap
  // Persisted contiguous-with-live coverage per room (positive twin of roomGaps;
  // survives fresh sessions and gap closure). A durable live row after a proven
  // empty room archive can establish the first anchor too. See shared/mamCoverage.ts.
  roomCoverage: Map<string, CoverageRecord>
  // Rooms the user has acknowledged as non-anonymous (issue #37) — warn once, not
  // on every reconnect. Persisted to localStorage separately and scoped per account.
  acknowledgedNonAnonymousRooms: Set<string>
  // XEP-0424 retractions whose target was not resident when they arrived (only the
  // ACTIVE room keeps messages in RAM, and a target older than the loaded slice is
  // absent even there). Persisted (scoped, like roomGaps) so the tombstone still
  // lands after a reload; a record clears once its check settles it or a target
  // loads that it names by archive ID. Twin of
  // chatStore.pendingRetractions — see shared/pendingRetractions.ts.
  pendingRetractions: Map<string, PendingRetraction[]>
  // Target message to scroll to after navigation (ephemeral)
  targetMessageId: string | MessageRowRef | null
  // Session-only new-message divider per room (jid -> messageId). Derived at
  // activation from the read pointer; never persisted.
  firstNewMessageMarkers: Map<string, MessageRowRef>
  // Session-only: how many messages sit under each room's divider. Seeded when the divider is
  // placed and incremented by rows reaching the bottom below it; see notifState.DividerCount.
  firstNewMessageCounts: Map<string, notifState.DividerCount>
  /**
   * Monotonic per-room versions incremented whenever `appendLive` places a
   * genuine arrival before the resident timeline's live edge.
   *
   * @remarks
   * Stable public API. The versions are ephemeral and reset with the store.
   */
  interiorPlacementVersions: Map<string, number>
  /**
   * Whether `rooms` holds the account's bookmarked rooms: the session has read
   * its bookmarks, or resumed a stream with the rooms it already had. A fresh
   * start is online, and its roster loaded, before the bookmarks arrive, so a
   * room missing from `rooms` until then may still be on its way.
   *
   * @remarks
   * Ephemeral; it resets with the store on account switch and logout, and
   * stays set through a reconnect, which keeps the rooms it had.
   */
  bookmarksLoaded: boolean

  // Actions
  /**
   * @param resident - the room's initial message window. Defaults to empty:
   *   only the snapshot restore arrives with history already in hand.
   */
  addRoom: (room: Room, resident?: RoomMessage[]) => void
  updateRoom: (roomJid: string, update: Partial<Room>) => void
  removeRoom: (roomJid: string) => void
  setRoomJoined: (roomJid: string, joined: boolean) => void
  /** Reset joined/isJoining for all rooms (called on fresh session after reconnect) */
  markAllRoomsNotJoined: () => void
  /** Record that `rooms` holds the account's bookmarked rooms (see `bookmarksLoaded`). */
  markBookmarksLoaded: () => void
  addOccupant: (roomJid: string, occupant: RoomOccupant) => void
  batchAddOccupants: (roomJid: string, occupants: RoomOccupant[]) => void
  removeOccupant: (roomJid: string, nick: string) => void
  updateOccupantAvatar: (roomJid: string, nick: string, avatar: string | null, avatarHash: string | null, occupantId?: string) => void
  /** Batch variant of updateOccupantAvatar — one state update for N resolved avatars (e.g. after joining a large room) */
  updateOccupantAvatars: (roomJid: string, updates: Array<{ nick?: string; occupantId?: string; avatar: string | null; avatarHash: string | null }>) => void
  setSelfOccupant: (roomJid: string, occupant: RoomOccupant) => void
  mergeRoomMembers: (roomJid: string, members: Array<{ jid: string; nick?: string; affiliation: RoomAffiliation }>, contactAvatarLookup?: (jid: string) => string | null) => void
  /**
   * Apply a single affiliation change to the cached `affiliatedMembers` list (XEP-0045 admin set).
   * owner/admin/member upsert the member; none/outcast remove them. Keeps the occupant
   * sidebar's offline-member list in sync after a change without a full member re-query.
   */
  updateMemberAffiliation: (roomJid: string, userJid: string, affiliation: RoomAffiliation) => void
  getRoom: (roomJid: string) => Room | undefined
  switchAccount: (jid: string | null) => void
  reset: () => void

  // Message actions
  addMessage: (roomJid: string, message: RoomMessage, options?: {
    isLiveArrival?: boolean
    incrementUnread?: boolean
    incrementMentions?: boolean
    /** A delayed message the sender marks as a missed live message, not join-time history: count it unread. */
    treatDelayedAsNew?: boolean
    onAccepted?: () => void
  }) => void
  waitForMessageArrivals: (roomJid: string, discard?: () => void) => Promise<boolean> | undefined
  /**
   * Set one occupant's reactions on the room message `target` names; see {@link RoomMessageTarget}.
   * A received reference string names a message of `audience`, the room unless it came as a whisper.
   */
  updateReactions: (roomJid: string, target: RoomMessageTarget, reactorNick: string, emojis: string[], audience?: RoomAudience) => void
  resolveCorrectionReferences: (roomJid: string, targetId: string, actor: MessageActor) => Promise<CorrectionReferences | null | undefined>
  saveDateLookupPage: (roomJid: string, messages: RoomMessage[], reachesLive: boolean) => Promise<boolean>
  reconcileHistoryMessages: (messages: RoomMessage[], options?: { retractionsOnly?: boolean }) => Promise<RoomMessage[]>
  /** Room-scoped archive lookup for message links, without hydrating a resident window. */
  getMessageByArchiveId: (roomJid: string, stanzaId: string) => Promise<RoomMessage | null>
  getMessageByReference: (roomJid: string, reference: string, additional: readonly RoomMessage[], from: string) => Promise<RoomMessage | null>
  getMessagesBySenderId: (roomJid: string, id: string) => Promise<RoomMessage[] | null>
  /** Persist bounded context without changing live history, previews or read state. */
  saveMessageLinkContext: (roomJid: string, messages: RoomMessage[]) => Promise<boolean>
  updateMessage: (
    roomJid: string,
    selection: RoomMessageTarget,
    updates: Partial<StoredRoomMessage>,
    retractionReference?: string,
    /** The row the caller already resolved: a retraction's target, or the original of our own correction. */
    resolvedTarget?: RoomMessage,
    correctionActor?: MessageActor,
    onCorrectionMissing?: (reason?: 'refused') => void,
    onCorrectionResolved?: (message: StoredRoomMessage, isCurrent: () => boolean) => void
  ) => void
  clearMessageStanzaId: (roomJid: string, stanzaId: string) => void
  getMessage: (roomJid: string, messageId: string) => RoomMessage | undefined
  /**
   * Reconcile a non-active room's unread count against the durable archive
   *: a coverage-gated cursor count from the effective read boundary,
   * plus the transient (`noLocalStore`) overlay, capped at 999 — never a
   * bounded resident/cache slice. Commits only a derivation that is exact for
   * the history it covers; every uncertain case (a pointerless derivation
   * below the shown count, incomplete coverage) leaves the last TRUSTED count
   * untouched rather than writing a provisional one. With a read pointer the
   * committed count is exact. Without one it is a lower bound: the derivation
   * sees history from the floor only, and a higher one replaces unread from
   * before the floor rather than adding to it (see `pointerlessDefers`).
   * Mentions stay on the live `+1` path, but a proven zero unread count
   * clears `mentionsCount` too. Latest-wins across concurrent recounts
   * for the same room.
   *
   * Called after a deferred-decrypt resolves an encrypted room message (the
   * badge it may have provisionally inflated needs reconciling once the
   * message settles), after a forward MAM merge past the floor, after a
   * remote read-marker advance, at cold-start rehydrate, and after any
   * transient-overlay mutation that reports a change.
   *
   * No-op for the active room by default: most triggers are already
   * reconciled for the active room by their own synchronous path
   * (`onMessageReceived`'s live-edge convergence). The one exception
   * is `{ allowActive: true }`: callers that establish new durable counting
   * input while the room is active must opt into the guarded archive
   * derivation.
   */
  recomputeUnreadForRoom: (roomJid: string, options?: { allowActive?: boolean }) => Promise<void>
  /**
   * XEP-0424: apply an incoming retraction, deferring it when its target is not
   * resident. Applies immediately (and writes through to the durable cache) when
   * it names one of the author's messages in the window, a message sent to the
   * room by the archive ID the room gave it or one of its edits; otherwise records
   * it and replays it when a message it names by that archive ID arrives live or
   * loads from the cache. Self-retractions require matching authorship; verified
   * moderation addresses the room's archive id.
   *
   * @param actorJid - Author's full room JID, or the bare room service for moderation.
   * @param actorOccupantId - XEP-0421 occupant-id when advertised; preferred over the nick.
   * @param moderation - Metadata from an already verified room-service moderation event.
   * @param isPrivate - The retraction came as a whisper, so it names one of the author's whispers.
   */
  recordPendingRetraction: (roomJid: string, targetId: string, actorJid: string, actorOccupantId?: string, moderation?: ModerationMetadata, arrival?: object, isPrivate?: boolean) => void
  /**
   * Epoch ms of the room's persisted last-known message (the entity preview),
   * or undefined. Used as a last-resort forward catch-up cursor so a persisted
   * room whose message cache is empty this run still forward-fills its offline
   * gap instead of a `before:''` fetch-latest.
   */
  getRoomLastTimestamp: (roomJid: string) => number | undefined
  markAsRead: (roomJid: string) => void
  /** Esc / mark-all-read: use the resident tail (lastMessage if empty) as a
   *  candidate under `advance` / `hasFloorResolutionEvidence` in `shared/readPointer.ts`.
   *  Zero the counts and drop the divider. The MDS publisher observes
   *  pointer changes through roomMeta. */
  markReadToNewest: (roomJid: string) => void
  /** Bulk vacation-recovery: markReadToNewest for every joined room with unread. */
  markAllRoomsRead: () => void
  setActiveRoom: (roomJid: string | null) => void
  /**
   * Hydrate the room's recent history from the IndexedDB cache, then mark it active.
   *
   * Prefer this over `setActiveRoom` for user-facing activation: only live messages are
   * kept in memory, so activating without hydration renders an empty view (until a manual
   * scroll loads history) and computes the unread marker without historical context.
   * If a newer activation starts while the cache read is in flight, the stale one is dropped.
   * Passing `null` deactivates immediately without touching the cache.
   */
  activateRoom: (roomJid: string | null, targetMessageId?: string | MessageRowRef) => Promise<void>
  getActiveRoomJid: () => string | null
  clearFirstNewMessageId: (roomJid: string) => void
  /** Recompute the session-only "New messages" divider from the current read pointer
   *  for this room. Forward-only and idempotent: repositions the divider to the
   *  first unread message after the pointer when one exists. Never clears an existing divider when
   *  the pointer is at the newest (nothing unread) — that state is kept alive deliberately after a
   *  FAB jump-to-present so the jump-to-last-read pill can offer a return; clearing is owned by the
   *  explicit read-through / mark-read paths. No-op when no divider exists.
   *  Touches nothing but firstNewMessageMarkers.
   *  Only meaningful for the ACTIVE room: deactivation clears its marker and evicts its resident
   *  `messages` window, so the recompute would see an empty array and SILENTLY clear the divider —
   *  callers must only invoke this for the active room. */
  resyncDividerToReadPointer: (roomJid: string) => void
  advanceReadPointer: (roomJid: string, row: MessageRowRef) => void
  /**
   * XEP-0490: apply a remote device's last-displayed marker. Advances
   * the read pointer forward-only. Pending and ordering semantics are owned by
   * the shared `readMarkerSync` resolver.
   */
  applyRemoteDisplayed: (
    roomJid: string,
    stanzaId: string,
    messagesOverride?: RoomMessage[],
  ) => void
  /**
   * XEP-0490: drop a stashed remote marker the archive has proven it no longer
   * holds. Guarded on `stanzaId`; moves no read pointer. See the implementation.
   */
  discardPurgedRemoteDisplayed: (roomJid: string, stanzaId: string) => void
  /** XEP-0490: order the stashed marker against the message cache. Resolves, once applied, to whether the cache holds it. */
  resolvePendingRemoteDisplayedFromCache: (roomJid: string) => Promise<boolean>
  /** XEP-0490: order the stashed marker against its archived row, fetched by id. Stores nothing. */
  placeRemoteDisplayedRow: (roomJid: string, stanzaId: string, row: RoomMessage) => Promise<void>
  /** Whether the coverage record's oldest message is still cached; drops a record whose bottom is gone. */
  verifyRoomCoverageBottom: (roomJid: string) => Promise<boolean>
  pendingArchiveWrite: (roomJid: string) => Promise<boolean> | undefined
  setTyping: (roomJid: string, nick: string, isTyping: boolean) => void

  // Bookmark actions
  /**
   * Record the room's bookmark. `nick` sets the nickname only while Fluux is
   * neither in the room nor joining it; `bookmarkNick` always records the
   * bookmark's own (see Room.bookmarkNick).
   */
  setBookmark: (roomJid: string, bookmark: { name: string; nick: string; bookmarkNick?: string; autojoin?: boolean; password?: string; notifyLevel?: NotifyLevel; extensions?: string[] }) => void
  removeBookmark: (roomJid: string) => void

  // Non-anonymous room acknowledgement (issue #37)
  /** Record that the user accepted joining a room that exposes their real JID (persisted, scoped per account). */
  acknowledgeNonAnonymousRoom: (roomJid: string) => void
  /** Whether the user has already acknowledged this room's real-JID exposure. */
  isNonAnonymousRoomAcknowledged: (roomJid: string) => boolean

  // Notification settings
  setNotifyAll: (roomJid: string, notifyAll: boolean, persistent?: boolean) => void
  setNotifyLevel: (roomJid: string, level: NotifyLevel, persistent?: boolean) => void

  // Easter egg animations
  triggerAnimation: (roomJid: string, animation: string, senderName?: string) => void
  clearAnimation: () => void

  // Draft management
  /** Unclassified restored text must not be marked ordinary without an explicit public edit. */
  setDraft: (roomJid: string, text: string, options?: { ordinary?: boolean }) => void
  getDraft: (roomJid: string) => string
  clearDraft: (roomJid: string) => void

  // Poll state tracking (persisted to localStorage)
  recordPollVote: (roomJid: string, messageId: string) => void
  removePollVote: (roomJid: string, messageId: string) => void
  getVotedPollIds: (roomJid: string) => Set<string>
  dismissPoll: (roomJid: string, messageId: string) => void
  getDismissedPollIds: (roomJid: string) => Set<string>

  /** Room counterpart of {@link ChatState.loadMessagesFromCache}, with the same resident-window policy. */
  loadMessagesFromCache: (roomJid: string, options?: GetMessagesOptions & { peek?: boolean; oldest?: boolean }) => Promise<RoomMessage[]>
  /**
   * Room counterpart of {@link ChatState.loadMessagesAroundFromCache}, preserving the exact
   * anchor row through {@link timeline.aroundSlice}. A cancelled positioning request leaves
   * the resident window unchanged.
   */
  loadMessagesAroundFromCache: (roomJid: string, anchorRow: MessageRowRef, options?: { before?: number; after?: number }, signal?: AbortSignal) => Promise<RoomMessage[]>
  loadOlderMessagesFromCache: (roomJid: string, limit?: number) => Promise<RoomMessage[]>
  /**
   * Mirror of {@link loadOlderMessagesFromCache} for the opposite direction: loads the next-newer
   * cache slice AFTER the resident newest message and appends it, evicting the OLDEST resident
   * messages at the bound (keep-newest) instead of the newest. Used to slide the window back down
   * after a scroll-back has moved it off the live edge. Sets `windowAtLiveEdge = true` when the
   * cache has nothing newer left (the window has reached the tail).
   */
  loadNewerMessagesFromCache: (roomJid: string, limit?: number) => Promise<RoomMessage[]>
  /**
   * Room counterpart of {@link ChatState.recenterToLatest} for the jump-to-latest action.
   * Resolves false when the cache could not be read.
   */
  recenterToLatest: (roomJid: string) => Promise<boolean>
  /** Load only the latest message from cache for sidebar preview (doesn't modify messages array) */
  loadPreviewFromCache: (roomJid: string) => Promise<RoomMessage | null>
  /**
   * Populate sidebar-ordering previews for all bookmarked/joined rooms from the
   * durable IndexedDB cache in a SINGLE batched store write.
   *
   * At launch the room list is rebuilt from bookmarks with no `lastMessage`, so
   * every room sorts at epoch 0 until its per-room preview lands (on join, or the
   * delayed catch-up) - leaving the sidebar mis-ordered and making the active room
   * "jump" to the top once opened. This reads each room's newest cached message in
   * parallel (network-free) and applies all previews at once, so the sidebar
   * re-sorts a single time instead of once per room. Never downgrades a fresher
   * preview, so it is safe alongside the join / catch-up preview paths.
   */
  hydratePreviewsFromCache: () => Promise<void>

  // MAM state management (XEP-0313 for MUC rooms)
  setRoomMAMLoading: (roomJid: string, isLoading: boolean, requestId?: string) => void
  setRoomMAMError: (roomJid: string, error: string | null, requestId?: string) => void
  /**
   * Merge MAM messages into room and update query state.
   * @param roomJid - Room JID
   * @param messages - Messages from MAM query
   * @param page - RSM pagination response
   * @param complete - Whether server indicated query is complete
   * @param direction - Query direction: 'backward' for older history, 'forward' for catching up
   */
  mergeRoomMAMMessages: (
    roomJid: string,
    messages: RoomMessage[],
    page: PageInfo,
    complete: boolean,
    direction: HistoryQueryDirection,
    options?: ArchiveMergeOptions,
  ) => void
  /**
   * Strip a purged archive id from the persisted gap anchor (`startId`),
   * keeping the `start` timestamp so the next catch-up resume uses the
   * timestamp fallback and progresses. Called via the `room:mam-anchor-purged`
   * binding when an `after:`-anchored query hit item-not-found. Only strips a
   * MATCHING id — a gap whose anchor already advanced is left untouched.
   */
  clearRoomGapAnchor: (roomJid: string, purgedStartId: string) => void
  /** Persisted contiguous-with-live coverage record, if any. */
  getRoomCoverage: (roomJid: string) => CoverageRecord | undefined
  /** Drop the coverage record; with `ifBottomId`, only when it matches
   *  `bottomId` (purge-event guard — the anchor is known gone). */
  clearRoomCoverage: (roomJid: string, ifBottomId?: string) => void
  getRoomMAMQueryState: (roomJid: string) => HistoryQueryState
  resetRoomMAMStates: () => void
  /** Update only the lastMessage preview without affecting message history */
  updateLastMessagePreview: (roomJid: string, lastMessage: RoomMessage) => void
  setTargetMessageId: (id: string | MessageRowRef | null) => void

  // Computed
  joinedRooms: () => Room[]
  bookmarkedRooms: () => Room[]
  allRooms: () => Room[] // All rooms (bookmarked or joined)
  /**
   * Sidebar-ordered, section-encoded room JIDs ("<section> <jid>", where section
   * is quick | joined | bookmarked). Subscribe via useShallow so the sidebar list
   * re-renders only when membership / order / section changes — NOT on every
   * message or unread update. Each row subscribes to its own room by JID.
   */
  roomSidebarJids: () => string[]
  quickChatRooms: () => Room[] // All quick chat rooms
  activeRoom: () => Room | undefined
  activeMessages: () => RoomMessage[]
  totalMentionsCount: () => number // Total mentions across all joined rooms
  totalUnreadCount: () => number // Total unread messages across all joined rooms
  totalNotifiableUnreadCount: () => number // Total unread in rooms with notifyAll enabled
  roomsWithUnreadCount: () => number // Number of rooms with unread activity (for dock badge)
  roomTabIndicator: () => 'none' | 'neutral' | 'accent' // Rooms tab dot tone
}

const roomOccupantFlushers = new WeakMap<RoomState['getRoom'], (roomJid: string) => void>()

export function registerRoomOccupantFlusher(getRoom: RoomState['getRoom'], flush: (roomJid: string) => void): () => void {
  roomOccupantFlushers.set(getRoom, flush)
  return () => {
    if (roomOccupantFlushers.get(getRoom) === flush) roomOccupantFlushers.delete(getRoom)
  }
}

function flushPendingRoomOccupants(roomJid: string): void {
  roomOccupantFlushers.get(roomStore.getState().getRoom)?.(roomJid)
}

function createEmptyRoomState(
  draftStorage: Pick<RoomState, 'drafts' | 'ordinaryDrafts'> = { drafts: new Map(), ordinaryDrafts: new Set() },
  votedPollIds: Map<string, Set<string>> = new Map(),
  dismissedPollIds: Map<string, Set<string>> = new Map(),
  roomGaps: GapMap = new Map(),
  acknowledgedNonAnonymousRooms: Set<string> = new Set(),
  roomCoverage: Map<string, CoverageRecord> = new Map(),
  pendingRetractions: Map<string, PendingRetraction[]> = new Map(),
): Pick<RoomState, 'rooms' | 'roomEntities' | 'roomMeta' | 'roomRuntime' | 'messages' | 'lastArrivedMessage' | 'windowAtLiveEdge' | 'activeRoomJid' | 'activationPending' | 'activationTarget' | 'pendingActivation' | 'activeAnimation' | 'drafts' | 'ordinaryDrafts' | 'votedPollIds' | 'dismissedPollIds' | 'mamQueryStates' | 'roomGaps' | 'roomCoverage' | 'acknowledgedNonAnonymousRooms' | 'pendingRetractions' | 'targetMessageId' | 'firstNewMessageMarkers' | 'firstNewMessageCounts' | 'interiorPlacementVersions' | 'bookmarksLoaded'> {
  return {
    rooms: new Map(),
    roomEntities: new Map(),
    roomMeta: new Map(),
    roomRuntime: new Map(),
    messages: new Map(),
    lastArrivedMessage: new Map(),
    windowAtLiveEdge: new Map(),
    activeRoomJid: null,
    activationPending: false,
    activationTarget: null,
    pendingActivation: null,
    activeAnimation: null,
    ...draftStorage,
    votedPollIds,
    dismissedPollIds,
    mamQueryStates: new Map(),
    roomGaps,
    roomCoverage,
    pendingRetractions,
    acknowledgedNonAnonymousRooms,
    targetMessageId: null,
    firstNewMessageMarkers: new Map(),
    firstNewMessageCounts: new Map(),
    interiorPlacementVersions: new Map(),
    bookmarksLoaded: false,
  }
}

export const roomStore = createStore<RoomState>()(
  containSubscriberErrors(subscribeWithSelector((set, get) => ({
  ...createEmptyRoomState(loadDraftsFromStorage(), loadVotedPollsFromStorage(), loadDismissedPollsFromStorage(), loadGapsFromStorage(), loadNonAnonAckFromStorage(), loadCoverageFromStorage(), loadPendingRetractionsFromStorage()), // Restore drafts, poll state, history gaps, coverage, and non-anon acks from localStorage

  addRoom: (room, resident = []) => {
    set((state) => {
      // Split room into entity, metadata, and runtime components
      const entity: RoomEntity = {
        jid: room.jid,
        name: room.name,
        nickname: room.nickname,
        joined: room.joined,
        isJoining: room.isJoining,
        subject: room.subject,
        avatar: room.avatar,
        avatarHash: room.avatarHash,
        avatarFromPresence: room.avatarFromPresence,
        avatarDiscovery: room.avatarDiscovery,
        isBookmarked: room.isBookmarked,
        autojoin: room.autojoin,
        password: room.password,
        bookmarkNick: room.bookmarkNick,
        bookmarkExtensions: room.bookmarkExtensions,
        isQuickChat: room.isQuickChat,
        supportsMAM: room.supportsMAM,
        supportsReactions: room.supportsReactions,
        supportsHats: room.supportsHats,
        supportsModeration: room.supportsModeration,
        isIrcGateway: room.isIrcGateway,
        isNonAnonymous: room.isNonAnonymous,
        omemoEligible: room.omemoEligible,
        isPrivate: room.isPrivate,
        muted: room.muted,
      }
      const existingMeta = state.roomMeta.get(room.jid)
      const restoredReadState = persistedRoomReadState.get(room.jid)
      const occupantIdToNick = room.occupantIdToNick ?? (() => {
        const index = new Map<string, string>()
        for (const occupant of room.occupants?.values() ?? []) {
          if (occupant.occupantId) index.set(occupant.occupantId, occupant.nick)
        }
        return index.size > 0 ? index : undefined
      })()
      const meta: RoomMetadata = {
        unreadCount: room.unreadCount,
        mentionsCount: room.mentionsCount,
        typingUsers: room.typingUsers,
        notifyAll: room.notifyAll,
        notifyAllPersistent: room.notifyAllPersistent,
        notifyOff: room.notifyOff,
        notifyOffPersistent: room.notifyOffPersistent,
        ...resolveRoomReadPosition(existingMeta, room, restoredReadState),
        // Written ONCE, when the room enters our world, and never again — that
        // is what makes it a lifecycle fact rather than a second read position.
        // addRoom runs again on rejoin and on bookmark reload, and it runs again
        // on every app start, so both the in-memory value and the persisted one
        // outrank a fresh stamp: a floor that moved would silently bury whatever
        // arrived while we were away.
        historyFloor: existingMeta?.historyFloor ?? restoredReadState?.historyFloor ?? new Date(),
        lastMessage: resident.length > 0 ? findLastNonIgnoredMessage(resident, room.jid, room.nickToJidCache) : undefined,
        lastInteractedAt: room.lastInteractedAt,
      }
      const runtime: RoomRuntime = {
        occupants: room.occupants,
        nickToJidCache: room.nickToJidCache,
        occupantIdToJidCache: room.occupantIdToJidCache,
        occupantIdToNick,
        occupantIdToAvatarCache: room.occupantIdToAvatarCache,
        selfOccupant: room.selfOccupant,
      }

      const newRooms = new Map(state.rooms)
      // Keep the combined mirror coherent with the read position resolved above
      // — several call sites still read `rooms` as the fallback for these
      // fields, and an incoming Room carries none of them.
      newRooms.set(room.jid, {
        ...room,
        ...(occupantIdToNick && { occupantIdToNick }),
        readPointer: meta.readPointer,
        historyFloor: meta.historyFloor,
      })

      const newEntities = new Map(state.roomEntities)
      newEntities.set(room.jid, entity)

      const newMeta = new Map(state.roomMeta)
      newMeta.set(room.jid, meta)

      const newRuntime = new Map(state.roomRuntime)
      newRuntime.set(room.jid, runtime)

      // Seed the window from the incoming Room. An upsert always lands the
      // newest slice, so it is at the live edge by construction; the map's
      // convention is that absent means edge, so only a room arriving with an
      // explicit `false` records anything.
      const newMessages = new Map(state.messages)
      newMessages.set(room.jid, resident)

      // Creation stamps the history floor, so the durable copy is written here
      // too — a room joined and never opened still gets its floor recorded.
      persistRoomReadState(newMeta)

      return {
        rooms: newRooms,
        roomEntities: newEntities,
        roomMeta: newMeta,
        roomRuntime: newRuntime,
        messages: newMessages,
        ...(!room.joined && { mamQueryStates: clearEmptyRoomArchiveProof(state.mamQueryStates, room.jid) }),
      }
    })
  },

  updateRoom: (roomJid, update) => {
    set((state) => commitRoomUpdate(state, roomJid, update) ?? state)
  },

  removeRoom: (roomJid) => {
    clearMessageIngressVersions('room', roomJid)
    // Delete messages from IndexedDB (non-blocking)
    void messageCache.deleteConversationMessages('room', roomJid)
    // The search index keeps its own copy of every body: drop it too, or
    // search keeps finding the removed room's text.
    void searchIndex.removeConversation('room', roomJid)
      .catch(error => logWarn(`Failed to purge search index for room: ${String(error)}`))
    // The durable cursors describe messages that no longer exist: drop them
    // with the cache, and invalidate in-flight deferred commits so one can't
    // resurrect an entry for the removed room.
    invalidateRoomEntity(roomJid)

    set((state) => {
      const newRooms = new Map(state.rooms)
      newRooms.delete(roomJid)

      const newEntities = new Map(state.roomEntities)
      newEntities.delete(roomJid)

      const newMeta = new Map(state.roomMeta)
      newMeta.delete(roomJid)

      const newRuntime = new Map(state.roomRuntime)
      newRuntime.delete(roomJid)

      const newMessages = new Map(state.messages)
      newMessages.delete(roomJid)

      const newLastArrivedMessage = new Map(state.lastArrivedMessage)
      newLastArrivedMessage.delete(roomJid)

      const newLiveEdge = new Map(state.windowAtLiveEdge)
      newLiveEdge.delete(roomJid)

      const out: Partial<RoomState> = {
        rooms: newRooms,
        roomEntities: newEntities,
        roomMeta: newMeta,
        roomRuntime: newRuntime,
        messages: newMessages,
        lastArrivedMessage: newLastArrivedMessage,
        windowAtLiveEdge: newLiveEdge,
        mamQueryStates: clearEmptyRoomArchiveProof(state.mamQueryStates, roomJid),
        ...cancelRoomActivation(state, roomJid),
      }
      if (state.roomGaps.has(roomJid)) {
        const newGaps = new Map(state.roomGaps)
        newGaps.delete(roomJid)
        saveGapsToStorage(newGaps)
        out.roomGaps = newGaps
      }
      if (state.roomCoverage.has(roomJid)) {
        const newCoverage = new Map(state.roomCoverage)
        newCoverage.delete(roomJid)
        saveCoverageToStorage(newCoverage)
        out.roomCoverage = newCoverage
      }
      // The read position describes messages that no longer exist. This is the
      // ONLY place a persisted row is dropped — saves elsewhere never prune, so
      // that a room whose bookmark has not loaded yet keeps its state.
      if (persistedRoomReadState.delete(roomJid)) {
        saveRoomReadState(persistedRoomReadState)
      }
      return out
    })
  },

  setRoomJoined: (roomJid, joined) => {
    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      // DON'T set lastInteractedAt on join - only setActiveRoom (user clicking) should set it.
      // MUC history messages arrive before the join confirmation, so the resident window may
      // contain history whose timestamps don't reflect actual user interaction.
      // Leaving lastInteractedAt undefined lets allRooms() fall back to lastMessage.timestamp
      // (populated by MAM preview), which correctly reflects each room's latest activity.
      const updatedRoom = {
        ...existing,
        joined,
        // Clear isJoining flag when join completes (success or failure)
        isJoining: false,
        // Reset counts and session-only notifyAll when leaving (joined = false)
        unreadCount: joined ? existing.unreadCount : 0,
        mentionsCount: joined ? existing.mentionsCount : 0,
        notifyAll: joined ? existing.notifyAll : undefined,
        notifyOff: joined ? existing.notifyOff : undefined,
      }
      newRooms.set(roomJid, updatedRoom)

      // Update entity (joined, isJoining)
      const newEntities = new Map(state.roomEntities)
      const existingEntity = newEntities.get(roomJid)
      if (existingEntity) {
        newEntities.set(roomJid, { ...existingEntity, joined, isJoining: false })
      }

      // Update metadata (unreadCount, mentionsCount, notifyAll)
      const newMeta = new Map(state.roomMeta)
      const existingMeta = newMeta.get(roomJid)
      if (existingMeta) {
        newMeta.set(roomJid, {
          ...existingMeta,
          unreadCount: joined ? existingMeta.unreadCount : 0,
          mentionsCount: joined ? existingMeta.mentionsCount : 0,
          notifyAll: joined ? existingMeta.notifyAll : undefined,
          notifyOff: joined ? existingMeta.notifyOff : undefined,
        })
      }

      return { rooms: newRooms, roomEntities: newEntities, roomMeta: newMeta,
        ...(!joined ? { mamQueryStates: clearEmptyRoomArchiveProof(state.mamQueryStates, roomJid) } : {}) }
    })
  },

  markAllRoomsNotJoined: () => {
    set((state) => {
      const newRooms = new Map(state.rooms)
      const newEntities = new Map(state.roomEntities)

      for (const [jid, room] of newRooms) {
        if (room.joined || room.isJoining) {
          newRooms.set(jid, { ...room, joined: false, isJoining: false })
        }
      }
      for (const [jid, entity] of newEntities) {
        if (entity.joined || entity.isJoining) {
          newEntities.set(jid, { ...entity, joined: false, isJoining: false })
        }
      }

      let mamQueryStates = state.mamQueryStates
      for (const jid of mamQueryStates.keys()) mamQueryStates = clearEmptyRoomArchiveProof(mamQueryStates, jid)
      return { rooms: newRooms, roomEntities: newEntities, mamQueryStates }
    })
  },

  markBookmarksLoaded: () => {
    if (!get().bookmarksLoaded) set({ bookmarksLoaded: true })
  },

  addOccupant: (roomJid, occupant) => {
    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      const newOccupants = new Map(existing.occupants)
      const previousAtNick = existing.occupants.get(occupant.nick)
      const merged = preserveOccupantAvatar(previousAtNick, occupant)
      newOccupants.set(merged.nick, merged)

      let occupantIdToNick = existing.occupantIdToNick
      const previousIdNeedsRemoval = previousAtNick?.occupantId
        && previousAtNick.occupantId !== merged.occupantId
        && occupantIdToNick?.get(previousAtNick.occupantId) === previousAtNick.nick
      const currentIdNeedsUpdate = merged.occupantId
        && occupantIdToNick?.get(merged.occupantId) !== merged.nick
      if (previousIdNeedsRemoval || currentIdNeedsUpdate) {
        occupantIdToNick = new Map(occupantIdToNick || [])
        if (previousIdNeedsRemoval) occupantIdToNick.delete(previousAtNick.occupantId!)
        if (merged.occupantId) occupantIdToNick.set(merged.occupantId, merged.nick)
      }

      // Update nick→jid cache for non-anonymous rooms (when real JID is visible)
      let nickToJidCache = existing.nickToJidCache
      if (merged.jid) {
        nickToJidCache = new Map(nickToJidCache || [])
        nickToJidCache.set(merged.nick, getBareJid(merged.jid))
      }
      let occupantIdToJidCache = existing.occupantIdToJidCache
      if (merged.occupantId && merged.jid) {
        occupantIdToJidCache = new Map(occupantIdToJidCache || [])
        occupantIdToJidCache.set(merged.occupantId, getBareJid(merged.jid))
      }

      // Update nick→avatar cache if occupant has avatar
      let nickToAvatarCache = existing.nickToAvatarCache
      if (merged.avatar) {
        nickToAvatarCache = new Map(nickToAvatarCache || [])
        nickToAvatarCache.set(merged.nick, merged.avatar)
      }
      let occupantIdToAvatarCache = existing.occupantIdToAvatarCache
      if (merged.occupantId && merged.avatar) {
        occupantIdToAvatarCache = new Map(occupantIdToAvatarCache || [])
        occupantIdToAvatarCache.set(merged.occupantId, merged.avatar)
      }

      newRooms.set(roomJid, {
        ...existing,
        occupants: newOccupants,
        nickToJidCache,
        occupantIdToJidCache,
        occupantIdToNick,
        nickToAvatarCache,
        occupantIdToAvatarCache,
      })

      // Update runtime
      const newRuntime = new Map(state.roomRuntime)
      const existingRuntime = newRuntime.get(roomJid)
      if (existingRuntime) {
        newRuntime.set(roomJid, {
          ...existingRuntime,
          occupants: newOccupants,
          nickToJidCache,
          occupantIdToJidCache,
          occupantIdToNick,
          nickToAvatarCache,
          occupantIdToAvatarCache,
        })
      }

      return { rooms: newRooms, roomRuntime: newRuntime }
    })
  },

  batchAddOccupants: (roomJid, occupants) => {
    if (occupants.length === 0) return

    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      const newOccupants = new Map(existing.occupants)
      let nickToJidCache = existing.nickToJidCache
      let occupantIdToJidCache = existing.occupantIdToJidCache
      let occupantIdToNick = existing.occupantIdToNick
      let nickToAvatarCache = existing.nickToAvatarCache
      let occupantIdToAvatarCache = existing.occupantIdToAvatarCache

      // Add all occupants in a single update
      for (const occupant of occupants) {
        const previousAtNick = newOccupants.get(occupant.nick)
        const merged = preserveOccupantAvatar(previousAtNick, occupant)
        newOccupants.set(merged.nick, merged)

        const previousIdNeedsRemoval = previousAtNick?.occupantId
          && previousAtNick.occupantId !== merged.occupantId
          && occupantIdToNick?.get(previousAtNick.occupantId) === previousAtNick.nick
        const currentIdNeedsUpdate = merged.occupantId
          && occupantIdToNick?.get(merged.occupantId) !== merged.nick
        if (previousIdNeedsRemoval || currentIdNeedsUpdate) {
          if (!occupantIdToNick || occupantIdToNick === existing.occupantIdToNick) {
            occupantIdToNick = new Map(occupantIdToNick || [])
          }
          if (previousIdNeedsRemoval) occupantIdToNick.delete(previousAtNick.occupantId!)
          if (merged.occupantId) occupantIdToNick.set(merged.occupantId, merged.nick)
        }

        // Update nick→jid cache for non-anonymous rooms
        if (merged.jid) {
          if (!nickToJidCache || nickToJidCache === existing.nickToJidCache) {
            nickToJidCache = new Map(nickToJidCache || [])
          }
          nickToJidCache.set(merged.nick, getBareJid(merged.jid))
        }
        if (merged.occupantId && merged.jid) {
          if (!occupantIdToJidCache || occupantIdToJidCache === existing.occupantIdToJidCache) {
            occupantIdToJidCache = new Map(occupantIdToJidCache || [])
          }
          occupantIdToJidCache.set(merged.occupantId, getBareJid(merged.jid))
        }

        // Update nick→avatar cache
        if (merged.avatar) {
          if (!nickToAvatarCache || nickToAvatarCache === existing.nickToAvatarCache) {
            nickToAvatarCache = new Map(nickToAvatarCache || [])
          }
          nickToAvatarCache.set(merged.nick, merged.avatar)
        }
        if (merged.occupantId && merged.avatar) {
          if (!occupantIdToAvatarCache || occupantIdToAvatarCache === existing.occupantIdToAvatarCache) {
            occupantIdToAvatarCache = new Map(occupantIdToAvatarCache || [])
          }
          occupantIdToAvatarCache.set(merged.occupantId, merged.avatar)
        }
      }

      newRooms.set(roomJid, {
        ...existing,
        occupants: newOccupants,
        nickToJidCache,
        occupantIdToJidCache,
        occupantIdToNick,
        nickToAvatarCache,
        occupantIdToAvatarCache,
      })

      // Update runtime
      const newRuntime = new Map(state.roomRuntime)
      const existingRuntime = newRuntime.get(roomJid)
      if (existingRuntime) {
        newRuntime.set(roomJid, {
          ...existingRuntime,
          occupants: newOccupants,
          nickToJidCache,
          occupantIdToJidCache,
          occupantIdToNick,
          nickToAvatarCache,
          occupantIdToAvatarCache,
        })
      }

      return { rooms: newRooms, roomRuntime: newRuntime }
    })
  },

  removeOccupant: (roomJid, nick) => {
    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      const leavingOccupant = existing.occupants.get(nick)
      const newOccupants = new Map(existing.occupants)
      newOccupants.delete(nick)
      let occupantIdToNick = existing.occupantIdToNick
      if (
        leavingOccupant?.occupantId
        && occupantIdToNick?.get(leavingOccupant.occupantId) === nick
      ) {
        occupantIdToNick = new Map(occupantIdToNick)
        occupantIdToNick.delete(leavingOccupant.occupantId)
      }
      // Also remove from typing users when they leave
      const newTypingUsers = new Set(existing.typingUsers)
      newTypingUsers.delete(nick)
      newRooms.set(roomJid, {
        ...existing,
        occupants: newOccupants,
        occupantIdToNick,
        typingUsers: newTypingUsers,
      })

      // Update runtime (occupants)
      const newRuntime = new Map(state.roomRuntime)
      const existingRuntime = newRuntime.get(roomJid)
      if (existingRuntime) {
        newRuntime.set(roomJid, { ...existingRuntime, occupants: newOccupants, occupantIdToNick })
      }

      // Update metadata (typingUsers)
      const newMeta = new Map(state.roomMeta)
      const existingMeta = newMeta.get(roomJid)
      if (existingMeta) {
        newMeta.set(roomJid, { ...existingMeta, typingUsers: newTypingUsers })
      }

      return { rooms: newRooms, roomRuntime: newRuntime, roomMeta: newMeta }
    })
  },

  updateOccupantAvatar: (roomJid, nick, avatar, avatarHash, occupantId) => {
    get().updateOccupantAvatars(roomJid, [{ nick, occupantId, avatar, avatarHash }])
  },

  updateOccupantAvatars: (roomJid, updates) => {
    set((state) => {
      const existing = state.rooms.get(roomJid)
      if (!existing) return state

      let newOccupants: Map<string, RoomOccupant> | null = null
      // Update nick→avatar cache so avatars persist after occupants leave
      let nickToAvatarCache = existing.nickToAvatarCache
      // Stable XEP-0421 cache survives nick changes and can be hydrated for
      // occupants who are already offline when the room is joined.
      let occupantIdToAvatarCache = existing.occupantIdToAvatarCache
      let cacheChanged = false

      for (const { nick, occupantId, avatar, avatarHash } of updates) {
        const occupantAtNick = nick
          ? (newOccupants ?? existing.occupants).get(nick)
          : undefined
        // An async avatar fetch may finish after the old occupant left and a
        // different person recycled the nick. Never write the old avatar into
        // that new live occupant.
        const occupant = occupantId && occupantAtNick?.occupantId
          && occupantAtNick.occupantId !== occupantId
          ? undefined
          : occupantAtNick
        const stableOccupantId = occupantId ?? occupant?.occupantId

        if (occupant && nick) {
          if (!newOccupants) newOccupants = new Map(existing.occupants)
          newOccupants.set(nick, {
            ...occupant,
            avatar: avatar ?? undefined,
            avatarHash: avatarHash ?? undefined,
          })
        }

        if (avatar && nick && (occupant || !occupantId)) {
          if (!nickToAvatarCache || nickToAvatarCache === existing.nickToAvatarCache) {
            nickToAvatarCache = new Map(nickToAvatarCache || [])
          }
          nickToAvatarCache.set(nick, avatar)
          cacheChanged = true
        }

        if (stableOccupantId) {
          if (!occupantIdToAvatarCache || occupantIdToAvatarCache === existing.occupantIdToAvatarCache) {
            occupantIdToAvatarCache = new Map(occupantIdToAvatarCache || [])
          }
          if (avatar) {
            occupantIdToAvatarCache.set(stableOccupantId, avatar)
          } else {
            occupantIdToAvatarCache.delete(stableOccupantId)
          }
          cacheChanged = true
        }
      }

      if (!newOccupants && !cacheChanged) return state

      const newRooms = new Map(state.rooms)
      newRooms.set(roomJid, {
        ...existing,
        occupants: newOccupants ?? existing.occupants,
        nickToAvatarCache,
        occupantIdToAvatarCache,
      })

      // Update runtime (occupants + avatar cache)
      const newRuntime = new Map(state.roomRuntime)
      const existingRuntime = newRuntime.get(roomJid)
      if (existingRuntime) {
        newRuntime.set(roomJid, {
          ...existingRuntime,
          occupants: newOccupants ?? existingRuntime.occupants,
          nickToAvatarCache,
          occupantIdToAvatarCache,
        })
      }

      return { rooms: newRooms, roomRuntime: newRuntime }
    })
  },

  setSelfOccupant: (roomJid, occupant) => {
    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      // Update nickname with server-reflected value to ensure message comparison works
      // The server may normalize the nickname (e.g., case changes), so we use what it sends back
      newRooms.set(roomJid, { ...existing, selfOccupant: occupant, nickname: occupant.nick })

      // Update entities (includes nickname)
      const newEntities = new Map(state.roomEntities)
      const existingEntity = newEntities.get(roomJid)
      if (existingEntity) {
        newEntities.set(roomJid, { ...existingEntity, nickname: occupant.nick })
      }

      // Update runtime
      const newRuntime = new Map(state.roomRuntime)
      const existingRuntime = newRuntime.get(roomJid)
      if (existingRuntime) {
        newRuntime.set(roomJid, { ...existingRuntime, selfOccupant: occupant })
      }

      return { rooms: newRooms, roomEntities: newEntities, roomRuntime: newRuntime }
    })
  },

  mergeRoomMembers: (roomJid, members, contactAvatarLookup) => {
    if (members.length === 0) return

    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      // Build updated caches with member data
      let nickToJidCache = existing.nickToJidCache
      let nickToAvatarCache = existing.nickToAvatarCache
      let cacheChanged = false

      for (const member of members) {
        if (member.nick) {
          // Only add if nick is not already mapped (online occupant data takes precedence)
          if (!nickToJidCache?.has(member.nick)) {
            if (!cacheChanged) {
              nickToJidCache = new Map(nickToJidCache || [])
              nickToAvatarCache = new Map(nickToAvatarCache || [])
              cacheChanged = true
            }
            nickToJidCache!.set(member.nick, member.jid)

            // Populate avatar cache from roster contact if available
            if (contactAvatarLookup) {
              const avatar = contactAvatarLookup(member.jid)
              if (avatar && !nickToAvatarCache!.has(member.nick)) {
                nickToAvatarCache!.set(member.nick, avatar)
              }
            }
          }
        }
      }

      const updatedRoom = {
        ...existing,
        affiliatedMembers: members,
        ...(cacheChanged && { nickToJidCache, nickToAvatarCache }),
      }
      newRooms.set(roomJid, updatedRoom)

      // Update runtime
      const newRuntime = new Map(state.roomRuntime)
      const existingRuntime = newRuntime.get(roomJid)
      if (existingRuntime) {
        newRuntime.set(roomJid, {
          ...existingRuntime,
          affiliatedMembers: members,
          ...(cacheChanged && { nickToJidCache, nickToAvatarCache }),
        })
      }

      return { rooms: newRooms, roomRuntime: newRuntime }
    })
  },

  updateMemberAffiliation: (roomJid, userJid, affiliation) => {
    set((state) => {
      const existing = state.rooms.get(roomJid)
      if (!existing) return state

      const current = existing.affiliatedMembers ?? []
      // owner/admin/member are the tiers shown as offline members; none/outcast are not.
      const isAffiliated =
        affiliation === 'owner' || affiliation === 'admin' || affiliation === 'member'

      let next: RoomMember[]
      if (isAffiliated) {
        const idx = current.findIndex((m) => m.jid === userJid)
        if (idx >= 0) {
          if (current[idx].affiliation === affiliation) return state // no change
          next = current.map((m) => (m.jid === userJid ? { ...m, affiliation } : m))
        } else {
          next = [...current, { jid: userJid, affiliation }]
        }
      } else {
        next = current.filter((m) => m.jid !== userJid)
        if (next.length === current.length) return state // nothing to remove
      }

      const newRooms = new Map(state.rooms)
      newRooms.set(roomJid, { ...existing, affiliatedMembers: next })

      const newRuntime = new Map(state.roomRuntime)
      const existingRuntime = newRuntime.get(roomJid)
      if (existingRuntime) {
        newRuntime.set(roomJid, { ...existingRuntime, affiliatedMembers: next })
      }

      return { rooms: newRooms, roomRuntime: newRuntime }
    })
  },

  getRoom: (roomJid) => get().rooms.get(roomJid),

  switchAccount: (jid) => {
    clearMessageIngressVersions('room')
    // Freshness on an immediate return: without this, a fast A -> B -> A runs
    // loadRoomReadState(A) against a blob predating A's last mutations, and
    // that stale load becomes the live state.
    flushThrottledStorage()
    cancelRoomPendingRecovery()
    // The account switch must not reuse another account's structural baseline.
    forgetAllDurableMapBaselines()
    // In-flight archive-save gates belong to the previous account; their
    // deferred commits must not land in the new account's maps.
    roomArchiveSaves.clear()
    roomMessageArrivals.clear()
    roomReactionTurns.clear()
    roomCacheEpoch++
    roomEntityEpoch.clear()
    roomReadTracker.resetForAccountSwitch()
    // Read state is folded into roomMeta by addRoom, not held in the state
    // object — reload the account's rows so the rooms this account is about to
    // add find theirs.
    persistedRoomReadState = loadRoomReadState(jid)
    set(createEmptyRoomState(loadDraftsFromStorage(jid), loadVotedPollsFromStorage(jid), loadDismissedPollsFromStorage(jid), loadGapsFromStorage(jid), loadNonAnonAckFromStorage(jid), loadCoverageFromStorage(jid), loadPendingRetractionsFromStorage(jid)))
  },

  reset: () => {
    clearMessageIngressVersions('room')
    // In-flight archive-save gates from the old session must not commit
    // cursors into the fresh state.
    roomArchiveSaves.clear()
    roomMessageArrivals.clear()
    roomReactionTurns.clear()
    roomCacheEpoch++
    roomEntityEpoch.clear()
    roomReadTracker.resetForLogout()
    cancelRoomPendingRecovery()
    // Note: We don't clear IndexedDB on reset - room messages are valuable cache
    // They will be cleared when rooms are explicitly removed or user logs out
    // (The connection store's reset handles full logout cleanup via clearAllMessages)
    // Clear persisted room drafts and poll state on logout.
    //
    // Cancel BEFORE removing. Unlike chatStore, nothing after this re-triggers
    // these helper writes, so a pending thunk would resurrect logged-out data.
    for (const key of [
      getRoomDraftsStorageKey(),
      getRoomVotedPollsStorageKey(),
      getRoomDismissedPollsStorageKey(),
      getRoomGapsStorageKey(),
      getRoomCoverageStorageKey(),
      getRoomNonAnonAckStorageKey(),
    ]) {
      // `cancelDurableMaps` for every key: it is `cancel` plus the structural
      // baseline, and the gap/coverage baselines describe exactly the write
      // being cancelled here. Keeping one would let a formation after a
      // re-login compare equal to a state that was never persisted and skip
      // its flush (durableMapPersist). A no-op for the keys that have none.
      cancelDurableMaps(key)
      localStorage.removeItem(key)
    }
    // Logout forgets read positions for rooms exactly as chatStore.reset()
    // forgets them for 1:1 conversations (it drops the whole chat storage key,
    // pointers included) — one kind of conversation must not outlive the other.
    persistedRoomReadState = new Map()
    clearRoomReadState()
    set(createEmptyRoomState())
  },

  // Message actions
  addMessage: async (roomJid, message, options = {}) => {
    const recover = holdInboundRecovery(message)
    const { isLiveArrival = true, incrementUnread = true, incrementMentions = false, treatDelayedAsNew = false } = options

    // Get room to check if it's a Quick Chat (transient history)
    const room = get().rooms.get(roomJid)

    // Quick Chat rooms are transient: keep their messages in memory only
    let incoming: StoredRoomMessage = room?.isQuickChat
      ? { ...message, noLocalStore: true }
      : message

    const previous = roomMessageArrivals.get(roomJid)
    const readsCache = !isNoLocalStore(incoming) && messageCache.isMessageCacheAvailable()
    const needsCache = incoming.isDelayed && readsCache
    const accountScope = getStorageScopeJid()
    const hydrateLedger = recover && readsCache && !isRetractionLedgerReady(accountScope)
    let heldInArchive = false
    if (previous || needsCache || hydrateLedger) {
      const isCurrent = captureRoomCacheRead(roomJid)
      let finish!: () => void
      const pending = new Promise<void>(resolve => { finish = resolve })
      roomMessageArrivals.set(roomJid, pending)
      try {
        if (previous) await previous
        if (!isCurrent()) {
          if (isCurrent.discarded()) recover?.()
          return
        }
        if (hydrateLedger && !await ensureRetractionLedgerForArrival(accountScope)) {
          if (isCurrent.discarded()) recover?.()
          return
        }
        if (needsCache) incoming = (await get().reconcileHistoryMessages([incoming], { retractionsOnly: true }))[0]
        // A delayed copy of a message the archive already holds was counted, or
        // read, when that copy arrived. The resident window cannot show this once
        // the copy left memory, so only the archive can keep it from counting twice.
        // Only a copy that would count needs the lookup: an own-server resend, or
        // one reconciliation made a first delivery because it repeats a live row.
        if (needsCache && incrementUnread && (treatDelayedAsNew || !incoming.isDelayed)) {
          heldInArchive = (await messageCache.findMessageCopies('room', roomJid, incoming)).length > 0
        }
        if (!isCurrent()) {
          if (isCurrent.discarded()) recover?.()
          return
        }
      } catch {
        if (isCurrent.discarded()) recover?.()
        else if (isCurrent()) logWarn('Room replay reconciliation failed')
        return
      } finally {
        if (roomMessageArrivals.get(roomJid) === pending) roomMessageArrivals.delete(roomJid)
        finish()
      }
    }
    options.onAccepted?.()
    flushPendingRoomOccupants(roomJid)
    // A copy attaches to at most one held row (docs/MESSAGE_IDENTIFIERS.md §3):
    // resolve it once, take that row's archive ids and delivery evidence, and only
    // then let the pending and ledger retraction checks below judge it as the
    // message the client first received rather than as the channel it came by.
    const scope = roomScope(roomJid)
    // A logical match shares an identity key, so only those held rows are candidates.
    const held = selectRoomMergeTargets(scope, incoming, timeline.findResidentsSharingIdentity(get().messages.get(roomJid) ?? [], incoming, getRoomMessageKeys).filter((current) =>
      roomStanzaIdsMergeable(incoming, current) && sameLogicalMessage(scope, incoming, current)))[0]
    if (held) incoming = adoptDeliveryEvidence(backfillRoomStanzaId(incoming, held), held)

    // XEP-0424: a retraction can outrun its target (live retraction against a
    // non-resident message, out-of-order delivery). Tombstone BEFORE the save
    // below so it persists the tombstone — patching afterwards would race it.
    const arrival = resolveRoomPendingRetractions(get(), roomJid, [incoming], { persist: false })
    const messageToAdd = messageCache.reconcileRoomRetraction(arrival.messages[0])

    // The read tracker records an arrival the reader has not seen in its transient overlay:
    // until the cache write commits — and for a message never stored locally, for good — the
    // overlay is the only place it is counted. A room row is named by the message, because a
    // reused nick puts two rows under one id. `incrementUnread: false` (MUC.ts's nick-change
    // system message) keeps such an arrival out of the overlay too.
    const arrivalNote = roomReadTracker.beginArrival(
      roomJid,
      messageToAdd,
      { isActive: get().activeRoomJid === roomJid, windowVisible: connectionStore.getState().windowVisible },
      { increment: incrementUnread && !heldInArchive, diagnosticKey: badgeMessageKey(message), treatDelayedAsNew },
    )
    let acceptedMessage = false
    let duplicate: StoredRoomMessage | undefined

    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      // Shared timeline machine: dedupe (XEP-0359 keys), archive-id backfill
      // on duplicate reflected/archived echoes, live-edge gating (a slid
      // window gates the append so a fresh message never splices after an OLD
      // one), and window trim. Gated messages are still persisted to
      // IndexedDB (above) and the preview/unread updates below still run;
      // they reload on jump-to-latest.
      const atLiveEdge = state.windowAtLiveEdge.get(roomJid) !== false
      const resident = state.messages.get(roomJid) ?? []
      const appendObservation: timeline.AppendLiveObservation = {}
      const append = timeline.appendLive(
        resident,
        messageToAdd,
        atLiveEdge,
        roomTimelineConfig(),
        appendObservation
      )

      if (append.kind === 'duplicate-unchanged') {
        duplicate = append.matched
        return state
      }
      if (append.kind === 'duplicate-backfilled') {
        duplicate = append.patched[0]
        // The archive ids and replay positions must survive a reload.
        for (const p of append.patched) {
          void messageCache.updateMessage(
            'room', roomJid,
            p.id,
            { ...(p.stanzaId && { stanzaId: p.stanzaId }), localRowRef: p.localRowRef, occupantId: p.occupantId,
              ...(p.originId && { originId: p.originId }),
              ...(p.joinHistoryOrder && { joinHistoryOrder: p.joinHistoryOrder }),
              ...(p.isRetracted && { isRetracted: true, retractedAt: p.retractedAt, ...moderationMetadata(p) }) },
            p.from,
            undefined,
            p,
          )
        }
        const backfilled = withRoomMessageWindow(state, roomJid, append.messages)
        if (!backfilled) return state
        if (!messageToAdd.joinHistoryOrder) return backfilled
        const meta = state.roomMeta.get(roomJid)
        const pointer = meta?.readPointer
        const readPointer = pointer && refreshRoomReplayPointer(pointer, append.messages)
        const patch: Partial<Room> = {}
        if (readPointer !== pointer) patch.readPointer = readPointer
        const heldPreview = meta?.lastMessage ?? existing.lastMessage
        if (atLiveEdge && heldPreview && +heldPreview.timestamp === +messageToAdd.timestamp) {
          const preview = findLastNonIgnoredMessage(append.messages, roomJid, existing.nickToJidCache)
          if (preview && +preview.timestamp === +heldPreview.timestamp && preview !== heldPreview) patch.lastMessage = preview
        }
        return { ...backfilled, ...commitRoomUpdate({ ...state, ...backfilled }, roomJid, patch) }
      }
      acceptedMessage = true

      const lastArrivedMessage = isLiveArrival
        ? new Map(state.lastArrivedMessage).set(roomJid, messageToAdd)
        : state.lastArrivedMessage

      // The appended set is also the basis for the newest-message preview even
      // when the append was gated (the preview must still advance to the
      // incoming message after the window slid off the live edge).
      const appendedMessages = append.kind === 'appended' ? append.messages : [...resident, messageToAdd]
      const newMessages = append.kind === 'appended' ? append.messages : resident
      const interiorPlacementPatch = appendObservation.placement === 'interior'
        ? {
            interiorPlacementVersions: new Map(state.interiorPlacementVersions).set(
              roomJid,
              (state.interiorPlacementVersions.get(roomJid) ?? 0) + 1
            ),
          }
        : {}

      // Delegate notification state to pure function
      const isActive = state.activeRoomJid === roomJid
      const windowVisible = connectionStore.getState().windowVisible
      const existingMeta = state.roomMeta.get(roomJid)
      const read = roomReadTracker.arrivalCounts(arrivalNote, messageToAdd, { isActive, windowVisible }, {
        increment: incrementUnread && !heldInArchive,
        incrementMentions: incrementMentions && !heldInArchive,
        treatDelayedAsNew,
      })
      if (!read) return state
      const { unreadCount } = read

      // Get the last non-ignored message for sidebar preview. Use the appended set
      // (not the possibly-gated resident array) so the preview still advances to the
      // incoming message even when the window has slid off the live edge.
      //
      // appendLive sorts its result into cache order
      // (`sortMessagesByTimestamp`) rather than appending in arrival
      // order — so on the ordinary `append.kind ===
      // 'appended'` path, `appendedMessages` is already chronological and
      // `findLastNonIgnoredMessage`'s backward scan finds the true newest
      // message directly. The GATED path is the one that still concatenates
      // naively (`[...resident, messageToAdd]`, no timeline/sort
      // involved at all — the window has slid off the live edge), so a DELAYED
      // arrival (gateway/offline replay, or the MAM {ids} fetch behind deferred
      // poll-closed verification, which emits the ORIGINAL POLL — older than the
      // poll-closed that triggered it) can still land as the array's last
      // element there and would drag the preview backwards. Dedupe can't
      // protect us: appendLive keys off the RESIDENT array, which is empty off
      // the active room. roomMeta is persisted, so an ungated assignment
      // survives a reload. `shouldReplaceLastMessage`'s own timestamp check
      // below is the guard for that case (and remains harmless belt-and-braces
      // on the sorted path); tie: 'replace' so a replay burst sharing one
      // second-precision <delay/> stamp still advances.
      const heldLastMessage = existingMeta?.lastMessage ?? existing.lastMessage
      const previewCandidate = findLastNonIgnoredMessage(appendedMessages, roomJid, existing.nickToJidCache)
      const lastMessage =
        previewCandidate && shouldReplaceLastMessage(heldLastMessage, previewCandidate, 'replace')
          ? previewCandidate
          : heldLastMessage

      // Update lastInteractedAt so the room bubbles up in the sidebar:
      // - Active room: always update (user is viewing it)
      // - Non-active, non-muted: update so room bubbles to top on new messages
      // - Non-active, muted: keep current value (only updates when user opens room)
      const entity = state.roomEntities.get(roomJid)
      const isMuted = entity?.muted ?? existing.muted ?? false
      const newLastInteractedAt = isActive || !isMuted
        ? (lastMessage?.timestamp ?? existing.lastInteractedAt)
        : existing.lastInteractedAt

      // Commit the count and its boundary together. Replay may refine the
      // boundary's sort key, but it must keep naming the same row.
      const readPointer = read.readPointer && messageToAdd.joinHistoryOrder
        ? refreshRoomReplayPointer(read.readPointer, appendedMessages) : read.readPointer
      const written = withRoomMessageWindow(state, roomJid, newMessages, {
        roomPatch: {
          unreadCount,
          mentionsCount: read.mentionsCount,
          readPointer,
          lastMessage,
          lastInteractedAt: newLastInteractedAt,
        },
      })
      if (!written) return state

      // Update metadata
      const newMeta = new Map(state.roomMeta)
      if (existingMeta) {
        newMeta.set(roomJid, {
          ...existingMeta,
          unreadCount,
          mentionsCount: read.mentionsCount,
          readPointer,
          lastMessage,
          lastInteractedAt: newLastInteractedAt,
        })
        // Durable read state (other pointer-committing sites: addRoom,
        // markAsRead, markReadToNewest, advanceReadPointer) all persist
        // through this same helper whenever roomMeta's pointer moves — a live
        // arrival is no exception, or a reload would resurrect the
        // pre-message count.
        persistRoomReadState(newMeta)
      }

      // Session-only divider (parity with chatStore.addMessage).
      const newMarkers = withDivider(state.firstNewMessageMarkers, roomJid, read.divider)

      return {
        ...written,
        roomMeta: newMeta,
        firstNewMessageMarkers: newMarkers,
        lastArrivedMessage,
        ...interiorPlacementPatch,
      }
    })

    const emptyProof = get().mamQueryStates.get(roomJid)?.emptyArchiveProof
    const archiveId = messageToAdd.stanzaId
    const stillCurrent = captureRoomCacheRead(roomJid)
    const durableWrite = acceptedMessage && !isNoLocalStore(messageToAdd)
      ? messageCache.saveMessageWithResult('room', messageToAdd).then((committed) => {
        // An empty archive has no RSM cursor. Materialize its coverage only from
        // a durable live row, before endArrival retires that row's overlay.
        // Loading defers counting, not this evidence: a failed overlapping
        // query will not replay the committed row to create its anchor.
        if (committed && stillCurrent() && emptyProof && !messageToAdd.isDelayed && archiveId) {
          let anchored = false
          set((state) => {
            const mam = state.mamQueryStates.get(roomJid)
            if (!mam || mam.emptyArchiveProof !== emptyProof || !mam.isCaughtUpToLive ||
              state.roomCoverage.has(roomJid) || getGapList(state.roomGaps, roomJid).length > 0) return state
            const roomCoverage = new Map(state.roomCoverage)
            roomCoverage.set(roomJid, {
              bottomId: archiveId, countBottomId: archiveId, topId: archiveId,
            })
            saveCoverageToStorage(roomCoverage, undefined, { roomJid, kind: 'created' })
            anchored = true
            return { roomCoverage }
          })
          if (anchored) roomReadTracker.scheduleRecount(roomJid)
        }
        // Deactivation can evict the row before its write, leaving a remote
        // marker stashed after a cache miss. Recount alone cannot resolve it.
        if (committed && stillCurrent() && archiveId &&
          roomReadView(get(), roomJid)?.pendingRemoteMarker === archiveId) {
          void roomReadTracker.resolvePendingFromCache(roomJid, { afterWrite: true })
        }
        return committed
      })
      : undefined
    roomReadTracker.endArrival(arrivalNote, { accepted: acceptedMessage, durableWrite })
    if (durableWrite) {
      searchIndex.indexMessage(messageToAdd).catch((e) => console.warn('[searchIndex] indexMessage failed:', e))
    }
    if (recover) {
      const write = durableWrite ?? (duplicate && !isNoLocalStore(duplicate)
        ? messageCache.saveMessageWithResult('room', duplicate) : undefined)
      if (!write || await write) recover()
    }
  },

  waitForMessageArrivals: (roomJid, discard) => {
    const pending = roomMessageArrivals.get(roomJid)
    if (!pending) return undefined
    const isCurrent = captureRoomCacheRead(roomJid)
    return pending.then(() => {
      if (isCurrent.discarded()) discard?.()
      return isCurrent()
    })
  },

  updateReactions: async (roomJid, requested, reactorNick, emojis, audience) => {
    const earlier = roomReactionTurns.get(roomJid)
    const arriving = roomMessageArrivals.get(roomJid)
    const target = () => typeof requested !== 'string' ? requested : residentArchiveTarget(roomJid, requested, audience)
    let selection = !earlier && !arriving ? target() : undefined
    if (!selection) {
      // Applied after the room's earlier reactions and arrivals, in the same step its lookup returns,
      // so reactions land in the order they came.
      let finish = () => {}
      const turn = new Promise<void>(resolve => { finish = resolve })
      roomReactionTurns.set(roomJid, turn)
      const isLive = captureRoomCacheRead(roomJid)
      await earlier
      await arriving
      selection = isLive() ? target() ?? (typeof requested === 'string'
        ? await roomReactionTarget(roomJid, requested, audience).catch(() => undefined) : undefined) : undefined
      if (!isLive()) selection = undefined
      if (roomReactionTurns.get(roomJid) === turn) roomReactionTurns.delete(roomJid)
      finish()
    }
    if (!selection) {
      logInfo(`Reaction for message ${String(requested)} names no single message here`)
      return
    }
    const messageId = archiveReference(selection)
    const residentOf = (rows: readonly RoomMessage[]) => rows[findRoomMessageIndex(rows, selection)] as RoomMessage | undefined
    const isCurrent = captureRoomCacheRead(roomJid)
    const residentTarget = residentOf(get().messages.get(roomJid) ?? [])
    let residentUpdate: RoomMessage | undefined
    const persistReactions = (persist: () => Promise<unknown>) => {
      void handoffMessageUpdate('room', roomJid, isCurrent, {
        persist,
        fields: ['reactions'],
        matchesTarget: message => !!residentTarget && matchesCorrectionTarget(message, residentTarget),
        applyResident: async (_result, isLatest) => {
          const target = residentOf(get().messages.get(roomJid) ?? [])
          const before = target?.reactions
          const cached = residentUpdate ?? await messageCache.getSelectedRoomRow(roomJid, selection)
          if (!cached || !isCurrent() || !isLatest(cached, 'reactions')) return
          set(state => {
            const rows = state.messages.get(roomJid) ?? []
            const index = findRoomMessageIndex(rows, selection)
            if (index === -1 || rows[index].isRetracted || rows[index].reactions !== before) return state
            const messages = [...rows]
            messages[index] = { ...rows[index], reactions: cached.reactions }
            return withRoomMessageWindow(state, roomJid, messages) ?? state
          })
        },
      })
    }
    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      // Resolve to a single target: id/stanzaId win, origin-id is fallback only.
      const resident = state.messages.get(roomJid) ?? []
      const targetIdx = findRoomMessageIndex(resident, selection)
      let updatedMessage: RoomMessage | undefined
      const newMessages = targetIdx === -1 ? resident : resident.map((msg, i) => {
        if (i !== targetIdx) return msg

        // Build new reactions map
        const newReactions: Record<string, string[]> = {}

        // Copy existing reactions, removing this reactor from all
        if (msg.reactions) {
          for (const [emoji, reactors] of Object.entries(msg.reactions)) {
            const filtered = reactors.filter((nick) => nick !== reactorNick)
            if (filtered.length > 0) {
              newReactions[emoji] = filtered
            }
          }
        }

        // Add reactor to new emojis
        for (const emoji of emojis) {
          if (!newReactions[emoji]) {
            newReactions[emoji] = []
          }
          newReactions[emoji].push(reactorNick)
        }

        updatedMessage = {
          ...msg,
          reactions: Object.keys(newReactions).length > 0 ? newReactions : undefined,
        }
        return updatedMessage
      })

      residentUpdate = updatedMessage

      // Update IndexedDB (non-blocking): the saved row this one is, not every copy sharing its client ID
      if (updatedMessage) {
        const chosen = resident[targetIdx]
        persistReactions(() => messageCache.updateMessageReactions('room', roomJid, chosen, reactorNick, emojis))
      } else {
        // Message not in memory — update reactions directly in IndexedDB cache
        // so the correct state is restored when the message is loaded later
        logInfo(`Reaction for message ${messageId} not in memory — updating in cache`)
        persistReactions(() => messageCache.updateMessageReactions('room', roomJid, selection, reactorNick, emojis))
      }

      const written = withRoomMessageWindow(state, roomJid, newMessages)
      if (!written) return state
      return written
    })
  },

  resolveCorrectionReferences: async (roomJid, targetId, actor) => {
    const scope = captureStorageScope()
    const epoch = roomCacheEpoch
    const resolution = resolveMessageReference(get().messages.get(roomJid) ?? [], targetId, 'archive-first')
    const candidates = resolution?.candidates.filter(({ message }) => roomMessageAuthor(message, actor)) ?? []
    const target = candidates[0]?.message
    if (target) return candidates.length === 1 ? correctionReferences(target) : null
    if (resolution?.authoritative) return null
    const references = await messageCache.getCorrectionReferences('room', roomJid, targetId, actor, scope.jid)
    scope.assertCurrent()
    if (epoch !== roomCacheEpoch) throw new DOMException('Correction lookup cancelled', 'AbortError')
    return references
  },

  saveDateLookupPage: (roomJid, messages, reachesLive) => saveDateLookupPage(
    'room', roomJid, messages, reachesLive, captureRoomCacheRead(roomJid),
    (transition) => set(state => {
      const gaps = setGapList(state.roomGaps, roomJid, transition(getGapList(state.roomGaps, roomJid)))
      if (gaps === state.roomGaps) return state
      saveGapsToStorage(gaps)
      return { roomGaps: gaps }
    }),
    () => messageCache.saveMessages('room', messages),
  ),

  reconcileHistoryMessages: async (messages, options) => {
    const scope = captureStorageScope()
    const rooms = new Set(messages.map(message => message.roomJid))
    const applyPending = (rows: RoomMessage[]) => {
      for (const jid of rooms) {
        const pending = get().pendingRetractions.get(jid)
        if (pending?.length) rows = applyPendingRetractions(rows, pending,
          (message, record) => message.roomJid === jid && roomRetractionAuthorized(message, record), true).messages
      }
      return rows
    }
    const reconciled = await messageCache.reconcileHistoryMessages('room', messages, () => {
      scope.assertCurrent()
      return Array.from(rooms, jid => get().messages.get(jid) ?? []).flat()
    }, scope.jid, options?.retractionsOnly)
    scope.assertCurrent()
    return applyPending(reconciled)
  },

  updateMessage: async (roomJid, selection, updates, retractionReference, resolvedTarget, correctionActor, onCorrectionMissing, onCorrectionResolved) => {
    const messageId = typeof selection === 'string' ? selection : selection.id
    const applyResidentUpdate = (target: StoredRoomMessage, patch: Partial<StoredRoomMessage>, accountScope: string | null) => set(state => {
      const rows = state.messages.get(roomJid) ?? []
      const index = rows.findIndex(row => matchesCorrectionTarget(row, target))
      if (index === -1 || rows[index].isRetracted) return state
      const applicable = resolveCorrectionUpdates(rows[index], patch, accountScope)
      if (!applicable) return state
      const updated = { ...rows[index], ...applicable }
      const messages = [...rows]
      messages[index] = updated
      const window = withRoomMessageWindow(state, roomJid, messages)
      const preview = state.roomMeta.get(roomJid)?.lastMessage ?? state.rooms.get(roomJid)?.lastMessage
      const previewPatch = preview && matchesCorrectionTarget(preview, updated)
        ? commitRoomUpdate(state, roomJid, { lastMessage: { ...preview, ...applicable } })
        : undefined
      return { ...window, ...previewPatch }
    })
    if (!correctionActor && Object.keys(updates).length === 1 && 'linkPreview' in updates) {
      const scope = captureStorageScope()
      const isCurrent = captureRoomCacheRead(roomJid)
      return handoffMessageUpdate('room', roomJid, isCurrent, async () => {
        await roomMessageArrivals.get(roomJid)
        if (!isCurrent()) return null
        const rows = get().messages.get(roomJid) ?? []
        const target = rows[findMessageIndexById(rows, messageId)] ??
          await messageCache.getMessage('room', roomJid, messageId) ?? await messageCache.getMessageByReference('room', roomJid, messageId)
        if (!target || !isCurrent()) return null
        return target
      }, target => messageCache.updateMessage('room', roomJid, target.id, updates, target.from, scope.jid, target), target => applyResidentUpdate(target, updates, scope.jid))
    }
    if (updates.isRetracted && updates.isModerated && !resolvedTarget) {
      const moderation = moderationMetadata(updates)
      if (hasInboundRecovery(updates)) get().recordPendingRetraction(roomJid, messageId, roomJid, undefined, moderation, updates)
      else get().recordPendingRetraction(roomJid, messageId, roomJid, undefined, moderation)
      return
    }
    const recover = holdInboundRecovery(updates)
    const pending = roomMessageArrivals.get(roomJid)
    if (pending && !updates.isRetracted) {
      const isCurrent = captureRoomCacheRead(roomJid)
      await pending
      if (!isCurrent()) {
        if (isCurrent.discarded()) recover?.()
        return
      }
    }
    let recountNeeded = false
    let offscreenRetraction: Exclude<RoomMessageTarget, string> | undefined
    const correctionPayload = updates
    const contentRecovery = updates.contentRecovery
    const liveCorrection = updates.liveCorrection
    // The resolved row, when known, goes to the cache write; its id alone could name another row there.
    const persistCorrection = (pendingUpdates: Partial<StoredRoomMessage>, target?: StoredRoomMessage) => {
      if (!correctionActor) return
      const targetId = target ? messageReferences(target, 'archive-first')[0] : messageId
      const recoverWrite = holdInboundRecovery(correctionPayload)
      const scope = captureStorageScope()
      const epoch = roomCacheEpoch
      const entityEpoch = currentRoomEntityEpoch(roomJid)
      const isCurrent = () => scope.isCurrent() && epoch === roomCacheEpoch && entityEpoch === currentRoomEntityEpoch(roomJid)
      const fallback = () => {
        if (!isCurrent() || !onCorrectionMissing) return
        const current = get().messages.get(roomJid) ?? []
        const resolution = resolveMessageReference(current, messageId, 'archive-first')
        const target = resolution?.candidates.find(({ message }) => roomMessageAuthor(message, correctionActor))?.message
        if (target && refusesCleartextEdit(target, pendingUpdates, scope.jid)) {
          onCorrectionMissing('refused')
        } else if (target) {
          const patch = { ...pendingUpdates, liveCorrection: false }
          shareInboundRecovery(correctionPayload, patch)
          get().updateMessage(roomJid, messageId, patch, undefined, undefined, correctionActor)
        } else if (!resolution?.authoritative) onCorrectionMissing()
      }
      void messageCache.applyCorrection('room', roomJid, targetId, pendingUpdates, correctionActor, scope.jid, target)
        .then(message => {
          if (message === 'refused') {
            if (isCurrent()) onCorrectionMissing?.('refused')
            recoverWrite?.()
            return
          }
          if (message) {
            noteSavedCopyChanged()
            if (isCurrent()) set(current => {
              const rows = current.messages.get(roomJid) ?? []
              const index = rows.findIndex(row => matchesCorrectionTarget(row, message))
              const updated = reconcileCorrectionHandoff(rows[index], message, scope.jid)
              if (!updated) return commitRoomCorrectionPreview(current, roomJid, message) ?? current
              const replay = resolveRoomPendingRetractions(current, roomJid, [updated], { persist: false })
              const completed = replay.messages[0]
              const written = withRoomMessageWindow(current, roomJid, rows.map((row, i) => i === index ? completed : row))
              const previewPatch = commitRoomCorrectionPreview(current, roomJid, completed.isRetracted
                ? { ...message, isRetracted: true, retractedAt: completed.retractedAt } : message)
              return { ...written, ...previewPatch }
            })
            void searchIndex.updateMessage(message, scope.jid).catch(error => logWarn(`Failed to index correction: ${String(error)}`))
            if (isCurrent()) onCorrectionResolved?.(message, isCurrent)
          } else if (message === undefined) {
            if (typeof indexedDB === 'undefined' && isCurrent()) {
              const rows = get().messages.get(roomJid) ?? []
              const current = resolveMessageReference(rows, targetId, 'archive-first')?.candidates
                .find(({ message }) => roomMessageAuthor(message, correctionActor))?.message
              if (current) {
                onCorrectionResolved?.(current, isCurrent)
                recoverWrite?.()
                return
              }
            }
            fallback()
          }
          recoverWrite?.()
        }, error => { logWarn(`Failed to persist room correction: ${String(error)}`) })
    }
    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      const resident = state.messages.get(roomJid) ?? []
      let targetIdx: number
      if (correctionActor && resolvedTarget) {
        targetIdx = resident.findIndex(message => matchesCorrectionTarget(message, resolvedTarget))
      } else if (correctionActor) {
        targetIdx = resolveMessageReference(resident, messageId, 'archive-first')?.candidates
          .find(({ message }) => roomMessageAuthor(message, correctionActor))?.index ?? -1
      } else if (resolvedTarget) {
        targetIdx = resident.indexOf(resolvedTarget)
      } else if (typeof selection !== 'string') {
        targetIdx = findRoomMessageIndex(resident, selection)
      } else if (retractionReference) {
        targetIdx = resident.findIndex((message) => message.id === messageId)
      } else if (updates.isRetracted) {
        targetIdx = resolveMessageReference(resident, messageId, 'archive-first')?.candidates[0]?.index ?? -1
      } else {
        targetIdx = findMessageIndexById(resident, messageId)
      }
      if (targetIdx === -1 && correctionActor) {
        if (resolvedTarget) {
          persistCorrection(updates, resolvedTarget)
          return state
        }
        if (resolveMessageReference(resident, messageId, 'archive-first')?.authoritative) return state
        persistCorrection(updates)
        return state
      }
      if (targetIdx === -1 && updates.isRetracted && typeof selection !== 'string') {
        offscreenRetraction = selection
        return state
      }
      if (targetIdx !== -1) {
        const target = resident[targetIdx]
        const applicable = resolveCorrectionUpdates(target, {
          ...updates,
          ...(updates.isEdited && { originalBody: target.originalBody ?? target.body }),
        }, getStorageScopeJid())
        if (!applicable) return state
        updates = applicable
      }
      let updatedMessage: StoredRoomMessage | undefined
      const newMessages = targetIdx === -1 ? resident : resident.map((msg, i) => {
        if (i !== targetIdx) return msg
        updatedMessage = {
          ...msg,
          ...updates,
          ...(updates.isRetracted && msg.retractedAt ? { retractedAt: msg.retractedAt } : {}),
        }

        const replay = resolveRoomPendingRetractions(state, roomJid, [updatedMessage], { persist: false })
        updatedMessage = replay.messages[0]
        if (updatedMessage.isRetracted) updates = { ...updates, isRetracted: true, retractedAt: updatedMessage.retractedAt }
        return updatedMessage
      })

      // Update IndexedDB (non-blocking) — use actual message id, not the lookup key
      if (updatedMessage) {
        if (updates.isRetracted) {
          // The whole durable side of a retraction — cache row and search
          // document — is the storage sink's, so the resident path and the
          // not-resident path cannot drift.
          const recoverWrite = holdInboundRecovery(correctionPayload)
          const deletion = retractRoomMessageInStorage(roomJid, updatedMessage, updates, getStorageScopeJid(), !!recoverWrite, typeof selection !== 'string')
          if (recoverWrite) void deletion.then(confirmed => {
            if (confirmed) recoverWrite()
          }, error => logWarn(`Failed to persist room retraction: ${String(error)}`))
        } else if (correctionActor) {
          persistCorrection({ ...correctionPayload, ...(updates.isEdited && { ...correctionContent(updatedMessage), correctionAlternatives: updatedMessage.correctionAlternatives }), liveCorrection: liveCorrection && sameCorrection(correctionPayload, updatedMessage) }, updatedMessage)
        } else {
          const scope = captureStorageScope()
          const reindex = updates.body !== undefined
          const message = updatedMessage
          const persist = () => messageCache.updateMessage(
            'room', roomJid,
            message.id,
            { ...updates, ...(contentRecovery && { contentRecovery }) },
            message.from,
            scope.jid,
            message,
          ).then(() => {
            if (reindex && scope.isCurrent()) return searchIndex.updateMessage({ ...message, ...(contentRecovery && { contentRecovery }) }, scope.jid)
          }).catch(error => logWarn(`Failed to index message update: ${String(error)}`))
          if (contentRecovery || correctionPayload.body !== undefined || 'attachment' in correctionPayload || 'encryptedPayload' in correctionPayload || correctionPayload.isEdited || correctionPayload.correctionRevision || correctionPayload.correctionStanzaIds) {
            void persist()
          } else {
            const isCurrent = captureRoomCacheRead(roomJid)
            void handoffMessageUpdate('room', roomJid, isCurrent, {
              persist,
              fields: Object.keys(updates),
              matchesTarget: candidate => matchesCorrectionTarget(candidate, message),
              applyResident: (_result, isLatest) => {
                const patch = messageUpdateFields(message, updates, field => isLatest(message, field))
                if (Object.keys(patch).length) applyResidentUpdate(message, patch, scope.jid)
              },
            })
          }
        }

        // A retraction may target a `noLocalStore` message noted in
        // the transient overlay (e.g. a Quick Chat message) — drop it so it
        // stops contributing, and schedule a recount if it actually left
        // (safe to call for every retraction: removeTransient is a no-op
        // when the alias was never noted).
        if (updates.isRetracted) {
          if (roomReadTracker.dropUnreadMessage(roomJid, updatedMessage)) recountNeeded = true
        }
      }

      const written = withRoomMessageWindow(state, roomJid, newMessages)
      if (!written) return state

      const result: Partial<RoomState> = { ...written }
      if (updatedMessage) {
        if (correctionActor || updates.isEdited || updates.correctionRevision || updates.correctionStanzaIds || contentRecovery) {
          Object.assign(result, commitRoomCorrectionPreview(state, roomJid, { ...updatedMessage, ...(contentRecovery && { contentRecovery }) }))
        } else {
          const preview = state.roomMeta.get(roomJid)?.lastMessage ?? existing.lastMessage
          if (preview && sameRoomAudience(preview, updatedMessage) && matchesCorrectionTarget(preview, updatedMessage)) {
            Object.assign(result, commitRoomUpdate(state, roomJid, { lastMessage: { ...preview, ...updates } }))
          }
        }
      }

      return result
    })

    if (recountNeeded) void get().recomputeUnreadForRoom(roomJid)
    if (offscreenRetraction) {
      // A selected row outside the window is retracted where it is saved, and only that row.
      const scope = getStorageScopeJid()
      const retraction = updates
      void messageCache.getSelectedRoomRow(roomJid, offscreenRetraction).then(row => {
        if (row && getStorageScopeJid() === scope) return retractRoomMessageInStorage(roomJid, row, retraction, scope, false, true)
      }).catch(error => logWarn(`Failed to persist room retraction: ${String(error)}`))
    }
    recover?.()
  },

  clearMessageStanzaId: (roomJid, stanzaId) => {
    set((state) => {
      const existing = state.rooms.get(roomJid)
      if (!existing) return state

      const resident = state.messages.get(roomJid) ?? []
      const targetIdx = resident.findIndex((message) => message.stanzaId === stanzaId)
      if (targetIdx === -1) return state

      const newMessages = [...resident]
      const updatedMessage = { ...resident[targetIdx], stanzaId: undefined }
      newMessages[targetIdx] = updatedMessage
      // The archive id is part of the same-millisecond order key; keep the window in cache order.
      const ordered = sortMessagesByTimestamp(newMessages, 'room')

      void messageCache.updateMessage(
        'room', roomJid,
        resident[targetIdx].id,
        { stanzaId: undefined },
        resident[targetIdx].from,
        undefined,
        resident[targetIdx],
      )

      const written = withRoomMessageWindow(state, roomJid, ordered)
      if (!written) return state

      const result: Partial<RoomState> = { ...written }
      // Against the PRE-update copy: `updatedMessage` has just lost the stanza-id
      // tier the preview may be known under.
      const meta = state.roomMeta.get(roomJid)
      const wasLastMessage =
        !!meta?.lastMessage &&
        sameLogicalMessage(roomScope(roomJid), meta.lastMessage, resident[targetIdx]) &&
        roomStanzaIdsMergeable(meta.lastMessage, resident[targetIdx])

      if (meta && wasLastMessage) {
        const newMeta = new Map(state.roomMeta)
        newMeta.set(roomJid, { ...meta, lastMessage: updatedMessage })
        result.roomMeta = newMeta
      }

      return result
    })
  },

  recordPendingRetraction: (roomJid, targetId, actorJid, actorOccupantId, moderation, arrival, isPrivate) => {
    const recover = arrival && holdInboundRecovery(arrival)
    const storageScopeAtStart = getStorageScopeJid()
    const isCurrent = captureRoomCacheRead(roomJid)
    const record: PendingRetraction = {
      targetId,
      ...(moderation && { moderation }),
      actorJid,
      ...(actorOccupantId ? { actorOccupantId } : {}),
      ...(isPrivate && !moderation && { isPrivate: true as const }),
      retractedAt: Date.now(),
    }
    // Only the rows of the audience the retraction came through can shadow or take it. The window
    // settles it alone only at the archive ID, which no saved message can share.
    const resolution = resolveRoomReference(roomReferenceCandidates(get().messages.get(roomJid) ?? [], targetId, 'retraction'), {
      audience: { isPrivate: record.isPrivate }, isAuthor: message => roomRetractionAuthorized(message, record),
    })
    const target = resolution.status === 'unique' && resolution.rung === 0 ? resolution.row : undefined
    if (target) {
      retractCheckedRoomRow(roomJid, target, record, arrival)
      recover?.()
      return
    }
    if (resolution.status === 'none' && resolution.authoritative && resolution.rung === 0 && !moderation) {
      recover?.()
      return
    }

    if (moderation) set(state => {
      const preview = state.roomMeta.get(roomJid)?.lastMessage ?? state.rooms.get(roomJid)?.lastMessage
      if (!preview || !roomRetractionAuthorized(preview, record)) return state
      return commitRoomUpdate(state, roomJid, { lastMessage: {
        ...preview, ...moderation, isRetracted: true,
        retractedAt: preview.retractedAt ?? new Date(record.retractedAt),
      } }) ?? state
    })

    const before = get().pendingRetractions
    set((state) => {
      const existing = state.pendingRetractions.get(roomJid) ?? []
      const next = addPendingRetraction(existing, record)
      if (next === existing) return state
      return { pendingRetractions: new Map(state.pendingRetractions).set(roomJid, next) }
    })
    // A snapshot is sufficient only once the cache probe rules out a saved target.
    let pendingSaved = false
    let targetAbsent = false
    const finish = () => {
      if (recovery) pendingRoomRecoveries.delete(recovery)
      if (isCurrent() || isCurrent.discarded()) recover?.()
    }
    const recovery: PendingRoomRecovery | undefined = recover ? {
      scope: storageScopeAtStart, roomJid, record, finish,
      onSnapshot: containsRecord => {
        pendingSaved = containsRecord
        if (pendingSaved && targetAbsent) finish()
      },
    } : undefined
    if (recovery) pendingRoomRecoveries.add(recovery)
    const pending = get().pendingRetractions
    if (recover || pending !== before) savePendingRetractionsToStorage(pending, storageScopeAtStart)

    // The target may be resident below the archive ID, or CACHED — and the cache
    // is where its identity is still canonical. Resolve it against both and
    // tombstone it now, instead of leaving the body readable until something
    // reloads the message.
    void retractUnresidentRoomTarget(roomJid, record, storageScopeAtStart, {
      retract: row => retractCheckedRoomRow(roomJid, row, record, arrival),
      // A check this room's lifetime or account outlived, or whose record is gone, decides nothing.
      window: () => isCurrent() && get().pendingRetractions.get(roomJid)?.some(known => coversRoomRetraction(known, record))
        ? get().messages.get(roomJid) ?? [] : undefined,
    }).then((outcome) => {
      if (outcome === 'unconfirmed') return
      if (outcome === 'pending') {
        targetAbsent = true
        if (pendingSaved) finish()
        return
      }
      finish()
      if (getStorageScopeJid() !== storageScopeAtStart) {
        // The account switched during the probe, so the live state is another
        // account's. The settled record is removed from the starting account's
        // persisted list directly: left there, it would be replayed on the next
        // switch back, where a lower-tier match by the same author could consume
        // it. Synchronous, so it cannot interleave with a switch back.
        if (storageScopeAtStart === null) return
        const stored = loadPendingRetractionsFromStorage(storageScopeAtStart)
        const existing = stored.get(roomJid) ?? []
        const remaining = removePendingRetraction(existing, record)
        if (remaining === existing) return
        if (remaining.length === 0) stored.delete(roomJid)
        else stored.set(roomJid, remaining)
        savePendingRetractionsToStorage(stored, storageScopeAtStart)
        return
      }
      set((state) => {
        const entry = state.firstNewMessageCounts.get(roomJid)
        const updated = entry && typeof outcome !== 'string' && isSpamModerated(outcome.message)
          ? notifState.updateRowsUnderDivider(entry, [outcome.message], { kind: 'room', roomJid }, 'room')
          : entry
        const firstNewMessageCounts = updated && updated !== entry
          ? new Map(state.firstNewMessageCounts).set(roomJid, updated)
          : state.firstNewMessageCounts
        const existing = state.pendingRetractions.get(roomJid) ?? []
        const remaining = removePendingRetraction(existing, record)
        if (remaining === existing) return firstNewMessageCounts === state.firstNewMessageCounts
          ? state : { firstNewMessageCounts }
        const nextPending = new Map(state.pendingRetractions)
        if (remaining.length === 0) nextPending.delete(roomJid)
        else nextPending.set(roomJid, remaining)
        savePendingRetractionsToStorage(nextPending)
        return { pendingRetractions: nextPending, firstNewMessageCounts }
      })
    }, error => logWarn(`Failed to resolve room retraction: ${String(error)}`))
  },

  getMessage: (roomJid, messageId) => {
    return findMessageById(get().messages.get(roomJid) ?? [], messageId)
  },

  recomputeUnreadForRoom: async (roomJid, options) => {
    await roomReadTracker.recompute(roomJid, options)
  },

  getRoomLastTimestamp: (roomJid) => {
    const state = get()
    return lastMessageTimestamp(state.roomMeta, state.rooms, roomJid)
  },

  markAsRead: (roomJid) => {
    roomReadTracker.markAsRead(roomJid)
  },

  markReadToNewest: (roomJid) => {
    roomReadTracker.markReadToNewest(roomJid)
  },

  markAllRoomsRead: () => {
    for (const room of get().joinedRooms()) {
      const meta = get().roomMeta.get(room.jid)
      const unread = (meta?.unreadCount ?? room.unreadCount ?? 0) + (meta?.mentionsCount ?? room.mentionsCount ?? 0)
      if (unread > 0) get().markReadToNewest(room.jid)
    }
  },

  setActiveRoom: (roomJid) => {
    const prevJid = get().activeRoomJid
    // Skip if already the active room (prevents duplicate side effects).
    if (roomJid === prevJid) return
    // Only the active room keeps a resident window; the durable copy stays in IndexedDB and is
    // rehydrated by activateRoom on return.
    if (prevJid && prevJid !== roomJid) {
      set((state) => withRoomMessageWindow(state, prevJid, []) ?? state)
    }
    // The tracker marks the room active with the divider it derives, in one write.
    if (!roomJid || !roomReadTracker.activate(roomJid)) {
      set({ activeRoomJid: roomJid, targetMessageId: activationJump(get(), roomJid) })
    }
    // After the active id has moved, so the recount does not see this room as active.
    if (prevJid && prevJid !== roomJid) roomReadTracker.deactivate(prevJid)
  },

  activateRoom: timedActivation('roomOpen:room', async (roomJid, targetMessageId?: string | MessageRowRef) => {
    const token = ++activationToken
    const report = isDiagnosticObserved('room-open-stage')
      ? (stage: RoomOpenStageDiagnostic['stage']) => publishDiagnostic('room-open-stage', roomOpenStageEvent, {
          kind: 'room-open-stage', activation: token, stage,
        })
      : undefined
    if (roomJid) {
      // Signal the hydration window so the UI can hold a neutral surface
      // instead of flashing the empty state while the cache read is in flight.
      // Target and owner are published in one update: a synchronous subscriber
      // that removes the previous destination must not see a targetless owner.
      const activation = { roomJid, targetMessageId }
      const isCurrent = captureRoomCacheRead(roomJid)
      set({ activationTarget: roomJid, activationPending: true, pendingActivation: activation })
      report?.('start')
      report?.('cache-start')
      const latest = await get().loadMessagesFromCache(roomJid, { limit: MAM_CACHE_LOAD_LIMIT })
      report?.('cache-end')
      // A newer activation started while the cache read was in flight: it owns
      // the pending flag now, so bail without clearing it.
      if (get().pendingActivation !== activation) return
      // XEP-0490: fold any pending remote read position into the read pointer
      // BEFORE setActiveRoom derives the new-message divider (parity with
      // chatStore.activateConversation). Forward-only against the loaded
      // messages, and applied only once per distinct RESOLVED marker this
      // session — a fold that could not order the marker against the local
      // pointer stays retryable, while a resolved one is never re-folded (that
      // would reposition the divider on every return). Gate + retry policy live
      // in shared/readMarkerSync.
      const foldOnce = (stage: string) => {
        const lastSeenBefore = get().roomMeta.get(roomJid)?.readPointer?.identity.messageId
        const fold = foldPendingRemoteDisplayed(
          roomReadTracker.mdsGate,
          roomJid,
          () => get().roomMeta.get(roomJid)?.pendingRemoteDisplayedStanzaId,
          (stanzaId) => get().applyRemoteDisplayed(roomJid, stanzaId)
        )
        if (fold.attempted) {
          markerDebugLog(`activation fold (XEP-0490 pending → divider, ${stage})`, {
            roomJid,
            pendingStanzaId: fold.pending,
            lastSeenBefore,
            lastSeenAfter: get().roomMeta.get(roomJid)?.readPointer?.identity.messageId,
            resolved: fold.resolved,
          })
        } else if (fold.pending) {
          markerDebugLog('activation fold SKIPPED (marker already resolved this session — PEP keeps it live)', {
            roomJid,
            pendingStanzaId: fold.pending,
          })
        }
      }
      foldOnce('latest slice')

      // Resume anchor: if the read pointer is deeper than the latest-100
      // slice, reload the window AROUND it (IndexedDB only) so the entry
      // scroll can anchor on the divider with the history the user already
      // read sitting above it. The fold above ran first — it may have advanced
      // the pointer to the synced position.
      //
      // The DIVIDER does not depend on this load. `onActivate` derives it by
      // cache POSITION — the first renderable incoming message strictly after
      // the pointer in `(timestamp, tiebreak)` order — so an off-slice
      // pointer places it exactly as well as a resident one. The stale-pointer
      // fallback ladder that made an off-slice pointer a degraded case is gone.
      // What a cache miss costs is CONTEXT: the latest slice is kept, the
      // divider lands wherever the boundary falls inside it, and MAM catch-up
      // heals the cache for the next open.
      const pointerRow = rowRefOfPointer(get().roomMeta.get(roomJid)?.readPointer)
      if (pointerRow) {
        const loaded = get().messages.get(roomJid) ?? []
        if (findMessageRowIndex(loaded, pointerRow) === -1) {
          report?.('cache-start')
          await get().loadMessagesAroundFromCache(roomJid, pointerRow)
          report?.('cache-end')
          if (get().pendingActivation !== activation) return
          // Retry against the post-load slice: it may now contain both the
          // local pointer and remote marker needed for archive-index ordering.
          foldOnce('around slice')
        }
      }
      // Folding a marker can notify subscribers synchronously. Check ownership
      // again before handing the slice to the active-room subscriber.
      const decision = decideActivation(activation, get().pendingActivation, token === activationToken)
      if (decision.kind === 'discard') return
      if (isCurrent()) activationSlices.set(activation, latest)

      // Reopening the active room without a target keeps its existing jump.
      // For a new room the tracker publishes the jump with the active ID.
      if (decision.destination === get().activeRoomJid && decision.target) {
        get().setTargetMessageId(decision.target)
      } else {
        get().setActiveRoom(decision.destination)
      }
    } else {
      set({ activationTarget: roomJid })
      report?.('cancel')
      get().setActiveRoom(roomJid)
    }
    if (token !== activationToken) return
    if (roomJid) report?.('activate')
    set({ activationPending: false, pendingActivation: null })
  }),

  getActiveRoomJid: () => get().activeRoomJid,

  clearFirstNewMessageId: (roomJid) => {
    roomReadTracker.clearDivider(roomJid)
  },

  resyncDividerToReadPointer: (roomJid) => {
    roomReadTracker.resyncDivider(roomJid)
  },

  advanceReadPointer: (roomJid, row) => {
    roomReadTracker.advance(roomJid, row)
  },

  /**
   * XEP-0490: drop a stashed remote marker the room's archive has proven it no
   * longer holds, so the entity stops waiting for an ordering that can never
   * happen.
   *
   * Guarded on `stanzaId` for the same reason `clearGapAnchor` guards on its
   * anchor: a newer marker may have replaced this one while the proof was being
   * gathered, and nothing has been proven about that one.
   *
   * This moves NO read pointer and writes NO count. It removes a value that
   * blocks two derivations, and both of them then run on their own inputs —
   * the recount from the archive, the publisher from the local pointer. That is
   * what keeps it clear of the forward-only guarantee: nothing here advances or
   * regresses a read position.
   *
   * Publishing the local position over the purged marker is safe for a reason
   * the caller established, not this action: the walk reached the archive start
   * without finding the marker, so it names something older than the oldest
   * message the archive holds — necessarily behind our own pointer.
   */
  discardPurgedRemoteDisplayed: (roomJid, stanzaId) => {
    roomReadTracker.discardPurgedRemoteDisplayed(roomJid, stanzaId)
  },

  applyRemoteDisplayed: (roomJid, stanzaId, messagesOverride) => {
    roomReadTracker.applyRemoteDisplayed(roomJid, stanzaId, messagesOverride)
  },

  resolvePendingRemoteDisplayedFromCache: (roomJid) => roomReadTracker.resolvePendingFromCache(roomJid),

  getMessageByReference: async (roomJid, reference, additional, from) => {
    const current = captureRoomCacheRead(roomJid)
    const message = await messageCache.getMessageByReference('room', roomJid, reference, from,
      [...(get().messages.get(roomJid) ?? []), ...additional])
    return current() ? message : null
  },

  getMessagesBySenderId: async (roomJid, id) => {
    const current = captureRoomCacheRead(roomJid)
    const messages = await messageCache.getRoomMessagesBySenderId(roomJid, id)
    return current() ? messages : null
  },

  getMessageByArchiveId: async (roomJid, stanzaId) => {
    const current = captureRoomCacheRead(roomJid)
    const message = await messageCache.getMessageByStanzaId('room', roomJid, stanzaId)
    if (!message || !current()) return null
    const [reconciled] = await get().reconcileHistoryMessages([message], { retractionsOnly: true })
    return current() ? reconciled : null
  },

  saveMessageLinkContext: async (roomJid, messages) => {
    const current = captureRoomCacheRead(roomJid)
    const rows = sortMessagesByTimestamp(messages, 'room')
    const first = rows[0]
    const last = rows.at(-1)
    if (!first || !last || rows.some(row => row.roomJid !== roomJid || row.isPrivate)) return false
    const [older, newer, heldFirst, heldLast] = await Promise.all([
      messageCache.getMessages('room', roomJid, { before: first.timestamp, limit: 1 }),
      messageCache.getMessages('room', roomJid, { after: last.timestamp, limit: 1 }),
      messageCache.getMessageByStanzaId('room', roomJid, first.stanzaId ?? ''),
      messageCache.getMessageByStanzaId('room', roomJid, last.stanzaId ?? ''),
    ])
    if (!current()) return false
    // Record uncertain seams BEFORE the cache island becomes visible. A crash can
    // leave a conservative extra gap, never a false claim of contiguous history.
    set(state => {
      if (!current()) return state
      const gaps = [...getGapList(state.roomGaps, roomJid)]
      const lower = older.at(-1)
      if (lower && !heldFirst) gaps.push({ start: +lower.timestamp, end: +first.timestamp, startId: lower.stanzaId, endId: first.stanzaId })
      if (!heldLast) gaps.push({ start: +last.timestamp, end: newer[0] ? +newer[0].timestamp : undefined, startId: last.stanzaId, endId: newer[0]?.stanzaId })
      const roomGaps = setGapList(state.roomGaps, roomJid, gaps)
      saveGapsToStorage(roomGaps)
      return { roomGaps }
    })
    if (!current() || !await messageCache.saveMessages('room', rows) || !current()) return false
    await searchIndex.indexMessages(rows)
    return current()
  },

  placeRemoteDisplayedRow: async (roomJid, stanzaId, row) => {
    const stillCurrent = captureRoomCacheRead(roomJid)
    const rows = await withFloorPointerRow(roomJid, row)
    if (stillCurrent()) roomReadTracker.applyRemoteDisplayed(roomJid, stanzaId, rows, true)
  },

  pendingArchiveWrite: (roomJid) => roomArchiveSaves.pending(roomJid),

  verifyRoomCoverageBottom: async (roomJid) => {
    const record = get().roomCoverage.get(roomJid)
    if (!record) return false
    const stillCurrent = captureRoomCacheRead(roomJid)
    if (await messageCache.resolveArchivePosition(roomJid, record.bottomId, true)) return true
    if (stillCurrent()) get().clearRoomCoverage(roomJid, record.bottomId)
    return false
  },

  setTyping: (roomJid, nick, isTyping) => {
    if (isTyping) {
      // Set auto-clear timeout in case "paused" is missed
      setTypingTimeout(roomJid, nick, () => {
        // Auto-clear this user's typing state after timeout
        get().setTyping(roomJid, nick, false)
      })
    } else {
      // Clear the timeout when explicitly stopping
      clearTypingTimeout(roomJid, nick)
    }

    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      const newTypingUsers = new Set(existing.typingUsers)
      if (isTyping) {
        newTypingUsers.add(nick)
      } else {
        newTypingUsers.delete(nick)
      }
      newRooms.set(roomJid, { ...existing, typingUsers: newTypingUsers })

      // Update metadata
      const newMeta = new Map(state.roomMeta)
      const existingMeta = newMeta.get(roomJid)
      if (existingMeta) {
        newMeta.set(roomJid, { ...existingMeta, typingUsers: newTypingUsers })
      }

      return { rooms: newRooms, roomMeta: newMeta }
    })
  },

  // Bookmark actions
  setBookmark: (roomJid, bookmark) => {
    set((state) => {
      const newRooms = new Map(state.rooms)
      const newEntities = new Map(state.roomEntities)
      const newMeta = new Map(state.roomMeta)
      const newRuntime = new Map(state.roomRuntime)

      const existing = newRooms.get(roomJid)
      if (existing) {
        // While Fluux is in the room or joining it, its nickname is the one the
        // room knows it by: presence, leaving, nick changes, its own messages
        // and mentions all use it. A bookmark only records its own nickname then.
        const inRoom = existing.joined || !!existing.isJoining
        // Update existing room with bookmark info
        const updatedRoom = {
          ...existing,
          name: bookmark.name || existing.name,
          nickname: inRoom ? existing.nickname : (bookmark.nick || existing.nickname),
          isBookmarked: true,
          autojoin: bookmark.autojoin,
          password: bookmark.password,
          bookmarkNick: bookmark.bookmarkNick,
          bookmarkExtensions: bookmark.extensions,
          notifyAllPersistent: bookmark.notifyLevel === 'all',
          notifyOffPersistent: bookmark.notifyLevel === 'none',
        }
        newRooms.set(roomJid, updatedRoom)

        // Update entity
        const existingEntity = newEntities.get(roomJid)
        if (existingEntity) {
          newEntities.set(roomJid, {
            ...existingEntity,
            name: bookmark.name || existingEntity.name,
            nickname: updatedRoom.nickname,
            isBookmarked: true,
            autojoin: bookmark.autojoin,
            password: bookmark.password,
            bookmarkNick: bookmark.bookmarkNick,
            bookmarkExtensions: bookmark.extensions,
          })
        }

        // Update metadata (notifyAllPersistent)
        const existingMeta = newMeta.get(roomJid)
        if (existingMeta) {
          newMeta.set(roomJid, {
            ...existingMeta,
            notifyAllPersistent: bookmark.notifyLevel === 'all',
            notifyOffPersistent: bookmark.notifyLevel === 'none',
          })
        }
      } else {
        // Create a new room entry from bookmark. This is the SECOND place a
        // room entity is born — a bookmark pushed from another device
        // materialises a room we have never joined — so it stamps the history
        // floor and folds any persisted read state exactly like addRoom.
        const restoredReadState = persistedRoomReadState.get(roomJid)
        const readPosition = resolveRoomReadPosition(undefined, { jid: roomJid } as Room, restoredReadState)
        const historyFloor = restoredReadState?.historyFloor ?? new Date()
        const newRoom: Room = {
          jid: roomJid,
          name: bookmark.name,
          nickname: bookmark.nick,
          joined: false,
          isBookmarked: true,
          autojoin: bookmark.autojoin,
          password: bookmark.password,
          bookmarkNick: bookmark.bookmarkNick,
          bookmarkExtensions: bookmark.extensions,
          notifyAllPersistent: bookmark.notifyLevel === 'all',
          notifyOffPersistent: bookmark.notifyLevel === 'none',
          occupants: new Map(),
          unreadCount: 0,
          mentionsCount: 0,
          typingUsers: new Set(),
          ...readPosition,
          historyFloor,
        }
        newRooms.set(roomJid, newRoom)

        // Create entity
        newEntities.set(roomJid, {
          jid: roomJid,
          name: bookmark.name,
          nickname: bookmark.nick,
          joined: false,
          isBookmarked: true,
          autojoin: bookmark.autojoin,
          password: bookmark.password,
          bookmarkNick: bookmark.bookmarkNick,
          bookmarkExtensions: bookmark.extensions,
        })

        // Create metadata
        newMeta.set(roomJid, {
          unreadCount: 0,
          mentionsCount: 0,
          typingUsers: new Set(),
          notifyAllPersistent: bookmark.notifyLevel === 'all',
          notifyOffPersistent: bookmark.notifyLevel === 'none',
          ...readPosition,
          historyFloor,
        })
        persistRoomReadState(newMeta)

        // Create runtime
        newRuntime.set(roomJid, { occupants: new Map() })
      }
      return { rooms: newRooms, roomEntities: newEntities, roomMeta: newMeta, roomRuntime: newRuntime }
    })
  },

  removeBookmark: (roomJid) => {
    set((state) => {
      const newRooms = new Map(state.rooms)
      const newEntities = new Map(state.roomEntities)
      const newMeta = new Map(state.roomMeta)
      const newRuntime = new Map(state.roomRuntime)
      let canceled: Partial<RoomState> = {}

      const existing = newRooms.get(roomJid)
      if (existing) {
        if (existing.joined) {
          // Room is joined, just remove bookmark flag and persistent notify setting
          newRooms.set(roomJid, {
            ...existing,
            isBookmarked: false,
            autojoin: undefined,
            password: undefined,
            bookmarkNick: undefined,
            // The bookmark is gone, so nothing of another client's is left to keep
            bookmarkExtensions: [],
            notifyAllPersistent: undefined,
            notifyOffPersistent: undefined,
          })

          // Update entity
          const existingEntity = newEntities.get(roomJid)
          if (existingEntity) {
            newEntities.set(roomJid, {
              ...existingEntity,
              isBookmarked: false,
              autojoin: undefined,
              password: undefined,
              bookmarkNick: undefined,
              bookmarkExtensions: [],
            })
          }

          // Update metadata
          const existingMeta = newMeta.get(roomJid)
          if (existingMeta) {
            newMeta.set(roomJid, { ...existingMeta, notifyAllPersistent: undefined, notifyOffPersistent: undefined })
          }
        } else {
          // Room not joined and no longer bookmarked, remove it
          newRooms.delete(roomJid)
          newEntities.delete(roomJid)
          newMeta.delete(roomJid)
          newRuntime.delete(roomJid)
          canceled = cancelRoomActivation(state, roomJid)
        }
      }
      return { rooms: newRooms, roomEntities: newEntities, roomMeta: newMeta, roomRuntime: newRuntime, ...canceled }
    })
  },

  // Non-anonymous room acknowledgement (issue #37)
  acknowledgeNonAnonymousRoom: (roomJid) => {
    set((state) => {
      if (state.acknowledgedNonAnonymousRooms.has(roomJid)) return {}
      const acked = new Set(state.acknowledgedNonAnonymousRooms)
      acked.add(roomJid)
      saveNonAnonAckToStorage(acked)
      return { acknowledgedNonAnonymousRooms: acked }
    })
  },

  isNonAnonymousRoomAcknowledged: (roomJid) => get().acknowledgedNonAnonymousRooms?.has(roomJid) ?? false,

  // Notification settings
  setNotifyLevel: (roomJid, level, persistent = false) => {
    set((state) => {
      const newRooms = new Map(state.rooms)
      const existing = newRooms.get(roomJid)
      if (!existing) return state

      const updates = notifyLevelUpdates(level, persistent)
      newRooms.set(roomJid, { ...existing, ...updates })

      // Update metadata
      const newMeta = new Map(state.roomMeta)
      const existingMeta = newMeta.get(roomJid)
      if (existingMeta) newMeta.set(roomJid, { ...existingMeta, ...updates })

      return { rooms: newRooms, roomMeta: newMeta }
    })
  },

  setNotifyAll: (roomJid, notifyAll, persistent = false) => {
    get().setNotifyLevel(roomJid, notifyAll ? 'all' : 'mentions', persistent)
  },

  // Easter egg animations
  triggerAnimation: (roomJid, animation, senderName) => {
    set({ activeAnimation: { roomJid, animation, senderName } })
  },

  clearAnimation: () => {
    set({ activeAnimation: null })
  },

  setTargetMessageId: (id) => {
    set({ targetMessageId: id })
  },

  // Draft management (persisted to localStorage)
  setDraft: (roomJid, text, options) => {
    set((state) => {
      const newDrafts = draftState.setDraft(state.drafts, roomJid, text)
      const ordinaryDrafts = new Set(state.ordinaryDrafts)
      if (!text.trim()) ordinaryDrafts.delete(roomJid)
      else if (options?.ordinary) ordinaryDrafts.add(roomJid)
      else if (state.drafts.get(roomJid) !== text) ordinaryDrafts.delete(roomJid)
      saveDraftsToStorage(newDrafts, ordinaryDrafts)
      return { drafts: newDrafts, ordinaryDrafts }
    })
  },

  getDraft: (roomJid) => {
    return draftState.getDraft(get().drafts, roomJid)
  },

  clearDraft: (roomJid) => {
    set((state) => {
      const newDrafts = draftState.clearDraft(state.drafts, roomJid)
      const ordinaryDrafts = new Set(state.ordinaryDrafts)
      ordinaryDrafts.delete(roomJid)
      saveDraftsToStorage(newDrafts, ordinaryDrafts)
      return { drafts: newDrafts, ordinaryDrafts }
    })
  },

  // Poll vote tracking
  recordPollVote: (roomJid, messageId) => {
    set((state) => {
      const newVotedPolls = new Map(state.votedPollIds)
      const roomSet = new Set(newVotedPolls.get(roomJid) ?? [])
      roomSet.add(messageId)
      newVotedPolls.set(roomJid, roomSet)
      saveVotedPollsToStorage(newVotedPolls)
      return { votedPollIds: newVotedPolls }
    })
  },

  removePollVote: (roomJid, messageId) => {
    set((state) => {
      const newVotedPolls = new Map(state.votedPollIds)
      const existing = newVotedPolls.get(roomJid)
      if (!existing?.has(messageId)) return state
      const roomSet = new Set(existing)
      roomSet.delete(messageId)
      if (roomSet.size === 0) {
        newVotedPolls.delete(roomJid)
      } else {
        newVotedPolls.set(roomJid, roomSet)
      }
      saveVotedPollsToStorage(newVotedPolls)
      return { votedPollIds: newVotedPolls }
    })
  },

  getVotedPollIds: (roomJid) => {
    return get().votedPollIds.get(roomJid) ?? EMPTY_SET
  },

  dismissPoll: (roomJid, messageId) => {
    set((state) => {
      const newDismissed = new Map(state.dismissedPollIds)
      const roomSet = new Set(newDismissed.get(roomJid) ?? [])
      roomSet.add(messageId)
      newDismissed.set(roomJid, roomSet)
      saveDismissedPollsToStorage(newDismissed)
      return { dismissedPollIds: newDismissed }
    })
  },

  getDismissedPollIds: (roomJid) => {
    return get().dismissedPollIds.get(roomJid) ?? EMPTY_SET
  },

  // IndexedDB cache loading
  // For initial load (no 'before'), loads the LATEST 100 messages to show most recent first
  ...createCacheLoaders(roomCacheLoaderAdapter, set, get),

  // Load the latest non-ignored message from cache for sidebar preview
  // This doesn't modify the messages array - it only updates lastMessage
  loadPreviewFromCache: async (roomJid) => {
    const isCurrent = captureRoomCacheRead(roomJid)
    if (!messageCache.isMessageCacheAvailable()) {
      return null
    }

    // Check if room exists first - no point querying cache for non-existent rooms
    if (!get().rooms.has(roomJid)) {
      return null
    }

    try {
      // Fetch a small batch so we can skip ignored users' messages
      const cachedMessages = await messageCache.getMessages('room', roomJid, {
        limit: 10,
        latest: true,
      })

      if (!isCurrent()) return null

      if (cachedMessages.length > 0) {
        flushPendingRoomOccupants(roomJid)
        const room = get().rooms.get(roomJid)
        if (!room) return null
        const latestMessage = findLastNonIgnoredMessage(cachedMessages, roomJid, room.nickToJidCache)
        if (!latestMessage) return null

        // Update only lastMessage in metadata and combined room
        set((state) => {
          if (!isCurrent()) return state
          const room = state.rooms.get(roomJid)
          const meta = state.roomMeta.get(roomJid)
          if (!room || !meta) return state

          // Only update if we don't already have a lastMessage or if cached is newer
          if (!shouldUpdateLastMessage(meta.lastMessage, latestMessage)) return state

          const newMeta = new Map(state.roomMeta)
          newMeta.set(roomJid, { ...meta, lastMessage: latestMessage })

          const newRooms = new Map(state.rooms)
          newRooms.set(roomJid, { ...room, lastMessage: latestMessage })

          return { roomMeta: newMeta, rooms: newRooms }
        })

        return isCurrent() ? latestMessage : null
      }

      return null
    } catch (error) {
      console.error('Failed to load room preview from IndexedDB:', error)
      return null
    }
  },

  // Batched sidebar-preview hydration from the durable cache (see interface doc).
  // Reads every bookmarked/joined room's newest cached message in parallel, then
  // applies all previews in ONE set() so the sidebar re-sorts exactly once.
  hydratePreviewsFromCache: async () => {
    if (!messageCache.isMessageCacheAvailable()) return

    // Snapshot the rooms the sidebar actually orders (bookmarked or joined).
    const rooms = Array.from(get().rooms.values()).filter((r) => r.isBookmarked || r.joined)
    if (rooms.length === 0) return

    // Read caches in parallel (IndexedDB reads are cheap and non-blocking).
    const previews = await Promise.all(
      rooms.map(async (room) => {
        const isCurrent = captureRoomCacheRead(room.jid)
        try {
          const cachedMessages = await messageCache.getMessages('room', room.jid, { limit: 10, latest: true })
          if (!isCurrent() || cachedMessages.length === 0) return null
          return { roomJid: room.jid, cachedMessages, isCurrent }
        } catch {
          // Best-effort per room - one room's cache failure shouldn't block others.
          return null
        }
      })
    )

    const updates = previews.filter(p => p !== null)
    if (updates.length === 0) return
    for (const { roomJid, isCurrent } of updates) {
      if (isCurrent()) flushPendingRoomOccupants(roomJid)
    }

    // Apply every preview in a single write. shouldUpdateLastMessage guards against
    // clobbering a fresher preview that a join/catch-up may have set in the meantime.
    set((state) => {
      const newMeta = new Map(state.roomMeta)
      const newRooms = new Map(state.rooms)
      let changed = false
      for (const { roomJid, cachedMessages, isCurrent } of updates) {
        if (!isCurrent()) continue
        const room = state.rooms.get(roomJid)
        const meta = state.roomMeta.get(roomJid)
        if (!room || !meta) continue
        const latest = findLastNonIgnoredMessage(cachedMessages, roomJid, room.nickToJidCache)
        if (!latest) continue
        if (!shouldUpdateLastMessage(meta.lastMessage, latest)) continue
        newMeta.set(roomJid, { ...meta, lastMessage: latest })
        newRooms.set(roomJid, { ...room, lastMessage: latest })
        changed = true
      }
      if (!changed) return state
      return { roomMeta: newMeta, rooms: newRooms }
    })
  },

  // MAM state management (XEP-0313 for MUC rooms)
  setRoomMAMLoading: (roomJid, isLoading, requestId) => {
    set((state) => {
      const mamQueryStates = mamState.setMAMLoading(state.mamQueryStates, roomJid, isLoading, requestId)
      if (isLoading) {
        mamQueryStates.set(roomJid, { ...mamState.getMAMQueryState(mamQueryStates, roomJid),
          emptyArchiveMembership: state.roomEntities.get(roomJid)?.joined
            ? mamState.getMAMQueryState(mamQueryStates, roomJid).emptyArchiveMembership ?? {}
            : undefined })
      }
      return { mamQueryStates }
    })
    if (!isLoading) roomReadTracker.resumeDeferredRecounts(roomJid)
  },

  setRoomMAMError: (roomJid, error, requestId) => {
    set((state) => ({
      mamQueryStates: mamState.setMAMError(state.mamQueryStates, roomJid, error, requestId),
    }))
  },

  mergeRoomMAMMessages: (roomJid, archivePage, page, complete, direction, options = {}) => {
    flushPendingRoomOccupants(roomJid)
    const { isFetchLatest = false } = options
    const run = roomArchiveMerge.begin(roomJid, archivePage, page, complete, direction, options)
    const mamMessages = run.messages

    // Captured from inside set() so the post-set MDS marker resolution can read the
    // merged array even for a non-active room (whose array isn't resident).
    let mergedForMarker: RoomMessage[] = []
    // Set when a forward catch-up merge for a non-active room extends
    // contiguous history past the read pointer with new messages — triggers
    // the archive-derived recount after this set().
    let shouldRecountAfterMerge = false
    set((state) => {
      const room = state.rooms.get(roomJid)
      if (!room) return state

      // Get existing messages for this room
      const existingMessages = state.messages.get(roomJid) ?? []

      // Shared timeline machine: archive-id backfill onto resident messages
      // (so an outgoing reflection gains its MAM cursor — was a chat-only
      // behavior before the extraction), direction-aware merge (backward =
      // optimized prepend + keep-oldest, forward = full sort + keep-newest),
      // dedupe, eviction reporting, and the live-edge gate for a parked window.
      const { merged, resident, gated, newMessages: newFromMAM, patched, newestEvicted } = timeline.mergeArchive(
        existingMessages,
        mamMessages,
        direction,
        roomTimelineConfig(),
        isFetchLatest,
        state.windowAtLiveEdge.get(roomJid) !== false
      )
      mergedForMarker = merged

      // The MAM query state, the persisted gap and coverage sync, and this page's own durable
      // write — see createArchiveMerge for the crash-window protocol they follow.
      const plan = run.storePage({
        gaps: state.roomGaps,
        coverage: state.roomCoverage,
        mamStates: state.mamQueryStates,
        existing: existingMessages,
        merged,
        newMessages: newFromMAM,
        patched,
      })
      const newStates = plan.mamStates
      const gapsAfterMerge = plan.gapsAfterMerge
      const coverageAfterMerge = plan.coverageAfterMerge

      // If no new messages (all duplicates), only update MAM state - skip room messages
      // This prevents unnecessary re-renders when merging duplicates.
      // Exception: a stanzaId backfill onto existing RAM messages must persist —
      // but only for the ACTIVE room (non-active rooms keep no resident array).
      if (newFromMAM.length === 0) {
        if (patched.length === 0 || state.activeRoomJid !== roomJid) {
          return { mamQueryStates: newStates, roomGaps: gapsAfterMerge, roomCoverage: coverageAfterMerge }
        }
        const backfilled = withRoomMessageWindow(state, roomJid, resident, { mamStates: newStates })
        return { mamQueryStates: newStates, ...backfilled, roomGaps: gapsAfterMerge, roomCoverage: coverageAfterMerge }
      }

      // Sidebar preview via the shared policy: only replace when the merged set's
      // newest non-ignored message genuinely supersedes the current preview (a
      // backward merge whose keep-oldest trim evicted the newest tail must not
      // regress the sidebar) or heals its encrypted fallback after a deferred decrypt.
      const { lastMessage } = derivePreviewAfterMerge(room.lastMessage, merged, (msgs) =>
        findLastNonIgnoredMessage(msgs, roomJid, room.nickToJidCache)
      )

      const newMeta = new Map(state.roomMeta)
      const existingMeta = newMeta.get(roomJid)
      if (existingMeta) {
        newMeta.set(roomJid, { ...existingMeta, lastMessage })
      }

      // NON-ACTIVE room (background catch-up): the messages are now durable in
      // IndexedDB and the preview / gap / cursor are updated — but we do NOT
      // populate the resident array. Only the active room is kept in RAM, so a
      // reconnect's forward catch-up can't refill a backgrounded room toward the
      // cap (the switch-mount freeze). It rehydrates from cache on open.
      if (state.activeRoomJid !== roomJid) {
        const newRooms = new Map(state.rooms)
        newRooms.set(roomJid, { ...room, lastMessage })

        // Badge hydration (spec §1): a forward merge extends contiguous
        // history past the read pointer, so an unopened room may regain its
        // badge after catch-up — the COUNT is derived from the archive (see
        // recomputeUnreadForRoom), never from this page-scoped merged slice.
        // The merge itself writes NO read pointer: a fresh entity's floor
        // comes from the room's `historyFloor`, and an outgoing-message advance
        // would be an inference built on nick-attributed `isOutgoing` that the
        // forward-only pointer cannot take back. Backward merges only prepend
        // older history (nothing after the pointer changes).
        if (plan.extendsHistoryPastFloor) shouldRecountAfterMerge = true

        // roomRuntime deliberately untouched.
        return { rooms: newRooms, roomMeta: newMeta, mamQueryStates: newStates, roomGaps: gapsAfterMerge, roomCoverage: coverageAfterMerge }
      }

      // ACTIVE room: populate the resident array (foreground catch-up / scroll-up).
      const written = withRoomMessageWindow(state, roomJid, resident, {
        roomPatch: { lastMessage },
        mamStates: newStates,
        ...(newestEvicted
          ? { atLiveEdge: false }
          : isFetchLatest && newFromMAM.length > 0 && !gated
            ? { atLiveEdge: true }
            : {}),
      })

      // Accepted edge case: a fresh-session bail fetch-latest while the user is
      // scrolled up inside a window still at the live edge can evict resident
      // messages via keep-newest and jump the window to live — same class as
      // jump-to-latest. The content-anchor scroll restore then degrades to an
      // estimate rather than an exact reposition.

      return { mamQueryStates: newStates, ...written, roomMeta: newMeta, roomGaps: gapsAfterMerge, roomCoverage: coverageAfterMerge }
    })

    run.settled({ merged: mergedForMarker, recount: shouldRecountAfterMerge })
  },

  clearRoomGapAnchor: (roomJid, purgedStartId) => {
    set((state) => {
      const next = clearGapAnchor(state.roomGaps, roomJid, purgedStartId)
      if (!next) return state
      saveGapsToStorage(next)
      return { roomGaps: next }
    })
  },

  getRoomCoverage: (roomJid) => get().roomCoverage.get(roomJid),

  clearRoomCoverage: (roomJid, ifBottomId) => {
    roomArchiveMerge.noteCoveragePurged(roomJid, ifBottomId)
    set((state) => {
      const next = clearCoverageEntry(state.roomCoverage, roomJid, ifBottomId)
      if (!next) return state
      // roomStore has no persist middleware: it writes this map itself.
      saveCoverageToStorage(next)
      return { roomCoverage: next }
    })
  },

  getRoomMAMQueryState: (roomJid) => {
    return mamState.getMAMQueryState(get().mamQueryStates, roomJid)
  },

  resetRoomMAMStates: () => {
    set({ mamQueryStates: new Map() })
  },

  /**
   * Update only the lastMessage preview for a room without affecting message history.
   * Used by MAM preview refresh to update sidebar displays.
   */
  updateLastMessagePreview: (roomJid, lastMessage) => {
    flushPendingRoomOccupants(roomJid)
    set((state) => {
      const room = state.rooms.get(roomJid)
      const meta = state.roomMeta.get(roomJid)
      if (!room || !meta) return state

      // Skip messages from ignored users
      const ignoredUsers = ignoreStore.getState().getIgnoredForRoom(roomJid)
      if (isMessageFromIgnoredUser(ignoredUsers, lastMessage, room.nickToJidCache)) return state

      // Never let a bodiless signal placeholder (e.g. an encrypted reaction
      // replayed from MAM before its key was available) become the sidebar
      // preview — parity with chatStore.updateLastMessagePreview (#524).
      if (!isPreviewableMessage(lastMessage)) return state

      // A resolved copy of the same message may keep its original timestamp.
      if (!shouldReplaceLastMessage(meta.lastMessage, lastMessage) && !isResolvedSamePreview(meta.lastMessage, lastMessage)) return state

      // Update metadata map
      const newMeta = new Map(state.roomMeta)
      newMeta.set(roomJid, { ...meta, lastMessage })

      // Update combined map for backward compatibility
      const newRooms = new Map(state.rooms)
      newRooms.set(roomJid, { ...room, lastMessage })

      return { roomMeta: newMeta, rooms: newRooms }
    })
  },

  // Computed
  // Note: These return stable references (EMPTY_*_ARRAY) when empty to prevent infinite re-renders
  joinedRooms: () => {
    const rooms = get().rooms
    if (rooms === _cachedJoinedRoomsSource) return _cachedJoinedRooms
    _cachedJoinedRoomsSource = rooms
    const result = Array.from(rooms.values()).filter(r => r.joined)
    _cachedJoinedRooms = result.length > 0 ? result : EMPTY_ROOM_ARRAY
    return _cachedJoinedRooms
  },

  bookmarkedRooms: () => {
    const rooms = get().rooms
    if (rooms === _cachedBookmarkedRoomsSource) return _cachedBookmarkedRooms
    _cachedBookmarkedRoomsSource = rooms
    const result = Array.from(rooms.values()).filter(r => r.isBookmarked)
    _cachedBookmarkedRooms = result.length > 0 ? result : EMPTY_ROOM_ARRAY
    return _cachedBookmarkedRooms
  },

  allRooms: () => {
    const rooms = get().rooms
    if (rooms === _cachedAllRoomsSource) return _cachedAllRooms
    _cachedAllRoomsSource = rooms
    // Return all rooms that are either bookmarked or joined
    const result = Array.from(rooms.values()).filter(r => r.isBookmarked || r.joined)
    if (result.length === 0) {
      _cachedAllRooms = EMPTY_ROOM_ARRAY
      return EMPTY_ROOM_ARRAY
    }

    // Sort by lastInteractedAt descending (most recent first)
    // For non-muted rooms, this updates on every new message (like 1:1 conversations)
    // For muted rooms, this only updates when the user explicitly opens the room
    result.sort((a, b) => {
      // Use lastInteractedAt if available, fall back to lastMessage timestamp, then creation/join time
      const aTime = a.lastInteractedAt?.getTime() ?? a.lastMessage?.timestamp?.getTime() ?? 0
      const bTime = b.lastInteractedAt?.getTime() ?? b.lastMessage?.timestamp?.getTime() ?? 0
      return bTime - aTime // Descending (most recent first)
    })
    _cachedAllRooms = result
    return result
  },

  roomSidebarJids: () => {
    const all = get().allRooms() // activity-sorted; bookmarked || joined
    if (all.length === 0) return EMPTY_SIDEBAR_JIDS
    // Partition into the sidebar's three sections. Section + JID are encoded into a
    // single string (space-separated; JIDs and section codes never contain spaces)
    // so the result is a flat string[] that compares cleanly under useShallow — the
    // list re-renders only when membership, order, or section actually changes, not
    // when a room's messages / unread / last-message-preview change.
    const quick: string[] = []
    const joined: string[] = []
    const bookmarkedNotJoined: Room[] = []
    for (const r of all) {
      if (r.isQuickChat) quick.push(`quick ${r.jid}`)
      else if (r.joined || r.isJoining) joined.push(`joined ${r.jid}`)
      else if (r.isBookmarked) bookmarkedNotJoined.push(r)
    }
    // Bookmarked-but-not-joined rooms are listed alphabetically by name.
    bookmarkedNotJoined.sort((a, b) =>
      (a.name || a.jid).toLowerCase().localeCompare((b.name || b.jid).toLowerCase())
    )
    return [
      ...quick,
      ...joined,
      ...bookmarkedNotJoined.map(r => `bookmarked ${r.jid}`),
    ]
  },

  quickChatRooms: () => {
    const rooms = get().rooms
    if (rooms === _cachedQuickChatRoomsSource) return _cachedQuickChatRooms
    _cachedQuickChatRoomsSource = rooms
    const result = Array.from(rooms.values()).filter(r => r.isQuickChat)
    _cachedQuickChatRooms = result.length > 0 ? result : EMPTY_ROOM_ARRAY
    return _cachedQuickChatRooms
  },

  activeRoom: () => {
    const { rooms, activeRoomJid } = get()
    return activeRoomJid ? rooms.get(activeRoomJid) : undefined
  },

  activeMessages: () => {
    const jid = get().activeRoomJid
    return (jid ? get().messages.get(jid) : undefined) ?? EMPTY_MESSAGE_ARRAY
  },

  totalMentionsCount: () => {
    let total = 0
    for (const [jid, entity] of get().roomEntities) {
      if (entity.joined) {
        const meta = get().roomMeta.get(jid)
        if (meta) total += meta.mentionsCount
      }
    }
    return total
  },

  totalUnreadCount: () => {
    let total = 0
    for (const [jid, entity] of get().roomEntities) {
      if (entity.joined) {
        const meta = get().roomMeta.get(jid)
        if (meta) total += meta.unreadCount
      }
    }
    return total
  },

  totalNotifiableUnreadCount: () => {
    let total = 0
    for (const [jid, entity] of get().roomEntities) {
      if (entity.joined) {
        const meta = get().roomMeta.get(jid)
        if (meta && notifiesForAllMessages(meta)) {
          total += meta.unreadCount
        }
      }
    }
    return total
  },

  roomsWithUnreadCount: () => {
    // Count rooms that would show a badge in the UI:
    // - Rooms with mentions (always show badge)
    // - Rooms with notifyAll enabled and any unread messages
    let count = 0
    for (const [jid, entity] of get().roomEntities) {
      if (entity.joined) {
        const meta = get().roomMeta.get(jid)
        if (meta) {
          if (hasBadgeActivity(meta)) count++
        }
      }
    }
    return count
  },
  roomTabIndicator: () => {
    let hasNeutral = false
    for (const [jid, entity] of get().roomEntities) {
      const meta = get().roomMeta.get(jid)
      if (!meta) continue
      // Same per-room predicate the room list uses, so rail and list agree.
      const tone = roomActivityTone({ ...entity, ...meta })
      if (tone === 'accent') return 'accent'
      if (tone === 'neutral') hasNeutral = true
    }
    return hasNeutral ? 'neutral' : 'none'
  },
})))
)

roomStore.subscribe((state, previous) => {
  if (state.firstNewMessageMarkers === previous.firstNewMessageMarkers
    && state.messages === previous.messages
    && state.lastArrivedMessage === previous.lastArrivedMessage) return
  const counts = notifState.nextDividerCounts(
    state.firstNewMessageCounts,
    { markers: state.firstNewMessageMarkers, messages: state.messages, lastArrivedMessage: state.lastArrivedMessage },
    { markers: previous.firstNewMessageMarkers, messages: previous.messages, lastArrivedMessage: previous.lastArrivedMessage },
    'room',
  )
  if (counts !== state.firstNewMessageCounts) roomStore.setState({ firstNewMessageCounts: counts })
})

// A remote read marker no loaded slice could place waits for messages; their arrival is the only
// thing that can make it placeable.
roomStore.subscribe((state, previous) => {
  const roomJid = state.activeRoomJid
  if (!roomJid) return
  if (state.messages.get(roomJid) === previous.messages.get(roomJid)) return
  roomReadTracker.retryRemoteDivider(roomJid)
})

function refreshRoomVisibility(roomJid: string): void {
  roomReadTracker.noteUnreadInputsChanged(roomJid)
  const room = roomStore.getState().rooms.get(roomJid)
  if (room?.supportsMAM && !room.isQuickChat) roomReadTracker.scheduleRecount(roomJid)
}

ignoreStore.subscribe((state, previous) => {
  if (state.ignoredUsers === previous.ignoredUsers) return
  for (const roomJid of roomStore.getState().rooms.keys()) {
    if (state.ignoredUsers[roomJid] === previous.ignoredUsers[roomJid]) continue
    refreshRoomVisibility(roomJid)
  }
})

function sameNickToJidMappings(current?: Map<string, string>, previous?: Map<string, string>): boolean {
  if (current === previous) return true
  if ((current?.size ?? 0) !== (previous?.size ?? 0)) return false
  for (const [nick, jid] of current ?? []) {
    if (previous?.get(nick) !== jid) return false
  }
  return true
}

// Presence can supply a real JID for cached history that has no occupant ID.
roomStore.subscribe((state, previous) => {
  if (state.roomRuntime === previous.roomRuntime) return
  for (const [roomJid, runtime] of state.roomRuntime) {
    const before = previous.roomRuntime.get(roomJid)
    if (!before || sameNickToJidMappings(runtime.nickToJidCache, before.nickToJidCache)) continue
    const users = ignoreStore.getState().getIgnoredForRoom(roomJid)
    if (users.length) refreshRoomVisibility(roomJid)
  }
})
