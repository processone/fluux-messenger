import { expect, it } from 'vitest'
import { activationMs, percentiles, switchTimingPolicy, timingBudget, timingWarnings } from './cachedRoomBudget'

const normal = Array<number>(10).fill(25)
const stalled = Array<number>(10).fill(200)
const tail = [...normal.slice(2), 180, 190]

it('ignores a single overloaded block and isolated outliers in every block', () => {
  expect(timingWarnings([...normal, ...stalled, ...normal])).toEqual([])
  expect(timingWarnings(Array.from({ length: 30 }, (_, i) => i % 10 ? 25 : 400))).toEqual([])
})

it('detects sustained slowdown and recurring tail latency independently', () => {
  expect(timingWarnings([...stalled, ...normal, ...stalled])).toEqual(['p50', 'p90'])
  expect(timingWarnings([...tail, ...normal, ...tail])).toEqual(['p90'])
})

it('rejects missing and invalid samples instead of reporting a fast run', () => {
  expect(() => timingWarnings(normal)).toThrow()
  expect(() => timingWarnings([...normal, ...normal, ...normal.slice(1), NaN])).toThrow()
})

it('uses nearest ranks and allows the exact budget boundary', () => {
  const block = [1000, 100, 100, 100, 100, 60, 25, 25, 25, 25]
  expect(percentiles(block)).toEqual({ p50: 60, p90: 100 })
  expect(timingWarnings([...block, ...block, ...block])).toEqual([])
  expect(timingWarnings(Array<number>(30).fill(61))).toEqual(['p50'])
})

it('measures activation through the populated commit per switch, excluding frame wait', () => {
  const samples = [
    { cacheMs: 40, otherActivationMs: 2, reactCommitWaitMs: 8, visibleFrameWaitMs: 300 },
    { cacheMs: 5, otherActivationMs: 1, reactCommitWaitMs: 54, visibleFrameWaitMs: 1 },
  ]
  expect(percentiles(samples.map(activationMs))).toEqual({ p50: 50, p90: 60 })
})

it('keeps the original budgets locally, in strict mode and for Chromium CI', () => {
  const original = { p50: 60, p90: 100 }
  for (const browser of ['chromium', 'webkit']) {
    expect(timingBudget(browser, { ci: false, strict: false })).toEqual(original)
    expect(timingBudget(browser, { ci: true, strict: true })).toEqual(original)
  }
  expect(timingBudget('chromium', { ci: true, strict: false })).toEqual(original)
})

it('applies the WebKit CI median to each block while retaining the tail limit', () => {
  const budget = timingBudget('webkit', { ci: true, strict: false })
  expect(budget).toEqual({ p50: 70, p90: 100 })
  const boundary = Array<number>(10).fill(70)
  const over = Array<number>(10).fill(71)
  expect(timingWarnings([...boundary, ...over, ...boundary], budget)).toEqual([])
  expect(timingWarnings([...over, ...boundary, ...over], budget)).toEqual(['p50'])
  expect(timingWarnings([...tail, ...boundary, ...tail], budget)).toEqual(['p90'])
})

it('keeps chat timings observational even when strict room timing is requested', () => {
  const chat = switchTimingPolicy('chat', 'webkit', { ci: true, strictRooms: true })
  expect(chat.strict).toBe(false)
  expect(chat.budgetsMs).toEqual({ p50: 70, p90: 100 })
  expect(timingWarnings([...stalled, ...stalled, ...normal], chat.budgetsMs)).toEqual(['p50', 'p90'])
  expect(switchTimingPolicy('room', 'webkit', { ci: true, strictRooms: true })).toEqual({
    strict: true, budgetsMs: { p50: 60, p90: 100 },
  })
})
