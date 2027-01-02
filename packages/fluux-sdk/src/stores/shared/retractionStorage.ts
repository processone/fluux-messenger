/**
 * The durable half of a retraction (XEP-0424) — shared by the chat and room stores.
 *
 * A tombstone in the resident window is a rendering decision. This module is the
 * one that makes the retraction TRUE of the data: the cached row loses its
 * content and the search document goes away. Both stores route every retraction
 * through here — the resident path, the pending-record replay, and the case this
 * module exists for, a retraction whose target is not resident at all.
 *
 * An evicted or never-loaded target leaves no resident object to patch, so the
 * durable cache resolves its tiered identity ladder of stanzaId → originId →
 * from+id. Search documents carry optional identity fields to prove ownership,
 * but the cache remains the canonical boundary for resolving and expanding
 * logical copies before their content is scrubbed and their index entries are
 * removed.
 *
 * @module Stores/Shared/RetractionStorage
 */

import { rowSignalAuthentication } from '../../utils/signalAuthentication'
import { moderationMetadata, roomRetractionAuthorized } from '../../utils/moderation'
import type { Message } from '../../core/types/chat'
import type { RoomMessage } from '../../core/types/room'
import * as messageCache from '../../utils/messageCache'
import * as searchIndex from '../../utils/searchIndex'
import {
  chatRetractionAliases,
  clearPendingRetractionIdentity,
  consumePendingRetractionIdentity,
  noteRetractedIdentity,
  notePendingRetractionIdentity,
  persistRetractionLedger,
  roomRetractionAliases,
  type RetractionScope,
} from '../../utils/retractedIdentities'
import { redactSavedCopy } from '../savedStore'
import { connectionStore } from '../connectionStore'
import { buildSavedMessage } from '../../utils/savedMessageBuilder'
import { getStorageScopeJid } from '../../utils/storageScope'
import { canonicalReference, chatArchiveConflict, chatArchivePair, chatMessageAuthor, correctionReferences, isRoomArchiveRung, matchesMessageRowAlias, referenceProbes, resolveMessageReference, resolveRoomReference, roomCopiesOfOneMessage, roomMessageAuthor, roomReferenceCandidates, roomScope, sameRoomAudience, tierKey } from '../../utils/messageIdentity'
import { type PendingRetraction } from './pendingRetractions'

export type PendingRetractionOutcome = 'pending' | 'consumed' | 'resolved' | 'unconfirmed'

function removeRetractedSearchCopy(...args: Parameters<typeof searchIndex.removeMessage>): void {
  // Search suppresses verified retractions even before physical index cleanup finishes.
  void searchIndex.removeMessage(...args).catch(error => console.warn('Failed to remove retracted message from search:', error))
}

/** Redact the Saved item for the already selected chat target, not the raw retraction ID. */
export function redactSavedChatTarget(target: Message, storageScope: string | null): void {
  if (getStorageScopeJid() !== storageScope) return
  redactSavedCopy(buildSavedMessage({ ...target, isRetracted: true }, storageScope ?? connectionStore.getState().jid ?? ''),
    rowSignalAuthentication(target, target.from).unauthenticated)
}

/** A pending record can be retired only after its author-verified replacement survives reload. */
export async function persistPendingRetractionTombstones(
  scope: RetractionScope & { accountScope: string | null },
  resolved: ReadonlyArray<{ message: Message | RoomMessage; retractedAt: Date }>,
): Promise<boolean> {
  if (resolved.length === 0) return true
  for (const { message, retractedAt } of resolved) {
    const aliases = 'roomJid' in message ? roomRetractionAliases(message) : chatRetractionAliases(message)
    noteRetractedIdentity(scope, aliases, message, retractedAt.getTime(), moderationMetadata(message))
  }
  return persistRetractionLedger(scope.accountScope)
}

/**
 * Apply a retraction to the durable copies of a KNOWN chat message.
 *
 * The ledger note comes first and is not conditional on the cache write finding
 * a row: when the message's own save is still in flight there is nothing to
 * update yet, and the note is what stops that save from landing the body (see
 * `retractedIdentities.ts`).
 */
