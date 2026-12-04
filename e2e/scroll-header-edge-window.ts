import { test, expect, type Browser, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { useSettingsStore } from '../apps/fluux/src/stores/settingsStore'
import { bootDemo } from './harness/demoBoot'
import { activateChat, navigateToStressRoom, settle, STRESS_ROOM_JID } from './harness/scrollHarness'

type Demo = Window & { __demoClient: DemoClient, __settingsStore: typeof useSettingsStore}
type Kind = 'chat' | 'room'
// A room with no poll banner: the banner is rem-sized and would sit between the header and the list,
// which is a different seam from the one reported (header directly above the list).
const ROOM = STRESS_ROOM_JID
const ROOM_URL = '/demo.html?tutorial=false&virt=1&stress=rooms:1,messages:80,msgStep:0'

// Owns the report "the first message shows over the header's shadow and coloured line" (FLM-1057).
// On macOS WebKit at fractional text sizes the scroller's clip starts one device row above the
// top fade's rounded start. page.screenshot (Page.snapshotRect) paints the page itself and never
// shows that row; only the window server's picture of the composited window does, so this suite
// reads Playwright's screencast frames. It runs on macOS WebKit alone, one worker, through its own
// config (npm run test:scroll-header-window): parallel window-server streams can end the login session.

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
    // The divider is located between two image-hidden frames, so nothing else differs between them.
    const diff = (a: ImageData, b: ImageData) => Array.from({ length: c.height }, (_, r) => {
      let max = 0
      for (let x = c.x; x < c.x + c.width; ++x) {
        const o = 4 * ((c.y + r) * a.width + x)
        for (let k = 0; k < 3; ++k) max = Math.max(max, Math.abs(a.data[o + k] - b.data[o + k]))
      }
      return max
    })
    return { image: diff(visible, imgHidden), divider: diff(imgHidden, dividerHidden) }
  }, [frames.map(f => f.toString('base64')), clip] as const)
}

