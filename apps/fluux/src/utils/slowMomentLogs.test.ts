import { describe, expect, it } from 'vitest'
import { createLongFrameFilter, createSlowStageLogger, formatLongFrame, formatSlowStage } from './slowMomentLogs'

describe('formatLongFrame', () => {
  it('names the top script by file and function, and strips URL queries', () => {
    // Shape follows a Chromium PerformanceLongAnimationFrameTiming entry.
    const line = formatLongFrame({
      startTime: 1000,
      duration: 180,
      blockingDuration: 120,
      renderStart: 1120,
      styleAndLayoutStart: 1150,
      scripts: [
        { invokerType: 'event-listener', invoker: 'DIV#root.onscroll', sourceURL: 'https://app.local/assets/index-abc.js?v=1', sourceFunctionName: 'onScroll', duration: 90, forcedStyleAndLayoutDuration: 40 },
        { invokerType: 'user-callback', invoker: 'FrameRequestCallback', sourceURL: '', duration: 20 },
      ],
    })
    expect(line).toBe(
      '[LongFrame] durationMs=180 blockingMs=120 preRenderMs=120 scriptMs=110 styleLayoutMs=30 forcedLayoutMs=40 ' +
      'topScript=index-abc.js#onScroll topScriptMs=90',
    )
  })

  it('keeps addresses out of an element listener invoker', () => {
    const line = formatLongFrame({
      startTime: 100,
      duration: 150,
      renderStart: 0,
      scripts: [{ invokerType: 'event-listener', invoker: 'IMG[src=https://upload.example.org/a@b.example/cat.png].onload', duration: 80 },
        { invokerType: 'event-listener', invoker: 'DIV#room@conference.example.org.onclick', duration: 40 }],
    })
    expect(line).toContain('topScript=inline#IMG.onload topScriptMs=80')
    expect(line).not.toContain('example')
  })

  it('names the timer that ran a script with no function name', () => {
    expect(formatLongFrame({ duration: 200, scripts: [{ invokerType: 'user-callback', invoker: 'TimerHandler:setTimeout', sourceFunctionName: '', duration: 200 }] }))
      .toContain('topScript=inline#TimerHandler:setTimeout topScriptMs=200')
  })

  it('does not present an unrendered frame with no attributed script as script work', () => {
    expect(formatLongFrame({ startTime: 100, duration: 160, renderStart: 0 }))
      .toContain('preRenderMs=160 scriptMs=0 styleLayoutMs=0 forcedLayoutMs=0 topScript=none')
  })
})

describe('long frame filter', () => {
  const setup = () => {
    let t = 0
    const lines: string[] = []
    const filter = createLongFrameFilter((line) => lines.push(line), () => t)
    return { filter, lines, at: (value: number) => { t = value } }
  }

  it.each([[149, 0], [150, 1]])('writes a %i ms frame outside any gesture from 150 ms', (duration, count) => {
    const { filter, lines } = setup()
    filter.frame({ startTime: 0, duration })
    expect(lines).toHaveLength(count)
  })

  it('writes at most one line per 2 s', () => {
    const { filter, lines, at } = setup()
    filter.frame({ startTime: 0, duration: 200 })
    at(1999); filter.frame({ startTime: 1999, duration: 200 })
    expect(lines).toHaveLength(1)
    at(2000); filter.frame({ startTime: 2000, duration: 200 })
    expect(lines).toHaveLength(2)
  })

  it('writes the longest frame of 50 ms or more that overlaps a reported gesture', () => {
    const { filter, lines } = setup()
    filter.frame({ startTime: 100, duration: 60 })
    filter.frame({ startTime: 300, duration: 80 })
    filter.frame({ startTime: 5000, duration: 120 })
    filter.gesture(0, 1000)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('durationMs=80 ')
  })

  it.each([[49, 0], [50, 1]])('takes a %i ms frame delivered after its gesture from 50 ms', (duration, count) => {
    const { filter, lines } = setup()
    filter.gesture(0, 1000)
    filter.frame({ startTime: 900, duration })
    expect(lines).toHaveLength(count)
  })
})

describe('slow stage logger', () => {
  it('writes the first line per stage and holds back repeats inside 5 s, reporting the count later', () => {
    let t = 0
    const lines: string[] = []
    const log = createSlowStageLogger((l) => lines.push(l), () => t)
    log('persist', 150)
    t = 1000; log('persist', 160)
    t = 2000; log('mergeArchive', 300)
    t = 5000; log('persist', 170)
    expect(lines).toEqual([
      '[SlowStage] stage=persist durationMs=150',
      '[SlowStage] stage=mergeArchive durationMs=300',
      '[SlowStage] stage=persist durationMs=170 suppressed=1',
    ])
  })

  it('formats cache waits with the store kind', () => {
    expect(formatSlowStage('cacheLoad:room', 412.4, 0)).toBe('[SlowStage] stage=cacheLoad:room durationMs=412')
  })
})
