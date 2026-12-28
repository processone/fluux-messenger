import { test, expect, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { expectIndexedBody } from './harness/searchIndex'

// Regression intent: on an Android phone with three-button navigation, Search preview's
// Go to message drew under the navigation bar, so a finger tap opened Recents. The Android 16
// emulator (Pixel 7) published a 48 CSS px native inset while env(safe-area-inset-bottom) read 0.
// This owns the strip's reconciliation of the two insets, not native inset delivery.
const NAVIGATION_INSET = 48
// The same emulator's gesture navigation inset: a smaller positive value to pair with NAVIGATION_INSET.
const GESTURE_INSET = 24
// The strip's own bottom padding (0.75rem at the 16 px root size).
const STRIP_GAP = 12
// A word from one of the demo's seeded messages, so its result opens a preview.
const QUERY = 'transforms'

async function openPreview(page: Page) {
  await bootDemo(page, '/demo.html?tutorial=false')
  await expectIndexedBody(page, QUERY)
  await page.locator('[data-nav="search"]').click()
  await page.getByPlaceholder(/^Search/).first().fill(QUERY)
  await page.locator('[data-search-result-id]').first().click()
  const go = page.getByRole('button', { name: 'Go to message' }).last()
  await expect(go).toBeVisible()
  return go
}

const setNativeInset = (page: Page, inset: string) => page.evaluate(value => {
  document.documentElement.style.setProperty('--android-navigation-inset-bottom', value)
}, inset)

const setKeyboardDocked = (page: Page, docked: boolean) => page.evaluate(value => {
  document.documentElement.dataset.keyboardDocked = String(value)
}, docked)

test.describe('Search preview navigation inset', () => {
  test.use({ hasTouch: true, viewport: { width: 412, height: 915 } })

  test('keeps Go to message above Android navigation without counting it twice', async ({ page, browserName }) => {
    const go = await openPreview(page)
    // Distance from the strip's content (the label wraps at this width, so it can be taller than the button) to the viewport's bottom edge.
    const clearance = () => go.evaluate(button => {
      const strip = button.parentElement!
      return innerHeight - Math.max(...[...strip.children].map(child => child.getBoundingClientRect().bottom))
    })

    await expect.poll(clearance, { message: 'ordinary strip gap' }).toBeCloseTo(STRIP_GAP, 0)
    await setNativeInset(page, `${NAVIGATION_INSET}px`)
    await expect.poll(clearance, { message: 'native inset when env() reports zero' }).toBeCloseTo(STRIP_GAP + NAVIGATION_INSET, 0)

    await setKeyboardDocked(page, true)
    await expect.poll(clearance, { message: 'ordinary gap above the docked keyboard' }).toBeCloseTo(STRIP_GAP, 0)
    await setKeyboardDocked(page, false)
    await expect.poll(clearance, { message: 'native inset after the keyboard closes' }).toBeCloseTo(STRIP_GAP + NAVIGATION_INSET, 0)

    // Chromium can supply the actual env() value; WebKit cannot emulate it.
    if (browserName === 'chromium') {
      const session = await page.context().newCDPSession(page)
      const setWebViewInset = async (bottom: number) => {
        await session.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom } })
        const inset = await page.evaluate(() => {
          const probe = document.body.appendChild(document.createElement('span'))
          probe.style.paddingBottom = 'env(safe-area-inset-bottom)'
          const value = getComputedStyle(probe).paddingBottom
          probe.remove()
          return value
        })
        expect(inset).toBe(`${bottom}px`)
      }

      await setWebViewInset(NAVIGATION_INSET)
      await expect.poll(clearance, { message: 'matching native and WebView insets' }).toBeCloseTo(STRIP_GAP + NAVIGATION_INSET, 0)
      await setNativeInset(page, `${GESTURE_INSET}px`)
      await expect.poll(clearance, { message: 'larger WebView inset' }).toBeCloseTo(STRIP_GAP + NAVIGATION_INSET, 0)
      await setWebViewInset(GESTURE_INSET)
      await setNativeInset(page, `${NAVIGATION_INSET}px`)
      await expect.poll(clearance, { message: 'larger native inset' }).toBeCloseTo(STRIP_GAP + NAVIGATION_INSET, 0)

      await setKeyboardDocked(page, true)
      await expect.poll(clearance, { message: 'ordinary gap above the docked keyboard with a WebView inset' }).toBeCloseTo(STRIP_GAP, 0)
      await setKeyboardDocked(page, false)

      await setWebViewInset(NAVIGATION_INSET)
      await setNativeInset(page, '0px')
      await expect.poll(clearance, { message: 'WebView inset without a native inset' }).toBeCloseTo(STRIP_GAP + NAVIGATION_INSET, 0)
      await session.detach()
    }
  })
})
