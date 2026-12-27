/**
 * Regression intent: on an Android phone in landscape with three-button navigation, the navigation
 * bar moves to a side and covered Fluux: the whole icon rail at 270 degrees (bar on the left), and
 * the Send button's edge and the conversation header's More actions at 90 degrees (bar on the
 * right). Android System WebView leaves that bar out of env(safe-area-inset-left/right), so
 * KeyboardInsetsPlugin.kt publishes it as --android-navigation-inset-left and -right. This owns the
 * page's use of those values; their native delivery needs an Android device or emulator.
 *
 * A Pixel 7 (2400 x 1080 px at density 2.625) in landscape gives a 915 x 412 CSS px window, and
 * its three-button bar is 48 dp wide, which is 48 CSS px.
 *
 * Run:
 *   npx playwright test --config e2e/playwright.e2e.config.ts --project=android-navigation-side-inset-chromium --project=android-navigation-side-inset-webkit
 */
import { test, expect, devices, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

const NAVIGATION_BAR = 48
const PIXEL_7 = { width: 915, height: 412 }

type Side = 'left' | 'right'

const androidLandscape = (viewport: { width: number; height: number }) => ({
  viewport,
  deviceScaleFactor: 2.625,
  hasTouch: true,
  isMobile: true,
  userAgent: devices['Pixel 7'].userAgent,
})

const publishNavigationBar = (page: Page, side: Side, inset: number | null) => page.evaluate(([name, value]) => {
  const style = document.documentElement.style
  if (value === null) style.removeProperty(name)
  else style.setProperty(name, `${value}px`)
}, [`--android-navigation-inset-${side}`, inset] as const)

const rootPadding = (page: Page) => page.evaluate(() => {
  const style = getComputedStyle(document.getElementById('root')!)
  return { left: style.paddingLeft, right: style.paddingRight }
})

const railButtons = (page: Page) => page.locator('.icon-rail [data-nav]')
const sendButton = (page: Page) => page.locator('[data-conversation-tail] .composer-send button[type="submit"]')
const moreActions = (page: Page) => page.locator('[data-conversation-column] header [data-header-overflow-trigger]')

/** The control's box, after requiring that it is drawn once and whole on screen. */
async function wholeBox(control: Locator, name: string) {
  await expect(control, name).toBeVisible()
  await expect(control, name).toBeInViewport({ ratio: 1 })
  return (await control.boundingBox())!
}

/** The left edge of every rail button, keyed by its destination. */
async function railLefts(page: Page): Promise<Record<string, number>> {
  const buttons = await railButtons(page).all()
  expect(buttons.length, 'rail buttons').toBeGreaterThan(0)
  const lefts: Record<string, number> = {}
  for (const button of buttons) {
    const view = (await button.getAttribute('data-nav'))!
    lefts[view] = (await wholeBox(button, view)).x
  }
  return lefts
}

/** The right edge of Send and of More actions, the edges a finger reaches. */
async function rightControls(page: Page): Promise<Record<string, number>> {
  const send = await wholeBox(sendButton(page), 'Send')
  // More's touch box overhangs the header's top edge by half a pixel, so its drawn icon is what
  // must be whole on screen; the touch box still gives the right edge.
  await wholeBox(moreActions(page).locator('svg'), 'More actions icon')
  const more = (await moreActions(page).boundingBox())!
  return { Send: send.x + send.width, 'More actions': more.x + more.width }
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await bootDemo(page, '/demo.html?tutorial=false')
  await activateChat(page, 'emma@fluux.chat')
  // Send is drawn whole only once there is a draft to send.
  await page.locator('[data-conversation-thread="emma@fluux.chat"] textarea.message-input').fill('rotation draft')
  await expect(sendButton(page)).toBeEnabled()
})

