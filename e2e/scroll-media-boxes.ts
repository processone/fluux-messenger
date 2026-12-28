/**
 * Image rows must not move the content the reader is looking at while they load.
 *
 * Intent (FLM-222: "as the rows resize to load images, the scrolling can appear choppy"):
 * wheeling up through a room of image messages, no frame may move the row at the viewport
 * centre by 1px or more other than through the reader's own scroll or an app scroll write.
 *
 *   jump(frame) = delta(content offset of the row at the viewport centre) - sum(app scroll writes)
 *
 * Runs per frame, unlike invariant-11 in scroll-reading.ts which only checks the settled position.
 */
import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootDemo } from './harness/demoBoot'
import { activateChat, CLEAR_OF_BOTTOM_PX, getScrollTop, navigateToStressRoom, settle, STRESS_ROOM_JID, wheelAwayFromBottom, wheelUntil } from './harness/scrollHarness'

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/media', import.meta.url))
const FIXTURES = [
  { file: 'portrait-600x800.jpg', width: 600, height: 800 },
  { file: 'landscape-1280x720.jpg', width: 1280, height: 720 },
  { file: 'square-800x800.jpg', width: 800, height: 800 },
  { file: 'wide-1280x400.jpg', width: 1280, height: 400 },
]
const MEDIA_HOST = 'https://upload.media-boxes.test'

type Mode = 'images-with-size' | 'images-without-size' | 'text-only'

