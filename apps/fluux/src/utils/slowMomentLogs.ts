/**
 * Always-on `[LongFrame]` and `[SlowStage]` lines.
 *
 * `[LongFrame]` uses the Long Animation Frames API (Chromium 123+, so WebView2 on Windows). It
 * names the script that held the frame, which a frame-gap count cannot. WebKitGTK and WKWebView
 * do not implement it: there the observer is simply not started.
 *
 * `[SlowStage]` is fed by the SDK's `measured()` seam for spans of 100 ms or more.
 *
 * Both rate-limit per key so a sustained slowdown writes a line per cooldown with a count of the
 * lines held back, not one per event.
 */

export const LONG_FRAME_MIN_MS = 100
export const SLOW_STAGE_MIN_MS = 100
export const SLOW_MOMENT_COOLDOWN_MS = 5000

/** The parts of a Long Animation Frame entry this module reads. */
export interface LongFrameEntryLike {
  duration: number
  blockingDuration?: number
  renderStart?: number
  styleAndLayoutStart?: number
  startTime?: number
  scripts?: ReadonlyArray<{
    invoker?: string
    invokerType?: string
    sourceURL?: string
    sourceFunctionName?: string
    duration: number
    forcedStyleAndLayoutDuration?: number
  }>
}

const MAX_SCRIPTS = 3

/** File name and function only: query strings and full paths are noise, and URLs can carry data. */
function shortSource(url: string | undefined): string {
  if (!url) return 'inline'
  const path = url.split(/[?#]/)[0]
  return path.slice(path.lastIndexOf('/') + 1) || 'inline'
}

/**
 * An element listener's invoker carries the element's id or `src` (`IMG[src=…].onload`), which can
 * hold an address. Keep only the tag or object name and the event.
 */
function safeInvoker(invoker: string | undefined): string {
  if (!invoker) return 'anonymous'
  if (/^[A-Za-z]+(\.[A-Za-z]+)*$/.test(invoker)) return invoker
  const parts = /^([A-Za-z-]+)\b.*\.(on[a-z]+)$/s.exec(invoker)
  return parts ? `${parts[1]}.${parts[2]}` : 'other'
}

export function formatLongFrame(entry: LongFrameEntryLike): string {
  const start = entry.startTime ?? 0
  const layoutStart = entry.styleAndLayoutStart ?? 0
  // 0 means the frame did no rendering: all of it is script time.
  const renderStart = entry.renderStart || start + entry.duration
  const scripts = [...(entry.scripts ?? [])]
    .sort((a, b) => b.duration - a.duration)
    .slice(0, MAX_SCRIPTS)
  const forced = (entry.scripts ?? []).reduce((sum, s) => sum + (s.forcedStyleAndLayoutDuration ?? 0), 0)
  const parts = [
    `durationMs=${Math.round(entry.duration)}`,
    `blockingMs=${Math.round(entry.blockingDuration ?? 0)}`,
    // renderStart and styleAndLayoutStart are timestamps; relative to the frame start they split
    // script time from rendering time.
    `scriptMs=${Math.max(0, Math.round(renderStart - start))}`,
    `renderMs=${Math.max(0, Math.round(start + entry.duration - renderStart))}`,
    `styleLayoutMs=${layoutStart > 0 ? Math.max(0, Math.round(start + entry.duration - layoutStart)) : 0}`,
    `forcedLayoutMs=${Math.round(forced)}`,
    `scripts=${scripts.length === 0 ? 'none' : scripts.map(s =>
      `${s.invokerType ?? 'script'}:${s.sourceFunctionName || safeInvoker(s.invoker)}@${shortSource(s.sourceURL)}:${Math.round(s.duration)}ms`).join(',')}`,
  ]
  return `[LongFrame] ${parts.join(' ')}`
}

export interface KeyedLimiter {
  /** Returns the number of lines held back since the last allowed one, or null when this one is held back. */
  allow(key: string, now: number): number | null
}

export function createKeyedLimiter(cooldownMs: number): KeyedLimiter {
  const last = new Map<string, number>()
  const held = new Map<string, number>()
  return {
    allow(key, now) {
      const previous = last.get(key)
      if (previous !== undefined && now - previous < cooldownMs) {
        held.set(key, (held.get(key) ?? 0) + 1)
        return null
      }
      last.set(key, now)
      const count = held.get(key) ?? 0
      held.delete(key)
      return count
    },
  }
}

export function formatSlowStage(name: string, durationMs: number, held: number): string {
  return `[SlowStage] stage=${name} durationMs=${Math.round(durationMs)}${held > 0 ? ` suppressed=${held}` : ''}`
}

export function createSlowStageLogger(
  log: (line: string) => void,
  now: () => number,
): (name: string, durationMs: number) => void {
  const limiter = createKeyedLimiter(SLOW_MOMENT_COOLDOWN_MS)
  return (name, durationMs) => {
    const held = limiter.allow(name, now())
    if (held !== null) log(formatSlowStage(name, durationMs, held))
  }
}

/**
 * Start the Long Animation Frames observer. Returns a stop function, or null where the entry
 * type is unsupported.
 */
export function startLongFrameLog(
  log: (line: string) => void = (line) => console.warn(line),
  now: () => number = () => performance.now(),
): (() => void) | null {
  if (typeof PerformanceObserver === 'undefined') return null
  if (!PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) return null
  const limiter = createKeyedLimiter(SLOW_MOMENT_COOLDOWN_MS)
  let observer: PerformanceObserver
  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration < LONG_FRAME_MIN_MS) continue
        // A hidden page reports the frame it was suspended across, which is absence, not work.
        if (typeof document !== 'undefined' && document.hidden) continue
        const held = limiter.allow('frame', now())
        if (held === null) continue
        log(formatLongFrame(entry as unknown as LongFrameEntryLike) + (held > 0 ? ` suppressed=${held}` : ''))
      }
    })
    observer.observe({ type: 'long-animation-frame', buffered: false })
  } catch {
    return null
  }
  return () => observer.disconnect()
}
