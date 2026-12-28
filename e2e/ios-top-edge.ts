/**
 * The native iPhone app lets each screen paint under the status bar (data-edge-top
 * on <html>, set by main.tsx). jsdom has no layout, so the two halves of that
 * change - #root's top padding removed, each screen's own added - are proved here
 * with Chromium's emulated UIKit insets, the way e2e/code-fullscreen.ts does.
 * WebKitGTK cannot emulate insets; the native simulator owns that proof.
 *
 * Set IOS_TOP_EDGE_SHOTS=<dir> to also save a picture of each screen.
 */
import { fileURLToPath } from 'node:url'
import { test, expect, devices, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'

const SHOTS = process.env.IOS_TOP_EDGE_SHOTS
const INSET = 62
const TALL_SCREENSHOT = fileURLToPath(new URL('../screenshots/release-0.18.0-ios-chat.png', import.meta.url))

type W = Window & {
  __connectionStore?: { getState: () => { setStatus: (s: string) => void } }
  __settingsStore?: { getState: () => { setThemeMode: (m: string) => void } }
}

/** The colour a person sees at (x, y): the first opaque background up the tree. */
const colourAt = (page: Page, x: number, y: number) => page.evaluate(([px, py]) => {
  for (let el = document.elementFromPoint(px, py); el; el = el.parentElement) {
    const c = getComputedStyle(el).backgroundColor
    if (c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c
  }
  return 'none'
}, [x, y] as const)

/** Tops of every visible control, in CSS px. */
const controlTops = (page: Page) => page.evaluate(() => {
  const found: { name: string; top: number }[] = []
  for (const el of document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="button"], h1, h2')) {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue
    if (r.bottom <= 0 || r.top >= window.innerHeight || el.closest('[inert],[aria-hidden="true"]')) continue
    // Message rows scrolled under the header are covered by it, not shown.
    const hit = document.elementFromPoint(r.left + r.width / 2, Math.max(r.top, 0) + Math.min(r.height, 8) / 2)
    if (!hit || !el.contains(hit)) continue
    found.push({ name: (el.getAttribute('aria-label') ?? el.textContent ?? el.tagName).trim().slice(0, 30), top: Math.round(r.top) })
  }
  return found
})

for (const theme of ['light', 'dark'] as const) {
  test.describe(`iPhone ${theme}`, () => {
    test.use({
      viewport: { width: 440, height: 956 },
      deviceScaleFactor: 3,
      hasTouch: true,
      isMobile: true,
      userAgent: devices['iPhone 16 Pro Max'].userAgent,
    })

    async function boot(page: Page, hash: string, edge = true) {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top: INSET, topMax: INSET, bottom: 34, bottomMax: 34, left: 0, leftMax: 0, right: 0, rightMax: 0 },
      })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await bootDemo(page, '/demo.html?tutorial=false')
      await page.evaluate(([t, e]) => {
        const w = window as W
        w.__settingsStore!.getState().setThemeMode(t as string)
        if (e) document.documentElement.dataset.edgeTop = 'true'
      }, [theme, edge] as const)
      await page.evaluate(h => { window.location.hash = h }, hash)
      await page.waitForTimeout(400)
    }

    const shot = async (page: Page, name: string) => {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png` })
    }

    test('sign-in: glow is the screen background, controls clear the inset', async ({ page }) => {
      await boot(page, '#/messages')
      await page.evaluate(() => (window as W).__connectionStore!.getState().setStatus('disconnected'))
      const surface = page.locator('.login-surface')
      await expect(surface).toBeVisible()
      await shot(page, 'signin')
      // The glow belongs to the surface; the fixed layer that stopped at the inset line is gone.
      await expect(surface).toHaveCSS('background-image', /radial-gradient/)
      await expect(page.locator('.login-glow-layer')).toBeHidden()
      expect(await page.evaluate(() => document.querySelector('.login-surface')!.getBoundingClientRect().top)).toBe(0)
      // Same colour source above and below the inset line: one unbroken surface.
      expect(await colourAt(page, 220, 2)).toBe(await colourAt(page, 220, INSET + 2))
      for (const c of await controlTops(page)) expect.soft(c.top, c.name).toBeGreaterThanOrEqual(INSET)

      // Frost: clear at scroll top, then a blurred strip of inset height once content scrolls under it.
      const frost = page.locator('.login-frost')
      await expect(frost).toHaveCSS('opacity', '0')
      const box = await frost.boundingBox()
      expect(box).toMatchObject({ y: 0, height: INSET })
      await page.setViewportSize({ width: 440, height: 620 })
      // The phone browser applies the visual viewport resize after setViewportSize can return.
      await expect.poll(() => surface.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
      await surface.evaluate(el => { el.scrollTop = 200 })
      await expect(frost).toHaveCSS('opacity', '1')
      expect(await frost.boundingBox()).toMatchObject({ y: 0, height: INSET })
      expect(await frost.evaluate(el => getComputedStyle(el).backdropFilter)).toContain('blur(10px)')
      expect(await frost.evaluate(el => getComputedStyle(el).backgroundColor)).toMatch(/0\.55\)$|55%/)
      await shot(page, 'signin-scrolled')
      await page.evaluate(() => { document.documentElement.dataset.transparency = 'reduced' })
      expect(await frost.evaluate(el => getComputedStyle(el).backgroundColor)).not.toMatch(/0\.55\)/)
      expect(await frost.evaluate(el => getComputedStyle(el).backdropFilter)).toBe('none')
    })

    test('without the native flag the sign-in keeps today\'s layout', async ({ page }) => {
      await boot(page, '#/messages', false)
      await page.evaluate(() => (window as W).__connectionStore!.getState().setStatus('disconnected'))
      await expect(page.locator('.login-surface')).toBeVisible()
      expect(await page.evaluate(() => getComputedStyle(document.getElementById('root')!).paddingTop)).toBe(`${INSET}px`)
      await expect(page.locator('.login-glow-layer')).toBeVisible()
      await expect(page.locator('.login-frost')).toBeHidden()
      expect(await page.evaluate(() => document.querySelector('.login-surface')!.getBoundingClientRect().top)).toBe(INSET)
    })

    test('crash screen keeps its 2rem top padding where the inset is 0 and takes the inset in portrait', async ({ page }) => {
      await boot(page, '#/messages')
      // The demo cannot reach the render-loop screen, so mount an element carrying its classes.
      await page.evaluate(() => {
        const el = document.createElement('div')
        el.id = 'crash-probe'
        el.className = 'edge-top [--edge-top-min:2rem] fixed inset-0 z-[9999] flex items-center justify-center bg-fluux-bg p-8'
        document.body.append(el)
      })
      const padding = () => page.evaluate(() => getComputedStyle(document.getElementById('crash-probe')!).paddingTop)
      expect(await padding()).toBe(`${INSET}px`)
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top: 0, topMax: 0, bottom: 0, bottomMax: 0, left: 0, leftMax: 0, right: 0, rightMax: 0 },
      })
      await expect.poll(padding).toBe('32px')
    })

    // The viewers are portaled outside #root and pin their controls to the screen's corner, so on
    // iPhone their Share and Close sat under the clock and battery.
    const openImageViewer = async (page: Page) => {
      await page.locator('main.content-panel [data-context-image]').last().click()
      const viewer = page.locator('[data-lightbox="image"]')
      await expect.poll(() => viewer.locator('img').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)
      return viewer
    }
    const controlsOf = (viewer: Locator) => viewer.locator('button:not([aria-hidden="true"])')
    const topsOf = (viewer: Locator) => controlsOf(viewer).evaluateAll(els => els.map(el => el.getBoundingClientRect().top))
    const iconFiltersOf = (viewer: Locator) => controlsOf(viewer).locator('svg').evaluateAll(els => els.map(el => getComputedStyle(el).filter))
    // An iPhone screenshot is the tallest picture people commonly send, and the one that reaches the controls.
    const sendTallScreenshot = (page: Page) =>
      page.route('**/demo/screenshot-contacts.png', route => route.fulfill({ path: TALL_SCREENSHOT, contentType: 'image/png' }))
    /** In viewport coordinates, as boundingBox and elementFromPoint both read them. */
    const overlapCentre = async (control: Locator, picture: Locator) => {
      const c = (await control.boundingBox())!
      const p = (await picture.boundingBox())!
      const left = Math.max(c.x, p.x), right = Math.min(c.x + c.width, p.x + p.width)
      const top = Math.max(c.y, p.y), bottom = Math.min(c.y + c.height, p.y + p.height)
      return right > left && bottom > top ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null
    }

    test('image viewer: controls and a tall phone screenshot clear the inset', async ({ page }) => {
      await sendTallScreenshot(page)
      await boot(page, '#/messages/emma%40fluux.chat')
      const viewer = await openImageViewer(page)
      expect(await viewer.locator('img').evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight])).toEqual([1206, 2622])
      await shot(page, 'image-viewer')
      // The backdrop still covers the status bar.
      expect(await viewer.evaluate(el => el.getBoundingClientRect().top)).toBe(0)
      const tops = await topsOf(viewer)
      expect(tops).toHaveLength(2)
      for (const top of tops) expect.soft(top).toBeGreaterThanOrEqual(INSET)
      expect(await viewer.locator('img').evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(INSET)
      // The picture reaches under the controls' corner: their icons keep a dark outline over it, and a
      // tap where they overlap must still land on Close.
      for (const filter of await iconFiltersOf(viewer)) expect.soft(filter).toContain('drop-shadow')
      const close = viewer.getByRole('button', { name: 'Close' })
      const shared = await overlapCentre(close, viewer.locator('img'))
      expect(shared).not.toBeNull()
      const c = (await close.boundingBox())!
      await close.click({ position: { x: shared!.x - c.x, y: shared!.y - c.y }, timeout: 5000 })
      await expect(viewer).toBeHidden()
    })

    test('avatar viewer: its close button clears the inset', async ({ page }) => {
      await boot(page, '#/messages/emma%40fluux.chat')
      await page.locator('main.content-panel [data-msg-avatar-column] [role="button"]').last().click()
      const viewer = page.locator('[role="dialog"][data-modal="true"]')
      await expect(viewer).toBeVisible()
      await shot(page, 'avatar-viewer')
      const tops = await topsOf(viewer)
      expect(tops).toHaveLength(1)
      expect(tops[0]).toBeGreaterThanOrEqual(INSET)
    })

    // An unmarked browser: the Android app's data-platform="android" rules instead start the picture
    // below its own inset controls, which e2e/android-status-bar-inset.ts owns.
    test('in a browser without the native flag the image viewer keeps its layout', async ({ page }) => {
      await sendTallScreenshot(page)
      // Short enough for the tall picture to reach a control without the inset.
      await page.setViewportSize({ width: 440, height: 800 })
      await boot(page, '#/messages/emma%40fluux.chat', false)
      const viewer = await openImageViewer(page)
      await expect(viewer).toHaveCSS('padding-top', '0px')
      expect(await topsOf(viewer)).toEqual([16, 16])
      expect(await iconFiltersOf(viewer)).toEqual(['none', 'none'])
      // Where the picture meets a control, the picture is still what a click there reaches.
      const picture = viewer.locator('img')
      const shared = (await Promise.all((await controlsOf(viewer).all()).map(control => overlapCentre(control, picture)))).filter(Boolean)
      expect(shared.length).toBeGreaterThan(0)
      for (const point of shared) {
        expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, point!)).toBe('IMG')
      }
    })

    test('room with the member list open: its back button and title clear the inset', async ({ page }) => {
      await boot(page, '#/rooms/team%40conference.fluux.chat')
      await page.getByRole('button', { name: 'Show members' }).click()
      const members = page.locator('div.edge-top.absolute.inset-0')
      await expect(members).toBeVisible()
      await shot(page, 'room-members')
      expect(await members.evaluate(el => el.getBoundingClientRect().top)).toBe(0)
      expect(await colourAt(page, 220, 2)).toBe(await colourAt(page, 220, INSET + 4))
      const tops = await controlTops(page)
      expect(tops.length).toBeGreaterThan(0)
      for (const c of tops) expect.soft(c.top, c.name).toBeGreaterThanOrEqual(INSET)
    })

    for (const [name, hash] of [
      ['conversation-list', '#/messages'],
      ['conversation', '#/messages/emma%40fluux.chat'],
      ['rooms', '#/rooms'],
      ['contacts', '#/contacts'],
      ['search', '#/search'],
      ['room', '#/rooms/team%40conference.fluux.chat'],
      ['contact-profile', '#/contacts/emma%40fluux.chat'],
      ['settings', '#/settings'],
      ['settings-category', '#/settings/privacy'],
      ['encryption-method', '#/settings/encryption/openpgp'],
    ] as const) {
      test(`${name}: surface reaches the top edge, controls clear the inset`, async ({ page }) => {
        await boot(page, hash)
        await shot(page, name)
        expect(await page.evaluate(() => getComputedStyle(document.getElementById('root')!).paddingTop)).toBe('0px')
        for (const c of await controlTops(page)) expect.soft(c.top, c.name).toBeGreaterThanOrEqual(INSET)
        // The edge shows the same colour as the header just under the inset line.
        for (const x of name === 'conversation-list' ? [28, 220] : [220]) {
          expect.soft(await colourAt(page, x, 2), `x=${x}`).toBe(await colourAt(page, x, INSET + 4))
        }
      })
    }
  })
}
