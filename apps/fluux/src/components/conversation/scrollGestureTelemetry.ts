/** The one live sampler instance; slowMomentSwitch.ts decides whether it is fed. */
import {
  createScrollGestureSampler,
  type ScrollGestureSampler,
  type ScrollOverlap,
  type ScrollWriteCause,
} from './scrollGestureSampler'

let slowGestureListener: ((startMs: number, endMs: number) => void) | null = null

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
