/**
 * Search store for managing full-text search state.
 *
 * Ephemeral state — no persistence. Coordinates search queries
 * against the local search index and optionally against server MAM archives.
 *
 * Local results appear instantly (debounced 300ms). MAM search is triggered
 * on demand via `searchMAM()` and results are shown separately below local
 * results, deduplicated to avoid showing messages already found locally.
 *
 * @module SearchStore
 */

import { captureStorageScope } from '../utils/storageScope'
import { createStore } from 'zustand/vanilla'
import * as searchIndex from '../utils/searchIndex'
import { parseSearchQuery } from '../utils/searchIndex'
import { filterToken, parseRoomSender, matchesFilterTokens, parseSearchFilters, type ParsedSearchInput } from '../utils/searchFilters'
import { generateMatchSnippet, type MatchSnippet } from '../utils/searchUtils'
import { chatStore } from './chatStore'
import { roomStore } from './roomStore'
import { connectionStore } from './connectionStore'
import { ignoreStore, improvesQuotedAuthor, isReplyToIgnoredAuthor, isVerifiedAuthorIgnored, quotedMessageKey, type QuotedAuthor } from './ignoreStore'
import { getResource } from '../core/jid'
import { areRetractedInCache, getMessageByReference, getMessages, getRoomMessageCandidates } from '../utils/messageCache'
import type { XMPPClient } from '../core/XMPPClient'
import type { Message, RoomMessage } from '../core/types'
import { moderationMetadata, roomRetractionAuthorized } from '../utils/moderation'
import { roomStanzaIdsMergeable } from '../utils/roomStanzaId'
import { reconcileRoomMessageSnapshots } from '../utils/roomMessageSnapshots'
import { applyPendingRetractions } from './shared/pendingRetractions'
import {
  CHAT_SCOPE,
  canonicalKey,
  chatArchivePair,
  sameChatMessage,
  type RoomIdentityFields,
  chatMessageAuthor,
  identityProbes,
  mergeableOccupantCandidates,
  roomScope,
  selectRoomMergeTargets,
  sameLogicalMessage,
  resolveMessageReference,
  selectRoomReference,
} from '../utils/messageIdentity'

/**
 * Filter type for narrowing search results by conversation type.
 */
export type SearchFilterType = 'all' | 'conversations' | 'rooms'

/**
 * Autocomplete suggestion for the `in:` prefix.
 */
export interface InPrefixSuggestion {
  /** Conversation or room JID */
  id: string
  /** Display name */
  name: string
  /** Whether this is a room (groupchat) */
  isRoom: boolean
}

/**
 * A search result enriched with conversation context and match snippet.
 */
export interface SearchResult {
  /**
   * Opaque key for result list/context state, not a client message ID. It can
   * change when archive identity arrives. It may contain NUL separators; encode
   * it consistently (e.g. encodeURIComponent) for DOM attributes and their lookups.
   */
  indexId: string
  /** Client-generated message ID (matches data-message-id in DOM) */
  messageId: string
  /** The conversation or room JID */
  conversationId: string
  /** Display name of the conversation or room */
  conversationName: string
  /** Whether this result is from a room (groupchat) */
  isRoom: boolean
  /** Sender JID or nick */
  from: string
  /** Sender nickname (room messages only) */
  nick?: string
  /** Message timestamp */
  timestamp: number
  /** Original message body */
  body: string
  /** Highlighted match snippet for display */
  matchSnippet: MatchSnippet | null
  /** Where this result was found */
  source: 'local' | 'mam'
  /**
   * XEP-0359 archive id, when the result carries one. Optional because a local
   * result projected from an un-archived message has none.
   */
  stanzaId?: string
  /** The verified account archive pair for a direct-chat result. */
  ownArchiveId?: string
  ownArchiveBy?: string
  /** XEP-0359 sender-assigned origin id, when the result carries one. */
  originId?: string
  /** XEP-0421 occupant id (room results only), when the room stamps them. */
  occupantId?: string
  /**
   * The message a room result quotes as a reply (XEP-0461) and the occupant address
   * it names, when known: always for archive results, and for local results whose
   * index entry recorded it.
   */
  replyTo?: { id?: string; to?: string }
  /** The author of the message a room result quotes, when search found that message. */
  quotedAuthor?: QuotedAuthor
  /** Whether the message reached the client delayed (XEP-0203): an archive or history copy. */
  isDelayed?: boolean
  /** Whether the message is the user's own. */
  isOutgoing?: boolean
  /** The instant a room copy reached the client (epoch ms), when the row recorded one. */
  receivedAt?: number
  /** Display rows omit attachment and privacy metadata that indexing must preserve. */
  canonicalMessage?: Message | RoomMessage
}

/**
 * Lightweight context message for display in search result previews.
 */
export interface ContextMessage {
  roomMessage?: RoomMessage
  isModerated?: boolean
  moderatedBy?: string
  moderationReason?: string
  body: string
  nick?: string
  from: string
  timestamp: number
  /**
   * Whether the message has been retracted. Retracted messages keep their
   * `body` in the cache so the bubble can be replaced in place, so a consumer
   * that renders `body` blindly would show text the sender deleted. Context
   * lines must substitute a localized "message deleted" notice instead.
   */
  isRetracted?: boolean
}

/**
 * Context messages surrounding a search result (before and after).
 */
export interface SearchResultContext {
  before: ContextMessage[]
  after: ContextMessage[]
}

export interface SearchState {
  /** Current search query */
  query: string
  /** Picked filters stay separate so the text field never needs encoded room identities. */
  pickedFilters: string[]
  setPickedFilters: (filters: string[]) => void
  filtersIncomplete: boolean
  filtersUnavailable: string | null
  retryFilters: () => void
  /** Whether a local search is in progress */
  isSearching: boolean
  /** Local search results sorted by recency */
  results: SearchResult[]
  /** Error message if search failed */
  error: string | null
  /** Search result currently being previewed in the context view */
  previewResult: SearchResult | null

  /** Whether a MAM search is in progress */
  isSearchingMAM: boolean
  mamSearched: boolean
  /** MAM search results (excludes duplicates already in local results) */
  mamResults: SearchResult[]
  /** Whether more MAM results are available (for pagination) */
  hasMoreMAMResults: boolean
  /** Error message if MAM search failed */
  mamError: string | null

  /** Context messages around search results (keyed by indexId) */
  resultContext: Map<string, SearchResultContext>

  /** Conversation scope: null = global, JID = conversation-scoped */
  searchScope: string | null

  /** Filter by conversation type */
  searchFilter: SearchFilterType

  /** Autocomplete suggestions for `in:` prefix */
  inPrefixSuggestions: InPrefixSuggestion[]
  /** Whether the `in:` autocomplete is active */
  isInPrefixActive: boolean
  /**
   * Whether the query uses `from:`, `is:` or `has:` while this device is still
   * giving its stored messages their filter tokens: the results would be partial,
   * so none are shown until it is done. Missing content metadata remains explicitly incomplete.
   */
  filtersBuilding: boolean

  /** Execute a local search (debounced internally) */
  search: (query: string) => void
  /** Clear all search state */
  clearSearch: () => void
  /** Set the search result to preview in context */
  setPreviewResult: (result: SearchResult | null) => void
  /** Trigger MAM search for the current query */
  searchMAM: () => void
  /** Load more MAM results (pagination) */
  loadMoreMAMResults: () => void
  /** Set conversation scope for search */
  setSearchScope: (conversationId: string | null) => void
  /** Set search filter type */
  setSearchFilter: (filter: SearchFilterType) => void
  /** Select an `in:` prefix suggestion to scope the search */
  selectInPrefixSuggestion: (suggestion: InPrefixSuggestion) => void
}

// --- Module-level state ---

/** Debounce timer for search input */
let debounceTimer: ReturnType<typeof setTimeout> | null = null
const DEBOUNCE_MS = 300

/** Rows read on each side of a room result for its context line when the room has an ignore list. */
const IGNORED_CONTEXT_REACH = 5

/** Client reference for MAM queries (set by provider, not in store state) */
let clientRef: XMPPClient | null = null

/**
 * Bumped when what the ignore lists hide changes: a local search or context read
 * started before then must not publish what it found.
 */
let localSearchGeneration = 0

/** The search an archive fetch belongs to. */
type ArchiveOwner = Pick<SearchState, 'query' | 'searchScope' | 'searchFilter' | 'pickedFilters'>

