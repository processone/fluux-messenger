import { isRoomOmemo, roomOutgoing } from '../e2ee/roomOmemo'
import { PendingTexts } from './pendingTexts'
import { BurstReceipts } from './burstReceipts'
import { isUnconfirmedDelivery, UNCONFIRMED_DELIVERY_ERROR } from '../../utils/xmppError'
import { cursorLabel, type ChatOpenTrace } from '../../diagnostics/chatOpen'
import { badgeMessageKey } from '../../diagnostics/badgeIdentity'
import { isStandaloneRoomReadMarker } from './RoomReadMarkers'
/**
 * Message Archive Management (XEP-0313) module.
 *
 * Provides unified archive querying for both 1:1 conversations and MUC rooms.
 * Handles result collection, pagination, and applying modifications (retractions,
 * corrections, fastenings, reactions) to archived messages.
 *
 * ## Loading Strategy
 *
 * MAM queries follow a latest-first catch-up model, orchestrated per entity
 * (1:1 conversation or room) by {@link MAM.runCatchUpHistory} / the
 * `catchUpConversationHistory` / `catchUpRoomHistory` adapters:
 *
 * - **Phase A — align to live**: forward, id-exact from the held coverage
 *   edge (the newest downloaded message's archive id), capped at
 *   `MAM_CATCHUP_FORWARD_BAIL_PAGES`. The open entity probes one page; when
 *   that page is incomplete it sends the newest page once (coverage record
 *   kept) and resumes the same walk for the remaining pages. Its newest
 *   messages therefore show after two requests, where the walk alone needs
 *   three (about 250 missed) or four (500 or more); a gap the walk finishes
 *   in two requests takes one request more than before. The unchanged bail still follows a walk that stays
 *   incomplete, so a long gap can end with a recorded gap. A purged edge
 *   already fell back to the newest page and sends no second one; a background
 *   entity keeps the cap above and a manual room repair its own larger cap. An empty cache, or a gap beyond the cap,
 *   bails to a `before:''` fetch-latest for recent archived
 *   messages. Resident-window placement follows docs/MAM_CATCHUP.md under
 *   "Resident windows away from the live edge".
 * - **Phase B — find the read pointer** (background entities only, not
 *   the active one): while the XEP-0490 read pointer is unresolved, look for
 *   its message in the cache, then ask the archive for it by id. A message the
 *   archive returns is placed and the history down to it is fetched; one the
 *   archive lacks or confirms as a modification is discarded. Other
 *   undisplayable entries stay pending. When the archive cannot answer by id, fill the recorded gaps,
 *   then page backward below the held history until the message is found,
 *   the archive start is reached, or the shared page budget is spent.
 * - **Seams**: a gap between held history and the live edge is recorded with
 *   its coverage archive ids (`startId`/`endId`) and healed from both
 *   directions — forward catch-up resumes from the id-exact edge, backward
 *   pagination shrinks/clears it as pages reach into or across it (see
 *   `mamGap.ts`).
 *
 * Connect-time scheduling and foreground ownership are described in
 * docs/MAM_CATCHUP.md. `fetchOlderHistory()` handles explicit scroll-up
 * pagination with a `before` cursor, independent of the catch-up orchestrator.
 *
 * @module MAM
 * @category Modules
 */

import { parse as parseXml } from 'ltx'
import type { ChatReadContextControls, ChatReadContextResult } from '../sideEffectHost'
import { hasUnresolvedContent } from '../../utils/encryptedSource'
import { captureStorageScope } from '../../utils/storageScope'
import { getChatMessageByArchiveId, getArchivedAction } from '../../utils/messageCache'
import type { ArchiveAction, ArchiveSignal } from '../../utils/archiveSignal'
import { isOwnRoomMessage, roomSelf, type RoomSelf } from '../../utils/roomSelf'
import { parseModerationSignal, parseModerationTombstone } from '../moderation'
import type { ModerationMetadata } from '../../utils/moderation'
import { xml, Element } from '@xmpp/client'
import { BaseModule } from './BaseModule'
import { CorrectionReceipts } from './CorrectionReceipts'
import { getBareJid, getResource, getLocalPart } from '../jid'
import { generateUUID, generateStableMessageId } from '../../utils/uuid'
import { executeWithConcurrency } from '../../utils/concurrencyUtils'
import { parseRSMResponse } from '../../utils/rsm'
import {
  selectCatchUpQuery,
  isConnectionError,
  MAM_CATCHUP_FORWARD_MAX,
  MAM_CATCHUP_BACKWARD_MAX,
  MAM_BACKGROUND_CONCURRENCY,
  MAM_CACHE_LOAD_LIMIT,
  MAM_ROOM_FORWARD_MAX_PAGES,
  MAM_ROOM_FORWARD_MAX_PAGES_MANUAL,
  MAM_BACKWARD_SIGNAL_RETRY_PAGES,
  MAM_BACKWARD_SCROLL_UP_MAX_PAGES,
  MAM_CATCHUP_FORWARD_BAIL_PAGES,
  MAM_POINTER_STITCH_MAX_PAGES,
  MAM_POINTER_SEED_PROBE_LIMIT,
  oldestMessageWithStanzaId,
  walkExtentBottomId,
} from '../../utils/mamCatchUpUtils'
import { findNewestGap, findOpenGap, type GapList } from '../../stores/shared/mamGap'
import {
  NS_MAM,
  MAM_FULLTEXT_FIELD,
  NS_CHAT_MARKERS,
  NS_RSM,
  NS_DATA_FORMS,
  NS_FORWARD,
  NS_DELAY,
  NS_FASTEN,
  NS_OOB,
  NS_MUC_USER,
  NS_OCCUPANT_ID,
  NS_POLL,
} from '../namespaces'
import { parsePollElement, parsePollClosedElement } from '../poll'
import { buildPreferencesQuery, buildPreferencesUpdate, parsePreferences } from './mamPreferences'
import { isItemNotFoundError } from '../../hooks/shared/mamCursor'
import type {
  Message,
  RoomMessage,
  HistoryQueryOptions,
  HistoryResult,
  RoomHistoryQueryOptions,
  RoomHistoryResult,
  PageInfo,
  HistorySearchOptions,
  RoomHistorySearchOptions,
  HistoryPagingSearchOptions,
  ArchivingPreferences,
} from '../types'
import { parseMessageContent, parseForwardedCopy, parseOgpFastening, applyRetraction, applyCorrection, parseStanzaId, parseArchiveStanzaId, parseOriginId, hasRenderableContent, parseReactionsSignal, parseRetractionSignal, parseCorrectionSignal, isMessageSignal, readMessageSecurityContext } from './messagingUtils'
import { getDomain } from '../jid'
import { logInfo, logError as logErr } from '../logger'
import {
  decryptStanzaInPlace, deferRoomOmemo,
  dropUnauthenticatedLegacyExtensions,
  deriveConversationContext,
  isPresenceHiddenFrom,
  readStashedAuthoredAt,
  readStashedEncryptedPayload,
  readStashedContentAvailability,
  readStashedSecurityContext,
  readStashedUnsupportedEncryption,
  recordUnclaimedEME,
  restoreArchiveSignalContext,
  stanzaHasEMEHint,
  stanzaHasE2EEClaim,
} from '../e2ee/stanzaDecrypt'
import { reactionUpdate } from '../../utils/reactions'
import { isRenderableStoredMessage } from '../../utils/messageRenderability'
import { getCorrectionStanzaIds, correctionContent, resolveCorrectionUpdates, withCorrectionStanzaId, sameCorrection, withCorrectionPredecessor, type StoredMessage, type StoredRoomMessage, type CorrectionRevision } from '../types/message-internal'
import { parseSearchQuery, tokenize } from '../../utils/searchIndex'
import {
  chatMessageAuthor,
  sameChatMessage,
  chatArchiveConflict,
  CHAT_SCOPE,
  archiveReference,
  roomScope,
  sameLogicalMessage,
  messageReferences,
  correctionReferences,
  archiveIdentityConflict,
  chatArchivePair,
  occupantConflict,
  isRoomArchiveRung,
  type CorrectionReferences,
  resolveMessageReference,
  resolveRoomReference,
  roomReferenceCandidates,
  type RoomReferenceResolution,
  type RoomReferenceUse,
  roomMessageAuthor,
  type MessageActor,
  type ResolutionPolicy,
} from '../../utils/messageIdentity'
import { refusesUnauthenticatedPreview, refusesUnauthenticatedSignal, signalAuthentication } from '../../utils/signalAuthentication'


/** The `start` and `end` fields of a search that asks for a time span. */
function spanFields({ start, end }: { start?: string; end?: string }): Element[] {
  return [
    ...(start ? [xml('field', { var: 'start' }, xml('value', {}, start))] : []),
    ...(end ? [xml('field', { var: 'end' }, xml('value', {}, end))] : []),
  ]
}

/** XEP-0203: the date an archive or carbon envelope stamps on what it wraps. */
function delayStamp(delayEl?: Element): Date | undefined {
  const stamp = delayEl?.attrs.stamp
  return stamp ? new Date(stamp) : undefined
}

/**
 * Raw MAM result buffered by {@link MAM.createMessageCollector} and drained
 * after the enclosing IQ resolves. The two-phase shape exists so the drain
 * loop can `await` per-entry async work (E2EE decrypt) without blocking the
 * synchronous stanza listener.
 */
interface RawArchiveEntry {
  forwarded: Element
  messageEl: Element
  archiveId?: string
  roomPrivate: boolean
}

function accountArchiveChatPeer(message: Element, own: string): string | undefined {
  if (!own) return
  const account = own.toLowerCase()
  const from = getBareJid(message.attrs.from ?? '').toLowerCase()
  const to = getBareJid(message.attrs.to ?? '').toLowerCase()
  return from === account ? to : to === account ? from : undefined
}

/**
 * The archive's answer to "do you hold this archive id?" (see {@link MAM.lookUpArchivedMessage}).
 * `found` carries the parsed row unless it is an entry this client does not display.
 */
export type ArchivedMessageLookup<T> =
  | { kind: 'found'; timestamp: Date; row?: T; action?: ArchiveAction; positionOnly?: T }
  | { kind: 'absent' }
  | { kind: 'unknown' }

type ChatReadAnchor =
  | { kind: 'found'; row: Message; positionOnly?: true }
  | { kind: 'absent' }
  | { kind: 'wrong-chat' }
  | { kind: ArchiveAction }
  | { kind: 'unavailable' }

// Only positively identified modifications are terminal. Unknown entries
// (including content awaiting decryption) must remain retryable.
function archiveAction(message: Element): ArchiveAction | undefined {
  if (hasUnresolvedContent({
    encryptedPayload: readStashedEncryptedPayload(message),
    unsupportedEncryption: readStashedUnsupportedEncryption(message),
    contentAvailability: readStashedContentAvailability(message),
  })) return
  if (parseReactionsSignal(message)?.targetId) return 'reaction'
  if (parseCorrectionSignal(message)?.targetId) return 'correction'
  if (parseRetractionSignal(message)?.targetId) return 'retraction'
  const fastening = message.getChild('apply-to', NS_FASTEN)
  if (fastening?.attrs.id && parseOgpFastening(fastening)) return 'link-preview'
}

const CHAT_READ_ANCHOR_LIMIT = 128
const CHAT_READ_ANCHOR_RETRY_MS = 5_000

/**
 * Internal type for collected modifications during MAM query
 */
/**
 * What one forward walk has established, handed from its probe query to the query that resumes it so
 * the pair behaves as the single walk main runs: the cursor the walk started from (the coverage
 * bootstrap anchor), the oldest persistable id of the whole walk, and whether any page carried
 * modifications. A 1:1 probe also hands over its unmerged rows and raw modifications.
 */
interface CatchUpEvidence {
  initialAfter?: string
  oldestId?: string
  modified: boolean
  rows?: Message[]
  modifications?: MAMModifications
  signal?: boolean
  /** 1:1 probe: archived replays held back from the view, which can still settle a pending read marker. */
  replayPositions?: Map<string, Message>
  /** Room probe: the edit order seen so far, so two edits at one archive timestamp keep their order across the split. */
  correctionOrder?: Map<string, Set<CorrectionOrderGroup>>
}

/**
 * Catch-up's private switches for a query, kept beside the public options so callers never see them.
 * Keyed by the options object the query receives.
 */
interface CatchUpWalk {
  /** A newest page that records gaps but leaves the coverage record as it was. */
  keepCoverage?: { seamFloorTs: number; seamFloorId?: string }
  /** An earlier write of the rows this page repeats failed: store them again. */
  resaveFetched?: boolean
  /** 1:1 probe: when the walk ends incomplete, merge nothing and hand the rows over in `held`. */
  hold?: boolean
  held?: CatchUpEvidence
  /** Room probe: its evidence once a page merged. */
  out?: CatchUpEvidence
  /** The probe's evidence, for the query that resumes its walk. */
  carry?: CatchUpEvidence
}

interface MAMModifications {
  retractions: { targetId: string; from: string; unauthenticated?: true; occupantId?: string; moderation?: ModerationMetadata; retractedAt?: Date }[]
  corrections: { targetId: string; from: string; occupantId?: string; body: string; messageEl: Element; correctionStanzaId?: string; revisionStanzaId?: string; delayEl?: Element; authoredAt?: Date; archivePredecessor?: CorrectionRevision }[]
  fastenings: { targetId: string; applyToEl: Element; unauthenticated?: true }[]
  reactions: { targetId: string; from: string; unauthenticated?: true; emojis: string[]; timestamp?: Date; conversationId?: string; target?: Message }[]
}

/**
 * Modifications requiring store/cache events. Corrections and accepted retractions
 * remain here even after updating an in-page row, because deduplication may retain
 * a resident or cached copy instead.
 */
interface UnresolvedModifications {
  retractions: { targetId: string; from: string; unauthenticated?: true; occupantId?: string; moderation?: ModerationMetadata; retractedAt?: Date; roomTarget?: RoomMessage }[]
  corrections: { targetId: string; from: string; occupantId?: string; body: string; messageEl: Element; correctionStanzaId?: string; revisionStanzaId?: string; delayEl?: Element; authoredAt?: Date; archivePredecessor?: CorrectionRevision }[]
  fastenings: { targetId: string; applyToEl: Element; unauthenticated?: true }[]
  reactions: { targetId: string; from: string; unauthenticated?: true; emojis: string[]; timestamp?: Date; conversationId?: string; target?: Message; roomTarget?: RoomMessage }[]
}


interface CorrectionReconciliationTarget {
  message: StoredMessage | StoredRoomMessage
  isCurrent: () => boolean
  generation: number
  refresh?: boolean
  traversal?: {
    end: string
    after?: string
    cursors: Set<string>
    archiveOrder: Map<string, Set<CorrectionOrderGroup>>
  }
}

interface CorrectionReconciliation {
  isCurrent: () => boolean
  pending: Map<string, CorrectionReconciliationTarget>
  observed: Map<string, { revisions: CorrectionRevision[]; isCurrent: () => boolean }>
  generation: number
  running: boolean
}

interface CorrectionOrderGroup {
  revision: CorrectionRevision
  identity?: CorrectionReferences['identity']
}

/** Archive pages (up to 100 entries each; servers may cap lower) one linked-quote walk may read before giving up. */
const PREVIEW_WALK_MAX_PAGES = 10
/** Entries per linked-quote walk page. */
const PREVIEW_WALK_PAGE_SIZE = 100
/** Linked-quote archive walks allowed in flight at once. */
const PREVIEW_WALK_MAX_CONCURRENT = 2

/**
 * Message Archive Management (XEP-0313) module.
 *
 * Retrieves archived messages from the server's message archive for both
 * 1:1 conversations and MUC rooms. Supports pagination for incremental loading.
 *
 * @remarks
 * Consumers use the history and search operations on `client.messages`.
 *
 * @example Fetch recent 1:1 messages
 * ```typescript
 * const result = await client.messages.queryMAM({
 *   with: 'user@example.com',
 *   max: 50
 * })
 * console.log(`Fetched ${result.messages.length} messages, complete: ${result.complete}`)
 * ```
 *
 * @example Fetch room messages with pagination
 * ```typescript
 * // Initial fetch
 * const initial = await client.messages.queryRoomMAM({
 *   roomJid: 'room@conference.example.com',
 *   max: 50
 * })
 *
 * // Load older messages
 * if (!initial.complete && initial.page?.first) {
 *   const older = await client.messages.queryRoomMAM({
 *     roomJid: 'room@conference.example.com',
 *     before: initial.page.first
 *   })
 * }
 * ```
 *
 * @category Core
 */
export class MAM extends BaseModule {
  captureRoomReplay() {
    return this.deps.getRoomReadMarkers?.().captureReplayBoundary?.() ?? (() => false)
  }

  private readonly roomReplayOrigins = new WeakMap<RoomHistoryQueryOptions, () => boolean>()
  private readonly catchUpWalks = new WeakMap<object, CatchUpWalk>()

  // Keep the origin across async wrappers without changing public query options.
  private async queryRoomArchiveWithReplay(options: RoomHistoryQueryOptions, replayCurrent: () => boolean) {
    this.roomReplayOrigins.set(options, replayCurrent)
    try { return await this.queryRoomArchive(options) }
    finally { this.roomReplayOrigins.delete(options) }
  }

  readonly pendingTexts = new PendingTexts(this.deps)
  readonly burstReceipts = new BurstReceipts(() => this.deps.getBurstStorage?.())
  readonly correctionReceipts = new CorrectionReceipts(this.deps)
  private correctionQueries = new Map<string, CorrectionReconciliation>()
  private observedArchives = new Map<string, () => boolean>()
  // The IQ collector belongs to one transport even if XEP-0198 resumes
  // its stream. Keep only the recorded lower cursor, never a partial page.
  private encryptedWalks = new Map<string, {
    start: number
    startId: string
    isConnectionCurrent: () => boolean
    isAccountCurrent: () => boolean
  }>()
  private enqueueChatReadContext?: (id: string) => void
  private chatReadAnchors = new Map<string, { anchor: ChatReadAnchor; sessionCurrent: () => boolean; retryAt?: number }>()
  private peerMarkerReplays = new Map<string, { isCurrent: () => boolean; task: Promise<void> }>()
  private activePeerMarkerReplays = 0
  private peerMarkerReplayWaiters: Array<() => void> = []

  /**
   * Record that an archive answered in the current session. Entries from an
   * ended session are dropped here: each holds that session's `isCurrent`
   * closure, which keeps its transport and E2EE manager reachable.
   */
  private observeArchive(key: string, isCurrent: () => boolean): void {
    for (const [archive, current] of this.observedArchives) {
      if (!current()) this.observedArchives.delete(archive)
    }
    this.observedArchives.set(key, isCurrent)
  }

  correctionCompletion(conversationId: string, room: boolean, revision?: CorrectionRevision) {
    const session = this.captureQuery()
    return (message: StoredMessage | StoredRoomMessage, isStoreCurrent: () => boolean) => {
      const isCurrent = () => session.isCurrent() && isStoreCurrent()
      if (!isCurrent()) return
      this.deps.recoverCorrection?.(message, isCurrent, updates => {
        if (!isCurrent()) return
        const correctionActor = { actorJid: message.from, actorOccupantId: 'occupantId' in message ? message.occupantId : undefined }
        if (room) this.deps.emitSDK('room:message-updated', { roomJid: conversationId, messageId: message.stanzaId ?? message.id, updates, correctionActor })
        else this.deps.emitSDK('chat:message-updated', { conversationId, messageId: message.stanzaId ?? message.id, updates, correctionActor })
      })
      if (revision && !message.isRetracted && message.correctionAlternatives?.length) {
        void this.reconcileCorrections(conversationId, room, message, isStoreCurrent, revision)
      }
    }
  }

  private async reconcileCorrections(conversationId: string, room: boolean, message: StoredMessage | StoredRoomMessage,
    isStoreCurrent: () => boolean, revision: CorrectionRevision): Promise<void> {
    const key = JSON.stringify([room, conversationId])
    const supported = room ? this.deps.stores?.room.getRoom(conversationId)?.supportsMAM
      : this.deps.stores?.connection.getServerInfo?.()?.features?.includes(NS_MAM)
    if (!supported && !this.observedArchives.get(key)?.()) return
    const session = this.captureQuery()
    for (const [scope, request] of this.correctionQueries) {
      if (!request.isCurrent()) this.correctionQueries.delete(scope)
    }
    let request = this.correctionQueries.get(key)
    if (!request) {
      request = { isCurrent: session.isCurrent, pending: new Map(), observed: new Map(), generation: 0, running: false }
      this.correctionQueries.set(key, request)
    }
    const targetKey = JSON.stringify([message.stanzaId ?? message.id, message.from, 'occupantId' in message ? message.occupantId : undefined])
    const previous = request.observed.get(targetKey)
    const revisions = previous?.isCurrent() ? previous.revisions : []
    const observed = revisions.find(held => sameCorrection({ correctionRevision: held }, { correctionRevision: revision }))
    if (observed) {
      observed.ids = [...new Set([...observed.ids, ...revision.ids])]
      return
    }
    revisions.push({ ids: [...revision.ids], supersedes: [] })
    request.observed.set(targetKey, { revisions, isCurrent: isStoreCurrent })
    request.pending.set(targetKey, {
      message, isCurrent: isStoreCurrent, generation: ++request.generation, refresh: true,
      traversal: request.pending.get(targetKey)?.traversal,
    })
    if (request.running) return
    request.running = true
    try {
      await Promise.resolve()
      while (session.isCurrent() && request.pending.size) {
        const batch = [...request.pending.entries()].slice(0, 4)
        const targets = batch.map(([, target]) => ({ ...target, message: { ...target.message } }))
          .filter(target => target.isCurrent())
        let completed = false
        try {
          if (targets.length) await this.reconcileCorrectionBatch(conversationId, room, targets)
          completed = true
        } catch (error) {
          if (session.isCurrent()) logInfo(`Correction archive reconciliation failed: ${String(error)}`)
        } finally {
          for (const [id, target] of batch) {
            const queued = request.pending.get(id)
            const processed = targets.find(next => next.generation === target.generation)
            if (queued?.generation !== target.generation) {
              if (queued && processed?.isCurrent() && queued.isCurrent() && session.isCurrent()) {
                queued.message = { ...queued.message, ...resolveCorrectionUpdates(queued.message, {
                  ...correctionContent(processed.message), correctionAlternatives: processed.message.correctionAlternatives,
                  isRetracted: processed.message.isRetracted,
                }) }
                queued.traversal ??= processed.traversal
              }
              continue
            }
            request.pending.delete(id)
            if (completed && processed?.traversal && processed.isCurrent()) request.pending.set(id, processed)
          }
        }
      }
    } finally {
      request.running = false
      request.pending.clear()
      if (!session.isCurrent() && this.correctionQueries.get(key) === request) this.correctionQueries.delete(key)
    }
  }