async function serveImages(page: Page) {
  const bytes = new Map(FIXTURES.map(f => [f.file, readFileSync(join(FIXTURE_DIR, f.file))]))
  await page.route(`${MEDIA_HOST}/**`, async route => {
    const url = new URL(route.request().url())
    const [, n, file] = url.pathname.split('/')
    // An upload server answers in 120–620 ms, deterministic per message.
    const delay = 120 + ((Number(n) * 97) % 500)
    await new Promise(r => setTimeout(r, delay))
    await route.fulfill({
      status: 200,
      body: bytes.get(file)!,
      headers: { 'content-type': 'image/jpeg', 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
    })
  })
}

async function seedRoom(page: Page, mode: Mode) {
  await page.evaluate(({ jid, mode, fixtures, host }) => {
    const scope = window as unknown as {
      __roomStore: { getState: () => any }
      __settingsStore: { getState: () => any }
    }
    scope.__settingsStore.getState().setMediaAutoDownload('always')
    const rs = scope.__roomStore.getState()
    const oldest = rs.messages.get(jid)?.[0]
    if (!oldest) throw new Error('stress room not seeded')
    const count = 160
    const base = oldest.timestamp.getTime()
    const batch = Array.from({ length: count }, (_, k) => {
      const nick = `U0_${k % 6}`
      const isImage = mode !== 'text-only' && k % 2 === 0
      const f = fixtures[k % fixtures.length]
      const url = `${host}/${k}/${f.file}`
      const msg: Record<string, unknown> = {
        type: 'groupchat',
        timestamp: new Date(base - (count - k) * 60_000),
        id: `${jid}::media-${k}`,
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: `${jid}/${nick}`,
        nick,
        body: isImage ? url : (k % 3 === 0 ? `message ${k}: a longer line of text that wraps onto a second line so rows vary in height like a real room does.` : `message ${k}`),
        isOutgoing: false,
        roomJid: jid,
      }
      if (isImage) {
        msg.attachment = {
          url, name: f.file, size: 80_000, mediaType: 'image/jpeg',
          ...(mode === 'images-with-size' ? { width: f.width, height: f.height } : {}),
        }
      }
      return msg
    })
    rs.mergeRoomMAMMessages(jid, batch, { first: batch[0].id, last: batch[batch.length - 1].id, count }, false, 'backward')
  }, { jid: STRESS_ROOM_JID, mode, fixtures: FIXTURES, host: MEDIA_HOST })
}

async function installRecorder(page: Page) {
  await page.evaluate(() => {
    const s = document.querySelector('[data-message-list]') as HTMLElement
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
    const read = () => desc.get!.call(s) as number
    const rec = {
      on: false, phase: '', frames: [] as unknown[], writes: [] as unknown[], wheel: [] as unknown[],
      pending: 0, pendingWrites: [] as string[], pendingRecords: [] as unknown[],
    }
    ;(window as any).__mediaScroll = rec
    // `req` is the position the app asked for, `after` the browser's read-back.
    const note = (kind: string, before: number, req: number) => {
      const after = read()
      if (!rec.on) return
      rec.pending += after - before
      rec.pendingWrites.push(`${kind}:${(after - before).toFixed(1)}`)
      const record = { t: performance.now(), kind, req, before, after, max: s.scrollHeight - s.clientHeight, phase: rec.phase }
      rec.pendingRecords.push(record)
      rec.writes.push(record)
    }
    Object.defineProperty(s, 'scrollTop', {
      configurable: true,
      get() { return read() },
      set(v: number) { const b = read(); desc.set!.call(s, v); note('scrollTop', b, v) },
    })
    for (const m of ['scrollTo', 'scrollBy', 'scroll'] as const) {
      const orig = (s as any)[m].bind(s)
      ;(s as any)[m] = (...args: any[]) => {
        const b = read()
        const top = typeof args[0] === 'object' ? args[0]?.top : args[1]
        orig(...args)
        note(m, b, m === 'scrollBy' ? b + (top ?? 0) : top)
      }
    }
    s.addEventListener('wheel', e => { if (rec.on) rec.wheel.push({ t: performance.now(), dy: e.deltaY, phase: rec.phase }) }, { passive: true, capture: true })
    const sample = (ts: number) => {
      if (rec.on) {
        const sr = s.getBoundingClientRect()
        const st = read()
        const rows: unknown[] = []
        for (const el of Array.from(s.querySelectorAll('[data-index]')) as HTMLElement[]) {
          const msg = el.querySelector('[data-message-id]') as HTMLElement | null
          const r = el.getBoundingClientRect()
          const img = el.querySelector('img.object-contain') as HTMLImageElement | null
          const state = el.querySelector('.animate-spin') ? 'spinner'
            : img ? (img.complete && img.naturalWidth > 0 ? 'decoded' : 'img-pending')
            : msg?.dataset.messageId?.includes('::media-') && Number(msg.dataset.messageId.split('media-')[1]) % 2 === 0 ? 'other' : 'text'
          rows.push([msg?.dataset.messageId ?? `idx${el.dataset.index}`, +(r.top - sr.top + st).toFixed(2), +r.height.toFixed(2), state])
        }
        rec.frames.push({ ts, st, h: s.clientHeight, comp: rec.pending, writes: rec.pendingWrites, records: rec.pendingRecords, phase: rec.phase, rows })
        rec.pending = 0
        rec.pendingWrites = []
        rec.pendingRecords = []
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
}

// Grows the nearest rendered row above the reader and returns the reader row and the grown row.
async function growAboveReader(page: Page, px: number) {
  return page.evaluate((px) => {
    const s = document.querySelector('[data-message-list]') as HTMLElement
    const sr = s.getBoundingClientRect()
    const rows = Array.from(s.querySelectorAll('[data-index]')) as HTMLElement[]
    const inView = rows.filter(el => { const r = el.getBoundingClientRect(); return r.top >= sr.top + 20 && r.bottom <= sr.bottom - 20 })
    const above = rows.filter(el => el.getBoundingClientRect().bottom <= sr.top)
    const anchor = inView[0]
    const grow = above[above.length - 1]
    if (!anchor || !grow) throw new Error('no reader row or no row above the viewport')
    const anchorBefore = anchor.getBoundingClientRect().top - sr.top
    const scrollTopBefore = s.scrollTop
    grow.style.height = `${grow.getBoundingClientRect().height + px}px`
    const resizeAt = performance.now()
    ;(window as any).__mediaScroll.resizeAt = resizeAt
    return { anchorIndex: anchor.dataset.index!, anchorBefore, scrollTopBefore, growIndex: grow.dataset.index!, resizeAt }
  }, px)
}

// Starts a wheel burst the page itself drives: a wheel event on the list every 20 ms until stopWheelBurst.
// A trusted Playwright wheel call can take about 200 ms on the Linux CI WebKit runner, longer than the
// 150 ms hold, so a burst of those calls cannot keep the hold live. Synthetic wheel events reach the same
// listener; their default is cancelled so the reader row moves only by what the test does.
async function startWheelBurst(page: Page, phase: string) {
  await page.evaluate((phase) => {
    const r = (window as any).__mediaScroll
    const s = document.querySelector('[data-message-list]') as HTMLElement
    r.phase = phase
    r.on = true
    if (!r.blockDefault) {
      // WebKit scrolls for a synthetic wheel event too, so the page's own events are cancelled here.
      r.blockDefault = true
      s.addEventListener('wheel', e => { if (!e.isTrusted) e.preventDefault() }, { capture: true, passive: false })
    }
    const wheel = () => s.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true, cancelable: true }))
    // The first event is sent now, so the hold is live before the caller makes the resize.
    wheel()
    r.burst = window.setInterval(wheel, 20)
  }, phase)
}

// The last wheel event is sent here, after the caller has seen the delivery, so the hold runs from a
// wheel event that follows the delivery.
async function stopWheelBurst(page: Page) {
  await page.evaluate(() => {
    const r = (window as any).__mediaScroll
    const s = document.querySelector('[data-message-list]') as HTMLElement
    s.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true, cancelable: true }))
    window.clearInterval(r.burst)
  })
}

