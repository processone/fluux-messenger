import type { MessageRowRef } from '@fluux/sdk'
import type { MessageListItem } from './messageVirtualizer'
import { messageRowId, messageRowKey } from './messageRowIdentity'

/** Structural input shape — `MessageGroup<Message>[]` from messageGrouping.ts is
 *  assignable to this, without inheriting its `GroupableMessage` constraint. */
export interface FlattenGroup<T> {
  date: string
  messages: T[]
}

export interface FlattenOpts<T> {
  /** The divider's ROW handle — the row id recorded in `indexById`, not the item `key`. */
  firstNewRowId?: string
  showAvatar: (groupMessages: T[], index: number) => boolean
  /** The list's row keys (`messageRowKeys`); a row without one keys on `messageRowKey`. */
  rowKeys?: ReadonlyMap<T, string>
}

/**
 * Flatten date-grouped messages into a single linear index the virtualizer can window:
 * one `date` item per group followed by its `message` items. Each item carries a stable
 * `key` (the row's presentation key, or `date:<date>`) so the virtualizer's measurement
 * cache follows the message across MAM prepend (which shifts every index). Also returns a
 * presentation-key and row-handle → flat-index map for measurements and offsets;
 * two rows sharing a handle (two first deliveries with a reused client id, see
 * `messageRowKey`) resolve to the earliest, as every other handle lookup does.
 */
type FlattenMessage = { type?: 'chat' | 'groupchat'; id: string; occupantId?: string; stanzaId?: string; originId?: string; localRowRef?: MessageRowRef; timestamp?: Date; receivedAt?: Date }

// Messages are replaced on identity enrichment. Cache the handles derived from
// temporary references on the immutable message, never on a reusable client id.
// The presentation key, position and precedence of competing claims depend on the window.
const handlesByMessage = new WeakMap<FlattenMessage, readonly string[]>()

function additionalHandles(message: FlattenMessage): readonly string[] {
  const cached = handlesByMessage.get(message)
  if (cached) return cached

  const claims: string[] = []
  const clientRowId = messageRowId({ id: message.id })
  if (clientRowId) claims.push(clientRowId)
  if (message.type !== 'chat' && message.stanzaId) {
    for (const stanzaId of [undefined, message.stanzaId]) {
      const previousRowId = messageRowId({ id: message.id, occupantId: message.occupantId, stanzaId })
      if (previousRowId) claims.push(previousRowId)
    }
  }
  handlesByMessage.set(message, claims)
  return claims
}

export type RowIndex = Pick<ReadonlyMap<string, number>, 'get' | 'size'> & Iterable<[string, number]>

// Store positions in the original coordinate space so a head eviction never
// needs to rewrite every retained handle. A new view invalidates memoized lookups.
function shiftedIndex(positions: ReadonlyMap<string, number>, shift: number): RowIndex {
  return {
    get size() { return positions.size },
    get(id) {
      const position = positions.get(id)
      return position === undefined ? undefined : position - shift
    },
    *[Symbol.iterator]() {
      for (const [id, position] of positions) yield [id, position - shift] as [string, number]
    },
  }
}

/**
 * The flat item list and handle index, built one row at a time so a live arrival at the end of the
 * list adds its row without visiting the others. `flattenMessageItems` is this builder run over
 * every group, so both paths share the keying rules.
 *
 * Handles are claimed first-come within a pass, and alias handles (origin ids, local row refs)
 * only fill what no row's own handle claimed, so a late row whose own handle equals an earlier
 * row's alias would win in a full build. {@link FlatRowsBuilder.appendMessage} reports that case
 * instead of resolving it, and the caller rebuilds.
 */
export class FlatRowsBuilder<T extends FlattenMessage> {
  readonly items: MessageListItem<T>[] = []
  readonly indexById = new Map<string, number>()
  index: RowIndex = this.indexById
  private shifted = 0
  private uniqueRoomRows = true
  private firstNewAssigned = false
  private readonly aliasKeys = new Set<string>()

  constructor(private readonly opts: FlattenOpts<T>, private readonly indexOffset = 0) {}

  appendDate(date: string): void {
    this.items.push({ kind: 'date', key: `date:${date}`, date })
  }

