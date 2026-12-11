import { expect, test } from '@playwright/test'

// Regression: the first web visit must install its own worker, even when the
// asynchronously loaded app starts after the document's load event.
test.use({ locale: 'en-US' })
test.skip(process.env.FLUUX_E2E_DEV_SERVER === '1', 'Vite dev does not serve the built worker')

test('the first visit is controlled and a new tab opens offline', async ({ context, page }) => {
  let mainFrameRequests = 0
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) mainFrameRequests++
  })

  const loaded = new Promise<void>(resolve => page.once('load', () => resolve()))
  let mainScripts = 0
  // Vite emits both the HTML entry and the asynchronously imported app as main chunks.
  // Hold the app chunk, not the HTML entry, to reproduce startup after load.
  await page.route('**/assets/main-*.js', async route => {
    if (++mainScripts === 2) await loaded
    await route.continue()
  }, { times: 2 })

  const firstVisit = await page.goto('/')
  expect(firstVisit?.status()).toBe(200)
  await expect(page.getByLabel('JID (Jabber ID)', { exact: true })).toBeVisible({ timeout: 20_000 })
  expect(mainScripts, 'the asynchronous app chunk was held until load').toBe(2)
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state), {
    message: 'the first document is controlled by an activated worker without a reload',
    timeout: 20_000,
  }).toBe('activated')

  await context.setOffline(true)
  await page.close()
  expect(mainFrameRequests, 'the activated worker controlled the original online document').toBe(1)

  const offlinePage = await context.newPage()
  const offlineVisit = await offlinePage.goto('/')
  expect(offlineVisit?.status()).toBe(200)
  expect(offlineVisit?.fromServiceWorker()).toBe(true)
  expect(await offlinePage.evaluate(() => navigator.onLine)).toBe(false)
  await expect(offlinePage.getByLabel('JID (Jabber ID)', { exact: true })).toBeVisible({ timeout: 20_000 })
})
