import { expect, test, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import type { useToastStore } from '../apps/fluux/src/stores/toastStore'

const NOTICE = 'Mia Thompson: The release notes are ready for review.'
const NO_MATCH = 'quartzbadger'

interface Frame {
  phase: 'resize' | 'after-render'
  twoRows: boolean
  findBottom: number
  stackTop: number
  noticeVisible: boolean
  coveredControls: string[]
}

type DemoWindow = Window & {
  __demoClient: { stopAnimation: () => void }
  __toastStore: typeof useToastStore
  findWrapProbe: { frames: Frame[], stop: () => Frame[] }
}

async function watchFindWrap(notice: Locator) {
  await notice.evaluate(message => {
    const stack = message.closest('[data-toast-stack]')!
    const bar = document.querySelector('[data-find-on-page-bar]')!
    const input = bar.querySelector('input')!
    const buttons = Array.from(bar.querySelectorAll('button'))
    const frames: Frame[] = []
    let deliveredHeight: number | undefined
    const sample = (phase: Frame['phase']) => {
      const rect = bar.getBoundingClientRect()
      if (phase === 'resize') deliveredHeight = rect.height
      // Input can commit another layout before a previous frame's timer runs. The resize
      // delivery, not that timer, owns the first observation of a new height.
      else if (rect.height !== deliveredHeight) return
      const toast = stack.getBoundingClientRect()
      const banner = message.getBoundingClientRect()
      frames.push({
        phase,
        twoRows: buttons[0].getBoundingClientRect().top >= input.getBoundingClientRect().bottom,
        findBottom: rect.bottom,
        stackTop: toast.top,
        noticeVisible: message.isConnected && banner.height > 0 && toast.height > 0,
        coveredControls: [input, ...buttons].flatMap(control => {
          const r = control.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return control.contains(hit) ? [] : [control.title || 'Find input']
        }),
      })
    }
    // The app's observer is already watching this bar, so this delivery reads its placement
    // before paint. Subsequent samples check that the placement holds.
    const observer = new ResizeObserver(() => sample('resize'))
    observer.observe(bar, { box: 'border-box' })
    let frame: number
    let task: number | undefined
    const tick = () => {
      task = window.setTimeout(() => {
        sample('after-render')
        frame = requestAnimationFrame(tick)
      }, 0)
    }
    frame = requestAnimationFrame(tick)
    ;(window as unknown as DemoWindow).findWrapProbe = {
      frames,
      stop: () => {
        observer.disconnect()
        cancelAnimationFrame(frame)
        clearTimeout(task)
        return frames
      },
    }
  })
}

async function waitForRows(page: Page, twoRows: boolean, from = 0, count = 1) {
  const seen = await page.waitForFunction(({ twoRows, from, count }) => {
    const { frames } = (window as unknown as DemoWindow).findWrapProbe
    return frames.slice(from).filter(frame => frame.phase === 'after-render' && frame.twoRows === twoRows).length >= count
      ? frames.length : false
  }, { twoRows, from, count })
  const frameCount = await seen.jsonValue()
  await seen.dispose()
  return Number(frameCount)
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test.describe(`Find wrap with ${reducedMotion === 'reduce' ? 'reduced' : 'full'} motion`, () => {
    test.use({ reducedMotion, viewport: { width: 320, height: 812 } })

    for (const view of ['chat', 'room'] as const) {
      // FLM-858: an active notice must clear Find throughout the wrap, not only once it settles.
      test(`${view}: the same message notice clears the first two-row frame`, async ({ page }, testInfo) => {
        await page.addInitScript(() => {
          localStorage.setItem('i18nextLng', 'fr')
          localStorage.setItem('fluux-theme', 'light')
          localStorage.setItem('fluux-font-size', '150')
        })
        await bootDemo(page, '/demo.html?tutorial=false')
        if (view === 'room') await page.locator('[data-nav="rooms"]').click()
        await page.getByText(view === 'chat' ? 'Emma Wilson' : 'Team Chat', { exact: true }).first().click()
        await expect(page.locator('[data-message-list]')).toBeVisible()
        await expect(page.locator('html')).toHaveCSS('font-size', '24px')
        await expect(page.locator('html')).toHaveAttribute('data-motion', reducedMotion === 'reduce' ? 'reduced' : 'full')

        await page.keyboard.press('ControlOrMeta+f')
        const bar = page.locator('[data-find-on-page-bar]')
        const input = bar.locator('input')
        await expect(input).toBeFocused()
        await page.evaluate(message => {
          const demo = window as unknown as DemoWindow
          demo.__demoClient.stopAnimation()
          const store = demo.__toastStore.getState()
          for (const toast of store.toasts) store.removeToast(toast.id)
          store.addToast('info', message, 0)
        }, NOTICE)
        const notice = page.locator('[data-toast-stack]').getByRole('status').filter({ hasText: NOTICE })
        await expect(notice).toBeVisible()
        // Entry is separate from movement of an already active notice.
        await notice.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)))

        await watchFindWrap(notice)
        let frames: Frame[]
        try {
          const start = await waitForRows(page, false)
          await input.fill(NO_MATCH)
          await expect(bar.getByText('Aucun message trouvé', { exact: true })).toBeVisible()
          const wrapped = await waitForRows(page, true, start, 4)
          await input.clear()
          await waitForRows(page, false, wrapped, 4)
        } finally {
          frames = await page.evaluate(() => (window as unknown as DemoWindow).findWrapProbe.stop())
          await testInfo.attach('find-wrap-frames', { body: JSON.stringify(frames, null, 2), contentType: 'application/json' })
        }
        expect(frames.some(frame => frame.phase === 'resize' && frame.twoRows), 'the resize observer saw the actual wrap').toBe(true)
        expect(frames.filter(frame => !frame.noticeVisible || frame.stackTop < frame.findBottom || frame.coveredControls.length > 0),
          'the same notice must stay visible below Find without covering controls in any sampled frame').toEqual([])
      })
    }
  })
}