async function offsetOf(page: Page, index: string) {
  return page.evaluate((index) => {
    const s = document.querySelector('[data-message-list]') as HTMLElement
    const sr = s.getBoundingClientRect()
    const el = s.querySelector(`[data-index="${index}"]`) as HTMLElement
    return el.getBoundingClientRect().top - sr.top
  }, index)
}

// Records when ResizeObserver delivers each row's entry, for waitForDelivery. Install it before the
// list mounts: the list's observer is created with it.
async function recordResizeDeliveries(page: Page) {
  await page.evaluate(() => {
    const Original = window.ResizeObserver
    const deliveries: { t: number; index: string }[] = []
    ;(window as any).__roDeliveries = deliveries
    window.ResizeObserver = class extends Original {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          const t = performance.now()
          for (const entry of entries) {
            const index = (entry.target as HTMLElement).dataset.index
            if (index !== undefined) deliveries.push({ t, index })
          }
          callback(entries, observer)
        })
      }
    }
  })
}

// Waits until ResizeObserver has delivered the grown row's entry after the resize.
async function waitForDelivery(page: Page, index: string, after: number) {
  await page.waitForFunction(({ index, after }) => (window as any).__roDeliveries.some((d: any) => d.index === index && d.t > after),
    { index, after })
}

async function wheelPass(page: Page, phase: string, direction: -1 | 1, isWebKit: boolean) {
  await page.evaluate(p => { const r = (window as any).__mediaScroll; r.phase = p; r.on = true }, phase)
  // Playwright's WebKit wheel command already waits for an animation frame.
  // Give the cold pass more 40px reading steps so image loads overlap with scrolling.
  const steps = !isWebKit ? 150 : phase === 'up-cold' ? 120 : 90
  let wheelMs = 0
  let stepWaitMs = 0
  for (let i = 0; i < steps; i++) {
    const wheelStarted = performance.now()
    await page.mouse.wheel(0, direction * 40)
    wheelMs += performance.now() - wheelStarted
    if (!isWebKit) {
      const waitStarted = performance.now()
      await page.waitForTimeout(16)
      stepWaitMs += performance.now() - waitStarted
    }
  }
  await page.waitForTimeout(400)
  await page.evaluate(() => { (window as any).__mediaScroll.on = false })
  return { wheelCalls: steps, wheelMs, stepWaitCalls: isWebKit ? 0 : steps, stepWaitMs }
}

interface Jump { writes: string[]; st: number[]; phase: string; frame: number; jump: number; tracked: string; resized: string[] }

// A frame with app scroll writes: how far layout moved the tracked row in content, beside how far the
// writes moved the list (the sum of each write's read-back minus its start, so the reader's own wheel
// scroll between writes is left out). `req` is what the app asked for and `readBack` where the browser
// put each write. Out of range, the browser clamps a write. Whether each write lands on the nearest
// pixel is the sub-pixel test's to prove; here a frame shows how far its writes missed the layout shift.
interface Correction { t: number; phase: string; frame: number; layoutShiftPx: number; writtenPx: number; missPx: number; req: number[]; readBack: number[]; inRange: boolean }

