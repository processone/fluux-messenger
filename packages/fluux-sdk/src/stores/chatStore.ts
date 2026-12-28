import { saveDateLookupPage } from './shared/dateLookupCache'
import { badgeMessageKey } from '../diagnostics/badgeIdentity'
import { reactionUpdate } from '../utils/reactions'
import { isUnconfirmedDelivery, UNCONFIRMED_DELIVERY_ERROR } from '../utils/xmppError'
import { handoffMessageUpdate, messageUpdateFields } from './shared/messageUpdateHandoff'
import { clearMessageIngressVersions } from './shared/messageIngress'
import { createStore } from 'zustand/vanilla'
import { persist, subscribeWithSelector } from 'zustand/middleware'
import type { Message, LinkPreview, ChatMessageTarget, Conversation, ConversationEntity, ConversationMetadata, HistoryQueryState, PageInfo } from '../core/types'
import type { ReadStateGeneration } from '../core/types/readStateGeneration'
import { isNoLocalStore, refusesCleartextEdit, isRetractionMaskOnly, resolveCorrectionUpdates, correctionContent, sameCorrection, type StoredMessage } from '../core/types/message-internal'
import { setTypingTimeout, clearTypingTimeout, clearAllTypingTimeouts } from './typingTimeout'
import {
  CHAT_SCOPE,
  chatMessageAuthor,
  findChatMessageIndex,
  canonicalReference,
  findMessageIndexById,
  findMessageRowIndex,
  identityKeys,
  resolveMessageReference,
  messageReferences,
  correctionReferences,
  type CorrectionReferences,
  chatArchiveConflict,
  sameChatMessage,
  isRewrappedLegacyChatCopy,
  sameMessageRow,
  messageRowRef,
  isMessageRow,
  sharesChatRecoveryIdentity,
  identityFieldsEqual,
  mergedChatRetractionMask,
  type MessageRowRef,
  type MessageActor,
} from '../utils/messageIdentity'
import { logInfo, logWarn } from '../core/logger'
import * as messageCache from '../utils/messageCache'
import { holdInboundRecovery, shareInboundRecovery } from '../core/modules/inboundRecovery'
import * as searchIndex from '../utils/searchIndex'
import * as mamState from './shared/mamState'
import type { HistoryQueryDirection } from './shared/mamState'
import { gapMapFromPersisted, getGapList, setGapList, type GapInterval, type GapList, type GapMap } from './shared/mamGap'
import {
  isCaughtUpForCounting,
  walkExtentBottomId,
  type CoverageRecord,
} from './shared/mamCoverage'
import {
  matchesCorrectionTarget, reconcileCachedCorrections, reconcileCorrectionHandoff, refreshCachedCorrections,
} from './shared/correctionHandoff'
import { createArchiveSaveChain } from './shared/archiveSaveChain'
import * as draftState from './shared/draftState'
import { decideActivation } from './shared/activationDecision'
import * as timeline from './shared/messageTimeline'
import { isPreviewableMessage, findLastPreviewableMessage, shouldReplaceLastMessage, isResolvedSamePreview } from './shared/lastMessageUtils'
import { derivePreviewAfterMerge } from './shared/previewState'
import { draftConversationMaps, rebuildCompatEntry, type ConversationMapsDraft } from './shared/conversationMaps'
import { refusesPreviewOfCopy, refusesUnauthenticatedPreview, refusesUnauthenticatedSignal } from '../utils/signalAuthentication'
import { addPendingRetraction, applyPendingRetractions, removePendingRetraction, type PendingRetraction } from './shared/pendingRetractions'
import { persistPendingRetractionTombstones, redactSavedChatTarget, resolveRetainedChatRetraction, retractChatMessageInStorage, retractUnresidentChatTarget } from './shared/retractionStorage'
import { pointerRowRef, rowRefOfPointer } from './shared/readPointer'
import {
  deserializeReadPointer,
  makeReadPointer,
  type ReadPointer,
} from './shared/readPointer'
import * as notifState from './shared/notificationState'
import { isRenderableStoredMessage } from '../utils/messageRenderability'
import { connectionStore } from './connectionStore'
import { rosterStore } from './rosterStore'
import { getLocalPart } from '../core/jid'
import { buildScopedStorageKey, captureStorageScope, getStorageScopeJid } from '../utils/storageScope'
import { logUnreadRaises } from './shared/unreadLog'
import { resolveCoverageBottom } from './shared/mamCoverage'
import { createArchiveMerge, type ArchiveMergeOptions } from './archiveMerge'
import { createReadTracker, readFieldsOf, withDivider, type ReadStateView } from './readTracker'
import { editLatestSnapshot, flushKey, flush as flushThrottledStorage, readQueuedRetry } from './shared/throttledStorage'
import { ensureRetractionLedgerForArrival, isRetractionLedgerReady, onRetractionLedgerReady } from '../utils/retractedIdentities'
import { scheduleDurableMaps, cancelDurableMaps, forgetAllDurableMapBaselines, noteCoverageTransition } from './shared/durableMapPersist'
// Sliding-window bound (messages kept resident per conversation; rest live in IndexedDB + MAM).
// Read via getResidentWindowSize() so a DEV/DEMO/TEST caller can shrink it — see shared/residentWindow.ts.
import { getResidentWindowSize } from './shared/residentWindow'
import { withoutRowsPastSlice } from './shared/aroundTail'
import { createCacheLoaders, type CacheLoaderAdapter } from './shared/cacheLoaders'
import { lastMessageTimestamp, clearCoverageEntry, clearGapAnchor } from './shared/keyedMapEdits'
import { backfillArchiveIds, sortMessagesByTimestamp } from './shared/messageArrayUtils'
import { archiveMoment, revivesArchivedConversation } from './shared/archiveRevival'
import { noteSavedCopyChanged } from './savedStore'
import { timedActivation } from '../utils/measure'
import { cursorLabel, type ChatOpenDetail, type ChatOpenTrace } from '../diagnostics/chatOpen'
import { isDiagnosticObserved, publishDiagnostic, type ChatOpenStageDiagnostic } from '../diagnostics/channel'
import { settleOnAbort } from '../utils/deadline'

const STORAGE_KEY_BASE = 'xmpp-chat-storage'
const CHAT_STORAGE_UNAVAILABLE = Symbol('chat storage unavailable')
// While the saved baseline is unreadable, neither the empty fallback nor unread
// counts computed from it can replace the account's snapshot.
let unloadedChat: ReturnType<typeof waitForChatSnapshot> | undefined

function waitForChatSnapshot(key: string) {
  let resolve!: (restored: boolean) => void
  const ready = new Promise<boolean>(done => { resolve = done })
  const scope = captureStorageScope()
  const blocked = {
    key, ready, editedDrafts: new Set<string>(), needsSave: false,
    finish(restored: boolean) {
      clearTimeout(retry)
      resolve(restored)
    },
  }
  // One delayed read for the account, regardless of how many arrivals are waiting.
  const retry = setTimeout(() => {
    if (unloadedChat === blocked && scope.isCurrent()) retryUnloadedChatAccount(scope.jid)
  }, 1000)
  return blocked
}

// A placeholder keeps the preview's ordering and identity. Ordinary saves must
// not turn this temporary display restriction into a permanent blank preview.
interface UncheckedChatPreview {
  original: Message
  checking?: Promise<void>
  verified?: Message
  confirmedDelivery?: Message
  retainedForDelivery?: boolean
}
const uncheckedChatPreviews = new WeakMap<Message, UncheckedChatPreview>()
// The unconfirmed-delivery marker can outlive the sidebar slot and a failed cache write.
const pendingPreviewDeliveries = new Map<string, UncheckedChatPreview>()
let stopWaitingForPreviewLedger: (() => void) | undefined

function cancelPreviewLedgerWait(): void {
  stopWaitingForPreviewLedger?.()
  stopWaitingForPreviewLedger = undefined
}

function previewSource(preview: Message | undefined): Message | undefined {
  return (preview && uncheckedChatPreviews.get(preview)?.original) ?? preview
}

/** A newer message can take the slot, but a second copy cannot bypass its deletion check. */
function protectChatPreview(current: Message | undefined, candidate: Message | undefined): Message | undefined {
  if (!current || !candidate || candidate.isRetracted) return candidate
  const held = uncheckedChatPreviews.get(current)?.original
  if ((current.isRetracted || held) && matchesCorrectionTarget(held ?? current, candidate)) return current
  if (held && isResolvedArchivePreview(held, candidate)) return current
  return candidate
}

function isResolvedArchivePreview(held: Message, candidate: Message): boolean {
  return held.conversationId === candidate.conversationId && !chatArchiveConflict(held, candidate)
    && isResolvedSamePreview(held, candidate)
}

/** Merge accepted content without replacing the display placeholder or approving new identity aliases. */
function stageChatPreview(current: Message | undefined, candidate: Message | undefined): Message | undefined {
  const withheld = current && uncheckedChatPreviews.get(current)
  if (withheld && candidate && !candidate.isRetracted && matchesCorrectionTarget(withheld.original, candidate)) {
    if (withheld.verified) {
      withheld.verified = identityFieldsEqual(withheld.original, candidate)
        ? withheld.verified.isRetracted ? withheld.verified : candidate
        : undefined
    }
    withheld.original = candidate
    return current
  }
  return protectChatPreview(current, candidate)
}

function reconcileChatPreviewCandidate(current: Message | undefined, candidate: Message | undefined): Message | undefined {
  const held = current && uncheckedChatPreviews.get(current)?.original
  if (held && candidate) {
    // Archive decryption may resolve the same message through a different identity tier.
    const resolved = isResolvedArchivePreview(held, candidate) ? { ...candidate, id: held.id } : candidate
    const reconciled = reconcileChatPreview(current, resolved, getStorageScopeJid())
    if (reconciled) return stageChatPreview(current, reconciled)
  }
  return protectChatPreview(current, candidate)
}

function deriveChatPreviewAfterMerge(existing: Message | undefined, merged: Message[]): Message | undefined {
  const next = derivePreviewAfterMerge(previewSource(existing), merged, findLastPreviewableMessage)
  return next.changed ? reconcileChatPreviewCandidate(existing, next.lastMessage) : existing
}

/**
 * Stable empty array reference to prevent infinite re-renders.
 * When activeMessages() returns empty results, it should return this
 * constant instead of creating a new [] instances each time.
 */
const EMPTY_MESSAGE_ARRAY: Message[] = []
const EMPTY_CONVERSATION_IDS: string[] = []

/**
 * Conversation ids (active or archived) sorted by last activity, most recent
 * first. Powers the sidebar's id-only subscription: the list re-renders only on
 * reorder/membership change, not on per-conversation metadata churn. Returns a
 * referentially-stable empty array so useShallow consumers never re-render when
 * the list is empty.
 */
function conversationIdsByActivity(
  conversations: Map<string, Conversation>,
  archivedConversations: Set<string>,
  archived: boolean,
): string[] {
  const entries: Array<[string, number]> = []
  for (const [id, c] of conversations) {
    if (archivedConversations.has(id) !== archived) continue
    const ts = c.lastMessage?.timestamp
    entries.push([id, ts instanceof Date ? ts.getTime() : ts ? new Date(ts).getTime() : 0])
  }
  if (entries.length === 0) return EMPTY_CONVERSATION_IDS
  entries.sort((a, b) => b[1] - a[1])
  return entries.map((e) => e[0])
}

// Monotonic token so a slow cache read from a superseded activateConversation
// call can't overwrite a newer activation when it finally resolves
let activationToken = 0
let openingChat: { destination: string; deadline: AbortController; target?: string | MessageRowRef } | undefined

function cancelOpeningChat() {
  const opening = openingChat
  openingChat = undefined
  opening?.deadline.abort()
}

// A jump must reach the list in the same snapshot as its conversation.
// The archive deadline can expire while the local landing is still valid.
function chatActivationJump(id: string | null) {
  return openingChat?.destination === id ? openingChat.target ?? null : null
}

type ChatOpenStage = ChatOpenStageDiagnostic['stage']
type ReportChatOpenStage = (stage: ChatOpenStage, detail?: ChatOpenDetail) => void
const chatOpenStageEvent = (event: ChatOpenStageDiagnostic) => event

type ReadContextLoader = (conversationId: string, marker: string, isCurrent: () => boolean, deadline: AbortSignal, trace?: ChatOpenTrace) => Promise<void>
type ReserveReadContext = (...args: Parameters<ReadContextLoader>) => void
const readContextLoaders = new Set<{ ownsConnection: () => boolean; load: ReadContextLoader; reserve?: ReserveReadContext }>()
const readContextLoader = () => [...readContextLoaders].reverse().find(candidate => candidate.ownsConnection())
const chatOwnsOpeningMarker = (id: string, marker: string) => {
  const meta = chatStore.getState().conversationMeta.get(id)
  return meta?.pendingRemoteDisplayedStanzaId === marker || meta?.displacedRemoteDisplayedStanzaId === marker
}

export function registerChatReadContextLoader(ownsConnection: () => boolean, load: ReadContextLoader, reserve?: ReserveReadContext): () => void {
  const loader = { ownsConnection, load, reserve }
  readContextLoaders.add(loader)
  return () => { readContextLoaders.delete(loader) }
}

async function hydrateSyncedChatReadContext(
  id: string, current: () => boolean, deadline: AbortSignal, attempted: Set<string>, reportStage?: ReportChatOpenStage,
): Promise<void> {
  const target = () => chatStore.getState().conversationMeta.get(id)?.pendingRemoteDisplayedStanzaId
  while (current() && !deadline.aborted) {
    const marker = target()
    if (!marker) return
    const wait = new AbortController()
    const abort = () => wait.abort(deadline.reason)
    const ownsMarker = () => current() && chatOwnsOpeningMarker(id, marker)
    const unsubscribe = chatStore.subscribe(() => { if (!ownsMarker()) wait.abort() })
    deadline.addEventListener('abort', abort, { once: true })
    let loadingArchive = false
    try {
      chatReadTracker.applyRemoteDisplayed(id, marker)
      const cached = await settleOnAbort(chatReadTracker.resolvePendingFromCache(id), wait.signal)
      if (!current() || deadline.aborted) return
      if (marker !== target()) continue
      if (cached || attempted.has(marker)) return
      const loader = readContextLoader()
      if (!loader) return
      attempted.add(marker)
      loadingArchive = true
      if (reportStage) {
        const state = chatStore.getState()
        const boundary = state.conversationMeta.get(id)?.readPointer
        const pointer = boundary?.identity
        reportStage('archive-start', {
          phase: 'lookup', cursor: cursorLabel(marker),
          pointer: pointer?.state === 'addressable' ? cursorLabel(pointer.archiveId) : undefined,
          gapAfterPointer: boundary && getGapList(state.conversationGaps, id)
            .some(gap => (gap.end ?? Infinity) > boundary.order.timestamp),
        })
      }
      const trace: ChatOpenTrace | undefined = reportStage
        ? detail => { if (current() && !wait.signal.aborted) reportStage('archive-detail', detail) } : undefined
      await settleOnAbort(loader.load(id, marker, ownsMarker, wait.signal, trace), wait.signal)
      if (!wait.signal.aborted && ownsMarker()) {
        if (target() === marker) await settleOnAbort(chatReadTracker.resolvePendingFromCache(id, { afterWrite: true }), wait.signal)
        const displaced = chatStore.getState().conversationMeta.get(id)?.displacedRemoteDisplayedStanzaId
        if (displaced) {
          await settleOnAbort(chatReadTracker.stageDisplacedChatMarker(id, displaced,
            () => !wait.signal.aborted && ownsMarker()), wait.signal)
        }
      }
      if (target() === marker) return
    } finally {
      unsubscribe()
      deadline.removeEventListener('abort', abort)
      if (loadingArchive) reportStage?.('archive-end')
    }
  }
}

function getScopedStorageKey(jid?: string | null): string {
  return buildScopedStorageKey(STORAGE_KEY_BASE, jid)
}

function captureChatCacheRead(conversationId: string) {
  const scope = captureStorageScope()
  const epoch = chatCacheEpoch
  const entityEpoch = currentChatEntityEpoch(conversationId)
  const sameAccount = () => scope.isCurrent() && epoch === chatCacheEpoch
  const sameConversation = () => entityEpoch === currentChatEntityEpoch(conversationId)
  return Object.assign(() => sameAccount() && sameConversation(), {
    discarded: () => sameAccount() && !sameConversation(),
  })
}

function backfillChatPreviewIdentity(preview: Message | undefined, messages: readonly Message[]): Message | undefined {
  if (!preview || uncheckedChatPreviews.has(preview) || preview.stanzaId && preview.originId) return preview
  const matches = messages.filter(message => matchesCorrectionTarget(preview, message))
  if (matches.some((a, index) => matches.slice(index + 1).some(b => chatArchiveConflict(a, b)))) return preview
  const stanzaId = preview.stanzaId ?? matches.find(message => message.stanzaId)?.stanzaId
  const originId = preview.originId ?? matches.find(message => message.originId)?.originId
  if (stanzaId === preview.stanzaId && originId === preview.originId) return preview
  const patched: StoredMessage = { ...preview, stanzaId, originId }
  if (patched.isRetracted) {
    patched.retractionMaskOnly = mergedChatRetractionMask(patched, preview, matches.find(message => message.originId === originId))
  }
  return patched
}

/** Drops the archive moment of a conversation leaving the archive. */
function clearArchiveMoment(draft: ConversationMapsDraft, id: string): void {
  const meta = draft.getMeta(id)
  if (!meta || meta.archivedAt === undefined) return
  const { archivedAt: _archivedAt, ...rest } = meta
  draft.setMeta(id, rest)
}

/**
 * Unarchives `conversationId` when `messages` are activity since its archive.
 *
 * Every path that lands messages in a conversation (live and replayed stanzas,
 * MAM merges, the preview refresh) applies this after its own write. The rule
 * cannot live in one of them: whichever delivers a message first makes the
 * others see a duplicate or an unchanged preview.
 */
function reviveArchivedConversation(conversationId: string, messages: readonly Message[]): void {
  // Checked before set(): every set() through the persist middleware schedules a write.
  const current = chatStore.getState()
  if (!current.archivedConversations.has(conversationId)) return
  if (!revivesArchivedConversation(current.conversationMeta.get(conversationId), messages)) return
  chatStore.setState((state) => {
    const archivedConversations = new Set(state.archivedConversations)
    archivedConversations.delete(conversationId)
    const draft = draftConversationMaps(state)
    clearArchiveMoment(draft, conversationId)
    return { ...draft.commit(), archivedConversations }
  })
}

function reconcileChatPreview(preview: Message | undefined, message: StoredMessage, scope: string | null): Message | undefined {
  return backfillChatPreviewIdentity(reconcileCorrectionHandoff(previewSource(preview), message, scope), [message])
}

/** What a write says about where the window sits relative to the live edge. */
type LiveEdgeClaim =
  /** Record the claim: `false` parks the window, `true` puts it back at the edge. */
  | boolean
  /** Drop the record. An absent entry reads as at the edge, and `has()` then says nothing was claimed. */
  | null

/**
 * The single writer for a conversation's resident message window.
 *
 * The conversation's own fields are not its business — a preview, a read pointer and the rest go
 * through {@link draftConversationMaps}. This writes the window and the live-edge record, and
 * nothing else.
 *
 * Omitting a change leaves that half alone; `messages: null` drops the window, which is what
 * leaving or deleting a conversation does.
 *
 * @returns only the keys it actually changed, or `null` when it changed nothing — so a caller
 *   with nothing else to write can return the state object itself and spare every subscriber a
 *   notification.
 */
function withChatMessageWindow(
  state: Pick<ChatState, 'messages' | 'windowAtLiveEdge' | 'mamQueryStates'>,
  conversationId: string,
  change: { messages?: Message[] | null; atLiveEdge?: LiveEdgeClaim; mamStates?: ChatState['mamQueryStates'] },
): Partial<Pick<ChatState, 'messages' | 'windowAtLiveEdge' | 'mamQueryStates'>> | null {
  const written: Partial<Pick<ChatState, 'messages' | 'windowAtLiveEdge' | 'mamQueryStates'>> = {}

  if (change.messages !== undefined) {
    const current = state.messages.get(conversationId)
    if (change.messages === null) {
      if (state.messages.has(conversationId)) {
        const next = new Map(state.messages)
        next.delete(conversationId)
        written.messages = next
        const reopened = mamState.clearHistoryCompleteIfOldestDropped(
          change.mamStates ?? state.mamQueryStates, conversationId, current, [], chatTimelineConfig().sameMessage
        )
        if (reopened) written.mamQueryStates = reopened
      }
    } else if (current !== change.messages) {
      written.messages = new Map(state.messages).set(conversationId, change.messages)
      // A trim that evicted the oldest resident row makes "reached the start" stale.
      const reopened = mamState.clearHistoryCompleteIfOldestDropped(
        change.mamStates ?? state.mamQueryStates, conversationId, current, change.messages, chatTimelineConfig().sameMessage
      )
      if (reopened) written.mamQueryStates = reopened
    }
  }

  if (change.atLiveEdge !== undefined) {
    const claimed = state.windowAtLiveEdge.has(conversationId)
    if (change.atLiveEdge === null) {
      if (claimed) {
        const next = new Map(state.windowAtLiveEdge)
        next.delete(conversationId)
        written.windowAtLiveEdge = next
      }
    } else if (!claimed || state.windowAtLiveEdge.get(conversationId) !== change.atLiveEdge) {
      written.windowAtLiveEdge = new Map(state.windowAtLiveEdge).set(conversationId, change.atLiveEdge)
    }
  }

  return written.messages || written.windowAtLiveEdge || written.mamQueryStates ? written : null
}

/** Apply an already-persisted update to the resident row and the sidebar preview it feeds. */
function withResidentMessageUpdate(
  state: ChatState,
  conversationId: string,
  target: StoredMessage,
  patch: Partial<StoredMessage>,
  accountScope: string | null,
): ChatState | Partial<ChatState> {
  const rows = state.messages.get(conversationId) ?? []
  const index = findChatMessageIndex(rows, target)
  if (index === -1 || rows[index].isRetracted) return state
  if (patch.linkPreview && refusesPreviewOfCopy(rows[index], target)) return state
  const applicable = resolveCorrectionUpdates(rows[index], patch, accountScope)
  if (!applicable) return state
  const updated = { ...rows[index], ...applicable }
  const messages = [...rows]
  messages[index] = updated
  const window = withChatMessageWindow(state, conversationId, { messages })
  const preview = state.conversationMeta.get(conversationId)?.lastMessage
  const draft = draftConversationMaps(state)
  const source = previewSource(preview)
  if (preview && source && matchesCorrectionTarget(source, updated)) {
    const previewPatch = source === preview ? applicable : resolveCorrectionUpdates(source, patch, accountScope)
    const lastMessage = previewPatch ? stageChatPreview(preview, { ...source, ...previewPatch }) : preview
    if (lastMessage !== preview) draft.patchMeta(conversationId, { lastMessage })
  }
  return { ...window, ...draft.commit() }
}

/** {@link withResidentMessageUpdate} on the store, once a retraction still being looked up cannot cover the row. */
function applyResidentUpdate(
  get: () => ChatState,
  set: (update: (state: ChatState) => ChatState | Partial<ChatState>) => void,
  conversationId: string,
  target: StoredMessage,
  patch: Partial<StoredMessage>,
  accountScope: string | null,
): void {
  const checking = prepareChatRetractionRows(get(), conversationId, [{ ...target, ...patch }])
  const apply = () => set(state => withResidentMessageUpdate(state, conversationId, target, patch, accountScope))
  if (checking) void checking.then(rows => { if (rows && !rows[0].isRetracted) apply() })
  else apply()
}

type DeliveryFacts = Pick<Message, 'stanzaId' | 'deliveryError' | 'isRetracted'>

/** Marks in progress. A newer delivery update that reaches the row, such as Retry or a server's error, cancels its mark. */
const queuedDeliveryMarks = new Map<string, object>()
const deliveryMarkKey = (scope: string | null, conversationId: string, messageId: string) =>
  JSON.stringify([scope, conversationId, messageId])

/** The server already answered for this row, or it no longer shows: "not confirmed" must not replace that. */
function deliveryAlreadySettled(row: DeliveryFacts): boolean {
  return !!row.stanzaId || !!row.isRetracted || (!!row.deliveryError && !isUnconfirmedDelivery(row.deliveryError))
}

function matchesRetrySource(source: Message, row: Message): boolean {
  return sharesChatRecoveryIdentity(source, row) && matchesCorrectionTarget(source, row)
}

function verifiedChatDeletion(target: Message): StoredMessage {
  return { ...target, isRetracted: true, retractionMaskOnly: undefined }
}

function forgetSettledPreviewDelivery(accountScope: string | null, confirmed: readonly Message[]): void {
  const settled = confirmed.filter(row => row.isOutgoing && !isRetractionMaskOnly(row) && deliveryAlreadySettled(row))
  if (!settled.length) return
  const matches = (source: Message) => settled.some(row => matchesRetrySource(source, row))
  const storageKey = getScopedStorageKey(accountScope)
  const scopedMarkPrefix = `[${JSON.stringify(accountScope)},`
  for (const [key, pending] of pendingPreviewDeliveries) {
    if (!key.startsWith(scopedMarkPrefix) || !matches(pending.original)) continue
    pending.retainedForDelivery = false
    pendingPreviewDeliveries.delete(key)
    queuedDeliveryMarks.delete(key)
  }
  if (accountScope === getStorageScopeJid() && unloadedChat?.key !== storageKey) {
    const saved = chatStore.getState().previewDeliverySources
    const remaining = [...saved].filter(([, source]) => !matches(source))
    if (remaining.length === saved.size) return
    chatStore.setState({ previewDeliverySources: new Map(remaining) })
    if (flushKey(storageKey)) return
  }
  // A retired scope or rejected large write can still have a smaller snapshot to redact.
  try {
    editLatestSnapshot(storageKey, current => {
      const parsed = JSON.parse(current) as { state?: PersistedState }
      const sources = parsed.state?.previewDeliverySources
      const remaining = sources?.filter(([, source]) => !matches(source))
      if (!parsed.state || !sources || remaining?.length === sources.length) return current
      if (remaining?.length) parsed.state.previewDeliverySources = remaining
      else delete parsed.state.previewDeliverySources
      return JSON.stringify(parsed)
    })
  } catch (error) {
    logWarn(`Failed to discard a settled delivery source: ${String(error)}`)
  }
}

async function retractChatAndForgetDelivery(
  conversationId: string, target: Message, updates: Partial<Message>, scopeJid: string | null,
  reference: string | undefined, requireRecoverable: boolean,
): Promise<boolean> {
  const retained = scopeJid === getStorageScopeJid() && [...chatStore.getState().previewDeliverySources.values()]
    .some(source => matchesRetrySource(source, target))
  const confirmed = await retractChatMessageInStorage(conversationId, target, updates, scopeJid, reference, requireRecoverable || retained)
  if (confirmed && retained) forgetSettledPreviewDelivery(scopeJid, [verifiedChatDeletion(target)])
  return confirmed
}

