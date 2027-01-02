/**
 * The ONE definition of a message's identity (XEP-0359), for 1:1 chats and MUC
 * rooms alike.
 *
 * One logical message appears as several stanzas — the optimistic local echo, the
 * MUC reflection, the MAM copy, a gateway bridge's rewrite — with no single stable
 * field common to all of them. They are matched through a tiered ladder, most
 * specific first: **stanzaId, then originId, then from+id**. Two copies are
 * candidate matches when they share a tier and no stronger evidence separates
 * them (see {@link sameLogicalMessage}). Room candidates then pass through
 * {@link selectMergeTargets}; pairwise matches do not establish a merge set.
 *
 * Everything that needs message identity comes through here: the resident-window
 * dedup, the durable cache, the search index, the retraction ledger, the MAM
 * modification resolver, and the UI's reference lookups. Nothing re-derives the
 * ladder at a call site — that is the defect class this module exists to close.
 *
 * ## Scope
 *
 * Room keys are room-scoped, chat keys are not. stanzaId and originId are assigned
 * per-archive and repeat across rooms, and the cache's `identityKeys` index spans
 * the whole store, so an unscoped room key would let the finder merge messages
 * from different rooms. A 1:1 message traverses one archive (the account's own)
 * and `from` already pins the lowest tier to a sender, so chat keys are usable
 * across conversations.
 *
 * ## Two resolution policies, one ladder
 *
 * Resolving a bare `<retract id="…">`-style reference to a message needs an
 * ordering, and the codebase genuinely needs two — they disagree about where the
 * sender-assigned origin-id sits relative to the sender-assigned `id`:
 *
 * - `archive-first` ranks originId ABOVE id: an origin-id is an explicit XEP-0359
 *   identity claim, a bare `id` is just a stanza attribute a MUC may rewrite.
 * - `client-id-first` ranks originId BELOW id: an origin-id is sender-controlled
 *   and spoofable, so it must never shadow a real id/stanza-id match on a
 *   different message.
 *
 * Both are defensible and both are in use. What is NOT acceptable is choosing
 * between them implicitly: {@link resolveMessageReference} takes the policy as a
 * required argument, so a call site names the ordering it wants instead of
 * hand-rolling a `find` that silently picks one.
 *
 * ## Retraction target resolution versus wire references
 *
 * {@link canonicalReference} gives the durable retraction layer the full ladder
 * needed to expand a target into every stored copy. {@link archiveReference}
 * chooses the reference emitted on the wire. These are different jobs with
 * deliberately different ladders; target resolution does not redefine protocol
 * output.
 *
 * ## Persisted shapes
 *
 * Room-scoped {@link identityKeys} are persisted in both message-cache rows and
 * search documents; changing their spelling requires migrating both databases.
 * {@link searchDocumentKey} is also persisted. Their exact strings — separators
 * included — are a stored shape: changing one without a migration orphans existing
 * rows or documents. Locked by tests. A room
 * fallback {@link canonicalKey} additionally carries the occupant-id when one is
 * known, allowing future nick-reassignment collisions to coexist, and a first
 * delivery that still collides on the bare `from+id` key is stored under
 * {@link receiptQualifiedKey}. Existing rows keep their legacy keys; no
 * migration can recover content already overwritten, and ambiguous legacy rows
 * remain ambiguous.
 *
 * @module Utils/MessageIdentity
 */

import { refusesUnauthenticatedSignal, type SignalActor, type SignalTarget } from './signalAuthentication'
import type { RoomAudience, RoomMessage, RoomMessageTarget } from '../core/types/room'
import { getRoomModerationId, roomStanzaIdsMergeable, type RowIdentityFields } from './roomStanzaId'
import type { ChatMessageTarget } from '../core/types/chat'
import type { MessageRowRef } from '../core/types/messageRow'

export type { MessageRowRef } from '../core/types/messageRow'
export { messageRowRef } from './roomStanzaId'

/** The fields the ladder reads. `Message` and `RoomMessage` both satisfy it. */
export interface IdentityFields {
  from: string
  id: string
  stanzaId?: string
  originId?: string
  /**
   * Archive ids of XEP-0308 corrections applied to this message. A resolution-only
   * tier: other clients may reference a corrected message by its correction's
   * archive entry.
   */
  correctionStanzaIds?: string[]
  /** XEP-0421 occupant-id. Room messages only; see {@link occupantConflict}. */
  occupantId?: string
  /**
   * The room a MUC message belongs to; absent for 1:1. Part of the identity: the
   * same archive id in another room is another message. Build the scope from it
   * ({@link roomScope}) rather than passing a room the message is not in.
   */
  roomJid?: string
  localRowRef?: MessageRowRef
  /**
   * The delivery evidence the `from+id` rung reads for rooms; see
   * {@link firstDeliveryConflict}. `receivedAt` is the instant the copy reached
   * the client, on the client's own clock; `timestamp` is the copy's stamp when
   * it has one. Absent on a partial reference or a row written before the
   * field existed, which leaves the rung as permissive as it always was.
   */
  receivedAt?: Date | number
  timestamp?: Date | number
  isDelayed?: boolean
  isOutgoing?: boolean
}

/** Room identity fields — the room JID is part of every key. */
export interface RoomIdentityFields extends IdentityFields {
  roomJid: string
}

/**
 * Which archive a message's ids were assigned in, and therefore how its keys are
 * namespaced. Build one with {@link CHAT_SCOPE} or {@link roomScope}.
 */
export type IdentityScope = { kind: 'chat' } | { kind: 'room'; roomJid: string }

/** The scope of every 1:1 message. Keys are not namespaced; see the module note. */
export const CHAT_SCOPE: IdentityScope = { kind: 'chat' }

/** The scope of every message in `roomJid`. */
export function roomScope(roomJid: string): IdentityScope {
  return { kind: 'room', roomJid }
}

/**
 * The tiers of the ladder, most specific first.
 *
 * `client-id` is not a rung: it is the `client-id-first` policy's single strong
 * pass, matching `id`, `stanzaId` and any correction archive id together.
 */
export type IdentityTier = 'stanzaId' | 'originId' | 'fallback' | 'client-id' | 'correctionStanzaId'

/** The tiers that contribute canonical identity keys; reference-only tiers are excluded. */
export type KeyTier = 'stanzaId' | 'originId' | 'fallback'

/** How to order the ladder when resolving a reference. See the module note. */
export type ResolutionPolicy = 'archive-first' | 'client-id-first'

export interface IdentityProbe<T> {
  tier: IdentityTier
  /**
   * Whether a match at this tier is proof. A non-authoritative match may be a
   * collision — a reused nick with a colliding client id resolves through
   * `fallback` — so callers that act destructively on the result must corroborate
   * it (authorship, occupant-id) before doing so.
   */
  authoritative: boolean
  matches: (message: T) => boolean
}

