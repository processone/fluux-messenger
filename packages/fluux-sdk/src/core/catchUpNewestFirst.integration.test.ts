/**
 * GitHub #298: an open room or chat shows its newest messages after the second archive request.
 * Real stores, IndexedDB and MAM sit behind an RSM-faithful archive (faithfulArchive.testHelpers).
 * Expected end states are main's: the order of requests changes, the held rows, gap list, coverage
 * record and caught-up flag do not. Archive ids are s-<n>; 20 rows (s-0..s-19) are held.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { localStorageMock } from './sideEffects.testHelpers'
import {
  createArchiveHarness, archiveRow, archiveIndex, settle, stretchIsMarked, ROOM_JID, OWN_JID,
  type ArchiveHarness, type ArchiveKind, type ArchiveRequest,
} from './faithfulArchive.testHelpers'
import { roomStore } from '../stores/roomStore'
import { chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import * as cache from '../utils/messageCache'
import type { Message, RoomMessage } from './types'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const HELD = 20
const FULL_COVERAGE = { bottomId: 's-0', countBottomId: 's-0' }

/** What an open entity must send, per size missed (80 and under one page: a single request). */
const OPEN_REQUESTS: Record<number, Array<Pick<ArchiveRequest, 'mode' | 'cursor'>>> = {
  80: [{ mode: 'after', cursor: 's-19' }],
  140: [{ mode: 'after', cursor: 's-19' }, { mode: 'newest' }, { mode: 'after', cursor: 's-119' }],
  250: [{ mode: 'after', cursor: 's-19' }, { mode: 'newest' }, { mode: 'after', cursor: 's-119' }, { mode: 'after', cursor: 's-219' }],
  500: [{ mode: 'after', cursor: 's-19' }, { mode: 'newest' }, { mode: 'after', cursor: 's-119' }, { mode: 'after', cursor: 's-219' }, { mode: 'newest' }],
}

const MAIN_NO_RECORD_COVERAGE = { bottomId: 's-19', countBottomId: 's-19' }

/** Main's end state per size: held rows, gap list, coverage record and caught-up flag. */
const MAIN_END_STATE: Record<number, { cached: string; gaps: Array<[string, string | undefined]>; coverage: object }> = {
  80: { cached: 's-0..s-99', gaps: [], coverage: FULL_COVERAGE },
  140: { cached: 's-0..s-159', gaps: [], coverage: FULL_COVERAGE },
  250: { cached: 's-0..s-269', gaps: [], coverage: FULL_COVERAGE },
  500: { cached: 's-0..s-319,s-470..s-519', gaps: [['s-319', 's-470']], coverage: { bottomId: 's-470', countBottomId: 's-470', topId: 's-519' } },
}

/** Cached archive ids as contiguous ranges, oldest first. */
function ranges(ids: Set<string>): string {
  const sorted = [...ids].map(archiveIndex).sort((a, b) => a - b)
  const out: string[] = []
  for (const n of sorted) {
    const last = out.at(-1)
    if (last && last.endsWith(`s-${n - 1}`)) out[out.length - 1] = `${last.split('..')[0]}..s-${n}`
    else out.push(`s-${n}..s-${n}`)
  }
  return out.map(r => { const [a, b] = r.split('..'); return a === b ? a : r }).join(',')
}

let harness: ArchiveHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

async function expectEveryMissingStretchMarked(h: ArchiveHarness): Promise<void> {
  for (const stretch of await h.missingStretches()) {
    expect(stretchIsMarked(stretch, h.gaps()), `stretch s-${stretch[0]}..s-${stretch[1]} has a recorded gap`).toBe(true)
  }
}

async function endState(h: ArchiveHarness) {
  return {
    cached: ranges(await h.cachedStanzaIds()),
    gaps: h.gaps().map(g => [g.startId, g.endId] as [string, string | undefined]),
    coverage: h.coverage(),
    caughtUp: h.caughtUp(),
  }
}

