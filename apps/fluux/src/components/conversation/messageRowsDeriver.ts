import { dateKey, groupMessagesByDate, shouldShowAvatar, type GroupableMessage, type MessageGroup } from './messageGrouping'
import { FlatRowsBuilder, type RowIndex } from './flattenMessageItems'
import type { RenderItem } from './messageListItems'
import { findMessageRowIndex, type MessageRowRef } from '@fluux/sdk'
import { messageRowKey, messageRowKeys, messageRowId } from './messageRowIdentity'

type RowMessage = Parameters<typeof messageRowKey>[0] & GroupableMessage

interface AddedRow<T extends GroupableMessage> { message: T; group: MessageGroup<T>; index: number }

export interface BaseRows<T extends GroupableMessage> {
  deduplicated: T[]
  groups: MessageGroup<T>[]
  rowKeys: Map<T, string>
}

export interface ItemRows<T extends { id: string }> {
  items: RenderItem<T>[]
  indexById: RowIndex
}

export interface ItemOpts {
  firstNewRowId?: string
  showHeader: boolean
  showFooter: boolean
}

/**
 * Derives a message list's rows (deduplicated messages, date groups, mount keys, virtual items and
 * the handle index) and extends them in place when the list grows at its end or a live arrival
 * evicts the oldest room message. Other changes rebuild from scratch.
 *
 * The derived groups, key map and index are extended in place and shared between calls, which is
 * why one deriver serves one list and its results are read only by the render that asked.
 */
export class MessageRowsDeriver<T extends RowMessage> {
  private source: readonly T[] | null = null
  private dedupeKey: ((message: T) => string) | null = null
  private deduplicated: T[] = []
  private seen = new Set<string>()
  private groups: MessageGroup<T>[] = []
  private rowKeys = new Map<T, string>()
  private chatIdCounts = new Map<string, number>()
  /** Rows added to the base since the items last consumed them; null when the items must be rebuilt. */
  private pending: AddedRow<T>[] | null = null

  private builder: FlatRowsBuilder<T> | null = null
  private builderOpts: ItemOpts | null = null
  private all: RenderItem<T>[] = []

  derive(messages: readonly T[], dedupeKey: (message: T) => string): BaseRows<T> {
    if (this.source === messages && this.dedupeKey === dedupeKey) return this.base()
    const previous = this.source
    if (previous && this.dedupeKey === dedupeKey && messages.length >= previous.length && sharesPrefix(messages, previous)) {
      const added: AddedRow<T>[] = []
      let extended = true
      for (let i = previous.length; i < messages.length && extended; i++) {
        extended = this.append(messages[i], added)
      }
      if (extended) {
        if (added.length > 0) {
          this.deduplicated = [...this.deduplicated, ...added.map(row => row.message)]
          this.baseRows = null
        }
        this.source = messages
        if (this.pending) this.pending.push(...added)
        return this.base()
      }
    }
    if (previous && this.dedupeKey === dedupeKey && this.slide(previous, messages)) return this.base()
    this.rebuild(messages, dedupeKey)
    return this.base()
  }

  /** Items for `base`, which must be the rows last returned by {@link derive}. */
  items(base: BaseRows<T>, opts: ItemOpts): ItemRows<T> {
    if (base !== this.baseRows) throw new Error('MessageRowsDeriver.items: base rows are not the latest derivation')
    const reusable = this.builder && this.pending && sameItemOpts(this.builderOpts, opts)
    if (reusable && this.pending!.length === 0) return this.result()
    if (reusable && this.extendItems(this.pending!, opts)) {
      this.pending = []
      return this.result()
    }
    const flat = new FlatRowsBuilder<T>({
      firstNewRowId: opts.firstNewRowId,
      showAvatar: shouldShowAvatar,
      rowKeys: this.rowKeys,
    }, opts.showHeader ? 1 : 0)
    for (const group of this.groups) {
      flat.appendDate(group.date)
      group.messages.forEach((message, i) => flat.appendMessage(message, group, i))
    }
    flat.addAllAliases()
    this.builder = flat
    this.builderOpts = opts
    this.pending = []
    this.syncItems(flat, opts)
    return this.result()
  }

  private syncItems(flat: FlatRowsBuilder<T>, opts: ItemOpts): void {
    this.all = []
    if (opts.showHeader) this.all.push({ kind: 'header', key: '__header' })
    for (const item of flat.items) this.all.push(item)
    if (opts.showFooter) this.all.push(FOOTER)
  }

  private result(): ItemRows<T> {
    return { items: this.all.slice(), indexById: this.builder!.index }
  }

  private baseRows: BaseRows<T> | null = null
  /** Counts rebuilds and slides: rows only grow at the end within one epoch. */
  private epoch = 0
  private readonly rowIndexes = new WeakMap<MessageRowRef, { epoch: number; length: number; index: number }>()

