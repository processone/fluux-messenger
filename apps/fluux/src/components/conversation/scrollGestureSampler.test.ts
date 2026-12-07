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
  const spans: Array<[number, number]> = []
  let loading = false
  const sampler = createScrollGestureSampler({
    now: () => time,
    requestFrame: (cb) => { const id = nextId++; frames.set(id, cb); return id },
    cancelFrame: (id) => { frames.delete(id) },
    setTimer: (cb, ms) => { const id = nextId++; timers.set(id, { at: time + ms, cb }); return id },
    log: (line) => lines.push(line),
    onSlowGesture: (start, end) => spans.push([start, end]),
  })
  const context = { mountedRows: () => 40, residentMessages: () => 320, historyLoading: () => loading }
  const wheel = (delta = 100, mode = 0, eventAt?: number) => sampler.input(context, 'wheel', delta, mode, 0, eventAt)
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
  /** One frame `gap` ms from now. */
  const frame = (gap: number) => advance(time + gap)
  /** Run 16 ms frames until the gesture has ended itself. */
  const quiet = () => { while (frames.size > 0) frame(16) }
  /** A gesture that moves at once, with these frame gaps. */
  const gesture = (gaps: number[]) => {
    wheel()
    sampler.scrolled(40)
    for (const gap of gaps) { frame(gap); wheel() }
    quiet()
  }
  return {
    sampler, context, wheel, frame, quiet, gesture, advance, lines, spans,
    pendingFrames: () => frames.size, setLoading: (value: boolean) => { loading = value }, now: () => time,
  }
}

const field = (line: string, name: string) => new RegExp(` ${name}=(\\S+)`).exec(line)?.[1]

