import { describe, it, expect } from 'vitest'
import * as fc from 'fast-check'
import { findMessageRowIndex, type MessageRowRef } from '@fluux/sdk'
import { MessageRowsDeriver, type BaseRows, type ItemRows } from './messageRowsDeriver'
import { buildMessageListItems } from './messageListItems'
import { groupMessagesByDate, shouldShowAvatar } from './messageGrouping'
import { messageRowId, messageRowKey, messageRowKeys } from './messageRowIdentity'

// Intent (FLM-6 spec item 1): a live arrival must not re-derive the rows already held, and the
// rows must equal the from-scratch derivation whatever the arrival order.
interface TestMessage {
  type: 'chat' | 'groupchat'
  id: string
  from: string
  timestamp: Date
  body: string
  stanzaId?: string
  originId?: string
  occupantId?: string
  localRowRef?: { id: string }
}

const DAY = 24 * 3600 * 1000
const dedupeKey = (m: TestMessage) => messageRowKey(m) ?? m.id

function fromScratch(messages: TestMessage[], opts: { firstNewRowId?: string; showHeader: boolean; showFooter: boolean }) {
  const seen = new Set<string>()
  const deduplicated = messages.filter((m) => {
    if (!m.id) return true
    const key = dedupeKey(m)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const groups = groupMessagesByDate(deduplicated)
  const rowKeys = messageRowKeys(deduplicated)
  const { items, indexById } = buildMessageListItems(groups, { ...opts, showAvatar: shouldShowAvatar, rowKeys })
  return { deduplicated, groups, rowKeys, items, indexById }
}

function describeRows(r: BaseRows<TestMessage> & ItemRows<TestMessage>) {
  return {
    deduplicated: r.deduplicated.map((m) => m.id + '/' + (m.stanzaId ?? '')),
    groups: r.groups.map((g) => [g.date, g.messages.map((m) => m.id + '/' + (m.stanzaId ?? ''))]),
    rowKeys: [...r.rowKeys].map(([m, k]) => [m.id + '/' + (m.stanzaId ?? ''), k]).sort(),
    items: r.items.map((i) => i.kind === 'message'
      ? [i.kind, i.key, i.message.id + '/' + (i.message.stanzaId ?? ''), i.showAvatar, i.isFirstNew, i.indexInGroup, i.groupMessages.length]
      : [i.kind, i.key]),
    indexById: [...r.indexById].sort(([a], [b]) => (a < b ? -1 : 1)),
  }
}

const message = fc.record({
  kind: fc.constantFrom('room', 'room', 'room', 'chat'),
  id: fc.integer({ min: 0, max: 25 }),
  nick: fc.constantFrom('a', 'b', 'c'),
  // Mostly increasing, sometimes older (out of order) or a day later.
  at: fc.constantFrom('same', 'next', 'next', 'next', 'older', 'nextDay'),
  archived: fc.boolean(),
  origin: fc.boolean(),
  // A reflected local echo names the row it replaced, which may be a later row's own handle.
  localRef: fc.option(fc.integer({ min: 0, max: 25 }), { nil: undefined }),
})

describe('MessageRowsDeriver', () => {
  it('equals the from-scratch rows after every arrival, in any order', async () => {
    await fc.assert(fc.property(fc.array(fc.array(message, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 14 }), fc.boolean(), (batches, withChrome) => {
      const deriver = new MessageRowsDeriver<TestMessage>()
      // Refs live across arrivals, like a read pointer, so the cached answer is exercised.
      const refs: MessageRowRef[] = [{ id: 'm3' }, { id: 'm7', stanzaId: 's2' }, { id: 'nobody' }, { id: 'm9', originId: 'o9' }, { id: 'm1' }]
      const held: TestMessage[] = []
      let clock = Date.UTC(2026, 5, 1, 12)
      let serial = 0
      for (const batch of batches) {
        for (const spec of batch) {
          clock = spec.at === 'nextDay' ? clock + DAY : spec.at === 'older' ? clock - 3600_000 : clock + (spec.at === 'next' ? 60_000 : 0)
          const room = spec.kind === 'room'
          held.push({
            type: room ? 'groupchat' : 'chat',
            id: `m${spec.id}`,
            from: spec.nick,
            body: 'x',
            timestamp: new Date(clock),
            ...(spec.archived ? { stanzaId: `s${serial++ % 9}` } : {}),
            ...(spec.origin && !room ? { originId: `o${spec.id}` } : {}),
            ...(room && spec.localRef !== undefined ? { localRowRef: { id: `m${spec.localRef}` } } : {}),
          })
        }
        const messages = [...held]
        const opts = { showHeader: withChrome, showFooter: withChrome }
        const base = deriver.derive(messages, dedupeKey)
        const itemRows = deriver.items(base, opts)
        const expected = fromScratch(messages, opts)
        const actual = { ...base, ...itemRows }
        expect(describeRows(actual)).toEqual(describeRows(expected))
        for (const ref of refs) expect(deriver.findRowIndex(ref)).toBe(findMessageRowIndex(expected.deduplicated, ref))
      }
    }), { numRuns: 300 })
  })

  it('reuses unchanged days and only visits the outgoing and incoming identities on a slide', async () => {
    const rows = roomRows(8, 4)
    const deriver = new MessageRowsDeriver<TestMessage>()
    const opts = { showHeader: true, showFooter: true }
    const visited = new Set<TestMessage>()
    const key = (m: TestMessage) => { visited.add(m); return dedupeKey(m) }
    const first = deriver.items(deriver.derive(rows.slice(0, 7), key), opts)
    visited.clear()
    const next = deriver.items(deriver.derive(rows.slice(1), key), opts)
    expect(visited).toEqual(new Set([rows[0], rows[7]]))
    expect(next.items.at(-3)).toBe(first.items.at(-2))
    expect(next.indexById.get('r0')).toBeUndefined()
    expect(next.indexById.get('r1')).toBe(2)
  })

  it('matches fresh rows across slides, date boundaries, identity changes and appends', async () => {
    await fc.assert(fc.property(fc.integer({ min: 2, max: 16 }), fc.boolean(), fc.integer({ min: 0, max: 6 }), (perDay, chrome, variant) => {
      const rows = roomRows(16, perDay)
      if (variant === 0) rows.forEach(m => { delete m.stanzaId })
      if (variant === 1) rows[4].id = rows[1].id
      if (variant === 2) rows[3].localRowRef = { id: rows[0].id }
      if (variant === 3) rows[3].id = ''
      if (variant === 4) rows[4] = rows[1]
      if (variant === 5) rows.forEach(m => { m.type = 'chat' })
      const deriver = new MessageRowsDeriver<TestMessage>()
      const refs = [{ id: 'r1' }, { id: 'r5' }, { id: 'r10' }]
      const marker = messageRowId(rows[5])
      for (let start = 0; start <= 9; start++) {
        if (variant === 6 && start === 2) rows[4] = { ...rows[4], stanzaId: 'updated' }
        const messages = rows.slice(start, start + (start < 8 ? 6 : 7))
        const opts = { showHeader: chrome, showFooter: chrome, firstNewRowId: marker }
        const base = deriver.derive(messages, dedupeKey)
        const actual = { ...base, ...deriver.items(base, opts) }
        const expected = fromScratch(messages, opts)
        expect(describeRows(actual)).toEqual(describeRows(expected))
        for (const [handle, index] of expected.indexById) expect(actual.indexById.get(handle)).toBe(index)
        for (const item of actual.items) {
          if (item.kind === 'message') expect(item.groupMessages[item.indexInGroup]).toBe(item.message)
        }
        for (const ref of refs) expect(deriver.findRowIndex(ref)).toBe(findMessageRowIndex(expected.deduplicated, ref))
      }
    }))
  })

  it('keeps the rows already derived when messages arrive at the end', async () => {
    const deriver = new MessageRowsDeriver<TestMessage>()
    const messages: TestMessage[] = Array.from({ length: 300 }, (_, i) => ({
      type: 'groupchat', id: `r${i}`, from: `n${i % 7}`, body: 'hello', stanzaId: `s${i}`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 12) + i * 1000),
    }))
    const opts = { showHeader: true, showFooter: true }
    const firstBase = deriver.derive(messages, dedupeKey)
    const first = deriver.items(firstBase, opts)
    const arrival: TestMessage = { ...messages[0], id: 'live', stanzaId: 'live-s', timestamp: new Date(Date.UTC(2026, 5, 1, 13)) }
    const secondBase = deriver.derive([...messages, arrival], dedupeKey)
    const second = deriver.items(secondBase, opts)
    expect(second.items).toHaveLength(first.items.length + 1)
    // Same objects, not equal copies: nothing held was rebuilt.
    for (let i = 0; i < first.items.length - 1; i++) expect(second.items[i]).toBe(first.items[i])
    expect(second.indexById).toBe(first.indexById)
  })
})

function roomRows(count: number, perDay: number): TestMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    type: 'groupchat', id: `r${i}`, from: 'a', body: 'hello', stanzaId: `s${i}`, occupantId: 'a',
    timestamp: new Date(Date.UTC(2026, 5, 1, 12) + Math.floor(i / perDay) * DAY + i * 1000),
  }))
}