/** An {@link IdentityProbe} carrying the reference value it was built from. */
export interface IdentityProbeWithReference<T> extends IdentityProbe<T> {
  reference: string
}

export interface IdentityResolution<T> {
  tier: IdentityTier
  authoritative: boolean
  candidates: Array<{ message: T; index: number }>
}

/** The subset a probe reads. Deliberately narrower than {@link IdentityFields}. */
type ProbeFields = Pick<IdentityFields, 'id' | 'stanzaId' | 'originId' | 'correctionStanzaIds'>

// =============================================================================
// Key derivation
// =============================================================================

// U+0000 separator: JIDs/ids/stanzaIds cannot contain it, so joins never collide.
const S = '\u0000'

/** The per-scope key prefix. Empty for chat; see the module note on scope. */
function tierPrefix(scope: IdentityScope): string {
  return scope.kind === 'room' ? `room${S}${scope.roomJid}${S}` : ''
}

/**
 * The key a single tier contributes, for a value already in hand.
 *
 * Use this to name a tier without a message — revoking a cleared alias, or
 * looking a room up by archive id. Shared by {@link identityKeys} and
 * {@link correctionReferenceKeys}; a correction key is for reference lookup only.
 */
export function tierKey(scope: IdentityScope, tier: 'stanzaId' | 'originId' | 'correctionStanzaId', value: string): string {
  return scope.kind === 'room'
    ? `${tierPrefix(scope)}${tier}${S}${value}`
    : `${tier}:${value}`
}

/** The `from+id` key — the lowest, non-authoritative rung. */
function fallbackKey(scope: IdentityScope, m: Pick<IdentityFields, 'from' | 'id'>): string {
  return scope.kind === 'room'
    ? `${tierPrefix(scope)}from${S}${m.from}${S}id${S}${m.id}`
    : `from:${m.from}:id:${m.id}`
}

/**
 * Whether an identity key names the `from+id` rung. Read off the persisted
 * spelling so an alias a merged row absorbed from a discarded client id counts
 * as the non-authoritative rung it is.
 */
export function isFallbackKey(scope: IdentityScope, key: string): boolean {
  return key.startsWith(scope.kind === 'room' ? `${tierPrefix(scope)}from${S}` : 'from:')
}

/**
 * Every identity key the message carries, most-specific first. For matching.
 *
 * For durable-key compatibility, see the module's Persisted shapes contract.
 *
 * THE SPELLING IS ALSO LOAD-BEARING IN MEMORY, which is not visible from here.
 * The transient unread overlay indexes its entries by these aliases and resolves
 * a removal through that index (`transientUnread.ts`'s `canonicalByAlias`) rather
 * than by recomputing a canonical key. That is what keeps the overlay addressable
 * across a change to `canonicalKey` — notably the occupant-id the room fallback
 * rung now carries. Change the alias spelling and a noted entry can no longer be
 * found to remove, which strands it and inflates one conversation's unread count
 * for the rest of the session, with no visible connection to the edit that caused
 * it.
 */
export function identityKeys(scope: IdentityScope, m: IdentityFields): string[] {
  const keys: string[] = []
  if (m.stanzaId) keys.push(tierKey(scope, 'stanzaId', m.stanzaId))
  if (m.originId) keys.push(tierKey(scope, 'originId', m.originId))
  keys.push(fallbackKey(scope, m))
  return keys
}

export function correctionReferenceKeys(scope: IdentityScope, message: IdentityFields): string[] {
  return (message.correctionStanzaIds ?? []).map(id => tierKey(scope, 'correctionStanzaId', id))
}

/** The durable primary key for the highest tier present. */
export function canonicalKey(scope: IdentityScope, m: IdentityFields): string {
  const canonical = identityKeys(scope, m)[0]
  if (scope.kind === 'room' && !m.stanzaId && !m.originId && m.occupantId) {
    return `${canonical}${S}occupantId${S}${m.occupantId}`
  }
  return canonical
}

/**
 * The durable key a first delivery is preserved under when it collides with
 * another message on the bare `from+id` key: the fallback key qualified by the
 * receipt instant. Rooms only, and only on a collision — {@link canonicalKey}
 * stays the key of every row that has the rung to itself. A persisted shape;
 * see the module note.
 */
export function receiptQualifiedKey(scope: IdentityScope, m: IdentityFields): string {
  const fallback = canonicalKey(scope, { ...m, stanzaId: undefined, originId: undefined })
  return `${fallback}${S}received${S}${receiptInstant(m) ?? stampInstant(m) ?? ''}`
}

/**
 * The RAW id the durable retraction layer uses to resolve every stored copy of
 * a target — the highest tier present, unprefixed and unscoped.
 *
 * This is NOT the outgoing retraction reference. Wire references use
 * {@link archiveReference}; this full ladder belongs to durable target resolution
 * in `retractionStorage`. It is also not a cache key: {@link canonicalKey} is.
 *
 * An empty-string tier counts as absent, exactly as {@link identityKeys} treats it:
 * a reference that disagreed with the keys would name a message the cache cannot
 * find.
 */
export function canonicalReference(m: Pick<IdentityFields, 'id' | 'stanzaId' | 'originId'>): string {
  return m.stanzaId || m.originId || m.id
}

/**
 * The id a XEP-0461 reply, XEP-0444 reaction or XEP-0425 moderation must name:
 * the server-assigned archive id when there is one, else the client id.
 *
 * Every participant sees the same archive id, so it is the reference other clients
 * can resolve. It deliberately skips the origin-id rung — a remote has no reason to
 * have indexed the sender's own origin-id for a reply.
 */
export function archiveReference(m: Pick<IdentityFields, 'id' | 'stanzaId'>): string {
  return m.stanzaId || m.id
}

/**
 * The id a XEP-0308 correction must name: the id the ORIGINAL SENDER assigned —
 * the origin-id when present, else the message id.
 *
 * Deliberately NOT {@link archiveReference}. A MUC may rewrite the message id and
 * assign its own stanza-id, but a correction that references the stanza-id breaks
 * matching on compliant clients, which render the edit as a brand-new message.
 */
export function senderReference(m: Pick<IdentityFields, 'id' | 'originId'>): string {
  return m.originId || m.id
}

/**
 * The search index's document id for a room message.
 *
 * A PERSISTED shape with its own history: `:`-separated, and with no origin-id
 * rung. It predates the scoped ladder and every document already in a user's
 * index is stored under it, so it is reproduced here verbatim rather than
 * unified — changing it would orphan every indexed room message. It lives in this
 * module so the rule stays in one place even though its spelling differs.
 */
export function searchDocumentKey(m: RoomIdentityFields): string {
  return m.stanzaId || searchDocumentFallbackKey(m)
}

/**
 * The `from+id` composite form of {@link searchDocumentKey}, for a message that
 * also carries an archive id.
 *
 * The two forms are mutually exclusive at write time, so a room message indexed
 * before its archive id arrived lives under the composite form for good. This is
 * the read-side complement, not a second write key.
 */
