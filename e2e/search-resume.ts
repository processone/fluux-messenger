import { expect, test } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'

test('The iOS Search resume contract: the shell leaves an active Search field focused', async ({ page }) => {
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.locator('[data-nav="search"]').click()
  const field = page.getByRole('combobox')
  await field.fill('the')

  // Headless tabs stay visible. Exercise the app's foreground handler here; UIKit delivers the real event in the simulator journey.
  const keptFocus = await field.evaluate(input => {
    document.dispatchEvent(new Event('visibilitychange'))
    return document.activeElement === input
  })
  expect(keptFocus).toBe(true)
  await page.keyboard.type('re')
  await expect(field).toHaveValue('there')
})