function reconcileCachedChatRows(resident: Message[], cached: Message[]): Message[] {
  const config = chatTimelineConfig()
  const { messages } = backfillArchiveIds(resident, cached, config.getKeys, config.sameMessage, config.getMergeCandidates)
  return reconcileCachedCorrections(messages, cached, getStorageScopeJid())
}

/**
 * Merge a latest-N batch of cached messages into a conversation's resident array, returning the
 * partial state update (or `null` when the resident slice is unchanged): filter duplicates,
 * merge/sort, keep-newest trim, and refresh the sidebar preview to the newest previewable message
 * (healing a stuck encrypted-fallback placeholder). {@link mergeCachedChatAround} is the
 * load-around counterpart.
 */
function mergeCachedChatMessages(
  state: ChatState,
  conversationId: string,
  cachedMessages: Message[]
): Partial<Pick<ChatState, 'messages' | 'conversationEntities' | 'conversationMeta' | 'conversations' | 'pendingRetractions'>> | null {
  const existingMessages = state.messages.get(conversationId) || []

  const { merged } = timeline.latestSlice(
    reconcileCachedChatRows(existingMessages, cachedMessages),
    cachedMessages,
    chatTimelineConfig()
  )
  return commitCachedChatMessages(state, conversationId, merged)
}

/**
 * Merge the cache slice around `anchorRow` so the anchor stays resident, leaving the live edge
 * when the resident bound cuts the newer tail.
 */
function mergeCachedChatAround(
  state: ChatState,
  conversationId: string,
  cachedMessages: Message[],
  anchorRow: MessageRowRef,
  contextBefore: number,
  tailTruncated = false
): Partial<ChatState> | null {
  const { merged, newestEvicted } = timeline.aroundSlice(
    reconcileCachedChatRows(withoutRowsPastSlice(state.messages.get(conversationId) || [], cachedMessages, tailTruncated), cachedMessages),
    cachedMessages,
    (messages) => findMessageRowIndex(messages, anchorRow),
    contextBefore,
    chatTimelineConfig()
  )
  const update = commitCachedChatMessages(state, conversationId, merged)
  if (!newestEvicted && !tailTruncated) return update
  return { ...update, ...withChatMessageWindow(state, conversationId, { atLiveEdge: false }) }
}

function commitCachedChatMessages(state: ChatState, conversationId: string, merged: Message[]) {
  // XEP-0424: a retraction recorded while this conversation was unloaded applies
  // here, the moment its target becomes resident.
  const resolved = resolvePendingRetractions(state, conversationId, merged)
  const trimmed = resolved.messages

  const window = withChatMessageWindow(state, conversationId, { messages: trimmed })

  // Sidebar preview via the shared policy: the newest previewable message
  // supersedes (or heals) the stored preview — e.g. opening a conversation
  // whose stored preview is a stuck placeholder heals it here.
  const meta = state.conversationMeta.get(conversationId)
  const previous = meta?.lastMessage
  const source = previewSource(previous)
  const reconciled = source ? backfillChatPreviewIdentity(reconcileCachedCorrections([source], trimmed, getStorageScopeJid())[0], trimmed) : source
  const current = stageChatPreview(previous, reconciled)
  const lastMessage = deriveChatPreviewAfterMerge(current, trimmed)
  const changed = lastMessage !== previous
  if (!changed && trimmed === state.messages.get(conversationId)) return null
  if (changed) {
    const draft = draftConversationMaps(state)
    if (draft.patchMeta(conversationId, { lastMessage })) {
      return { ...window, ...draft.commit() }
    }
  }

  return window
}


/** The live edge is the absence of a claim, so reaching it drops the claim. */
function reachChatLiveEdge(state: ChatState, id: string, update: Partial<ChatState> | null): Partial<ChatState> | null {
  const window = withChatMessageWindow(state, id, { atLiveEdge: null })
  return update || window ? { ...update, ...window } : null
}

/** Plugs the conversation window into the shared cache loaders (see shared/cacheLoaders.ts). */
const chatCacheLoaderAdapter: CacheLoaderAdapter<Message, ChatState> = {
  kind: 'chat',
  captureRead: captureChatCacheRead,
  residentOf: (state, id) => state.messages.get(id) || EMPTY_MESSAGE_ARRAY,
  timelineConfig: chatTimelineConfig,
  reconcileAround: reconcileCachedChatRows,
  reconcilePage: (resident, cached) => reconcileCachedCorrections(resident, cached, getStorageScopeJid()),
  verifyRows: (id, rows) => prepareChatRetractionRows(chatStore.getState(), id, rows),
  mergeLatest: mergeCachedChatMessages,
  mergeAround: mergeCachedChatAround,
  commit: (state, id, merged, edge) => {
    const update = commitCachedChatMessages(state, id, merged)
    if (edge === undefined) return update
    if (edge === false) return { ...update, ...withChatMessageWindow(state, id, { atLiveEdge: false }) }
    return reachChatLiveEdge(state, id, update)
  },
  reachLiveEdge: reachChatLiveEdge,
  parked: (state, id) => timeline.isParkedOffLiveEdge(state.messages.get(id) ?? [], state.windowAtLiveEdge.get(id) !== false),
  failure: (operation, error) => {
    const what = { latest: 'messages', around: 'messages around anchor', older: 'older messages', newer: 'newer messages' }[operation]
    console.warn(`Failed to load ${what} from cache:`, error)
  },
}

// A saved record proves the retraction arrived, not that the current archive has no stronger match.
function needsChatRetractionLookup(record: PendingRetraction, slice: Message[], authorOnly = false): boolean {
  if (!messageCache.isMessageCacheAvailable()) return false
  const match = resolveMessageReference(slice, record.targetId, 'archive-first')
  return !!match && match.tier !== 'stanzaId' &&
    (!authorOnly || match.candidates.some(({ message }) => chatMessageAuthor(message, record)))
}

function removeChatPendingRecord(state: ChatState, id: string, record: PendingRetraction): Partial<ChatState> | ChatState {
  const existing = state.pendingRetractions.get(id)
  if (!existing) return state
  const remaining = removePendingRetraction(existing, record)
  if (remaining === existing) return state
  const pendingRetractions = new Map(state.pendingRetractions)
  if (remaining.length) pendingRetractions.set(id, remaining)
  else pendingRetractions.delete(id)
  return { pendingRetractions }
}

function checkDeferredChatRetractions(
  state: ChatState, conversationId: string, slice: Message[],
  stagePageRetraction?: (target: Message, record: PendingRetraction) => boolean,
): Promise<boolean> | undefined {
  const records = state.pendingRetractions.get(conversationId)?.filter(record => needsChatRetractionLookup(record, slice, true))
  if (!records?.length) return
  const scope = getStorageScopeJid()
  const current = captureChatCacheRead(conversationId)
  const sources = [...slice, ...(state.messages.get(conversationId) ?? []),
    ...[...state.previewDeliverySources.values()].filter(source => source.conversationId === conversationId)]
  return Promise.all(records.map(record => {
    const isCurrent = () => current() && !!chatStore.getState().pendingRetractions.get(conversationId)?.includes(record)
    const resolve = () => retractUnresidentChatTarget(conversationId, record, scope, {
      sources, isCurrent,
      deferHeldWrite: target => stagePageRetraction?.(target, record) ?? false,
      onConfirmed: target => {
        forgetSettledPreviewDelivery(scope, [verifiedChatDeletion(target)])
        if (!isCurrent()) return
        const reconcile = (message: Message) => matchesCorrectionTarget(message, target)
          ? messageCache.reconcileVerifiedChatRetraction(message, scope) : message
        chatStore.setState(latest => {
          const rows = latest.messages.get(conversationId)
          const messages = rows?.map(reconcile)
          const window = messages?.some((row, i) => row !== rows?.[i])
            ? withChatMessageWindow(latest, conversationId, { messages }) : null
          const last = latest.conversationMeta.get(conversationId)?.lastMessage
          const source = previewSource(last)
          const draft = draftConversationMaps(latest)
          if (source) {
            const verified = reconcile(source)
            if (verified !== source) draft.patchMeta(conversationId, { lastMessage: stageChatPreview(last, verified) })
          }
          return window || draft.dirty ? { ...window, ...draft.commit() } : latest
        })
      },
    })
    return resolve().then(async outcome => {
      if (outcome === 'lookup-unavailable' && isCurrent()) {
        await new Promise(resolve => setTimeout(resolve, 1000))
        if (isCurrent()) outcome = await resolve()
      }
      if (!isCurrent()) return current()
      if (outcome === 'lookup-unavailable' || outcome === 'unconfirmed') return false
      if (outcome === 'resolved' || outcome === 'consumed') {
        chatStore.setState(latest => removeChatPendingRecord(latest, conversationId, record))
      }
      return true
    }).catch(error => {
      logWarn(`Failed to verify a deferred chat retraction: ${String(error)}`)
      return false
    })
  })).then(results => results.every(Boolean))
}

const provisionalChatRetractions = new WeakMap<Message, {
  original: Message; records: PendingRetraction[]; isCurrent: () => boolean
}>()

async function commitProvisionalChatRetraction(
  message: Message, records: readonly PendingRetraction[], scope: string | null, current: () => boolean,
  page?: readonly Message[], retire = true,
) {
  const result = await messageCache.commitChatReplayRetractions(message, records, scope, page)
  if (!result) return null
  for (const { target } of result.deletions) redactSavedChatTarget(target, scope)
  if (!current()) return null
  if (retire && result.deletions.length) {
    const confirmed = result.deletions.map(({ record, target }) => ({ message: target, retractedAt: new Date(record.retractedAt) }))
    void persistPendingRetractionTombstones({ kind: 'chat', entityId: message.conversationId, accountScope: scope }, confirmed)
      .then(saved => {
        if (!saved) return
        forgetSettledPreviewDelivery(scope, confirmed.map(item => item.message))
        if (!current()) return
        for (const { record } of result.deletions) {
          chatStore.setState(latest => removeChatPendingRecord(latest, message.conversationId, record))
        }
      }, error => logWarn(`Failed to confirm a deferred chat retraction: ${String(error)}`))
  }
  return result
}

/** Nothing can publish or write an unchecked slice after a failed archive read. */
function prepareChatRetractionRows(
  state: ChatState, id: string, rows: Message[], stage?: 'page' | Set<PendingRetraction>,
): Promise<Message[] | null> | undefined {
  const scope = getStorageScopeJid()
  const current = captureChatCacheRead(id)
  const staged = new Map<Message, PendingRetraction[]>()
  const checking = checkDeferredChatRetractions(state, id, rows, stage ? (target, record) => {
    if (!rows.includes(target)) return false
    if (stage === 'page') staged.set(target, [...(staged.get(target) ?? []), record])
    else stage.add(record)
    return true
  } : undefined)
  const exact = state.pendingRetractions.get(id)?.filter(record => rows.some(message =>
    message.stanzaId === record.targetId && chatMessageAuthor(message, record),
  ))
  if (!checking && !exact?.length) return
  return (checking ?? Promise.resolve(true)).then(ready => {
    if (!ready || !current()) return null
    const verified = rows.map(message => {
      const records = staged.get(message)
      if (!records?.length || (message.isRetracted && !isRetractionMaskOnly(message))) {
        return messageCache.reconcileVerifiedChatRetraction(message, scope)
      }
      const retractedAt = new Date(Math.min(...records.map(record => record.retractedAt)))
      const masked: StoredMessage = { ...message, isRetracted: true, retractedAt, retractionMaskOnly: true }
      const display = messageCache.withholdChatPreview(masked)
      provisionalChatRetractions.set(display, { original: message, records, isCurrent: current })
      return display
    })
    if (!exact?.length || stage) return verified
    const records = chatStore.getState().pendingRetractions.get(id)?.filter(record => exact.includes(record)) ?? []
    const replay = resolvePendingRetractions(chatStore.getState(), id, verified, { records })
    return replay.messages.map(message => message.isRetracted ? messageCache.withholdChatPreview(message) : message)
  })
}

/**
 * Replay a conversation's pending retractions against a slice of its messages.
 *
 * Retire a matched record only after the verified ledger entry commits.
 * `persist: false` skips the cache update when the caller's own write carries
 * the tombstone, so a concurrent update cannot race that write.
 */
function resolvePendingRetractions(
  state: ChatState,
  conversationId: string,
  slice: Message[],
  options: { persist?: boolean; records?: readonly PendingRetraction[] } = {}
): { messages: Message[]; confirmedRetraction?: Promise<boolean> } {
  const records = options.records ?? state.pendingRetractions.get(conversationId)
  if (!records?.length) return { messages: slice }
  // Synchronous merges can immediately use a stanza ID, but cannot infer a
  // confirmed archive miss from a partial slice or a restored pending record.
  const pending = options.records ?? records.filter(record => !needsChatRetractionLookup(record, slice))

  const { messages, resolved, remaining } = applyPendingRetractions(
    slice,
    pending,
    chatMessageAuthor
  )
  if (remaining.length === pending.length) return { messages }

  const accountScope = getStorageScopeJid()
  const isCurrent = captureChatCacheRead(conversationId)
  const resolvedRecords = new Set(pending.filter(record => !remaining.includes(record)))
  const durability = options.persist === false
    ? persistPendingRetractionTombstones({ kind: 'chat', entityId: conversationId, accountScope }, resolved)
    : Promise.all(resolved.map(({ message, retractedAt }) =>
        retractChatMessageInStorage(conversationId, message, { retractedAt }, accountScope, undefined, true)
      )).then(results => results.every(Boolean))
  void durability.then(confirmed => {
    if (!confirmed) return
    forgetSettledPreviewDelivery(accountScope, resolved.map(({ message }) => verifiedChatDeletion(message)))
    if (!isCurrent()) return
    chatStore.setState(current => {
      const existing = current.pendingRetractions.get(conversationId)
      if (!existing) return current
      const retained = existing.filter(record => !resolvedRecords.has(record))
      if (retained.length === existing.length) return current
      const next = new Map(current.pendingRetractions)
      if (retained.length) next.set(conversationId, retained)
      else next.delete(conversationId)
      return { pendingRetractions: next }
    })
  }, error => logWarn(`Failed to confirm retraction tombstone: ${String(error)}`))
  const verified = resolved.length ? new Set(resolved.map(({ message }) => message)) : undefined
  return {
    messages: verified ? messages.map(message => verified.has(message) && isRetractionMaskOnly(message)
      ? verifiedChatDeletion(message) : message) : messages,
    confirmedRetraction: resolved.length ? durability : undefined,
  }
}

function getLegacyStorageKey(): string {
  return STORAGE_KEY_BASE
}

/**
 * Extract deduplication keys for a chat message.
 * Uses three tiers of identity (XEP-0359):
 * - stanzaId: server-assigned canonical ID (most reliable, from MAM/server)
 * - originId: sender-assigned stable ID (survives archiving, for echo dedup)
 * - from+id: stanza attribute combo (fallback for legacy/bridge messages)
 */
function getChatMessageKeys(m: Message): string[] {
  return identityKeys(CHAT_SCOPE, m)
}

/** Timeline config for the shared resident-window machine (see shared/messageTimeline.ts). */
export function chatTimelineConfig(): timeline.TimelineConfig<Message> {
  return {
    getKeys: getChatMessageKeys,
    sameMessage: sameChatMessage,
    getMergeCandidates: (incoming, candidates) => candidates.filter(candidate => !chatArchiveConflict(incoming, candidate)),
    windowSize: getResidentWindowSize(),
    kind: 'chat',
  }
}

/**
 * Chat state interface for 1:1 conversations.
 *
 * Manages direct message conversations, message history, typing indicators,
 * drafts, and MAM (Message Archive Management) state. Conversations and messages
 * are persisted to localStorage for offline access.
 *
 * @remarks
 * Most applications should use the `useChat` hook instead of accessing this
 * store directly. The hook provides a cleaner API with memoized actions.
 *
 * The store separates entity data (stable) from metadata (frequently-changing)
 * to enable fine-grained subscriptions:
 * - `conversationEntities`: Rarely changes (id, name, type)
 * - `conversationMeta`: Changes often (unreadCount, lastMessage, etc.)
 * - `conversations`: Combined view for backward compatibility
 *
 * @example Direct store access (advanced)
 * ```ts
 * import { chatStore } from '@fluux/sdk'
 *
 * // Get all conversations (combined entity + metadata)
 * const conversations = chatStore.getState().conversations
 *
 * // Subscribe to metadata only (sidebar optimization)
 * chatStore.subscribe(
 *   (state) => state.conversationMeta,
 *   () => console.log('Metadata changed')
 * )
 * ```
 *
 * @category Stores
 */
interface ChatState {
  // Separated entity/metadata for fine-grained subscriptions
  conversationEntities: Map<string, ConversationEntity>
  conversationMeta: Map<string, ConversationMetadata>
  // Combined view for backward compatibility (computed from entities + meta)
  conversations: Map<string, Conversation>
  messages: Map<string, Message[]>
  activeConversationId: string | null
  // True while activateConversation() is hydrating a conversation's cache before
  // it becomes active. Lets the UI hold a neutral loading surface during the async
  // gap instead of flashing the "nothing selected" empty state on tab switch.
  activationPending: boolean
  /** The conversation the newest activateConversation call asked for, set when it starts (null when it asked for none). */
  activationTarget: string | null
  openingReadAnchor?: { conversationId: string; row: MessageRowRef }
  // Archived conversation IDs - hidden from main list but reappear on new activity
  archivedConversations: Set<string>
  // Typing indicators: conversationId -> Set of JIDs currently typing (ephemeral, not persisted)
  typingStates: Map<string, Set<string>>
  // Easter egg animation state (ephemeral, not persisted)
  activeAnimation: { conversationId: string; animation: string; senderName?: string } | null
  // Message drafts per conversation (persisted to localStorage)
  drafts: Map<string, string>
  // XEP-0313: MAM query state per conversation (ephemeral, not persisted)
  mamQueryStates: Map<string, HistoryQueryState>
  // Persisted history-gap intervals per conversation (in the account-scoped chat
  // blob; drives the gap marker). Parity with roomStore.roomGaps.
  conversationGaps: GapMap
  // Persisted contiguous-with-live coverage per conversation (positive twin of
  // conversationGaps; survives fresh sessions and gap closure). Parity with
  // roomStore.roomCoverage. See shared/mamCoverage.ts.
  conversationCoverage: Map<string, CoverageRecord>
  // XEP-0424 retractions whose target was not resident when they arrived (only the
  // ACTIVE conversation keeps messages in RAM, and a target older than the loaded
  // slice is absent even there). Persisted so the tombstone still lands after a
  // reload; each record clears the moment its target loads. See
  // shared/pendingRetractions.ts.
  pendingRetractions: Map<string, PendingRetraction[]>
  previewDeliverySources: Map<string, Message>
  // Target message to scroll to after navigation (ephemeral, not persisted)
  targetMessageId: string | MessageRowRef | null
  // Session-only new-message divider per conversation (jid -> messageId). Derived
  // at activation from the read pointer; never persisted (absent from serializeState).
  firstNewMessageMarkers: Map<string, MessageRowRef>
  // Session-only: how many messages sit under each conversation's divider. Seeded when the divider
  // is placed and incremented by rows reaching the bottom below it; never persisted (absent from partialize).
  firstNewMessageCounts: Map<string, notifState.DividerCount>
  // Sliding window: whether a conversation's resident `messages` array is at the live
  // edge (holds the newest history) so an incoming live message can be appended.
  // Semantics: ABSENT or `true` = at the live edge (append); only an explicit `false`
  // gates the append in addMessage. Window transitions are documented in
  // docs/MAM_CATCHUP.md under "Resident windows away from the live edge".
  // EPHEMERAL: never persisted (absent from partialize) — on reload the resident array
  // is rebuilt from the newest window, so a stale `false` would wrongly gate live
  // messages. This is why the flag lives here and NOT in the persisted conversationMeta.
  windowAtLiveEdge: Map<string, boolean>
  // The last message that genuinely ARRIVED in each conversation, as opposed to
  // the last message we currently DISPLAY (conversationMeta.lastMessage).
  //
  // Written only by addMessage for an explicitly live arrival, past the duplicate
  // early-returns — so it changes exactly once per delivered message and never for
  // a duplicate echo, a MAM or cache merge, or a preview swap. That makes it the
  // authoritative "a message arrived" signal for notification consumers, which
  // must not fire twice for one message.
  //
  // lastMessage cannot serve that role: it is display state and legitimately
  // moves BACKWARDS as well as forwards (a merge demotes it off a bodiless
  // placeholder onto an older previewable message; addMessage sets it from an
  // offline-replay message with no timestamp guard). Diffing it re-reads an
  // already-delivered message as new — see useNotificationEvents.
  //
  // EPHEMERAL: never persisted (absent from partialize). A restored arrival
  // would be re-read as a fresh delivery on the next launch.
  lastArrivedMessage: Map<string, Message>
  /**
   * Monotonic per-conversation versions incremented whenever `appendLive`
   * places a genuine arrival before the resident timeline's live edge.
   *
   * @remarks
   * Stable public API. The versions are ephemeral and reset with the store.
   */
  interiorPlacementVersions: Map<string, number>

  // Computed
  activeConversation: () => Conversation | null
  activeMessages: () => Message[]
  isArchived: (id: string) => boolean
  /** Get all non-archived conversations (visible in sidebar) */
  activeConversations: () => Conversation[]
  /**
   * Active (non-archived) conversation ids, sorted by last activity (most recent
   * first). Referentially stable under useShallow when order/membership is
   * unchanged — the sidebar subscribes to this instead of the full conversation
   * objects, so presence churn and per-conversation metadata updates don't
   * re-render the whole list (each row self-subscribes by id).
   */
  conversationSidebarIds: () => string[]
  /** Archived conversation ids, sorted by last activity (most recent first). */
  archivedConversationSidebarIds: () => string[]

