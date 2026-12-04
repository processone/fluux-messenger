/**
 * The one live sampler instance and the switch that decides whether it runs.
 *
 * Desktop builds (not the mobile apps) sample always, because the point is a log from a reporter
 * who never turned anything on. The web build stays silent; the demo document turns sampling on in
 * memory for `?slowMoments=1`, which is how the browser tests and the overhead comparison use it.
 */
import { platform } from '@/platform'
import {
  createScrollGestureSampler,
  type ScrollGestureSampler,
  type ScrollOverlap,
  type ScrollWriteCause,
} from './scrollGestureSampler'

let enabledForDocument = false
let slowGestureListener: ((startMs: number, endMs: number) => void) | null = null

export function enableSlowMomentSampling(): void {
  enabledForDocument = true
}

export function isSlowMomentSamplingEnabled(): boolean {
  if (enabledForDocument) return true
  try {
    return platform().shell === 'desktop'
  } catch {
    return false
  }
}

export function setSlowGestureListener(listener: (startMs: number, endMs: number) => void): void {
  slowGestureListener = listener
}

let instance: ScrollGestureSampler | null = null

export function getScrollGestureSampler(): ScrollGestureSampler {
  if (!instance) {
    const sampler = createScrollGestureSampler({
      now: () => performance.now(),
      requestFrame: (cb) => requestAnimationFrame(cb),
      cancelFrame: (id) => cancelAnimationFrame(id),
      setTimer: (cb, ms) => window.setTimeout(cb, ms),
      log: (line) => console.warn(line),
      onSlowGesture: (startMs, endMs) => slowGestureListener?.(startMs, endMs),
    })
    document.addEventListener('visibilitychange', () => sampler.cancel())
    instance = sampler
  }
  return instance
}

// Each of these is free when no gesture is open or sampling is off.

/** Count a scroll write that reached the scroller. */
export function noteScrollWrite(cause: ScrollWriteCause): void {
  instance?.noteScrollWrite(cause)
}

export function noteRemeasure(): void {
  instance?.noteRemeasure()
}

export function noteScrollOverlap(what: ScrollOverlap): void {
  instance?.noteOverlap(what)
}

export function noteScrolled(top: number, eventAt?: number): void {
  instance?.scrolled(top, eventAt)
}