/**
 * The archive hits one search fetched, before the ignore lists hide any. The shown
 * `mamResults` are projected from them, so an unmute shows them again without
 * fetching; they belong to the search that fetched them and to no other.
 */
let archiveHits: { owner: ArchiveOwner; all: SearchResult[] } | null = null

/**
 * The room rows the same search's archive pages fetched, matches or not. They say
 * who wrote the messages replies quote, to every later lookup in that search.
 */
let archiveRows: { owner: ArchiveOwner; rows: RoomMessage[] } | null = null

/** Generation counter for cancelling stale MAM searches */
let mamSearchGeneration = 0

/** RSM cursor for MAM pagination */
let mamRsmCursor: string | undefined

/** AbortController for paging search */
let pagingAbortController: AbortController | null = null

/**
 * Cancels the archive search running. Unless `keepFetched` (loading more of the
 * same search), what earlier requests fetched is retired too: a search that returns
 * to the same words starts from its own pages.
 */
function supersedeArchiveSearch(keepFetched = false): number {
  const controller = pagingAbortController
  pagingAbortController = null
  if (!keepFetched) {
    archiveHits = null
    archiveRows = null
  }
  // Invalidate before aborting: abort listeners may observe or replace the active search.
  const generation = ++mamSearchGeneration
  controller?.abort()
  return generation
}

/** Locale numeric dates in the query are read in (`05/03/2024`); the runtime's when unset. */
let searchLocale: string | undefined

/**
 * Set the locale whose numeric date order `after:`, `before:` and `on:` read,
 * normally the interface language. ISO dates (`2024-03-05`) read the same everywhere.
 */
export function setSearchLocale(locale: string | undefined): void {
  searchLocale = locale
}

/** The query split into its words and its operators, in the reader's locale. */
function parseSearchInput(query: string, picked: readonly string[] = []): ParsedSearchInput {
  return parseSearchFilters(query, searchLocale, picked)
}

function invalidInput(input: ParsedSearchInput): boolean {
  return input.filters.some(filter => !filter.valid) ||
    (input.after !== undefined && input.before !== undefined && input.after >= input.before)
}

function searchSnapshot() {
  const state = searchStore.getState()
  const account = captureStorageScope()
  const generation = mamSearchGeneration
  return () => account.isCurrent() && generation === mamSearchGeneration &&
    searchStore.getState().query === state.query && searchStore.getState().pickedFilters === state.pickedFilters &&
    searchStore.getState().searchScope === state.searchScope &&
    searchStore.getState().searchFilter === state.searchFilter
}

/**
 * The tokens `from:<name>` stands for. In a one-to-one chat: the contact whose
 * JID, local part or name it is. In a room: the nick, plus the occupant ids
 * (XEP-0421) that nick has now among the occupants, which also find the
 * person's messages sent under an earlier nick.
 */
export function senderFilterTokens(name: string, scope: string | null): string[] {
  const selected = parseRoomSender(name)
  if (selected) return scope && scope !== selected.room ? ['\u0001unresolved-sender'] : [
    ...(selected.occupant ? [filterToken.occupant(selected.occupant, selected.room)] : []), filterToken.nick(selected.nick, selected.room),
  ]
  const lower = name.toLowerCase()
  const tokens = new Set<string>()
  if (name.includes('@')) tokens.add(filterToken.from(name))
  for (const [jid, entity] of chatStore.getState().conversationEntities) {
    if (scope && scope !== jid) continue
    if (jid.toLowerCase() === lower || jid.split('@')[0].toLowerCase() === lower || entity.name?.toLowerCase() === lower) {
      tokens.add(filterToken.from(jid))
    }
  }
  for (const [jid, room] of roomStore.getState().rooms) {
    if (scope && scope !== jid) continue
    tokens.add(filterToken.nick(name, jid))
    for (const occupant of room.occupants?.values() ?? []) {
      if (occupant.occupantId && occupant.nick.toLowerCase() === lower) tokens.add(filterToken.occupant(occupant.occupantId, jid))
    }
  }
  return tokens.size ? [...tokens] : ['\u0001unresolved-sender']
}

/** One group of filter tokens per `from:`, `is:mine` and `has:`; a message needs a token of each. */
function filterGroupsFor(input: ParsedSearchInput, scope: string | null): string[][] {
  return [
    ...(input.mine ? [[filterToken.mine]] : []),
    ...input.has.map((value) => [filterToken.has(value)]),
    ...input.from.map((name) => senderFilterTokens(name, scope)),
  ]
}

/** The start of a body, for a result found by its filters alone: no word to highlight. */
function leadSnippet(body: string): MatchSnippet {
  const text = body.length > 120 ? `${body.slice(0, 120)}…` : body
  return { text, matchStart: 0, matchEnd: 0 }
}

/** MAM `start`/`end` for the query's dates: `end` is inclusive there, so one millisecond earlier. */
function archiveSpan(input: ParsedSearchInput): { start?: string; end?: string } {
  return {
    ...(input.after !== undefined ? { start: new Date(input.after).toISOString() } : {}),
    ...(input.before !== undefined ? { end: new Date(input.before - 1).toISOString() } : {}),
  }
}

/**
 * Set the XMPPClient reference used for MAM search queries.
 * Called by XMPPProvider on client creation.
 */
export function setSearchClient(client: XMPPClient | null): void {
  clientRef = client
}

/**
 * Get the XMPPClient reference for MAM operations.
 * Used by SearchContextView for context fetching and catch-up.
 */
export function getSearchClient(): XMPPClient | null {
  return clientRef
}

/**
 * Resolve a display name for a conversation or room.
 */
function getConversationName(conversationId: string, isRoom: boolean): string {
  if (isRoom) {
    const room = roomStore.getState().rooms.get(conversationId)
    return room?.name || conversationId
  }
  const entity = chatStore.getState().conversationEntities.get(conversationId)
  return entity?.name || conversationId
}

function findResidentChatMessage(msg: Message): Message | undefined {
  const residents = chatStore.getState().messages.get(msg.conversationId) ?? []
  const archive = chatArchivePair(msg)
  // A sibling's generic alias cannot resolve this result's retraction status.
  if (archive) return residents.find(row => row.ownArchiveId === archive.id && row.ownArchiveBy === archive.by)
  const probes = identityProbes<Message>(msg, 'archive-first')
  const strongProbes = probes.filter(({ tier }) => tier !== 'fallback')
  for (const probe of strongProbes) {
    const resident = residents.find((candidate) => probe.matches(candidate))
    if (resident) return resident
  }
  if (strongProbes.length > 0) return undefined

  const fallback = probes.find(({ tier }) => tier === 'fallback')
  return fallback
    ? residents.find((candidate) =>
      fallback.matches(candidate) && chatMessageAuthor(candidate, { actorJid: msg.from })
    )
    : undefined
}

function isChatRetracted(msg: Message, resident?: Message): boolean {
  const state = chatStore.getState()
  const current = resident ?? findResidentChatMessage(msg) ?? msg
  if (current.isRetracted) return true
  const pending = state.pendingRetractions.get(msg.conversationId) ?? []
  return applyPendingRetractions(
    [current],
    pending,
    chatMessageAuthor
  ).applied.length > 0
}

function selectRoomSearchTarget<T extends RoomIdentityFields>(incoming: RoomIdentityFields, candidates: readonly T[]): T | undefined {
  const scope = roomScope(incoming.roomJid)
  const matches = candidates.filter(candidate =>
    roomStanzaIdsMergeable(incoming, candidate) && sameLogicalMessage(scope, incoming, candidate))
  const selected = selectRoomMergeTargets(scope, incoming, mergeableOccupantCandidates(incoming, matches))
  return selected.find(candidate => !!incoming.occupantId && candidate.occupantId === incoming.occupantId) ?? selected[0]
}

function findResidentRoomMessage(msg: RoomMessage, roomJid: string): RoomMessage | undefined {
  return selectRoomSearchTarget(msg, (roomStore.getState().messages.get(roomJid) ?? [])
    .filter(candidate => candidate.from === msg.from))
}

function isRoomRetracted(msg: RoomMessage, roomJid: string, resident?: RoomMessage): boolean {
  const state = roomStore.getState()
  const current = resident ?? findResidentRoomMessage(msg, roomJid) ?? msg
  if (current.isRetracted) return true
  const pending = state.pendingRetractions.get(roomJid) ?? []
  return applyPendingRetractions(
    [current],
    pending,
    roomRetractionAuthorized,
    true,
  ).applied.length > 0
}

