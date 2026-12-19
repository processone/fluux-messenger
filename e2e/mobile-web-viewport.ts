import { expect, test, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

// Safari on iPhone 18 Pro reports a 714 CSS px layout viewport and 384 visible px with its keyboard open.
const LAYOUT_HEIGHT = 714
const SHORT_VIEWPORT_HEIGHT = 384

// Playwright has no mobile soft keyboard. Supply its geometry to the browser API, not to the app's styles.
async function changeVisibleArea(page: Page, height: number, top: number, event = 'resize') {
  await page.evaluate(({ height, top, event }) => {
    const viewport = window.visualViewport!
    Object.defineProperties(viewport, {
      height: { configurable: true, value: height },
      offsetTop: { configurable: true, value: top },
    })
    viewport.dispatchEvent(new Event(event))
  }, { height, top, event })
}

const verticalBounds = (control: Locator) => control.evaluate(el => {
  const { top, bottom } = el.getBoundingClientRect()
  return { top: Math.round(top), bottom: Math.round(bottom) }
})

async function expectWithin(control: Locator, top: number, bottom: number) {
  await expect(control).toBeVisible()
  await expect.poll(async () => {
    const bounds = await verticalBounds(control)
    return bounds.top >= top && bounds.bottom <= bottom
  }).toBe(true)
}

test.describe('sign-in scrolling', () => {
  // Playwright mobile WebKit has no swipe or wheel action. Keep the phone viewport,
  // user agent and touch support but let WebKit deliver a real wheel scroll.
  test.use({ isMobile: false })

  // Mobile web overflow report: the form, not the document behind the keyboard, must scroll to Connect.
  test('keeps Connect reachable inside the shorter sign-in view', async ({ page }) => {
    await page.goto('/')
    const app = page.locator('#root')
    const form = page.locator('.login-surface')
    const address = page.locator('#jid')
    const connect = page.getByRole('button', { name: 'Connect', exact: true })
    await address.focus()
    await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, 0)
    await expect.poll(() => verticalBounds(app)).toEqual({ top: 0, bottom: SHORT_VIEWPORT_HEIGHT })
    expect((await verticalBounds(connect)).bottom).toBeGreaterThan(SHORT_VIEWPORT_HEIGHT)

    const scrollBefore = await form.evaluate(el => el.scrollTop)
    await page.mouse.move(201, 300)
    await page.mouse.wheel(0, LAYOUT_HEIGHT)
    await expect.poll(() => form.evaluate(el => el.scrollTop)).toBeGreaterThan(scrollBefore)
    await expectWithin(connect, 0, SHORT_VIEWPORT_HEIGHT)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)

    await address.blur()
    await changeVisibleArea(page, LAYOUT_HEIGHT, 0)
    await expect.poll(() => verticalBounds(app)).toEqual({ top: 0, bottom: LAYOUT_HEIGHT })
  })
})

// Mobile web overflow report: when Safari pans to the composer, keep both edges of the conversation in view.
test('follows keyboard resize and pan without losing the chat draft', async ({ page }) => {
  await bootDemo(page, '/demo.html?tutorial=false')
  await activateChat(page, 'emma@fluux.chat')
  const app = page.locator('#root')
  const editor = page.getByPlaceholder('Message Emma Wilson', { exact: true })
  const header = page.locator('header').filter({ has: page.getByRole('heading', { name: 'Emma Wilson', exact: true }) })
  const composer = page.locator('[data-conversation-tail] .composer-card')
  await editor.focus()
  const pan = LAYOUT_HEIGHT - SHORT_VIEWPORT_HEIGHT
  await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, pan)
  await expect.poll(() => verticalBounds(app)).toEqual({ top: pan, bottom: LAYOUT_HEIGHT })
  await expectWithin(header, pan, LAYOUT_HEIGHT)
  await expectWithin(composer, pan, LAYOUT_HEIGHT)
  await expect(editor).toBeFocused()

  // Dispatch scroll alone so a resize-only listener cannot pass the pan check.
  const movedTop = pan - 24
  const movedBottom = movedTop + SHORT_VIEWPORT_HEIGHT
  await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, movedTop, 'scroll')
  await expect.poll(() => verticalBounds(app)).toEqual({ top: movedTop, bottom: movedBottom })
  await expectWithin(header, movedTop, movedBottom)
  await expectWithin(composer, movedTop, movedBottom)
  await expect(editor).toBeFocused()

  await page.keyboard.type('Can we sync at four?')
  await editor.blur()
  await changeVisibleArea(page, LAYOUT_HEIGHT, 0)
  await expect.poll(() => verticalBounds(app)).toEqual({ top: 0, bottom: LAYOUT_HEIGHT })
  await expect(editor).toHaveValue('Can we sync at four?')
})
