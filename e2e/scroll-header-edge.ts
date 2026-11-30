import { writeFile } from 'node:fs/promises'
import { test, expect, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { useSettingsStore } from '../apps/fluux/src/stores/settingsStore'
import { bootDemo } from './harness/demoBoot'
import { activateChat, settle } from './harness/scrollHarness'

type Demo = Window & {
  __demoClient: DemoClient
  __settingsStore: typeof useSettingsStore
}
const targetSelector = '[data-message-row-id][data-message-id="demo-emma-0c"] [data-msg-text]'

async function compare(page: Page, visible: Buffer, hidden: Buffer) {
  // Decode through the browser so the pixel probe needs no platform image utility.
  return page.evaluate(async ([visible, hidden]) => {
    const decode = async (base64: string) => {
      const image = new Image()
      image.src = `data:image/png;base64,${base64}`
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const context = canvas.getContext('2d')!
      context.drawImage(image, 0, 0)
      return context.getImageData(0, 0, image.width, image.height)
    }
    const a = await decode(visible), b = await decode(hidden)
    if (a.width !== b.width || a.height !== b.height) throw new Error('Pixel comparison dimensions differ')
    return Array.from({ length: a.height }, (_, y) => {
      let maxDelta = 0
      for (let x = 0; x < a.width; ++x) {
        const offset = 4 * (y * a.width + x)
        for (let channel = 0; channel < 3; ++channel) {
          maxDelta = Math.max(maxDelta, Math.abs(a.data[offset + channel] - b.data[offset + channel]))
        }
      }
      return maxDelta
    })
  }, [visible.toString('base64'), hidden.toString('base64')])
}

const cases = [
  { label: 'default', width: 1060, scale: 1, font: 100, virtualized: true },
  { label: 'default-2x', width: 1060, scale: 2, font: 100, virtualized: true },
  { label: 'fractional', width: 1060, scale: 1.25, font: 110, virtualized: true },
  { label: 'larger', width: 1150, scale: 1, font: 125, virtualized: true },
  { label: 'flat', width: 1060, scale: 1, font: 100, virtualized: false },
]

// Owns the approved header-edge correction: text must not paint in the first list pixel row.
// The inherited probe's one-pixel control distinguishes coverage from an empty glyph sample.
for (const entry of cases) {
  test(`header-edge fade: ${entry.label}`, async ({ browser, baseURL }, testInfo) => {
    const page = await browser.newPage({ baseURL, viewport: { width: entry.width, height: 720 }, deviceScaleFactor: entry.scale, colorScheme: 'dark', reducedMotion: 'reduce' })
    try {
      const origin = new URL(baseURL!).origin
      await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
      await page.addInitScript(() => localStorage.setItem('i18nextLng', 'fr'))
      await bootDemo(page, `/demo.html?tutorial=false&virt=${entry.virtualized ? 1 : 0}`)
      await page.evaluate(font => {
        const demo = window as unknown as Demo
        demo.__demoClient.stopAnimation()
        demo.__settingsStore.getState().setThemeMode('dark')
        demo.__settingsStore.getState().setFontSize(font)
      }, entry.font)
      await activateChat(page, 'emma@fluux.chat')
      const target = page.locator(targetSelector)
      await target.waitFor({ state: 'attached' })
      await page.evaluate(() => document.fonts.ready)
      await settle(page)
      const placeLineAtEdge = () => target.evaluate(el => {
        const list = el.closest<HTMLElement>('[data-message-list]')!
        const range = document.createRange()
        range.selectNodeContents(el)
        list.scrollTop += range.getClientRects()[0].top - list.getBoundingClientRect().top + 8
        return list.scrollTop
      })
      const position = await placeLineAtEdge()
      await settle(page)
      const box = (await page.locator('[data-message-list]').boundingBox())!
      await page.mouse.move(box.x + box.width - 28, box.y + 145)
      await page.mouse.wheel(0, 36)
      await expect.poll(() => page.locator('[data-message-list]').evaluate(el => el.scrollTop)).toBeGreaterThan(position + 12)
      await page.mouse.wheel(0, -36)
      await expect.poll(() => page.locator('[data-message-list]').evaluate((el, position) => Math.abs(el.scrollTop - position), position)).toBeLessThan(2)
      await page.mouse.move(0, 0)
      await settle(page)
      await placeLineAtEdge()
      await settle(page)
      const geometry = await target.evaluate(el => {
        const list = el.closest('[data-message-list]')!
        const header = el.closest('[data-conversation-thread]')!.querySelector('header.aurora-horizon')!
        const fade = list.querySelector('[data-scroll-fade="top"]')!
        const range = document.createRange()
        range.selectNodeContents(el)
        const hairline = getComputedStyle(header, '::after')
        const dividerTop = header.getBoundingClientRect().bottom - parseFloat(getComputedStyle(header).borderBottomWidth) - parseFloat(hairline.bottom) - parseFloat(hairline.height)
        return { header: header.getBoundingClientRect().toJSON(), list: list.getBoundingClientRect().toJSON(), fade: fade.getBoundingClientRect().toJSON(), line: range.getClientRects()[0].toJSON(), dividerTop }
      })
      expect(geometry.line.top).toBeLessThan(geometry.list.top)
      expect(geometry.line.bottom).toBeGreaterThan(geometry.list.top)
      const clip = { x: Math.ceil(geometry.header.left), y: Math.floor(geometry.header.top), width: Math.floor(geometry.header.right) - Math.ceil(geometry.header.left), height: Math.ceil(geometry.list.top - geometry.header.top) + 33 }
      const options = { clip, animations: 'disabled' as const, caret: 'hide' as const }
      const visiblePath = testInfo.outputPath('header-edge.png')
      const visible = await page.screenshot({ ...options, path: visiblePath })
      const hidden = await page.screenshot({ ...options, path: testInfo.outputPath('header-edge-hidden.png'), style: `${targetSelector} { visibility: hidden !important; }` })
      const rows = await compare(page, visible, hidden)
      const withoutFade = await page.screenshot({ ...options, style: `${targetSelector}, [data-scroll-fade="top"] { visibility: hidden !important; }` })
      const fadeOnlyRows = await compare(page, hidden, withoutFade)
      const first = Math.round((geometry.list.top - clip.y) * entry.scale)
      const fade = Math.round((geometry.fade.top - clip.y) * entry.scale)
      const divider = Math.floor((geometry.dividerTop - clip.y) * entry.scale)
      const dividerAndGap = Math.max(...rows.slice(divider, first))
      const dividerCovered = Math.max(...fadeOnlyRows.slice(divider, first))
      const restoredInk = Math.max(...rows.slice(first + 3, first + Math.round(16 * entry.scale)))
      await testInfo.attach('header-edge', { path: visiblePath, contentType: 'image/png' })
      const readingPath = testInfo.outputPath('pixel-reading.json')
      await writeFile(readingPath, JSON.stringify({ geometry, first, fade, dividerAndGap, dividerCovered, restoredInk, rows }))
      await testInfo.attach('pixel-reading', { path: readingPath, contentType: 'application/json' })
      expect(restoredInk, 'message glyphs must paint farther down').toBeGreaterThanOrEqual(60)
      expect(dividerAndGap, 'text must not change divider or gap pixels').toBe(0)
      expect(dividerCovered, 'fade must not cover the divider or gap').toBe(0)
      expect(fade, 'fade starts at the first list row').toBe(first)
      {
        // Fault injection stays screenshot-only: it does not establish the original defect's cause.
        const startLate = '[data-scroll-fade="top"] { transform: translateY(1px) !important; }'
        const controlPath = testInfo.outputPath('one-pixel-control.png')
        const control = await page.screenshot({ ...options, path: controlPath, style: startLate })
        const controlHidden = await page.screenshot({ ...options, style: `${startLate} ${targetSelector} { visibility: hidden !important; }` })
        const controlRows = await compare(page, control, controlHidden)
        await testInfo.attach('one-pixel-control', { path: controlPath, contentType: 'image/png' })
        const controlReadingPath = testInfo.outputPath('control-reading.json')
        // Fractional clipping can leave the nominal first row empty; calibrate against painted ink.
        const edge = controlRows.findIndex((delta, index) => index >= first && delta > 25)
        expect(edge, 'one-pixel control must expose ink at the clipping edge').toBeGreaterThanOrEqual(first)
        expect(edge, 'calibrated ink must stay within the first CSS pixel of the edge').toBeLessThanOrEqual(first + Math.ceil(entry.scale))
        const oldGradient = '[data-scroll-fade="top"] { background: linear-gradient(to top, transparent, var(--fluux-chat-bg)) !important; }'
        const oldVisible = await page.screenshot({ ...options, style: oldGradient })
        const oldHidden = await page.screenshot({ ...options, style: `${oldGradient} ${targetSelector} { visibility: hidden !important; }` })
        const oldRows = await compare(page, oldVisible, oldHidden)
        await writeFile(controlReadingPath, JSON.stringify({ firstRow: controlRows[first], edge, control: controlRows[edge], corrected: rows[edge], oldGradient: oldRows[edge], limit: 25 }))
        await testInfo.attach('control-reading', { path: controlReadingPath, contentType: 'application/json' })
        expect(controlRows[edge], 'one-pixel fade gap must expose text').toBeGreaterThan(25)
        expect(rows[edge], 'the calibrated edge must be darker than the old gradient').toBeLessThan(oldRows[edge])
      }
      expect(rows[first], 'the very first list pixel row must be fully covered').toBe(0)
    } finally {
      await page.close()
    }
  })
}