describe('ScrollGestureSampler', () => {
  let h: ReturnType<typeof harness>
  beforeEach(() => { h = harness() })

  it('writes nothing for a smooth 16 ms gesture that moves at once', () => {
    h.gesture(Array(20).fill(16))
    expect(h.lines).toEqual([])
  })

  it('logs one [ScrollGesture] line with the approved fields when a frame gap is slow', () => {
    h.gesture([16, 16, 120, 16])
    expect(h.lines).toHaveLength(1)
    // 4 driven frames, then 19 frames of 16 ms until 300 ms of quiet.
    expect(h.lines[0]).toBe(
      '[ScrollGesture] durationMs=168 firstMoveMs=0 input=wheel inputs=5 deltaMode=pixel medianWheelDelta=100 ' +
      'frames=23 worstGapMs=120 p95GapMs=16 framesOver50=1 writes=navigation:0,measurement:0,reconcile:0 ' +
      'remeasures=0 mountedRows=40 residentMessages=320 size=medium historyLoad=no arrival=no followNewest=no skipped=0',
    )
    expect(h.spans).toEqual([[0, h.now()]])
  })

  it.each([[49, 0], [50, 1]])('treats a %i ms frame gap as slow from 50 ms', (gap, count) => {
    h.gesture([16, gap, 16])
    expect(h.lines).toHaveLength(count)
  })

  it.each([[99, 0], [100, 1]])('treats a %i ms first movement as slow from 100 ms', (delay, count) => {
    h.wheel()
    h.frame(33); h.frame(33); h.frame(delay - 66)
    h.sampler.scrolled(25)
    h.quiet()
    expect(h.lines).toHaveLength(count)
  })

  it('writes one line per 5 s and counts the slow gestures skipped meanwhile', () => {
    h.gesture([90])
    h.advance(h.now() + 1000, false)
    h.gesture([90])
    expect(h.lines).toHaveLength(1)
    h.advance(h.now() + GESTURE_LINE_COOLDOWN_MS, false)
    h.gesture([90])
    expect(h.lines).toHaveLength(2)
    expect(field(h.lines[1], 'skipped')).toBe('1')
  })

  it('drops the open gesture on a visibility change, however short the absence', () => {
    h.wheel()
    h.frame(16)
    h.sampler.cancel()
    h.frame(400)
    h.quiet()
    expect(h.lines).toEqual([])
  })

  it('reports a stall of several seconds on a page that stayed visible', () => {
    h.gesture([2500])
    expect(field(h.lines[0], 'worstGapMs')).toBe('2500')
  })

  it('takes wheel sizes from wheel input only, in the dominant unit, and names the input kind', () => {
    h.sampler.input(h.context, 'keyboard', 0, 0, 0)
    h.wheel(500, 0)
    h.wheel(3, 1); h.wheel(5, 1); h.wheel(1, 1)
    h.frame(90)
    h.quiet()
    expect(h.lines[0]).toContain(' input=wheel inputs=5 deltaMode=line medianWheelDelta=3 ')
  })

  it('omits wheel fields for a touch gesture', () => {
    h.sampler.input(h.context, 'touch', 12, 0, 0)
    h.frame(90)
    h.quiet()
    expect(h.lines[0]).toContain(' input=touch inputs=1 frames=')
  })

  it('counts scroll writes by cause and re-measures only inside a gesture', () => {
    h.sampler.noteScrollWrite('navigation')
    h.sampler.noteRemeasure()
    h.wheel()
    h.sampler.noteScrollWrite('measurement')
    h.sampler.noteScrollWrite('measurement')
    h.sampler.noteScrollWrite('reconcile')
    h.sampler.noteRemeasure()
    h.frame(90)
    h.quiet()
    expect(h.lines[0]).toContain('writes=navigation:0,measurement:2,reconcile:1')
    expect(h.lines[0]).toContain('remeasures=1')
  })

  it('latches an overlap that began and ended inside the gesture', () => {
    h.sampler.noteOverlap('followNewest')
    h.wheel()
    h.sampler.noteOverlap('arrival')
    h.frame(90)
    h.quiet()
    expect(h.lines[0]).toContain('historyLoad=no arrival=yes followNewest=no')
  })

  it('notes a history load already running when the gesture starts', () => {
    h.setLoading(true)
    h.wheel()
    h.setLoading(false)
    h.frame(90)
    h.quiet()
    expect(field(h.lines[0], 'historyLoad')).toBe('yes')
  })

  it('summarises frame-gap buckets and first-movement median and p95 after ten minutes', () => {
    // One frame in each bucket, on its edges; the last frame also ends the gesture.
    h.wheel()
    h.frame(19); h.frame(20); h.frame(50); h.frame(100); h.frame(250)
    expect(h.pendingFrames()).toBe(0)
    for (const delay of [10, 20, 200]) {
      h.wheel()
      h.advance(h.now() + delay, false)
      h.sampler.scrolled(40)
      h.sampler.cancel()
    }
    for (const delay of [10, 20, 200]) {
      h.wheel()
      h.advance(h.now() + delay, false)
      h.sampler.scrolled(40)
      h.advance(h.now() + 300 - delay, false)
      h.frame(300)
    }
    const before = h.lines.filter(line => line.startsWith('[ScrollSummary]'))
    expect(before).toEqual([])
    h.advance(SUMMARY_INTERVAL_MS, false)
    const summary = h.lines.at(-1)!
    expect(summary).toBe(
      `[ScrollSummary] windowMs=${SUMMARY_INTERVAL_MS} gestures=4 slowGestures=4 gapsUnder20=1 gaps20to50=1 gaps50to100=1 ` +
      'gaps100to250=1 gaps250plus=4 worstGapMs=600 firstMoveMedianMs=20 firstMoveP95Ms=200',
    )
  })

  it('counts the late frame of a stall longer than the idle limit', () => {
    h.wheel()
    h.frame(16)
    h.frame(400)
    expect(field(h.lines[0], 'worstGapMs')).toBe('400')
  })

  it('counts the time an input waited behind a busy main thread toward the first movement', () => {
    h.advance(500, false)
    // The wheel event was created at 350 ms and handled at 500 ms.
    h.wheel(100, 0, 350)
    h.sampler.scrolled(40)
    h.quiet()
    expect(field(h.lines[0], 'firstMoveMs')).toBe('150')
  })

  it('ends a gesture 300 ms after the last input, and then asks for no frames', () => {
    h.wheel()
    h.frame(GESTURE_IDLE_MS - 1)
    expect(h.pendingFrames()).toBe(1)
    h.frame(1)
    expect(h.pendingFrames()).toBe(0)
  })

  it('ends a gesture at 300 ms of quiet even when the next input beats the late frame', () => {
    h.wheel()
    h.sampler.scrolled(40)
    h.frame(16)
    h.advance(h.now() + 400, false)
    h.wheel()
    h.quiet()
    expect(h.lines).toHaveLength(1)
    expect(field(h.lines[0], 'inputs')).toBe('1')
    expect(field(h.lines[0], 'frames')).toBe('2')
    expect(field(h.lines[0], 'worstGapMs')).toBe('400')
  })

  it('keeps input that was queued behind a stall in the same gesture', () => {
    h.wheel()
    h.advance(500, false)
    // Created 100 ms after the first input, handled only after the stall.
    h.wheel(100, 0, 100)
    h.frame(16)
    h.quiet()
    expect(h.lines).toHaveLength(1)
    expect(field(h.lines[0], 'inputs')).toBe('2')
  })

  it('judges the next input against when the last one happened, not when it was handled', () => {
    // Created at 100 ms but handled at 300; the next was created 350 ms after it. Judged from the
    // handling time the two would look 150 ms apart.
    h.advance(300, false)
    h.wheel(100, 0, 100)
    h.sampler.scrolled(40, 100)
    h.advance(600, false)
    h.wheel(100, 0, 450)
    h.quiet()
    expect(h.lines).toHaveLength(1)
    expect(field(h.lines[0], 'inputs')).toBe('1')
  })

  it('does not let a scroll event 300 ms after the last one extend the gesture', () => {
    h.wheel()
    h.sampler.scrolled(40)
    h.frame(16)
    h.advance(h.now() + 400, false)
    h.sampler.scrolled(80)
    expect(h.pendingFrames()).toBe(0)
    expect(field(h.lines[0], 'durationMs')).toBe('0')
    expect(field(h.lines[0], 'worstGapMs')).toBe('400')
  })

  it('keeps a continuously active gesture whole past ten seconds and counts every frame', () => {
    h.wheel()
    h.frame(90)
    for (let i = 0; i < 2000; i++) { h.wheel(); h.frame(16) }
    h.quiet()
    expect(h.lines).toHaveLength(1)
    expect(field(h.lines[0], 'inputs')).toBe('2001')
    // 2001 frames while active, then 18 more 16 ms frames to pass 300 ms of quiet.
    expect(field(h.lines[0], 'frames')).toBe('2019')
    expect(field(h.lines[0], 'worstGapMs')).toBe('90')
    expect(field(h.lines[0], 'framesOver50')).toBe('1')
  })

  it('keeps a gesture when another list goes away', () => {
    h.wheel()
    h.sampler.release({ ...h.context })
    h.frame(90)
    h.quiet()
    expect(h.lines).toHaveLength(1)
  })

  it('drops the open gesture of a list that goes away', () => {
    h.wheel()
    h.sampler.release(h.context)
    h.frame(90)
    expect(h.lines).toEqual([])
    expect(h.pendingFrames()).toBe(0)
  })
})
