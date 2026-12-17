import { test, expect, type Page, type Locator } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'

const fixtureUrl = '/src/demo/ModalOpeningFixture.tsx'
const capture = process.env.MODAL_FOCUS_CAPTURE
test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false })

async function boot(page: Page) {
  await page.addInitScript(() => localStorage.setItem('fluux-advanced-mode', 'true'))
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(async url => {
    const w = window as unknown as { __demoClient: { stopAnimation(): void } }
    w.__demoClient.stopAnimation()
    const fixture = await import(/* @vite-ignore */ url)
    fixture.mountModalOpeningFixture(w.__demoClient)
  }, fixtureUrl)
}

async function shot(page: Page, name: string) {
  if (capture) await page.screenshot({ path: `${capture}/${name}-${test.info().project.name}.png` })
}

async function trapped(page: Page, dialog: Locator) {
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let n = 0; n < 8; n++) {
      await page.keyboard.press(key)
      await expect.poll(() => dialog.evaluate(el => el.contains(document.activeElement))).toBe(true)
    }
  }
}

// Source: the accepted opening-only modal plan. Each target is a product contract,
// not an expectation derived from the focus hook that implements it.
const cases = [
  ['shortcuts', 'heading', 'Keyboard Shortcuts'],
  ['update', 'heading', 'Update Available'],
  ['busy', 'heading', 'Update Available'],
  ['ready', 'heading', 'Update Available'],
  ['editor', 'heading', 'Change Avatar'],
  ['preview', 'img', 'Alice'],
  ['fallback', 'img', 'Alice'],
  ['reactions', 'tab', '❤️ 1'],
  ['empty', 'heading', 'Reactions'],
] as const

for (const [view, role, name] of cases) {
  test(`${view}: opening target, retained X stop, trapping and dismissal`, async ({ page }) => {
    if (view === 'reactions' || view === 'empty') await page.setViewportSize({ width: 390, height: 844 })
    await boot(page)
    const opener = page.getByRole('button', { name: `Open ${view}`, exact: true })
    await opener.focus()
    await opener.press('Enter')
    const overlay = page.locator('[data-modal="true"]').last()
    await expect(overlay).toBeVisible()
    const target = overlay.getByRole(role, { name, exact: true })
    await expect(target).toBeFocused()
    if (role === 'tab') await expect(target).not.toHaveCSS('outline-style', 'none')
    else await expect(target).toHaveCSS('outline-style', 'none')
    if (view === 'update') {
      await expect(overlay.getByRole('heading', { name: 'Fixed' })).toBeVisible()
      await expect(overlay.getByRole('listitem').first()).toHaveCSS('list-style-type', 'disc')
      const notes = overlay.getByRole('list')
      await expect.poll(() => notes.evaluate(el => el.clientWidth)).toBeGreaterThan(600)
      await expect.poll(() => notes.evaluate(el => el.parentElement!.clientHeight)).toBeGreaterThan(520)
      await page.setViewportSize({ width: 390, height: 520 })
      await expect(overlay.getByRole('button', { name: 'Update Now' })).toBeInViewport({ ratio: 1 })
      await page.setViewportSize({ width: 1280, height: 800 })
    }
    await shot(page, view)
    const dialog = page.getByRole('dialog').last()
    await expect(dialog).toHaveAccessibleName(view === 'preview' || view === 'fallback' ? 'Alice' : view === 'reactions' || view === 'empty' ? 'Reactions' : name)
    if (view === 'busy') {
      await page.keyboard.press('Escape')
      await expect(dialog).toBeVisible()
      await expect(target).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(dialog).toBeFocused()
      await overlay.locator('button[aria-hidden="true"]').click({ force: true })
      await expect(dialog).toBeVisible()
      return
    }
    await trapped(page, dialog)
    const close = dialog.getByRole('button', { name: 'Close', exact: true }).first()
    await close.focus()
    await expect(close).not.toHaveCSS('outline-style', 'none')
    await page.evaluate(() => (document.getElementById('rerender-fixture') as HTMLElement).click())
    await expect(close).toBeFocused()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    await expect(close).toBeFocused()
    if (view === 'editor') {
      await page.keyboard.press('Escape')
      await expect(dialog).toBeVisible()
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    } else {
      await page.keyboard.press('Escape')
    }
    await expect(overlay).toHaveCount(0)
    // WebKit pointer clicks do not guarantee button focus. Keyboard entry
    // establishes a known focused opener for the restoration check.
    await opener.focus()
    await opener.press('Enter')
    await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).first().click()
    await expect(page.locator('[data-modal="true"]')).toHaveCount(0)
    await expect(opener).toBeFocused()
    await opener.press('Enter')
    await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).first().focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-modal="true"]')).toHaveCount(0)
    await expect(opener).toBeFocused()
    if (view === 'shortcuts') {
      await page.getByRole('button', { name: 'Open confirmation', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: 'Open form', exact: true }).click()
      const form = page.locator('[data-modal="true"]').last()
      await expect(form.locator('input').first()).toBeFocused()
      await form.getByRole('button', { name: 'Cancel', exact: true }).click()
      await page.getByRole('button', { name: 'Open nested', exact: true }).click()
      const nestedOpener = page.getByRole('button', { name: 'Open nested shortcuts', exact: true })
      await nestedOpener.focus()
      await nestedOpener.press('Enter')
      await expect(page.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })).toHaveCount(0)
      await expect(nestedOpener).toBeFocused()
      await expect(page.getByRole('dialog', { name: 'Parent dialog' })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.locator('[data-modal="true"]')).toHaveCount(0)
    }
  })
}

test('Server Information opens on its heading and keeps both Close controls', async ({ page }) => {
  await boot(page)
  await page.evaluate(async url => (await import(/* @vite-ignore */ url)).openServerConsole(), fixtureUrl)
  // The console's opening frame must finish owning focus before this nested-dialog journey starts.
  await expect(page.locator('.xmpp-console-log')).toBeFocused()
  const opener = page.getByRole('button', { name: 'Server info', exact: true })
  await opener.focus()
  await opener.press('Enter')
  const overlay = page.locator('[data-modal="true"]').last()
  await expect(overlay).toBeVisible()
  const dialog = page.getByRole('dialog', { name: 'Server Information', exact: true })
  const heading = dialog.getByRole('heading', { name: 'Server Information', exact: true })
  await expect(heading).toBeFocused()
  await expect(heading).toHaveCSS('outline-style', 'none')
  await shot(page, 'server')
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toHaveCount(2)
  await trapped(page, dialog)
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click()
  await expect(overlay).toHaveCount(0)
  await opener.focus()
  await opener.press('Enter')
  await expect(page.getByRole('heading', { name: 'Server Information', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-modal="true"]')).toHaveCount(0)
  await expect(opener).toBeFocused()
})
