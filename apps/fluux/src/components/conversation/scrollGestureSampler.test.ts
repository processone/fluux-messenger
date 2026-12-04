import { beforeEach, describe, expect, it } from 'vitest'
import {
  GESTURE_IDLE_MS,
  GESTURE_LINE_COOLDOWN_MS,
  SUMMARY_INTERVAL_MS,
  createScrollGestureSampler,
} from './scrollGestureSampler'

/** A manual clock: frames and timers fire only when the test advances time. */
function harness() {
  let time = 0
  let nextId = 1
  const frames = new Map<number, () => void>()
  const timers = new Map<number, { at: number; cb: () => void }>()
  const lines: string[] = []
  let hidden = false
  const sampler = createScrollGestureSampler({
    now: () => time,
    requestFrame: (cb) => { const id = nextId++; frames.set(id, cb); return id },
    cancelFrame: (id) => { frames.delete(id) },
    setTimer: (cb, ms) => { const id = nextId++; timers.set(id, { at: time + ms, cb }); return id },
    isHidden: () => hidden,
    log: (line) => lines.push(line),
  })
  const context = { rows: () => 120, historyLoading: () => false, atBottom: () => true, itemCount: () => 120 }
  const input = (deltaY: number, deltaMode: number, top: number, eventAt?: number) =>
    sampler.input(context, deltaY, deltaMode, top, eventAt)
  /** Move to `to`, running due timers in order; one frame callback fires at `to` if requested. */
  const advance = (to: number, runFrame = true) => {
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      time = due[1].at
      due[1].cb()
    }
    time = to
    if (runFrame) {
      const pending = [...frames.entries()]
      frames.clear()
      pending.forEach(([, cb]) => cb())
    }
  }
  /** Run frames every 16 ms until the gesture has ended itself. */
  const quiet = () => { const end = time + GESTURE_IDLE_MS + 16; while (time < end) advance(time + 16) }
  return { sampler, context, input, quiet, lines, advance, pendingFrames: () => frames.size, setHidden: (v: boolean) => { hidden = v }, now: () => time }
}

/** A gesture of `inputs` wheel events, with a frame every `frameMs` and a given list of extra frame stalls. */
function wheelGesture(
  h: ReturnType<typeof harness>,
  opts: { frameGaps: number[]; moveAfterMs?: number },
) {
  const start = h.now()
  h.input(100, 0, 0)
  let at = start
  for (const gap of opts.frameGaps) {
    at += gap
    h.advance(at)
    h.input(100, 0, 0)
    if (opts.moveAfterMs !== undefined && at - start >= opts.moveAfterMs) h.sampler.scrolled(40)
  }
  h.quiet()
}