  // Actions
  setActiveConversation: (id: string | null, readContext?: { anchor: MessageRowRef; through: number }) => void
  /**
   * Hydrate the conversation's recent history from the IndexedDB cache, then mark it active.
   *
   * Prefer this over `setActiveConversation` for user-facing activation: only live messages
   * are kept in memory, so activating without hydration renders an empty view (until a manual
   * scroll loads history) and computes the unread marker without historical context.
   * A message target is published only on activation. Repeated opens of the same pending
   * conversation share the read and keep the latest explicit target.
   * If a newer activation starts while the cache read is in flight, the stale one is dropped.
   * Passing `null` deactivates immediately without touching the cache.
   */
  activateConversation: (id: string | null, targetMessageId?: string | MessageRowRef) => Promise<void>
  addConversation: (conv: Conversation) => void
  updateConversationName: (id: string, name: string) => void
  deleteConversation: (id: string) => void
  /**
   * A delayed incoming message a resumed stream resent commits once the local
   * archive was checked for it. It counts as unread unless the archive holds a
   * copy and the conversation's preview is that message or a newer one, which
   * shows the conversation's state already counted it. Later arrivals and message
   * updates for its conversation wait behind that check.
   */
  addMessage: (msg: Message, options?: { isLiveArrival?: boolean; resentAfterResume?: boolean; onAccepted?: () => void }) => void
  markAsRead: (conversationId: string) => void
  /** Esc / mark-all-read: use the resident tail (lastMessage if empty) as a
   *  candidate under `advance` / `hasFloorResolutionEvidence` in `shared/readPointer.ts`.
   *  Zero the unread count and drop the divider. The MDS publisher observes
   *  pointer changes through conversationMeta. */
  markReadToNewest: (conversationId: string) => void
  clearFirstNewMessageId: (conversationId: string) => void
  /** Recompute the session-only "New messages" divider from the current read pointer
   *  for this conversation. Forward-only and idempotent: repositions the
   *  divider to the first unread message after the pointer when one exists. Never clears an
   *  existing divider when the pointer is at the newest (nothing unread) — that state is kept
   *  alive deliberately after a FAB jump-to-present so the jump-to-last-read pill can offer a
   *  return; clearing is owned by the explicit read-through / mark-read paths.
   *  No-op when there is no existing divider. Touches nothing but firstNewMessageMarkers.
   *  Only meaningful for the ACTIVE conversation: that is where the resident `messages` array
   *  lives. On a deactivated conversation `setActiveConversation` deletes the messages entry, so
   *  the recompute sees an empty array and would SILENTLY clear the divider — callers must only
   *  invoke this for the active conversation. */
  resyncDividerToReadPointer: (conversationId: string) => void
  advanceReadPointer: (conversationId: string, row: MessageRowRef) => void
  /**
   * XEP-0490: apply a remote device's last-displayed marker. Advances
   * the read pointer forward-only. Pending and ordering semantics are owned by
   * the shared `readMarkerSync` resolver.
   */
  applyRemoteDisplayed: (
    conversationId: string,
    stanzaId: string,
    messagesOverride?: Message[],
  ) => void
  /**
   * XEP-0490: drop a stashed marker proven unusable for this chat.
   * Guarded on `stanzaId`; moves no read pointer.
   */
  discardPurgedRemoteDisplayed: (conversationId: string, stanzaId: string, sessionCurrent?: () => boolean) => void
  /** XEP-0490: order the stashed marker against the message cache. Resolves, once applied, to whether the cache holds it. */
  resolvePendingRemoteDisplayedFromCache: (conversationId: string) => Promise<boolean>
  /** XEP-0490: order the stashed marker against its archived row, fetched by id. Stores nothing. */
  placeRemoteDisplayedRow: (conversationId: string, stanzaId: string, row: Message, isCurrent?: () => boolean, positionOnly?: true) => Promise<void>
  resolveReadContextBehindBoundary: (conversationId: string, marker: string, row: Message, apply?: boolean, isCurrent?: () => boolean) => Promise<boolean>
  /** Whether the coverage record's oldest message is still cached; drops a record whose bottom is gone. */
  verifyConversationCoverageBottom: (conversationId: string) => Promise<boolean>
  pendingArchiveWrite: (conversationId: string) => Promise<boolean> | undefined
  hasConversation: (id: string) => boolean
  restoreMissingRosterChats: () => Promise<void>
  archiveConversation: (id: string) => void
  unarchiveConversation: (id: string) => void
  beginReconnectArchiveCapture: () => { isCurrent: () => boolean; finish: () => void }
  /** Batch-add/update conversations from server sync in a single state update. */
  mergeServerConversations: (convs: Array<{ id: string; name: string; type: 'chat' | 'groupchat'; archived: boolean }>, readback?: true) => void
  setTyping: (conversationId: string, jid: string, isTyping: boolean) => void
  clearAllTyping: () => void
  updateReactions: (conversationId: string, messageId: ChatMessageTarget, reactorJid: string, emojis: string[], timestamp?: number, unauthenticated?: true) => void
  /** Attach a link preview, or remove it. An encrypted message ignores one whose sender encryption did not prove. */
  updateLinkPreview: (conversationId: string, messageId: ChatMessageTarget, linkPreview: LinkPreview | undefined, unauthenticated?: true) => void
  updateMessage: (
    conversationId: string,
    messageId: ChatMessageTarget,
    updates: Partial<StoredMessage>,
    retractionReference?: string,
    correctionActor?: MessageActor,
    onCorrectionMissing?: (reason?: 'refused') => void,
    onCorrectionResolved?: (message: StoredMessage, isCurrent: () => boolean) => void
  ) => void
  /**
   * Show a sent message as not delivered because the server can no longer confirm
   * it, in the resident rows and the saved history, in order with cache hydration.
   * A row with an archive id or a server's own error keeps what it has, and a
   * server's error shown on a copy but missing from history is saved.
   * @returns whether this is settled: false means retry, because history does not hold the outcome yet
   */
  markUnconfirmedDelivery: (conversationId: string, messageId: string) => Promise<boolean>
  clearMessageStanzaId: (conversationId: string, stanzaId: string) => void
  /**
   * Hard-remove a message from the conversation, the search index, and the
   * durable cache. Used when a stanza that was provisionally stored as a
   * message turns out not to be one — e.g. a deferred-decrypted bodiless
   * signal (XEP-0444 reaction) whose "[could not decrypt]" placeholder must
   * disappear once the real reaction is applied to its target.
   */
  removeMessage: (conversationId: string, messageId: ChatMessageTarget) => void
  /**
   * Reconcile a non-active conversation's unread count against the durable
   * archive: a coverage-gated cursor count from the effective read
   * boundary, plus the transient (`noLocalStore`) overlay, capped at 999 —
   * never a bounded resident/cache slice. Commits only a derivation that is
   * exact for the history it covers; every uncertain case (un-migrated/pending
   * read state, a pointerless derivation below the shown count, incomplete
   * coverage) leaves the last TRUSTED count untouched rather than writing a
   * provisional one. With a read pointer the committed count is exact. Without
   * one it is a lower bound: the derivation sees history from the floor only,
   * and a higher one replaces unread from before the floor rather than adding
   * to it (see `pointerlessDefers`). `mentionsCount` is
   * never written here (see `readState.ts`'s `RecomputeOutcome` doc). Latest-
   * wins across concurrent recounts for the same conversation.
   *
   * Called after a deferred-decrypt drops a bodiless-signal placeholder
   * (reaction/retraction) that had been provisionally counted as unread —
   * {@link removeMessage} clears the row but not the phantom badge it left
   * behind — and after any transient-overlay mutation that reports a change.
   *
   * No-op for the active conversation by default: most triggers (message
   * arrival, transient-overlay changes) are already
   * reconciled for the active conversation by their own synchronous path
   * (`onMessageReceived`'s live-edge convergence), so racing an async
   * archive recompute against that would be redundant at best. The one
   * exception is `{ allowActive: true }`: callers that establish new durable
   * counting input while the entity is active must opt into the guarded
   * archive derivation.
   */
  recomputeUnreadForConversation: (conversationId: string, options?: { allowActive?: boolean }) => Promise<void>
  /**
   * XEP-0424: apply an incoming retraction, deferring it when its target is not
   * resident. Applies immediately (and writes through to the durable cache) when
   * the target is in the window; otherwise records it and replays it the moment
   * the target arrives live or loads from the cache. Only the message's own
   * author can retract it — a mismatched actor is dropped, never tombstoned.
   *
   * @param actorJid - Bare JID the retraction came from.
   */
  recordPendingRetraction: (conversationId: string, targetId: string, actorJid: string, arrival?: object, unauthenticated?: true) => void
  getMessage: (conversationId: string, messageId: ChatMessageTarget) => Message | undefined
  /**
   * Epoch ms of the conversation's persisted last-known message (the entity
   * preview), or undefined. Used as a last-resort forward catch-up cursor so a
   * persisted conversation whose message cache is empty this run still
   * forward-fills its offline gap instead of a `before:''` fetch-latest.
   */
  getConversationLastTimestamp: (conversationId: string) => number | undefined
  triggerAnimation: (conversationId: string, animation: string, senderName?: string) => void
  clearAnimation: () => void
  // Draft management
  setDraft: (conversationId: string, text: string) => void
  getDraft: (conversationId: string) => string
  clearDraft: (conversationId: string) => void
  // XEP-0313: MAM (Message Archive Management)
  setMAMLoading: (conversationId: string, isLoading: boolean, requestId?: string) => void
  setMAMError: (conversationId: string, error: string | null, requestId?: string) => void
  /**
   * Merge MAM messages into conversation and update query state.
   * @param conversationId - Conversation JID
   * @param messages - Messages from MAM query
   * @param page - RSM pagination response
   * @param complete - Whether server indicated query is complete
   * @param direction - Query direction: 'backward' for older history, 'forward' for catching up
   */
  mergeMAMMessages: (
    conversationId: string,
    messages: Message[],
    page: PageInfo,
    complete: boolean,
    direction: HistoryQueryDirection,
    options?: ArchiveMergeOptions,
  ) => void
  /**
   * Strip a purged archive id from the persisted gap anchor (`startId`),
   * keeping the `start` timestamp so the next catch-up resume uses the
   * timestamp fallback and progresses. Called via the `chat:mam-anchor-purged`
   * binding when an `after:`-anchored query hit item-not-found. Only strips a
   * MATCHING id — a gap whose anchor already advanced is left untouched.
   */
  clearConversationGapAnchor: (conversationId: string, purgedStartId: string) => void
  /** Persisted contiguous-with-live coverage record, if any. */
  getConversationCoverage: (conversationId: string) => CoverageRecord | undefined
  /** Drop the coverage record; with `ifBottomId`, only when it matches
   *  `bottomId` (purge-event guard — the anchor is known gone). */
  clearConversationCoverage: (conversationId: string, ifBottomId?: string) => void
  getMAMQueryState: (conversationId: string) => HistoryQueryState
  resetMAMStates: () => void
  /**
   * Update only the lastMessage preview for a conversation without affecting the messages array.
   * Used for background preview refresh to sync sidebar with server state after being offline.
   * @param conversationId - Conversation JID
   * @param lastMessage - The most recent message from MAM
   */
  updateLastMessagePreview: (conversationId: string, lastMessage: Message) => void
  /** See ChatBindings.refreshLastMessageContent in core/types/storeBindings.ts for the contract. */
  refreshLastMessageContent: (conversationId: string, messageId: ChatMessageTarget, updates: Partial<StoredMessage>) => void
  resolveCorrectionReferences: (conversationId: string, targetId: string, actor: MessageActor) => Promise<CorrectionReferences | null | undefined>
  saveDateLookupPage: (conversationId: string, messages: Message[], reachesLive: boolean, stillOpening?: () => boolean, verifiedAnchor?: Message) => Promise<boolean>
  reconcileHistoryMessages: (messages: Message[]) => Promise<Message[]>
  filterLegacyChatReplays: (messages: Message[]) => Promise<Message[]>
  settleLegacyArchiveMarker: (position: Message, sessionCurrent: () => boolean) => Promise<void>
  admitLegacyChatRecovery: (placeholder: Message, updates: Partial<StoredMessage>) => Promise<boolean>
  /**
   * Return the cached slice, hydrating the resident window unless `peek` or `oldest` is set.
   * A latest-N read preserves a nonempty window parked off the live edge; use
   * {@link recenterToLatest} to replace it. `oldest` selects the ascending cache bottom for
   * pointer-walk seeding and must never make that slice resident.
   */
  loadMessagesFromCache: (conversationId: string, options?: { limit?: number; before?: Date; peek?: boolean; oldest?: boolean }) => Promise<Message[]>
  /**
   * Hydrate around an anchor for scroll restore or search/activity navigation. The resident
   * bound preserves the anchor using {@link timeline.aroundSlice}; the returned cache slice can
   * be larger than the resulting resident window. Returns an empty slice if the anchor is absent.
   * A cancelled positioning request leaves the resident window unchanged.
   */
  loadMessagesAroundFromCache: (conversationId: string, anchorRow: MessageRowRef, options?: { before?: number; after?: number }, signal?: AbortSignal) => Promise<Message[]>
  loadOlderMessagesFromCache: (conversationId: string, limit?: number) => Promise<Message[]>
  /**
   * Mirror of {@link loadOlderMessagesFromCache} for the opposite direction: loads the next-newer
   * cache slice AFTER the resident newest message and appends it, evicting the OLDEST resident
   * messages at the bound (keep-newest) instead of the newest. Used to slide the window back down
   * after a scroll-back has moved it off the live edge. Sets the conversation's live-edge flag when
   * the cache has nothing newer left (the window has reached the tail).
   */
  loadNewerMessagesFromCache: (conversationId: string, limit?: number) => Promise<Message[]>
  /**
   * Jump-to-latest: reset the resident window to the newest slice from cache and mark the window
   * at the live edge, including when {@link loadMessagesFromCache} preserves a parked window.
   * Resolves false when the cache could not be read: the window is released to the live edge
   * without its newest messages, and the caller fetches them from the archive.
   */
  recenterToLatest: (conversationId: string) => Promise<boolean>
  setTargetMessageId: (id: string | MessageRowRef | null) => void
  switchAccount: (jid: string | null) => void
  reset: () => void
}

// Serializes this store's archive-page writes; see shared/archiveSaveChain.ts.
const conversationArchiveSaves = createArchiveSaveChain()
const legacyArrivalWrites = new Map<string, Promise<boolean>>()
const waitForChatReplayWrites = (id: string) => Promise.all([
  conversationArchiveSaves.pending(id), legacyArrivalWrites.get(id),
])
// Later arrivals and message updates wait behind the local archive or ledger check
// so they keep their order and find its message.
const chatMessageArrivals = new Map<string, Promise<void>>()
// A coalesced snapshot confirms all earlier mutations to the same account.
let chatMetadataRevision = 0
let savedChatMetadataRevision = 0
const chatMetadataWaiters = new Set<() => boolean>()

function settleChatMetadataWaiters(): void {
  for (const release of chatMetadataWaiters) {
    if (release()) chatMetadataWaiters.delete(release)
  }
}

function confirmChatMetadata(revision: number): void {
  savedChatMetadataRevision = revision
  if (chatMetadataWaiters.size) queueMicrotask(settleChatMetadataWaiters)
}

function afterChatMetadataSaved(
  revision: number,
  isCurrent: ReturnType<typeof captureChatCacheRead>,
  recover: () => void,
  onDiscard: () => void,
): void {
  const release = () => {
    if (isCurrent()) {
      if (savedChatMetadataRevision < revision) return false
      recover()
    } else if (isCurrent.discarded()) onDiscard()
    return true
  }
  if (!release()) chatMetadataWaiters.add(release)
}

/**
 * Commits an arrival in the conversation's arrival order: at once when no earlier
 * arrival is still pending and there is nothing to check, otherwise once both are
 * done, with the archive copies `check` found. Dropped when the account or
 * conversation changed.
 */
function commitChatArrivalInOrder(
  conversationId: string,
  check: (() => Promise<Message[] | null>) | undefined,
  commit: (heldCopies: Message[]) => void,
  discard?: () => void,
  cancelled?: () => void,
): void {
  const previous = chatMessageArrivals.get(conversationId)
  if (!previous && !check) {
    commit([])
    return
  }
  const isCurrent = captureChatCacheRead(conversationId)
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  chatMessageArrivals.set(conversationId, pending)
  void (async () => {
    let heldCopies: Message[] | null = []
    try {
      if (previous) await previous
      if (check && isCurrent()) heldCopies = await check()
    } catch (error) {
      // Counting a copy twice is the smaller harm than dropping a message.
      logWarn(`Chat arrival archive check failed: ${String(error)}`)
    } finally {
      if (chatMessageArrivals.get(conversationId) === pending) chatMessageArrivals.delete(conversationId)
      // Resolving only queues the waiters, so the commit below lands before any of them runs.
      finish()
    }
    if (isCurrent() && heldCopies) commit(heldCopies)
    else {
      if (isCurrent.discarded()) discard?.()
      cancelled?.()
    }
  })()
}

/**
 * Whether the conversation's state already took in the message these archive
 * copies hold: its preview is that message or a newer one. The archive alone
 * cannot say so, because the store saves its state at most once a second: a tab
 * killed just after a message arrived keeps the message in the archive but
 * restores a state that never counted it. A preview of the same instant proves
 * nothing, since delay stamps are often whole seconds.
 */
function stateHoldsChatCopy(state: ChatState, conversationId: string, heldCopies: Message[]): boolean {
  if (heldCopies.length === 0) return false
  const preview = state.conversationMeta.get(conversationId)?.lastMessage
    ?? state.conversations.get(conversationId)?.lastMessage
  if (!preview) return false
  if (heldCopies.some(copy => sameChatMessage(preview, copy))) return true
  const previewTime = preview.timestamp?.getTime()
  return previewTime !== undefined && heldCopies.every(copy => copy.timestamp.getTime() < previewTime)
}

/** Runs `retry` once the conversation's pending arrivals commit; false when none is pending. */
function deferBehindChatArrivals(conversationId: string, retry: () => void, discard?: () => void): boolean {
  const pending = chatMessageArrivals.get(conversationId)
  if (!pending) return false
  const isCurrent = captureChatCacheRead(conversationId)
  void pending.then(() => {
    if (isCurrent()) retry()
    else if (isCurrent.discarded()) discard?.()
  })
  return true
}

const chatEntityEpoch = new Map<string, number>()
const isChatReadActive = (state: ChatState, id: string) => !state.activationPending && state.activeConversationId === id

function chatReadView(state: ChatState, conversationId: string): ReadStateView | undefined {
  // `conversations` is a compat map rebuilt from the entity maps on commit, and
  // the persist middleware can restore it without `conversationMeta`: either
  // one proves the conversation exists.
  const meta = state.conversationMeta.get(conversationId)
  const conv = state.conversations.get(conversationId)
  if (!meta && !conv) return undefined
  return {
    readPointer: meta?.readPointer ?? conv?.readPointer,
    unreadCount: meta?.unreadCount ?? conv?.unreadCount ?? 0,
    mentionsCount: 0,
    messages: state.messages.get(conversationId) ?? [],
    atLiveEdge: state.windowAtLiveEdge.get(conversationId) !== false,
    isActive: isChatReadActive(state, conversationId),
    divider: state.firstNewMessageMarkers.get(conversationId),
    lastMessage: meta?.lastMessage ?? conv?.lastMessage,
    pendingRemoteMarker: meta?.pendingRemoteDisplayedStanzaId ?? conv?.pendingRemoteDisplayedStanzaId,
    displacedRemoteMarker: (meta ?? conv)?.displacedRemoteDisplayedStanzaId,
    historyFloor: meta?.historyFloor ?? conv?.historyFloor,
  }
}

/**
 * The rows that order a marker against the read pointer. An exact pointer orders by position and
 * needs only the marker; a floor needs its own named row too, read from the cache when it holds it.
 */
async function withFloorPointerRow(conversationId: string, marker: Message): Promise<Message[]> {
  const pointer = chatStore.getState().conversationMeta.get(conversationId)?.readPointer
  if (pointer?.order.role !== 'floor') return [marker]
  const ref = pointerRowRef(pointer)
  if (isMessageRow(marker, ref)) return [marker]
  const pointerRow = await messageCache.getMessage('chat', conversationId, ref.id, ref)
  return sortMessagesByTimestamp(pointerRow && isMessageRow(pointerRow, ref) ? [marker, pointerRow] : [marker], 'chat')
}

/** Cached rows read when resolving a 1:1 read position to publish (#1175). */
const PUBLISH_CACHE_LOOKBACK = 50

export const chatReadTracker = createReadTracker('chat', {
  storage: {
    read: (conversationId) => chatReadView(chatStore.getState(), conversationId),
    update: (conversationId, change) => chatStore.setState((state) => {
      const view = chatReadView(state, conversationId)
      if (!view) return state
      const patch = change(view)
      if (!patch) return state
      const next: Partial<ChatState> = {}
      const read = readFieldsOf(patch)
      if (read) {
        const { mentionsCount: _mentions, ...conversationRead } = read
        const draft = draftConversationMaps(state)
        draft.setMeta(conversationId, {
          ...(draft.getMeta(conversationId) ?? { unreadCount: 0, readPointer: undefined }),
          ...conversationRead,
        })
        Object.assign(next, draft.commit())
      }
      if (patch.divider !== undefined) {
        next.firstNewMessageMarkers = withDivider(state.firstNewMessageMarkers, conversationId, patch.divider)
      }
      if (patch.becomesActive) {
        next.activeConversationId = conversationId
        next.targetMessageId = chatActivationJump(conversationId)
        if (state.activationTarget === conversationId) next.activationPending = false
      }
      return next
    }),
  },
  recount: (conversationId, options) => {
    const store = chatStore.getState()
    void (options ? store.recomputeUnreadForConversation(conversationId, options) : store.recomputeUnreadForConversation(conversationId))
  },
  loadStashedMarkerRows: async (conversationId, stanzaId) => {
    const marker = await messageCache.readChatMessageByArchiveId(conversationId, stanzaId)
    return marker === null ? null : marker ? withFloorPointerRow(conversationId, marker) : []
  },
  captureCacheRead: captureChatCacheRead,
  pendingArchiveWrite: conversationArchiveSaves.pending,
  hasArchivedAction: async (id, marker) => !!await messageCache.getArchivedAction(id, marker, getStorageScopeJid() ?? ''),
  loadPublishCandidates: async (conversationId, pointer) => {
    if (!messageCache.isMessageCacheAvailable()) return null
    // `before` is exclusive, so probe one millisecond past the pointer to include the row sitting
    // exactly on it; it also forces the backwards cursor, so `limit` yields the NEWEST rows. `after`
    // pins the range inside this conversation — without it the cursor walks every lower-sorting
    // conversation's rows when this one has nothing to return.
    return messageCache.getMessages('chat', conversationId, {
      after: new Date(0),
      before: new Date(pointer.order.timestamp + 1),
      limit: PUBLISH_CACHE_LOOKBACK,
    })
  },
  historyCaughtUp: (conversationId) =>
    isCaughtUpForCounting(mamState.getMAMQueryState(chatStore.getState().mamQueryStates, conversationId)),
  coverageRecord: (conversationId) => chatStore.getState().conversationCoverage.get(conversationId),
  resolveCoverageBottom: (conversationId, record) => resolveCoverageBottom(conversationId, record, false),
  invalidateCoverage: (conversationId, record) => chatStore.setState((state) => {
    if (state.conversationCoverage.get(conversationId) !== record) return state
    const next = clearCoverageEntry(state.conversationCoverage, conversationId)
    if (!next) return state
    chatArchiveMerge.noteCountingCoverageInvalidated(conversationId, record)
    return { conversationCoverage: next }
  }),
  countUnreadFromArchive: (conversationId, range) => messageCache.countUnreadInArchive('chat', conversationId, range),
  archiveReadyForCounting: (conversationId) => {
    const mam = mamState.getMAMQueryState(chatStore.getState().mamQueryStates, conversationId)
    return !conversationArchiveSaves.has(conversationId) && isCaughtUpForCounting(mam)
  },
})

const chatArchiveMerge = createArchiveMerge<Message>('chat', {
  // The cache and the entity, not the account scope: a deferred commit is guarded exactly as the
  // merge that computed it was.
  captureEntity: (conversationId) => {
    const cacheEpoch = chatCacheEpoch
    const entityEpoch = currentChatEntityEpoch(conversationId)
    return () => chatCacheEpoch === cacheEpoch && currentChatEntityEpoch(conversationId) === entityEpoch
  },
  applyDeferred: (conversationId, change, guards, transition) => chatStore.setState((state) => {
    // A later merge may have moved the gap or the record on; only the exact value this merge
    // computed from may be transitioned, and reference equality is what proves it. A lost race
    // leaves a lagging cursor, never a skipping one.
    const out: Partial<ChatState> = {}
    if ('gaps' in change && state.conversationGaps.get(conversationId) === guards.gap) {
      const next = new Map(state.conversationGaps)
      if (change.gaps) next.set(conversationId, change.gaps)
      else next.delete(conversationId)
      out.conversationGaps = next
    }
    if (change.coverage && state.conversationCoverage.get(conversationId) === guards.coverage) {
      out.conversationCoverage = new Map(state.conversationCoverage).set(conversationId, change.coverage)
      // This is the write that first carries the new record.
      noteCoverageTransition(getScopedStorageKey(), conversationId, transition)
    }
    return Object.keys(out).length > 0 ? out : state
  }),
  // A chat's gaps and coverage ride the store's persisted blob, so only the transition is noted.
  noteApplied: (conversationId, applied) => {
    if (applied.coverage) noteCoverageTransition(getScopedStorageKey(), conversationId, applied.transition)
  },
  replayRetractions: (conversationId, page) => {
    const replay = resolvePendingRetractions(chatStore.getState(), conversationId, page, { persist: false })
    return replay.messages
  },
  lastHeldTimestamp: (conversationId) => chatStore.getState().getConversationLastTimestamp(conversationId),
  saveRows: async (rows) => {
    const scope = getStorageScopeJid()
    const saved = await messageCache.saveMessages('chat', rows)
    if (saved) forgetSettledPreviewDelivery(scope, rows)
    return saved
  },
  saves: conversationArchiveSaves,
  readTracker: chatReadTracker,
  pendingRemoteMarker: (conversationId) =>
    chatReadView(chatStore.getState(), conversationId)?.pendingRemoteMarker,
  coverageOf: (conversationId) => chatStore.getState().conversationCoverage.get(conversationId),
  subscribeCoverage: (conversationId, listener) => chatStore.subscribe((state, previous) => {
    const next = state.conversationCoverage.get(conversationId)
    const prior = previous.conversationCoverage.get(conversationId)
    if (next !== prior) listener(next, prior)
  }),
})

function currentChatEntityEpoch(conversationId: string): number {
  return chatEntityEpoch.get(conversationId) ?? 0
}

/**
 * This store's half of `readStateGeneration`, which is what consumers call. Kept
 * here because both counters are module scope, bumped by this store's own teardown.
 */
export function chatReadStateGeneration(conversationId: string): ReadStateGeneration {
  return { store: chatCacheEpoch, entity: currentChatEntityEpoch(conversationId) }
}

let chatCacheEpoch = 0

/** Test-only: drop all per-conversation archive-save chain entries. */
export function _resetChatArchiveSavesForTesting(): void {
  conversationArchiveSaves.clear()
  legacyArrivalWrites.clear()
  chatMessageArrivals.clear()
  chatCacheEpoch++
}

/**
 * Read state as it may appear ON DISK, which is not the same shape as in memory.
 *
 * `lastSeenMessageId` / `lastReadAt` were deleted from the live types in #1081,
 * but blobs written by every release before it still carry them and nothing
 * else. {@link scheduleReadPointerBackfill} reads them here to build the
 * `readPointer` those users have never had. Deleting them from this type would
 * silently orphan every pre-#1081 read position — and the pointer is
 * forward-only, so a position lost that way never comes back.
 *
 * `serializeState` WRITES them back for any conversation that still has no
 * `readPointer` (see {@link unmigratedLegacyReadState}). The migration resolves
 * nothing at all in several legitimate cases — an id the message cache no longer
 * holds, a timestamp older than every cached message, a single failed IndexedDB
 * open — and dropping the source values on the first persist would turn a
 * retryable miss into permanent loss: the next launch would find a conversation
 * with neither a pointer nor anything to build one from, and would fall back to
 * counting unread from its `historyFloor` creation watermark instead of the read
 * position these fields still encode.
 */
interface PersistedReadState {
  lastSeenMessageId?: string
  lastReadAt?: Date | string
}

/** The legacy pair as it exists in memory, dates already parsed. */
interface LegacyReadState {
  lastSeenMessageId?: string
  lastReadAt?: Date
}

/**
 * This blob is a verbatim `JSON.stringify` of the live objects, so the pointer
 * goes to disk in its in-memory shape: `tiebreak` under its own name, keeping
 * its `id`, and `timestamp` as an ISO string. That differs from
 * `serializeReadPointer`'s epoch-ms, id-less form used by room read state and
 * the state snapshot; `deserializeReadPointer` reads both.
 */
type PersistedConversationMetadata = ConversationMetadata & PersistedReadState
type PersistedConversation = Conversation & PersistedReadState

/**
 * Legacy read state still waiting to become a `readPointer`, keyed by the
 * storage key the state it came from is written back under.
 *
 * Captured at rehydrate by {@link deserializeState} and re-emitted by
 * {@link serializeState} until a pointer lands, which makes the #1081 migration
 * idempotent and retryable across launches rather than one-shot.
 *
 * Keyed by storage key, not merely held as "the last blob loaded", because the
 * key is the only thing that ties these values to the account they belong to. An
 * account switch that finds no blob for the new account never re-enters
 * `deserializeState`, so a single unkeyed map would survive into the new
 * account's writes — and two accounts talking to the same contact share a
 * conversation id, so the previous account's read position would be migrated
 * into the new account's conversation. Keying by storage key makes that
 * impossible: a lookup under the new account's key simply misses.
 */
const unmigratedLegacyReadState = new Map<string, Map<string, LegacyReadState>>()

function invalidateChatEntity(conversationId: string): void {
  for (const [key, { original }] of pendingPreviewDeliveries) {
    if (original.conversationId === conversationId) pendingPreviewDeliveries.delete(key)
  }
  chatEntityEpoch.set(conversationId, currentChatEntityEpoch(conversationId) + 1)
  conversationArchiveSaves.cancel(conversationId)
  legacyArrivalWrites.delete(conversationId)
  chatMessageArrivals.delete(conversationId)
  if (chatMetadataWaiters.size) queueMicrotask(settleChatMetadataWaiters)
  chatReadTracker.forgetEntity(conversationId)
}

// Serialization types for localStorage
// Note: messages are NOT persisted in localStorage - they're in IndexedDB
// Only conversations metadata, archivedConversations, and drafts are persisted here
interface PersistedState {
  // New separated storage
  conversationEntities?: [string, ConversationEntity][]
  conversationMeta?: [string, PersistedConversationMetadata][]
  // Legacy combined storage, read-only: blobs written before the entity/meta
  // split carry this and nothing else. Never written any more — the new-format
  // load rebuilds the compat map from the two maps above, so persisting it was
  // storing the same data a second time (halving every write to remove it).
  conversations?: [string, PersistedConversation][]
  archivedConversations?: string[] // Optional for backwards compatibility
  drafts?: [string, string][] // Optional for backwards compatibility
  /** A list per conversation; entries written before a conversation could hold
   *  several gaps carry a single interval instead. Optional for backwards compatibility. */
  conversationGaps?: [string, GapList | GapInterval][]
  conversationCoverage?: [string, CoverageRecord][] // Optional for backwards compatibility
  pendingRetractions?: [string, PendingRetraction[]][] // Optional for backwards compatibility
  /** Outgoing previews retained until the delivery mark reaches the message cache. */
  previewDeliverySources?: [string, Message][]
  // Legacy fields, kept for backwards compatibility when reading old storage
  messages?: [string, Message[]][] // May exist in old storage, will be migrated
  activeConversationId?: string | null
}

