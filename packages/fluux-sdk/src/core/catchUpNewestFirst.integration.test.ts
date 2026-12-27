/**
 * GitHub #298: an open room or chat shows its newest messages after the second archive request.
 * Real stores, IndexedDB and MAM sit behind an RSM-faithful archive (faithfulArchive.testHelpers).
 * Expected end states are main's: the order of requests changes, the held rows, gap list, coverage
 * record and caught-up flag do not. Archive ids are s-<n>; 20 rows (s-0..s-19) are held.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localStorageMock } from './sideEffects.testHelpers'
import {
  createArchiveHarness, archiveRow, archiveIndex, settle, stretchIsMarked, ROOM_JID, OWN_JID,
  type ArchiveHarness, type ArchiveKind, type ArchiveRequest,
} from './faithfulArchive.testHelpers'
import { roomStore } from '../stores/roomStore'
import { connectionStore } from '../stores/connectionStore'
import * as cache from '../utils/messageCache'
import type { RoomMessage } from './types'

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

  it('keeps every missing stretch marked while archive writes land late', async () => {
    harness = await createArchiveHarness('room')
    await harness.seed(HELD, 250)
    const h = harness
    const save = cache.saveMessages
    vi.spyOn(cache, 'saveMessages').mockImplementation(async (...args) => {
      await new Promise<void>(resolve => setTimeout(resolve, 300))
      return (save as (...a: unknown[]) => Promise<boolean>)(...args)
    })
    h.onRequest = async (_request, index) => { if (index > 0) await expectEveryMissingStretchMarked(h) }
    await h.catchUp(true)
    await settle(3000)
    // Late acknowledgements may leave a stale marker over rows that did arrive, as main does;
    // what must hold is that all rows land, coverage is untouched and no hole is unmarked.
    const end = await endState(h)
    expect(end).toMatchObject({ cached: 's-0..s-269', coverage: FULL_COVERAGE, caughtUp: true })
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
  it('stops sending when the session is replaced as the probe finishes', async () => {
    harness = await createArchiveHarness(kind)
    await harness.seed(HELD, 250)
    const h = harness
    let replaced = false
    h.onEmit = (event, payload) => {
      if (event === `${kind}:history-loading` && (payload as { isLoading: boolean }).isLoading === false && !replaced) {
        replaced = true
        connectionStore.setState({ jid: 'other@example.test/lab' })
      }
    }
    await expect(h.catchUp(true)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.requests).toHaveLength(1)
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
