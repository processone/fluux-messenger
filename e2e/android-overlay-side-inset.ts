import { readFileSync } from 'node:fs'
import { test, expect, devices, type Locator, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

// A Pixel 7 in three-button landscape has a 48 CSS px navigation bar which its WebView may omit
// from env(). Android's reported sides are the browser seam; the native run checks actual delivery.
const BAR = 48
const PIXEL = { width: 915, height: 412 }
const EMMA = 'emma@fluux.chat'
const IMAGE = 'wide-1280x400.jpg'
const CODE = [
  '```typescript',
  'async function loadMessages(conversationId: string, pageSize: number) {',
  '  const conversation = await store.findConversationById(conversationId)',
  '  return conversation.archive.fetchMessages({ limit: pageSize, newestFirst: true })',
  '}',
  '```',
].join('\n')

type Side = 'left' | 'right'

const nativeBar = (page: Page, side: Side | null) => page.evaluate(({ side, bar }) => {
  const style = document.documentElement.style
  style.setProperty('--android-navigation-inset-left', `${side === 'left' ? bar : 0}px`)
  style.setProperty('--android-navigation-inset-right', `${side === 'right' ? bar : 0}px`)
}, { side, bar: BAR })

const bounds = (locator: Locator) => locator.evaluate(el => {
  const { left, right } = el.getBoundingClientRect()
  return { left, right }
})

async function clearsSide(page: Page, target: Locator, side: Side, name: string) {
  await expect(target, name).toBeVisible()
  const width = page.viewportSize()!.width
  await expect.poll(async () => {
    const { left, right } = await bounds(target)
    return side === 'left' ? left : width - right
  }, { message: `${name} clears the ${side} navigation bar` }).toBeGreaterThanOrEqual(BAR - 0.5)
}

async function postMessage(page: Page, id: string, body: string, attachment?: { url: string; name: string; mediaType: string; width: number; height: number }) {
  await page.evaluate(({ jid, id, body, attachment }) => {
    const demo = window as unknown as { __demoClient: DemoClient }
    demo.__demoClient.emitSDK('chat:message', {
      message: { id, from: jid, conversationId: jid, type: 'chat', stanzaId: undefined, originId: undefined,
        timestamp: new Date(), isOutgoing: false, body, attachment },
      isLiveArrival: true,
    })
  }, { jid: EMMA, id, body, attachment })
  return page.locator(`[data-message-row-id="${id}"]`)
}

test.use({ viewport: PIXEL, deviceScaleFactor: 2.625, hasTouch: true, isMobile: true, userAgent: devices['Pixel 7'].userAgent })

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => {
    (window as unknown as { __demoClient: DemoClient }).__demoClient.stopAnimation()
  })
  await activateChat(page, EMMA)
  // The web demo detects Linux from the Android UA; the native host publishes Android on <html>.
  await page.evaluate(() => { document.documentElement.dataset.platform = 'android' })
})

