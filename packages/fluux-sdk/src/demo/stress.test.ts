import { describe, it, expect } from 'vitest'
import { buildStressEvents } from './stress'

const ctx = { selfJid: 'you@fluux.chat', selfNick: 'you', conferenceService: 'conference.fluux.chat' }

describe('buildStressEvents (room-join)', () => {
  it('emits added/joined/self-occupant/occupants-batch then N messages per room', () => {
    const ev = buildStressEvents({ kind: 'room-join', rooms: 2, occupants: 3, messagesPerRoom: 4 }, ctx)
    const room0 = ev.filter(e =>
      e.type === 'room:added'
        ? e.payload.room.jid === 'stress-0@conference.fluux.chat'
        : e.payload.roomJid === 'stress-0@conference.fluux.chat'
    )
    const types = room0.map(e => e.type)
    expect(types.slice(0, 4)).toEqual(['room:added', 'room:joined', 'room:self-occupant', 'room:occupants-batch'])
    expect(room0.filter(e => e.type === 'room:message')).toHaveLength(4)
    // total = rooms * (4 setup + messagesPerRoom)
    expect(ev).toHaveLength(2 * (4 + 4))
  })

  it('defaults to chronological delivery within disjoint room histories, even for an instant seed', () => {
    const scenario = { kind: 'room-join', rooms: 2, messagesPerRoom: 5000, msgStepMs: 0 } as const
    const messages = buildStressEvents(scenario, ctx).filter(e => e.type === 'room:message')
    const stamps = messages.map(e => e.payload.message.timestamp.getTime())
    expect(stamps).toHaveLength(10000)
    for (const start of [0, 5000]) {
      const room = stamps.slice(start, start + 5000)
      expect(room.every((stamp, i) => i === 0 || stamp > room[i - 1])).toBe(true)
      expect(messages[start].delayMs).toBe(messages[start + 4999].delayMs)
    }
    expect(stamps[9999]).toBeLessThan(stamps[0])
    expect(messages[4999].payload.message.stanzaId).toBe('sid-stress-0-4999')
  })

  it('keeps the original timestamp collisions available with explicit backfill', () => {
    const events = buildStressEvents({ kind: 'room-join', rooms: 1, messagesPerRoom: 100 }, ctx)
    const tied = buildStressEvents({ kind: 'room-join', rooms: 1, messagesPerRoom: 100, mode: 'backfill' }, ctx)
    const rows = tied.filter(e => e.type === 'room:message')
    expect(new Set(rows.map(e => +e.payload.message.timestamp))).toEqual(new Set([Date.UTC(2020, 0, 1)]))
    const deliveries = (batch: typeof events) => batch.filter(e => e.type === 'room:message')
      .map(e => [e.delayMs, e.payload.message.id, e.payload.message.nick, e.payload.message.stanzaId])
    expect(deliveries(tied)).toEqual(deliveries(events))
  })

  it('backfill mode keeps a stable, non-increasing order (later rooms older)', () => {
    const ev = buildStressEvents({ kind: 'room-join', rooms: 3, messagesPerRoom: 2, mode: 'backfill' }, ctx)
    const tsOf = (i: number) => {
      const e = ev.find(e => e.type === 'room:message' && e.payload.roomJid === `stress-${i}@conference.fluux.chat`)!
      return e.type === 'room:message' ? e.payload.message.timestamp.getTime() : 0
    }
    expect(tsOf(0)).toBeGreaterThan(tsOf(1))
    expect(tsOf(1)).toBeGreaterThan(tsOf(2))
  })

  it('live mode assigns strictly increasing message timestamps (reorders)', () => {
    const ev = buildStressEvents({ kind: 'room-join', rooms: 2, messagesPerRoom: 3, mode: 'live' }, ctx)
    const stamps = ev
      .filter(e => e.type === 'room:message')
      .map(e => e.type === 'room:message' ? e.payload.message.timestamp.getTime() : 0)
    const sorted = [...stamps].sort((a, b) => a - b)
    expect(stamps).toEqual(sorted)
    expect(new Set(stamps).size).toBe(stamps.length) // all distinct
  })

  it('includes the self occupant first in the occupants batch', () => {
    const ev = buildStressEvents({ kind: 'room-join', rooms: 1, occupants: 2, messagesPerRoom: 0 }, ctx)
    const batch = ev.find(e => e.type === 'room:occupants-batch')!
    if (batch.type !== 'room:occupants-batch') throw new Error('expected batch')
    expect(batch.payload.occupants[0].jid).toBe(ctx.selfJid)
  })
})