function analyse(frames: any[]) {
  const jumps: Jump[] = []
  const corrections: Correction[] = []
  const byPhase: Record<string, { frames: number; jumps1: number; jumps4: number; max: number; sumAbs: number; userPx: number; longFrames: number; intervals: number[]; tracked: number; decodesAbove: number; scrolled: number }> = {}
  for (let k = 1; k < frames.length; k++) {
    const a = frames[k - 1], b = frames[k]
    if (a.phase !== b.phase) continue
    const ph = (byPhase[b.phase] ??= { frames: 0, jumps1: 0, jumps4: 0, max: 0, sumAbs: 0, userPx: 0, longFrames: 0, intervals: [], tracked: 0, decodesAbove: 0, scrolled: 0 })
    ph.frames++
    const dt = b.ts - a.ts
    ph.intervals.push(dt)
    if (dt > 34) ph.longFrames++
    const prev = new Map<string, any[]>(a.rows.map((r: any[]) => [r[0], r]))
    // Row whose top is nearest the viewport centre in the earlier frame, mounted in both frames.
    let best: any[] | null = null, bestDist = Infinity
    for (const r of b.rows) {
      const p = prev.get(r[0])
      if (!p) continue
      const vTop = p[1] - a.st
      if (vTop < 0 || vTop > a.h) continue
      const d = Math.abs(vTop - a.h / 2)
      if (d < bestDist) { bestDist = d; best = r }
    }
    ph.userPx += Math.abs(b.st - a.st - b.comp)
    ph.scrolled += Math.abs(b.st - a.st)
    // A row above the viewport that went from loading to decoded in this frame.
    for (const r of b.rows) {
      const q = prev.get(r[0])
      if (q && q[3] !== 'decoded' && r[3] === 'decoded' && r[1] + r[2] < b.st) ph.decodesAbove++
    }
    if (!best) continue
    ph.tracked++
    const p = prev.get(best[0])!
    const jump = (best[1] - p[1]) - b.comp
    if (b.records.length) {
      corrections.push({
        t: +b.records[0].t.toFixed(1), phase: b.phase, frame: k, layoutShiftPx: +(best[1] - p[1]).toFixed(4), writtenPx: +b.comp.toFixed(4),
        missPx: +jump.toFixed(4), req: b.records.map((w: any) => w.req), readBack: b.records.map((w: any) => w.after),
        inRange: b.records.every((w: any) => w.req >= 0 && w.req <= w.max),
      })
    }
    if (Math.abs(jump) >= 1) {
      ph.jumps1++
      const resized: string[] = []
      for (const r of b.rows) {
        const q = prev.get(r[0])
        if (q && Math.abs(r[2] - q[2]) >= 0.5) resized.push(`${r[0].split('::').pop()} ${q[3]}→${r[3]} ${(r[2] - q[2]).toFixed(1)}px ${r[1] < best[1] ? 'above' : 'below'}`)
      }
      for (const r of b.rows) if (!prev.has(r[0])) resized.push(`mounted ${r[0].split('::').pop()} ${r[3]} h=${r[2]} ${r[1] < best[1] ? 'above' : 'below'}`)
      const nowIds = new Set(b.rows.map((r: any[]) => r[0]))
      for (const r of a.rows) if (!nowIds.has(r[0])) resized.push(`unmounted ${r[0].split('::').pop()} ${r[3]} h=${r[2]} ${r[1] < best[1] ? 'above' : 'below'}`)
      jumps.push({ writes: b.writes, st: [a.st, b.st], phase: b.phase, frame: k, jump: +jump.toFixed(1), tracked: best[0].split('::').pop(), resized })
    }
    if (Math.abs(jump) >= 4) ph.jumps4++
    ph.max = Math.max(ph.max, Math.abs(jump))
    ph.sumAbs += Math.abs(jump)
  }
  const summary = Object.fromEntries(Object.entries(byPhase).map(([k, v]) => {
    const sorted = [...v.intervals].sort((x, y) => x - y)
    return [k, {
      frames: v.frames, jumpFrames: v.jumps1, jumpFramesOver4px: v.jumps4,
      maxJumpPx: +v.max.toFixed(2), totalJumpPx: +v.sumAbs.toFixed(1), readerScrollPx: Math.round(v.userPx), scrolledPx: Math.round(v.scrolled), trackedFrames: v.tracked, decodesAbove: v.decodesAbove,
      longFrames: v.longFrames, p95FrameMs: +(sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(1),
    }]
  }))
  return { summary, jumps, corrections }
}

for (const mode of ['images-with-size', 'images-without-size', 'text-only'] as Mode[]) {
  test(`scrolling through ${mode} keeps content still on screen`, async ({ page, browserName }, testInfo) => {
    await serveImages(page)
    await bootDemo(page, '/demo.html?tutorial=false&virt=1&stress=rooms:1,messages:40,msgStep:0')
    await seedRoom(page, mode)
    await navigateToStressRoom(page)
    await settle(page)
    await installRecorder(page)
    await page.locator('[data-message-list]').first().hover()
    const isWebKit = browserName === 'webkit'
    const inputTiming = {
      // Cold: images are fetched from the server while the reader scrolls.
      'up-cold': await wheelPass(page, 'up-cold', -1, isWebKit),
      // Warm: revisit rows and remount images from the cache.
      'down-warm': await wheelPass(page, 'down-warm', 1, isWebKit),
      'up-warm': await wheelPass(page, 'up-warm', -1, isWebKit),
    }
    const data = await page.evaluate(() => { const r = (window as any).__mediaScroll; return { frames: r.frames, writes: r.writes, wheel: r.wheel } })
    const { summary, jumps, corrections } = analyse(data.frames)
    const wheelPx = Object.fromEntries(['up-cold', 'down-warm', 'up-warm'].map(p =>
      [p, Math.round(data.wheel.filter((w: any) => w.phase === p).reduce((s: number, w: any) => s + Math.abs(w.dy), 0))]))
    const report = { browserName, mode, summary, wheelPx, inputTiming, writes: data.writes.length, jumps: jumps.slice(0, 80), corrections }
    await testInfo.attach('media-report', { body: JSON.stringify(report, null, 1), contentType: 'application/json' })
    // The list must actually have moved and been tracked, or a still page would pass.
    for (const phase of ['up-cold', 'down-warm', 'up-warm']) {
      expect(summary[phase].scrolledPx, `${phase}: list did not move`).toBeGreaterThan(3000)
      expect(summary[phase].trackedFrames, `${phase}: no frames tracked`).toBeGreaterThan(50)
    }
    // Image modes must really exercise the bug: images decode above the viewport while the
    // reader scrolls up for the first time.
    if (mode !== 'text-only') {
      expect(summary['up-cold'].decodesAbove, 'no image decoded above the viewport during up-cold').toBeGreaterThan(0)
    }
    // These unsized fixtures fill the default 4:3 box. A shrink of even 1/64 px
    // can cause a whole-pixel scroll correction on WebKit, depending on wheel timing.
    if (mode === 'images-without-size') {
      const reserved = new Map<string, number>()
      const shifts = new Map<string, { before: number; after: number }>()
      let checked = 0
      for (const frame of data.frames) {
        for (const [id, , height, state] of frame.rows) {
          if (state === 'spinner' || state === 'img-pending') reserved.set(id, height)
          const before = reserved.get(id)
          if (state !== 'decoded' || before === undefined) continue
          checked++
          if (height !== before) shifts.set(id, { before, after: height })
        }
      }
      expect(checked, 'no unsized image observed before and after decode').toBeGreaterThan(0)
      expect(shifts, 'unsized image rows changed height on decode').toEqual(new Map())
    }
    // No frame moves the content the reader is looking at by 1px or more other than through
    // their own scroll.
    for (const phase of Object.keys(summary)) {
      expect(summary[phase].maxJumpPx, `${phase}: content jumped on screen while the reader scrolled: ${JSON.stringify(jumps.filter(j => j.phase === phase).slice(0, 4))}`).toBeLessThan(1)
    }
  })
}

// The WebKit wheel hold (virtual-core's `_wheelTimer`) keeps a compensation for a row above the reader
// pending while wheel input is live, and writes it once 150 ms pass without a wheel event. So after a
// downward wheel burst that grows a row above the reader, the resize must be delivered while the hold is
// live, no compensation may be written before the wheel settles, exactly one may land after it, and the
// reader's row must stay in place. A jump to the newest message clicked inside that hold must flush the
// held correction as the first write of the click, before its navigation write, rather than leave it to
// the quiet timer, and must land at the bottom. The adapter test covers which write the receipt settles on.
test('a row resized above the viewport during a WebKit wheel burst is compensated once the wheel settles, and a jump to the newest message lands at the bottom', async ({ page, browserName }, testInfo) => {
  test.skip(browserName !== 'webkit', 'the WebKit wheel hold does not run in Chromium')
  const HOLD_MS = 150
  const RESIZE_PX = 160
  await serveImages(page)
  await bootDemo(page, '/demo.html?tutorial=false&virt=1&stress=rooms:1,messages:40,msgStep:0')
  await recordResizeDeliveries(page)
  await seedRoom(page, 'text-only')
  await navigateToStressRoom(page)
  await settle(page)
  await installRecorder(page)
  await page.locator('[data-message-list]').first().hover()
  await wheelPass(page, 'warm', -1, true)
  await settle(page)

  // Part 1: the resize is delivered while the wheel is live. The correction must wait for quiet.
  await startWheelBurst(page, 'burst')
  const part1 = await growAboveReader(page, RESIZE_PX)
  await waitForDelivery(page, part1.growIndex, part1.resizeAt)
  await stopWheelBurst(page)
  await page.waitForTimeout(400)
  const anchorQuiet = await offsetOf(page, part1.anchorIndex)
  const part1Log = await page.evaluate(() => {
    const r = (window as any).__mediaScroll
    r.on = false
    const wheels = r.wheel.filter((w: any) => w.phase === 'burst').map((w: any) => w.t)
    return {
      lastWheel: Math.max(...wheels),
      writes: r.writes.map((w: any) => ({ t: w.t, delta: w.after - w.before })),
      deliveries: (window as any).__roDeliveries,
    }
  })
  const deliveredAt = part1Log.deliveries.find((d: any) => d.index === part1.growIndex && d.t > part1.resizeAt)!.t
  const quietAt = part1Log.lastWheel + HOLD_MS
  const compensations = part1Log.writes.filter((w: any) => w.t > part1.resizeAt && Math.abs(w.delta - RESIZE_PX) <= 2)
  const beforeQuiet = compensations.filter((w: any) => w.t < quietAt)
  const afterQuiet = compensations.filter((w: any) => w.t >= quietAt)
  await testInfo.attach('wheel-hold-part1', { body: JSON.stringify({ deliveredAt, lastWheel: part1Log.lastWheel, quietAt, anchorBefore: part1.anchorBefore, anchorQuiet, compensations }, null, 1), contentType: 'application/json' })
  expect(deliveredAt, 'the resize was not delivered inside the wheel hold').toBeLessThan(quietAt)
  expect(beforeQuiet, 'a compensation was written before the wheel settled').toEqual([])
  expect(afterQuiet.length, 'the held compensation did not land exactly once after the wheel settled').toBe(1)
  expect(Math.abs(anchorQuiet - part1.anchorBefore), 'the reader row moved after the wheel settled').toBeLessThan(1)

  // Part 2: the jump to the newest message, clicked inside a live hold, finds the correction unwritten.
  await page.evaluate(() => { const r = (window as any).__mediaScroll; r.on = false })
  await startWheelBurst(page, 'jump')
  const part2 = await growAboveReader(page, RESIZE_PX)
  await waitForDelivery(page, part2.growIndex, part2.resizeAt)
  // One synthetic wheel event and the click run in the same browser call. The wheel renews the hold
  // synchronously, so the click starts inside it, and every scroll write the click makes is recorded.
  const jump = await page.evaluate(({ resizeAt, delta }) => {
    const r = (window as any).__mediaScroll
    const s = document.querySelector('[data-message-list]') as HTMLElement
    s.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true, cancelable: true }))
    window.clearInterval(r.burst)
    const lastWheel = Math.max(...r.wheel.filter((w: any) => w.phase === 'jump').map((w: any) => w.t))
    const clickAt = performance.now()
    const writtenBeforeClick = r.writes.filter((w: any) => w.t > resizeAt && w.t < clickAt && Math.abs(w.after - w.before - delta) <= 2).length
    const first = r.writes.length
    const fab = document.querySelector('[data-fab="scroll-to-bottom"]') as HTMLElement
    fab.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    const during = r.writes.slice(first).map((w: any) => ({ kind: w.kind, delta: w.after - w.before, after: w.after }))
    return { clickAt, sinceWheel: clickAt - lastWheel, writtenBeforeClick, during }
  }, { resizeAt: part2.resizeAt, delta: RESIZE_PX })
  expect(jump.writtenBeforeClick, 'the correction was written before the jump started').toBe(0)
  expect(jump.sinceWheel, 'the jump did not start inside the wheel hold').toBeLessThan(HOLD_MS)
  // The library flushes the held correction before it writes the jump, so the correction is the first
  // write the click makes, and the navigation write follows it.
  expect(jump.during.length, 'the click made no navigation write').toBeGreaterThanOrEqual(2)
  expect(Math.abs(jump.during[0].delta - RESIZE_PX), 'the first write from the click was not the held correction').toBeLessThanOrEqual(2)
  await page.waitForTimeout(400)
  const correctionWrites = await page.evaluate(({ clickAt, delta }) => (window as any).__mediaScroll.writes
    .filter((w: any) => w.t > clickAt && Math.abs(w.after - w.before - delta) <= 2).length, { clickAt: jump.clickAt, delta: RESIZE_PX })
  expect(correctionWrites, 'the held correction was written more than once after the jump').toBe(1)
  const landedAt = await getScrollTop(page)
  const bottom = await page.evaluate(() => {
    const s = document.querySelector('[data-message-list]') as HTMLElement
    return s.scrollHeight - s.clientHeight
  })
  await page.evaluate(() => { (window as any).__mediaScroll.on = false })
  await testInfo.attach('wheel-hold-part2', { body: JSON.stringify({ bottom, landedAt, jump }, null, 1), contentType: 'application/json' })
  expect(Math.abs(landedAt - bottom), 'the jump to the newest message did not land at the bottom').toBeLessThan(1)
})

