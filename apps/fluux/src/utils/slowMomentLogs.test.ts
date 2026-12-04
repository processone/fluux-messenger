import { describe, expect, it } from 'vitest'
import { createSlowStageLogger, formatLongFrame, formatSlowStage } from './slowMomentLogs'

describe('formatLongFrame', () => {
  it('names the heaviest scripts with function, file and duration, and strips URL queries', () => {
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
      '[LongFrame] durationMs=180 blockingMs=120 scriptMs=120 renderMs=60 styleLayoutMs=30 forcedLayoutMs=40 ' +
      'scripts=event-listener:onScroll@index-abc.js:90ms,user-callback:FrameRequestCallback@inline:20ms',
    )
  })

  it('keeps addresses out of an element listener invoker and counts an unrendered frame as script time', () => {
    const line = formatLongFrame({
      startTime: 100,
      duration: 150,
      renderStart: 0,
      scripts: [{ invokerType: 'event-listener', invoker: 'IMG[src=https://upload.example.org/a@b.example/cat.png].onload', duration: 80 },
        { invokerType: 'event-listener', invoker: 'DIV#room@conference.example.org.onclick', duration: 40 }],
    })
    expect(line).toContain('scriptMs=150 renderMs=0')
    expect(line).toContain('scripts=event-listener:IMG.onload@inline:80ms,event-listener:DIV.onclick@inline:40ms')
    expect(line).not.toContain('example')
  })

  it('says scripts=none for a frame with no attributed script', () => {
    expect(formatLongFrame({ startTime: 0, duration: 120 })).toContain('scripts=none')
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