export function searchDocumentFallbackKey(m: RoomIdentityFields): string {
  return `${m.roomJid}:${m.from}:${m.id}`
}

// =============================================================================
// Sameness
// =============================================================================

/**
 * Whether a whole candidate set may be merged or coalesced without crossing a
 * known XEP-0421 occupant boundary.
 *
 * At most one distinct known occupant-id may appear. Occupant-less copies remain
 * mergeable when the set has no conflicting known evidence, preserving legacy
 * and local-echo behaviour. Once two known occupant-ids disagree, an ambiguous
 * occupant-less copy is kept separate rather than acting as a bridge between
 * them.
 */
export function canMergeOccupantSet(
  candidates: readonly Pick<IdentityFields, 'occupantId'>[]
): boolean {
  let knownOccupantId: string | undefined
  for (const candidate of candidates) {
    if (!candidate.occupantId) continue
    if (knownOccupantId && knownOccupantId !== candidate.occupantId) return false
    knownOccupantId = candidate.occupantId
  }
  return true
}

export function mergeableOccupantCandidates<
  T extends Pick<IdentityFields, 'occupantId'>,
>(
  incoming: Pick<IdentityFields, 'occupantId'>,
  candidates: readonly T[]
): T[] {
  if (canMergeOccupantSet([incoming, ...candidates])) return [...candidates]
  if (!incoming.occupantId) return []
  return candidates.filter((candidate) => candidate.occupantId === incoming.occupantId)
}

export function extendOccupantComponent<
  T extends Pick<IdentityFields, 'occupantId'>,
>(
  incoming: Pick<IdentityFields, 'occupantId'>,
  selected: readonly T[],
  candidates: readonly T[]
): T[] {
  if (canMergeOccupantSet([incoming, ...selected, ...candidates])) return [...candidates]
  const knownOccupantId = incoming.occupantId ?? selected.find((candidate) => candidate.occupantId)?.occupantId
  if (!knownOccupantId) return []
  return candidates.filter((candidate) => candidate.occupantId === knownOccupantId)
}

/**
 * Whether two copies carry XEP-0421 occupant-ids that PROVE they are different
 * occupants.
 *
 * The occupant-id is the stable, unforgeable author identity in a MUC: a nick can
 * be reassigned once its owner leaves, so a shared room, nick and client id no
 * longer imply a shared author. Only a disagreement is evidence — a local echo, a
 * pre-XEP-0421 server, or a legacy cached row carries none, and an absent id must
 * never separate two copies of the same message.
 */
export function occupantConflict(
  a: Pick<IdentityFields, 'occupantId'>,
  b: Pick<IdentityFields, 'occupantId'>
): boolean {
  return !canMergeOccupantSet([a, b])
}

/**
 * Whether two copies carry ARCHIVE identities that prove they are different
 * messages.
 *
 * A stanza-id names one entry in one archive; an origin-id names one stanza from
 * one sender. Two KNOWN values that disagree at the same tier therefore cannot be
 * two copies of a single message. Only a disagreement is evidence — a live copy
 * before the archive stamped it, a legacy row, a peer that sends no origin-id all
 * carry none, and an absent id must never separate two copies. That is
 * {@link occupantConflict}'s rule, applied to the archive tiers instead of the
 * XEP-0421 occupant.
 *
 * What it protects is the `from+id` rung, which carries NO uniqueness guarantee: a
 * client that restarts may re-issue a client id it already used (see
 * `docs/MESSAGE_IDENTIFIERS.md`). Without this, the ladder folds that new message
 * into the old one's row and it inherits a retraction the user never asked for.
 *
 * Deliberately not a clock comparison. Two messages are separated by what the
 * archive says about them, never by when either was written or received.
 */
export function archiveIdentityConflict(
  a: Pick<IdentityFields, 'stanzaId' | 'originId'>,
  b: Pick<IdentityFields, 'stanzaId' | 'originId'>
): boolean {
  return (
    (!!a.stanzaId && !!b.stanzaId && a.stanzaId !== b.stanzaId) ||
    (!!a.originId && !!b.originId && a.originId !== b.originId)
  )
}

/** The fields the delivery-channel clause reads. */
export type DeliveryFields = Pick<IdentityFields, 'receivedAt' | 'timestamp' | 'isDelayed' | 'isOutgoing'>

/**
 * Whether a room stanza reached the client as a FIRST delivery: the room is
 * broadcasting it now, once. Every channel that re-delivers a message the
 * client may already hold marks itself — MAM results and XEP-0045 discussion
 * history carry a XEP-0203 delay stamp, XEP-0198 §4 asks a server to stamp
 * what it re-sends, and one's own reflection is outgoing.
 */
export function isFirstDelivery(m: DeliveryFields): boolean {
  return m.isDelayed !== true && m.isOutgoing !== true
}

function finiteInstant(value: Date | number | undefined): number | undefined {
  if (value === undefined) return undefined
  const instant = +value
  return Number.isFinite(instant) ? instant : undefined
}

/** The instant the copy reached the client, on the client's clock; unknown for older rows. */
function receiptInstant(m: DeliveryFields): number | undefined {
  return finiteInstant(m.receivedAt)
}

/** The copy's stamp — a server clock for a re-delivery, the receipt for a live stanza. */
function stampInstant(m: DeliveryFields): number | undefined {
  return finiteInstant(m.timestamp)
}

/**
 * Whether two room copies are two messages that merely share a client id: the
 * one received LATER is a first delivery, received at a different instant.
 *
 * The `from+id` rung recognises a message that comes around again: the archive
 * copy of a live message, the history copy on rejoin, the re-send after a stream
 * resumption. A first delivery is never such a copy of a row the client already
 * held — a room broadcasts a message once — whether that row was itself
 * received live or through history. In the other direction a re-delivery is a
 * copy of the earlier row, and between two re-deliveries an absent occupant id
 * or archive id stays non-evidence, so the rung merges as before. A copy
 * presented again with its own receipt instant is itself.
 *
 * Both instants are read off the client's own clock at receipt
 * (`receivedAt`), so this compares nothing across sources and never reads a
 * stamp. A copy without a receipt instant — a row written before the field
 * existed, a partial reference — never conflicts. A sender-stamped delay
 * element, which XEP-0203 allows, makes a message a re-delivery here.
 */
export function firstDeliveryConflict(a: DeliveryFields, b: DeliveryFields): boolean {
  const left = receiptInstant(a)
  const right = receiptInstant(b)
  if (left === undefined || right === undefined || left === right) return false
  return isFirstDelivery(left > right ? a : b)
}

