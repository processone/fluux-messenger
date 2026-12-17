// Intent: FLM-1041 part 2 (slow-moment-lines). Release desktop builds log a [ScrollGesture] line
// for a message-list gesture with a 50 ms frame gap, one per 5 s, and the sampler costs next to
// nothing per input. The threshold, the rate limit and the silent smooth gesture are owned by
// scrollGestureSampler.test.ts on a fake clock: real frame timing here depends on the machine
// (software-rendered WebKit can exceed 50 ms unprompted). The demo page enables the sampler for ?slowMoments=1, which is how this suite
// turns it on and off.
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium, expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { GESTURE_IDLE_MS } from '../apps/fluux/src/components/conversation/scrollGestureSampler'
import { LONG_FRAME_COOLDOWN_MS } from '../apps/fluux/src/utils/slowMomentLogs'
import { bootDemo } from './harness/demoBoot'
import { activateChat, navigateToStressRoom, settle } from './harness/scrollHarness'
import { publishWheelListener } from './harness/wheelInput'

type Demo = Window & { __demoClient: DemoClient }

async function openChat(page: Page, flag: '0' | '1', lines: string[]) {
  page.on('console', message => { if (/^\[(ScrollGesture|ScrollSummary|LongFrame|SlowStage)\]/.test(message.text())) lines.push(message.text()) })
  await bootDemo(page, `/demo.html?tutorial=false&virt=1&slowMoments=${flag}`)
  await page.evaluate(() => (window as unknown as Demo).__demoClient.stopAnimation())
  await activateChat(page, 'emma@fluux.chat')
  await settle(page)
  const box = (await page.locator('[data-message-list]').boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await publishWheelListener(page)
}

/** Block the main thread for `ms` at the next task, so the frame after it arrives late. */
const blockNextTask = (page: Page, ms: number) => page.evaluate(duration => {
  setTimeout(() => { const end = performance.now() + duration; while (performance.now() < end) { /* forced slow frame */ } }, 0)
}, ms)

const wheelBurst = async (page: Page, count: number, gapMs: number, afterFirst?: () => Promise<void>) => {
  for (let i = 0; i < count; i++) {
    await page.mouse.wheel(0, -120)
    if (i === 1 && afterFirst) await afterFirst()
    await page.waitForTimeout(gapMs)
  }
}

test('a slow cached room reports cache, React commit and a visible message frame without identifiers', async ({ page }) => {
  const lines: string[] = []
  page.on('console', message => {
    if (message.text().startsWith('[SlowStage] stage=roomVisible:room ')) lines.push(message.text())
  })
  await bootDemo(page, '/demo.html?tutorial=false&virt=1&slowMoments=1&stress=rooms:1,messages:150,msgStep:0')
  await page.evaluate(() => {
    const store = (window as unknown as { __roomStore: typeof import('@fluux/sdk/stores').roomStore }).__roomStore
    const load = store.getState().loadMessagesFromCache
    store.setState({ loadMessagesFromCache: async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 130))
      return load(...args)
    } })
  })
  await navigateToStressRoom(page)
  await expect.poll(() => lines.length).toBe(1)
  expect(lines[0]).toMatch(/^\[SlowStage\] stage=roomVisible:room durationMs=\d+ slowest=(cache|otherActivation|reactCommitWait|visibleFrameWait) cacheMs=\d+ otherActivationMs=\d+ reactCommitWaitMs=\d+ visibleFrameWaitMs=\d+ reactRenderMs=(\d+|na)$/)
  expect(Number(/cacheMs=(\d+)/.exec(lines[0])?.[1])).toBeGreaterThanOrEqual(120)
})