describe.each<ArchiveKind>(['room', 'chat'])('open %s catch-up shows the newest page early', (kind) => {
  const sizes = kind === 'room' ? [80, 140, 250, 500] : [500]
  it.each(sizes)('%i missed with 20 held ends in the state main ends in', async (missed) => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, missed)
    await harness.catchUp(true)

    expect(harness.requests.map(({ mode, cursor }) => ({ mode, ...(cursor ? { cursor } : {}) }))).toEqual(OPEN_REQUESTS[missed])
    const expected = MAIN_END_STATE[missed]
    expect(await endState(harness)).toEqual({ ...expected, caughtUp: true })
    expect(harness.resident().at(-1)?.stanzaId).toBe(`s-${HELD + missed - 1}`)
  })

  if (kind === 'chat') {
    it('has the newest messages resident before the third request leaves', async () => {
      harness = await createArchiveHarness('chat')
      await harness.seed(HELD, 500)
      const h = harness
      let residentNewestAtThird: string | undefined
      h.onRequest = (_request, index) => { if (index === 2) residentNewestAtThird = h.resident().at(-1)?.stanzaId }
      await h.catchUp(true)
      expect(residentNewestAtThird).toBe('s-519')
    })
  }
})

describe('open room request order', () => {
  it('has the newest messages resident when the third request leaves', async () => {
    harness = await createArchiveHarness('room')
    await harness.seed(HELD, 250)
    const h = harness
    let residentNewestAtThird: string | undefined
    h.onRequest = (_request, index) => { if (index === 2) residentNewestAtThird = h.resident().at(-1)?.stanzaId }
    await h.catchUp(true)
    expect(residentNewestAtThird).toBe('s-269')
  })

  it.each([140, 250, 500])('leaves no missing stretch without a recorded gap after any request (%i missed)', async (missed) => {
    harness = await createArchiveHarness('room')
    await harness.seed(HELD, missed)
    const h = harness
    const checked: number[] = []
    h.onRequest = async (_request, index) => {
      await settle(300)
      if (index > 0) { await expectEveryMissingStretchMarked(h); checked.push(index) }
    }
    await h.catchUp(true)
    await expectEveryMissingStretchMarked(h)
    expect(checked).toEqual(OPEN_REQUESTS[missed].slice(1).map((_, i) => i + 1))
  })

  it.each<ArchiveKind>(['room', 'chat'])('marks the seam in the same update that shows the newest rows while %s writes land late', async (kind) => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 250)
    const h = harness
    const save = cache.saveMessages
    vi.spyOn(cache, 'saveMessages').mockImplementation(async (...args) => {
      await new Promise<void>(resolve => setTimeout(resolve, 300))
      return (save as (...a: unknown[]) => Promise<boolean>)(...args)
    })
    // What a reader sees after every store update: no stretch between two shown rows is unmarked.
    const unmarkedWhenShown: string[] = []
    let newestShown = false
    const check = () => {
      const shown = h.resident().map(m => archiveIndex(m.stanzaId)).filter(Number.isFinite).sort((a, b) => a - b)
      if (shown.at(-1)! >= 200) newestShown = true
      for (let i = 1; i < shown.length; i++) {
        if (shown[i] - shown[i - 1] > 1 && !stretchIsMarked([shown[i - 1] + 1, shown[i] - 1], h.gaps())) {
          unmarkedWhenShown.push(`s-${shown[i - 1] + 1}..s-${shown[i] - 1}`)
        }
      }
    }
    const store = kind === 'room' ? roomStore : chatStore
    const unsubscribe = (store as typeof roomStore).subscribe(check)
    await h.catchUp(true)
    unsubscribe()
    await settle(3000)
    expect(newestShown).toBe(true)
    expect(unmarkedWhenShown).toEqual([])
    expect(await endState(h)).toMatchObject({ cached: 's-0..s-269', coverage: FULL_COVERAGE, caughtUp: true })
    await expectEveryMissingStretchMarked(h)
  })

  it('holds a live message that arrives during the walk once, and it stays the preview', async () => {
    harness = await createArchiveHarness('room')
    await harness.seed(HELD, 140)
    const h = harness
    const live = archiveRow('room', HELD + 140) as RoomMessage & { stanzaId: string }
    h.onRequest = (_request, index) => {
      if (index !== 2) return
      h.archive.push(live)
      roomStore.getState().addMessage(ROOM_JID, { ...live, from: `${ROOM_JID}/alice` })
    }
    await h.catchUp(true)
    await settle(500)
    expect(h.resident().filter(m => m.stanzaId === 's-160')).toHaveLength(1)
    expect((await cache.getMessages('room', ROOM_JID)).filter(m => m.stanzaId === 's-160')).toHaveLength(1)
    expect(roomStore.getState().roomMeta.get(ROOM_JID)?.lastMessage?.stanzaId).toBe('s-160')
    expect(h.gaps()).toEqual([])
    expect(h.caughtUp()).toBe(true)
  })

  it('leaves an older closed gap below the held edge as it was', async () => {
    harness = await createArchiveHarness('room')
    const older = { start: archiveRow('room', 4).timestamp.getTime(), end: archiveRow('room', 9).timestamp.getTime(), startId: 's-4', endId: 's-9' }
    await harness.seed(HELD, 250, { gaps: [older], skipHeldIds: [5, 6, 7, 8] })
    await harness.catchUp(true)
    expect(harness.gaps()).toEqual([older])
    expect(await harness.missingStretches()).toEqual([[5, 8]])
    expect(harness.coverage()).toEqual(FULL_COVERAGE)
  })
})

