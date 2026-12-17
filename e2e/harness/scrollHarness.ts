import { expect, type Page } from '@playwright/test'
import type { roomStore } from '@fluux/sdk/stores'
import { bootDemo } from './demoBoot'
import { syncEngineGeometry } from './compositorSync'
import { AT_BOTTOM_THRESHOLD } from '../../apps/fluux/src/utils/scrollStateManager'
import { OFFSET_POLL_IDLE_FRAMES } from '../../apps/fluux/src/components/conversation/tanstackMessageVirtualizer'

// ── Constants ─────────────────────────────────────────────────────────────────

/**
 * Enable virtualization after the demo clears localStorage, seed one room with
 * 80 messages to exceed the visible window, and skip the guided tour.
 */
const DEMO_URL = '/demo.html?tutorial=false&virt=1&stress=rooms:1,messages:80,msgStep:0'

/** The stress room JID (stress-0@conference.<domain>). Domain from src/demo/constants.ts. */
export const STRESS_ROOM_JID = 'stress-0@conference.fluux.chat'

export const SETTLE_MS = 700   // time to let scroll + measurement settle after an action
// Frames the message list must hold still before settle() returns. The list treats a scroll as
// over only after OFFSET_POLL_IDLE_FRAMES frames without movement, and a size correction it then
// allows lands a frame or two later.
export const SETTLE_FRAMES = OFFSET_POLL_IDLE_FRAMES + 2
// A list still moving after this long is left for the caller's assertion to judge.
const SETTLE_LIMIT_MS = 10_000
export const FRAME_SAMPLE_MS = 500   // window for scrollTop stability sampling after prepend settle
// Drift tolerance for the virtualizer path: one final ResizeObserver callback can fire
// just after the 60-frame re-assert loop exits and shift getOffsetForMessageId by ~16px
// without the loop being able to catch it. 20px covers this measurement noise while
// still catching real regressions (e.g. oscillations produce 100px+ swings).
export const PREPEND_DRIFT_PX = 20  // acceptable anchor-position drift after prepend (px)
export const LARGE_JUMP_PX = 150     // frame-to-frame jump threshold signalling instability
export const AT_BOTTOM_OK_PX = AT_BOTTOM_THRESHOLD
// Distance-from-bottom a test must reach before it can claim the reader is NOT at the bottom.
// Deliberately several times AT_BOTTOM_OK_PX: engines differ in how much of a wheel gesture they
// apply per scroll event, so a margin this wide is what makes "the reader has left the bottom" an
// engine-independent fact rather than a coin flip on event granularity.
export const CLEAR_OF_BOTTOM_PX = 800

/**
 * Wait out an action before a settled snapshot: at least SETTLE_MS, and until the message list's
 * scroll geometry has held still for SETTLE_FRAMES frames in a row.
 *
 * The list settles in frames, not milliseconds. Linux WebKit painting in software has taken
 * around 500ms per frame for a while after a scroll, so 700ms was fewer frames than the list needs
 * to treat the scroll as over. A test's next step then landed while the list still handled the
 * previous one: growth above a parked reader was treated as growth during an upward scroll, and a
 * new message arrived before the list had finished the reader's wheel scroll. On a fast engine
 * the frames fit inside SETTLE_MS and this waits no longer than before.
 *
 * See syncEngineGeometry in e2e/compositorSync.ts for the synchronization requirement and the
 * timing windows where it must not be used.
 */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(({ ms, frames, limit }) => new Promise<void>((resolve) => {
    const start = performance.now()
    let last: string | null = null
    let still = 0
    const tick = () => {
      const list = document.querySelector('[data-message-list]') as HTMLElement | null
      const geometry = list ? `${list.scrollTop}:${list.scrollHeight}:${list.clientHeight}` : ''
      still = geometry === last ? still + 1 : 0
      last = geometry
      const elapsed = performance.now() - start
      if ((elapsed >= ms && still >= frames) || elapsed >= limit) resolve()
      else requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), { ms: SETTLE_MS, frames: SETTLE_FRAMES, limit: SETTLE_LIMIT_MS })
  await syncEngineGeometry(page)
}

/**
 * Repeat a trusted wheel step until browser geometry proves the intended movement occurred.
 * WebKitGTK may apply a large synthetic wheel delta in smaller compositor increments, so tests
 * that need a reading position must wait for that position instead of assuming one event reached it.
 */
export async function wheelUntil(
  page: Page,
  deltaY: number,
  read: () => Promise<number>,
  reached: (value: number) => boolean,
  { timeoutMs = 20_000, intervalMs = 100, message = 'wheel movement did not reach the required position', positionPointer = true } = {},
): Promise<number> {
  const scroller = page.locator('[data-message-list]').first()
  // A caller exercising a deliberate row hover must keep that pointer target through the wheel.
  if (positionPointer) await scroller.hover()
  const deadline = Date.now() + timeoutMs
  let value = await read()
  while (!reached(value)) {
    if (Date.now() >= deadline) throw new Error(`${message}: last value ${value}`)
    await page.mouse.wheel(0, deltaY)
    await page.waitForTimeout(intervalMs)
    value = await read()
  }
  return value
}

export async function wheelAwayFromBottom(
  page: Page,
  minimumDistance: number,
  deltaY = -1200,
): Promise<number> {
  return wheelUntil(
    page,
    deltaY,
    () => page.evaluate(() => {
      const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
      return scroller
        ? Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight)
        : -1
    }),
    distance => distance > minimumDistance,
    { message: `wheel input did not move the reader more than ${minimumDistance}px from the bottom` },
  )
}

