/**
 * Pending retractions (XEP-0424) — shared by the chat and room stores.
 *
 * A retraction can arrive while its target is not in the resident window: a
 * deactivated conversation has been evicted, and a target older than the loaded
 * slice is absent even in a populated window. Giving up in that case would let the
 * retraction's XEP-0428 fallback body fall through and surface as a normal
 * message. Instead the retraction is recorded here and replayed the moment
 * the target becomes resident (live arrival or a cache/MAM load), so the tombstone
 * lands late rather than never. In a room the replay applies a record only at the
 * target's archive ID; see {@link applyPendingRetractions}.
 *
 * @module
 */

import { mergeModerationMetadata, type ModerationMetadata } from '../../utils/moderation'
import { resolveMessageReference, type IdentityFields, type MessageActor } from '../../utils/messageIdentity'

/** The identity tiers {@link applyPendingRetractions} resolves a reference through. */
type IdentityProbeFields = Pick<IdentityFields, 'id' | 'stanzaId' | 'originId' | 'correctionStanzaIds'>

/** A retraction whose target was not resident when it arrived. */
export interface PendingRetraction extends MessageActor {
  /** Present only for a room-service-authorized XEP-0425 event. */
  moderation?: ModerationMetadata
  /** The `<retract id="…">` reference — any id tier of the target. */
  targetId: string
  /** The retraction came as a whisper: only the author's whispers can be its target. */
  isPrivate?: true
  /** Epoch ms the retraction was received; becomes the target's `retractedAt`. */
  retractedAt: number
}

/**
 * Per-conversation record cap. Records only clear when their target loads, so a
 * retraction for a message we never fetch would otherwise accumulate forever.
 */
export const PENDING_RETRACTION_CAP = 50

/** Minimum message shape the replay needs: the id tiers plus the tombstone fields. */
export interface RetractableMessage {
  id: string
  /** A room whisper: only a whisper retraction can reach it, and it cannot shadow a room one. */
  isPrivate?: boolean
  stanzaId?: string
  originId?: string
  correctionStanzaIds?: string[]
  isModerated?: boolean
  moderatedBy?: string
  moderationReason?: string
  isRetracted?: boolean
  retractedAt?: Date
}

/** Outcome of replaying a conversation's pending retractions against a slice. */
export interface PendingRetractionResult<T> {
  /** The patched array, or the input array itself when nothing changed. */
  messages: T[]
  /** Targets tombstoned by this pass — the caller writes these through to the cache. */
  applied: Array<{ messageId: string; retractedAt: Date }>
  /** Author-resolved targets that need durable cache/index cleanup. */
  resolved: Array<{ message: T; retractedAt: Date }>
  /** Records whose target is still unknown; keep them for the next pass. */
  remaining: PendingRetraction[]
}

/** Whether two records are one retraction: same target, actor, authentication and audience. */
function sameRetraction(a: PendingRetraction, b: PendingRetraction): boolean {
  return a.targetId === b.targetId && a.actorJid === b.actorJid && a.actorOccupantId === b.actorOccupantId &&
    a.unauthenticated === b.unauthenticated && !!a.isPrivate === !!b.isPrivate
}

/**
 * Add a record, newest last. Idempotent per target, actor, authentication (an
 * unauthenticated record must not stand in for an authenticated one) and audience, and capped so
 * retractions targeting messages we never load cannot grow the list without
 * bound.
 */
export function addPendingRetraction(
  list: PendingRetraction[],
  entry: PendingRetraction
): PendingRetraction[] {
  const duplicateIndex = list.findIndex((record) => sameRetraction(record, entry))
  if (duplicateIndex !== -1) {
    if (list[duplicateIndex].retractedAt <= entry.retractedAt && !entry.moderation) return list
    const next = [...list]
    next[duplicateIndex] = { ...entry, retractedAt: Math.min(entry.retractedAt, list[duplicateIndex].retractedAt),
      moderation: mergeModerationMetadata(list[duplicateIndex].moderation, entry.moderation) }
    return next
  }
  return [...list, entry].slice(-PENDING_RETRACTION_CAP)
}

export function removePendingRetraction(
  list: PendingRetraction[],
  entry: PendingRetraction
): PendingRetraction[] {
  const remaining = list.filter((record) => !sameRetraction(record, entry))
  return remaining.length === list.length ? list : remaining
}