describe('background catch-up keeps main\'s order', () => {
  it('walks 3 forward pages, then one newest page, for 500 missed', async () => {
    harness = await createArchiveHarness('room')
    await harness.seed(HELD, 500)
    await harness.catchUp(false)
    expect(harness.requests.map(({ mode, cursor }) => ({ mode, ...(cursor ? { cursor } : {}) }))).toEqual([
      { mode: 'after', cursor: 's-19' }, { mode: 'after', cursor: 's-119' }, { mode: 'after', cursor: 's-219' }, { mode: 'newest' },
    ])
    expect(await endState(harness)).toEqual({ ...MAIN_END_STATE[500], caughtUp: true })
  })
})

describe.each<ArchiveKind>(['room', 'chat'])('open %s catch-up walk evidence', (kind) => {
  it.each([{ queriesDone: 1, sent: 1 }, { queriesDone: 3, sent: 4 }])(
    'stops sending when the session is replaced as query $queriesDone finishes', async ({ queriesDone, sent }) => {
      harness = await createArchiveHarness(kind)
      await harness.seed(HELD, 500)
      const h = harness
      let finished = 0
      h.onEmit = (event, payload) => {
        if (event === `${kind}:history-loading` && (payload as { isLoading: boolean }).isLoading === false && ++finished === queriesDone) {
          connectionStore.setState({ jid: 'other@example.test/lab' })
        }
      }
      await expect(h.catchUp(true)).rejects.toMatchObject({ name: 'AbortError' })
      expect(h.requests).toHaveLength(sent)
    })

  it('bootstraps coverage from the held edge, as main does, when no record exists', async () => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 140, { noCoverage: true })
    await harness.catchUp(true)
    expect(harness.coverage()).toEqual(MAIN_NO_RECORD_COVERAGE)
  })

  it('does not certify coverage over a modification the probe page carried', async () => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 140, { noCoverage: true, retractions: { 30: 'm25' } })
    await harness.catchUp(true)
    expect(harness.coverage()).toBeUndefined()
  })
})

