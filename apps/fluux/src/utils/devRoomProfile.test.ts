/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { roomStore } from '@fluux/sdk'
import { startDevRoomProfile } from './devRoomProfile'
import { roomListCommitted } from './roomOpenTiming'
import { observeRoomTiming } from './observeRoomTiming'

vi.unmock('@fluux/sdk')

const jid = 'private@conference.example'
const row = {
  id: 'secret-id', from: jid + '/nick', roomJid: jid, nick: 'nick', type: 'groupchat' as const,
  timestamp: new Date(), body: 'secret-text', isOutgoing: false, stanzaId: 'stanza',
  originId: undefined, occupantId: undefined,
}
const load = vi.fn(async () => [row])
const initial = roomStore.getState()
let profile: ReturnType<typeof startDevRoomProfile>
let visible: IntersectionObserverCallback
const disconnect = vi.fn()
const list = document.createElement('div')
list.innerHTML = '<div class="message-hover-surface"></div>'

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: IntersectionObserverCallback) { visible = cb }
    observe() {}
    disconnect = disconnect
  })
  document.body.replaceChildren(list)
  roomStore.setState({ loadMessagesFromCache: load })
  profile = startDevRoomProfile('app')
})

afterEach(() => {
  profile.stop()
  roomStore.setState(initial, true)
  localStorage.clear()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function open(ms: number, resident = true) {
  roomStore.setState({ activeRoomJid: null, messages: new Map([[jid, resident ? [row] : []]]) })
  load.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(ms)
    return [row]
  })
  await roomStore.getState().activateRoom(jid)
}

function paint(ms: number) {
  roomListCommitted(jid, list)
  vi.advanceTimersByTime(ms)
  visible([{
    target: list.firstElementChild, isIntersecting: true, time: performance.now(),
    intersectionRect: { width: 10, height: 10 },
  } as IntersectionObserverEntry], {} as IntersectionObserver)
}

it('counts fast visible frames, shares slow logs and drops superseded frames', async () => {
  const log = vi.fn()
  const detach = observeRoomTiming({ log })
  try {
    await open(4)
    paint(6)
    await open(8)
    roomListCommitted(jid, list)
    const stale = visible
    await open(20)
    stale([], {} as IntersectionObserver)
    paint(110)
    expect(log).toHaveBeenCalledTimes(1)
    expect(profile.snapshot()).toMatchObject({
      completed: 3, candidates: 3, visibleMs: { samples: 2, p50: 10, p95: 130 },
      potentialMs: { total: 32, samples: 3, p50: 8, p95: 20 },
    })
  } finally { detach() }
})

it('reports at 20 across reloads, keeps demo separate and persists no message data', async () => {
  for (let i = 0; i < 19; i++) await open(5)
  paint(12)
  window.dispatchEvent(new Event('pagehide'))
  expect(localStorage.length).toBe(1)
  expect(JSON.stringify(localStorage)).not.toMatch(/private@|secret|nick|stanza/)
  expect(console.info).not.toHaveBeenCalled()
  profile.stop()
  profile = startDevRoomProfile('demo')
  expect(profile.snapshot().completed).toBe(0)
  profile.stop()
  profile = startDevRoomProfile('app')
  await open(30, false)
  vi.advanceTimersByTime(600)
  expect(console.info).toHaveBeenCalledExactlyOnceWith('[Room Activation Profile]', expect.objectContaining({
    completed: 20, candidates: 19, candidatePercent: 95, reasons: { emptyMemory: 1 },
    visibleMs: { samples: 1, p50: 17, p95: 17 },
  }))
  profile.reset()
  profile.stop()
  await open(1)
  profile = startDevRoomProfile('app')
  expect(profile.snapshot().completed).toBe(0)
})

it('keeps bounded, independent summaries by build and ignores unrelated storage fields', async () => {
  await open(1)
  profile.stop()
  const key = localStorage.key(0)!
  const [saved] = JSON.parse(localStorage.getItem(key)!)
  localStorage.setItem(key, JSON.stringify(Array.from({ length: 7 }, (_, i) => ({
    ...saved, build: '1.0@sha' + i, reasons: { 'private@example': 1 }, unknown: 'secret',
  }))))
  profile = startDevRoomProfile('app')
  expect(profile.snapshot().completed).toBe(0)
  expect(profile.history()).toHaveLength(5)
  expect(profile.history()[1]).toMatchObject({ build: '1.0@sha0', completed: 1 })
  expect(JSON.stringify(profile.history())).not.toMatch(/secret|private@/)
})

it('continues in memory with corrupt or unavailable storage', async () => {
  await open(1)
  profile.stop()
  localStorage.setItem(localStorage.key(0)!, '{')
  profile = startDevRoomProfile('app')
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
  await open(7)
  vi.advanceTimersByTime(600)
  expect(profile.snapshot()).toMatchObject({ completed: 1, potentialMs: { total: 7 } })
})

it('merges intervening writes from another tab before saving', async () => {
  await open(4)
  window.dispatchEvent(new Event('pagehide'))
  const key = localStorage.key(0)!
  const [other] = JSON.parse(localStorage.getItem(key)!)
  await open(8)
  localStorage.setItem(key, JSON.stringify([{ ...other, completed: 2, reasons: { emptyMemory: 1 } }]))
  profile.stop()
  profile = startDevRoomProfile('app')
  expect(profile.snapshot()).toMatchObject({
    completed: 3, candidates: 2, reasons: { emptyMemory: 1 }, potentialMs: { total: 12, samples: 2 },
  })
})

it('bounds both timing distributions while retaining all opening counts', async () => {
  for (let i = 0; i < 513; i++) {
    await open(1)
    paint(1)
  }
  expect(profile.snapshot()).toMatchObject({
    completed: 513, candidates: 513, potentialMs: { samples: 512, total: 513 }, visibleMs: { samples: 512 },
  })
  vi.advanceTimersByTime(600)
  expect(console.info).toHaveBeenCalledTimes(25)
})

it('shares fast switch timings with a benchmark without disturbing the development profile', async () => {
  const sample = vi.fn()
  const detach = observeRoomTiming({ visible: sample })
  try {
    await open(4)
    paint(6)
    expect(sample).toHaveBeenCalledWith(expect.any(Number), 10, {
      cacheMs: 4, otherActivationMs: 0, reactCommitWaitMs: 0, visibleFrameWaitMs: 6, initialRows: 1,
    })
    expect(profile.snapshot().visibleMs.samples).toBe(1)
  } finally { detach() }
})
