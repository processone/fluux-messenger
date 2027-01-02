import { withoutLegacyRoomAuthority, backfillRoomStanzaId, getRoomModerationId, mergeRoomStanzaId, roomStanzaIdsMergeable } from './roomStanzaId'

/**
 * Message cache using IndexedDB for unlimited message storage.
 *
 * Provides persistent storage for chat and room messages with efficient
 * querying by conversation/room and timestamp for pagination.
 *
 * Uses the 'idb' library for clean async/await API.
 */

import { moderationMetadata, roomRetractionAuthorized, roomRetractionRecordApplies, type ModerationMetadata } from './moderation'
import { openDB, type IDBPDatabase, type DBSchema, type IDBPObjectStore } from 'idb'
import { openGuarded } from './idbConnection'
import { beginCacheMigration, resetCacheMigration } from '../stores/cacheMigrationStore'
// Imported from the declaring modules rather than the `core/types` barrel:
// the barrel also re-exports the store-binding port, which names
// `GetMessagesOptions` from this file, so going through it would make the two
// mutually recursive.
import type { Message } from '../core/types/chat'
import type { RoomMessage, RoomMessageTarget, SavedRoomReference } from '../core/types/room'
import { MAM_CACHE_LOAD_LIMIT } from './mamCatchUpUtils'
import { mergeJoinHistoryOrder } from './roomJoinHistoryOrder'
import { isNoLocalStore, isCleartextEditOfEncrypted, refusesCleartextEdit, captureContentSource, resolveCorrectionUpdates, compareCorrectionRevisions, canReplaceCorrection, sameCorrection, mergeCorrectionMetadata, correctionContent, type CorrectionUpdates, type MessageImplState } from '../core/types/message-internal'
import { captureStorageScope, getStorageScopeJid } from './storageScope'
import { notifyChatIdentityChange } from './chatIdentityObserver'
import { emitMessageCacheUpdate } from './messageCacheUpdates'
import {
  archiveIdentityConflict,
  chatArchiveConflict,
  sameChatMessage,
  isRewrappedLegacyChatCopy,
  selectRoomReference,
  adoptDeliveryEvidence,
  canMergeOccupantSet,
  canonicalKey,
  isFirstDelivery,
  selectMergeTargets,
  selectRoomMergeTargets,
  CHAT_SCOPE,
  chatMessageAuthor,
  extendOccupantComponent,
  firstDeliveryConflict,
  identityKeys,
  isFallbackKey,
  correctionReferenceKeys,
  receiptQualifiedKey,
  type MessageActor,
  identityFieldsEqual,
  identityProbes,
  mergeableOccupantCandidates,
  occupantConflict,
  referenceProbes,
  resolveMessageReference,
  selectedRoomRows,
  correctionReferences,
  type CorrectionReferences,
  roomMessageAuthor,
  roomScope,
  sameLogicalMessage,
  sharesChatRecoveryIdentity,
  sameVerifiedChatOccurrence,
  sharesChatRetractionProof,
  coversChatRetractionProof,
  chatArchivePair,
  selectChatArchiveRow,
  mergedChatRetractionMask,
  type ChatRetractionIdentity,
  findMessageRowIndex,
  messageRowRef,
  tierKey,
  type MessageRowRef,
  type IdentityFields,
  type IdentityTier,
  type RoomIdentityFields,
} from './messageIdentity'
import {
  adoptPendingRetraction,
  pendingRetractionAtForReference,
  type PendingRetractionIdentity,
  type PendingRetractionAlias,
  chatPendingRetractionAliases,
  chatRetractionAliases,
  noteRetractedIdentity,
  roomPendingRetractionAliases,
  roomRetractionAliases,
  retractedAtForIdentity,
  verifiedChatArchiveAlias,
  type RetractionScope,
  attachRetractionLedgerSink,
  clearRetractionLedger,
  ensureRetractionLedger,
  type VerifiedRetraction,
} from './retractedIdentities'
import { reactionUpdate, mergeReactionState } from './reactions'
import { refusesPreviewOfCopy, refusesUnauthenticatedSignal, rowSignalAuthentication, type SignalRow, type SignalActor, type SignalTarget } from './signalAuthentication'
import { archiveSignalActor, archiveSignalKey, refusesArchiveSignal, type ArchiveAction, type ArchiveSignal, type StoredArchiveSignal } from './archiveSignal'
import * as retractionLedgerStore from './retractionLedgerStore'

import {
  makeCacheOrderKey,
  compareExact,
  isAfterBoundary,
  isRenderableStoredMessage,
  type ExactPosition,
  exactPosition,
  refreshedRoomReplayPosition,
  type PointerOrder,
} from '../stores/shared/readState'
import { buildMessageIdentityIndex, nextPositionSharingIdentity, sortMessagesByTimestamp } from '../stores/shared/messageArrayUtils'

const DB_NAME = 'fluux-message-cache'
// v3: add a SPARSE index on `encryptedPayload` so deferred decryption can list
// only the messages still awaiting a key — without scanning the whole archive.
// v4: canonicalize the room archive — one cached row per logical message. A fresh
// canonically-keyed store (identityKeys[]/ids[] multiEntry + room_ts_from_id order
// index) replaces the old room store; the v4 upgrade streams every legacy row
// through the identity-resolving upsert into it and aborts atomically on failure.
// v5: canonicalize the 1:1 chat archive on the same pattern. A client id names a
// stanza, not a message — a client that restarts may re-issue one it already used —
// so the pre-v5 `keyPath: 'id'` let a later message OVERWRITE an earlier one and
// inherit its retraction tombstone, destroying both bodies durably. A fresh
// canonically-keyed store (identityKeys[]/ids[] multiEntry) replaces it; the v5
// upgrade streams every legacy row through the identity-resolving upsert into it
// and aborts atomically on failure.
// v7: scrub retained content only on rows already flagged `isRetracted` (#1349).
// v8: authenticated archive signals and their target writes share one transaction.
// v10: `ownArchive` index over [conversationId, ownArchiveId], so a forwarded copy's own-archive id
// resolves without reading the conversation's history.
// v11: no bare `timestamp` index on either message store. The compound
// conv_timestamp / room_timestamp indexes serve every time-ordered read.
// v12: sparse room index for rows not reachable by their own archive ID.
// v13: sparse room correction and retraction index by archive ID.
const DB_VERSION = 13
const ARCHIVE_SIGNALS_STORE = 'archive-signals'
// The canonical chat store (v5+). Keyed by the conversation-qualified canonical key.
const MESSAGES_STORE = 'messages-canonical'
// The pre-v5 chat store. Read + cleared by the v5 migration only; never written live.
const LEGACY_MESSAGES_STORE = 'messages'
// The canonical room store (v4+). Keyed by the canonical durable identity key.
const ROOM_MESSAGES_STORE = 'room-messages-canonical'
// The pre-v4 room store. Read + cleared by the v4 migration only; never written live.
const LEGACY_ROOM_MESSAGES_STORE = 'room-messages'

/**
 * Stored message format with timestamps as numbers for efficient indexing.
 */
export interface StoredMessage
  extends Omit<Message, 'timestamp' | 'retractedAt' | 'pollClosedAt' | 'replyTo' | 'stanzaId' | 'originId'>, MessageImplState {
  /** An IndexedDB row may lack these keys; {@link deserializeMessage} restores them. */
  stanzaId?: string
  originId?: string
  /** Cache key used as the primary key in IndexedDB. See {@link chatCacheKey}. */
  cacheKey: string
  /** Every chat-scoped identity tier this row is known under (see {@link identityKeys}). */
  identityKeys: string[]
  /** Every client-generated `id` this row has absorbed (a merged row may carry more than one). */
  ids: string[]
  /** Timestamp as milliseconds since epoch for indexing */
  timestamp: number
  /** Retracted timestamp as milliseconds if message was retracted */
  retractedAt?: number
  /** Poll closed timestamp as milliseconds */
  pollClosedAt?: number
  /** Reply info with nested dates serialized */
  replyTo?: Message['replyTo']
}

/**
 * Stored room message format with timestamps as numbers for efficient indexing.
 */
export interface StoredRoomMessage
  extends Omit<RoomMessage, 'timestamp' | 'retractedAt' | 'pollClosedAt' | 'replyTo' | 'stanzaId' | 'originId' | 'occupantId' | 'receivedAt'>,
    MessageImplState {
  /** An IndexedDB row may lack these keys; {@link deserializeRoomMessage} restores them. */
  stanzaId?: string
  originId?: string
  occupantId?: string
  /** Receipt instant as milliseconds since epoch; absent on rows written before the field existed. */
  receivedAt?: number
  /** Cache key used as the primary key in IndexedDB. */
  cacheKey: string
  /** Storage-only key for rows outside the scope of archive-ID reads. */
  uncoveredRoom?: string
  /** Storage-only. Empty string marks corrections without an archive ID. */
  correctionArchiveId?: string
  /** Every room-scoped identity tier this row is known under (see {@link identityKeys}). */
  identityKeys: string[]
  /** Every client-generated `id` this row has absorbed (a merged row may carry more than one). */
  ids: string[]
  /** Timestamp as milliseconds since epoch for indexing */
  timestamp: number
  /** Retracted timestamp as milliseconds if message was retracted */
  retractedAt?: number
  /** Poll closed timestamp as milliseconds */
  pollClosedAt?: number
  /** Reply info with nested dates serialized */
  replyTo?: RoomMessage['replyTo']
}

/**
 * IndexedDB schema definition using idb's typed schema support.
 */
interface MessageCacheSchema extends DBSchema {
  [ARCHIVE_SIGNALS_STORE]: {
    key: string
    value: StoredArchiveSignal
    indexes: { conversationId: string; pendingConversation: [string, number]; sequence: number; target: [string, string] }
  }

  [MESSAGES_STORE]: {
    key: string // cacheKey — the conversation-qualified canonical identity key
    value: StoredMessage
    indexes: {
      conversationId: string
      // multiEntry over identityKeys[] — the finder resolves every identity tier here.
      identityKeys: string
      // multiEntry over ids[] — a merged row is findable by EVERY absorbed client id.
      ids: string
      conv_timestamp: [string, number]
      // Sparse: only rows carrying an own-archive id.
      ownArchive: [string, string]
      // Sparse: only messages awaiting deferred decryption are indexed here.
      encryptedPayload: string
    }
  }
  [ROOM_MESSAGES_STORE]: {
    key: string // cacheKey — the canonical durable identity key
    value: StoredRoomMessage
    indexes: {
      roomJid: string
      uncoveredRoom: string
      roomCorrections: [string, string]
      // multiEntry over identityKeys[] — the finder resolves every identity tier here.
      identityKeys: string
      // multiEntry over ids[] — a merged row is findable by EVERY absorbed client id.
      ids: string
      room_timestamp: [string, number]
      // Stable room order key (roomJid, timestamp, from, id) for the archive read path.
      room_ts_from_id: [string, number, string, string]
    }
  }
}

let dbPromise: Promise<IDBPDatabase<MessageCacheSchema>> | null = null
let dbNameForPromise: string | null = null
const retiredCacheScopes = new Map<string | null, symbol>()

let failedCorrectionScope = captureStorageScope()
let failedCorrections = new WeakMap<IDBPDatabase<MessageCacheSchema>, Map<string, MessageImplState>>()

function correctionWrite(db: IDBPDatabase<MessageCacheSchema>, key: string, updates: MessageImplState) {
  if (!failedCorrectionScope.isCurrent()) {
    failedCorrectionScope = captureStorageScope()
    failedCorrections = new WeakMap()
  }
  const failures = failedCorrections.get(db) ?? new Map<string, MessageImplState>()
  failedCorrections.set(db, failures)
  const pending = failures.get(key)
  return {
    metadata: pending ? mergeCorrectionMetadata(updates, pending) : {},
    failed(message: MessageImplState) {
      if (!message.correctionRevision) return
      const metadata = { correctionRevision: message.correctionRevision, correctionStanzaIds: message.correctionStanzaIds }
      const previous = failures.get(key)
      failures.set(key, previous && compareCorrectionRevisions(previous, metadata) > 0
        ? mergeCorrectionMetadata(previous, metadata) : mergeCorrectionMetadata(metadata, previous ?? {}))
    },
    completed(message: MessageImplState) {
      const pending = failures.get(key)
      if (pending && compareCorrectionRevisions(message, pending) >= 0) failures.delete(key)
    },
  }
}

/**
 * Check if IndexedDB is available in the current environment.
 */
function isIndexedDBAvailable(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null
  } catch {
    return false
  }
}

function getScopedDbName(scopeJid: string | null): string {
  return scopeJid ? `${DB_NAME}:${scopeJid}` : DB_NAME
}

/**
 * Get or initialize the IndexedDB database for the current account scope.
 */
function getDB(scopeJid: string | null = getStorageScopeJid(), clearingLogout = false): Promise<IDBPDatabase<MessageCacheSchema>> {
  if (!clearingLogout && retiredCacheScopes.has(scopeJid)) {
    return Promise.reject(new DOMException('Message cache session logged out', 'AbortError'))
  }
  // A read, delete or other write must stay between the saves on either side.
  openRoomBatch = undefined
  if (!isIndexedDBAvailable()) {
    return Promise.reject(new Error('IndexedDB not available'))
  }

  const targetDbName = getScopedDbName(scopeJid)

  if (!clearingLogout && dbPromise && dbNameForPromise === targetDbName) {
    return dbPromise
  }

  if (!clearingLogout && dbPromise && dbNameForPromise && dbNameForPromise !== targetDbName) {
    const previousPromise = dbPromise
    dbPromise = null
    dbNameForPromise = null
    void previousPromise.then((db) => db.close()).catch(() => {})
  }

  if (!clearingLogout) dbNameForPromise = targetDbName
  const scope = captureStorageScope()
  let migration: ReturnType<typeof beginCacheMigration> | undefined
  const opening = openGuarded((hooks) => openDB<MessageCacheSchema>(targetDbName, DB_VERSION, {
    upgrade(db, oldVersion, _newVersion, transaction) {
      if (!hooks.proceed()) {
        // The abort rejects `done`; the open's own rejection reports the outcome.
        void transaction.done.catch(() => {})
        transaction.abort()
        return
      }
      if (oldVersion > 0 && scope.isCurrent() && scope.jid === scopeJid) {
        migration = beginCacheMigration()
      }
      // Which legacy stores this upgrade has to drain. Both migrations stream through
      // the SAME version-change transaction, so they are fired once, sequentially,
      // below: two concurrent cursor walks over one transaction would interleave
      // their reads and writes.
      const drain = { chat: false, room: false }
      if (!db.objectStoreNames.contains(ARCHIVE_SIGNALS_STORE)) {
        const signals = db.createObjectStore(ARCHIVE_SIGNALS_STORE, { keyPath: 'key' })
        signals.createIndex('conversationId', 'conversationId')
        signals.createIndex('pendingConversation', ['conversationId', 'applied'])
        signals.createIndex('sequence', 'sequence')
      }

      const signals = transaction.objectStore(ARCHIVE_SIGNALS_STORE)
      if (!signals.indexNames.contains('target')) {
        signals.createIndex('target', ['conversationId', 'effect.targetId'])
      }

      if (db.objectStoreNames.contains(MESSAGES_STORE)) {
        const chatStore = transaction.objectStore(MESSAGES_STORE)
        if (!chatStore.indexNames.contains('ownArchive')) {
          chatStore.createIndex('ownArchive', ['conversationId', 'ownArchiveId'], { unique: false })
        }
      }

      // An existing store may still carry the bare timestamp index; nothing reads it.
      for (const name of [MESSAGES_STORE, ROOM_MESSAGES_STORE] as const) {
        if (!db.objectStoreNames.contains(name)) continue
        const store = transaction.objectStore(name)
        if ((store.indexNames as DOMStringList).contains('timestamp')) store.deleteIndex('timestamp')
      }

      // Chat messages store (v5 canonical). Same shape and same reasoning as the v4
      // room store below.
      if (!db.objectStoreNames.contains(MESSAGES_STORE)) {
        const msgStore = db.createObjectStore(MESSAGES_STORE, { keyPath: 'cacheKey' })
        msgStore.createIndex('conversationId', 'conversationId', { unique: false })
        msgStore.createIndex('identityKeys', 'identityKeys', { unique: false, multiEntry: true })
        msgStore.createIndex('ids', 'ids', { unique: false, multiEntry: true })
        msgStore.createIndex('conv_timestamp', ['conversationId', 'timestamp'], {
          unique: false,
        })
        msgStore.createIndex('ownArchive', ['conversationId', 'ownArchiveId'], { unique: false })
        // Sparse index — records without `encryptedPayload` are excluded.
        msgStore.createIndex('encryptedPayload', 'encryptedPayload', { unique: false })
        // `as never`: the legacy store is not in the v5 schema, so idb's typed
        // objectStoreNames.contains() would reject its name — but it can still be
        // present in an upgrading DB, which is exactly what we test for here.
        drain.chat = db.objectStoreNames.contains(LEGACY_MESSAGES_STORE as never)
      }

      // Room messages store (v4 canonical). A fresh canonically-keyed store replaces
      // the pre-v4 room store; when the legacy store is present, the migration streams
      // every legacy row through the identity-resolving upsert into it.
      if (!db.objectStoreNames.contains(ROOM_MESSAGES_STORE)) {
        const s = db.createObjectStore(ROOM_MESSAGES_STORE, { keyPath: 'cacheKey' })
        s.createIndex('roomJid', 'roomJid', { unique: false })
        // No unscoped `stanzaId` or `originId` scalar index: stanzaIds/originIds are
        // assigned per-archive and repeat across rooms, so a scalar index on either
        // would let a lookup cross rooms — and nothing queries them anyway. Every
        // stanzaId/originId query goes through the room-scoped `identityKeys` alias
        // instead (see tierKey / roomGetMessageByStanzaId /
        // roomUpdateMessageReactions).
        s.createIndex('identityKeys', 'identityKeys', { unique: false, multiEntry: true })
        s.createIndex('ids', 'ids', { unique: false, multiEntry: true })
        s.createIndex('room_timestamp', ['roomJid', 'timestamp'], { unique: false })
        s.createIndex('room_ts_from_id', ['roomJid', 'timestamp', 'from', 'id'], { unique: false })

        // See the chat store above for the `as never` cast.
        drain.room = db.objectStoreNames.contains(LEGACY_ROOM_MESSAGES_STORE as never)
      }

      // Both backfills share the schema transaction. A partial index cannot
      // safely rule out matching rows.
      if (oldVersion < 12) {
        transaction.objectStore(ROOM_MESSAGES_STORE).createIndex('uncoveredRoom', 'uncoveredRoom')
      }
      if (oldVersion < 13) {
        transaction.objectStore(ROOM_MESSAGES_STORE).createIndex('roomCorrections', ['roomJid', 'correctionArchiveId'])
      }

      // idb does NOT await this callback, and rethrowing would be an unhandled
      // rejection. Fire the migration and, on ANY failure, explicitly abort the
      // version-change transaction (which rejects openDB). The transaction stays
      // alive meanwhile via the migration's chained requests, and openDB resolves
      // only after it commits. Do not deleteObjectStore here (illegal from the
      // async continuation) — the migration clear()s the legacy stores instead.
      migrateStoresToCanonical(transaction, scopeJid, drain, oldVersion, migration?.report).catch((err) => {
        // Log before aborting: this streaming rewrite of the whole archive is the
        // riskiest path in the upgrade, and the abort otherwise swallows the cause
        // silently. Then: aborting rejects openDB (getDB's caller handles that) AND
        // rejects transaction.done with AbortError; nothing awaits `done`, so attach
        // a no-op catch first to keep the abort from surfacing as an unhandled
        // rejection, then abort.
        console.error('canonical-store migration aborted:', err)
        transaction.done.catch(() => {})
        try {
          transaction.abort()
        } catch (abortError) {
          // A failed IDB request can abort the transaction before its rejection
          // reaches this handler. abort() then throws because it is already done.
          if (!(abortError instanceof DOMException && abortError.name === 'InvalidStateError')) throw abortError
        }
      })

    },
    blocked: hooks.blocked,
    blocking: (_currentVersion, blockedVersion, event) => hooks.release(event.target as IDBDatabase, blockedVersion),
    terminated: hooks.lost,
  }), { database: targetDbName, onClosed: () => forgetConnection(ready) })

  // Every write this connection serves consults the retraction ledger, so the
  // connection is not ready before the account's stored records are in memory.
  const ready = opening.then(async (db) => {
    await ensureRetractionLedger(scopeJid)
    return db
  })
  if (!clearingLogout) dbPromise = ready
  void ready.then(() => migration?.finish(), () => {
    migration?.finish()
    // An interrupted upgrade must be retryable. A superseded account's failure
    // must not invalidate the connection opened for the new account.
    forgetConnection(ready)
  })
  return ready
}

/** Drop a connection that failed or closed, unless another one replaced it. */
function forgetConnection(connection: Promise<IDBPDatabase<MessageCacheSchema>>): void {
  if (dbPromise !== connection) return
  dbPromise = null
  dbNameForPromise = null
}

// =============================================================================
// Serialization helpers
// =============================================================================

/**
 * The primary key of a stored chat row: its canonical identity key, qualified by
 * the conversation.
 *
 * The room store gets that qualification for free — `roomScope` puts the room JID
 * in every key it derives. Chat identity keys are deliberately unscoped (see the
 * module note in `messageIdentity.ts`: they are also the retraction ledger's
 * aliases and the unread overlay's, a spelling that cannot move), so the
 * conversation is added by this helper at the storage boundary. Without it
 * two OUTGOING messages to different peers share `from` — our own JID — and would
 * collide on a reused client id, which is the defect this keying closes.
 */
export function chatCacheKey(m: Pick<Message, 'conversationId'> & IdentityFields & ChatRetractionIdentity): string {
  const archive = chatArchivePair(m)
  const identity = archive ? `archive\u0000${archive.by}\u0000${archive.id}` : canonicalKey(CHAT_SCOPE, m)
  return `${m.conversationId}\u0000${identity}`
}

// Separate namespace in the existing multi-entry index; not a reply, mutation, or merge identity.
const legacyChatReplayIndexKey = (key: string) => `legacy-replay:${key}`

/**
 * Convert a Message to storage format (Date -> number).
 */
function serializeMessage(message: Message): StoredMessage {
  const { liveCorrection: _liveCorrection, ...stored } = message as Message & MessageImplState
  const replayKey = message.securityContext?.legacyReplayKey
  return {
    ...stored,
    cacheKey: chatCacheKey(message),
    identityKeys: [
      ...identityKeys(CHAT_SCOPE, message), ...correctionReferenceKeys(CHAT_SCOPE, message),
      ...(replayKey ? [legacyChatReplayIndexKey(replayKey)] : []),
    ],
    ids: [message.id],
    timestamp: message.timestamp.getTime(),
    retractedAt: message.retractedAt?.getTime(),
    pollClosedAt: message.pollClosedAt?.getTime(),
  }
}

/**
 * Convert a stored message back to Message format (number -> Date).
 */
function deserializeMessage(stored: StoredMessage): Message {
  return {
    ...stored,
    stanzaId: stored.stanzaId,
    originId: stored.originId,
    timestamp: new Date(stored.timestamp),
    retractedAt: stored.retractedAt ? new Date(stored.retractedAt) : undefined,
    pollClosedAt: stored.pollClosedAt ? new Date(stored.pollClosedAt) : undefined,
  }
}

/**
 * Convert a RoomMessage to storage format (Date -> number).
 */
function serializeRoomMessage(message: RoomMessage): StoredRoomMessage {
  const { liveCorrection: _liveCorrection, ...stored } = message as RoomMessage & MessageImplState
  return {
    ...withoutLegacyRoomAuthority(stored),
    cacheKey: canonicalKey(roomScope(message.roomJid), message),
    identityKeys: [...identityKeys(roomScope(message.roomJid), message), ...correctionReferenceKeys(roomScope(message.roomJid), message)],
    ids: [message.id],
    timestamp: message.timestamp.getTime(),
    receivedAt: message.receivedAt?.getTime(),
    retractedAt: message.retractedAt?.getTime(),
    pollClosedAt: message.pollClosedAt?.getTime(),
  }
}

function hasRoomCorrection(row: Pick<RoomMessage, 'isEdited' | 'isRetracted' | 'isModerated'> & MessageImplState) {
  return row.isEdited || row.isRetracted || row.isModerated || row.correctionStanzaIds?.length ||
    row.correctionTimestamp != null || row.correctionRevision || row.correctionAlternatives?.length ||
    row.correctionHandoff || row.liveCorrection
}

function indexedRoomRow(row: StoredRoomMessage): StoredRoomMessage {
  // A populated stanzaId alone does not guarantee its alias exists in an older row.
  const covered = row.stanzaId && row.identityKeys.includes(tierKey(roomScope(row.roomJid), 'stanzaId', row.stanzaId))
  const uncoveredRoom = covered ? undefined : row.roomJid
  const correctionArchiveId = hasRoomCorrection(row) ? (typeof row.stanzaId === 'string' ? row.stanzaId : '') : undefined
  if (row.uncoveredRoom === uncoveredRoom && row.correctionArchiveId === correctionArchiveId) return row
  const indexed = { ...row }
  if (uncoveredRoom === undefined) delete indexed.uncoveredRoom
  else indexed.uncoveredRoom = uncoveredRoom
  if (correctionArchiveId === undefined) delete indexed.correctionArchiveId
  else indexed.correctionArchiveId = correctionArchiveId
  return indexed
}

/**
 * Convert a stored room message back to RoomMessage format (number -> Date).
 */
function deserializeRoomMessage(stored: StoredRoomMessage): RoomMessage {
  if ('uncoveredRoom' in stored || 'correctionArchiveId' in stored) {
    const { uncoveredRoom: _index, correctionArchiveId: _correction, ...message } = stored
    stored = message
  }
  return {
    ...withoutLegacyRoomAuthority(stored),
    stanzaId: stored.stanzaId,
    originId: stored.originId,
    occupantId: stored.occupantId,
    timestamp: new Date(stored.timestamp),
    receivedAt: stored.receivedAt !== undefined ? new Date(stored.receivedAt) : undefined,
    retractedAt: stored.retractedAt ? new Date(stored.retractedAt) : undefined,
    pollClosedAt: stored.pollClosedAt ? new Date(stored.pollClosedAt) : undefined,
  }
}

// =============================================================================
// Retraction enforcement (XEP-0424)
// =============================================================================

/**
 * A retracted row keeps its position and its tombstone flag and NOTHING a reader
 * could render as content. `isRenderableStoredMessage` keeps a tombstone
 * renderable on `isRetracted` alone, so stripping these does not move an unread
 * boundary or a catch-up cursor.
 *
 * `body` is required on `BaseMessage`, so it is emptied rather than deleted.
 * `replyTo` is left alone: it quotes ANOTHER message, which this retraction does
 * not cover.
 */
function scrubRetractedContent<T extends Message | StoredMessage | StoredRoomMessage>(row: T): T {
  return {
    ...row,
    body: '',
    references: undefined,
    forwarded: undefined,
    correctionAlternatives: undefined,
    originalBody: undefined,
    attachment: undefined,
    linkPreview: undefined,
    poll: undefined,
    pollClosed: undefined,
    encryptedPayload: undefined,
    unsupportedEncryption: undefined,
    ...(row.type === 'chat' && rowSignalAuthentication(row, row.from).unauthenticated && { retractionUnproven: true as const }),
  }
}