/**
 * Replay pending retractions against a message slice.
 *
 * A record resolves only when an author-matching target is present. A lower-tier
 * identity collision can surface an unrelated message first, so an unauthorized
 * candidate remains pending for a later authoritative match. `room` reads room
 * rows, where a replay applies a record only at an archive ID, the message's or its
 * correction's, which no other message carries: below it, a message the slice does
 * not hold may answer too, so the record is left as it is.
 *
 * The ladder is not a parameter: a caller that could supply its own resolver could
 * supply a weaker one. Chat and room slices read the same ladder here, and a room
 * slice then takes only an archive-ID match — the room scoping that separates them
 * lives in the durable keys, and a resident slice is already one conversation's. A whisper retraction resolves among the slice's
 * whispers and a room one among its other messages, so neither audience's
 * stronger match can settle the other's record.
 */
export function applyPendingRetractions<T extends RetractableMessage & IdentityProbeFields>(
  messages: T[],
  pending: readonly PendingRetraction[],
  isAuthor: (message: T, record: PendingRetraction) => boolean,
  room = false,
): PendingRetractionResult<T> {
  if (pending.length === 0) return { messages, applied: [], resolved: [], remaining: [] }

  const applied = new Map<number, Date>()
  const resolved = new Map<number, Date>()
  const remaining: PendingRetraction[] = []
  let patched: T[] | null = null

  const byReference = new Map<string, PendingRetraction[]>()
  for (const record of pending) {
    const key = JSON.stringify([record.targetId, !!record.isPrivate])
    const records = byReference.get(key)
    if (records) records.push(record)
    else byReference.set(key, [record])
  }

  for (const records of byReference.values()) {
    const { targetId: reference, isPrivate } = records[0]
    const source: T[] = patched ?? messages
    const heard = source.flatMap((message, index) => !!message.isPrivate === !!isPrivate ? [index] : [])
    const resolution = resolveMessageReference(heard.map(index => source[index]), reference, 'archive-first')
    if (!resolution || room && resolution.tier !== 'stanzaId' && resolution.tier !== 'correctionStanzaId') {
      remaining.push(...records)
      continue
    }

    const consumed = new Set<PendingRetraction>()
    for (const candidate of resolution.candidates) {
      const index = heard[candidate.index]
      const target = (patched ?? messages)[index]
      const authorized = records.filter((record) => isAuthor(target, record))
      if (authorized.length === 0) continue
      for (const record of authorized) consumed.add(record)

      const receivedAt = Math.min(...authorized.map((record) => record.retractedAt))
      const retractedAt = target.retractedAt && target.retractedAt.getTime() <= receivedAt
        ? target.retractedAt
        : new Date(receivedAt)
      const knownResolved = resolved.get(index)
      if (!knownResolved || retractedAt < knownResolved) resolved.set(index, retractedAt)
      const moderation = authorized.find(record => record.moderation)?.moderation
      const metadataChanged = moderation && (!target.isModerated ||
        moderation.moderationReason !== undefined && moderation.moderationReason !== target.moderationReason ||
        moderation.moderatedBy !== undefined && moderation.moderatedBy !== target.moderatedBy)
      if (target.isRetracted && !applied.has(index) && !metadataChanged) continue
      if (target.isRetracted && target.retractedAt?.getTime() === retractedAt.getTime() && !metadataChanged) continue

      const next: T[] = [...(patched ?? messages)]
      next[index] = { ...target, isRetracted: true, retractedAt, ...('forwarded' in target && { forwarded: undefined }), ...moderation }
      patched = next
      const knownApplied = applied.get(index)
      if (!knownApplied || retractedAt < knownApplied) applied.set(index, retractedAt)
    }
    remaining.push(...records.filter(record => !consumed.has(record) &&
      (!resolution.authoritative || record.moderation)))
  }

  return {
    messages: patched ?? messages,
    applied: [...applied].map(([index, retractedAt]) => ({
      messageId: (patched ?? messages)[index].id,
      retractedAt,
    })),
    resolved: [...resolved].map(([index, retractedAt]) => ({
      message: (patched ?? messages)[index],
      retractedAt,
    })),
    remaining,
  }
}