test.describe('Android side navigation bar in landscape', () => {
  test.use(androidLandscape(PIXEL_7))

  test('keeps the whole rail right of the bar at 270 degrees', async ({ page }) => {
    // Without the native value the rail starts at the window's left edge, under the bar.
    expect(await rootPadding(page)).toEqual({ left: '0px', right: '0px' })
    const before = await railLefts(page)
    expect(Math.min(...Object.values(before))).toBeLessThan(NAVIGATION_BAR)

    await publishNavigationBar(page, 'left', NAVIGATION_BAR)
    await expect.poll(() => rootPadding(page)).toEqual({ left: `${NAVIGATION_BAR}px`, right: '0px' })
    for (const [view, left] of Object.entries(await railLefts(page))) {
      expect.soft(left, view).toBeGreaterThanOrEqual(NAVIGATION_BAR)
    }

    // Web, iPhone and desktop never publish the value; removing it restores their layout.
    await publishNavigationBar(page, 'left', null)
    await expect.poll(() => rootPadding(page)).toEqual({ left: '0px', right: '0px' })
    expect(await railLefts(page)).toEqual(before)
  })

  test('keeps Send and More actions left of the bar at 90 degrees', async ({ page }) => {
    const edge = PIXEL_7.width - NAVIGATION_BAR
    const before = await rightControls(page)
    // Without the native value both controls reach into the band the bar covers.
    for (const [name, right] of Object.entries(before)) expect(right, name).toBeGreaterThan(edge)

    await publishNavigationBar(page, 'right', NAVIGATION_BAR)
    await expect.poll(() => rootPadding(page)).toEqual({ left: '0px', right: `${NAVIGATION_BAR}px` })
    for (const [name, right] of Object.entries(await rightControls(page))) {
      expect.soft(right, name).toBeLessThanOrEqual(edge)
    }

    await publishNavigationBar(page, 'right', null)
    await expect.poll(() => rootPadding(page)).toEqual({ left: '0px', right: '0px' })
    expect(await rightControls(page)).toEqual(before)
  })

  // Chromium only: Emulation.setSafeAreaInsetsOverride is a CDP command; WebKit cannot emulate insets.
  test('counts each side once against the WebView inset', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    const cdp = await page.context().newCDPSession(page)
    const webViewSides = async (left: number, right: number) => {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left, leftMax: left, right, rightMax: right } })
      // The override must reach env() itself, or the cases below would not exercise it.
      await expect.poll(() => page.evaluate(() => {
        const probe = document.createElement('div')
        probe.style.cssText = 'padding-left: env(safe-area-inset-left); padding-right: env(safe-area-inset-right)'
        document.body.append(probe)
        const style = getComputedStyle(probe)
        const value = [style.paddingLeft, style.paddingRight]
        probe.remove()
        return value
      })).toEqual([`${left}px`, `${right}px`])
    }

    // A WebView that counts the bar reports the same 48 px edge: one inset, not two.
    await publishNavigationBar(page, 'left', NAVIGATION_BAR)
    await webViewSides(NAVIGATION_BAR, 0)
    await expect.poll(() => rootPadding(page)).toEqual({ left: `${NAVIGATION_BAR}px`, right: '0px' })

    // A deeper WebView inset on the bar's side still wins.
    await webViewSides(2 * NAVIGATION_BAR, 0)
    await expect.poll(() => rootPadding(page)).toEqual({ left: `${2 * NAVIGATION_BAR}px`, right: '0px' })

    // At 90 degrees the camera cutout is on the left, which the WebView reports, and the bar on the
    // right: each side keeps its own inset.
    await publishNavigationBar(page, 'left', 0)
    await publishNavigationBar(page, 'right', NAVIGATION_BAR)
    await webViewSides(32, 0)
    await expect.poll(() => rootPadding(page)).toEqual({ left: '32px', right: `${NAVIGATION_BAR}px` })
    for (const [name, right] of Object.entries(await rightControls(page))) {
      expect.soft(right, name).toBeLessThanOrEqual(PIXEL_7.width - NAVIGATION_BAR)
    }
    await cdp.detach()
  })
})

test.describe('Android side navigation bar in a narrower landscape window', () => {
  // A 1440 x 720 px phone at density 2. With 16 px text, two panes need 56 px of rail,
  // 13.65 rem of list and 26 rem of conversation: 690.4 px. The whole window has 720, which
  // leaves 672 beside a 48 px bar.
  test.use(androidLandscape({ width: 720, height: 360 }))

  test('slides the list over the conversation when the bar leaves too little width', async ({ page }) => {
    const panes = () => page.evaluate(() => document.documentElement.dataset.panes)
    await expect.poll(panes).toBe('two')
    await publishNavigationBar(page, 'left', NAVIGATION_BAR)
    await expect.poll(panes).toBe('slide')
    await publishNavigationBar(page, 'left', null)
    await expect.poll(panes).toBe('two')
  })
})