test.describe('slow-moment [ScrollGesture] line', () => {
  test('a forced 140 ms stall during a wheel gesture logs a line with the worst gap and input count', async ({ page }) => {
    const lines: string[] = []
    await openChat(page, '1', lines)
    await wheelBurst(page, 8, 20, () => blockNextTask(page, 140))
    // The gesture ends on a frame, which a loaded machine can deliver late: wait for the line.
    const gestureLines = () => lines.filter(line => line.startsWith('[ScrollGesture]'))
    await expect.poll(() => gestureLines().length).toBeGreaterThan(0)
    const gesture = gestureLines()
    const worst = Math.max(...gesture.map(line => Number(/worstGapMs=(\d+)/.exec(line)![1])))
    expect(worst).toBeGreaterThanOrEqual(100)
    expect(gesture[0]).toMatch(/ inputs=[1-9]\d* /)
    expect(gesture[0]).toMatch(/deltaMode=(pixel|line|page)/)
    expect(gesture[0]).toMatch(/ input=wheel .*mountedRows=[1-9]\d* residentMessages=[1-9]\d* /)
  })

  test('a forced long frame is attributed in a [LongFrame] line where the engine reports them', async ({ page, browserName }) => {
    const lines: string[] = []
    await openChat(page, '1', lines)
    // The page's own startup can hold a long frame, and its line starts the cooldown that would
    // swallow the forced one.
    await page.waitForTimeout(LONG_FRAME_COOLDOWN_MS + 500)
    lines.length = 0
    // Chromium names the function only for a script it loaded from a URL, as the app's bundle is;
    // a task injected by evaluate has neither.
    await page.route('**/forced-slow-task.js', route => route.fulfill({
      contentType: 'text/javascript',
      body: 'setTimeout(function forcedSlowTask() { const end = performance.now() + 200; while (performance.now() < end) {} }, 0)',
    }))
    await page.addScriptTag({ url: '/forced-slow-task.js' })
    const longFrames = () => lines.filter(line => line.startsWith('[LongFrame]'))
    if (browserName === 'chromium') {
      await expect.poll(() => longFrames().join('\n')).toMatch(/durationMs=\d{3,} .*topScript=forced-slow-task\.js#forcedSlowTask topScriptMs=\d{3}/)
    } else {
      // WebKit has no Long Animation Frames: starting the observer must be silent and harmless.
      await page.waitForTimeout(1000)
      expect(longFrames()).toEqual([])
    }
  })

  test('the sampler stays silent when the flag is off, even with a forced stall', async ({ page }) => {
    const lines: string[] = []
    await openChat(page, '0', lines)
    await wheelBurst(page, 8, 20, () => blockNextTask(page, 140))
    // Nothing to wait for when nothing should happen: allow several gesture-end delays.
    await page.waitForTimeout(1000)
    expect(lines).toEqual([])
  })
})

// Cost of the sampler, with it on and off, interleaved so machine drift lands on both: scripting
// per frame while trusted wheel input scrolls the list (every animation-frame callback and every
// wheel and scroll listener, timed) and the frame gaps of that scroll. Chromium adds the frame gaps
// of a native middle-button pan, which sends the sampler no input and so is the control; WebKit
// has no middle-click autoscroll, so wheel scrolling is its whole comparison. An "on" run counts
// only if the sampler's own line shows it watched the wheel interval.
function instrumentScripting() {
  const store = window as unknown as { __scriptMs: number }
  store.__scriptMs = 0
  const timed = <A extends unknown[]>(fn: (...args: A) => void) => function (this: unknown, ...args: A) {
    const from = performance.now()
    try { fn.apply(this, args) } finally { store.__scriptMs += performance.now() - from }
  }
  const frame = window.requestAnimationFrame.bind(window)
  window.requestAnimationFrame = callback => frame(timed(callback))
  // One wrapper per listener, so adding twice stays one registration and removal still finds it.
  const wrappers = new WeakMap<object, EventListener>()
  const timedType = (type: string, listener: unknown): listener is EventListener =>
    (type === 'wheel' || type === 'scroll') && typeof listener === 'function'
  const listen = EventTarget.prototype.addEventListener
  const unlisten = EventTarget.prototype.removeEventListener
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (!timedType(type, listener)) return listen.call(this, type, listener, options)
    const wrapper = wrappers.get(listener) ?? (timed(listener) as EventListener)
    wrappers.set(listener, wrapper)
    return listen.call(this, type, wrapper, options)
  }
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    const wrapper = timedType(type, listener) ? wrappers.get(listener) : undefined
    return unlisten.call(this, type, wrapper ?? listener, options)
  }
}