export interface TargetHighlightReading {
  messageId: string
  at: number
  visible: boolean
  top: number
  bottom: number
}

/** Capture a newly applied target flash even when a loaded consumer resumes after it expires. */
export async function captureTargetHighlight(
  page: Page,
  messageId: string,
  navigate: () => Promise<void>,
): Promise<TargetHighlightReading> {
  await page.evaluate(id => {
    const scope = window as unknown as {
      __targetHighlightCapture?: { observer: MutationObserver; reading: TargetHighlightReading | null }
    }
    const capture: NonNullable<typeof scope.__targetHighlightCapture> = {
      reading: null,
      observer: new MutationObserver(records => {
        for (const record of records) {
          const row = record.target
          if (!(row instanceof HTMLElement) || !row.matches('.message-row') ||
            row.dataset.messageId !== id || !row.classList.contains('message-highlight') ||
            record.oldValue?.split(/\s+/).includes('message-highlight')) continue
          const bounds = row.getBoundingClientRect()
          const list = row.closest('[data-message-list]')?.getBoundingClientRect()
          capture.reading = { messageId: id, at: performance.now(),
            visible: bounds.width > 0 && bounds.height > 0 && !!list && bounds.bottom > list.top && bounds.top < list.bottom,
            top: bounds.top, bottom: bounds.bottom }
        }
      }),
    }
    scope.__targetHighlightCapture?.observer.disconnect()
    scope.__targetHighlightCapture = capture
    capture.observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true })
  }, messageId)
  try {
    await navigate()
    // Target convergence counts rendered frames. Keep the journey's existing deadline rather than
    // imposing a shorter wall-clock deadline while a loaded engine is still converging.
    await page.waitForFunction(() => (window as unknown as {
      __targetHighlightCapture?: { reading: TargetHighlightReading | null }
    }).__targetHighlightCapture?.reading != null, undefined, { timeout: 0 })
    const reading = await page.evaluate(() => (window as unknown as {
      __targetHighlightCapture: { reading: TargetHighlightReading }
    }).__targetHighlightCapture.reading)
    expect(reading.messageId).toBe(messageId)
    expect(reading.visible, 'the requested message must be visible when its completion highlight is applied').toBe(true)
    return reading
  } finally {
    await page.evaluate(() => {
      const scope = window as unknown as { __targetHighlightCapture?: { observer: MutationObserver } }
      scope.__targetHighlightCapture?.observer.disconnect()
      delete scope.__targetHighlightCapture
    })
  }
}

// ── Shared setup ─────────────────────────────────────────────────────────────

/** Load demo, wait for demo to be fully ready (sidebar + stores populated). */
export async function loadDemo(page: Page, mode?: 'backfill'): Promise<void> {
  await bootDemo(page, mode ? `${DEMO_URL},mode:${mode}` : DEMO_URL)
  await page.evaluate(() => {
    ;(
      window as Window & {
        __fluuxScrollShadow?: (reset?: boolean) => unknown
      }
    ).__fluuxScrollShadow?.(true)
  })
}

