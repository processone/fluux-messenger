import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { bootDemo } from './harness/demoBoot'

// Intent: a person pins a chat and a room from their sidebar rows, sees them as chips in
// the top bar, reorders them, opens one, and unpins from the keyboard; on a narrow
// window there is no bar and no pin entry.

const chips = (page: Page) => page.getByTestId('pinned-chips').locator('[data-pin-jid]')
const names = (page: Page) => chips(page).locator(':scope > span[dir="auto"]').allTextContents()

async function boot(page: Page, width: number) {
  await page.setViewportSize({ width, height: 844 })
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => (window as unknown as { __demoClient: DemoClient }).__demoClient.stopAnimation())
}

test('pins a chat and a room, reorders them, opens one and saves the order', async ({ page }) => {
  await boot(page, 1280)
  await expect(page.getByTestId('pinned-chips')).toHaveCount(0)

  await page.locator('[data-nav="messages"]').click()
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin to top bar' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])

  await page.locator('[data-nav="rooms"]').click()
  await page.getByRole('complementary').getByText('Design Review', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin to top bar' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson', 'Design Review'])

  // The row menu now offers the opposite action; pinning twice adds nothing.
  await page.getByRole('complementary').getByText('Design Review', { exact: true }).click({ button: 'right' })
  await expect(page.getByRole('button', { name: 'Unpin from top bar' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson', 'Design Review'])

  // Move right / left from the chip menu; the ends are disabled.
  await chips(page).first().click({ button: 'right' })
  await expect(page.getByRole('button', { name: 'Move left' })).toBeDisabled()
  await page.getByRole('button', { name: 'Move right' }).click()
  await expect.poll(() => names(page)).toEqual(['Design Review', 'Emma Wilson'])
  await page.screenshot({ path: test.info().outputPath('pinned-bar.png'), clip: { x: 0, y: 0, width: 1280, height: 60 } })

  // Clicking a chip opens its conversation and highlights it.
  await chips(page).filter({ hasText: 'Emma Wilson' }).click()
  await expect(page.getByRole('heading', { name: 'Emma Wilson', exact: true })).toBeVisible()
  await expect(chips(page).filter({ hasText: 'Emma Wilson' })).toHaveAttribute('aria-current', 'true')

  // The saved list, which a reload hydrates from, holds the same order. The demo wipes
  // storage on load, so the reload itself is covered by the store's unit tests.
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('fluux:pinned-conversations') ?? '{}').pins.map((p: { jid: string }) => p.jid))
  expect(saved).toEqual(['design@conference.fluux.chat', 'emma@fluux.chat'])

  // Unpin from the keyboard.
  await chips(page).first().focus()
  await page.keyboard.press('Shift+F10')
  await page.getByRole('button', { name: 'Unpin', exact: true }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])
})

// Intent: the conversation header's ⋯ menu pins and unpins the open chat or room, like the sidebar row menu.
test('pins and unpins from the conversation header menu', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Emma Wilson', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Pin to top bar' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])

  await page.locator('[data-nav="rooms"]').click()
  await page.getByRole('complementary').getByText('Design Review', { exact: true }).click()
  await page.getByRole('button', { name: 'Room actions' }).click()
  await page.getByRole('menuitem', { name: 'Pin to top bar' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson', 'Design Review'])

  await page.getByRole('button', { name: 'Room actions' }).click()
  await page.getByRole('menuitem', { name: 'Unpin from top bar' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])
})

// Intent: Alt+P pins and unpins the open chat or room from the keyboard, as the captain asked.
test('pins and unpins the open conversation with Alt+P', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Emma Wilson', exact: true })).toBeVisible()
  await page.keyboard.press('Alt+KeyP')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])
  // Unpin and pin again with the focus in the message box, where Alt+P must still work.
  const composer = page.locator('textarea, [contenteditable="true"]').last()
  await composer.click()
  await page.keyboard.press('Alt+KeyP')
  await expect(page.getByTestId('pinned-chips')).toHaveCount(0)
  await page.keyboard.press('Alt+KeyP')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])

  await page.locator('[data-nav="rooms"]').click()
  await page.getByRole('complementary').getByText('Design Review', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Show room info: Design Review' })).toBeVisible()
  await page.keyboard.press('Alt+KeyP')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson', 'Design Review'])
  await page.keyboard.press('Alt+KeyP')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])
})

const help = (page: Page) => page.locator('[data-modal="true"]').filter({
  has: page.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true }),
})
const pinHelp = (page: Page) => help(page).getByRole('heading', { name: 'Pinned conversations', exact: true }).locator('..')

