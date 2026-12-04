// Intent: FLM-1041 part 2 (slow-moment-lines). Release desktop builds log a [ScrollGesture] line
// for a message-list gesture with a 50 ms frame gap, one per 5 s, and the sampler costs next to
// nothing per input. The threshold, the rate limit and the silent smooth gesture are owned by
// scrollGestureSampler.test.ts on a fake clock: real frame timing here depends on the machine
// (software-rendered WebKit can exceed 50 ms unprompted). The demo page enables the sampler for ?slowMoments=1, which is how this suite
// turns it on and off.
import { mkdir, writeFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { LONG_FRAME_COOLDOWN_MS } from '../apps/fluux/src/utils/slowMomentLogs'
import { bootDemo } from './harness/demoBoot'
import { activateChat, settle } from './harness/scrollHarness'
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

// Cost of the sampler. Three readings, with it on and off, interleaved so machine drift lands on
// both: scripting per frame while real wheel input scrolls (every animation-frame callback and
// every wheel and scroll listener, timed), frame gaps of that scroll, and frame gaps of a
// middle-button pan, which sends the sampler no input and so is the control. An "on" run counts
// only if a forced stall at its end produces a gesture line, which shows the sampler was live.
function instrumentScripting() {
  const store = window as unknown as { __scriptMs: number }
  store.__scriptMs = 0
  const timed = <A extends unknown[]>(fn: (...args: A) => void) => function (this: unknown, ...args: A) {
    const from = performance.now()
    try { fn.apply(this, args) } finally { store.__scriptMs += performance.now() - from }
  }
  const frame = window.requestAnimationFrame.bind(window)
  window.requestAnimationFrame = callback => frame(timed(callback))
  const listen = EventTarget.prototype.addEventListener
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    const wrap = (type === 'wheel' || type === 'scroll') && typeof listener === 'function'
    return listen.call(this, type, wrap ? timed(listener as (event: Event) => void) : listener, options)
  }
}

/** Frame gaps, and scripting per frame, while `act` drives the page. */
async function recordFrames(page: Page, act: () => Promise<void>) {
  await page.evaluate(() => {
    const store = window as unknown as { __gaps: number[]; __recording: boolean; __scriptMs: number }
    store.__gaps = []
    store.__recording = true
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      store.__gaps.push(now - last)
      last = now
      if (store.__recording) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    store.__scriptMs = 0
  })
  await act()
  const { gaps, scriptMs } = await page.evaluate(() => {
    const store = window as unknown as { __gaps: number[]; __recording: boolean; __scriptMs: number }
    store.__recording = false
    return { gaps: store.__gaps.slice(1), scriptMs: store.__scriptMs }
  })
  const sorted = [...gaps].sort((a, b) => a - b)
  return {
    medianGapMs: sorted[Math.floor(sorted.length / 2)],
    worstGapMs: sorted[sorted.length - 1],
    scriptMsPerFrame: scriptMs / sorted.length,
  }
}

test.describe('slow-moment sampler overhead', () => {
  const RUNS = 10
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  type Reading = { wheelMedianGapMs: number; wheelWorstGapMs: number; wheelScriptMsPerFrame: number; panMedianGapMs: number; panWorstGapMs: number }

  // A timing probe, not a gate: it can fail without a code change.
  test.skip(!process.env.FLUUX_E2E_OVERHEAD, 'set FLUUX_E2E_OVERHEAD=1 to measure')

  test(`scripting per active frame and worst gaps, over ${RUNS} runs with the sampler on and off`, async ({ browser, baseURL, browserName }, testInfo) => {
    test.setTimeout(10 * 60_000)
    const runs: Record<'off' | 'on', Reading[]> = { off: [], on: [] }
    for (let run = 0; run < RUNS; run++) {
      for (const condition of (run % 2 === 0 ? ['off', 'on'] : ['on', 'off']) as Array<'off' | 'on'>) {
        const page = await browser.newPage({ baseURL, viewport: { width: 1280, height: 800 } })
        try {
          const lines: string[] = []
          await page.addInitScript(instrumentScripting)
          await openChat(page, condition === 'on' ? '1' : '0', lines)
          const wheel = await recordFrames(page, async () => {
            for (let i = 0; i < 60; i++) await page.mouse.wheel(0, i < 30 ? -120 : 120)
          })
          await page.waitForTimeout(500)
          const box = (await page.locator('[data-message-list]').boundingBox())!
          const pan = await recordFrames(page, async () => {
            await page.mouse.down({ button: 'middle' })
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 40, { steps: 5 })
            await page.waitForTimeout(1000)
            await page.mouse.up({ button: 'middle' })
          })
          await page.waitForTimeout(5100)
          lines.length = 0
          await wheelBurst(page, 8, 20, () => blockNextTask(page, 140))
          if (condition === 'on') {
            await expect.poll(() => lines.filter(line => line.startsWith('[ScrollGesture]')).length).toBeGreaterThan(0)
          }
          runs[condition].push({
            wheelMedianGapMs: wheel.medianGapMs, wheelWorstGapMs: wheel.worstGapMs, wheelScriptMsPerFrame: wheel.scriptMsPerFrame,
            panMedianGapMs: pan.medianGapMs, panWorstGapMs: pan.worstGapMs,
          })
        } finally {
          await page.close()
        }
      }
    }
    const medians = (condition: 'off' | 'on') => Object.fromEntries(
      (Object.keys(runs[condition][0]) as (keyof Reading)[]).map(key => [key, median(runs[condition].map(r => r[key]))]),
    ) as Reading
    const off = medians('off')
    const on = medians('on')
    const summary = { browser: browserName, runs: RUNS, off: { medians: off, runs: runs.off }, on: { medians: on, runs: runs.on } }
    await mkdir(testInfo.outputDir, { recursive: true })
    const path = testInfo.outputPath('slow-moment-overhead.json')
    await writeFile(path, JSON.stringify(summary, null, 2))
    await testInfo.attach('slow-moment-overhead', { path, contentType: 'application/json' })
    // Ceiling, not a target: a millisecond of added scripting would cost frames on slow machines.
    expect(on.wheelScriptMsPerFrame - off.wheelScriptMsPerFrame).toBeLessThan(1)
  })
})