  private async reconcileCorrectionBatch(conversationId: string, room: boolean, targets: CorrectionReconciliationTarget[]): Promise<void> {
    const session = this.captureQuery()
    const isCurrent = () => session.isCurrent() && targets.some(target => target.isCurrent())
    const query = async (max: number, before?: string, after?: string, archiveOrder?: Map<string, Set<CorrectionOrderGroup>>, end?: string) => {
      session.assertCurrent()
      if (!isCurrent()) throw new DOMException('Correction target removed', 'AbortError')
      const queryId = generateUUID()
      const entries: RawArchiveEntry[] = []
      const fields = [xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_MAM))]
      if (!room) fields.push(xml('field', { var: 'with' }, xml('value', {}, conversationId)))
      const collector = this.createMessageCollector(queryId, room ? conversationId : undefined, entry => entries.push(entry))
      const xmpp = this.deps.getXmpp()
      const unregister = this.deps.registerMAMCollector?.(queryId, collector) ?? (() => {
        xmpp?.on('stanza', collector)
        return () => xmpp?.removeListener('stanza', collector)
      })()
      try {
        const response = await this.deps.sendIQ(this.buildMAMQuery(queryId, fields, max, before, room ? conversationId : undefined, after))
        session.assertCurrent()
        if (!response.getChild('fin', NS_MAM)) throw new Error('Missing MAM completion')
        const boundaryIndex = end ? entries.findIndex(entry => entry.archiveId === end) : -1
        const boundedEntries = boundaryIndex < 0 ? entries : entries.slice(0, boundaryIndex + 1)
        const modifications: MAMModifications = { retractions: [], corrections: [], fastenings: [], reactions: [] }
        for (const { forwarded, messageEl, archiveId, roomPrivate } of boundedEntries) {
          if (roomPrivate) continue
          if (!isCurrent()) throw new DOMException('Correction target removed', 'AbortError')
          const delay = forwarded.getChild('delay', NS_DELAY)
          const journaled = await this.decryptArchiveEntryIfNeeded(messageEl, conversationId, room ? 'room' : 'chat', delayStamp(delay), archiveId)
          session.assertCurrent()
          this.collectModification(messageEl, modifications, from => room ? from : getBareJid(from), delay,
            room ? conversationId : getBareJid(this.deps.getCurrentJid() ?? ''), archiveId, journaled)
        }
        const isAuthor = room ? roomMessageAuthor : chatMessageAuthor
        const currentMessages = () => targets.filter(target => target.isCurrent()).map(target => target.message)
        const indexedReferences = new Map<string, CorrectionReferences | null | undefined>()
        const lookup = async (id: string, actor: MessageActor) => {
          const key = JSON.stringify([id, actor.actorJid, actor.actorOccupantId])
          if (!indexedReferences.has(key)) {
            const references = room
              ? await this.deps.stores?.room.resolveCorrectionReferences?.(conversationId, id, actor)
              : await this.deps.stores?.chat.resolveCorrectionReferences?.(conversationId, id, actor)
            session.assertCurrent()
            indexedReferences.set(key, references)
          }
          const references = indexedReferences.get(key)
          return references && this.resolveCorrectionReferenceTarget(currentMessages(), references, actor, isAuthor) ? references : null
        }
        const unresolved = await this.applyModifications(currentMessages(),
          { ...modifications, fastenings: [], reactions: [] }, isAuthor, undefined, archiveOrder, lookup)
        session.assertCurrent()
        const authorized = (modification: { targetId: string; from: string; occupantId?: string; moderation?: ModerationMetadata }) => {
          if (modification.moderation) return room && modification.from === conversationId
          const actor = { actorJid: modification.from, actorOccupantId: modification.occupantId }
          const resolution = resolveMessageReference(currentMessages(), modification.targetId, 'archive-first')
          if (resolution?.candidates.some(({ message: target }) => isAuthor(target, actor))) return true
          if (resolution?.authoritative) return false
          const references = indexedReferences.get(JSON.stringify([modification.targetId, actor.actorJid, actor.actorOccupantId]))
          return !!references && !!this.resolveCorrectionReferenceTarget(currentMessages(), references, actor, isAuthor)
        }
        for (const modification of [...unresolved.corrections, ...unresolved.retractions]) {
          if (!authorized(modification)) await lookup(modification.targetId, { actorJid: modification.from, actorOccupantId: modification.occupantId })
        }
        session.assertCurrent()
        const corrections = unresolved.corrections.filter(authorized)
        const retractions = unresolved.retractions.filter(authorized)
        if (isCurrent()) {
          if (room) this.emitUnresolvedRoomModifications(conversationId, { ...unresolved, corrections, retractions })
          else this.emitUnresolvedChatModifications(conversationId, { ...unresolved, corrections, retractions })
        }
        const result = this.parseMAMResponse(response)
        return {
          ...result,
          end: result.page.last || entries.at(-1)?.archiveId,
          reachedEnd: boundaryIndex >= 0,
        }
      } finally { unregister() }
    }
    const latest = targets.some(target => target.refresh) ? await query(50, '') : undefined
    for (const target of targets) target.refresh = false
    for (const target of targets) {
      const unresolved = () => target.isCurrent() && !target.message.isRetracted && !!target.message.correctionAlternatives?.length
      if (!unresolved()) { target.traversal = undefined; continue }
      if (!target.traversal) {
        if (!latest?.end) continue
        const candidates = [target.message, ...target.message.correctionAlternatives ?? []]
        const missing = candidates.find(candidate => candidate.correctionRevision?.archiveTimestamp === undefined)
        const anchor = (missing ?? target.message).correctionRevision?.ids.find(id => id.startsWith('stanza:'))?.slice(7)
        let after = target.message.stanzaId
        if (anchor) {
          const previous = await query(1, anchor)
          if (!previous.page.last && !previous.complete) continue
          after = previous.page.last || undefined
        } else if (!after) continue
        if (after === latest.end) continue
        target.traversal = { after, end: latest.end, cursors: new Set(after ? [after] : []), archiveOrder: new Map() }
      }
      const traversal = target.traversal
      for (let page = 0; page < 2 && unresolved(); page++) {
        const result = await query(50, undefined, traversal.after, traversal.archiveOrder, traversal.end)
        const next = result.page.last
        if (result.reachedEnd || result.complete || !next || next === traversal.after || traversal.cursors.has(next)) {
          target.traversal = undefined
          break
        }
        traversal.cursors.add(next)
        traversal.after = next
      }
      if (!unresolved()) target.traversal = undefined
    }
  }

  /**
   * MAM module doesn't handle incoming stanzas directly.
   * Results are collected via temporary listeners during queries.
   */
  handle(_stanza: Element): boolean {
    return false
  }

  private preferencesWritePending = false

  /** Fetch the account's current XEP-0313 preferences, scoped to this session. */
  async getArchivingPreferences(): Promise<ArchivingPreferences> {
    const session = this.captureQuery()
    const result = await this.deps.sendIQ(buildPreferencesQuery(), 10_000)
    session.assertCurrent()
    const prefs = parsePreferences(result)
    if (!prefs) throw Object.assign(new Error('Invalid archiving preferences response'), { code: 'invalid' })
    return prefs
  }

  /**
   * Replace all XEP-0313 preferences, including both exception lists.
   * Returns only server-confirmed preferences. An empty success requires a GET;
   * malformed echoed preferences fail rather than being treated as an empty success.
   * XEP-0313 has no conditional write: callers must refresh lists before updating,
   * but another client's concurrent write can still win or be overwritten.
   */
  async setArchivingPreferences(prefs: ArchivingPreferences): Promise<ArchivingPreferences> {
    if (this.preferencesWritePending) throw new Error('Archiving preferences update already pending')
    this.preferencesWritePending = true
    const session = this.captureQuery()
    try {
      const result = await this.deps.sendIQ(buildPreferencesUpdate(prefs), 10_000)
      session.assertCurrent()
      if (!result.getChild('prefs', NS_MAM)) {
        const confirmed = await this.getArchivingPreferences()
        session.assertCurrent()
        return confirmed
      }
      const confirmed = parsePreferences(result)
      if (!confirmed) throw Object.assign(new Error('Invalid archiving preferences response'), { code: 'invalid' })
      return confirmed
    } finally {
      this.preferencesWritePending = false
    }
  }

  /**
   * Query message archive for a 1:1 conversation (XEP-0313).
   *
   * @param options - Query options
   * @param options.with - The JID to fetch history with (conversation partner)
   * @param options.max - Maximum number of messages to retrieve (default: 50)
   * @param options.before - RSM cursor for pagination (empty string for latest, or message ID for older)
   * @returns Query result with messages, completion status, and pagination info
   */
  async queryArchive(options: HistoryQueryOptions): Promise<HistoryResult> {
    return this.queryConversationArchive(options)
  }

  private async queryConversationArchive(
    options: HistoryQueryOptions,
    readContext?: { anchor: Message; positionOnly?: true; isCurrent: () => boolean; rejectAnchor: () => void; controls?: ChatReadContextControls; countPage?: () => void; trace?: ChatOpenTrace },
  ): Promise<HistoryResult> {
    const session = this.captureQuery()
    const requestId = generateUUID()
    const { with: withJid, max = 50, before = '', start, end, after, preserveGapMarker, dateLookup, maxAutoPages: maxAutoPagesOpt, walkOriginTs, healGapsOnly } = options
    const walk = this.catchUpWalks.get(options)
    const carry = walk?.carry
    const conversationId = getBareJid(withJid)
    if (dateLookup && !start) throw new Error('Date lookup needs a start')
    const trace = readContext?.trace
    const detached = dateLookup || readContext !== undefined
    const assertCurrent = () => {
      session.assertCurrent()
      if (readContext && !readContext.isCurrent()) throw new DOMException('Read context cancelled', 'AbortError')
    }
    const mamStart = Date.now()

    // Date navigation takes one oldest-first page; forward catch-up can walk more.
    // Opt-in forward catch-up: paginate OLDEST-first via the `after` cursor to
    // completion (parity with rooms). Only when a caller explicitly passes
    // maxAutoPages alongside `start`/`after`; every other caller keeps the
    // default single-page, newest-first, skip-non-displayable behavior.
    // `after` alone (the XEP-0490 pointer-seed catch-up) selects forward mode
    // exactly like `start` does — it is itself an archive-id cursor to page
    // forward from.
    const forwardPages = readContext ? MAM_BACKWARD_SIGNAL_RETRY_PAGES : dateLookup ? 1 : maxAutoPagesOpt ?? 0
    const isForwardPaginate = !!(start || after) && forwardPages > 0

    // Track total messages across automatic pagination
    // A canceled context walk can already have applied modifications to its anchor.
    const allMessages: Message[] = readContext && !readContext.positionOnly ? [structuredClone(readContext.anchor)] : [...(carry?.rows ?? [])]
    const replayPositions = new Map<string, Message>(carry?.replayPositions)
    // Accumulate modifications (corrections/reactions/retractions/fastenings)
    // across ALL pages, then resolve them once against the full message set
    // after the loop. A modification in a later page can target a message from
    // an earlier page; resolving per page — and emitting before the earlier
    // pages reached the store — silently dropped those cross-page edits. The
    // room path emits messages per page, so its earlier pages are already in
    // the store; the 1:1 path emits once, so it must defer modification
    // resolution until the whole catch-up has been collected.
    const modifications: MAMModifications = carry?.modifications ?? { retractions: [], corrections: [], fastenings: [], reactions: [] }
    // Forward pagination ignores `before` (oldest-first from `start`/`after`); backward keeps it.
    let currentBefore = isForwardPaginate ? undefined : before
    // The pointer-seed catch-up starts the FIRST page from the given `after`
    // cursor; a plain `start`-anchored catch-up has no initial cursor (the
    // timestamp filter alone selects the first page) and only acquires one
    // from `pageInfo.last` after that first page.
    let currentAfter: string | undefined = after
    let isComplete = false
    let processedArchiveSignal = carry?.signal ?? false
    let lastPage: PageInfo = {}
    // pageInfo.last of the FIRST backward page — the newest archive entry seen by
    // this walk; stamped as the coverage record's topId (mamCoverage.ts).
    let fetchLatestTopId: string | undefined
    // Persisted coverage record: floor for the signal-only walk
    // and purge-detection anchor for a coverage-seeded before-cursor.
    const coverageRecord = !isForwardPaginate
      ? this.deps.stores?.chat.getConversationCoverage?.(conversationId)
      : undefined
    // Only a fetch-latest walk may jump DOWN to the floor; a mid-archive
    // scroll-up cursor sits below the record and must never jump UP to it.
    const canJumpToFloor = before === ''
    let jumpedToFloor = false
    // The cursor the walk would have used had it not jumped — the recovery
    // resume point when the jumped-to floor turns out purged.
    let preJumpCursor: string | undefined
    // The walk contained the record's top entry — the only accepted proof of
    // contiguity with the existing record, and the trigger for
    // the floor jump.
    let sawCoverageTop = false
    // Backward walks retry past signal-only pages. A fetch-latest gives up after
    // a few pages and persists its extent (the coverage record) as the resume
    // point. A scroll-up walk has no such resume point — its caller restarts
    // from the same resident oldest row — so it keeps walking until displayable
    // messages or the archive start, bounded only by a runaway backstop; every
    // modification it collects on the way resolves in the single pass below.
    const maxAutoPages = isForwardPaginate ? forwardPages
      : canJumpToFloor ? MAM_BACKWARD_SIGNAL_RETRY_PAGES : MAM_BACKWARD_SCROLL_UP_MAX_PAGES

    if (!detached) this.deps.emitSDK('chat:history-loading', { conversationId, requestId, isLoading: true })

    try {
      for (let page = 0; page < maxAutoPages; page++) {
        if (page > 0 && readContext?.controls && !await readContext.controls.nextPage()) break
        assertCurrent()
        const queryId = `mam_${generateUUID()}`

        // Build form fields with 'with' filter for 1:1 conversations
        const formFields: Element[] = [
          xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_MAM)),
          xml('field', { var: 'with' }, xml('value', {}, conversationId)),
        ]

        // Add time-based filters if provided (XEP-0313 Section 4.1.2)
        if (start) {
          formFields.push(xml('field', { var: 'start' }, xml('value', {}, start)))
        }
        if (end) {
          formFields.push(xml('field', { var: 'end' }, xml('value', {}, end)))
        }

        const iq = this.buildMAMQuery(queryId, formFields, max, currentBefore, undefined, currentAfter)

        const collectedMessages: Message[] = []
        const rawEntries: RawArchiveEntry[] = []

        // Collector runs synchronously as stanzas arrive; it just buffers raw
        // elements. The actual parse/decrypt pass happens after `sendIQ`
        // resolves so we can await the E2EE pipeline per entry.
        const collectMessage = this.createMessageCollector(queryId, undefined, entry => rawEntries.push(entry))

        // Use the collector registry if available, otherwise fall back to direct listeners
        // (fallback is needed for tests that don't provide the registry)
        let unregister: () => void
        if (this.deps.registerMAMCollector) {
          unregister = this.deps.registerMAMCollector(queryId, collectMessage)
        } else {
          const xmpp = this.deps.getXmpp()
          xmpp?.on('stanza', collectMessage)
          unregister = () => xmpp?.removeListener('stanza', collectMessage)
        }

        try {
          if (page === 0 && !readContext) {
            logInfo(`MAM query: ...@${getDomain(conversationId) || '*'}, max=${max}, ${(start || after) ? 'forward' : 'backward'}${start ? ` from ${start}` : ''}${after ? ` after ${after}` : ''}`)
          }
          let response: Element
          try {
            readContext?.countPage?.()
            trace?.({ phase: 'iq', query: 'forward', max, cursor: currentAfter ? cursorLabel(currentAfter) : undefined })
            response = await this.deps.sendIQ(iq)
            trace?.({ phase: 'parse-decrypt', rows: rawEntries.length,
              result: response.getChild('fin', NS_MAM) ? undefined : 'missing-fin' })
            assertCurrent()
          } catch (iqError) {
            trace?.({ phase: 'finish', result: isItemNotFoundError(iqError) ? 'item-not-found' : 'error' })
            // A late rejection invalidates the cursor evidence, not the canceled opening.
            if (readContext && page === 0 && isItemNotFoundError(iqError)) readContext.rejectAnchor()
            assertCurrent()
            if (!detached && page === 0 && after && isItemNotFoundError(iqError)) {
              // The archive no longer holds the after-anchor (expired/purged):
              // degrade to fetch-latest (spec §5 — degrade gracefully, never error).
              logInfo(`MAM after-cursor purged for ...@${getDomain(conversationId) || '*'} — degrading to fetch-latest`)
              // Strip the purged id from the persisted gap anchor (the degrade
              // site is the only place that KNOWS the id is gone): otherwise
              // every session — and every "Load missing messages" click —
              // re-anchors on it and re-degrades forever. Keeping the gap's
              // start timestamp lets the next resume fall back to it and progress.
              this.deps.emitSDK('chat:history-anchor-purged', { conversationId, after })
              const degraded = await this.queryArchive({ with: withJid, max, before: '', preserveGapMarker })
              assertCurrent()
              // Mark the result so callers (the catch-up orchestrator) can tell
              // this is ALREADY a fetch-latest page and skip issuing another one.
              return { ...degraded, degradedToFetchLatest: true }
            }
            if (!detached && page === 0 && !after && currentBefore && currentBefore === coverageRecord?.bottomId && isItemNotFoundError(iqError)) {
              // The coverage-seeded before-anchor was purged from the archive:
              // drop the stale record (this degrade site is the only place that
              // KNOWS the id is gone) and degrade to fetch-latest.
              logInfo(`MAM before-cursor purged for ...@${getDomain(conversationId) || '*'} — degrading to fetch-latest`)
              this.deps.emitSDK('chat:history-coverage-purged', { conversationId, before: currentBefore })
              const degraded = await this.queryArchive({ with: withJid, max, before: '', preserveGapMarker })
              assertCurrent()
              return { ...degraded, degradedToFetchLatest: true }
            }
            if (jumpedToFloor && preJumpCursor && coverageRecord && currentBefore === coverageRecord.bottomId && isItemNotFoundError(iqError)) {
              // The jumped-to floor was purged MID-WALK (page > 0): drop the
              // stale record and resume from the pre-jump cursor instead of
              // aborting the walk — otherwise the record survives and every
              // session re-jumps onto the dead id.
              logInfo(`MAM coverage floor purged mid-walk for ...@${getDomain(conversationId) || '*'} — resuming from pre-jump cursor`)
              this.deps.emitSDK('chat:history-coverage-purged', { conversationId, before: coverageRecord.bottomId })
              currentBefore = preJumpCursor
              preJumpCursor = undefined // one recovery per walk
              continue
            }
            throw iqError
          }
          const { complete, page: pageInfo } = this.parseMAMResponse(response)
          if (response.getChild('fin', NS_MAM)) this.observeArchive(JSON.stringify([false, conversationId]), session.isCurrent)

          // Drain the buffer: E2EE decrypt first (so modification bodies are
          // plaintext, not fallback hints), then modification detection, then parse.
          const correctionStart = modifications.corrections.length
          for (const entry of rawEntries) {
            const { forwarded, messageEl, archiveId, roomPrivate } = entry
            if (roomPrivate) continue
            const forwardedDelayEl = forwarded.getChild('delay', NS_DELAY)
            const journaled = await this.decryptArchiveEntryIfNeeded(messageEl, conversationId, 'chat', delayStamp(forwardedDelayEl), archiveId)
            if (journaled) {
              processedArchiveSignal = true
            }
            assertCurrent()
            if (this.collectModification(messageEl, modifications, (from) => getBareJid(from), forwardedDelayEl, getBareJid(this.deps.getCurrentJid() ?? ''), archiveId, journaled)) {
              continue
            }
            const msg = this.parseArchiveMessage(forwarded, conversationId, archiveId)
            if (msg) collectedMessages.push(msg)
            const position = !detached && (msg ?? await this.confirmConsumedLegacyArchivePosition(entry, conversationId))
            assertCurrent()
            if (position && position.securityContext?.legacyReplayKey && position.ownArchiveId &&
              position.ownArchiveBy === getBareJid(this.deps.getCurrentJid() ?? '')) {
              replayPositions.set(position.ownArchiveId, position)
            }
          }

          const visiblePage = this.filterLegacyChatReplays(collectedMessages)
          if (visiblePage) {
            const visible = await visiblePage
            assertCurrent()
            collectedMessages.splice(0, collectedMessages.length, ...visible)
          }

          // Modifications are accumulated across pages and resolved once after
          // the loop (see the `modifications` declaration above) so a later
          // page's correction/reaction can still land on an earlier page's message.
          if (!isForwardPaginate) modifications.corrections.unshift(...modifications.corrections.splice(correctionStart))
          allMessages.push(...collectedMessages)
          isComplete = complete
          lastPage = pageInfo
          if (page === 0 && !isForwardPaginate) fetchLatestTopId = pageInfo.last
          if (coverageRecord?.topId && rawEntries.some((e) => e.archiveId === coverageRecord.topId)) {
            sawCoverageTop = true
          }

          if (isForwardPaginate) {
            // Forward catch-up: accumulate every page, advance via `after` until complete.
            if (complete || (readContext && collectedMessages.some(row => !row.isOutgoing && isRenderableStoredMessage(row)))) break
            if (pageInfo.last && (!readContext || pageInfo.last !== currentAfter)) {
              currentAfter = pageInfo.last
            } else {
              break
            }
          } else {
            // If we got displayable messages or archive is complete, stop paginating
            if (collectedMessages.length > 0 || complete) {
              break
            }
            // No displayable messages but archive has more - continue with next page
            // Use the 'first' ID as the 'before' cursor for backward pagination
            if (pageInfo.first) {
              // Known signal-only floor (persisted coverage): once this walk
              // re-enters previously-covered territory (the page contains the
              // record's top entry), everything down to the record's bottom is
              // already proven signal-only — jump the cursor straight there so
              // successive sessions descend instead of re-walking the same
              // newest pages.
              if (canJumpToFloor && coverageRecord && sawCoverageTop && !jumpedToFloor) {
                preJumpCursor = pageInfo.first
                currentBefore = coverageRecord.bottomId
                jumpedToFloor = true
              } else if (pageInfo.first === currentBefore) {
                // The cursor did not advance: a server answering the same page
                // again would otherwise be walked until the page cap.
                break
              } else {
                currentBefore = pageInfo.first
              }
              this.deps.emitSDK('console:event', {
                message: `Page ${page + 1} had no displayable messages, fetching older...`,
                category: 'sm',
              })
            } else {
              // No pagination cursor available, stop
              break
            }
          }
        } finally {
          unregister()
        }
      }

      // An open chat's probe stops here when the walk is incomplete: its rows wait, unmerged, for the
      // pages the walk resumes with, so a retraction on a later page still lands before any row shows,
      // as in one uninterrupted walk.
      // Without a cursor to resume from there is no resumed walk, so such a page merges normally.
      if (walk?.hold && isForwardPaginate && !isComplete && !readContext && lastPage.last) {
        walk.held = { initialAfter: after, modified: false, rows: allMessages, modifications, signal: processedArchiveSignal, replayPositions }
        return { messages: allMessages, complete: isComplete, page: lastPage }
      }

      // Determine query direction:
      // - Forward: has a `start` filter or an `after` cursor (catching up, either
      //   from a timestamp or a XEP-0490 pointer-seed archive id)
      // - Backward: neither (fetching older history with a `before` cursor)
      const direction = (start || after) ? 'forward' : 'backward'

      logInfo(`MAM result: ...@${getDomain(conversationId) || '*'} → ${allMessages.length} msg(s), complete=${isComplete}, ${Date.now() - mamStart}ms`)

      // Resolve every collected modification against the full message set in a
      // single pass (so cross-page corrections/reactions land), then emit.
      trace?.({ phase: 'modifications' })
      const unresolved = await this.applyModifications(allMessages, modifications, chatMessageAuthor, undefined, undefined,
        (id, actor) => this.deps.stores?.chat.resolveCorrectionReferences?.(conversationId, id, actor))
      assertCurrent()

      // Reported for BOTH directions: coverage never certifies over a walk whose
      // modification cache-writes are fire-and-forget, and that
      // holds for the forward bootstrap anchor just as it does for a backward
      // extent. `modifications` accumulates across every page of this query.
      const walkCarriedModifications = processedArchiveSignal ||
        modifications.retractions.length + modifications.corrections.length +
        modifications.fastenings.length + modifications.reactions.length > 0

      if (!detached) {
        this.emitUnresolvedChatModifications(conversationId, { ...unresolved, fastenings: [], reactions: [] })
        unresolved.corrections = []
        unresolved.retractions = []
      }
      trace?.({ phase: 'reconcile' })
      const reconciled = await this.deps.stores?.chat.reconcileHistoryMessages?.(allMessages)
      assertCurrent()
      if (reconciled) allMessages.splice(0, allMessages.length, ...reconciled)
      const visibleHistory = this.filterLegacyChatReplays(allMessages)
      if (visibleHistory) {
        const visible = await visibleHistory
        assertCurrent()
        allMessages.splice(0, allMessages.length, ...visible)
      }
      if (detached) {
        // Keep seams around an isolated landing page instead of certifying the surrounding archive.
        trace?.({ phase: 'save', rows: allMessages.length })
        if (allMessages.length > 0) {
          const chat = this.deps.stores?.chat
          const reachesLive = end === undefined && isComplete
          const saved = readContext?.anchor.securityContext?.legacyReplayKey
            ? await chat?.saveDateLookupPage?.(conversationId, allMessages, reachesLive, readContext.isCurrent, readContext.anchor)
            : await chat?.saveDateLookupPage?.(conversationId, allMessages, reachesLive,
              ...(readContext ? [readContext.isCurrent] as const : [] as const))
          if (!saved) {
            trace?.({ phase: 'finish', result: 'save-failed' })
            throw new Error('Could not save the archive context page')
          }
        }
        trace?.({ phase: 'finish', result: 'saved' })
        assertCurrent()
        this.emitUnresolvedChatModifications(conversationId, unresolved)
        return { messages: allMessages, complete: isComplete, page: lastPage }
      }
      this.deps.emitSDK('chat:history-messages', {
        conversationId,
        messages: allMessages,
        page: lastPage,
        complete: isComplete,
        direction,
        preserveGapMarker,
        isFetchLatest: direction === 'backward' && !before,
        keepCoverage: walk?.keepCoverage,
        resaveFetched: walk?.resaveFetched,
        walkCarriedModifications,
        ...(direction === 'backward' ? {
          initialBefore: before,
          fetchLatestTopId,
          sawCoverageTop,
        } : {
          // The cursor this walk resumed from — anchors the coverage bottom
          // when the catch-up reports complete (mamCoverage.ts).
          initialAfter: carry ? carry.initialAfter : after,
          walkOldestId: walkExtentBottomId(allMessages),
          // Only an oldest-first walk is contiguous from its origin, and an
          // `end` bound makes `complete` mean "reached the bound", not live.
          ...(isForwardPaginate && end === undefined && walkOriginTs !== undefined
            ? { walkOriginTs, healGapsOnly }
            : {}),
        }),
      })

      // Modifications whose target is not in this batch belong to a message
      // already in the store (prior query or cache) — emit them now that the
      // batch has been merged.
      this.emitUnresolvedChatModifications(conversationId, unresolved)
      const chat = this.deps.stores?.chat
      const marker = chat?.getConversationPendingStanzaId?.(conversationId)
      const position = marker && replayPositions.get(marker)
      if (position) {
        await chat?.settleLegacyArchiveMarker?.(position, session.isCurrent)
        assertCurrent()
      }

      // Surface unresolved gaps for diagnosis (parity with rooms): a forward
      // catch-up that ends without reaching live means a hole remains.
      if (isForwardPaginate && end === undefined && !isComplete) {
        this.deps.emitSDK('console:event', {
          message: `Conversation catch-up incomplete for ${conversationId} — gap remains after ${allMessages.length} msg(s)`,
          category: 'sm',
        })
      }

      assertCurrent()
      return { messages: allMessages, complete: isComplete, page: lastPage,
        ...(position && { verifiedLegacyMarker: position.ownArchiveId }),
      }
    } catch (error) {
      assertCurrent()
      const msg = error instanceof Error ? error.message : 'Unknown error'
      if (isConnectionError(error)) {
        logInfo(`MAM skipped: ...@${getDomain(conversationId) || '*'} — ${msg}`)
      } else {
        logErr(`MAM error: ...@${getDomain(conversationId) || '*'} — ${msg}`)
      }
      if (!detached) this.deps.emitSDK('chat:history-error', { conversationId, requestId, error: msg })
      throw error
    } finally {
      if (!detached && session.isAccountCurrent()) this.deps.emitSDK('chat:history-loading', { conversationId, requestId, isLoading: false })
      // A crash may leave metadata counting a placeholder the signal transaction
      // already removed. Replaying that signal must invalidate the stale count.
      if (processedArchiveSignal && session.isCurrent()) {
        await this.deps.stores?.chat.recomputeUnreadForConversation?.(conversationId)
      }
    }
  }

  async loadConversationReadContext(
    conversationId: string, marker: string, activationCurrent: () => boolean, connectionCurrent = () => true,
    deadline?: AbortSignal, controls?: ChatReadContextControls,
  ): Promise<ChatReadContextResult> {
    const trace = controls?.trace
    const session = this.captureQuery()
    const sessionCurrent = () => session.isCurrent() && connectionCurrent()
    const targetCurrent = () => sessionCurrent() && activationCurrent()
    const isCurrent = () => targetCurrent() && !deadline?.aborted
    const own = getBareJid(this.deps.getCurrentJid() ?? '')
    if (!own || !isCurrent()) return
    const chat = this.deps.stores?.chat
    const key = JSON.stringify([own, conversationId, marker])
    for (const [id, evidence] of this.chatReadAnchors) {
      if (!evidence.sessionCurrent()) this.chatReadAnchors.delete(id)
    }
    let evidence = this.chatReadAnchors.get(key)
    const coolingDown = () => (evidence?.retryAt ?? 0) > Date.now()
    const remember = (anchor: ChatReadAnchor, backOff = false) => {
      evidence = { anchor, sessionCurrent, ...(backOff && { retryAt: Date.now() + CHAT_READ_ANCHOR_RETRY_MS }) }
      this.chatReadAnchors.delete(key)
      this.chatReadAnchors.set(key, evidence)
      if (this.chatReadAnchors.size > CHAT_READ_ANCHOR_LIMIT) {
        const oldest = this.chatReadAnchors.keys().next()
        if (!oldest.done) this.chatReadAnchors.delete(oldest.value)
      }
    }
    let waitingForAdoption = false
    const deadlineExpired = () => {
      if (!waitingForAdoption && targetCurrent() && (!controls || deadline?.reason?.name === 'TimeoutError') && this.chatReadAnchors.get(key) === evidence) {
        remember(evidence?.anchor ?? { kind: 'unavailable' }, true)
      }
    }
    let probes = 0
    let pages = 0
    let outcome = 'interrupted'
    if (controls) logInfo('Chat read context: provider started')
    deadline?.addEventListener('abort', deadlineExpired, { once: true })
    try {
      const previous = evidence
      let anchor = evidence?.anchor
      if (!anchor || (anchor.kind === 'unavailable' && !coolingDown())) {
        anchor = await this.findChatReadAnchor(conversationId, marker, own, isCurrent, () => { probes++ }, trace)
        if (!isCurrent()) return
        remember(anchor, anchor.kind === 'unavailable')
      }
      trace?.({ phase: 'anchor', result: anchor.kind, reused: previous === evidence })
      outcome = anchor.kind
      if (anchor.kind === 'unavailable') return controls ? 'unavailable' : undefined
      if (anchor.kind !== 'found') {
        const discard = () => { if (sessionCurrent()) chat?.discardPurgedRemoteDisplayed?.(conversationId, marker, sessionCurrent) }
        if (controls) return current => { if (current()) discard() }
        discard()
        return
      }
      const row = anchor.row
      if (await chat?.resolveReadContextBehindBoundary?.(conversationId, marker, row, !controls, isCurrent)) {
        trace?.({ phase: 'finish', result: 'boundary' })
        outcome = 'covered-by-local-boundary'
        if (controls) return async current => {
          if (sessionCurrent()) await chat?.placeRemoteDisplayedRow?.(conversationId, marker, row, () => sessionCurrent() && current(), anchor.positionOnly)
        }
        return
      }
      if (!isCurrent() || coolingDown()) {
        if (isCurrent()) trace?.({ phase: 'finish', result: 'cooldown' })
        outcome = 'unavailable'
        return controls ? 'unavailable' : undefined
      }
      const context = await this.queryConversationArchive({ with: conversationId, after: marker, max: MAM_CATCHUP_BACKWARD_MAX }, {
        anchor: row, positionOnly: anchor.positionOnly, isCurrent, trace, countPage: () => { pages++ },
        controls: controls && {
          async nextPage() {
            waitingForAdoption = true
            try { return await controls.nextPage() } finally { waitingForAdoption = false }
          },
        },
        rejectAnchor: () => {
          if (sessionCurrent() && this.chatReadAnchors.get(key) === evidence) this.chatReadAnchors.delete(key)
        },
      })
      const suppressedDuringAdmission = !!row.securityContext?.legacyReplayKey &&
        !context.messages.some(message => message.ownArchiveBy === own && message.ownArchiveId === marker)
      const positionOnly = anchor.positionOnly || (suppressedDuringAdmission ? true : undefined)
      if (positionOnly && !anchor.positionOnly) remember({ ...anchor, positionOnly })
      const foundUnread = context.messages.some(message => message.ownArchiveId !== marker && !message.isOutgoing && isRenderableStoredMessage(message))
      outcome = foundUnread ? 'first-unread-context' : context.complete ? 'archive-complete' : 'bounded-gap'
      // A detached slice without a readable successor cannot settle an inactive landing.
      // Keep the marker so opening can still stop at the recorded gap.
      if (controls && (foundUnread || context.complete)) return current => chat?.placeRemoteDisplayedRow?.(conversationId, marker, row,
        () => sessionCurrent() && current(), positionOnly)
      if (!controls && positionOnly && isCurrent()) {
        await chat?.placeRemoteDisplayedRow?.(conversationId, marker, row, isCurrent, true)
      }
    } catch (error) {
      outcome = isCurrent() ? 'unavailable' : 'interrupted'
      throw error
    } finally {
      if (controls) {
        const stop = deadline?.aborted ? deadline.reason?.name === 'TimeoutError' ? 'deadline' : 'invalidated' : outcome
        logInfo(`Chat read context: ${stop}, probes=${probes}, pages=${pages}`)
      }
      deadline?.removeEventListener('abort', deadlineExpired)
    }
  }

  private async findChatReadAnchor(
    conversationId: string, marker: string, own: string, isCurrent: () => boolean, countProbe: () => void, trace?: ChatOpenTrace,
  ): Promise<ChatReadAnchor> {
    const unavailable: ChatReadAnchor = { kind: 'unavailable' }
    const known = await getArchivedAction(conversationId, marker, own)
    if (known) return { kind: known }
    const found = await this.findArchivedEntry(conversationId, false, marker, undefined, isCurrent, countProbe, trace)
    if (!isCurrent() || found.kind === 'unknown') return unavailable
    if (found.kind === 'absent') return found
    // RSM resolves the ID in the account archive, not in the peer's filtered view.
    const { entry } = found
    const peer = accountArchiveChatPeer(entry.messageEl, own)
    if (!peer) return unavailable
    if (entry.roomPrivate || peer !== conversationId.toLowerCase()) return { kind: 'wrong-chat' }
    const timestamp = this.extractForwardedTimestamp(entry.forwarded)
    if (!timestamp || !Number.isFinite(+timestamp)) return unavailable
    await this.decryptArchiveEntryIfNeeded(entry.messageEl, conversationId, 'chat', timestamp, entry.archiveId)
    if (!isCurrent()) return unavailable
    const action = archiveAction(entry.messageEl)
    if (action) return { kind: action }
    const row = this.parseArchiveMessage(entry.forwarded, conversationId, entry.archiveId)
    if (!row) {
      const position = await this.confirmConsumedLegacyArchivePosition(entry, conversationId)
      return isCurrent() && position?.ownArchiveId === marker && position.ownArchiveBy === own
        ? { kind: 'found', row: position, positionOnly: true } : unavailable
    }
    if (hasUnresolvedContent(row)) return unavailable
    if (row.ownArchiveId !== marker || row.ownArchiveBy !== own) return unavailable
    const visible = this.filterLegacyChatReplays([row])
    const positionOnly = visible && !(await visible).length
    if (!isCurrent()) return unavailable
    return { kind: 'found', row, ...(positionOnly && { positionOnly: true }) }
  }

  /**
   * Query message archive for a MUC room (XEP-0313 MUC MAM).
   *
   * @param options - Query options
   * @param options.roomJid - The room JID to fetch history for
   * @param options.max - Maximum number of messages to retrieve (default: 50)
   * @param options.before - RSM cursor for pagination (empty string for latest, or message ID for older)
   * @returns Query result with messages, completion status, and pagination info
   */
  async queryRoomArchive(options: RoomHistoryQueryOptions): Promise<RoomHistoryResult> {
    const replayCurrent = this.roomReplayOrigins.get(options) ?? this.captureRoomReplay()
    const session = this.captureQuery()
    const requestId = generateUUID()
    const { roomJid, max = 50, before, after, start, end, dateLookup, maxAutoPages: maxAutoPagesOpt, walkOriginTs, healGapsOnly } = options
    const walk = this.catchUpWalks.get(options)
    const carry = walk?.carry
    const preserveGapMarker = end === undefined ? options.preserveGapMarker : true
    if (dateLookup && !start) throw new Error('Date lookup needs a start')
    const roomMamStart = Date.now()
    // `after` alone (the XEP-0490 pointer-seed catch-up) selects forward mode
    // exactly like `start` does — it is itself an archive-id cursor to page
    // forward from.
    const isForward = !!(start || after)
    const roomDirection = isForward ? 'forward' : 'backward'

    // For forward catch-up queries, auto-paginate to retrieve all missed messages.
    // User-initiated repair passes a higher cap (maxAutoPagesOpt) so it fills large
    // gaps to completion instead of stopping at the background limit.
    // Backward queries retry past signal-only pages (zero displayable messages)
    // under the same caps as the 1:1 path: a fetch-latest gives up after a few
    // pages (its extent persists as the coverage record), a scroll-up walk keeps
    // going until displayable messages or the archive start (see
    // MAM_BACKWARD_SCROLL_UP_MAX_PAGES). The loop stops as soon as a page
    // yields displayable messages.
    const maxAutoPages = dateLookup ? 1 : isForward ? (maxAutoPagesOpt ?? MAM_ROOM_FORWARD_MAX_PAGES)
      : !before ? MAM_BACKWARD_SIGNAL_RETRY_PAGES : MAM_BACKWARD_SCROLL_UP_MAX_PAGES
    const allMessages: RoomMessage[] = []
    let rawResultCount = 0
    let isComplete = false
    let lastPage: PageInfo = {}
    // pageInfo.last of the FIRST backward page — the newest archive entry seen by
    // this walk; stamped as the coverage record's topId (mamCoverage.ts).
    let fetchLatestTopId: string | undefined
    // Persisted coverage record: floor for the signal-only walk
    // and purge-detection anchor for a coverage-seeded before-cursor.
    const coverageRecord = !isForward
      ? this.deps.stores?.room.getRoomCoverage?.(roomJid)
      : undefined
    // Only a fetch-latest walk may jump DOWN to the floor; a mid-archive
    // scroll-up cursor sits below the record and must never jump UP to it.
    const canJumpToFloor = !before && end === undefined
    let jumpedToFloor = false
    // The cursor the walk would have used had it not jumped — the recovery
    // resume point when the jumped-to floor turns out purged.
    let preJumpCursor: string | undefined
    // The walk contained the record's top entry — contiguity proof and floor
    // jump trigger; see the 1:1 twin in queryArchive.
    let sawCoverageTop = false
    let currentAfter = after
    let currentBefore = before
    // BACKWARD retry pages accumulate modifications across pages and resolve
    // them ONCE after the loop (mirrors queryArchive's 1:1 batch model): a
    // signal on the first, signal-only page targets a message only fetched by
    // a later retry page — per-page resolution would drop it.
    const forwardCorrectionOrder = carry?.correctionOrder ?? new Map<string, Set<CorrectionOrderGroup>>()
    const backwardModifications: MAMModifications = { retractions: [], corrections: [], fastenings: [], reactions: [] }
    // Forward pages scope their modifications per page (see below), so the
    // walk-level fact has to be accumulated separately: the coverage bootstrap
    // is anchored by the page that reports `complete`, and it must know whether
    // ANY earlier page of the same walk carried modifications.
    let forwardWalkCarriedModifications = carry?.modified ?? false

    const room = this.deps.stores?.room.getRoom(roomJid)
    const me = roomSelf(room)

    if (!dateLookup) this.deps.emitSDK('room:history-loading', { roomJid, requestId, isLoading: true })
    const emptyArchiveMembership = this.deps.stores?.room.getRoomMAMQueryState(roomJid).emptyArchiveMembership

    try {
      for (let page = 0; page < maxAutoPages; page++) {
        const queryId = `mam_${generateUUID()}`

        // Room MAM doesn't need a 'with' filter - we query the room's archive directly
        const formFields: Element[] = [
          xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_MAM)),
        ]

        if (start) {
          formFields.push(xml('field', { var: 'start' }, xml('value', {}, start)))
        }
        if (end) {
          formFields.push(xml('field', { var: 'end' }, xml('value', {}, end)))
        }

        // Send IQ to room JID (not user's archive)
        const iq = this.buildMAMQuery(queryId, formFields, max, currentBefore, roomJid, currentAfter)

        const collectedMessages: RoomMessage[] = []
        // Forward pages resolve modifications per page (earlier pages are
        // already merged in the store); backward retry pages accumulate.
        const modifications: MAMModifications = isForward
          ? { retractions: [], corrections: [], fastenings: [], reactions: [] }
          : backwardModifications
        const rawEntries: RawArchiveEntry[] = []

        // Collector only buffers; decrypt + parse happen in the async drain below.
        const collectMessage = this.createMessageCollector(queryId, roomJid, entry => rawEntries.push(entry))

        // Use the collector registry if available, otherwise fall back to direct listeners
        let unregister: () => void
        if (this.deps.registerMAMCollector) {
          unregister = this.deps.registerMAMCollector(queryId, collectMessage)
        } else {
          const xmpp = this.deps.getXmpp()
          xmpp?.on('stanza', collectMessage)
          unregister = () => xmpp?.removeListener('stanza', collectMessage)
        }

        try {
          if (page === 0) {
            logInfo(`Room MAM query: ${roomJid}, max=${max}, ${roomDirection}${start ? ` from ${start}` : ''}`)
          }
          let response: Element
          try {
            response = await this.deps.sendIQ(iq)
            session.assertCurrent()
          } catch (iqError) {
            session.assertCurrent()
            if (!dateLookup && page === 0 && after && isItemNotFoundError(iqError)) {
              // The archive no longer holds the after-anchor (expired/purged):
              // degrade to fetch-latest (spec §5 — degrade gracefully, never error).
              logInfo(`Room MAM after-cursor purged for ${roomJid} — degrading to fetch-latest`)
              // Strip the purged id from the persisted gap anchor — see the
              // 1:1 twin in queryArchive for the full rationale.
              this.deps.emitSDK('room:history-anchor-purged', { roomJid, after })
              const degraded = await this.queryRoomArchiveWithReplay({ roomJid, max, before: '', preserveGapMarker }, replayCurrent)
              session.assertCurrent()
              // Mark the result so callers (the catch-up orchestrator) can tell
              // this is ALREADY a fetch-latest page and skip issuing another one.
              return { ...degraded, degradedToFetchLatest: true }
            }
            if (!dateLookup && page === 0 && !after && currentBefore && currentBefore === coverageRecord?.bottomId && isItemNotFoundError(iqError)) {
              // The coverage-seeded before-anchor was purged from the archive:
              // drop the stale record and degrade to fetch-latest (see the 1:1
              // twin in queryArchive).
              logInfo(`Room MAM before-cursor purged for ${roomJid} — degrading to fetch-latest`)
              this.deps.emitSDK('room:history-coverage-purged', { roomJid, before: currentBefore })
              const degraded = await this.queryRoomArchiveWithReplay({ roomJid, max, before: '', preserveGapMarker }, replayCurrent)
              session.assertCurrent()
              return { ...degraded, degradedToFetchLatest: true }
            }
            if (jumpedToFloor && preJumpCursor && coverageRecord && currentBefore === coverageRecord.bottomId && isItemNotFoundError(iqError)) {
              // Jumped-to floor purged mid-walk — resume from the pre-jump
              // cursor (see the 1:1 twin in queryArchive).
              logInfo(`Room MAM coverage floor purged mid-walk for ${roomJid} — resuming from pre-jump cursor`)
              this.deps.emitSDK('room:history-coverage-purged', { roomJid, before: coverageRecord.bottomId })
              currentBefore = preJumpCursor
              preJumpCursor = undefined // one recovery per walk
              continue
            }
            throw iqError
          }
          const { complete, page: pageInfo } = this.parseMAMResponse(response)
          if (response.getChild('fin', NS_MAM)) this.observeArchive(JSON.stringify([true, roomJid]), session.isCurrent)

          rawResultCount += rawEntries.length
          // Peer markers and targets share this page, but markers are not rows.
          // Drain buffer: E2EE decrypt first, then modification detection, then parse.
          const correctionStart = modifications.corrections.length
          for (const { forwarded, messageEl, archiveId } of rawEntries) {
            if (isStandaloneRoomReadMarker(messageEl)) {
              continue
            }
            const forwardedDelayEl = forwarded.getChild('delay', NS_DELAY)
            await this.decryptArchiveEntryIfNeeded(messageEl, roomJid, 'room', delayStamp(forwardedDelayEl), archiveId)
            session.assertCurrent()
            if (this.collectModification(messageEl, modifications, (from) => from, forwardedDelayEl, roomJid, archiveId)) {
              continue
            }
            const msg = this.parseRoomArchiveMessage(forwarded, roomJid, me, archiveId)
            if (msg) collectedMessages.push(msg)
          }

          // Resolve only after all targets in the page have been parsed.
          await this.resolvePeerMarkers(roomJid, rawEntries, [...allMessages, ...collectedMessages],
            replayCurrent, isForward ? { after: currentAfter } : { before: currentBefore })
          session.assertCurrent()

          if (!isForward) modifications.corrections.unshift(...modifications.corrections.splice(correctionStart))

          if (isForward) {
            forwardWalkCarriedModifications ||=
              modifications.retractions.length + modifications.corrections.length +
              modifications.fastenings.length + modifications.reactions.length > 0

            // Apply modifications to collected messages (full JID comparison for rooms)
            // normalizeReactor extracts nick from full MUC JID for consistent reactor identifiers
            const unresolved = await this.applyModifications(
              collectedMessages, modifications,
              roomMessageAuthor,
              (from) => getResource(from) || from,
              forwardCorrectionOrder,
              (id, actor) => this.deps.stores?.room.resolveCorrectionReferences?.(roomJid, id, actor)
            )
            session.assertCurrent()

            // Emit modifications targeting messages already in the store (from prior queries/cache)
            if (!dateLookup) this.emitUnresolvedRoomModifications(roomJid, unresolved)

            const reconciled = await this.deps.stores?.room.reconcileHistoryMessages?.(collectedMessages)
            session.assertCurrent()
            if (reconciled) collectedMessages.splice(0, collectedMessages.length, ...reconciled)
            allMessages.push(...collectedMessages)

            if (dateLookup) {
              if (collectedMessages.length > 0 && !await this.deps.stores?.room.saveDateLookupPage?.(roomJid, collectedMessages, end === undefined && complete)) {
                throw new Error('Could not save the date lookup page')
              }
              session.assertCurrent()
              this.emitUnresolvedRoomModifications(roomJid, unresolved)
              return { messages: collectedMessages, complete, page: pageInfo }
            }
            // Ordinary catch-up updates the room incrementally.
            const evidence: CatchUpEvidence = {
              initialAfter: carry ? carry.initialAfter : after,
              oldestId: carry?.oldestId ?? walkExtentBottomId(allMessages),
              modified: forwardWalkCarriedModifications,
              correctionOrder: forwardCorrectionOrder,
            }
            if (walk) walk.out = evidence
            this.deps.emitSDK('room:history-messages', {
              roomJid,
              messages: collectedMessages,
              page: pageInfo,
              complete,
              direction: 'forward',
              preserveGapMarker,
              isFetchLatest: false,
              // The cursor the WALK resumed from (not this page's), so the
              // completing page can anchor a coverage bottom (mamCoverage.ts).
              initialAfter: evidence.initialAfter,
              walkOldestId: evidence.oldestId,
              walkCarriedModifications: forwardWalkCarriedModifications,
              resaveFetched: walk?.resaveFetched,
              ...(end === undefined ? { walkOriginTs, healGapsOnly } : {}),
            })
          } else {
            allMessages.push(...collectedMessages)
          }

          isComplete = complete
          lastPage = pageInfo
          if (page === 0 && !isForward) fetchLatestTopId = pageInfo.last
          if (coverageRecord?.topId && rawEntries.some((e) => e.archiveId === coverageRecord.topId)) {
            sawCoverageTop = true
          }

          // Stop if archive is complete (no more messages)
          if (complete) {
            break
          }

          if (isForward) {
            // Forward pagination: use `last` as the next `after` cursor
            if (pageInfo.last) {
              currentAfter = pageInfo.last
            } else {
              break
            }
          } else {
            // BACKWARD: retry past signal-only pages (parity with the 1:1
            // loop in queryArchive) — a room whose newest page is all
            // reactions/receipts must not render empty (and be marked
            // caught-up-to-live) while older real messages exist. Advance the
            // cursor to this page's oldest and fetch the next older page.
            if (allMessages.length > 0) {
              break
            }
            if (pageInfo.first) {
              // Known signal-only floor (persisted coverage) — jump below
              // covered territory; see the 1:1 twin in queryArchive.
              if (canJumpToFloor && coverageRecord && sawCoverageTop && !jumpedToFloor) {
                preJumpCursor = pageInfo.first
                currentBefore = coverageRecord.bottomId
                jumpedToFloor = true
              } else if (pageInfo.first === currentBefore) {
                // The cursor did not advance: a server answering the same page
                // again would otherwise be walked until the page cap.
                break
              } else {
                currentBefore = pageInfo.first
              }
              this.deps.emitSDK('console:event', {
                message: `Page ${page + 1} had no displayable messages, fetching older...`,
                category: 'sm',
              })
            } else {
              // No pagination cursor available, stop
              break
            }
          }
        } finally {
          unregister()
        }
      }

      // BACKWARD: ONE emit with the accumulated set (the retry pages walk
      // contiguously down, so the union extent is the true coverage bottom)
      // and the ORIGINAL fetch-latest flag — the page that finally carries
      // messages must be seam-checked as part of the fetch-latest.
      // Modifications resolve against the full accumulated set first;
      // leftovers target store-resident messages and are emitted after the
      // batch merge (same ordering as the 1:1 path).
      if (!isForward) {
        const unresolved = await this.applyModifications(
          allMessages, backwardModifications,
          roomMessageAuthor,
          (from) => getResource(from) || from, undefined,
          (id, actor) => this.deps.stores?.room.resolveCorrectionReferences?.(roomJid, id, actor)
        )
        session.assertCurrent()
        this.emitUnresolvedRoomModifications(roomJid, { ...unresolved, fastenings: [], reactions: [] })
        unresolved.corrections = []
        unresolved.retractions = []
        const reconciled = await this.deps.stores?.room.reconcileHistoryMessages?.(allMessages)
        session.assertCurrent()
        if (reconciled) allMessages.splice(0, allMessages.length, ...reconciled)
        this.deps.emitSDK('room:history-messages', {
          roomJid,
          messages: allMessages,
          page: lastPage,
          complete: isComplete,
          direction: 'backward',
          preserveGapMarker,
          isFetchLatest: !before && end === undefined,
          emptyRoomArchive: max > 0 && !before && end === undefined && !preserveGapMarker &&
            isComplete && rawResultCount === 0 && !!emptyArchiveMembership &&
            this.deps.stores?.room.getRoomMAMQueryState(roomJid).emptyArchiveMembership === emptyArchiveMembership,
          initialBefore: before ?? '',
          fetchLatestTopId,
          sawCoverageTop,
          keepCoverage: walk?.keepCoverage,
          resaveFetched: walk?.resaveFetched,
          walkCarriedModifications:
            backwardModifications.retractions.length + backwardModifications.corrections.length +
            backwardModifications.fastenings.length + backwardModifications.reactions.length > 0,
        })
        this.emitUnresolvedRoomModifications(roomJid, unresolved)
        session.assertCurrent()
      }

      if (isForward) {
        const reconciled = await this.deps.stores?.room.reconcileHistoryMessages?.(allMessages)
        session.assertCurrent()
        if (reconciled) allMessages.splice(0, allMessages.length, ...reconciled)
      }

      logInfo(`Room MAM result: ${roomJid} → ${allMessages.length} msg(s), complete=${isComplete}, ${Date.now() - roomMamStart}ms`)

      // Surface unresolved gaps for diagnosis: a forward catch-up that ends without
      // reaching live (complete=false) means a hole remains. Visible in the in-app
      // console so we can measure gap prevalence before investing in range tracking.
      if (isForward && end === undefined && !isComplete) {
        this.deps.emitSDK('console:event', {
          message: `Room catch-up incomplete for ${roomJid} — gap remains after ${allMessages.length} msg(s)`,
          category: 'sm',
        })
      }

      session.assertCurrent()
      return { messages: allMessages, complete: isComplete, page: lastPage }
    } catch (error) {
      session.assertCurrent()
      const msg = error instanceof Error ? error.message : 'Unknown error'
      if (isConnectionError(error)) {
        logInfo(`Room MAM skipped: ${roomJid} — ${msg}`)
      } else {
        logErr(`Room MAM error: ${roomJid} — ${msg}`)
      }
      if (!dateLookup) this.deps.emitSDK('room:history-error', { roomJid, requestId, error: msg })
      throw error
    } finally {
      if (!dateLookup && session.isAccountCurrent()) this.deps.emitSDK('room:history-loading', { roomJid, requestId, isLoading: false })
    }
  }

  // ============================================================================
  // MAM Fulltext Search
  // ============================================================================

  /**
   * Search the message archive using server-side fulltext search.
   *
   * Requires server support for XEP-0431 (the `{urn:xmpp:fulltext:0}fulltext`
   * MAM form field, offered by ejabberd with a MySQL backend). Use
   * `connectionStore.mamFulltextSearch` to check availability.
   *
   * @param options - Search options
   * @returns Messages matching the query, with pagination info
   */
  async searchArchive(options: HistorySearchOptions): Promise<HistoryResult> {
    const session = this.captureQuery()
    const { query, with: withJid, max = 20, before } = options
    const queryId = `mam_search_${generateUUID()}`

    const formFields: Element[] = [
      xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_MAM)),
      ...(query ? [xml('field', { var: MAM_FULLTEXT_FIELD }, xml('value', {}, query))] : []),
      ...spanFields(options),
    ]

    if (withJid) {
      const conversationId = getBareJid(withJid)
      formFields.push(xml('field', { var: 'with' }, xml('value', {}, conversationId)))
    }

    const iq = this.buildMAMQuery(queryId, formFields, max, before ?? '')

    const collectedMessages: Message[] = []
    const modifications: MAMModifications = { retractions: [], corrections: [], fastenings: [], reactions: [] }
    const rawEntries: RawArchiveEntry[] = []

    const collectMessage = this.createMessageCollector(queryId, undefined, entry => rawEntries.push(entry))

    let unregister: () => void
    if (this.deps.registerMAMCollector) {
      unregister = this.deps.registerMAMCollector(queryId, collectMessage)
    } else {
      const xmpp = this.deps.getXmpp()
      xmpp?.on('stanza', collectMessage)
      unregister = () => xmpp?.removeListener('stanza', collectMessage)
    }

    try {
      logInfo(`MAM search: query="${query}"${withJid ? `, with=${getBareJid(withJid)}` : ''}, max=${max}`)
      const response = await this.deps.sendIQ(iq)
      session.assertCurrent()
      const { complete, page: pageInfo } = this.parseMAMResponse(response)

      const currentJid = this.deps.getCurrentJid()
      const ownBareJid = currentJid ? getBareJid(currentJid) : ''
      for (const { forwarded, messageEl, archiveId, roomPrivate } of rawEntries) {
        if (roomPrivate) continue
        const forwardedDelayEl = forwarded.getChild('delay', NS_DELAY)
        // Derive conversationId from the message's from/to
        const from = getBareJid(messageEl.attrs.from || '')
        const to = getBareJid(messageEl.attrs.to || '')
        const conversationId = from === ownBareJid ? to : from
        const journaled = await this.decryptArchiveEntryIfNeeded(messageEl, conversationId, 'chat', delayStamp(forwardedDelayEl), archiveId)
        session.assertCurrent()
        if (this.collectModification(messageEl, modifications, (from) => getBareJid(from), forwardedDelayEl, ownBareJid, archiveId, journaled)) {
          continue
        }
        const msg = this.parseArchiveMessage(forwarded, conversationId, archiveId)
        if (msg) collectedMessages.push(msg)
      }

      const originalBodies = collectedMessages.map(message => message.body)
      await this.applyModifications(collectedMessages, modifications, chatMessageAuthor, undefined, undefined,
        (id, actor, messageEl) => this.deps.stores?.chat.resolveCorrectionReferences?.(
          actor.actorJid === ownBareJid ? getBareJid(messageEl.attrs.to ?? '') : actor.actorJid, id, actor))
      session.assertCurrent()
      const reconciled = await this.deps.stores?.chat.reconcileHistoryMessages?.(collectedMessages)
      session.assertCurrent()
      collectedMessages.splice(0, collectedMessages.length, ...this.filterReconciledSearchMessages(originalBodies, reconciled ?? collectedMessages, query))
      const visibleSearchRows = this.filterLegacyChatReplays(collectedMessages)
      if (visibleSearchRows) {
        const visible = await visibleSearchRows
        session.assertCurrent()
        collectedMessages.splice(0, collectedMessages.length, ...visible)
      }

      logInfo(`MAM search result: ${collectedMessages.length} msg(s), complete=${complete}`)
      return { messages: collectedMessages, complete, page: pageInfo }
    } catch (error) {
      session.assertCurrent()
      throw error
    } finally {
      unregister()
    }
  }

  /**
   * Search a room's message archive using server-side fulltext search.
   *
   * @param options - Search options
   * @returns Room messages matching the query, with pagination info
   */
  async searchRoomArchive(options: RoomHistorySearchOptions): Promise<RoomHistoryResult> {
    const replayCurrent = this.captureRoomReplay()
    const session = this.captureQuery()
    const { query, roomJid, max = 20, before } = options
    const queryId = `mam_rsearch_${generateUUID()}`

    const room = this.deps.stores?.room.getRoom(roomJid)
    const me = roomSelf(room)

    const formFields: Element[] = [
      xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_MAM)),
      ...(query ? [xml('field', { var: MAM_FULLTEXT_FIELD }, xml('value', {}, query))] : []),
      ...spanFields(options),
    ]

    const iq = this.buildMAMQuery(queryId, formFields, max, before ?? '', roomJid)

    const collectedMessages: RoomMessage[] = []
    const modifications: MAMModifications = { retractions: [], corrections: [], fastenings: [], reactions: [] }
    const rawEntries: RawArchiveEntry[] = []

    // Collector only buffers; decrypt + parse happen in the async drain below.
    const collectMessage = this.createMessageCollector(queryId, roomJid, entry => rawEntries.push(entry))

    let unregister: () => void
    if (this.deps.registerMAMCollector) {
      unregister = this.deps.registerMAMCollector(queryId, collectMessage)
    } else {
      const xmpp = this.deps.getXmpp()
      xmpp?.on('stanza', collectMessage)
      unregister = () => xmpp?.removeListener('stanza', collectMessage)
    }

    try {
      logInfo(`Room MAM search: query="${query}", room=${roomJid}, max=${max}`)
      const response = await this.deps.sendIQ(iq)
      session.assertCurrent()
      const { complete, page: pageInfo } = this.parseMAMResponse(response)

      for (const { forwarded, messageEl, archiveId } of rawEntries) {
        const forwardedDelayEl = forwarded.getChild('delay', NS_DELAY)
        await this.decryptArchiveEntryIfNeeded(messageEl, roomJid, 'room', delayStamp(forwardedDelayEl), archiveId)
        session.assertCurrent()
        if (this.collectModification(messageEl, modifications, (from) => from, forwardedDelayEl, roomJid, archiveId)) {
          continue
        }
        const msg = this.parseRoomArchiveMessage(forwarded, roomJid, me, archiveId)
        if (msg) collectedMessages.push(msg)
      }

      await this.resolvePeerMarkers(roomJid, rawEntries, collectedMessages, replayCurrent)
      session.assertCurrent()
      const originalBodies = collectedMessages.map(message => message.body)
      const unresolved = await this.applyModifications(collectedMessages, modifications, roomMessageAuthor, undefined, undefined,
        (id, actor) => this.deps.stores?.room.resolveCorrectionReferences?.(roomJid, id, actor))
      session.assertCurrent()
      this.emitUnresolvedRoomModifications(roomJid, {
        retractions: unresolved.retractions.filter(retraction => retraction.moderation),
        corrections: [], fastenings: [], reactions: [],
      })
      const reconciled = await this.deps.stores?.room.reconcileHistoryMessages?.(collectedMessages)
      session.assertCurrent()
      collectedMessages.splice(0, collectedMessages.length, ...this.filterReconciledSearchMessages(originalBodies, reconciled ?? collectedMessages, query))

      logInfo(`Room MAM search result: ${collectedMessages.length} msg(s), complete=${complete}`)
      return { messages: collectedMessages, complete, page: pageInfo }
    } catch (error) {
      session.assertCurrent()
      throw error
    } finally {
      unregister()
    }
  }

  /**
   * Search a conversation by paging through MAM history and matching client-side.
   *
   * Used when the server doesn't support fulltext MAM search. Pages backward
   * through the archive, tokenizes each message body, and collects matches.
   *
   * @param options - Search options
   * @param signal - Optional AbortSignal to cancel the search
   * @returns Matching messages
   */
  async searchConversationByPaging(
    options: HistoryPagingSearchOptions,
    signal?: AbortSignal
  ): Promise<HistoryResult> {
    const session = this.captureQuery()
    const { query, with: withJid, start, end, maxPages = 20, maxResults = 50, filter } = options
    const parsed = parseSearchQuery(query)
    const phraseTokens = parsed.phrases.flatMap((p) => tokenize(p))
    const allTokens = [...new Set([...parsed.terms, ...phraseTokens])]
    const wordless = allTokens.length === 0 && parsed.phrases.length === 0
    if (wordless && !filter) {
      return { messages: [], complete: true, page: {} }
    }

    const matches: Message[] = []
    let beforeCursor: string | undefined = options.before
    let isComplete = false
    let lastPage: PageInfo = {}

    logInfo(`MAM paging search: query="${query}", with=${withJid}, maxPages=${maxPages}`)

    for (let page = 0; page < maxPages; page++) {
      if (signal?.aborted) break
      if (matches.length >= maxResults) break

      const result = await this.searchArchive({
        query: '',
        with: withJid,
        max: 100,
        before: beforeCursor ?? '',
        // Every page repeats the span: RSM pages through one fixed result set.
        ...(start ? { start } : {}),
        ...(end ? { end } : {}),
      })

      session.assertCurrent()
      if (signal?.aborted) break
      isComplete = result.complete
      lastPage = result.page

      // Backward MAM pages arrive oldest first; consume newest first so a partial page can resume before its last read row.
      const newestFirst = [...result.messages].reverse()
      let partial = false
      for (const [index, msg] of newestFirst.entries()) {
        if (!msg.isRetracted && (msg.body || wordless) && (wordless || this.matchesQuery(msg.body ?? '', allTokens, parsed.phrases)) &&
          (!filter || filter(msg))) {
          matches.push(msg)
        }
        if (matches.length >= maxResults && index < newestFirst.length - 1) {
          lastPage = { ...result.page, first: msg.ownArchiveId ?? msg.stanzaId, firstIndex: undefined }
          isComplete = false
          partial = true
          break
        }
      }
      if (partial) break

      if (isComplete || !result.page.first || result.page.first === beforeCursor) {
        isComplete = true
        break
      }
      beforeCursor = result.page.first
      if (page + 1 < maxPages && matches.length < maxResults && !signal?.aborted) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      session.assertCurrent()
    }

    logInfo(`MAM paging search result: scanned to find ${matches.length} match(es), complete=${isComplete}`)
    session.assertCurrent()
    return { messages: matches, complete: isComplete, page: lastPage }
  }

  private filterReconciledSearchMessages<T extends Message | RoomMessage>(originalBodies: Array<string | undefined>, reconciled: T[], query: string): T[] {
    const parsed = parseSearchQuery(query)
    const tokens = [...new Set([...parsed.terms, ...parsed.phrases.flatMap(phrase => tokenize(phrase))])]
    return reconciled.filter((message, index) => !message.isRetracted && (query.trim().length === 0 || message.body === originalBodies[index] ||
      this.matchesQuery(message.body ?? '', tokens, parsed.phrases)))
  }

  /**
   * Check if a message body matches all query tokens and exact phrases.
   */
  private matchesQuery(body: string, queryTokens: string[], phrases: string[] = []): boolean {
    if (queryTokens.length === 0 && phrases.length === 0) return false
    const bodyLower = body.toLowerCase()
    const tokensMatch = queryTokens.every(token => bodyLower.includes(token))
    if (!tokensMatch) return false
    return phrases.every(phrase => bodyLower.includes(phrase))
  }

  /**
   * Fetch context messages around a target timestamp from MAM and store in cache.
   *
   * Used by SearchContextView when previewing MAM search results — the target
   * message may not be in the local cache yet.
   *
   * @param conversationId - Conversation JID
   * @param isRoom - Whether this is a MUC room
   * @param targetTimestamp - ISO 8601 timestamp of the target message
   * @param contextSize - Number of messages to fetch on each side (default 50)
   * @returns Messages around the target
   */
  async fetchContext(
    conversationId: string,
    isRoom: boolean,
    targetTimestamp: string,
    contextSize: number = 50
  ): Promise<{ messages: (Message | RoomMessage)[]; complete: boolean }> {
    const replayCurrent = isRoom ? this.captureRoomReplay() : () => false
    const session = this.captureQuery()
    // Fetch messages before and after the target timestamp
    const oneHourBefore = new Date(new Date(targetTimestamp).getTime() - 3600000).toISOString()

    // Bounded windowed forward query: its `complete` says nothing about
    // contiguity outside the [oneHourBefore, ...] window, so it must not
    // clear (or plant) a recorded gap — `preserveGapMarker` leaves it alone.
    if (isRoom) {
      const result = await this.queryRoomArchiveWithReplay({
        roomJid: conversationId,
        max: contextSize * 2,
        start: oneHourBefore,
        preserveGapMarker: true,
        // Bounded context fetch — one round-trip only, mirroring the 1:1
        // branch below: queryArchive doesn't opt into forward auto-pagination
        // here (no maxAutoPages passed), so it stops after its first page of
        // results too. Without this, queryRoomArchive's forward branch would
        // silently inherit its MAM_ROOM_FORWARD_MAX_PAGES (50-page) default.
        maxAutoPages: 1,
      }, replayCurrent)
      session.assertCurrent()
      return { messages: result.messages, complete: result.complete }
    } else {
      const result = await this.queryArchive({
        with: conversationId,
        max: contextSize * 2,
        start: oneHourBefore,
        end: new Date(new Date(targetTimestamp).getTime() + 3600000).toISOString(),
        preserveGapMarker: true,
      })
      session.assertCurrent()
      return { messages: result.messages, complete: result.complete }
    }
  }

  /**
   * Catch up conversation history backward from the oldest locally-cached message
   * until we reach (or pass) the target timestamp. Stores results in messageCache
   * and search index but NOT in the in-memory store.
   *
   * This fills the gap between locally-cached messages and a MAM search result,
   * ensuring the conversation history is continuous.
   *
   * @param conversationId - Conversation JID
   * @param isRoom - Whether this is a MUC room
   * @param targetTimestamp - ISO 8601 timestamp to catch up to
   * @param oldestCachedTimestamp - ISO 8601 timestamp of oldest locally-cached message (or undefined to start from now)
   */
  async catchUpToTimestamp(
    conversationId: string,
    isRoom: boolean,
    targetTimestamp: string,
    oldestCachedTimestamp?: string
  ): Promise<void> {
    const replayCurrent = isRoom ? this.captureRoomReplay() : () => false
    const session = this.captureQuery()
    const targetTime = new Date(targetTimestamp).getTime()
    const maxPages = 30 // Safety cap
    let roomBefore = ''

    logInfo(`MAM catch-up to ${targetTimestamp} for ${conversationId}`)

    for (let page = 0; page < maxPages; page++) {
      const endFilter = page === 0 && oldestCachedTimestamp
        ? oldestCachedTimestamp
        : undefined

      if (isRoom) {
        // This room backfill uses its RSM cursor and stops at the target below.
        // Unlike a detached date lookup, it does not bound the request with `end`.
        const result = await this.queryRoomArchiveWithReplay({
          roomJid: conversationId,
          max: 100,
          before: roomBefore,
        }, replayCurrent)
        session.assertCurrent()
        // Check if we've reached the target
        const oldestInPage = result.messages.length > 0
          ? result.messages[0].timestamp.getTime()
          : targetTime
        if (result.complete || oldestInPage <= targetTime || !result.page.first || result.page.first === roomBefore) break
        roomBefore = result.page.first
      } else {
        const result = await this.queryArchive({
          with: conversationId,
          max: 100,
          ...(endFilter ? { end: endFilter } : {}),
          before: '',
        })
        // Check if we've reached the target
        const oldestInPage = result.messages.length > 0
          ? result.messages[0].timestamp.getTime()
          : targetTime
        if (result.complete || oldestInPage <= targetTime) break
      }

      // Small delay between pages
      await new Promise(resolve => setTimeout(resolve, 100))
      session.assertCurrent()
    }

    logInfo(`MAM catch-up complete for ${conversationId}`)
  }

  /**
   * Refresh sidebar previews for all conversations by fetching the latest message.
   *
   * After being offline, the cached lastMessage may be stale (messages exchanged on
   * other devices). This method fetches `max=5` from MAM for each conversation to
   * update the sidebar preview without affecting the message history.
   *
   * The fetched messages are NOT stored in IndexedDB or the messages array - they
   * only update the `lastMessage` field for sidebar display. When the conversation
   * is opened, a full MAM fetch will retrieve the complete history.
   *
   * @param options - Optional configuration
   * @param options.concurrency - Maximum parallel requests (default: 3)
   */
  async refreshConversationPreviews(options: { concurrency?: number } = {}): Promise<void> {
    const session = this.captureQuery()
    const { concurrency = 3 } = options
    const conversations = this.deps.stores?.chat.getAllConversations() || []
    if (conversations.length === 0) return

    logInfo(`Preview refresh for ${conversations.length} conversation(s)`)

    this.deps.emitSDK('console:event', {
      message: `Refreshing previews for ${conversations.length} conversation(s)`,
      category: 'sm',
    })

    const conversationIds = conversations.map((c) => c.id)

    const endListUpdate = this.deps.stores?.connection?.beginUpdate?.(['messages'])
    await executeWithConcurrency(
      conversationIds,
      (conversationId) => session.isCurrent() ? this.fetchPreviewForConversation(conversationId) : Promise.resolve(),
      concurrency
    ).finally(() => endListUpdate?.())

    if (!session.isCurrent()) return
    logInfo(`Preview refresh complete for ${conversations.length} conversation(s)`)
  }

  /**
   * Refresh sidebar previews for archived conversations. The chat store
   * unarchives one whose refreshed preview is an incoming message newer than
   * its archive moment (docs/MAM_CATCHUP.md).
   *
   * This is meant to run periodically (e.g., once per day) to detect activity
   * in archived conversations that occurred on other clients while Fluux was
   * offline.
   *
   * @param options - Optional configuration
   * @param options.concurrency - Maximum parallel requests (default: 3)
   */
  async refreshArchivedConversationPreviews(options: { concurrency?: number } = {}): Promise<void> {
    const session = this.captureQuery()
    const { concurrency = 3 } = options
    const archivedConversations = this.deps.stores?.chat.getArchivedConversations?.() || []
    if (archivedConversations.length === 0) return

    this.deps.emitSDK('console:event', {
      message: `Checking ${archivedConversations.length} archived conversation(s) for new activity`,
      category: 'sm',
    })

    const conversationIds = archivedConversations.map((c) => c.id)

    const endListUpdate = this.deps.stores?.connection?.beginUpdate?.(['messages'])
    await executeWithConcurrency(
      conversationIds,
      (conversationId) => session.isCurrent() ? this.fetchPreviewForConversation(conversationId) : Promise.resolve(),
      concurrency
    ).finally(() => endListUpdate?.())
  }

  /**
   * Background catch-up for all non-archived conversations.
   *
   * After being offline, this fetches the full message history (not just previews)
   * for all conversations so messages are ready when the user opens them.
   *
   * Uses forward queries from the newest cached message, matching the proven
   * pattern from sideEffects' lazy MAM loading. Runs with low concurrency
   * to avoid overwhelming the server.
   *
   * @param options - Optional configuration
   * @param options.concurrency - Maximum parallel requests (default: 2)
   * @param options.exclude - Conversation ID to skip (e.g., the active conversation already handled by side effects)
   * @param options.sessionStartTime - Epoch ms of the current fresh session; forward cursor
   *   excludes messages received this session so a live message can't poison it (see Bug A).
   */
  async catchUpAllConversations(options: { concurrency?: number; exclude?: string | null; sessionStartTime?: number } = {}): Promise<void> {
    const { concurrency = 2, exclude, sessionStartTime } = options
    let conversations = this.deps.stores?.chat.getAllConversations() || []
    if (exclude) {
      conversations = conversations.filter((c) => c.id !== exclude)
    }
    if (conversations.length === 0) return

    logInfo(`Background catch-up for ${conversations.length} conversation(s)`)

    this.deps.emitSDK('console:event', {
      message: `Background catch-up for ${conversations.length} conversation(s)`,
      category: 'sm',
    })

    const endListUpdate = this.deps.stores?.connection?.beginUpdate?.(['messages'])
    await executeWithConcurrency(
      conversations,
      async (conv) => {
        const endUpdate = this.deps.stores?.connection?.beginUpdate?.([`chat:${conv.id}`, 'messages'])
        try {
          // Skip if disconnected (avoid queuing doomed queries)
          if (this.deps.stores?.connection.getStatus() !== 'online') return

          // Read the newest cached messages to compute a proper forward cursor — a
          // PURE read (peek) that does NOT populate the store. Background catch-up
          // runs for NON-active conversations; only the active one is resident in
          // RAM, and mergeMAMMessages persists results to IndexedDB. We still need
          // the cached messages (not just the persisted preview timestamp) so the
          // cursor lands on the newest PRE-session message and fills the whole gap.
          const cached = (await this.deps.stores?.chat.loadMessagesFromCache?.(conv.id, { limit: MAM_CACHE_LOAD_LIMIT, peek: true })) as Array<{ timestamp?: Date }> | undefined
          // `cached` (the pure peek read) is the cursor source; fall back to the
          // conversation's resident messages (empty for an evicted non-active
          // conversation in production) only when the cache read is empty —
          // mirroring the prior `|| conv.messages || []` chain.
          const messages = cached && cached.length > 0 ? cached : (conv.messages ?? [])
          await this.catchUpConversationHistory(conv.id, messages, { sessionStartTime, stitchReadPointer: true })
        } catch (_error) {
          // Silently ignore — individual failures shouldn't affect others
        } finally {
          endUpdate?.()
        }
      },
      concurrency
    ).finally(() => endListUpdate?.())

    logInfo(`Background catch-up for ${conversations.length} conversation(s) — complete`)
  }

  private trackEncryptedWalk(
    id: string, start: number, startId: string,
    { isConnectionCurrent, isAccountCurrent }: { isConnectionCurrent: () => boolean; isAccountCurrent: () => boolean },
  ): () => void {
    const walk = { start, startId, isConnectionCurrent, isAccountCurrent }
    this.encryptedWalks.set(id, walk)
    return () => {
      // A late completion must not retire a replacement walk. A dropped
      // transport leaves its cursor available to the next resumed session.
      if (this.encryptedWalks.get(id) === walk && isConnectionCurrent()) this.encryptedWalks.delete(id)
    }
  }

  clearInterruptedCatchUps(): void {
    this.encryptedWalks.clear()
  }

  /** After SM replay, retry only abandoned walks whose gap is still recorded. */
  resumeInterruptedCatchUps(): Promise<void> | undefined {
    if (!this.encryptedWalks.size) return
    const session = this.captureQuery()
    return executeWithConcurrency([...this.encryptedWalks], async ([id, walk]) => {
      if (!session.isCurrent() || this.encryptedWalks.get(id) !== walk || walk.isConnectionCurrent()) return
      this.encryptedWalks.delete(id)
      if (!walk.isAccountCurrent()) return
      const gaps = this.deps.stores?.chat.getConversationGaps?.(id)
      if (!gaps?.some(gap => gap.start === walk.start && gap.startId === walk.startId)) return
      const finish = this.trackEncryptedWalk(id, walk.start, walk.startId, session)
      try {
        await this.catchUpConversationHistory(id, [{ timestamp: new Date(walk.start), stanzaId: walk.startId }])
      } catch {
        // A failed chat must not prevent the others from recovering.
      } finally {
        finish()
      }
    }, 2)
  }

  shareChatReadContext(enqueue: (id: string) => void): () => void {
    this.enqueueChatReadContext = enqueue
    return () => { if (this.enqueueChatReadContext === enqueue) this.enqueueChatReadContext = undefined }
  }

  /**
   * Latest-first catch-up orchestrator for one 1:1 conversation, shared by the
   * active-conversation side effect and background sync.
   *
   * PHASE A — align to live: see the module's Loading Strategy and
   * docs/MAM_CATCHUP.md for catch-up and resident-window placement.
   *
   * PHASE B — grow to the read pointer (standalone, opt-in, background entities only):
   *   while the XEP-0490 pointer is unresolved, page BACKWARD from the window
   *   bottom. Backward growth keeps held history contiguous BY CONSTRUCTION
   *   (each page is adjacent to the window — no second hole can form), each
   *   merge shrinks the recorded seam (closeGapWithBackwardPage), and the page
   *   containing the pointer's own message resolves it (RSM `after` would
   *   never fetch its anchor). Resolution recomputes exact unread. Stops on:
   *   resolution, a live-edge descent reaching archive start (the unchanged
   *   pending marker is discarded and remembered for this session), missing
   *   cursor, or MAM_POINTER_STITCH_MAX_PAGES (deeper pointers converge across
   *   passes from the deeper cache). Archive start reached from a cache seed is
   *   inconclusive because the marker may still be inside the cached interval.
   *
   *   NOT run for the active entity: backward pages into its capped resident
   *   window would keep-oldest-evict the live edge under the user; the
   *   activation machinery (load-around + entry fold + spec §5 degrade) owns
   *   the active deep-pointer UX.
   *
   * Merges run synchronously inside each query's emit, so reading the pending
   * pointer between queries observes the previous merge's resolution — for
   * non-resident entities too (mergedForMarker override).
   */
  async catchUpConversationHistory(
    conversationId: string,
    messages: Array<{ timestamp?: Date; stanzaId?: string }>,
    options: { sessionStartTime?: number; stitchReadPointer?: boolean } = {},
  ): Promise<void> {
    const endUpdate = this.deps.stores?.connection?.beginUpdate?.([`chat:${conversationId}`, 'messages'])
    // Coverage and read context have different cursors. With store side effects attached,
    // marker-specific catch-up uses the same bounded operation as prefetch and opening.
    const enqueue = options.stitchReadPointer ? this.enqueueChatReadContext : undefined
    const session = this.captureQuery()
    const legacyPositions = new Set<string>()
    let finishWalk: (() => void) | undefined
    await this.runCatchUpHistory(messages, enqueue ? { ...options, stitchReadPointer: false } : options, {
      label: `...@${getDomain(conversationId) || '*'}`,
      getGaps: () => this.deps.stores?.chat.getConversationGaps?.(conversationId) ?? [],
      onEncryptedWalk: (start, startId) => {
        finishWalk = this.trackEncryptedWalk(conversationId, start, startId, session)
      },
      pendingAtBoundary: (id, timestamp) => messages.some(row =>
        row.stanzaId === id && row.timestamp?.getTime() === timestamp &&
        'encryptedPayload' in row && !!row.encryptedPayload),
      getCoverageBottomId: () => this.deps.stores?.chat.getConversationCoverage?.(conversationId)?.bottomId,
      getCoverageUnproven: () => this.deps.stores?.chat.getConversationCoverageUnproven?.(conversationId),
      getPendingStanzaId: () => this.deps.stores?.chat.getConversationPendingStanzaId?.(conversationId),
      markPendingPurged: (stanzaId) =>
        this.deps.stores?.chat.discardPurgedRemoteDisplayed?.(conversationId, stanzaId),
      resolvePendingFromCache: async () =>
        (await this.deps.stores?.chat.resolvePendingRemoteDisplayedFromCache?.(conversationId)) === true,
      lookUpArchivedMessage: (stanzaId) => this.lookUpArchivedMessage(conversationId, false, stanzaId),
      placeMarkerRow: async (stanzaId, row, positionOnly) => positionOnly
        ? this.deps.stores?.chat.placeRemoteDisplayedRow?.(conversationId, stanzaId, row as Message,
          () => session.isCurrent() && this.deps.stores?.chat.getConversationPendingStanzaId?.(conversationId) === stanzaId, positionOnly)
        : this.deps.stores?.chat.placeRemoteDisplayedRow?.(conversationId, stanzaId, row as Message),
      verifyCoverageBottom: async () =>
        (await this.deps.stores?.chat.verifyConversationCoverageBottom?.(conversationId)) === true,
      isActive: () => this.deps.stores?.chat.getActiveConversationId?.() === conversationId,
      probeCacheBottom: async () =>
        ((await this.deps.stores?.chat.loadMessagesFromCache(conversationId, {
          limit: MAM_POINTER_SEED_PROBE_LIMIT,
          peek: true,
          oldest: true,
        })) ?? []) as Array<{ timestamp?: Date; stanzaId?: string }>,
      hasVerifiedLegacyPosition: id => legacyPositions.has(id),
      assertSession: () => session.assertCurrent(),
      holdProbeRows: true,
      settleWrites: () => this.deps.stores?.chat.pendingArchiveWrite?.(conversationId),
      query: async (opts, walk) => {
        session.assertCurrent()
        const options = { with: conversationId, ...opts }
        if (walk) this.catchUpWalks.set(options, walk)
        const result = await this.queryArchive(options)
        if (result.verifiedLegacyMarker) legacyPositions.add(result.verifiedLegacyMarker)
        return result
      },
    }).finally(() => {
      finishWalk?.()
      endUpdate?.()
    })
    if (session.isCurrent()) await this.confirmArchivedSends(conversationId)
    if (session.isCurrent() && enqueue === this.enqueueChatReadContext) enqueue?.(conversationId)
  }

  /**
   * Discover new conversations from roster contacts.
   *
   * Roster contacts who sent messages while the user was offline won't have
   * a conversation entry in the store. This method queries MAM for each roster
   * contact that doesn't already have a conversation, creating conversation
   * entries for those with messages.
   *
   * Uses a preview-style query (max=5) to keep it lightweight — the full
   * catch-up will be handled by the next connection cycle or lazy loading
   * when the user opens the conversation.
   *
   * @param options - Optional configuration
   * @param options.concurrency - Maximum parallel requests (default: 2)
   * @returns `false` for an empty roster or when an offline check skips a
   *   pending contact; `true` otherwise, including when all contacts already
   *   have conversations. Individual query failures are best-effort and do
   *   not make the pass incomplete.
   */
  async discoverNewConversationsFromRoster(options: { concurrency?: number } = {}): Promise<boolean> {
    const { concurrency = 2 } = options
    const contacts = this.deps.stores?.roster.sortedContacts() || []
    if (contacts.length === 0) return false

    // Filter to contacts that don't already have a conversation (active or archived)
    const newContacts = contacts.filter(
      (contact) => !this.deps.stores?.chat.hasConversation(contact.jid)
    )
    if (newContacts.length === 0) return true
    let interrupted = false

    logInfo(`Roster discovery for ${newContacts.length} contact(s)`)

    this.deps.emitSDK('console:event', {
      message: `Discovering conversations for ${newContacts.length} roster contact(s)`,
      category: 'sm',
    })

    const endListUpdate = this.deps.stores?.connection?.beginUpdate?.(['messages'])
    await executeWithConcurrency(
      newContacts,
      async (contact) => {
        const endUpdate = this.deps.stores?.connection?.beginUpdate?.([`chat:${contact.jid}`, 'messages'])
        try {
          if (this.deps.stores?.connection.getStatus() !== 'online') {
            interrupted = true
            return
          }

          const result = await this.queryArchive({
            with: contact.jid,
            before: '',
            max: 5,
          })

          // Create conversation entity so it appears in the sidebar.
          // mergeMAMMessages (triggered by queryArchive's chat:mam-messages event)
          // already stored the messages but couldn't set lastMessage without an existing entity.
          if (result.messages.length > 0 && !this.deps.stores?.chat.hasConversation(contact.jid)) {
            const lastMsg = result.messages[result.messages.length - 1]
            this.deps.emitSDK('chat:conversation', {
              conversation: {
                id: contact.jid,
                name: contact.name || getLocalPart(contact.jid),
                type: 'chat' as const,
                unreadCount: 0,
                lastMessage: lastMsg,
              },
            })
          }
        } catch (_error) {
          // Silently ignore — individual failures shouldn't affect others
        } finally {
          endUpdate?.()
        }
      },
      concurrency
    ).finally(() => endListUpdate?.())

    logInfo(`Roster discovery complete for ${newContacts.length} contact(s)`)
    return !interrupted
  }

  /**
   * Forward catch-up for a single joined room (cache-aware, shared cursor policy).
   *
   * The caller owns room selection and fan-out (joined, MAM, non-Quick-Chat, not
   * the active room, confirmed join this session); `backgroundSync` runs the
   * fresh-session pass and the SM-resume seed on top of this.
   *
   * @param roomJid - Room JID to catch up
   * @param sessionStartTime - Epoch ms of the current session; forward cursor
   *   excludes messages received this session (see `selectCatchUpQuery`).
   */
  async catchUpRoom(roomJid: string, sessionStartTime?: number, replayCurrent = this.captureRoomReplay()): Promise<void> {
    const session = this.captureQuery()
    const endUpdate = this.deps.stores?.connection?.beginUpdate?.([`room:${roomJid}`, 'rooms'])
    try {
      if (this.deps.stores?.connection.getStatus() !== 'online') return

      // Read the newest cached messages to compute a proper forward cursor — a PURE
      // read (`peek`) that does NOT populate the store. Background catch-up runs only
      // for NON-active rooms (the active room is excluded), and the invariant is that
      // only the active room is resident in RAM; mergeRoomMAMMessages persists the
      // fetched history to IndexedDB. Without `peek`, every synced room would hold
      // ~MAM_CACHE_LOAD_LIMIT messages in RAM. We still need the cached messages (not
      // just the persisted preview timestamp) so the cursor lands on the newest
      // PRE-session message and the forward query fills the whole offline gap.
      const messages = (await this.deps.stores?.room.loadMessagesFromCache(roomJid, { limit: MAM_CACHE_LOAD_LIMIT, peek: true })) || []
      session.assertCurrent()
      await this.catchUpRoomHistory(roomJid, messages, { sessionStartTime, stitchReadPointer: true }, replayCurrent)
    } finally {
      endUpdate?.()
    }
  }

  /** Room twin of {@link catchUpConversationHistory} — same Phase A/B over queryRoomArchive. */
  async catchUpRoomHistory(
    roomJid: string,
    messages: Array<{ timestamp?: Date; stanzaId?: string }>,
    options: { sessionStartTime?: number; stitchReadPointer?: boolean; replayCurrent?: () => boolean } = {},
    replayCurrent = options.replayCurrent ?? this.captureRoomReplay(),
  ): Promise<void> {
    if (messages.length) void this.restorePeerMarkers(roomJid, replayCurrent).catch(() => {})
    const session = this.captureQuery()
    const endUpdate = this.deps.stores?.connection?.beginUpdate?.([`room:${roomJid}`, 'rooms'])
    await this.runCatchUpHistory(messages, options, {
      label: roomJid,
      getGaps: () => this.deps.stores?.room.getRoomGaps?.(roomJid) ?? [],
      getCoverageBottomId: () => this.deps.stores?.room.getRoomCoverage?.(roomJid)?.bottomId,
      getCoverageUnproven: () => this.deps.stores?.room.getRoomCoverageUnproven?.(roomJid),
      getPendingStanzaId: () => this.deps.stores?.room.getRoomPendingStanzaId?.(roomJid),
      markPendingPurged: (stanzaId) =>
        this.deps.stores?.room.discardPurgedRemoteDisplayed?.(roomJid, stanzaId),
      resolvePendingFromCache: async () =>
        (await this.deps.stores?.room.resolvePendingRemoteDisplayedFromCache?.(roomJid)) === true,
      lookUpArchivedMessage: (stanzaId) => this.lookUpArchivedMessage(roomJid, true, stanzaId),
      placeMarkerRow: async (stanzaId, row) =>
        this.deps.stores?.room.placeRemoteDisplayedRow?.(roomJid, stanzaId, row as RoomMessage),
      verifyCoverageBottom: async () =>
        (await this.deps.stores?.room.verifyRoomCoverageBottom?.(roomJid)) === true,
      isActive: () => this.deps.stores?.room.getActiveRoomJid() === roomJid,
      probeCacheBottom: async () =>
        ((await this.deps.stores?.room.loadMessagesFromCache(roomJid, {
          limit: MAM_POINTER_SEED_PROBE_LIMIT,
          peek: true,
          oldest: true,
        })) ?? []) as Array<{ timestamp?: Date; stanzaId?: string }>,
      assertSession: () => session.assertCurrent(),
      settleWrites: () => this.deps.stores?.room.pendingArchiveWrite?.(roomJid),
      query: (opts, walk) => {
        session.assertCurrent()
        const options = { roomJid, ...opts }
        if (walk) this.catchUpWalks.set(options, walk)
        return this.queryRoomArchiveWithReplay(options, replayCurrent)
      },
    }).finally(() => endUpdate?.())
  }

  /**
   * Shared Phase A/B catch-up core behind {@link catchUpConversationHistory}
   * and {@link catchUpRoomHistory} — the full behavioral contract is documented
   * on the chat adapter. The `io` seam carries the only per-entity differences:
   * store getters (gap seam, XEP-0490 pending pointer, active-entity check),
   * the true-cache-bottom probe, and the archive query transport.
   */
  private async runCatchUpHistory(
    messages: Array<{ timestamp?: Date; stanzaId?: string }>,
    options: { sessionStartTime?: number; stitchReadPointer?: boolean },
    io: {
      /** How log lines name the entity: a conversation by its domain only, a room by its JID. */
      label: string
      getGaps: () => GapList
      onEncryptedWalk?: (start: number, startId: string) => void
      pendingAtBoundary?: (id: string, timestamp: number) => boolean
      getCoverageBottomId: () => string | undefined
      getCoverageUnproven: () => boolean | undefined
      getPendingStanzaId: () => string | undefined
      /** Drop a marker proven absent or known to name a modification. */
      markPendingPurged: (stanzaId: string) => void
      hasVerifiedLegacyPosition?: (stanzaId: string) => boolean
      /** Order the pending marker against the message cache; resolves, once applied, to whether the cache holds it. */
      resolvePendingFromCache: () => Promise<boolean>
      lookUpArchivedMessage: (stanzaId: string) => Promise<ArchivedMessageLookup<Message | RoomMessage>>
      /** Order the pending marker against its archived row. Stores nothing. */
      placeMarkerRow: (stanzaId: string, row: Message | RoomMessage, positionOnly?: true) => Promise<void>
      /** Whether the coverage record's bottom is still cached (drops the record when not). */
      verifyCoverageBottom: () => Promise<boolean>
      isActive: () => boolean
      /** Throws when the account, connection or encryption manager changed since catch-up began. */
      assertSession: () => void
      /** A 1:1 probe keeps its rows unmerged until the walk resumes (retractions on later pages). */
      holdProbeRows?: boolean
      /** Resolves once the entity's pending archive writes finished, so recorded gaps match what is stored. */
      settleWrites?: () => Promise<unknown> | undefined
      probeCacheBottom: () => Promise<Array<{ timestamp?: Date; stanzaId?: string }>>
      query: (opts: {
        max: number
        before?: string
        after?: string
        start?: string
        maxAutoPages?: number
        walkOriginTs?: number
      }, walk?: CatchUpWalk) => Promise<{ complete: boolean; page: { first?: string; last?: string }; messages: Array<{ timestamp?: Date }>; degradedToFetchLatest?: boolean }>
    },
  ): Promise<void> {
    const { sessionStartTime, stitchReadPointer = false } = options
    // A single forward walk can cover several disjoint encrypted gaps.
    // Start at the oldest consecutive pending boundary below live. Stop
    // at ordinary history and keep the normal page budget and open-gap priority.
    const gaps = io.getGaps()
    let recoveryGap: GapList[number] | undefined
    for (let i = gaps.length - 1; i >= 0; i--) {
      const gap = gaps[i]
      if (!gap.startId || !gap.endId || gap.end === undefined ||
        !io.pendingAtBoundary?.(gap.endId, gap.end)) break
      recoveryGap = gap
    }
    if (recoveryGap?.startId) io.onEncryptedWalk?.(recoveryGap.start, recoveryGap.startId)
    const q = selectCatchUpQuery(messages, {
      sessionStartTime,
      resumeGap: findOpenGap(gaps) ?? recoveryGap,
    })
    const isForward = !!(q.start || q.after)
    const frozenProofTargetStanzaId = stitchReadPointer
      ? io.getPendingStanzaId()
      : undefined

    // Phase A — align to live, anchored on the COVERAGE pointer (id-exact
    // when available; `after` here is the local downloaded edge, never the
    // XEP-0490 read pointer).
    //
    // An open entity is on screen, so it probes ONE forward page; when that leaves a stretch
    // it shows the newest page before the rest of the walk, then resumes the same walk. The
    // newest page records its gap but keeps the coverage record: the resumed walk, not that
    // page, decides coverage, so the end state matches the walk-then-bail order.
    const openAtStart = isForward && io.isActive()
    const probe: CatchUpWalk = { hold: io.holdProbeRows }
    let resaveFetched = false
    let initial = await io.query({
      ...q,
      max: isForward ? MAM_CATCHUP_FORWARD_MAX : MAM_CATCHUP_BACKWARD_MAX,
      ...(isForward ? { maxAutoPages: openAtStart ? 1 : MAM_CATCHUP_FORWARD_BAIL_PAGES } : {}),
    }, openAtStart ? probe : undefined)
    if (openAtStart && !initial.complete && !initial.degradedToFetchLatest) {
      if (initial.page.last && q.walkOriginTs !== undefined) {
        // Each follow-up re-pins the session: a query ends by announcing it is done, and a
        // replacement session starting there would send the old cursor under its own name.
        io.assertSession()
        // The newest page goes out as soon as the probe returns: its seam starts at the held edge,
        // which is stored, so it needs nothing from the probe's write. It stores its whole page,
        // overlap with the probe's unsaved rows included, because the seam ends at its oldest row.
        try {
          await io.query({ max: MAM_CATCHUP_BACKWARD_MAX, before: '' }, { keepCoverage: { seamFloorTs: q.walkOriginTs, seamFloorId: q.after }, resaveFetched: true })
        } catch (error) {
          // The preview is optional: the walk below still catches up as it does on main.
          io.assertSession()
          if ((error as { name?: string })?.name === 'AbortError') throw error
        }
        io.assertSession()
        // A page's gap and coverage changes apply once its rows are stored, each guarded by the
        // state it was computed from: wait for the stores so the probe's late write cannot
        // invalidate the resumed walk's changes. The newest page's write may have failed, leaving
        // memory ahead of disk, so the pages that repeat its rows store them again.
        await io.settleWrites?.()
        resaveFetched = true
        io.assertSession()
        // The probe's last id is the resume cursor; the origin stays the held edge's so the
        // resumed pages still heal the gaps at or above it.
        initial = await io.query({
          after: initial.page.last,
          walkOriginTs: q.walkOriginTs,
          max: MAM_CATCHUP_FORWARD_MAX,
          maxAutoPages: MAM_CATCHUP_FORWARD_BAIL_PAGES - 1,
        }, { carry: probe.held ?? probe.out, resaveFetched })
      }
    }
    let windowBottom: string | undefined
    let windowBottomDescendedFromLiveEdge = false
    // Whether the query that established `windowBottom` reported complete:
    // true — i.e. it exhausted the archive rather than merely landing on an
    // intermediate page. Used below to skip a pointless Phase B walk.
    let windowBottomComplete = false
    if (initial.degradedToFetchLatest) {
      // Phase A's forward query hit a purged after-anchor (item-not-found)
      // and queryArchive/queryRoomArchive already retried it internally as a
      // before:'' fetch-latest — `initial` IS that fetch-latest page. Treat
      // it as the fetch-latest phase directly instead of issuing a second,
      // fully-deduped `before: ''` bail query.
      windowBottom = initial.page.first
      windowBottomDescendedFromLiveEdge = true
      windowBottomComplete = initial.complete
    } else if (isForward && !initial.complete) {
      const latest = await io.query({ max: MAM_CATCHUP_BACKWARD_MAX, before: '' }, resaveFetched ? { resaveFetched } : undefined)
      windowBottom = latest.page.first
      windowBottomDescendedFromLiveEdge = true
      windowBottomComplete = latest.complete
    } else if (!isForward) {
      windowBottom = initial.page.first
      windowBottomDescendedFromLiveEdge = true
      windowBottomComplete = initial.complete
    }
    // (forward && complete → contiguous to live over the cache; a pending
    // pointer, if any, lives in the cache and the activation machinery
    // resolves it — no backward growth needed.)

    /**
     * Terminal outcome for the pointer stitch: the archive answered and does
     * not hold the pending marker.
     *
     * ONLY the two archive-exhausting outcomes reach this. Running out of page
     * budget (`MAM_POINTER_STITCH_MAX_PAGES`), an `isActive()` bail and a
     * seedless pass all prove nothing — we merely stopped looking — and they
     * leave the marker pending so a later session retries it. Treating those as
     * absence would discard a real read position.
     */
    const concludePurged = (): void => {
      if (!frozenProofTargetStanzaId) return
      if (io.getPendingStanzaId() !== frozenProofTargetStanzaId || io.hasVerifiedLegacyPosition?.(frozenProofTargetStanzaId)) return
      io.markPendingPurged(frozenProofTargetStanzaId)
    }

    // Phase B — find the read pointer, cheapest place first: the cache, the
    // archive by id, the recorded gaps, then the history below what is held.
    // When the fetch-latest that established `windowBottom` already exhausted
    // the archive (complete: true), nothing older exists. Every query that can
    // set that flag is archive-exhausting — a `before: ''` fetch-latest, or a
    // forward query that degraded into one — and merges run synchronously
    // inside each query's emit. A verified legacy position is the exception:
    // its entry can be present without a row that can settle the marker.
    if (!stitchReadPointer) return
    const target = frozenProofTargetStanzaId
    if (!target || io.getPendingStanzaId() !== target) return
    const stillPending = (): boolean => io.getPendingStanzaId() === target
    let gapPages = 0
    let walkPages = 0
    let lookup: ArchivedMessageLookup<Message | RoomMessage>['kind'] | undefined

    /** Runs the search and names how it ended, for the one line logged below. */
    const search = async (): Promise<string> => {
      // A complete page can include an encrypted placeholder whose marker
      // must wait for decryption even though the archive walk is finished.
      if (windowBottomComplete) {
        if (await io.resolvePendingFromCache()) return 'found in the cache'
        if (!stillPending()) return 'resolved during the cache lookup'
        if (io.hasVerifiedLegacyPosition?.(target)) return 'verified legacy position left pending'
        concludePurged()
        return 'the latest page held the whole archive, marker discarded'
      }
      if (io.isActive()) return 'skipped, the entity is open'

      // A marker the cache holds is in held history, where no archive page can place it.
      if (await io.resolvePendingFromCache()) return 'found in the cache'
      if (!stillPending()) return 'resolved during the cache lookup'

      let budget = MAM_POINTER_STITCH_MAX_PAGES
      /**
       * Fill the recorded gap whose upper edge is `end` one forward page at a
       * time, each page resuming from the gap as the previous merge healed it.
       * Stops when the gap is gone, a page did not shrink it, `done()` holds, or
       * the page budget is spent.
       */
      const fillGap = async (end: number | undefined, done: () => boolean): Promise<void> => {
        let gap = io.getGaps().find((g) => g.end === end)
        while (gap && budget > 0 && !done() && !io.isActive()) {
          const q = selectCatchUpQuery([], { resumeGap: gap })
          budget--
          gapPages++
          await io.query({
            ...(q.after ? { after: q.after } : { start: q.start }),
            walkOriginTs: q.walkOriginTs,
            max: MAM_CATCHUP_FORWARD_MAX,
            maxAutoPages: 1,
          })
          const healed = io.getGaps().find((g) => g.end === end)
          gap = healed && healed.start !== gap.start ? healed : undefined
        }
      }

      const located = await io.lookUpArchivedMessage(target)
      lookup = located.kind
      if (!stillPending()) return 'resolved during the archive lookup'
      if (located.kind === 'absent' && io.hasVerifiedLegacyPosition?.(target)) return 'verified legacy position left pending'
      if (located.kind === 'absent' || (located.kind === 'found' && located.action)) {
        io.markPendingPurged(target)
        return 'marker discarded'
      }
      // The archive holds the marked entry but this client does not display it:
      // it is not gone, and no page can place it.
      const markerRow = located.kind === 'found' ? located.row ?? located.positionOnly : undefined
      if (located.kind === 'found' && (!markerRow || hasUnresolvedContent(markerRow))) {
        return 'entry not displayed by this client, marker left pending'
      }
      // The count needs every message after the marker. Once the archive said
      // where the marker is, the walk below descends to its timestamp from the
      // top of the hole holding it: the gap's upper edge, else the bottom of the
      // held history when the marker is older than all of it.
      const markerTs = located.kind === 'found' ? located.timestamp.getTime() : undefined
      let reachedMarker = false
      if (markerRow && markerTs !== undefined) {
        await io.placeMarkerRow(target, markerRow, located.kind === 'found' && located.positionOnly ? true : undefined)
        const holding = io.getGaps().find((g) => g.start < markerTs && (g.end === undefined || markerTs <= g.end))
        if (holding?.endId) windowBottom = holding.endId
        else if (holding && !windowBottom) {
          await fillGap(holding.end, () => false)
          return 'marker placed, gap holding it filled'
        }
      }
      const searching = (): boolean => markerTs === undefined ? stillPending() : !reachedMarker

      // The archive could not answer. A walk that descended from the live
      // edge is already crossing the newest gap from above; otherwise the
      // marker can be in any recorded gap, newest first, before it can be below
      // the held history.
      if (!windowBottom && located.kind === 'unknown') {
        const ends = io.getGaps().map((g) => g.end).reverse()
        for (const end of ends) {
          await fillGap(end, () => !stillPending())
          if (!stillPending()) return 'resolved by a gap fill'
          if (budget <= 0) return 'page budget spent filling gaps, marker left pending'
        }
      }

      // Cross-session convergence: Phase A can end forward-complete with no
      // fetch-latest (windowBottom unset) while the pointer is still pending.
      // Seed the backward cursor from the bottom of the contiguous history:
      // the recorded gap's proven upper edge, else the persisted coverage
      // record. Each pass then descends below all prior coverage, never
      // re-fetching cached pages, and a disjoint search/context island cannot
      // mis-seed the descent. The oldest cached row (and, without a cache, the
      // NEWEST-100 `messages` peek) is the fallback when neither exists.
      let seededFromCoverage = false
      if (!windowBottom) {
        const gapBottom = findNewestGap(io.getGaps())?.endId
        const coverageBottom = io.getCoverageBottomId()
        if (gapBottom || coverageBottom) {
          windowBottom = gapBottom ?? coverageBottom
          seededFromCoverage = !gapBottom
        } else if (!io.getCoverageUnproven()) {
          const bottom = await io.probeCacheBottom()
          windowBottom = bottom.find((m) => m.stanzaId)?.stanzaId
            ?? oldestMessageWithStanzaId(messages)?.stanzaId
        }
        // else: no gap edge AND coverage unproven → the cache bottom isn't provably
        // contiguous with live (a disjoint fetch-latest landed above held-below
        // history without anchoring a seam); leave windowBottom undefined so Phase B
        // no-ops this pass. A later fetch-latest that establishes a real boundary
        // lets the next pass descend.
      }

      /**
       * A walk that started at the coverage bottom reached the archive start.
       * That proves the marker absent only when nothing above the start can
       * hold it: the cache missed it, no gap is recorded, and the coverage
       * bottom is still cached, so the record still describes held messages.
       */
      const heldHistoryRuledOut = async (): Promise<boolean> =>
        seededFromCoverage && io.getGaps().length === 0 && !io.getCoverageUnproven() && await io.verifyCoverageBottom()

      const placed = markerTs === undefined ? '' : 'marker placed, '
      while (budget > 0) {
        // Re-check activity EVERY iteration, not just at dispatch: a walk is up
        // to MAM_POINTER_STITCH_MAX_PAGES RTTs, and once the entity is opened
        // its resident window is capped — further backward pages would
        // keep-oldest-evict the live edge under the user. The activation
        // machinery owns the active deep-pointer UX.
        if (io.isActive()) return `${placed}walk stopped, the entity was opened`
        if (!searching()) return markerTs === undefined ? 'resolved by the walk' : `${placed}walk reached it`
        if (!windowBottom) return `${placed}no place to start a walk, marker left pending`
        budget--
        walkPages++
        const res = await io.query({
          before: windowBottom,
          max: MAM_CATCHUP_FORWARD_MAX,
        })
        reachedMarker = markerTs !== undefined && res.messages.some((m) => m.timestamp && m.timestamp.getTime() <= markerTs)
        if (!res.page.first || res.page.first === windowBottom) return `${placed}walk cursor stopped advancing`
        if (res.complete) {
          if (markerTs === undefined && (windowBottomDescendedFromLiveEdge || await heldHistoryRuledOut())) {
            if (io.hasVerifiedLegacyPosition?.(target)) return 'verified legacy position left pending'
            concludePurged()
            return 'walk reached the archive start, marker discarded'
          }
          return markerTs === undefined
            ? 'walk reached the archive start without proof, marker left pending'
            : `${placed}walk reached the archive start`
        }
        windowBottom = res.page.first
      }
      return `${placed}page budget spent, marker left pending`
    }

    const outcome = await search()
    const pages = `${gapPages} gap page${gapPages === 1 ? '' : 's'}, ${walkPages} walk page${walkPages === 1 ? '' : 's'}`
    logInfo(lookup === undefined
      ? `Read marker search ${io.label}: ${outcome}`
      : `Read marker search ${io.label}: archive lookup ${lookup}, ${outcome} (${pages})`)
  }

  /**
   * Force a full MAM catch-up for all joined rooms over a given time window.
   *
   * Unlike `catchUpRoom()` which starts from the newest cached message,
   * this method queries from a fixed start date (default: 45 days ago) to
   * fill any gaps left by previous incomplete catch-ups. The store's merge
   * logic deduplicates messages that already exist.
   *
   * Manual recovery tool for repairing a local archive (sidebar "Catch up all
   * rooms"); expected to be removed once catch-up is proven reliable. The walk is
   * contiguous from the window start, so it heals the recorded gaps inside the
   * window — all of them once it reaches live — while gaps older than the window
   * stay recorded. It starts below the top of held history, so it never opens a
   * gap (`healGapsOnly`). The 45-day default covers a realistic "app closed for
   * ~a month" absence.
   *
   * @param options.days - Number of days to catch up (default: 45)
   * @param options.concurrency - Max concurrent MAM queries (default: 2)
   */
  async forceCatchUpAllRooms(options: { days?: number; concurrency?: number } = {}): Promise<void> {
    const replayCurrent = this.captureRoomReplay()
    const session = this.captureQuery()
    const { days = 45, concurrency = 2 } = options
    const joinedRooms = this.deps.stores?.room.joinedRooms() || []
    const mamRooms = joinedRooms.filter((r) => r.supportsMAM && !r.isQuickChat)
    if (mamRooms.length === 0) return

    const startTs = Date.now() - days * 86_400_000
    const start = new Date(startTs).toISOString()

    logInfo(`Force catch-up for ${mamRooms.length} room(s) from last ${days} days`)
    this.deps.emitSDK('console:event', {
      message: `Force catch-up for ${mamRooms.length} room(s) from last ${days} days`,
      category: 'sm',
    })

    await executeWithConcurrency(
      mamRooms,
      async (room) => {
        try {
          if (!session.isCurrent() || this.deps.stores?.connection.getStatus() !== 'online') return

          await this.queryRoomArchiveWithReplay({
            roomJid: room.jid,
            start,
            max: MAM_CATCHUP_FORWARD_MAX,
            maxAutoPages: MAM_ROOM_FORWARD_MAX_PAGES_MANUAL,
            walkOriginTs: startTs,
            healGapsOnly: true,
          }, replayCurrent)
        } catch (_error) {
          // Silently ignore — individual failures shouldn't affect others
        }
      },
      concurrency
    )

    logInfo(`Force catch-up for ${mamRooms.length} room(s) — complete`)
  }

  /**
   * Fetch the latest message for a single conversation (preview only).
   * Updates lastMessage without affecting message history.
   *
   * @param conversationId - The bare JID of the conversation
   */
  private async fetchPreviewForConversation(conversationId: string): Promise<void> {
    const session = this.captureQuery()
    const endUpdate = this.deps.stores?.connection?.beginUpdate?.(['messages'])
    try {
      const queryId = `preview_${generateUUID()}`

      // Build form fields with 'with' filter for 1:1 conversations
      const formFields: Element[] = [
        xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_MAM)),
        xml('field', { var: 'with' }, xml('value', {}, conversationId)),
      ]

      // Query with max=5 to find a displayable message (reactions/corrections are skipped)
      // This handles the case where recent messages are modifications that can't be previewed
      const iq = this.buildMAMQuery(queryId, formFields, 5, '')

      // Buffer raw entries and decrypt each BEFORE parsing (mirrors the
      // catch-up drain loop). Parsing an encrypted entry without decrypting
      // first surfaces the sender's cleartext XEP-0380/0428 fallback body
      // (e.g. "[OpenPGP-encrypted message]") as the sidebar preview — and for
      // our own sent messages that never self-heals via the deferred-decrypt
      // path (the local echo carries no stashed encryptedPayload), so the
      // preview stayed stuck on the fallback until the conversation was opened.
      const rawEntries: RawArchiveEntry[] = []
      const collectMessage = this.createMessageCollector(queryId, undefined, entry => rawEntries.push(entry))

      // Use the collector registry if available, otherwise fall back to direct listeners
      let unregister: () => void
      if (this.deps.registerMAMCollector) {
        unregister = this.deps.registerMAMCollector(queryId, collectMessage)
      } else {
        const xmpp = this.deps.getXmpp()
        xmpp?.on('stanza', collectMessage)
        unregister = () => xmpp?.removeListener('stanza', collectMessage)
      }

      try {
        const response = await this.deps.sendIQ(iq)
        session.assertCurrent()

        let latestMessage: Message | null = null
        for (const { forwarded, messageEl, archiveId, roomPrivate } of rawEntries) {
          if (roomPrivate) continue
          const forwardedTimestamp = this.extractForwardedTimestamp(forwarded)
          await this.decryptArchiveEntryIfNeeded(messageEl, conversationId, 'chat', forwardedTimestamp, archiveId)
          session.assertCurrent()
          const msg = this.parseArchiveMessage(forwarded, conversationId, archiveId)
          const visible = msg && this.filterLegacyChatReplays([msg])
          if (msg && (!visible || (await visible).length)) latestMessage = msg
        }

        const message = latestMessage
        session.assertCurrent()
        if (response && message) {
          // Update only the lastMessage preview, not the message history
          this.deps.stores?.chat.updateLastMessagePreview(conversationId, message)
        }
      } finally {
        unregister()
      }
    } catch (_error) {
      // Silently ignore errors - preview refresh is best-effort
      // Individual conversation failures shouldn't affect others
    } finally {
      endUpdate?.()
    }
  }

  /**
   * Refresh sidebar previews for all joined rooms by fetching the latest message.
   *
   * After being offline or auto-joining rooms, the lastMessage preview may be stale.
   * This method fetches `max=1` from MAM for each room that supports MAM to update
   * the sidebar preview without affecting the message history.
   *
   * @param options - Optional configuration
   * @param options.concurrency - Maximum parallel requests (default: 3)
   */
  async refreshRoomPreviews(options: { concurrency?: number } = {}): Promise<void> {
    const replayCurrent = this.captureRoomReplay()
    const session = this.captureQuery()
    const { concurrency = 3 } = options
    // Get all joined rooms (skip QuickChat rooms)
    const joinedRooms = this.deps.stores?.room.joinedRooms() || []
    const nonQuickChatRooms = joinedRooms.filter((r) => !r.isQuickChat)
    if (nonQuickChatRooms.length === 0) return

    // Separate rooms by MAM support
    const mamRooms = nonQuickChatRooms.filter((r) => r.supportsMAM)
    const nonMamRooms = nonQuickChatRooms.filter((r) => !r.supportsMAM)

    this.deps.emitSDK('console:event', {
      message: `Refreshing previews for ${mamRooms.length} MAM room(s), ${nonMamRooms.length} non-MAM room(s)`,
      category: 'sm',
    })

    const endListUpdate = this.deps.stores?.connection?.beginUpdate?.(['rooms'])
    try {
      // For MAM rooms: fetch preview via MAM query
      const mamRoomJids = mamRooms.map((r) => r.jid)
      await executeWithConcurrency(
        mamRoomJids,
        (roomJid) => session.isCurrent() ? this.fetchPreviewForRoom(roomJid, replayCurrent) : Promise.resolve(),
        concurrency
      )

      // For non-MAM rooms: load preview from cache to populate lastMessage
      // This only updates lastMessage without modifying the messages array
      for (const room of nonMamRooms) {
        if (!session.isCurrent()) return
        if (!room.lastMessage) {
          await this.deps.stores?.room.loadPreviewFromCache(room.jid)
        }
      }
    } finally {
      endListUpdate?.()
    }
  }

  /**
   * Fetch the latest message for a single room (preview only).
   * Updates lastMessage without affecting message history.
   *
   * This is called automatically when a room is successfully joined
   * to populate the sidebar preview immediately.
   *
   * @param roomJid - The bare JID of the room
   */
  async fetchPreviewForRoom(roomJid: string, replayCurrent?: () => boolean): Promise<void> {
    const session = this.captureQuery()
    const watermarkCurrent = replayCurrent ?? this.captureRoomReplay()
    const endUpdate = this.deps.stores?.connection?.beginUpdate?.(['rooms'])
    try {
      // Cache-first: try loading preview from IndexedDB before making a network query.
      // The delayed background room catch-up will correct the preview later if stale.
      const cached = await this.deps.stores?.room.loadPreviewFromCache(roomJid)
      session.assertCurrent()
      if (cached) {
        void this.restorePeerMarkers(roomJid, watermarkCurrent).catch(() => {})
        return
      }

      const queryId = `preview_${generateUUID()}`

      // Room MAM doesn't need a 'with' filter
      const formFields: Element[] = [
        xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_MAM)),
      ]

      // Query with max=30 to find a displayable message (reactions/corrections/markers are skipped)
      // High-traffic rooms may have many non-displayable messages (reactions, read markers, etc.)
      // so we request more to increase the chance of finding a message with actual body text
      const iq = this.buildMAMQuery(queryId, formFields, 30, '', roomJid)

      const room = this.deps.stores?.room.getRoom(roomJid)
      const me = roomSelf(room)
      const rawEntries: RawArchiveEntry[] = []
      const collectMessage = this.createMessageCollector(queryId, roomJid, entry => rawEntries.push(entry))

      // Use the collector registry if available, otherwise fall back to direct listeners
      let unregister: () => void
      if (this.deps.registerMAMCollector) {
        unregister = this.deps.registerMAMCollector(queryId, collectMessage)
      } else {
        const xmpp = this.deps.getXmpp()
        xmpp?.on('stanza', collectMessage)
        unregister = () => xmpp?.removeListener('stanza', collectMessage)
      }

      try {
        const response = await this.deps.sendIQ(iq)
        session.assertCurrent()
        if (!response) return
        const messages = await this.resolveRoomArchiveEntries(rawEntries, roomJid, me, watermarkCurrent)
        session.assertCurrent()
        const latestMessage = messages.at(-1)
        if (latestMessage) this.deps.stores?.room.updateLastMessagePreview(roomJid, latestMessage)
      } finally {
        unregister()
      }
    } catch (_error) {
      // Silently ignore errors - preview refresh is best-effort
    } finally {
      endUpdate?.()
    }
  }

  // --- Private Helpers ---

  /**
   * Build MAM query IQ stanza with RSM pagination.
   *
   * @param queryId - Unique query identifier
   * @param formFields - Data form fields for filtering
   * @param max - Maximum results to return
   * @param before - RSM cursor for backward pagination (empty = latest, ID = before that ID)
   * @param toJid - Optional JID to send query to (for room MAM)
   * @param after - RSM cursor for forward pagination (get messages after this ID)
   */
  private buildMAMQuery(
    queryId: string,
    formFields: Element[],
    max: number,
    before?: string,
    toJid?: string,
    after?: string
  ): Element {
    const rsmChildren: Element[] = [xml('max', {}, String(max))]

    // RSM pagination: before and after are mutually exclusive
    if (after) {
      // Forward pagination: get messages after this ID
      rsmChildren.push(xml('after', {}, after))
    } else if (before === '') {
      // Empty before = get latest messages (backward from end)
      rsmChildren.push(xml('before', {}))
    } else if (before) {
      // Backward pagination: get messages before this ID
      rsmChildren.push(xml('before', {}, before))
    }

    const iqAttrs: Record<string, string> = { type: 'set', id: queryId }
    if (toJid) {
      iqAttrs.to = toJid
    }

    return xml(
      'iq',
      iqAttrs,
      xml(
        'query',
        { xmlns: NS_MAM, queryid: queryId },
        // A query with no filter is plain RSM paging over the whole archive; it needs no form.
        ...(formFields.length > 0 ? [xml('x', { xmlns: NS_DATA_FORMS, type: 'submit' }, ...formFields)] : []),
        xml('set', { xmlns: NS_RSM }, ...rsmChildren)
      )
    )
  }

  /**
   * Create a stanza collector function that processes MAM result messages.
   */
  private createMessageCollector(
    queryId: string,
    /** The room JID when a room archive was queried; undefined for the account's own archive. */
    archiveJid: string | undefined,
    onMessage: (entry: RawArchiveEntry) => void
  ): (stanza: Element) => void {
    const session = this.captureQuery()
    return (stanza: Element) => {
      if (!session.isCurrent()) return
      // Skip error stanzas - server may return error with stale MAM result inside
      if (stanza.attrs.type === 'error') return

      const result = stanza.getChild('result', NS_MAM)
      if (!result || result.attrs.queryid !== queryId) return
      // XEP-0313: results come from the archive that was queried. A matching query id is
      // not enough, since any contact can name one; only the archive's own address counts.
      if (!this.isFromQueriedArchive(stanza.attrs.from, archiveJid)) return

      const forwarded = result.getChild('forwarded', NS_FORWARD)
      if (!forwarded) return

      const messageEl = forwarded.getChild('message')
      if (!messageEl) return

      // Keep private rows as archive positions, not as chat content or signals.
      // An exact lookup can need a private row as another row's predecessor.
      const roomPrivate = archiveJid === undefined && this.isArchivedRoomPrivateMessage(messageEl)
      const archiveId = result.attrs.id
      if (!roomPrivate) this.correctionReceipts.observe(messageEl, true, archiveId)
      onMessage({ forwarded, messageEl, archiveId, roomPrivate })
    }
  }

  private isArchivedRoomPrivateMessage(message: Element): boolean {
    const { from, to, type } = message.attrs
    if (!from || (type || 'chat') !== 'chat') return false
    const ownBare = getBareJid(this.deps.getCurrentJid() ?? '').toLowerCase()
    const peer = getBareJid(from).toLowerCase() === ownBare ? to : from
    if (!peer || !getResource(peer)) return false
    // A room need not still be joined when history is read. Some servers or
    // older clients omit the MUC marker; recognize a known room's occupant too.
    return !!message.getChild('x', NS_MUC_USER) || this.isKnownRoomAddress(getBareJid(peer))
  }

  /**
   * Whether a MAM result's sender is the archive that was queried. A stanza with no `from` comes from
   * the account's own server (a contact's stanza always carries its address), so it is accepted.
   */
  private isFromQueriedArchive(from: string | undefined, archiveJid: string | undefined): boolean {
    if (!from) return true
    // JIDs compare case-insensitively: the server's session address is lowercase even when the
    // login was typed with capitals. A sender with no resource equals its bare JID.
    const own = this.deps.getCurrentJid()
    const expected = archiveJid ?? (own ? getBareJid(own) : undefined)
    return !!expected && from.toLowerCase() === expected.toLowerCase()
  }

  /**
   * Extract the XEP-0203 delay timestamp from a MAM <forwarded> wrapper.
   * Returns undefined if no delay stamp is present.
   */
  private extractForwardedTimestamp(forwarded: Element): Date | undefined {
    return delayStamp(forwarded.getChild('delay', NS_DELAY))
  }

  /** Collect modifications instead of treating them as standalone messages. */
  private collectRoomModeration(
    messageEl: Element,
    modifications: MAMModifications,
    expectedStanzaIdBy?: string,
    archiveId?: string,
  ): boolean | undefined {
    const from = messageEl.attrs.from
    if (!from) return undefined
    const moderation = parseModerationSignal(messageEl)
    if (moderation) {
      if (messageEl.attrs.type === 'groupchat' && from === expectedStanzaIdBy && !getResource(from)) {
        modifications.retractions.push({ ...moderation, from })
      }
      return true
    }

    const tombstone = parseModerationTombstone(messageEl)
    if (tombstone) {
      if (messageEl.attrs.type === 'groupchat' && expectedStanzaIdBy && getBareJid(from) === expectedStanzaIdBy) {
        const targetId = parseArchiveStanzaId(messageEl, expectedStanzaIdBy) ?? archiveId
        if (targetId) modifications.retractions.push({
          targetId, from: expectedStanzaIdBy, moderation: tombstone, retractedAt: tombstone.retractedAt,
        })
      }
      return false
    }

    return undefined
  }

  private collectModification(
    messageEl: Element,
    modifications: MAMModifications,
    normalizeFrom: (from: string) => string,
    delayEl?: Element,
    expectedStanzaIdBy?: string,
    archiveId?: string,
    journaled = false,
  ): boolean {
    const from = messageEl.attrs.from
    if (!from) return false
    const timestamp = delayStamp(delayEl)

    const moderation = this.collectRoomModeration(messageEl, modifications, expectedStanzaIdBy, archiveId)
    if (moderation !== undefined) return moderation

    // Retraction
    const retraction = parseRetractionSignal(messageEl)
    if (retraction?.targetId) {
      modifications.retractions.push({
        targetId: retraction.targetId,
        from: normalizeFrom(from),
        ...signalAuthentication(readStashedSecurityContext(messageEl)),
        occupantId: messageEl.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id,
      })
      return true
    }

    // Correction
    const correction = parseCorrectionSignal(messageEl)
    if (correction?.targetId) {
      const bodyText = messageEl.getChildText('body')
      if (bodyText) {
        // Capture the correction stanza's own stanza-id so replies referencing
        // the corrected version's archive entry can resolve to the original message.
        // XEP-0359: prefer the id stamped by the queried archive (own bare JID
        // for 1:1, room JID for MUC) so it is a valid cross-client reference.
        const correctionStanzaId = parseStanzaId(messageEl, expectedStanzaIdBy) || archiveId
        const revisionStanzaId = parseArchiveStanzaId(messageEl, expectedStanzaIdBy) || archiveId
        const authoredAt = readStashedAuthoredAt(messageEl)
        modifications.corrections.push({
          targetId: correction.targetId,
          from: normalizeFrom(from),
          occupantId: messageEl.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id,
          body: bodyText,
          messageEl,
          correctionStanzaId,
          revisionStanzaId,
          ...(delayEl && { delayEl }),
          ...(authoredAt && { authoredAt }),
        })
      }
      return true
    }

    // Fastening (link preview)
    const applyToEl = messageEl.getChild('apply-to', NS_FASTEN)
    if (applyToEl?.attrs.id) {
      modifications.fastenings.push({ targetId: applyToEl.attrs.id, applyToEl,
        ...signalAuthentication(readStashedSecurityContext(messageEl)) })
      return true
    }

    // Reactions (XEP-0444)
    const reactions = parseReactionsSignal(messageEl)
    if (reactions?.targetId) {
      if (journaled) return true
      modifications.reactions.push({
        targetId: reactions.targetId,
        ...(messageEl.attrs.type !== 'groupchat' ? {
          conversationId: getBareJid(from) === getBareJid(this.deps.getCurrentJid() ?? '')
            ? getBareJid(messageEl.attrs.to ?? '') : getBareJid(from),
        } : {}),
        from: normalizeFrom(from),
        ...signalAuthentication(readStashedSecurityContext(messageEl)),
        emojis: reactions.emojis,
        ...(timestamp && { timestamp }),
      })
      return true
    }

    return false
  }

  /**
   * The one target an in-page modification names, through the shared ladder.
   *
   * A page is a single conversation's slice, so the room scoping that separates
   * archives lives in the durable keys rather than here. The caller names the tier
   * order because destructive and non-destructive modifications have different
   * trust requirements.
   *
   * `isAuthor` gates the destructive tiers. A non-authoritative match is a
   * candidate, not proof: after a nick reassignment two occupants share room, nick
   * and client id, so an unauthorized candidate is left for the store to resolve
   * against a wider set rather than consumed here.
   */
  private resolveModificationTarget<T extends Message | RoomMessage>(
    messages: T[],
    targetId: string,
    policy: ResolutionPolicy,
    isAuthor?: (message: T) => boolean
  ): T | undefined {
    const resolution = resolveMessageReference(messages, targetId, policy)
    if (!resolution) return undefined
    if (!isAuthor) return resolution.candidates[0]?.message
    const authored = resolution.candidates.find(({ message }) => isAuthor(message))
    if (authored) return authored.message
    // An authoritative tier names one logical message: an author mismatch there is
    // a rejected modification, not an unresolved one, and must not be replayed
    // against the store.
    return resolution.authoritative ? resolution.candidates[0].message : undefined
  }

  private resolveCorrectionReferenceTarget<T extends Message | RoomMessage>(
    messages: T[], references: CorrectionReferences, actor: MessageActor, isAuthor: (message: T, actor: MessageActor) => boolean,
  ): T | undefined {
    const identity = references.identity
    const matches = messages.filter(message => isAuthor(message, actor) &&
      identity.roomJid === ('roomJid' in message ? message.roomJid : undefined) &&
      identity.conversationId === ('conversationId' in message ? message.conversationId : undefined) &&
      !archiveIdentityConflict(message, identity) &&
      sameLogicalMessage('roomJid' in message ? roomScope(message.roomJid) : CHAT_SCOPE, message, identity))
    return matches.length === 1 ? matches[0] : undefined
  }

  /**
   * What a room page's reference names among the page, the room's resident window and its saved history
   * together ({@link resolveRoomReference}), or null when the saved history cannot be read. A page with
   * no match reads nothing, leaving the reference to the store; a page match at the archive ID names
   * one message by itself.
   */
  private async roomReference<T extends Message | RoomMessage>(
    messages: T[], reference: string, use: RoomReferenceUse, isAuthor?: (row: RoomMessage) => boolean,
  ): Promise<RoomReferenceResolution<RoomMessage> | null> {
    const page = roomReferenceCandidates(messages.filter(message => message.type === 'groupchat') as RoomMessage[], reference, use)
    const settled = resolveRoomReference(page, { isAuthor })
    if (page.length === 0 || settled.rung === 0) return settled
    const roomJid = page[0].row.roomJid
    const saved = await this.deps.stores?.room.getReferenceCandidates?.(roomJid, reference)
    if (saved === null) return null
    const resident = this.deps.stores?.room.getAllRoomMessages().find(entry => entry.jid === roomJid)?.messages ?? []
    const tiers = new Map(saved?.map(entry => [entry.row, entry.tiers]))
    return resolveRoomReference([...page, ...roomReferenceCandidates(resident, reference, use),
      ...roomReferenceCandidates(saved?.map(entry => entry.row) ?? [], reference, use, row => tiers.get(row) ?? [])], { isAuthor })
  }

  private async applyModifications<T extends Message | RoomMessage>(
    messages: T[],
    modifications: MAMModifications,
    isAuthor: (msg: T, actor: MessageActor) => boolean,
    normalizeReactor?: (from: string) => string,
    archiveOrder = new Map<string, Set<CorrectionOrderGroup>>(),
    lookupReferences?: (targetId: string, actor: MessageActor, messageEl: Element) => Promise<CorrectionReferences | null | undefined> | undefined,
  ): Promise<UnresolvedModifications> {
    const session = this.captureQuery()
    const unresolved: UnresolvedModifications = {
      retractions: [],
      corrections: [],
      fastenings: [],
      reactions: [],
    }

    // Apply corrections
    for (const correction of modifications.corrections) {
      const actor: MessageActor = { actorJid: correction.from, actorOccupantId: correction.occupantId }
      // Corrections accept the sender's XEP-0359 identity claim only when the same author owns the target.
      const resolution = resolveMessageReference(messages, correction.targetId, 'archive-first')
      const candidates = resolution?.candidates.filter(({ message }) => isAuthor(message, actor)) ?? []
      let target: T | undefined = candidates[0]?.message
      if (!target && resolution?.authoritative) continue
      const resolved = target ? candidates.length === 1 ? correctionReferences(target) : null
        : await lookupReferences?.(correction.targetId, actor, correction.messageEl)
      session.assertCurrent()
      if (!target && resolved) target = this.resolveCorrectionReferenceTarget(messages, resolved, actor, isAuthor)
      const data = this.correctionUpdates(target, correction)
      const revision = data.correctionRevision
      const author = correction.occupantId ? [getBareJid(correction.from), correction.occupantId] : correction.from
      const keys = resolved === null ? [] : (resolved?.references ?? [correction.targetId]).map(reference => JSON.stringify([reference, author]))
      const groups = [...new Set(keys.flatMap(key => [...(archiveOrder.get(key) ?? [])]))].filter(group => {
        if (!resolved || !group.identity) return true
        return !archiveIdentityConflict(resolved.identity, group.identity) &&
          !occupantConflict(resolved.identity, group.identity) &&
          resolved.identity.roomJid === group.identity.roomJid &&
          resolved.identity.conversationId === group.identity.conversationId
      })
      const group = groups.length === 1 ? groups[0] : undefined
      const previous = group?.revision
      if (revision && resolved !== null) {
        if (previous && revision.archiveTimestamp !== undefined && revision.archiveTimestamp === previous.archiveTimestamp &&
            !sameCorrection({ correctionRevision: revision }, { correctionRevision: previous })) {
          correction.archivePredecessor = previous
          Object.assign(revision, withCorrectionPredecessor(revision, previous))
        }
        for (const reference of [correction.correctionStanzaId, correction.revisionStanzaId]) {
          if (reference) keys.push(JSON.stringify([reference, author]))
        }
        const ordered: CorrectionOrderGroup = group ?? { revision }
        ordered.revision = revision
        if (resolved) ordered.identity = {
          ...resolved.identity,
          stanzaId: resolved.identity.stanzaId ?? ordered.identity?.stanzaId,
          originId: resolved.identity.originId ?? ordered.identity?.originId,
          occupantId: resolved.identity.occupantId ?? ordered.identity?.occupantId,
        }
        for (const key of keys) {
          const matches = archiveOrder.get(key) ?? new Set<CorrectionOrderGroup>()
          matches.add(ordered)
          archiveOrder.set(key, matches)
        }
      }
      if (target) {
        const updates = resolveCorrectionUpdates(target, data)
        if (updates) Object.assign(target, updates)
        unresolved.corrections.push(correction)
      } else if (!target) {
        unresolved.corrections.push(correction)
      }
    }

    // Apply retractions
    for (const retraction of modifications.retractions) {
      if (retraction.moderation) {
        const target = messages.find(message => message.type === 'groupchat' &&
          message.roomJid === retraction.from && message.stanzaId === retraction.targetId)
        if (target) Object.assign(target, { isRetracted: true, retractedAt: retraction.retractedAt ?? new Date(), ...retraction.moderation })
        unresolved.retractions.push(retraction)
        continue
      }
      const actor: MessageActor = { actorJid: retraction.from, actorOccupantId: retraction.occupantId, unauthenticated: retraction.unauthenticated }
      if (messages.some(message => message.type === 'groupchat')) {
        // A room retraction deletes a page, resident or saved row only when the page, the window and the
        // saved history together name it by the archive ID the room gave it or one of its edits: a row on
        // another page may answer to a client or origin ID too, and the message whose archive ID it names
        // may be on a later page. One decided only below the archive ID goes to the store, which takes it
        // only at the archive ID; one that names no single message at the archive ID is applied to nothing.
        const resolution = await this.roomReference(messages, retraction.targetId, 'retraction', row => isAuthor(row as T, actor))
        session.assertCurrent()
        const archived = resolution?.rung !== undefined && isRoomArchiveRung('retraction', resolution.rung)
        if (resolution?.status === 'unique' && archived) {
          if (messages.includes(resolution.row as T)) Object.assign(resolution.row, applyRetraction(true))
          unresolved.retractions.push({ ...retraction, roomTarget: resolution.row })
        } else if (!archived) {
          unresolved.retractions.push(retraction)
        }
        continue
      }
      // Retractions accept explicit XEP-0359 identity claims, with authorship gating the destructive match.
      const target = this.resolveModificationTarget(messages, retraction.targetId, 'archive-first', (m) => isAuthor(m, actor))
      if (target) {
        const retractionData = applyRetraction(isAuthor(target, actor))
        if (retractionData) {
          target.isRetracted = retractionData.isRetracted
          target.retractedAt = retractionData.retractedAt
          unresolved.retractions.push(retraction)
        }
      } else {
        unresolved.retractions.push(retraction)
      }
    }

    // Apply link previews from fastenings
    for (const fastening of modifications.fastenings) {
      // A sender-controlled origin-id must not shadow a real client or archive id for non-destructive metadata.
      const target = this.resolveModificationTarget(messages, fastening.targetId, 'client-id-first')
      if (target) {
        if (target.type === 'chat' && refusesUnauthenticatedPreview(target, fastening)) continue
        const linkPreview = parseOgpFastening(fastening.applyToEl)
        if (linkPreview) {
          target.linkPreview = linkPreview
        }
      } else {
        unresolved.fastenings.push(fastening)
      }
    }

    // Apply reactions (XEP-0444)
    // Reactions replace the user's previous reactions on the same message
    for (const reaction of modifications.reactions) {
      // A sender-controlled origin-id must not shadow a real client or archive id for reactions.
      const canonical = reaction.conversationId
        ? await this.deps.stores?.chat.resolveReactionTarget?.(reaction.conversationId, reaction.targetId) : undefined
      session.assertCurrent()
      const room = canonical || reaction.conversationId ? undefined : await this.roomReference(messages, reaction.targetId, 'reaction')
      const target = canonical
        ? messages.find(message => message.type === 'chat' && !chatArchiveConflict(message, canonical) && sameChatMessage(message, canonical))
        : reaction.conversationId ? this.resolveModificationTarget(messages, reaction.targetId, 'client-id-first')
          : room?.status === 'unique' ? room.row as unknown as T : room?.status === 'none' ? undefined : null
      session.assertCurrent()
      if (target === null) continue
      if (target && !messages.includes(target)) {
        unresolved.reactions.push({ ...reaction, roomTarget: target as RoomMessage })
        continue
      }
      const named = canonical ?? (target?.type === 'chat' ? target : undefined)
      if (named && refusesUnauthenticatedSignal(named, { actorJid: reaction.from, unauthenticated: reaction.unauthenticated })) continue
      if (reaction.conversationId) {
        unresolved.reactions.push({ ...reaction, ...(named && { target: named }) })
      }
      if (target) {
        // Normalize reactor identifier (e.g., extract nick from full MUC JID)
        // to stay consistent with how the store identifies reactors for live reactions
        const reactorId = normalizeReactor ? normalizeReactor(reaction.from) : reaction.from
        if (target.type === 'chat') {
          Object.assign(target, reactionUpdate(target as StoredMessage, reactorId, reaction.emojis,
            reaction.timestamp?.getTime() ?? 0))
          continue
        }

        // Initialize reactions object if not present
        if (!target.reactions) {
          target.reactions = {}
        }

        // Remove this user from all existing reactions on this message
        for (const emoji of Object.keys(target.reactions)) {
          target.reactions[emoji] = target.reactions[emoji].filter(id => id !== reactorId)
          if (target.reactions[emoji].length === 0) {
            delete target.reactions[emoji]
          }
        }

        // Add the new reactions from this user
        for (const emoji of reaction.emojis) {
          if (!target.reactions[emoji]) {
            target.reactions[emoji] = []
          }
          if (!target.reactions[emoji].includes(reactorId)) {
            target.reactions[emoji].push(reactorId)
          }
        }

        // Clean up empty reactions object
        if (Object.keys(target.reactions).length === 0) {
          target.reactions = undefined
        }
      } else if (!reaction.conversationId) {
        unresolved.reactions.push(reaction)
      }
    }

    return unresolved
  }

  /**
   * Content and provenance for an archived XEP-0308 correction. The caller
   * selects content through resolveCorrectionUpdates at the target boundary.
   *
   * A superseded correction still contributes its stanza-id: a reply or
   * retraction may name the superseded revision's archive entry and must keep
   * resolving. Store events omit `target` so the store resolves against its
   * current row, which may differ from the fetched page.
   */
  private correctionUpdates(
    target: Message | RoomMessage | undefined,
    correction: UnresolvedModifications['corrections'][number],
  ): Partial<StoredMessage> & Partial<StoredRoomMessage> {
    const correctionData = applyCorrection(
      correction.messageEl,
      correction.body,
      target?.originalBody ?? target?.body ?? '',
      {
        archiveId: correction.revisionStanzaId,
        ...(correction.delayEl && { delayEl: correction.delayEl }),
        ...(correction.authoredAt && { authoredAt: correction.authoredAt }),
      },
    )
    if (correctionData.correctionRevision && correction.archivePredecessor) {
      correctionData.correctionRevision = withCorrectionPredecessor(correctionData.correctionRevision, correction.archivePredecessor)
    }
    const existingIds = target ? getCorrectionStanzaIds(target) : undefined
    let correctionStanzaIds = correction.correctionStanzaId
      ? withCorrectionStanzaId(existingIds, correction.correctionStanzaId)
      : existingIds
    if (correction.revisionStanzaId) correctionStanzaIds = withCorrectionStanzaId(correctionStanzaIds, correction.revisionStanzaId)
    if (correctionStanzaIds?.length) correctionData.correctionStanzaIds = correctionStanzaIds
    return this.correctionReceipts.withOrder(correction.messageEl, correctionData)
  }

  private emitUnresolvedChatModifications(
    conversationId: string,
    unresolved: UnresolvedModifications
  ): void {
    for (const retraction of unresolved.retractions) {
      this.deps.emitSDK('chat:retraction-pending', {
        conversationId,
        targetId: retraction.targetId,
        actorJid: retraction.from,
        ...(retraction.unauthenticated && { unauthenticated: true }),
      })
    }

    for (const correction of unresolved.corrections) {
      const updates = this.correctionUpdates(undefined, correction)
      this.deps.emitSDK('chat:message-updated', { conversationId, messageId: correction.targetId, updates, correctionActor: { actorJid: correction.from }, onCorrectionResolved: this.correctionCompletion(conversationId, false) })
    }

    for (const fastening of unresolved.fastenings) {
      const linkPreview = parseOgpFastening(fastening.applyToEl)
      if (linkPreview) {
        this.deps.emitSDK('chat:message-updated', {
          conversationId,
          messageId: fastening.targetId,
          updates: { linkPreview },
          ...(fastening.unauthenticated && { unauthenticated: true }),
        })
      }
    }

    for (const reaction of unresolved.reactions) {
      this.deps.emitSDK('chat:reactions', {
        conversationId,
        messageId: reaction.targetId,
        ...(reaction.target && { target: reaction.target }),
        reactorJid: reaction.from,
        emojis: reaction.emojis,
        ...(reaction.unauthenticated && { unauthenticated: true }),
        isLive: false,
        ...(reaction.timestamp && { timestamp: reaction.timestamp }),
      })
    }
  }

  private emitUnresolvedRoomModifications(
    roomJid: string,
    unresolved: UnresolvedModifications
  ): void {
    for (const retraction of unresolved.retractions) {
      if (retraction.moderation) {
        this.deps.emitSDK('room:message-updated', {
          roomJid, messageId: retraction.targetId,
          updates: { isRetracted: true, retractedAt: retraction.retractedAt ?? new Date(), ...retraction.moderation },
        })
        continue
      }
      if (retraction.roomTarget) {
        this.deps.emitSDK('room:message-updated', {
          roomJid, messageId: retraction.targetId, selection: retraction.roomTarget,
          updates: { isRetracted: true, retractedAt: retraction.roomTarget.retractedAt ?? new Date() },
        })
        continue
      }
      this.deps.emitSDK('room:retraction-pending', {
        roomJid,
        targetId: retraction.targetId,
        actorJid: retraction.from,
        actorOccupantId: retraction.occupantId,
      })
    }

    for (const correction of unresolved.corrections) {
      const updates = this.correctionUpdates(undefined, correction)
      this.deps.emitSDK('room:message-updated', { roomJid, messageId: correction.targetId, updates, correctionActor: { actorJid: correction.from, actorOccupantId: correction.occupantId }, onCorrectionResolved: this.correctionCompletion(roomJid, true) })
    }

    for (const fastening of unresolved.fastenings) {
      const linkPreview = parseOgpFastening(fastening.applyToEl)
      if (linkPreview) {
        this.deps.emitSDK('room:message-updated', {
          roomJid,
          messageId: fastening.targetId,
          updates: { linkPreview },
        })
      }
    }

    for (const reaction of unresolved.reactions) {
      this.deps.emitSDK('room:reactions', {
        roomJid,
        messageId: reaction.targetId,
        ...(reaction.roomTarget && { target: reaction.roomTarget }),
        reactorNick: getResource(reaction.from) || reaction.from,
        emojis: reaction.emojis,
        isLive: false,
        ...(reaction.timestamp && { timestamp: reaction.timestamp }),
      })
    }
  }

  /**
   * Parse MAM response to extract completion status and RSM info.
   */
  private parseMAMResponse(response: Element): { complete: boolean; page: PageInfo } {
    const fin = response.getChild('fin', NS_MAM)
    const complete = fin?.attrs.complete === 'true'
    const pageInfo = parseRSMResponse(fin?.getChild('set', NS_RSM))
    return { complete, page: pageInfo }
  }

  /**
   * Opportunistically decrypt a 1:1 archive entry in place and journal signals.
   *
   * Mirrors the live-path hook in {@link Chat.tryHandleEncrypted}: if a
   * registered E2EE plugin claims one of the message's children, the
   * stanza is decrypted, the encrypted element is stripped, the hint
   * `<body>` is replaced with plaintext, and a security context is
   * stashed for {@link parseArchiveMessage} to read.
   *
   * Self-outgoing entries are decrypted just like inbound ones: outbound
   * ciphertexts are encrypted to our own key as well as the peer's, so
   * MAM replay on this device (and on any other device we log in from)
   * can recover the plaintext.
   *
   * Returns true when the journal owns the entry's effect, including plaintext
   * archive reactions, so callers do not apply the same reaction independently.
   */
  private async decryptArchiveEntryIfNeeded(
    messageEl: Element,
    peer: string,
    entityKind: 'chat' | 'room',
    archiveTimestamp?: Date,
    archiveId?: string,
  ): Promise<boolean> {
    dropUnauthenticatedLegacyExtensions(messageEl)
    const session = this.captureQuery()
    const scope = captureStorageScope()
    const chat = messageEl.attrs.type !== 'groupchat' ? this.deps.stores?.chat : undefined
    const from = getBareJid(messageEl.attrs.from ?? '')
    const manager = this.deps.getE2EEManager?.()
    const encrypted = stanzaHasEMEHint(messageEl) || (!!manager && stanzaHasE2EEClaim(messageEl, manager))
    if (archiveId && encrypted && chat?.getArchiveSignal) {
      const known = await chat.getArchiveSignal(peer, archiveId, from)
      session.assertCurrent()
      if (known && (!messageEl.attrs.id || known.id === messageEl.attrs.id)) {
        await chat.rememberArchiveSignal?.(known, scope.jid)
        session.assertCurrent()
        const recovered = parseXml(known.stanza) as Element
        messageEl.children = recovered.children
        restoreArchiveSignalContext(messageEl, known.securityContext,
          known.authoredAt === undefined ? undefined : new Date(known.authoredAt))
        return true
      }
    }
    // A plaintext reaction or correction is journaled like a decrypted one.
    // The journal applies the effect when its target row is saved, so an
    // edit whose target only loads on a later history page (or in a later
    // session) is never lost, and nothing is held in memory between walks.
    const plaintextEffect = !encrypted && (parseReactionsSignal(messageEl)?.targetId ? 'reactions'
      : parseCorrectionSignal(messageEl)?.targetId && messageEl.getChildText('body') ? 'update' : undefined)
    if (archiveId && plaintextEffect && chat?.rememberArchiveSignal) {
      const signal = this.archiveSignal(messageEl, peer, archiveId, archiveTimestamp)
      if (signal?.effect.type === plaintextEffect) {
        await chat.rememberArchiveSignal(signal, scope.jid)
        session.assertCurrent()
        const persisted = await chat.getArchiveSignal?.(peer, archiveId, from)
        session.assertCurrent()
        if (persisted) return true
      }
    }
    if (!manager) {
      // No E2EE manager yet (archive replayed before E2EE init). Mirror the
      // live path's no-manager handling: stash an EME-tagged payload for
      // deferred retry so it self-heals (decrypts, or is tagged unsupported)
      // once a manager + plugin come online.
      if (isRoomOmemo(messageEl) && this.deps.requiresRoomOmemo) deferRoomOmemo(messageEl, peer, 'archive', { archiveId })
      else recordUnclaimedEME(messageEl, false, { peer, source: 'archive', entityKind })
      return false
    }
    // Same helper the live path uses. The passed-in `peer` is kept as
    // an explicit input rather than deriving it here too: room
    // replays come through this function with `roomJid` (which the
    // helper would not produce for a `from = roomJid/nickname`-shaped
    // groupchat message), and our callers already do the right thing
    // for 1:1. We only need the helper to tell us whether this entry
    // is self-outgoing so the plugin can flip its envelope checks.
    const ownBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
    const { isSelfOutgoing } = deriveConversationContext(messageEl, ownBareJid)
    this.correctionReceipts.observe(messageEl, true)
    const finish = this.correctionReceipts.begin(messageEl)
    try {
      await decryptStanzaInPlace(messageEl, manager, peer, 'archive', {
        archiveId, roomStore: this.deps.stores?.room,
        entityKind,
        isSelfOutgoing,
        presenceHidden: isPresenceHiddenFrom({ peer, isSelfOutgoing }, ownBareJid, this.deps.stores?.roster),
        archiveTimestamp,
      })
      session.assertCurrent()
      const securityContext = readMessageSecurityContext(messageEl)
      if (archiveId && chat?.rememberArchiveSignal && securityContext &&
          securityContext.trust !== 'rejected' && !readStashedEncryptedPayload(messageEl)) {
        const signal = this.archiveSignal(messageEl, peer, archiveId, archiveTimestamp)
        if (signal) {
          await chat.rememberArchiveSignal(signal, scope.jid)
          session.assertCurrent()
          const persisted = await chat.getArchiveSignal?.(peer, archiveId, from)
          session.assertCurrent()
          return !!persisted
        }
      }
    } finally {
      finish()
    }
    return false
  }

  private archiveSignal(messageEl: Element, conversationId: string, archiveId: string, timestamp?: Date): ArchiveSignal | undefined {
    const modifications: MAMModifications = { retractions: [], corrections: [], fastenings: [], reactions: [] }
    const delay = timestamp ? xml('delay', { xmlns: NS_DELAY, stamp: timestamp.toISOString() }) : undefined
    if (!this.collectModification(messageEl, modifications, getBareJid, delay,
      getBareJid(this.deps.getCurrentJid() ?? ''), archiveId)) return undefined
    let effect: ArchiveSignal['effect'] | undefined
    const reaction = modifications.reactions[0]
    const retraction = modifications.retractions[0]
    const correction = modifications.corrections[0]
    const fastening = modifications.fastenings[0]
    if (reaction) effect = { type: 'reactions', targetId: reaction.targetId, emojis: reaction.emojis }
    else if (retraction) effect = { type: 'retract', targetId: retraction.targetId }
    else if (correction) effect = { type: 'update', targetId: correction.targetId,
      updates: this.correctionUpdates(undefined, correction), authorOnly: true }
    else if (fastening) {
      const linkPreview = parseOgpFastening(fastening.applyToEl)
      if (linkPreview) effect = { type: 'update', targetId: fastening.targetId, updates: { linkPreview }, authorOnly: false }
    }
    if (!effect) return undefined
    return {
      conversationId, archiveId, from: getBareJid(messageEl.attrs.from), id: messageEl.attrs.id ?? '',
      stanza: messageEl.toString(), timestamp: timestamp?.getTime() ?? Date.now(),
      securityContext: readMessageSecurityContext(messageEl),
      authoredAt: readStashedAuthoredAt(messageEl)?.getTime(), effect,
    }
  }

  private filterLegacyChatReplays(messages: Message[]): Promise<Message[]> | undefined {
    if (messages.some(row => row.securityContext?.legacyReplayKey)) {
      return this.deps.stores?.chat.filterLegacyChatReplays?.(messages)
    }
  }

  private async confirmConsumedLegacyArchivePosition(entry: RawArchiveEntry, conversationId: string): Promise<Message | undefined> {
    const { messageEl: message, forwarded, archiveId } = entry
    if (!archiveId) return
    const security = readStashedSecurityContext(message)
    const candidate = security?.legacyReplayCandidate
    const timestamp = this.extractForwardedTimestamp(forwarded)
    if (!candidate || !timestamp || !Number.isFinite(+timestamp)) return
    const own = getBareJid(this.deps.getCurrentJid() ?? '')
    if (accountArchiveChatPeer(message, own) !== conversationId.toLowerCase()) return
    const from = getBareJid(message.attrs.from ?? '')
    // Only the account-archive position survives. Never parse this control
    // as content or feed its outer aliases back into the retained row.
    const position: Message = {
      type: 'chat', conversationId, from, timestamp, body: '', isOutgoing: from.toLowerCase() === own.toLowerCase(),
      id: message.attrs.id || archiveId, ownArchiveId: archiveId, ownArchiveBy: own,
      stanzaId: undefined, originId: undefined,
      securityContext: { protocolId: security.protocolId, trust: 'untrusted', legacyReplayKey: candidate },
    }
    const visible = this.filterLegacyChatReplays([position])
    if (visible && !(await visible).length) return position
  }

  /**
   * Parse a single archived message for 1:1 conversations.
   */
  private parseArchiveMessage(forwarded: Element, conversationId: string, archiveId?: string): Message | null {
    const messageEl = forwarded.getChild('message')
    const delayEl = forwarded.getChild('delay', NS_DELAY)
    if (!messageEl) return null

    const from = messageEl.attrs.from
    const body = messageEl.getChildText('body')

    // Skip modification messages (retractions, corrections, reactions)
    // These are handled separately by detectAndCollectModification()
    if (isMessageSignal(messageEl)) return null

    if (!from) return null

    // E2EE markers stashed by the preceding decrypt pass. An encrypted entry we
    // could not decrypt (unsupported protocol like OMEMO, or stashed for retry)
    // may carry NO usable <body> — e.g. a client that omits the optional
    // XEP-0380 fallback (notably on its own sent copy). Such an entry must still
    // surface: the UI renders a placeholder from these fields. Dropping it on
    // the "no body" gate silently loses the message — see issue #135.
    const encryptedPayload = readStashedEncryptedPayload(messageEl)
    const unsupportedEncryption = readStashedUnsupportedEncryption(messageEl)
    const hasEncryptedContent = encryptedPayload !== undefined || unsupportedEncryption !== undefined

    // Accept messages with body OR OOB attachment OR encrypted content
    // (file-only messages have no body; encrypted-but-bodiless render a placeholder)
    if (!body && !messageEl.getChild('x', NS_OOB) && !hasEncryptedContent && !parseForwardedCopy(messageEl)) return null

    const bareFrom = getBareJid(from)
    const ownBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
    const isOutgoing = bareFrom === ownBareJid
    const authoredAt = readStashedAuthoredAt(messageEl)
    const parsed = parseMessageContent({
      messageEl,
      body: body || '',
      delayEl,
      forceDelayed: true,
      // XEP-0359: 1:1 archive — prefer the stanza-id stamped by our own archive.
      expectedStanzaIdBy: ownBareJid,
      ...(authoredAt && { authoredAt }),
    })

    // The raw-<body> gate above passes any non-empty body, but XEP-0428 fallback
    // stripping can leave processedBody='' (e.g. a reply quote with no new text).
    // Drop it rather than store a blank row.
    if (!hasRenderableContent({
      processedBody: parsed.processedBody,
      attachment: parsed.attachment,
      hasEncryptedContent,
      hasForwarded: !!parsed.forwarded,
    })) {
      return null
    }

    // Preserve the generic alias; the MAM result can carry a different account archive ID.
    const stanzaId = parsed.stanzaId || archiveId

    // For message ID: prefer message id attr, then generate stable ID from content
    const messageId = messageEl.attrs.id || generateStableMessageId(from, parsed.timestamp, body || '')

    const securityContext = readMessageSecurityContext(messageEl)

    const message: Message = {
      type: 'chat',
      id: messageId,
      stanzaId: stanzaId || undefined,
      ownArchiveId: archiveReference({ stanzaId: archiveId, id: '' }) || undefined,
      ownArchiveBy: ownBareJid,
      originId: parsed.originId || undefined,
      conversationId,
      from: bareFrom,
      body: parsed.processedBody,
      ...(parsed.references && { references: parsed.references }),
      ...(parsed.forwarded && { forwarded: parsed.forwarded }),
      timestamp: parsed.timestamp,
      isOutgoing,
      isDelayed: true,
      ...(parsed.noStyling && { noStyling: parsed.noStyling }),
      ...(parsed.replyTo && { replyTo: parsed.replyTo }),
      ...(parsed.attachment && { attachment: parsed.attachment }),
      ...(securityContext && { securityContext }),
      contentAvailability: readStashedContentAvailability(messageEl),
      ...(encryptedPayload && { encryptedPayload }),
      ...(unsupportedEncryption && { unsupportedEncryption }),
    }
    badgeMessageKey(message, messageEl)
    return message
  }

  private async runPeerMarkerReplay(operation: () => Promise<void>): Promise<void> {
    if (this.activePeerMarkerReplays < MAM_BACKGROUND_CONCURRENCY) this.activePeerMarkerReplays++
    else await new Promise<void>(resolve => { this.peerMarkerReplayWaiters.push(resolve) })
    try { await operation() }
    finally {
      const next = this.peerMarkerReplayWaiters.shift()
      // Transfer the reserved slot directly, so new arrivals cannot jump ahead.
      if (next) next()
      else this.activePeerMarkerReplays--
    }
  }

  /** Cached edges can lie after every peer marker. Recover one latest page,
   * independent of forward catch-up, without timeline or coverage writes. */
  private async restorePeerMarkers(roomJid: string, replayCurrent?: () => boolean): Promise<void> {
    const session = this.captureQuery()
    const watermarkCurrent = replayCurrent ?? this.captureRoomReplay()
    for (const [room, replay] of this.peerMarkerReplays) {
      if (!replay.isCurrent()) this.peerMarkerReplays.delete(room)
    }
    const markers = this.deps.getRoomReadMarkers?.()
    if (!markers?.mayQualify(roomJid)) return
    const held = this.peerMarkerReplays.get(roomJid)
    if (held) return held.task
    let queried = false
    const task: Promise<void> = this.runPeerMarkerReplay(async () => {
      session.assertCurrent()
      const eligible = await markers.ensureEligible(roomJid)
      session.assertCurrent()
      if (!eligible) return
      queried = true
      const page = await this.queryOneArchivedEntry(roomJid, true, { before: '' }, MAM_CATCHUP_BACKWARD_MAX)
      session.assertCurrent()
      if (page.kind !== 'page') return
      // Only resident/cache targets have passed through their normal content
      // owners. Raw page rows have not been decrypted and are not candidates.
      await this.resolvePeerMarkers(roomJid, page.entries, [], watermarkCurrent, { before: '' })
    }).finally(() => {
      // A queued room can stop qualifying; do not consume its page before a query.
      if (!queried && this.peerMarkerReplays.get(roomJid)?.task === task) this.peerMarkerReplays.delete(roomJid)
    })
    this.peerMarkerReplays.set(roomJid, { isCurrent: session.isCurrent, task })
    await task
  }

  private async resolvePeerMarkers(roomJid: string, entries: readonly RawArchiveEntry[], messages: readonly RoomMessage[],
    watermarkCurrent: () => boolean, cursor?: { before?: string; after?: string }): Promise<void> {
    const markers = this.deps.getRoomReadMarkers?.()
    if (!markers) return
    const session = this.captureQuery()
    markers.recordArchiveOrder(roomJid, entries.map(entry => entry.archiveId).filter((id): id is string => !!id), cursor, watermarkCurrent)
    for (const { messageEl } of entries) {
      if (!messageEl.getChild('displayed', NS_CHAT_MARKERS) || messageEl.getChild('body')) continue
      await markers.receive(roomJid, messageEl, messages, true, watermarkCurrent)
      session.assertCurrent()
    }
  }

  private async resolveRoomArchiveEntries(entries: RawArchiveEntry[], roomJid: string, me: RoomSelf, watermarkCurrent: () => boolean): Promise<RoomMessage[]> {
    const session = this.captureQuery()
    for (const { forwarded, messageEl, archiveId } of entries) {
      await this.decryptArchiveEntryIfNeeded(messageEl, roomJid, 'room', this.extractForwardedTimestamp(forwarded), archiveId)
      session.assertCurrent()
    }

    const messages: RoomMessage[] = []
    const modifications: MAMModifications = { retractions: [], corrections: [], fastenings: [], reactions: [] }
    for (const { forwarded, messageEl, archiveId } of entries) {
      if (!this.collectRoomModeration(messageEl, modifications, roomJid, archiveId)) {
        const message = this.parseRoomArchiveMessage(forwarded, roomJid, me, archiveId)
        if (message) messages.push(message)
      }
    }
    await this.resolvePeerMarkers(roomJid, entries, messages, watermarkCurrent)
    session.assertCurrent()
    const unresolved = await this.applyModifications(messages, modifications, roomMessageAuthor)
    session.assertCurrent()
    this.emitUnresolvedRoomModifications(roomJid, unresolved)
    const reconciled = await this.deps.stores?.room.reconcileHistoryMessages?.(messages, { retractionsOnly: true })
    session.assertCurrent()
    return reconciled ?? messages
  }

  /**
   * Parse a single archived message for MUC rooms.
   */
  private parseRoomArchiveMessage(forwarded: Element, roomJid: string, me: RoomSelf, archiveId?: string): RoomMessage | null {
    const messageEl = forwarded.getChild('message')
    const delayEl = forwarded.getChild('delay', NS_DELAY)
    if (!messageEl) return null

    const from = messageEl.attrs.from
    const body = messageEl.getChildText('body')

    // Skip modification messages (retractions, corrections, reactions)
    // These are handled separately by detectAndCollectModification()
    if (isMessageSignal(messageEl)) return null

    if (!from) return null

    const tombstone = parseModerationTombstone(messageEl)
    if (tombstone && messageEl.attrs.type === 'groupchat' && getBareJid(from) === roomJid) {
      const timestamp = delayStamp(delayEl) ?? new Date()
      const nick = getResource(from) || ''
      const stanzaId = parseArchiveStanzaId(messageEl, roomJid) ?? archiveId
      const message: RoomMessage = {
        type: 'groupchat', roomJid, from, nick,
        id: messageEl.attrs.id || generateStableMessageId(from, timestamp, ''),
        stanzaId,
        originId: parseOriginId(messageEl),
        occupantId: messageEl.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id,
        body: '', timestamp, receivedAt: new Date(), isDelayed: true,
        isOutgoing: isOwnRoomMessage(nick, messageEl.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id, me),
        ...tombstone,
      }

      badgeMessageKey(message, messageEl)
      return message
    }

    // E2EE markers stashed by the preceding decrypt pass. An encrypted entry we
    // could not decrypt (unsupported protocol like OMEMO, or stashed for retry)
    // may carry NO usable <body> when the sender omits the optional XEP-0380
    // fallback. It must still surface — the UI renders a placeholder from these
    // fields — rather than being dropped on the "no body" gate. See issue #135.
    const roomEncryptedPayload = readStashedEncryptedPayload(messageEl)
    const roomUnsupportedEncryption = readStashedUnsupportedEncryption(messageEl)
    const hasEncryptedContent = roomEncryptedPayload !== undefined || roomUnsupportedEncryption !== undefined

    // Accept messages with body, OOB attachment, poll elements, or encrypted content
    const hasPoll = !!messageEl.getChild('poll', NS_POLL)
    const hasPollClosed = !!messageEl.getChild('poll-closed', NS_POLL)
    if (!body && !messageEl.getChild('x', NS_OOB) && !hasPoll && !hasPollClosed && !hasEncryptedContent) return null

    const nick = getResource(from) || ''
    const isOutgoing = roomOutgoing(messageEl) ?? isOwnRoomMessage(nick, messageEl.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id, me)
    const roomAuthoredAt = readStashedAuthoredAt(messageEl)
    const parsed = parseMessageContent({
      messageEl,
      body: body || '',
      delayEl,
      forceDelayed: true,
      preserveFullReplyToJid: true,
      messageContext: 'room',
      // XEP-0359: MUC archive — prefer the stanza-id stamped by the room itself.
      expectedStanzaIdBy: roomJid,
      ...(roomAuthoredAt && { authoredAt: roomAuthoredAt }),
    })

    // The raw-<body> gate above passes any non-empty body, but XEP-0428 fallback
    // stripping can leave processedBody='' (e.g. a reply quote with no new text).
    // Such an entry has nothing to render — dropping it here keeps a blank row out
    // of the archive (the "empty Cynthia row" reported from the XSF room).
    if (!hasRenderableContent({
      processedBody: parsed.processedBody,
      attachment: parsed.attachment,
      hasPoll,
      hasPollClosed,
      hasEncryptedContent,
    })) {
      return null
    }

    // Use stanza-id from message element, or fall back to MAM archive ID (they're equivalent)
    const stanzaId = parsed.stanzaId || archiveId

    // For message ID: prefer message id attr, then generate stable ID from content
    const messageId = messageEl.attrs.id || generateStableMessageId(from, parsed.timestamp, body || '')

    // XEP-0421: Anonymous Unique Occupant Identifiers
    const occupantId = messageEl.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id

    const roomSecurityContext = readMessageSecurityContext(messageEl)

    const message: RoomMessage = {
      type: 'groupchat',
      id: messageId,
      stanzaId: stanzaId || undefined,
      originId: parsed.originId || undefined,
      roomJid,
      from,
      nick,
      body: parsed.processedBody,
      ...(parsed.references && { references: parsed.references }),
      timestamp: parsed.timestamp,
      receivedAt: new Date(),
      isOutgoing,
      isDelayed: true,
      ...(parsed.noStyling && { noStyling: parsed.noStyling }),
      ...(parsed.replyTo && { replyTo: parsed.replyTo }),
      ...(parsed.attachment && { attachment: parsed.attachment }),
      occupantId: occupantId || undefined,
      ...(roomSecurityContext && { securityContext: roomSecurityContext }),
      contentAvailability: readStashedContentAvailability(messageEl),
      ...(roomEncryptedPayload && { encryptedPayload: roomEncryptedPayload }),
      ...(roomUnsupportedEncryption && { unsupportedEncryption: roomUnsupportedEncryption }),
    }

    // Poll detection: parse <poll> or <poll-closed> elements from archived messages
    if (hasPoll) {
      const pollData = parsePollElement(messageEl.getChild('poll', NS_POLL)!)
      if (pollData) {
        message.poll = pollData
        if (occupantId) message.poll.creatorId = occupantId
      }
    }
    if (hasPollClosed) {
      const pollClosedData = parsePollClosedElement(messageEl.getChild('poll-closed', NS_POLL)!)
      if (pollClosedData) {
        message.pollClosed = pollClosedData
      }
    }
    badgeMessageKey(message, messageEl)
    return message
  }

  /**
   * Ask the archive for one message by its archive id, without merging or
   * storing anything.
   *
   * Uses plain RSM paging (XEP-0059, as in XEP-0313 §4.3.2), which every
   * XEP-0313 server supports:
   * the `ids` form field (XEP-0313 §4.1.3) is optional and ejabberd does not
   * implement it. The archive is ordered, so the message right after the
   * target's predecessor (`before` = target, then `after` = predecessor) is
   * the target exactly when the archive holds it. Without a predecessor the
   * target would be the oldest message.
   *
   * `absent` is the archive's own answer: the server rejected the id as a
   * cursor (item-not-found), or another message, or none, sits where it would
   * be. A failed query or a missing `<fin/>` proves nothing: `unknown`.
   *
   * @param entityId - Conversation id or room JID
   * @param isRoom - Query the room's archive rather than the account's
   * @param archiveId - The archive id (XEP-0359 stanza-id) to look up
   */
  async lookUpArchivedMessage(
    entityId: string,
    isRoom: boolean,
    archiveId: string,
  ): Promise<ArchivedMessageLookup<Message | RoomMessage>> {
    const session = this.captureQuery()
    const found = await this.findArchivedEntry(entityId, isRoom, archiveId)
    if (found.kind !== 'found' || !session.isCurrent()) return found.kind === 'found' ? { kind: 'unknown' } : found
    const { entry } = found

    const timestamp = this.extractForwardedTimestamp(entry.forwarded)
    if (!timestamp) return { kind: 'unknown' }
    if (entry.roomPrivate) return { kind: 'found', timestamp }
    await this.decryptArchiveEntryIfNeeded(entry.messageEl, entityId, isRoom ? 'room' : 'chat', timestamp, entry.archiveId)
    if (!session.isCurrent()) return { kind: 'unknown' }
    const action = archiveAction(entry.messageEl)
    if (action) return { kind: 'found', timestamp, action }
    const row = isRoom
      ? this.parseRoomArchiveMessage(entry.forwarded, entityId, roomSelf(this.deps.stores?.room.getRoom(entityId)), archiveId)
      : this.parseArchiveMessage(entry.forwarded, entityId, archiveId)
    if (!isRoom && !row) {
      const position = await this.confirmConsumedLegacyArchivePosition(entry, entityId)
      if (!session.isCurrent()) return { kind: 'unknown' }
      if (position) return { kind: 'found', timestamp, positionOnly: position }
    }
    const visible = !isRoom && row?.type === 'chat' && this.filterLegacyChatReplays([row])
    if (visible) {
      const rows = await visible
      if (!session.isCurrent()) return { kind: 'unknown' }
      if (!rows.length) return { kind: 'found', timestamp, positionOnly: row }
    }
    return row ? { kind: 'found', timestamp, row } : { kind: 'found', timestamp }
  }

  /**
   * The archive entry for `archiveId`, found with the RSM steps described on
   * {@link lookUpArchivedMessage}. `page` holds every entry of the page that
   * carried it, for callers that process the page as the server sent it.
   */
  private async findArchivedEntry(
    entityId: string,
    isRoom: boolean,
    archiveId: string,
    signal?: AbortSignal,
    isCurrent = () => true,
    countProbe?: () => void, trace?: ChatOpenTrace,
  ): Promise<{ kind: 'found'; entry: RawArchiveEntry; page: RawArchiveEntry[] } | { kind: 'absent' } | { kind: 'unknown' }> {
    signal?.throwIfAborted()
    if (!isCurrent()) return { kind: 'unknown' }
    countProbe?.()
    let result = await this.queryOneArchivedEntry(entityId, isRoom, { before: archiveId }, 1, signal, undefined, trace)
    if (!isCurrent()) return { kind: 'unknown' }
    if (result.kind !== 'page') return result
    // A server must not return the cursor itself for `before`, but when one does, it is the answer.
    if (!result.entries.some((e) => e.archiveId === archiveId)) {
      const predecessor = result.entries.at(-1)?.archiveId
      countProbe?.()
      result = await this.queryOneArchivedEntry(entityId, isRoom, predecessor ? { after: predecessor } : {}, 1, signal, undefined, trace)
      // The predecessor itself vanished between the two queries: that says nothing about the target.
      if (result.kind !== 'page') return { kind: 'unknown' }
    }
    const entry = result.entries.find((e) => e.archiveId === archiveId)
    return entry ? { kind: 'found', entry, page: result.entries } : { kind: 'absent' }
  }

  /**
   * One bounded RSM page of an archive (one entry by default): entries before
   * `before`, after `after`, or from the oldest when neither is given, optionally
   * only from `start` (an ISO time) on; `count` is the server's RSM count when it
   * sent one (for a start filter, the size of that tail). A cursor the
   * server rejects as item-not-found reads `absent`; any other failure, or an
   * answer without `<fin/>`, reads `unknown`.
   */
  private async queryOneArchivedEntry(
    entityId: string,
    isRoom: boolean,
    cursor: { before?: string; after?: string },
    max = 1,
    signal?: AbortSignal,
    start?: string,
    trace?: ChatOpenTrace,
    peer?: string,
  ): Promise<{ kind: 'page'; entries: RawArchiveEntry[]; complete: boolean; count?: number; page: PageInfo; stable: boolean } | { kind: 'absent' } | { kind: 'unknown' }> {
    signal?.throwIfAborted()
    const session = this.captureQuery()
    const queryId = `mam_${generateUUID()}`
    // Predecessor lookups need the entire account archive. Only delivery
    // confirmation narrows the latest page to a single peer.
    // A start time narrows the archive to entries from then on; the server's count then sizes that tail.
    const startFields = start || peer ? [
      xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_MAM)),
      ...(start ? [xml('field', { var: 'start' }, xml('value', {}, start))] : []),
      ...(peer ? [xml('field', { var: 'with' }, xml('value', {}, peer))] : []),
    ] : []
    const iq = this.buildMAMQuery(queryId, startFields, max, cursor.before, isRoom ? entityId : undefined, cursor.after)

    const entries: RawArchiveEntry[] = []
    const collectMessage = this.createMessageCollector(queryId, isRoom ? entityId : undefined, entry => entries.push(entry))
    let unregister: () => void
    if (this.deps.registerMAMCollector) {
      unregister = this.deps.registerMAMCollector(queryId, collectMessage)
    } else {
      const xmpp = this.deps.getXmpp()
      xmpp?.on('stanza', collectMessage)
      unregister = () => xmpp?.removeListener('stanza', collectMessage)
    }

    let response: Element | undefined
    try {
      signal?.throwIfAborted()
      trace?.({ phase: 'iq', query: cursor.before ? 'before' : cursor.after ? 'after' : 'oldest', max,
        cursor: cursor.before || cursor.after ? cursorLabel(cursor.before ?? cursor.after!) : undefined })
      response = await this.deps.sendIQ(iq)
      trace?.({ phase: 'parse-decrypt', rows: entries.length,
        result: response.getChild('fin', NS_MAM) ? undefined : 'missing-fin' })
      signal?.throwIfAborted()
    } catch (error) {
      trace?.({ phase: 'finish', result: isItemNotFoundError(error) ? 'item-not-found' : 'error' })
      signal?.throwIfAborted()
      return isItemNotFoundError(error) && (cursor.before ?? cursor.after) !== undefined
        ? { kind: 'absent' }
        : { kind: 'unknown' }
    } finally {
      unregister()
    }
    if (!session.isCurrent() || !response?.getChild('fin', NS_MAM)) return { kind: 'unknown' }
    const parsed = this.parseMAMResponse(response)
    const stable = response.getChild('fin', NS_MAM)?.attrs.stable
    return { kind: 'page', entries, complete: parsed.complete, count: parsed.page.count,
      page: parsed.page, stable: stable === undefined || stable === 'true' || stable === '1' }
  }

  /**
   * Positive evidence only. A cached timeline can already cover the latest
   * archive page even though a lost acknowledgement still marks a local row.
   * Check raw IDs without decrypting our own copy or moving history cursors.
   */
  async confirmArchivedSends(peer: string, retryId?: string): Promise<void> {
    const own = getBareJid(this.deps.getCurrentJid() ?? '')
    const session = this.captureOutboxSession()
    const candidates = () => (this.deps.stores?.chat.getConversationMessages?.(peer) ?? []).filter(row =>
      row.isOutgoing && !row.isRetracted && !row.stanzaId && row.conversationId === peer &&
      getBareJid(row.from) === own && row.originId === row.id &&
      (isUnconfirmedDelivery(row.deliveryError) || (row.id === retryId && !row.deliveryError)))
    const cold = retryId || !session.storage ? [] : await this.pendingTexts.cold(own, peer)
    if (!session.isCurrent()) return
    const pending = new Set(candidates().map(row => row.id))
    for (const { message } of cold) pending.add(message.id)
    if (!own || !pending.size) return
    const result = await this.queryOneArchivedEntry(own, false, { before: '' }, 50, undefined, undefined, undefined, peer)
    if (!session.isCurrent() || result.kind !== 'page' || !result.stable) return
    const archived = new Map<string, string>()
    for (const { messageEl, archiveId, roomPrivate } of result.entries) {
      const id = parseOriginId(messageEl)
      if (!id || !pending.has(id) || !archiveId || roomPrivate ||
          getBareJid(messageEl.attrs.from ?? '') !== own || getBareJid(messageEl.attrs.to ?? '') !== peer ||
          (messageEl.attrs.id && messageEl.attrs.id !== id)) continue
      archived.set(id, archiveId)
    }
    if (cold.length) await this.burstReceipts.restore(own)
    for (const { message, retire } of cold) {
      if (!session.isCurrent()) return
      const id = message.id
      pending.delete(id)
      const current = this.deps.stores?.chat.getConversationMessages(peer).find(row => row.id === id)
      if (current && (!current.isOutgoing || current.originId !== id || getBareJid(current.from) !== own ||
          current.isRetracted || (current.deliveryError && !isUnconfirmedDelivery(current.deliveryError)))) continue
      const archiveId = archived.get(id) ?? current?.stanzaId
      const confirmed = !!archiveId || this.burstReceipts.confirmed(own, peer, id)
      const updates = {
        ...(archiveId && { stanzaId: archiveId, ownArchiveId: archiveId, ownArchiveBy: own }),
        deliveryError: confirmed ? undefined : UNCONFIRMED_DELIVERY_ERROR,
      }
      if (!current) {
        this.deps.emitSDK('chat:message', { message: { ...message, ...updates }, isLiveArrival: false })
      } else {
        this.deps.emitSDK('chat:message-updated', { conversationId: peer, messageId: id, updates })
      }
      // Deletion is best effort. A surviving copy will be reconciled
      // against the same evidence on the next open.
      if (confirmed && session.isCurrent()) await retire().catch(() => {})
    }
    for (const [id, archiveId] of archived) {
      if (!pending.has(id)) continue
      const current = candidates().find(row => row.id === id)
      if (!current || !session.isCurrent()) continue
      pending.delete(id)
      this.deps.emitSDK('chat:message-updated', {
        conversationId: peer, messageId: id, target: { id, originId: id, stanzaId: undefined },
        updates: { stanzaId: archiveId, ownArchiveId: archiveId, ownArchiveBy: own, deliveryError: undefined },
      })
    }
  }

  /** Inspect raw account archive IDs without decrypting our own ciphertext or advancing catch-up. */
  async archivedBurstPrefix(peer: string, ids: readonly string[]): Promise<number> {
    const found = await this.readBurstArchive(peer, ids)
    if (!found.every((id, index) => id === ids[index])) throw new Error('Cannot establish an ordered archived prefix')
    return found.length
  }

  /** @internal Locate one potential hole. The caller must independently verify its delivery. */
  async archivedBurstGap(peer: string, ids: readonly string[]) {
    const archived = await this.readBurstArchive(peer, ids)
    const mismatch = archived.findIndex((id, i) => id !== ids[i])
    const gap = mismatch < 0 ? archived.length : mismatch
    if (!gap || gap >= ids.length || !archived.every((id, i) => id === ids[i < gap ? i : i + 1])) {
      throw new Error('Cannot establish a single recovery archive gap')
    }
    return { archived, missing: ids[gap] }
  }

  private async readBurstArchive(peer: string, ids: readonly string[]): Promise<string[]> {
    const session = this.captureQuery()
    const own = getBareJid(this.deps.getCurrentJid() ?? '')
    const wanted = new Set(ids)
    const seen = new Set<string>()
    const found: string[] = []
    let before = ''
    let total: number | undefined
    // Walk the latest account pages back to the first unconfirmed write. A
    // bounded scan that misses this anchor must never authorize a resend.
    for (let n = 0; n < 10; n++) {
      const result = await this.queryOneArchivedEntry(own, false, { before }, 50)
      session.assertCurrent()
      if (result.kind !== 'page' || !result.stable || !result.entries.length) break
      const { entries, page } = result
      total ??= page.count
      if (total === undefined || total !== page.count || !page.first || !page.last ||
          page.first !== entries[0].archiveId || page.last !== entries.at(-1)?.archiveId ||
          (page.firstIndex ?? (result.complete ? 0 : -1)) + seen.size + entries.length !== total ||
          (result.complete && seen.size + entries.length !== total)) break
      const matched: string[] = []
      for (const { messageEl, archiveId, roomPrivate } of entries) {
        if (!archiveId || seen.has(archiveId)) throw new Error('Invalid archive position')
        seen.add(archiveId)
        if (roomPrivate || getBareJid(messageEl.attrs.from ?? '') !== own ||
            getBareJid(messageEl.attrs.to ?? '') !== peer) continue
        const origin = parseOriginId(messageEl)
        const id = origin ?? messageEl.attrs.id
        if (origin && messageEl.attrs.id !== origin && wanted.has(messageEl.attrs.id)) {
          throw new Error('Conflicting archived message identifiers')
        }
        if (wanted.has(id)) matched.push(id)
      }
      found.unshift(...matched)
      if (found.includes(ids[0])) return found
      if (result.complete) break
      before = page.first
    }
    throw new Error('Cannot establish an ordered archived prefix')
  }

  /** Resolve an update's archive tier before considering detached sender-id aliases. */
  async resolveRoomMessagePreviewTarget(message: RoomMessage, reference: string, signal?: AbortSignal): Promise<
    { kind: 'found'; message: RoomMessage } | { kind: 'absent' | 'unknown' }
  > {
    const session = this.captureQuery()
    signal?.throwIfAborted()
    const roomJid = message.roomJid
    const current = () => { signal?.throwIfAborted(); session.assertCurrent(); return !!this.deps.stores?.room.getRoom(roomJid)?.joined }
    if (!current()) return { kind: 'unknown' }
    if (reference === message.stanzaId) return { kind: 'found', message }
    // This only excludes unrelated updates; a matching alias still needs the
    // canonical archive/cache lookup below before it can change the quote.
    if (!resolveMessageReference([message], reference, 'archive-first')) return { kind: 'absent' }
    const archived = await this.deps.stores?.room.getMessageByArchiveId?.(roomJid, reference)
    if (!current()) return { kind: 'unknown' }
    if (archived) return { kind: 'found', message: archived }
    const found = await this.findArchivedEntry(roomJid, true, reference, signal)
    if (!current()) return { kind: 'unknown' }
    if (found.kind === 'unknown') return found
    if (found.kind === 'found') {
      const entry = found.entry
      await this.decryptArchiveEntryIfNeeded(entry.messageEl, roomJid, 'room', this.extractForwardedTimestamp(entry.forwarded), entry.archiveId)
      if (!current()) return { kind: 'unknown' }
      const target = this.parseRoomArchiveMessage(entry.forwarded, roomJid, roomSelf(this.deps.stores?.room.getRoom(roomJid)), entry.archiveId)
      if (target) return { kind: 'found', message: target }
      if (!parseCorrectionSignal(entry.messageEl)) return { kind: 'unknown' }
    }
    if (!this.deps.stores?.room.getMessageByReference) return { kind: 'unknown' }
    const target = await this.deps.stores.room.getMessageByReference(roomJid, reference, [message], message.from)
    if (!current()) return { kind: 'unknown' }
    // A correction signal proves an archive-tier alias exists; do not demote
    // that evidence to a coincidentally equal sender id on the detached quote.
    if (found.kind === 'found' && (!target || !getCorrectionStanzaIds(target)?.includes(reference))) return { kind: 'unknown' }
    return target ? { kind: 'found', message: target } : { kind: 'absent' }
  }

  private previewWalkActive = 0
  private readonly previewWalkWaiters: Array<() => void> = []

  /** Bound concurrent archive walks so many links in one room cannot flood the server. */
  private async acquirePreviewWalkSlot(signal?: AbortSignal): Promise<() => void> {
    while (this.previewWalkActive >= PREVIEW_WALK_MAX_CONCURRENT) {
      // An abort event does not replay, so never enqueue (or requeue after losing a woken slot) when already aborted.
      signal?.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const wake = () => { signal?.removeEventListener('abort', onAbort); resolve() }
        const onAbort = () => {
          const at = this.previewWalkWaiters.indexOf(wake)
          if (at >= 0) this.previewWalkWaiters.splice(at, 1)
          reject(signal!.reason)
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        this.previewWalkWaiters.push(wake)
      })
    }
    if (signal?.aborted) {
      // Woken for a slot it will not use: pass the wake on so later waiters are not stranded.
      this.previewWalkWaiters.shift()?.()
      signal.throwIfAborted()
    }
    this.previewWalkActive++
    let released = false
    return () => {
      if (released) return
      released = true
      this.previewWalkActive--
      this.previewWalkWaiters.shift()?.()
    }
  }

  /** Read a linked quote without publishing arrivals, moving windows or claiming coverage. */
  async readRoomMessagePreview(roomJid: string, stanzaId: string, signal?: AbortSignal): Promise<
    { kind: 'found'; message: RoomMessage } | { kind: 'absent' | 'unknown' }
  > {
    signal?.throwIfAborted()
    const session = this.captureQuery()
    const joined = () => !!this.deps.stores?.room.getRoom(roomJid)?.joined
    if (!joined()) return { kind: 'unknown' }
    const pending = this.deps.stores?.room.waitForMessageArrivals?.(roomJid)
    if (pending && !await pending) return { kind: 'unknown' }
    signal?.throwIfAborted()
    session.assertCurrent()
    if (!joined()) return { kind: 'unknown' }
    let message = this.deps.stores?.room.getMessage(roomJid, stanzaId)
    if (message?.stanzaId !== stanzaId || message.isPrivate) message = undefined
    message ??= await this.deps.stores?.room.getMessageByArchiveId?.(roomJid, stanzaId) ?? undefined
    signal?.throwIfAborted()
    session.assertCurrent()
    if (!joined()) return { kind: 'unknown' }
    if (!message) {
      const found = await this.findArchivedEntry(roomJid, true, stanzaId, signal)
      signal?.throwIfAborted()
      session.assertCurrent()
      if (!joined()) return { kind: 'unknown' }
      if (found.kind !== 'found') return found
      const { forwarded, messageEl, archiveId } = found.entry
      await this.decryptArchiveEntryIfNeeded(messageEl, roomJid, 'room', this.extractForwardedTimestamp(forwarded), archiveId)
      signal?.throwIfAborted()
      session.assertCurrent()
      message = this.parseRoomArchiveMessage(forwarded, roomJid, roomSelf(this.deps.stores?.room.getRoom(roomJid)), archiveId) ?? undefined
      if (message && !message.isRetracted) {
        const messages = [message]
        const releaseSlot = await this.acquirePreviewWalkSlot(signal)
        try {
          // A queued read may resume after the session was replaced or membership lost.
          session.assertCurrent()
          if (!joined()) return { kind: 'unknown' }
          // Edits and retractions may be separate entries arbitrarily far after
          // the original. Walk to archive completion without publishing a page.
          const order = new Map<string, Set<CorrectionOrderGroup>>()
          let after = stanzaId
          let pages = 0
          // The archive's own time for the original (never the sender's claimed time, which may lie
          // ahead of it and hide edits archived in between); no usable time means no start filter.
          const archivedAt = this.extractForwardedTimestamp(forwarded)
          const archivedFrom = archivedAt && !Number.isNaN(archivedAt.getTime()) ? archivedAt.toISOString() : undefined
          while (joined()) {
            // Unverified edits or retractions may lie past the cap, so the quote is not shown as current.
            if (pages++ >= PREVIEW_WALK_MAX_PAGES) return { kind: 'unknown' }
            signal?.throwIfAborted()
            // The first page also asks for entries from the original's time on: servers report
            // that tail's size as the RSM count, which can settle the cap before any more pages.
            const page = await this.queryOneArchivedEntry(roomJid, true, { after }, PREVIEW_WALK_PAGE_SIZE, signal,
              pages === 1 ? archivedFrom : undefined)
            signal?.throwIfAborted()
            session.assertCurrent()
            if (!joined() || page.kind !== 'page') return { kind: 'unknown' }
            const modifications: MAMModifications = { retractions: [], corrections: [], fastenings: [], reactions: [] }
            for (const entry of page.entries) {
              signal?.throwIfAborted()
              const delay = entry.forwarded.getChild('delay', NS_DELAY)
              await this.decryptArchiveEntryIfNeeded(entry.messageEl, roomJid, 'room', delayStamp(delay), entry.archiveId)
              signal?.throwIfAborted()
              session.assertCurrent()
              if (!this.collectModification(entry.messageEl, modifications, from => from, delay, roomJid, entry.archiveId)) {
                const row = this.parseRoomArchiveMessage(entry.forwarded, roomJid, roomSelf(this.deps.stores?.room.getRoom(roomJid)), entry.archiveId)
                // Keep only competing identities, not the entire room history.
                if (row && !messages.some(candidate => candidate.stanzaId === row.stanzaId) && messageReferences(message, 'archive-first')
                  .some(reference => resolveMessageReference([row], reference, 'archive-first'))) messages.push(row)
              }
            }
            // A sender id on the quote must not shadow another entry's archive id.
            for (const reference of new Set([...modifications.corrections, ...modifications.retractions,
              ...modifications.fastenings, ...modifications.reactions].map(change => change.targetId))) {
              if (!resolveMessageReference([message], reference, 'archive-first')) continue
              const canonical = await this.resolveRoomMessagePreviewTarget(message, reference, signal)
              if (canonical.kind === 'unknown') return canonical
              if (canonical.kind === 'found' && !messages.some(row => row.stanzaId === canonical.message.stanzaId)) messages.push(canonical.message)
            }
            await this.applyModifications(messages, modifications, roomMessageAuthor, undefined, order)
            signal?.throwIfAborted()
            session.assertCurrent()
            if (messages[0].isRetracted || page.complete || !page.entries.length) break
            // The count includes the original itself. The cap reads this many entries per page at
            // most, but a server may cap pages lower; a tail past what the cap can read is unverifiable.
            if (pages === 1 && archivedFrom && page.count !== undefined
              && page.count - 1 > PREVIEW_WALK_MAX_PAGES * Math.min(PREVIEW_WALK_PAGE_SIZE, page.entries.length)) return { kind: 'unknown' }
            const next = page.entries.at(-1)!.archiveId
            if (!next || next === after) return { kind: 'unknown' }
            after = next
          }
        } finally {
          releaseSlot()
        }
        message = messages[0]
      }
    }
    if (message) {
      const reconciled = await this.deps.stores?.room.reconcileHistoryMessages?.([message])
      signal?.throwIfAborted()
      session.assertCurrent()
      message = reconciled?.[0] ?? message
    }
    if (!joined()) return { kind: 'unknown' }
    return !message || message.isRetracted || message.isPrivate ? { kind: 'absent' } : { kind: 'found', message }
  }

  /**
   * Locate a linked room archive entry without publishing it as a live arrival.
   * Context pages are bounded, id-exact and persisted as a separate cache stretch.
   * A transport failure is unknown, never evidence that the message was removed.
   * The lookup source tells callers whether newly fetched context needs bridging.
   */
  async locateRoomMessage(roomJid: string, stanzaId: string): Promise<
    { kind: 'found'; message: RoomMessage; source: 'resident' | 'cache' | 'archive' } | { kind: 'absent' | 'unknown' }
  > {
    const replayCurrent = this.captureRoomReplay()
    const session = this.captureQuery()
    if (!this.deps.stores?.room.getRoom(roomJid)?.joined) return { kind: 'unknown' }
    const pending = this.deps.stores.room.waitForMessageArrivals?.(roomJid)
    if (pending && !await pending) return { kind: 'unknown' }
    session.assertCurrent()
    if (!this.deps.stores.room.getRoom(roomJid)?.joined) return { kind: 'unknown' }
    const resident = this.deps.stores.room.getMessage(roomJid, stanzaId)
    if (resident?.stanzaId === stanzaId && !resident.isPrivate) return resident.isRetracted ? { kind: 'absent' } : { kind: 'found', message: resident, source: 'resident' }
    const cached = await this.deps.stores.room.getMessageByArchiveId?.(roomJid, stanzaId)
    session.assertCurrent()
    if (cached && !cached.isPrivate) return cached.isRetracted ? { kind: 'absent' } : { kind: 'found', message: cached, source: 'cache' }

    const found = await this.findArchivedEntry(roomJid, true, stanzaId)
    session.assertCurrent()
    if (found.kind !== 'found') return found
    const before = await this.queryOneArchivedEntry(roomJid, true, { before: stanzaId }, 25)
    session.assertCurrent()
    if (before.kind !== 'page') return before
    const after = await this.queryOneArchivedEntry(roomJid, true, { after: stanzaId }, 25)
    session.assertCurrent()
    if (after.kind !== 'page') return after
    const entries = [...before.entries, found.entry, ...after.entries]
    const messages: RoomMessage[] = []
    const modifications: MAMModifications = { retractions: [], corrections: [], fastenings: [], reactions: [] }
    const me = roomSelf(this.deps.stores.room.getRoom(roomJid))
    for (const { forwarded, messageEl, archiveId } of entries) {
      await this.decryptArchiveEntryIfNeeded(messageEl, roomJid, 'room', this.extractForwardedTimestamp(forwarded), archiveId)
      session.assertCurrent()
      if (this.collectModification(messageEl, modifications, from => from, forwarded.getChild('delay', NS_DELAY), roomJid, archiveId)) continue
      const message = this.parseRoomArchiveMessage(forwarded, roomJid, me, archiveId)
      if (message) messages.push(message)
    }
    await this.resolvePeerMarkers(roomJid, entries, messages, replayCurrent)
    session.assertCurrent()
    await this.applyModifications(messages, modifications, roomMessageAuthor, from => getResource(from) || from)
    session.assertCurrent()
    const reconciled = await this.deps.stores.room.reconcileHistoryMessages?.(messages) ?? messages
    session.assertCurrent()
    if (!this.deps.stores.room.getRoom(roomJid)?.joined) return { kind: 'unknown' }
    const target = reconciled.find(message => message.stanzaId === stanzaId && !message.isPrivate)
    if (!target || target.isRetracted) return { kind: 'absent' }
    if (!await this.deps.stores.room.saveMessageLinkContext?.(roomJid, reconciled)) return { kind: 'unknown' }
    session.assertCurrent()
    return { kind: 'found', message: target, source: 'archive' }
  }

  /**
   * Locate a one-to-one message for a saved entry: the resident window, then the
   * cache, then the account archive by exact archive id. An entry without an
   * archive id falls back to the time-window lookup search uses. Fetched context
   * lands in the cache, so the caller can open the conversation at the message.
   *
   * `absent` is only said when the archive answered and does not hold the
   * message; a failed query is `unknown`.
   */
  async locateChatMessage(conversationId: string, ref: { id?: string; stanzaId?: string; stanzaIdBy?: string; originId?: string; sentAt?: number; from?: string }): Promise<
    { kind: 'found'; message: Message; source: 'resident' | 'cache' | 'archive' } | { kind: 'absent' | 'unknown' }
  > {
    const session = this.captureQuery()
    const chat = this.deps.stores?.chat
    if (!chat) return { kind: 'unknown' }
    const account = getBareJid(this.deps.getCurrentJid() ?? '')
    const by = ref.stanzaIdBy && getBareJid(ref.stanzaIdBy)
    if (ref.stanzaId && by && by !== account) return { kind: 'unknown' }
    const matches = (message: Message) => {
      if (ref.from && getBareJid(message.from) !== getBareJid(ref.from)) return false
      if (ref.stanzaId && by) {
        const archive = chatArchivePair(message)
        return archive ? archive.id === ref.stanzaId && archive.by === by : message.stanzaId === ref.stanzaId
      }
      // A known archive identity outranks a shared client or origin ID even for an older Saved entry.
      const archiveIds = (message.ownArchiveId ? [message.ownArchiveId] : [message.stanzaId]).filter(Boolean)
      if (ref.stanzaId && archiveIds.length > 0 && !archiveIds.includes(ref.stanzaId)) return false
      if (ref.originId && message.originId && message.originId !== ref.originId) return false
      return (!!ref.stanzaId && archiveIds.includes(ref.stanzaId))
        || (!!ref.originId && message.originId === ref.originId)
        || (!!ref.id && message.id === ref.id)
    }
    const settle = (message: Message, source: 'resident' | 'cache') =>
      message.isRetracted ? { kind: 'absent' as const } : { kind: 'found' as const, message, source }
    const lookupExactCache = async () => {
      if (!ref.stanzaId || !by) return undefined
      const row = await getChatMessageByArchiveId(conversationId, ref.stanzaId)
      session.assertCurrent()
      return row && chatArchivePair(row) && matches(row) ? row : undefined
    }
    if (ref.stanzaId && by) {
      const resident = chat.getMessage(conversationId, { id: ref.id ?? '', stanzaId: undefined, originId: undefined, ownArchiveId: ref.stanzaId, ownArchiveBy: by })
      if (resident && matches(resident) && chatArchivePair(resident)) return settle(resident, 'resident')
      const cached = await lookupExactCache()
      if (cached) return settle(cached, 'cache')
    }
    const targets = [ref.stanzaId, ref.originId, ref.id].filter((target): target is string => !!target)
    for (const target of targets) {
      const resident = chat.getMessage(conversationId, target)
      if (resident && matches(resident)) return settle(resident, 'resident')
    }
    for (const target of targets) {
      if (!chat.resolveReactionTarget) break
      const cached = await chat.resolveReactionTarget(conversationId, target)
      session.assertCurrent()
      if (cached && matches(cached)) return settle(cached, 'cache')
    }

    if (ref.stanzaId) {
      const found = await this.lookUpArchivedMessage(conversationId, false, ref.stanzaId)
      session.assertCurrent()
      if (found.kind !== 'found') return found
      const { messages } = await this.fetchContext(conversationId, false, new Date(found.timestamp).toISOString())
      session.assertCurrent()
      // The context query stores what it fetched; prefer that reconciled copy
      // over the raw archive row, which nothing retains for the jump that follows.
      const stored = await lookupExactCache() ?? (chat.resolveReactionTarget
        ? await chat.resolveReactionTarget(conversationId, ref.stanzaId) : undefined)
      session.assertCurrent()
      let message = (stored && matches(stored) ? stored : undefined) ?? (messages as Message[]).find((m) => matches(m))
      if (!message) {
        // The bounded context page missed the target: store the exact entry so the jump can load it.
        const row = found.row as Message | undefined
        if (!row) return { kind: 'unknown' }
        const [reconciled] = (await chat.reconcileHistoryMessages?.([row])) ?? [row]
        session.assertCurrent()
        message = reconciled ?? row
        this.deps.emitSDK('chat:history-messages', {
          conversationId, messages: [message], page: { first: message.stanzaId, last: message.stanzaId, count: 1 },
          complete: false, direction: 'backward', preserveGapMarker: true,
        })
      }
      return message.isRetracted ? { kind: 'absent' } : { kind: 'found', message, source: 'archive' }
    }
    if (ref.sentAt === undefined) return { kind: 'unknown' }
    const { messages, complete } = await this.fetchContext(conversationId, false, new Date(ref.sentAt).toISOString())
    session.assertCurrent()
    const message = (messages as Message[]).find((m) => matches(m))
    // A bounded slice that did not reach the end of its window proves nothing about absence.
    if (!message) return { kind: complete ? 'absent' : 'unknown' }
    return message.isRetracted ? { kind: 'absent' } : { kind: 'found', message, source: 'archive' }
  }

  /**
   * Fetch a single room message by its ID using MAM.
   *
   * Checks the store first (by both client ID and stanza-id).
   * If not found, fetches it from the room archive with the RSM steps of
   * {@link lookUpArchivedMessage}; the id must then be the archive id.
   *
   * @param roomJid - The room JID
   * @param messageId - The message ID (client ID or stanza-id / archive ID)
   * @returns The message if found, or null
   */
  async fetchRoomMessageById(roomJid: string, messageId: string): Promise<RoomMessage | null> {
    const replayCurrent = this.captureRoomReplay()
    const session = this.captureQuery()
    const pending = this.deps.stores?.room.waitForMessageArrivals?.(roomJid)
    if (pending && !await pending) return null
    if (!session.isCurrent()) return null
    // Check store first — getMessage checks both id and stanzaId
    const existing = this.deps.stores?.room.getMessage(roomJid, messageId)
    if (existing) return existing

    const room = this.deps.stores?.room.getRoom(roomJid)
    const me = roomSelf(room)
    const found = await this.findArchivedEntry(roomJid, true, messageId)
    if (found.kind !== 'found' || !session.isCurrent()) return null
    const rawEntries = found.page

    let result: RoomMessage | null
    try {
      const messages = await this.resolveRoomArchiveEntries(rawEntries, roomJid, me, replayCurrent)
      if (!session.isCurrent()) return null
      result = messages.at(-1) ?? null
    } catch (error) {
      if (!session.isCurrent()) return null
      throw error
    }

    // If found, add to the store so subsequent lookups don't need MAM
    if (result) {
      this.deps.emitSDK('room:message', {
        roomJid,
        message: result,
        isLiveArrival: false,
        incrementUnread: false,
        incrementMentions: false,
      })
      const published = this.deps.stores?.room.waitForMessageArrivals?.(roomJid)
      if (published && !await published) return null
    }

    return session.isCurrent() ? result : null
  }
}