export async function assertScrollShadow({ page }: { page: Page }): Promise<void> {
  if (page.isClosed()) return
  const shadow = await page.evaluate(() => {
    return (
      window as Window & {
        __fluuxScrollShadow?: () => {
          divergenceCount: number
          divergences: unknown[]
          instrumentationErrorCount: number
          instrumentationErrors: unknown[]
        }
      }
    ).__fluuxScrollShadow?.()
  })
  expect(shadow, 'scroll shadow diagnostics must be installed').toBeDefined()
  expect(
    shadow?.divergenceCount,
    `scroll shadow divergences: ${JSON.stringify(shadow?.divergences ?? [])}`,
  ).toBe(0)
  expect(
    shadow?.instrumentationErrorCount,
    `scroll shadow instrumentation errors: ${JSON.stringify(shadow?.instrumentationErrors ?? [])}`,
  ).toBe(0)
}

/**
 * Publish room activation and its route in the same task, as activateChat does. Awaiting
 * hydration on the old Messages route lets a delayed URL sync cancel the pending room,
 * leaving the helper waiting for an activation that no longer owns the store.
 *
 * Use the test's budget for convergence under load, and require rendered messages from the
 * requested room: an old chat's rows do not prove that React has shown the room yet.
 * Other room fixtures can supply their destination instead of the default stress room.
 */
export async function navigateToStressRoom(page: Page, virtualized = true, roomJid = STRESS_ROOM_JID): Promise<void> {
  await page.evaluate((jid) => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    void store.getState().activateRoom(jid)
    window.location.hash = '#/rooms/' + encodeURIComponent(jid)
  }, roomJid)

  await page.waitForFunction(({ jid, virtualized }) => {
    const state = (window as unknown as { __roomStore: typeof roomStore }).__roomStore.getState()
    if (state.activeRoomJid !== jid || state.activationPending ||
      window.location.hash !== '#/rooms/' + encodeURIComponent(jid)) return false
    const list = document.querySelector('[data-message-list]')
    const bounds = list?.getBoundingClientRect()
    if (!list || !bounds || bounds.width <= 0 || bounds.height <= 0) return false
    const ids = new Set(state.messages.get(jid)?.map(message => message.id))
    const selector = virtualized ? '[data-index] .message-row[data-message-id]' : '.message-row[data-message-id]'
    return Array.from(list.querySelectorAll<HTMLElement>(selector)).some(row => {
      const rect = row.getBoundingClientRect()
      return ids.has(row.dataset.messageId!) && rect.width > 0 && rect.height > 0 &&
        rect.bottom > bounds.top && rect.top < bounds.bottom
    })
  }, { jid: roomJid, virtualized }, { timeout: 0 })
  await settle(page)
}

/** Turn on the shared scroll-decision trace ([Scroll] / [ScrollStateManager] console lines). */
export async function enableScrollTrace(page: Page): Promise<void> {
  await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window as any).__fluuxScrollDebug?.(true)
  })
}

/** Get the scrollTop of the message-list scroll container. */
export async function getScrollTop(page: Page): Promise<number> {
  return page.evaluate(() => {
    const s = document.querySelector('[data-message-list]') as HTMLElement | null
    return s ? s.scrollTop : 0
  })
}

/** Get the number of mounted virtual rows (absolute-positioned wrappers). */
export async function getMountedRowCount(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelectorAll('[data-index]').length)
}

/**
 * Total height of the virtualizer's spacer div = getTotalSize() = N * estimateSize
 * (for unmeasured rows). Increases by ~BATCH * estimateSize on each successful load-older.
 * This is reliable regardless of which rows are currently in the virtualizer window.
 */
export async function getSpacerHeight(page: Page): Promise<number> {
  return page.evaluate(() => {
    const spacer = document.querySelector('[data-virtualizer-spacer]') as HTMLElement | null
    return spacer ? spacer.offsetHeight : 0
  })
}

/**
 * Debug snapshot: number of mounted [data-index] rows, scrollTop, spacer height, isLoading.
 * Used in invariant-2 failure context to understand why load-older might not fire.
 */
export async function getDebugState(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
    const spacer = document.querySelector('[data-virtualizer-spacer]') as HTMLElement | null
    return {
      scrollTop: scroller?.scrollTop ?? -1,
      spacerHeight: spacer?.offsetHeight ?? -1,
      mountedRows: document.querySelectorAll('[data-index]').length,
      firstChildTag: (scroller?.firstElementChild as HTMLElement)?.tagName ?? 'none',
      firstChildHeight: (scroller?.firstElementChild as HTMLElement)?.offsetHeight ?? -1,
    }
  })
}