type SearchMessageCandidate =
  | { kind: 'chat'; message: Message }
  | { kind: 'room'; message: RoomMessage; roomJid: string }

async function classifyRetractedCandidates(candidates: SearchMessageCandidate[]): Promise<boolean[]> {
  const verdicts: Array<boolean | undefined> = new Array(candidates.length)
  const nonresident: Array<{ position: number; candidate: SearchMessageCandidate }> = []

  candidates.forEach((candidate, position) => {
    if (candidate.kind === 'room') {
      const resident = findResidentRoomMessage(candidate.message, candidate.roomJid)
      if (resident) verdicts[position] = isRoomRetracted(candidate.message, candidate.roomJid, resident)
      else nonresident.push({ position, candidate })
    } else {
      const resident = findResidentChatMessage(candidate.message)
      if (resident) verdicts[position] = isChatRetracted(candidate.message, resident)
      else nonresident.push({ position, candidate })
    }
  })

  if (nonresident.length > 0) {
    const cached = await areRetractedInCache(nonresident.map(({ candidate }) => candidate.message))
    nonresident.forEach(({ position, candidate }, index) => {
      verdicts[position] = cached[index] || (
        candidate.kind === 'room'
          ? isRoomRetracted(candidate.message, candidate.roomJid)
          : isChatRetracted(candidate.message)
      )
    })
  }

  return verdicts.map(verdict => verdict ?? false)
}

/**
 * Whether a room's ignore list leaves a message visible in search: neither its
 * sender nor the author of the message it quotes is ignored, as search verifies
 * authors. `quoted` is that author when search found the quoted message; without
 * it only a nick the list names matches the address the reply names.
 */
function roomResultVisible(
  roomJid: string,
  message: { from?: string; nick?: string; occupantId?: string; replyTo?: { to?: string } },
  quoted?: QuotedAuthor,
): boolean {
  const users = ignoreStore.getState().getIgnoredForRoom(roomJid)
  if (users.length === 0) return true
  const occupantJids = roomStore.getState().roomRuntime.get(roomJid)?.occupantIdToJidCache
  const nick = message.nick ?? getResource(message.from ?? '') ?? ''
  return !isVerifiedAuthorIgnored(users, { occupantId: message.occupantId, nick }, occupantJids) &&
    !isReplyToIgnoredAuthor(users, message.replyTo, quoted, occupantJids)
}

/**
 * The author of the message a reply quotes, resolved as the quote shown above the
 * reply is: among `rows`, the room's resident messages and the rows the search on
 * screen fetched from its archive, then in its cache. An unreadable cache leaves the
 * messages at hand. A quoted message an earlier search fetched from the room archive
 * is indexed but not cached, so the index is read last; its copies must agree on
 * who sent it.
 *
 * Copies of one message can differ: a cached copy may name only the nick where the
 * archive's copy carries the occupant id, the stronger evidence. A stamped copy at
 * hand replaces a nick-only author only when it holds the reply's reference as a
 * server archive id, and the index's copies only when the nick-only one holds it so
 * too: another message may carry that id as its own client id. The author found is
 * `exact` when its row holds the reference so.
 */
async function findQuotedAuthor(roomJid: string, replyTo: { id: string; to?: string }, rows: readonly RoomMessage[] = []): Promise<QuotedAuthor | undefined> {
  const local = [...rows, ...(roomStore.getState().messages.get(roomJid) ?? []), ...fetchedArchiveRows(roomJid)]
  const inRoom = local.filter(message => message.roomJid === roomJid)
  const quoted = await getMessageByReference('room', roomJid, replyTo.id, replyTo.to, local).catch(() =>
    selectRoomReference(resolveMessageReference(inRoom, replyTo.id, 'archive-first'), replyTo.to, true))
  const author = quoted && !quoted.occupantId ? archiveCopy(inRoom.filter(message => message.occupantId), replyTo.id, replyTo.to) ?? quoted : quoted
  const exact = !!author && isArchiveTier(resolveMessageReference([author], replyTo.id, 'archive-first')?.tier)
  if (author?.occupantId) return authorOf(author, exact)
  const indexed = await searchIndex.getRoomSendersByStanzaId(roomJid, replyTo.id).catch(() => [])
  const [first] = indexed
  const agreed = first && indexed.every(sender => sender.occupantId === first.occupantId && sender.nick === first.nick) ? first : undefined
  if (!author) return agreed && { ...agreed, exact: true }
  return agreed?.occupantId && exact ? { ...agreed, exact } : authorOf(author, exact)
}

/** The tiers at which a reference is a server archive id: a message's own, or an edit's. */
function isArchiveTier(tier: string | undefined): boolean {
  return tier === 'stanzaId' || tier === 'correctionStanzaId'
}

function authorOf(message: RoomMessage, exact: boolean): QuotedAuthor {
  return { occupantId: message.occupantId, nick: message.nick, ...(exact ? { exact } : {}) }
}

/**
 * The copy among `rows` holding `id` as a server archive id, its own or an edit's,
 * for a reply naming `id` and the address `to`: the message the quote above the
 * reply shows, whatever else the room or its cache holds.
 */
function archiveCopy(rows: readonly RoomMessage[], id: string, to?: string): RoomMessage | undefined {
  const resolution = resolveMessageReference(rows, id, 'archive-first')
  return resolution && isArchiveTier(resolution.tier) ? selectRoomReference(resolution, to, true) : undefined
}

/**
 * The authors of the messages that replies among a room's `rows` quote, by
 * `quotedMessageKey`, for `hideIgnoredRoomMessages`. A reply that names no known
 * message is left out, so it is judged by the address it names.
 */
export async function findQuotedAuthors(roomJid: string, rows: readonly RoomMessage[]): Promise<Map<string, QuotedAuthor>> {
  const replies = new Map<string, { id: string; to?: string }>()
  for (const row of rows) if (row.replyTo?.id) replies.set(quotedMessageKey(row.replyTo), row.replyTo)
  const authors = new Map<string, QuotedAuthor>()
  await Promise.all([...replies].map(async ([key, replyTo]) => {
    const author = await findQuotedAuthor(roomJid, replyTo, rows)
    if (author) authors.set(key, author)
  }))
  return authors
}

/** Which of a room's rows its ignore list leaves visible in search. */
async function visibleRoomRows(roomJid: string, rows: RoomMessage[]): Promise<boolean[]> {
  if (ignoreStore.getState().getIgnoredForRoom(roomJid).length === 0) return rows.map(() => true)
  const quoted = await findQuotedAuthors(roomJid, rows)
  return rows.map(row => roomResultVisible(roomJid, row, row.replyTo?.id ? quoted.get(quotedMessageKey(row.replyTo)) : undefined))
}

/**
 * Which index matches the ignore lists hide, recording in `quoted` the author of
 * each quoted message found. An entry records the reply it quotes; one indexed
 * before that is checked against its full row, resident or cached, and the reply
 * target read there is recorded in `replies`, so an archive page that later brings
 * the quoted message can judge the result. Rooms without an ignore list read nothing.
 */
async function hideIgnoredMatches(
  results: searchIndex.SearchIndexResult[],
  quoted: Map<string, QuotedAuthor>,
  replies: Map<string, { id: string; to?: string }>,
): Promise<boolean[]> {
  return Promise.all(results.map(async (result) => {
    const candidate = indexResultToCandidate(result)
    if (candidate.kind !== 'room') return false
    const { message, roomJid } = candidate
    if (ignoreStore.getState().getIgnoredForRoom(roomJid).length === 0) return false
    if (!roomResultVisible(roomJid, message)) return true
    const replyTo = result.replyTo !== undefined ? result.replyTo ?? undefined
      : (findResidentRoomMessage(message, roomJid) ??
        selectRoomSearchTarget(message, await getRoomMessageCandidates(roomJid, message.id) ?? []))?.replyTo
    if (!replyTo) return false
    if (result.replyTo === undefined) replies.set(result.indexId, { id: replyTo.id, ...(replyTo.to ? { to: replyTo.to } : {}) })
    const author = await findQuotedAuthor(roomJid, replyTo)
    if (author) quoted.set(result.indexId, author)
    return !roomResultVisible(roomJid, { ...message, replyTo }, author)
  }))
}

/**
 * Whether a result's room ignore list leaves it visible. A local result whose index
 * entry predates reply targets is checked for its reply when the search runs.
 */