export async function retractChatMessageInStorage(
  conversationId: string,
  message: Message,
  updates: Partial<Message> = {},
  storageScope: string | null = getStorageScopeJid(),
  targetReference: string | null = canonicalReference(message),
  requireRecoverable = false,
): Promise<boolean> {
  // `updates` carries whatever else the same event set — XEP-0425 moderation
  // arrives as a retraction plus its moderator fields, and dropping them here
  // would leave the cached row saying only "deleted".
  const retractedAt = message.retractedAt ?? updates.retractedAt ?? new Date()
  const scope: RetractionScope = { kind: 'chat', entityId: conversationId, accountScope: storageScope }
  noteRetractedIdentity(scope, chatRetractionAliases(message), message, retractedAt.getTime())
  const resolution = targetReference === null ? undefined : await messageCache.findRetractionTargets(
    'chat', conversationId, targetReference, storageScope,
  )
  const actor = { actorJid: message.from, ...rowSignalAuthentication(message, message.from) }
  const archive = chatArchivePair(message)
  const seeds = [message, ...(resolution?.candidates ?? [])].filter((candidate) =>
    chatMessageAuthor(candidate, actor) && (!archive || !chatArchivePair(candidate) || !chatArchiveConflict(message, candidate))
  )
  const targets = new Map<string, messageCache.ChatMessageCopy>()
  for (const seed of seeds) {
    const copies = await messageCache.findMessageCopies(
      'chat', conversationId,
      seed,
      storageScope
    )
    for (const copy of copies) {
      if (targets.has(copy.cacheKey) || !chatMessageAuthor(copy.message, actor)) continue
      targets.set(copy.cacheKey, copy)
    }
  }
  // The retraction can land before its target's own save does, so the message may
  // have a search document and no cached row at all. The ledger note above is what
  // stops the pending save from keeping the body; this keeps the message itself a
  // target so that document is removed too — unless a resolved copy already
  // absorbed its client id, in which case it is covered.
  if (![...targets.values()].some(({ ids }) => ids.includes(message.id))) {
    targets.set(`self\u0000${message.id}`, {
      cacheKey: '',
      identityKeys: chatRetractionAliases(message),
      ids: [message.id],
      message,
    })
  }
  let cacheConfirmed = true
  for (const { cacheKey, message: target, ids, identityKeys } of targets.values()) {
    const targetRetractedAt = target.retractedAt ?? retractedAt
    noteRetractedIdentity(
      scope,
      chatRetractionAliases(target),
      target,
      targetRetractedAt.getTime()
    )
    if (!cacheKey) {
      await messageCache.scrubChatArchiveSignals(conversationId, correctionReferences(target, ids).references, storageScope)
    }
    const args = ['chat', target.conversationId, target.id,
      { ...updates, isRetracted: true, retractedAt: targetRetractedAt, retractionMaskOnly: undefined }, target.from, storageScope, cacheKey || target,
    ] as const
    if (requireRecoverable) {
      if (await messageCache.updateMessageWithResult(...args) === 'failed') cacheConfirmed = false
    } else await messageCache.updateMessage(...args)
    redactSavedChatTarget(target, storageScope)
    removeRetractedSearchCopy(target, storageScope, { ids, identityKeys })
  }
  return !requireRecoverable || (cacheConfirmed && await persistRetractionLedger(storageScope))
}

/**
 * Room twin of {@link retractChatMessageInStorage}. `selected`: the message is the one row a person
 * or a resolved retraction chose, so only saved copies of it in its audience are that message: with
 * an archive ID, the rows that carry it or once carried it; without one, the rows the cache would
 * merge it with. A same-author row without that evidence keeps its content.
 */
