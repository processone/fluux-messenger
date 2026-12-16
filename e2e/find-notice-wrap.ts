import { expect, test, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import type { useToastStore } from '../apps/fluux/src/stores/toastStore'

const NOTICE = 'Mia: Ready to review.'
const NO_MATCH = 'quartzbadger'

interface Frame {
  phase: 'resize' | 'after-render'
  rows: number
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
      const rows: number[] = []
      for (const group of bar.children) {
        const { top, height } = group.getBoundingClientRect()
        const center = top + height / 2
        if (!rows.some(y => Math.abs(y - center) < 1)) rows.push(center)
      }
      const toast = stack.getBoundingClientRect()
      const banner = message.getBoundingClientRect()
      const viewport = window.visualViewport
      const within = (left: number, top: number, width: number, height: number) =>
        banner.left >= left - 1 && banner.top >= top - 1 &&
        banner.right <= left + width + 1 && banner.bottom <= top + height + 1
      const visible = [message, stack].every(element => {
        const style = getComputedStyle(element)
        return style.visibility === 'visible' && Number(style.opacity) > 0
      })
      frames.push({
        phase,
        rows: rows.length,
        findBottom: rect.bottom,
        stackTop: toast.top,
        noticeVisible: message.isConnected && visible && banner.width > 0 && banner.height > 0 &&
          within(toast.left + stack.clientLeft, toast.top + stack.clientTop, stack.clientWidth, stack.clientHeight) &&
          within(viewport?.offsetLeft ?? 0, viewport?.offsetTop ?? 0,
            viewport?.width ?? document.documentElement.clientWidth,
            viewport?.height ?? document.documentElement.clientHeight),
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

async function waitForRows(page: Page, rows: 1 | 2, from = 0, count = 1) {
  const seen = await page.waitForFunction(({ rows, from, count }) => {
    const { frames } = (window as unknown as DemoWindow).findWrapProbe
    return frames.slice(from).filter(frame => frame.phase === 'after-render' && frame.rows === rows).length >= count
      ? frames.length : false
  }, { rows, from, count })
  const frameCount = await seen.jsonValue()
  await seen.dispose()
  return Number(frameCount)
}

async function addNotice(page: Page) {
  await page.evaluate(message => {
    const demo = window as unknown as DemoWindow
    demo.__demoClient.stopAnimation()
    const store = demo.__toastStore.getState()
    for (const toast of store.toasts) store.removeToast(toast.id)
    store.addToast('info', message, 0)
  }, NOTICE)
  const notice = page.locator('[data-toast-stack]').getByRole('status').filter({ hasText: NOTICE })
  await expect(notice).toBeVisible()
  return notice
}

for (const motion of ['full', 'reduced'] as const) {
  test.describe(`Find wrap with ${motion} motion`, () => {
    // Opposite OS settings isolate the explicit Reduce and Full choices.
    test.use({ reducedMotion: motion === 'reduced' ? 'no-preference' : 'reduce', viewport: { width: 375, height: 812 } })

    for (const view of ['chat', 'room'] as const) {
      // FLM-858: an active notice must clear Find throughout the wrap, not only once it settles.
      test(`${view}: the same message notice clears the first two-row frame`, async ({ page }, testInfo) => {
        await page.addInitScript(preference => {
          localStorage.setItem('fluux-motion', preference)
          localStorage.setItem('i18nextLng', 'fr')
          localStorage.setItem('fluux-theme', 'light')
          localStorage.setItem('fluux-font-size', '150')
        }, motion)
        await bootDemo(page, '/demo.html?tutorial=false')
        if (view === 'room') await page.locator('[data-nav="rooms"]').click()
        await page.getByText(view === 'chat' ? 'Emma Wilson' : 'Team Chat', { exact: true }).first().click()
        await expect(page.locator('[data-message-list]')).toBeVisible()
        await expect(page.locator('html')).toHaveCSS('font-size', '24px')
        await expect(page.locator('html')).toHaveAttribute('data-motion', motion)

        await page.keyboard.press('ControlOrMeta+f')
        const bar = page.locator('[data-find-on-page-bar]')
        const input = bar.locator('input')
        await expect(input).toBeFocused()
        const notice = await addNotice(page)
        const entry = await notice.evaluate(element => {
          const { animationName, animationDuration } = getComputedStyle(element)
          return { animationName, animationDuration }
        })
        if (motion === 'reduced') {
          expect(entry.animationName, 'reduced motion skips notice entry rather than shortening it').toBe('none')
        } else {
          expect(entry.animationName, 'explicit full motion keeps entry even when the OS reduces motion').toBe('toast-in')
          expect(parseFloat(entry.animationDuration), 'the OS does not shorten explicit full motion').toBeGreaterThan(0.001)
          await notice.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)))
        }

        await watchFindWrap(notice)
        let frames: Frame[]
        try {
          const start = await waitForRows(page, 1)
          await input.fill(NO_MATCH)
          await expect(bar.getByText('Aucun message trouvé', { exact: true })).toBeVisible()
          const wrapped = await waitForRows(page, 2, start, 4)
          await input.clear()
          await waitForRows(page, 1, wrapped, 4)
        } finally {
          frames = await page.evaluate(() => (window as unknown as DemoWindow).findWrapProbe.stop())
          await testInfo.attach('notice-entry', { body: JSON.stringify(entry), contentType: 'application/json' })
          await testInfo.attach('find-wrap-frames', { body: JSON.stringify(frames, null, 2), contentType: 'application/json' })
        }
        expect(frames.map(frame => frame.rows).filter((rows, i, counts) => i === 0 || rows !== counts[i - 1]),
          'the input, result label and buttons wrap from one row to exactly two and back').toEqual([1, 2, 1])
        expect(frames.find(frame => frame.rows === 2)?.phase, 'the probe saw the initial wrap before paint').toBe('resize')
        expect(frames.filter(frame => !frame.noticeVisible || frame.stackTop < frame.findBottom || frame.coveredControls.length > 0),
          'the same notice must stay visible below Find without covering controls in any sampled frame').toEqual([])
      })
    }
  })
}

// FLM-1704: the CSS fallback applies before the app sets its root motion attribute.
test.describe('notice entry follows the OS fallback', () => {
  test.use({ reducedMotion: 'reduce' })

  test('the stack notice skips entry without a root motion attribute', async ({ page }, testInfo) => {
    await bootDemo(page, '/demo.html?tutorial=false')
    const root = page.locator('html')
    await expect(root).toHaveAttribute('data-motion', 'reduced')
    const notice = await addNotice(page)
    const fallback = await notice.evaluate(element => {
      const root = document.documentElement
      const motion = root.dataset.motion
      delete root.dataset.motion
      try {
        return {
          osReducesMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
          animationName: getComputedStyle(element).animationName,
        }
      } finally {
        if (motion !== undefined) root.dataset.motion = motion
      }
    })
    await testInfo.attach('notice-entry-fallback', { body: JSON.stringify(fallback), contentType: 'application/json' })
    expect(fallback).toEqual({ osReducesMotion: true, animationName: 'none' })
  })
})