async function readWindowBleed(page: Page, kind: Kind, font: number, style?: string) {
  await page.route('**/lab/white.png', route => route.fulfill({ body: WHITE_PNG, contentType: 'image/png' }))
  await bootDemo(page, kind === 'room' ? ROOM_URL : '/demo.html?tutorial=false&virt=1')
  await page.evaluate(({ font }) => {
    const demo = window as unknown as Demo
    demo.__demoClient.stopAnimation()
    demo.__settingsStore.getState().setThemeMode('dark')
    demo.__settingsStore.getState().setFontSize(font)
  }, { font })
  if (kind === 'room') await navigateToStressRoom(page)
  await page.evaluate(({ kind, origin, room }) => {
    const demo = window as unknown as Demo
    const preview = { url: 'https://example.org/lab', siteName: 'Example', title: 'Keeping HTTPS connections safe', image: origin + '/lab/white.png' }
    const now = Date.now()
    const bodies = ['Before one', 'Before two', 'https://example.org/lab', ...Array.from({ length: 10 }, (_, i) => `After ${i + 1}`)]
    bodies.forEach((body, index) => {
      const message = {
        id: index === 2 ? 'lab-preview' : `lab-${index}`, stanzaId: undefined, originId: undefined, occupantId: undefined,
        body, isOutgoing: true, timestamp: new Date(now + index * 1000), ...(index === 2 ? { linkPreview: preview } : {}),
      }
      if (kind === 'chat') demo.__demoClient.emitSDK('chat:message', { message: { ...message, type: 'chat', conversationId: 'emma@fluux.chat', from: 'you@fluux.chat' }, isLiveArrival: true })
      else demo.__demoClient.emitSDK('room:message', { roomJid: room, message: { ...message, type: 'groupchat', roomJid: room, from: `${room}/You`, nick: 'You' }, isLiveArrival: true })
    })
  }, { kind, origin: new URL(page.url()).origin, room: ROOM })
  if (style) await page.addStyleTag({ content: style })
  if (kind === 'chat') await activateChat(page, 'emma@fluux.chat')
  const img = page.locator(imgSel)
  await img.waitFor({ state: 'attached' })
  await img.evaluate((el: HTMLImageElement) => el.decode())
  await page.evaluate(() => document.fonts.ready)
  await settle(page)
  // Scroll until the image's top is 40 CSS px above the list top, so it crosses the header edge as in the report.
  await img.evaluate(el => {
    const list = el.closest<HTMLElement>('[data-message-list]')!
    list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top + 40
  })
  await settle(page)
  const geometry = await img.evaluate(el => {
    const list = el.closest<HTMLElement>('[data-message-list]')!
    const header = el.closest('[data-conversation-thread]')!.querySelector('header.aurora-horizon')!.getBoundingClientRect()
    const rect = el.getBoundingClientRect()
    return { headerTop: header.top, imgTop: rect.top, imgBottom: rect.bottom, headerBottom: header.bottom, headerLeft: header.left, headerRight: header.right, listTop: list.getBoundingClientRect().top, imgCenter: (rect.left + rect.right) / 2 }
  })

  const frames: Buffer[] = []
  await page.screencast.start({ onFrame: ({ data }) => { frames.push(data) }, size: { width: WIDTH, height: HEIGHT }, quality: 100 })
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
    // opacity, not visibility, for both: a visibility:hidden change can fail to reach a window frame in time.
    await page.addStyleTag({ content: `${imgSel} { opacity: 0 !important; }` })
    imgHidden = await grab()
    await page.addStyleTag({ content: 'header.aurora-horizon::after { opacity: 0 !important; }' })
    dividerHidden = await grab()
  } finally {
    await page.screencast.stop()
  }
  // The image must cross the seam with room on both sides, or a clean read proves nothing.
  expect(geometry.imgTop, 'image starts above the list top').toBeLessThan(geometry.listTop - 20)
  expect(geometry.imgBottom, 'image reaches well below the fade').toBeGreaterThan(geometry.listTop + 40)
  // The header height rule only aligns the list when the header's own top is on a whole pixel.
  expect(Number.isInteger(geometry.headerTop), `header top ${geometry.headerTop} is a whole pixel`).toBe(true)
  const clip = { x: Math.ceil(geometry.headerLeft), y: Math.floor(geometry.headerBottom - 6), width: Math.floor(geometry.headerRight) - Math.ceil(geometry.headerLeft), height: 60 }
  const { image, divider } = await frameRows(page, [visible, imgHidden, dividerHidden], clip)
  const dividerRows = divider.map((d, i) => d >= 40 ? i : -1).filter(i => i >= 0)
  expect(dividerRows.length, 'the coloured divider is visible in the window frame').toBeGreaterThan(0)
  const last = Math.max(...dividerRows)
  // The image-hidden frame must be a real one: below the fade the image is fully visible in the first
  // frame and absent in the second, so their difference there is the image against the chat background.
  const deepRow = Math.round(geometry.listTop) - clip.y + 40
  expect(image[deepRow], 'the image is in the visible frame and gone from the image-hidden frame').toBeGreaterThanOrEqual(BRIGHT)
  // The divider row itself and the two rows under it: any image pixel there is the leak.
  const seam = image.slice(last, last + 3)
  return { geometry, seam, bright: seam.filter(d => d >= BRIGHT).length }
}

const KINDS: Kind[] = ['chat', 'room']
// Starting the fade one CSS pixel late exposes the image under the divider at any text size, so the
// probe must read a leak at every size where it reads clean.
const LEAK = '[data-scroll-fade="top"]{transform:translateY(1px)!important}'

test.describe('header edge in the composited window', () => {
  test.skip(({ browserName }) => browserName !== 'webkit' || process.platform !== 'darwin', 'window frames come from the macOS window server')

  const open = (browser: Browser, baseURL: string | undefined) =>
    browser.newPage({ baseURL, viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1, colorScheme: 'dark', reducedMotion: 'reduce' })

  for (const kind of KINDS) for (const font of FONTS) {
    test(`${kind}: no message pixel over the divider and fade at ${font}% text`, async ({ browser, baseURL }) => {
      const page = await open(browser, baseURL)
      try {
        const { geometry, seam, bright } = await readWindowBleed(page, kind, font)
        expect(bright, `image over the divider and the rows under it: ${seam.join(' ')} (list top ${geometry.listTop})`).toBe(0)
      } finally {
        await page.close()
      }
    })
  }

  for (const font of FONTS) {
    test(`the window probe reads an injected leak at ${font}% text`, async ({ browser, baseURL }) => {
      const page = await open(browser, baseURL)
      try {
        const { bright } = await readWindowBleed(page, 'chat', font, LEAK)
        expect(bright).toBeGreaterThan(0)
      } finally {
        await page.close()
      }
    })
  }
})