  /** Adds one message row; `false` (nothing added) when a full build would index it differently. */
  appendMessage(message: T, group: { date: string; messages: T[] }, i: number, aliasesNow = false): boolean {
    const { items, indexById, opts } = this
    // An id-less message still needs a stable, unique item key; mirror the
    // positional fallback the row rendering already uses.
    const rowId = messageRowId(message) ?? `pos:${group.date}:${i}`
    const key = opts.rowKeys?.get(message) ?? messageRowKey(message) ?? rowId
    const at = items.length + this.indexOffset + this.shifted
    const claims: string[] = [key, rowId]
    for (const handle of additionalHandles(message)) claims.push(handle)

    if (aliasesNow && claims.some(claim => this.aliasKeys.has(claim))) return false
    // A competing claim or alias could become the new winner on eviction.
    if (message.type !== 'groupchat' || !message.id || message.localRowRef) this.uniqueRoomRows = false
    for (const claim of claims) {
      const owner = indexById.get(claim)
      if (owner === undefined) indexById.set(claim, at)
      else if (owner !== at) this.uniqueRoomRows = false
    }
    const isFirstNew = !this.firstNewAssigned && opts.firstNewRowId !== undefined && rowId === opts.firstNewRowId
    if (isFirstNew) this.firstNewAssigned = true
    items.push({
      kind: 'message',
      key,
      message,
      showAvatar: opts.showAvatar(group.messages, i),
      isFirstNew,
      indexInGroup: i,
      groupMessages: group.messages,
    })
    if (aliasesNow) this.addAliases(items[items.length - 1] as MessageItem<T>, at)
    return true
  }

  /** Remove one unambiguous row, keeping its date separator and the remaining days. */
  dropFirst(message: T, group: FlattenGroup<T>): boolean {
    const first = this.items[1]
    if (!this.uniqueRoomRows || first?.kind !== 'message' || first.message !== message ||
        first.isFirstNew || group.messages.length < 2) return false

    this.indexById.delete(first.key)
    this.indexById.delete(messageRowId(message)!)
    for (const handle of additionalHandles(message)) this.indexById.delete(handle)
    this.index = shiftedIndex(this.indexById, ++this.shifted)
    this.items.splice(1, 1)
    group.messages = group.messages.slice(1)
    // Only the first survivor has a different predecessor. Replace items so
    // previously returned rows keep their original group and position.
    for (let i = 0; i < group.messages.length; i++) {
      const item = this.items[i + 1] as MessageItem<T>
      this.items[i + 1] = {
        ...item, groupMessages: group.messages, indexInGroup: i,
        showAvatar: i === 0 ? this.opts.showAvatar(group.messages, i) : item.showAvatar,
      }
    }
    return true
  }

  /** Alias handles of every row, after all rows' own handles are claimed (the full-build order). */
  addAllAliases(): void {
    this.items.forEach((item, index) => {
      if (item.kind === 'message') this.addAliases(item, index + this.indexOffset + this.shifted)
    })
  }

  private addAliases(item: MessageItem<T>, index: number): void {
    const { indexById } = this
    const claim = (alias: string | undefined) => {
      if (!alias || indexById.has(alias)) return
      indexById.set(alias, index)
      this.aliasKeys.add(alias)
    }
    if (item.message.type === 'chat' && item.message.originId) {
      claim(messageRowId({ id: item.message.id, originId: item.message.originId }))
    }
    if (item.message.type === 'chat' || !item.message.localRowRef) return
    for (const ref of [item.message.localRowRef, { ...item.message.localRowRef, unconfirmed: undefined }]) {
      claim(messageRowId(ref))
    }
  }
}

type MessageItem<T extends { id: string }> = Extract<MessageListItem<T>, { kind: 'message' }>

export function flattenMessageItems<T extends FlattenMessage>(
  groups: FlattenGroup<T>[],
  opts: FlattenOpts<T>,
): { items: MessageListItem<T>[]; indexById: Map<string, number> } {
  const builder = new FlatRowsBuilder<T>(opts)
  for (const group of groups) {
    builder.appendDate(group.date)
    group.messages.forEach((message, i) => builder.appendMessage(message, group, i))
  }
  builder.addAllAliases()
  return { items: builder.items, indexById: builder.indexById }
}
