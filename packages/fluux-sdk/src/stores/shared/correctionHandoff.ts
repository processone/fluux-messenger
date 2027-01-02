import type { RoomMessage } from '../../core/types/room'
import type { SDKEvents } from '../../core/types/sdk-events'
import { roomStanzaIdsMergeable } from '../../utils/roomStanzaId'
import { getCorrectionStanzaIds, resolveCorrectionUpdates, type StoredMessage, type StoredRoomMessage } from '../../core/types/message-internal'
import { archiveIdentityConflict, chatArchiveConflict, CHAT_SCOPE, chatMessageAuthor, identityKeys, mergedChatRetractionMask, roomMessageAuthor, roomScope, sameLogicalMessage } from '../../utils/messageIdentity'
import { reconcileHistoryMessages, roomCorrectionRefreshUnnecessary } from '../../utils/messageCache'
import { getStorageScopeJid } from '../../utils/storageScope'
import { moderationMetadata } from '../../utils/moderation'

export type Row = StoredMessage | StoredRoomMessage

export function matchesCorrectionTarget(held: Row, incoming: Row): boolean {
  if (held.type !== incoming.type || (held.type === 'chat' ? chatArchiveConflict : archiveIdentityConflict)(held, incoming)) return false
  const actor = { actorJid: incoming.from, actorOccupantId: incoming.type === 'groupchat' ? incoming.occupantId : undefined }
  if (held.type === 'chat' && incoming.type === 'chat') {
    return held.conversationId === incoming.conversationId && chatMessageAuthor(held, actor) && sameLogicalMessage(CHAT_SCOPE, held, incoming)
  }
  return held.type === 'groupchat' && incoming.type === 'groupchat' && held.roomJid === incoming.roomJid &&
    roomStanzaIdsMergeable(held, incoming) && roomMessageAuthor(held, actor) && sameLogicalMessage(roomScope(held.roomJid), held, incoming)
}

export function reconcileCorrectionHandoff<T extends Row>(held: T | undefined, incoming: T, scope: string | null): T | undefined {
  if (!held || !matchesCorrectionTarget(held, incoming)) return undefined
  const updates = resolveCorrectionUpdates(held, {
    body: incoming.body,
    references: incoming.references,
    forwarded: incoming.forwarded,
    isEdited: incoming.isEdited,
    originalBody: incoming.originalBody,
    attachment: incoming.attachment,
    encryptedPayload: incoming.encryptedPayload,
    contentAvailability: incoming.contentAvailability,
    unsupportedEncryption: incoming.unsupportedEncryption,
    securityContext: incoming.securityContext,
    correctionTimestamp: incoming.correctionTimestamp,
    correctionTimestampSource: incoming.correctionTimestampSource,
    correctionRevision: incoming.correctionRevision,
    correctionAlternatives: incoming.correctionAlternatives,
    correctionStanzaIds: incoming.correctionStanzaIds,
    correctionHandoff: incoming.correctionHandoff,
    contentRecovery: incoming.contentRecovery,
    liveCorrection: incoming.liveCorrection,
  }, scope)
  const result = {
    ...held,
    ...updates,
    ...(incoming.isRetracted && {
      isRetracted: true,
      retractedAt: held.retractedAt ?? incoming.retractedAt,
      ...moderationMetadata(incoming),
    }),
  }
  if (result.type === 'chat' && held.type === 'chat' && incoming.type === 'chat') {
    result.retractionMaskOnly = mergedChatRetractionMask(result, held, incoming)
  }
  return result.isRetracted ? {
    ...result, body: '', references: undefined, forwarded: undefined, originalBody: undefined, attachment: undefined,
    linkPreview: undefined, poll: undefined, pollClosed: undefined,
    encryptedPayload: undefined, contentAvailability: undefined, unsupportedEncryption: undefined, correctionAlternatives: undefined,
  } : result
}