describe('ScrollGestureSampler', () => {
  let h: ReturnType<typeof harness>
  beforeEach(() => { h = harness() })

  it('writes nothing for a smooth 16 ms gesture that moves at once', () => {
    h.input(100, 0, 0)
    h.advance(10)
    h.sampler.scrolled(30)
    for (let i = 0; i < 20; i++) { h.advance(10 + (i + 1) * 16); h.input(100, 0, 30) }
    h.quiet()
    expect(h.lines).toEqual([])
  })

  it('logs one [ScrollGesture] line with the worst gap and counts when a frame gap reaches 50 ms', () => {
    wheelGesture(h, { frameGaps: [16, 16, 120, 16], moveAfterMs: 0 })
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toMatch(/^\[ScrollGesture\] /)
    expect(h.lines[0]).toContain('worstGapMs=120')
    expect(h.lines[0]).toContain('inputs=5')
    expect(h.lines[0]).toContain('deltaMode=pixel')
    expect(h.lines[0]).toContain('medianDelta=100')
    expect(h.lines[0]).toContain('frames=17')
    expect(h.lines[0]).toContain('rows=120')
    expect(h.lines[0]).toContain('followNewest=yes')
    expect(h.lines[0]).toContain('historyLoad=no')
  })

  it('does not log a 49 ms gap, the line below the threshold', () => {
    wheelGesture(h, { frameGaps: [16, 49, 16], moveAfterMs: 0 })
    expect(h.lines).toEqual([])
  })

  it('logs when the first movement takes 100 ms even though frames were smooth', () => {
    h.input(100, 0, 0)
    for (let i = 1; i <= 8; i++) { h.advance(i * 16); h.input(100, 0, 0) }
    // 128 ms after the first input the scroller finally moves.
    h.sampler.scrolled(25)
    h.quiet()
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toContain('firstMoveMs=128')
    expect(h.lines[0]).toContain('worstGapMs=16')
  })

  it('suppresses a second slow gesture inside 5 s and logs the next one after it', () => {
    wheelGesture(h, { frameGaps: [16, 90], moveAfterMs: 0 })
    h.advance(h.now() + 1000, false)
    wheelGesture(h, { frameGaps: [16, 90], moveAfterMs: 0 })
    expect(h.lines).toHaveLength(1)
    h.advance(h.now() + GESTURE_LINE_COOLDOWN_MS, false)
    wheelGesture(h, { frameGaps: [16, 90], moveAfterMs: 0 })
    expect(h.lines).toHaveLength(2)
  })

  it('drops a gesture that spans a hidden page instead of reporting its gap', () => {
    h.input(100, 0, 0)
    h.setHidden(true)
    h.advance(3000)
    h.quiet()
    expect(h.lines).toEqual([])
  })

  it('reports line deltaMode and the median of wheel sizes', () => {
    h.input(3, 1, 0)
    h.advance(16); h.input(5, 1, 0)
    h.advance(32); h.input(1, 1, 0)
    h.advance(150)
    h.quiet()
    expect(h.lines[0]).toContain('deltaMode=line')
    expect(h.lines[0]).toContain('medianDelta=3')
  })

  it('counts scroll writes by cause and re-measures only inside a gesture', () => {
    h.sampler.noteScrollWrite('navigation')
    h.sampler.noteRemeasure()
    h.input(100, 0, 0)
    h.sampler.noteScrollWrite('measurement')
    h.sampler.noteScrollWrite('measurement')
    h.sampler.noteScrollWrite('reconcile')
    h.sampler.noteRemeasure()
    h.advance(150)
    h.quiet()
    expect(h.lines[0]).toContain('writes=navigation:0,measurement:2,reconcile:1')
    expect(h.lines[0]).toContain('remeasures=1')
  })

  it('summarises every gesture of the ten-minute window in one [ScrollSummary] line', () => {
    wheelGesture(h, { frameGaps: [16, 16], moveAfterMs: 0 })
    h.advance(h.now() + SUMMARY_INTERVAL_MS / 2, false)
    wheelGesture(h, { frameGaps: [16, 16], moveAfterMs: 0 })
    expect(h.lines).toEqual([])
    h.advance(SUMMARY_INTERVAL_MS, false)
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toContain('gestures=2')
    expect(h.lines[0]).toContain('slowGestures=0')
    expect(h.lines[0]).toContain('frames=30')
    expect(h.lines[0]).toContain('worstGapMs=16')
    expect(h.lines[0]).toContain('p95GapMs=16')
  })

  it('counts the late frame of a 300 ms stall even though no input arrived for longer than the idle limit', () => {
    h.input(100, 0, 0)
    h.advance(16)
    // The stall: the next frame arrives 300 ms later.
    h.advance(316)
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toContain('worstGapMs=300')
  })

  it('counts the time an input waited behind a busy main thread toward the first movement', () => {
    h.advance(500, false)
    // The wheel event was created at 350 ms and handled at 500 ms.
    h.input(100, 0, 0, 350)
    h.sampler.scrolled(40)
    h.quiet()
    expect(h.lines[0]).toContain('firstMoveMs=150')
  })

  it('writes the summary ten minutes after the first gesture even if the reader never scrolls again', () => {
    wheelGesture(h, { frameGaps: [16, 16], moveAfterMs: 0 })
    h.advance(SUMMARY_INTERVAL_MS, false)
    expect(h.lines.filter(l => l.startsWith('[ScrollSummary]'))).toHaveLength(1)
  })

  it('drops the open gesture of a list that goes away, and keeps another list\'s', () => {
    h.input(100, 0, 0)
    h.sampler.release({ ...h.context })
    h.advance(100)
    h.sampler.release(h.context)
    h.advance(400)
    expect(h.lines).toEqual([])
  })

  it('stops its frame loop once the gesture ends, so an idle list asks for no frames', () => {
    h.input(100, 0, 0)
    h.quiet()
    expect(h.pendingFrames()).toBe(0)
  })
})
