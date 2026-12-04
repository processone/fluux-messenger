// Intent: FLM-1041 part 2 (slow-moment-lines). Release desktop builds log a [ScrollGesture] line
// for a message-list gesture with a 50 ms frame gap, one per 5 s, and the sampler costs next to
// nothing per input. The threshold, the rate limit and the silent smooth gesture are owned by
// scrollGestureSampler.test.ts on a fake clock: real frame timing here depends on the machine
// (software-rendered WebKit can exceed 50 ms unprompted). The demo page enables the sampler for ?slowMoments=1, which is how this suite
// turns it on and off.
import { mkdir, writeFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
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
    expect(gesture[0]).toMatch(/rows=\d+/)
  })

  test('a forced long frame is attributed in a [LongFrame] line where the engine reports them', async ({ page, browserName }) => {
    const lines: string[] = []
    await openChat(page, '1', lines)
    await blockNextTask(page, 200)
    const longFrames = () => lines.filter(line => line.startsWith('[LongFrame]'))
    if (browserName === 'chromium') {
      await expect.poll(() => longFrames().length).toBeGreaterThan(0)
      expect(longFrames().join('\n')).toMatch(/durationMs=\d{3,} .*scripts=/)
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

// Cost of the sampler per input, measured as the time to dispatch WheelEvents through the
// scroller's listeners (a direct reading of the hot path), and the frame gaps of a real-wheel
// scroll. The middle-button pan of scroll-native-pan.ts sends no wheel, touch or key input, so it
// never starts the sampler and cannot measure it. Runs interleave off and on so machine drift lands on both.
test.describe('slow-moment sampler overhead', () => {
  const RUNS = 10
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

  // A timing probe, not a gate: it can fail without a code change.
  test.skip(!process.env.FLUUX_E2E_OVERHEAD, 'set FLUUX_E2E_OVERHEAD=1 to measure')

  test(`median per-input cost with the sampler on, over ${RUNS} runs against off`, async ({ browser, baseURL, browserName }, testInfo) => {
    test.setTimeout(10 * 60_000)
    const results: Record<'off' | 'on', { perInputUs: number[]; medianGapMs: number[]; p95GapMs: number[] }> = {
      off: { perInputUs: [], medianGapMs: [], p95GapMs: [] },
      on: { perInputUs: [], medianGapMs: [], p95GapMs: [] },
    }
    for (let run = 0; run < RUNS; run++) {
      for (const condition of (run % 2 === 0 ? ['off', 'on'] : ['on', 'off']) as Array<'off' | 'on'>) {
        const page = await browser.newPage({ baseURL, viewport: { width: 1280, height: 800 } })
        try {
          await openChat(page, condition === 'on' ? '1' : '0', [])
          const reading = await page.evaluate(async () => {
            const list = document.querySelector<HTMLElement>('[data-message-list]')!
            const events = 3000
            const startedAt = performance.now()
            for (let i = 0; i < events; i++) {
              list.dispatchEvent(new WheelEvent('wheel', { deltaY: i % 2 === 0 ? 40 : -40, deltaMode: 0, bubbles: true, cancelable: true }))
            }
            const perInputUs = ((performance.now() - startedAt) / events) * 1000
            // Let the gesture the dispatch opened end before the frame-gap pass.
            await new Promise(resolve => setTimeout(resolve, 400))
            return perInputUs
          })
          // Frame gaps while real wheel input scrolls the list: what a reader would feel.
          await page.evaluate(() => {
            const store = window as unknown as { __gaps: number[]; __recording: boolean }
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
          })
          for (let i = 0; i < 60; i++) await page.mouse.wheel(0, i < 30 ? -120 : 120)
          const gaps = await page.evaluate(() => {
            const store = window as unknown as { __gaps: number[]; __recording: boolean }
            store.__recording = false
            return store.__gaps.slice(1)
          })
          const sorted = [...gaps].sort((a, b) => a - b)
          results[condition].perInputUs.push(reading)
          results[condition].medianGapMs.push(sorted[Math.floor(sorted.length / 2)])
          results[condition].p95GapMs.push(sorted[Math.floor(sorted.length * 0.95)])
        } finally {
          await page.close()
        }
      }
    }
    const summary = {
      browser: browserName, runs: RUNS,
      off: { medianPerInputUs: median(results.off.perInputUs), medianScrollGapMs: median(results.off.medianGapMs), runs: results.off },
      on: { medianPerInputUs: median(results.on.perInputUs), medianScrollGapMs: median(results.on.medianGapMs), runs: results.on },
      addedPerInputUs: median(results.on.perInputUs) - median(results.off.perInputUs),
    }
    await mkdir(testInfo.outputDir, { recursive: true })
    const path = testInfo.outputPath('slow-moment-overhead.json')
    await writeFile(path, JSON.stringify(summary, null, 2))
    await testInfo.attach('slow-moment-overhead', { path, contentType: 'application/json' })
    // Ceiling, not a target: an input handler adding a quarter of a millisecond would be visible
    // at wheel rates of hundreds of events per second.
    expect(summary.addedPerInputUs).toBeLessThan(250)
  })
})