/** Frame gaps, and scripting per frame, while `act` drives the page. */
async function recordFrames(page: Page, act: () => Promise<void>, stallAfterMs = 0) {
  await page.evaluate(() => {
    const store = window as unknown as { __gaps: number[]; __recording: boolean; __scriptMs: number; __wheels: number; __moves: number; __wheelGapMs: number }
    store.__wheelGapMs = 0
    let lastWheelAt: number | null = null
    store.__gaps = []
    store.__recording = true
    store.__wheels = 0
    store.__moves = 0
    const list = document.querySelector('[data-message-list]')!
    let top = list.scrollTop
    const count = (event: Event) => {
      if (!event.isTrusted) return
      store.__wheels++
      if (lastWheelAt !== null) store.__wheelGapMs = Math.max(store.__wheelGapMs, event.timeStamp - lastWheelAt)
      lastWheelAt = event.timeStamp
    }
    list.addEventListener('wheel', count, { passive: true })
    ;(store as unknown as { __stopCounting: () => void }).__stopCounting = () => list.removeEventListener('wheel', count)
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      store.__gaps.push(now - last)
      last = now
      if (list.scrollTop !== top) store.__moves++
      top = list.scrollTop
      if (store.__recording) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    store.__scriptMs = 0
  })
  await act()
  const { gaps, scriptMs, trustedWheels, movedFrames, widestWheelGapMs } = await page.evaluate(stall => {
    const store = window as unknown as { __gaps: number[]; __recording: boolean; __scriptMs: number; __wheels: number; __moves: number; __wheelGapMs: number }
    store.__recording = false
    ;(store as unknown as { __stopCounting: () => void }).__stopCounting()
    // Outside the readings, and soon enough to fall inside the gesture just recorded.
    if (stall > 0) setTimeout(() => { const end = performance.now() + stall; while (performance.now() < end) { /* forced slow frame */ } }, 0)
    return { gaps: store.__gaps.slice(1), scriptMs: store.__scriptMs, trustedWheels: store.__wheels, movedFrames: store.__moves, widestWheelGapMs: store.__wheelGapMs }
  }, stallAfterMs)
  const sorted = [...gaps].sort((a, b) => a - b)
  return {
    medianGapMs: sorted[Math.floor(sorted.length / 2)],
    worstGapMs: sorted[sorted.length - 1],
    scriptMsPerFrame: scriptMs / sorted.length,
    frames: sorted.length,
    trustedWheels,
    movedFrames,
    widestWheelGapMs,
  }
}

