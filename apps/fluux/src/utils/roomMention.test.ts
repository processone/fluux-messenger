import { describe, it, expect } from 'vitest'
import { hasEligibleRoomMention } from './roomMention'

const joined = { joined: true, muted: false, notifyAll: false, notifyOff: false }
const entities = (rows: Record<string, object>) => new Map(Object.entries(rows)) as Parameters<typeof hasEligibleRoomMention>[0]
const meta = (rows: Record<string, object>) => new Map(Object.entries(rows)) as Parameters<typeof hasEligibleRoomMention>[1]

// FLM-757 review: the Rooms @ cue uses the same per-room rule as the Rooms dot.
describe('hasEligibleRoomMention', () => {
  it('is true for a joined room with an unread mention', () => {
    expect(hasEligibleRoomMention(entities({ 'a@muc': joined }), meta({ 'a@muc': { unreadCount: 3, mentionsCount: 1 } }))).toBe(true)
  })

  it('ignores mentions kept by a muted room, an Off room and a room not joined', () => {
    const e = entities({ 'm@muc': { ...joined, muted: true }, 'o@muc': { ...joined, notifyOff: true }, 'l@muc': { ...joined, joined: false } })
    const m = meta({ 'm@muc': { unreadCount: 2, mentionsCount: 2 }, 'o@muc': { unreadCount: 2, mentionsCount: 2 }, 'l@muc': { unreadCount: 2, mentionsCount: 2 } })
    expect(hasEligibleRoomMention(e, m)).toBe(false)
  })

  it('is false for notify-all unread without a mention', () => {
    expect(hasEligibleRoomMention(entities({ 'n@muc': { ...joined, notifyAll: true } }), meta({ 'n@muc': { unreadCount: 4, mentionsCount: 0 } }))).toBe(false)
  })
})
