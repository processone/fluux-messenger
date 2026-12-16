import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChatReadContextQueue } from './chatReadContextQueue'
import type { ChatReadContextControls } from './sideEffectHost'

const carol = { id: 'carol@example.org', marker: 'archive-departure' }
const alex = { id: 'alex@example.org', marker: 'archive-station' }
const sam = { id: 'sam@example.org', marker: 'archive-directions' }
const locallyHeld = { id: 'jo@example.org', marker: 'archive-entrance' }

function deferred() {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  return { held, release }
}

function fixture(advanceArchive: (id: string, controls: ChatReadContextControls, signal: AbortSignal) => Promise<void>) {
  const markers = new Map([locallyHeld, carol, alex, sam].map(({ id, marker }) => [id, marker]))
  const starts: string[] = []
  const applied: string[] = []
  let session = true
  let cacheReady = false
  let selected: string | undefined
  const queue = createChatReadContextQueue({
    current: () => session,
    marker: id => markers.get(id),
    ownsMarker: ({ id, marker }) => markers.get(id) === marker,
    candidates: () => markers.keys(),
    canSpeculate: () => cacheReady,
    needsContext: async ({ id }) => id !== locallyHeld.id,
    eligible: id => id !== selected,
    opening: id => id === selected,
    async load({ id, marker }, current, signal, controls) {
      starts.push(marker)
      await advanceArchive(id, controls, signal)
      return () => { if (current()) applied.push(marker) }
    },
    observe: () => {},
  })
  return { queue, starts, applied, markers,
    readyCache() { cacheReady = true; queue.reconsider() },
    select(id: string) { selected = id; queue.reconsider() },
    disconnect() { session = false; queue.reconsider() },
  }
}

describe('direct-chat opening archive work (FLM-1708)', () => {
  afterEach(() => vi.useRealTimers())

  it('starts only after local and marker readiness and caps the connection wave at two eligible chats', async () => {
    vi.useFakeTimers()
    const first = deferred()
    const second = deferred()
    const f = fixture(id => (id === carol.id ? first : second).held)
    try {
      f.queue.ready()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.starts).toEqual([])
      f.readyCache()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.starts).toEqual([carol.marker])
      f.queue.reconsider(alex.id)
      expect(f.starts).toEqual([carol.marker])
      first.release()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.starts).toEqual([carol.marker, alex.marker])
      second.release()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.starts).toEqual([carol.marker, alex.marker])
      expect(f.applied).toEqual([carol.marker, alex.marker])
    } finally { f.queue.stop() }
  })

  it('continues the same walk past its first page only after the click adopts it', async () => {
    vi.useFakeTimers()
    const pages: string[] = []
    const reply = deferred()
    const f = fixture(async (id, controls) => {
      if (id !== carol.id) return
      controls.trace?.({ phase: 'lookup' })
      pages.push('archive-departure')
      await reply.held
      if (await controls.nextPage()) {
        controls.trace?.({ phase: 'iq', query: 'forward' })
        pages.push('archive-platform')
      }
    })
    try {
      f.readyCache()
      f.queue.ready()
      await vi.advanceTimersByTimeAsync(0)
      reply.release()
      await vi.advanceTimersByTimeAsync(0)
      expect(pages).toEqual(['archive-departure'])
      const waiter = { signal: new AbortController().signal, current: () => true, trace: vi.fn() }
      f.select(carol.id)
      f.queue.reserve(carol, waiter)
      await vi.advanceTimersByTimeAsync(5001)
      expect(f.starts).toEqual([carol.marker])
      const click = f.queue.open(carol, waiter)
      await click
      expect(waiter.trace.mock.calls).toEqual([[{ phase: 'iq', query: 'forward' }]])
      expect(f.starts.filter(marker => marker === carol.marker)).toEqual([carol.marker])
      expect(pages).toEqual(['archive-departure', 'archive-platform'])
      expect(f.applied.filter(marker => marker === carol.marker)).toEqual([carol.marker])
    } finally { f.queue.stop() }
  })

  it('expires speculation without releasing another speculative archive request before the old reply drains', async () => {
    vi.useFakeTimers()
    const pending = deferred()
    let heldSignal: AbortSignal | undefined
    let allowedAnotherPage: boolean | undefined
    const f = fixture(async (id, controls, signal) => {
      if (id === carol.id) {
        heldSignal = signal
        await pending.held
        allowedAnotherPage = await controls.nextPage()
      }
    })
    try {
      f.readyCache()
      f.queue.ready()
      await vi.advanceTimersByTimeAsync(4999)
      expect(heldSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(heldSignal?.reason).toMatchObject({ name: 'TimeoutError' })
      expect(f.starts).toEqual([carol.marker])
      pending.release()
      await vi.advanceTimersByTimeAsync(0)
      expect(allowedAnotherPage).toBe(false)
      expect(f.starts).toEqual([carol.marker, alex.marker])
      expect(f.applied).toEqual([alex.marker])
    } finally { f.queue.stop() }
  })

  it('invalidates an old marker and account without letting the old waiter apply either reply', async () => {
    vi.useFakeTimers()
    const old = deferred()
    const newer = deferred()
    const f = fixture(async () => {
      await (f.starts.length === 1 ? old : newer).held
    })
    try {
      const waiter = { signal: new AbortController().signal, current: () => true }
      const before = f.queue.open(carol, waiter)
      await vi.advanceTimersByTimeAsync(0)
      const replacement = { ...carol, marker: 'archive-platform' }
      f.markers.set(carol.id, replacement.marker)
      f.queue.reconsider()
      await before
      const after = f.queue.open(replacement, waiter)
      await vi.advanceTimersByTimeAsync(0)
      old.release()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.starts).toEqual([carol.marker, replacement.marker])
      expect(f.applied).toEqual([])
      f.disconnect()
      await after
      newer.release()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.applied).toEqual([])
    } finally { f.queue.stop() }
  })
})