export async function retractRoomMessageInStorage(
  roomJid: string,
  message: RoomMessage,
  updates: Partial<RoomMessage> = {},
  storageScope: string | null = getStorageScopeJid(),
  requireRecoverable = false,
  selected = false,
): Promise<boolean> {
  // See the chat twin: `updates` may carry XEP-0425 moderator fields.
  const retractedAt = message.retractedAt ?? updates.retractedAt ?? new Date()
  const scope: RetractionScope = { kind: 'room', entityId: roomJid, accountScope: storageScope }
  noteRetractedIdentity(scope, roomRetractionAliases(message), message, retractedAt.getTime(), moderationMetadata({ ...message, ...updates }))
  const actor = { actorJid: message.from, actorOccupantId: message.occupantId }
  const found = (await messageCache.findMessageCopies(
    'room', roomJid,
    { ...message, retractedAt },
    storageScope
  )).filter((copy) => roomMessageAuthor(copy.message, actor))
  const archive = message.stanzaId && tierKey(roomScope(roomJid), 'stanzaId', message.stanzaId)
  const copies = selected
    ? found.filter(copy => sameRoomAudience(copy.message, message) && (archive
        ? copy.identityKeys.includes(archive) || matchesMessageRowAlias(copy.message.localRowRef, message)
        : roomCopiesOfOneMessage(copy.message, message)))
    : found
  const targets: messageCache.RoomMessageCopy[] = copies.length > 0
    ? copies
    : [{
        cacheKey: '',
        identityKeys: roomRetractionAliases(message),
        ids: [message.id],
        message,
      }]
  let cacheConfirmed = true
  for (const target of targets) {
    const targetRetractedAt = target.message.retractedAt ?? retractedAt
    noteRetractedIdentity(
      scope,
      roomRetractionAliases(target.message),
      target.message,
      targetRetractedAt.getTime(),
      moderationMetadata({ ...target.message, ...updates })
    )
    const args = ['room', roomJid, target.message.id,
      { ...updates, isRetracted: true, retractedAt: targetRetractedAt },
      target.message.from, storageScope, target.message, target.cacheKey || undefined,
    ] as const
    // Written by its identity alone, the message could land on a saved row left out above. The
    // ledger note already keeps a later save of it from landing its body.
    if (target.cacheKey || found.length === 0) {
      if (requireRecoverable) {
        if (await messageCache.updateMessageWithResult(...args) === 'failed') cacheConfirmed = false
      } else await messageCache.updateMessage(...args)
    }
    redactSavedCopy({ ...buildSavedMessage(target.message, connectionStore.getState().jid ?? ''), retractedAt: targetRetractedAt })
    removeRetractedSearchCopy({ ...target.message, retractedAt: targetRetractedAt }, storageScope, { identityKeys: target.identityKeys, ids: target.ids })
  }
  return !requireRecoverable || (cacheConfirmed && await persistRetractionLedger(storageScope))
}

/** Resolve both copies at the highest tier before considering the author. A failed read is not a miss. */
export async function resolveRetainedChatRetraction(
  conversationId: string, record: PendingRetraction, scope: string | null, retained: readonly Message[],
): Promise<{ target?: Message; authoritative: boolean; retainedOnly: boolean } | null> {
  const cached = await messageCache.readChatRetractionTargets(conversationId, record.targetId, scope)
  if (cached === null) return null
  const held = resolveMessageReference(retained, record.targetId, 'archive-first')
  for (const { tier, authoritative } of referenceProbes(record.targetId, 'archive-first')) {
    if (cached?.tier !== tier && held?.tier !== tier) continue
    const cachedTarget = cached?.tier === tier && cached.candidates.find(row => chatMessageAuthor(row, record))
    const heldTarget = held?.tier === tier && held.candidates.find(({ message }) => chatMessageAuthor(message, record))?.message
    return { target: cachedTarget || heldTarget || undefined, authoritative, retainedOnly: !cachedTarget && !!heldTarget }
  }
  return { authoritative: false, retainedOnly: false }
}

/**
 * Apply a retraction whose target is NOT in the resident window, by resolving it
 * against the durable cache.
 *
 * An unresolved reference retains its actor until a cache row arrives, so the
 * write boundary can verify authorship before adopting the retraction.
 */
export async function retractUnresidentChatTarget(
  conversationId: string,
  record: PendingRetraction,
  storageScope: string | null = getStorageScopeJid(),
  held?: {
    sources: Message[]
    onConfirmed: (message: Message) => void
    isCurrent?: () => boolean
    deferHeldWrite?: (target: Message) => boolean
  },
): Promise<PendingRetractionOutcome | 'lookup-unavailable'> {
  const scope: RetractionScope = { kind: 'chat', entityId: conversationId, accountScope: storageScope }
  const resolution = messageCache.isMessageCacheAvailable()
    ? await resolveRetainedChatRetraction(conversationId, record, storageScope, held?.sources ?? [])
    : { target: undefined, authoritative: false, retainedOnly: false }
  if (!resolution || held?.isCurrent?.() === false) return 'lookup-unavailable'
  const { target, authoritative, retainedOnly } = resolution
  if (!target && authoritative) {
    clearPendingRetractionIdentity(scope, record.targetId)
    return 'consumed'
  }
  if (!target) {
    // This alias asks a future cache write to check again; a miss is not authorization.
    notePendingRetractionIdentity(scope, record.targetId, record)
    await messageCache.scrubChatArchiveSignals(conversationId, [record.targetId], storageScope)
    return 'pending'
  }

  // A read-only page can carry the tombstone into its own later cache write.
  if (retainedOnly && held?.deferHeldWrite?.(target)) return 'pending'
  const recoverable = await retractChatMessageInStorage(
    conversationId,
    target,
    { retractedAt: new Date(record.retractedAt) },
    storageScope,
    retainedOnly ? null : record.targetId,
    true,
  )
  // When the cache had no selected target, the saved pending record is enough to replay deletion.
  if (!recoverable) return retainedOnly ? 'pending' : 'unconfirmed'
  held?.onConfirmed(target)
  consumePendingRetractionIdentity(
    scope,
    record.targetId,
    record,
    authoritative
  )
  return 'resolved'
}

