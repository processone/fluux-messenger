import { expect, test } from '@playwright/test'
import { readPanelShadow } from './harness/panelShadow'
import { bootDemo } from './harness/demoBoot'

test.use({ viewport: { width: 1280, height: 800 } })

test('Linux panel follows the engine, theme and reduced effects', async ({ page, browserName }) => {
  // Desktop Safari emulates a Mac user agent even on Linux. Keep the actual
  // engine, and expose the Linux platform before the theme initializes.
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Linux x86_64' }))
  await page.emulateMedia({ colorScheme: 'dark' })
  await bootDemo(page, '/demo.html?tutorial=false')
  const root = page.locator('html')
  const panel = page.locator('main.content-panel')
  await expect(root).toHaveAttribute('data-platform', 'linux')
  await expect(root).not.toHaveAttribute('data-tauri', 'true')
  await expect(panel).toBeVisible()
  const read = () => readPanelShadow(panel)
  const cached = browserName === 'webkit'
  const original = await read()
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => root.evaluate(el => el.classList.contains('light'))).toBe(colorScheme === 'light')
    const style = await read()
    expect(style.cachedShadow).toBe(cached)
    expect(style.outerShadow).toBe(!cached)
    expect(style.size).toEqual(original.size)
    if (cached && colorScheme === 'light') {
      expect(style.source).not.toEqual(original.source)
      expect(style.shadow).toBe('none')
    }
    await root.evaluate(el => { el.dataset.effects = 'reduced' })
    await expect(panel).toHaveCSS('box-shadow', 'none')
    await expect(panel).toHaveCSS('border-image-source', 'none')
    await root.evaluate(el => { el.dataset.effects = 'full' })
    await expect.poll(read).toEqual(style)
  }
})
