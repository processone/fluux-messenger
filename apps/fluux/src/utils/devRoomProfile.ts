import { startRoomActivationProfile, subscribeDiagnostics } from '@fluux/sdk'
import { platform } from '@/platform'
import { observeRoomTiming } from './observeRoomTiming'

const MAX_SAMPLES = 512
const MAX_BUILDS = 5
const totals = ['completed', 'resident', 'matching', 'around', 'candidates', 'latestWaitMs'] as const
const exclusions = [
  'alreadyActive', 'around', 'emptyMemory', 'emptyCache', 'differentLength', 'differentRows',
  'jump', 'parked', 'gap', 'remoteMarker', 'pendingRetraction', 'pointerChanged', 'unresolvedPointer', 'windowChanged',
]

function empty(build: string) {
  return {
    build, completed: 0, resident: 0, matching: 0, around: 0, candidates: 0, latestWaitMs: 0,
    reasons: {} as Record<string, number>, total: 0, waits: [] as number[], visible: [] as number[],
  }
}

type Stats = ReturnType<typeof empty>

function duration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

// Reconstruct only known fields. Persisted data can be stale or edited in DevTools.
function restore(key: string): Stats[] | undefined {
  try {
    const saved: Stats[] = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved.slice(0, MAX_BUILDS).flatMap(row => {
      if (typeof row?.build !== 'string' || !/^\d+[\w.+-]*@[\w-]+$/.test(row.build)) return []
      const stats = empty(row.build)
      for (const field of [...totals, 'total'] as const) {
        if (!duration(row[field])) return []
        stats[field] = row[field]
      }
      for (const reason of exclusions) {
        if (duration(row.reasons?.[reason])) stats.reasons[reason] = row.reasons[reason]
      }
      for (const field of ['waits', 'visible'] as const) {
        if (!Array.isArray(row[field])) return []
        stats[field] = row[field].slice(-MAX_SAMPLES).filter(duration)
      }
      return [stats]
    })
  } catch {
    return undefined
  }
}

function combined(base: Stats, delta: Stats) {
  const result = { ...base, reasons: { ...base.reasons } }
  for (const field of [...totals, 'total'] as const) result[field] += delta[field]
  for (const [reason, count] of Object.entries(delta.reasons)) {
    result.reasons[reason] = (result.reasons[reason] ?? 0) + count
  }
  result.waits = base.waits.concat(delta.waits).slice(-MAX_SAMPLES)
  result.visible = base.visible.concat(delta.visible).slice(-MAX_SAMPLES)
  return result
}

function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const percentile = (q: number) => sorted[Math.ceil(sorted.length * q) - 1] ?? null
  return { samples: values.length, p50: percentile(0.5), p95: percentile(0.95) }
}

function summary(stats: Stats) {
  const { waits, visible, reasons, total, ...counts } = stats
  return {
    ...counts, reasons: { ...reasons },
    candidatePercent: counts.completed ? 100 * counts.candidates / counts.completed : null,
    potentialMs: { total, perOpen: counts.completed ? total / counts.completed : null, ...distribution(waits) },
    visibleMs: distribution(visible),
  }
}

function sample(values: number[], ms: number) {
  values.push(ms)
  if (values.length > MAX_SAMPLES) values.shift()
}

export function startDevRoomProfile(source: 'app' | 'demo') {
  const key = `fluux.roomActivationProfile.v1:${platform().shell}:${source}`
  const build = `${__APP_VERSION__}@${__GIT_COMMIT__}`
  let saved = restore(key) ?? []
  let delta = empty(build)
  let pending: number | undefined
  let timer: number | undefined
  let stopped = false
  let generation = 0

  const blank = empty(build)
  const base = () => saved.find(row => row.build === build) ?? blank
  const previous = () => saved.filter(row => row.build !== build).slice(0, MAX_BUILDS - 1)
  const current = () => combined(base(), delta)

  function flush() {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    // Merge only this tab's unflushed increments with the latest saved totals.
    saved = restore(key) ?? saved
    const stats = current()
    try {
      const next = [stats, ...previous()]
      localStorage.setItem(key, JSON.stringify(next))
      saved = next
      delta = empty(build)
    } catch {
      // Retain unsaved increments in memory on quota errors.
    }
  }

  // Keep serialization, storage and console formatting off the activation stack.
  function schedule() {
    timer ??= window.setTimeout(flush, 500)
  }

  const sdk = startRoomActivationProfile()
  const stopTiming = observeRoomTiming({ visible(activation, ms) {
    if (activation !== pending || !duration(ms)) return
    pending = undefined
    sample(delta.visible, ms)
    schedule()
  } })
  // The SDK subscriber runs first. Drain its one completed open before the next
  // switch so percentiles use individual waits across reloads.
  const unsubscribe = subscribeDiagnostics(event => {
    if (event.kind !== 'room-open-stage' || event.stage !== 'activate') return
    const open = sdk.snapshot()
    if (!open.completed) return
    sdk.reset()
    pending = event.activation
    for (const field of totals) delta[field] += open[field]
    for (const [reason, count] of Object.entries(open.reasons)) {
      delta.reasons[reason] = (delta.reasons[reason] ?? 0) + count
    }
    if (open.candidates) {
      delta.total += open.potentialMs.total
      sample(delta.waits, open.potentialMs.total)
    }
    if ((base().completed + delta.completed) % 20 === 0) {
      const report = current()
      const epoch = generation
      window.setTimeout(() => {
        if (stopped || epoch !== generation) return
        // Include the last frame if it arrived before another room was opened.
        const latest = current()
        console.info('[Room Activation Profile]', summary(latest.completed === report.completed ? latest : report))
      }, 500)
    }
    schedule()
  }, { kinds: ['room-open-stage'] })
  window.addEventListener('pagehide', flush)

  return {
    snapshot: () => summary(current()),
    history: () => [current(), ...previous()].map(summary),
    reset() {
      if (stopped) return
      sdk.reset()
      pending = undefined
      generation++
      clearTimeout(timer)
      timer = undefined
      delta = empty(build)
      saved = restore(key) ?? saved
      saved = previous()
      try {
        localStorage.setItem(key, JSON.stringify(saved))
      } catch {
        // Reset remains local when storage is denied.
      }
    },
    stop() {
      if (stopped) return
      stopped = true
      pending = undefined
      unsubscribe()
      stopTiming()
      sdk.stop()
      window.removeEventListener('pagehide', flush)
      flush()
    },
  }
}