/** Whether a row flagged `isRetracted` still holds anything {@link scrubRetractedContent} removes. */
function retainsRetractedContent(row: StoredMessage | StoredRoomMessage): boolean {
  return row.isRetracted === true && (!!row.body || !!row.correctionAlternatives?.length || !!row.originalBody
    || !!row.references || !!row.forwarded || !!row.attachment || !!row.linkPreview || !!row.poll || !!row.pollClosed
    || !!row.encryptedPayload || !!row.unsupportedEncryption)
}

/**
 * The single retraction gate every cache write passes through.
 *
 * Two jobs, in order:
 * 1. Adopt a retraction the ledger recorded but the row could not carry — the
 *    retraction arrived while this very write was still in flight, so there was
 *    no row to tombstone (see `retractedIdentities.ts`).
 * 2. Strip the content of any retracted row, whatever marked it: a fresh
 *    tombstone, a re-delivered MAM copy merged onto one, or the ledger above.
 *
 * Applying it at write time rather than at the tombstoning call site is what
 * makes "no retracted body survives in the cache" hold for EVERY writer,
 * including a re-save that would otherwise resurrect the body.
 */
function enforceRetraction(
  row: StoredMessage,
  scope: RetractionScope,
  chatAliases?: readonly PendingRetractionAlias[],
): StoredMessage
function enforceRetraction(
  row: StoredRoomMessage,
  scope: RetractionScope
): StoredRoomMessage
function enforceRetraction(
  row: StoredMessage | StoredRoomMessage,
  scope: RetractionScope,
  chatAliases: readonly PendingRetractionAlias[] = [],
): StoredMessage | StoredRoomMessage {
  let next = row
  if (!next.isRetracted || next.retractionMaskOnly || scope.kind === 'room') {
    const verifiedAliases =
      scope.kind === 'room'
        ? roomRetractionAliases(next as StoredRoomMessage)
        : chatRetractionLedgerAliases(next)
    // A chat record reached through the non-unique `from+id` alias must also be
    // about THIS message: the room path has the XEP-0421 occupant-id for that,
    // 1:1 has the archive id. Without it a retraction filed under a client id
    // tombstones whatever message next carries that id.
    const isThisMessagesRetraction = (record: PendingRetractionIdentity) =>
      scope.kind === 'room'
        ? roomRetractionRecordApplies(next as StoredRoomMessage, record, scope.accountScope)
        : chatRetractionRecordApplies(next, record)
    let moderation: ModerationMetadata | undefined = moderationMetadata(next)
    const retainModeration = (record: PendingRetractionIdentity) => {
      if (record.moderation) moderation = { ...moderation, ...record.moderation }
    }
    let knownDeletion = false
    const qualifies = (record: VerifiedRetraction) => chatMessageAuthor(next, record) && sharesChatRetractionProof(next, record)
    const verifiedAt = retractedAtForIdentity(scope, verifiedAliases,
      record => isThisMessagesRetraction(record) || (scope.kind === 'chat' && qualifies(record)), record => {
        retainModeration(record)
        knownDeletion ||= scope.kind === 'chat' && chatMessageAuthor(next, record) && coversChatRetractionProof(next, record)
      })
    const pendingAt = adoptPendingRetraction(
      scope,
      scope.kind === 'room'
        ? roomPendingRetractionAliases(next as StoredRoomMessage)
        : chatAliases,
      record => scope.kind === 'room'
        ? roomRetractionAuthorized(next as StoredRoomMessage, record, scope.accountScope)
        : !record.moderation && isThisMessagesRetraction(record),
      retainModeration
    )
    const times = [next.retractedAt, verifiedAt, pendingAt].filter((time): time is number => time !== undefined)
    if (times.length > 0) {
      const retractedAt = Math.min(...times)
      const maskOnly = scope.kind === 'chat' && pendingAt === undefined && !knownDeletion
      // A compatibility mask can hide a replay without certifying any of its identifiers.
      if (!maskOnly) {
        noteRetractedIdentity(scope, scope.kind === 'chat' ? chatRetractionAliases(next) : verifiedAliases, next, retractedAt, moderation)
      }
      next = { ...next, isRetracted: true, retractedAt, retractionMaskOnly: maskOnly ? true : undefined, ...moderation }
    }
  }
  return next.isRetracted ? scrubRetractedContent(next) : next
}

export function chatRetractionRecordApplies(
  message: Pick<StoredMessage, 'from' | 'stanzaId'> & ChatRetractionIdentity & SignalTarget,
  record: PendingRetractionIdentity & Pick<VerifiedRetraction, 'ownArchive'>,
): boolean {
  const archive = chatArchivePair(message)
  if (!chatMessageAuthor(message, record)) return false
  return archive && record.ownArchive
    ? archive.id === record.ownArchive.id && archive.by === record.ownArchive.by
    : !archiveIdentityConflict(message, record)
}

function chatRetractionLedgerAliases(message: IdentityFields & ChatRetractionIdentity): string[] {
  const aliases = chatRetractionAliases(message)
  const archive = chatArchivePair(message)
  if (archive) aliases.push(verifiedChatArchiveAlias(archive.id, archive.by))
  return aliases
}

/** Keep the sidebar's ordering and message identity without exposing unchecked content. */
export function withholdChatPreview(message: Message): Message {
  return scrubRetractedContent(message)
}

/** A loaded sidebar preview does not authorize or consume an unresolved retraction. */
export function reconcileVerifiedChatRetraction(message: Message, accountScope: string | null, forRecovery = false): Message {
  let knownDeletion = message.isRetracted === true && !(message as Message & MessageImplState).retractionMaskOnly
  const qualifies = (record: VerifiedRetraction) => chatMessageAuthor(message, record) && sharesChatRetractionProof(message, record)
  const retractedAt = retractedAtForIdentity(chatScopeOf(message, accountScope), chatRetractionLedgerAliases(message),
    record => qualifies(record) || (!forRecovery && chatRetractionRecordApplies(message, record)), record => {
      knownDeletion ||= chatMessageAuthor(message, record) && coversChatRetractionProof(message, record)
    })
  if (retractedAt === undefined) return message
  const retracted: Message & MessageImplState = {
    ...message, isRetracted: true, retractedAt: new Date(retractedAt), retractionMaskOnly: knownDeletion ? undefined : true,
  }
  return scrubRetractedContent(retracted)
}

export function reconcileChatRetraction(message: Message): Message {
  const row = serializeMessage(message)
  const reconciled = enforceRetraction(row, chatScopeOf(row))
  return reconciled === row ? message : deserializeMessage(reconciled)
}

export function reconcileRoomRetraction(message: RoomMessage): RoomMessage {
  const row = serializeRoomMessage(message)
  const reconciled = enforceRetraction(row, roomScopeOf(row))
  return reconciled === row ? message : deserializeRoomMessage(reconciled)
}

/** The retraction scope a stored chat row belongs to. */
function chatScopeOf(row: { conversationId: string }, accountScope?: string | null): RetractionScope {
  return { kind: 'chat', entityId: row.conversationId, accountScope }
}

/** Keep an archived original from merging into a live row before the ledger is applied. */
function withVerifiedRoomArchiveRetraction(row: StoredRoomMessage, scopeJid?: string | null): StoredRoomMessage {
  if (!row.stanzaId || !row.originId) return row
  const aliases = [tierKey(roomScope(row.roomJid), 'stanzaId', row.stanzaId)]
  let moderation = moderationMetadata(row)
  const retractedAt = retractedAtForIdentity(roomScopeOf(row, scopeJid), aliases,
    record => row.stanzaId === record.stanzaId && roomRetractionRecordApplies(row, record, scopeJid),
    record => { if (record.moderation) moderation = { ...moderation, ...record.moderation } })
  return retractedAt === undefined ? row : scrubRetractedContent({
    ...row, ...moderation, retractedAt: minNum(row.retractedAt, retractedAt), isRetracted: true,
  })
}

/** The retraction scope a stored room row belongs to. */
function roomScopeOf(row: { roomJid: string }, accountScope?: string | null): RetractionScope {
  return { kind: 'room', entityId: row.roomJid, accountScope }
}

/**
 * Whether a tombstone row carries the retraction a ledger record describes: the
 * same actor, the row flagged `isRetracted`, compatible occupant and archive
 * identities, and every record alias present on that row. Such a record is
 * redundant with the row — every write that would ask the ledger reaches the row
 * first through the same identity keys — so the ledger may rotate it out
 * (`retractedIdentities.ts`).
 */
function tombstoneCarries(row: StoredMessage | StoredRoomMessage, record: VerifiedRetraction): boolean {
  if (row.isRetracted !== true || row.retractionMaskOnly || row.from !== record.actorJid) return false
  const entityId = 'roomJid' in row ? row.roomJid : row.conversationId
  if (entityId !== record.entityId) return false
  const occupantId = 'occupantId' in row ? row.occupantId : undefined
  if (occupantId && record.actorOccupantId && occupantId !== record.actorOccupantId) return false
  // Saved must still find the qualified tombstone by its archive ID after compaction.
  const archive = record.ownArchive
  if (archive && (row.stanzaId !== archive.id || row.ownArchiveId !== archive.id || row.ownArchiveBy !== archive.by)) return false
  if (record.receivedAt !== undefined && !(record.stanzaId && record.stanzaId === row.stanzaId) &&
    (row.retractedAt === undefined || row.retractedAt < record.receivedAt)) return false
  return !archiveIdentityConflict(row, record) && record.aliases.every(alias => row.identityKeys.includes(alias))
}

/**
 * The ledger records a cache tombstone row already carries. Only the archive
 * tiers are consulted: the `from+id` rung does not name one message, so a record
 * reachable through it alone is never classified as carried.
 */
async function classifyCarriedRetractions(
  scopeJid: string | null,
  records: readonly VerifiedRetraction[]
): Promise<Set<string>> {
  const carried = new Set<string>()
  if (records.length === 0) return carried
  const db = await getDB(scopeJid)
  const tx = db.transaction([MESSAGES_STORE, ROOM_MESSAGES_STORE], 'readonly')
  void tx.done.catch(() => {})
  const chatRows = tx.objectStore(MESSAGES_STORE).index('identityKeys')
  const roomRows = tx.objectStore(ROOM_MESSAGES_STORE).index('identityKeys')
  for (const record of records) {
    const scope = record.kind === 'room' ? roomScope(record.entityId) : CHAT_SCOPE
    for (const alias of record.aliases) {
      if (isFallbackKey(scope, alias)) continue
      const rows: (StoredMessage | StoredRoomMessage)[] = record.kind === 'room'
        ? await roomRows.getAll(alias)
        : await chatRows.getAll(alias)
      if (rows.some((row) => tombstoneCarries(row, record))) {
        carried.add(record.key)
        break
      }
    }
  }
  await tx.done
  return carried
}

attachRetractionLedgerSink({
  load: (scopeJid) => retractionLedgerStore.loadRetractions(scopeJid),
  persist: (scopeJid, puts, deletes) => retractionLedgerStore.persistRetractions(scopeJid, puts, deletes),
  classifyCarried: classifyCarriedRetractions,
  clear: (scopeJid) => retractionLedgerStore.clearRetractions(scopeJid),
  resetForTesting: retractionLedgerStore._resetRetractionLedgerStoreForTesting,
})

// =============================================================================
// v4 room-store canonicalization (identity-resolving upsert + streaming migration)
// =============================================================================

let migrationFaultForTesting = false
/** @internal test seam — force the v4 migration to throw, to verify it aborts. */
export function _setMigrationFaultForTesting(on: boolean): void {
  migrationFaultForTesting = on
}

type RoomIdentityIndex = { getAll(key: string): Promise<StoredRoomMessage[]> }

type RoomIdentityStore = {
  index(name: 'identityKeys'): RoomIdentityIndex
  index(name: 'ids'): { getAll(key: string): Promise<StoredRoomMessage[]> }
  index(name: 'roomJid'): { getAll(key: string): Promise<StoredRoomMessage[]> }
}

/** The minimal room-store surface the identity-resolving upsert needs. */
type RoomStoreLike = RoomIdentityStore & {
  get(key: string): Promise<StoredRoomMessage | undefined>
  put(v: StoredRoomMessage): Promise<unknown>
  delete(key: string): Promise<void>
}

/**
 * Every existing row in `m`'s strongest compatible identity component, de-duped
 * by cacheKey.
 */
async function findRoomRowsByIdentity(
  identityIndex: RoomIdentityIndex,
  m: StoredRoomMessage,
  excludeKey?: string
): Promise<StoredRoomMessage[]> {
  const currentKeys = identityKeys(roomScope(m.roomJid), m)
  const referencePrefix = tierKey(roomScope(m.roomJid), 'correctionStanzaId', '')
  const orderedKeys = [...currentKeys, ...m.identityKeys.filter((key) => !key.startsWith(referencePrefix) && !currentKeys.includes(key))]
  return findRoomIdentityComponent(
    identityIndex,
    m.roomJid,
    orderedKeys,
    m,
    excludeKey
  )
}

async function findRoomIdentityComponent(
  identityIndex: RoomIdentityIndex,
  roomJid: string,
  orderedKeys: readonly string[],
  incoming: RoomIdentityFields & { timestamp?: Date | number; body?: string },
  excludeKey?: string
): Promise<StoredRoomMessage[]> {
  const selected = new Map<string, StoredRoomMessage>()
  let resolved = false
  for (const key of orderedKeys) {
    // Keys are walked most-specific first, so a row reached only through the
    // from+id rung shares no authoritative tier with `incoming`; there the
    // delivery-channel clause may keep two messages apart.
    const rows = (await identityIndex.getAll(key)).filter((row) =>
      row.roomJid === roomJid &&
      row.cacheKey !== excludeKey &&
      !selected.has(row.cacheKey) &&
      roomStanzaIdsMergeable(incoming, row) &&
      !(isFallbackKey(roomScope(roomJid), key) && firstDeliveryConflict(incoming, row))
    )
    if (rows.length === 0) continue
    if (!resolved) {
      resolved = true
      for (const row of mergeableOccupantCandidates(incoming, rows)) {
        selected.set(row.cacheKey, row)
      }
      if (selected.size === 0) return []
      continue
    }
    for (const row of extendOccupantComponent(incoming, [...selected.values()], rows)) {
      selected.set(row.cacheKey, row)
    }
  }
  return selectMergeTargets(roomScope(roomJid), incoming, orderedKeys, [...selected.values()], (row) => row.identityKeys)
}

/**
 * Resolve the one cached row carrying client `id` WITHIN a room. The `ids` index is
 * store-wide and non-unique — client ids repeat across rooms, and per XEP-0359 an id
 * is unique only per (room, sender) — so a plain index `get` returns the
 * globally-first match and can land in the wrong room. Fetch every id match and keep
 * the one in this room; when the caller knows the sender, also match `from`. Returns
 * undefined when no row in the room carries the id. Shared by every room-aware
 * by-id lookup (roomGetMessage, roomUpdateMessage, roomDeleteMessage).
 */
async function findRoomRowById(
  idsIndex: { getAll(key: string): Promise<StoredRoomMessage[]> },
  roomJid: string,
  id: string,
  from?: string,
  occupantId?: string
): Promise<StoredRoomMessage | undefined> {
  const matches = await idsIndex.getAll(id)
  const sameSender = matches.filter((r) =>
    r.roomJid === roomJid &&
    (from === undefined || r.from === from)
  )
  // The MERGE-safety rule, not `selectOccupantRow`'s row-selection one: this lookup
  // feeds writes that fold rows together, so an occupant-less probe facing two
  // disagreeing occupants must resolve to neither rather than pick one.
  const mergeable = mergeableOccupantCandidates({ occupantId }, sameSender)
  return mergeable.find((candidate) =>
    !!occupantId && candidate.occupantId === occupantId
  ) ?? mergeable[0]
}

function roomRowBelongsToMessage(row: StoredRoomMessage, message: RoomMessage): boolean {
  if (occupantConflict(row, message) || !roomStanzaIdsMergeable(row, message)) return false
  const messageKeys = new Set(identityKeys(roomScope(message.roomJid), message))
  return row.identityKeys.some((key) => messageKeys.has(key))
}

/** The saved rows of a room that `reference` names at one identity tier, aliases included. */
async function readRoomReferenceTier(
  store: RoomIdentityStore,
  roomJid: string,
  tier: IdentityTier,
  reference: string
): Promise<StoredRoomMessage[]> {
  const matches = tier === 'stanzaId' || tier === 'originId' || tier === 'correctionStanzaId'
    ? await store.index('identityKeys').getAll(tierKey(roomScope(roomJid), tier, reference))
    : await store.index('ids').getAll(reference)
  return matches.filter((row) => row.roomJid === roomJid)
}

async function findRoomRowsByReference(
  store: RoomIdentityStore,
  roomJid: string,
  reference: string
): Promise<{ tier: IdentityTier; authoritative: boolean; candidates: StoredRoomMessage[] } | undefined> {
  for (const probe of referenceProbes<StoredRoomMessage>(reference, 'archive-first')) {
    const candidates = await readRoomReferenceTier(store, roomJid, probe.tier, reference)
    if (candidates.length > 0) {
      return { tier: probe.tier, authoritative: probe.authoritative, candidates }
    }
  }
  return undefined
}

async function findRoomReactionTarget(store: RoomIdentityStore, roomJid: string, reference: string) {
  const resolution = await findRoomRowsByReference(store, roomJid, reference)
  return resolution && canMergeOccupantSet(resolution.candidates) ? resolution.candidates[0] : undefined
}

/**
 * The one saved row a selected room message is ({@link selectedRoomRows}), or undefined. A selection
 * carrying an archive ID also reads the rows that carry or absorbed it, whatever their client ID.
 */
async function findSelectedRoomRow(
  store: RoomIdentityStore,
  roomJid: string,
  selection: Exclude<RoomMessageTarget, string>
): Promise<StoredRoomMessage | undefined> {
  const [byId, archived] = await Promise.all([
    readRoomReferenceTier(store, roomJid, 'fallback', selection.id),
    selection.stanzaId ? readRoomReferenceTier(store, roomJid, 'stanzaId', selection.stanzaId) : [],
  ])
  const rows = new Map(archived.map(row => [row.cacheKey, row]))
  for (const index of selectedRoomRows(byId, selection)) rows.set(byId[index].cacheKey, byId[index])
  return rows.size === 1 ? [...rows.values()][0] : undefined
}

/**
 * Core: resolve every existing row sharing any tier with `incoming` (echo,
 * live/MAM, bridge), merge them and `incoming` into one, delete the losers, put
 * the survivor. `incoming` is an already-serialized StoredRoomMessage, so callers
 * that need to PRESERVE accumulated aliases (roomUpdateMessage) union them in
 * first. `excludeKey` skips a specific existing row from the merge — used when the
 * caller already holds that row's data in `incoming` and must not merge its
 * pre-update copy back in (which the union would do, re-adding a removed reaction).
 */
async function upsertStoredRoomRow(
  store: RoomStoreLike,
  incoming: StoredRoomMessage,
  excludeKey?: string,
  scopeJid?: string | null
): Promise<StoredRoomMessage> {
  incoming = withVerifiedRoomArchiveRetraction(incoming, scopeJid)
  const matches = await findRoomRowsByIdentity(store.index('identityKeys'), incoming, excludeKey)
  let merged = incoming
  for (const row of matches) merged = roomMergeRows(merged, row)
  const collision = await store.get(merged.cacheKey)
  if (collision && collision.cacheKey !== excludeKey && !matches.some(row => row.cacheKey === collision.cacheKey)) {
    const fallbackKey = (row: StoredRoomMessage) => canonicalKey(roomScope(row.roomJid), { ...row, stanzaId: undefined, originId: undefined })
    if (getRoomModerationId(merged) && !getRoomModerationId(collision)) {
      await store.put(indexedRoomRow({ ...withoutLegacyRoomAuthority(collision), cacheKey: fallbackKey(collision) }))
    } else if (fallbackKey(merged) !== collision.cacheKey) {
      merged = { ...merged, cacheKey: fallbackKey(merged) }
    } else {
      // Two messages on one bare from+id key: a copy the finder kept apart from
      // the row already holding that key (firstDeliveryConflict,
      // selectMergeTargets). It is preserved under its receipt-qualified key
      // rather than overwriting.
      merged = { ...merged, cacheKey: receiptQualifiedKey(roomScope(merged.roomJid), merged) }
    }
  }
  const survivorKey = merged.cacheKey
  if (excludeKey && excludeKey !== survivorKey) await store.delete(excludeKey)
  for (const row of matches) if (row.cacheKey !== survivorKey) await store.delete(row.cacheKey)
  // The scrub is unconditional here BY DESIGN: only the mergeable subset is
  // absorbed, so a reused nick cannot carry another occupant's tombstone here,
  // and a first delivery is never folded into a tombstone on the bare from+id
  // rung. Two RE-deliveries that carry no occupant-id on either side remain
  // indistinguishable — there is no evidence to separate them, and inventing one
  // would need durable data the pre-XEP-0421 archive does not have.
  const written = enforceRetraction(withoutLegacyRoomAuthority(merged), roomScopeOf(merged, scopeJid))
  await store.put(indexedRoomRow(written))
  return written
}

/** Insert or merge a live-arriving message by identity (migration + archive write path). */
async function upsertRoomRowByIdentity(
  store: RoomStoreLike,
  message: RoomMessage,
  scopeJid?: string | null
): Promise<void> {
  await upsertStoredRoomRow(store, serializeRoomMessage(message), undefined, scopeJid)
}

/** Minimal cursor view over a legacy store during migration. */
type LegacyCursor<T> = { value: T; continue(): Promise<LegacyCursor<T> | null> }
/** Minimal legacy-store view: stream every row out, then empty. */
type LegacyStore<T> = { openCursor(): Promise<LegacyCursor<T> | null>; clear(): Promise<void> }
type CanonicalMigrationStore = {
  count(): Promise<number>
  getAll(query: IDBKeyRange | undefined, count: number): Promise<Array<StoredMessage | StoredRoomMessage>>
  put(row: StoredMessage | StoredRoomMessage): Promise<unknown>
}
/** Minimal version-change transaction view the streaming migration needs. */
type MigrationTransaction = { objectStore(name: string): unknown }

// Batch reads avoid a browser/storage round trip per row without loading the
// entire archive into memory. Writes preserve cacheKey, so it is a stable boundary.
const MIGRATION_BATCH_SIZE = 256

/**
 * Stream every legacy row through the identity-resolving upsert into its
 * canonical store, one cursor step at a time (never `getAll()` the whole archive
 * into memory), then empty the legacy store.
 *
 * Runs inside the version-change transaction; any throw is caught by the caller,
 * which aborts that transaction atomically — so a partial rewrite can never be
 * observed. The two stores are drained SEQUENTIALLY on purpose: they share one
 * transaction, and two concurrent cursor walks over it would interleave.
 *
 * The sparse index needs only room rows. Earlier schemas also need both
 * stores checked for missing correction aliases and retained content on
 * retractions. Only changed rows are written.
 *
 * Migrating cannot lose a row, and merges only rows the ladder already treated as
 * one message: the legacy chat store was keyed by `id`, so it held at most one row
 * per client id, and two rows collapse only when they agree on a stanza-id or an
 * origin-id. What it cannot do is UNDO a collision — a row the pre-v5 `keyPath:
 * 'id'` already overwrote is gone before the upgrade runs.
 */
async function migrateStoresToCanonical(
  transaction: MigrationTransaction,
  scopeJid: string | null,
  drain: { chat: boolean; room: boolean },
  oldVersion: number,
  report?: (processed: number, total: number) => void
): Promise<void> {
  if (drain.room) {
    const legacy = transaction.objectStore(LEGACY_ROOM_MESSAGES_STORE) as LegacyStore<StoredRoomMessage>
    const dest = transaction.objectStore(ROOM_MESSAGES_STORE) as RoomStoreLike
    let cursor = await legacy.openCursor()
    while (cursor) {
      if (migrationFaultForTesting) throw new Error('migration fault (test)')
      await upsertRoomRowByIdentity(dest, deserializeRoomMessage(cursor.value), scopeJid)
      cursor = await cursor.continue()
    }
    await legacy.clear() // now empty; a future version bump can drop it synchronously
  }
  if (drain.chat) {
    const legacy = transaction.objectStore(LEGACY_MESSAGES_STORE) as LegacyStore<StoredMessage>
    const dest = transaction.objectStore(MESSAGES_STORE) as ChatMessageStore
    let cursor = await legacy.openCursor()
    while (cursor) {
      if (migrationFaultForTesting) throw new Error('migration fault (test)')
      await upsertChatRowByIdentity(dest, deserializeMessage(cursor.value), scopeJid)
      cursor = await cursor.continue()
    }
    await legacy.clear()
  }
  const stores = oldVersion >= 11
    ? [ROOM_MESSAGES_STORE] as const
    : [MESSAGES_STORE, ROOM_MESSAGES_STORE] as const
  // Count after canonicalization: legacy rows may have merged by identity.
  const total = report ? (await Promise.all(stores.map(name =>
    (transaction.objectStore(name) as CanonicalMigrationStore).count()
  ))).reduce((sum, count) => sum + count, 0) : 0
  let processed = 0
  report?.(processed, total)
  for (const name of stores) {
    const store = transaction.objectStore(name) as CanonicalMigrationStore
    let rows = await store.getAll(undefined, MIGRATION_BATCH_SIZE)
    while (rows.length) {
      if (oldVersion >= 11) {
        // v11 already has the alias and retraction repairs. Queue independent
        // rewrites together, bounded by the current page of primary keys.
        const changes: StoredRoomMessage[] = []
        for (const row of rows) {
          if (migrationFaultForTesting) throw new Error('migration fault (test)')
          const indexed = indexedRoomRow(row as StoredRoomMessage)
          if (indexed !== row) changes.push(indexed)
        }
        await Promise.all(changes.map(async row => store.put(row)))
        processed += rows.length
        report?.(processed, total)
      } else {
        for (const row of rows) {
          if (migrationFaultForTesting) throw new Error('migration fault (test)')
          const scope = name === MESSAGES_STORE ? CHAT_SCOPE : roomScope((row as StoredRoomMessage).roomJid)
          const aliases = correctionReferenceKeys(scope, row)
          const missingAliases = aliases.some(key => !row.identityKeys.includes(key))
          // Body scrubbing must not alter any other field or touch unflagged rows;
          // the independent correction-alias backfill may still repair identityKeys.
          const retainedContent = retainsRetractedContent(row)
          let repaired = retainedContent ? scrubRetractedContent(row) : row
          if (missingAliases) repaired = { ...repaired, identityKeys: unionSorted(row.identityKeys, aliases) }
          if (name === ROOM_MESSAGES_STORE) repaired = indexedRoomRow(repaired as StoredRoomMessage)
          if (repaired !== row) await store.put(repaired)
          report?.(++processed, total)
        }
      }
      rows = await store.getAll(IDBKeyRange.lowerBound(rows[rows.length - 1].cacheKey, true), MIGRATION_BATCH_SIZE)
    }
  }
}

