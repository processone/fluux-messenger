/**
 * Regenerates the Google Play phone screenshots from Fluux's curated demo scene, in English and French.
 *
 * Usage:
 *   npm run play:screenshots
 *
 * Each shot is a 360 x 640 CSS px portrait window at 3x, so the PNG is 1080 x 1920: Play's phone
 * screenshot size. The window carries the Pixel 7 user agent and the 24 px status bar and navigation
 * inset that an Android 16 emulator publishes to the page. A browser draws no status bar, so the
 * strip stays the app's background. Files go to test-results/play-screenshots/<locale>/, never over the
 * native emulator captures committed in docs/store/google-play/screenshots, unless FLUUX_PLAY_SCREENSHOT_DIR
 * names another folder. This is a browser fallback for quick checks, not a publishable source.
 */
import { expect, test, devices, type Page } from '@playwright/test'
import { mkdirSync } from 'fs'
import { resolve } from 'path'

const OUTPUT_DIR = resolve(process.env.FLUUX_PLAY_SCREENSHOT_DIR ?? 'test-results/play-screenshots')
const LOCALES = [
  { dir: 'en-US', language: 'en' },
  { dir: 'fr-FR', language: 'fr' },
] as const
const STATUS_BAR = 24
const NAVIGATION_BAR = 24

test.use({
  viewport: { width: 360, height: 640 },
  deviceScaleFactor: 3,
  hasTouch: true,
  isMobile: true,
  userAgent: devices['Pixel 7'].userAgent,
  colorScheme: 'dark',
})

async function openShowcase(page: Page, language: string) {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
  await page.addInitScript(() => localStorage.setItem('tutorial-completed', 'true'))
  await page.goto('/demo.html?scene=showcase&tutorial=false')
  await page.waitForSelector('[data-nav="messages"]', { timeout: 15_000 })
  await page.getByText('Emma Ward').first().waitFor({ timeout: 10_000 })
  await page.evaluate(([top, bottom, code]) => {
    const style = document.documentElement.style
    style.setProperty('--android-system-bars-inset-top', `${top}px`)
    style.setProperty('--android-navigation-inset-bottom', `${bottom}px`)
    const client = (window as unknown as { __demoClient?: { stopAnimation?: () => void } }).__demoClient
    client?.stopAnimation?.()
    void (window as unknown as { __i18n?: { changeLanguage: (c: string) => unknown } }).__i18n?.changeLanguage(code)
  }, [STATUS_BAR, NAVIGATION_BAR, language] as const)
  await page.addStyleTag({
    content: `*::-webkit-scrollbar { display: none !important; } * { caret-color: transparent !important; scrollbar-width: none !important; }
      *, *::before, *::after { transition-duration: 0s !important; animation-duration: 0s !important; }
      [data-floating-date], button[aria-label="Scroll to bottom"], button[aria-label="Aller en bas"] { visibility: hidden !important; }`,
  })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(800)
}

/** Puts a message at the top of the scrolled thread, below the header, so a shot starts on a whole message. */
async function alignToTop(page: Page, messageId: string) {
  await page.locator(`[data-message-body][data-message-id="${messageId}"]`).evaluate(el => el.scrollIntoView({ block: 'start' }))
  await page.waitForTimeout(500)
}

async function shoot(page: Page, locale: string, name: string) {
  await page.waitForFunction(
    () => document.querySelector('[data-floating-date]')?.getAttribute('aria-hidden') !== 'false',
    undefined,
    { timeout: 3_000 },
  ).catch(() => {})
  await page.waitForTimeout(400)
  const dir = `${OUTPUT_DIR}/${locale}`
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: `${dir}/${name}.png`, type: 'png' })
}

for (const { dir, language } of LOCALES) {
  test.describe(`Play screenshots ${dir}`, () => {
    test.beforeEach(async ({ page }) => openShowcase(page, language))

    test('1 conversation list with unread badges', async ({ page }) => {
      await shoot(page, dir, '1-conversations')
    })

    test('2 direct chat with a reply', async ({ page }) => {
      await page.getByText('Emma Ward', { exact: true }).first().click()
      const reply = page.locator('[data-message-body][data-message-id="showcase-emma-5"]')
      await expect(reply).toBeVisible()
      await alignToTop(page, 'showcase-emma-5')
      await shoot(page, dir, '2-direct-reply')
    })

    test('3 room with a mention', async ({ page }) => {
      await page.click('[data-nav="rooms"]')
      await page.getByText('Launch Crew', { exact: true }).first().click()
      await expect(page.locator('[data-message-body][data-message-id="showcase-launch-5"]')).toBeVisible()
      await page.locator('[data-message-body][data-message-id="showcase-launch-5"]').evaluate(el => {
        // The thread already sits at its end, so the mention can only come fully into view by scrolling back.
        let box: HTMLElement | null = el.parentElement
        while (box && box.scrollHeight <= box.clientHeight) box = box.parentElement
        box?.scrollBy(0, -170)
      })
      await page.waitForTimeout(500)
      await shoot(page, dir, '3-room-mention')
    })

    test('4 direct chat with an attachment preview', async ({ page }) => {
      await page.getByText('Emma Ward', { exact: true }).first().click()
      const poster = page.locator('[data-message-id="showcase-emma-4"] img').first()
      await expect(poster).toBeVisible()
      await alignToTop(page, 'showcase-emma-4')
      await shoot(page, dir, '4-attachment')
    })
  })
}