function searchResultVisible(result: SearchResult): boolean {
  return !result.isRoom || roomResultVisible(result.conversationId, result, result.quotedAuthor)
}

/**
 * The archive hits to show from `candidates`, a part of `all` (all of it by default):
 * those local results do not already list, without the ones the ignore lists hide.
 * Keeps the shown list when it would not change.
 */
function showArchiveHits(all: SearchResult[], candidates = all): SearchResult[] {
  const state = searchStore.getState()
  archiveHits = { owner: searchOwner(), all }
  const next = deduplicateMAMResults(state.results, candidates).filter(searchResultVisible)
  const current = state.mamResults
  return next.length === current.length && next.every((hit, index) => hit === current[index]) ? current : next
}

/**
 * Local room results that an archive copy the ignore lists hide shows to be the
 * same message: the server's copy can carry what the index lacked, such as the
 * message a reply quotes.
 */
function provedHidden(localResults: SearchResult[], hits: SearchResult[]): Set<SearchResult> {
  const hidden = hits.filter(hit => !searchResultVisible(hit))
  if (hidden.length === 0) return new Set()
  return new Set(localResults.filter(local => local.isRoom && deduplicateMAMResults([local], hidden).length < hidden.length))
}

function searchOwner(): ArchiveOwner {
  const state = searchStore.getState()
  return { query: state.query, searchScope: state.searchScope, searchFilter: state.searchFilter, pickedFilters: state.pickedFilters }
}

/** Whether what an archive search fetched for `owner` belongs to the search on screen. */
function ownedBySearch(owner: ArchiveOwner | undefined): boolean {
  const state = searchStore.getState()
  // A new search clears `mamSearched` until its own archive fetch starts.
  return !!owner && state.mamSearched && state.query === owner.query && state.searchScope === owner.searchScope &&
    state.searchFilter === owner.searchFilter && state.pickedFilters === owner.pickedFilters
}

/** The archive hits the search on screen fetched, hidden ones included. */
function fetchedArchiveHits(): SearchResult[] {
  return archiveHits && ownedBySearch(archiveHits.owner) ? archiveHits.all : searchStore.getState().mamResults
}

/** The rows of `roomJid` the archive pages of the search on screen fetched. */
function fetchedArchiveRows(roomJid: string): RoomMessage[] {
  return archiveRows && ownedBySearch(archiveRows.owner) ? archiveRows.rows.filter(row => row.roomJid === roomJid) : []
}

/**
 * The fetched messages of `hits` a retraction since their fetch has removed. Keyed by
 * message: a later archive page can replace a hit with a copy naming who it quotes,
 * and that copy keeps the message.
 */
async function retractedArchiveMessages(hits: SearchResult[]): Promise<Set<Message | RoomMessage>> {
  const checked = hits.flatMap(hit => {
    const message = hit.canonicalMessage
    if (!message) return []
    const candidate: SearchMessageCandidate = message.type === 'groupchat'
      ? { kind: 'room', message, roomJid: hit.conversationId }
      : { kind: 'chat', message }
    return [candidate]
  })
  if (checked.length === 0) return new Set()
  const retracted = await classifyRetractedCandidates(checked)
  return new Set(checked.filter((_, index) => retracted[index]).map(({ message }) => message))
}

/**
 * The context lines the room ignore lists still leave visible, or `context` itself
 * when they hide none.
 */
function visibleContext(context: Map<string, SearchResultContext>, results: SearchResult[]): Map<string, SearchResultContext> {
  const rooms = new Map(results.flatMap(result => result.isRoom ? [[result.indexId, result.conversationId] as const] : []))
  let next: Map<string, SearchResultContext> | null = null
  for (const [indexId, entry] of context) {
    const roomJid = rooms.get(indexId)
    if (!roomJid) continue
    const shown = (line: ContextMessage) => !line.roomMessage || roomResultVisible(roomJid, line.roomMessage)
    if (entry.before.every(shown) && entry.after.every(shown)) continue
    next ??= new Map(context)
    const before = entry.before.filter(shown)
    const after = entry.after.filter(shown)
    if (before.length || after.length) next.set(indexId, { before, after })
    else next.delete(indexId)
  }
  return next ?? context
}

function indexResultToCandidate(result: searchIndex.SearchIndexResult): SearchMessageCandidate {
  if (result.isRoom) {
    return {
      kind: 'room',
      roomJid: result.conversationId,
      message: {
        id: result.messageId,
        roomJid: result.conversationId,
        from: result.from,
        nick: result.nick ?? '',
        body: result.body,
        timestamp: new Date(result.timestamp),
        isOutgoing: result.isOutgoing === true,
        ...(result.isDelayed ? { isDelayed: true } : {}),
        ...(result.receivedAt !== undefined ? { receivedAt: new Date(result.receivedAt) } : {}),
        type: 'groupchat',
        stanzaId: result.stanzaId,
        originId: result.originId,
        occupantId: result.occupantId,
      },
    }
  }
  return {
    kind: 'chat',
    message: {
      id: result.messageId,
      conversationId: result.conversationId,
      from: result.from,
      body: result.body,
      timestamp: new Date(result.timestamp),
      isOutgoing: result.isOutgoing === true,
      ...(result.isDelayed ? { isDelayed: true } : {}),
      type: 'chat',
      stanzaId: result.stanzaId,
      originId: result.originId,
      ownArchiveId: result.ownArchiveId,
      ownArchiveBy: result.ownArchiveBy,
    },
  }
}

/**
 * Convert a Message to a SearchResult.
 */
function messageToSearchResult(msg: Message, query: string, phrases?: string[]): SearchResult | null {
  if (isChatRetracted(msg)) return null
  const archive = chatArchivePair(msg)
  return {
    indexId: `mam:chat:${JSON.stringify(archive
      ? [msg.conversationId, 'account-archive', archive.by, archive.id]
      : [msg.conversationId, canonicalKey(CHAT_SCOPE, msg)])}`,
    messageId: msg.id,
    stanzaId: msg.stanzaId,
    originId: msg.originId,
    ownArchiveId: msg.ownArchiveId,
    ownArchiveBy: msg.ownArchiveBy,
    conversationId: msg.conversationId,
    conversationName: getConversationName(msg.conversationId, false),
    isRoom: false,
    from: msg.from,
    timestamp: msg.timestamp.getTime(),
    body: msg.body || '',
    matchSnippet: query ? generateMatchSnippet(msg.body || '', query, 60, phrases) : leadSnippet(msg.body || ''),
    source: 'mam',
    canonicalMessage: msg,
    ...(msg.isDelayed ? { isDelayed: true } : {}),
    ...(msg.isOutgoing ? { isOutgoing: true } : {}),
  }
}

/**
 * Convert a RoomMessage to a SearchResult.
 */
function roomMessageToSearchResult(msg: RoomMessage, roomJid: string, query: string, phrases?: string[]): SearchResult | null {
  if (isRoomRetracted(msg, roomJid)) return null
  return {
    indexId: `mam:room:${JSON.stringify([roomJid, msg.id, msg.occupantId ?? msg.from, msg.stanzaId ?? null])}`,
    messageId: msg.id,
    stanzaId: msg.stanzaId,
    originId: msg.originId,
    occupantId: msg.occupantId,
    conversationId: roomJid,
    conversationName: getConversationName(roomJid, true),
    isRoom: true,
    from: msg.from,
    nick: msg.nick,
    timestamp: msg.timestamp.getTime(),
    body: msg.body || '',
    matchSnippet: query ? generateMatchSnippet(msg.body || '', query, 60, phrases) : leadSnippet(msg.body || ''),
    source: 'mam',
    canonicalMessage: msg,
    ...(msg.isDelayed ? { isDelayed: true } : {}),
    ...(msg.isOutgoing ? { isOutgoing: true } : {}),
    ...(msg.receivedAt ? { receivedAt: msg.receivedAt.getTime() } : {}),
    ...(msg.replyTo ? { replyTo: { id: msg.replyTo.id, ...(msg.replyTo.to ? { to: msg.replyTo.to } : {}) } } : {}),
  }
}

async function messagesToSearchResults(
  messages: Message[],
  query: string,
  phrases?: string[]
): Promise<SearchResult[]> {
  const retracted = await classifyRetractedCandidates(messages.map(message => ({ kind: 'chat' as const, message })))
  return messages.flatMap((message, index) => {
    if (retracted[index]) return []
    const result = messageToSearchResult(message, query, phrases)
    return result ? [result] : []
  })
}