/** The gaps a reload would read back from storage. */
function persistedGaps(kind: ArchiveKind): Array<{ end?: number }> {
  const store = (localStorage as unknown as { _store: Record<string, string> })._store
  const key = Object.keys(store).find(name => name.startsWith(kind === 'room' ? 'fluux-room-gaps:' : 'xmpp-chat-storage:'))
  if (!key) return []
  const parsed = JSON.parse(store[key]) as unknown
  const entries = (kind === 'room' ? parsed : (parsed as { state: { conversationGaps: unknown } }).state.conversationGaps) as Array<[string, Array<{ end?: number }>]>
  return entries.flatMap(([, list]) => list)
}

/** Fails the first write of a page whose newest row is `newestIndex`, as a full or locked cache would. */
function failSaveOfPageEndingAt(newestIndex: number, minRows = 1): { fired: () => boolean } {
  const save = cache.saveMessages
  let failed = false
  vi.spyOn(cache, 'saveMessages').mockImplementation(async (...args: Parameters<typeof cache.saveMessages>) => {
    const rows = args[1] as Array<{ stanzaId?: string }>
    if (!failed && rows.length >= minRows && Math.max(...rows.map(row => archiveIndex(row.stanzaId))) === newestIndex) { failed = true; return false }
    return (save as (...a: unknown[]) => Promise<boolean>)(...args)
  })
  return { fired: () => failed }
}

describe.each<ArchiveKind>(['room', 'chat'])('open %s catch-up with a failed write', (kind) => {
  it('stores the rows of a failed preview write when the walk repeats them', async () => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 140)
    const failure = failSaveOfPageEndingAt(159)
    await harness.catchUp(true)
    expect(failure.fired()).toBe(true)
    // Main has no early write to fail: the completed walk ends with its rows, no gap and its record.
    expect(await endState(harness)).toMatchObject({ cached: 's-0..s-159', gaps: [], coverage: FULL_COVERAGE, caughtUp: true })
  })

  it('persists an open seam until the newest page is stored', async () => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 250)
    const h = harness
    const failure = failSaveOfPageEndingAt(269, 40)
    let seamAtResume: Array<{ end?: number }> = []
    h.onRequest = async (_request, index) => {
      if (index === 1) {
        // A live copy of the newest archived row is cached before the page lands.
        const live = archiveRow(kind, 269)
        if (kind === 'room') roomStore.getState().addMessage(ROOM_JID, { ...live, from: `${ROOM_JID}/alice` } as RoomMessage)
        else chatStore.getState().addMessage({ ...live, isOutgoing: false } as Message)
      }
      if (index === 2) {
        seamAtResume = [...h.gaps()]
        await expectEveryMissingStretchMarked(h)
      }
    }
    await h.catchUp(true)
    expect(failure.fired()).toBe(true)
    expect(seamAtResume.length).toBeGreaterThan(0)
    expect(seamAtResume.every(gap => gap.end === undefined)).toBe(true)
  })

  it('keeps the seam open in the store while the newest page is still being written', async () => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 250)
    const h = harness
    const save = cache.saveMessages
    h.onRequest = (_request, index) => {
      if (index !== 1) return
      // A live copy of the newest archived row is cached before the page lands.
      const live = archiveRow(kind, 269)
      if (kind === 'room') roomStore.getState().addMessage(ROOM_JID, { ...live, from: `${ROOM_JID}/alice` } as RoomMessage)
      else chatStore.getState().addMessage({ ...live, isOutgoing: false } as Message)
    }
    let persistedWhilePending: Array<{ end?: number }> | undefined
    vi.spyOn(cache, 'saveMessages').mockImplementation(async (...args: Parameters<typeof cache.saveMessages>) => {
      const rows = args[1] as Array<{ stanzaId?: string }>
      if (persistedWhilePending === undefined && rows.length >= 40 && Math.max(...rows.map(row => archiveIndex(row.stanzaId))) === 269) {
        await new Promise(resolve => setTimeout(resolve, 500))
        persistedWhilePending = persistedGaps(kind)
      }
      return (save as (...a: unknown[]) => Promise<boolean>)(...args)
    })
    await h.catchUp(true)
    // A reload while the write is pending reads these gaps; a closed bound would name unstored rows.
    expect(persistedWhilePending?.length).toBeGreaterThan(0)
    expect(persistedWhilePending?.every(gap => gap.end === undefined)).toBe(true)
  })

  it('keeps every stretch missing from the cache marked when the newest page write fails', async () => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 250)
    const h = harness
    const failure = failSaveOfPageEndingAt(269)
    h.onRequest = async (_request, index) => { if (index > 0) await expectEveryMissingStretchMarked(h) }
    await h.catchUp(true)
    expect(failure.fired()).toBe(true)
    await expectEveryMissingStretchMarked(h)
    expect(ranges(await h.cachedStanzaIds())).toBe('s-0..s-269')
  })

  it('stores the preview rows when a live message arrives before the preview is merged', async () => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 140)
    const h = harness
    const failure = failSaveOfPageEndingAt(159)
    h.onRequest = (_request, index) => {
      if (index !== 1) return
      const live = { ...archiveRow(kind, 300), id: 'live-300', stanzaId: undefined }
      if (kind === 'room') roomStore.getState().addMessage(ROOM_JID, { ...live, from: `${ROOM_JID}/alice` } as RoomMessage)
      else chatStore.getState().addMessage({ ...live, isDelayed: true } as Message, { resentAfterResume: true })
    }
    await h.catchUp(true)
    expect(failure.fired()).toBe(true)
    expect(ranges(await h.cachedStanzaIds())).toBe('s-0..s-159')
    // The late failure must not reopen the marker a completed walk cleared, as on main.
    expect(h.gaps()).toEqual([])
    expect(h.caughtUp()).toBe(true)
  })
})

