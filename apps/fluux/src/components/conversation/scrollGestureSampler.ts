/**
 * Always-on slow-moment sampler for message-list scroll gestures.
 *
 * A reporter who says "scrolling is slow" gives the log nothing to explain it: the stall sentinel
 * only sees freezes of a second or more. This records, per gesture, the frame gaps and the time to
 * first movement, and writes ONE `[ScrollGesture]` line only when the gesture was visibly bad
 * (worst frame gap >= 50 ms or first movement >= 100 ms). A `[ScrollSummary]` line every ten
 * minutes carries frame-gap buckets, so mild lag shows up as numbers rather than lines.
 *
 * Cost shape: nothing but one pending summary timer runs while the list is idle. A gesture starts
 * a requestAnimationFrame loop that ends itself 300 ms after the last input or movement, and each
 * input or frame does a few updates. Rows are counted only when a line is written.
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
export const GESTURE_IDLE_MS = 300
/** An event timestamp older than this is from another time base (ms). */
const MAX_EVENT_AGE_MS = 10_000
const MAX_SAMPLES = 1024
/** Upper bounds (exclusive, ms) of the summary's frame-gap buckets; the last bucket is open. */
const GAP_BUCKETS = [20, 50, 100, 250] as const
const GAP_BUCKET_NAMES = ['gapsUnder20', 'gaps20to50', 'gaps50to100', 'gaps100to250', 'gaps250plus'] as const

export type ScrollWriteCause = 'navigation' | 'measurement' | 'reconcile'
export type ScrollInputKind = 'wheel' | 'touch' | 'scrollbar' | 'keyboard'
export type ScrollOverlap = 'history' | 'arrival' | 'followNewest'

export interface GestureContext {
  /** Message rows in the DOM; read only when a line is written. */
  mountedRows: () => number
  /** Messages the list holds, mounted or not. */
  residentMessages: () => number
  /** Whether older/newer history is already being loaded when a gesture starts. */
  historyLoading: () => boolean
}

export interface ScrollGestureSamplerDeps {
  now: () => number
  requestFrame: (cb: () => void) => number
  cancelFrame: (id: number) => void
  setTimer: (cb: () => void, ms: number) => number
  log: (line: string) => void
  /** Told the time span of each gesture a line was written for. */
  onSlowGesture?: (startMs: number, endMs: number) => void
}

export interface ScrollGestureSampler {
  /**
   * One genuine input. `top` is the scroller's scrollTop as the handler already read it, and
   * `eventAt` the event's own timestamp, so time spent queued behind a busy main thread counts
   * toward the first movement. `delta` and `deltaMode` are kept for wheel input only.
   */
  input(context: GestureContext, kind: ScrollInputKind, delta: number, deltaMode: number, top: number, eventAt?: number): void
  /** A scroll event from the scroller; `top` is its scrollTop, `eventAt` the event's timestamp. */
  scrolled(top: number, eventAt?: number): void
  noteScrollWrite(cause: ScrollWriteCause): void
  noteRemeasure(): void
  noteOverlap(what: ScrollOverlap): void
  /** The page changed visibility: frames stop while hidden, so the open gesture means nothing. */
  cancel(): void
  /** The list behind `context` is going away: drop its open gesture without logging it. */
  release(context: GestureContext): void
}

interface Gesture {
  context: GestureContext
  startedAt: number
  startTop: number
  firstMoveMs: number | null
  inputs: number
  kinds: Record<ScrollInputKind, number>
  /** Wheel sizes per deltaMode: pixels, lines and pages are different units. */
  wheel: [number[], number[], number[]]
  /** The latest {@link MAX_SAMPLES} frame gaps, for p95; the counts below cover every frame. */
  gaps: number[]
  frames: number
  worstGap: number
  framesOver50: number
  buckets: number[]
  lastFrameAt: number
  writes: Record<ScrollWriteCause, number>
  remeasures: number
  overlap: Record<ScrollOverlap, boolean>
  /** When the latest input or movement was handled; the closing frame is judged against it. */
  lastActivityAt: number
  /** When it happened, by the events' own clock; the next event is judged against it. */
  lastEventAt: number
}

interface Totals {
  windowStartedAt: number
  gestures: number
  slowGestures: number
  buckets: number[]
  worstGap: number
  firstMoves: number[]
}