/**
 * Whether a retraction received at `retractedAt` cannot be about `message`: a
 * first delivery received AFTER it, since a room delivers a message before any
 * retraction of it. Both instants come from the client's own clock. At receipt
 * only a retraction naming the message by the room archive's id for it or for
 * one of its edits skips this question (`roomRetractionAuthorized`): its sender
 * may use a client or origin id again. A copy must be judged with the receipt
 * instant of the row it re-delivers ({@link adoptDeliveryEvidence}), not its own.
 */
export function retractionPrecedesDelivery(message: DeliveryFields, retractedAt: number): boolean {
  if (!isFirstDelivery(message)) return false
  const received = receiptInstant(message)
  return received !== undefined && received > retractedAt
}

/**
 * A copy that re-delivers a held row is that row's occurrence: give it the
 * row's delivery evidence so every later judgement — the session ledger, a
 * pending retraction, another merge — sees the message the client first
 * received, not the channel this copy came through. A copy of a first delivery
 * becomes a first delivery received at the row's instant; a copy of a row that
 * was itself only ever delayed keeps its own evidence.
 */
export function adoptDeliveryEvidence<T extends DeliveryFields>(copy: T, target: DeliveryFields): T {
  if (!isFirstDelivery(target) || receiptInstant(target) === undefined) return copy
  if (isFirstDelivery(copy) && receiptInstant(copy) === receiptInstant(target)) return copy
  return { ...copy, isDelayed: false, receivedAt: target.receivedAt }
}

/**
 * Whether a match on exactly these shared keys is the `from+id` rung alone, so
 * that in a room the delivery-channel clause ({@link firstDeliveryConflict})
 * gets to separate the copies. A shared archive id or origin id is
 * authoritative and the clause never reaches it.
 */
export function fallbackRungOnly(scope: IdentityScope, sharedKeys: readonly string[]): boolean {
  return scope.kind === 'room' && sharedKeys.length > 0 && sharedKeys.every((key) => isFallbackKey(scope, key))
}

/**
 * Whether two copies are candidate logical matches. In rooms the delivery
 * evidence can separate a fallback-only match; see `docs/MESSAGE_IDENTIFIERS.md`
 * §3 for the identity contract. Pairwise matches are not transitive, so callers
 * resolving held room rows must also use {@link selectMergeTargets}.
 */
export function sameLogicalMessage(
  scope: IdentityScope,
  a: IdentityFields,
  b: IdentityFields
): boolean {
  if (occupantConflict(a, b)) return false
  const bKeys = new Set(identityKeys(scope, b))
  const shared = identityKeys(scope, a).filter((key) => bKeys.has(key))
  if (shared.length === 0) return false
  return !(fallbackRungOnly(scope, shared) && firstDeliveryConflict(a, b))
}

/** When both copies have an account archive pair, a bare stanza ID cannot contradict it. */
export function chatArchiveConflict(
  a: Pick<IdentityFields, 'stanzaId'> & ChatRetractionIdentity,
  b: Pick<IdentityFields, 'stanzaId'> & ChatRetractionIdentity
): boolean {
  const pairA = chatArchivePair(a), pairB = chatArchivePair(b)
  if (pairA && pairB) return pairA.id !== pairB.id || pairA.by !== pairB.by
  return !(a.stanzaId && a.stanzaId === b.stanzaId) && archiveIdentityConflict(a, b)
}

/**
 * Whether two 1:1 copies are one message: a logical match that no archive
 * identity contradicts ({@link chatArchiveConflict}). A client may re-issue a
 * client id it already used, so two messages from one sender sharing `from+id`
 * stay apart when their archive ids disagree — the chat counterpart of a room
 * match gated by `roomStanzaIdsMergeable`, and the rule the durable cache applies.
 */
export function sameChatMessage(a: IdentityFields & ChatRetractionIdentity, b: IdentityFields & ChatRetractionIdentity): boolean {
  return !chatArchiveConflict(a, b) && sameLogicalMessage(CHAT_SCOPE, a, b)
}

type ChatReplayFields = IdentityFields & ChatRetractionIdentity & {
  conversationId: string
  securityContext?: { legacyReplayKey?: string }
}

/** A verified replay is not a new identity alias: do not adopt any of its outer stanza IDs. */
export function isRewrappedLegacyChatCopy(held: ChatReplayFields, incoming: ChatReplayFields): boolean {
  const key = incoming.securityContext?.legacyReplayKey
  return !!key && held.securityContext?.legacyReplayKey === key && held.from === incoming.from
    && held.conversationId === incoming.conversationId && !sameChatMessage(held, incoming)
}

export interface ChatRetractionIdentity {
  originId?: string
  ownArchiveId?: string
  ownArchiveBy?: string
}

export function chatArchivePair(message: ChatRetractionIdentity): { id: string; by: string } | undefined {
  return message.ownArchiveId && message.ownArchiveBy ? { id: message.ownArchiveId, by: message.ownArchiveBy } : undefined
}

/** A legacy stanza alias can stand in for the account archive ID only until its row knows a verified pair. */
export function selectChatArchiveRow<T extends { stanzaId?: string } & ChatRetractionIdentity>(
  rows: readonly T[], id: string, by: string | null, allowLegacy = true,
): T | undefined {
  return (by ? rows.find(row => row.ownArchiveId === id && row.ownArchiveBy === by) : undefined)
    ?? (allowLegacy ? rows.find(row => row.stanzaId === id && !chatArchivePair(row)) : undefined)
}

/** A bare stanza ID can deduplicate chat display, but does not prove a deletion. */
export function sharesChatRetractionProof(
  message: ChatRetractionIdentity,
  proof: { ownArchive?: { id: string; by: string }; originId?: string },
): boolean {
  const a = chatArchivePair(message), b = proof.ownArchive
  return a && b ? a.id === b.id && a.by === b.by : !!message.originId && message.originId === proof.originId
}

/** Reusing proof for a whole row cannot add an origin alias the proof did not cover. */
export function coversChatRetractionProof(
  message: ChatRetractionIdentity,
  proof: Parameters<typeof sharesChatRetractionProof>[1],
): boolean {
  return (!message.originId || message.originId === proof.originId) && sharesChatRetractionProof(message, proof)
}

type ChatRetractionRow = ChatRetractionIdentity & { from?: string; isRetracted?: boolean; retractionMaskOnly?: true }

export function sameVerifiedChatOccurrence(a: ChatRetractionRow, b: ChatRetractionRow): boolean {
  return !!a.from && !!b.from && chatMessageAuthor({ from: a.from }, { actorJid: b.from }) &&
    sharesChatRetractionProof(a, { ownArchive: chatArchivePair(b), originId: b.originId })
}