test.describe('slow-moment sampler overhead', () => {
  const RUNS = 10
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  type Reading = { wheelFrames: number; wheelTrustedInputs: number; wheelMovedFrames: number; wheelMedianGapMs: number; wheelWorstGapMs: number; wheelScriptMsPerFrame: number; panMedianGapMs?: number; panWorstGapMs?: number }

  // A timing probe, not a gate: it can fail without a code change.
  test.skip(!process.env.FLUUX_E2E_OVERHEAD, 'set FLUUX_E2E_OVERHEAD=1 to measure')

  test(`scripting per active frame and worst gaps, over ${RUNS} runs with the sampler on and off`, async ({ browser, baseURL, browserName }, testInfo) => {
    test.setTimeout(10 * 60_000)
    const runs: Record<'off' | 'on', Reading[]> = { off: [], on: [] }
    // Native middle-click autoscroll is behind a launch flag, as in the scroll-native-pan project.
    const native = browserName === 'chromium'
      ? await chromium.launch({ args: ['--enable-blink-features=MiddleClickAutoscroll'] })
      : null
    try {
      for (let run = 0; run < RUNS; run++) {
        for (const condition of (run % 2 === 0 ? ['off', 'on'] : ['on', 'off']) as Array<'off' | 'on'>) {
          const page = await (native ?? browser).newPage({ baseURL, viewport: { width: 1280, height: 800 } })
          try {
            const lines: string[] = []
            await page.addInitScript(instrumentScripting)
            await openChat(page, condition === 'on' ? '1' : '0', lines)
            const wheel = await recordFrames(page, async () => {
              for (let i = 0; i < 60; i++) {
                await page.mouse.wheel(0, i < 30 ? -120 : 120)
                await page.waitForTimeout(16)
              }
            }, 140)
            // An interval in which the list did not scroll measures an idle page.
            expect(wheel.trustedWheels).toBeGreaterThanOrEqual(30)
            expect(wheel.movedFrames).toBeGreaterThanOrEqual(10)
            expect(wheel.frames).toBeGreaterThanOrEqual(30)
            // The line of the stall that ended the interval counts the interval's own inputs, which
            // shows the sampler was live while the readings were taken.
            const sampled = () => lines.filter(line => line.startsWith('[ScrollGesture]'))
              .map(line => Number(/ inputs=(\d+) /.exec(line)![1]))
            if (condition === 'on') await expect.poll(() => Math.max(0, ...sampled()), {
              message: `widest gap between wheel events: ${Math.round(wheel.widestWheelGapMs)} ms; ${GESTURE_IDLE_MS} ms without input or movement ends a gesture, so a loaded host can split this one`,
            }).toBeGreaterThanOrEqual(30)
            await page.waitForTimeout(500)
            let pan: Awaited<ReturnType<typeof recordFrames>> | null = null
            if (native) {
              const box = (await page.locator('[data-message-list]').boundingBox())!
              pan = await recordFrames(page, async () => {
                await page.mouse.down({ button: 'middle' })
                await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 40, { steps: 5 })
                await page.waitForTimeout(1000)
                await page.mouse.up({ button: 'middle' })
              })
              expect(pan.movedFrames).toBeGreaterThanOrEqual(10)
            }
            if (condition === 'off') expect(sampled()).toEqual([])
            runs[condition].push({
              wheelFrames: wheel.frames, wheelTrustedInputs: wheel.trustedWheels, wheelMovedFrames: wheel.movedFrames,
              wheelMedianGapMs: wheel.medianGapMs, wheelWorstGapMs: wheel.worstGapMs, wheelScriptMsPerFrame: wheel.scriptMsPerFrame,
              ...(pan ? { panMedianGapMs: pan.medianGapMs, panWorstGapMs: pan.worstGapMs } : {}),
            })
          } finally {
            await page.close()
          }
        }
      }
    } finally {
      await native?.close()
    }
    const medians = (condition: 'off' | 'on') => Object.fromEntries(
      (Object.keys(runs[condition][0]) as (keyof Reading)[]).map(key => [key, median(runs[condition].map(r => r[key]!))]),
    ) as Reading
    const off = medians('off')
    const on = medians('on')
    // Run n on against run n off: neighbours in time, so drift cancels.
    const paired = Object.fromEntries((Object.keys(off) as (keyof Reading)[]).map(
      key => [key, median(runs.on.map((r, i) => r[key]! - runs.off[i][key]!))],
    ))
    // Run-to-run noise of a frame-gap reading: how far the sampler-off runs alone spread. The
    // sampler's paired median difference has to stay inside it.
    const frameGaps = Object.fromEntries((Object.keys(off) as (keyof Reading)[]).filter(key => key.endsWith('GapMs')).map(key => {
      const alone = runs.off.map(r => r[key]!)
      const offSpread = Math.max(...alone) - Math.min(...alone)
      return [key, { pairedDifference: paired[key], offSpread, withinNoise: paired[key] <= offSpread }]
    }))
    const summary = { browser: browserName, runs: RUNS, frameGaps, pairedMedianOnMinusOff: paired, off: { medians: off, runs: runs.off }, on: { medians: on, runs: runs.on } }
    await mkdir(testInfo.outputDir, { recursive: true })
    const path = testInfo.outputPath('slow-moment-overhead.json')
    await writeFile(path, JSON.stringify(summary, null, 2))
    await testInfo.attach('slow-moment-overhead', { path, contentType: 'application/json' })
    for (const [key, gap] of Object.entries(frameGaps)) expect.soft(gap.withinNoise, `${key} ${JSON.stringify(gap)}`).toBe(true)
    // Ceiling, not a target: a millisecond of added scripting would cost frames on slow machines.
    expect(paired.wheelScriptMsPerFrame).toBeLessThan(1)
  })
})