/**
 * Archive hits from a fetched room `page`: the rows `keep` accepts, each with the
 * author of the message it quotes. Quotes are looked up in the whole page, since a
 * filter such as from: can leave the quoted row out. Retractions are checked after
 * those reads, so one arriving meanwhile still removes a hit; `unretracted` is the
 * page without the rows they removed.
 */
async function roomPageToSearchResults(
  page: RoomMessage[],
  roomJid: string,
  query: string,
  phrases?: string[],
  keep: (message: RoomMessage) => boolean = () => true,
): Promise<{ results: SearchResult[]; unretracted: RoomMessage[] }> {
  const kept = page.filter(keep)
  const authors = await Promise.all(kept.map(message => message.replyTo ? findQuotedAuthor(roomJid, message.replyTo, page) : undefined))
  const retracted = await classifyRetractedCandidates(page.map(message => ({ kind: 'room' as const, message, roomJid })))
  const unretracted = page.filter((_, index) => !retracted[index])
  const results = kept.flatMap((message, index) => {
    const result = unretracted.includes(message) ? roomMessageToSearchResult(message, roomJid, query, phrases) : null
    if (!result) return []
    const quotedAuthor = authors[index]
    return [quotedAuthor ? { ...result, quotedAuthor } : result]
  })
  return { results, unretracted }
}

/**
 * Deduplicate MAM results against local results.
 */
export function deduplicateMAMResults(
  localResults: SearchResult[],
  mamResults: SearchResult[]
): SearchResult[] {
  if (localResults.length === 0) return mamResults
  // Pre-index the local results by conversation. Comparing every MAM result
  // against every local one is quadratic, and each comparison allocates the
  // identity keys it compares; results within one conversation are the only
  // candidates for a match, so this keeps the common case near-linear.
  const localByConversation = new Map<string, SearchResult[]>()
  for (const local of localResults) {
    const bucket = localByConversation.get(local.conversationId)
    if (bucket) bucket.push(local)
    else localByConversation.set(local.conversationId, [local])
  }
  return mamResults.filter(mam => {
    const candidates = localByConversation.get(mam.conversationId)
    if (mam.isRoom) {
      return !selectRoomSearchTarget({ ...searchResultIdentity(mam), roomJid: mam.conversationId },
        (candidates ?? []).filter(local => local.isRoom).map(local => ({
          ...searchResultIdentity(local), roomJid: local.conversationId,
        })))
    }
    return !candidates?.some(local => !local.isRoom &&
      sameChatMessage(searchResultIdentity(local), searchResultIdentity(mam)))
  })
}

function searchResultIdentity(result: SearchResult) {
  return {
    timestamp: result.timestamp,
    body: result.body,
    id: result.messageId,
    from: result.from,
    stanzaId: result.stanzaId,
    originId: result.originId,
    ownArchiveId: result.ownArchiveId,
    ownArchiveBy: result.ownArchiveBy,
    occupantId: result.occupantId,
    isDelayed: result.isDelayed,
    isOutgoing: result.isOutgoing,
    receivedAt: result.receivedAt,
    ...(result.isRoom ? { roomJid: result.conversationId } : {}),
  }
}

function sameChatSearchResultMessage(result: SearchResult, message: Message): boolean {
  return message.conversationId === result.conversationId &&
    sameChatMessage(searchResultIdentity(result), message)
}

function roomContextMessage(message: RoomMessage, roomJid: string): ContextMessage {
  const state = roomStore.getState()
  const [resolved] = reconcileRoomMessageSnapshots([message], state.messages.get(roomJid), state.pendingRetractions.get(roomJid))
  return {
    roomMessage: resolved,
    body: resolved.body || '', nick: resolved.nick, from: resolved.from,
    timestamp: resolved.timestamp.getTime(), isRetracted: resolved.isRetracted,
    ...moderationMetadata(resolved),
  }
}

/**
 * Fetch context messages (1 before, 1 after) for local search results.
 * Called after results are set — updates resultContext asynchronously.
 */
async function fetchResultContexts(results: SearchResult[], query: string): Promise<void> {
  const isCurrent = searchSnapshot()
  const generation = localSearchGeneration
  const localResults = results.filter(r => r.source === 'local')
  if (localResults.length === 0) return

  const contextMap = new Map<string, SearchResultContext>()

  await Promise.all(
    localResults.map(async (result) => {
      try {
        const ts = new Date(result.timestamp)

        let before: ContextMessage[] = []
        let after: ContextMessage[] = []

        if (result.isRoom) {
          // Context lines skip ignored rows, so a room with an ignore list reads further for a visible neighbor.
          const reach = ignoreStore.getState().getIgnoredForRoom(result.conversationId).length > 0 ? IGNORED_CONTEXT_REACH : 1
          const [beforeMsgs, afterMsgs] = await Promise.all([
            getMessages('room', result.conversationId, { before: ts, limit: reach }),
            getMessages('room', result.conversationId, { after: ts, limit: reach + 1 }),
          ])
          const selected = selectRoomSearchTarget(
            { ...searchResultIdentity(result), roomJid: result.conversationId }, [...beforeMsgs, ...afterMsgs])
          const visible = await visibleRoomRows(result.conversationId, [...beforeMsgs, ...afterMsgs])
          before = beforeMsgs
            .filter((m, index) => m !== selected && visible[index])
            .slice(-1)
            .map(m => roomContextMessage(m, result.conversationId))
          after = afterMsgs
            .filter((m, index) => m !== selected && visible[beforeMsgs.length + index])
            .slice(0, 1)
            .map(m => roomContextMessage(m, result.conversationId))
        } else {
          const [beforeMsgs, afterMsgs] = await Promise.all([
            getMessages('chat', result.conversationId, { before: ts, limit: 1 }),
            getMessages('chat', result.conversationId, { after: ts, limit: 2 }),
          ])
          before = beforeMsgs
            .filter(m => !sameChatSearchResultMessage(result, m))
            .map(m => ({ body: m.body || '', from: m.from, timestamp: m.timestamp.getTime(), isRetracted: isChatRetracted(m) }))
          after = afterMsgs
            .filter(m => !sameChatSearchResultMessage(result, m))
            .slice(0, 1)
            .map(m => ({ body: m.body || '', from: m.from, timestamp: m.timestamp.getTime(), isRetracted: isChatRetracted(m) }))
        }

        if (before.length > 0 || after.length > 0) {
          contextMap.set(result.indexId, { before, after })
        }
      } catch {
        // Skip context for this result on error
      }
    })
  )

  // Guard against stale query. An empty map still replaces context lines an ignore edit left without a visible neighbor.
  const state = searchStore.getState()
  if (isCurrent() && generation === localSearchGeneration && state.query.trim() === query &&
    (contextMap.size > 0 || state.resultContext.size > 0)) {
    searchStore.setState({ resultContext: contextMap })
  }
}

/**
 * Parse a query for an `in:` prefix used to scope search to a conversation.
 *
 * @example
 * parseInPrefix('in:alice')       // { inTerm: 'alice', rest: '' }
 * parseInPrefix('in:Alice hello') // { inTerm: 'Alice', rest: 'hello' }
 * parseInPrefix('hello')          // null
 */
export function parseInPrefix(query: string): { inTerm: string; rest: string } | null {
  const match = query.match(/^in:(\S*)(?:\s(.*))?$/)
  if (!match) return null
  return {
    inTerm: match[1] || '',
    rest: (match[2] || '').trim(),
  }
}

/**
 * Generate autocomplete suggestions for the `in:` prefix by searching
 * conversation entities and rooms by name or JID.
 */
export function getInPrefixSuggestions(term: string): InPrefixSuggestion[] {
  if (!term) return []
  const lowerTerm = term.toLowerCase()
  const results: InPrefixSuggestion[] = []

  // Search 1:1 conversations
  for (const [jid, entity] of chatStore.getState().conversationEntities) {
    if (entity.name.toLowerCase().includes(lowerTerm) || jid.toLowerCase().includes(lowerTerm)) {
      results.push({ id: jid, name: entity.name, isRoom: false })
    }
  }

  // Search rooms
  for (const [jid, room] of roomStore.getState().rooms) {
    const roomName = room.name || jid
    if (roomName.toLowerCase().includes(lowerTerm) || jid.toLowerCase().includes(lowerTerm)) {
      results.push({ id: jid, name: roomName, isRoom: true })
    }
  }

  return results.slice(0, 10)
}

/**
 * Perform the actual local search and update the store. Resolves whether it
 * published its results.
 */