// A step stays well inside the 12 rows (864 px of this room's 72 px rows) the list renders beyond each
// edge of the viewport, so no row is skipped; the margin is how far past the reading position the pass goes.
const MEASURE_STEP_PX = 200
const MEASURE_MARGIN_PX = 400

// Rows keep fractional heights, so the list's corrections are fractional too, and WebKit truncates a
// fractional scroll write toward zero: the 1 px jumps the unsized-image test above saw on Ubuntu WebKit
// came from a held correction of about -1/64 px landing a whole pixel low as the wheel settled. Here a
// row above the reader shrinks, then grows, by three quarters of a pixel, at rest and inside a WebKit
// wheel burst. The list must write each correction, at rest once the resize is delivered and in a burst
// only once the wheel has been quiet for 150 ms, and the browser must read back the whole pixel nearest
// the position that keeps the reader's row in place, a pixel away. A missing correction misses it by
// three quarters of a pixel, and so does truncating the growth or rounding up the shrink. Nor may any
// frame move the reader's row half a pixel.
for (const when of ['at rest', 'once a WebKit wheel burst settles'] as const) {
  test(`a sub-pixel resize above the reader is corrected to the nearest pixel ${when}`, async ({ page, browserName }, testInfo) => {
    test.skip(when !== 'at rest' && browserName !== 'webkit', 'the WebKit wheel hold does not run in Chromium')
    const HOLD_MS = 150
    const burst = when !== 'at rest'
    await bootDemo(page, '/demo.html?tutorial=false&virt=1&stress=rooms:1,messages:40,msgStep:0')
    await recordResizeDeliveries(page)
    await seedRoom(page, 'text-only')
    await navigateToStressRoom(page)
    await settle(page)
    await installRecorder(page)
    // Every row near the reader is measured before the resize. A one-pixel correction can bring a row
    // into the rendered range, and a row mounted for the first time swaps its estimated height for its
    // measured one, which the list corrects too (22 px on Ubuntu WebKit), so the reader's row would move
    // by more than the resize. The pass goes past the reading position and back, so the rows above it
    // are measured as well as those below.
    // A position read can lag the last wheel step, so the pass down may take one step more than its
    // stop: it stops a margin above the reading position's clearance from the bottom.
    await wheelAwayFromBottom(page, CLEAR_OF_BOTTOM_PX + 3 * MEASURE_MARGIN_PX, -MEASURE_STEP_PX)
    await wheelUntil(page, MEASURE_STEP_PX, () => page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement
      return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight)
    }), distance => distance < CLEAR_OF_BOTTOM_PX + 2 * MEASURE_MARGIN_PX)
    await settle(page)

    for (const px of [-0.75, 0.75]) {
      const phase = `${burst ? 'burst' : 'rest'} ${px}`
      if (burst) await startWheelBurst(page, phase)
      else await page.evaluate(p => { const r = (window as any).__mediaScroll; r.phase = p; r.on = true }, phase)
      // A frame from before the resize, so the frame that shows it is compared with one that does not.
      await page.waitForFunction(p => (window as any).__mediaScroll.frames.some((f: any) => f.phase === p), phase)
      const resized = await growAboveReader(page, px)
      await waitForDelivery(page, resized.growIndex, resized.resizeAt)
      if (burst) await stopWheelBurst(page)
      const timing = await page.evaluate(({ phase, index, resizeAt }) => {
        const wheels = (window as any).__mediaScroll.wheel.filter((w: any) => w.phase === phase).map((w: any) => w.t)
        const deliveredAt = (window as any).__roDeliveries.find((d: any) => d.index === index && d.t > resizeAt).t
        return { deliveredAt, lastWheel: wheels.length ? Math.max(...wheels) : null }
      }, { phase, index: resized.growIndex, resizeAt: resized.resizeAt })
      const writableAt = burst ? timing.lastWheel! + HOLD_MS : timing.deliveredAt
      await expect.poll(() => page.evaluate(after => (window as any).__mediaScroll.writes.some((w: any) => w.t >= after), writableAt),
        { message: 'no correction was written after the resize' }).toBe(true)
      await settle(page)
      const after = await page.evaluate(({ phase, index }) => {
        const r = (window as any).__mediaScroll
        r.on = false
        const s = document.querySelector('[data-message-list]') as HTMLElement
        const anchor = s.querySelector(`[data-index="${index}"]`) as HTMLElement
        return {
          anchorTop: anchor.getBoundingClientRect().top - s.getBoundingClientRect().top,
          scrollTop: s.scrollTop,
          writes: r.writes.filter((w: any) => w.phase === phase),
          frames: r.frames.filter((f: any) => f.phase === phase),
        }
      }, { phase, index: resized.anchorIndex })
      // Where the browser would have to scroll to keep the reader's row where it was, from layout alone.
      const shift = (after.anchorTop + after.scrollTop) - (resized.anchorBefore + resized.scrollTopBefore)
      const target = resized.scrollTopBefore + shift
      const early = after.writes.filter((w: any) => w.t > resized.resizeAt && w.t < writableAt)
      const correction = after.writes.find((w: any) => w.t >= writableAt)
      const { summary } = analyse(after.frames)
      const reading = { px, phase, ...timing, resizeAt: resized.resizeAt, writableAt, scrollTopBefore: resized.scrollTopBefore, shift, target, correction, early, finalScrollTop: after.scrollTop, frames: summary[phase] }
      await testInfo.attach(`correction ${phase}`, { body: JSON.stringify(reading, null, 1), contentType: 'application/json' })

      expect(Math.abs(shift - px), 'the resize did not move the reader\'s row by its own size').toBeLessThan(0.05)
      if (burst) {
        expect(timing.deliveredAt, 'the resize was not delivered inside the wheel hold').toBeLessThan(writableAt)
        expect(early, 'a correction was written before the wheel settled').toEqual([])
      }
      expect(Math.abs(correction.after - target), `the correction did not land on the pixel nearest ${target}`).toBeLessThan(0.5)
      expect(after.scrollTop, 'the list moved after the correction').toBe(correction.after)
      expect(summary[phase].trackedFrames, 'no frames tracked').toBeGreaterThan(0)
      expect(summary[phase].maxJumpPx, 'a frame moved the content the reader is looking at').toBeLessThan(0.5)
    }
  })
}

