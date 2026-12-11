import { expect, test } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { roomStore } from '@fluux/sdk/stores'
import { DESIGN_ROOM, LAUNCH_ROOM } from '../apps/fluux/src/demo/showcase/constants'
import { bootDemo } from './harness/demoBoot'

interface Frame {
  rows: Record<string, [top: number, bottom: number]>
  width: number
  height: number
  gap: number
  quote: string | null
  history: string[]
}

type DemoWindow = Window & {
  __demoClient: DemoClient
  __roomStore: typeof roomStore
  __roomReentry: {
    steady: () => Promise<Frame>
    start: () => void
    release: () => void
    held: () => boolean
    stop: () => Frame[]
  }
}

for (const virtualized of [true, false]) {
  // The reported room-reentry bounce also occurred with virtualization disabled.
  test(`returning to a room keeps visible rows still (${virtualized ? 'virtualized' : 'flat'})`, async ({ page }) => {
    await page.setViewportSize({ width: 1270, height: 700 })
    await bootDemo(page, `/demo.html?tutorial=false&scene=showcase&strict=false&virt=${Number(virtualized)}`)
    await page.evaluate(async () => {
      ;(window as unknown as DemoWindow).__demoClient.stopAnimation()
      await document.fonts.ready
    })

    const room = (id: string) => page.locator(`[data-room-jid="${id}"]`).first()
    const launchList = page.locator(`[data-conversation-thread="${LAUNCH_ROOM}"] [data-message-list]`)
    const quote = launchList.locator('.reply-quote-preview')
    await page.locator('[data-nav="rooms"]').click()
    await room(LAUNCH_ROOM).click()
    await expect(quote).toContainText('could you say a few opening words?')

    await page.evaluate(({ roomJid, replyId }) => {
      const demo = window as unknown as DemoWindow
      const replyTo = demo.__roomStore.getState().messages.get(roomJid)?.find(message => message.id === replyId)?.replyTo
      if (!replyTo) throw new Error('The showcase reply is missing its reference')
      const read = (): Frame | null => {
        const list = document.querySelector<HTMLElement>(`[data-conversation-thread="${roomJid}"]:not([inert]) [data-message-list]`)
        if (!list) return null
        const bounds = list.getBoundingClientRect()
        const rows: Frame['rows'] = {}
        for (const row of list.querySelectorAll<HTMLElement>('.message-row[data-message-id]')) {
          const box = row.getBoundingClientRect()
          if (box.height > 0 && box.bottom > bounds.top && box.top < bounds.bottom) {
            rows[row.dataset.messageId!] = [box.top, box.bottom]
          }
        }
        if (!Object.keys(rows).length) return null
        return {
          rows, width: bounds.width, height: bounds.height,
          gap: list.scrollHeight - list.clientHeight - list.scrollTop,
          quote: list.querySelector('.reply-quote-preview')?.textContent ?? null,
          history: demo.__roomStore.getState().messages.get(roomJid)?.map(message => message.id) ?? [],
        }
      }

      const frames: Frame[] = []
      let held: (() => void) | undefined
      let sampling = 0
      const getAll = IDBIndex.prototype.getAll
      demo.__roomReentry = {
        steady: () => new Promise(resolve => {
          let last = ''
          let consecutive = 0
          const tick = () => {
            const frame = read()
            const signature = JSON.stringify(frame)
            consecutive = frame?.quote && Math.abs(frame.gap) <= 1 && signature === last ? consecutive + 1 : 0
            last = signature
            if (frame && consecutive >= 15) resolve(frame)
            else requestAnimationFrame(tick)
          }
          requestAnimationFrame(tick)
        }),
        start: () => {
          IDBIndex.prototype.getAll = function (this: IDBIndex, ...args: Parameters<IDBIndex['getAll']>) {
            const request: ReturnType<IDBIndex['getAll']> = getAll.apply(this, args)
            if (this.name === 'ids' && args[0] === replyTo.id) {
              // Deliver the final client-id read on demand. Holding the real success callback here
              // leaves earlier index probes and the actual IndexedDB result untouched.
              const add = request.addEventListener.bind(request)
              request.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
                if (type !== 'success' || typeof listener !== 'function') return add(type, listener, options)
                add('success', event => { held = () => listener.call(request, event) }, options)
              }
            }
            return request
          }
          const tick = () => {
            const frame = read()
            if (frame) frames.push(frame)
            sampling = requestAnimationFrame(tick)
          }
          sampling = requestAnimationFrame(tick)
        },
        held: () => !!held && frames.some(frame => frame.quote === null),
        release: () => {
          IDBIndex.prototype.getAll = getAll
          held?.()
          held = undefined
        },
        stop: () => {
          cancelAnimationFrame(sampling)
          return frames
        },
      }
    }, { roomJid: LAUNCH_ROOM, replyId: 'showcase-launch-6' })

    const baseline = await page.evaluate(() => (window as unknown as DemoWindow).__roomReentry.steady())
    await room(DESIGN_ROOM).click()
    await expect(page.locator(`[data-conversation-thread="${DESIGN_ROOM}"] [data-message-list]`)).toBeVisible()
    await page.evaluate(() => (window as unknown as DemoWindow).__roomReentry.start())
    await room(LAUNCH_ROOM).click()
    await page.waitForFunction(() => (window as unknown as DemoWindow).__roomReentry.held())
    await page.evaluate(() => (window as unknown as DemoWindow).__roomReentry.release())
    await expect(quote).toHaveText(baseline.quote!)
    const final = await page.evaluate(() => (window as unknown as DemoWindow).__roomReentry.steady())
    const frames = await page.evaluate(() => (window as unknown as DemoWindow).__roomReentry.stop())

    const comparisons = frames.map(({ rows, width, height, history }) => ({
      missing: Object.keys(baseline.rows).filter(id => !rows[id]),
      maxShift: Math.max(0, ...Object.entries(baseline.rows).flatMap(([id, [top, bottom]]) =>
        rows[id] ? [Math.abs(rows[id][0] - top), Math.abs(rows[id][1] - bottom)] : [])),
      width, height, history,
    }))
    expect(Math.max(...comparisons.map(frame => frame.maxShift)), 'maximum visible row movement in CSS pixels').toBeLessThanOrEqual(1)
    for (const frame of comparisons) {
      expect(frame.missing, 'previously visible rows missing on return').toEqual([])
      expect([frame.width, frame.height, frame.history]).toEqual([baseline.width, baseline.height, baseline.history])
    }
    expect(Math.abs(final.gap), 'final gap at the bottom in CSS pixels').toBeLessThanOrEqual(1)
  })
}
