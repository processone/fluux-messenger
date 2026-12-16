import { chatArchivePair, findMessageRowIndex, messageRowRef, matchesMessageRowAlias, isMessageRow, type MessageRowRef } from '@fluux/sdk'
import type { MessageRowOccurrence } from './scrollPositionModel'
import type { WrapIdentity } from '@/stores/wrappedCodeBlocksStore'

const OCCUPANT_ROW_PREFIX = 'occupant-row:'
const CLIENT_ROW_PREFIX = 'client-row:'
const ARCHIVE_ROW_PREFIX = 'archive-row:'
const CHAT_ARCHIVE_ROW_PREFIX = 'chat-archive-row:'
const ORIGIN_ROW_PREFIX = 'origin-row:'

/**
 * A row handle qualifies a reusable client id with the available identity
 * discriminators. Two occupant-conflicting room copies legitimately share an
 * id, and so do two archive-distinct messages from a sender that re-issued a
 * client id, so the handle qualifies it with the occupant and archive id when
 * available. A direct-chat row without an archive id qualifies by origin id.
 * These display discriminators do not establish authority for moderation.
 *
 * THE OPTIONAL RETURN IS DELIBERATE, NOT AN OVERSIGHT TO BE TIDIED. Messages
 * without a client id are a supported case: a bodiless placeholder can reach the
 * list without one, the message types declare `id` required anyway, and
 * `MessageList.keys.test.tsx` is the contract that proves it — it asserts such a
 * message renders without React key warnings and without being dropped. So this
 * returns undefined for them and each caller states what an id-less row means to
 * it, rather than this function inventing a handle or throwing. Narrowing the
 * return to `string` reintroduces the crash that test catches.
 */
export function messageRowId(message: Omit<Parameters<typeof messageRowRef>[0], 'id'> & { id?: string; type?: 'chat' | 'groupchat' }): string | undefined {
  if (!message.id) return message.id
  // Messages are replaced, never edited in place, so a handle is computed once per object. Without
  // this every held row re-encoded its handle on each render, a cost growing with the conversation.
  const known = rowIdByMessage.get(message)
  if (known !== undefined) return known
  const rowId = computeMessageRowId(message, message.id)
  if (rowId !== undefined) rowIdByMessage.set(message, rowId)
  return rowId
}

const rowIdByMessage = new WeakMap<object, string>()

function computeMessageRowId(message: Parameters<typeof messageRowId>[0], clientId: string): string | undefined {
  const archive = message.type !== 'groupchat' && !message.occupantId && chatArchivePair(message)
  if (archive) return `${CHAT_ARCHIVE_ROW_PREFIX}${JSON.stringify([clientId, archive.by, archive.id])}`
  const { id, occupantId, stanzaId, originId, unconfirmed } = messageRowRef(message.type === 'chat' ? { id: clientId, stanzaId: message.stanzaId, originId: message.originId } : { ...message, id: clientId })
  if (stanzaId) return `${ARCHIVE_ROW_PREFIX}${JSON.stringify([id, occupantId ?? null, stanzaId,
    ...(unconfirmed !== undefined ? [unconfirmed] : [])])}`
  if (occupantId) return `${OCCUPANT_ROW_PREFIX}${JSON.stringify([id, occupantId])}`
  if (originId) return `${ORIGIN_ROW_PREFIX}${JSON.stringify([id, originId])}`
  // An ordinary id that LOOKS like a handle is escaped into the reserved
  // namespace, so encode/decode stays injective for every possible client id.
  return id.startsWith(OCCUPANT_ROW_PREFIX) || id.startsWith(CLIENT_ROW_PREFIX) || id.startsWith(ARCHIVE_ROW_PREFIX) || id.startsWith(ORIGIN_ROW_PREFIX) || id.startsWith(CHAT_ARCHIVE_ROW_PREFIX)
    ? `${CLIENT_ROW_PREFIX}${JSON.stringify(id)}`
    : id
}