// =============================================================================
// Chat Message Operations
// =============================================================================

type ChatIdentityStore = {
  index(name: 'identityKeys'): { getAll(key: string): Promise<StoredMessage[]> }
  index(name: 'ids'): { getAll(key: string): Promise<StoredMessage[]> }
  index(name: 'conversationId'): { getAll(key: string): Promise<StoredMessage[]> }
  index(name: 'ownArchive'): { getAll(key: [string, string]): Promise<StoredMessage[]> }
}

/** The read-only chat-store surface a lookup needs. A readonly idb transaction
 * satisfies this, which a write-capable view would reject. */
type ChatMessageReader = ChatIdentityStore & {
  get(key: string): Promise<StoredMessage | undefined>
}

/** Minimal structural view of the idb chat-message object store. */
type ChatMessageStore = ChatMessageReader & {
  put(value: StoredMessage): Promise<unknown>
  delete(key: string): Promise<void>
}

/** The identity fields a chat lookup reads off a message or an already-stored row. */
type ChatIdentityFields = Pick<
  StoredMessage,
  'conversationId' | 'from' | 'id' | 'stanzaId' | 'originId' | 'ownArchiveId' | 'ownArchiveBy'
>

/**
 * Every row of `conversationId` that one ladder tier of `reference` matches.
 *
 * The room twin's shape: an authoritative tier resolves through the scoped
 * `identityKeys` alias, the fallback tier through `ids` — never through the row's
 * own `id` field, because a merged row keeps ONE `id` but stays findable by every
 * id it absorbed. Chat keys are not namespaced (see `messageIdentity`'s module
 * note), so both indexes span the store and every lookup is filtered back to its
 * conversation: a client id is a name in one stream and repeats across them.
 */
async function findChatRowsForTier(
  store: ChatIdentityStore,
  conversationId: string,
  tier: IdentityTier,
  reference: string
): Promise<StoredMessage[]> {
  const matches = tier === 'stanzaId' || tier === 'originId' || tier === 'correctionStanzaId'
    ? await store.index('identityKeys').getAll(tierKey(CHAT_SCOPE, tier, reference))
    : await store.index('ids').getAll(reference)
  return matches.filter((row) => row.conversationId === conversationId)
}

/**
 * What a caller knows about the chat row it means beyond its client id: the exact
 * `cacheKey` it resolved earlier, or the archive identity of the copy it holds.
 * Among rows carrying that client-id alias, object selectors reject conflicts
 * under {@link chatArchiveConflict}, then prefer the account archive pair,
 * stanza ID, origin ID, or the first remaining compatible row, in that order.
 */
export type ChatRowSelector = string | (Pick<IdentityFields, 'stanzaId'> & ChatRetractionIdentity & SignalRow)

/**
 * The row carrying client `id`, optionally narrowed to its owner.
 *
 * A bare client id names no single row — it repeats across conversations, and a
 * restarted client may re-issue one — so without an `owner` this can only answer
 * "a row known by this id", exactly as the pre-v5 primary-key lookup did. The
 * `ids` index is used rather than the row's own `id` field so a merged row stays
 * findable by every id it absorbed.
 *
 * Qualified selection follows {@link ChatRowSelector}.
 */
async function findChatRowById(
  store: ChatMessageReader,
  id: string,
  conversationId: string,
  from?: string,
  selected?: ChatRowSelector
): Promise<StoredMessage | undefined> {
  if (typeof selected === 'string' && selected) {
    const exact = await store.get(selected)
    return exact?.conversationId === conversationId &&
      (from === undefined || exact.from === from) &&
      exact.ids.includes(id)
      ? exact
      : undefined
  }
  const identity = typeof selected === 'object' ? selected : undefined
  const matches = (await store.index('ids').getAll(id)).filter(
    (row) => row.conversationId === conversationId && (from === undefined || row.from === from) &&
      (!identity || !chatArchiveConflict(row, identity))
  )
  const archive = identity && chatArchivePair(identity)
  return (archive ? matches.find(row => row.ownArchiveId === archive.id && row.ownArchiveBy === archive.by) : undefined)
    ?? (identity?.stanzaId ? matches.find(row => row.stanzaId === identity.stanzaId) : undefined)
    ?? (identity?.originId ? matches.find(row => row.originId === identity.originId) : undefined)
    ?? matches[0]
}

async function findChatRowsByReference(
  store: ChatIdentityStore,
  conversationId: string,
  reference: string,
  policy: 'archive-first' | 'client-id-first' = 'archive-first',
): Promise<{ tier: IdentityTier; authoritative: boolean; candidates: StoredMessage[] } | undefined> {
  for (const probe of referenceProbes<StoredMessage>(reference, policy)) {
    const tiers: IdentityTier[] = probe.tier === 'client-id' ? ['fallback', 'stanzaId', 'correctionStanzaId'] : [probe.tier]
    const groups = await Promise.all(tiers.map(tier => findChatRowsForTier(store, conversationId, tier, reference)))
    const candidates = [...new Map(groups.flat().map(row => [row.cacheKey, row])).values()]
    if (candidates.length > 0) {
      return { tier: probe.tier, authoritative: probe.authoritative, candidates }
    }
  }
  return undefined
}

/** Raw references can adopt a chat row only after the write transaction checks its tier. */
async function enforceChatRetractionDuringWrite(
  store: ChatIdentityStore, row: StoredMessage, scopeJid: string | null | undefined,
  page: readonly Message[] = [],
): Promise<StoredMessage> {
  const scope = chatScopeOf(row, scopeJid)
  const allowed: PendingRetractionAlias[] = []
  if (!row.isRetracted || row.retractionMaskOnly) {
    for (const alias of chatPendingRetractionAliases(row)) {
      if (pendingRetractionAtForReference(scope, alias.reference, () => true) === undefined) continue
      const probes = referenceProbes(alias.reference, 'archive-first')
      const tier = probes.findIndex(probe => probe.matches(row))
      if (tier === -1) continue
      let shadowed = false
      for (const higher of probes.slice(0, tier)) {
        if (page.some(message => message.conversationId === row.conversationId && higher.matches(message)) ||
            (await findChatRowsForTier(store, row.conversationId, higher.tier, alias.reference)).length > 0) {
          shadowed = true
          break
        }
      }
      if (!shadowed) allowed.push(alias)
    }
  }
  return enforceRetraction(row, scope, allowed)
}

/**
 * The rows that are the same logical message as `message`, at the highest tier
 * that matches any.
 *
 * Deliberately NOT the room finder's identity-COMPONENT union across tiers: that
 * one is held together by the XEP-0421 occupant-id, which 1:1 has no equivalent
 * of, so unioning tiers here would only widen what a `from+id` collision folds
 * together. Stopping at the first matching tier is what the chat path already
 * did; the change here is which index answers it.
 */
async function findChatRowsByIdentity(
  store: ChatIdentityStore,
  message: ChatIdentityFields,
  archiveRows?: ReadonlyMap<string, StoredMessage[]>,
): Promise<StoredMessage[]> {
  const archive = chatArchivePair(message)
  if (archive) {
    const candidates = archiveRows
      ? archiveRows.get(archive.id) ?? []
      : await store.index('ownArchive').getAll([message.conversationId, archive.id])
    const matches = candidates.filter(row => row.ownArchiveBy === archive.by)
    if (matches.length) return matches
  }
  for (const probe of identityProbes<StoredMessage>(message, 'archive-first')) {
    const matches = await findChatRowsForTier(
      store,
      message.conversationId,
      probe.tier,
      probe.reference
    )
    // The `ids` index is not sender-scoped, so the fallback rung must also match
    // `from`. Every tier must pass chatArchiveConflict.
    const candidates = matches.filter(row =>
      (probe.tier !== 'fallback' || row.from === message.from) && !chatArchiveConflict(row, message))
    if (candidates.length > 0) return candidates
  }
  return []
}

/**
 * Recoverability rank of a stored or incoming chat message:
 *   2 = no pending ciphertext or unsupported fallback (may still be a terminal failure)
 *   1 = ciphertext stashed (`encryptedPayload`) — still retriable after unlock
 *   0 = unsupported-encryption fallback — no ciphertext, cannot be recovered
 */
function decryptionRank(msg: {
  encryptedPayload?: string
  unsupportedEncryption?: unknown
}): number {
  if (msg.encryptedPayload) return 1
  if (msg.unsupportedEncryption) return 0
  return 2
}

// A terminal failure has no retry payload. Prefer readable encrypted content
// for the same revision, but never let a cleartext copy displace a warning.
function securityContextRank(msg: CanonicalRow): number {
  if (!msg.securityContext) return 0
  if (msg.contentAvailability?.state === 'failed' || msg.securityContext.failureReason) return 1
  return 2
}

function unionSorted(a: string[] = [], b: string[] = []): string[] { return [...new Set([...a, ...b])].sort() }
function minStr(a?: string, b?: string): string | undefined { if (a == null) return b; if (b == null) return a; return a <= b ? a : b }
function minNum(a?: number, b?: number): number | undefined { if (a == null) return b; if (b == null) return a; return Math.min(a, b) }

