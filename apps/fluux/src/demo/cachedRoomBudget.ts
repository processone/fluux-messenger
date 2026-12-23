import type { RoomOpenDetails } from '../utils/roomOpenTiming'

// Fixed-size blocks keep a single busy interval from deciding the run.
// The nearest-rank P90 of ten switches excludes the slowest switch.
export const BLOCK_SIZE = 10
export const SAMPLE_COUNT = 3 * BLOCK_SIZE
export const BUDGET_MS = { p50: 60, p90: 100 }

// Sum each switch before ranking. Slow cache and commit samples can differ.
export function activationMs(sample: Pick<RoomOpenDetails, 'cacheMs' | 'otherActivationMs' | 'reactCommitWaitMs'>) {
  return sample.cacheMs + sample.otherActivationMs + sample.reactCommitWaitMs
}

export function percentiles(values: number[]) {
  if (!values.length || values.some(ms => !Number.isFinite(ms) || ms < 0)) throw new Error('Invalid switch timings')
  const sorted = [...values].sort((a, b) => a - b)
  return { p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p90: sorted[Math.ceil(sorted.length * 0.9) - 1] }
}

export function timingWarnings(values: number[]) {
  if (values.length !== SAMPLE_COUNT) throw new Error(`Expected ${SAMPLE_COUNT} switches`)
  const blocks: ReturnType<typeof percentiles>[] = []
  for (let i = 0; i < values.length; i += BLOCK_SIZE) blocks.push(percentiles(values.slice(i, i + BLOCK_SIZE)))
  return (['p50', 'p90'] as const).filter(key => blocks.filter(block => block[key] > BUDGET_MS[key]).length >= 2)
}
