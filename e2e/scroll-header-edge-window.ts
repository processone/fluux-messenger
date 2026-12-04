import { test, expect, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { useSettingsStore } from '../apps/fluux/src/stores/settingsStore'
import { bootDemo } from './harness/demoBoot'
import { activateChat, settle } from './harness/scrollHarness'

type Demo = Window & { __demoClient: DemoClient, __settingsStore: typeof useSettingsStore }

// Owns the report "the first message shows over the header's shadow and coloured line" (FLM-1057).
// On macOS WebKit at fractional text sizes the scroller's clip starts one device row above the
// top fade's rounded start. page.screenshot (Page.snapshotRect) paints the page itself and never
// shows that row; only the window server's picture of the composited window does, so this suite
// reads Playwright's screencast frames. It runs on macOS WebKit alone.

// An opaque white 1200x630 PNG, like the Open Graph image in the report.
const WHITE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAABLAAAAJ2AQAAAABnO0bxAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAACYktHRAAB3YoTpAAAAAd0SU1FB+oMBA0HIE1uzU4AAAAldEVYdGRhdGU6Y3JlYXRlADIwMjYtMTItMDRUMTM6MDc6MzIrMDA6MDBghs1JAAAAJXRFWHRkYXRlOm1vZGlmeQAyMDI2LTEyLTA0VDEzOjA3OjMyKzAwOjAwEdt19QAAACh0RVh0ZGF0ZTp0aW1lc3RhbXAAMjAyNi0xMi0wNFQxMzowNzozMiswMDowMEbOVCoAAAHASURBVHja7c4BDQAwCMAw/Js+Mr6EVkHnJc3vgJaWlpaWVoSWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGWllaBlpZWgZaWVoGW1rHWAqDuyF6hs2jvAAAAAElFTkSuQmCC', 'base64')
const imgSel = '[data-message-id="lab-preview"] a[href="https://example.org/lab"] img'
const WIDTH = 1060
const HEIGHT = 720
// Text sizes whose list top lands on .59 and .80 of a pixel bleed; 100 and 115 do not.
const FONTS = [100, 105, 110, 115, 130]
// Pixel deltas for JPEG frames at quality 100 carry about 5 of noise; the image is 255 against ~35.
const BRIGHT = 150

async function frameRows(page: Page, frames: Buffer[], clip: { x: number, y: number, width: number, height: number }) {
  return page.evaluate(async ([list, clip]) => {
    const decode = async (base64: string) => {
      const image = new Image()
      image.src = `data:image/jpeg;base64,${base64}`
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const context = canvas.getContext('2d')!
      context.drawImage(image, 0, 0)
      return context.getImageData(0, 0, image.width, image.height)
    }
    const [visible, imgHidden, dividerHidden] = await Promise.all((list as string[]).map(decode))
    const c = clip as { x: number, y: number, width: number, height: number }
    const diff = (a: ImageData, b: ImageData) => Array.from({ length: c.height }, (_, r) => {
      let max = 0
      for (let x = c.x; x < c.x + c.width; ++x) {
        const o = 4 * ((c.y + r) * a.width + x)
        for (let k = 0; k < 3; ++k) max = Math.max(max, Math.abs(a.data[o + k] - b.data[o + k]))
      }
      return max
    })
    return { image: diff(visible, imgHidden), divider: diff(visible, dividerHidden) }
  }, [frames.map(f => f.toString('base64')), clip] as const)
}

async function readWindowBleed(page: Page, font: number, style?: string) {
  await page.route('**/lab/white.png', route => route.fulfill({ body: WHITE_PNG, contentType: 'image/png' }))
  await bootDemo(page, '/demo.html?tutorial=false&virt=1')
  await page.evaluate(({ font, origin }) => {
    const demo = window as unknown as Demo
    demo.__demoClient.stopAnimation()
    demo.__settingsStore.getState().setThemeMode('dark')
    demo.__settingsStore.getState().setFontSize(font)
    const preview = { url: 'https://example.org/lab', siteName: 'Example', title: 'Keeping HTTPS connections safe', image: origin + '/lab/white.png' }
    const now = Date.now()
    const bodies = ['Before one', 'Before two', 'https://example.org/lab', ...Array.from({ length: 10 }, (_, i) => `After ${i + 1}`)]
    bodies.forEach((body, index) => {
      demo.__demoClient.emitSDK('chat:message', {
        message: {
          type: 'chat', id: index === 2 ? 'lab-preview' : `lab-${index}`, conversationId: 'emma@fluux.chat',
          from: 'you@fluux.chat', body, isOutgoing: true, timestamp: new Date(now + index * 1000),
          ...(index === 2 ? { linkPreview: preview } : {}),
        },
        isLiveArrival: true,
      })
    })
  }, { font, origin: new URL(page.url()).origin })
  if (style) await page.addStyleTag({ content: style })
  await activateChat(page, 'emma@fluux.chat')
  const img = page.locator(imgSel)
  await img.waitFor({ state: 'attached' })
  await img.evaluate((el: HTMLImageElement) => el.decode())
  await page.evaluate(() => document.fonts.ready)
  await settle(page)
  // Put the image 40 CSS px below the list top, so it straddles the header edge as in the report.
  await img.evaluate(el => {
    const list = el.closest<HTMLElement>('[data-message-list]')!
    list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top + 40
  })
  await settle(page)
  const geometry = await img.evaluate(el => {
    const list = el.closest<HTMLElement>('[data-message-list]')!
    const header = el.closest('[data-conversation-thread]')!.querySelector('header.aurora-horizon')!.getBoundingClientRect()
    const rect = el.getBoundingClientRect()
    return { headerBottom: header.bottom, headerLeft: header.left, headerRight: header.right, listTop: list.getBoundingClientRect().top, imgCenter: (rect.left + rect.right) / 2 }
  })

  const frames: Buffer[] = []
  await page.screencast.start({ onFrame: ({ data }) => { frames.push(data) }, size: { width: WIDTH, height: HEIGHT }, quality: 100, fps: 10 })
  // Frames trail the page by a few hundred milliseconds, and a still window sends few: wait at least 1.5 s.
  const grab = async () => {
    const start = frames.length
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const t0 = Date.now()
    while ((frames.length < start + 1 || Date.now() - t0 < 1500) && Date.now() - t0 < 10_000) await page.waitForTimeout(50)
    expect(frames.length, 'screencast delivered fresh frames').toBeGreaterThan(start)
    return frames[frames.length - 1]
  }
  let visible: Buffer, imgHidden: Buffer, dividerHidden: Buffer
  try {
    visible = await grab()
    // opacity, not visibility: visibility:hidden on the image never reached a window frame in time.
    const hideImg = await page.addStyleTag({ content: `${imgSel} { opacity: 0 !important; }` })
    imgHidden = await grab()
    await hideImg.evaluate(el => el.remove())
    await page.addStyleTag({ content: 'header.aurora-horizon::after { visibility: hidden !important; }' })
    dividerHidden = await grab()
  } finally {
    await page.screencast.stop()
  }
  const clip = { x: Math.ceil(geometry.headerLeft), y: Math.floor(geometry.headerBottom - 6), width: Math.floor(geometry.headerRight) - Math.ceil(geometry.headerLeft), height: 40 }
  const { image, divider } = await frameRows(page, [visible, imgHidden, dividerHidden], clip)
  const dividerRows = divider.map((d, i) => d >= 40 ? i : -1).filter(i => i >= 0)
  expect(dividerRows.length, 'the coloured divider is visible in the window frame').toBeGreaterThan(0)
  const last = Math.max(...dividerRows)
  const below = image.slice(last + 1, last + 3)
  return { geometry, below, bright: below.filter(d => d >= BRIGHT).length }
}

test.describe('header edge in the composited window', () => {
  test.skip(({ browserName }) => browserName !== 'webkit' || process.platform !== 'darwin', 'window frames come from the macOS window server')

  for (const font of FONTS) {
    test(`no message pixel between the divider and the fade at ${font}% text`, async ({ browser, baseURL }) => {
      const page = await browser.newPage({ baseURL, viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1, colorScheme: 'dark', reducedMotion: 'reduce' })
      try {
        const { geometry, below, bright } = await readWindowBleed(page, font)
        expect(bright, `image rows right below the divider: ${below.join(' ')} (list top ${geometry.listTop})`).toBe(0)
      } finally {
        await page.close()
      }
    })
  }

  // The probe must be able to fail: starting the fade one CSS pixel late exposes the image below the divider.
  test('the window probe sees an image row the fade does not cover', async ({ browser, baseURL }) => {
    const page = await browser.newPage({ baseURL, viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1, colorScheme: 'dark', reducedMotion: 'reduce' })
    try {
      const { bright } = await readWindowBleed(page, 110, '[data-scroll-fade="top"]{transform:translateY(1px)!important}')
      expect(bright).toBeGreaterThan(0)
    } finally {
      await page.close()
    }
  })
})
