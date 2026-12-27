import { test, expect, devices, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { useToastStore } from '../apps/fluux/src/stores/toastStore'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

// The Android landscape overlay regression was measured on a 2x Android 16 emulator:
// the status bar covers 24 CSS px, but WebView reports zero for env(safe-area-inset-top).
// This journey drives the CSS boundary after native publication; the emulator checks publication.
const STATUS_BAR = 24
const VIEWPORT = { width: 640, height: 360 }
const OLIVIA = 'olivia@fluux.chat'
const REVIEW_NOTES = [
  'Notes for the design review:',
  'Check the new theme in the conversation list, the message composer, and the settings panel. Please also test with the system font size increased.',
  'The current screenshots are in the design thread.',
].join('\n\n')
const CODE = [
  '```typescript',
  "client.on('disconnect', async (reason) => {",
  "  if (reason === 'stream-error') {",
  '    await client.resume({ prevId: session.id })',
  '  }',
  '})',
  '```',
].join('\n')

type DemoWindow = Window & { __demoClient: DemoClient; __toastStore: typeof useToastStore }

test.use({ viewport: VIEWPORT, deviceScaleFactor: 2, hasTouch: true, isMobile: true, userAgent: devices['Pixel 7'].userAgent })

const publishInset = (page: Page, inset: number | null) => page.evaluate(value => {
  const style = document.documentElement.style
  if (value === null) style.removeProperty('--android-system-bars-inset-top')
  else style.setProperty('--android-system-bars-inset-top', `${value}px`)
}, inset)

async function showMessage(page: Page, body: string) {
  await activateChat(page, OLIVIA)
  const id = 'android-overlay-message'
  await page.evaluate(({ id, jid, body }) => {
    const demo = window as unknown as DemoWindow
    demo.__demoClient.emitSDK('chat:message', {
      message: { id, from: jid, conversationId: jid, type: 'chat', stanzaId: undefined, originId: undefined,
        timestamp: new Date(), isOutgoing: false, body },
      isLiveArrival: true,
    })
  }, { id, jid: OLIVIA, body })
  return page.locator(`[data-message-row-id="${id}"]`)
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => (window as unknown as DemoWindow).__demoClient.stopAnimation())
  await publishInset(page, STATUS_BAR)
})

test('the message touch menu fits below the native status bar and accepts a reaction', async ({ page }) => {
  const row = await showMessage(page, REVIEW_NOTES)
  const message = row.locator('[data-msg-chrome]')
  await message.scrollIntoViewIfNeeded()
  await message.dispatchEvent('touchstart')
  const menu = page.getByRole('dialog', { name: 'More options', exact: true })
  await expect(menu).toBeVisible()
  await message.dispatchEvent('touchend')
  // Its available height reserves the status bar above and keeps the existing 12 px bottom margin.
  await expect(menu).toHaveCSS('max-height', `${VIEWPORT.height - STATUS_BAR - 12}px`)
  const react = menu.getByRole('button', { name: 'React with ❤️', exact: true })
  await expect(react).toBeInViewport({ ratio: 1 })
  expect((await react.boundingBox())!.y).toBeGreaterThanOrEqual(STATUS_BAR)
  await react.tap()
  await expect(menu).toBeHidden()
  await expect(row.getByRole('button', { name: '❤️ 1', exact: true })).toBeVisible()
})

async function openCode(page: Page) {
  const row = await showMessage(page, CODE)
  await row.getByTitle('Expand code', { exact: true }).tap()
  const panel = page.locator('[data-modal="true"] .fluux-glass').filter({ has: page.locator('pre') })
  await expect(panel.locator('pre')).toContainText('await client.resume')
  return panel
}

test('full-screen code keeps its title and Close below the native status bar', async ({ page }) => {
  const panel = await openCode(page)
  await expect(panel).toHaveCSS('padding-top', `${STATUS_BAR}px`)
  const close = panel.getByRole('button', { name: 'Close', exact: true })
  const title = panel.getByRole('heading', { name: 'typescript', exact: true })
  for (const control of [title, close]) {
    await expect(control).toBeInViewport({ ratio: 1 })
    expect((await control.boundingBox())!.y).toBeGreaterThanOrEqual(STATUS_BAR)
  }
  await close.tap()
  await expect(panel).toBeHidden()
})

test('the centred code card keeps its original padding on wider Android landscape windows', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: VIEWPORT.height })
  const panel = await openCode(page)
  // Only the full-screen layout needs extra padding to clear the bar.
  await expect(panel).toHaveCSS('padding-top', '0px')
  const close = panel.getByRole('button', { name: 'Close', exact: true })
  expect((await close.boundingBox())!.y).toBeGreaterThanOrEqual(STATUS_BAR)
  await close.tap()
  await expect(panel).toBeHidden()
})

test('the toast fallback adds the top inset once and the conversation toast follows its header', async ({ page, browserName }) => {
  const notice = () => page.evaluate(() => (window as unknown as DemoWindow).__toastStore.getState().addToast('success', 'Copied to clipboard', 0))
  const stack = page.locator('[data-toast-stack]')
  const dismiss = stack.getByRole('button', { name: 'Dismiss', exact: true })
  const header = page.locator('main header')
  await expect(header).toHaveCount(0)
  await notice()
  const fallbackOffset = 72
  await expect(stack).toHaveCSS('top', `${fallbackOffset + STATUS_BAR}px`)
  await publishInset(page, null)
  await expect(stack).toHaveCSS('top', `${fallbackOffset}px`)
  await publishInset(page, STATUS_BAR)

  // Chromium can also emulate a WebView that reports the status bar or a deeper cutout in env().
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page)
    for (const top of [STATUS_BAR, 2 * STATUS_BAR]) {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, topMax: top } })
      await expect(stack).toHaveCSS('top', `${fallbackOffset + top}px`)
    }
    await cdp.detach()
  }
  await dismiss.tap()
  await expect(stack).toBeHidden()

  await activateChat(page, OLIVIA)
  await expect(header).toBeVisible()
  await notice()
  await expect(stack.getByText('Copied to clipboard', { exact: true })).toBeVisible()
  await expect.poll(async () => {
    const box = (await header.boundingBox())!
    return (await stack.boundingBox())!.y - (box.y + box.height)
  }).toBe(12)
  await dismiss.tap()
  await expect(stack).toBeHidden()
})
