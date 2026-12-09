import { afterEach, describe, expect, it, vi } from 'vitest'
import { BadgeDiagnosticJournal, BADGE_DIAGNOSTICS_KEY, BADGE_DIAGNOSTICS_LIMITS, BADGE_DIAGNOSTICS_WRITE_DELAY_MS, resetBadgeDiagnosticsForTesting, startBadgeDiagnostics, recordBadgeDiagnostic, exportBadgeDiagnostics } from './badgeDiagnostics'

// Intent: the accepted automatic diagnostic contract, not a general logging API.
// Real journal reads/writes own privacy and retention; connected tests own badge decisions.
afterEach(() => { resetBadgeDiagnosticsForTesting(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear() })
const arrival = { phase: 'arrival', status: 'accepted', entityKind: 'chat', entityId: 'sender@example.test', messageKey: 'client-message-7', accountScope: 'receiver@example.test', unreadBefore: 0, unreadAfter: 1 } as const
function read(journal: BadgeDiagnosticJournal) { return JSON.parse(journal.export()) }

describe('automatic private badge journal', () => {
  it('correlates within a session without retaining identities, content, keys or raw errors, including on reopen', () => {
    const journal = new BadgeDiagnosticJournal(() => localStorage)
    journal.record({ ...arrival, body: 'Private message text', password: 'not-a-password', key: 'not-a-key', error: 'raw failure sender@example.test' } as typeof arrival)
    journal.record({ ...arrival, phase: 'storage', status: 'succeeded' })
    const saved = read(journal)
    expect(saved.events).toHaveLength(2)
    expect(saved.events[0].entity).toBe(saved.events[1].entity)
    expect(saved.events[0].message).toBe(saved.events[1].message)
    const persisted = localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!
    for (const forbidden of ['sender@example.test', 'receiver@example.test', 'client-message-7', 'Private message text', 'not-a-password', 'not-a-key', 'raw failure']) {
      expect(persisted).not.toContain(forbidden)
      expect(journal.export()).not.toContain(forbidden)
    }
    const reopened = new BadgeDiagnosticJournal(() => localStorage)
    expect(read(reopened).events).toEqual(saved.events)
    reopened.record(arrival)
    expect(read(reopened).events[2].entity).not.toBe(saved.events[0].entity)
  })

  it('separates the same message id across conversations and accounts', () => {
    const journal = new BadgeDiagnosticJournal(() => localStorage)
    journal.record(arrival)
    journal.record({ ...arrival, entityId: 'other@example.test' })
    journal.record({ ...arrival, accountScope: 'other-account@example.test' })
    const events = read(journal).events
    expect(new Set(events.map((e: { message: string }) => e.message)).size).toBe(events.length)
  })

  it('retains at most 1,000 recent events and one MiB, expires at seven days and removes future timestamps', () => {
    const started = Date.now()
    let now = started
    const clock = vi.fn(() => now)
    const journal = new BadgeDiagnosticJournal(() => localStorage, clock)
    for (let n = 0; n < BADGE_DIAGNOSTICS_LIMITS.events + 10; n++) {
      now = started + n
      journal.record({ ...arrival, unreadAfter: n % 2 })
    }
    const saved = read(journal)
    expect(saved.events).toHaveLength(BADGE_DIAGNOSTICS_LIMITS.events)
    expect(saved.events[0].time).toBe(started + 10)
    expect(new TextEncoder().encode(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!).length).toBeLessThanOrEqual(BADGE_DIAGNOSTICS_LIMITS.bytes)
    expect(new TextEncoder().encode(journal.export()).length).toBeLessThanOrEqual(BADGE_DIAGNOSTICS_LIMITS.bytes)
    const latest = saved.events.at(-1).time
    clock.mockReturnValue(latest + BADGE_DIAGNOSTICS_LIMITS.ageMs)
    expect(read(journal).events).toEqual([])
    journal.record(arrival)
    clock.mockReturnValue(latest)
    expect(read(journal).events).toEqual([])
  })

  it('sanitizes persisted events again and refuses malformed or oversized storage', () => {
    const journal = new BadgeDiagnosticJournal(() => localStorage)
    journal.record(arrival)
    journal.sweep()
    const events = JSON.parse(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!)
    events[0].entity = 'sender@example.test'
    events[0].body = 'Sensitive persisted payload'
    events.push({ ...events[0], phase: 'Sensitive persisted payload' })
    localStorage.setItem(BADGE_DIAGNOSTICS_KEY, JSON.stringify(events))
    const restored = read(new BadgeDiagnosticJournal(() => localStorage))
    expect(restored.events).toHaveLength(1)
    expect(restored.events[0]).not.toHaveProperty('entity')
    expect(JSON.stringify(restored)).not.toContain('Sensitive persisted payload')
    for (const raw of ['{invalid', 'x'.repeat(BADGE_DIAGNOSTICS_LIMITS.bytes + 1)]) {
      localStorage.setItem(BADGE_DIAGNOSTICS_KEY, raw)
      expect(read(new BadgeDiagnosticJournal(() => localStorage)).events).toEqual([])
    }
  })

  it('keeps bounded in-memory evidence and discloses denied/quota storage without throwing', () => {
    const journal = new BadgeDiagnosticJournal(() => { throw new DOMException('Storage denied', 'SecurityError') })
    expect(() => journal.record(arrival)).not.toThrow()
    expect(read(journal)).toMatchObject({ persistence: 'unavailable', events: [expect.objectContaining({ phase: 'arrival' })] })
    const quota = new BadgeDiagnosticJournal(() => ({ getItem: () => null, setItem: () => { throw new DOMException('Full', 'QuotaExceededError') } }))
    quota.record(arrival)
    expect(read(quota).persistence).toBe('unavailable')
  })

  it('starts without a switch and prunes idle records at their expiry, not just when exported', () => {
    vi.useFakeTimers()
    localStorage.clear()
    const stop = startBadgeDiagnostics()
    expect(startBadgeDiagnostics()).toBe(stop)
    recordBadgeDiagnostic(arrival)
    expect(JSON.parse(exportBadgeDiagnostics()).events).toHaveLength(1)
    vi.advanceTimersByTime(BADGE_DIAGNOSTICS_LIMITS.ageMs)
    expect(JSON.parse(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!)).toEqual([])
    // A journal that emptied by expiry still expires what it records next.
    recordBadgeDiagnostic(arrival)
    vi.advanceTimersByTime(BADGE_DIAGNOSTICS_WRITE_DELAY_MS)
    expect(JSON.parse(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!)).toHaveLength(1)
    vi.advanceTimersByTime(BADGE_DIAGNOSTICS_LIMITS.ageMs)
    expect(JSON.parse(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!)).toEqual([])
    stop()
  })

  // Intent: recording must not re-serialize and rewrite the whole journal for each event. With a full
  // journal that was a write of about 240 KB per event, several per message arrival.
  it('records into a full journal without writing storage, then saves the whole journal once per write window', () => {
    vi.useFakeTimers()
    startBadgeDiagnostics()
    for (let n = 0; n < BADGE_DIAGNOSTICS_LIMITS.events; n++) recordBadgeDiagnostic({ ...arrival, unreadAfter: n })
    vi.advanceTimersByTime(BADGE_DIAGNOSTICS_WRITE_DELAY_MS)
    const full = localStorage.getItem(BADGE_DIAGNOSTICS_KEY)
    expect(JSON.parse(full!)).toHaveLength(1000)
    const setItem = vi.spyOn(localStorage, 'setItem')
    setItem.mockClear()
    for (let n = 0; n < 50; n++) recordBadgeDiagnostic({ ...arrival, phase: 'storage', status: 'succeeded', unreadAfter: n })
    expect(setItem).not.toHaveBeenCalledWith(BADGE_DIAGNOSTICS_KEY, expect.anything())
    expect(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)).toBe(full)
    vi.advanceTimersByTime(BADGE_DIAGNOSTICS_WRITE_DELAY_MS - 1)
    expect(setItem).not.toHaveBeenCalledWith(BADGE_DIAGNOSTICS_KEY, expect.anything())
    vi.advanceTimersByTime(1)
    expect(setItem.mock.calls.filter(([key]) => key === BADGE_DIAGNOSTICS_KEY)).toHaveLength(1)
    const saved = JSON.parse(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!)
    expect(saved).toHaveLength(1000)
    expect(saved.slice(-50)).toEqual(Array.from({ length: 50 }, (_, n) => expect.objectContaining({ phase: 'storage', status: 'succeeded', unreadAfter: n })))
    expect(saved).toEqual(JSON.parse(exportBadgeDiagnostics()).events)
  })

  // Intent: the journal survives ordinary restarts; a page closed or sent to the background may
  // never run the pending write's timer.
  it.each([
    ['closed', () => window.dispatchEvent(new Event('pagehide'))],
    ['sent to the background', () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
    }],
  ])('saves recorded events at once when the page is %s', (_, hide) => {
    vi.useFakeTimers()
    startBadgeDiagnostics()
    recordBadgeDiagnostic(arrival)
    expect(JSON.parse(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!)).toEqual([])
    hide()
    expect(JSON.parse(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)!)).toEqual([expect.objectContaining({ phase: 'arrival', status: 'accepted', unreadAfter: 1 })])
  })
  it('starts and records on supported WebKit without randomUUID or Object.hasOwn', () => {
    const randomValues = crypto.getRandomValues.bind(crypto)
    vi.stubGlobal('crypto', { getRandomValues: randomValues })
    const descriptor = Object.getOwnPropertyDescriptor(Object, 'hasOwn')!
    let exported: string
    try {
      Object.defineProperty(Object, 'hasOwn', { value: undefined, configurable: true, writable: true })
      startBadgeDiagnostics()
      recordBadgeDiagnostic({ phase: 'recount', status: 'pending', recountReason: 'cache-unavailable' })
      exported = exportBadgeDiagnostics()
    } finally {
      // The test runner itself requires this API; restore it before assertions.
      Object.defineProperty(Object, 'hasOwn', descriptor)
    }
    expect(JSON.parse(exported).events).toContainEqual(expect.objectContaining({ phase: 'recount', recountReason: 'cache-unavailable' }))
  })

  it('does not prevent startup when diagnostic identity initialization itself fails', () => {
    vi.stubGlobal('crypto', { getRandomValues: () => { throw new Error('Disposable random source failure') } })
    expect(() => startBadgeDiagnostics()).not.toThrow()
    expect(() => recordBadgeDiagnostic(arrival)).not.toThrow()
  })

})