// Intent: the requested shortcut is discoverable in help and names the exact pin it opens.
for (const { os, navigatorPlatform, modifier, firstKey, range, toggle } of [
  { os: 'macos', navigatorPlatform: 'MacIntel', modifier: 'Meta', firstKey: '⌘ 1', range: '⌘ 1–9', toggle: '⌥ P' },
  { os: 'linux', navigatorPlatform: 'Linux x86_64', modifier: 'Control', firstKey: 'Ctrl+1', range: 'Ctrl+1–9', toggle: 'Alt+P' },
  { os: 'windows', navigatorPlatform: 'Win32', modifier: 'Control', firstKey: 'Ctrl+1', range: 'Ctrl+1–9', toggle: 'Alt+P' },
] as const) {
  test(`shows the pinned shortcuts in the ${os} desktop tooltip and help`, async ({ page }) => {
    // Win+digit belongs to the Windows taskbar and must not be announced by Fluux.
    const accessibleKey = (slot: number) => os === 'windows' ? `Control+${slot}` : `Meta+${slot} Control+${slot}`
    await page.addInitScript((value) => Object.defineProperty(navigator, 'platform', { value }), navigatorPlatform)
    await boot(page, 1280)
    await page.evaluate((os) => {
      const demo = window as unknown as {
        __installNotificationSettingsFixture: (authorization: string, badges: string, host: { shell: 'desktop'; os: 'macos' | 'linux' | 'windows' }) => void
      }
      demo.__installNotificationSettingsFixture('granted', 'enabled', { shell: 'desktop', os })
    }, os)
    // Navigation re-renders the layout under the fixture's desktop capabilities.
    await page.locator('[data-nav="rooms"]').click()
    await page.locator('[data-nav="messages"]').click()

    await page.keyboard.press('Control+?')
    await expect(pinHelp(page).getByText('Open pinned conversation', { exact: true })).toBeVisible()
    await expect(pinHelp(page).getByText('Pin to top bar / Unpin from top bar', { exact: true })).toBeVisible()
    await expect(pinHelp(page).locator('kbd')).toHaveText([range, toggle])
    await page.keyboard.press('Escape')
    await expect(help(page)).toHaveCount(0)

    await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin to top bar', exact: true }).click()
    const emma = chips(page).filter({ hasText: 'Emma Wilson' })
    await emma.hover()
    const tooltip = page.getByRole('tooltip').filter({ has: page.getByText('Emma Wilson', { exact: true }) })
    await expect(tooltip.locator('kbd')).toHaveText(firstKey)
    await expect(emma).toHaveAttribute('aria-keyshortcuts', accessibleKey(1))
    await expect(emma).not.toHaveAttribute('aria-current')
    await page.keyboard.press(`${modifier}+Digit1`)
    await expect(emma).toHaveAttribute('aria-current', 'true')

    await page.locator('[data-nav="rooms"]').click()
    await page.getByRole('complementary').getByText('Design Review', { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin to top bar', exact: true }).click()
    await page.keyboard.press(`${modifier}+Digit1`)
    await expect(emma).toHaveAttribute('aria-current', 'true')
    const design = chips(page).filter({ hasText: 'Design Review' })
    await design.focus()
    const designHint = page.getByRole('tooltip').filter({ has: page.getByText('Design Review', { exact: true }) })
    await expect(designHint).toBeVisible()
    await expect(design).toHaveAttribute('aria-keyshortcuts', accessibleKey(2))
    const centerError = async () => {
      const [tab, hint] = await Promise.all([design.boundingBox(), designHint.boundingBox()])
      return tab && hint ? Math.abs(tab.x + tab.width / 2 - hint.x - hint.width / 2) : Infinity
    }
    await expect.poll(centerError).toBeLessThan(2)

    // Keyboard unpinning leaves the room button focused while the chat before it disappears.
    await page.keyboard.press('Alt+KeyP')
    await expect(emma).toHaveCount(0)
    await expect(design).toBeFocused()
    await expect(designHint.locator('kbd')).toHaveText(firstKey)
    await expect(design).toHaveAttribute('aria-keyshortcuts', accessibleKey(1))
    await expect.poll(centerError, { message: 'the open hint follows the pin after unpinning the preceding chip' }).toBeLessThan(2)
  })
}

// Intent: the requested hints must not claim desktop-only keys in the browser.
test('shows only the available pinning shortcut in wide web help', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Linux x86_64' }))
  await boot(page, 1280)
  await page.keyboard.press('Control+?')
  await expect(pinHelp(page).getByText('Pin to top bar / Unpin from top bar', { exact: true })).toBeVisible()
  await expect(pinHelp(page).locator('kbd')).toHaveText(['Alt+P'])
  await expect(help(page).getByText('Open pinned conversation', { exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(help(page)).toHaveCount(0)

  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin to top bar', exact: true }).click()
  const emma = chips(page).filter({ hasText: 'Emma Wilson' })
  await expect(emma).not.toHaveAttribute('aria-keyshortcuts')
  await emma.hover()
  const tooltip = page.getByRole('tooltip').filter({ has: page.getByText('Emma Wilson', { exact: true }) })
  await expect(tooltip).toHaveText('Emma Wilson')
  await expect(tooltip.locator('kbd')).toHaveCount(0)
})

test('shows no bar and no pin entry on a narrow window', async ({ page }) => {
  await boot(page, 390)
  await page.locator('[data-nav="messages"]').click()
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click({ button: 'right' })
  await expect(page.getByRole('button', { name: /top bar/ })).toHaveCount(0)
  await expect(page.getByTestId('pinned-chips')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click()
  await page.keyboard.press('Alt+KeyP')
  await expect(page.getByTestId('pinned-chips')).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('fluux:pinned-conversations'))).toBeNull()
})

// Intent: however narrow the window gets, the chips fold into +N and the bar keeps at least 160 px free to drag.
test('keeps 160 px of the bar free while pins fold into +N', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  const rows = page.getByRole('complementary').locator('[data-conv-id]')
  const total = Math.min(await rows.count(), 8)
  expect(total).toBeGreaterThanOrEqual(6)
  for (let i = 0; i < total; i++) {
    await rows.nth(i).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin to top bar' }).click()
  }
  await expect.poll(async () => (await chips(page).count())).toBeGreaterThan(0)
  const freeWidth = () => page.evaluate(() => {
    const row = document.querySelector('[data-testid="pinned-chips"]') as HTMLElement
    const pill = document.querySelector('.window-drag-region [aria-label="Open command palette"]') as HTMLElement
    return Math.round(pill.getBoundingClientRect().left - row.getBoundingClientRect().right)
  })
  let previousVisible = Infinity
  for (const width of [1280, 1000, 800]) {
    await page.setViewportSize({ width, height: 844 })
    await expect.poll(freeWidth).toBeGreaterThanOrEqual(160)
    const visible = await chips(page).count()
    expect(visible).toBeLessThanOrEqual(previousVisible)
    previousVisible = visible
    const hidden = total - visible
    if (hidden > 0) await expect(page.locator('[data-pin-more]')).toHaveText(`+${hidden}`)
    else await expect(page.locator('[data-pin-more]')).toHaveCount(0)
  }
  expect(previousVisible).toBeLessThan(total)
  await page.screenshot({ path: test.info().outputPath('folded-bar.png'), clip: { x: 0, y: 0, width: 800, height: 60 } })
})

// Intent: pinned one-to-one contacts show live presence, but room pins do not.
test('shows live presence on pinned contacts in the bar and overflow, but never on rooms', async ({ page }) => {
  await boot(page, 1440)
  const sidebar = page.getByRole('complementary')
  const contactJid = 'emma@fluux.chat'
  const contactPin = page.locator(`[data-pin-jid="${contactJid}"]`)
  const roomPin = page.locator('[data-pin-jid="design@conference.fluux.chat"]')
  const desktop = `${contactJid}/desktop`

  await page.locator('[data-nav="messages"]').click()
  for (const name of ['James Chen', 'Sophia Rodriguez', 'Olivia Park', 'Mia Thompson', 'Liam Brooks', 'Ava Martinez', 'Emma Wilson']) {
    await sidebar.getByText(name, { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin to top bar' }).click()
  }
  await page.locator('[data-nav="rooms"]').click()
  await sidebar.getByText('Design Review', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin to top bar' }).click()

  const contactPill = contactPin.locator('.rounded-full.border-2')
  const roomPill = roomPin.locator('.rounded-full.border-2')
  await expect(roomPin).toBeVisible()
  await expect(roomPill).toHaveCount(0)
  await expect(contactPill).toBeVisible()
  await expect(contactPill).toHaveAttribute('style', /--fluux-presence-online\b/)

  await page.evaluate(fullJid => (window as unknown as { __demoClient: DemoClient }).__demoClient.emitSDK('contacts:presence', {
    fullJid, show: 'away', priority: 5, statusMessage: 'Back soon',
  }), desktop)
  await expect(contactPill).toHaveAttribute('style', /--fluux-presence-away\b/)

  await page.evaluate(fullJid => (window as unknown as { __demoClient: DemoClient }).__demoClient.emitSDK('contacts:presence-offline', { fullJid }), desktop)
  await expect(contactPill).toHaveAttribute('style', /--fluux-presence-offline\b/)

  await page.setViewportSize({ width: 800, height: 844 })
  await expect(contactPin).toHaveCount(0)
  await expect(roomPin).toHaveCount(0)
  await page.locator('[data-pin-more]').click()
  await expect(roomPin).toBeVisible()
  await expect(roomPill).toHaveCount(0)
  await expect(contactPill).toBeVisible()
  await expect(contactPill).toHaveAttribute('style', /--fluux-presence-offline\b/)
  const menuBackground = await roomPin.locator('..').evaluate(menu => getComputedStyle(menu).backgroundColor)
  await expect(contactPill).toHaveCSS('border-top-color', menuBackground)
})
