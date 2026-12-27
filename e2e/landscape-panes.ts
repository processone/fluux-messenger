/**
 * Landscape layout on every iPhone size (FLM-1177, FLM-1179 answer D). A touch screen under 500 px
 * tall, held in landscape, shows two panes when the width between the notch margins holds the rail,
 * the list and 26 rem of conversation; otherwise the rail stays beside the conversation and the list
 * slides over it from the Messages or Rooms rail button. The header is 2.75 rem and the message box is
 * one row while typing, so the messages keep their height.
 *
 * Chromium emulates UIKit's safe-area insets, so each phone has its real notch margins there.
 * WebKitGTK cannot (see e2e/code-fullscreen.ts), so WebKit runs the same windows with no margins and
 * its own expected modes; the native simulator owns the inset proof.
 *
 * Set LANDSCAPE_PANES_SHOTS=<dir> to also save a picture of each state.
 *
 * Run:
 *   npx playwright test --config e2e/playwright.e2e.config.ts --project=landscape-panes-chromium --project=landscape-panes-webkit
 */
import { test, expect, devices, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'

const SHOTS = process.env.LANDSCAPE_PANES_SHOTS
type Mode = 'two' | 'slide'

/** Windows of the plan's phones, with the margins UIKit reports and the mode each gets (typed from the rule at 16 px text). */
const PHONES = [
  { name: 'Pro Max 956x440', width: 956, height: 440, inset: 62, chromium: 'two', webkit: 'two' },
  { name: '12 Pro 844x390', width: 844, height: 390, inset: 47, chromium: 'two', webkit: 'two' },
  { name: '11 Pro 812x375', width: 812, height: 375, inset: 44, chromium: 'two', webkit: 'two' },
  { name: '6.1-inch zoomed 693x320', width: 693, height: 320, inset: 39, chromium: 'slide', webkit: 'two' },
  { name: 'SE 667x375', width: 667, height: 375, inset: 0, chromium: 'slide', webkit: 'slide' },
] as const satisfies readonly { name: string; width: number; height: number; inset: number; chromium: Mode; webkit: Mode }[]

const html = (page: Page, key: 'panes' | 'compactLandscape') =>
  page.evaluate((k) => document.documentElement.dataset[k] ?? null, key)

const box = (page: Page, selector: string) => page.evaluate((s) => {
  const el = document.querySelector<HTMLElement>(s)
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }
}, selector)

async function openEmma(page: Page) {
  const chatId = 'emma@fluux.chat'
  await page.locator(`.sidebar-row[data-conv-id="${chatId}"]`).click()
  // The previous column can remain visible while the selected thread loads.
  const column = page.locator(`[data-conversation-thread="${chatId}"] [data-conversation-column]`)
  const input = column.locator('textarea.message-input')
  await expect(input).toBeEditable()
  return { column, input }
}