/**
 * The per-message deduplication key; {@link messageRowKeys} owns list mount keys.
 *
 * Two first deliveries of a room can share a client id and a nick with no
 * archive id to tell them apart — a reassigned nick, or one occupant's client
 * re-issuing an id (the delivery-channel clause in `docs/MESSAGE_IDENTIFIERS.md`);
 * the SDK holds them as two rows, but they share one handle. The handle stays
 * the addressable name a row is found by; this key adds the receipt instant so
 * React, the virtualizer and the list's dedup keep both. The receipt instant is
 * stable across an archive-stamp merge, which `timestamp` is not.
 */
export function messageRowKey(message: Parameters<typeof messageRowId>[0] & { timestamp?: Date; receivedAt?: Date }): string | undefined {
  const rowId = messageRowId(message)
  if (!rowId || message.type !== 'groupchat' || message.stanzaId) return rowId
  const instant = messageRowReceipt(message)
  return instant ? `${rowId}@${instant}` : rowId
}

export function messageRowReceipt(message: { receivedAt?: Date; timestamp?: Date }): string | undefined {
  const instant = message.receivedAt ?? message.timestamp
  return instant ? String(instant.getTime()) : undefined
}

/**
 * The identity of a message for per-message session UI state (such as a wrapped
 * code block): scoped to the conversation or room, and matched with
 * `wrapIdentityMatches` so it survives archive/origin enrichment.
 *
 * {@link messageRowId} is unsuitable: it is unscoped and changes when an archive
 * id qualifies the handle. This keeps the discriminators that separate messages
 * (conversation, client id, author, receipt instant for rooms, and the origin,
 * occupant and archive ids once known) without letting a later-learned id make
 * a message look different from itself.
 */
export function messageWrapIdentity(message: { id?: string; type?: 'chat' | 'groupchat'; conversationId?: string; roomJid?: string; from?: string; originId?: string; occupantId?: string; stanzaId?: string; timestamp?: Date; receivedAt?: Date }): WrapIdentity | undefined {
  if (!message.id) return undefined
  return {
    scope: message.roomJid ?? message.conversationId ?? null,
    id: message.id,
    from: message.from ?? null,
    instant: message.type === 'groupchat' ? (message.receivedAt ?? message.timestamp)?.getTime() ?? null : null,
    ...(message.originId ? { originId: message.originId } : {}),
    ...(message.occupantId ? { occupantId: message.occupantId } : {}),
    ...(message.stanzaId ? { stanzaId: message.stanzaId } : {}),
  }
}

/**
 * The keys one rendered list mounts its rows under, by message.
 *
 * A direct-chat row keys on its client id while no other row in the list shares
 * it, so an archive backfill that qualifies its handle keeps the mounted row and
 * its measured height. Rows that do share one — archive-distinct messages from a
 * sender that re-issued a client id — key on their handles. Every other row
 * keys on {@link messageRowKey}; an id-less row has no entry.
 */
export function messageRowKeys<T extends Parameters<typeof messageRowKey>[0] & { id?: string }>(messages: readonly T[]): Map<T, string> {
  const clientIdCounts = new Map<string, number>()
  for (const message of messages) {
    if (message.type === 'chat' && message.id) clientIdCounts.set(message.id, (clientIdCounts.get(message.id) ?? 0) + 1)
  }
  const keys = new Map<T, string>()
  for (const message of messages) {
    const shared = message.type === 'chat' && !!message.id && clientIdCounts.get(message.id)! > 1
    const key = message.type === 'chat' && !shared ? messageRowId({ id: message.id }) : messageRowKey(message)
    if (key) keys.set(message, key)
  }
  return keys
}

/**
 * Decode a presentation handle, retaining every row discriminator.
 *
 * Inputs must come from {@link messageRowId} or {@link messageTargetRowId}:
 * an opaque client ID may itself look like an encoded handle. SDK callbacks
 * receive the decoded `MessageRowRef`, never the presentation string.
 */