test('More actions moves clear when the side bar switches sides while open', async ({ page }) => {
  const trigger = page.getByRole('button', { name: 'More actions', exact: true })
  const sheet = page.getByRole('dialog', { name: 'More actions', exact: true })
  await nativeBar(page, 'left')
  await trigger.tap()
  await clearsSide(page, sheet, 'left', 'More actions sheet')

  // A 180° rotation can swap the side insets without resizing the viewport or the sheet.
  await nativeBar(page, 'right')
  await clearsSide(page, sheet, 'right', 'More actions sheet')
  const search = sheet.getByRole('menuitem', { name: 'Search in conversation', exact: true })
  await search.tap({ position: { x: (await search.boundingBox())!.width - 5, y: 22 } })
  await expect(sheet).toBeHidden()
  await expect(page).toHaveURL(/#\/search/)
  await expect(page.getByText('Searching in Emma Wilson', { exact: true })).toBeVisible()
})

for (const layout of ['compact', 'centred'] as const) {
  test(`${layout} expanded code keeps the panel and controls inside the safe width`, async ({ page }) => {
    if (layout === 'compact') await page.setViewportSize({ width: 640, height: 360 })
    const row = await postMessage(page, 'overlay-side-code', CODE)
    await row.getByTitle('Expand code', { exact: true }).tap()
    const overlay = page.locator('[data-modal="true"]').filter({ has: page.locator('pre') })
    const panel = overlay.locator('.fluux-glass')
    const close = panel.getByRole('button', { name: 'Close', exact: true })
    const wrap = panel.locator('button[aria-pressed]')
    const copy = panel.getByTitle('Copy code', { exact: true })
    const title = panel.getByRole('heading', { name: 'typescript', exact: true })
    await expect(panel.locator('pre')).toContainText('return conversation.archive.fetchMessages')
    const original = await bounds(panel)

    for (const side of ['left', 'right'] as const) {
      await nativeBar(page, side)
      for (const [label, target] of Object.entries({ panel, title, 'code text area': panel.locator('pre'), close, wrap, copy })) {
        await clearsSide(page, target, side, label)
      }
    }
    expect(await bounds(overlay)).toEqual({ left: 0, right: page.viewportSize()!.width })
    const wrapped = await wrap.getAttribute('aria-pressed')
    await wrap.tap()
    await expect(wrap).toHaveAttribute('aria-pressed', wrapped === 'true' ? 'false' : 'true')
    await nativeBar(page, null)
    await expect.poll(() => bounds(panel)).toEqual(original)
    await close.tap()
    await expect(panel).toBeHidden()
  })
}

test('the wide attachment, filename and image controls stay clear of both sides', async ({ page }) => {
  const data = readFileSync(new URL(`./fixtures/media/${IMAGE}`, import.meta.url)).toString('base64')
  const row = await postMessage(page, 'overlay-side-attachment', '', {
    url: `data:image/jpeg;base64,${data}`, name: IMAGE, mediaType: 'image/jpeg', width: 1280, height: 400,
  })
  await row.getByRole('img', { name: IMAGE, exact: true }).tap()
  const viewer = page.locator('[data-lightbox="image"]')
  const close = viewer.getByRole('button', { name: 'Close', exact: true })
  const save = viewer.getByRole('button', { name: /^(Download|Share)$/ })
  const picture = viewer.getByRole('img', { name: IMAGE, exact: true })
  const filename = viewer.getByText(IMAGE, { exact: true })
  await expect.poll(() => picture.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1280)

  for (const side of ['left', 'right'] as const) {
    await nativeBar(page, side)
    for (const [label, target] of Object.entries({ picture, filename, close, save })) {
      await clearsSide(page, target, side, label)
    }
  }
  expect(await bounds(viewer)).toEqual({ left: 0, right: PIXEL.width })
  await close.tap()
  await expect(viewer).toBeHidden()
})

test('avatar Close clears the physical side bar in left-to-right and right-to-left layouts', async ({ page }) => {
  const opener = page.locator('[data-message-from="Emma Wilson"] [data-msg-avatar-column] [role="button"]').last()
  await opener.tap()
  const viewer = page.getByRole('dialog', { name: 'Emma Wilson', exact: true })
  const portrait = viewer.getByRole('img', { name: 'Emma Wilson', exact: true })
  const name = viewer.getByText('Emma Wilson', { exact: true })
  const close = viewer.getByRole('button', { name: 'Close', exact: true })
  for (const [direction, side] of [['ltr', 'right'], ['rtl', 'left']] as const) {
    await page.evaluate(dir => { document.documentElement.dir = dir }, direction)
    await nativeBar(page, side)
    for (const [label, target] of Object.entries({ portrait, name, close })) {
      await clearsSide(page, target, side, label)
    }
  }
  expect(await bounds(viewer)).toEqual({ left: 0, right: PIXEL.width })
  await close.tap()
  await expect(viewer).toBeHidden()
})
