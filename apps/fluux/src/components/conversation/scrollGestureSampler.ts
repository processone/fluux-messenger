/**
 * Always-on slow-moment sampler for message-list scroll gestures.
 *
 * A reporter who says "scrolling is slow" gives the log nothing to explain it: the stall sentinel
 * only sees freezes of a second or more. This records, per gesture, the frame gaps and the time to
 * first movement, and writes ONE `[ScrollGesture]` line only when the gesture was visibly bad
 * (worst frame gap >= 50 ms or first movement >= 100 ms). A `[ScrollSummary]` line every ten
 * minutes carries counts, so mild lag shows up as numbers rather than lines.
 *
 * Cost shape: nothing but one pending summary timer runs while the list is idle. A gesture starts
 * a requestAnimationFrame loop that ends itself 200 ms after the last input or movement, and each
 * input or frame does a few integer updates. The row count is read only when a line is written.
 *
 * The frame loop, not a timer, ends a gesture: after a long stall an expired timer runs before the
 * next frame and would close the gesture without the gap that made it slow.
 *
 * All time comes from injected dependencies so the logic is testable on a fake clock.
 */

/** Worst frame gap at or above which a gesture is reported (ms). */
export const SLOW_GAP_MS = 50
/** Time from first input to first scroll movement at or above which a gesture is reported (ms). */
export const SLOW_FIRST_MOVE_MS = 100
/** Minimum spacing between two `[ScrollGesture]` lines (ms). */
export const GESTURE_LINE_COOLDOWN_MS = 5000
/** Time from the first gesture of a window to its `[ScrollSummary]` line (ms). */
export const SUMMARY_INTERVAL_MS = 10 * 60 * 1000
/** A gesture ends when no input or movement has arrived for this long (ms). */
export const GESTURE_IDLE_MS = 200
/** A long gesture is split so its per-frame arrays stay bounded (ms). */
export const GESTURE_MAX_MS = 10_000
/** A gap this long means the page was suspended, not slow; the gesture is dropped (ms). */
const SUSPENDED_GAP_MS = 2000
const MAX_DELTAS = 256
/** Gap histogram resolution: 1 ms buckets up to this value, one overflow bucket above. */
const HIST_MAX_MS = 1000

export type ScrollWriteCause = 'navigation' | 'measurement' | 'reconcile'

export interface GestureContext {
  /** Rows mounted or counted for the list; read only when a line is written. */
  rows: () => number
  /** Whether older/newer history is being loaded for the active conversation right now. */
  historyLoading: () => boolean
  /** Whether the list is pinned to the newest message. */
  atBottom: () => boolean
  /** Total items the list holds, when cheap to read (virtualized list); null otherwise. */
  itemCount: () => number | null
}

export interface ScrollGestureSamplerDeps {
  now: () => number
  requestFrame: (cb: () => void) => number
  cancelFrame: (id: number) => void
  setTimer: (cb: () => void, ms: number) => number
  isHidden: () => boolean
  log: (line: string) => void
}

export interface ScrollGestureSampler {
  /**
   * One genuine input. `top` is the scroller's scrollTop as the handler sees it, and `eventAt`
   * the event's own timestamp, so time spent queued behind a busy main thread counts toward the
   * first movement.
   */
  input(context: GestureContext, deltaY: number, deltaMode: number, top: number, eventAt?: number): void
  /** A scroll event from the scroller; `top` is its scrollTop. */
  scrolled(top: number): void
  noteScrollWrite(cause: ScrollWriteCause): void
  noteRemeasure(): void
  /** The list behind `context` is going away: drop its open gesture without logging it. */
  release(context: GestureContext): void
}

interface Gesture {
  context: GestureContext
  startedAt: number
  startTop: number
  firstMoveMs: number | null
  inputs: number
  modes: [number, number, number]
  deltas: number[]
  frames: number
  lastFrameAt: number
  hist: Uint32Array
  worstGap: number
  writes: Record<ScrollWriteCause, number>
  remeasures: number
  historyLoading: boolean
  atBottomStart: boolean
  itemsStart: number | null
  lastActivityAt: number
}