function emptyTotals(at: number): Totals {
  return { windowStartedAt: at, gestures: 0, slowGestures: 0, buckets: [0, 0, 0, 0, 0], worstGap: 0, firstMoves: [] }
}

/** Nearest-rank percentile; `null` for no values. */
function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]
}

const rounded = (value: number | null) => (value === null ? 'none' : String(Math.round(value)))

const MODE_NAMES = ['pixel', 'line', 'page'] as const

/** A size class says how large the conversation is without saying which it is. */
function sizeClass(resident: number): string {
  if (resident < 200) return 'small'
  return resident < 1000 ? 'medium' : 'large'
}

export function createScrollGestureSampler(deps: ScrollGestureSamplerDeps): ScrollGestureSampler {
  let gesture: Gesture | null = null
  let frameId: number | null = null
  let summaryTimer: number | null = null
  let lastLineAt = Number.NEGATIVE_INFINITY
  let skipped = 0
  let totals: Totals | null = null

  // An event timestamp from another time base is ignored rather than trusted.
  const happenedAt = (eventAt: number | undefined, at: number) =>
    eventAt !== undefined && eventAt <= at && at - eventAt < MAX_EVENT_AGE_MS ? eventAt : at

  const newGesture = (context: GestureContext, at: number, frameBase: number, top: number): Gesture => ({
    context, startedAt: at, startTop: top, firstMoveMs: null, inputs: 0,
    kinds: { wheel: 0, touch: 0, scrollbar: 0, keyboard: 0 }, wheel: [[], [], []],
    gaps: [], frames: 0, worstGap: 0, framesOver50: 0, buckets: [0, 0, 0, 0, 0], lastFrameAt: frameBase,
    writes: { navigation: 0, measurement: 0, reconcile: 0 }, remeasures: 0,
    overlap: { history: context.historyLoading(), arrival: false, followNewest: false },
    lastActivityAt: frameBase, lastEventAt: at,
  })

  const drop = () => {
    if (frameId !== null) deps.cancelFrame(frameId)
    frameId = null
    gesture = null
  }

  const addGap = (g: Gesture, at: number) => {
    const gap = at - g.lastFrameAt
    g.lastFrameAt = at
    g.gaps[g.frames % MAX_SAMPLES] = gap
    g.frames++
    if (gap > g.worstGap) g.worstGap = gap
    if (gap > SLOW_GAP_MS) g.framesOver50++
    const bucket = GAP_BUCKETS.findIndex(limit => gap < limit)
    g.buckets[bucket < 0 ? GAP_BUCKETS.length : bucket]++
  }

  const onFrame = () => {
    frameId = null
    const g = gesture
    if (!g) return
    const at = deps.now()
    addGap(g, at)
    if (at - g.lastActivityAt >= GESTURE_IDLE_MS) {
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
    drop()
    if (!g) return
    if (!totals) {
      totals = emptyTotals(g.startedAt)
      summaryTimer ??= deps.setTimer(logSummary, SUMMARY_INTERVAL_MS - (at - g.startedAt))
    }
    const { worstGap } = g
    g.buckets.forEach((count, i) => { totals!.buckets[i] += count })
    const slow = worstGap >= SLOW_GAP_MS || (g.firstMoveMs !== null && g.firstMoveMs >= SLOW_FIRST_MOVE_MS)
    totals.gestures++
    if (worstGap > totals.worstGap) totals.worstGap = worstGap
    if (g.firstMoveMs !== null && totals.firstMoves.length < MAX_SAMPLES) totals.firstMoves.push(g.firstMoveMs)
    if (!slow) return
    totals.slowGestures++
    if (at - lastLineAt < GESTURE_LINE_COOLDOWN_MS) {
      skipped++
      return
    }
    lastLineAt = at
    deps.log(formatGesture(g))
    skipped = 0
    deps.onSlowGesture?.(g.startedAt, at)
  }

  const formatGesture = (g: Gesture): string => {
    const kinds = Object.keys(g.kinds) as ScrollInputKind[]
    const kind = kinds.reduce((best, next) => (g.kinds[next] > g.kinds[best] ? next : best))
    const mode = [1, 2].reduce((best, next) => (g.wheel[next].length > g.wheel[best].length ? next : best), 0)
    const resident = g.context.residentMessages()
    const yesNo = (value: boolean) => (value ? 'yes' : 'no')
    return '[ScrollGesture] ' + [
      `durationMs=${Math.round(g.lastActivityAt - g.startedAt)}`,
      `firstMoveMs=${rounded(g.firstMoveMs)}`,
      `input=${kind}`,
      `inputs=${g.inputs}`,
      ...(g.wheel[mode].length > 0
        ? [`deltaMode=${MODE_NAMES[mode]}`, `medianWheelDelta=${rounded(percentile(g.wheel[mode], 0.5))}`]
        : []),
      `frames=${g.frames}`,
      `worstGapMs=${Math.round(g.worstGap)}`,
      `p95GapMs=${rounded(percentile(g.gaps, 0.95))}`,
      `framesOver50=${g.framesOver50}`,
      `writes=navigation:${g.writes.navigation},measurement:${g.writes.measurement},reconcile:${g.writes.reconcile}`,
      `remeasures=${g.remeasures}`,
      `mountedRows=${g.context.mountedRows()}`,
      `residentMessages=${resident}`,
      `size=${sizeClass(resident)}`,
      `historyLoad=${yesNo(g.overlap.history)}`,
      `arrival=${yesNo(g.overlap.arrival)}`,
      `followNewest=${yesNo(g.overlap.followNewest)}`,
      `skipped=${skipped}`,
    ].join(' ')
  }

  const formatSummary = (t: Totals, at: number): string =>
    '[ScrollSummary] ' + [
      `windowMs=${Math.round(at - t.windowStartedAt)}`,
      `gestures=${t.gestures}`,
      `slowGestures=${t.slowGestures}`,
      ...GAP_BUCKET_NAMES.map((name, i) => `${name}=${t.buckets[i]}`),
      `worstGapMs=${Math.round(t.worstGap)}`,
      `firstMoveMedianMs=${rounded(percentile(t.firstMoves, 0.5))}`,
      `firstMoveP95Ms=${rounded(percentile(t.firstMoves, 0.95))}`,
    ].join(' ')

  return {
    input(context, kind, delta, deltaMode, top, eventAt) {
      const at = deps.now()
      const inputAt = happenedAt(eventAt, at)
      if (gesture && gesture.context !== context) finish(at)
      // Judged on when the input happened: input queued behind a stall continues its gesture,
      // while input after 300 ms of quiet starts a new one even if the closing frame is late.
      if (gesture && inputAt - gesture.lastEventAt >= GESTURE_IDLE_MS) {
        addGap(gesture, at)
        finish(at)
      }
      if (!gesture) {
        const startedAt = inputAt
        gesture = newGesture(context, startedAt, at, top)
        frameId = deps.requestFrame(onFrame)
      }
      const g = gesture
      g.inputs++
      g.kinds[kind]++
      g.lastActivityAt = at
      g.lastEventAt = Math.max(g.lastEventAt, inputAt)
      if (kind !== 'wheel') return
      const sizes = g.wheel[deltaMode === 1 || deltaMode === 2 ? deltaMode : 0]
      if (sizes.length < MAX_SAMPLES) sizes.push(Math.abs(delta))
    },
    scrolled(top, eventAt) {
      const g = gesture
      if (!g) return
      const at = deps.now()
      const scrolledAt = happenedAt(eventAt, at)
      // A first movement later than 300 ms is still the answer to this gesture's input, and the
      // slowest ones are the point of the line.
      if (g.firstMoveMs === null && top !== g.startTop) g.firstMoveMs = at - g.startedAt
      if (scrolledAt - g.lastEventAt >= GESTURE_IDLE_MS) {
        addGap(g, at)
        finish(at)
        return
      }
      g.lastActivityAt = at
      g.lastEventAt = Math.max(g.lastEventAt, scrolledAt)
    },
    noteScrollWrite(cause) {
      if (gesture) gesture.writes[cause]++
    },
    noteRemeasure() {
      if (gesture) gesture.remeasures++
    },
    noteOverlap(what) {
      if (gesture) gesture.overlap[what] = true
    },
    cancel: drop,
    release(context) {
      if (gesture?.context === context) drop()
    },
  }
}
