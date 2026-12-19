import { expect, test, type Page } from '@playwright/test'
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

const appBounds = (page: Page) => page.locator('#root').evaluate(el => {
  const { top, bottom } = el.getBoundingClientRect()
  return { top: Math.round(top), bottom: Math.round(bottom) }
})

// Mobile web overflow report: the form, not the document behind the keyboard, must scroll to Connect.
test('keeps Connect reachable inside the shorter sign-in view', async ({ page }) => {
  await page.goto('/')
  const address = page.locator('#jid')
  const connect = page.getByRole('button', { name: 'Connect', exact: true })
  await address.focus()
  await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, 0)
  await expect.poll(() => appBounds(page)).toEqual({ top: 0, bottom: SHORT_VIEWPORT_HEIGHT })

  await connect.scrollIntoViewIfNeeded()
  await expect.poll(() => connect.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(SHORT_VIEWPORT_HEIGHT)
  expect(await page.evaluate(() => window.scrollY)).toBe(0)

  await address.blur()
  await changeVisibleArea(page, LAYOUT_HEIGHT, 0)
  await expect.poll(() => appBounds(page)).toEqual({ top: 0, bottom: LAYOUT_HEIGHT })
})

// Mobile web overflow report: when Safari pans to the composer, keep both edges of the conversation in view.
test('follows keyboard resize and pan without losing the chat draft', async ({ page }) => {
  await bootDemo(page, '/demo.html?tutorial=false')
  await activateChat(page, 'emma@fluux.chat')
  const editor = page.locator('textarea.message-input')
  await editor.focus()
  const pan = LAYOUT_HEIGHT - SHORT_VIEWPORT_HEIGHT
  await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, pan)
  await expect.poll(() => appBounds(page)).toEqual({ top: pan, bottom: LAYOUT_HEIGHT })

  // Dismissing an input accessory can move the visible viewport before its next resize.
  const movedTop = pan - 24
  await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, movedTop, 'scroll')
  await expect.poll(() => appBounds(page)).toEqual({ top: movedTop, bottom: movedTop + SHORT_VIEWPORT_HEIGHT })
  const composer = page.locator('[data-conversation-tail] .composer-card')
  expect(await composer.evaluate(el => Math.ceil(el.getBoundingClientRect().bottom))).toBeLessThanOrEqual(movedTop + SHORT_VIEWPORT_HEIGHT)
  await editor.fill('Can we sync at four?')
  await editor.blur()
  await changeVisibleArea(page, LAYOUT_HEIGHT, 0)
  await expect.poll(() => appBounds(page)).toEqual({ top: 0, bottom: LAYOUT_HEIGHT })
  await expect(editor).toHaveValue('Can we sync at four?')
})