/** A backfill can name the merged row without authorizing deletion of its new identity. */
export function mergedChatRetractionMask(merged: ChatRetractionRow, a: ChatRetractionRow, b?: ChatRetractionRow): true | undefined {
  const proofSurvives = (source: ChatRetractionRow, donor?: ChatRetractionRow) => source.isRetracted && !source.retractionMaskOnly && (
    (merged.originId === source.originId && merged.ownArchiveId === source.ownArchiveId && merged.ownArchiveBy === source.ownArchiveBy && merged.from === source.from) ||
    (sameVerifiedChatOccurrence(merged, source) && (!merged.originId || merged.originId === source.originId ||
      (donor && sameVerifiedChatOccurrence(source, donor))))
  )
  return merged.isRetracted && !proofSurvives(a, b) && !(b && proofSurvives(b, a)) ? true : undefined
}

/** A reused client ID alone cannot authorize permanent cleanup of a retry copy. */
export function sharesChatRecoveryIdentity(
  a: Pick<IdentityFields, 'stanzaId'> & ChatRetractionIdentity,
  b: Pick<IdentityFields, 'stanzaId'> & ChatRetractionIdentity,
): boolean {
  return !chatArchiveConflict(a, b) && (
    (!!a.stanzaId && a.stanzaId === b.stanzaId) || (!!a.originId && a.originId === b.originId)
  )
}

/**
 * The rows a room copy is the same message as, among candidates it shares
 * identity keys with — the one selection every site that merges, de-duplicates,
 * backfills or resolves a room copy against held rows goes through.
 *
 * Candidates must already satisfy the caller's occupant and archive guards.
 * Gather them across all shared keys before selecting. The selection contract
 * lives in `docs/MESSAGE_IDENTIFIERS.md` §3: fallback candidates have at most one
 * target, and the returned set must not contain a pair separated by delivery
 * evidence, even when authoritative candidates are present.
 *
 * Outside rooms the candidates are returned unchanged.
 */
export function selectMergeTargets<T extends DeliveryFields>(
  scope: IdentityScope,
  incoming: DeliveryFields,
  incomingKeys: readonly string[],
  candidates: readonly T[],
  keysOf: (candidate: T) => readonly string[],
): T[] {
  if (scope.kind !== 'room') return [...candidates]
  const keys = new Set(incomingKeys)
  const authoritative = candidates.filter((candidate) => keysOf(candidate).some((key) => keys.has(key) && !isFallbackKey(scope, key)))
  const closestTarget = (rows: readonly T[]): T[] => {
    if (rows.length < 2) return [...rows]
    const target = stampInstant(incoming)
    let closest: T | undefined
    let closestDistance = Infinity
    for (const candidate of rows) {
      const instant = stampInstant(candidate)
      const distance = target === undefined || instant === undefined ? Infinity : Math.abs(instant - target)
      if (distance < closestDistance) {
        closest = candidate
        closestDistance = distance
      } else if (distance === closestDistance) {
        closest = undefined
      }
    }
    return closest ? [closest] : []
  }
  const fallback = closestTarget(candidates.filter((candidate) => !authoritative.includes(candidate) &&
    !firstDeliveryConflict(incoming, candidate) &&
    authoritative.every((anchor) => !firstDeliveryConflict(anchor, candidate))))
  const selected = candidates.filter((candidate) => authoritative.includes(candidate) || fallback.includes(candidate))
  return selected.some((candidate, index) => selected.slice(index + 1).some((other) => firstDeliveryConflict(candidate, other)))
    ? closestTarget(selected)
    : selected
}

/**
 * {@link selectMergeTargets} for in-memory copies, whose keys are derived from
 * their fields.
 */
export function selectRoomMergeTargets<T extends IdentityFields>(
  scope: IdentityScope,
  incoming: IdentityFields,
  candidates: readonly T[],
): T[] {
  return selectMergeTargets(scope, incoming, identityKeys(scope, incoming), candidates, (candidate) => identityKeys(scope, candidate))
}

/**
 * Whether an update leaves a message's identity unchanged.
 *
 * Compares the FIELDS, not the canonical key: adding an originId to a row that
 * already has a stanzaId (or changing the id) leaves the canonical key unchanged
 * yet still expands the identity, and a row now matching the new tier must be
 * merged in. A key-only comparison would miss it. Conversely, cache writers
 * must also compare the serialized key before taking an in-place fast path,
 * because occupantId is deliberately excluded here but can qualify a fallback
 * room key.
 */
export function identityFieldsEqual(a: IdentityFields, b: IdentityFields): boolean {
  return (
    a.id === b.id &&
    a.from === b.from &&
    a.stanzaId === b.stanzaId &&
    a.originId === b.originId &&
    a.roomJid === b.roomJid
  )
}

// =============================================================================
// Row identity
// =============================================================================

/**
 * Pick the row `ref` means from candidates that already share its id.
 *
 * Deliberately NOT {@link mergeableOccupantCandidates}, which answers a different
 * question. That one asks "may these be MERGED into one message?", and there an
 * occupant-less copy facing two disagreeing occupants must merge with neither — it
 * would bridge them. This one asks "which of these rows is meant?", where the same
 * input has an honest answer: the ref supplied no evidence, so take the first,
 * exactly as a bare-client-id lookup always did. Answering "not found" there would
 * strand every pointer and divider written before occupant-ids were carried.
 *
 * 1. A ref naming no occupant takes the first candidate.
 * 2. Otherwise prefer the exact occupant-id match.
 * 3. Otherwise take a candidate carrying NO occupant-id — absence is not evidence
 *    of difference ({@link occupantConflict}), so a local echo or a pre-XEP-0421
 *    row still answers.
 *
 * Returns `undefined` only when the ref names an occupant every candidate
 * contradicts. Callers must treat that as "this row is not here", never as "take
 * one anyway".
 */
export function selectOccupantRow<T extends Pick<IdentityFields, 'occupantId'>>(
  ref: Pick<IdentityFields, 'occupantId'>,
  candidates: readonly T[]
): T | undefined {
  if (!ref.occupantId) return candidates[0]
  return (
    candidates.find((candidate) => candidate.occupantId === ref.occupantId) ??
    candidates.find((candidate) => !occupantConflict(ref, candidate))
  )
}

/**
 * The index of the row `ref` names, or -1.
 *
 * Matches `id` EXACTLY and narrows by occupant through {@link selectOccupantRow}.
 * A known archive discriminator must also match; an older unqualified ref keeps
 * its original occupant selection rule.
 * It walks no tier ladder on purpose: a row ref's `id` is read off a rendered row
 * or off a read pointer's local name, so it is always a client id, and admitting
 * stanza-id or origin-id matches here would let a read pointer advance onto a
 * message no viewport ever reported. Use {@link resolveMessageReference} — which
 * requires a policy — when the input really is a wire reference.
 */
export function findMessageRowIndex<T extends RowIdentityFields>(
  messages: readonly T[],
  ref: MessageRowRef
): number {
  const candidates: Array<{ occupantId?: string; index: number }> = []
  messages.forEach((message, index) => {
    if (message.id === ref.id && rowDiscriminatorsMatch(message, ref)) {
      candidates.push({ occupantId: message.occupantId, index })
    }
  })
  return selectOccupantRow(ref, candidates)?.index
    ?? messages.findIndex(message => rowAliasMatches(message, ref))
}