async function executeSearch(rawQuery: string): Promise<boolean> {
  // The field may end with a space (a completed suggestion adds one); the store keeps it as typed
  const query = rawQuery.trim()
  const state = searchStore.getState()
  const snapshot = searchSnapshot()
  const generation = localSearchGeneration
  const isCurrent = () => snapshot() && generation === localSearchGeneration
  const scope = state.searchScope
  const filter = state.searchFilter
  const input = parseSearchInput(query, state.pickedFilters)
  const text = input.text
  const parsed = parseSearchQuery(text)
  const phrases = parsed.phrases.length > 0 ? parsed.phrases : undefined
  const filterGroups = filterGroupsFor(input, scope)
  if (invalidInput(input)) {
    searchStore.setState({ results: [], isSearching: false, error: 'Invalid search filters', filtersBuilding: false, filtersIncomplete: false, filtersUnavailable: null })
    return false
  }
  try {
    const readiness = filterGroups.length ? await searchIndex.getFilterIndexState() : undefined
    if (!isCurrent()) return false
    searchStore.setState({ filtersIncomplete: input.has.length > 0 && readiness?.status === 'incomplete',
      filtersUnavailable: readiness?.status === 'unavailable' ? readiness.reason ?? 'Search filter index unavailable' : null })
    if (readiness?.status === 'preparing' || readiness?.status === 'unavailable') {
      if (isCurrent() && searchStore.getState().query.trim() === query) {
        searchStore.setState({ results: [], isSearching: false, error: null, filtersBuilding: readiness?.status === 'preparing' })
      }
      return false
    }
    const ignores = ignoreStore.getState()
    const filtersMutedRooms = filter !== 'conversations' && (scope
      ? ignores.getIgnoredForRoom(scope).length > 0
      : Object.values(ignores.ignoredUsers).some(users => users.length > 0))
    if (filtersMutedRooms) {
      try {
        await searchIndex.migrateRoomSearchReferences()
      } catch (error) {
        const name = error instanceof DOMException || error instanceof Error ? error.name : 'UnknownError'
        if (name === 'AbortError') throw error
        if (isCurrent()) console.warn('[searchStore] Could not backfill room search references:', name)
      }
      if (!isCurrent()) return false
    }
    const quoted = new Map<string, QuotedAuthor>()
    const replies = new Map<string, { id: string; to?: string }>()
    const indexResults = await searchIndex.search(text, {
      ...(filterGroups.length > 0 ? { filterGroups } : {}),
      limit: 50,
      ...(scope ? { conversationId: scope } : {}),
      ...(filter === 'conversations' ? { isRoom: false } : {}),
      ...(filter === 'rooms' ? { isRoom: true } : {}),
      ...(input.after !== undefined ? { after: input.after } : {}),
      ...(input.before !== undefined ? { before: input.before } : {}),
      ...(filtersMutedRooms ? { hide: (matches: searchIndex.SearchIndexResult[]) => hideIgnoredMatches(matches, quoted, replies) } : {}),
    })

    const retracted = await classifyRetractedCandidates(indexResults.map(indexResultToCandidate))
    const projected = indexResults.map((r, index): SearchResult | null => {
      if (retracted[index]) return null
      return {
        indexId: r.indexId,
        messageId: r.messageId,
        conversationId: r.conversationId,
        conversationName: getConversationName(r.conversationId, r.isRoom),
        isRoom: r.isRoom,
        from: r.from,
        nick: r.nick,
        timestamp: r.timestamp,
        body: r.body,
        ...(r.stanzaId ? { stanzaId: r.stanzaId } : {}),
        ...(r.originId ? { originId: r.originId } : {}),
        ...(r.ownArchiveId && r.ownArchiveBy ? { ownArchiveId: r.ownArchiveId, ownArchiveBy: r.ownArchiveBy } : {}),
        ...(r.occupantId ? { occupantId: r.occupantId } : {}),
        ...(r.isDelayed ? { isDelayed: true } : {}),
        ...(r.isOutgoing ? { isOutgoing: true } : {}),
        ...(r.receivedAt !== undefined ? { receivedAt: r.receivedAt } : {}),
        ...(r.isRoom && (r.replyTo || replies.has(r.indexId)) ? { replyTo: r.replyTo ?? replies.get(r.indexId) } : {}),
        ...(quoted.has(r.indexId) ? { quotedAuthor: quoted.get(r.indexId) } : {}),
        matchSnippet: text ? generateMatchSnippet(r.body, text, 60, phrases) : leadSnippet(r.body),
        source: 'local' as const,
      }
    })
    const results = projected.filter((result): result is SearchResult => result !== null)

    // Only update if the query hasn't changed while we were searching
    const current = searchStore.getState()
    if (isCurrent() && current.query.trim() === query) {
      // A no-match query maps to a fresh empty array; keeping the previous (also
      // empty) one avoids invalidating useSearch for a result set that did not change.
      const nextResults = results.length === 0 && current.results.length === 0 ? current.results : results
      searchStore.setState({ results: nextResults, isSearching: false, error: null, filtersBuilding: false })
      // Fire-and-forget: load context messages for results
      void fetchResultContexts(results, query)
      return true
    }
    return false
  } catch (err) {
    if (isCurrent() && searchStore.getState().query.trim() === query) {
      searchStore.setState({
        isSearching: false,
        error: err instanceof Error ? err.message : 'Search failed',
      })
    }
    return false
  }
}

/**
 * Execute MAM search based on current state.
 */