export function messageRowRefFromRowId(rowId: string): MessageRowRef {
  if (rowId.startsWith(CHAT_ARCHIVE_ROW_PREFIX)) {
    try {
      const parsed: unknown = JSON.parse(rowId.slice(CHAT_ARCHIVE_ROW_PREFIX.length))
      if (Array.isArray(parsed) && parsed.length === 3 && parsed.every(value => typeof value === 'string')) {
        return { id: parsed[0], ownArchiveBy: parsed[1], ownArchiveId: parsed[2] }
      }
    } catch {
      return { id: rowId }
    }
    return { id: rowId }
  }
  if (rowId.startsWith(ORIGIN_ROW_PREFIX)) {
    try {
      const parsed: unknown = JSON.parse(rowId.slice(ORIGIN_ROW_PREFIX.length))
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return { id: parsed[0], originId: parsed[1] }
      }
    } catch {
      return { id: rowId }
    }
    return { id: rowId }
  }
  if (rowId.startsWith(ARCHIVE_ROW_PREFIX)) {
    try {
      const parsed: unknown = JSON.parse(rowId.slice(ARCHIVE_ROW_PREFIX.length))
      if (Array.isArray(parsed) && (parsed.length === 3 || parsed.length === 4 && typeof parsed[3] === 'boolean') && typeof parsed[0] === 'string' &&
        (parsed[1] === null || typeof parsed[1] === 'string') && typeof parsed[2] === 'string') {
        return { id: parsed[0], ...(parsed[1] ? { occupantId: parsed[1] } : {}), stanzaId: parsed[2],
          ...(parsed.length === 4 ? { unconfirmed: parsed[3] } : {}) }
      }
    } catch {
      return { id: rowId }
    }
    return { id: rowId }
  }
  if (rowId.startsWith(CLIENT_ROW_PREFIX)) {
    try {
      const parsed: unknown = JSON.parse(rowId.slice(CLIENT_ROW_PREFIX.length))
      if (typeof parsed === 'string') return { id: parsed }
    } catch {
      return { id: rowId }
    }
    return { id: rowId }
  }
  if (!rowId.startsWith(OCCUPANT_ROW_PREFIX)) return { id: rowId }
  try {
    const parsed: unknown = JSON.parse(rowId.slice(OCCUPANT_ROW_PREFIX.length))
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return { id: parsed[0], occupantId: parsed[1] }
    }
  } catch {
    return { id: rowId }
  }
  return { id: rowId }
}

/**
 * Where the row a presentation handle names now sits in `messages`, or -1 once it left them.
 *
 * A handle is a name taken at one moment, not a durable identity: an archive id backfilled later
 * (a backward page can carry the row it was paged from) or a reflected local echo renames the
 * row. This resolves the handle the way every other row lookup does, through
 * `findMessageRowIndex` and the row's local alias, so the renamed row is still found.
 */
export function findResidentRowIndex(
  messages: readonly Parameters<typeof findMessageRowIndex>[0][number][],
  rowId: string,
): number {
  return findMessageRowIndex(messages, messageRowRefFromRowId(rowId))
}

export function messageTargetRowId(target: string | MessageRowRef): string {
  return messageRowId(typeof target === 'string' ? { id: target } : target)!
}

/**
 * A CSS string literal holding `value`. Quotes, backslashes and line breaks use
 * hex escapes rather than `\"`: both are valid CSS, but jsdom's selector engine
 * rejects a `\"` inside a quoted attribute value, and every archive row handle
 * contains one.
 */
function cssString(value: string): string {
  return `"${value.replace(/["\\\n\r\f]/g, char => `\\${char.charCodeAt(0).toString(16)} `)}"`
}