function rowDiscriminatorsMatch(message: RowIdentityFields, ref: MessageRowRef): boolean {
  const archive = chatArchivePair(ref)
  return archive ? message.ownArchiveId === archive.id && message.ownArchiveBy === archive.by
    : (!ref.stanzaId || message.stanzaId === ref.stanzaId) && (!ref.originId || message.originId === ref.originId)
}

function rowAliasMatches(message: RowIdentityFields, ref: MessageRowRef): boolean {
  return (!chatArchivePair(ref) || rowDiscriminatorsMatch(message, ref)) && matchesMessageRowAlias(message.localRowRef, ref)
}

/**
 * Whether `message` is the row `ref` names.
 *
 * The predicate form of {@link findMessageRowIndex}, for a single-row test that
 * has no array to index into.
 */
export function isMessageRow(
  message: RowIdentityFields,
  ref: MessageRowRef
): boolean {
  return message.id === ref.id && !occupantConflict(message, ref) && rowDiscriminatorsMatch(message, ref) || rowAliasMatches(message, ref)
}

export function matchesMessageRowAlias(alias: MessageRowRef | undefined, ref: MessageRowRef): boolean {
  return !!alias && sameMessageRow(alias, ref)
}

/** Whether two row refs name the same row. */
export function sameMessageRow(a: MessageRowRef | undefined, b: MessageRowRef | undefined): boolean {
  if (!a || !b) return a === b
  if (a.id !== b.id || a.occupantId !== b.occupantId) return false
  const archiveA = chatArchivePair(a), archiveB = chatArchivePair(b)
  return archiveA || archiveB
    ? archiveA?.id === archiveB?.id && archiveA?.by === archiveB?.by
    : a.stanzaId === b.stanzaId && a.originId === b.originId
}

// =============================================================================
// Authorship
// =============================================================================

/**
 * The author fields an authorship gate reads, and nothing else.
 *
 * A pending retraction satisfies it, and so does the actor kept alongside an
 * unresolved retraction reference (`utils/retractedIdentities.ts`), which carries
 * no target id.
 */
export interface MessageActor extends SignalActor {
  /**
   * Author the modification claims to come from. XEP-0424 (retraction) and
   * XEP-0308 (correction) both let a message be changed only by its own author,
   * so this is re-checked when the target shows up.
   */
  actorJid: string
  /**
   * XEP-0421 occupant-id of the acting author (MUC only). Preferred over
   * {@link MessageActor.actorJid} when the target carries one too — a nick can be
   * reassigned once its owner leaves, an occupant-id cannot.
   */
  actorOccupantId?: string
}

/**
 * Authorship gate for a 1:1 message: only a message's own author may retract or
 * correct it. For an encrypted message, an unauthenticated claim to be that
 * author proves nothing (see {@link refusesUnauthenticatedSignal}).
 */
export const chatMessageAuthor = (
  message: Pick<IdentityFields, 'from'> & SignalTarget,
  actor: MessageActor
): boolean => message.from === actor.actorJid && !refusesUnauthenticatedSignal(message, actor)

/**
 * Authorship gate, room flavour. XEP-0421 occupant-id is the stable, unforgeable
 * author identity and wins whenever BOTH sides carry one. Mirrors
 * Chat.isSameMucAuthor.
 *
 * The nick fallback is deliberate, not a gap: a pre-XEP-0421 room offers nothing
 * else. What it cannot do is separate two occupants of a reused nick, which is
 * why {@link occupantConflict} is a separate, one-directional check — evidence of
 * difference, never evidence of sameness.
 */
export const roomMessageAuthor = (
  message: Pick<IdentityFields, 'from' | 'occupantId'>,
  actor: MessageActor
): boolean =>
  message.occupantId && actor.actorOccupantId
    ? message.occupantId === actor.actorOccupantId
    : message.from === actor.actorJid

// =============================================================================
// Reference resolution
// =============================================================================

/** The one tier-matching table. Every probe in this module is built from it. */
const TIER_MATCHES: Record<
  Exclude<IdentityTier, 'client-id'> | 'correctionStanzaId',
  (message: ProbeFields, reference: string) => boolean
> = {
  stanzaId: (message, reference) => message.stanzaId === reference,
  originId: (message, reference) => message.originId === reference,
  fallback: (message, reference) => message.id === reference,
  correctionStanzaId: (message, reference) => message.correctionStanzaIds?.includes(reference) === true,
}

/**
 * The ladder, ordered by `policy`, as probes against `reference`.
 *
 * Callers that need the tier a match came from (to pick an index, or to decide
 * whether the match is proof) read it off the probe.
 */
export function referenceProbes<T extends ProbeFields>(
  reference: string,
  policy: ResolutionPolicy
): IdentityProbe<T>[] {
  if (policy === 'client-id-first') {
    return [
      {
        tier: 'client-id',
        authoritative: true,
        matches: (message) =>
          TIER_MATCHES.fallback(message, reference) ||
          TIER_MATCHES.stanzaId(message, reference) ||
          TIER_MATCHES.correctionStanzaId(message, reference),
      },
      { tier: 'originId', authoritative: false, matches: (message) => TIER_MATCHES.originId(message, reference) },
    ]
  }
  return [
    { tier: 'stanzaId', authoritative: true, matches: (message) => TIER_MATCHES.stanzaId(message, reference) },
    { tier: 'correctionStanzaId', authoritative: true, matches: (message) => TIER_MATCHES.correctionStanzaId(message, reference) },
    { tier: 'originId', authoritative: true, matches: (message) => TIER_MATCHES.originId(message, reference) },
    { tier: 'fallback', authoritative: false, matches: (message) => TIER_MATCHES.fallback(message, reference) },
  ]
}

/**
 * Every reference another copy of this message may be named by, ordered by
 * `policy`.
 *
 * The dual of {@link referenceProbes}: that answers "what does this reference
 * name?", this answers "what could name me?". Use it to look one message up in a
 * collection keyed by reference — never build the list at the call site, which is
 * how a tier gets dropped.
 */
export function messageReferences(m: ProbeFields, policy: ResolutionPolicy): string[] {
  const corrections = m.correctionStanzaIds ?? []
  const ordered =
    policy === 'client-id-first'
      ? [m.id, m.stanzaId, ...corrections, m.originId]
      : [m.stanzaId, m.originId, m.id, ...corrections]
  return ordered.filter((reference): reference is string => !!reference)
}

export interface CorrectionReferences {
  identity: IdentityFields & { conversationId?: string }
  references: string[]
}

export function correctionReferences(
  message: IdentityFields & { conversationId?: string }, aliases: readonly string[] = [],
): CorrectionReferences {
  const { id, from, stanzaId, originId, occupantId, roomJid, conversationId } = message
  return {
    identity: { id, from, stanzaId, originId, occupantId, roomJid, conversationId },
    references: [...new Set([...messageReferences(message, 'archive-first'), ...aliases])],
  }
}