/** Reconcile duplicate cache rows without replacing resident reactions or message identity. */
export function reconcileCachedCorrections<T extends Row>(resident: T[], cached: readonly T[], scope: string | null): T[] {
  let messages = resident
  let byIdentity: Map<string, number[]> | undefined
  for (const incoming of cached) {
    if (!incoming.isEdited && !incoming.isRetracted && !incoming.correctionStanzaIds?.length) continue
    if (!byIdentity) {
      byIdentity = new Map()
      // Handoffs preserve resident identity; this index stays valid as content changes.
      for (const [index, row] of resident.entries()) {
        for (const key of identityKeys(row.type === 'chat' ? CHAT_SCOPE : roomScope(row.roomJid), row)) {
          const bucket = byIdentity.get(key)
          if (bucket) bucket.push(index)
          else byIdentity.set(key, [index])
        }
      }
    }
    const candidates = new Set<number>()
    for (const key of identityKeys(incoming.type === 'chat' ? CHAT_SCOPE : roomScope(incoming.roomJid), incoming)) {
      for (const index of byIdentity.get(key) ?? []) candidates.add(index)
    }
    for (const index of [...candidates].sort((a, b) => a - b)) {
      const held = messages[index]
      const updated = reconcileCorrectionHandoff(held, incoming, scope)
      if (!updated) continue
      const next = updated
      // Metadata unions can allocate equivalent arrays; unchanged hydration keeps row references.
      const unchanged = (Object.keys(next) as (keyof T)[]).every(key =>
        key === 'correctionRevision' || key === 'correctionStanzaIds' || key === 'correctionAlternatives'
          ? JSON.stringify(next[key]) === JSON.stringify(held[key])
          : next[key] === held[key]
      )
      if (unchanged) continue
      if (messages === resident) messages = [...resident]
      messages[index] = next
    }
  }
  return messages
}

export async function refreshCachedCorrections<T extends Row>(
  cached: T[], isCurrent: () => boolean, latestRoomJid?: string,
): Promise<T[]> {
  if (!cached.length || !isCurrent()) return []
  const scope = getStorageScopeJid()
  if (latestRoomJid && cached[0].type === 'groupchat') {
    const clean = await roomCorrectionRefreshUnnecessary(cached as StoredRoomMessage[], latestRoomJid, scope)
    if (!isCurrent()) return []
    if (clean) return cached
  }
  const refreshed = cached[0].type === 'chat'
    ? await reconcileHistoryMessages('chat', cached as StoredMessage[], () => [], scope)
    : await reconcileHistoryMessages('room', cached as StoredRoomMessage[], () => [], scope)
  return isCurrent() ? reconcileCachedCorrections(cached, refreshed as T[], scope) : []
}

/** Whether `reference` is the room archive's ID for the message or for one of its edits, which no other message carries. */
export function namesRoomArchiveId(message: RoomMessage, reference: string): boolean {
  return message.stanzaId === reference || getCorrectionStanzaIds(message)?.includes(reference) === true
}

/** Project onto a detached quote only after the reader resolves the canonical target. */
export function applyRoomMessagePreviewUpdate(
  message: RoomMessage,
  event: SDKEvents['room:message-updated'] | SDKEvents['room:retraction-pending'],
  account: string,
  canonicalTarget: RoomMessage,
): RoomMessage {
  if (message.isRetracted || event.roomJid !== message.roomJid) return message
  if (!matchesCorrectionTarget(message, canonicalTarget)) return message
  if (!('updates' in event) && !!event.isPrivate !== !!message.isPrivate) return message
  const actor = 'updates' in event ? event.correctionActor
    : { actorJid: event.actorJid, actorOccupantId: event.actorOccupantId }
  if (actor && !roomMessageAuthor(message, actor)) return message
  const updates = 'updates' in event ? event.updates : { isRetracted: true }
  return reconcileCorrectionHandoff(message, { ...message, ...updates }, account) ?? message
}
