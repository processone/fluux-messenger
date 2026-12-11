import { expect, test } from '@playwright/test'

// Regression: the first web visit must install its own worker, even when the
// asynchronously loaded app starts after the document's load event.
test.use({ locale: 'en-US' })

test('the first visit is controlled and a new tab opens offline', async ({ context, page }) => {
  const firstVisit = await page.goto('/')
  expect(firstVisit?.status()).toBe(200)
  await expect(page.getByLabel('JID (Jabber ID)', { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state), {
    message: 'the first document is controlled by an activated worker without a reload',
    timeout: 20_000,
  }).toBe('activated')

  await context.setOffline(true)
  await page.close()
  const offlinePage = await context.newPage()
  const offlineVisit = await offlinePage.goto('/')
  expect(offlineVisit?.status()).toBe(200)
  expect(offlineVisit?.fromServiceWorker()).toBe(true)
  expect(await offlinePage.evaluate(() => navigator.onLine)).toBe(false)
  await expect(offlinePage.getByLabel('JID (Jabber ID)', { exact: true })).toBeVisible({ timeout: 20_000 })
})
