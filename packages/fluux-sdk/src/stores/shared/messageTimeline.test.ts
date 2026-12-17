import { describe, it, expect } from 'vitest'
import { appendLive, findResidentsSharingIdentity, mergeArchive, loadOlderSlice, loadNewerSlice, latestSlice, aroundSlice, catchUpSeed, type TimelineConfig } from './messageTimeline'
import { mergeableOccupantCandidates } from '../../utils/messageIdentity'
import { sortMessagesByTimestamp, trimMessages } from './messageArrayUtils'

/**
 * The resident-window timeline machine shared by chatStore and roomStore.
 *
 * Every transition here used to exist twice (once per store) and drifted —
 * missing trim, missing dedupe, missing archive-id backfill. These tests are
 * the single specification both stores now delegate to.
 */

interface TestMsg {
  id: string
  stanzaId?: string
  originId?: string
  occupantId?: string
  from: string
  timestamp: Date
}

const getKeys = (m: TestMsg): string[] => {
  const keys: string[] = []
  if (m.stanzaId) keys.push(`stanzaId:${m.stanzaId}`)
  if (m.originId) keys.push(`originId:${m.originId}`)
  keys.push(`from:${m.from}:id:${m.id}`)
  return keys
}

function msg(id: string, iso: string, extra: Partial<TestMsg> = {}): TestMsg {
  return { id, from: 'peer@example.com', timestamp: new Date(iso), ...extra }
}

// `kind: 'chat'` is arbitrary for most fixtures below, which use distinct
// timestamps — the tie-break rule never engages for them. Two exceptions
// deliberately use same-millisecond fixtures to exercise the tie-break itself
// ("sorts a same-millisecond live arrival into archive order", chat and room,
// below). The kind-aware comparator internals are specified in
// messageArrayUtils.test.ts.
const sameMessage = (a: TestMsg, b: TestMsg): boolean => {
  if (a.occupantId && b.occupantId && a.occupantId !== b.occupantId) return false
  const bKeys = new Set(getKeys(b))
  return getKeys(a).some((key) => bKeys.has(key))
}

const cfg = {
  getKeys,
  sameMessage,
  getMergeCandidates: mergeableOccupantCandidates,
  windowSize: 3,
  kind: 'chat' as const,
}