/**
 * Find the BOTTOM-most message row whose top is above the viewport bottom — i.e. the row the
 * content anchor is captured from (mirrors findBottomAnchor in useMessageListScroll). Returns
 * {id, visible} or null.
 */
export async function findBottomVisibleMessage(page: Page): Promise<{ id: string; topInView: number } | null> {
  return page.evaluate(() => {
    const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
    if (!scroller) return null
    const sRect = scroller.getBoundingClientRect()
    // Measure with getBoundingClientRect, NOT offsetTop: under virtualization every `.message-row`
    // sits in its own `position:absolute` `[data-index]` wrapper, so `offsetTop` is ~0 for all rows
    // and the old "greatest offsetTop" pick returned the top-most MOUNTED row, not the bottom-visible
    // one. This MUST mirror the production findBottomAnchor (which uses rects) or the saved anchor
    // and the test's captured anchor diverge (the invariant-8/9 inconsistency).
    const viewportH = scroller.clientHeight
    const rows = Array.from(scroller.querySelectorAll('.message-row[data-message-id]')) as HTMLElement[]
    let best: HTMLElement | null = null
    let bestTop = -Infinity
    for (const el of rows) {
      if (el.offsetHeight <= 0) continue
      const top = el.getBoundingClientRect().top - sRect.top
      if (top < viewportH && top > bestTop) { best = el; bestTop = top }
    }
    if (!best && rows.length) best = rows[rows.length - 1]
    if (!best) return null
    return { id: best.dataset.messageId!, topInView: best.getBoundingClientRect().top - sRect.top }
  })
}

/** Resolve anchors in store order: equal-timestamp backfill messages sort by sender/id, not ID suffix. */
export async function getRoomMessageIndices(page: Page, jid: string, ids: (string | null)[]): Promise<number[]> {
  const orderedIds = await page.evaluate(roomJid => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    return store.getState().messages.get(roomJid)?.map(message => message.id) ?? []
  }, jid)
  return ids.map(id => {
    expect(id, 'must capture a reading anchor').not.toBeNull()
    const index = orderedIds.indexOf(id!)
    expect(index, `anchor ${id} must remain in the loaded messages`).toBeGreaterThanOrEqual(0)
    return index
  })
}

/** Get a message row's current viewport offset-from-top (null if not mounted). */
export async function getMessageOffsetFromTop(page: Page, messageId: string): Promise<number | null> {
  return page.evaluate((id) => {
    const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
    if (!scroller) return null
    const el = scroller.querySelector(`[data-message-id="${CSS.escape(id)}"]`) as HTMLElement | null
    if (!el) return null
    return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  }, messageId)
}

/** First-frame scheduling delay must not consume the drift-observation window. */
export async function sampleScrollTop(page: Page, durationMs: number, minimumSamples = 3): Promise<number[]> {
  return page.evaluate(({ ms, minimumSamples }) => new Promise<number[]>((resolve, reject) => {
    const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
    if (!scroller) { resolve([]); return }
    const samples: number[] = []
    let firstFrame: number | undefined
    let frame = 0
    const frameGapMs = 5000
    const onStall = () => {
      cancelAnimationFrame(frame)
      reject(new Error(`Insufficient scroll sampling: no frame for ${frameGapMs} ms after ${samples.length} real samples`))
    }
    let deadline = window.setTimeout(onStall, frameGapMs)
    const tick = (atMs: number) => {
      clearTimeout(deadline)
      firstFrame ??= atMs
      samples.push(scroller.scrollTop)
      if (atMs - firstFrame < ms || samples.length < minimumSamples) {
        frame = requestAnimationFrame(tick)
        deadline = window.setTimeout(onStall, frameGapMs)
      } else resolve(samples)
    }
    frame = requestAnimationFrame(tick)
  }), { ms: durationMs, minimumSamples })
}