/** A resolved read pointer supersedes legacy fields. An unchecked preview does not. */
function serializeConversationMeta(
  entries: Map<string, ConversationMetadata>,
  legacy: Map<string, LegacyReadState> | undefined
): [string, PersistedConversationMetadata][] {
  return Array.from(entries, ([id, meta]) => {
    const carry = meta.readPointer ? undefined : legacy?.get(id)
    const lastMessage = previewSource(meta.lastMessage)
    return [id, carry || lastMessage !== meta.lastMessage ? { ...meta, ...carry, lastMessage } : meta]
  })
}

// Serialize Maps to arrays for JSON storage
function serializeState(state: Pick<ChatState, 'conversationEntities' | 'conversationMeta' | 'messages' | 'archivedConversations' | 'drafts'> & { conversationGaps?: GapMap; conversationCoverage?: Map<string, CoverageRecord>; pendingRetractions?: Map<string, PendingRetraction[]>; previewDeliverySources?: Map<string, Message> }, storageKey: string): PersistedState {
  // Un-migrated legacy read state belonging to THIS blob (see the map's doc).
  const legacy = unmigratedLegacyReadState.get(storageKey)
  return {
    // Serialize separated maps. The `conversations` compat map is
    // deliberately NOT written: `deserializeState` rebuilds it from these two
    // (see its new-format branch), and `shared/conversationMaps` guarantees the
    // live map is nothing but that rebuild, so the copy was pure duplication.
    conversationEntities: Array.from(state.conversationEntities.entries()),
    conversationMeta: serializeConversationMeta(state.conversationMeta, legacy),
    // Messages are NOT stored in localStorage - they're in IndexedDB
    archivedConversations: Array.from(state.archivedConversations),
    drafts: Array.from(state.drafts.entries()),
    // Persisted history gaps (account-scoped via the chat storage key)
    conversationGaps: Array.from((state.conversationGaps ?? new Map<string, GapList>()).entries()),
    // Persisted contiguous-with-live coverage (positive twin of the gaps)
    conversationCoverage: Array.from((state.conversationCoverage ?? new Map<string, CoverageRecord>()).entries()),
    // XEP-0424 retractions still waiting for their target to load
    pendingRetractions: Array.from((state.pendingRetractions ?? new Map<string, PendingRetraction[]>()).entries()),
    ...(state.previewDeliverySources?.size && { previewDeliverySources: Array.from(state.previewDeliverySources) }),
  }
}

/**
 * One-shot migration of legacy read state to a {@link ReadPointer}.
 *
 * Every branch resolves AT OR BEHIND the user's true position, never ahead.
 * Today's `lastReadAt` means "timestamp of the newest LOADED message when I last
 * activated" — not "the message I read up to" — so treating it as an upper bound
 * and taking the newest message at or before it is the closest honest reading.
 * The pointer is forward-only: under-advancing costs the user a few extra unread
 * messages, over-advancing destroys the position for good.
 */
export async function migrateReadPointer(
  conversationId: string,
  legacy: LegacyReadState
): Promise<ReadPointer | undefined> {
  const { lastSeenMessageId, lastReadAt } = legacy

  if (lastSeenMessageId && lastReadAt) {
    // Preserve the legacy boundary as a FloorPosition (core/types/readState.ts).
    // No archive id was stored here; `withArchiveId` owns the rule that prevents
    // giving this unresolved floor a wire name.
    return { order: { role: 'floor', timestamp: lastReadAt.getTime() }, identity: { state: 'local', messageId: lastSeenMessageId } }
  }

  if (lastSeenMessageId) {
    // Resolved BY ITS IDENTIFIER, so "I know exactly which archived message this
    // is" is earned: the row's own archive id may ride along, and this pointer
    // mints `addressable` when the cached row carries one. Contrast the
    // timestamp-resolved branch below, which cannot make that claim.
    const cached = await messageCache.getMessage('chat', conversationId, lastSeenMessageId)
    if (cached) return makeReadPointer(cached, 'chat')
    return undefined
  }

  if (lastReadAt) {
    // Newest message at or before the timestamp. The bounds are EXCLUSIVE on
    // both ends (messageCache.ts: `IDBKeyRange.bound([...], [...], true, true)`),
    // so we probe one millisecond past the timestamp to make the upper bound
    // inclusive; `before` forces the backwards cursor, so `limit: 1` yields the
    // NEWEST match rather than the oldest.
    //
    // `after` is what keeps the range inside this conversation. With an upper
    // bound alone the cursor has no floor, so a conversation with nothing at or
    // before the timestamp walks backwards through every lower-sorting
    // conversation's rows — `limit` cannot stop it, because the result array
    // never fills. That is one `cursor.continue()` per cached message, on the
    // startup path.
    const [newest] = await messageCache.getMessages('chat', conversationId, {
      after: new Date(0),
      before: new Date(lastReadAt.getTime() + 1),
      limit: 1,
    })
    if (!newest) return undefined

    // Deliberately WITHOUT the row's archive id, so this pointer mints `local`.
    //
    // This row was located by TIMESTAMP, not by identity, and two messages can
    // share a millisecond — so it can be the wrong message. The pointer is
    // internally consistent either way (it takes this row's id, timestamp and
    // tie-break together), and the ORDER is unchanged by dropping the archive
    // id. What an `addressable` identity would add is a claim of exactness we
    // never established, and the XEP-0490 publisher would then send that archive
    // id to the user's other devices as an exact read position — forward-only,
    // and unrecoverable if it names the wrong row.
    //
    // `local` is the honest encoding: claim exactness only where we have it.
    // It costs nothing lasting — this pointer still converges through the normal
    // paths, when the position next advances onto a message that carries an
    // archive id, or when the publisher resolves it.
    const timestampLocatedLocalSource = {
      id: newest.id,
      timestamp: newest.timestamp,
    }
    return makeReadPointer(timestampLocatedLocalSource, 'chat')
  }

  return undefined
}

/**
 * Fill `readPointer` into a conversation that was restored without one.
 *
 * Forward-only via {@link advance}: if the user opened the conversation and read
 * on before the backfill resolved, their newer position wins and this is a
 * no-op. The migrated candidate is derived from legacy fields captured at
 * rehydrate, so it is at or behind the true position by construction — it can
 * only ever fill a gap, never push the pointer past something unread.
 *
 * `conversationMeta` and `conversations` are written in ONE `setState` (see
 * shared/conversationMaps), so the conversation is never observable holding a
 * pointer in one map and not the other. Until this lands it simply looks
 * un-migrated, which is a valid state.
 */
function applyMigratedReadPointer(conversationId: string, migrated: ReadPointer): void {
  chatReadTracker.applyMigratedPointer(conversationId, migrated)
}

/**
 * Post-rehydrate backfill: give every restored conversation a `readPointer`.
 *
 * `deserializeState` is synchronous and the migration needs the message cache,
 * so this runs fire-and-forget after the restored state lands — the same shape
 * as the localStorage-messages → IndexedDB migration below it. Conversations
 * persisted before #1081 carry only `lastSeenMessageId` / `lastReadAt`, which
 * are not live fields; without this pass they would have no pointer at all.
 * `legacyReadState` is what the blob held for each conversation, read off the
 * persisted shape (see {@link PersistedReadState}) rather than off the restored
 * metadata, which has nowhere to keep it.
 *
 * The "already has one" skip deliberately consults the RESTORED pointer, not
 * the raw persisted value: a corrupt on-disk pointer deserializes to
 * `undefined`, and such a conversation should be backfilled from its legacy
 * fields rather than left with nothing.
 *
 * The scope jid is captured up front: an account switch mid-pass must not write
 * the previous account's positions into the new account's conversations.
 *
 * The same `pending` map is registered as {@link unmigratedLegacyReadState} for
 * `storageKey`, so `serializeState` keeps writing the legacy values back until
 * this pass (or the user's own reading) produces a pointer. Registration happens
 * synchronously, BEFORE the pass yields: `switchAccount` calls `set()` inside the
 * same call that reaches here, and that `set` still persists synchronously —
 * `switchAccount` calls `flush()` first, closing any open throttle window, so
 * this write takes the throttle's leading edge.
 */
function scheduleReadPointerBackfill(
  conversationMeta: Map<string, ConversationMetadata>,
  legacyReadState: Map<string, LegacyReadState>,
  storageKey: string
): void {
  const pending = new Map<string, LegacyReadState>()
  for (const [id, meta] of conversationMeta) {
    // Already migrated (or written this session) — leave it alone.
    if (meta.readPointer) continue
    const legacy = legacyReadState.get(id)
    // Never read: no legacy state to carry forward, so no pointer is correct.
    if (!legacy?.lastSeenMessageId && !legacy?.lastReadAt) continue
    pending.set(id, { lastSeenMessageId: legacy.lastSeenMessageId, lastReadAt: legacy.lastReadAt })
  }
  // Set OR delete: a reload that finds nothing left to migrate must retire the
  // previous registration for this key, not leave it re-emitting forever.
  if (pending.size === 0) {
    unmigratedLegacyReadState.delete(storageKey)
    return
  }
  unmigratedLegacyReadState.set(storageKey, pending)

  const scopeAtSchedule = getStorageScopeJid()
  void (async () => {
    // Yield a full task before touching the store. `deserializeState` runs from
    // INSIDE the persist middleware's `getItem`, so the restored state has not
    // been applied yet. With today's synchronous storage that ordering is safe
    // without the yield — zustand wraps `getItem` in a synchronous thenable and
    // runs the whole `hydrate()` chain, `set(stateFromStorage)` included, before
    // control returns, so no continuation of ours can preempt it. The yield is
    // insurance against a future ASYNC storage, where `set` would land in a
    // later task and the both-fields branch below (which needs no cache read)
    // could otherwise write a pointer into a conversation that does not exist
    // yet — a silent no-op, and exactly the loss this backfill cannot survive. It also
    // keeps the store reference off the module's own evaluation stack.
    await new Promise((resolve) => setTimeout(resolve, 0))

    for (const [conversationId, legacy] of pending) {
      // Isolated per conversation: an unhandled throw here would cancel the pass
      // for every conversation still queued, and the migration deletes the legacy
      // fields — a skipped conversation loses its read position for good.
      try {
        const migrated = await migrateReadPointer(conversationId, legacy)
        if (getStorageScopeJid() !== scopeAtSchedule) return
        // A conversation whose legacy position can NEVER resolve (lastReadAt
        // predates every cached message, or a lastSeenMessageId the cache never
        // holds) stays in `pending` permanently, and serializeState keeps
        // re-emitting its legacy pair every launch so a later launch — whose
        // cache may hold more — can still resolve it. That is deliberate and
        // self-limiting: the set only ever holds pre-#1081 conversations
        // (legacy fields are never written fresh).
        //
        // Being stuck does not cost the conversation its count: no
        // `hasUnmigratedLegacyReadState` stand-down sits ahead of the derivation
        // in recomputeUnreadForConversation, which writes no pointer. So
        // a stuck conversation IS reconciled by the archive recount, the
        // coalesce/overlay fold-in, and every later cold-start recount, exactly
        // like any other entity — from its readPointer if a direct path
        // (activation, markAsRead, XEP-0490) has written one, otherwise from its
        // `historyFloor`. That is NOT the common case here, though: this backfill
        // only ever enqueues pointerless conversations, and a pre-#1081 restore
        // typically carries a non-zero persisted `unreadCount`. For that shape,
        // `pointerlessDefers` refuses any recount that would lower it, so the
        // badge only rises from `historyFloor` until the pointer itself
        // resolves. With no floor at all, `if (!floor) return` defers the
        // recount, as it does everywhere.
        //
        // The read POSITION is still never inferred here: pointerless entities
        // count from the floor and the recount commits nothing but unreadCount,
        // so a stuck conversation cannot have its position advanced by the
        // reconciliation — only its badge corrected.
        if (!migrated) continue
        applyMigratedReadPointer(conversationId, migrated)
        // Deliberately AFTER the apply. The apply's `setState` replaces the
        // pending thunk with a newer snapshot, so whichever thunk eventually
        // runs already carries the pointer and already omits the legacy pair
        // — `serializeState` skips any conversation holding a pointer — so
        // nothing is gained by dropping the entry first, while a throw in
        // between would leave the conversation pointerless AND legacy-less,
        // which is the state this whole mechanism exists to prevent.
        pending.delete(conversationId)
      } catch (error) {
        // Left in `pending`, so the values survive this launch's writes and the
        // next launch tries again.
        console.warn(`Read pointer migration failed for ${conversationId}:`, error)
      }
    }
  })()
}

/**
 * Cold-start recount trigger: the persisted `unreadCount` restored by
 * `deserializeState` is the last count this device wrote — trusted at the
 * moment it was written, but potentially stale by however much arrived while
 * the app was closed. Schedule an archive-derived recompute for every
 * restored conversation so the badge reconciles once this session's MAM
 * catch-up establishes coverage; until then `recomputeUnreadForConversation`
 * defers (coverage isn't proven yet at this point), which is exactly why the
 * restored value paints immediately instead of flashing to zero.
 *
 * Fire-and-forget and scope-guarded like {@link scheduleReadPointerBackfill}:
 * `deserializeState` is synchronous and runs from inside the persist
 * middleware's `getItem`, before the restored state has actually landed, so
 * this yields a task first. An account switch mid-pass must not recompute
 * into the new account's conversations.
 */
function scheduleColdStartRecounts(conversationMeta: Map<string, ConversationMetadata>, storageKey: string): void {
  const ids = Array.from(conversationMeta.keys())
  if (ids.length === 0) return

  void (async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const conversationId of ids) {
      if (getScopedStorageKey() !== storageKey) return
      try {
        await chatStore.getState().recomputeUnreadForConversation(conversationId)
      } catch (error) {
        // Isolated per conversation: one failure must not cancel the recount
        // for every conversation still queued.
        console.warn(`Cold-start unread recount failed for ${conversationId}:`, error)
      }
    }
  })()
}

// Deserialize arrays back to Maps, restore Date objects
// Also handles migration of old localStorage messages to IndexedDB
//
// `storageKey` is the key this state will be PERSISTED under, which is not
// always the key it was read from: the pre-scope migration below reads the
// unscoped blob and writes the scoped one. The un-migrated legacy read state is
// registered under the write key so `serializeState` can find it again.
function deserializeState(persisted: PersistedState, storageKey: string): Pick<ChatState, 'conversationEntities' | 'conversationMeta' | 'conversations' | 'messages' | 'activeConversationId' | 'archivedConversations' | 'drafts' | 'conversationGaps' | 'conversationCoverage' | 'pendingRetractions' | 'previewDeliverySources'> {
  // Helper to restore Date objects in lastMessage
  const restoreLastMessage = (lastMessage?: Message): Message | undefined => {
    if (!lastMessage) return undefined
    return { ...lastMessage, timestamp: new Date(lastMessage.timestamp) }
  }

  // Helper to restore a persisted Date (it lands on disk as an ISO string,
  // even though the in-memory type says Date). Used for the legacy `lastReadAt`
  // and for historyFloor, which is compared against message timestamps — a
  // string there would make every comparison lie rather than throw.
  const restoreDate = (value?: Date | string): Date | undefined => {
    if (!value) return undefined
    return value instanceof Date ? value : new Date(value)
  }

  // Legacy read state as it sits on disk, keyed by conversation. Not part of any
  // live type any more (#1081) — read here purely to feed the readPointer
  // backfill at the bottom of this function.
  const legacyReadState = new Map<string, LegacyReadState>()
  const captureLegacyReadState = (id: string, source: PersistedReadState): void => {
    const lastReadAt = restoreDate(source.lastReadAt)
    if (!source.lastSeenMessageId && !lastReadAt) return
    legacyReadState.set(id, { lastSeenMessageId: source.lastSeenMessageId, lastReadAt })
  }

  // Check if we have the new separated format
  const hasNewFormat = persisted.conversationEntities && persisted.conversationMeta

  let conversationEntities: Map<string, ConversationEntity>
  let conversationMeta: Map<string, ConversationMetadata>
  let conversations: Map<string, Conversation>

  if (hasNewFormat) {
    // New format: deserialize separated maps
    conversationEntities = new Map(persisted.conversationEntities!)
    conversationMeta = new Map(
      persisted.conversationMeta!.map(([id, meta]) => {
        captureLegacyReadState(id, meta)
        // Named explicitly rather than spread, so the legacy read-state keys are
        // dropped from the live object instead of riding along invisibly.
        const { lastSeenMessageId: _seen, lastReadAt: _readAt, ...rest } = meta
        return [
          id,
          {
            ...rest,
            // The persisted count paints on cold start. Zeroing it here flashed
            // empty badges on every launch until something recomputed (#1081).
            unreadCount: meta.unreadCount ?? 0,
            lastMessage: restoreLastMessage(meta.lastMessage),
            historyFloor: restoreDate(meta.historyFloor),
            archivedAt: restoreDate(meta.archivedAt),
            // The persisted value is untrusted, not really a `ReadPointer`: a chat
            // pointer riding inside `conversationMeta` goes through a plain
            // `JSON.stringify`, so its `timestamp` lands on disk as an ISO string
            // even though the in-memory type says `Date` (#1081).
            readPointer: deserializeReadPointer(meta.readPointer),
          },
        ]
      })
    )

    // Rebuild the combined map from the separated maps. This — not the blob —
    // is where `conversations` comes from on every new-format load, which is
    // why the map is not persisted at all. `shared/conversationMaps`
    // holds the same expression and is the only writer while the store is live,
    // so a restored map and a mutated one cannot disagree.
    conversations = new Map()
    for (const [id, entity] of conversationEntities) {
      const meta = conversationMeta.get(id)
      if (meta) {
        conversations.set(id, rebuildCompatEntry(entity, meta))
      }
    }
  } else {
    // Legacy format: deserialize combined map and extract separated maps
    conversations = new Map(
      (persisted.conversations ?? []).map(([id, conv]) => {
        captureLegacyReadState(id, conv)
        const { lastSeenMessageId: _seen, lastReadAt: _readAt, ...rest } = conv
        return [
          id,
          {
            ...rest,
            // Default to 'chat' for conversations stored before the type field was added
            type: conv.type ?? 'chat',
            // See the new-format branch: the persisted count survives the restore.
            unreadCount: conv.unreadCount ?? 0,
            lastMessage: restoreLastMessage(conv.lastMessage),
            historyFloor: restoreDate(conv.historyFloor),
            archivedAt: restoreDate(conv.archivedAt),
            readPointer: deserializeReadPointer(conv.readPointer),
          },
        ]
      })
    )

    // Extract entity and metadata from combined conversations (migration)
    conversationEntities = new Map()
    conversationMeta = new Map()
    for (const [id, conv] of conversations) {
      conversationEntities.set(id, {
        id: conv.id,
        name: conv.name,
        // Default to 'chat' for conversations stored before the type field was added
        type: conv.type ?? 'chat',
      })
      conversationMeta.set(id, {
        unreadCount: conv.unreadCount,
        lastMessage: conv.lastMessage,
        readPointer: conv.readPointer,
        historyFloor: conv.historyFloor,
        archivedAt: conv.archivedAt,
      })
    }
  }

  // Give every restored conversation a readPointer (fire-and-forget; #1081).
  // Runs after the restored maps land, since the resolution needs the async
  // message cache and this function is synchronous.
  scheduleReadPointerBackfill(conversationMeta, legacyReadState, storageKey)

  // Recount trigger (cold-start rehydrate): reconcile every restored
  // conversation's badge against the archive once this session's MAM catch-up
  // proves coverage (see scheduleColdStartRecounts's doc).
  scheduleColdStartRecounts(conversationMeta, storageKey)

  // Migrate old localStorage messages to IndexedDB (one-time migration)
  if (persisted.messages && persisted.messages.length > 0) {
    const allMessages: Message[] = []
    for (const [, msgs] of persisted.messages) {
      for (const m of msgs) {
        allMessages.push({
          ...m,
          timestamp: new Date(m.timestamp),
        })
      }
    }
    if (allMessages.length > 0) {
      // Save to IndexedDB asynchronously (fire-and-forget migration)
      void messageCache.saveMessages('chat', allMessages).then(() => {
        console.log(`Migrated ${allMessages.length} messages from localStorage to IndexedDB`)
      })
    }
  }

  // Restore archived conversations (backwards compatible - default to empty set)
  const archivedConversations = new Set(persisted.archivedConversations || [])
  stampLegacyArchiveMoments(archivedConversations, conversationEntities, conversationMeta, conversations)

  // Restore drafts (backwards compatible - default to empty map)
  const drafts = new Map(persisted.drafts || [])

  // Restore history gaps (backwards compatible - default to empty map)
  const conversationGaps = gapMapFromPersisted(persisted.conversationGaps ?? [])

  // Restore coverage records (backwards compatible - default to empty map)
  const conversationCoverage = new Map<string, CoverageRecord>(persisted.conversationCoverage || [])

  // Restore pending retractions (backwards compatible - default to empty map)
  const pendingRetractions = new Map<string, PendingRetraction[]>(persisted.pendingRetractions || [])

  return {
    conversationEntities,
    conversationMeta,
    conversations,
    // Messages are NOT loaded from localStorage - they'll be loaded from IndexedDB on demand
    messages: new Map(),
    // Always null - activeConversationId is managed by ChatLayout's session storage
    activeConversationId: null,
    archivedConversations,
    drafts,
    conversationGaps,
    conversationCoverage,
    pendingRetractions,
    previewDeliverySources: new Map((persisted.previewDeliverySources ?? []).flatMap(([key, saved]) => {
      if (!saved?.isOutgoing || isNoLocalStore(saved) || !conversationEntities.has(saved.conversationId)) return []
      const source = restoreLastMessage(saved)
      return source ? [[key, source] as const] : []
    })),
  }
}

/**
 * Gives an archived conversation persisted without `archivedAt` an archive
 * moment: its last known message, the newest activity the archive can have
 * covered. Without a last message there is no evidence of when it was archived,
 * so the archive starts at load time.
 */
function stampLegacyArchiveMoments(
  archived: Set<string>,
  entities: Map<string, ConversationEntity>,
  metaMap: Map<string, ConversationMetadata>,
  compat: Map<string, Conversation>,
): void {
  const now = Date.now()
  for (const id of archived) {
    const meta = metaMap.get(id)
    if (!meta || meta.archivedAt) continue
    const lastAt = meta.lastMessage?.timestamp?.getTime()
    const next = { ...meta, archivedAt: new Date(lastAt !== undefined && !Number.isNaN(lastAt) ? lastAt : now) }
    metaMap.set(id, next)
    const entity = entities.get(id)
    if (entity) compat.set(id, rebuildCompatEntry(entity, next))
  }
}

function createEmptyChatState(): Pick<ChatState, 'conversationEntities' | 'conversationMeta' | 'conversations' | 'messages' | 'activeConversationId' | 'activationPending' | 'activationTarget' | 'openingReadAnchor' | 'archivedConversations' | 'typingStates' | 'activeAnimation' | 'drafts' | 'mamQueryStates' | 'conversationGaps' | 'conversationCoverage' | 'pendingRetractions' | 'previewDeliverySources' | 'targetMessageId' | 'firstNewMessageMarkers' | 'firstNewMessageCounts' | 'windowAtLiveEdge' | 'lastArrivedMessage' | 'interiorPlacementVersions'> {
  return {
    conversationEntities: new Map(),
    conversationMeta: new Map(),
    conversations: new Map(),
    messages: new Map(),
    activeConversationId: null,
    activationPending: false,
    activationTarget: null,
    openingReadAnchor: undefined,
    archivedConversations: new Set(),
    typingStates: new Map(),
    activeAnimation: null,
    drafts: new Map(),
    mamQueryStates: new Map(),
    conversationGaps: new Map(),
    conversationCoverage: new Map(),
    pendingRetractions: new Map(),
    previewDeliverySources: new Map<string, Message>(),
    targetMessageId: null,
    firstNewMessageMarkers: new Map(),
    firstNewMessageCounts: new Map(),
    windowAtLiveEdge: new Map(),
    lastArrivedMessage: new Map(),
    interiorPlacementVersions: new Map(),
  }
}

/**
 * One-time migration from pre-scope storage.
 *
 * Legacy versions stored chat data under a single unscoped key. For safety, we only migrate
 * conversation lists (active + archived classification) and intentionally skip drafts/messages.
 */
function migrateLegacyConversationListsToScoped(jid: string | null): ReturnType<typeof createEmptyChatState> | null {
  if (!jid) return null

  const legacyKey = getLegacyStorageKey()
  const scopedStorageKey = getScopedStorageKey(jid)
  if (legacyKey === scopedStorageKey) return null

  try {
    const legacyRaw = localStorage.getItem(legacyKey)
    if (!legacyRaw) return null

    const parsed = JSON.parse(legacyRaw)
    // Read from the unscoped key, but the state lands under the scoped one — so
    // that is where its un-migrated legacy read state has to be registered.
    const restored = deserializeState(parsed.state, scopedStorageKey)
    const migrated = createEmptyChatState()

    migrated.conversationEntities = restored.conversationEntities
    migrated.conversationMeta = restored.conversationMeta
    migrated.conversations = restored.conversations
    migrated.archivedConversations = restored.archivedConversations

    // The blob written here carries entities + meta only; the new-format read
    // branch rebuilds the compat map from them on the next load.
    const serialized = serializeState({
      conversationEntities: migrated.conversationEntities,
      conversationMeta: migrated.conversationMeta,
      messages: migrated.messages,
      archivedConversations: migrated.archivedConversations,
      drafts: migrated.drafts,
    }, scopedStorageKey)

    // Persist migrated conversation lists to scoped storage and clear the legacy key.
    localStorage.setItem(scopedStorageKey, JSON.stringify({ state: serialized }))
    localStorage.removeItem(legacyKey)

    return migrated
  } catch {
    return null
  }
}

/**
 * Remove a settled pending retraction from a persisted blob that is NOT the live
 * state: the probe that settled it outlived an account switch.
 *
 * A queued retry can be newer than disk. Edit the same snapshot that a reload
 * or retry will use so neither can bring the settled record back.
 */
function removePersistedPendingRetraction(
  storageKey: string,
  conversationId: string,
  record: PendingRetraction
): void {
  try {
    editLatestSnapshot(storageKey, current => {
      const parsed = JSON.parse(current) as { state?: PersistedState }
      const state = parsed.state
      const entries = state?.pendingRetractions
      if (!entries) return current
      const index = entries.findIndex(([id]) => id === conversationId)
      if (index === -1) return current
      const remaining = removePendingRetraction(entries[index][1], record)
      if (remaining === entries[index][1]) return current
      if (remaining.length === 0) entries.splice(index, 1)
      else entries[index] = [conversationId, remaining]
      return JSON.stringify(parsed)
    })
  } catch {
    // Storage errors are absorbed, as on every other persistence path here.
  }
}

