import { describe, it, expect, vi } from 'vitest'
import { FlatRowsBuilder, flattenMessageItems } from './flattenMessageItems'
import * as identity from './messageRowIdentity'
import { messageRowId } from './messageRowIdentity'

const groups = [
  { date: '2026-06-22', messages: [{ id: 'a' }, { id: 'b' }] },
  { date: '2026-06-23', messages: [{ id: 'c' }] },
]

describe('flattenMessageItems', () => {
  it('reuses unchanged handles across a window slide but assigns fresh positions and presentation keys', () => {
    const first = { id: 'same', occupantId: 'peer', stanzaId: 'first' }
    const kept = { ...first, stanzaId: 'second' }
    const occupant = messageRowId({ id: kept.id, occupantId: kept.occupantId })!
    const before = flattenMessageItems([{ date: 'day', messages: [first, kept] }], {
      showAvatar: () => true, rowKeys: new Map([[kept, 'old-key']]),
    })
    expect(before.indexById.get(occupant)).toBe(1)
    expect(before.indexById.get('old-key')).toBe(2)

    const encode = vi.spyOn(identity, 'messageRowId')
    try {
      const after = flattenMessageItems([{ date: 'day', messages: [kept] }], {
        showAvatar: () => true, rowKeys: new Map([[kept, 'new-key']]),
      })
      // Reusing the message must not construct fresh client or archive references.
      expect(encode.mock.calls.filter(([ref]) => ref !== kept)).toHaveLength(0)
      expect(after.indexById.get('new-key')).toBe(1)
      expect(after.indexById.has('old-key')).toBe(false)
      expect(after.indexById.has(messageRowId(first)!)).toBe(false)
      for (const handle of ['same', occupant, messageRowId(kept)!]) expect(after.indexById.get(handle)).toBe(1)
    } finally {
      encode.mockRestore()
    }
  })

  it('recomputes handles when archive enrichment replaces a message with the same client id', () => {
    const local = { id: 'archive-row:literal', occupantId: 'author' }
    const archived = { ...local, stanzaId: 'confirmed' }
    const options = { showAvatar: () => true }
    const before = flattenMessageItems([{ date: 'day', messages: [local] }], options)
    const after = flattenMessageItems([{ date: 'day', messages: [archived] }], options)
    expect(before.indexById.has(messageRowId(archived)!)).toBe(false)
    expect(after.indexById.get(messageRowId(archived)!)).toBe(1)
    expect(after.indexById.get(messageRowId(local)!)).toBe(1)
    expect(after.indexById.get(messageRowId({ id: local.id })!)).toBe(1)
    expect(after.indexById.has(local.id)).toBe(false)
  })

  it('gives a cached occupant handle priority over an earlier local alias on rebuild', () => {
    const localRowRef = { id: 'shared', occupantId: 'peer' }
    const earlier = { id: 'other', stanzaId: 'one', localRowRef }
    const owner = { ...localRowRef, stanzaId: 'two' }
    const group = { date: 'day', messages: [earlier, owner] }
    const options = { showAvatar: () => true }
    const handle = messageRowId(localRowRef)!
    expect(flattenMessageItems([group], options).indexById.get(handle)).toBe(2)

    const builder = new FlatRowsBuilder<typeof group.messages[number]>(options)
    builder.appendDate(group.date)
    expect(builder.appendMessage(earlier, group, 0, true)).toBe(true)
    expect(builder.indexById.get(handle)).toBe(1)
    expect(builder.appendMessage(owner, group, 1, true)).toBe(false)
    expect(flattenMessageItems([group], options).indexById.get(handle)).toBe(2)
  })

  it('resolves a saved occupant handle after archive backfill while keeping exact archive rows distinct', () => {
    const original = { id: 'shared', occupantId: 'peer' }
    const first = { ...original, stanzaId: 'first' }
    const second = { ...original, stanzaId: 'second' }
    const { indexById } = flattenMessageItems([{ date: '2026-06-24', messages: [first, second] }], { showAvatar: () => true })
    expect(indexById.get(messageRowId(original)!)).toBe(1)
    expect(indexById.get(messageRowId(first)!)).toBe(1)
    expect(indexById.get(messageRowId(second)!)).toBe(2)
  })

  it('emits a date item before each group, then one message item per message, in order', () => {
    const { items } = flattenMessageItems(groups, { showAvatar: () => true })
    expect(items.map(i => i.kind)).toEqual(['date', 'message', 'message', 'date', 'message'])
    expect(items.filter(i => i.kind === 'message').map(i => (i as { message: { id: string } }).message.id)).toEqual(['a', 'b', 'c'])
  })

  it('gives every item a unique stable key (message keys are the message id)', () => {
    const { items } = flattenMessageItems(groups, { showAvatar: () => true })
    const keys = items.map(i => i.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(items.find(i => i.kind === 'message' && (i as { message: { id: string } }).message.id === 'b')!.key).toBe('b')
  })

  it('maps message id → flat index for offset lookups', () => {
    const { indexById } = flattenMessageItems(groups, { showAvatar: () => true })
    expect(indexById.get('a')).toBe(1) // index 0 is the first date item
    expect(indexById.get('c')).toBe(4)
  })

  it('flags the first-new-message row only', () => {
    const { items } = flattenMessageItems(groups, { showAvatar: () => true, firstNewRowId: 'b' })
    const flagged = items.filter(i => i.kind === 'message' && (i as { isFirstNew: boolean }).isFirstNew)
    expect(flagged).toHaveLength(1)
    expect((flagged[0] as { message: { id: string } }).message.id).toBe('b')
  })

  it('carries per-group index and the group message array on each message item', () => {
    const { items } = flattenMessageItems(groups, { showAvatar: () => true })
    const messageItems = items.filter(i => i.kind === 'message') as Array<{ indexInGroup: number; groupMessages: { id: string }[] }>
    expect(messageItems.map(i => i.indexInGroup)).toEqual([0, 1, 0]) // a,b in group 1; c in group 2
    expect(messageItems[0].groupMessages.map(m => m.id)).toEqual(['a', 'b'])
    expect(messageItems[2].groupMessages.map(m => m.id)).toEqual(['c'])
  })

  it('keys occupant-conflicting rows separately while keeping client-id lookup', () => {
    const colliding = [{
      date: '2026-06-24',
      messages: [
        { id: 'shared', occupantId: 'occupant-a' },
        { id: 'shared', occupantId: 'occupant-b' },
      ],
    }]

    const { items, indexById } = flattenMessageItems(colliding, { showAvatar: () => true })
    const messageItems = items.filter((item) => item.kind === 'message')
    expect(new Set(messageItems.map((item) => item.key)).size).toBe(2)
    expect(indexById.get('shared')).toBe(1)
    expect(messageItems.map((item) => indexById.get(item.key))).toEqual([1, 2])
  })

  // Two first deliveries with a reused client id and neither an occupant id nor
  // an archive id share one handle (docs/MESSAGE_IDENTIFIERS.md §3). Their item
  // keys carry the receipt instant; the handle resolves to the earliest row.
  it('keys two occupant-less rows sharing a client id separately and resolves the handle to the earliest', () => {
    const colliding = [{
      date: '2026-06-24',
      messages: [
        { id: 'reused', type: 'groupchat' as const, timestamp: new Date(1_000) },
        { id: 'reused', type: 'groupchat' as const, timestamp: new Date(2_000) },
      ],
    }]

    const { items, indexById } = flattenMessageItems(colliding, { showAvatar: () => true })
    const messageItems = items.filter((item) => item.kind === 'message')
    expect(new Set(messageItems.map((item) => item.key)).size).toBe(2)
    expect(indexById.get('reused')).toBe(1)
  })

  it('resolves receipt-qualified measurement keys while retaining the earliest handle', () => {
    const messages = [1_000, 2_000].map((instant) => ({
      id: 'reused', type: 'groupchat' as const, timestamp: new Date(instant), receivedAt: new Date(instant),
    }))
    const { items, indexById } = flattenMessageItems([{ date: '2026-06-24', messages }], {
      showAvatar: () => true, firstNewRowId: 'reused',
    })
    const rows = items.filter((item) => item.kind === 'message')
    expect(rows.map((row) => indexById.get(row.key))).toEqual([1, 2])
    expect(items[indexById.get(rows[0].key)!]).toMatchObject({ isFirstNew: true })
    expect(items[indexById.get(rows[1].key)!]).toMatchObject({ isFirstNew: false })
    expect(indexById.get('reused')).toBe(1)
  })

  it('keys same-occupant archive-less rows by their receipt instant, stable across a stamp merge', () => {
    const rows = [{
      date: '2026-06-24',
      messages: [
        { id: 'reused', type: 'groupchat' as const, occupantId: 'occ-1', timestamp: new Date(1_000), receivedAt: new Date(1_000) },
        { id: 'reused', type: 'groupchat' as const, occupantId: 'occ-1', timestamp: new Date(1_800), receivedAt: new Date(2_000) },
      ],
    }]

    const { items } = flattenMessageItems(rows, { showAvatar: () => true })
    const keys = items.filter((item) => item.kind === 'message').map((item) => item.key)
    expect(new Set(keys).size).toBe(2)
    expect(keys[1]).toContain('@2000')
  })
})


it('indexes a validated legacy reference without redirecting an absent archive row', () => {
  const localRowRef = { id: 'same', occupantId: 'author', stanzaId: 'foreign' }
  const confirmed = { ...localRowRef, stanzaId: 'actual', localRowRef }
  const collision = { ...localRowRef, stanzaId: 'surviving' }
  const options = { showAvatar: () => true }
  const restored = flattenMessageItems([{ date: '2026-09-14', messages: [collision, confirmed] }], options)
  expect(restored.indexById.get(messageRowId(localRowRef)!)).toBe(2)
  const removed = flattenMessageItems([{ date: '2026-09-14', messages: [collision] }], options)
  expect(removed.indexById.has(messageRowId(localRowRef)!)).toBe(false)
})