/**
 * Wait until the prepend restore has fully settled, then return the anchor row's DOM offset from
 * the scroller top — the actual on-screen position the user perceives.
 *
 * This measures the DOM directly rather than the virtualizer's `__fluuxGetVirtOffset` map. That map
 * is the source of one webkit flake: during the re-assert loop scrollTop and the offset move
 * together, and a trailing measurement can leave the map reporting a STALE pre-prepend offset for a
 * sustained window while scrollTop already reflects the added batch — a ~2880px phantom drift that
 * isn't visible on screen. The row's own `getBoundingClientRect().top` can't go stale that way: it
 * is the layout truth.
 *
 * Settle detection uses a SLIDING-WINDOW RANGE, not consecutive-frame deltas. On a slow/contended
 * WebKitGTK CI runner the production 60-frame re-assert loop runs over seconds and ResizeObserver
 * delivers row measurements in coarse bursts: a single frame can jump 20-30px as one row resolves
 * from its 64px estimate, then the re-assert re-pins it. The old "N consecutive frames within 1px"
 * gate never accumulated through those bursts, timed out mid-motion, and returned a phantom drift
 * (the observed `after=-692`). Range-over-last-N-frames ≤ tolerance instead treats the anchor as
 * settled once the bursts die out and the window goes quiet — robust to the slow cadence while a
 * genuinely oscillating (broken) anchor keeps a wide range and never settles (→ timeout).
 *
 * On timeout we return the MEDIAN of the recent samples rather than a single (possibly mid-burst)
 * frame: for a converged-but-just-missed-the-gate anchor the median is the settled value; for a
 * real oscillation/jump it is still far from the captured `before`, so the drift assertion stays RED.
 * A transient unmount (null) resets the window. Timeout is generous (the re-assert loop can run for
 * ~1s even at 60fps and far longer under load) and stays well inside the per-test budget.
 */
export async function waitForAnchorSettled(
  page: Page,
  anchorId: string,
  { windowFrames = 8, tolerancePx = 2, timeoutMs = 15000 } = {},
): Promise<number | null> {
  return page.evaluate(
    ({ id, windowFrames, tolerancePx, timeoutMs }) =>
      new Promise<number | null>((resolve) => {
        const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
        const readOffset = (): number | null => {
          if (!scroller) return null
          const el = scroller.querySelector(`[data-message-id="${CSS.escape(id)}"]`) as HTMLElement | null
          if (!el) return null
          return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top
        }
        const median = (xs: number[]): number => {
          const s = [...xs].sort((a, b) => a - b)
          const m = Math.floor(s.length / 2)
          return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
        }
        const t0 = performance.now()
        const win: number[] = []
        const tick = () => {
          const cur = readOffset()
          if (cur === null) {
            win.length = 0 // anchor unmounted (windowed out) — restart the window
          } else {
            win.push(cur)
            if (win.length > windowFrames) win.shift()
            if (win.length === windowFrames && Math.max(...win) - Math.min(...win) <= tolerancePx) {
              resolve(cur) // window has been quiet for `windowFrames` frames — settled
              return
            }
          }
          if (performance.now() - t0 >= timeoutMs) {
            resolve(win.length ? median(win) : cur)
          } else {
            requestAnimationFrame(tick)
          }
        }
        requestAnimationFrame(tick)
      }),
    { id: anchorId, windowFrames, tolerancePx, timeoutMs },
  )
}

/**
 * Wait until a programmatic scroll has SETTLED into a valid, on-screen top-visible anchor, then
 * return it — the `before`-capture counterpart to waitForAnchorSettled.
 *
 * Directly setting `scrollTop` (setScrollTop) fires @tanstack's rAF scroll observer, which re-windows
 * the rows and re-renders. On a slow/contended WebKitGTK CI runner that re-window can lag many frames
 * behind a fixed `waitForTimeout`: the mounted DOM still holds the PRE-scroll window (e.g. the bottom
 * rows after a scroll UP), so the top mounted row sits thousands of px below the new viewport top —
 * a raw DOM-rect read then captured that stale row (the observed `before=2110`), and the whole
 * before/after comparison became meaningless (GIGO).
 *
 * We reject that by requiring the captured anchor be BOTH stable AND genuinely on-screen: a settled
 * top-visible row sits within one row of the viewport top (offset < clientHeight), whereas a lagged
 * window leaves it a full viewport-plus below. Stability alone is insufficient — a stalled re-render
 * holds the lagged row at a constant offset, which a delta-only check would wrongly accept — so the
 * on-screen bound is the load-bearing gate. Returns null on timeout (the app never reached a settled
 * 30% view), which fails the test with a clear precondition message rather than a phantom drift.
 */