async function executeMAMSearch(append: boolean): Promise<void> {
  const state = searchStore.getState()
  const query = state.query
  if ((!query && !state.pickedFilters.length) || !clientRef) return

  const generation = supersedeArchiveSearch(append)
  const isCurrent = searchSnapshot()
  const scope = state.searchScope
  const supportsFulltext = connectionStore.getState().mamFulltextSearch
  const input = parseSearchInput(query, state.pickedFilters)
  if (invalidInput(input)) {
    searchStore.setState({ isSearchingMAM: false, mamError: 'Invalid search filters', hasMoreMAMResults: false })
    return
  }
  const span = archiveSpan(input)
  const text = input.text
  const parsed = parseSearchQuery(text)
  const phrases = parsed.phrases.length > 0 ? parsed.phrases : undefined
  // The archive filters by text and date; from:, is: and has: are checked here on each page
  const filterGroups = filterGroupsFor(input, scope)
  const kept = <T extends Message | RoomMessage>(messages: T[]) =>
    filterGroups.length ? messages.filter((message) => matchesFilterTokens(message, filterGroups)) : messages
  const scopeIsRoom = !!scope && roomStore.getState().rooms.has(scope)
  // Without words only the client-side paging of a one-to-one chat can look for filters alone
  if (!text && (filterGroups.length === 0 || !scope || scopeIsRoom)) {
    searchStore.setState({ isSearchingMAM: false, mamError: 'The server archive needs words to search' })
    return
  }

  searchStore.setState({
    isSearchingMAM: true,
    mamSearched: true,
    mamError: null,
    ...(append ? {} : { mamResults: [] }),
  })

  const previousCursor = append ? mamRsmCursor : undefined
  try {
    let newResults: SearchResult[] = []
    let fetchedRoomPage: { rows: RoomMessage[]; unretracted: RoomMessage[] } | undefined
    let hasMore = false
    let nextCursor: string | undefined

    if (scope) {
      // Conversation-scoped search
      const isRoom = scopeIsRoom

      if (supportsFulltext && text) {
        // Server fulltext search scoped to conversation
        if (isRoom) {
          const result = await clientRef.messages.searchRoomMessages({
            query: text,
            roomJid: scope,
            ...span,
            max: 20,
            before: append ? mamRsmCursor : undefined,
          })
          const fetched = await roomPageToSearchResults(result.messages, scope, text, phrases,
            filterGroups.length ? message => matchesFilterTokens(message, filterGroups) : undefined)
          newResults = fetched.results
          fetchedRoomPage = { rows: result.messages, unretracted: fetched.unretracted }
          hasMore = !result.complete
          nextCursor = result.page.first
        } else {
          const result = await clientRef.messages.searchMessages({
            query: text,
            with: scope,
            ...span,
            max: 20,
            before: append ? mamRsmCursor : undefined,
          })
          newResults = await messagesToSearchResults(kept(result.messages), text, phrases)
          hasMore = !result.complete
          nextCursor = result.page.first
        }
      } else if (!isRoom) {
        // Paging search (1:1 conversations only, no fulltext required)
        const controller = new AbortController()
        pagingAbortController = controller
        const result = await clientRef.messages.searchConversationHistory(
          {
            query: text, with: scope, ...span, before: previousCursor, maxPages: 20, maxResults: 100,
            ...(filterGroups.length ? { filter: (message: Message) => matchesFilterTokens(message, filterGroups) } : {}),
          },
          controller.signal
        )
        if (pagingAbortController === controller) pagingAbortController = null
        newResults = await messagesToSearchResults(result.messages, text, phrases)
        hasMore = !result.complete
        nextCursor = result.page.first
      } else {
        // Room paging search not supported — too complex without fulltext
        searchStore.setState({
          isSearchingMAM: false,
          mamError: 'Server does not support archive search for rooms',
        })
        return
      }
    } else {
      // Global search — requires fulltext support
      if (!supportsFulltext) {
        searchStore.setState({
          isSearchingMAM: false,
          mamError: 'Server does not support archive search. Try searching within a conversation.',
        })
        return
      }

      const result = await clientRef.messages.searchMessages({
        query: text,
        ...span,
        max: 20,
        before: append ? mamRsmCursor : undefined,
      })
      newResults = await messagesToSearchResults(kept(result.messages), text, phrases)
      hasMore = !result.complete
      nextCursor = result.page.first
    }

    // Check generation — discard if query changed
    if (generation !== mamSearchGeneration || !isCurrent()) return

    mamRsmCursor = nextCursor
    if (fetchedRoomPage) {
      archiveRows = { owner: searchOwner(), rows: [...(append && archiveRows && ownedBySearch(archiveRows.owner) ? archiveRows.rows : []), ...fetchedRoomPage.rows] }
    }

    // Deduplicate against local results
    const attribute = scope && fetchedRoomPage ? quoteAuthorsFromPage(scope, fetchedRoomPage.rows) : (hit: SearchResult) => hit
    const shownLocal = searchStore.getState().results
    const localResults = withArchiveReplyTargets(shownLocal, newResults).map(attribute)
    const existingHits = append ? fetchedArchiveHits().map(attribute) : []
    let deduplicated = deduplicateMAMResults([...localResults, ...existingHits], newResults)

    // Apply type filter to MAM results
    const currentFilter = searchStore.getState().searchFilter
    if (currentFilter === 'conversations') {
      deduplicated = deduplicated.filter(r => !r.isRoom)
    } else if (currentFilter === 'rooms') {
      deduplicated = deduplicated.filter(r => r.isRoom)
    }

    // Index every fetched message, ignored senders and rows a filter left out included, as live messages are:
    // later searches read from them who a reply quotes.
    void indexMAMResults(newResults, fetchedRoomPage?.unretracted)

    const proved = provedHidden(localResults, newResults)
    const keptLocal = localResults.filter((result, index) => !proved.has(result) && (result === shownLocal[index] || searchResultVisible(result)))
    const { previewResult } = searchStore.getState()
    const previewGone = !!previewResult && (
      (previewResult.source === 'local' && shownLocal.some(result => result.indexId === previewResult.indexId) &&
        !keptLocal.some(result => result.indexId === previewResult.indexId)) ||
      (attribute(previewResult) !== previewResult && !searchResultVisible(attribute(previewResult))))
    searchStore.setState({
      isSearchingMAM: false,
      ...(keptLocal.length !== shownLocal.length || keptLocal.some((result, index) => result !== shownLocal[index]) ? { results: keptLocal } : {}),
      ...(previewGone ? { previewResult: null } : {}),
      // Hidden hits a mute left out come back only through refreshIgnoredResults, which rechecks retractions.
      mamResults: showArchiveHits([...existingHits, ...deduplicated], [...(append ? searchStore.getState().mamResults.map(attribute) : []), ...deduplicated]),
      hasMoreMAMResults: hasMore && !!mamRsmCursor && mamRsmCursor !== previousCursor,
      mamError: null,
    })
    // The page can hold the message a reply among the context lines quotes.
    if (fetchedRoomPage && scope && keptLocal.length && ignoreStore.getState().getIgnoredForRoom(scope).length) {
      void fetchResultContexts(keptLocal, searchStore.getState().query.trim())
    }
  } catch (err) {
    if (generation !== mamSearchGeneration || !isCurrent()) return
    searchStore.setState({
      isSearchingMAM: false,
      mamError: err instanceof Error ? err.message : 'Server search failed',
    })
  }
}

/**
 * Local room results given the reply target an archive copy of the same message
 * names, when their index entry predates reply targets: the copy is then dropped as
 * a duplicate, and a later page can only judge the reply by what it quotes through
 * the result that stays.
 */
function withArchiveReplyTargets(localResults: SearchResult[], hits: SearchResult[]): SearchResult[] {
  const replies = hits.filter(hit => hit.isRoom && hit.replyTo?.id)
  if (replies.length === 0) return localResults
  return localResults.map(local => {
    if (!local.isRoom || local.replyTo) return local
    const copy = replies.find(hit => deduplicateMAMResults([local], [hit]).length === 0)
    return copy ? { ...local, replyTo: copy.replyTo, ...(copy.quotedAuthor ? { quotedAuthor: copy.quotedAuthor } : {}) } : local
  })
}

/**
 * Gives replies in `roomJid` the author of the quoted message a fetched archive
 * `page` holds under the reply's reference as a server archive id: a reply shown
 * before an older page brought the message it quotes is then judged by that message.
 * A page row matching only a weaker id may be another message than the one the
 * cache holds under that archive id. The page's author replaces an earlier one only
 * on better evidence (`improvesQuotedAuthor`), such as one found through a weaker id
 * or known only by nick. Each hit maps to one object across the lists it sits in,
 * and a hit the page changes nothing for stays the same object.
 */
function quoteAuthorsFromPage(roomJid: string, page: RoomMessage[]): (hit: SearchResult) => SearchResult {
  const mapped = new Map<SearchResult, SearchResult>()
  return hit => {
    const replyTo = hit.replyTo
    if (!hit.isRoom || hit.conversationId !== roomJid || !replyTo?.id) return hit
    let next = mapped.get(hit)
    if (!next) {
      const quoted = archiveCopy(page, replyTo.id, replyTo.to)
      const author = quoted && authorOf(quoted, true)
      next = author && improvesQuotedAuthor(hit.quotedAuthor, author) ? { ...hit, quotedAuthor: author } : hit
      mapped.set(hit, next)
    }
    return next
  }
}

/**
 * Index MAM search results into the local search index for future queries.
 */
async function indexMAMResults(results: SearchResult[], roomRows?: RoomMessage[]): Promise<void> {
  const account = captureStorageScope()
  try {
    const messages = results.flatMap(result => result.canonicalMessage ? [result.canonicalMessage] : [])
    const chatMessages = messages.filter((message): message is Message => message.type === 'chat')
    const roomMessages = roomRows ?? messages.filter((message): message is RoomMessage => message.type === 'groupchat')

    // Index using the same search index used for local messages.
    if (chatMessages.length > 0) {
      account.assertCurrent()
      await searchIndex.indexMessages(chatMessages, {}, account.jid)
    }
    if (roomMessages.length > 0) {
      account.assertCurrent()
      await searchIndex.indexMessages(roomMessages, {}, account.jid)
    }
  } catch {
    // Silently ignore indexing errors — non-critical
  }
}