/**
 * The probes for every tier `message` itself carries — "find my other copies",
 * as opposed to {@link referenceProbes}'s "find what this reference names".
 */
export function identityProbes<T extends ProbeFields>(
  message: ProbeFields,
  policy: ResolutionPolicy
): IdentityProbeWithReference<T>[] {
  const references: Partial<Record<IdentityTier, string | undefined>> = {
    stanzaId: message.stanzaId,
    originId: message.originId,
    fallback: message.id,
    'client-id': message.id,
  }
  return referenceProbes<T>('', policy).flatMap((tierProbe) => {
    const reference = references[tierProbe.tier]
    if (!reference) return []
    const probe = referenceProbes<T>(reference, policy).find(({ tier }) => tier === tierProbe.tier)!
    return [{ ...probe, reference }]
  })
}

/**
 * Every message the reference could name, at the highest tier that matches any.
 *
 * Returns ALL candidates at that tier, not the first: a non-authoritative tier can
 * legitimately match several rows, and a caller that acts destructively needs to
 * see the ambiguity rather than silently pick one.
 */
export function resolveMessageReference<T extends ProbeFields>(
  messages: readonly T[],
  reference: string,
  policy: ResolutionPolicy
): IdentityResolution<T> | undefined {
  for (const probe of referenceProbes<T>(reference, policy)) {
    const candidates: IdentityResolution<T>['candidates'] = []
    messages.forEach((message, index) => {
      if (probe.matches(message)) candidates.push({ message, index })
    })
    if (candidates.length > 0) {
      return { tier: probe.tier, authoritative: probe.authoritative, candidates }
    }
  }
  return undefined
}

// =============================================================================
// `client-id-first` bindings (public SDK surface)
// =============================================================================

/**
 * Resolve a reference to a message index under `client-id-first`.
 *
 * XEP-0461 replies and XEP-0444 reactions reference the MUC stanza-id, XEP-0308
 * corrections reference the sender-assigned origin-id, and a reply to a corrected
 * message may reference the correction's own archive entry — so all of those
 * resolve, with the spoofable origin-id consulted last.
 *
 * @returns The index of the matching message, or -1 if none match.
 */
export function findMessageIndexById<T extends ProbeFields>(
  messages: readonly T[],
  messageId: string
): number {
  return resolveMessageReference(messages, messageId, 'client-id-first')?.candidates[0]?.index ?? -1
}

/**
 * Find a message by any reference tier. See {@link findMessageIndexById} for the
 * ordering.
 */
export function findMessageById<T extends ProbeFields>(
  messages: readonly T[],
  messageId: string
): T | undefined {
  return resolveMessageReference(messages, messageId, 'client-id-first')?.candidates[0]?.message
}

/**
 * A map from every reference a message may be named by to that message.
 *
 * The batched form of {@link findMessageById}, for a component resolving many
 * references against one array. Strong tiers are indexed first across ALL messages
 * so the spoofable origin-id can never shadow a real id/stanza-id match.
 */
export function createMessageLookup<T extends ProbeFields>(messages: readonly T[]): Map<string, T> {
  const map = new Map<string, T>()
  for (const message of messages) {
    map.set(message.id, message)
    if (message.stanzaId) map.set(message.stanzaId, message)
    if (message.correctionStanzaIds) {
      for (const cid of message.correctionStanzaIds) map.set(cid, message)
    }
  }
  for (const message of messages) {
    if (message.originId && !map.has(message.originId)) map.set(message.originId, message)
  }
  return map
}

export function selectRoomReference(
  resolution: IdentityResolution<RoomMessage> | undefined,
  from?: string,
  mergeCopies = false,
): RoomMessage | undefined {
  if (!resolution) return undefined
  const archive = resolution.tier === 'stanzaId' || resolution.tier === 'correctionStanzaId'
  const allCandidates = resolution.candidates.map(candidate => candidate.message)
  const confirmed = archive && mergeCopies ? allCandidates.filter(message => getRoomModerationId(message)) : []
  const candidates = confirmed.length ? confirmed : allCandidates
    .filter(message => archive && !mergeCopies || (!!from && message.from === from))
  const matches = mergeableOccupantCandidates({}, candidates)
  if (matches.length === 1) return matches[0]
  if (!mergeCopies || matches.length === 0) return undefined
  const first = matches[0]
  if (!matches.every(message => roomStanzaIdsMergeable(first, message))) return undefined
  if (!archive && !matches.every(message => !archiveIdentityConflict(first, message) &&
    sameLogicalMessage(roomScope(first.roomJid), first, message))) return undefined
  return matches.find(message => message.isRetracted && message.isModerated && message.moderationReason !== undefined)
    ?? matches.find(message => message.isRetracted) ?? first
}

/**
 * Whether two room messages were shared with the same people. Whispers are told apart by their
 * counterpart: its XEP-0421 occupant ID when both carry one, else its nick.
 */
export function sameRoomAudience(a: RoomAudience, b: RoomAudience): boolean {
  if (!a.isPrivate || !b.isPrivate) return !a.isPrivate && !b.isPrivate
  return a.whisperWithOccupantId && b.whisperWithOccupantId
    ? a.whisperWithOccupantId === b.whisperWithOccupantId
    : a.whisperWith === b.whisperWith
}

type SelectableRoomRow = ProbeFields & Pick<IdentityFields, 'from' | 'occupantId'> & RoomAudience & Pick<RoomMessage, 'localRowRef'>

/**
 * The rows a selected room message can be. A selection carrying the room's archive ID takes only the
 * row that carries it, or once carried it (its validated `localRowRef`), never a row that merely shares
 * its client ID. Otherwise it takes every row with its client ID, author and audience (the room or the
 * same whisper counterpart) that no archive ID, origin ID or occupant ID sets apart; more than one
 * index means the selection does not say which row it is.
 */
export function selectedRoomRows<T extends SelectableRoomRow>(
  rows: readonly T[],
  target: Exclude<RoomMessageTarget, string>
): number[] {
  const indexes = (matches: (row: T) => boolean) => rows.flatMap((row, index) => matches(row) ? [index] : [])
  if (target.stanzaId) return indexes(row => row.stanzaId === target.stanzaId || matchesMessageRowAlias(row.localRowRef, target))
  return indexes(row => row.id === target.id && row.from === target.from &&
    sameRoomAudience(row, target) && !occupantConflict(row, target) && !archiveIdentityConflict(row, target))
}

/**
 * The index of the room row `target` names, or -1.
 *
 * A string is read as a received XEP-0444 reference ({@link resolveRoomReference}) among the rows of
 * the audience it came through, the room unless `audience` says otherwise. A selected message is the
 * row it is itself, or else exactly one row ({@link selectedRoomRows}).
 */
