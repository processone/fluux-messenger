/**
 * Always-on `[LongFrame]` and `[SlowStage]` lines.
 *
 * `[LongFrame]` uses the Long Animation Frames API (Chromium 123+, so WebView2 on Windows). It
 * names the script that held the frame, which a frame-gap count cannot. WebKitGTK and WKWebView
 * do not implement it: there the observer is simply not started.
 *
 * `[SlowStage]` is fed by the SDK for blocked spans and waits of 100 ms or more.
 *
 * Both rate-limit so a sustained slowdown writes a line per cooldown, not one per event.
 */

export const LONG_FRAME_MIN_MS = 150
/** Threshold for a frame that overlaps a gesture a `[ScrollGesture]` line was written for. */
export const GESTURE_FRAME_MIN_MS = 50
export const LONG_FRAME_COOLDOWN_MS = 2000
export const SLOW_STAGE_MIN_MS = 100
export const SLOW_STAGE_COOLDOWN_MS = 5000
const MAX_HELD_FRAMES = 20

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

/** File name and function only: query strings and full paths are noise, and URLs can carry data. */
function shortSource(url: string | undefined): string {
  if (!url || /^(data|blob):/.test(url)) return 'inline'
  const path = url.split(/[?#]/)[0]
  return path.slice(path.lastIndexOf('/') + 1) || 'inline'
}

/**
 * An element listener's invoker carries the element's id or `src` (`IMG[src=…].onload`), which can
 * hold an address. Keep only the tag or object name and the event.
 */
function safeInvoker(invoker: string | undefined): string {
  if (!invoker) return 'anonymous'
  // A timer callback with no function name has only this to say what ran it.
  if (/^([A-Za-z]+(\.[A-Za-z]+)*|TimerHandler:set(Timeout|Interval))$/.test(invoker)) return invoker
  const parts = /^([A-Za-z-]+)\b.*\.(on[a-z]+)$/s.exec(invoker)
  return parts ? `${parts[1]}.${parts[2]}` : 'other'
}

export function formatLongFrame(entry: LongFrameEntryLike): string {
  const start = entry.startTime ?? 0
  const end = start + entry.duration
  const layoutStart = entry.styleAndLayoutStart ?? 0
  // 0 means the frame did no rendering.
  const renderStart = entry.renderStart || end
  const scripts = entry.scripts ?? []
  const top = [...scripts].sort((a, b) => b.duration - a.duration)[0]
  const sum = (read: (s: (typeof scripts)[number]) => number) => scripts.reduce((total, s) => total + read(s), 0)
  const name = top?.sourceFunctionName
  const parts = [
    `durationMs=${Math.round(entry.duration)}`,
    `blockingMs=${Math.round(entry.blockingDuration ?? 0)}`,
    // Elapsed time before rendering began, which includes idle time and work no script is
    // attributed for; scriptMs is only the attributed scripts.
    `preRenderMs=${Math.max(0, Math.round(renderStart - start))}`,
    `scriptMs=${Math.round(sum(s => s.duration))}`,
    `styleLayoutMs=${layoutStart > 0 ? Math.max(0, Math.round(end - layoutStart)) : 0}`,
    `forcedLayoutMs=${Math.round(sum(s => s.forcedStyleAndLayoutDuration ?? 0))}`,
    top
      ? `topScript=${shortSource(top.sourceURL)}#${name && /^[\w$.<>]+$/.test(name) ? name : safeInvoker(top.invoker)} topScriptMs=${Math.round(top.duration)}`
      : 'topScript=none',
  ]
  return `[LongFrame] ${parts.join(' ')}`
}

export interface LongFrameFilter {
  frame(entry: LongFrameEntryLike): void
  /** A gesture was reported: frames overlapping it count from {@link GESTURE_FRAME_MIN_MS}. */
  gesture(startMs: number, endMs: number): void
}

export function createLongFrameFilter(log: (line: string) => void, now: () => number): LongFrameFilter {
  let lastLineAt = Number.NEGATIVE_INFINITY
  let gestureSpan: [number, number] | null = null
  // A gesture is only known to be slow once it ends, after most of its frames were delivered.
  let held: LongFrameEntryLike[] = []

  const overlaps = (entry: LongFrameEntryLike) => {
    const start = entry.startTime ?? 0
    return gestureSpan !== null && start < gestureSpan[1] && start + entry.duration > gestureSpan[0]
  }
  const write = (entry: LongFrameEntryLike) => {
    if (now() - lastLineAt < LONG_FRAME_COOLDOWN_MS) return
    lastLineAt = now()
    log(formatLongFrame(entry))
  }

  return {
    frame(entry) {
      if (entry.duration < GESTURE_FRAME_MIN_MS) return
      if (entry.duration >= LONG_FRAME_MIN_MS || overlaps(entry)) write(entry)
      else held = [...held.slice(1 - MAX_HELD_FRAMES), entry]
    },
    gesture(startMs, endMs) {
      gestureSpan = [startMs, endMs]
      const longest = held.filter(overlaps).sort((a, b) => b.duration - a.duration)[0]
      held = []
      if (longest) write(longest)
    },
  }
}

export function formatSlowStage(name: string, durationMs: number, held: number): string {
  return `[SlowStage] stage=${name} durationMs=${Math.round(durationMs)}${held > 0 ? ` suppressed=${held}` : ''}`
}

/** One line per stage per cooldown; the next one counts what was held back. */
export function createSlowStageLogger(
  log: (line: string) => void,
  now: () => number,
): (name: string, durationMs: number, details?: string) => void {
  const stages = new Map<string, { lineAt: number; held: number }>()
  return (name, durationMs, details) => {
    const stage = stages.get(name)
    if (stage && now() - stage.lineAt < SLOW_STAGE_COOLDOWN_MS) {
      stage.held++
      return
    }
    stages.set(name, { lineAt: now(), held: 0 })
    log(formatSlowStage(name, durationMs, stage?.held ?? 0) + (details ? ' ' + details : ''))
  }
}

/**
 * Start the Long Animation Frames observer. Returns the filter to tell about slow gestures, or
 * null where the entry type is unsupported.
 */
export function startLongFrameLog(
  log: (line: string) => void = (line) => console.warn(line),
  now: () => number = () => performance.now(),
): LongFrameFilter | null {
  if (typeof PerformanceObserver === 'undefined') return null
  if (!PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) return null
  const filter = createLongFrameFilter(log, now)
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        // A hidden page reports the frame it was suspended across, which is absence, not work.
        if (typeof document !== 'undefined' && document.hidden) continue
        filter.frame(entry as unknown as LongFrameEntryLike)
      }
    }).observe({ type: 'long-animation-frame', buffered: false })
  } catch {
    return null
  }
  return filter
}