describe('open chat catch-up with the preview merge queued behind an arrival', () => {
  it('ends without a marker when every write succeeds', async () => {
    harness = await createArchiveHarness('chat')
    await harness.seed(HELD, 140)
    const h = harness
    const filterReplays = chatStore.getState().filterLegacyChatReplays
    onTestFinished(() => { chatStore.setState({ filterLegacyChatReplays: filterReplays }) })
    h.onRequest = (_request, index) => {
      if (index !== 1) return
      // An arrival whose replay check is open holds the newest page's merge behind it.
      chatStore.setState({ filterLegacyChatReplays: async (rows: Message[]) => { await new Promise(resolve => setTimeout(resolve, 20_000)); return rows } })
      chatStore.getState().addMessage({ ...archiveRow('chat', 500), id: 'live-500', stanzaId: undefined, securityContext: { legacyReplayKey: 'replay-500' } } as unknown as Message)
    }
    await h.catchUp(true)
    expect(await endState(h)).toMatchObject({ gaps: [], coverage: FULL_COVERAGE, caughtUp: true })
    expect(ranges(await h.cachedStanzaIds())).toBe('s-0..s-159')
  })
})

describe('open room catch-up with a failed probe write', () => {
  it.each([140, 250])('keeps every stretch missing from the cache marked when the probe write fails (%i missed)', async (missed) => {
    harness = await createArchiveHarness('room')
    await harness.seed(HELD, missed)
    const h = harness
    const failure = failSaveOfPageEndingAt(119)
    h.onRequest = async (_request, index) => { if (index > 0) await expectEveryMissingStretchMarked(h) }
    await h.catchUp(true)
    expect(failure.fired()).toBe(true)
    await expectEveryMissingStretchMarked(h)
  })
})

describe('open chat catch-up with a live duplicate', () => {
  it('records the seam when a live message repeats the newest archived row', async () => {
    harness = await createArchiveHarness('chat')
    await harness.seed(HELD, 250)
    const h = harness
    h.onRequest = (_request, index) => {
      if (index === 1) chatStore.getState().addMessage({ ...archiveRow('chat', 269), isOutgoing: false } as Message)
    }
    const marked: boolean[] = []
    h.onRequest = ((previous) => async (request: Parameters<NonNullable<ArchiveHarness['onRequest']>>[0], index: number) => {
      previous(request, index)
      // Request two is sent before the newest page is merged; the live row alone is not that page's hole.
      if (index > 1) marked.push((await h.missingStretches()).every(stretch => stretchIsMarked(stretch, h.gaps())))
    })(h.onRequest)
    await h.catchUp(true)
    expect(marked.every(Boolean)).toBe(true)
  })
})

