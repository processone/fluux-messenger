/**
 * Regression intent: in the Android app held in landscape, the status bar covered the Messages
 * header and the conversation's More actions. Android System WebView 133 fills
 * env(safe-area-inset-top) from the display cutout alone, and in landscape the cutout is on a side.
 * KeyboardInsetsPlugin.kt publishes the system bars' top inset as --android-system-bars-inset-top.
 * This owns the page's use of that value; its native delivery needs an Android device or emulator.
 *
 * The Android 16 emulator measured a 48 px status bar at density 2 in an 800 x 360 CSS px
 * landscape window: 24 CSS px.
 *
 * Run:
 *   npx playwright test --config e2e/playwright.e2e.config.ts --project=android-status-bar-chromium --project=android-status-bar-webkit
 */
import { test, expect, devices, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

const STATUS_BAR = 24

/**
 * The header controls the report named, with the top edge of what is drawn, in CSS px. Icon
 * buttons are measured by their icon: a header button's touch box overhangs its bar by half a pixel.
 */
const headerControlTops = (page: Page) => page.evaluate(() => {
  const named: [string, string][] = [
    ['Messages rail button', '[data-nav="messages"]'],
    ['Messages title', '[data-testid="sidebar-header"] h1'],
    ['Messages header buttons', '[data-testid="sidebar-header"] button svg'],
    ['More actions', '[data-conversation-column] header [data-header-overflow-trigger] svg'],
  ]
  return named.flatMap(([name, selector]) => [...document.querySelectorAll(selector)]
    .map(element => element.getBoundingClientRect())
    .filter(box => box.width > 0 && box.height > 0)
    .map(box => ({ name, top: box.top })))
})

const rootPaddingTop = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.getElementById('root')!).paddingTop)

const publishNativeInset = (page: Page, inset: number | null) => page.evaluate(value => {
  const style = document.documentElement.style
  if (value === null) style.removeProperty('--android-system-bars-inset-top')
  else style.setProperty('--android-system-bars-inset-top', `${value}px`)
}, inset)

test.describe('Android status bar inset in landscape', () => {
  test.use({
    viewport: { width: 800, height: 360 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    userAgent: devices['Pixel 7'].userAgent,
  })

  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await bootDemo(page, '/demo.html?tutorial=false')
    await activateChat(page, 'emma@fluux.chat')
  })

  test('keeps the Messages header and More actions below the published status bar', async ({ page }) => {
    // Without the native value, this window has no top inset: the headers start at the top edge,
    // where the status bar was drawn over them.
    expect(await rootPaddingTop(page)).toBe('0px')
    const before = await headerControlTops(page)
    expect(new Set(before.map(control => control.name)).size).toBe(4)
    expect(Math.min(...before.map(control => control.top))).toBeLessThan(STATUS_BAR)

    await publishNativeInset(page, STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${STATUS_BAR}px`)
    for (const control of await headerControlTops(page)) {
      expect.soft(control.top, control.name).toBeGreaterThanOrEqual(STATUS_BAR)
    }

    // Web, iPhone and desktop never publish the value; removing it restores their layout.
    await publishNativeInset(page, null)
    await expect.poll(() => rootPaddingTop(page)).toBe('0px')
    expect(await headerControlTops(page)).toEqual(before)
  })

  // Chromium only: Emulation.setSafeAreaInsetsOverride is a CDP command; WebKit cannot emulate insets.
  test('counts the status bar once when the WebView also reports it', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    const cdp = await page.context().newCDPSession(page)
    const webViewTop = async (top: number) => {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, topMax: top } })
      // The override must reach env() itself, or the cases below would not exercise it.
      await expect.poll(() => page.evaluate(() => {
        const probe = document.createElement('div')
        probe.style.paddingTop = 'env(safe-area-inset-top)'
        document.body.append(probe)
        const value = getComputedStyle(probe).paddingTop
        probe.remove()
        return value
      })).toBe(`${top}px`)
    }

    await publishNativeInset(page, STATUS_BAR)
    // A WebView that counts the status bar reports the same 24 px edge: one inset, not two.
    await webViewTop(STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${STATUS_BAR}px`)
    for (const control of await headerControlTops(page)) {
      expect.soft(control.top, control.name).toBeGreaterThanOrEqual(STATUS_BAR)
    }

    // A WebView inset deeper than the status bar, such as a cutout band, still wins.
    await webViewTop(2 * STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${2 * STATUS_BAR}px`)
    await cdp.detach()
  })
})
