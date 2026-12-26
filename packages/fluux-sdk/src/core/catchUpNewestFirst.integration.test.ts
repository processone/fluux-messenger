/**
 * GitHub #298: an open room or chat shows its newest messages after the second archive request.
 * Real stores, IndexedDB and MAM sit behind an RSM-faithful archive (faithfulArchive.testHelpers).
 * Expected end states are main's: the order of requests changes, the held rows, gap list, coverage
 * record and caught-up flag do not. Archive ids are s-<n>; 20 rows (s-0..s-19) are held.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localStorageMock } from './sideEffects.testHelpers'
import {
  createArchiveHarness, archiveRow, settle, stretchIsMarked, ROOM_JID, OWN_JID,
  type ArchiveHarness, type ArchiveKind, type ArchiveRequest,
} from './faithfulArchive.testHelpers'
import { roomStore } from '../stores/roomStore'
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

/** Main's end state per size: held rows, gap list, coverage record and caught-up flag. */
const MAIN_END_STATE: Record<number, { rows: number; gaps: Array<[string, string | undefined]>; coverage: object }> = {
  80: { rows: 100, gaps: [], coverage: FULL_COVERAGE },
  140: { rows: 160, gaps: [], coverage: FULL_COVERAGE },
  250: { rows: 270, gaps: [], coverage: FULL_COVERAGE },
  500: { rows: 370, gaps: [['s-319', 's-470']], coverage: { bottomId: 's-470', countBottomId: 's-470', topId: 's-519' } },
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
    rows: (await h.cachedStanzaIds()).size,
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
    expect(end).toMatchObject({ rows: 270, coverage: FULL_COVERAGE, caughtUp: true })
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

void OWN_JID