export function findRoomMessageIndex<T extends RoomIdentityFields & RoomAudience>(rows: readonly T[], target: string, audience?: RoomAudience): number
export function findRoomMessageIndex<T extends SelectableRoomRow>(rows: readonly T[], target: RoomMessageTarget): number
export function findRoomMessageIndex<T extends SelectableRoomRow>(
  rows: readonly T[],
  target: RoomMessageTarget,
  audience: RoomAudience = {}
): number {
  if (typeof target === 'string') {
    const room = rows as unknown as readonly (RoomIdentityFields & RoomAudience)[]
    const resolution = resolveRoomReference(roomReferenceCandidates(room, target, 'reaction'), { audience })
    return resolution.status === 'unique' ? room.indexOf(resolution.row) : -1
  }
  const itself = rows.findIndex(row => row === target)
  if (itself !== -1) return itself
  const matches = selectedRoomRows(rows, target)
  return matches.length === 1 ? matches[0] : -1
}

/** Whether two room rows may be copies of one message, by the rules the message cache merges with. */
export function roomCopiesOfOneMessage(
  a: RoomIdentityFields & Partial<Pick<RoomMessage, 'body' | 'originalBody' | 'isRetracted'>>,
  b: RoomIdentityFields & Partial<Pick<RoomMessage, 'body' | 'originalBody' | 'isRetracted'>>
): boolean {
  return !archiveIdentityConflict(a, b) && roomStanzaIdsMergeable(a, b) && sameLogicalMessage(roomScope(a.roomJid), a, b)
}

/** What a room reference is read for; each use has one ladder, for the sender's check and every receiving path. */
export type RoomReferenceUse = 'reaction' | 'retraction'

/**
 * The rungs a room reference is read through, best first, and whether a match there names one message
 * by itself. XEP-0444 names the archive ID, then {@link findMessageIndexById}'s ladder; XEP-0424 reads
 * archive-first ({@link referenceProbes}), where the author check then keeps one sender's message.
 */
const ROOM_REFERENCE_LADDERS: Record<RoomReferenceUse, ReadonlyArray<{ tiers: readonly (keyof typeof TIER_MATCHES)[]; authoritative: boolean }>> = {
  reaction: [
    { tiers: ['stanzaId'], authoritative: true },
    { tiers: ['fallback', 'correctionStanzaId'], authoritative: false },
    { tiers: ['originId'], authoritative: false },
  ],
  retraction: [
    { tiers: ['stanzaId'], authoritative: true },
    { tiers: ['correctionStanzaId'], authoritative: true },
    { tiers: ['originId'], authoritative: true },
    { tiers: ['fallback'], authoritative: false },
  ],
}

/** Whether `rung` of `use`'s ladder is the room archive's ID for a message or one of its edits, which no other message carries. */
export function isRoomArchiveRung(use: RoomReferenceUse, rung: number): boolean {
  return ROOM_REFERENCE_LADDERS[use][rung]?.tiers.every(tier => tier === 'stanzaId' || tier === 'correctionStanzaId') ?? false
}

/** A row a room reference reaches, at the rung of its use's ladder where it answers to it. */
export interface RoomReferenceCandidate<T> {
  row: T
  rung: number
  use: RoomReferenceUse
}

/**
 * Each row `reference` reaches when read for `use`. `aliases` gives the tiers a saved row's indexes
 * matched, which its own fields may no longer show.
 */
export function roomReferenceCandidates<T extends ProbeFields>(
  rows: readonly T[],
  reference: string,
  use: RoomReferenceUse,
  aliases?: (row: T) => readonly IdentityTier[],
): RoomReferenceCandidate<T>[] {
  return rows.flatMap(row => {
    const matched = aliases?.(row) ?? []
    const rung = ROOM_REFERENCE_LADDERS[use].findIndex(({ tiers }) =>
      tiers.some(tier => matched.includes(tier) || TIER_MATCHES[tier](row, reference)))
    return rung === -1 ? [] : [{ row, rung, use }]
  })
}

/** `rung` is the winning rung; at 0, the archive ID, no other source the client holds can name another message. */
export type RoomReferenceResolution<T> =
  | { status: 'unique'; row: T; authoritative: boolean; rung: number }
  | { status: 'ambiguous' | 'none'; authoritative: boolean; rung?: number }

/**
 * The one message a room reference names among the rows a client holds, read the same way by every
 * path that decides when it acts: the sender checking its own action, a live arrival and an archive
 * page. A deferred retraction replayed later is applied only at the archive ID (`applyPendingRetractions`). Only rows of the audience it came through count: a private audience naming
 * no counterpart is every whisper, which a retraction's author then narrows. The best rung any of them
 * reaches wins before the author is checked (XEP-0424), so `isAuthor` keeps that rung's rows the sender
 * may have meant. Copies of one message count once ({@link roomCopiesOfOneMessage}) only when every
 * pair of that rung's rows is one message; otherwise it is ambiguous, and nothing is applied.
 * `authoritative` says the winning rung names one message.
 */
export function resolveRoomReference<T extends RoomIdentityFields & RoomAudience>(
  candidates: readonly RoomReferenceCandidate<T>[],
  { audience = {}, isAuthor }: { audience?: RoomAudience; isAuthor?: (row: T) => boolean } = {},
): RoomReferenceResolution<T> {
  const heard = candidates.filter(({ row }) =>
    audience.isPrivate && !audience.whisperWith ? !!row.isPrivate : sameRoomAudience(row, audience))
  if (heard.length === 0) return { status: 'none', authoritative: false }
  const best = Math.min(...heard.map(({ rung }) => rung))
  const authoritative = ROOM_REFERENCE_LADDERS[heard[0].use][best].authoritative
  const taken = heard.flatMap(({ row, rung }) => rung === best && (!isAuthor || isAuthor(row)) ? [row] : [])
  if (taken.length === 0) return { status: 'none', authoritative, rung: best }
  // Every pair must be one message: a sparse row can match two rows that are not each other.
  const one = taken.every((row, index) =>
    taken.slice(index + 1).every(later => later === row || roomCopiesOfOneMessage(row, later)))
  return one ? { status: 'unique', row: taken[0], authoritative, rung: best } : { status: 'ambiguous', authoritative, rung: best }
}

export function findChatMessageIndex<T extends ProbeFields & ChatRetractionIdentity>(messages: readonly T[], target: ChatMessageTarget): number {
  if (typeof target === 'string') return findMessageIndexById(messages, target)
  const archive = chatArchivePair(target)
  if (archive) {
    const exact = messages.findIndex(message => message.ownArchiveId === archive.id && message.ownArchiveBy === archive.by)
    if (exact !== -1) return exact
  }
  return messages.findIndex(message => !chatArchiveConflict(message, target) &&
    (target.stanzaId ? message.stanzaId === target.stanzaId
      : message.id === target.id && (!target.originId || message.originId === target.originId)))
}