export async function waitForTopVisibleSettled(
  page: Page,
  { windowFrames = 8, tolerancePx = 2, timeoutMs = 8000 } = {},
): Promise<{ id: string; offsetFromTop: number } | null> {
  return page.evaluate(
    ({ windowFrames, tolerancePx, timeoutMs }) =>
      new Promise<{ id: string; offsetFromTop: number } | null>((resolve) => {
        const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
        // First [data-message-id] whose top edge is at/below the scroller top (within half its own
        // height) — the top-visible anchor.
        const readTop = (): { id: string; offsetFromTop: number } | null => {
          if (!scroller) return null
          const scrollerRect = scroller.getBoundingClientRect()
          const rows = Array.from(scroller.querySelectorAll('[data-message-id]')) as HTMLElement[]
          for (const row of rows) {
            const rect = row.getBoundingClientRect()
            const offsetFromTop = rect.top - scrollerRect.top
            if (offsetFromTop >= -rect.height / 2) return { id: row.dataset.messageId!, offsetFromTop }
          }
          return null
        }
        const t0 = performance.now()
        let prevId: string | null = null
        const win: number[] = []
        const tick = () => {
          const cur = readTop()
          const onScreen = cur !== null && scroller !== null && cur.offsetFromTop < scroller.clientHeight
          if (!onScreen) {
            win.length = 0 // window hasn't caught up (lagged/blank) — keep waiting
            prevId = null
          } else {
            if (cur!.id !== prevId) { win.length = 0; prevId = cur!.id } // anchor row changed — restart
            win.push(cur!.offsetFromTop)
            if (win.length > windowFrames) win.shift()
            if (win.length === windowFrames && Math.max(...win) - Math.min(...win) <= tolerancePx) {
              resolve(cur)
              return
            }
          }
          if (performance.now() - t0 >= timeoutMs) resolve(null)
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      }),
    { windowFrames, tolerancePx, timeoutMs },
  )
}

/** Scroll the container to an exact scrollTop (programmatic). */
export async function setScrollTop(page: Page, value: number): Promise<void> {
  await page.evaluate((v) => {
    const s = document.querySelector('[data-message-list]') as HTMLElement | null
    if (s) s.scrollTop = v
  }, value)
}

/** Scroll programmatically to the top and also fire a wheel event to trigger load-older. */
export async function scrollToTopAndLoad(page: Page): Promise<void> {
  // Set scrollTop=0 — triggers handleScroll → triggerLoadOlder
  await setScrollTop(page, 0)
  await page.waitForTimeout(50)
  // Also fire a wheel-up in case scrollTop was already 0 (handleWheel path)
  const scroller = page.locator('[data-message-list]').first()
  await scroller.dispatchEvent('wheel', { deltaY: -500, bubbles: true })
  await page.waitForTimeout(50)
}

/** Scroll programmatically to the bottom of the message list. */
export async function scrollToBottom(page: Page): Promise<void> {
  await page.evaluate(() => {
    const s = document.querySelector('[data-message-list]') as HTMLElement | null
    if (s) s.scrollTop = s.scrollHeight
  })
  await settle(page)
}

/**
 * Open a 1:1 conversation the way the conversation list's click does: start the store activation
 * and change the route in the same task, then wait until the store and the route both name it.
 *
 * Activating first and setting the route only once the store confirms is not safe at startup.
 * ChatLayout's URL-to-store sync activates whatever conversation a new route names, and the app's
 * own first-conversation auto-select may still be on its way through that sync when the demo
 * reports ready. Its activation then lands after ours with a newer token, ours bails, and a wait
 * on the store alone never ends (FLM-211). Changing the route in the same task makes ours the
 * newest route, so the sync converges on the requested conversation whatever is still in flight.
 *
 * The waits take the test's own budget: on a loaded machine an activation that is converging can
 * take longer than any fixed setup deadline.
 */
export async function activateChat(page: Page, jid: string): Promise<void> {
  await page.evaluate((j) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    void (window as any).__chatStore.getState().activateConversation(j)
    window.location.hash = '#/messages/' + encodeURIComponent(j)
  }, jid)
  await page.waitForFunction((j) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = (window as any).__chatStore.getState()
    return state.activeConversationId === j && !state.activationPending &&
      window.location.hash === '#/messages/' + encodeURIComponent(j)
  }, jid, { timeout: 0 })
  await page.waitForSelector('[data-message-list]', { timeout: 0 })
  await settle(page)
}