describe('messageTimeline', () => {
  describe('appendLive identity lookup', () => {
    // Intent (FLM-6 spec item 1): a live arrival costs the same at any conversation size.
    // The count of key reads is the size-dependent work; a scan reads every held message's keys.
    it('reads no held message keys once the window is indexed, however many are held', () => {
      const reads = (held: number) => {
        let counted = 0
        const counting = { ...cfg, windowSize: 10_000, getKeys: (m: TestMsg) => { counted++; return getKeys(m) } }
        let resident: TestMsg[] = []
        for (let i = 0; i < held; i++) {
          const result = appendLive(resident, msg(`m${i}`, new Date(Date.UTC(2024, 0, 1) + i * 1000).toISOString(), { stanzaId: `s${i}` }), true, counting)
          if (result.kind === 'appended') resident = result.messages
        }
        counted = 0
        const result = appendLive(resident, msg('live', '2025-01-01T00:00:00Z', { stanzaId: 'live-s' }), true, counting)
        expect(result.kind).toBe('appended')
        return counted
      }
      expect(reads(2000)).toBe(reads(50))
    })

    it('locates a tied arrival without reading the whole window or rebuilding its index', () => {
      const at = new Date('2024-01-15T10:00:00Z')
      let positions = 0
      const resident = Array.from({ length: 1024 }, (_, i) => ({
        id: String(i).padStart(4, '0'), from: 'room/a',
        get timestamp() { positions++; return at },
      }))
      const keysRead: TestMsg[] = []
      const room: TimelineConfig<TestMsg> = {
        ...cfg, kind: 'room', windowSize: resident.length,
        getKeys: m => { keysRead.push(m); return getKeys(m) },
      }
      const incoming = msg('0512a', at.toISOString(), { from: 'room/a', stanzaId: 'late' })
      const result = appendLive(resident, incoming, true, room)
      if (result.kind !== 'appended') throw new Error(result.kind)
      expect(positions).toBeLessThanOrEqual(1 + Math.ceil(Math.log2(resident.length)))
      expect(result.messages[512]).toBe(incoming)
      keysRead.length = 0
      const probe = { ...incoming, id: 'copy' }
      expect(findResidentsSharingIdentity(result.messages, probe, room.getKeys)).toEqual([incoming])
      expect(keysRead).toEqual([probe])
      expect(findResidentsSharingIdentity(result.messages, resident[0], room.getKeys)).toEqual([])
      expect(findResidentsSharingIdentity(resident, incoming, room.getKeys)).toEqual([])
      expect(findResidentsSharingIdentity(resident, resident[0], room.getKeys)).toEqual([resident[0]])
    })

    it('inserts after equal positions and keeps shared identity candidates in resident order', () => {
      const at = '2024-01-15T10:00:00Z'
      const first = msg('same', at, { occupantId: 'a' })
      const last = msg('same', '2024-01-15T10:01:00Z', { occupantId: 'b' })
      const incoming = msg('same', at, { occupantId: 'c' })
      // Chat order ties on id, while the conflicting occupants keep the three rows distinct.
      const result = appendLive([first, last], incoming, true, cfg)
      if (result.kind !== 'appended') throw new Error(result.kind)
      expect(findResidentsSharingIdentity(result.messages, incoming, getKeys)).toEqual([first, incoming, last])
      expect(appendLive(result.messages, incoming, true, cfg).kind).toBe('duplicate-unchanged')
    })

    it('does not index an arrival that is itself trimmed with older residents', () => {
      const [old, incoming, kept, last] = ['a', 'b', 'c', 'd'].map((id, i) =>
        msg(id, new Date(1000 + i).toISOString(), { stanzaId: id }))
      const observation: { placement?: 'live-edge' | 'interior' } = {}
      const result = appendLive([old, kept, last], incoming, true, { ...cfg, windowSize: 2 }, observation)
      if (result.kind !== 'appended') throw new Error(result.kind)
      expect(observation.placement).toBeUndefined()
      expect(result.messages).toEqual([kept, last])
      expect(findResidentsSharingIdentity(result.messages, old, getKeys)).toEqual([])
      expect(findResidentsSharingIdentity(result.messages, incoming, getKeys)).toEqual([])
      expect(findResidentsSharingIdentity(result.messages, kept, getKeys)).toEqual([kept])
    })

    it('keeps the room index across evictions when moderation removes no interior rows', () => {
      const reads: TestMsg[] = []
      const room: TimelineConfig<TestMsg> = {
        ...cfg, kind: 'room', isHidden: m => m.id === 'spam',
        getKeys: m => { reads.push(m); return getKeys(m) },
      }
      const [old, kept, last, incoming] = ['a', 'b', 'c', 'd'].map((id, i) =>
        msg(id, new Date(1000 + i).toISOString(), { stanzaId: id, originId: id }))
      const original = [old, kept, last]
      const result = appendLive(original, incoming, true, room)
      if (result.kind !== 'appended') throw new Error(result.kind)
      reads.length = 0
      const probe = { ...kept, id: 'copy' }
      expect(findResidentsSharingIdentity(result.messages, probe, room.getKeys)).toEqual([kept])
      expect(reads).toEqual([probe])
      expect(findResidentsSharingIdentity(result.messages, old, room.getKeys)).toEqual([])
      expect(findResidentsSharingIdentity(result.messages, incoming, room.getKeys)).toEqual([incoming])
      // A caller retaining the old snapshot must still see its original membership.
      expect(findResidentsSharingIdentity(original, old, room.getKeys)).toEqual([old])
      expect(findResidentsSharingIdentity(original, incoming, room.getKeys)).toEqual([])
    })

    it('drops the moderated row from identity lookup while retaining the oldest anchor', () => {
      const room: TimelineConfig<TestMsg> = { ...cfg, kind: 'room', isHidden: m => m.id === 'spam' }
      const [anchor, hidden, last, incoming] = ['a', 'spam', 'c', 'd'].map((id, i) =>
        msg(id, new Date(1000 + i).toISOString(), { stanzaId: id }))
      const result = appendLive([anchor, hidden, last], incoming, true, room)
      if (result.kind !== 'appended') throw new Error(result.kind)
      expect(result.messages).toEqual([anchor, last, incoming])
      expect(findResidentsSharingIdentity(result.messages, hidden, room.getKeys)).toEqual([])
      expect(findResidentsSharingIdentity(result.messages, anchor, room.getKeys)).toEqual([anchor])
      expect(appendLive(result.messages, incoming, true, room).kind).toBe('duplicate-unchanged')
    })

    it('keeps finding duplicates across arrivals and after the window drops old rows', () => {
      const windowed = { ...cfg, windowSize: 3 }
      let resident: TestMsg[] = []
      for (let i = 1; i <= 5; i++) {
        const result = appendLive(resident, msg(`m${i}`, `2024-01-15T10:0${i}:00Z`, { stanzaId: `s${i}` }), true, windowed)
        if (result.kind === 'appended') resident = result.messages
      }
      expect(resident.map((m) => m.id)).toEqual(['m3', 'm4', 'm5'])
      // m5 is held, so its copy is a duplicate; m1 was dropped, so its copy is new again.
      expect(appendLive(resident, msg('m5', '2024-01-15T10:05:00Z', { stanzaId: 's5' }), true, windowed).kind).toBe('duplicate-unchanged')
      expect(appendLive(resident, msg('m1', '2024-01-15T10:06:00Z', { stanzaId: 's1' }), true, windowed).kind).toBe('appended')
    })
  })

  describe('appendLive', () => {
    it('appends and trims to the window bound at the live edge', () => {
      const resident = [msg('m1', '2024-01-15T10:01:00Z'), msg('m2', '2024-01-15T10:02:00Z'), msg('m3', '2024-01-15T10:03:00Z')]
      const result = appendLive(resident, msg('m4', '2024-01-15T10:04:00Z'), true, cfg)

      expect(result.kind).toBe('appended')
      if (result.kind === 'appended') {
        expect(result.messages.map((m) => m.id)).toEqual(['m2', 'm3', 'm4'])
      }
    })

    it.each(['chat', 'room'] as const)('places a %s arrival exactly where a full sort would, including ties and late deliveries', (kind) => {
      let seed = 0x5eed
      const random = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
      const pick = <T,>(values: readonly T[]) => values[Math.floor(random() * values.length)]
      const randomMessage = (id: string, ms: number) => msg(id, new Date(ms).toISOString(), {
        from: pick(['a@room/alice', 'a@room/bob', 'a@room/carol']),
        ...(random() < 0.5 ? { occupantId: pick(['o1', 'o2']) } : {}),
      })
      const bounded = { ...cfg, kind, windowSize: 40 }
      for (let round = 0; round < 200; round++) {
        const resident = sortMessagesByTimestamp(
          Array.from({ length: Math.floor(random() * 60) }, (_, i) => randomMessage(`r${round}-${i}`, 1_000 + Math.floor(random() * 20))),
          kind
        )
        // Older, tied with the newest, and newer arrivals all occur.
        const incoming = randomMessage(`in${round}`, 1_000 + Math.floor(random() * 24))
        const observation: { placement?: 'live-edge' | 'interior' } = {}
        const result = appendLive(resident, incoming, true, bounded, observation)
        const expected = trimMessages(sortMessagesByTimestamp([...resident, incoming], kind), bounded.windowSize)

        expect(result.kind).toBe('appended')
        if (result.kind !== 'appended') continue
        expect(result.messages).toHaveLength(expected.length)
        result.messages.forEach((message, index) => expect(message).toBe(expected[index]))
        const index = expected.indexOf(incoming)
        if (index >= 0) expect(observation.placement).toBe(index === expected.length - 1 ? 'live-edge' : 'interior')
      }
    })

    it('restores cache order when an archive-id backfill moves a same-millisecond row, before the next arrival', () => {
      // Two distinct rows share sender, id and millisecond, so the archive id decides their order.
      const identity = (m: TestMsg): string[] => [
        ...(m.stanzaId ? [`stanzaId:${m.stanzaId}`] : []),
        ...(m.originId ? [`originId:${m.originId}`] : []),
      ]
      const room = {
        getKeys: identity,
        sameMessage: (a: TestMsg, b: TestMsg) => identity(a).some((key) => identity(b).includes(key)),
        getMergeCandidates: (_incoming: TestMsg, candidates: readonly TestMsg[]) => [...candidates],
        windowSize: 10,
        kind: 'room' as const,
      }
      const at = '2024-01-15T10:00:00Z'
      const early = msg('m', at, { stanzaId: 'b-9' })
      const unconfirmed = msg('m', at, { originId: 'o-1' })
      const resident = [unconfirmed, early]

      const duplicate = appendLive(resident, msg('copy', at, { originId: 'o-1', stanzaId: 'c-1' }), true, room)
      expect(duplicate.kind).toBe('duplicate-backfilled')
      if (duplicate.kind !== 'duplicate-backfilled') return
      expect(duplicate.messages.map((m) => m.stanzaId)).toEqual(['b-9', 'c-1'])

      const later = appendLive(duplicate.messages, msg('later', '2024-01-15T10:01:00Z'), true, room)
      expect(later.kind === 'appended' && later.messages.map((m) => m.id)).toEqual(['m', 'm', 'later'])

      const merged = mergeArchive(resident, [msg('copy', at, { originId: 'o-1', stanzaId: 'c-1' })], 'forward', room)
      expect(merged.resident.map((m) => m.stanzaId)).toEqual(['b-9', 'c-1'])
    })

    it('gates the append when the window slid off the live edge', () => {
      const resident = [msg('m1', '2024-01-15T10:01:00Z')]
      const result = appendLive(resident, msg('m2', '2024-01-15T10:02:00Z'), false, cfg)

      expect(result.kind).toBe('gated')
    })

    it('drops an exact duplicate without touching the array', () => {
      const original = msg('m1', '2024-01-15T10:01:00Z', { stanzaId: 'arch-1' })
      const result = appendLive([original], { ...original }, true, cfg)

      expect(result.kind).toBe('duplicate-unchanged')
    })

    it('backfills the archive stanzaId from a dropped duplicate echo', () => {
      const original = msg('m1', '2024-01-15T10:01:00Z', { originId: 'origin-1' })
      const echo = { ...original, stanzaId: 'arch-1' }

      const result = appendLive([original], echo, true, cfg)

      expect(result.kind).toBe('duplicate-backfilled')
      if (result.kind === 'duplicate-backfilled') {
        expect(result.messages[0].stanzaId).toBe('arch-1')
        expect(result.patched.map((p) => p.id)).toEqual(['m1'])
      }
    })

    it('keeps colliding messages from different room occupants', () => {
      const departed = msg('collide', '2024-01-15T10:01:00Z', {
        from: 'room@conference.example.com/Alice',
        occupantId: 'old-occupant',
      })
      const newcomer = msg('collide', '2024-01-15T10:02:00Z', {
        from: 'room@conference.example.com/Alice',
        occupantId: 'new-occupant',
      })

      const result = appendLive([departed], newcomer, true, { ...cfg, kind: 'room' })

      expect(result.kind).toBe('appended')
      if (result.kind === 'appended') {
        expect(result.messages).toEqual([departed, newcomer])
      }
    })

    it('does not let an occupant-less copy bridge conflicting residents', () => {
      const base = {
        from: 'room@conference.example.com/Alice',
        id: 'collide',
      }
      const departed = msg('collide', '2024-01-15T10:01:00Z', {
        ...base,
        stanzaId: 'archive-old',
        occupantId: 'old-occupant',
      })
      const newcomer = msg('collide', '2024-01-15T10:02:00Z', {
        ...base,
        stanzaId: 'archive-new',
        occupantId: 'new-occupant',
      })
      const ambiguous = msg('collide', '2024-01-15T10:03:00Z', {
        ...base,
        stanzaId: 'archive-new',
      })

      const result = appendLive([departed, newcomer], ambiguous, true, {
        ...cfg,
        kind: 'room',
      })

      expect(result.kind).toBe('appended')
      if (result.kind === 'appended') expect(result.messages).toHaveLength(3)
    })

    // appendLive used to
    // append in ARRIVAL order (`[...messages, incoming]`, never sorted), while
    // the archive orders same-millisecond rows by the shared comparator (chat:
    // id). Since the viewport observer advances the read pointer by RESIDENT
    // INDEX, an unsorted resident array can place a same-ms sibling LATER than
    // the archive would — the pointer then advances past a position the
    // archive still considers unread: a silent under-count. 'm-aaa' arrives
    // AFTER 'm-zzz' but sorts BEFORE it archive-wise (chat ties break by id) —
    // the fix must reorder them to match.
    it('sorts a same-millisecond live arrival into archive order (chat: id tie-break)', () => {
      const ts = '2024-01-15T10:01:00Z'
      const resident = [msg('m-zzz', ts)]
      const result = appendLive(resident, msg('m-aaa', ts), true, cfg)

      expect(result.kind).toBe('appended')
      if (result.kind === 'appended') {
        expect(result.messages.map((m) => m.id)).toEqual(['m-aaa', 'm-zzz'])
      }
    })

    it('sorts a same-millisecond live arrival into archive order (room: (from, id) tie-break)', () => {
      const roomCfg = { ...cfg, kind: 'room' as const }
      const ts = '2024-01-15T10:01:00Z'
      // Same id, different `from` — the room archive orders by (from, id), so
      // 'alice' sorts before 'bob' regardless of arrival order.
      const resident = [msg('same-id', ts, { from: 'room@conf.example.com/bob' })]
      const incoming = msg('same-id', ts, { from: 'room@conf.example.com/alice' })
      const result = appendLive(resident, incoming, true, roomCfg)

      expect(result.kind).toBe('appended')
      if (result.kind === 'appended') {
        expect(result.messages.map((m) => m.from)).toEqual([
          'room@conf.example.com/alice',
          'room@conf.example.com/bob',
        ])
      }
    })

    // ------------------------------------------------------------------------
    // DELAYED arrivals (issue #1176 characterisation)
    //
    // A "delayed" arrival reaches appendLive on the LIVE path but carries an
    // older timestamp: offline replay, gateway/MUC history, the MAM `{ids}`
    // fetch behind deferred poll-closed verification. The cache order places
    // delayed messages and same-millisecond siblings by the same rules.
    // ------------------------------------------------------------------------

    it('places a DELAYED arrival in timestamp order rather than at the end of the resident array', () => {
      // windowSize 10 keeps the trim out of it — this pins POSITION alone.
      const wideCfg = { ...cfg, windowSize: 10 }
      const resident = [
        msg('live-1', '2024-01-15T10:01:00Z'),
        msg('live-2', '2024-01-15T10:03:00Z'),
        msg('live-3', '2024-01-15T10:05:00Z'),
      ]
      // Arrives now (last), but stamped between live-1 and live-2.
      const delayed = msg('offline-replay', '2024-01-15T10:02:00Z')

      const result = appendLive(resident, delayed, true, wideCfg)

      expect(result.kind).toBe('appended')
      if (result.kind === 'appended') {
        expect(result.messages.map((m) => m.id)).toEqual(['live-1', 'offline-replay', 'live-2', 'live-3'])
        // Explicitly NOT at the live edge, where arrival order would have put
        // it (pre-FIX-5 this was `[live-1, live-2, live-3, offline-replay]`).
        expect(result.messages[result.messages.length - 1].id).toBe('live-3')
      }
    })

    it('trims a DELAYED arrival older than the window entirely out of the resident array', () => {
      // Resident array already AT the window bound (windowSize 3).
      const resident = [
        msg('live-1', '2024-01-15T10:01:00Z'),
        msg('live-2', '2024-01-15T10:02:00Z'),
        msg('live-3', '2024-01-15T10:03:00Z'),
      ]
      // Older than the window's OLDEST resident message.
      const delayed = msg('offline-replay', '2024-01-15T09:00:00Z')

      const result = appendLive(resident, delayed, true, cfg)

      // Still reported as 'appended' — the caller has no signal that the
      // message it just accepted is absent from the array it received.
      expect(result.kind).toBe('appended')
      if (result.kind === 'appended') {
        // Insertion puts it at index 0, then keep-newest(3) drops it again: the
        // resident array comes back with exactly its prior contents.
        expect(result.messages.map((m) => m.id)).toEqual(['live-1', 'live-2', 'live-3'])
        expect(result.messages.some((m) => m.id === 'offline-replay')).toBe(false)
      }
    })
  })

  describe('mergeArchive', () => {
    const resident = [msg('m5', '2024-01-15T10:05:00Z'), msg('m6', '2024-01-15T10:06:00Z')]

    it('backward merge prepends older messages and keeps the oldest on overflow', () => {
      const older = [msg('m1', '2024-01-15T10:01:00Z'), msg('m2', '2024-01-15T10:02:00Z')]
      const result = mergeArchive(resident, older, 'backward', cfg)

      // window 3, keep-oldest: m1, m2, m5 — the newest tail (m6) is evicted
      expect(result.merged.map((m) => m.id)).toEqual(['m1', 'm2', 'm5'])
      expect(result.newestEvicted).toBe(true)
      expect(result.newMessages.map((m) => m.id)).toEqual(['m1', 'm2'])
    })

    it('backward merge under the bound does not evict', () => {
      const older = [msg('m4', '2024-01-15T10:04:00Z')]
      const result = mergeArchive(resident, older, 'backward', cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m4', 'm5', 'm6'])
      expect(result.newestEvicted).toBe(false)
    })

    it('reports eviction when another occupant keeps the same client id resident', () => {
      const collisionConfig = { ...cfg, kind: 'room' as const, windowSize: 2 }
      const departed = msg('shared', '2024-01-15T10:03:00Z', {
        from: 'room@conference.example.com/Alice',
        occupantId: 'occupant-departed',
      })
      const newcomer = msg('shared', '2024-01-15T10:04:00Z', {
        from: departed.from,
        occupantId: 'occupant-newcomer',
      })

      const result = mergeArchive(
        [departed, newcomer],
        [msg('older', '2024-01-15T10:01:00Z')],
        'backward',
        collisionConfig,
      )

      expect(result.merged).toContain(departed)
      expect(result.merged).not.toContain(newcomer)
      expect(result.newestEvicted).toBe(true)
    })

    it('forward merge sorts newer messages in and keeps the newest', () => {
      const newer = [msg('m8', '2024-01-15T10:08:00Z'), msg('m7', '2024-01-15T10:07:00Z')]
      const result = mergeArchive(resident, newer, 'forward', cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m6', 'm7', 'm8'])
      expect(result.newestEvicted).toBe(false)
    })

    it('reports no new messages when the batch is all duplicates', () => {
      const result = mergeArchive(resident, [{ ...resident[0] }], 'forward', cfg)

      expect(result.newMessages).toEqual([])
      expect(result.merged).toBe(resident)
    })

    it('backfills archive ids onto resident messages before deduping (both directions)', () => {
      const own = msg('own-1', '2024-01-15T10:06:30Z', { originId: 'origin-9' })
      const archiveEcho = { ...own, stanzaId: 'arch-9' }

      const result = mergeArchive([...resident, own], [archiveEcho], 'forward', { ...cfg, windowSize: 10 })

      const patchedResident = result.merged.find((m) => m.id === 'own-1')
      expect(patchedResident?.stanzaId).toBe('arch-9')
      expect(result.patched.map((p) => p.id)).toEqual(['own-1'])
      // The echo itself still dedups away
      expect(result.newMessages).toEqual([])
    })
  })

  describe('mergeArchive fetch-latest mode', () => {
    it('merges a latest page ABOVE resident history with full sort + keep-newest', () => {
      const existing = [
        msg('old-1', '2026-06-01T10:00:00Z'),
        msg('old-2', '2026-06-01T11:00:00Z'),
      ]
      const incoming = [
        msg('new-1', '2026-07-16T09:00:00Z'),
        msg('new-2', '2026-07-16T10:00:00Z'),
      ]

      const result = mergeArchive(existing, incoming, 'backward', { ...cfg, windowSize: 4 }, true)

      expect(result.merged.map((m) => m.id)).toEqual(['old-1', 'old-2', 'new-1', 'new-2'])
      expect(result.newestEvicted).toBe(false)
    })

    it('keeps the NEWEST window when the merge exceeds the cap (window jumps to live)', () => {
      const existing = Array.from({ length: 4 }, (_, i) =>
        msg(`old-${i}`, new Date(2026, 5, 1, 10, i).toISOString())
      )
      const incoming = Array.from({ length: 3 }, (_, i) =>
        msg(`new-${i}`, new Date(2026, 6, 16, 10, i).toISOString())
      )

      const result = mergeArchive(existing, incoming, 'backward', { ...cfg, windowSize: 4 }, true)

      expect(result.merged.map((m) => m.id)).toEqual(['old-3', 'new-0', 'new-1', 'new-2'])
      expect(result.newestEvicted).toBe(false)
    })

    it('plain backward merges are unchanged when isFetchLatest is false', () => {
      const existing = [msg('new-1', '2026-07-16T10:00:00Z')]
      const incoming = [msg('old-1', '2026-06-01T10:00:00Z')]

      const result = mergeArchive(existing, incoming, 'backward', cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['old-1', 'new-1'])
    })
  })

  describe('loadOlderSlice', () => {
    it('dedupes, sorts, and keeps the oldest on overflow, reporting the slide', () => {
      const current = [msg('m4', '2024-01-15T10:04:00Z'), msg('m5', '2024-01-15T10:05:00Z')]
      const batch = [
        { ...current[0] }, // overlap at the before: boundary
        msg('m2', '2024-01-15T10:02:00Z'),
        msg('m1', '2024-01-15T10:01:00Z'), // out of order
      ]

      const result = loadOlderSlice(current, batch, cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m1', 'm2', 'm4'])
      expect(result.newestEvicted).toBe(true)
    })

    it('reports eviction when the retained tail belongs to another same-id occupant', () => {
      const collisionConfig = { ...cfg, kind: 'room' as const, windowSize: 2 }
      const departed = msg('shared', '2024-01-15T10:03:00Z', {
        from: 'room@conference.example.com/Alice',
        occupantId: 'occupant-departed',
      })
      const newcomer = msg('shared', '2024-01-15T10:04:00Z', {
        from: departed.from,
        occupantId: 'occupant-newcomer',
      })

      const result = loadOlderSlice(
        [departed, newcomer],
        [msg('older', '2024-01-15T10:01:00Z')],
        collisionConfig,
      )

      expect(result.merged).toContain(departed)
      expect(result.merged).not.toContain(newcomer)
      expect(result.newestEvicted).toBe(true)
    })

    it('does not report a slide when the batch fits under the bound', () => {
      const current = [msg('m4', '2024-01-15T10:04:00Z')]
      const result = loadOlderSlice(current, [msg('m3', '2024-01-15T10:03:00Z')], cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m3', 'm4'])
      expect(result.newestEvicted).toBe(false)
    })
  })

  describe('loadNewerSlice', () => {
    it('dedupes, sorts, and keeps the newest on overflow', () => {
      const current = [msg('m1', '2024-01-15T10:01:00Z'), msg('m2', '2024-01-15T10:02:00Z')]
      const batch = [
        msg('m4', '2024-01-15T10:04:00Z'), // out of order
        { ...current[1] }, // overlap at the after: boundary
        msg('m3', '2024-01-15T10:03:00Z'),
      ]

      const result = loadNewerSlice(current, batch, cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m2', 'm3', 'm4'])
    })
  })

  describe('latestSlice', () => {
    it('merges a cache slice into the resident array keeping the newest', () => {
      const current = [msg('m2', '2024-01-15T10:02:00Z')]
      const batch = [msg('m3', '2024-01-15T10:03:00Z'), { ...current[0] }, msg('m1', '2024-01-15T10:01:00Z')]

      const result = latestSlice(current, batch, cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
    })
  })

  describe('aroundSlice', () => {
    const isAnchor = (messages: readonly TestMsg[]) => messages.findIndex((m) => m.id === 'anchor')
    const minute = (id: string, n: number) => msg(id, `2024-01-15T10:${String(n).padStart(2, '0')}:00Z`)

    it('keeps the anchor when more than the bound of messages are newer, reporting the slide', () => {
      const current = [minute('m7', 7), minute('m8', 8), minute('m9', 9)]
      const batch = [minute('m3', 3), minute('anchor', 4), minute('m5', 5), minute('m6', 6), ...current.map((m) => ({ ...m }))]

      const result = aroundSlice(current, batch, isAnchor, 1, cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m3', 'anchor', 'm5'])
      expect(result.newestEvicted).toBe(true)
    })

    it('never lets the context above push the anchor out of the window', () => {
      const batch = [minute('m1', 1), minute('m2', 2), minute('m3', 3), minute('anchor', 4), minute('m5', 5)]

      const result = aroundSlice([], batch, isAnchor, 50, cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m2', 'm3', 'anchor'])
    })

    it('keeps the newest when the anchor is not in the merged slice', () => {
      const batch = [minute('m3', 3), minute('m4', 4), minute('m5', 5), minute('m6', 6)]

      const result = aroundSlice([], batch, isAnchor, 1, cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['m4', 'm5', 'm6'])
      expect(result.newestEvicted).toBe(false)
    })

    it('does not trim or report a slide under the bound', () => {
      const current = [minute('m6', 6)]
      const result = aroundSlice(current, [minute('anchor', 4), minute('m5', 5)], isAnchor, 1, cfg)

      expect(result.merged.map((m) => m.id)).toEqual(['anchor', 'm5', 'm6'])
      expect(result.newestEvicted).toBe(false)
    })
  })
})

describe.each([
  ['aroundSlice', (resident: TestMsg[], cached: TestMsg[], config: TimelineConfig<TestMsg>) =>
    aroundSlice(resident, cached, rows => rows.findIndex(row => row.id === 'm50'), 50, config)],
  ['latestSlice', latestSlice<TestMsg>],
  ['loadOlderSlice', loadOlderSlice<TestMsg>],
  ['loadNewerSlice', loadNewerSlice<TestMsg>],
] as const)('%s cache identity lookup', (_name, merge) => {
  it('bounds identity-key work by the number of resident and cached messages', () => {
    const cached = Array.from({ length: 600 }, (_, i) => msg(`m${i}`, '2024-01-15T10:00:00Z', {
      timestamp: new Date(i * 1000), stanzaId: `archive-${i}`, originId: `origin-${i}`,
    }))
    const resident = cached.slice(100).map(message => ({ ...message }))
    let keyReads = 0
    const result = merge(resident, cached, {
      ...cfg,
      windowSize: 500,
      getKeys: message => { keyReads++; return getKeys(message) },
    })

    expect(result.newMessages).toEqual(cached.slice(0, 100))
    expect(result.merged).toHaveLength(500)
    expect(keyReads).toBeLessThanOrEqual(3 * (resident.length + cached.length))
  })

  it('keeps ambiguous and conflicting occupants while deduplicating confirmed copies', () => {
    const first = msg('reused', '2024-01-15T10:00:00Z', { occupantId: 'first', originId: 'origin-first' })
    const second = { ...first, occupantId: 'second', originId: 'origin-second' }
    const ambiguous = { ...first, occupantId: undefined, originId: undefined }
    const conflict = { ...first, occupantId: 'third' }
    const result = merge([first, second], [{ ...first }, { ...second }, ambiguous, conflict], {
      ...cfg, kind: 'room', windowSize: 10,
    })

    expect(result.newMessages).toEqual([ambiguous, conflict])
    expect(result.merged).toHaveLength(4)
    expect(result.merged).toEqual(expect.arrayContaining([first, second, ambiguous, conflict]))
  })
})

describe('a window parked off the live edge', () => {
  const parked = [msg('m1', '2024-01-15T10:01:00Z'), msg('m2', '2024-01-15T10:02:00Z')]
  const newer = msg('m9', '2024-01-15T10:09:00Z')

  it('keeps forward and fetch-latest pages out of the resident window, still backfilling archive ids', () => {
    for (const [direction, isFetchLatest] of [['forward', false], ['backward', true]] as const) {
      const result = mergeArchive(parked, [{ ...parked[1], stanzaId: 'arch-2' }, newer], direction, cfg, isFetchLatest, false)

      expect(result.gated).toBe(true)
      expect(result.resident.map((m) => [m.id, m.stanzaId])).toEqual([['m1', undefined], ['m2', 'arch-2']])
      expect(result.merged).toContainEqual(newer)
      expect(result.newMessages).toEqual([newer])
    }
  })

  it('still takes an older backward page', () => {
    const older = msg('m0', '2024-01-15T10:00:00Z')
    const result = mergeArchive(parked, [older], 'backward', cfg, false, false)

    expect(result.gated).toBe(false)
    expect(result.resident.map((m) => m.id)).toEqual(['m0', 'm1', 'm2'])
  })

  it('seeds catch-up from the latest cached slice, or from the window when the cache has none', () => {
    const cached = [newer]

    expect(catchUpSeed(parked, false, cached)).toBe(cached)
    expect(catchUpSeed(parked, false, [])).toBe(parked)
    expect(catchUpSeed(parked, true, cached)).toBe(parked)
  })
})

describe('messageTimeline slice results', () => {
  const cfgLocal = {
    getKeys,
    sameMessage,
    getMergeCandidates: mergeableOccupantCandidates,
    windowSize: 3,
    kind: 'chat' as const,
  }

  it('slice loads report new messages and keep the input reference on all-duplicate batches', () => {
    const current = [msg('m1', '2024-01-15T10:01:00Z')]

    const older = loadOlderSlice(current, [{ ...current[0] }], cfgLocal)
    expect(older.merged).toBe(current)
    expect(older.newMessages).toEqual([])
    expect(older.newestEvicted).toBe(false)

    const newer = loadNewerSlice(current, [{ ...current[0] }], cfgLocal)
    expect(newer.merged).toBe(current)
    expect(newer.newMessages).toEqual([])

    const latest = latestSlice(current, [{ ...current[0] }], cfgLocal)
    expect(latest.merged).toBe(current)
    expect(latest.newMessages).toEqual([])
  })
})


describe('hidden rows at the resident bound', () => {
  const hiddenConfig = { ...cfg, windowSize: 4, isHidden: (m: TestMsg) => m.id.startsWith('spam') }
  const anchor = msg('anchor', '2024-01-15T11:00:00Z')
  const visible = msg('older', '2024-01-15T09:00:00Z')
  const spam = Array.from({ length: 20 }, (_, i) => msg(`spam-${i}`, `2024-01-15T10:${String(i).padStart(2, '0')}:00Z`))

  it('retains visible anchors across a backward archive batch larger than the window', () => {
    const result = mergeArchive([anchor], spam, 'backward', hiddenConfig)
    expect(result.merged).toContain(anchor)
    expect(result.merged[0]).toBe(spam[0])
    expect(result.merged.length).toBeLessThanOrEqual(4)
    expect(result.newMessages).toEqual(spam)
    expect(result.newestEvicted).toBe(false)
  })

  it.each(['older', 'newer'] as const)('keeps both sides of hidden %s cache pages', direction => {
    const result = direction === 'older'
      ? loadOlderSlice([anchor], [visible, ...spam], hiddenConfig)
      : loadNewerSlice([visible], [...spam, anchor], hiddenConfig)
    expect(result.merged).toContain(anchor)
    expect(result.merged).toContain(visible)
    expect(result.merged.length).toBeLessThanOrEqual(4)
  })
})
