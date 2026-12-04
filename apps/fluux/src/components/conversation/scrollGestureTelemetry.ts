/**
 * The one live sampler instance and the switch that decides whether it runs.
 *
 * Desktop builds (not the mobile apps) sample always, because the point is a log from a reporter who never turned
 * anything on. The web build stays silent unless `localStorage['fluux:slow-moments']` is `'1'`,
 * which the demo page sets for `?slowMoments=1`; that is how the browser tests and the overhead
 * comparison turn it on and off.
 */
import { platform } from '@/platform'
import {
  createScrollGestureSampler,
  type ScrollGestureSampler,
  type ScrollWriteCause,
} from './scrollGestureSampler'

const FLAG_KEY = 'fluux:slow-moments'

export function isSlowMomentSamplingEnabled(): boolean {
  try {
    if (localStorage.getItem(FLAG_KEY) === '1') return true
  } catch {
    // Storage can be blocked; fall through to the platform default.
  }
  try {
    return platform().shell === 'desktop'
  } catch {
    return false
  }
}

let instance: ScrollGestureSampler | null = null

export function getScrollGestureSampler(): ScrollGestureSampler {
  instance ??= createScrollGestureSampler({
    now: () => performance.now(),
    requestFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (id) => cancelAnimationFrame(id),
    setTimer: (cb, ms) => window.setTimeout(cb, ms),
    isHidden: () => document.hidden,
    log: (line) => console.warn(line),
  })
  return instance
}

/** Count a scroll write for the open gesture. Free when no gesture is open or sampling is off. */
export function noteScrollWrite(cause: ScrollWriteCause): void {
  instance?.noteScrollWrite(cause)
}

export function noteRemeasure(): void {
  instance?.noteRemeasure()
}