export const searchStore = createStore<SearchState>((set, get) => ({
  query: '',
  pickedFilters: [],
  filtersIncomplete: false,
  filtersUnavailable: null,
  setPickedFilters: (pickedFilters) => {
    set({ pickedFilters })
    get().search(get().query)
  },
  retryFilters: () => { void searchIndex.migrateSearchFilters() },
  isSearching: false,
  results: [],
  error: null,
  previewResult: null,
  isSearchingMAM: false,
  mamSearched: false,
  mamResults: [],
  hasMoreMAMResults: false,
  mamError: null,
  resultContext: new Map(),
  searchScope: null,
  searchFilter: 'all',
  inPrefixSuggestions: [],
  isInPrefixActive: false,
  filtersBuilding: false,

  search: (query: string) => {
    supersedeArchiveSearch()
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }

    const trimmed = query.trim()
    if (!trimmed && !get().pickedFilters.length) {
      set({ filtersIncomplete: false, filtersUnavailable: null, query: '', mamSearched: false, isSearchingMAM: false, isSearching: false, results: [], error: null, mamResults: [], mamError: null, hasMoreMAMResults: false, searchFilter: 'all', inPrefixSuggestions: [], isInPrefixActive: false, filtersBuilding: false })
      return
    }

    // Check for in: prefix
    const inParsed = parseInPrefix(trimmed)
    if (inParsed && !inParsed.rest) {
      // User is still typing the in: scope — show suggestions, don't search
      const suggestions = getInPrefixSuggestions(inParsed.inTerm)
      mamRsmCursor = undefined
      set({
        query,
        mamSearched: false,
        isSearchingMAM: false,
        mamResults: [],
        hasMoreMAMResults: false,
        isSearching: false,
        results: [],
        inPrefixSuggestions: suggestions,
        isInPrefixActive: true,
      })
      return
    }

    // One write per keystroke. Every `set` notifies subscribers and re-renders the
    // search UI, so the in: reset and the query update go out together rather than as
    // two back-to-back writes. The collections here are only ever *cleared*, and
    // re-allocating one that is already empty would change its identity for no change
    // in value — that defeats the useShallow comparison in useSearch and costs a render
    // on every keystroke. Clear only what actually holds something.
    const prev = get()
    const patch: Partial<SearchState> = {
      query,
      mamSearched: false,
      isSearching: true,
      isSearchingMAM: false,
      error: null,
      mamError: null,
      hasMoreMAMResults: false,
    }
    if (prev.isInPrefixActive) patch.isInPrefixActive = false
    if (prev.inPrefixSuggestions.length > 0) patch.inPrefixSuggestions = []
    if (prev.mamResults.length > 0) patch.mamResults = []
    if (prev.resultContext.size > 0) patch.resultContext = new Map()
    set(patch)
    mamRsmCursor = undefined

    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void executeSearch(trimmed)
    }, DEBOUNCE_MS)
  },

  clearSearch: () => {
    supersedeArchiveSearch()
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    mamRsmCursor = undefined
    set({
      query: '',
      pickedFilters: [],
      filtersIncomplete: false,
      filtersUnavailable: null,
      isSearching: false,
      results: [],
      error: null,
      previewResult: null,
      isSearchingMAM: false,
      mamSearched: false,
      mamResults: [],
      hasMoreMAMResults: false,
      mamError: null,
      resultContext: new Map(),
      searchFilter: 'all',
      inPrefixSuggestions: [],
      isInPrefixActive: false,
      filtersBuilding: false,
    })
  },

  setPreviewResult: (result: SearchResult | null) => {
    set({ previewResult: result })
  },

  searchMAM: () => {
    void executeMAMSearch(false)
  },

  loadMoreMAMResults: () => {
    void executeMAMSearch(true)
  },

  setSearchScope: (conversationId: string | null) => {
    supersedeArchiveSearch()
    const state = searchStore.getState()
    set({
      searchScope: conversationId,
      mamSearched: false,
      isSearchingMAM: false,
      results: [],
      mamResults: [],
      mamError: null,
      hasMoreMAMResults: false,
    })
    mamRsmCursor = undefined
    // Re-run local search with new scope if there's an active query
    if (state.query || state.pickedFilters.length) {
      set({ isSearching: true })
      void executeSearch(state.query)
    }
  },

  setSearchFilter: (filter: SearchFilterType) => {
    supersedeArchiveSearch()
    const state = searchStore.getState()
    set({
      searchFilter: filter,
      mamSearched: false,
      isSearchingMAM: false,
      results: [],
      mamResults: [],
      mamError: null,
      hasMoreMAMResults: false,
    })
    mamRsmCursor = undefined
    // Re-run local search with new filter if there's an active query
    if (state.query.trim() || state.pickedFilters.length) {
      set({ isSearching: true })
      void executeSearch(state.query.trim())
    }
  },

  selectInPrefixSuggestion: (suggestion: InPrefixSuggestion) => {
    supersedeArchiveSearch()
    const state = searchStore.getState()
    const inParsed = parseInPrefix(state.query.trim())
    const restQuery = inParsed?.rest || ''

    // Set scope via existing mechanism
    set({
      searchScope: suggestion.id,
      mamSearched: false,
      isSearchingMAM: false,
      query: restQuery,
      inPrefixSuggestions: [],
      isInPrefixActive: false,
      results: [],
      mamResults: [],
      mamError: null,
      hasMoreMAMResults: false,
    })
    mamRsmCursor = undefined

    if (restQuery.trim() || state.pickedFilters.length) {
      set({ isSearching: true })
      void executeSearch(restQuery.trim())
    }
  },
}))

searchIndex.subscribeFilterIndex(() => {
  const state = searchStore.getState()
  if (state.filtersBuilding || state.filtersUnavailable || state.filtersIncomplete) void executeSearch(state.query)
})

/**
 * Brings results kept on screen in line with what the ignore lists now hide.
 * Results, context lines, archive hits and the preview the lists now hide leave at
 * once. Local results are then searched again, which re-reads their replies and
 * context lines; after that, archive hits the lists hid come back once rechecked
 * for a retraction that arrived since.
 */
function refreshIgnoredResults(): void {
  const generation = ++localSearchGeneration
  const search = searchStore.getState()
  const mamResults = showArchiveHits(fetchedArchiveHits(), search.mamResults)
  const visible = search.results.filter(searchResultVisible)
  const results = visible.length === search.results.length ? search.results : visible
  const resultContext = visibleContext(search.resultContext, search.results)
  const previewResult = search.previewResult && !searchResultVisible(search.previewResult) ? null : search.previewResult
  if (mamResults !== search.mamResults || results !== search.results || resultContext !== search.resultContext ||
    previewResult !== search.previewResult) {
    searchStore.setState({ mamResults, results, resultContext, previewResult })
  }
  const rerun = debounceTimer || search.isInPrefixActive || (!search.query.trim() && !search.pickedFilters.length)
    ? Promise.resolve(false) : executeSearch(search.query)
  const listed = previewResult?.source === 'local' && results.some(result => result.indexId === previewResult.indexId)
  void rerun.then(async (published) => {
    if (generation !== localSearchGeneration) return
    const shownNow = searchStore.getState().mamResults
    const retracted = await retractedArchiveMessages(fetchedArchiveHits().filter(hit => !shownNow.includes(hit) && searchResultVisible(hit)))
    if (generation !== localSearchGeneration) return
    const current = searchStore.getState()
    const shown = showArchiveHits(fetchedArchiveHits().filter(hit => !hit.canonicalMessage || !retracted.has(hit.canonicalMessage)))
    // A local preview whose entry predates reply targets leaves the results only here.
    const dropped = published && listed && current.previewResult === previewResult &&
      !current.results.some(result => result.indexId === previewResult.indexId)
    if (shown !== current.mamResults || dropped) {
      searchStore.setState({ mamResults: shown, ...(dropped ? { previewResult: null } : {}) })
    }
  })
}

ignoreStore.subscribe((state, previous) => {
  if (state.ignoredUsers !== previous.ignoredUsers) refreshIgnoredResults()
})

/** Whether any key now or formerly mapping to one of `values` maps differently. */
function mappingMovedFor(values: Set<string>, current?: Map<string, string>, previous?: Map<string, string>): boolean {
  for (const [key, value] of current ?? []) {
    const before = previous?.get(key)
    if (before !== value && (values.has(value) || (before !== undefined && values.has(before)))) return true
  }
  for (const [key, value] of previous ?? []) {
    if (!current?.has(key) && values.has(value)) return true
  }
  return false
}

// Presence that ties an occupant id to a JID an ignore list names, or unties it, changes
// what search shows; anyone else's presence does not.
roomStore.subscribe((state, previous) => {
  if (state.roomRuntime === previous.roomRuntime) return
  for (const [roomJid, runtime] of state.roomRuntime) {
    const before = previous.roomRuntime.get(roomJid)
    if (!before || runtime.occupantIdToJidCache === before.occupantIdToJidCache) continue
    const users = ignoreStore.getState().getIgnoredForRoom(roomJid)
    const names = new Set(users.flatMap(user => user.jid ? [user.identifier, user.jid] : [user.identifier]))
    if (users.length && mappingMovedFor(names, runtime.occupantIdToJidCache, before.occupantIdToJidCache)) {
      refreshIgnoredResults()
      return
    }
  }
})

connectionStore.subscribe((state, previous) => {
  if (state.jid !== previous.jid) {
    searchStore.getState().clearSearch()
    searchStore.getState().setSearchScope(null)
  }
})