/** Deterministic, key-sorted serialization — a stable total order over any row. */
function stableStringify(v: unknown): string {
  // JSON.stringify(undefined) is `undefined`, not a string — return a token so the
  // declared `string` return holds (undefined-valued fields do occur in the projection).
  if (v === undefined) return '␀undefined'
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  // Date/Map/Set are objects but carry no own enumerable keys, so the object branch
  // below would collapse each to `{}` — making two values that differ only in such a
  // field stringify equal and breaking COMMUTATIVITY (not just the tiebreak). Not live
  // today (no content-projection field is a Date), but normalize Date defensively.
  // Map/Set remain hazards: content-projection fields must stay JSON-plain.
  if (v instanceof Date) return v.toISOString()
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`
}

/**
 * The storage fields a canonically-keyed row carries, chat and room alike.
 *
 * The room-only fields (`occupantId`, `isMention`) are optional, so a chat row
 * satisfies this too — which is what lets ONE merge serve both stores. Absent is
 * not false: the merge's monotonic operators treat a missing field exactly as a
 * room row missing it, so nothing chat-side depends on their absence.
 */
type CanonicalRow = Pick<
  StoredRoomMessage,
  | 'cacheKey' | 'uncoveredRoom' | 'correctionArchiveId' | 'identityKeys' | 'ids' | 'timestamp' | 'from' | 'id' | 'body'
  | 'stanzaId' | 'localRowRef' | 'originId' | 'occupantId' | 'reactions' | 'reactionTimestamps' | 'isEdited' | 'correctionTimestamp' | 'correctionTimestampSource' | 'correctionRevision' | 'correctionStanzaIds' | 'correctionAlternatives'
  | 'isRetracted' | 'retractedAt' | 'retractionMaskOnly' | 'isModerated' | 'moderatedBy' | 'moderationReason'
  | 'isMention' | 'pollClosed' | 'pollClosedAt' | 'deliveryError'
  | 'securityContext' | 'encryptedPayload' | 'contentAvailability' | 'unsupportedEncryption'
  | 'receivedAt' | 'isDelayed' | 'isOutgoing' | 'joinHistoryOrder'
>

/**
 * The fallback tiebreak excludes fields merged independently of content, so
 * learning aliases, receipts, delivery evidence or reactions cannot change it.
 * Revision ordering is resolved before this fallback; the correction's content
 * date stays with its body and does not establish revision identity or
 * chronology.
 */
function contentProjection(m: CanonicalRow): unknown {
  const {
    stanzaId: _s, localRowRef: _lr, originId: _o, occupantId: _oi, timestamp: _t, reactions: _r, reactionTimestamps: _rts,
    receivedAt: _ra2, isDelayed: _d, joinHistoryOrder: _history,
    uncoveredRoom: _index, correctionArchiveId: _correction, identityKeys: _ik, ids: _ids,
    correctionStanzaIds: _cs, correctionRevision: _cr, correctionAlternatives: _ca,
    isRetracted: _rt, retractedAt: _ra, retractionMaskOnly: _mask, isModerated: _m, moderatedBy: _mb, moderationReason: _mr,
    pollClosed: _pc, pollClosedAt: _pca, deliveryError: _de, cacheKey: _ck, ...content
  } = m
  return content
}

function contentOwner<T extends CanonicalRow>(a: T, b: T): T {
  if (isCleartextEditOfEncrypted(a, b)) return a
  if (isCleartextEditOfEncrypted(b, a)) return b
  const correctionOrder = compareCorrectionRevisions(a, b)
  if (!canReplaceCorrection(b, a, correctionOrder)) return b
  if (correctionOrder > 0) return a
  const same = sameCorrection(a, b)
  const ra: number[] = [a.isEdited ? 1 : 0, decryptionRank(a), securityContextRank(a), same && a.correctionTimestampSource === 'authored' ? 1 : 0, a.body ? 1 : 0]
  const rb: number[] = [b.isEdited ? 1 : 0, decryptionRank(b), securityContextRank(b), same && b.correctionTimestampSource === 'authored' ? 1 : 0, b.body ? 1 : 0]
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] > rb[i] ? a : b
  return stableStringify(contentProjection(a)) <= stableStringify(contentProjection(b)) ? a : b
}

/**
 * `rekey` supplies the scope-dependent half — the primary key and the row's own
 * identity aliases — because that is the ONLY thing that differs between the two
 * stores: room keys are namespaced by room JID, chat keys by conversation.
 */
function mergeCanonicalRows<T extends CanonicalRow>(
  a: T,
  b: T,
  rekey: (row: T) => Pick<CanonicalRow, 'cacheKey' | 'identityKeys'>
): T {
  const owner = contentOwner(a, b)
  const other = owner === a ? b : a
  const correction = owner.isEdited && other.isEdited && owner.correctionRevision && other.correctionRevision
    ? resolveCorrectionUpdates(owner, { ...correctionContent(other), correctionAlternatives: other.correctionAlternatives, liveCorrection: false })
    : mergeCorrectionMetadata(owner, other)
  const aSid = a.stanzaId != null, bSid = b.stanzaId != null
  const timestamp = aSid !== bSid ? (aSid ? a.timestamp : b.timestamp) : Math.min(a.timestamp, b.timestamp)
  // The row keeps saying when the client FIRST received this message: the
  // earliest receipt instant among its first-delivery copies, whichever copy's
  // stamp `timestamp` adopted. A row that has held a first delivery stays one
  // (docs/MESSAGE_IDENTIFIERS.md §3), so a later live message with a reused
  // client id remains apart from it.
  const firstDeliveries = [a, b].filter(isFirstDelivery)
  const receivedAt = firstDeliveries.length > 0
    ? minNum(firstDeliveries[0].receivedAt, firstDeliveries[1]?.receivedAt)
    : minNum(a.receivedAt, b.receivedAt)
  const retracted = !!(a.isRetracted || b.isRetracted)
  const moderated = !!(a.isModerated || b.isModerated)
  // isMention is set only on the live stanza path and never recomputed for a MAM
  // copy of the same message (see roomCountUnreadInArchive's doc), so it must be
  // treated as MONOTONIC evidence here: an absent/false flag on one copy must
  // never erase a `true` established by the other. OR it independently of
  // contentOwner — taking it from `owner` alone would silently drop a live-set
  // `true` whenever the MAM copy (no flag) wins content ownership.
  const mentioned = !!(a.isMention || b.isMention)
  // Poll closure: symmetric even when both closed with different records.
  const pollClosed = a.pollClosed && b.pollClosed
    ? (stableStringify(a.pollClosed) <= stableStringify(b.pollClosed) ? a.pollClosed : b.pollClosed)
    : (a.pollClosed ?? b.pollClosed)

  // `as T`: the literal below carries every CanonicalRow field plus, through
  // `...owner`, whichever store's remaining fields T actually has.
  const merged = {
    ...owner,
    ...correction,
    stanzaId: minStr(a.stanzaId, b.stanzaId),
    originId: minStr(a.originId, b.originId),
    occupantId: minStr(a.occupantId, b.occupantId),
    timestamp,
    ...(receivedAt !== undefined ? { receivedAt } : {}),
    ...(firstDeliveries.length > 0 ? { isDelayed: false } : {}),
    ...mergeReactionState(a, b),
    identityKeys: unionSorted(a.identityKeys, b.identityKeys),
    ids: unionSorted(a.ids, b.ids),
    deliveryError: a.deliveryError && b.deliveryError ? (stableStringify(a.deliveryError) <= stableStringify(b.deliveryError) ? a.deliveryError : b.deliveryError) : undefined,
    ...(retracted ? { isRetracted: true, retractedAt: minNum(a.retractedAt, b.retractedAt) } : {}),
    ...(moderated ? { isModerated: true, moderatedBy: minStr(a.moderatedBy, b.moderatedBy), moderationReason: minStr(a.moderationReason, b.moderationReason) } : {}),
    ...(pollClosed ? { pollClosed, pollClosedAt: minNum(a.pollClosedAt, b.pollClosedAt) } : {}),
    ...(mentioned ? { isMention: true } : {}),
  } as T
  return { ...merged, ...rekey(merged) }
}

function reconciledRoomIdentityKeys(row: StoredRoomMessage): string[] {
  const scope = roomScope(row.roomJid)
  const keys = unionSorted(row.identityKeys, [...identityKeys(scope, row), ...correctionReferenceKeys(scope, row)])
  const stanzaId = getRoomModerationId(row)
  if (!stanzaId) return keys
  const prefix = tierKey(scope, 'stanzaId', '')
  const confirmed = tierKey(scope, 'stanzaId', stanzaId)
  return keys.filter(key => !key.startsWith(prefix) || key === confirmed)
}

/** {@link mergeCanonicalRows} bound to the room store's namespaced keys. */
function roomMergeRows(a: StoredRoomMessage, b: StoredRoomMessage): StoredRoomMessage {
  a = withoutLegacyRoomAuthority(a)
  b = withoutLegacyRoomAuthority(b)
  const merged = mergeCanonicalRows(a, b, (row) => ({
    cacheKey: canonicalKey(roomScope(row.roomJid), row),
    identityKeys: unionSorted(row.identityKeys, [...identityKeys(roomScope(row.roomJid), row), ...correctionReferenceKeys(roomScope(row.roomJid), row)]),
  }))
  const row = { ...merged, ...mergeRoomStanzaId(a, b, merged), joinHistoryOrder: mergeJoinHistoryOrder(merged.timestamp, a, b) }
  return { ...row, cacheKey: canonicalKey(roomScope(row.roomJid), row), identityKeys: reconciledRoomIdentityKeys(row) }
}

/** {@link mergeCanonicalRows} bound to the chat store's conversation-scoped keys. */
/**
 * A copy to merge with `kept`, without the reactions, retraction and link preview that `kept` refuses. A server can
 * send a cleartext message that repeats the ids of an encrypted one, and change that copy at will.
 */
function withAcceptedSignals(copy: StoredMessage, kept: StoredMessage): StoredMessage {
  // The archive delivers a decrypted message again as ciphertext, which proves nothing against what the message
  // accepted. Ids do not prove that it is the same message, so this holds only while the merge shows this copy.
  if (copy.securityContext && !kept.securityContext && contentOwner(copy, kept) === copy) return copy
  const refuses = (actorJid: string) => refusesUnauthenticatedSignal(kept, { actorJid, ...rowSignalAuthentication(copy, actorJid) })
  const refusedReactors = Object.values(copy.reactions ?? {}).flat().concat(Object.keys(copy.reactionTimestamps ?? {})).filter(refuses)
  const retractionRefused = copy.isRetracted && refuses(copy.from)
  const previewRefused = !!copy.linkPreview && refusesPreviewOfCopy(kept, copy)
  if (!retractionRefused && !previewRefused && !refusedReactors.length) return copy
  return {
    ...copy,
    ...(previewRefused && { linkPreview: undefined }),
    ...(retractionRefused && { isRetracted: undefined, retractedAt: undefined, retractionMaskOnly: undefined }),
    ...(refusedReactors.length && {
      reactions: Object.fromEntries(Object.entries(copy.reactions ?? {})
        .map(([emoji, reactors]) => [emoji, reactors.filter(jid => !refusedReactors.includes(jid))] as const)
        .filter(([, reactors]) => reactors.length)),
      reactionTimestamps: Object.fromEntries(Object.entries(copy.reactionTimestamps ?? {}).filter(([jid]) => !refusedReactors.includes(jid))),
    }),
  }
}

function chatMergeRows(left: StoredMessage, right: StoredMessage): StoredMessage {
  const a = withAcceptedSignals(left, right), b = withAcceptedSignals(right, left)
  const merged = mergeCanonicalRows(a, b, (row) => ({
    cacheKey: chatCacheKey(row),
    identityKeys: unionSorted(row.identityKeys, [...identityKeys(CHAT_SCOPE, row), ...correctionReferenceKeys(CHAT_SCOPE, row)]),
  }))
  // The key must use the archive pair of the logical row, not just of the copy supplying its body.
  const archive = chatArchivePair(a) ?? chatArchivePair(b)
  const row = archive ? { ...merged, ownArchiveId: archive.id, ownArchiveBy: archive.by } : merged
  return { ...row, cacheKey: chatCacheKey(row), retractionMaskOnly: mergedChatRetractionMask(row, a, b) }
}

/**
 * Core: merge `incoming` with every row already resolved as the same logical
 * message, delete the losers, put the survivor. The chat twin of
 * {@link upsertStoredRoomRow}.
 *
 * The merge is what carries XEP-0424 forward: a re-delivered copy of a retracted
 * message (MAM re-ingestion, a carbon) arrives with its original body, and
 * {@link mergeCanonicalRows}' retraction OR tombstones it again before
 * {@link enforceRetraction} scrubs it.
 */
async function upsertStoredChatRow(
  store: ChatMessageStore,
  incoming: StoredMessage,
  matches: readonly StoredMessage[],
  scopeJid?: string | null,
  excludeKey?: string,
  page?: readonly Message[],
): Promise<{ previous: StoredMessage[]; current: StoredMessage }> {
  let merged = incoming
  const accepted: StoredMessage[] = []
  for (const row of matches) {
    if (chatArchiveConflict(merged, row)) continue
    merged = chatMergeRows(merged, row)
    accepted.push(row)
  }
  if (excludeKey && excludeKey !== merged.cacheKey) await store.delete(excludeKey)
  for (const row of accepted) {
    if (row.cacheKey !== merged.cacheKey) await store.delete(row.cacheKey)
  }
  const current = await enforceChatRetractionDuringWrite(store, merged, scopeJid, page)
  await store.put(current)
  return { previous: accepted, current }
}

function reconcileHistoryRow<T extends (StoredMessage | StoredRoomMessage) & CanonicalRow>(incoming: T, stored: T): T {
  const chat = incoming.type === 'chat' && stored.type === 'chat'
  const page = chat ? withAcceptedSignals(incoming, stored) as T : incoming
  const held = chat ? withAcceptedSignals(stored, incoming) as T : stored
  const owner = contentOwner(page, held)
  const row = {
    ...page,
    ...(owner.isEdited || owner !== page ? {
      body: owner.body,
      references: owner.references,
      forwarded: owner.forwarded,
      isEdited: owner.isEdited,
      originalBody: owner.originalBody,
      attachment: owner.attachment,
      encryptedPayload: owner.encryptedPayload,
      contentAvailability: owner.contentAvailability,
      unsupportedEncryption: owner.unsupportedEncryption,
      securityContext: owner.securityContext,
      correctionTimestamp: owner.correctionTimestamp,
      correctionTimestampSource: owner.correctionTimestampSource,
    } : {}),
    correctionRevision: owner.correctionRevision,
    ...(page.type === 'chat' ? mergeReactionState(page, held) : {}),
    ...mergeCorrectionMetadata(owner, owner === page ? held : page),
    stanzaId: page.stanzaId ?? held.stanzaId,
    originId: page.originId ?? held.originId,
    ...('occupantId' in held ? { occupantId: page.occupantId ?? held.occupantId } : {}),
    ...(held.isRetracted ? { isRetracted: true, retractedAt: minNum(page.retractedAt, held.retractedAt) } : {}),
    ...('isModerated' in held && held.isModerated ? {
      isModerated: true,
      moderatedBy: page.moderatedBy ?? held.moderatedBy,
      moderationReason: page.moderationReason ?? held.moderationReason,
    } : {}),
  } as T
  // The page row re-delivers the held row: it is that occurrence from here on.
  const adopted = 'roomJid' in held ? adoptDeliveryEvidence(row, held) : row
  if ('roomJid' in page && 'roomJid' in held && 'roomJid' in adopted) {
    Object.assign(adopted, mergeRoomStanzaId(page, held, adopted), {
      joinHistoryOrder: mergeJoinHistoryOrder(adopted.timestamp, page, held),
    })
  }
  if (page.type === 'chat' && held.type === 'chat' && adopted.type === 'chat') {
    adopted.retractionMaskOnly = mergedChatRetractionMask(adopted, page, held)
  }
  return adopted.isRetracted ? scrubRetractedContent(adopted) : adopted
}

export async function resolveMessagesForIndex(
  messages: (Message | RoomMessage)[], scopeJid: string | null,
): Promise<({ message: Message | RoomMessage; cached: boolean } | null)[]> {
  const db = await getDB(scopeJid)
  const tx = db.transaction([MESSAGES_STORE, ROOM_MESSAGES_STORE], 'readonly')
  void tx.done.catch(() => {})
  const results: ({ message: Message | RoomMessage; cached: boolean } | null)[] = []
  for (const message of messages) {
    const incoming = message.type === 'chat' ? serializeMessage(message)
      : withVerifiedRoomArchiveRetraction(serializeRoomMessage(message), scopeJid)
    const matches = message.type === 'chat'
      ? await findChatRowsByIdentity(tx.objectStore(MESSAGES_STORE), incoming as StoredMessage)
      : await findRoomRowsByIdentity(tx.objectStore(ROOM_MESSAGES_STORE).index('identityKeys'), incoming as StoredRoomMessage)
    const candidates = matches.filter(row => !(message.type === 'chat' ? chatArchiveConflict : archiveIdentityConflict)(row, incoming) &&
      (message.type === 'chat' ? chatMessageAuthor(row, { actorJid: message.from })
        : roomMessageAuthor(row as StoredRoomMessage, { actorJid: message.from, actorOccupantId: message.occupantId })))
    if (candidates.length > 1) { results.push(null); continue }
    const current = candidates[0]
    const recovery = (message as MessageImplState).contentRecovery
    if (!current) {
      results.push(recovery || (message as MessageImplState).correctionHandoff ? null : { message, cached: false })
      continue
    }
    const row = recovery ? { ...current } : reconcileHistoryRow(incoming, current)
    Object.assign(row, {
      id: current.id, from: current.from, timestamp: current.timestamp,
      ...(current.type === 'chat' ? {
        stanzaId: current.stanzaId, originId: current.originId,
        ownArchiveId: current.ownArchiveId, ownArchiveBy: current.ownArchiveBy,
      } : {}),
      ...(message.type === 'groupchat' ? {
        receivedAt: (current as StoredRoomMessage).receivedAt, isDelayed: current.isDelayed, isOutgoing: current.isOutgoing,
      } : {}),
      ...(message.type === 'groupchat' ? { nick: (current as StoredRoomMessage).nick } : {}),
      ...(isNoLocalStore(message.type === 'chat' ? deserializeMessage(current as StoredMessage) : deserializeRoomMessage(current as StoredRoomMessage)) ? { noLocalStore: true } : {}),
    })
    results.push({ message: message.type === 'chat' ? deserializeMessage(row as StoredMessage) : deserializeRoomMessage(row as StoredRoomMessage), cached: true })
  }
  await tx.done
  return results
}

const HISTORY_IDENTITY_BATCH_SIZE = 64

async function reconcileHistoryCacheRows<T extends (StoredMessage | StoredRoomMessage) & CanonicalRow>(
  rows: T[],
  findMatches: (row: T) => Promise<T[]>,
  compatible: (row: T, cached: T) => boolean,
  reconcile: (row: T, cached: T) => T = reconcileHistoryRow,
): Promise<void> {
  // Keep reads in one snapshot, with bounded requests in flight. Identity tiers and
  // matching copies still reconcile in order, including occupant ambiguity checks.
  for (let offset = 0; offset < rows.length; offset += HISTORY_IDENTITY_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + HISTORY_IDENTITY_BATCH_SIZE)
    const matches = await Promise.all(batch.map(findMatches))
    for (let i = 0; i < batch.length; i++) {
      for (const cached of matches[i]) {
        if (compatible(rows[offset + i], cached)) rows[offset + i] = reconcile(rows[offset + i], cached)
      }
    }
  }
}

const MAX_ARCHIVE_RANGE = 150
const MAX_SCATTERED_CHAT_HINTS = 128
const scatteredChatsByDB = new WeakMap<CacheDB, Set<string>>()

// Archive IDs need not follow message time. Probe only keys before reading
// bodies, and never resolve identities from a truncated interval.
async function archiveRangeFits(
  index: { getAllKeys(range: IDBKeyRange, count: number): Promise<string[]> },
  range: IDBKeyRange,
): Promise<boolean> {
  const keys = await index.getAllKeys(range, MAX_ARCHIVE_RANGE + 1)
  return keys.length <= MAX_ARCHIVE_RANGE
}

function chatArchiveRange(db: CacheDB, rows: StoredMessage[], account: string | null) {
  if (!account || rows.length !== MAM_CACHE_LOAD_LIMIT) return
  const id = rows[0].conversationId
  if (scatteredChatsByDB.get(db)?.has(id)) return
  const ids: string[] = []
  for (const row of rows) {
    if (row.conversationId !== id || row.ownArchiveBy !== account || !row.ownArchiveId) return
    ids.push(row.ownArchiveId)
  }
  ids.sort()
  return IDBKeyRange.bound([id, ids[0]], [id, ids[ids.length - 1]])
}

type ChatHistoryStore = IDBPObjectStore<MessageCacheSchema,
  [typeof MESSAGES_STORE, typeof ARCHIVE_SIGNALS_STORE], typeof MESSAGES_STORE, 'readonly'>

async function readChatArchiveRange(db: CacheDB, store: ChatHistoryStore, id: string, range: IDBKeyRange) {
  const index = store.index('ownArchive')
  if (!await archiveRangeFits(index, range)) {
    // Only the choice of read strategy survives this transaction.
    const hints = scatteredChatsByDB.get(db) ?? new Set<string>()
    if (hints.size >= MAX_SCATTERED_CHAT_HINTS) hints.delete(hints.values().next().value!)
    hints.add(id)
    scatteredChatsByDB.set(db, hints)
    return
  }

  // The range and exact reads order equal keys by primary key. Keep every
  // candidate for the existing authority, author and conflict checks.
  const buckets = new Map<string, StoredMessage[]>()
  for (const row of await index.getAll(range, MAX_ARCHIVE_RANGE)) {
    if (row.conversationId !== id || !row.ownArchiveId) return
    const bucket = buckets.get(row.ownArchiveId) ?? []
    bucket.push(row)
    buckets.set(row.ownArchiveId, bucket)
  }
  return buckets
}

async function chatReconcileHistoryMessages(
  messages: Message[],
  resident: () => readonly Message[],
  scopeJid: string | null = getStorageScopeJid(),
): Promise<Message[]> {
  let rows = messages.map(serializeMessage)
  const pending: StoredArchiveSignal[] = []
  const resolvedTargets = new Map<string, StoredMessage | null>()
  if (rows.length && isIndexedDBAvailable()) {
    try {
      const db = await getDB(scopeJid)
      const read = async (range?: IDBKeyRange) => {
        const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE])
        void tx.done.catch(() => {})
        const store = tx.objectStore(MESSAGES_STORE)
        const archive = range && await readChatArchiveRange(db, store, rows[0].conversationId, range)
        await reconcileHistoryCacheRows(rows, row => findChatRowsByIdentity(store, row, archive),
          (row, cached) => !chatArchiveConflict(row, cached) && chatMessageAuthor(cached, { actorJid: row.from }))
        for (const conversationId of new Set(rows.map(row => row.conversationId))) {
          pending.push(...await tx.objectStore(ARCHIVE_SIGNALS_STORE).index('pendingConversation').getAll([conversationId, 0]))
        }
        for (const signal of pending) {
          if (signal.effect.type !== 'reactions') continue
          const resolution = await findChatRowsByReference(store, signal.conversationId,
            signal.effect.targetId, 'client-id-first')
          if (resolution) resolvedTargets.set(signal.key, resolution.candidates[0] ?? null)
        }
        await tx.done
      }
      const range = chatArchiveRange(db, rows, scopeJid)
      try {
        await read(range)
      } catch (error) {
        if (!range) throw error
        // Discard all partial merges and signal resolutions before retrying
        // with exact reads in a fresh transaction.
        rows = messages.map(serializeMessage)
        pending.length = 0
        resolvedTargets.clear()
        await read()
      }
    } catch {
      rows = messages.map(serializeMessage)
      pending.length = 0
      resolvedTargets.clear()
    }
  }
  const current = resident()
  // A resident message can only match a row it shares an identity key with, so look the
  // candidates up instead of scanning every resident message for every row. The walk keeps
  // scan order and re-reads the row's keys after each merge, as the scan did.
  const residentIndex = buildMessageIdentityIndex(current, message => identityKeys(CHAT_SCOPE, message))
  rows = rows.map(row => {
    for (let at = nextPositionSharingIdentity(residentIndex, identityKeys(CHAT_SCOPE, row), -1); at !== -1;
      at = nextPositionSharingIdentity(residentIndex, identityKeys(CHAT_SCOPE, row), at)) {
      const message = current[at]
      if (message.conversationId === row.conversationId && chatMessageAuthor(message, { actorJid: row.from }) &&
          sameChatMessage(row, message)) {
        row = reconcileHistoryRow(row, serializeMessage(message))
      }
    }
    return row
  })
  pending.sort((a, b) => a.timestamp - b.timestamp || a.sequence - b.sequence)
  for (const signal of pending) {
    const effect = signal.effect
    const authorOnly = effect.type === 'retract' || (effect.type === 'update' && effect.authorOnly)
    const scoped = rows.filter(row => row.conversationId === signal.conversationId)
    const canonical = resolvedTargets.get(signal.key)
    const resolution = resolveMessageReference(scoped, effect.targetId, authorOnly ? 'archive-first' : 'client-id-first')
    const target = resolvedTargets.has(signal.key)
      ? canonical && scoped.find(row => !chatArchiveConflict(row, canonical) && sameChatMessage(row, canonical))
      : resolution?.candidates.find(({ message }) => !authorOnly || chatMessageAuthor(message, archiveSignalActor(signal)))?.message
    if (target) rows[rows.indexOf(target)] = applyArchiveSignalToRow(target, signal, scopeJid)
  }
  return rows.map(deserializeMessage)
}

function reconcileRoomRetractionRow(page: StoredRoomMessage, held: StoredRoomMessage): StoredRoomMessage {
  page = adoptDeliveryEvidence({ ...page, ...mergeRoomStanzaId(page, held, page),
    joinHistoryOrder: mergeJoinHistoryOrder(page.timestamp, page, held),
  }, held)
  if (!held.isRetracted || held.isModerated && (!page.stanzaId || page.stanzaId !== held.stanzaId)) return page
  return scrubRetractedContent({
    ...page,
    isRetracted: true,
    retractedAt: minNum(page.retractedAt, held.retractedAt),
    ...(held.isModerated ? {
      isModerated: true,
      moderatedBy: page.moderatedBy ?? held.moderatedBy,
      moderationReason: page.moderationReason ?? held.moderationReason,
    } : {}),
  })
}

// Hints only select a read strategy. A stale hint can cost performance, never
// freshness. No message data survives the reconciliation transaction.
type LargeRoomStrategy = 'probe' | 'exact'
const largeRoomsByDB = new WeakMap<IDBPDatabase<MessageCacheSchema>, Map<string, LargeRoomStrategy>>()

const MAX_LARGE_ROOM_HINTS = 128
const MAX_ROOM_SNAPSHOT_ROWS = 200
const MAX_UNCOVERED_ROWS = 16

/** Only a fresh negative probe can rule out a correction since the latest-page read. */
export async function roomCorrectionRefreshUnnecessary(
  messages: readonly (RoomMessage & MessageImplState)[], roomJid: string, scopeJid: string | null,
): Promise<boolean> {
  if (messages.length !== MAM_CACHE_LOAD_LIMIT) return false
  const ids: string[] = []
  for (const row of messages) {
    if (row.type !== 'groupchat' || row.roomJid !== roomJid || hasRoomCorrection(row) ||
      typeof row.stanzaId !== 'string' || !row.stanzaId.trim()) return false
    ids.push(row.stanzaId)
  }
  try {
    const db = await getDB(scopeJid)
    if (!largeRoomsByDB.get(db)?.has(roomJid)) return false
    // roomStanzaIdsMergeable rejects distinct archive IDs. Scattered IDs can
    // widen the range, but only cause extra fallbacks. Legacy rows may match any ID.
    ids.sort()
    const range = IDBKeyRange.bound([roomJid, ids[0]], [roomJid, ids[ids.length - 1]])
    const tx = db.transaction(ROOM_MESSAGES_STORE)
    const probe = async (key: [string, string] | IDBKeyRange) => tx.store.index('roomCorrections').getKey(key)
    const [legacy, overlap] = await Promise.all([probe([roomJid, '']), probe(range), tx.done])
    return legacy === undefined && overlap === undefined
  } catch {
    return false
  }
}

type RoomReadStore = IDBPObjectStore<MessageCacheSchema, [typeof ROOM_MESSAGES_STORE], typeof ROOM_MESSAGES_STORE, 'readonly'>

function identityBuckets(rows: Iterable<StoredRoomMessage>) {
  const buckets = new Map<string, StoredRoomMessage[]>()
  for (const row of rows) {
    for (const key of new Set(row.identityKeys)) {
      const bucket = buckets.get(key)
      if (bucket) bucket.push(row)
      else buckets.set(key, [row])
    }
  }
  return buckets
}

async function archiveRangeIndex(
  store: RoomReadStore,
  jid: string,
  rows: StoredRoomMessage[],
  hints: Map<string, LargeRoomStrategy>,
): Promise<RoomIdentityIndex> {
  const exact = store.index('identityKeys')
  const scope = roomScope(jid)
  const keys: string[] = []
  for (const row of rows) {
    if (!row.stanzaId) return exact
    keys.push(tierKey(scope, 'stanzaId', row.stanzaId))
  }
  keys.sort()
  const range = IDBKeyRange.bound(keys[0], keys[keys.length - 1])
  if (!await archiveRangeFits(exact, range)) {
    if (hints.has(jid)) hints.set(jid, 'exact')
    return exact
  }

  // roomStanzaIdsMergeable rejects different archive IDs. The only other
  // possible matches are rows missing their own indexed stanza ID. Read those
  // in the same snapshot, or keep the per-key checks on overflow.
  const [archived, uncovered] = await Promise.all([
    exact.getAll(range, MAX_ARCHIVE_RANGE),
    store.index('uncoveredRoom').getAll(jid, MAX_UNCOVERED_ROWS + 1),
  ])
  // The two reads can overlap. Restore the primary-key ordering of exact
  // multiEntry lookups, including rows with absorbed aliases.
  const byPrimary = new Map<string, StoredRoomMessage>()
  const complete = uncovered.length <= MAX_UNCOVERED_ROWS
  for (const row of archived) byPrimary.set(row.cacheKey, row)
  if (complete) {
    for (const row of uncovered) byPrimary.set(row.cacheKey, row)
  }
  const buckets = identityBuckets(byPrimary.values())
  for (const matches of buckets.values()) {
    if (matches.length > 1) matches.sort((a, b) => indexedDB.cmp(a.cacheKey, b.cacheKey))
  }
  return {
    async getAll(key) {
      if (complete || range.includes(key)) return buckets.get(key) ?? []
      // An older copy outside the range can carry an edit or retraction.
      // Only a unique primary key already read in this transaction is reusable.
      const ids = await exact.getAllKeys(key, 2)
      if (!ids.length) return []
      const known = ids.length === 1 && byPrimary.get(ids[0])
      return known ? [known] : exact.getAll(key)
    },
  }
}

async function roomHistoryIdentityIndex(
  db: IDBPDatabase<MessageCacheSchema>,
  store: RoomReadStore,
  rows: StoredRoomMessage[],
): Promise<RoomIdentityIndex> {
  const exact = store.index('identityKeys')
  if (rows.length < 32 || rows.length > MAX_ROOM_SNAPSHOT_ROWS / 2) return exact
  const jid = rows[0].roomJid
  if (rows.some(row => row.roomJid !== jid)) return exact
  const large = largeRoomsByDB.get(db)
  if (large?.has(jid)) {
    if (large.get(jid) === 'probe' && rows.length === MAM_CACHE_LOAD_LIMIT) {
      return archiveRangeIndex(store, jid, rows, large)
    }
    return exact
  }

  const room = store.index('roomJid')
  const keys = await room.getAllKeys(jid, MAX_ROOM_SNAPSHOT_ROWS + 1)
  if (keys.length > MAX_ROOM_SNAPSHOT_ROWS) {
    const hints = largeRoomsByDB.get(db) ?? new Map<string, LargeRoomStrategy>()
    if (hints.has(jid)) return exact
    if (hints.size >= MAX_LARGE_ROOM_HINTS) hints.delete(hints.keys().next().value!)
    hints.set(jid, 'probe')
    largeRoomsByDB.set(db, hints)
    return exact
  }
  const limit = rows.length * 2
  if (keys.length > limit) return exact

  // Both indexes order equal keys by primary key.
  const buckets = identityBuckets(await room.getAll(jid, limit))
  return { getAll: async key => buckets.get(key) ?? [] }
}

async function roomReconcileHistoryMessages(
  messages: RoomMessage[],
  resident: () => readonly RoomMessage[],
  scopeJid: string | null = getStorageScopeJid(),
  retractionsOnly = false,
): Promise<RoomMessage[]> {
  const reconcile = retractionsOnly ? reconcileRoomRetractionRow : reconcileHistoryRow
  let originalRows = messages.map(serializeRoomMessage)
  let rows = originalRows
  if (rows.length && isIndexedDBAvailable()) {
    try {
      const db = await getDB(scopeJid)
      originalRows = originalRows.map(row => withVerifiedRoomArchiveRetraction(row, scopeJid))
      const read = async (adaptive: boolean) => {
        const page = originalRows.slice()
        const tx = db.transaction(ROOM_MESSAGES_STORE)
        void tx.done.catch(() => {})
        const index = adaptive ? await roomHistoryIdentityIndex(db, tx.store, page) : tx.store.index('identityKeys')
        await reconcileHistoryCacheRows(page, row => findRoomRowsByIdentity(index, row),
          (row, cached) => roomStanzaIdsMergeable(row, cached) && !archiveIdentityConflict(backfillRoomStanzaId(row, cached), backfillRoomStanzaId(cached, row)) && roomMessageAuthor(cached, { actorJid: row.from, actorOccupantId: row.occupantId }),
          reconcile)
        await tx.done
        return page
      }
      try {
        rows = await read(true)
      } catch {
        // A later batch can abort after earlier batches have merged. Retry once
        // from the original page in a fresh transaction, using only exact reads.
        rows = await read(false)
      }
    } catch {
      rows = originalRows
    }
  }
  const current = resident()
  const residentIndex = buildMessageIdentityIndex(current, message => identityKeys(roomScope(message.roomJid), message))
  return rows.map(row => {
    const scope = roomScope(row.roomJid)
    // Only residents sharing an identity key with the row can match, in scan order.
    const sharing: RoomMessage[] = []
    const rowKeys = identityKeys(scope, row)
    for (let at = nextPositionSharingIdentity(residentIndex, rowKeys, -1); at !== -1;
      at = nextPositionSharingIdentity(residentIndex, rowKeys, at)) sharing.push(current[at])
    const matches = sharing.filter(message => message.roomJid === row.roomJid && roomStanzaIdsMergeable(row, message) && roomMessageAuthor(message, { actorJid: row.from, actorOccupantId: row.occupantId }) &&
      sameLogicalMessage(scope, row, message) && !archiveIdentityConflict(backfillRoomStanzaId(row, serializeRoomMessage(message)), backfillRoomStanzaId(serializeRoomMessage(message), row)))
    for (const message of selectRoomMergeTargets(scope, row, matches)) {
      row = reconcile(row, serializeRoomMessage(message))
    }
    return deserializeRoomMessage(row)
  })
}

/** Insert or merge a message by identity (migration + live/archive write path). */
async function upsertChatRowByIdentity(
  store: ChatMessageStore,
  message: Message,
  scopeJid?: string | null,
  page?: readonly Message[],
): Promise<{ previous: StoredMessage[]; current: StoredMessage }> {
  const incoming = serializeMessage(message)
  const matches = await findChatRowsByIdentity(store, incoming)
  return upsertStoredChatRow(store, incoming, matches, scopeJid, undefined, page)
}

async function reconcileChatIndexChanges(
  changes: { previous: StoredMessage[]; current: StoredMessage }[],
  scopeJid: string | null,
): Promise<void> {
  await Promise.all(changes.map(async ({ previous, current }) => {
    const changed = previous.filter(row => row.cacheKey !== current.cacheKey || !identityFieldsEqual(row, current))
    if (!changed.length) return
    try {
      await notifyChatIdentityChange(changed.map(deserializeMessage), deserializeMessage(current), scopeJid)
    } catch (error) {
      console.warn('[searchIndex] Failed to reconcile chat identity:', error)
    }
  }))
}

type ArchiveSignalStore = IDBPObjectStore<MessageCacheSchema,
  ['messages-canonical', 'archive-signals'], 'archive-signals', 'readwrite'>

/** Applied journal entries still order late reactions to the same row and author. */
async function newerReactionSignals(
  target: StoredMessage,
  signal: StoredArchiveSignal,
  read: (reference: string) => Promise<StoredArchiveSignal[]>,
): Promise<StoredArchiveSignal[]> {
  const newer: StoredArchiveSignal[] = []
  const references = new Set([signal.effect.targetId, ...correctionReferences(target, target.ids).references])
  for (const reference of references) {
    for (const candidate of await read(reference)) {
      if (candidate.effect.type === 'reactions' && candidate.from === signal.from &&
          !refusesUnauthenticatedSignal(target, archiveSignalActor(candidate)) &&
          (candidate.timestamp > signal.timestamp || candidate.timestamp === signal.timestamp && candidate.sequence > signal.sequence)) {
        newer.push(candidate)
      }
    }
  }
  return newer
}

function applyArchiveSignalToRow(target: StoredMessage, signal: ArchiveSignal, scopeJid: string | null): StoredMessage {
  const effect = signal.effect
  if (refusesArchiveSignal(target, signal)) return target
  let updated = target
  if (effect.type === 'reactions') {
    updated = { ...target, ...reactionUpdate(target, signal.from, effect.emojis, signal.timestamp) }
  } else if (effect.type === 'retract') {
    updated = { ...target, isRetracted: true, retractedAt: signal.timestamp, retractionMaskOnly: undefined }
  } else {
    const updates = applicableCorrectionUpdates(target, {
      ...effect.updates,
      ...(effect.authorOnly ? { originalBody: target.originalBody ?? target.body } : {}),
    }, scopeJid)
    if (updates) {
      updated = serializeMessage({ ...deserializeMessage(target), ...updates })
      updated.cacheKey = target.cacheKey
      updated.ids = target.ids
      updated.identityKeys = unionSorted(target.identityKeys, updated.identityKeys)
    }
  }
  return enforceRetraction(updated, chatScopeOf(updated, scopeJid))
}

async function scrubArchiveSignal(
  messages: ChatMessageReader,
  signals: ArchiveSignalStore,
  signal: StoredArchiveSignal,
  scopeJid: string | null,
): Promise<void> {
  const effect = signal.effect
  if (signal.stanza === '<message/>' && (effect.type !== 'update' || !Object.keys(effect.updates).length)) return
  const authorOnly = effect.type === 'retract' || (effect.type === 'update' && effect.authorOnly)
  const resolution = await findChatRowsByReference(messages, signal.conversationId, effect.targetId,
    authorOnly ? 'archive-first' : 'client-id-first')
  const target = resolution?.candidates.find(row => !authorOnly || chatMessageAuthor(row, archiveSignalActor(signal)))
  let retracted = target && enforceRetraction(target, chatScopeOf(target, scopeJid)).isRetracted
  if (!resolution || (!resolution.authoritative && !target)) {
    const scope: RetractionScope = { kind: 'chat', entityId: signal.conversationId, accountScope: scopeJid }
    // Until the target shows whether it is encrypted, only an authenticated retraction erases an authenticated signal.
    const erases = (retraction: SignalActor) => !retraction.unauthenticated || !signal.securityContext
    const authorized = (record: PendingRetractionIdentity) => record.actorJid === signal.from && !record.moderation && erases(record)
    retracted = pendingRetractionAtForReference(scope, effect.targetId, authorized) !== undefined ||
      retractedAtForIdentity(scope, chatRetractionAliases({ from: signal.from, id: effect.targetId,
        stanzaId: effect.targetId, originId: effect.targetId, correctionStanzaIds: [effect.targetId] }), authorized) !== undefined
    if (!retracted) {
      const siblings = await signals.index('target').getAll([signal.conversationId, effect.targetId])
      retracted = siblings.some(record => record.effect.type === 'retract' && record.from === signal.from &&
        erases(archiveSignalActor(record)))
    }
  }
  if (retracted) await signals.put({ ...signal, stanza: '<message/>',
    effect: effect.type === 'update' ? { ...effect, updates: {} } : effect })
}

async function scrubRetractedArchiveSignals(
  messages: ChatMessageReader,
  signals: ArchiveSignalStore,
  conversationId: string,
  references: readonly string[],
  scopeJid: string | null,
): Promise<void> {
  for (const reference of new Set(references)) {
    for (const signal of await signals.index('target').getAll([conversationId, reference])) {
      await scrubArchiveSignal(messages, signals, signal, scopeJid)
    }
  }
}

export async function scrubChatArchiveSignals(
  conversationId: string,
  references: readonly string[],
  scopeJid: string | null = getStorageScopeJid(),
): Promise<void> {
  if (!isIndexedDBAvailable()) return
  const db = await getDB(scopeJid)
  const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
  void tx.done.catch(() => {})
  try {
    await scrubRetractedArchiveSignals(tx.objectStore(MESSAGES_STORE), tx.objectStore(ARCHIVE_SIGNALS_STORE),
      conversationId, references, scopeJid)
    await tx.done
  } catch (error) {
    try { tx.abort() } catch { /* The request may already have aborted the transaction. */ }
    throw error
  }
}

async function applyPendingArchiveSignals(
  messages: ChatMessageStore,
  signals: ArchiveSignalStore,
  conversationId: string,
  scopeJid: string | null,
): Promise<void> {
  const pending = await signals.index('pendingConversation').getAll([conversationId, 0])
  const retractedReferences = new Set<string>()
  // Archive dates order different instants; receipt sequence preserves observed
  // order at equal instants. Opaque archive ids never serve as chronology.
  pending.sort((a, b) => a.timestamp - b.timestamp || a.sequence - b.sequence)
  for (const signal of pending) {
    const effect = signal.effect
    const authorOnly = effect.type === 'retract' || (effect.type === 'update' && effect.authorOnly)
    const resolution = await findChatRowsByReference(messages, conversationId, effect.targetId,
      authorOnly ? 'archive-first' : 'client-id-first')
    const target = resolution?.candidates.find(row => !authorOnly || chatMessageAuthor(row, archiveSignalActor(signal)))
    if (!target) {
      if (resolution?.authoritative) await signals.put({ ...signal, applied: 1 })
      continue
    }
    if (refusesArchiveSignal(target, signal)) {
      // Decrypting the target can still show that its author's device encrypts text only.
      if (!target.encryptedPayload || effect.type === 'update') await signals.put({ ...signal, applied: 1 })
      continue
    }
    let superseded = false
    if (effect.type === 'reactions') {
      const newer = await newerReactionSignals(target, signal,
        reference => signals.index('target').getAll([conversationId, reference]))
      for (const candidate of newer) {
        const resolved = await findChatRowsByReference(messages, conversationId, candidate.effect.targetId, 'client-id-first')
        if (resolved?.candidates[0]?.cacheKey === target.cacheKey) { superseded = true; break }
      }
    }
    const written = superseded ? target
      : await enforceChatRetractionDuringWrite(messages, applyArchiveSignalToRow(target, signal, scopeJid), scopeJid)
    await messages.put(written)
    await signals.put({ ...signal, applied: 1 })
    if (written.isRetracted) {
      for (const reference of correctionReferences(written, written.ids).references) retractedReferences.add(reference)
    }
  }
  if (retractedReferences.size) {
    await scrubRetractedArchiveSignals(messages, signals, conversationId, [...retractedReferences], scopeJid)
  }
}

/** Only an exact, account-scoped journal entry proves that an ID names an action. */
export async function getArchivedAction(conversationId: string, archiveId: string, own: string): Promise<ArchiveAction | undefined> {
  if (!own || own !== getStorageScopeJid() || !isIndexedDBAvailable()) return
  try {
    const db = await getDB(own)
    const signal = await db.get(ARCHIVE_SIGNALS_STORE, archiveSignalKey(conversationId, archiveId))
    if (!signal || (signal.from !== own && signal.from !== conversationId)) return
    switch (signal.effect.type) {
      case 'reactions': return 'reaction'
      case 'retract': return 'retraction'
      case 'update': return signal.effect.authorOnly ? 'correction' : 'link-preview'
    }
  } catch {
    // A cache miss or read failure leaves the normal archive lookup in charge.
    return undefined
  }
}

/** Exact, account-local MAM identity; this journal proves no archive coverage. */
export async function getArchiveSignal(
  conversationId: string, archiveId: string, from: string,
  scopeJid: string | null = getStorageScopeJid(),
): Promise<ArchiveSignal | undefined> {
  if (!isIndexedDBAvailable()) return undefined
  const db = await getDB(scopeJid)
  const signal = await db.get(ARCHIVE_SIGNALS_STORE, archiveSignalKey(conversationId, archiveId))
  return signal?.from === from ? signal : undefined
}

/**
 * Commit authenticated evidence, its target effect and placeholder removal
 * together. An absent target leaves a durable operation for the next save.
 * Any abort preserves the placeholder and rolls back the evidence and effect.
 */
export async function rememberArchiveSignal(
  signal: ArchiveSignal,
  scopeJid: string | null = getStorageScopeJid(),
): Promise<void> {
  await commitArchiveSignal(signal, scopeJid)
}

/** False means persistence failed or a newer revision superseded this retry. */
export async function rememberArchiveSignalForRecovery(
  signal: ArchiveSignal, placeholder: Message, scopeJid: string | null,
): Promise<boolean> {
  try {
    return await commitArchiveSignal(signal, scopeJid, placeholder)
  } catch (error) {
    if (isIndexedDBAvailable()) console.warn('Failed to remember recovered archive signal:', error)
    return false
  }
}

async function commitArchiveSignal(
  signal: ArchiveSignal, scopeJid: string | null, placeholder?: Message,
): Promise<boolean> {
  if (!isIndexedDBAvailable()) return false
  const db = await getDB(scopeJid)
  const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
  void tx.done.catch(() => {})
  try {
    const signals = tx.objectStore(ARCHIVE_SIGNALS_STORE)
    const messages = tx.objectStore(MESSAGES_STORE)
    if (placeholder) {
      const current = await findChatRowById(messages, placeholder.id, signal.conversationId, placeholder.from, placeholder)
      if (current && !resolveCorrectionUpdates(deserializeMessage(current), {
        contentRecovery: captureContentSource(placeholder, scopeJid),
      }, scopeJid)) {
        await tx.done
        return false
      }
    }
    const key = archiveSignalKey(signal.conversationId, signal.archiveId)
    const existing = await signals.get(key)
    if (existing && (existing.from !== signal.from || existing.id !== signal.id)) {
      throw new Error('Conflicting archive signal identity')
    }
    if (!existing) {
      const newest = await signals.index('sequence').openCursor(null, 'prev')
      const stored = { ...signal, key, applied: 0, sequence: (newest?.value.sequence ?? 0) + 1 }
      await signals.put(stored)
      await scrubArchiveSignal(messages, signals, stored, scopeJid)
    }
    await applyPendingArchiveSignals(messages, signals, signal.conversationId, scopeJid)
    if (signal.effect.type === 'retract') {
      await scrubRetractedArchiveSignals(messages, signals, signal.conversationId, [signal.effect.targetId], scopeJid)
    }
    const placeholders = await messages.index('ids').getAll(signal.id)
    for (const placeholder of placeholders) {
      if (placeholder.conversationId === signal.conversationId && placeholder.from === signal.from &&
          placeholder.ownArchiveId === signal.archiveId && placeholder.ownArchiveBy === scopeJid && placeholder.encryptedPayload) {
        await messages.delete(placeholder.cacheKey)
      }
    }
    await tx.done
    return true
  } catch (error) {
    try { tx.abort() } catch { /* The request may already have aborted the transaction. */ }
    throw error
  }
}

export interface ChatReplayRetraction extends MessageActor {
  targetId: string
  retractedAt: number
}

/** Resolve and write a provisional deletion in one archive transaction. */
export async function commitChatReplayRetractions(
  candidate: Message, records: readonly ChatReplayRetraction[], scopeJid: string | null,
  page: readonly Message[] = [candidate],
): Promise<{ message: Message; candidateCommitted: boolean; candidateRejected: boolean; deletions: Array<{ record: ChatReplayRetraction; target: Message }> } | null> {
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
    void tx.done.catch(() => {})
    const store = tx.objectStore(MESSAGES_STORE)
    const signals = tx.objectStore(ARCHIVE_SIGNALS_STORE)
    const changes: Array<{ previous: StoredMessage[]; current: StoredMessage }> = []
    const deletions: Array<{ record: ChatReplayRetraction; target: Message }> = []
    let message = candidate
    let candidateCommitted = false
    let candidateRejected = false
    for (const record of records) {
      const cached = await findChatRowsByReference(store, candidate.conversationId, record.targetId)
      const pageMatch = resolveMessageReference(page, record.targetId, 'archive-first')
      for (const { tier } of referenceProbes(record.targetId, 'archive-first')) {
        if (cached?.tier !== tier && pageMatch?.tier !== tier) continue
        const existing = cached?.tier === tier && cached.candidates.find(row => chatMessageAuthor(row, record))
        const incoming = pageMatch?.tier === tier && pageMatch.candidates.find(row => chatMessageAuthor(row.message, record))?.message
        const target = existing ? deserializeMessage(existing) : incoming || undefined
        if (!target) break
        const matchesCandidate = target === candidate || sameVerifiedChatOccurrence(candidate, target)
        // An existing occurrence can be retracted, but a rejected replay cannot acquire a new row as a tombstone.
        if (!existing && target.securityContext?.legacyReplayKey && await hasStoredLegacyReplay(store, target)) {
          candidateRejected ||= matchesCandidate
          break
        }
        const retractedAt = target.retractedAt ?? new Date(record.retractedAt)
        const retraction = { isRetracted: true, retractedAt, retractionMaskOnly: undefined } as const
        const tombstone = scrubRetractedContent({ ...target, ...retraction })
        if (!existing && isNoLocalStore(target)) {
          if (target === candidate) message = tombstone
          break
        }
        const selected = serializeMessage(tombstone)
        const row = matchesCandidate && target !== candidate
          ? chatMergeRows(selected, serializeMessage(scrubRetractedContent({ ...candidate, ...retraction })))
          : selected
        const matches = await findChatRowsByIdentity(store, row)
        // Promoting a cached target can change the lookup tier. Keep its aliases even if the new tier already has a copy.
        if (existing && !matches.some(match => match.cacheKey === existing.cacheKey)) matches.push(existing)
        const change = await upsertStoredChatRow(store, row, matches, scopeJid, undefined, page)
        changes.push(change)
        await scrubRetractedArchiveSignals(store, signals, candidate.conversationId,
          correctionReferences(change.current, change.current.ids).references, scopeJid)
        const saved = deserializeMessage(change.current)
        deletions.push({ record, target: change.current.retractionMaskOnly ? tombstone : saved })
        if (matchesCandidate) {
          candidateCommitted ||= !change.current.retractionMaskOnly
          message = scrubRetractedContent({ ...candidate, ...retraction, retractedAt: saved.retractedAt })
        }
        break
      }
    }
    await tx.done
    void reconcileChatIndexChanges(changes, scopeJid)
    return { message, candidateCommitted, candidateRejected, deletions }
  } catch (error) {
    console.warn('Failed to commit a deferred chat retraction:', error)
    return null
  }
}

/**
 * Save a chat message to IndexedDB.
 */
async function chatSaveMessageWithResult(message: Message): Promise<boolean> {
  const scopeJid = getStorageScopeJid()
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
    const store = tx.objectStore(MESSAGES_STORE)
    const signal = message.ownArchiveId && message.ownArchiveBy === scopeJid
      ? await tx.objectStore(ARCHIVE_SIGNALS_STORE).get(archiveSignalKey(message.conversationId, message.ownArchiveId)) : undefined
    if ((signal?.from === message.from && signal.id === message.id) ||
      (message.securityContext?.legacyReplayKey && await hasStoredLegacyReplay(store, message))) { await tx.done; return true }
    const change = await upsertChatRowByIdentity(store, message, scopeJid)
    if (change.current.isRetracted) {
      await scrubRetractedArchiveSignals(store, tx.objectStore(ARCHIVE_SIGNALS_STORE), message.conversationId,
        correctionReferences(change.current, change.current.ids).references, scopeJid)
    }
    await applyPendingArchiveSignals(store, tx.objectStore(ARCHIVE_SIGNALS_STORE), message.conversationId, scopeJid)
    await tx.done
    await reconcileChatIndexChanges([change], scopeJid)
    return true
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to save message:', error)
    }
    return false
  }
}

/**
 * Save multiple chat messages to IndexedDB in a single transaction.
 *
 * Resolves `true` iff the transaction committed — errors are absorbed (warn)
 * and reported as `false`. Callers advancing durable cursors (gap/coverage
 * transitions) must gate on the result: a cursor persisted past a page whose
 * write silently failed would skip that page forever.
 */
async function chatSaveMessages(messages: Message[]): Promise<boolean> {
  return (await saveAdmittedChatMessages(messages)) !== null
}

export async function saveAdmittedChatMessages(
  messages: Message[], beforeCommit?: (rows: Message[]) => boolean,
): Promise<Message[] | null> {
  if (messages.length === 0) return []

  const scopeJid = getStorageScopeJid()
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
    const store = tx.objectStore(MESSAGES_STORE)
    const changes = []
    const admitted: Message[] = []
    for (const msg of messages) {
      const signal = msg.ownArchiveId && msg.ownArchiveBy === scopeJid
        ? await tx.objectStore(ARCHIVE_SIGNALS_STORE).get(archiveSignalKey(msg.conversationId, msg.ownArchiveId)) : undefined
      if ((signal?.from === msg.from && signal.id === msg.id) ||
        (msg.securityContext?.legacyReplayKey && await hasStoredLegacyReplay(store, msg))) continue
      const change = await upsertChatRowByIdentity(store, msg, scopeJid, messages)
      changes.push(change)
      admitted.push(msg)
      if (change.current.isRetracted) {
        await scrubRetractedArchiveSignals(store, tx.objectStore(ARCHIVE_SIGNALS_STORE), msg.conversationId,
          correctionReferences(change.current, change.current.ids).references, scopeJid)
      }
    }
    for (const conversationId of new Set(messages.map(message => message.conversationId))) {
      await applyPendingArchiveSignals(store, tx.objectStore(ARCHIVE_SIGNALS_STORE), conversationId, scopeJid)
    }
    if (beforeCommit) {
      let proceed = false
      try { proceed = beforeCommit(admitted) } finally {
        if (!proceed) {
          tx.abort()
          await tx.done.catch(() => undefined)
        }
      }
      if (!proceed) return null
    }
    await tx.done
    await reconcileChatIndexChanges(changes, scopeJid)
    return admitted
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to save messages:', error)
    }
    return null
  }
}

/**
 * Return every cached chat message that still carries an `encryptedPayload` —
 * i.e. that was ingested while no plugin could decrypt it (typically a locked
 * E2EE key after a fresh-session page reload).
 *
 * Deferred decryption uses this to repair the DURABLE cache after the key is
 * unlocked, not just the messages currently loaded in the in-memory store:
 * conversations the user has not opened are otherwise left permanently showing
 * "could not be decrypted". Scoped to the active account.
 */
export type CachedChatMessage = Message & { cacheKey: string }

export async function getMessagesWithEncryptedPayload(): Promise<CachedChatMessage[]> {
  try {
    const db = await getDB(getStorageScopeJid())
    // Sparse index: this reads ONLY the messages still carrying an
    // encryptedPayload — not the whole archive — so it stays cheap to call on
    // every plugin-register / key-unlock, and is near-free when none are
    // pending (the steady state).
    const pending = await db.getAllFromIndex(MESSAGES_STORE, 'encryptedPayload')
    return pending.map((message) => ({ ...deserializeMessage(message), cacheKey: message.cacheKey }))
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to read pending-decrypt messages:', error)
    }
    return []
  }
}

/**
 * Get a conversation-scoped message by its client-generated ID. A `selected`
 * row (see {@link ChatRowSelector}) picks among archive-distinct rows.
 */
async function chatGetMessage(
  conversationId: string,
  id: string,
  selected?: ChatRowSelector
): Promise<Message | null> {
  try {
    const db = await getDB(getStorageScopeJid())
    const stored = await findChatRowById(
      db.transaction(MESSAGES_STORE).store,
      id,
      conversationId,
      undefined,
      selected
    )
    return stored ? deserializeMessage(stored) : null
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get message:', error)
    }
    return null
  }
}

/** Resolve an unselected update using the resident store's reference policy. */
async function chatGetMessageByReference(
  conversationId: string,
  reference: string,
  accepts: (message: Message) => boolean = () => true,
): Promise<Message | null> {
  if (!isIndexedDBAvailable()) return null
  const scope = captureStorageScope()
  const db = await getDB(scope.jid)
  const resolution = await findChatRowsByReference(db.transaction(MESSAGES_STORE).store, conversationId, reference, 'client-id-first')
  scope.assertCurrent()
  return resolution?.candidates.map(deserializeMessage).find(accepts) ?? null
}

/** An id a forwarded copy carries, kept with what kind of id it is. */
export type ForwardedIdReference =
  | { kind: 'sender-id'; id: string }
  | { kind: 'own-archive'; id: string; by: string }

/**
 * The conversation's rows a carried id names, in that id's own namespace only. A sender id is a
 * client id (any alias a merged row absorbed) or an origin id, never an archive id; an own-archive
 * id is the row's verified own-archive pair, never its possibly foreign stanza id.
 * The caller decides between several rows.
 */
export async function getMessagesByForwardedId(
  conversationId: string,
  reference: ForwardedIdReference,
): Promise<Message[]> {
  if (!isIndexedDBAvailable()) return []
  const scope = captureStorageScope()
  const db = await getDB(scope.jid)
  const store = db.transaction(MESSAGES_STORE).store
  const rows = reference.kind === 'sender-id'
    ? [...new Map([
        ...await findChatRowsForTier(store, conversationId, 'originId', reference.id),
        ...await findChatRowsForTier(store, conversationId, 'fallback', reference.id),
      ].map(row => [row.cacheKey, row])).values()]
    // Only a verified pair: a row that records no own-archive pair never claims an archive id.
    : (await store.index('ownArchive').getAll([conversationId, reference.id])).filter(row => row.ownArchiveBy === reference.by)
  scope.assertCurrent()
  return rows.map(deserializeMessage)
}

export interface RoomMessageReference {
  roomJid: string
  id: string
  from?: string
  occupantId?: string
}

/** A conversation-scoped chat reference, optionally pinned to one cached row. */
export interface ChatMessageReference {
  conversationId: string
  id: string
  cacheKey?: string
}

/** Resolve ordered chat and room references without allowing chat ids across conversations to collide. */
export async function getMessagesByReferences(
  chatReferences: readonly ChatMessageReference[],
  roomReferences: readonly RoomMessageReference[]
): Promise<{ chatMessages: Array<Message | null>; roomMessages: Array<RoomMessage | null> }> {
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction([MESSAGES_STORE, ROOM_MESSAGES_STORE], 'readonly')
    const chatStore = tx.objectStore(MESSAGES_STORE)
    const roomIds = tx.objectStore(ROOM_MESSAGES_STORE).index('ids')
    const [storedChatMessages, storedRoomMessages] = await Promise.all([
      Promise.all(chatReferences.map(({ conversationId, id, cacheKey }) =>
        findChatRowById(chatStore, id, conversationId, undefined, cacheKey)
      )),
      Promise.all(roomReferences.map(reference =>
        findRoomRowById(
          roomIds,
          reference.roomJid,
          reference.id,
          reference.from,
          reference.occupantId
        )
      )),
    ])
    await tx.done
    return {
      chatMessages: storedChatMessages.map(stored => stored ? deserializeMessage(stored) : null),
      roomMessages: storedRoomMessages.map(stored => stored ? deserializeRoomMessage(stored) : null),
    }
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get messages by references:', error)
    }
    return {
      chatMessages: chatReferences.map(() => null),
      roomMessages: roomReferences.map(() => null),
    }
  }
}

/**
 * Get a conversation-scoped message by its server-assigned stanzaId (for MAM deduplication).
 */
async function chatGetMessageByStanzaId(
  conversationId: string,
  stanzaId: string
): Promise<Message | null> {
  try {
    const db = await getDB(getStorageScopeJid())
    const [stored] = await findChatRowsForTier(
      db.transaction(MESSAGES_STORE).store,
      conversationId,
      'stanzaId',
      stanzaId
    )
    return stored ? deserializeMessage(stored) : null
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get message by stanzaId:', error)
    }
    return null
  }
}


/** Resolve an account archive ID. An absent row is undefined; an inconclusive read is null. */
export async function readChatMessageByArchiveId(conversationId: string, archiveId: string): Promise<Message | null | undefined> {
  try {
    const scope = captureStorageScope()
    const db = await getDB(scope.jid)
    const store = db.transaction(MESSAGES_STORE).store
    const verified = scope.jid ? await store.index('ownArchive').getAll([conversationId, archiveId]) : []
    const row = selectChatArchiveRow(verified, archiveId, scope.jid, false)
      ?? selectChatArchiveRow(await findChatRowsForTier(store, conversationId, 'stanzaId', archiveId), archiveId, scope.jid)
    return !scope.isCurrent() ? null : row ? deserializeMessage(row) : undefined
  } catch (error) {
    if (isIndexedDBAvailable()) console.warn('Failed to resolve account archive ID:', error)
    return null
  }
}

export async function getChatMessageByArchiveId(conversationId: string, archiveId: string): Promise<Message | null> {
  return await readChatMessageByArchiveId(conversationId, archiveId) ?? null
}

/**
 * Options for querying messages.
 */
export interface GetMessagesOptions {
  /** Maximum number of messages to return */
  limit?: number
  /** Only return messages before this timestamp */
  before?: Date
  /** Only return messages after this timestamp */
  after?: Date
  /** If true, return the latest N messages (most recent first, then reversed to chronological).
   * Useful for initial conversation load to show most recent messages.
   * Only applies when neither 'before' nor 'after' is specified. */
  latest?: boolean
}

/**
 * Key range over a `[entityId, timestamp]` compound index, pinned to one entity.
 *
 * BOTH ends must name the entity. A half-open range (`upperBound([id, t])` /
 * `lowerBound([id, t])`) bounds only the timestamp: everything belonging to
 * entities sorting before (resp. after) `id` is still inside it. The read loops
 * skip foreign rows but cannot STOP on them — `results.length < limit` never
 * trips once the walk has left the entity, and an unlimited read has no stop
 * condition at all — so the cursor walks the rest of the store, one awaited
 * `continue()` per row. On the activation path (`chatGetMessagesAround` issues one
 * range of each shape) that turns a ~150-row read into a full-archive scan.
 *
 * Bounds carry the caller's exclusivity: `before` is an exclusive upper bound,
 * `after` an exclusive lower bound. The open end takes the same 0 /
 * MAX_SAFE_INTEGER sentinels the unfiltered range already uses.
 */
function entityTimestampRange(
  entityId: string,
  before?: Date,
  after?: Date
): IDBKeyRange {
  return IDBKeyRange.bound(
    [entityId, after ? after.getTime() : 0],
    [entityId, before ? before.getTime() : Number.MAX_SAFE_INTEGER],
    !!after, // exclude the lower bound only when the caller gave one
    !!before // ...same for the upper
  )
}

/**
 * The outcome of a cache read that tells an empty result apart from a cache
 * that could not be read (IndexedDB missing, blocked or released to a newer
 * client). Callers that draw a conclusion from "nothing found", such as
 * "the window reached the newest message", need the difference.
 */
export type CacheRead<T> = { status: 'ok'; value: T } | { status: 'unavailable' }

const CACHE_UNAVAILABLE: CacheRead<never> = { status: 'unavailable' }

/**
 * Get messages for a conversation with optional pagination.
 * Messages are returned in chronological order (oldest first).
 * The optional filter runs before counting toward the limit; the cursor stops
 * as soon as enough matching renderable messages have been collected.
 * Returns `[]` when the cache cannot be read; see {@link chatReadMessages}.
 */
async function chatGetMessages(
  conversationId: string,
  options: GetMessagesOptions & { filter?: (message: Message) => boolean } = {}
): Promise<Message[]> {
  const read = await chatReadMessages(conversationId, options)
  return read.status === 'ok' ? read.value : []
}

const MAX_CURSOR_HINTS = 128

function isLatestPage({ latest, before, after, limit }: GetMessagesOptions) {
  return latest && !before && !after && limit === MAM_CACHE_LOAD_LIMIT
}

type CacheDB = IDBPDatabase<MessageCacheSchema>

function createLatestPageReader<Row extends { timestamp: number }, M extends Message | RoomMessage>(
  open: (db: CacheDB) => { index: { getAll(): Promise<Row[]> }; done: Promise<void> },
  owner: (row: Row) => string,
  decode: (row: Row) => M,
) {
  // Only remember which IDs need cursor ordering or refill. Never retain rows
  // or timestamps. Each store and database connection has independent hints.
  const cursorHints = new WeakMap<CacheDB, Set<string>>()

  return async (db: CacheDB, id: string, range: IDBKeyRange): Promise<M[] | undefined> => {
    // Use getAllRecords as the capability signal for directional getAll.
    if (typeof IDBIndex === 'undefined' || !('getAllRecords' in IDBIndex.prototype)
      || typeof IDBIndex.prototype.getAllRecords !== 'function' || cursorHints.get(db)?.has(id)) return

    const { index, done } = open(db)
    // idb types only expose the earlier positional overload of getAll.
    const directional = index as typeof index & {
      getAll(options: { query: IDBKeyRange; count: number; direction: 'prev' }): Promise<Row[]>
    }
    let rows: Row[]
    try {
      rows = await directional.getAll({ query: range, count: MAM_CACHE_LOAD_LIMIT + 1, direction: 'prev' })
      await done
    } catch {
      // A failed request can abort the transaction. Let the caller open a fresh one.
      await done.catch(() => {})
      return
    }

    // The extra row detects a tie across the page boundary. Only accept strictly
    // descending timestamps to preserve each store’s cursor ordering for ties.
    const page = rows.slice(0, MAM_CACHE_LOAD_LIMIT).map(decode)
    if (rows.every((row, i) => owner(row) === id && (!i || row.timestamp < rows[i - 1].timestamp))
      && page.every(isRenderableStoredMessage)) {
      return page.reverse()
    }

    const ids = cursorHints.get(db) ?? new Set<string>()
    if (ids.size >= MAX_CURSOR_HINTS) ids.delete(ids.values().next().value!)
    ids.add(id)
    cursorHints.set(db, ids)
  }
}

const readLatestChatPage = createLatestPageReader(
  db => {
    const tx = db.transaction(MESSAGES_STORE, 'readonly')
    return { index: tx.store.index('conv_timestamp'), done: tx.done }
  },
  row => row.conversationId,
  deserializeMessage,
)

const readLatestRoomPage = createLatestPageReader(
  db => {
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readonly')
    return { index: tx.store.index('room_timestamp'), done: tx.done }
  },
  row => row.roomJid,
  deserializeRoomMessage,
)

/** {@link chatGetMessages}, reporting an unreadable cache instead of an empty result. */
async function chatReadMessages(
  conversationId: string,
  options: GetMessagesOptions & { filter?: (message: Message) => boolean } = {}
): Promise<CacheRead<Message[]>> {
  try {
    const db = await getDB(getStorageScopeJid())
    const { limit, before, after, latest } = options

    const range = entityTimestampRange(conversationId, before, after)
    if (!options.filter && isLatestPage(options)) {
      const page = await readLatestChatPage(db, conversationId, range)
      if (page) return { status: 'ok', value: page }
    }

    const tx = db.transaction(MESSAGES_STORE, 'readonly')
    const index = tx.store.index('conv_timestamp')
    const results: Message[] = []

    // Determine cursor direction:
    // - 'latest' option: go backwards from newest to get most recent messages
    // - 'before' option: go backwards to get messages before timestamp
    // - Default: go forwards (oldest to newest)
    const goBackwards = before || (latest && !after)
    let cursor = await index.openCursor(range, goBackwards ? 'prev' : 'next')

    while (cursor && (!limit || results.length < limit)) {
      const stored = cursor.value
      // Double-check conversationId matches (IDB compound index quirk)
      if (stored.conversationId === conversationId) {
        const message = deserializeMessage(stored)
        // Skip legacy blank rows (empty body, no attachment/poll/encryption/
        // retraction) that older builds persisted before the parse-time guard.
        // They have nothing to render and must not fill the limit or anchor a
        // catch-up cursor as the newest message. See isRenderableStoredMessage.
        if (isRenderableStoredMessage(message) && (!options.filter || options.filter(message))) {
          results.push(message)
          if (limit && results.length >= limit) break
        }
      }
      cursor = await cursor.continue()
    }

    // If we queried backwards, reverse to chronological order
    if (goBackwards) {
      results.reverse()
    }

    return { status: 'ok', value: results }
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get messages:', error)
    }
    return CACHE_UNAVAILABLE
  }
}

/** Default number of messages of context loaded above a load-around anchor. */
export const AROUND_CONTEXT_BEFORE = 50

/**
 * Options for loading a contiguous window of cached messages centered on an anchor.
 */
export interface GetMessagesAroundOptions {
  /** Messages of context to include immediately BEFORE (older than) the anchor. Default {@link AROUND_CONTEXT_BEFORE}. */
  before?: number
  /**
   * Optional cap on how many messages to include AFTER (newer than) the anchor. Omit to include
   * every newer cached message through the latest. This bounds the returned cache slice;
   * the stores apply their resident-window policy separately (see
   * {@link ../stores/chatStore!ChatState.loadMessagesAroundFromCache}).
   */
  after?: number
}

/**
 * Load a contiguous window of cached chat messages centered on a specific message.
 *
 * Returns the anchor message, up to `before` messages of older context above it, and the messages
 * after it (capped by `after`, or all the way through the latest when `after` is omitted), in
 * chronological order. Returns `[]` when the anchor id is not in the cache so the caller can fall
 * back to a latest-slice load.
 *
 * This is what makes scroll restore independent of the latest-N rehydration: after deep scroll-back
 * the saved anchor points at an OLD message absent from the newest-100 slice, so the restore can't
 * resolve it. Loading the slice that CONTAINS the anchor (plus the tail to the present) lets the
 * existing content-anchor restore land correctly. The same primitive serves search/activity jumps
 * to a message that isn't in the recent slice.
 *
 * @param anchorRow - The anchor ROW. Its `id` is a client id (`message.id`, as carried by
 *   `data-message-id`); its archive/origin discriminator is passed to {@link ChatRowSelector}.
 *   For an unqualified reference only, the stanza-id index is a fallback so a server stanza id
 *   (e.g. a navigation target) also resolves.
 *   1:1 messages have no XEP-0421 occupant, so `occupantId` is not consulted here.
 */
async function chatGetMessagesAround(
  conversationId: string,
  anchorRow: MessageRowRef,
  options: GetMessagesAroundOptions = {}
): Promise<Message[]> {
  const { before = AROUND_CONTEXT_BEFORE, after } = options

  const archive = chatArchivePair(anchorRow)
  let anchor = await chatGetMessage(conversationId, anchorRow.id, anchorRow)
  if (archive && (anchor?.ownArchiveId !== archive.id || anchor?.ownArchiveBy !== archive.by)) return []
  if (!anchor && !anchorRow.stanzaId && !anchorRow.originId) anchor = await chatGetMessageByStanzaId(conversationId, anchorRow.id)
  if (!anchor) return []

  const t = anchor.timestamp.getTime()
  const db = await getDB(getStorageScopeJid())
  const tied = (await db.getAllFromIndex(MESSAGES_STORE, 'conv_timestamp', IDBKeyRange.only([conversationId, t])))
    .map(deserializeMessage).filter(isRenderableStoredMessage)
  const anchorIndex = tied.findIndex(message => chatCacheKey(message) === chatCacheKey(anchor!))
  if (anchorIndex < 0) return []
  const preceding = tied.slice(0, anchorIndex)
  const following = tied.slice(anchorIndex + 1)
  const olderCount = Math.max(0, before - preceding.length)
  const newerCount = after === undefined ? undefined : Math.max(0, after - following.length)
  const older = olderCount === 0 ? [] : await chatGetMessages(conversationId, { before: new Date(t), limit: olderCount })
  const newer = newerCount === 0 ? [] : await chatGetMessages(conversationId, {
    after: new Date(t), ...(newerCount !== undefined ? { limit: newerCount } : {}),
  })
  const beforeRows = [...older, ...preceding]
  const afterRows = [...following, ...newer]
  return [...beforeRows.slice(Math.max(0, beforeRows.length - before)), anchor,
    ...(after === undefined ? afterRows : afterRows.slice(0, after))]
}

/**
 * Get the count of messages for a conversation.
 */
async function chatGetMessageCount(conversationId: string): Promise<number> {
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction(MESSAGES_STORE, 'readonly')
    const index = tx.store.index('conv_timestamp')
    const range = IDBKeyRange.bound(
      [conversationId, 0],
      [conversationId, Number.MAX_SAFE_INTEGER]
    )
    return await index.count(range)
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to count messages:', error)
    }
    return 0
  }
}

// =============================================================================
// Archive count primitive (unread only — mentions stay on the live +1 path)
// =============================================================================

/** Default cap on the reported `unread` count — the badge saturates here. */
const DEFAULT_UNREAD_CAP = 999

export interface UnreadCountArgs {
  /** Cursor start: the read pointer's timestamp, or the entity's history watermark. */
  floor: Date
  /**
   * The read pointer's ORDER, for a strict-after-POSITION test rather than a
   * timestamp-only test — two messages can share a millisecond. Identity plays
   * no part in counting, so this deliberately takes `readPointer.order` rather
   * than the pointer: nothing here can reach for a name.
   *
   * A `floor` order (a pointer migrated from the pre-#1081 legacy fields) makes
   * {@link isAfterBoundary} read the boundary as at-or-after its timestamp — so
   * every row at the pointer's exact millisecond, including the pointer's own
   * message, resolves as "after" the pointer and gets counted. That is
   * at-or-after-TIMESTAMP semantics, not strict-after-timestamp: it over-counts
   * by up to the same-ms sibling set, which is the safe direction (a later
   * pointer advance can correct an over-count; an under-count would hide a
   * message permanently). Omitting `pointer` entirely counts everything from
   * `floor`.
   */
  pointer?: PointerOrder
  /** Cap on the reported `unread` count. Default {@link DEFAULT_UNREAD_CAP}. */
  unreadCap?: number
}

/** Result of an archive unread count. */
export interface ArchiveCount {
  /** Renderable incoming messages strictly after the pointer, saturating at `unreadCap`. */
  unread: number
}

/**
 * Whether an archive row sorts strictly after the read boundary. No pointer
 * means everything from `floor` counts.
 *
 * This is the COUNTING question, so it uses {@link isAfterBoundary} — a `floor`
 * boundary means at-or-after its millisecond, which over-counts (safe). Never
 * hand-roll this comparison, and never substitute the advance comparator: its
 * floor rule is the opposite one (#1173).
 */
function isStrictlyAfterPointer(position: ExactPosition, pointerPosition: PointerOrder | undefined): boolean {
  return pointerPosition ? isAfterBoundary(position, pointerPosition) : true
}

/** Find a visible landing row without requiring the exact read-position row to exist. */
export async function readFirstUnreadChatMessage(
  conversationId: string, pointer: PointerOrder, marker: string,
  gap?: { start: number; startId?: string; landingEdge?: { marker: string; through: string } },
): Promise<Message | undefined> {
  const through = gap?.start ?? Number.MAX_SAFE_INTEGER
  if (through < pointer.timestamp) return
  try {
    const scope = captureStorageScope()
    const landed = gap?.landingEdge?.marker === marker
      ? await readChatMessageByArchiveId(conversationId, gap.landingEdge.through) : undefined
    const edge = landed || (gap?.startId && (await readChatMessageByArchiveId(conversationId, gap.startId)
      ?? await chatGetMessageByStanzaId(conversationId, gap.startId)))
    if (!scope.isCurrent()) return
    // A gap can start in the pointer's millisecond. Its verified row bounds that tie group.
    const upper = edge && edge.ownArchiveBy === scope.jid && edge.ownArchiveId && +edge.timestamp === through
      ? exactPosition(edge, 'chat') : undefined
    if (gap && through === pointer.timestamp && !upper) return
    const db = await getDB(scope.jid)
    const index = db.transaction(MESSAGES_STORE).store.index('conv_timestamp')
    const range = IDBKeyRange.bound([conversationId, pointer.timestamp], [conversationId, through])
    let first: { message: Message; position: ExactPosition } | undefined
    for (let cursor = await index.openCursor(range); cursor; cursor = await cursor.continue()) {
      const message = deserializeMessage(cursor.value)
      const position = exactPosition(message, 'chat')
      if (first && position.timestamp > first.position.timestamp) break
      if ((!gap || position.timestamp < through || (upper && compareExact(position, upper) <= 0)) &&
        !message.isOutgoing && isRenderableStoredMessage(message) && isAfterBoundary(position, pointer) &&
        (!first || compareExact(position, first.position) < 0)) first = { message, position }
    }
    return first?.message
  } catch (error) {
    console.warn('Failed to find the first unread chat message:', error)
  }
}

/**
 * Count unread chat messages in the durable archive, independent of what is
 * resident in memory — the replacement for the incremental `+1` counter and the
 * bounded-slice recount, neither of which is correct for a backgrounded
 * conversation with deep history.
 *
 * Cursors `conv_timestamp` forward from `floor`, counting renderable incoming
 * rows strictly after the pointer's POSITION (not just its timestamp — see
 * {@link isStrictlyAfterPointer}). `unread` saturates at `unreadCap`; once it
 * reaches the cap there is nothing further this walk can learn, so it ends
 * there.
 *
 * This derives `unread` only. Mentions stay on the existing live `+1` counter
 * (`isMention` is set only on the live stanza path — see `Chat.ts` — and
 * never recomputed for archive rows, so an archive scan cannot report a
 * trustworthy mention count).
 *
 * Returns `null` on any IndexedDB error, so callers can distinguish "zero
 * unread" from "could not determine."
 */
async function chatCountUnreadInArchive(
  conversationId: string,
  args: UnreadCountArgs
): Promise<ArchiveCount | null> {
  const { floor, pointer, unreadCap = DEFAULT_UNREAD_CAP } = args
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction(MESSAGES_STORE, 'readonly')
    const index = tx.store.index('conv_timestamp')
    const range = IDBKeyRange.bound([conversationId, floor.getTime()], [conversationId, Number.MAX_SAFE_INTEGER])

    const pointerPosition = pointer
    let unread = 0

    let cursor = await index.openCursor(range, 'next')
    while (cursor) {
      const stored = cursor.value
      if (stored.conversationId === conversationId) {
        const message = deserializeMessage(stored)
        if (!message.isOutgoing && isRenderableStoredMessage(message)) {
          const position: ExactPosition = {
            role: 'exact',
            timestamp: stored.timestamp,
            tiebreak: makeCacheOrderKey(message, 'chat'),
          }
          if (isStrictlyAfterPointer(position, pointerPosition)) {
            unread++
            if (unread >= unreadCap) break
          }
        }
      }
      cursor = await cursor.continue()
    }

    return { unread }
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to count unread in archive:', error)
    }
    return null
  }
}

/**
 * The part of an update a cached row may accept.
 *
 * A correction update is resolved against the revision the row already holds
 * (see {@link resolveCorrectionUpdates}), so a write racing a newer revision
 * contributes its identity aliases without reverting the text. Any other
 * update passes through untouched.
 */
function applicableCorrectionUpdates<T extends CorrectionUpdates>(
  existing: CorrectionUpdates,
  updates: T,
  scopeJid: string | null,
): T | MessageImplState | undefined {
  const applicable = resolveCorrectionUpdates(existing, updates, scopeJid)
  // An emitter may hold fewer aliases than the persisted row. Every correction
  // adds references, including an id-only update for a superseded revision.
  return applicable?.correctionStanzaIds
    ? { ...applicable, correctionStanzaIds: unionSorted(existing.correctionStanzaIds, applicable.correctionStanzaIds) }
    : applicable
}

export async function getCorrectionReferences(
  kind: 'chat' | 'room', conversationId: string, targetId: string, actor: MessageActor,
  scopeJid: string | null = getStorageScopeJid(),
): Promise<CorrectionReferences | null | undefined> {
  if (!isIndexedDBAvailable()) return undefined
  try {
    const db = await getDB(scopeJid)
    if (kind === 'chat') {
      const resolution = await findChatRowsByReference(db.transaction(MESSAGES_STORE).store, conversationId, targetId)
      const candidates = resolution?.candidates.filter(row => chatMessageAuthor(row, actor)) ?? []
      return candidates.length === 1 ? correctionReferences(candidates[0], candidates[0].ids)
        : candidates.length > 1 || resolution?.authoritative ? null : undefined
    }
    const resolution = await findRoomRowsByReference(db.transaction(ROOM_MESSAGES_STORE).store, conversationId, targetId)
    const candidates = resolution?.candidates.filter(row => roomMessageAuthor(row, actor)) ?? []
    return candidates.length === 1 ? correctionReferences(candidates[0], candidates[0].ids)
      : candidates.length > 1 || resolution?.authoritative ? null : undefined
  } catch {
    return undefined
  }
}

/**
 * Apply a correction to the cached row its author owns.
 *
 * @returns the written row; `'refused'` for a cleartext edit of a decrypted row;
 *   `null` when the row or a newer revision leaves nothing to write; `undefined`
 *   when no row matches.
 */
async function chatApplyCorrection(
  conversationId: string, targetId: string, updates: Partial<Message> & MessageImplState, actor: MessageActor,
  scopeJid: string | null = getStorageScopeJid(),
  selected?: Pick<Message, 'id' | 'stanzaId' | 'originId'>,
): Promise<(Message & MessageImplState) | 'refused' | null | undefined> {
  if (!isIndexedDBAvailable()) return undefined
  const db = await getDB(scopeJid)
  const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
  const completion = tx.done
  void completion.catch(() => {})
  const store = tx.objectStore(MESSAGES_STORE)
  const resolution = await findChatRowsByReference(store, conversationId, targetId)
  const existing = selected
    ? await findChatRowById(store, selected.id, conversationId, actor.actorJid, selected)
    : resolution?.candidates.find(row => chatMessageAuthor(row, actor))
  let result: (Message & MessageImplState) | 'refused' | null | undefined = existing || resolution?.authoritative ? null : undefined
  if (existing && refusesCleartextEdit(existing, updates, scopeJid)) result = 'refused'
  else if (existing) {
    const write = correctionWrite(db, `${MESSAGES_STORE}:${existing.cacheKey}`, updates)
    const applicable = applicableCorrectionUpdates(existing, { ...updates, ...write.metadata, originalBody: existing.originalBody ?? existing.body }, scopeJid)
    if (applicable) {
      const row = serializeMessage({ ...deserializeMessage(existing), ...applicable })
      row.cacheKey = existing.cacheKey
      row.ids = existing.ids
      row.identityKeys = unionSorted(existing.identityKeys, row.identityKeys)
      const written = await enforceChatRetractionDuringWrite(store, row, scopeJid)
      try {
        await store.put(written)
        if (written.isRetracted) {
          await scrubRetractedArchiveSignals(store, tx.objectStore(ARCHIVE_SIGNALS_STORE), conversationId,
            correctionReferences(written, written.ids).references, scopeJid)
        }
        await completion
        write.completed(written)
      } catch (error) {
        write.failed(written)
        throw error
      }
      result = { ...deserializeMessage(written), correctionHandoff: captureContentSource(existing, scopeJid) }
    }
  }
  await completion
  if (result && result !== 'refused') emitMessageCacheUpdate({ kind: 'chat', conversationId, account: scopeJid, target: result })
  return result
}

async function roomApplyCorrection(
  roomJid: string, targetId: string, updates: Partial<RoomMessage> & MessageImplState, actor: MessageActor,
  scopeJid: string | null = getStorageScopeJid(),
  selected?: RoomMessage,
): Promise<(RoomMessage & MessageImplState) | 'refused' | null | undefined> {
  if (!isIndexedDBAvailable()) return undefined
  const db = await getDB(scopeJid)
  const tx = db.transaction(ROOM_MESSAGES_STORE, 'readwrite')
  const completion = tx.done
  void completion.catch(() => {})
  const store = tx.store
  const resolution = await findRoomRowsByReference(store, roomJid, targetId)
  // A lookup falls back to weaker tiers, so without a saved copy of the selected row it can find
  // another row by its client id alone; a row whose archive or origin id contradicts it is never written.
  const existing = resolution?.candidates.find(row => roomMessageAuthor(row, actor) &&
    (!selected || !archiveIdentityConflict(row, selected) && roomRowBelongsToMessage(row, selected)))
  let result: (RoomMessage & MessageImplState) | 'refused' | null | undefined = existing || resolution?.authoritative ? null : undefined
  if (existing && refusesCleartextEdit(existing, updates, scopeJid)) result = 'refused'
  else if (existing) {
    const write = correctionWrite(db, `${ROOM_MESSAGES_STORE}:${existing.cacheKey}`, updates)
    const applicable = applicableCorrectionUpdates(existing, { ...updates, ...write.metadata, originalBody: existing.originalBody ?? existing.body }, scopeJid)
    if (applicable) {
      const row = serializeRoomMessage({ ...deserializeRoomMessage(existing), ...applicable })
      row.cacheKey = existing.cacheKey
      row.ids = existing.ids
      row.identityKeys = unionSorted(existing.identityKeys, row.identityKeys)
      const written = enforceRetraction(row, roomScopeOf(row, scopeJid))
      try {
        await store.put(indexedRoomRow(written))
        await completion
        write.completed(written)
      } catch (error) {
        write.failed(written)
        throw error
      }
      result = { ...deserializeRoomMessage(written), correctionHandoff: captureContentSource(existing, scopeJid) }
    }
  }
  await completion
  if (result && result !== 'refused') emitMessageCacheUpdate({ kind: 'room', conversationId: roomJid, account: scopeJid, target: result })
  return result
}

/**
 * Update specific fields of a message, resolving its conversation- and
 * sender-scoped row through the `ids` alias so a caller holding a pre-merge id
 * still finds it. `selected` (see {@link ChatRowSelector}) picks the intended row
 * when a same-sender client id has several archive-distinct rows.
 *
 * Chat twin of {@link roomUpdateMessage}, and it splits the same two ways when an
 * update carries an identity FIELD:
 *   - Expansion (a stanza-id landing on a local echo, as `confirmSentMessage`
 *     sends) — the existing row's accumulated aliases are unioned into the updated
 *     row, then it is re-keyed and any OTHER row already at the new tier merged in.
 *   - Revocation ({ stanzaId: undefined }, as `clearMessageStanzaId` sends) — the
 *     cleared tier's alias is REMOVED, so a later message carrying that stanza-id
 *     no longer resolves to this row and is not wrongly merged into it.
 */
async function chatUpdateMessage(
  conversationId: string,
  id: string,
  updates: Partial<Message> & MessageImplState,
  from: string,
  scopeJid: string | null = getStorageScopeJid(),
  selected?: ChatRowSelector
): Promise<void> {
  await chatUpdateMessageWithResult(conversationId, id, updates, from, scopeJid, selected)
}

function chatUpdateMessageWithResult(
  conversationId: string,
  id: string,
  updates: Partial<Message> & MessageImplState,
  from: string,
  scopeJid: string | null = getStorageScopeJid(),
  selected?: ChatRowSelector,
): Promise<GuardedMessageUpdate> {
  return writeChatMessageUpdate(conversationId, id, updates, from, scopeJid, selected)
}

/** What a guarded update did. `failed` means storage did not answer, so nothing is known to be saved. */
export type GuardedMessageUpdate = 'updated' | 'declined' | 'missing' | 'failed'

/**
 * Update a chat row only if `accepts` approves it as stored, inside the write
 * transaction, so a change committed just before cannot be overwritten. With no
 * row, `insert` is saved with the updates when `accepts` approves it.
 */
export function updateChatMessageIf(
  conversationId: string,
  id: string,
  updates: Partial<Message> & MessageImplState,
  guard: { accepts: (row: Message) => boolean; insert?: Message },
  selected?: ChatRowSelector,
  scopeJid: string | null = getStorageScopeJid(),
): Promise<GuardedMessageUpdate> {
  return writeChatMessageUpdate(conversationId, id, updates, undefined, scopeJid, selected, guard)
}

/** Admit recovered content using the same snapshot that can delete its waiting row. */
export async function recoverLegacyChatMessage(
  placeholder: Message,
  updates: Partial<Message> & MessageImplState,
  residentReplay: boolean,
  scopeJid: string | null,
): Promise<GuardedMessageUpdate | 'replay'> {
  let suppressed = false
  const result = await writeChatMessageUpdate(placeholder.conversationId, placeholder.id, updates,
    placeholder.from, scopeJid, placeholder, undefined, { residentReplay, suppressed: () => { suppressed = true } })
  return suppressed && result === 'declined' ? 'replay' : result
}

async function writeChatMessageUpdate(
  conversationId: string,
  id: string,
  updates: Partial<Message> & MessageImplState,
  from: string | undefined,
  scopeJid: string | null,
  selected?: ChatRowSelector,
  guard?: { accepts: (row: Message) => boolean; insert?: Message },
  legacyRecovery?: { residentReplay: boolean; suppressed: () => void },
): Promise<GuardedMessageUpdate> {
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
    const store = tx.objectStore(MESSAGES_STORE)
    const existing = await findChatRowById(store, id, conversationId, from, selected)
    if (!existing) {
      if (!guard?.insert) { await tx.done; return 'missing' }
      if (!guard.accepts(guard.insert)) { await tx.done; return 'declined' }
      const inserted = await upsertChatRowByIdentity(store, { ...guard.insert, ...updates } as Message, scopeJid)
      await applyPendingArchiveSignals(store, tx.objectStore(ARCHIVE_SIGNALS_STORE), conversationId, scopeJid)
      await tx.done
      await reconcileChatIndexChanges([inserted], scopeJid)
      return 'updated'
    }
    // A shared client id can select an encrypted row for a retraction that was accepted on a cleartext copy.
    if (updates.isRetracted && typeof selected === 'object' &&
        refusesUnauthenticatedSignal(existing, { actorJid: existing.from, ...rowSignalAuthentication(selected, existing.from) })) {
      await tx.done
      return 'declined'
    }
    if (updates.linkPreview && typeof selected === 'object' && refusesPreviewOfCopy(existing, selected)) {
      await tx.done
      return 'declined'
    }
    if (guard && !guard.accepts(deserializeMessage(existing))) { await tx.done; return 'declined' }

    const applicable = applicableCorrectionUpdates(existing, updates, scopeJid)
    if (!applicable) { await tx.done; return 'declined' }
    const updated = { ...deserializeMessage(existing), ...applicable } as Message
    if (legacyRecovery && (legacyRecovery.residentReplay || await hasStoredLegacyReplay(store, updated))) {
      await store.delete(existing.cacheKey)
      await tx.done
      legacyRecovery.suppressed()
      return 'declined'
    }
    const serialized = serializeMessage(updated)
    if (existing.isRetracted && !('isRetracted' in applicable && applicable.isRetracted === true)) {
      serialized.retractionMaskOnly = mergedChatRetractionMask(serialized, existing)
    }
    let change: { previous: StoredMessage[]; current: StoredMessage } | undefined
    // Dates the caller may have passed as epoch millis rather than Date objects.
    serialized.timestamp =
      updates.timestamp instanceof Date ? updates.timestamp.getTime() : existing.timestamp
    serialized.retractedAt =
      updates.retractedAt instanceof Date
        ? updates.retractedAt.getTime()
        : (updates.retractedAt as number | undefined) ?? existing.retractedAt

    let written: StoredMessage
    // The in-place path requires both unchanged identity fields and an unchanged
    // serialized key. Either kind of change needs the merge/re-key path below.
    if (identityFieldsEqual(updated, existing) && serialized.cacheKey === existing.cacheKey) {
      serialized.identityKeys = unionSorted(existing.identityKeys, serialized.identityKeys)
      serialized.ids = existing.ids
      written = await enforceChatRetractionDuringWrite(store, serialized, scopeJid)
      await store.put(written)
    } else {
      // Do NOT delete-then-upsert: a deleted row cannot be rediscovered, and
      // re-serialization resets ids/identityKeys. Union the accumulated aliases in,
      // minus any tier this update explicitly cleared.
      const revoked: string[] = []
      if ('stanzaId' in updates && updated.stanzaId == null && existing.stanzaId) {
        revoked.push(tierKey(CHAT_SCOPE, 'stanzaId', existing.stanzaId))
      }
      if ('originId' in updates && updated.originId == null && existing.originId) {
        revoked.push(tierKey(CHAT_SCOPE, 'originId', existing.originId))
      }
      serialized.ids = unionSorted(existing.ids, serialized.ids)
      serialized.identityKeys = unionSorted(existing.identityKeys, serialized.identityKeys)
        .filter((key) => !revoked.includes(key))
      // excludeKey = the old cacheKey: the pre-update copy must not be merged back
      // in, and its row is dropped when the key moved.
      const matches = (await findChatRowsByIdentity(store, serialized))
        .filter((row) => row.cacheKey !== existing.cacheKey)
      const merged = await upsertStoredChatRow(store, serialized, matches, scopeJid, existing.cacheKey)
      change = { previous: [existing, ...merged.previous], current: merged.current }
      written = merged.current
    }
    if (written.isRetracted) {
      await scrubRetractedArchiveSignals(store, tx.objectStore(ARCHIVE_SIGNALS_STORE), conversationId,
        correctionReferences(written, written.ids).references, scopeJid)
    }
    await tx.done
    if (change) await reconcileChatIndexChanges([change], scopeJid)
    if (['body', 'references', 'encryptedPayload', 'securityContext', 'attachment', 'isRetracted'].some(field => field in applicable)) {
      emitMessageCacheUpdate({ kind: 'chat', conversationId, account: scopeJid, target: deserializeMessage(written) })
    }
    return 'updated'
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to update message:', error)
      return 'failed'
    }
    return 'missing'
  }
}

async function chatGetReactionTarget(conversationId: string, reference: string): Promise<Message | null> {
  if (!isIndexedDBAvailable()) return null
  const scope = captureStorageScope()
  const db = await getDB(scope.jid)
  const resolution = await findChatRowsByReference(db.transaction(MESSAGES_STORE).store, conversationId, reference)
  scope.assertCurrent()
  const row = resolution?.candidates[0]
  return row ? deserializeMessage(row) : null
}

/**
 * Update reactions for a chat message in IndexedDB.
 * Used as a fallback when the message is not currently loaded in memory
 * (e.g. a reaction arrives for a conversation that isn't the active one).
 * Looks up by client ID or stanza-id (reactions may reference either).
 *
 * @returns true if the message was found and updated, false when it is absent or refuses an unauthenticated reaction.
 */
async function chatUpdateMessageReactions(
  conversationId: string,
  messageId: string,
  reactorJid: string,
  emojis: string[],
  selected?: Pick<Message, 'id' | 'stanzaId' | 'originId'>,
  timestamp = Date.now(),
  unauthenticated?: true,
): Promise<boolean> {
  const scopeJid = getStorageScopeJid()
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
    const existing = selected
      ? await findChatRowById(tx.objectStore(MESSAGES_STORE), selected.id, conversationId, undefined, selected)
      : (await findChatRowsByReference(tx.objectStore(MESSAGES_STORE), conversationId, messageId))?.candidates[0]
    if (!existing || refusesUnauthenticatedSignal(existing, { actorJid: reactorJid, unauthenticated })) {
      await tx.done
      return false
    }

    const updated: StoredMessage = { ...existing, ...reactionUpdate(existing, reactorJid, emojis, timestamp) }

    // Reactions carry no identity, so the row keeps its key and its aliases.
    const written = await enforceChatRetractionDuringWrite(tx.objectStore(MESSAGES_STORE), updated, scopeJid)
    await tx.objectStore(MESSAGES_STORE).put(written)
    if (written.isRetracted) {
      await scrubRetractedArchiveSignals(tx.objectStore(MESSAGES_STORE), tx.objectStore(ARCHIVE_SIGNALS_STORE),
        conversationId, correctionReferences(updated, updated.ids).references, scopeJid)
    }
    await tx.done
    return true
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to update message reactions in cache:', error)
    }
    return false
  }
}

export interface RetractionTargetResolution<T> {
  tier: IdentityTier
  authoritative: boolean
  candidates: T[]
}

/**
 * Every cached chat message a `<retract id="…">` reference could name, most
 * specific tier first.
 *
 * A retraction names ONE tier of its target (`Chat.getMessageReferenceId`), and
 * which tier it is depends on what the retracting client knew — so the reference
 * has to be tried against the whole ladder, not just the store's primary key.
 * Resolution stops at the highest tier with a match: indexed `stanzaId`, then
 * `originId` through a conversation-bounded cursor walk, then the primary-key
 * client id. Adding an origin-id index would be a schema change.
 *
 * Confined to `conversationId`: a client id is a name in one stream and repeats
 * across conversations.
 */
export async function readChatRetractionTargets(
  conversationId: string,
  targetId: string,
  scopeJid: string | null = getStorageScopeJid(),
): Promise<RetractionTargetResolution<Message> | undefined | null> {
  try {
    const db = await getDB(scopeJid)
    const store = db.transaction(MESSAGES_STORE).store
    const resolution = await findChatRowsByReference(store, conversationId, targetId)
    return resolution
      ? { ...resolution, candidates: resolution.candidates.map(deserializeMessage) }
      : undefined
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to resolve chat retraction target:', error)
    }
    return null
  }
}

async function chatFindRetractionTargets(conversationId: string, targetId: string, scopeJid?: string | null) {
  return await readChatRetractionTargets(conversationId, targetId, scopeJid) ?? undefined
}

/** A cached chat row, with the aliases and client ids it has absorbed. */
export interface ChatMessageCopy {
  cacheKey: string
  identityKeys: string[]
  ids: string[]
  message: Message
}

/** Find an already saved copy before adding a live row with different XMPP IDs. */
export async function hasRewrappedLegacyChatCopy(message: Message, scopeJid: string | null): Promise<boolean> {
  const key = message.securityContext?.legacyReplayKey
  if (!key) return false
  const db = await getDB(scopeJid)
  return hasStoredLegacyReplay(db.transaction(MESSAGES_STORE).store, message)
}

async function hasStoredLegacyReplay(store: ChatIdentityStore, message: Message): Promise<boolean> {
  const key = message.securityContext?.legacyReplayKey
  if (!key) return false
  const rows = await store.index('identityKeys').getAll(legacyChatReplayIndexKey(key))
  return rows.some(row => isRewrappedLegacyChatCopy(row, message))
}

/**
 * Every cached chat row sharing any identity tier with `message`, transitively.
 *
 * Unlike reference resolution, this probes the complete ladder because a resolved
 * target can bridge several archive copies through different aliases, and it
 * re-expands from each row it discovers.
 *
 * The absorbed `ids` and `identityKeys` come back with each row because the
 * SEARCH INDEX keys a chat document by the canonical key the row had when it was
 * indexed: once the cache merges two rows, a document written under the key that
 * lost is reachable only through these lists. Chat twin of
 * {@link roomFindMessageCopies}.
 */
async function chatFindMessageCopies(
  conversationId: string,
  message: Message,
  scopeJid: string | null = getStorageScopeJid()
): Promise<ChatMessageCopy[]> {
  try {
    const db = await getDB(scopeJid)
    const store = db.transaction(MESSAGES_STORE).store
    const found = new Map<string, StoredMessage>()
    const queue: ChatIdentityFields[] = [serializeMessage(message)]
    for (let index = 0; index < queue.length; index++) {
      const probed = queue[index]
      for (const probe of identityProbes<StoredMessage>(probed, 'archive-first')) {
        const matches = await findChatRowsForTier(
          store,
          conversationId,
          probe.tier,
          probe.reference
        )
        // See findChatRowsByIdentity: `ids` is not keyed by sender, and the rung
        // must not bridge two messages the archive separates.
        const candidates = matches.filter(row =>
          (probe.tier !== 'fallback' || row.from === probed.from) &&
          !chatArchiveConflict(row, probed) && !chatArchiveConflict(row, message))
        // Keyed by cacheKey, not id: a merged row carries several ids, and two
        // rows can legitimately share one.
        for (const row of candidates) {
          if (row.conversationId !== conversationId || found.has(row.cacheKey)) continue
          found.set(row.cacheKey, row)
          queue.push(row)
        }
      }
    }
    return [...found.values()].map((row) => ({
      cacheKey: row.cacheKey,
      identityKeys: row.identityKeys,
      ids: row.ids,
      message: deserializeMessage(row),
    }))
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to expand chat message copies:', error)
    }
    return []
  }
}

/**
 * Every cached room message a `<retract id="…">` reference could name, most
 * specific tier first.
 *
 * Room twin of {@link chatFindRetractionTargets}, resolved entirely through the
 * room-scoped `identityKeys` aliases plus the `ids` index. Every lookup is
 * confined to `roomJid`: stanza ids and origin ids are assigned per archive and
 * repeat across rooms, and client ids repeat everywhere.
 *
 * Resolution stops at the first tier with a match. MORE THAN ONE row can come
 * back from the `ids` tier alone — after a nick
 * reassignment an old archive copy and a recent message can share room, nick and
 * client id. The caller's XEP-0424 authorship gate (occupant-id first) decides
 * among rows within that tier, exactly as it does for a resident window.
 */
async function roomFindRetractionTargets(
  roomJid: string,
  targetId: string,
  scopeJid: string | null = getStorageScopeJid()
): Promise<RetractionTargetResolution<RoomMessage> | undefined> {
  try {
    const db = await getDB(scopeJid)
    const store = db.transaction(ROOM_MESSAGES_STORE).store
    const resolution = await findRoomRowsByReference(store, roomJid, targetId)
    return resolution
      ? { ...resolution, candidates: resolution.candidates.map(deserializeRoomMessage) }
      : undefined
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to resolve room retraction target:', error)
    }
    return undefined
  }
}

export interface RoomMessageCopy {
  cacheKey: string
  identityKeys: string[]
  ids: string[]
  message: RoomMessage
}

async function roomFindMessageCopies(
  roomJid: string,
  message: RoomMessage,
  scopeJid: string | null = getStorageScopeJid()
): Promise<RoomMessageCopy[]> {
  try {
    const db = await getDB(scopeJid)
    const store = db.transaction(ROOM_MESSAGES_STORE).store
    const found = new Map<string, StoredRoomMessage>()
    const queue = [serializeRoomMessage(message)]
    for (let index = 0; index < queue.length; index++) {
      const matches = await findRoomRowsByIdentity(store.index('identityKeys'), queue[index])
      for (const row of matches) {
        if (row.roomJid !== roomJid || found.has(row.cacheKey)) continue
        found.set(row.cacheKey, row)
        queue.push(row)
      }
    }
    return [...found.values()].map((row) => ({
      cacheKey: row.cacheKey,
      identityKeys: row.identityKeys,
      ids: row.ids,
      message: deserializeRoomMessage(row),
    }))
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to expand room message copies:', error)
    }
    return []
  }
}

/**
 * Which of these messages the durable archive already holds as a tombstone,
 * positionally aligned with the input.
 *
 * The search index has no retraction state of its own and an incoming copy
 * carries none either: an archive re-delivery of a message retracted in an
 * EARLIER session arrives with its original body, and nothing but the cache row
 * remembers otherwise. One readonly transaction probes every identity tier the
 * incoming room copy carries; a merged row keeps every absorbed tier in
 * `identityKeys`.
 */
export async function areRetractedInCache(
  messages: readonly (Message | RoomMessage)[],
  scopeJid: string | null = getStorageScopeJid()
): Promise<boolean[]> {
  return (await readCachedRetractions(messages, scopeJid)).verdicts
}

/** A failed probe cannot establish that a recovered preview is safe to show. */
export async function readCachedRetractions(
  messages: readonly (Message | RoomMessage)[],
  scopeJid: string | null,
  confirmDelivery = false,
): Promise<{ verdicts: boolean[]; masksOnly: boolean[]; confirmedDeliveries: Array<Message | undefined>; complete: boolean }> {
  const verdicts = new Array<boolean>(messages.length).fill(false)
  const masksOnly = new Array<boolean>(messages.length).fill(false)
  const confirmedDeliveries: Array<Message | undefined> = new Array(messages.length)
  if (messages.length === 0) return { verdicts, masksOnly, confirmedDeliveries, complete: true }

  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction([MESSAGES_STORE, ROOM_MESSAGES_STORE], 'readonly')
    void tx.done.catch(() => {})
    const chatRows = tx.objectStore(MESSAGES_STORE)
    const roomRows = tx.objectStore(ROOM_MESSAGES_STORE).index('identityKeys')
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]
      if (message.type === 'groupchat') {
        const candidates = await findRoomIdentityComponent(
          roomRows,
          message.roomJid,
          identityKeys(roomScope(message.roomJid), message),
          message
        )
        verdicts[i] = candidates.some((row) => roomStanzaIdsMergeable(message, row) && row.isRetracted === true)
      } else {
        const rows = await findChatRowsByIdentity(chatRows, message)
        const qualified = (row: StoredMessage) => sharesChatRecoveryIdentity(message, row) &&
          chatMessageAuthor(row, { actorJid: message.from })
        const retracted = rows.filter(row => row.isRetracted === true && (!confirmDelivery || (!row.retractionMaskOnly && qualified(row))))
        verdicts[i] = retracted.length > 0
        masksOnly[i] = verdicts[i] && !retracted.some(row => !row.retractionMaskOnly &&
          chatMessageAuthor(message, { actorJid: row.from }) && coversChatRetractionProof(message, {
            originId: row.originId, ownArchive: chatArchivePair(row),
          }))
        const row = rows.length === 1 ? rows[0] : undefined
        if (confirmDelivery && message.isOutgoing && row?.isOutgoing && row.stanzaId && !row.retractionMaskOnly && qualified(row)) {
          confirmedDeliveries[i] = deserializeMessage(row)
        }
      }
    }
    await tx.done
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to read retraction state from cache:', error)
    }
    return { verdicts, masksOnly, confirmedDeliveries, complete: false }
  }
  return { verdicts, masksOnly, confirmedDeliveries, complete: true }
}

/**
 * Delete a conversation- and sender-scoped message by client ID. A `selected`
 * row (see {@link ChatRowSelector}) picks among archive-distinct rows.
 */
async function chatDeleteMessage(
  conversationId: string,
  id: string,
  from: string,
  scopeJid: string | null = getStorageScopeJid(),
  selected?: ChatRowSelector
): Promise<void> {
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction(MESSAGES_STORE, 'readwrite')
    const existing = await findChatRowById(tx.store, id, conversationId, from, selected)
    if (existing) await tx.store.delete(existing.cacheKey)
    await tx.done
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to delete message:', error)
    }
  }
}

/** Remove only the content revision a deferred decrypt actually recovered. */
export async function deleteMessageForRecovery(
  conversationId: string,
  message: Message,
  scopeJid: string | null,
): Promise<boolean> {
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction(MESSAGES_STORE, 'readwrite')
    const existing = await findChatRowById(tx.store, message.id, conversationId, message.from, message)
    if (existing && !resolveCorrectionUpdates(deserializeMessage(existing), {
      contentRecovery: captureContentSource(message, scopeJid),
    }, scopeJid)) {
      await tx.done
      return false
    }
    if (existing) await tx.store.delete(existing.cacheKey)
    await tx.done
    return true
  } catch (error) {
    if (isIndexedDBAvailable()) console.warn('Failed to delete recovered placeholder:', error)
    return false
  }
}

/**
 * Delete all messages for a conversation.
 */
async function chatDeleteConversationMessages(conversationId: string): Promise<void> {
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction([MESSAGES_STORE, ARCHIVE_SIGNALS_STORE], 'readwrite')
    const index = tx.objectStore(MESSAGES_STORE).index('conversationId')

    let cursor = await index.openCursor(conversationId)
    while (cursor) {
      await cursor.delete()
      cursor = await cursor.continue()
    }

    for (const key of await tx.objectStore(ARCHIVE_SIGNALS_STORE).index('conversationId').getAllKeys(conversationId)) {
      await tx.objectStore(ARCHIVE_SIGNALS_STORE).delete(key)
    }
    await tx.done
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to delete conversation messages:', error)
    }
  }
}

// =============================================================================
// Room Message Operations
// =============================================================================

const ROOM_WRITE_BATCH_SIZE = 50
let openRoomBatch: {
  scope: ReturnType<typeof captureStorageScope>
  messages: RoomMessage[]
  committed: Promise<boolean>
} | undefined

/**
 * Start persistence immediately, even for one message (a reload may follow).
 * Contiguous arrivals can join while the first save awaits its DB connection.
 * Bound the transaction size and never wait for a timer or a minimum fill.
 */
function roomSaveMessageWithResult(message: RoomMessage): Promise<boolean> {
  const batch = openRoomBatch
  if (batch && batch.scope.isCurrent() && batch.messages[0].roomJid === message.roomJid
    && batch.messages.length < ROOM_WRITE_BATCH_SIZE) {
    batch.messages.push(message)
    return batch.committed
  }

  const scope = captureStorageScope()
  const messages = [message]
  // Seal before roomSaveMessages resumes, even when getDB is already resolved.
  queueMicrotask(() => {
    if (openRoomBatch?.messages === messages) openRoomBatch = undefined
  })
  const committed = roomSaveMessages(messages)
  openRoomBatch = { scope, messages, committed }
  return committed
}

/**
 * A miss on every identity and primary key proves these inserts independent
 * only if the rows also have disjoint keys among themselves. Keep the probes
 * and puts in the same readwrite transaction so the proof stays valid.
 */
async function insertFreshRoomBatch(
  store: IDBPObjectStore<MessageCacheSchema, [typeof ROOM_MESSAGES_STORE], typeof ROOM_MESSAGES_STORE, 'readwrite'>,
  messages: RoomMessage[],
  scopeJid: string | null,
): Promise<boolean> {
  const rows = messages.map(serializeRoomMessage)
  const primary = new Set<string>()
  const identities = new Set<string>()
  for (const row of rows) {
    // Correction chains can contain an unbounded number of reference keys.
    if (row.correctionStanzaIds?.length || primary.has(row.cacheKey)) return false
    primary.add(row.cacheKey)
    for (const key of row.identityKeys) {
      if (identities.has(key)) return false
      identities.add(key)
    }
  }

  // Fetch keys only. A hit needs the full identity ladder and ordered merges.
  const index = store.index('identityKeys')
  const hits = await Promise.all([
    ...Array.from(identities, async key => index.getKey(key)),
    ...Array.from(primary, async key => store.getKey(key)),
  ])
  if (hits.some(key => key !== undefined)) return false

  // Capture synchronous put failures as rejections so Promise.all also
  // observes the aborts of requests already queued in this transaction.
  await Promise.all(rows.map(async row => {
    const written = enforceRetraction(row, roomScopeOf(row, scopeJid))
    return store.put(indexedRoomRow(written))
  }))
  return true
}

/**
 * Save multiple room messages to IndexedDB in a single transaction.
 *
 * Resolves `true` iff the transaction committed — errors are absorbed (warn)
 * and reported as `false`. Callers advancing durable cursors (gap/coverage
 * transitions) must gate on the result: a cursor persisted past a page whose
 * write silently failed would skip that page forever.
 */
async function roomSaveMessages(messages: RoomMessage[]): Promise<boolean> {
  if (messages.length === 0) return true

  const scopeJid = getStorageScopeJid()
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readwrite')
    const store = tx.objectStore(ROOM_MESSAGES_STORE)

    try {
      const inserted = messages.length > 1 && messages.length <= ROOM_WRITE_BATCH_SIZE &&
        await insertFreshRoomBatch(store, messages, scopeJid)
      if (!inserted) {
        // A reflection must observe an earlier optimistic write in this batch.
        for (const msg of messages) await upsertRoomRowByIdentity(store as never, msg, scopeJid)
      }
    } catch (error) {
      // A synchronous serialization/put error does not automatically roll back
      // earlier writes. All callers share the same commit result.
      try { tx.abort() } catch { /* A failed request may already have aborted it. */ }
      await tx.done.catch(() => {})
      throw error
    }
    await tx.done
    return true
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to save room messages:', error)
    }
    return false
  }
}

/**
 * Get a room message by its client-generated ID, scoped to a room.
 *
 * Client ids repeat across rooms (and, per XEP-0359, are unique only per sender), so
 * the store-wide `ids` index is filtered to `roomJid` — pass `from` to also pin the
 * sender. A MERGED row carries every absorbed client id in `ids[]`, so it stays
 * findable by ANY of them. See {@link findRoomRowById}.
 */
async function roomGetMessage(
  roomJid: string,
  id: string,
  from?: string,
  occupantId?: string
): Promise<RoomMessage | null> {
  try {
    const db = await getDB(getStorageScopeJid())
    const stored = await findRoomRowById(
      db.transaction(ROOM_MESSAGES_STORE).store.index('ids'),
      roomJid,
      id,
      from,
      occupantId
    )
    return stored ? deserializeRoomMessage(stored) : null
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get room message:', error)
    }
    return null
  }
}

async function roomGetMessageByReference(
  roomJid: string,
  reference: string,
  from?: string,
  localMessages: readonly RoomMessage[] = [],
): Promise<RoomMessage | null> {
  const scope = captureStorageScope()
  const db = await getDB(scope.jid)
  const cached = await findRoomRowsByReference(db.transaction(ROOM_MESSAGES_STORE).store, roomJid, reference)
  scope.assertCurrent()
  const local = resolveMessageReference(localMessages.filter(message => message.roomJid === roomJid), reference, 'archive-first')
  const winning = referenceProbes<RoomMessage>(reference, 'archive-first')
    .find(probe => probe.tier === cached?.tier || probe.tier === local?.tier)
  if (!winning) return null
  const messages = [
    ...(local?.tier === winning.tier ? local.candidates.map(candidate => candidate.message) : []),
    ...(cached?.tier === winning.tier ? cached.candidates.map(deserializeRoomMessage) : []),
  ]
  return selectRoomReference({ ...winning, candidates: messages.map((message, index) => ({ message, index })) }, from, true) ?? null
}

/**
 * Get a room message by its stanzaId, scoped to a room.
 *
 * stanzaIds are assigned per-archive and repeat across rooms, so the global
 * `stanzaId` index could return a different room's message. Resolving through the
 * room-scoped `identityKeys` alias ({@link tierKey}) confines the lookup to
 * this room, and also finds a MERGED row (which carries the stanza tier in its
 * `identityKeys[]` even when the survivor's own `stanzaId` scalar came from a
 * different copy).
 */
async function roomGetMessageByStanzaId(
  roomJid: string,
  stanzaId: string
): Promise<RoomMessage | null> {
  try {
    const db = await getDB(getStorageScopeJid())
    const candidates = await db.getAllFromIndex(ROOM_MESSAGES_STORE, 'identityKeys', tierKey(roomScope(roomJid), 'stanzaId', stanzaId))
    if (!canMergeOccupantSet(candidates)) return null
    const stored = candidates.find(row => getRoomModerationId(row) === stanzaId) ?? candidates[0]
    return stored ? deserializeRoomMessage(stored) : null
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get room message by stanzaId:', error)
    }
    return null
  }
}

/**
 * Get messages for a room with optional pagination, oldest first, reporting an
 * unreadable cache instead of an empty result (the public `getMessages` maps
 * that to `[]`).
 */
async function roomReadMessages(
  roomJid: string,
  options: GetMessagesOptions = {}
): Promise<CacheRead<RoomMessage[]>> {
  try {
    const db = await getDB(getStorageScopeJid())
    const { limit, before, after, latest } = options

    const range = entityTimestampRange(roomJid, before, after)
    if (isLatestPage(options)) {
      const page = await readLatestRoomPage(db, roomJid, range)
      if (page) return { status: 'ok', value: page }
    }

    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readonly')
    const index = tx.store.index('room_timestamp')
    const results: RoomMessage[] = []

    // Determine cursor direction (same logic as chatGetMessages)
    const goBackwards = before || (latest && !after)
    let cursor = await index.openCursor(range, goBackwards ? 'prev' : 'next')

    while (cursor && (!limit || results.length < limit)) {
      // The index breaks ties by primary key. Order the entire millisecond
      // like the resident timeline before applying a page limit.
      const timestamp = cursor.value.timestamp
      let tied: RoomMessage[] = []
      do {
        const stored = cursor.value
        if (stored.roomJid === roomJid) {
          const message = deserializeRoomMessage(stored)
          if (isRenderableStoredMessage(message)) tied.push(message)
        }
        cursor = await cursor.continue()
      } while (cursor?.value.timestamp === timestamp)

      if (tied.length > 1) {
        tied = sortMessagesByTimestamp(tied, 'room')
        if (goBackwards) tied.reverse()
      }
      for (const message of tied) {
        if (limit && results.length >= limit) break
        results.push(message)
      }
    }

    if (goBackwards) {
      results.reverse()
    }

    return { status: 'ok', value: results }
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get room messages:', error)
    }
    return CACHE_UNAVAILABLE
  }
}

/** Local candidates for an opaque client ID: [] proves no cached matches; null means unavailable/failed. */
export async function getRoomMessageCandidates(roomJid: string, id: string): Promise<RoomMessage[] | null> {
  if (!isIndexedDBAvailable()) return null
  const storageScope = captureStorageScope()
  try {
    const db = await getDB(storageScope.jid)
    const rows = await db.getAllFromIndex(ROOM_MESSAGES_STORE, 'ids', id)
    storageScope.assertCurrent()
    return rows.filter(row => row.roomJid === roomJid).map(deserializeRoomMessage)
  } catch {
    return null
  }
}

/** Saved rows holding `id` as an origin id or a client id, read at both tiers whatever archive id a row has. */
export async function getRoomMessagesBySenderId(roomJid: string, id: string): Promise<RoomMessage[] | null> {
  if (!isIndexedDBAvailable()) return null
  const storageScope = captureStorageScope()
  try {
    const db = await getDB(storageScope.jid)
    const rows = [
      ...await db.getAllFromIndex(ROOM_MESSAGES_STORE, 'identityKeys', tierKey(roomScope(roomJid), 'originId', id)),
      ...await db.getAllFromIndex(ROOM_MESSAGES_STORE, 'ids', id),
    ]
    storageScope.assertCurrent()
    return rows.filter(row => row.roomJid === roomJid).map(deserializeRoomMessage)
  } catch {
    return null
  }
}

/**
 * Every saved row of a room a reference could land on, with each identity tier its indexes matched
 * it at (client ID, archive ID, origin ID, a correction's archive ID), aliases included. Empty without
 * a cache; null when the read failed, so a caller cannot take a failed read for an empty one.
 */
export async function getRoomReferenceCandidates(
  roomJid: string, reference: string, scopeJid?: string | null,
): Promise<SavedRoomReference[] | null> {
  if (!isIndexedDBAvailable()) return []
  const storageScope = captureStorageScope()
  try {
    const db = await getDB(scopeJid === undefined ? storageScope.jid : scopeJid)
    const store = db.transaction(ROOM_MESSAGES_STORE, 'readonly').store
    const tiers = ['stanzaId', 'correctionStanzaId', 'originId', 'fallback'] as const
    const reads = await Promise.all(tiers.map(tier => readRoomReferenceTier(store, roomJid, tier, reference)))
    if (scopeJid === undefined) storageScope.assertCurrent()
    const rows = new Map<string, { row: StoredRoomMessage; tiers: SavedRoomReference['tiers'] }>()
    reads.forEach((matches, index) => {
      for (const row of matches) {
        const entry = rows.get(row.cacheKey) ?? { row, tiers: [] }
        entry.tiers.push(tiers[index])
        rows.set(row.cacheKey, entry)
      }
    })
    return Array.from(rows.values(), ({ row, tiers }) => ({ row: deserializeRoomMessage(row), tiers }))
  } catch {
    return null
  }
}

/** The one saved row a selected room message is; null when there is none, several, or the read failed. */
export async function getSelectedRoomRow(roomJid: string, selection: Exclude<RoomMessageTarget, string>): Promise<RoomMessage | null> {
  if (!isIndexedDBAvailable()) return null
  const storageScope = captureStorageScope()
  try {
    const db = await getDB(storageScope.jid)
    const row = await findSelectedRoomRow(db.transaction(ROOM_MESSAGES_STORE, 'readonly').store, roomJid, selection)
    storageScope.assertCurrent()
    return row ? deserializeRoomMessage(row) : null
  } catch {
    return null
  }
}

/** Resolve a complete local row ref, including confirmation and validated aliases; never decode handles here. */
export async function getRoomMessageByRowRef(
  roomJid: string,
  ref: MessageRowRef,
): Promise<RoomMessage | null> {
  if (!ref.stanzaId) return roomGetMessage(roomJid, ref.id, undefined, ref.occupantId)
  const candidates = await getRoomMessageCandidates(roomJid, ref.id)
  if (!candidates) return null
  const index = findMessageRowIndex(candidates, ref)
  return index < 0 ? null : candidates[index]
}

/**
 * Load cached neighbors around an exact room row, preserving tied-timestamp order.
 * See docs/MESSAGE_IDENTIFIERS.md, section 5, for window and legacy-anchor semantics.
 */
async function roomGetMessagesAround(
  roomJid: string,
  anchorRow: MessageRowRef,
  options: GetMessagesAroundOptions = {}
): Promise<RoomMessage[]> {
  const { before = AROUND_CONTEXT_BEFORE, after } = options
  const storageScope = captureStorageScope()
  let anchor = await getRoomMessageByRowRef(roomJid, anchorRow)
  storageScope.assertCurrent()
  if (!anchor && !anchorRow.stanzaId) anchor = await roomGetMessageByStanzaId(roomJid, anchorRow.id)
  storageScope.assertCurrent()
  if (!anchor) return []

  const db = await getDB(storageScope.jid)
  const index = db.transaction(ROOM_MESSAGES_STORE, 'readonly').store.index('room_timestamp')
  const t = anchor.timestamp.getTime()
  const compare = (a: RoomMessage, b: RoomMessage) => compareExact(exactPosition(a, 'room'), exactPosition(b, 'room'))
  const tied = (await index.getAll(IDBKeyRange.only([roomJid, t])))
    .map(deserializeRoomMessage).filter(isRenderableStoredMessage).sort(compare)
  const preceding = tied.filter(message => compare(message, anchor!) < 0).length
  const following = tied.filter(message => compare(message, anchor!) > 0).length
  async function neighbors(direction: 'prev' | 'next', count: number | undefined): Promise<RoomMessage[]> {
    if (count === 0) return []
    const range = direction === 'prev'
      ? IDBKeyRange.bound([roomJid], [roomJid, t], false, true)
      : IDBKeyRange.bound([roomJid, t], [roomJid, Infinity], true, false)
    const rows: RoomMessage[] = []
    let timestamp: number | undefined
    let cursor = await index.openCursor(range, direction)
    while (cursor) {
      if (count !== undefined && rows.length >= count && cursor.value.timestamp !== timestamp) break
      timestamp = cursor.value.timestamp
      const message = deserializeRoomMessage(cursor.value)
      if (isRenderableStoredMessage(message)) rows.push(message)
      cursor = await cursor.continue()
    }
    return rows
  }
  const older = await neighbors('prev', Math.max(0, before - preceding))
  const newer = await neighbors('next', after === undefined ? undefined : Math.max(0, after - following))
  storageScope.assertCurrent()

  const merged: RoomMessage[] = []
  const scope = roomScope(roomJid)
  const byIdentity = new Map<string, RoomMessage[]>()
  for (const m of [anchor, ...older, ...tied, ...newer]) {
    const keys = identityKeys(scope, m)
    const candidates = new Set<RoomMessage>()
    for (const key of keys) {
      for (const resident of byIdentity.get(key) ?? []) candidates.add(resident)
    }
    // Shared keys select candidates; occupant evidence still decides which copies can merge.
    const matches = mergeableOccupantCandidates(m, [...candidates])
    if (matches.some((resident) => roomStanzaIdsMergeable(resident, m) && sameLogicalMessage(scope, resident, m))) continue
    merged.push(m)
    // Only retained rows contribute aliases: a discarded copy must not bridge identities.
    for (const key of keys) {
      const bucket = byIdentity.get(key)
      if (bucket) bucket.push(m)
      else byIdentity.set(key, [m])
    }
  }
  merged.sort(compare)
  const anchorIndex = findMessageRowIndex(merged, messageRowRef(anchor))
  return merged.slice(Math.max(0, anchorIndex - before), after === undefined ? undefined : anchorIndex + after + 1)
}

/**
 * Get the count of messages for a room.
 */
async function roomGetMessageCount(roomJid: string): Promise<number> {
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readonly')
    const index = tx.store.index('room_timestamp')
    const range = IDBKeyRange.bound([roomJid, 0], [roomJid, Number.MAX_SAFE_INTEGER])
    return await index.count(range)
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to count room messages:', error)
    }
    return 0
  }
}

/**
 * Count unread room messages in the durable archive, independent of what is
 * resident in memory. Room counterpart of {@link chatCountUnreadInArchive} — see it
 * for the general shape.
 * The optional `isVisible` predicate excludes hidden rows before applying the
 * unread cap; it does not change the read boundary.
 *
 * Cursors `room_ts_from_id` — `[roomJid, timestamp, from, id]` — forward from
 * `floor`. This is that index's first consumer. The upper bound is
 * `[roomJid, Infinity, '￿', '￿']`; every row in range is visited and
 * adjudicated independently by {@link isAfterBoundary}, so it is the `Infinity`
 * in the timestamp slot — not the `'￿'` string sentinels — that makes the
 * bound safe: any finite timestamp compares less than `Infinity`, so the
 * trailing `from`/`id` components are never actually reached. Swapping
 * `Infinity` for `Number.MAX_SAFE_INTEGER` (the convention used in the chat
 * range above) would make those sentinels suddenly load-bearing, and could
 * silently drop a row whose `from` sorts above `'￿'`. `unread` saturates at
 * `unreadCap`; once it reaches the cap there is nothing further this walk can
 * learn, so it ends there.
 *
 * This derives `unread` only, deliberately — an earlier revision of this
 * primitive also tallied mentions from the archive, but `isMention` is set
 * only on the live stanza path (`Chat.ts`'s `checkForMention`) and is never
 * recomputed for MAM rows (`MAM.ts`'s `RoomMessage` construction), so an
 * archive scan reports `0` for every mention that arrived while offline —
 * and a "complete scan may lower the count" rule would zero out a correctly
 * live-counted mention. Mentions stay on the existing live `+1` counter,
 * cleared by explicit read / mark-read or when the store proves the total
 * unread count, including transient messages, is zero.
 *
 * Returns `null` on any IndexedDB error, so callers can distinguish "zero
 * unread" from "could not determine."
 */
async function roomCountUnreadInArchive(
  roomJid: string, args: UnreadCountArgs,
  isVisible?: (message: RoomMessage) => boolean,
): Promise<ArchiveCount | null> {
  const { floor, pointer, unreadCap = DEFAULT_UNREAD_CAP } = args
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readonly')
    const index = tx.store.index('room_ts_from_id')
    const range = IDBKeyRange.bound([roomJid, floor.getTime(), '', ''], [roomJid, Infinity, '￿', '￿'])

    // IndexedDB may learn replay order before the saved pointer does. Only the
    // boundary's own row can supply that order.
    let pointerPosition = pointer
    if (pointer?.role === 'exact' && pointer.tiebreak.kind === 'room') {
      const { from, id } = pointer.tiebreak
      const rows = await index.getAll([roomJid, pointer.timestamp, from, id])
      pointerPosition = refreshedRoomReplayPosition(pointer, rows.map(row => exactPosition(deserializeRoomMessage(row), 'room'))) ?? pointer
    }
    let unread = 0

    let cursor = await index.openCursor(range, 'next')
    while (cursor) {
      const stored = cursor.value
      if (stored.roomJid === roomJid) {
        const message = deserializeRoomMessage(stored)
        if (!message.isOutgoing && isRenderableStoredMessage(message) && (!isVisible || isVisible(message))) {
          const position: ExactPosition = {
            role: 'exact',
            timestamp: stored.timestamp,
            tiebreak: makeCacheOrderKey(message, 'room'),
          }
          if (isStrictlyAfterPointer(position, pointerPosition)) {
            unread++
            if (unread >= unreadCap) break
          }
        }
      }
      cursor = await cursor.continue()
    }

    return { unread }
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to count room unread in archive:', error)
    }
    return null
  }
}

/**
 * Resolve a materialized archive id — including a {@link CoverageRecord}'s
 * `countBottomId` — to its position in archive order. In chats the MAM result's
 * account archive pair takes precedence over the generic stanza ID. The room
 * lookup confines stanza IDs to their own room archive.
 *
 * Returns `null` when the id is not cached (evicted, or the coverage record
 * is stale) — the caller (`resolveCoverageBottom`) turns that into
 * `'unresolvable'` rather than treating it as "nothing to resolve."
 */
export async function resolveArchivePosition(
  entityId: string,
  archiveId: string,
  isRoom: boolean
): Promise<ExactPosition | null> {
  const message = isRoom
    ? await roomGetMessageByStanzaId(entityId, archiveId)
    : await getChatMessageByArchiveId(entityId, archiveId)
  if (!message) return null
  return exactPosition(message, isRoom ? 'room' : 'chat')
}

/**
 * Update specific fields of a room message, resolving the row through the room-scoped
 * `ids` alias so a caller holding a pre-merge id still finds it. Client ids repeat
 * across rooms, so the lookup is confined to `roomJid` (and `from` when the caller
 * knows the sender) — otherwise the update could mutate another room's message.
 *
 * When an update carries an identity FIELD it splits two ways:
 *   - Expansion (a new stanzaId/originId, or a changed id) — the existing row's
 *     accumulated aliases are unioned into the updated row, then it is re-keyed
 *     and any OTHER row already at the new identity tier is merged in.
 *   - Revocation ({ stanzaId: undefined }, as clearMessageStanzaId sends) — the
 *     cleared tier's scoped alias is REMOVED from identityKeys, so a later message
 *     carrying that stanzaId no longer resolves to this row and is not wrongly
 *     merged in.
 */
async function roomUpdateMessage(...args: Parameters<typeof roomUpdateMessageWithResult>): Promise<void> {
  await roomUpdateMessageWithResult(...args)
}

async function roomUpdateMessageWithResult(
  roomJid: string,
  id: string,
  updates: Partial<RoomMessage> & MessageImplState,
  from?: string,
  scopeJid: string | null = getStorageScopeJid(),
  expectedOwner?: RoomMessage,
  expectedCacheKey?: string
): Promise<GuardedMessageUpdate> {
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readwrite')
    const store = tx.objectStore(ROOM_MESSAGES_STORE)
    const existing = expectedCacheKey
      ? await store.get(expectedCacheKey)
      : expectedOwner
        ? (await findRoomIdentityComponent(store.index('identityKeys'), roomJid,
            identityKeys(roomScope(roomJid), expectedOwner), expectedOwner))
          .find(row => from === undefined || row.from === from)
        : await findRoomRowById(store.index('ids'), roomJid, id, from, updates.occupantId)
    if (!existing) { await tx.done; return 'missing' }
    if (expectedOwner && !roomRowBelongsToMessage(existing, expectedOwner)) {
      await tx.done
      return 'declined'
    }
    const applicable = applicableCorrectionUpdates(existing, updates, scopeJid)
    if (!applicable) { await tx.done; return 'declined' }
    const updated = { ...deserializeRoomMessage(existing), ...applicable } as RoomMessage
    if (updated.joinHistoryOrder) {
      updated.joinHistoryOrder = mergeJoinHistoryOrder(updated.timestamp, updated, existing)
    }
    const serialized = serializeRoomMessage(updated)
    let written: StoredRoomMessage
    serialized.identityKeys = reconciledRoomIdentityKeys({ ...serialized, identityKeys: unionSorted(existing.identityKeys, serialized.identityKeys) })
    // The in-place path requires both unchanged identity fields and an unchanged
    // serialized key. Either kind of change needs the merge/re-key path below.
    if (identityFieldsEqual(updated, existing) && serialized.cacheKey === existing.cacheKey) {
      const row = serialized
      row.ids = existing.ids
      written = enforceRetraction(row, roomScopeOf(row, scopeJid))
      await store.put(indexedRoomRow(written))
    } else {
      // An identity field changed. Union the existing row's accumulated aliases in
      // (do NOT delete-then-upsert — a deleted row cannot be rediscovered, and
      // re-serialization resets ids/identityKeys). But a REVOCATION ({ stanzaId:
      // undefined }) must REMOVE the cleared scoped alias, not union it back:
      const revoked: string[] = []
      if ('stanzaId' in updates && updated.stanzaId == null && existing.stanzaId) revoked.push(tierKey(roomScope(existing.roomJid), 'stanzaId', existing.stanzaId))
      if ('originId' in updates && updated.originId == null && existing.originId) revoked.push(tierKey(roomScope(existing.roomJid), 'originId', existing.originId))

      const row = serialized // ids=[updated.id]; identityKeys reflect current fields (a revoked tier is already absent)
      row.ids = unionSorted(existing.ids, row.ids)
      row.identityKeys = row.identityKeys.filter((k) => !revoked.includes(k))
      // excludeKey = old cacheKey: overwrites when the canonical key is unchanged,
      // re-keys + deletes the stale row when it changed; either way the pre-update
      // copy is not merged back in. The finder uses row.identityKeys (revoked tier
      // absent), so a row legitimately still carrying that stanzaId is NOT pulled in.
      written = await upsertStoredRoomRow(store as never, row, existing.cacheKey, scopeJid)
    }
    await tx.done
    if (['body', 'references', 'encryptedPayload', 'securityContext', 'attachment', 'isRetracted'].some(field => field in applicable)) {
      emitMessageCacheUpdate({ kind: 'room', conversationId: roomJid, account: scopeJid, target: deserializeRoomMessage(written) })
    }
    return 'updated'
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to update room message:', error)
    }
    return 'failed'
  }
}

async function roomGetReactionTarget(roomJid: string, reference: string): Promise<RoomMessage | null> {
  if (!isIndexedDBAvailable()) return null
  const scope = captureStorageScope()
  const db = await getDB(scope.jid)
  const row = await findRoomReactionTarget(db.transaction(ROOM_MESSAGES_STORE).store, roomJid, reference)
  scope.assertCurrent()
  return row ? deserializeRoomMessage(row) : null
}

/**
 * Update reactions for a room message in IndexedDB.
 * Used as a fallback when the message is not currently loaded in memory.
 * Resolves the target strictly within `roomJid` — a reaction may reference either
 * a room-scoped stanza-id or a client id, and BOTH repeat across rooms. A selected
 * message updates only the one row it is ({@link selectedRoomRows}).
 *
 * @returns true if the message was found and updated, false otherwise.
 */
async function roomUpdateMessageReactions(
  roomJid: string,
  target: RoomMessageTarget,
  reactorNick: string,
  emojis: string[],
): Promise<boolean> {
  const scopeJid = getStorageScopeJid()
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readwrite')
    const store = tx.store

    // Both resolution paths must be confined to THIS room, or a collision in
    // another room wins. A MUC reaction references the server stanza-id, which
    // repeats across rooms (per-archive) — so we resolve it through the
    // room-scoped `identityKeys` alias (tierKey), a single indexed get.
    // The `ids` multiEntry index is store-wide and non-unique, and cacheKeys sort
    // by room JID, so getFromIndex('ids', …) could return a DIFFERENT room's
    // message when a client id collides; take every id match and keep the one in
    // this room. (Mirrors roomGetMessageByStanzaId's room-scoping.)
    const existing = typeof target === 'string'
      ? await findRoomReactionTarget(store, roomJid, target)
      : await findSelectedRoomRow(store, roomJid, target)
    if (!existing) {
      await tx.done
      return false
    }

    // Build new reactions map: remove reactor from all, then add to new emojis
    const newReactions: Record<string, string[]> = {}
    if (existing.reactions) {
      for (const [emoji, reactors] of Object.entries(existing.reactions)) {
        const filtered = (reactors as string[]).filter((nick: string) => nick !== reactorNick)
        if (filtered.length > 0) {
          newReactions[emoji] = filtered
        }
      }
    }
    for (const emoji of emojis) {
      if (!newReactions[emoji]) {
        newReactions[emoji] = []
      }
      newReactions[emoji].push(reactorNick)
    }

    // Authoritative: apply the change to the found row and put under its OWN
    // cacheKey — never route through roomMergeRows, whose reaction-union would
    // resurrect a reactor this call just removed.
    const updated = {
      ...existing,
      reactions: Object.keys(newReactions).length > 0 ? newReactions : undefined,
    }

    const written = enforceRetraction(withoutLegacyRoomAuthority(updated), roomScopeOf(updated, scopeJid))
    await store.put(indexedRoomRow(written))
    await tx.done
    return true
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to update room message reactions in cache:', error)
    }
    return false
  }
}

/**
 * Delete a room message by ID, scoped to a room.
 * Resolves the row through the room-scoped `ids` alias (so a pre-merge id still finds
 * a merged row, and a colliding id in another room is not deleted), then deletes by
 * its cacheKey (the primary key). Pass `from` to also pin the sender.
 */
async function roomDeleteMessage(
  roomJid: string,
  id: string,
  from?: string,
  occupantId?: string
): Promise<void> {
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readwrite')
    const existing = await findRoomRowById(tx.store.index('ids'), roomJid, id, from, occupantId)
    // Delete using the cacheKey (the actual primary key)
    if (existing) await tx.store.delete(existing.cacheKey)
    await tx.done
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to delete room message:', error)
    }
  }
}

/**
 * Delete all messages for a room.
 */
async function roomDeleteMessages(roomJid: string): Promise<void> {
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readwrite')
    const index = tx.store.index('roomJid')

    let cursor = await index.openCursor(roomJid)
    while (cursor) {
      await cursor.delete()
      cursor = await cursor.continue()
    }

    await tx.done
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to delete room messages:', error)
    }
  }
}

// =============================================================================
// Utility Functions
// =============================================================================

async function clearCacheRows(db: IDBPDatabase<MessageCacheSchema>, options?: IDBTransactionOptions): Promise<void> {
  const stores = [MESSAGES_STORE, ROOM_MESSAGES_STORE, ARCHIVE_SIGNALS_STORE] as const
  const tx = db.transaction(stores, 'readwrite', options)
  void tx.done.catch(() => {})
  try { await Promise.all([...stores.map(store => tx.objectStore(store).clear()), tx.done]) } catch (error) {
    try { tx.abort() } catch { /* The failed request may already have aborted. */ }
    await tx.done.catch(() => {})
    throw error
  }
}

/** Retire this page's cache connection and confirm the scoped wipe before logout can reload it. */
export async function prepareMessageCacheLogout(scope: string | null): Promise<() => void> {
  if (!isIndexedDBAvailable()) return () => {}
  const token = Symbol()
  retiredCacheScopes.set(scope, token)
  const release = () => { if (retiredCacheScopes.get(scope) === token) retiredCacheScopes.delete(scope) }
  const previous = dbNameForPromise === getScopedDbName(scope) ? dbPromise : null
  try {
    // Closing forbids new transactions through existing handles. Already
    // queued writes finish before the overlapping clear on the new connection.
    if (previous) {
      forgetConnection(previous)
      await previous.then(db => db.close(), () => {})
    }
    const db = await getDB(scope, true)
    try { await clearCacheRows(db, { durability: 'strict' }) } finally { db.close() }
    await clearRetractionLedger(scope)
    return release
  } catch (error) {
    release()
    throw error
  }
}

/** A new session can use the cache; a failed clean logout also releases its fence. */
export function resumeMessageCache(scope: string | null): void {
  retiredCacheScopes.delete(scope)
}

/** Clear all cached messages for the active account. */
export async function clearAllMessages(): Promise<void> {
  const scopeJid = getStorageScopeJid()
  if (retiredCacheScopes.has(scopeJid)) return
  try {
    await clearCacheRows(await getDB(scopeJid))
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to clear all messages:', error)
    }
  }
  // The account's retractions go with its rows: the ledger guards writes into a
  // cache that no longer exists.
  await clearRetractionLedger(scopeJid)
}

/**
 * Get the oldest message timestamp for a conversation (for determining if more history exists in IndexedDB).
 */
async function chatGetOldestMessageTimestamp(
  conversationId: string
): Promise<Date | null> {
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction(MESSAGES_STORE, 'readonly')
    const index = tx.store.index('conv_timestamp')
    const range = IDBKeyRange.bound(
      [conversationId, 0],
      [conversationId, Number.MAX_SAFE_INTEGER]
    )

    const cursor = await index.openCursor(range, 'next')
    if (cursor?.value.conversationId === conversationId) {
      return new Date(cursor.value.timestamp)
    }
    return null
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get oldest message timestamp:', error)
    }
    return null
  }
}

/**
 * Get the oldest room message timestamp (for determining if more history exists in IndexedDB).
 */
async function roomGetOldestMessageTimestamp(
  roomJid: string
): Promise<Date | null> {
  try {
    const db = await getDB(getStorageScopeJid())
    const tx = db.transaction(ROOM_MESSAGES_STORE, 'readonly')
    const index = tx.store.index('room_timestamp')
    const range = IDBKeyRange.bound([roomJid, 0], [roomJid, Number.MAX_SAFE_INTEGER])

    const cursor = await index.openCursor(range, 'next')
    if (cursor?.value.roomJid === roomJid) {
      return new Date(cursor.value.timestamp)
    }
    return null
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get oldest room message timestamp:', error)
    }
    return null
  }
}

/**
 * Read a store a page at a time, in primary-key order, each page in its own
 * short readonly transaction. A page is fully read before `onPage` runs, so the
 * callback may await writes to a different database (the search index) without
 * the cursor's transaction auto-committing under it (TransactionInactiveError),
 * and only one page of rows is held in memory instead of the whole store.
 * Rows written while paging are either seen or not; the callers (search
 * backfill, rebuild) tolerate that, since live ingestion indexes new rows itself.
 */
async function readInPages<Raw>(
  storeName: typeof MESSAGES_STORE | typeof ROOM_MESSAGES_STORE,
  pageSize: number,
  onPage: (rows: Raw[]) => Promise<void>,
): Promise<void> {
  const db = await getDB(getStorageScopeJid())
  let after: IDBValidKey | undefined
  for (;;) {
    const range = after === undefined ? undefined : IDBKeyRange.lowerBound(after, true)
    const tx = db.transaction(storeName, 'readonly')
    const rows = (await tx.store.getAll(range, pageSize)) as Raw[]
    await tx.done
    if (rows.length === 0) return
    await onPage(rows)
    if (rows.length < pageSize) return
    after = (rows[rows.length - 1] as { cacheKey: IDBValidKey }).cacheKey
  }
}

/**
 * Iterate all stored chat messages in batches.
 * Used for search index backfill. Reads one page of `batchSize` rows at a time
 * (see {@link readInPages}), so memory is bounded by the batch rather than the archive.
 *
 * @param batchSize - Number of messages per batch (default: 500)
 * @param onBatch - Callback invoked with each batch of deserialized messages
 */
async function chatIterateAllMessages(
  batchSize: number,
  onBatch: (messages: Message[]) => Promise<void>
): Promise<void> {
  await readInPages<Parameters<typeof deserializeMessage>[0]>(MESSAGES_STORE, batchSize,
    rows => onBatch(rows.map(deserializeMessage)))
}

/**
 * Iterate all stored room messages in batches.
 * Used for search index backfill. Same paged-read strategy as `chatIterateAllMessages`.
 *
 * @param batchSize - Number of messages per batch (default: 500)
 * @param onBatch - Callback invoked with each batch of deserialized messages
 */
async function roomIterateAllMessages(
  batchSize: number,
  onBatch: (messages: RoomMessage[]) => Promise<void>
): Promise<void> {
  await readInPages<Parameters<typeof deserializeRoomMessage>[0]>(ROOM_MESSAGES_STORE, batchSize,
    rows => onBatch(rows.map(deserializeRoomMessage)))
}

// =============================================================================
// Kind-keyed archive API
// =============================================================================

/**
 * Which archive an operation addresses: one-to-one `chat` rows (keyed by
 * conversation) or multi-user `room` rows (keyed by room JID). Every exported
 * archive operation takes the kind first and then the arguments of that kind's
 * implementation, so a caller never names a store by function name.
 */
export type ArchiveKind = 'chat' | 'room'

/**
 * The per-kind implementations. A function appears here only when the two kinds
 * genuinely differ (their stores, indexes and identity rules do); the rest are
 * written once below. Both members of each pair keep their own arguments, e.g. a
 * room row is pinned by `from`/`occupantId` where a chat row is pinned by a row selector.
 */
const archiveOps = {
  chat: {
    saveMessageWithResult: chatSaveMessageWithResult,
    saveMessages: chatSaveMessages,
    getMessage: chatGetMessage,
    getMessageByReference: chatGetMessageByReference,
    getReactionTarget: chatGetReactionTarget,
    getMessageByStanzaId: chatGetMessageByStanzaId,
    readMessages: chatReadMessages,
    getMessagesAround: chatGetMessagesAround,
    getMessageCount: chatGetMessageCount,
    countUnreadInArchive: chatCountUnreadInArchive,
    applyCorrection: chatApplyCorrection,
    findRetractionTargets: chatFindRetractionTargets,
    findMessageCopies: chatFindMessageCopies,
    updateMessage: chatUpdateMessage,
    updateMessageWithResult: chatUpdateMessageWithResult,
    updateMessageReactions: chatUpdateMessageReactions,
    deleteMessage: chatDeleteMessage,
    deleteConversationMessages: chatDeleteConversationMessages,
    getOldestMessageTimestamp: chatGetOldestMessageTimestamp,
    iterateAllMessages: chatIterateAllMessages,
    reconcileHistoryMessages: chatReconcileHistoryMessages,
    mergeRows: chatMergeRows,
  },
  room: {
    saveMessageWithResult: roomSaveMessageWithResult,
    saveMessages: roomSaveMessages,
    getMessage: roomGetMessage,
    getMessageByReference: roomGetMessageByReference,
    getReactionTarget: roomGetReactionTarget,
    getMessageByStanzaId: roomGetMessageByStanzaId,
    readMessages: roomReadMessages,
    getMessagesAround: roomGetMessagesAround,
    getMessageCount: roomGetMessageCount,
    countUnreadInArchive: roomCountUnreadInArchive,
    applyCorrection: roomApplyCorrection,
    findRetractionTargets: roomFindRetractionTargets,
    findMessageCopies: roomFindMessageCopies,
    updateMessage: roomUpdateMessage,
    updateMessageWithResult: roomUpdateMessageWithResult,
    updateMessageReactions: roomUpdateMessageReactions,
    deleteMessage: roomDeleteMessage,
    deleteConversationMessages: roomDeleteMessages,
    getOldestMessageTimestamp: roomGetOldestMessageTimestamp,
    iterateAllMessages: roomIterateAllMessages,
    reconcileHistoryMessages: roomReconcileHistoryMessages,
    mergeRows: roomMergeRows,
  },
} as const

type ArchiveOps = typeof archiveOps
type ArchiveOpName = keyof ArchiveOps['chat'] & keyof ArchiveOps['room']

function byKind<N extends ArchiveOpName>(name: N) {
  return <K extends ArchiveKind>(kind: K, ...args: Parameters<ArchiveOps[K][N]>): ReturnType<ArchiveOps[K][N]> =>
    (archiveOps[kind][name] as (...args: unknown[]) => ReturnType<ArchiveOps[K][N]>)(...args)
}

/** Save one message; `true` iff the write committed (errors are absorbed and warned). */
export const saveMessageWithResult = byKind('saveMessageWithResult')
/**
 * Save many messages in one transaction. Resolves `true` iff it committed: callers
 * advancing a durable cursor (gap or coverage transitions) must gate on it, since a
 * cursor persisted past a page whose write silently failed would skip that page forever.
 */
export const saveMessages = byKind('saveMessages')
/** Get a message by client id inside one entity; a merged row is found by any id it absorbed. */
export const getMessage = byKind('getMessage')
/** Resolve a reference (any identity tier) to one message inside one entity. */
export const getMessageByReference = byKind('getMessageByReference')
/** Resolve the cached row a reaction write would target without a resident selection. */
export const getReactionTarget = byKind('getReactionTarget')
/** Get a message by server stanza id inside one entity (stanza ids repeat across archives). */
export const getMessageByStanzaId = byKind('getMessageByStanzaId')
/** Messages of one entity in chronological order, telling an empty result from an unreadable cache. */
export const readMessages = byKind('readMessages')
/** A contiguous window of cached messages around an anchor row, in chronological order. */
export const getMessagesAround = byKind('getMessagesAround')
export const getMessageCount = byKind('getMessageCount')
/** Unread count in the durable archive; `null` when it cannot be determined. */
export const countUnreadInArchive = byKind('countUnreadInArchive')
export const applyCorrection = byKind('applyCorrection')
export const findRetractionTargets = byKind('findRetractionTargets')
export const findMessageCopies = byKind('findMessageCopies')
export const updateMessage = byKind('updateMessage')
export const updateMessageWithResult = byKind('updateMessageWithResult')
export const updateMessageReactions = byKind('updateMessageReactions')
export const deleteMessage = byKind('deleteMessage')
/** Delete every message of one conversation or room. */
export const deleteConversationMessages = byKind('deleteConversationMessages')
export const getOldestMessageTimestamp = byKind('getOldestMessageTimestamp')
/** Read the whole store a page at a time, in primary-key order; see {@link readInPages}. */
export const iterateAllMessages = byKind('iterateAllMessages')
export const reconcileHistoryMessages = byKind('reconcileHistoryMessages')
export const mergeRows = byKind('mergeRows')

/** Save one message, discarding the commit result. */
export async function saveMessage<K extends ArchiveKind>(
  kind: K,
  ...args: Parameters<ArchiveOps[K]['saveMessageWithResult']>
): Promise<void> {
  await (archiveOps[kind].saveMessageWithResult as (...args: unknown[]) => Promise<boolean>)(...args)
}

/**
 * Messages of one entity in chronological order (oldest first).
 * Returns `[]` when the cache cannot be read; see {@link readMessages}.
 */
export async function getMessages<K extends ArchiveKind>(
  kind: K,
  ...args: Parameters<ArchiveOps[K]['readMessages']>
): Promise<Array<K extends 'chat' ? Message : RoomMessage>> {
  const read = await (archiveOps[kind].readMessages as (...args: unknown[]) => Promise<CacheRead<never[]>>)(...args)
  return read.status === 'ok' ? read.value : []
}

export async function getCachedChatIds(scopeJid: string): Promise<string[]> {
  if (!isIndexedDBAvailable()) return []
  try {
    const db = await getDB(scopeJid)
    const tx = db.transaction(MESSAGES_STORE, 'readonly')
    const ids: string[] = []
    // Visit each conversation once without decoding its history.
    let cursor = await tx.store.index('conversationId').openKeyCursor(undefined, 'nextunique')
    while (cursor) {
      ids.push(cursor.key)
      cursor = await cursor.continue()
    }
    return ids
  } catch (error) {
    console.warn('Failed to read cached chat IDs:', error)
    return []
  }
}

/** Count every stored message of one kind, across all entities. */
export async function getTotalMessageCount(kind: ArchiveKind): Promise<number> {
  try {
    const db = await getDB(getStorageScopeJid())
    return await db.count(kind === 'chat' ? MESSAGES_STORE : ROOM_MESSAGES_STORE)
  } catch {
    return 0
  }
}

/**
 * Check if IndexedDB message cache is available.
 */
export function isMessageCacheAvailable(): boolean {
  return isIndexedDBAvailable()
}

// =============================================================================
// Testing utilities (not exported in production builds)
// =============================================================================

/**
 * Reset the database instance. For testing only.
 * @internal
 */
export function _resetDBForTesting(): void {
  retiredCacheScopes.clear()
  dbPromise = null
  dbNameForPromise = null
  resetCacheMigration()
  retractionLedgerStore._resetRetractionLedgerStoreForTesting()
}

/**
 * Expose {@link contentProjection} so tests can assert its contract directly
 * (which fields it omits/includes) rather than only exercising it indirectly
 * through {@link roomMergeRows}. For testing only.
 * @internal
 */
export function _contentProjectionForTesting(m: CanonicalRow): unknown {
  return contentProjection(m)
}

export { classifyCarriedRetractions as _classifyCarriedRetractionsForTesting }