  /**
   * `findMessageRowIndex` over the deduplicated rows. An arrival can only change the answer if it
   * is itself a match, so after the first scan only the rows added since are tested.
   */
  findRowIndex(ref: MessageRowRef): number {
    const rows = this.deduplicated
    const known = this.rowIndexes.get(ref)
    if (known && known.epoch === this.epoch && known.length === rows.length) return known.index
    const index = known && known.epoch === this.epoch && findMessageRowIndex(rows.slice(known.length), ref) === -1
      ? known.index
      : findMessageRowIndex(rows, ref)
    this.rowIndexes.set(ref, { epoch: this.epoch, length: rows.length, index })
    return index
  }

  /** A new `groups` array whenever rows change, so a memo keyed on it still sees the arrival. */
  private base(): BaseRows<T> {
    this.baseRows ??= { deduplicated: this.deduplicated, groups: this.groups.slice(), rowKeys: this.rowKeys }
    return this.baseRows
  }

  private extendItems(added: AddedRow<T>[], opts: ItemOpts): boolean {
    const builder = this.builder!
    if (opts.showFooter) this.all.pop()
    for (const { message, group, index: i } of added) {
      if (i === 0) {
        builder.appendDate(group.date)
        this.all.push(builder.items[builder.items.length - 1])
      }
      if (!builder.appendMessage(message, group, i, true)) return this.abandonItems()
      this.all.push(builder.items[builder.items.length - 1])
    }
    if (opts.showFooter) this.all.push(FOOTER)
    return true
  }

  private abandonItems(): false {
    this.builder = null
    this.pending = null
    return false
  }

  private slide(previous: readonly T[], messages: readonly T[]): boolean {
    if (!this.builder || !this.builderOpts || this.pending?.length !== 0 ||
        messages.length < 2 || messages.length !== previous.length ||
        previous.length !== this.deduplicated.length) return false
    const incoming = messages[messages.length - 1]
    if (incoming.type !== 'groupchat' || !incoming.id || incoming.localRowRef) return false
    // An enriched or edited message has a new object even if its client id is unchanged.
    for (let i = 1; i < previous.length; i++) if (previous[i] !== messages[i - 1]) return false

    const outgoing = previous[0]
    if (!this.builder.dropFirst(outgoing, this.groups[0])) return false
    // Any failure here falls through to a full rebuild, including a duplicate arrival.
    const added: AddedRow<T>[] = []
    if (!this.append(incoming, added) || !added.length) return false
    this.seen.delete(this.dedupeKey!(outgoing))
    this.rowKeys.delete(outgoing)
    this.source = messages
    this.deduplicated = messages.slice()
    this.baseRows = null
    this.epoch++
    this.syncItems(this.builder, this.builderOpts)
    this.pending = added
    return true
  }

  /** Adds one more message to the base rows; `false` when only a rebuild gets the same result. */
  private append(message: T, added: AddedRow<T>[]): boolean {
    if (message.id) {
      const key = this.dedupeKey!(message)
      if (this.seen.has(key)) return true
      this.seen.add(key)
    }
    const date = dateKey(message.timestamp)
    const last = this.groups[this.groups.length - 1]
    if (last && (date < last.date || date === last.date && message.timestamp.getTime() < last.messages[last.messages.length - 1].timestamp.getTime())) {
      return false
    }
    if (message.type === 'chat' && message.id && this.chatIdCounts.has(message.id)) return false
    if (message.type === 'chat' && message.id) this.chatIdCounts.set(message.id, 1)
    const rowKey = message.type === 'chat' ? messageRowId({ id: message.id }) : messageRowKey(message)
    if (rowKey) this.rowKeys.set(message, rowKey)
    let group = last
    if (last && last.date === date) last.messages.push(message)
    else this.groups.push(group = { date, messages: [message] })
    added.push({ message, group: group!, index: group!.messages.length - 1 })
    return true
  }

  private rebuild(messages: readonly T[], dedupeKey: (message: T) => string): void {
    const seen = new Set<string>()
    this.deduplicated = messages.filter((message) => {
      if (!message.id) return true
      const key = dedupeKey(message)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    this.seen = seen
    this.dedupeKey = dedupeKey
    this.groups = groupMessagesByDate(this.deduplicated)
    this.rowKeys = messageRowKeys(this.deduplicated)
    this.chatIdCounts = new Map()
    for (const message of this.deduplicated) {
      if (message.type === 'chat' && message.id) this.chatIdCounts.set(message.id, (this.chatIdCounts.get(message.id) ?? 0) + 1)
    }
    this.source = messages
    this.builder = null
    this.pending = null
    this.baseRows = null
    this.epoch++
  }
}

const FOOTER = { kind: 'footer', key: '__footer' } as const

function sharesPrefix<T>(next: readonly T[], previous: readonly T[]): boolean {
  for (let i = 0; i < previous.length; i++) if (next[i] !== previous[i]) return false
  return true
}

function sameItemOpts(a: ItemOpts | null, b: ItemOpts): boolean {
  return !!a && a.firstNewRowId === b.firstNewRowId && a.showHeader === b.showHeader && a.showFooter === b.showFooter
}