interface Totals {
  windowStartedAt: number
  gestures: number
  slowGestures: number
  frames: number
  hist: Uint32Array
  worstGap: number
  scrollingMs: number
  writes: Record<ScrollWriteCause, number>
  remeasures: number
  worstFirstMoveMs: number
}

const emptyWrites = (): Record<ScrollWriteCause, number> => ({ navigation: 0, measurement: 0, reconcile: 0 })

function emptyTotals(at: number): Totals {
  return {
    windowStartedAt: at, gestures: 0, slowGestures: 0, frames: 0, hist: new Uint32Array(HIST_MAX_MS + 2),
    worstGap: 0, scrollingMs: 0, writes: emptyWrites(), remeasures: 0, worstFirstMoveMs: 0,
  }
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function percentile95(hist: Uint32Array, total: number): number {
  if (total === 0) return 0
  const target = Math.ceil(total * 0.95)
  let seen = 0
  for (let ms = 0; ms < hist.length; ms++) {
    seen += hist[ms]
    if (seen >= target) return ms
  }
  return HIST_MAX_MS + 1
}

const MODE_NAMES = ['pixel', 'line', 'page'] as const

function dominantMode(modes: [number, number, number]): string {
  let best = 0
  for (let i = 1; i < 3; i++) if (modes[i] > modes[best]) best = i
  return MODE_NAMES[best]
}

export function createScrollGestureSampler(deps: ScrollGestureSamplerDeps): ScrollGestureSampler {
  let gesture: Gesture | null = null
  let frameId: number | null = null
  let summaryTimer: number | null = null
  let lastLineAt = Number.NEGATIVE_INFINITY
  let totals: Totals | null = null

  const newGesture = (context: GestureContext, at: number, frameBase: number, top: number): Gesture => ({
    context, startedAt: at, startTop: top, firstMoveMs: null, inputs: 0, modes: [0, 0, 0], deltas: [],
    frames: 0, lastFrameAt: frameBase, hist: new Uint32Array(HIST_MAX_MS + 2), worstGap: 0,
    writes: emptyWrites(), remeasures: 0,
    historyLoading: context.historyLoading(),
    atBottomStart: context.atBottom(),
    itemsStart: context.itemCount(),
    lastActivityAt: frameBase,
  })

  const stopLoop = () => {
    if (frameId !== null) deps.cancelFrame(frameId)
    frameId = null
  }

  const onFrame = () => {
    frameId = null
    const g = gesture
    if (!g) return
    const at = deps.now()
    const gap = at - g.lastFrameAt
    if (deps.isHidden() || gap >= SUSPENDED_GAP_MS) {
      // A hidden or suspended page stops frames: the gap measures absence, not slowness.
      gesture = null
      return
    }
    g.lastFrameAt = at
    g.frames++
    g.hist[Math.min(HIST_MAX_MS + 1, Math.round(gap))]++
    if (gap > g.worstGap) g.worstGap = gap
    if (at - g.lastActivityAt >= GESTURE_IDLE_MS || at - g.startedAt >= GESTURE_MAX_MS) {
      finish(at)
      return
    }
    frameId = deps.requestFrame(onFrame)
  }

  const logSummary = () => {
    summaryTimer = null
    if (!totals) return
    deps.log(formatSummary(totals, deps.now()))
    totals = null
  }

  const finish = (at: number) => {
    const g = gesture
    stopLoop()
    gesture = null
    if (!g) return
    const slow = g.worstGap >= SLOW_GAP_MS || (g.firstMoveMs !== null && g.firstMoveMs >= SLOW_FIRST_MOVE_MS)
    if (!totals) {
      totals = emptyTotals(g.startedAt)
      summaryTimer ??= deps.setTimer(logSummary, SUMMARY_INTERVAL_MS - (at - g.startedAt))
    }
    const t = totals
    t.gestures++
    if (slow) t.slowGestures++
    t.frames += g.frames
    for (let i = 0; i < g.hist.length; i++) t.hist[i] += g.hist[i]
    if (g.worstGap > t.worstGap) t.worstGap = g.worstGap
    t.scrollingMs += Math.max(0, g.lastActivityAt - g.startedAt)
    for (const cause of Object.keys(g.writes) as ScrollWriteCause[]) t.writes[cause] += g.writes[cause]
    t.remeasures += g.remeasures
    if (g.firstMoveMs !== null && g.firstMoveMs > t.worstFirstMoveMs) t.worstFirstMoveMs = g.firstMoveMs

    if (slow && at - lastLineAt >= GESTURE_LINE_COOLDOWN_MS) {
      lastLineAt = at
      deps.log(formatGesture(g))
    }
  }

  const formatGesture = (g: Gesture): string => {
    const itemsEnd = g.context.itemCount()
    const added = g.itemsStart !== null && itemsEnd !== null ? itemsEnd - g.itemsStart : null
    return '[ScrollGesture] ' + [
      `durationMs=${Math.round(g.lastActivityAt - g.startedAt)}`,
      `firstMoveMs=${g.firstMoveMs === null ? 'none' : Math.round(g.firstMoveMs)}`,
      `inputs=${g.inputs}`,
      `deltaMode=${dominantMode(g.modes)}`,
      `medianDelta=${Math.round(median(g.deltas))}`,
      `frames=${g.frames}`,
      `worstGapMs=${Math.round(g.worstGap)}`,
      `p95GapMs=${percentile95(g.hist, g.frames)}`,
      `writes=navigation:${g.writes.navigation},measurement:${g.writes.measurement},reconcile:${g.writes.reconcile}`,
      `remeasures=${g.remeasures}`,
      `rows=${g.context.rows()}`,
      `historyLoad=${g.historyLoading || g.context.historyLoading() ? 'yes' : 'no'}`,
      `followNewest=${g.atBottomStart ? 'yes' : 'no'}`,
      // Arrivals and history pages both grow the list; historyLoad tells them apart.
      `itemsAdded=${added === null ? 'unknown' : Math.max(0, added)}`,
    ].join(' ')
  }

  const formatSummary = (t: Totals, at: number): string =>
    '[ScrollSummary] ' + [
      `windowMs=${Math.round(at - t.windowStartedAt)}`,
      `gestures=${t.gestures}`,
      `slowGestures=${t.slowGestures}`,
      `scrollingMs=${Math.round(t.scrollingMs)}`,
      `frames=${t.frames}`,
      `worstGapMs=${Math.round(t.worstGap)}`,
      `p95GapMs=${percentile95(t.hist, t.frames)}`,
      `worstFirstMoveMs=${Math.round(t.worstFirstMoveMs)}`,
      `writes=navigation:${t.writes.navigation},measurement:${t.writes.measurement},reconcile:${t.writes.reconcile}`,
      `remeasures=${t.remeasures}`,
    ].join(' ')

  return {
    input(context, deltaY, deltaMode, top, eventAt) {
      const at = deps.now()
      if (gesture && gesture.context !== context) finish(at)
      if (!gesture) {
        const startedAt = eventAt !== undefined && eventAt <= at && at - eventAt < SUSPENDED_GAP_MS ? eventAt : at
        gesture = newGesture(context, startedAt, at, top)
        frameId = deps.requestFrame(onFrame)
      }
      const g = gesture
      g.inputs++
      g.lastActivityAt = at
      g.modes[deltaMode === 1 || deltaMode === 2 ? deltaMode : 0]++
      if (g.deltas.length < MAX_DELTAS) g.deltas.push(Math.abs(deltaY))
    },
    scrolled(top) {
      const g = gesture
      if (!g) return
      const at = deps.now()
      g.lastActivityAt = at
      if (g.firstMoveMs === null && top !== g.startTop) g.firstMoveMs = at - g.startedAt
    },
    noteScrollWrite(cause) {
      if (gesture) gesture.writes[cause]++
    },
    noteRemeasure() {
      if (gesture) gesture.remeasures++
    },
    release(context) {
      if (gesture?.context !== context) return
      stopLoop()
      gesture = null
    },
  }
}