describe('open room catch-up on a slow cache', () => {
  it('sends the newest page without waiting for the probe to be stored', async () => {
    harness = await createArchiveHarness('room')
    await harness.seed(HELD, 250)
    const h = harness
    const save = cache.saveMessages
    vi.spyOn(cache, 'saveMessages').mockImplementation(async (...args) => {
      await new Promise<void>(resolve => setTimeout(resolve, 5000))
      return (save as (...a: unknown[]) => Promise<boolean>)(...args)
    })
    const sentAt: number[] = []
    h.onRequest = () => { sentAt.push(Date.now()) }
    await h.catchUp(true)
    expect(sentAt[1] - sentAt[0]).toBeLessThan(1000)
  })
})

describe('open room catch-up edits', () => {
  it('keeps the order of two edits at one archive time on either side of the probe boundary', async () => {
    harness = await createArchiveHarness('room')
    // s-119 ends the probe page, s-120 starts the resumed walk; both edit m50 at the same archive time.
    await harness.seed(HELD, 250, { corrections: {
      119: { of: 'm50', body: 'first edit', timestampOf: 119 },
      120: { of: 'm50', body: 'second edit', timestampOf: 119 },
    } })
    await harness.catchUp(true)
    expect(harness.resident().find(m => m.id === 'm50')).toMatchObject({ body: 'second edit' })
  })
})

describe('open chat catch-up read marker', () => {
  it('settles a pending marker whose only position was a replay on the probe page', async () => {
    harness = await createArchiveHarness('chat')
    await harness.seed(HELD, 250)
    const h = harness
    const mam = h.mam as unknown as {
      deps: { stores: { chat: { getConversationPendingStanzaId: (id: string) => string | undefined; settleLegacyArchiveMarker: (...args: unknown[]) => Promise<unknown> } } }
      parseArchiveMessage: (...args: unknown[]) => unknown
      confirmConsumedLegacyArchivePosition: (entry: { archiveId: string }) => Promise<unknown>
    }
    const position = { id: 'm30', ownArchiveId: 's-30', ownArchiveBy: OWN_JID, securityContext: { legacyReplayKey: 'replay-30' } }
    const parse = mam.parseArchiveMessage.bind(mam)
    // A replay the view hides: the page yields no row, only a position that can still settle the marker.
    vi.spyOn(mam, 'parseArchiveMessage').mockImplementation((...args: unknown[]) => (args[2] === 's-30' ? undefined : parse(...args)))
    vi.spyOn(mam, 'confirmConsumedLegacyArchivePosition').mockImplementation(async (entry) => (entry.archiveId === 's-30' ? position : undefined))
    vi.spyOn(mam.deps.stores.chat, 'getConversationPendingStanzaId').mockReturnValue('s-30')
    const settle = vi.spyOn(mam.deps.stores.chat, 'settleLegacyArchiveMarker').mockResolvedValue(undefined)
    await h.catchUp(true)
    expect(settle.mock.calls.map(call => (call[0] as { ownArchiveId: string }).ownArchiveId)).toContain('s-30')
  })
})

describe('open chat catch-up retractions', () => {
  it('shows no probe row before the retraction on the next page is applied', async () => {
    harness = await createArchiveHarness('chat')
    await harness.seed(HELD, 250, { retractions: { 130: 'm50' } })
    const h = harness
    let idsAtResume: string[] = []
    h.onRequest = (_request, index) => { if (index === 2) idsAtResume = h.resident().map(m => m.id) }
    await h.catchUp(true)
    expect(idsAtResume).not.toContain('m50')
    expect(h.resident().find(m => m.id === 'm50')).toMatchObject({ isRetracted: true })
  })
})

void OWN_JID
