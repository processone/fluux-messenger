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
import { canonicalReference, chatArchiveConflict, chatArchivePair, chatMessageAuthor, correctionReferences, referenceProbes, resolveMessageReference, roomMessageAuthor } from '../../utils/messageIdentity'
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

/** Room twin of {@link retractChatMessageInStorage}. */
export async function retractRoomMessageInStorage(
  roomJid: string,
  message: RoomMessage,
  updates: Partial<RoomMessage> = {},
  storageScope: string | null = getStorageScopeJid(),
  requireRecoverable = false,
): Promise<boolean> {
  // See the chat twin: `updates` may carry XEP-0425 moderator fields.
  const retractedAt = message.retractedAt ?? updates.retractedAt ?? new Date()
  const scope: RetractionScope = { kind: 'room', entityId: roomJid, accountScope: storageScope }
  noteRetractedIdentity(scope, roomRetractionAliases(message), message, retractedAt.getTime(), moderationMetadata({ ...message, ...updates }))
  const actor = { actorJid: message.from, actorOccupantId: message.occupantId }
  const copies = (await messageCache.findMessageCopies(
    'room', roomJid,
    message,
    storageScope
  )).filter((copy) => roomMessageAuthor(copy.message, actor))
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
    if (requireRecoverable) {
      if (await messageCache.updateMessageWithResult(...args) === 'failed') cacheConfirmed = false
    } else await messageCache.updateMessage(...args)
    redactSavedCopy(buildSavedMessage({ ...target.message, isRetracted: true }, connectionStore.getState().jid ?? ''))
    removeRetractedSearchCopy(target.message, storageScope, { identityKeys: target.identityKeys, ids: target.ids })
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
 * does for a resident window. Cache resolution returns only the highest matching
 * identity tier. Successful resolution returns the authorized tombstone so callers
 * can reconcile row-dependent state even when the row is outside the loaded window.
 */
export async function retractUnresidentRoomTarget(
  roomJid: string,
  record: PendingRetraction,
  storageScope: string | null = getStorageScopeJid(),
): Promise<'pending' | 'consumed' | 'unconfirmed' | { message: RoomMessage }> {
  const scope: RetractionScope = { kind: 'room', entityId: roomJid, accountScope: storageScope }
  notePendingRetractionIdentity(scope, record.targetId, record)

  const resolution = await messageCache.findRetractionTargets(
    'room', roomJid,
    record.targetId,
    storageScope
  )
  const target = resolution?.candidates.find((message) =>
    roomRetractionAuthorized(message, record, storageScope)
  )
  if (!target && resolution?.authoritative && !record.moderation) {
    clearPendingRetractionIdentity(scope, record.targetId)
    return 'consumed'
  }
  if (!target) return 'pending'

  const recoverable = await retractRoomMessageInStorage(
    roomJid,
    target,
    { retractedAt: new Date(record.retractedAt), ...record.moderation },
    storageScope,
    true,
  )
  if (!recoverable) return 'unconfirmed'
  consumePendingRetractionIdentity(
    scope,
    record.targetId,
    record,
    resolution?.authoritative ?? false
  )
  return {
    message: { ...target, ...record.moderation, isRetracted: true, retractedAt: target.retractedAt ?? new Date(record.retractedAt) },
  }
}