/** `undefined` means no scoped snapshot exists, so legacy migration may run. */
function restoreChatSnapshot(storageKey: string): ReturnType<typeof deserializeState> | typeof CHAT_STORAGE_UNAVAILABLE | null | undefined {
  const decode = (snapshot: string) => deserializeState(JSON.parse(snapshot).state, storageKey)
  const queued = readQueuedRetry(storageKey, decode)
  if (queued) return queued

  let saved: string | null
  try {
    saved = localStorage.getItem(storageKey)
  } catch {
    return CHAT_STORAGE_UNAVAILABLE
  }
  if (saved === null) return undefined
  try {
    return decode(saved)
  } catch {
    // Only the saved copy can prove corruption. Cancel queued writes before removing it.
    cancelDurableMaps(storageKey)
    try {
      localStorage.removeItem(storageKey)
    } catch {
      // Storage may no longer be writable.
    }
    return null
  }
}

async function verifyChatPreviews(originals: Message[], jid: string, confirmDelivery: boolean): Promise<Array<{ preview?: Message; confirmedDelivery?: Message }>> {
  const messages = originals.map(message => messageCache.reconcileVerifiedChatRetraction(message, jid, confirmDelivery))
  const misses = messages.flatMap((message, index) => message.isRetracted ? [] : [{ message, index }])
  const cache = await messageCache.readCachedRetractions(misses.map(({ message }) => message), jid, confirmDelivery)
  const results: Array<{ preview?: Message; confirmedDelivery?: Message }> = messages.map(preview => ({ preview }))
  for (const [i, { index, message }] of misses.entries()) {
    const cachedMask: StoredMessage = { ...message, isRetracted: true, retractionMaskOnly: cache.masksOnly[i] ? true : undefined }
    const checked = cache.verdicts[i]
      ? messageCache.withholdChatPreview(cachedMask)
      : messageCache.reconcileVerifiedChatRetraction(message, jid, confirmDelivery)
    results[index] = {
      preview: cache.complete || checked.isRetracted ? checked : undefined,
      confirmedDelivery: cache.complete ? cache.confirmedDeliveries[i] : undefined,
    }
  }
  return results
}

async function verifyPreviewSources(
  candidates: UncheckedChatPreview[], jid: string, isCurrent: () => boolean, confirmDelivery = false,
): Promise<void> {
  let pending = candidates
  while (pending.length && isCurrent()) {
    const sources = pending.map(candidate => candidate.original)
    const checked = await verifyChatPreviews(sources, jid, confirmDelivery)
    if (!isCurrent()) return
    // Only re-read an identity that changed during the probe; ordinary content edits keep its verdict.
    pending = pending.filter((candidate, index) => {
      const { preview, confirmedDelivery } = checked[index]
      if (!identityFieldsEqual(sources[index], candidate.original)) return true
      if (preview) candidate.verified = preview.isRetracted ? preview : candidate.original
      candidate.confirmedDelivery = confirmedDelivery
      return false
    })
  }
}

function checkRestoredChatPreviews(state: ReturnType<typeof deserializeState>) {
  cancelPreviewLedgerWait()
  const scope = captureStorageScope()
  if (!scope.jid || !messageCache.isMessageCacheAvailable()) return state
  const jid = scope.jid
  const epoch = chatCacheEpoch
  const maps = draftConversationMaps(state)
  const withheld: Array<{ id: string; placeholder: Message; candidate: UncheckedChatPreview; current: () => boolean }> = []
  for (const [id, meta] of state.conversationMeta) {
    const original = meta.lastMessage
    if (!original) continue
    const preview = messageCache.reconcileVerifiedChatRetraction(original, jid)
    if (preview.isRetracted) {
      maps.patchMeta(id, { lastMessage: messageCache.withholdChatPreview(preview) })
      continue
    }
    const placeholder = messageCache.withholdChatPreview(original)
    const candidate = { original }
    withheld.push({ id, placeholder, candidate, current: captureChatCacheRead(id) })
    uncheckedChatPreviews.set(placeholder, candidate)
    maps.patchMeta(id, { lastMessage: placeholder })
  }
  const isCurrent = () => scope.isCurrent() && epoch === chatCacheEpoch
  const isShown = ({ id, placeholder }: typeof withheld[number]) =>
    chatStore.getState().conversationMeta.get(id)?.lastMessage === placeholder
  const restoredRetries: Array<{ key: string; candidate: UncheckedChatPreview }> =
    Array.from(state.previewDeliverySources, ([key, original]) => ({ key, candidate: { original } }))
  const needsCheck = (item: typeof withheld[number]) => item.current() && !item.candidate.verified && (
    isShown(item) || item.candidate.retainedForDelivery
  )
  const retryNeedsCheck = ({ key, candidate }: typeof restoredRetries[number]) => !candidate.verified &&
    chatStore.getState().previewDeliverySources.get(key) === candidate.original
  const hasWork = () => withheld.some(needsCheck) || restoredRetries.some(retryNeedsCheck)
  const verify = async () => {
    const retries = restoredRetries.filter(retryNeedsCheck)
    const checked = await Promise.all(withheld.filter(needsCheck).map(async item => {
      const { candidate } = item
      const original = candidate.original
      const checking = prepareChatRetractionRows(chatStore.getState(), item.id, [original])
      if (!checking) return item
      const rows = await checking
      if (!rows || candidate.original !== original) return undefined
      if (rows[0].isRetracted) candidate.verified = rows[0]
      return item
    }))
    const pending = checked.filter(item => item !== undefined)
    await Promise.all([
      verifyPreviewSources(pending.filter(item => !item.candidate.verified).map(({ candidate }) => candidate), jid, isCurrent),
      verifyPreviewSources(retries.map(({ candidate }) => candidate), jid, isCurrent, true),
    ])
    if (!isCurrent()) return false
    const draft = draftConversationMaps(chatStore.getState())
    for (const item of pending) {
      const message = item.candidate.verified
      if (!message || !item.current()) continue
      if (isShown(item)) draft.patchMeta(item.id, { lastMessage: message })
    }
    if (draft.dirty) chatStore.setState(draft.commit())
    // Durable deletion or a confirmed archive row can settle the copy without the old tab's mark.
    forgetSettledPreviewDelivery(jid, retries.flatMap(({ key, candidate }) => {
      if (chatStore.getState().previewDeliverySources.get(key) !== candidate.original) return []
      const settled = candidate.verified?.isRetracted ? candidate.verified : candidate.confirmedDelivery
      return settled ? [settled] : []
    }))
    return hasWork()
  }
  const check = () => {
    const checking = (async () => {
      const ready = await ensureRetractionLedgerForArrival(jid)
      if (!isCurrent() || !hasWork()) return
      if (!ready) {
        stopWaitingForPreviewLedger = onRetractionLedgerReady(jid, () => {
          cancelPreviewLedgerWait()
          check()
        })
        return
      }
      if (!await verify()) return
      // Coalesce cache recovery for the batch, without polling on a persistent failure.
      await new Promise(resolve => setTimeout(resolve, 1000))
      if (isCurrent() && hasWork()) await verify()
    })().finally(() => {
      for (const { candidate } of withheld) {
        if (candidate.checking === checking) candidate.checking = undefined
      }
    })
    for (const { candidate } of withheld) candidate.checking = checking
  }
  if (withheld.length || restoredRetries.length) check()
  return maps.dirty ? { ...state, ...maps.commit() } : state
}

type ArchiveFlag = { jid: string; archived: boolean }
type ReconnectArchiveEdit = { archived: boolean }
let reconnectArchiveCapture: symbol | undefined
let sentArchiveFlags: Map<string, { archived: boolean; confirmed?: true }> | undefined
const pendingReconnectArchiveEdits = new Map<string, ReconnectArchiveEdit>()

function clearReconnectArchiveEdits(): void {
  reconnectArchiveCapture = undefined
  sentArchiveFlags = undefined
  pendingReconnectArchiveEdits.clear()
}

function recordReconnectArchiveEdit(state: ChatState, id: string, archived: boolean): void {
  if ((reconnectArchiveCapture || sentArchiveFlags || pendingReconnectArchiveEdits.has(id)) && state.conversationEntities.has(id)) {
    pendingReconnectArchiveEdits.set(id, { archived })
  }
}

export function trackArchiveReplacement(conversations: readonly ArchiveFlag[]) {
  const flags: NonNullable<typeof sentArchiveFlags> = new Map(conversations.map(({ jid, archived }) => [jid, { archived }]))
  sentArchiveFlags = flags
  return {
    hasLaterFlags() {
      if (sentArchiveFlags !== flags) return false
      const { conversationEntities, archivedConversations } = chatStore.getState()
      for (const [jid, flag] of flags) {
        if (!flag.confirmed && conversationEntities.has(jid) && archivedConversations.has(jid) !== flag.archived) return true
      }
      return false
    },
    confirm(conversations: readonly ArchiveFlag[]) {
      if (sentArchiveFlags !== flags) return
      const { conversationEntities, archivedConversations } = chatStore.getState()
      for (const { jid, archived } of conversations) {
        const flag = flags.get(jid)
        if (flag && conversationEntities.has(jid) && archivedConversations.has(jid) === archived) flag.confirmed = true
      }
    },
    finish() {
      if (sentArchiveFlags === flags) sentArchiveFlags = undefined
    },
  }
}

export function hasPendingReconnectArchiveEdits(): boolean {
  return pendingReconnectArchiveEdits.size > 0
}

/** Confirm only the choices covered by this write, not later taps of the same flag. */
export function captureReconnectArchiveConfirmation(conversations: readonly ArchiveFlag[]): () => void {
  const covered = conversations.flatMap(({ jid, archived }) => {
    const edit = pendingReconnectArchiveEdits.get(jid)
    return edit?.archived === archived ? [[jid, edit] as const] : []
  })
  return () => {
    for (const [jid, edit] of covered) {
      if (pendingReconnectArchiveEdits.get(jid) === edit) pendingReconnectArchiveEdits.delete(jid)
    }
  }
}

function invalidateChatAccountWork(): void {
  clearReconnectArchiveEdits()
  cancelPreviewLedgerWait()
  pendingPreviewDeliveries.clear()
  clearMessageIngressVersions('chat')
  forgetAllDurableMapBaselines()
  clearAllTypingTimeouts()
  conversationArchiveSaves.clear()
  legacyArrivalWrites.clear()
  chatMessageArrivals.clear()
  chatMetadataWaiters.clear()
  savedChatMetadataRevision = 0
  cancelOpeningChat()
  chatCacheEpoch++
  chatEntityEpoch.clear()
  chatReadTracker.resetForAccountSwitch()
}

