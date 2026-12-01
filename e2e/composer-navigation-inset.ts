import { test, expect } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

// Regression intent: closed chat/room composers must clear Android navigation after a focused draft's keyboard closes.
// The Android overlap report measured 63 physical pixels at 2.625 DPR: 24 CSS px.
// This owns the composer reconciliation contract, not native inset delivery.
const NAVIGATION_INSET = 24

test.describe('Android composer navigation inset', () => {
  test.use({ hasTouch: true, viewport: { width: 412, height: 915 } })

  for (const view of ['chat', 'room'] as const) {
    test(`keeps the ${view} gesture edge clear after dismissing a focused draft`, async ({ page, browserName }) => {
      await bootDemo(page, '/demo.html?tutorial=false')
      if (view === 'room') {
        await page.locator('[data-nav="rooms"]').click()
        await page.getByText('Team Chat', { exact: true }).first().click()
      } else {
        await activateChat(page, 'emma@fluux.chat')
      }
      const editor = page.locator(view === 'chat' ? 'textarea.message-input' : '.message-input[contenteditable="true"]').first()
      await expect(editor).toBeVisible()
      const form = page.locator('[data-conversation-tail] .composer-form')
      const padding = () => form.evaluate(element => parseFloat(getComputedStyle(element).paddingBottom))
      const base = await padding()
      const clearance = () => form.locator('.composer-card').evaluate(element => innerHeight - element.getBoundingClientRect().bottom)

      await page.evaluate(inset => {
        document.documentElement.style.setProperty('--android-navigation-inset-bottom', `${inset}px`)
        document.documentElement.dataset.keyboardDocked = 'true'
      }, NAVIGATION_INSET)
      await editor.fill('Checking the gesture handle')
      await expect(editor).toBeFocused()
      await expect.poll(padding).toBe(base)
      await expect.poll(clearance).toBeCloseTo(base, 1)
      await page.evaluate(() => { document.documentElement.dataset.keyboardDocked = 'false' })
      await expect.poll(padding).toBe(base + NAVIGATION_INSET)
      await expect.poll(clearance).toBeGreaterThanOrEqual(NAVIGATION_INSET)
      await expect(editor).toBeFocused()
      expect(await editor.evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent)).toBe('Checking the gesture handle')
      await editor.blur()
      await expect.poll(padding).toBe(base + NAVIGATION_INSET)
      await expect.poll(clearance).toBeGreaterThanOrEqual(NAVIGATION_INSET)

      // Chromium can supply the actual env() value; overriding padding would bypass the code under test.
      if (browserName === 'chromium') {
        const session = await page.context().newCDPSession(page)
        await session.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: NAVIGATION_INSET } })
        const probe = await page.evaluate(() => {
          const element = document.createElement('div')
          element.style.paddingBottom = 'env(safe-area-inset-bottom)'
          document.body.append(element)
          const value = getComputedStyle(element).paddingBottom
          element.remove()
          return value
        })
        expect(probe).toBe(`${NAVIGATION_INSET}px`)
        await expect.poll(padding).toBe(base + NAVIGATION_INSET)
        await expect.poll(clearance).toBeGreaterThanOrEqual(NAVIGATION_INSET)
        await page.evaluate(() => { document.documentElement.dataset.keyboardDocked = 'true' })
        await expect.poll(padding).toBe(base)
        await expect.poll(clearance).toBeCloseTo(base, 1)
        await session.detach()
      }
    })
  }

  // Scope intent: the fix is for screen-edge conversation footers, not embedded share composers.
  test('preserves embedded composer spacing with native navigation present', async ({ page }) => {
    await bootDemo(page, '/demo.html?tutorial=false')
    await activateChat(page, 'emma@fluux.chat')
    await page.locator('[data-conversation-tail] .composer-form').evaluate(element => {
      const embedded = element.cloneNode(true) as HTMLElement
      embedded.id = 'embedded-composer'
      document.body.append(embedded)
    })
    const embedded = page.locator('#embedded-composer')
    const padding = () => embedded.evaluate(element => getComputedStyle(element).paddingBottom)
    const base = await padding()
    await page.evaluate(inset => {
      document.documentElement.style.setProperty('--android-navigation-inset-bottom', `${inset}px`)
      document.documentElement.dataset.keyboardDocked = 'false'
    }, NAVIGATION_INSET)
    await expect.poll(padding).toBe(base)
    await page.evaluate(() => { document.documentElement.dataset.keyboardDocked = 'true' })
    await expect.poll(padding).toBe(base)
  })
})