/**
 * Room twin of {@link retractUnresidentChatTarget}.
 *
 * The candidate list can hold more than one row — after a nick reassignment an
 * old archive copy and a recent message share room, nick and client id. The
 * XEP-0424 authorship gate picks between them on the occupant-id, exactly as it
 * does for a resident window. The saved rows and the window `held.window` returns
 * once they are read are read together ({@link resolveRoomReference}), and the
 * retraction is applied only when they show one message it names: a resident target
 * is retracted by `held.retract` in that same step. Two of the author's messages
 * answering, or saved rows that cannot be read, leave the record applied to nothing,
 * and so does a window of `undefined`, which means the record is no longer to be
 * applied. A retraction sent to the room is applied only at the archive ID the room
 * gave the message or one of its edits: a row still on its way, on an archive page
 * not yet handed over, is counted by no check and may be the message a client or
 * origin ID names. Only a whisper's retraction, whose rows the room does not archive,
 * is applied below it. A record left pending is taken later only at the room's archive ID: by a
 * replay, or by its target's own cache write. Successful resolution returns the
 * authorized tombstone so callers can reconcile row-dependent state even when the
 * row is outside the loaded window.
 */
export async function retractUnresidentRoomTarget(
  roomJid: string,
  record: PendingRetraction,
  storageScope: string | null = getStorageScopeJid(),
  held: {
    window?: () => readonly RoomMessage[] | undefined
    retract?: (message: RoomMessage) => void
  } = {},
): Promise<'pending' | 'consumed' | 'unconfirmed' | { message: RoomMessage; resident?: true }> {
  const scope: RetractionScope = { kind: 'room', entityId: roomJid, accountScope: storageScope }
  // A moderation names the room's archive ID, which no other message carries, so a cache write of it
  // may take the retraction at once; an occupant's reference may name two messages, so it waits.
  if (record.moderation) notePendingRetractionIdentity(scope, record.targetId, record)
  const saved = await messageCache.getRoomReferenceCandidates(roomJid, record.targetId, storageScope)
  // Read after the saved rows, so a message that joined the window while they were read is counted.
  const resident = held.window ? held.window() : []
  if (!resident || !saved) return 'pending'
  const tiers = new Map(saved.map(entry => [entry.row, entry.tiers]))
  const resolution = resolveRoomReference([
    ...roomReferenceCandidates(resident, record.targetId, 'retraction'),
    ...roomReferenceCandidates(saved.map(entry => entry.row), record.targetId, 'retraction', row => tiers.get(row) ?? []),
  ], { audience: { isPrivate: record.isPrivate }, isAuthor: message => roomRetractionAuthorized(message, record, storageScope) })
  // Below the archive ID, a retraction sent to the room decides nothing: the message whose archive ID
  // it names may not have arrived yet.
  const below = !record.isPrivate && (resolution.rung === undefined || !isRoomArchiveRung('retraction', resolution.rung))
  if (resolution.status !== 'unique' || below) {
    if (resolution.status === 'ambiguous' && !below) {
      consumePendingRetractionIdentity(scope, record.targetId, record, false)
      return 'pending'
    }
    if (resolution.authoritative && !below && !record.moderation) {
      clearPendingRetractionIdentity(scope, record.targetId, record.isPrivate)
      return 'consumed'
    }
    // This alias lets the target's own cache write, still on its way, take the retraction at the
    // archive ID.
    if (!record.moderation) notePendingRetractionIdentity(scope, record.targetId, record)
    return 'pending'
  }
  const target = resolution.row
  const message = { ...target, ...record.moderation, isRetracted: true, retractedAt: target.retractedAt ?? new Date(record.retractedAt) }
  if (resident.includes(target)) {
    held.retract?.(target)
    return { message, resident: true }
  }

  const recoverable = await retractRoomMessageInStorage(
    roomJid,
    target,
    { retractedAt: new Date(record.retractedAt), ...record.moderation },
    storageScope,
    true,
    true,
  )
  if (!recoverable) return 'unconfirmed'
  consumePendingRetractionIdentity(
    scope,
    record.targetId,
    record,
    resolution.authoritative
  )
  return { message }
}