export const chatStore = createStore<ChatState>()(
  subscribeWithSelector(
    persist(
    (set, get) => ({
      ...createEmptyChatState(),

      activeConversation: () => {
        const { activeConversationId, conversations } = get()
        if (!activeConversationId) return null
        return conversations.get(activeConversationId) || null
      },

      activeMessages: () => {
        const { activeConversationId, messages } = get()
        if (!activeConversationId) return EMPTY_MESSAGE_ARRAY
        return messages.get(activeConversationId) || EMPTY_MESSAGE_ARRAY
      },

      isArchived: (id) => {
        return get().archivedConversations.has(id)
      },

      activeConversations: () => {
        const state = get()
        const result: Conversation[] = []
        for (const conv of state.conversations.values()) {
          if (!state.archivedConversations.has(conv.id)) {
            result.push(conv)
          }
        }
        return result
      },

      conversationSidebarIds: () => {
        const { conversations, archivedConversations } = get()
        return conversationIdsByActivity(conversations, archivedConversations, false)
      },
      archivedConversationSidebarIds: () => {
        const { conversations, archivedConversations } = get()
        return conversationIdsByActivity(conversations, archivedConversations, true)
      },

      setActiveConversation: (id, readContext) => {
        if (get().activationPending && id !== get().activationTarget) {
          ++activationToken
          cancelOpeningChat()
          chatReadTracker.cancelChatOpening()
          set({ activationPending: false, activationTarget: null })
        }
        const prevId = get().activeConversationId
        // Skip if already the active conversation (prevents duplicate side effects).
        if (id === prevId) return
        // Only the active conversation keeps its messages resident; the durable copy stays in
        // IndexedDB and is rehydrated by activateConversation on return. Meta and preview are
        // untouched, so the sidebar is unaffected.
        if (prevId && prevId !== id) {
          set((state) => withChatMessageWindow(state, prevId, { messages: null }) ?? state)
        }
        // Scope the fallback before publishing the new active id; it must not appear as a later jump.
        set({ openingReadAnchor: id && readContext ? { conversationId: id, row: readContext.anchor } : undefined })
        // The tracker marks the conversation active with the divider it derives, in one write.
        if (!id || !chatReadTracker.activate(id, readContext?.through)) {
          set({ activeConversationId: id, targetMessageId: chatActivationJump(id), activationPending: false })
        }
        // After the active id has moved, so the recount does not see this conversation as active.
        if (prevId && prevId !== id) chatReadTracker.deactivate(prevId)
      },

      activateConversation: timedActivation('roomOpen:chat', async (id, targetMessageId?: string | MessageRowRef) => {
        if (id && get().activationPending && openingChat?.destination === id) {
          // A route echo without a target must not erase a notification jump.
          if (targetMessageId) openingChat.target = targetMessageId
          return
        }
        const token = ++activationToken
        cancelOpeningChat()
        chatReadTracker.cancelChatOpening()
        const reportStage: ReportChatOpenStage | undefined = isDiagnosticObserved('chat-open-stage')
          ? (stage, detail) => publishDiagnostic('chat-open-stage', chatOpenStageEvent, {
            kind: 'chat-open-stage', activation: token, stage, detail,
          })
          : undefined
        if (id === null || id === get().activeConversationId) {
          set({ activationTarget: id, activationPending: false, targetMessageId: id ? targetMessageId ?? null : null })
          reportStage?.('start')
          reportStage?.('activate')
          get().setActiveConversation(id)
          return
        }
        const currentEntity = captureChatCacheRead(id)
        const current = () => token === activationToken && currentEntity()
        const deadline = new AbortController()
        const activation = { destination: id, deadline, target: targetMessageId }
        openingChat = activation
        chatReadTracker.beginChatOpening(id)
        set({ activationTarget: id, activationPending: true })
        reportStage?.('start')
        const pending = () => get().conversationMeta.get(id)?.pendingRemoteDisplayedStanzaId
        // The wait budget belongs to selection, not to whichever marker or query serves it.
        const timer = setTimeout(() => deadline.abort(new DOMException('Opening archive deadline', 'TimeoutError')), 5_000)
        const startingMarker = pending()
        if (startingMarker) readContextLoader()?.reserve?.(id, startingMarker,
          () => current() && chatOwnsOpeningMarker(id, startingMarker), deadline.signal)
        try {
          reportStage?.('cache-start')
          await get().loadMessagesFromCache(id, { limit: 100 })
          reportStage?.('cache-end')
          if (!current()) return

          const pointer = () => chatReadTracker.chatOpeningEvidence(id)?.pointer ?? get().conversationMeta.get(id)?.readPointer
          let syncedOpening = pending()
          const attempted = new Set<string>()
          for (;;) {
            const marker = pending()
            if (marker) {
              syncedOpening ??= marker
              reportStage?.('context-start')
              await hydrateSyncedChatReadContext(id, current, deadline.signal, attempted, reportStage)
              reportStage?.('context-end')
            }
            if (!current()) return

            const beforeAround = pending()
            const boundary = pointer()
            const pointerRow = rowRefOfPointer(boundary)
            const gapAfterBoundary = boundary && getGapList(get().conversationGaps, id)
              .find(gap => (gap.end ?? Infinity) > boundary.order.timestamp)
            const successor = boundary?.positionOnly && boundary.identity.state === 'addressable'
              ? await messageCache.readFirstUnreadChatMessage(id, boundary.order, boundary.identity.archiveId, gapAfterBoundary) : undefined
            if (!current()) return
            if (boundary !== pointer()) continue
            const anchor = boundary?.positionOnly ? (successor ? messageRowRef(successor) : undefined) : pointerRow
            if (anchor && findMessageRowIndex(get().messages.get(id) ?? [], anchor) === -1) {
              reportStage?.('cache-start')
              await get().loadMessagesAroundFromCache(id, anchor)
              reportStage?.('cache-end')
              if (!current()) return
              const marker = pending()
              if (marker) chatReadTracker.applyRemoteDisplayed(id, marker)
              if ((marker !== beforeAround && !deadline.signal.aborted) ||
                (boundary?.positionOnly ? boundary !== pointer() : !sameMessageRow(rowRefOfPointer(pointer()), anchor))) continue
            }
            const gap = (syncedOpening || boundary?.positionOnly) && boundary && anchor && findMessageRowIndex(get().messages.get(id) ?? [], anchor) !== -1
              ? getGapList(get().conversationGaps, id).find(gap => (gap.end ?? Infinity) > boundary.order.timestamp)
              : undefined
            reportStage?.('activate')
            // The archive deadline only bounds the wait. The tracker and fallback
            // read the latest jump from this same operation during the active write.
            const decision = decideActivation(activation, openingChat ?? null, current())
            if (decision.kind === 'discard') return
            get().setActiveConversation(decision.destination, gap && anchor ? { anchor, through: gap.start } : undefined)
            // The tracker commits staged marker evidence only when the landing is active.
            if (reportStage && syncedOpening && current()) {
              const remaining = pending()
              const identity = get().conversationMeta.get(id)?.readPointer?.identity
              reportStage('archive-detail', {
                phase: 'marker',
                cursor: cursorLabel(remaining ?? syncedOpening),
                pointer: identity?.state === 'addressable' ? cursorLabel(identity.archiveId) : undefined,
                result: remaining ? (remaining !== syncedOpening ? 'replaced' : 'pending')
                  : identity?.state === 'addressable' && identity.archiveId === syncedOpening ? 'resolved' : 'cleared',
              })
            }
            return
          }
        } finally {
          clearTimeout(timer)
          deadline.abort()
          if (openingChat === activation) openingChat = undefined
          if (token === activationToken) {
            chatReadTracker.cancelChatOpening()
            if (get().activationPending) set({ activationPending: false, ...(current() ? {} : { activationTarget: null }) })
          }
          if (!current()) reportStage?.('cancel')
        }
      }),

      addConversation: (conv) => {
        set((state) => {
          // Extract entity fields (stable)
          const entity: ConversationEntity = {
            id: conv.id,
            name: conv.name,
            type: conv.type,
          }
          const existingMeta = state.conversationMeta.get(conv.id)
          const pending = existingMeta?.displacedRemoteDisplayedStanzaId !== undefined ? existingMeta : conv
          // Extract metadata fields (frequently-changing)
          const meta: ConversationMetadata = {
            unreadCount: conv.unreadCount,
            lastMessage: conv.lastMessage,
            // Re-adding an entity cannot replace the store's live read position.
            readPointer: existingMeta?.readPointer ?? conv.readPointer,
            // When this conversation entered our world. Written once, at
            // creation, and never again — a floor that moved on every re-add
            // would keep burying history the user has not seen. The persisted
            // value comes back through `deserializeState`, so a conversation
            // re-added after a restart finds its original floor here.
            historyFloor: existingMeta?.historyFloor ?? conv.historyFloor ?? new Date(),
            // Archive state is owned by the archive actions, not by the caller.
            ...(existingMeta?.archivedAt ? { archivedAt: existingMeta.archivedAt } : {}),
            pendingRemoteDisplayedStanzaId: pending.pendingRemoteDisplayedStanzaId,
            displacedRemoteDisplayedStanzaId: pending.displacedRemoteDisplayedStanzaId,
          }

          const draft = draftConversationMaps(state)
          draft.upsert(conv.id, entity, meta)
          return draft.commit()
        })
      },

      updateConversationName: (id, name) => {
        set((state) => {
          // Name is entity data; the compat entry follows from it.
          const draft = draftConversationMaps(state)
          if (!draft.patchEntity(id, { name })) return state
          return draft.commit()
        })
      },

      deleteConversation: (id) => {
        pendingReconnectArchiveEdits.delete(id)
        clearMessageIngressVersions('chat', id)
        // Delete messages from IndexedDB asynchronously
        void messageCache.deleteConversationMessages('chat', id)
        // The search index keeps its own copy of every body: drop it too, or
        // search keeps finding the deleted conversation's text.
        void searchIndex.removeConversation('chat', id)
          .catch(error => logWarn(`Failed to purge search index for conversation: ${String(error)}`))
        // The durable cursors describe messages that no longer exist: drop
        // them with the cache, and invalidate in-flight deferred commits so
        // one can't resurrect an entry for the deleted conversation.
        invalidateChatEntity(id)

        set((state) => {
          // Remove from all three conversation maps
          const draft = draftConversationMaps(state)
          draft.remove(id)

          const newLastArrivedMessage = new Map(state.lastArrivedMessage)
          newLastArrivedMessage.delete(id)

          // Remove from archived set if present
          const newArchived = new Set(state.archivedConversations)
          newArchived.delete(id)

          // Drop the durable cursors with the cache
          const newGaps = new Map(state.conversationGaps)
          newGaps.delete(id)
          const newCoverage = new Map(state.conversationCoverage)
          newCoverage.delete(id)

          // Clear active conversation if it's the one being deleted
          const newActiveId = state.activeConversationId === id ? null : state.activeConversationId

          return {
            ...draft.commit(),
            ...withChatMessageWindow(state, id, { messages: null }),
            lastArrivedMessage: newLastArrivedMessage,
            archivedConversations: newArchived,
            conversationGaps: newGaps,
            conversationCoverage: newCoverage,
            previewDeliverySources: new Map([...state.previewDeliverySources].filter(([, source]) => source.conversationId !== id)),
            activeConversationId: newActiveId,
          }
        })
      },

      addMessage: (incoming, { isLiveArrival = true, resentAfterResume = false, onAccepted } = {}) => {
        const recover = holdInboundRecovery(incoming)
        // Every delayed 1:1 copy counts as new. A resumed stream resends what the
        // client never acknowledged, which can be a message it already counted, or
        // read, when its first copy arrived. The resident window cannot show this
        // once that copy left memory, so the archive finds the earlier copy and the
        // conversation's state says whether it was counted. Other delayed messages
        // skip the check: an archive page stores offline messages without counting
        // them, so the archive holding one says nothing about its count.
        const checkArchive = resentAfterResume && !!incoming.isDelayed && !incoming.isOutgoing
          && !isNoLocalStore(incoming) && messageCache.isMessageCacheAvailable()
        const accountScope = getStorageScopeJid()
        const replayKey = incoming.securityContext?.legacyReplayKey
        const checkLedger = recover && !isNoLocalStore(incoming) && messageCache.isMessageCacheAvailable()
        const hydrateLedger = checkLedger && !isRetractionLedgerReady(accountScope)
        const blocked = recover && !isNoLocalStore(incoming) && unloadedChat?.key === getScopedStorageKey(accountScope)
          ? unloadedChat : undefined
        const fallbackConversation = blocked && get().conversations.get(incoming.conversationId)
        const needsRetractionCheck = get().pendingRetractions.get(incoming.conversationId)
          ?.some(record => needsChatRetractionLookup(record, [incoming], true))
        let checkedIncoming = incoming
        let committedIncoming = false
        const checkedRetractions = new Set<PendingRetraction>()
        let savedReplay = false
        commitChatArrivalInOrder(incoming.conversationId, blocked || checkArchive || replayKey || hydrateLedger || needsRetractionCheck || chatMessageArrivals.has(incoming.conversationId)
          ? async () => {
              if (blocked && !await blocked.ready) return null
              if (replayKey) {
                await waitForChatReplayWrites(incoming.conversationId)
                savedReplay = !(await get().filterLegacyChatReplays([incoming])).length
                if (savedReplay) return []
              }
              if (hydrateLedger && !await ensureRetractionLedgerForArrival(accountScope)) return null
              const checking = prepareChatRetractionRows(get(), incoming.conversationId, [incoming], checkedRetractions)
              if (checking) {
                const checked = await checking
                if (!checked) return null
                checkedIncoming = checked[0]
              }
              const current = captureChatCacheRead(incoming.conversationId)
              const copies = checkArchive
                ? (await messageCache.findMessageCopies('chat', incoming.conversationId, incoming, accountScope)).map(copy => copy.message)
                : []
              if (!current()) return null
              if (checkedRetractions.size) {
                const records = get().pendingRetractions.get(incoming.conversationId)?.filter(record => checkedRetractions.has(record)) ?? []
                if (records.length) {
                  const saved = await commitProvisionalChatRetraction(checkedIncoming, records, accountScope, current)
                  if (!saved) return null
                  if (saved.candidateRejected) {
                    savedReplay = true
                    return []
                  }
                  checkedIncoming = saved.message
                  committedIncoming = saved.candidateCommitted
                }
              }
              return copies
            }
          : undefined, (heldCopies) => {
          const conversationId = incoming.conversationId
          if (savedReplay || (replayKey && get().messages.get(conversationId)
            ?.some(held => isRewrappedLegacyChatCopy(held, incoming)))) {
            onAccepted?.()
            recover?.()
            return
          }
          if (fallbackConversation && !get().conversations.has(conversationId)) {
            const { type, name } = fallbackConversation
            get().addConversation({ id: conversationId, type, name, unreadCount: 0 })
          }
          const isCurrent = recover && captureChatCacheRead(conversationId)
          const countedBefore = stateHoldsChatCopy(get(), conversationId, heldCopies)
          onAccepted?.()
          // XEP-0424: a retraction can outrun its target (live retraction against a
          // non-resident message, out-of-order delivery). Tombstone BEFORE the
          // append so the cache write below persists the tombstone — patching
          // afterwards would race saveMessage.
          const arrival = resolvePendingRetractions(get(), incoming.conversationId, [checkedIncoming], { persist: false })
          const msg = checkLedger ? messageCache.reconcileChatRetraction(arrival.messages[0]) : arrival.messages[0]

          // The read tracker records an arrival the reader has not seen in its transient overlay:
          // until the cache write commits — and for a message never stored locally, for good — the
          // overlay is the only place it is counted.
          const arrivalNote = chatReadTracker.beginArrival(
            msg.conversationId,
            msg,
            {
              isActive: isChatReadActive(get(), msg.conversationId),
              windowVisible: connectionStore.getState().windowVisible,
            },
            { increment: !countedBefore, diagnosticKey: badgeMessageKey(incoming) },
          )
          let acceptedMessage = false
          let duplicate: StoredMessage | undefined

          set((state) => {
            const convMessages = state.messages.get(msg.conversationId) || []

            // Shared timeline machine: dedupe (XEP-0359 keys), archive-id
            // backfill on duplicate echoes, live-edge gating (ABSENT or true =
            // at the live edge; a slid window gates the append so a fresh
            // message never splices after an OLD one), and window trim.
            const atLiveEdge = state.windowAtLiveEdge.get(msg.conversationId) !== false
            const appendObservation: timeline.AppendLiveObservation = {}
            const append = timeline.appendLive(
              convMessages,
              msg,
              atLiveEdge,
              chatTimelineConfig(),
              appendObservation
            )

            if (append.kind === 'duplicate-unchanged') {
              duplicate = append.matched
              return state
            }
            if (append.kind === 'duplicate-backfilled') {
              duplicate = append.patched[0]
              // Persist the backfilled archive ids so pagination cursors survive a reload.
              for (const p of append.patched) {
                void messageCache.updateMessage(
                  'chat', p.conversationId,
                  p.id,
                  {
                    stanzaId: p.stanzaId!, ...(p.originId ? { originId: p.originId } : {}),
                    ...(p.ownArchiveId && p.ownArchiveBy ? { ownArchiveId: p.ownArchiveId, ownArchiveBy: p.ownArchiveBy } : {}),
                  },
                  p.from,
                  undefined,
                  p
                )
              }
              const existingPreview = state.conversationMeta.get(msg.conversationId)?.lastMessage
              const preview = stageChatPreview(existingPreview, backfillChatPreviewIdentity(previewSource(existingPreview), append.messages))
              const draft = draftConversationMaps(state)
              if (preview !== existingPreview) draft.patchMeta(msg.conversationId, { lastMessage: preview })
              return { ...withChatMessageWindow(state, msg.conversationId, { messages: append.messages }), ...draft.commit() }
            }
            acceptedMessage = true

            const window = withChatMessageWindow(state, msg.conversationId, {
              messages: append.kind === 'appended' ? append.messages : convMessages,
            })
            const interiorPlacementPatch = appendObservation.placement === 'interior'
              ? {
                  interiorPlacementVersions: new Map(state.interiorPlacementVersions).set(
                    msg.conversationId,
                    (state.interiorPlacementVersions.get(msg.conversationId) ?? 0) + 1
                  ),
                }
              : {}

            // Record the arrival. Both surviving append kinds are genuine
            // deliveries — 'appended' spliced into the resident window, 'gated'
            // held out of a window slid back into history — and the duplicate
            // kinds already returned above. This is the signal notification
            // consumers diff; see the field's declaration for why the sidebar
            // preview cannot be used instead.
            const newArrived = isLiveArrival
              ? new Map(state.lastArrivedMessage).set(msg.conversationId, msg)
              : state.lastArrivedMessage

            const conv = state.conversations.get(msg.conversationId)
            const meta = state.conversationMeta.get(msg.conversationId)
            if (conv && meta) {
              const isActive = isChatReadActive(state, msg.conversationId)
              const read = chatReadTracker.arrivalCounts(arrivalNote, msg, {
                isActive,
                windowVisible: connectionStore.getState().windowVisible,
              }, { increment: !countedBefore })
              if (!read) return state
              const { unreadCount } = read

              // Sidebar preview policy, shared with every bulk-merge path so the
              // four call sites can't drift again. Falls back to the existing
              // lastMessage when the arrival must not become the preview:
              // - a bodiless signal placeholder (e.g. an undecrypted encrypted
              //   reaction) has nothing to show, and
              // - a DELAYED arrival (offline replay, s2s catch-up, gateway
              //   history) can be older than what we already know. This compares
              //   `msg` directly against `meta.lastMessage` rather than reading
              //   array position, so it holds regardless of where appendLive
              //   places the message (appendLive sorts its result into archive
              //   order rather than always appending at the end) — and for a
              //   backgrounded conversation the resident array is empty anyway,
              //   so dedupe has nothing to compare against either way. Without
              //   this guard a delayed arrival drags the sidebar back to an
              //   older message and that regression persists to localStorage.
              // 'replace' on ties: arrival order breaks equal timestamps, which
              // second-precision <delay/> stamps make common in a replay burst.
              const previewMessage =
                isPreviewableMessage(msg) && shouldReplaceLastMessage(previewSource(meta.lastMessage), msg, 'replace')
                  ? reconcileChatPreviewCandidate(meta.lastMessage, msg)
                  : meta.lastMessage

              const draft = draftConversationMaps(state)
              draft.patchMeta(msg.conversationId, {
                unreadCount,
                lastMessage: previewMessage,
                readPointer: read.readPointer,
              })

              // Session-only divider: onMessageReceived only sets it for the active,
              // window-hidden case; otherwise it is preserved. Mirror that into the map.
              const newMarkers = withDivider(state.firstNewMessageMarkers, msg.conversationId, read.divider)

              return { ...window, ...draft.commit(), firstNewMessageMarkers: newMarkers, lastArrivedMessage: newArrived, ...interiorPlacementPatch }
            }

            return { ...window, lastArrivedMessage: newArrived, ...interiorPlacementPatch }
          })
          reviveArchivedConversation(msg.conversationId, [msg])
          const metadataRevision = chatMetadataRevision

          const writeArrival = !committedIncoming && acceptedMessage && !isNoLocalStore(msg)
            ? messageCache.saveMessageWithResult('chat', msg)
            : undefined
          if (replayKey && writeArrival) {
            legacyArrivalWrites.set(conversationId, writeArrival)
            void writeArrival.finally(() => {
              if (legacyArrivalWrites.get(conversationId) === writeArrival) legacyArrivalWrites.delete(conversationId)
            })
          }
          const durableWrite = committedIncoming ? Promise.resolve(true) : writeArrival
          if (msg.isOutgoing && msg.stanzaId) {
            // Live archive IDs and durable archive pages establish delivery without a tab's mark.
            forgetSettledPreviewDelivery(accountScope, [msg])
          }
          chatReadTracker.endArrival(arrivalNote, { accepted: acceptedMessage, durableWrite })
          if (recover) {
            // A resend on a new socket can find the original still only in memory.
            const write = durableWrite ?? (duplicate && !isNoLocalStore(duplicate)
              ? messageCache.saveMessageWithResult('chat', duplicate) : undefined)
            if (write) {
              void write.then(committed => {
                if (!committed || !isCurrent) return
                afterChatMetadataSaved(metadataRevision, isCurrent, () => {
                  const state = get()
                  if (state.conversationEntities.has(conversationId) && state.conversationMeta.has(conversationId)) recover()
                }, recover)
              })
            } else recover()
          }
          if (writeArrival) {
            searchIndex.indexMessage(msg).catch((e) => console.warn('[searchIndex] indexMessage failed:', e))
          }
        }, recover)
      },

      markAsRead: (conversationId) => {
        const state = get()
        if (state.activationPending && (state.activationTarget === conversationId || state.activeConversationId === conversationId)) return
        chatReadTracker.markAsRead(conversationId)
      },

      markReadToNewest: (conversationId) => {
        const state = get()
        if (state.activationPending && (state.activationTarget === conversationId || state.activeConversationId === conversationId)) return
        chatReadTracker.markReadToNewest(conversationId)
      },

      clearFirstNewMessageId: (conversationId) => {
        chatReadTracker.clearDivider(conversationId)
      },

      resyncDividerToReadPointer: (conversationId) => {
        chatReadTracker.resyncDivider(conversationId)
      },

      advanceReadPointer: (conversationId, row) => {
        if (get().activationPending) return
        chatReadTracker.advance(conversationId, row)
      },

      // An absent entry and a different chat's entry are both unusable for this stash.
      discardPurgedRemoteDisplayed: (conversationId, stanzaId, sessionCurrent) => {
        chatReadTracker.discardPurgedRemoteDisplayed(conversationId, stanzaId, sessionCurrent)
      },

      applyRemoteDisplayed: (conversationId, stanzaId, messagesOverride) => {
        if (messagesOverride) chatReadTracker.applyRemoteDisplayed(conversationId, stanzaId, messagesOverride)
        else chatReadTracker.receiveChatDisplayed(conversationId, stanzaId)
      },

      resolvePendingRemoteDisplayedFromCache: (conversationId) =>
        chatReadTracker.resolvePendingFromCache(conversationId),

      placeRemoteDisplayedRow: async (conversationId, stanzaId, row, isCurrent = () => true, positionOnly) => {
        const stillCurrent = captureChatCacheRead(conversationId)
        const rows = await withFloorPointerRow(conversationId, row)
        if (!stillCurrent() || !isCurrent()) return
        const resident = positionOnly ? get().messages.get(conversationId) ?? [] : []
        const evidence = resident.length ? sortMessagesByTimestamp([...resident.filter(held => !rows.some(candidate => sameChatMessage(held, candidate))), ...rows], 'chat') : rows
        chatReadTracker.applyRemoteDisplayed(conversationId, stanzaId, evidence, true, undefined, positionOnly)
      },

      resolveReadContextBehindBoundary: async (id, marker, row, apply = true, isCurrent = () => true) => {
        const currentEntity = captureChatCacheRead(id)
        const state = get()
        const meta = state.conversationMeta.get(id)
        const account = getStorageScopeJid()
        const pointer = meta?.readPointer
        if (!account || state.activeConversationId === id || meta?.pendingRemoteDisplayedStanzaId !== marker ||
          row.conversationId !== id || row.ownArchiveId !== marker || row.ownArchiveBy !== account ||
          pointer?.order.role !== 'exact' || pointer.identity.state !== 'addressable' || pointer.identity.archiveBy !== account) return false
        const boundary = pointer.identity.archiveId
        const timestamp = pointer.order.timestamp
        const boundaryMessage = pointer.identity.messageId
        // Equal time only suffices when both the archive identity and the cache order agree.
        const samePosition = +row.timestamp === timestamp && marker === boundary &&
          pointer.order.tiebreak.kind === 'chat' && pointer.order.tiebreak.id === row.id
        if (!(+row.timestamp < timestamp || samePosition)) return false
        const matchesBoundary = (message: Message) => message.ownArchiveBy === account &&
          message.ownArchiveId === boundary && message.id === boundaryMessage &&
          +message.timestamp === timestamp && isRenderableStoredMessage(message)
        const held = state.messages.get(id)?.find(matchesBoundary) ?? await messageCache.readChatMessageByArchiveId(id, boundary)
        if (!isCurrent() || !currentEntity() || !held || !matchesBoundary(held)) return false
        const latest = get()
        const latestMeta = latest.conversationMeta.get(id)
        if (latest.activeConversationId === id || latestMeta?.readPointer !== pointer || latestMeta.pendingRemoteDisplayedStanzaId !== marker) return false
        // The boundary must be able to place this open, not just order its marker.
        if (getGapList(latest.conversationGaps, id).some(gap => (gap.end ?? Infinity) > timestamp)) return false
        if (apply) chatReadTracker.applyRemoteDisplayed(id, marker, [row], true)
        return true
      },

      pendingArchiveWrite: (conversationId) => conversationArchiveSaves.pending(conversationId),

      verifyConversationCoverageBottom: async (conversationId) => {
        const record = get().conversationCoverage.get(conversationId)
        if (!record) return false
        const stillCurrent = captureChatCacheRead(conversationId)
        if (await messageCache.resolveArchivePosition(conversationId, record.bottomId, false)) return true
        if (stillCurrent()) get().clearConversationCoverage(conversationId, record.bottomId)
        return false
      },

      hasConversation: (id) => {
        return get().conversations.has(id)
      },

      restoreMissingRosterChats: async () => {
        const scope = captureStorageScope()
        const epoch = chatCacheEpoch
        const roster = rosterStore.getState()
        if (!scope.jid || roster.accountJid !== scope.jid || !roster.isLoaded) return
        const snapshotKey = getScopedStorageKey(scope.jid)
        const isCurrent = () => scope.isCurrent() && epoch === chatCacheEpoch
          && unloadedChat?.key !== snapshotKey
        const canRestore = (id: string) => !get().hasConversation(id) && !get().isArchived(id)
          && currentChatEntityEpoch(id) === 0 && rosterStore.getState().getContact(id)
        if (!isCurrent() || ![...roster.contacts.keys()].some(canRestore)) return

        // WebView can commit message rows before its separate conversation snapshot reaches disk.
        for (const id of await messageCache.getCachedChatIds(scope.jid)) {
          if (!isCurrent()) return
          if (!canRestore(id)) continue
          const [message] = await get().loadMessagesFromCache(id, { peek: true, limit: 1 })
          if (!isCurrent()) return
          const contact = canRestore(id)
          if (!contact || !message || message.isOutgoing) continue
          get().addConversation({ id, type: 'chat', name: contact.name || getLocalPart(id),
            unreadCount: message.isRetracted ? 0 : 1, historyFloor: message.timestamp,
            lastMessage: isPreviewableMessage(message) ? message : undefined })
        }
      },

      archiveConversation: (id) => {
        set((state) => {
          recordReconnectArchiveEdit(state, id, true)
          const newArchived = new Set(state.archivedConversations)
          newArchived.add(id)
          const draft = draftConversationMaps(state)
          draft.patchMeta(id, { archivedAt: archiveMoment(draft.getMeta(id)) })
          // Clear active conversation if we're archiving it
          const newActiveId = state.activeConversationId === id ? null : state.activeConversationId
          return { ...draft.commit(), archivedConversations: newArchived, activeConversationId: newActiveId }
        })
      },

      unarchiveConversation: (id) => {
        set((state) => {
          recordReconnectArchiveEdit(state, id, false)
          const newArchived = new Set(state.archivedConversations)
          newArchived.delete(id)
          const draft = draftConversationMaps(state)
          clearArchiveMoment(draft, id)
          return { ...draft.commit(), archivedConversations: newArchived }
        })
      },

      beginReconnectArchiveCapture: () => {
        const capture = Symbol()
        reconnectArchiveCapture = capture
        return {
          isCurrent: () => reconnectArchiveCapture === capture,
          finish() {
            if (reconnectArchiveCapture === capture) reconnectArchiveCapture = undefined
          },
        }
      },

      mergeServerConversations: (convs, readback) => {
        const sent = sentArchiveFlags
        const echo = sent && convs.length === sent.size && convs.every(({ id, archived }) => sent.get(id)?.archived === archived)
        set((state) => {
          const draft = draftConversationMaps(state)
          let newArchived = state.archivedConversations
          // An identical echo must not notify the publisher or refill its retry budget.
          function setArchiveFlag(id: string, archived: boolean): void {
            if (newArchived.has(id) === archived) return
            if (newArchived === state.archivedConversations) newArchived = new Set(newArchived)
            if (archived) newArchived.add(id)
            else newArchived.delete(id)
          }

          for (const serverConv of convs) {
            const previousFlag = sent?.get(serverConv.id)
            const entity = draft.getEntity(serverConv.id)
            // An echo or a mixed readback can repeat the sent flag. Only rows
            // still awaiting confirmation can retain a later local value.
            if (previousFlag && !previousFlag.confirmed &&
              (echo || (readback && entity && serverConv.archived === previousFlag.archived)) &&
              (!entity || state.archivedConversations.has(serverConv.id) !== serverConv.archived)) continue
            if (entity) {
              const localEdit = pendingReconnectArchiveEdits.get(serverConv.id)
              if (localEdit) {
                // A new message can supersede an explicit Archive locally.
                if (state.archivedConversations.has(serverConv.id) === localEdit.archived) {
                  if (serverConv.archived !== localEdit.archived) continue
                } else {
                  pendingReconnectArchiveEdits.delete(serverConv.id)
                }
              }
              // Existing conversation: sync archived status. Re-asserting an
              // archive this client already holds keeps its original moment, so
              // a message delivered after the fetch but sent since the archive
              // still unarchives it.
              if (serverConv.archived) {
                if (!newArchived.has(serverConv.id) || !draft.getMeta(serverConv.id)?.archivedAt) {
                  draft.patchMeta(serverConv.id, { archivedAt: archiveMoment(draft.getMeta(serverConv.id)) })
                }
              } else {
                clearArchiveMoment(draft, serverConv.id)
              }
            } else {
              // New conversation: add to all maps
              const entity: ConversationEntity = {
                id: serverConv.id,
                name: serverConv.name,
                type: serverConv.type,
              }
              const meta: ConversationMetadata = {
                unreadCount: 0,
                // Creation moment — same lifecycle stamp as addConversation.
                // This branch only runs for a conversation we do not have, so
                // it can never restamp an existing floor.
                historyFloor: new Date(),
                // A cold profile has seen nothing of this conversation, so
                // the archive starts now.
                ...(serverConv.archived ? { archivedAt: archiveMoment(undefined) } : {}),
              }

              draft.upsert(serverConv.id, entity, meta)
            }
            setArchiveFlag(serverConv.id, serverConv.archived)
          }

          return {
            ...draft.commit(),
            archivedConversations: newArchived,
          }
        })
      },

      setTyping: (conversationId, jid, isTyping) => {
        if (isTyping) {
          // Set auto-clear timeout in case "paused" is missed
          setTypingTimeout(conversationId, jid, () => {
            // Auto-clear this user's typing state after timeout
            get().setTyping(conversationId, jid, false)
          })
        } else {
          // Clear the timeout when explicitly stopping
          clearTypingTimeout(conversationId, jid)
        }

        set((state) => {
          const newTypingStates = new Map(state.typingStates)
          const typingSet = new Set(newTypingStates.get(conversationId) || [])

          if (isTyping) {
            typingSet.add(jid)
          } else {
            typingSet.delete(jid)
          }

          if (typingSet.size > 0) {
            newTypingStates.set(conversationId, typingSet)
          } else {
            newTypingStates.delete(conversationId)
          }

          return { typingStates: newTypingStates }
        })
      },

      clearAllTyping: () => {
        clearAllTypingTimeouts()
        set({ typingStates: new Map() })
      },

      updateReactions: (conversationId, target, reactorJid, emojis, timestamp = Date.now(), unauthenticated) => {
        if (deferBehindChatArrivals(conversationId, () => get().updateReactions(conversationId, target, reactorJid, emojis, timestamp, unauthenticated))) return
        const messageId = typeof target === 'string' ? target : canonicalReference(target)
        const isCurrent = captureChatCacheRead(conversationId)
        const residentTarget = get().getMessage(conversationId, target)
        if (residentTarget && refusesUnauthenticatedSignal(residentTarget, { actorJid: reactorJid, unauthenticated })) return
        const persistReactions = (persist: () => Promise<unknown>) => {
          void handoffMessageUpdate('chat', conversationId, isCurrent, {
            persist,
            fields: ['reactions'],
            matchesTarget: message => !!residentTarget && matchesCorrectionTarget(message, residentTarget),
            applyResident: async (_result, isLatest) => {
              const before = get().getMessage(conversationId, target)?.reactions
              const cached = (typeof target === 'string'
                ? await messageCache.getMessageByReference('chat', conversationId, target)
                : await messageCache.getMessage('chat', conversationId, target.id, target))
              if (!cached || !isCurrent() || !isLatest(cached, 'reactions')) return
              set(state => {
                const rows = state.messages.get(conversationId) ?? []
                const index = findChatMessageIndex(rows, cached)
                if (index === -1 || rows[index].isRetracted || rows[index].reactions !== before) return state
                const messages = [...rows]
                messages[index] = { ...rows[index], ...reactionUpdate(rows[index] as StoredMessage, reactorJid,
                  Object.entries(cached.reactions ?? {}).filter(([, reactors]) => reactors.includes(reactorJid)).map(([emoji]) => emoji),
                  (cached as StoredMessage).reactionTimestamps?.[reactorJid] ?? timestamp) }
                return withChatMessageWindow(state, conversationId, { messages }) ?? state
              })
            },
          })
        }
        set((state) => {
          const convMessages = state.messages.get(conversationId)
          if (!convMessages) {
            // Conversation isn't active — its messages aren't resident in RAM
            // (evicted on deactivation). Update reactions directly in the
            // durable cache so the correct state loads when the conversation
            // is reactivated, instead of silently dropping the reaction.
            logInfo(`Reaction for message ${messageId} not in memory — updating in cache`)
            persistReactions(() => messageCache.updateMessageReactions('chat', conversationId, messageId, reactorJid, emojis, typeof target === 'string' ? undefined : target, timestamp, unauthenticated))
            return state
          }

          // Resolve by id/stanzaId first, origin-id only as fallback (reactions
          // may reference any tier; origin-id must not shadow a real id).
          const messageIndex = findChatMessageIndex(convMessages, target)
          if (messageIndex === -1) {
            // The conversation is resident but the target message is not (the
            // sliding window evicted it). Update the durable cache so the
            // reaction survives instead of being silently dropped.
            logInfo(`Reaction for message ${messageId} not in resident window — updating in cache`)
            persistReactions(() => messageCache.updateMessageReactions('chat', conversationId, messageId, reactorJid, emojis, typeof target === 'string' ? undefined : target, timestamp, unauthenticated))
            return state
          }

          const message = convMessages[messageIndex]
          const updatedMessage = { ...message, ...reactionUpdate(message as StoredMessage, reactorJid, emojis, timestamp) }

          // Update in IndexedDB asynchronously
          persistReactions(() => messageCache.updateMessageReactions(
            'chat', conversationId, messageId, reactorJid, emojis, message, timestamp, unauthenticated
          ))

          const updatedConvMessages = [...convMessages]
          updatedConvMessages[messageIndex] = updatedMessage

          return withChatMessageWindow(state, conversationId, { messages: updatedConvMessages }) ?? state
        })
      },

      updateLinkPreview: (conversationId, selectedTarget, linkPreview, unauthenticated) => {
        if (deferBehindChatArrivals(conversationId, () => get().updateLinkPreview(conversationId, selectedTarget, linkPreview, unauthenticated))) return
        const updates = { linkPreview }
        const scope = captureStorageScope()
        const isCurrent = captureChatCacheRead(conversationId)
        void handoffMessageUpdate('chat', conversationId, isCurrent, async () => {
          const rows = get().messages.get(conversationId) ?? []
          const target = rows[findChatMessageIndex(rows, selectedTarget)] ?? (
            typeof selectedTarget === 'string'
              ? await messageCache.getMessageByReference('chat', conversationId, selectedTarget)
              : await messageCache.getMessage('chat', conversationId, selectedTarget.id, selectedTarget)
          )
          if (!target || !isCurrent() || (linkPreview && refusesUnauthenticatedPreview(target, { unauthenticated }))) return null
          return target
        }, target => messageCache.updateMessage('chat', conversationId, target.id, updates, target.from, scope.jid, target), target => applyResidentUpdate(get, set, conversationId, target, updates, scope.jid))
      },

      updateMessage: (conversationId, selectedTarget, updates, retractionReference, correctionActor, onCorrectionMissing, onCorrectionResolved) => {
        const recover = holdInboundRecovery(updates)
        if (deferBehindChatArrivals(conversationId, () => {
          get().updateMessage(conversationId, selectedTarget, updates, retractionReference, correctionActor, onCorrectionMissing, onCorrectionResolved)
          recover?.()
        }, recover)) return
        if (!correctionActor && Object.keys(updates).length === 1 && 'linkPreview' in updates) {
          get().updateLinkPreview(conversationId, selectedTarget, updates.linkPreview)
          return
        }
        const messageId = typeof selectedTarget === 'string' ? selectedTarget : canonicalReference(selectedTarget)
        const retractionAuthor = updates.isRetracted && typeof selectedTarget !== 'string' && 'from' in selectedTarget
          ? selectedTarget.from : undefined
        const retractionRefused = (row: Message) => typeof retractionAuthor === 'string' && (row.from !== retractionAuthor ||
          refusesUnauthenticatedSignal(row, { actorJid: retractionAuthor, ...(typeof selectedTarget !== 'string' && 'unauthenticated' in selectedTarget && { unauthenticated: true }) }))
        let recountNeeded = false
        const correctionPayload = updates
        const contentRecovery = updates.contentRecovery
        const liveCorrection = updates.liveCorrection
        const reconcileStoredMessage = (message: StoredMessage, scope: string | null) => set(current => {
          const rows = current.messages.get(conversationId) ?? []
          const index = rows.findIndex(row => matchesCorrectionTarget(row, message))
          const updated = reconcileCorrectionHandoff(rows[index], message, scope)
          const draft = draftConversationMaps(current)
          const preview = reconcileChatPreview(current.conversationMeta.get(conversationId)?.lastMessage, message, scope)
          if (preview) {
            const lastMessage = stageChatPreview(draft.getMeta(conversationId)?.lastMessage, preview)
            draft.patchMeta(conversationId, { lastMessage })
          }
          if (!updated) return draft.commit()
          const replay = resolvePendingRetractions(current, conversationId, [updated], { persist: false })
          const completed = replay.messages[0]
          const window = withChatMessageWindow(current, conversationId, { messages: rows.map((row, i) => i === index ? completed : row) })
          if (preview) {
            const candidate = reconcileChatPreview(preview, completed, scope) ?? preview
            const lastMessage = stageChatPreview(draft.getMeta(conversationId)?.lastMessage, candidate)
            draft.patchMeta(conversationId, { lastMessage })
          }
          return { ...window, ...draft.commit() }
        })
        const persistCorrection = (pendingUpdates: Partial<StoredMessage>, targetId = messageId) => {
          if (!correctionActor) return
          const recoverWrite = holdInboundRecovery(correctionPayload)
          const scope = captureStorageScope()
          const isCurrent = captureChatCacheRead(conversationId)
          const fallback = () => {
            if (!isCurrent() || !onCorrectionMissing) return
            const current = get().messages.get(conversationId) ?? []
            const resolution = resolveMessageReference(current, messageId, 'archive-first')
            const target = resolution?.candidates.find(({ message }) => chatMessageAuthor(message, correctionActor))?.message
            if (target && refusesCleartextEdit(target, pendingUpdates, scope.jid)) {
              onCorrectionMissing('refused')
            } else if (target) {
              const patch = { ...pendingUpdates, liveCorrection: false }
              shareInboundRecovery(correctionPayload, patch)
              get().updateMessage(conversationId, selectedTarget, patch, undefined, correctionActor)
            } else if (!resolution?.authoritative) onCorrectionMissing()
          }
          void messageCache.applyCorrection('chat', conversationId, targetId, pendingUpdates, correctionActor, scope.jid, typeof selectedTarget === 'string' ? undefined : selectedTarget)
            .then(async message => {
              if (message === 'refused') {
                if (isCurrent()) onCorrectionMissing?.('refused')
                recoverWrite?.()
                return
              }
              if (message) {
                recoverWrite?.()
                noteSavedCopyChanged()
                if (isCurrent()) {
                  const checking = prepareChatRetractionRows(get(), conversationId, [message])
                  const checked = checking ? await checking : [message]
                  if (!checked) return
                  message = checked[0]
                  if (isCurrent()) reconcileStoredMessage(message, scope.jid)
                }
                void searchIndex.updateMessage(message, scope.jid).catch(error => logWarn(`Failed to index correction: ${String(error)}`))
                if (isCurrent()) onCorrectionResolved?.(message, isCurrent)
                return
              } else if (message === undefined) {
                if (typeof indexedDB === 'undefined' && isCurrent()) {
                  const rows = get().messages.get(conversationId) ?? []
                  const current = resolveMessageReference(rows, targetId, 'archive-first')?.candidates
                    .find(({ message }) => chatMessageAuthor(message, correctionActor))?.message
                  if (current) {
                    onCorrectionResolved?.(current, isCurrent)
                    recoverWrite?.()
                    return
                  }
                }
                fallback()
              }
              recoverWrite?.()
            }, error => { logWarn(`Failed to persist chat correction: ${String(error)}`) })
        }
        const apply = (verified?: Message, original?: Message) => {
          let waiting = false
          set((state) => {
            const convMessages = state.messages.get(conversationId) ?? []

            let messageIndex: number
            if (typeof selectedTarget !== 'string') {
              messageIndex = findChatMessageIndex(convMessages, selectedTarget)
            } else if (correctionActor) {
              messageIndex = resolveMessageReference(convMessages, messageId, 'archive-first')?.candidates
                .find(({ message }) => chatMessageAuthor(message, correctionActor))?.index ?? -1
            } else if (updates.isRetracted) {
              messageIndex = resolveMessageReference(convMessages, messageId, 'archive-first')?.candidates[0]?.index ?? -1
            } else {
              messageIndex = findMessageIndexById(convMessages, messageId)
            }
            const existingPreview = state.conversationMeta.get(conversationId)?.lastMessage
            const heldPreview = previewSource(existingPreview)
            const target = convMessages[messageIndex] ?? (
              typeof selectedTarget !== 'string' && heldPreview && findChatMessageIndex([heldPreview], selectedTarget) === 0
                ? heldPreview
                : undefined
            )
            if (target && correctionActor && !chatMessageAuthor(target, correctionActor)) return state
            if (target && retractionRefused(target)) return state
            if (!target) {
              if (correctionActor && resolveMessageReference(convMessages, messageId, 'archive-first')?.authoritative) return state
              if (correctionActor) {
                persistCorrection(updates)
              } else if (typeof selectedTarget !== 'string') {
                const scope = captureStorageScope()
                const isCurrent = captureChatCacheRead(conversationId)
                const recoverDeferred = updates.isRetracted ? holdInboundRecovery(correctionPayload) : undefined
                void messageCache.getMessage('chat', conversationId, selectedTarget.id, selectedTarget).then(async target => {
                  if (!target || !isCurrent()) {
                    if (isCurrent.discarded()) recoverDeferred?.()
                    return
                  }
                  if (retractionRefused(target)) {
                    recoverDeferred?.()
                    return
                  }
                  if ('deliveryError' in updates) queuedDeliveryMarks.delete(deliveryMarkKey(scope.jid, conversationId, target.id))
                  if (updates.isRetracted) {
                    const confirmed = await retractChatAndForgetDelivery(conversationId, target, updates, scope.jid, retractionReference, !!recoverDeferred)
                    if (confirmed) recoverDeferred?.()
                  } else await messageCache.updateMessage('chat', conversationId, target.id, updates, target.from, scope.jid, target)
                  if (!isCurrent()) return
                  const updated = await messageCache.getMessage('chat', conversationId, target.id, target)
                  if (updated && isCurrent()) {
                    const checking = prepareChatRetractionRows(get(), conversationId, [updated])
                    const checked = checking ? await checking : [updated]
                    if (!checked || !isCurrent()) return
                    reconcileStoredMessage(checked[0], scope.jid)
                    if (updates.body !== undefined) await searchIndex.updateMessage(checked[0], scope.jid)
                  }
                }).catch(error => logWarn(`Failed to persist message update: ${String(error)}`))
              }
              return state
            }
            const applicable = resolveCorrectionUpdates(target, {
              ...updates,
              ...(updates.isEdited && { originalBody: target.originalBody ?? target.body }),
            }, getStorageScopeJid())
            if (!applicable) return state
            const patch: Partial<StoredMessage> = applicable
            const updatedConvMessages = [...convMessages]
            let updatedMessage: StoredMessage = verified && target === original ? verified : {
              ...target,
              ...patch,
              ...(patch.isRetracted ? { retractionMaskOnly: undefined, retractedAt: target.retractedAt ?? patch.retractedAt } : {}),
            }
            const checking = !updatedMessage.isRetracted && (!verified || target !== original)
              ? prepareChatRetractionRows(state, conversationId, [updatedMessage]) : undefined
            if (checking) {
              waiting = true
              commitChatArrivalInOrder(conversationId, () => checking, ([checked]) => apply(checked, target), recover)
              return state
            }
            // Only an update that reached a row replaces a queued mark.
            if ('deliveryError' in updates) queuedDeliveryMarks.delete(deliveryMarkKey(getStorageScopeJid(), conversationId, target.id))
            updates = patch
            const replay = resolvePendingRetractions(state, conversationId, [updatedMessage], { persist: false })
            updatedMessage = replay.messages[0]
            if (updatedMessage.isRetracted && !isRetractionMaskOnly(updatedMessage)) {
              updates = { ...updates, isRetracted: true, retractedAt: updatedMessage.retractedAt }
            }
            // A forwarded copy holds the forwarded text: a deletion removes it from the resident row too.
            if (updatedMessage.isRetracted && updatedMessage.forwarded) updatedMessage = { ...updatedMessage, forwarded: undefined }
            if (messageIndex !== -1) updatedConvMessages[messageIndex] = updatedMessage
            const window = messageIndex !== -1
              ? withChatMessageWindow(state, conversationId, { messages: updatedConvMessages })
              : undefined

            // Update in IndexedDB asynchronously (non-blocking)
            // Use the actual message id (not the lookup id which could be stanzaId)
            if (updates.isRetracted) {
              // The whole durable side of a retraction — cache row and search
              // document — is the storage sink's, so the resident path and the
              // not-resident path cannot drift.
              const recoverWrite = holdInboundRecovery(correctionPayload)
              void retractChatAndForgetDelivery(
                conversationId, updatedMessage, updates, getStorageScopeJid(), retractionReference ?? messageId, !!recoverWrite,
              ).then(confirmed => {
                if (confirmed) recoverWrite?.()
              }, error => logWarn(`Failed to persist chat retraction: ${String(error)}`))
            } else if (correctionActor) {
              persistCorrection({ ...correctionPayload, ...(updates.isEdited && { ...correctionContent(updatedMessage), correctionAlternatives: updatedMessage.correctionAlternatives }), liveCorrection: liveCorrection && sameCorrection(correctionPayload, updatedMessage) }, messageReferences(target, 'archive-first')[0])
            } else {
              const scope = captureStorageScope()
              const reindex = updates.body !== undefined
              const persist = () => messageCache.updateMessage(
                'chat', conversationId,
                target.id,
                { ...updates, ...(contentRecovery && { contentRecovery }) },
                target.from,
                scope.jid,
                target,
              ).then(() => {
                if (reindex && scope.isCurrent()) return searchIndex.updateMessage({ ...updatedMessage, ...(contentRecovery && { contentRecovery }) }, scope.jid)
              }).catch(error => logWarn(`Failed to index message update: ${String(error)}`))
              if (contentRecovery || correctionPayload.body !== undefined || 'attachment' in correctionPayload || 'encryptedPayload' in correctionPayload || correctionPayload.isEdited || correctionPayload.correctionRevision || correctionPayload.correctionStanzaIds) {
                void persist()
              } else {
                const isCurrent = captureChatCacheRead(conversationId)
                void handoffMessageUpdate('chat', conversationId, isCurrent, {
                  persist,
                  fields: Object.keys(updates),
                  matchesTarget: candidate => matchesCorrectionTarget(candidate, updatedMessage),
                  applyResident: (_result, isLatest) => {
                    const patch = messageUpdateFields(updatedMessage, updates, field => isLatest(updatedMessage, field))
                    if (Object.keys(patch).length) applyResidentUpdate(get, set, conversationId, updatedMessage, patch, scope.jid)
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
              const removal = { removed: chatReadTracker.dropUnreadMessage(conversationId, updatedMessage) }
              if (removal.removed) recountNeeded = true
            }

            const isLastMessage = messageIndex !== -1 && messageIndex === updatedConvMessages.length - 1
            const preview = correctionActor || updates.isEdited || updates.isRetracted || updates.correctionRevision || updates.correctionStanzaIds || contentRecovery
              ? reconcileChatPreview(existingPreview ?? (isLastMessage ? target : undefined), { ...updatedMessage, ...(contentRecovery && { contentRecovery }) }, getStorageScopeJid())
              : existingPreview
                ? matchesCorrectionTarget(heldPreview!, updatedMessage) ? { ...heldPreview!, ...updates } : undefined
                : isLastMessage ? updatedMessage : undefined
            if (preview) {
              const draft = draftConversationMaps(state)
              if (draft.patchMeta(conversationId, { lastMessage: stageChatPreview(existingPreview, preview) })) {
                return { ...window, ...draft.commit() }
              }
            }

            return window ?? state
          })

          if (recountNeeded) void get().recomputeUnreadForConversation(conversationId)
          if (!waiting) recover?.()
        }
        apply()
      },

      markUnconfirmedDelivery: async (conversationId, messageId) => {
        const target = { id: messageId, stanzaId: undefined, originId: messageId }
        const scope = captureStorageScope()
        const isCurrent = captureChatCacheRead(conversationId)
        const key = deliveryMarkKey(scope.jid, conversationId, messageId)
        const mark = {}
        queuedDeliveryMarks.set(key, mark)
        const displayed = () => {
          const state = get()
          const rows = state.messages.get(conversationId) ?? []
          const last = state.conversationMeta.get(conversationId)?.lastMessage
          const preview = last && findChatMessageIndex([last], target) === 0 ? last : undefined
          return [rows[findChatMessageIndex(rows, target)], preview].flatMap(row => row ? [row] : [])
        }
        const preview = displayed()[0]
        const withheld = preview && uncheckedChatPreviews.get(preview)
        const savedKey = deliveryMarkKey(null, conversationId, messageId)
        const savedSource = get().previewDeliverySources.get(savedKey)
        const retained: UncheckedChatPreview | undefined = pendingPreviewDeliveries.get(key)
          ?? (withheld?.original.isOutgoing && !isNoLocalStore(withheld.original) ? withheld : undefined)
          ?? (savedSource ? { original: savedSource } : undefined)
        if (retained) {
          retained.retainedForDelivery = true
          pendingPreviewDeliveries.set(key, retained)
          if (!savedSource) {
            // Commit the source together with any newer preview that displaces it.
            set(state => ({ previewDeliverySources: new Map(state.previewDeliverySources).set(savedKey, retained.original) }))
          }
        }
        // A server's error on a displayed copy may never have been saved, so it is saved here instead of the mark.
        let shownError: Message['deliveryError']
        let recoveryVerified: Message | undefined
        const ownsMark = () => queuedDeliveryMarks.get(key) === mark
        const isWanted = () => shownError
          ? displayed().some(row => row.deliveryError === shownError) || (recoveryVerified?.deliveryError === shownError && ownsMark())
          : ownsMark()
        const matchesRetained = (row: Message) => !retained || matchesRetrySource(retained.original, row)
        const canWrite = (row: Message) => matchesRetained(row) && isWanted() && !isRetractionMaskOnly(row) && !deliveryAlreadySettled(row)
        let superseded = false
        let insertDeferred = false
        let copy: Message | undefined
        let outcome: messageCache.GuardedMessageUpdate | undefined
        try {
          await handoffMessageUpdate('chat', conversationId, isCurrent, async () => {
            let copies = displayed().filter(matchesRetained)
            if (retained) {
              await retained.checking
              if (scope.jid && await ensureRetractionLedgerForArrival(scope.jid) && isCurrent()) {
                const candidate: UncheckedChatPreview = { original: retained.original }
                await verifyPreviewSources([candidate], scope.jid, isCurrent, true)
                recoveryVerified = candidate.verified
              }
              if (!isCurrent()) return null
              copies = displayed().filter(matchesRetained)
            }
            const source = retained?.original ?? copies[0]
            if (source) {
              const state = get()
              const records: PendingRetraction[] = []
              const candidates = [source, ...copies, ...(state.messages.get(conversationId) ?? [])]
              for (const record of state.pendingRetractions.get(conversationId) ?? []) {
                if (!chatMessageAuthor(source, record) || !resolveMessageReference([source], record.targetId, 'archive-first')) continue
                const resolved = await resolveRetainedChatRetraction(conversationId, record, scope.jid, candidates)
                if (!isCurrent()) return null
                if (!resolved) { outcome = 'failed'; return null }
                if (resolved.target && (source === resolved.target || matchesRetrySource(source, resolved.target))) records.push(record)
              }
              const { confirmedRetraction } = resolvePendingRetractions(get(), conversationId, [source], { persist: false, records })
              if (confirmedRetraction) {
                // The snapshot may carry a deletion never seen by this renderer's cache writer.
                outcome = await confirmedRetraction ? 'declined' : 'failed'
                return null
              }
            }
            if (copies.some(row => !isRetractionMaskOnly(row) && (row.stanzaId || row.isRetracted)) ||
                (recoveryVerified?.isRetracted && !isRetractionMaskOnly(recoveryVerified))) {
              outcome = 'declined'
              return null
            }
            if (copies.some(isRetractionMaskOnly) || (recoveryVerified && isRetractionMaskOnly(recoveryVerified))) {
              outcome = 'failed'
              return null
            }
            const usable = copies.filter(row => !uncheckedChatPreviews.has(row))
            copy = usable[0] ?? recoveryVerified
            shownError = (usable.find(deliveryAlreadySettled) ?? recoveryVerified)?.deliveryError
            insertDeferred = !copy && (!!retained || copies.length > 0)
            return target
          }, async () => {
            // The only remaining copy is saved with its mark, unless it is a message meant to stay out of history.
            const insert = copy && !isNoLocalStore(copy) ? { ...copy, deliveryError: undefined } : undefined
            outcome = await messageCache.updateChatMessageIf(conversationId, messageId, {
              deliveryError: shownError ?? UNCONFIRMED_DELIVERY_ERROR,
            }, {
              accepts: row => {
                if (canWrite(row)) return true
                // Whatever replaced this mark has not reached history yet, so the record has to stay.
                superseded = !matchesRetained(row) || isRetractionMaskOnly(row) || !deliveryAlreadySettled(row)
                return false
              },
              insert,
            }, target, scope.jid)
          }, () => set(state => {
            if (outcome === 'declined') return state
            const rows = state.messages.get(conversationId) ?? []
            const current = rows[findChatMessageIndex(rows, target)]
            return current && canWrite(current)
              ? withResidentMessageUpdate(state, conversationId, current, { deliveryError: shownError ?? UNCONFIRMED_DELIVERY_ERROR }, scope.jid)
              : state
          }))
        } finally {
          if (queuedDeliveryMarks.get(key) === mark) queuedDeliveryMarks.delete(key)
        }
        // A missing row is not settled if the only insertion source is still unverified.
        const settled = outcome !== undefined && outcome !== 'failed' && !(insertDeferred && outcome === 'missing') && !superseded
        if (settled && isCurrent() && retained && pendingPreviewDeliveries.get(key) === retained) {
          retained.retainedForDelivery = false
          pendingPreviewDeliveries.delete(key)
          set(state => {
            const sources = new Map(state.previewDeliverySources)
            sources.delete(savedKey)
            return { previewDeliverySources: sources }
          })
          flushKey(getScopedStorageKey(scope.jid))
        }
        return settled
      },

      clearMessageStanzaId: (conversationId, stanzaId) => {
        set((state) => {
          const convMessages = state.messages.get(conversationId)
          if (!convMessages) return state

          const messageIndex = convMessages.findIndex((message) => message.stanzaId === stanzaId)
          if (messageIndex === -1) return state

          const updatedConvMessages = [...convMessages]
          const updatedMessage = { ...convMessages[messageIndex], stanzaId: undefined }
          updatedConvMessages[messageIndex] = updatedMessage
          const window = withChatMessageWindow(state, conversationId, { messages: updatedConvMessages })

          void messageCache.updateMessage(
            'chat', conversationId,
            convMessages[messageIndex].id,
            { stanzaId: undefined },
            convMessages[messageIndex].from,
            undefined,
            convMessages[messageIndex]
          )

          // Against the PRE-update copy: `updatedMessage` has just lost the
          // stanza-id tier the preview may be known under.
          const meta = state.conversationMeta.get(conversationId)
          const wasLastMessage =
            !!meta?.lastMessage &&
            sameChatMessage(meta.lastMessage, convMessages[messageIndex])

          if (wasLastMessage) {
            const draft = draftConversationMaps(state)
            if (draft.patchMeta(conversationId, { lastMessage: updatedMessage })) {
              return { ...window, ...draft.commit() }
            }
          }

          return window ?? state
        })
      },

      recordPendingRetraction: (conversationId, targetId, actorJid, arrival, unauthenticated) => {
        const recover = arrival && holdInboundRecovery(arrival)
        const storageScopeAtStart = getStorageScopeJid()
        const record: PendingRetraction = { targetId, actorJid, retractedAt: Date.now(), ...(unauthenticated && { unauthenticated }) }
        const resident = get().messages.get(conversationId)
        const resolution = resident
          ? resolveMessageReference(resident, targetId, 'archive-first')
          : undefined
        const target = resolution?.candidates.find(({ message }) =>
          chatMessageAuthor(message, record)
        )?.message
        if (target) {
          // Resolved on the spot — updateMessage carries the write-through to
          // IndexedDB and the search-index removal.
          const updates = { isRetracted: true, retractedAt: target.retractedAt ?? new Date(record.retractedAt) }
          if (arrival) shareInboundRecovery(arrival, updates)
          get().updateMessage(conversationId, target, updates, targetId)
          recover?.()
          return
        }
        if (resolution?.authoritative) {
          recover?.()
          return
        }

        set((state) => {
          const existing = state.pendingRetractions.get(conversationId) ?? []
          const next = addPendingRetraction(existing, record)
          if (next === existing) return state
          const nextPending = new Map(state.pendingRetractions)
          nextPending.set(conversationId, next)
          return { pendingRetractions: nextPending }
        })

        // A pending retraction must survive a crash even if its target is absent.
        const metadataRevision = chatMetadataRevision
        const isCurrent = captureChatCacheRead(conversationId)
        flushKey(getScopedStorageKey(storageScopeAtStart))
        // A target outside the resident window may still need a tombstone on disk.
        const sources = [...get().previewDeliverySources.values()].filter(source => source.conversationId === conversationId)
        void retractUnresidentChatTarget(conversationId, record, storageScopeAtStart, {
          sources,
          onConfirmed: target => forgetSettledPreviewDelivery(storageScopeAtStart, [verifiedChatDeletion(target)]),
        }).then((outcome) => {
          if (outcome === 'unconfirmed') return
          if (outcome === 'pending' || outcome === 'lookup-unavailable') {
            if (recover) afterChatMetadataSaved(metadataRevision, isCurrent, recover, recover)
            return
          }
          recover?.()
          if (getStorageScopeJid() !== storageScopeAtStart) {
            // The account switched during the probe, so the live state is another
            // account's. The settled record is removed from the starting
            // account's blob directly: a record left there would be replayed on
            // the next switch back, where a lower-tier match by the same author
            // could consume it.
            if (storageScopeAtStart !== null) {
              removePersistedPendingRetraction(getScopedStorageKey(storageScopeAtStart), conversationId, record)
            }
            return
          }
          set(state => removeChatPendingRecord(state, conversationId, record))
          flushKey(getScopedStorageKey(storageScopeAtStart))
        }, error => logWarn(`Failed to resolve chat retraction: ${String(error)}`))
      },

      getMessage: (conversationId, messageId) => {
        const convMessages = get().messages.get(conversationId)
        if (!convMessages) return undefined
        return convMessages[findChatMessageIndex(convMessages, messageId)]
      },

      getConversationLastTimestamp: (conversationId) => {
        const state = get()
        return lastMessageTimestamp(state.conversationMeta, state.conversations, conversationId)
      },

      removeMessage: (conversationId, messageId) => {
        const isCurrent = captureChatCacheRead(conversationId)
        let recountNeeded = false
        set((state) => {
          const convMessages = state.messages.get(conversationId) ?? []
          const meta = state.conversationMeta.get(conversationId)
          const messageIndex = findChatMessageIndex(convMessages, messageId)
          // MAM preview fetches do not load a history row. A deferred signal
          // can therefore exist only in the preview when it is removed.
          const preview = previewSource(meta?.lastMessage)
          const removed = messageIndex !== -1
            ? convMessages[messageIndex]
            : preview && findChatMessageIndex([preview], messageId) !== -1 ? preview : undefined
          if (!removed) return state
          const contentRecovery = typeof messageId === 'string' ? undefined : (messageId as StoredMessage).contentRecovery
          if (contentRecovery && !resolveCorrectionUpdates(removed, { contentRecovery }, getStorageScopeJid())) return state
          const updatedConvMessages = convMessages.filter((_, i) => i !== messageIndex)
          const window = messageIndex !== -1
            ? withChatMessageWindow(state, conversationId, { messages: updatedConvMessages })
            : undefined

          // Mirror updateMessage: keep the search index and durable cache in
          // sync, using the message's real id (not the lookup id).
          void searchIndex.removeMessage(removed)
          const deletion = contentRecovery
            ? messageCache.deleteMessageForRecovery(conversationId, removed, getStorageScopeJid())
            : messageCache.deleteMessage('chat', conversationId, removed.id, removed.from, undefined, removed)

          // This may be dropping a noted `noLocalStore` message (a
          // bodiless placeholder never resolves to noLocalStore in practice,
          // but removeTransient is a harmless no-op when the alias was never
          // noted, so it is safe to call unconditionally here too).
          const removal = { removed: chatReadTracker.dropUnreadMessage(conversationId, removed) }
          if (removal.removed) recountNeeded = true

          // If the removed message was the conversation preview, recompute it.
          // This is the cleanup path for a deferred-decrypt that resolved an
          // encrypted reaction/retraction placeholder: removeMessage drops the
          // bodiless placeholder, and the preview falls back to the newest
          // remaining previewable message instead of keeping a stale pointer.
          const wasLastMessage =
            !!preview && sameChatMessage(preview, removed)

          if (wasLastMessage) {
            const lastMessage = findLastPreviewableMessage(updatedConvMessages)
            void deletion.then(async () => {
              if (!isCurrent()) return
              const cached = await messageCache.getMessages('chat', conversationId, {
                limit: 1,
                latest: true,
                filter: message => isPreviewableMessage(message) && !sameChatMessage(message, removed),
              }).then(messages => refreshCachedCorrections(messages, isCurrent))
              if (!isCurrent()) return
              const candidate = cached[0]
              if (!candidate) return
              set((current) => {
                if (!isCurrent() || current.conversationMeta.get(conversationId)?.lastMessage !== lastMessage) return current
                if (!shouldReplaceLastMessage(lastMessage, candidate)) return current
                const draft = draftConversationMaps(current)
                draft.patchMeta(conversationId, { lastMessage: candidate })
                return draft.commit()
              })
            }).catch(error => logWarn(`Failed to recover conversation preview: ${String(error)}`))
            const draft = draftConversationMaps(state)
            draft.patchMeta(conversationId, { lastMessage })
            return { ...window, ...draft.commit() }
          }

          return window ?? state
        })

        if (recountNeeded) void get().recomputeUnreadForConversation(conversationId)
      },

      recomputeUnreadForConversation: async (conversationId, options) => {
        await chatReadTracker.recompute(conversationId, options)
      },

      triggerAnimation: (conversationId, animation, senderName) => {
        set({ activeAnimation: { conversationId, animation, senderName } })
      },

      clearAnimation: () => {
        set({ activeAnimation: null })
      },

      setTargetMessageId: (id) => {
        set({ targetMessageId: id })
      },

      setDraft: (conversationId, text) => {
        if (unloadedChat?.key === getScopedStorageKey()) unloadedChat.editedDrafts.add(conversationId)
        set((state) => ({
          drafts: draftState.setDraft(state.drafts, conversationId, text),
        }))
      },

      getDraft: (conversationId) => {
        return draftState.getDraft(get().drafts, conversationId)
      },

      clearDraft: (conversationId) => get().setDraft(conversationId, ''),

      // XEP-0313: MAM (Message Archive Management)
      setMAMLoading: (conversationId, isLoading, requestId) => {
        set((state) => ({
          mamQueryStates: mamState.setMAMLoading(state.mamQueryStates, conversationId, isLoading, requestId),
        }))
        if (!isLoading) chatReadTracker.resumeDeferredRecounts(conversationId)
      },

      setMAMError: (conversationId, error, requestId) => {
        set((state) => ({
          mamQueryStates: mamState.setMAMError(state.mamQueryStates, conversationId, error, requestId),
        }))
      },

      admitLegacyChatRecovery: (placeholder, updates) => new Promise(resolve => {
        const { conversationId } = placeholder
        const scope = getStorageScopeJid()
        const isCurrent = captureChatCacheRead(conversationId)
        const incoming = { ...placeholder, ...updates }
        let admitted = false
        commitChatArrivalInOrder(conversationId, async () => {
          await waitForChatReplayWrites(conversationId)
          if (!isCurrent()) return null
          const resident = get().messages.get(conversationId) ?? []
          const held = get().getMessage(conversationId, placeholder) ?? previewSource(get().conversationMeta.get(conversationId)?.lastMessage)
          const currentHeld = held && sameChatMessage(held, placeholder) && resolveCorrectionUpdates(held, updates, scope)
          const residentReplay = resident.some(row => isRewrappedLegacyChatCopy(row, incoming))
          const result = messageCache.isMessageCacheAvailable()
            ? await messageCache.recoverLegacyChatMessage(placeholder, updates, residentReplay, scope)
            : 'missing'
          if (!isCurrent()) return null
          if (result === 'failed' || result === 'declined' || (result === 'missing' && !currentHeld)) return []
          const replay = result === 'replay' || (result === 'missing' && !(await get().filterLegacyChatReplays([incoming])).length)
          if (!isCurrent()) return null
          if (replay) {
            const selected: StoredMessage = { ...placeholder, contentRecovery: updates.contentRecovery }
            get().removeMessage(conversationId, selected)
            if (!currentHeld) void searchIndex.removeMessage(placeholder, scope)
            void get().recomputeUnreadForConversation(conversationId, { allowActive: true })
          } else {
            const written = result === 'updated'
              ? await messageCache.getMessage('chat', conversationId, placeholder.id, placeholder)
              : incoming
            if (!isCurrent()) return null
            if (written?.isRetracted) return []
            if (written) {
              set(state => withResidentMessageUpdate(state, conversationId, placeholder, updates, scope))
              get().refreshLastMessageContent(conversationId, placeholder, updates)
              if (result === 'updated') {
                void searchIndex.updateMessage(written, scope).catch(error => logWarn(`Failed to index recovered message: ${String(error)}`))
              }
              admitted = true
            }
          }
          const marker = placeholder.ownArchiveId
          const markerCurrent = () => isCurrent() && get().conversationMeta.get(conversationId)?.pendingRemoteDisplayedStanzaId === marker
          if (marker && placeholder.ownArchiveBy === scope && markerCurrent()) {
            // Placement reads this position without putting the repeated row back into history.
            const position = replay ? incoming : get().getMessage(conversationId, placeholder) ?? incoming
            await get().placeRemoteDisplayedRow(conversationId, marker, position, markerCurrent, replay ? true : undefined)
          }
          return []
        }, () => resolve(admitted), undefined, () => resolve(false))
      }),

      settleLegacyArchiveMarker: (position, sessionCurrent) => new Promise(resolve => {
        const { conversationId, ownArchiveId, ownArchiveBy } = position
        const scope = getStorageScopeJid()
        const currentEntity = captureChatCacheRead(conversationId)
        const current = () => currentEntity() && sessionCurrent() && get().conversationMeta.get(conversationId)?.pendingRemoteDisplayedStanzaId === ownArchiveId
        if (!ownArchiveId || !scope || ownArchiveBy !== scope || !current()) return resolve()
        commitChatArrivalInOrder(conversationId, async () => {
          await waitForChatReplayWrites(conversationId)
          if (!current()) return null
          const suppressed = !(await get().filterLegacyChatReplays([position])).length
          if (suppressed && current()) await get().placeRemoteDisplayedRow(conversationId, ownArchiveId, position, current, true)
          return []
        }, () => resolve(), undefined, () => resolve())
      }),

      filterLegacyChatReplays: async (messages) => {
        const candidates = messages.filter(message => message.securityContext?.legacyReplayKey)
        if (!candidates.length) return messages
        const scope = captureStorageScope()
        const saved = new Set<Message>()
        if (messageCache.isMessageCacheAvailable()) {
          try {
            await Promise.all(candidates.map(async message => {
              if (await messageCache.hasRewrappedLegacyChatCopy(message, scope.jid)) saved.add(message)
            }))
          } catch (error) {
            logWarn(`Chat history replay check failed: ${String(error)}`)
          }
        }
        scope.assertCurrent()
        const held = new Map<string, Message[]>()
        for (const conversationId of new Set(candidates.map(row => row.conversationId))) {
          for (const row of get().messages.get(conversationId) ?? []) {
            const key = row.securityContext?.legacyReplayKey
            if (key) held.set(key, [...(held.get(key) ?? []), row])
          }
        }
        return messages.filter(message => {
          const key = message.securityContext?.legacyReplayKey
          if (!key) return true
          const copies = held.get(key) ?? []
          if (saved.has(message) || copies.some(row => isRewrappedLegacyChatCopy(row, message))) return false
          copies.push(message)
          held.set(key, copies)
          return true
        })
      },

      mergeMAMMessages: (conversationId, archivePage, page, complete, direction, options = {}) => {
        const merge = (archivePage: Message[]) => {
          const { isFetchLatest = false } = options
          // RSM cursors belong to the server page, but coverage anchors must name retained rows.
          const mergeOptions = archivePage.length !== prepared.length && options.extras?.walkOldestId
            ? { ...options, extras: { ...options.extras, walkOldestId: walkExtentBottomId(archivePage) } }
            : options
          const run = chatArchiveMerge.begin(conversationId, archivePage, page, complete, direction, mergeOptions)
          const mamMessages = run.messages

          // Captured from inside set() so the post-set MDS marker resolution can read the
          // merged array even for a non-active conversation (whose array isn't in RAM).
          let mergedForMarker: Message[] = []
          // Recount trigger (forward MAM merge past the floor): set inside
          // set() when a forward catch-up merge landed new messages for a
          // NON-active conversation — the archive-derived recount runs after
          // set() returns (see bottom of this action).
          let shouldRecountAfterMerge = false
          set((state) => {
            // Get existing messages for this conversation
            const rawExisting = state.messages.get(conversationId) || []

            // Shared timeline machine: archive-id backfill onto resident messages,
            // direction-aware merge (backward = optimized prepend + keep-oldest,
            // forward = full sort + keep-newest), dedupe, eviction reporting, and
            // the live-edge gate for a parked window.
            const { merged: trimmed, resident, gated, newMessages, patched, newestEvicted } = timeline.mergeArchive(
              rawExisting,
              mamMessages,
              direction,
              chatTimelineConfig(),
              isFetchLatest,
              state.windowAtLiveEdge.get(conversationId) !== false
            )
            mergedForMarker = trimmed

            // The MAM query state, the persisted gap and coverage sync, and this page's own durable
            // write — see createArchiveMerge for the crash-window protocol they follow.
            const plan = run.storePage({
              gaps: state.conversationGaps,
              coverage: state.conversationCoverage,
              mamStates: state.mamQueryStates,
              existing: rawExisting,
              merged: trimmed,
              newMessages,
              patched,
            })
            const newStates = plan.mamStates
            const gapsAfterMerge = plan.gapsAfterMerge
            const coverageAfterMerge = plan.coverageAfterMerge

            // If no new messages (all duplicates), only update MAM state to avoid
            // unnecessary re-renders. Exception: a stanzaId backfill onto existing
            // RAM messages must persist — but only for the ACTIVE conversation
            // (non-active conversations keep no resident array).
            const isActive = state.activeConversationId === conversationId
            const meta = state.conversationMeta.get(conversationId)
            const currentPreview = stageChatPreview(meta?.lastMessage, backfillChatPreviewIdentity(previewSource(meta?.lastMessage), mamMessages))
            if (newMessages.length === 0) {
              const draft = draftConversationMaps(state)
              if (currentPreview !== meta?.lastMessage) draft.patchMeta(conversationId, { lastMessage: currentPreview })
              if (patched.length === 0 || !isActive) {
                return { ...draft.commit(), mamQueryStates: newStates, conversationGaps: gapsAfterMerge, conversationCoverage: coverageAfterMerge }
              }
              return { mamQueryStates: newStates, ...withChatMessageWindow(state, conversationId, { messages: resident, mamStates: newStates }), ...draft.commit(), conversationGaps: gapsAfterMerge, conversationCoverage: coverageAfterMerge }
            }

            // Sidebar preview via the shared policy: the newest previewable message
            // supersedes (or heals) the stored preview — deep-history merges must
            // not regress the sidebar.
            const conv = state.conversations.get(conversationId)
            const lastMessage = deriveChatPreviewAfterMerge(currentPreview, trimmed)
            const previewUpdate = !!(meta && conv && lastMessage !== meta.lastMessage)

            // NON-ACTIVE conversation (background catch-up): the messages are durable
            // in IndexedDB and the preview/gap are updated, but we DON'T populate the
            // resident array. Only the active conversation is kept in RAM, so a
            // reconnect's forward catch-up can't refill a backgrounded conversation
            // toward the cap. It rehydrates from cache on open.
            if (!isActive) {
              // Badge hydration (spec §1): a forward merge extends contiguous
              // history past the read pointer, so an unopened conversation may
              // regain its badge after catch-up — the COUNT is derived from the
              // archive (see recomputeUnreadForConversation), never from this
              // page-scoped merged slice. The merge itself writes NO read
              // pointer: a fresh entity's floor comes from its `historyFloor`,
              // and an outgoing-message advance would be an inference the
              // forward-only pointer cannot take back. Backward merges only
              // prepend older history (nothing after the pointer changes).
              if (plan.extendsHistoryPastFloor) shouldRecountAfterMerge = true

              if (previewUpdate) {
                const draft = draftConversationMaps(state)
                draft.patchMeta(conversationId, { lastMessage })
                return { mamQueryStates: newStates, ...draft.commit(), conversationGaps: gapsAfterMerge, conversationCoverage: coverageAfterMerge }
              }
              return { mamQueryStates: newStates, conversationGaps: gapsAfterMerge, conversationCoverage: coverageAfterMerge }
            }

            // ACTIVE conversation: populate the resident messages map.
            //
            // A backward (scroll-up) merge uses keep-oldest and can evict the newest tail,
            // sliding the window off the live edge (same gate as loadOlderMessagesFromCache).
            // Forward catch-up keeps the newest, so it never slides. A window already parked
            // off the live edge takes neither a forward nor a fetch-latest page.
            //
            // Fetch-latest lands the window AT the live edge by construction. Accepted edge
            // case: a fresh-session bail fetch-latest while the user is scrolled up inside a
            // window still at the live edge can evict resident messages via keep-newest and jump
            // the window to live — same class as jump-to-latest. The content-anchor scroll
            // restore then degrades to an estimate rather than an exact reposition.
            const window = withChatMessageWindow(state, conversationId, {
              messages: resident,
              mamStates: newStates,
              ...(newestEvicted
                ? { atLiveEdge: false }
                : isFetchLatest && newMessages.length > 0 && !gated
                  ? { atLiveEdge: true }
                  : {}),
            })

            if (previewUpdate) {
              const draft = draftConversationMaps(state)
              draft.patchMeta(conversationId, { lastMessage })
              return { mamQueryStates: newStates, ...window, ...draft.commit(), conversationGaps: gapsAfterMerge, conversationCoverage: coverageAfterMerge }
            }

            return { mamQueryStates: newStates, ...window, conversationGaps: gapsAfterMerge, conversationCoverage: coverageAfterMerge }
          })

          reviveArchivedConversation(conversationId, mamMessages)

          run.settled({ merged: mergedForMarker, recount: shouldRecountAfterMerge })
        }
        if (archivePage.some(message => provisionalChatRetractions.get(message)?.isCurrent() === false)) return
        if (archivePage.some(message => provisionalChatRetractions.has(message))) {
          archivePage = archivePage.map(message => provisionalChatRetractions.get(message)?.original ?? message)
        }
        let prepared = archivePage
        const needsCheck = get().pendingRetractions.get(conversationId)
          ?.some(record => needsChatRetractionLookup(record, archivePage, true))
        const checkReplay = archivePage.some(message => message.securityContext?.legacyReplayKey)
        let visible = prepared
        commitChatArrivalInOrder(conversationId, needsCheck || checkReplay || chatMessageArrivals.has(conversationId) ? async () => {
          const checked = await prepareChatRetractionRows(get(), conversationId, archivePage)
          if (checked === null) return null
          prepared = checked ?? archivePage
          if (checkReplay) await waitForChatReplayWrites(conversationId)
          visible = checkReplay ? await get().filterLegacyChatReplays(prepared) : prepared
          return []
        } : undefined, () => merge(visible))
      },

      clearConversationGapAnchor: (conversationId, purgedStartId) => {
        set((state) => {
          const next = clearGapAnchor(state.conversationGaps, conversationId, purgedStartId)
          return next ? { conversationGaps: next } : state
        })
      },

      getConversationCoverage: (conversationId) => get().conversationCoverage.get(conversationId),

      clearConversationCoverage: (conversationId, ifBottomId) => {
        chatArchiveMerge.noteCoveragePurged(conversationId, ifBottomId)
        set((state) => {
          const next = clearCoverageEntry(state.conversationCoverage, conversationId, ifBottomId)
          return next ? { conversationCoverage: next } : state
        })
      },

      getMAMQueryState: (conversationId) => {
        return mamState.getMAMQueryState(get().mamQueryStates, conversationId)
      },

      resetMAMStates: () => {
        set({ mamQueryStates: new Map() })
      },

      updateLastMessagePreview: (conversationId, lastMessage) => {
        const apply = (lastMessage: Message) => {
          let rejected = false
          set((state) => {
            const meta = state.conversationMeta.get(conversationId)
            const conv = state.conversations.get(conversationId)
            if (!meta || !conv) return state

            // Never let a bodiless signal placeholder become the preview
            if (!isPreviewableMessage(lastMessage)) return state

            const current = meta.lastMessage
            const source = previewSource(current)
            const protectedCopy = protectChatPreview(current, lastMessage)
            rejected = protectedCopy !== lastMessage
            // A resolved copy of the same message may keep its original timestamp.
            if (!shouldReplaceLastMessage(source, lastMessage) && !isResolvedSamePreview(source, lastMessage)) return state
            const candidate = reconcileChatPreviewCandidate(current, lastMessage)
            if (candidate === current) return state
            const draft = draftConversationMaps(state)
            draft.patchMeta(conversationId, { lastMessage: candidate })
            return draft.commit()
          })
          if (!rejected) reviveArchivedConversation(conversationId, [lastMessage])
          if (lastMessage.isOutgoing && lastMessage.stanzaId) {
            forgetSettledPreviewDelivery(getStorageScopeJid(), [lastMessage])
          }
        }
        const checking = prepareChatRetractionRows(get(), conversationId, [lastMessage])
        if (checking) void checking.then(rows => { if (rows) apply(rows[0]) })
        else apply(lastMessage)
      },

      resolveCorrectionReferences: async (conversationId, targetId, actor) => {
        const scope = captureStorageScope()
        const epoch = chatCacheEpoch
        const resolution = resolveMessageReference(get().messages.get(conversationId) ?? [], targetId, 'archive-first')
        const candidates = resolution?.candidates.filter(({ message }) => chatMessageAuthor(message, actor)) ?? []
        const target = candidates[0]?.message
        if (target) return candidates.length === 1 ? correctionReferences(target) : null
        if (resolution?.authoritative) return null
        const references = await messageCache.getCorrectionReferences('chat', conversationId, targetId, actor, scope.jid)
        scope.assertCurrent()
        if (epoch !== chatCacheEpoch) throw new DOMException('Correction lookup cancelled', 'AbortError')
        return references
      },

      saveDateLookupPage: async (conversationId, messages, reachesLive, stillOpening, verifiedAnchor) => {
        const scope = getStorageScopeJid()
        const currentEntity = captureChatCacheRead(conversationId)
        const current = () => currentEntity() && (stillOpening?.() ?? true)
        const stagedPage = messages.map(message => provisionalChatRetractions.get(message))
        if (stagedPage.some(staged => staged?.isCurrent() === false)) return false
        const checked = stagedPage.some(Boolean) ? [...messages] : messages
        const guarded = checked.some(row => row.securityContext?.legacyReplayKey) || !!verifiedAnchor
        const prepare = async () => {
          if (checked === messages) return true
          const stage = checked.map(row => provisionalChatRetractions.get(row))
          const sources = checked.map((row, i) => stage[i]?.original ?? row)
          for (const [i, staged] of stage.entries()) {
            if (!staged) continue
            if (!staged.isCurrent() || !current()) return false
            const committed = await commitProvisionalChatRetraction(staged.original, staged.records, scope, current, sources, false)
            if (!committed) return false
            checked[i] = committed.message
          }
          return true
        }
        const save = () => saveDateLookupPage(
          'chat', conversationId, checked, reachesLive, current,
          (transition) => set(state => {
            const gaps = setGapList(state.conversationGaps, conversationId, transition(getGapList(state.conversationGaps, conversationId)))
            return gaps === state.conversationGaps ? state : { conversationGaps: gaps }
          }),
          async () => await prepare() && messageCache.saveMessages('chat', checked),
          guarded ? async beforeCommit => {
            if (!await prepare()) return null
            return messageCache.saveAdmittedChatMessages(checked, beforeCommit)
          } : undefined,
          verifiedAnchor,
          checked !== messages,
        )
        const saved = guarded ? await new Promise<boolean>(resolve => {
          let committed = false
          commitChatArrivalInOrder(conversationId, async () => {
            await waitForChatReplayWrites(conversationId)
            if (!current()) return null
            const visible = await get().filterLegacyChatReplays(checked)
            // Durable admission remains authoritative; this rejects resident-only repeats.
            if (visible !== checked) checked.splice(0, checked.length, ...visible)
            committed = await save()
            return []
          }, () => resolve(committed), undefined, () => resolve(false))
        }) : await save()
        if (saved && checked !== messages) messages.splice(0, messages.length, ...checked)
        return saved
      },

      reconcileHistoryMessages: async (messages) => {
        const scope = captureStorageScope()
        const conversations = new Set(messages.map(message => message.conversationId))
        const reconciled = await messageCache.reconcileHistoryMessages('chat', messages, () => {
          scope.assertCurrent()
          return Array.from(conversations, id => get().messages.get(id) ?? []).flat()
        }, scope.jid)
        scope.assertCurrent()
        const reconciledByConversation = new Map<string, Message[]>()
        for (const id of conversations) {
          const page = reconciled.filter(message => message.conversationId === id)
          const checking = prepareChatRetractionRows(get(), id, page, 'page')
          const checked = checking ? await checking : page
          scope.assertCurrent()
          if (!checked) throw new Error('Could not verify a pending chat retraction')
          reconciledByConversation.set(id, resolvePendingRetractions(get(), id, checked, { persist: false }).messages)
        }
        const offsets = new Map<string, number>()
        return reconciled.map(message => {
          const offset = offsets.get(message.conversationId) ?? 0
          offsets.set(message.conversationId, offset + 1)
          return reconciledByConversation.get(message.conversationId)?.[offset] ?? message
        })
      },

      refreshLastMessageContent: (conversationId, messageId, updates) => {
        set((state) => {
          const meta = state.conversationMeta.get(conversationId)
          const conv = state.conversations.get(conversationId)
          // Fall back to the combined map for persist/test states that lack meta.
          const existing = meta?.lastMessage ?? conv?.lastMessage
          const source = previewSource(existing)
          // Match new archive aliases on the held source without publishing it.
          if (!existing || !source || findChatMessageIndex([source], messageId) === -1) return state
          const applicable = resolveCorrectionUpdates(source, updates, getStorageScopeJid())
          if (!applicable) return state
          const candidate = { ...source, ...applicable }
          const checking = prepareChatRetractionRows(state, conversationId, [candidate])
          if (checking) {
            void checking.then(rows => {
              if (!rows) return
              set(latest => {
                const current = latest.conversationMeta.get(conversationId)?.lastMessage ?? latest.conversations.get(conversationId)?.lastMessage
                if (current !== existing || previewSource(current) !== source) return latest
                const draft = draftConversationMaps(latest)
                draft.patchMeta(conversationId, { lastMessage: stageChatPreview(current, rows[0]) })
                return draft.commit()
              })
            })
            return state
          }
          const updated = stageChatPreview(existing, candidate)
          if (updated === existing) return state

          const draft = draftConversationMaps(state)
          draft.patchMeta(conversationId, { lastMessage: updated })
          return draft.commit()
        })
      },

      // Load messages from IndexedDB cache for a conversation
      // For initial load (no 'before'), loads the LATEST 100 messages to show most recent first
      ...createCacheLoaders(chatCacheLoaderAdapter, set, get),

      switchAccount: (jid) => {
        const storageKey = getScopedStorageKey(jid)
        if (storageKey === unloadedChat?.key && storageKey === getScopedStorageKey()) {
          retryUnloadedChatAccount(jid)
          return
        }
        // A rapid return reads any queued retry that could not flush yet.
        flushThrottledStorage()
        invalidateChatAccountWork()
        unloadedChat?.finish(false)
        const restored = restoreChatSnapshot(storageKey)
        unloadedChat = restored === CHAT_STORAGE_UNAVAILABLE ? waitForChatSnapshot(storageKey) : undefined
        const fallback = createEmptyChatState()
        const saved = restored === undefined ? migrateLegacyConversationListsToScoped(jid) : restored
        set(saved && saved !== CHAT_STORAGE_UNAVAILABLE ? { ...fallback, ...checkRestoredChatPreviews(saved) } : fallback)
      },

      reset: () => {
        cancelOpeningChat()
        clearReconnectArchiveEdits()
        cancelPreviewLedgerWait()
        pendingPreviewDeliveries.clear()
        clearMessageIngressVersions('chat')
        clearAllTypingTimeouts()
        conversationArchiveSaves.clear()
        legacyArrivalWrites.clear()
        chatMessageArrivals.clear()
        chatMetadataWaiters.clear()
        savedChatMetadataRevision = 0
        chatCacheEpoch++
        chatEntityEpoch.clear()
        chatReadTracker.resetForLogout()
        // Logout discards the blob, so there is nothing left to carry legacy
        // read state forward into.
        const storageKey = getScopedStorageKey()
        unloadedChat?.finish(false)
        unloadedChat = undefined
        unmigratedLegacyReadState.delete(storageKey)
        // The throttle's contract: cancel BEFORE any raw removeItem. Today the
        // trailing `set(createEmptyChatState())` below happens to replace any
        // pending thunk with an empty-state one, so nothing leaks — but that is
        // coincidence, not design. Without this, moving or dropping that `set`
        // turns logout into silent data resurrection.
        cancelDurableMaps(storageKey)
        // Clear persisted data on logout
        try {
          localStorage.removeItem(storageKey)
        } catch {
          // Ignore storage errors
        }
        // Clear IndexedDB messages asynchronously
        void messageCache.clearAllMessages()
        set(createEmptyChatState())
      },
    }),
    {
      name: STORAGE_KEY_BASE,
      storage: {
        getItem: () => {
          const key = getScopedStorageKey()
          const state = restoreChatSnapshot(key)
          if (state === CHAT_STORAGE_UNAVAILABLE) return null
          if (state) return { state }
          if (key !== unloadedChat?.key) return null
          const legacy = state === undefined ? migrateLegacyConversationListsToScoped(getStorageScopeJid()) : null
          return { state: legacy ?? createEmptyChatState() }
        },
        setItem: (_, value) => {
          // Resolved HERE, not inside the thunk: a trailing write that fires
          // after a switchAccount must land under the key that was current
          // when this state was produced.
          const scopedStorageKey = getScopedStorageKey()
          const state = value.state as ChatState
          // Lazy — a coalesced write never pays for serializeState at all.
          // Error absorption lives in the throttle's `write`.
          //
          // `conversationGaps` and `conversationCoverage` ride in this one blob,
          // so their structural transitions (a gap FORMED, a coverage record
          // added/replaced/dropped) force the WHOLE blob out of the window —
          // acceptable because those transitions are rare, while the merge churn
          // that motivated the throttle is not one. Detection lives here, at the
          // single funnel every chat mutation passes through, rather than at the
          // ~8 gap/coverage mutation sites. See durableMapPersist.
          // Even a blocked mutation must stay ahead of the last confirmed revision.
          const revision = ++chatMetadataRevision
          if (scopedStorageKey === unloadedChat?.key) return
          const scope = captureStorageScope()
          scheduleDurableMaps(
            scopedStorageKey,
            { gaps: state.conversationGaps, coverage: state.conversationCoverage },
            () => JSON.stringify({ state: serializeState(state, scopedStorageKey) }),
            () => { if (scope.isCurrent()) confirmChatMetadata(revision) }
          )
        },
        removeItem: () => {
          const scopedStorageKey = getScopedStorageKey()
          // Before the removal: a write scheduled moments ago would otherwise
          // fire afterwards and resurrect the blob. The structural baseline
          // describes that cancelled write, so it goes with it.
          cancelDurableMaps(scopedStorageKey)
          try {
            localStorage.removeItem(scopedStorageKey)
          } catch {
            // Ignore storage errors
          }
        },
      },
      onRehydrateStorage: () => {
        const blocked = unloadedChat
        return state => {
          if (state && blocked?.needsSave && blocked.key === getScopedStorageKey()) chatStore.setState({})
        }
      },
      merge: (persisted, current) => {
        const saved = persisted as ReturnType<typeof deserializeState> | undefined
        if (!saved) return current
        const previewDeliverySources = new Map([...saved.previewDeliverySources, ...current.previewDeliverySources])
        const restored = checkRestoredChatPreviews({ ...saved, previewDeliverySources })
        const blocked = unloadedChat
        if (blocked?.key !== getScopedStorageKey()) return { ...current, ...restored, previewDeliverySources }

        const next = { ...current, ...createEmptyChatState(), ...restored }
        const drafts = new Map(next.drafts)
        for (const id of blocked.editedDrafts) {
          const draft = current.drafts.get(id)
          if (draft === undefined) drafts.delete(id)
          else drafts.set(id, draft)
        }
        const pendingRetractions = new Map(next.pendingRetractions)
        for (const [id, records] of current.pendingRetractions) {
          const merged = records.reduce(addPendingRetraction, pendingRetractions.get(id) ?? [])
          pendingRetractions.set(id, merged)
        }
        // Existing receipts still belong to this stream, including retractions
        // that already started a cache probe. Release queued arrivals only once
        // they can count against the restored unread state.
        blocked.needsSave = restored.conversationMeta !== saved.conversationMeta || blocked.editedDrafts.size > 0 || current.pendingRetractions.size > 0
        unloadedChat = undefined
        blocked.finish(true)
        return { ...next, drafts, pendingRetractions, previewDeliverySources }
      },
      partialize: (state) => ({
        // Persist separated maps
        conversationEntities: state.conversationEntities,
        conversationMeta: state.conversationMeta,
        // Empty, like `messages` below: the partialized shape has to match what
        // `getItem` hands back (deserializeState rebuilds the compat map, so it
        // is present there), but `serializeState` does not read this field and
        // nothing about it reaches disk.
        conversations: new Map<string, Conversation>(),
        // Note: messages are NOT persisted in localStorage anymore - they're in IndexedDB
        // This allows unlimited message storage and efficient pagination
        messages: new Map(), // Empty - messages loaded from IndexedDB on demand
        // Note: activeConversationId is NOT meaningfully persisted - always null.
        // It's managed by ChatLayout's session storage (ViewStateData) to avoid
        // dual-persistence conflicts that cause incorrect unread badge behavior.
        activeConversationId: null,
        archivedConversations: state.archivedConversations,
        // Persist drafts so they survive page reloads
        drafts: state.drafts,
        // Persist history gaps so the "Load missing messages" marker survives reload
        conversationGaps: state.conversationGaps,
        // Persist coverage records (contiguous-with-live bottom)
        conversationCoverage: state.conversationCoverage,
        // Persist XEP-0424 retractions still waiting for their target to load,
        // so the tombstone lands even if the app restarts first
        pendingRetractions: state.pendingRetractions,
        previewDeliverySources: state.previewDeliverySources,
      }),
    }
    )
  )
)

chatStore.subscribe((state, previous) => {
  if (state.firstNewMessageMarkers === previous.firstNewMessageMarkers
    && state.messages === previous.messages
    && state.lastArrivedMessage === previous.lastArrivedMessage) return
  const counts = notifState.nextDividerCounts(
    state.firstNewMessageCounts,
    { markers: state.firstNewMessageMarkers, messages: state.messages, lastArrivedMessage: state.lastArrivedMessage },
    { markers: previous.firstNewMessageMarkers, messages: previous.messages, lastArrivedMessage: previous.lastArrivedMessage },
    'chat',
  )
  if (counts !== state.firstNewMessageCounts) chatStore.setState({ firstNewMessageCounts: counts })
})

// A remote read marker no loaded slice could place waits for messages; their arrival is the only
// thing that can make it placeable.
chatStore.subscribe((state, previous) => {
  const conversationId = state.activeConversationId
  if (!conversationId) return
  if (state.messages.get(conversationId) === previous.messages.get(conversationId)) return
  chatReadTracker.retryRemoteDivider(conversationId)
})

// Names the cause of a badge on a conversation the reader is not viewing (see shared/unreadLog).
chatStore.subscribe((state, previous) => {
  logUnreadRaises(state.conversationMeta, previous.conversationMeta, state.activeConversationId)
})

/** Try the scoped read again without retiring live work based on the fallback. */
export function retryUnloadedChatAccount(jid: string | null): void {
  if (!unloadedChat || getScopedStorageKey(jid) !== unloadedChat.key || getScopedStorageKey() !== unloadedChat.key) return
  // This storage adapter is synchronous, so a successful merge precedes replay.
  void chatStore.persist.rehydrate()
}

export type { ChatState }