for (const phone of PHONES) {
  test.describe(phone.name, () => {
    test.use({
      viewport: { width: phone.width, height: phone.height },
      deviceScaleFactor: 3,
      hasTouch: true,
      isMobile: true,
      userAgent: devices['iPhone 16 Pro Max'].userAgent,
    })

    async function boot(page: Page, browserName: string) {
      if (browserName === 'chromium') {
        const cdp = await page.context().newCDPSession(page)
        await cdp.send('Emulation.setSafeAreaInsetsOverride', {
          insets: { top: 0, topMax: 0, bottom: 21, bottomMax: 21, left: phone.inset, leftMax: phone.inset, right: phone.inset, rightMax: phone.inset },
        })
      }
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await bootDemo(page, '/demo.html?tutorial=false')
      await page.evaluate(() => (window as unknown as { __demoClient?: { stopAnimation: () => void } }).__demoClient?.stopAnimation())
    }

    const shot = async (page: Page, name: string) => {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${phone.name.replace(/\W+/g, '-')}-${name}.png` })
    }

    test('pane mode, compact header and a one-row message box', async ({ page, browserName }) => {
      await boot(page, browserName)
      const mode: Mode = browserName === 'chromium' ? phone.chromium : phone.webkit
      await expect.poll(() => html(page, 'panes')).toBe(mode)
      expect(await html(page, 'compactLandscape')).toBe('true')

      const { input } = await openEmma(page)
      const header = await box(page, '[data-conversation-column] header')
      expect(header!.height).toBeCloseTo(44, 0) // 2.75 rem at 16 px
      // A back arrow only exists when the list is not on screen beside the chat.
      await expect(page.getByRole('button', { name: /back/i }).first()).toBeHidden()

      await input.click()
      await input.pressSequentially('On my way', { delay: 5 })
      const row = await input.evaluate((editor) => {
        const input = editor.getBoundingClientRect()
        const middle = (r: DOMRect) => (r.top + r.bottom) / 2
        const items = [...editor.closest('form')!.querySelectorAll<HTMLElement>('.composer-actions button, .composer-drawer-item')]
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.width > 0 && r.height > 0)
        return { offsets: items.map((r) => Math.abs(middle(r) - middle(input))), targets: items.map((r) => Math.min(r.width, r.height)) }
      })
      expect(row.offsets.length).toBeGreaterThanOrEqual(3)
      // Every control shares the input's row: none is a row below it.
      for (const offset of row.offsets) expect(offset).toBeLessThan(24)
      // 44 pt targets stay 44 pt.
      for (const size of row.targets) expect(size).toBeGreaterThanOrEqual(44)

      const messages = await box(page, '[data-message-list]')
      if (phone.height === 390) expect(messages!.height).toBeGreaterThanOrEqual(240)
      await shot(page, 'typing')
    })

    test('the list slides over the conversation only when it does not fit beside it', async ({ page, browserName }) => {
      await boot(page, browserName)
      const mode: Mode = browserName === 'chromium' ? phone.chromium : phone.webkit
      if (mode === 'slide') {
        // With no conversation open the list is docked: the main pane sits beside it, not under it.
        const docked = await box(page, '[data-testid="sidebar-list-column"]')
        const main = await box(page, 'main.content-panel')
        expect(docked!.width).toBeGreaterThan(0)
        expect(main!.left).toBeGreaterThanOrEqual(docked!.right - 1)
        await expect(page.getByTestId('slide-over-backdrop')).toHaveCount(0)
      }
      const { column } = await openEmma(page)
      await expect(column).toBeVisible()

      const backdrop = page.getByTestId('slide-over-backdrop')
      const listColumn = page.getByTestId('sidebar-list-column')
      if (mode === 'two') {
        await expect(listColumn).toBeVisible()
        await expect(backdrop).toHaveCount(0)
        const list = await box(page, '[data-testid="sidebar-list-column"]')
        const chatLeft = await column.evaluate(el => el.getBoundingClientRect().left)
        expect(chatLeft).toBeGreaterThanOrEqual(list!.right - 1)
        return
      }

      // Closed: the rail stays beside the conversation and the list is away.
      await expect(listColumn).toBeHidden()
      await expect(page.locator('[data-nav="messages"]')).toBeVisible()
      const chatLeft = await column.evaluate(el => el.getBoundingClientRect().left)
      expect(chatLeft).toBeLessThanOrEqual(phone.inset + 56 + 8 + 1)

      // Opened from the rail: the list covers the conversation and the rest is dimmed.
      await page.locator('[data-nav="messages"]').click()
      await expect(listColumn).toBeVisible()
      await expect(backdrop).toBeVisible()
      const open = await box(page, '[data-testid="sidebar-list-column"]')
      expect(open!.left).toBeGreaterThanOrEqual(phone.inset + 55)
      expect(open!.right - phone.inset).toBeCloseTo(56 + 13.65 * 16, 0)
      await shot(page, 'slide-open')

      // Controls that are not rows leave the list open: the archive toggle, and a message request's Ignore inside the list.
      await page.locator('.sidebar-scroll').getByRole('button', { name: 'Ignore' }).first().click()
      await expect(listColumn).toBeVisible()
      await page.getByTestId('sidebar-header').locator('button').first().click()
      await expect(listColumn).toBeVisible()
      await page.getByTestId('sidebar-header').locator('button').first().click()

      // Focus stays inside the rail and the list.
      for (let i = 0; i < 12; i++) await page.keyboard.press('Tab')
      expect(await page.evaluate(() => !!document.activeElement?.closest('aside'))).toBe(true)

      // Escape closes it.
      await page.keyboard.press('Escape')
      await expect(listColumn).toBeHidden()
      await expect(backdrop).toHaveCount(0)

      // A tap outside closes it.
      await page.locator('[data-nav="messages"]').click()
      await expect(listColumn).toBeVisible()
      await page.mouse.click(phone.width - phone.inset - 20, phone.height / 2)
      await expect(listColumn).toBeHidden()

      // A tap on a row closes it and opens that conversation.
      await page.locator('[data-nav="rooms"]').click()
      await expect(listColumn).toBeVisible()
      await page.locator('.sidebar-row').filter({ hasText: 'Team Chat' }).first().click()
      await expect(listColumn).toBeHidden()
      await expect(page.locator('[data-conversation-column] header')).toContainText('Team Chat')

      // The rail back to a tab with a remembered conversation restores it under the list, which stays open.
      await page.locator('[data-nav="messages"]').click()
      await expect(page.locator('[data-conversation-column] header')).toContainText('Emma Wilson')
      await expect(listColumn).toBeVisible()
      await expect(backdrop).toBeVisible()
    })

    test('the Settings header lines up with the list header', async ({ page, browserName }) => {
      await boot(page, browserName)
      await page.locator('[data-nav="settings"]').click()
      await expect(page.locator('main .pane-header-min')).toBeVisible()
      const dividers = () => page.evaluate(() => {
        const bottom = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().bottom
        return bottom('main .pane-header-min') - bottom('[data-testid="sidebar-header"]')
      })
      // The content panel's own 1 px frame sits the main pane one pixel lower beside the list, as for the chat header.
      await expect.poll(async () => Math.abs(await dividers())).toBeLessThanOrEqual(1)
      expect((await box(page, '[data-testid="sidebar-header"]'))!.height).toBeCloseTo(44, 0)
    })
  })
}

// Batch #2224: on Linux WebKit the script-set pane mode stayed 'two' for seconds after the window
// shrank, so a window outside compact landscape must follow the width by CSS, as on main.
test('a narrowed window hides the list even before the pane mode is republished', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.locator('.sidebar-row').filter({ hasText: 'Emma Wilson' }).first().click()
  await expect(page.getByTestId('sidebar-pane')).toBeVisible()

  await page.setViewportSize({ width: 320, height: 844 })
  await expect(page.getByTestId('sidebar-pane')).toBeHidden()
  // The state the CI trace showed: the attribute still saying two panes at 320 px.
  await page.evaluate(() => { document.documentElement.dataset.panes = 'two' })
  await expect(page.getByTestId('sidebar-pane')).toBeHidden()
})
