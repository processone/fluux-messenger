import { test, expect, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'

// Regression intent: on Android with three-button navigation, the message request preview's Block,
// Ignore and Accept and the Saved preview's Go to message drew under the navigation bar, so a finger
// tap reached the system buttons instead. Native insets as the Android 16 emulators published them:
// 48 CSS px on a Pixel 7 held upright, and 56.205128 on an unfolded Pixel 9 Pro Fold, whose taskbar
// carries the buttons along the bottom. The Saved preview needs a two-pane or slide-over layout: a phone
// held upright shows only the Saved list, and in landscape the buttons move to the side.
// e2e/search-preview-inset.ts owns how the shared value reconciles env() with the native inset and
// with a docked keyboard; this file owns that these two strips take it.
const PHONE_NAVIGATION_INSET = 48
const FOLD_NAVIGATION_INSET = 56.205128
// The strips' own bottom padding (0.75rem at the 16 px root size).
const STRIP_GAP = 12

const setNativeInset = (page: Page, inset: number) => page.evaluate(value => {
  document.documentElement.style.setProperty('--android-navigation-inset-bottom', `${value}px`)
}, inset)

/** Distance from the strip's lowest content to the top of the navigation area the inset reserves. */
const gapAboveNavigation = (strip: Locator, inset: number) => strip.evaluate((element, reserved) =>
  innerHeight - reserved - Math.max(...[...element.children].map(child => child.getBoundingClientRect().bottom)), inset)

test.describe('Message request preview navigation inset', () => {
  test.use({ hasTouch: true, viewport: { width: 412, height: 915 } })

  test('keeps Block, Ignore and Accept above Android navigation', async ({ page }) => {
    await bootDemo(page, '/demo.html?tutorial=false')
    await page.getByRole('button', { name: /recruiter.*open to new roles/i }).click()
    const accept = page.getByRole('main').getByRole('button', { name: 'Accept', exact: true })
    await expect(accept).toBeVisible()
    const strip = accept.locator('..')

    await expect.poll(() => gapAboveNavigation(strip, 0), { message: 'ordinary strip gap' }).toBeCloseTo(STRIP_GAP, 0)
    await setNativeInset(page, PHONE_NAVIGATION_INSET)
    await expect.poll(() => gapAboveNavigation(strip, PHONE_NAVIGATION_INSET), { message: 'gap above the navigation bar' }).toBeCloseTo(STRIP_GAP, 0)
  })
})

test.describe('Saved preview navigation inset', () => {
  test.use({ hasTouch: true, viewport: { width: 852, height: 883 } })

  test('keeps Go to message above Android navigation by the gap it has without one', async ({ page }) => {
    // The showcase scene seeds saved messages through the same path as a person's save.
    await bootDemo(page, '/demo.html?tutorial=false&scene=showcase')
    await page.locator('[data-nav="saved"]').click()
    await page.getByTestId('saved-row').first().click()
    const go = page.getByTestId('saved-preview').getByRole('button', { name: 'Go to message' })
    await expect(go).toBeVisible()
    const strip = go.locator('../..')

    // Two panes put the strip inside the content panel, whose own bottom margin adds to the strip's gap.
    let ordinary = 0
    await expect.poll(async () => (ordinary = await gapAboveNavigation(strip, 0)), { message: 'ordinary gap inside the content panel' }).toBeGreaterThanOrEqual(STRIP_GAP)
    await setNativeInset(page, FOLD_NAVIGATION_INSET)
    await expect.poll(() => gapAboveNavigation(strip, FOLD_NAVIGATION_INSET), { message: 'gap above the taskbar' }).toBeCloseTo(ordinary, 0)
  })
})