test('inline previews preserve photo limits and fit wide screenshots to the chat', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await bootDemo(page, '/demo.html?tutorial=false')
  for (const [width, height, expectedWidth, expectedHeight] of [
    // Portrait and square photos fit inside the existing 384 × 300 element.
    [600, 800, 384, 300],
    [800, 800, 384, 300],
    [1280, 720, 384, 216],
    [160, 20, 160, 20],
    [821, 86, 640, 67],
  ]) {
    const id = `inline-${width}`
    await page.evaluate(({ width, height, id }) => {
      const scope = window as any
      scope.__demoClient.stopAnimation()
      scope.__settingsStore.getState().setMediaAutoDownload('always')
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const jid = 'emma@fluux.chat'
      scope.__demoClient.emitSDK('chat:message', { message: {
        type: 'chat', id, conversationId: jid, from: jid, body: '', timestamp: new Date(), isOutgoing: false,
        attachment: { url: canvas.toDataURL(), name: id, mediaType: 'image/png', width, height },
      }, isLiveArrival: true })
    }, { width, height, id })
    await activateChat(page, 'emma@fluux.chat')
    const image = page.getByAltText(id)
    await expect(image).toBeVisible()
    await expect(image).toHaveCSS('object-fit', 'contain')
    await image.evaluate((img: HTMLImageElement) => img.decode())
    const box = (await image.boundingBox())!
    expect(box.width).toBeCloseTo(expectedWidth, 0)
    expect(box.height).toBeCloseTo(expectedHeight, 0)
  }

  await page.setViewportSize({ width: 390, height: 844 })
  const strip = page.getByAltText('inline-821')
  await expect(strip).toBeVisible()
  const box = (await strip.boundingBox())!
  expect(box.x + box.width).toBeLessThanOrEqual(390)
  expect(box.height).toBeCloseTo(box.width * 86 / 821, 0)
})