/** Mount keys distinguish room occurrences that legitimately share a presentation handle. */
export function findMessageRowByKey(root: ParentNode, key: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-message-row-key=${cssString(key)}]`)
}

export function captureMessageRowOccurrence(row: HTMLElement): MessageRowOccurrence | undefined {
  const rowId = readMessageRowId(row)
  const { messageFrom: from, messageReceivedAt: receivedAt } = row.dataset
  return rowId && from && receivedAt ? { rowId, from, receivedAt } : undefined
}

export function findMessageRowOccurrence(root: ParentNode, key: string, occurrence?: MessageRowOccurrence): HTMLElement | null {
  const exact = findMessageRowByKey(root, key)
  if (exact || !occurrence) return exact
  const ref = messageRowRefFromRowId(occurrence.rowId)
  const matches = (row: HTMLElement) => {
    const rowId = readMessageRowId(row)
    if (!rowId || row.dataset.messageReceivedAt !== occurrence.receivedAt) return false
    const refFromDom = messageRowRefFromRowId(rowId)
    const candidate = { ...refFromDom, stanzaId: refFromDom.stanzaId ?? row.dataset.stanzaId }
    const alias = row.dataset.messageRowAlias ? messageRowRefFromRowId(row.dataset.messageRowAlias) : undefined
    const qualifiedIdentity = ref.occupantId && candidate.occupantId === ref.occupantId ||
      ref.stanzaId && candidate.stanzaId === ref.stanzaId ||
      chatArchivePair(ref) && isMessageRow(candidate, ref) ||
      matchesMessageRowAlias(alias, ref) && !!(ref.occupantId || ref.stanzaId || ref.originId)
    if (row.dataset.messageFrom !== occurrence.from && !qualifiedIdentity) return false
    return isMessageRow({ ...candidate, originId: candidate.originId ?? row.dataset.originId, localRowRef: alias }, ref)
  }
  // Archive enrichment can rename a mount key; receipt and qualified aliases must still name one occurrence.
  const candidates = messageRowElements(root).filter(matches)
  return candidates.length === 1 ? candidates[0] : null
}

/** Accepts a presentation handle; normalize literal IDs with {@link messageTargetRowId} first. */
export function findMessageRowElement(root: ParentNode, rowId: string): HTMLElement | null {
  const quoted = cssString(rowId)
  const exact = root.querySelector<HTMLElement>(`[data-message-row-id=${quoted}]`)
  if (exact) return exact
  const ref = messageRowRefFromRowId(rowId)
  if (chatArchivePair(ref)) return null
  const confirmed = root.querySelector<HTMLElement>(`[data-message-row-alias=${quoted}]`)
  if (confirmed) return confirmed
  if (!ref.occupantId && !ref.stanzaId && !ref.originId) return root.querySelector<HTMLElement>(`[data-message-id=${cssString(ref.id)}]`)
  const legacyAlias = Array.from(root.querySelectorAll<HTMLElement>('[data-message-row-alias]')).find(element =>
    matchesMessageRowAlias(messageRowRefFromRowId(element.dataset.messageRowAlias!), ref))
  if (legacyAlias) return legacyAlias
  // Saved handles without an archive id still resolve after normal backfill.
  return Array.from(root.querySelectorAll<HTMLElement>('[data-message-row-id]')).find(element => {
    const candidate = messageRowRefFromRowId(element.dataset.messageRowId!)
    return candidate.id === ref.id && candidate.occupantId === ref.occupantId &&
      (!ref.stanzaId || (candidate.stanzaId ?? element.dataset.stanzaId) === ref.stanzaId) &&
      (!ref.originId || (candidate.originId ?? element.dataset.originId) === ref.originId)
  }) ?? null
}

export function messageRowElements(root: ParentNode): HTMLElement[] {
  const identified = root.querySelectorAll<HTMLElement>('[data-message-row-id]')
  return identified.length > 0
    ? Array.from(identified)
    : Array.from(root.querySelectorAll<HTMLElement>('[data-message-id]'))
}

export function readMessageRowId(element: HTMLElement): string | undefined {
  return element.dataset.messageRowId || element.dataset.messageId
}

/**
 * The handle of the lowest row overlapping a scroll container's viewport, or null when no row is
 * mounted there. Rows are read in document order, so the last overlapping one is the lowest.
 */
export function lastVisibleRowId(container: HTMLElement | null): string | null {
  if (!container) return null
  const containerRect = container.getBoundingClientRect()
  const rows = messageRowElements(container)
  for (let i = rows.length - 1; i >= 0; i--) {
    const rect = rows[i].getBoundingClientRect()
    if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) {
      return readMessageRowId(rows[i]) ?? null
    }
  }
  return null
}
