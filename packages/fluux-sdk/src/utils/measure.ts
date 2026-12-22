/**
 * Timing for the store operations heavy enough to block a frame, and for the waits a reader sees.
 *
 * The client's anomaly log can say WHEN the main thread stalled and for how long,
 * never what ran. These marks close that gap for the operations most able to cause
 * one: serialising and writing the stores, and merging an archive page.
 *
 * Emitted as `performance.measure` rather than through a callback so this stays
 * free of any dependency on the consuming app — the SDK cannot import it — and so
 * the same marks appear on a DevTools timeline, where a profile can attribute them
 * without any of this being wired up.
 *
 * Off by default. A consumer embedding the SDK gets no marks and no buffer growth
 * until it asks with `setMeasurementEnabled`. `setSlowStageSink` is a second, mark-free
 * path that only calls back for slow spans.
 *
 * {@link measured} spans are time the thread was blocked. {@link measuredAsync} spans are
 * wall-clock waits, during which the thread may have been free.
 *
 * @module Utils/Measure
 */

let enabled = false

/** Receives every span at or above `slowStageThresholdMs`, with no mark or buffer growth. */
export type SlowStageSink = (name: string, durationMs: number) => void

let slowStageSink: SlowStageSink | null = null
let slowStageThresholdMs = 100

/**
 * Report slow spans to `sink` (null stops). Independent of {@link setMeasurementEnabled}: this
 * path only reads the clock and calls back for a slow span, so a release build can leave it on
 * without the performance buffer growing. A sink that throws is dropped silently — a diagnostic
 * must never fail the operation it times.
 */
export function setSlowStageSink(sink: SlowStageSink | null, thresholdMs = 100): void {
  slowStageSink = sink
  slowStageThresholdMs = thresholdMs
}

/** `null` when the host has no usable clock: the span is then not timed. */
function readClock(): number | null {
  try {
    return typeof performance === 'undefined' ? Date.now() : performance.now()
  } catch {
    return null
  }
}

function reportSlow(name: string, startedAt: number | null): void {
  const sink = slowStageSink
  if (!sink || startedAt === null) return
  const endedAt = readClock()
  if (endedAt === null || endedAt - startedAt < slowStageThresholdMs) return
  try {
    sink(name, endedAt - startedAt)
  } catch {
    // A failing diagnostic sink must not change the timed operation's outcome.
  }
}

/**
 * Time an async operation, wall clock from call to settle. Unlike {@link measured} this spans
 * yields: it reports how long a caller WAITED (a cache read, a room open), not how long the
 * thread was blocked. Reports to the slow-stage sink only.
 */
export function measuredAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
  // Not `async`: with no sink the caller gets `fn`'s own promise, with no added ticks.
  if (!slowStageSink) return fn()
  const startedAt = readClock()
  return fn().finally(() => reportSlow(name, startedAt))
}

/** Report how long opening a conversation or room waited. A `null` id closes and is not timed. */
export function timedActivation<Args extends unknown[]>(
  name: string,
  activate: (id: string | null, ...args: Args) => Promise<void>,
): (id: string | null, ...args: Args) => Promise<void> {
  return (id, ...args) => (id ? measuredAsync(name, () => activate(id, ...args)) : activate(id, ...args))
}

/** Turn store timing on. Off by default, and safe to call repeatedly. */
export function setMeasurementEnabled(on: boolean): void {
  enabled = on
}

/**
 * Time `fn`, returning whatever it returns.
 *
 * Synchronous on purpose: what matters is the span that BLOCKS the main thread, and
 * awaiting would measure wall-clock across yields the thread was free during.
 */
export function measured<T>(name: string, fn: () => T): T {
  if (!enabled) {
    if (!slowStageSink) return fn()
    const startedAt = readClock()
    try {
      return fn()
    } finally {
      reportSlow(name, startedAt)
    }
  }
  // Node without the global, a hardened embedder, a test that removed it: a
  // diagnostic must never be the reason a store write fails.
  if (typeof performance === 'undefined') return fn()
  const slowStartedAt = slowStageSink ? readClock() : null

  const startMark = `fluux:${name}:start`
  let marked = false
  try {
    performance.mark(startMark)
    marked = true
  } catch {
    // A dropped mark is not worth a failed store operation.
  }
  try {
    return fn()
  } finally {
    // Only against a mark THIS call made. A previous invocation whose `clearMarks`
    // also failed can leave one behind under the same name, and measuring from it
    // reports a span belonging to neither operation — a diagnostic that lies is
    // worse than one that is absent.
    //
    // In `finally`, so an operation that throws is still measured — a persistence
    // write failing on quota is exactly the slow case worth seeing.
    try {
      if (marked) performance.measure(`fluux:${name}`, startMark)
    } catch {
      // A dropped measure is not worth a thrown store write.
    }
    // The mark has done its job. Measures are cleared by whoever observes them;
    // marks have no reader, so leaving them would grow the buffer for the session.
    try {
      performance.clearMarks(startMark)
    } catch {
      // A leaked mark is bounded by the host and cannot replace the operation result.
    }
    if (slowStageSink) reportSlow(name, slowStartedAt)
  }
}
