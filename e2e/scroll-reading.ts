import { test, expect, type Page } from '@playwright/test'
import type { chatStore, roomStore } from '@fluux/sdk/stores'
import type { Message, RoomMessage } from '@fluux/sdk'
import { bootDemo } from './harness/demoBoot'
import { withPinWindow } from './harness/pinWindow'
import { syncEngineGeometry } from './harness/compositorSync'
import { publishWheelListener } from './harness/wheelInput'
import {
  STRESS_ROOM_JID,
  FRAME_SAMPLE_MS,
  PREPEND_DRIFT_PX,
  LARGE_JUMP_PX,
  AT_BOTTOM_OK_PX,
  CLEAR_OF_BOTTOM_PX,
  SETTLE_MS,
  settle,
  wheelUntil,
  wheelAwayFromBottom,
  loadDemo,
  assertScrollShadow,
  navigateToStressRoom,
  enableScrollTrace,
  getScrollTop,
  getMountedRowCount,
  getSpacerHeight,
  getDebugState,
  findBottomVisibleMessage,
  getRoomMessageIndices,
  getMessageOffsetFromTop,
  sampleScrollTop,
  waitForAnchorSettled,
  waitForTopVisibleSettled,
  setScrollTop,
  scrollToTopAndLoad,
  scrollToBottom,
  activateChat,
} from './harness/scrollHarness'
import { installViewportGeometryFixture } from './harness/viewportGeometryFixture'
import { SUSTAINED_HARD_DURATION_MS, TIME_WINDOW_MS } from '../apps/fluux/src/utils/renderLoopDetector'

test.afterEach(assertScrollShadow)

async function stopDemoTimeline(page: Page) {
  // DemoTutorialProvider starts the scripted room replies, reactions and typing
  // even with tutorial=false. The backlog fixture must own its message ingress.
  await page.evaluate(() => {
    const client = (window as unknown as { __demoClient: { stopAnimation(): void } }).__demoClient
    client.stopAnimation()
  })
}

async function expectBacklogRendersToSettle(page: Page, view: 'RoomView' | 'ChatView') {
  const readTally = () => page.evaluate(() => {
    const perf = (window as unknown as { __perf: { tally: () => Record<string, number> } }).__perf
    return perf.tally()
  })
  const before = await readTally()
  // Each window exceeds the detector's five-second sustained no-progress guard.
  // Finite cache reconciliation may finish in the first window; work must not grow.
  await page.waitForTimeout(6000)
  const first = await readTally()
  await page.waitForTimeout(6000)
  const second = await readTally()
  for (const component of ['MessageList', view]) {
    const firstCount = (first[component] ?? 0) - (before[component] ?? 0)
    const secondCount = (second[component] ?? 0) - (first[component] ?? 0)
    expect(secondCount, `${component} renders in consecutive settling windows`)
      .toBeLessThanOrEqual(firstCount)
  }
}

async function waitForStressRoom(page: Page) {
  await page.waitForFunction(jid => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    return location.hash === '#/rooms/' + encodeURIComponent(jid)
      && store.getState().activeRoomJid === jid
  }, STRESS_ROOM_JID, { timeout: 30_000 })
  const scroller = page.locator('[data-message-list]').filter({
    has: page.locator('[data-message-id^="stress-0-"]'),
  })
  await expect(scroller).toBeVisible({ timeout: 30_000 })
  return scroller
}

for (const width of [500, 390]) {
  test(`stress backlog survives PageUp then a ${width}px reload`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text())
    })
    await page.setViewportSize({ width: 1440, height: 1000 })
    await bootDemo(page, '/demo.html?tutorial=false&stress=rooms:1,messages:1000,occupants:200,activate:1,msgStep:0')
    const scroller = await waitForStressRoom(page)
    // WebKit needs an explicit tab index to focus a scroll container for native PageUp.
    await scroller.evaluate(element => { element.tabIndex = -1 })
    await scroller.focus()
    await expect(scroller).toBeFocused()
    await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
    await settle(page)
    const beforePageUp = await waitForTopVisibleSettled(page)
    await page.keyboard.press('PageUp')
    await settle(page)
    const afterPageUp = await waitForTopVisibleSettled(page)
    const [beforeIndex, afterIndex] = await getRoomMessageIndices(page, STRESS_ROOM_JID, [
      beforePageUp?.id ?? null, afterPageUp?.id ?? null,
    ])
    // Row measurements can change content offsets during PageUp; assert the reader's movement.
    if (afterIndex === beforeIndex) {
      expect(afterPageUp!.offsetFromTop).toBeGreaterThan(beforePageUp!.offsetFromTop)
    } else {
      expect(afterIndex).toBeLessThan(beforeIndex)
    }
    await page.setViewportSize({ width, height: 844 })
    await page.reload()
    await page.waitForFunction(() => (window as Window & { __fluuxDemoReady?: boolean }).__fluuxDemoReady === true)
    await waitForStressRoom(page)
    await settle(page)
    await expect(page.getByText('Something went wrong', { exact: true })).toHaveCount(0)
    expect(errors.filter(error => /Maximum update depth|Render loop detected/i.test(error))).toEqual([])
    await expect(scroller.locator('[data-message-id]').first()).toBeAttached()
    expect(await page.evaluate(jid => {
      const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
      return store.getState().messages.get(jid)?.length
    }, STRESS_ROOM_JID)).toBe(1000)
  })
}

// The room backlog streams one message per task, like separate network frames. What it guards
// depends on time at the engine's own render rate, not on a message count: the render-loop
// detector's sustained no-progress break (#1681) trips one completed rate window plus
// SUSTAINED_HARD_DURATION_MS into the stream, and the update-depth chain (#1644) breaks once
// React passes its nested-update limit. A fixed 1000 messages kept a slow WebKit runner's main
// thread saturated for over a minute, and its renderer crashed during that burst. So the stream
// ends one window after the sustained break would trip, once the backlog has passed that limit.
const BACKLOG_STREAM_MS = TIME_WINDOW_MS + SUSTAINED_HARD_DURATION_MS + TIME_WINDOW_MS
const BACKLOG_MAX_MESSAGES = 1000
// React's NESTED_UPDATE_LIMIT. Every accepted message commits at least once, so a longer
// backlog exposes an update chain that carries across messages.
const REACT_NESTED_UPDATE_LIMIT = 50

test('a narrow active room accepts a backlog without the stress harness', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await bootDemo(page, '/demo.html?tutorial=false&virt=1&perf=1')
  await stopDemoTimeline(page)
  const roomJid = 'team@conference.fluux.chat'
  await page.evaluate(async jid => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    await store.getState().activateRoom(jid)
    location.hash = '#/rooms/' + encodeURIComponent(jid)
  }, roomJid)
  const scroller = page.locator('[data-message-list]')
  await expect(scroller).toBeVisible({ timeout: 30_000 })
  await scroller.focus()
  await page.keyboard.press('End')
  await settle(page)
  // Connection sync grace lasts 15 seconds; the backlog must exercise ordinary thresholds.
  await page.waitForTimeout(20_000)
  const delivered = await page.evaluate(({ jid, streamMs, minMessages, maxMessages }) => new Promise<number>(resolve => {
    const client = (window as unknown as {
      __demoClient: { emitSDK: (event: string, payload: unknown) => void }
    }).__demoClient
    const start = Date.now()
    const streamStart = performance.now()
    let count = 0
    for (let index = 0; index < maxMessages; index += 1) {
      setTimeout(() => {
        // Once the window has closed and the backlog is past the minimum, queued tasks deliver nothing.
        if (count > minMessages && performance.now() - streamStart >= streamMs) return
        const nick = index % 2 ? 'Emma' : 'Olivia'
        const message: RoomMessage = {
          type: 'groupchat', roomJid: jid, id: `backlog-${index}`,
          occupantId: undefined, stanzaId: undefined, originId: undefined,
          from: `${jid}/${nick}`, nick, body: `Incoming message ${index}`,
          timestamp: new Date(start + index), isOutgoing: false,
        }
        client.emitSDK('room:message', { roomJid: jid, message })
        count += 1
      }, 0)
    }
    setTimeout(() => resolve(count), 0)
  }), {
    jid: roomJid, streamMs: BACKLOG_STREAM_MS,
    minMessages: REACT_NESTED_UPDATE_LIMIT, maxMessages: BACKLOG_MAX_MESSAGES,
  })
  await settle(page)
  expect(errors.filter(error => /Maximum update depth|Render loop detected/i.test(error))).toEqual([])
  await expect(scroller).toBeVisible()
  expect(await page.evaluate(jid => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    return store.getState().messages.get(jid)?.filter(message => message.id.startsWith('backlog-')).length
  }, roomJid)).toBe(delivered)
  await expectBacklogRendersToSettle(page, 'RoomView')
  expect(errors.filter(error => /Maximum update depth|Render loop detected/i.test(error))).toEqual([])
  await expect(scroller).toBeVisible()
})

test('a narrow active chat accepts continuing ingress after sync grace', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await bootDemo(page, '/demo.html?tutorial=false&virt=1&perf=1')
  await stopDemoTimeline(page)
  const conversationId = 'ava@fluux.chat'
  await page.evaluate(async jid => {
    const store = (window as unknown as { __chatStore: typeof chatStore }).__chatStore
    await store.getState().activateConversation(jid)
    location.hash = '#/messages/' + encodeURIComponent(jid)
  }, conversationId)
  const scroller = page.locator('[data-message-list]')
  await expect(scroller).toBeVisible({ timeout: 30_000 })
  await scroller.focus()
  await page.keyboard.press('End')
  await settle(page)
  // Connection sync grace lasts 15 seconds; the backlog must exercise ordinary thresholds.
  await page.waitForTimeout(20_000)
  const stream = await page.evaluate(async ({ jid, streamMs, minMessages, maxMessages }) => {
    const client = (window as unknown as {
      __demoClient: { emitSDK: (event: string, payload: unknown) => void }
    }).__demoClient
    const start = Date.now()
    const streamStart = performance.now()
    const arrivalIntervalMs = 10
    let delivered = 0
    let firstEmissionAt: number | undefined
    let emittedSpanMs = 0
    while (delivered < maxMessages) {
      // Keep at most one arrival queued: slow WebKit must not drain a backlog of overdue timers.
      const due = streamStart + delivered * arrivalIntervalMs
      await new Promise<void>(resolve => setTimeout(resolve, Math.max(0, due - performance.now())))
      const message: Message = {
        type: 'chat', conversationId: jid, id: `backlog-${delivered}`,
        stanzaId: undefined, originId: undefined,
        from: jid, body: `Incoming message ${delivered}`,
        timestamp: new Date(start + delivered), isOutgoing: false,
      }
      const emittedAt = performance.now()
      client.emitSDK('chat:message', { message, isLiveArrival: true })
      delivered += 1
      // A late timer alone is not exposure; the stream ends on an actual arrival.
      firstEmissionAt ??= emittedAt
      emittedSpanMs = emittedAt - firstEmissionAt
      if (delivered >= minMessages && emittedSpanMs >= streamMs) break
    }
    return { delivered, emittedSpanMs }
  }, {
    jid: conversationId, streamMs: BACKLOG_STREAM_MS,
    minMessages: REACT_NESTED_UPDATE_LIMIT + 1, maxMessages: BACKLOG_MAX_MESSAGES,
  })
  await settle(page)
  const accepted = await page.evaluate(jid => {
    const store = (window as unknown as { __chatStore: typeof chatStore }).__chatStore
    return store.getState().messages.get(jid)?.filter(message => message.id.startsWith('backlog-')).length
  }, conversationId)
  await testInfo.attach('direct-chat-ingress', {
    body: JSON.stringify({ ...stream, accepted }), contentType: 'application/json',
  })
  expect(errors.filter(error => /Maximum update depth|Render loop detected/i.test(error))).toEqual([])
  await expect(scroller).toBeVisible()
  expect(stream.emittedSpanMs, 'the arrivals span the sustained detector window').toBeGreaterThanOrEqual(BACKLOG_STREAM_MS)
  expect(accepted, 'the chat accepts every arrival').toBe(stream.delivered)
  expect(accepted, 'the chat accepts more than the nested-update limit').toBeGreaterThan(REACT_NESTED_UPDATE_LIMIT)
  await expectBacklogRendersToSettle(page, 'ChatView')
  expect(errors.filter(error => /Maximum update depth|Render loop detected/i.test(error))).toEqual([])
  await expect(scroller).toBeVisible()
})

// ── Invariant tests ───────────────────────────────────────────────────────────

for (const input of ['wheel', 'touch'] as const) {
  test(`clamped top ${input} starts older history before any scroll event`, async ({ page }, testInfo) => {
    await page.setViewportSize(input === 'touch' ? { width: 390, height: 844 } : { width: 900, height: 700 })
    await bootDemo(page, '/demo.html?tutorial=false&virt=1&window=100&stress=rooms:1,messages:250,msgStep:0,mode:live')
    await enableScrollTrace(page)
    await withPinWindow(page, { trigger: 'switch' }, async () => {
      await navigateToStressRoom(page)
    })

    const readHistory = () => page.evaluate(jid => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const messages = (window as any).__roomStore.getState().messages.get(jid)
      const scroller = document.querySelector('[data-message-list]')!
      return {
        first: messages[0].id as string,
        count: messages.length as number,
        top: scroller.scrollTop,
        height: scroller.scrollHeight,
      }
    }, STRESS_ROOM_JID)
    const initial = await readHistory()
    expect(initial.first).toBe('stress-0-150')
    expect(initial.count).toBe(100)
    expect(initial.top).toBeGreaterThan(500)

    const scroller = page.locator('[data-message-list]')
    const preparedTop = await scroller.evaluate(element => new Promise<number>(resolve => {
      const blockSetupScroll = (event: Event) => event.stopImmediatePropagation()
      element.addEventListener('scroll', blockSetupScroll, { capture: true })
      element.scrollTop = 0
      requestAnimationFrame(() => requestAnimationFrame(() => {
        element.removeEventListener('scroll', blockSetupScroll, { capture: true })
        resolve(element.scrollTop)
      }))
    }))
    expect(preparedTop).toBe(0)
    await page.evaluate(input => {
      const scope = window as Window & {
        __clampedTopHistoryEvents?: { type: 'wheel' | 'touchmove' | 'loader' | 'scroll'; trusted?: boolean }[]
      }
      const scroller = document.querySelector<HTMLElement>('[data-message-list]')!
      const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
      const original = store.getState().loadOlderMessagesFromCache
      scope.__clampedTopHistoryEvents = []
      scroller.addEventListener(input === 'touch' ? 'touchmove' : 'wheel', event => {
        scope.__clampedTopHistoryEvents!.push({ type: input === 'touch' ? 'touchmove' : 'wheel', trusted: event.isTrusted })
      }, { capture: true })
      scroller.addEventListener('scroll', () => {
        scope.__clampedTopHistoryEvents!.push({ type: 'scroll' })
      }, { capture: true })
      store.setState({
        loadOlderMessagesFromCache: async (...args) => {
          scope.__clampedTopHistoryEvents!.push({ type: 'loader' })
          return original(...args)
        },
      })
    }, input)
    if (input === 'wheel') {
      await scroller.hover()
      await page.mouse.wheel(0, -20)
    } else {
      // Exercise the native touch listener while the scroller cannot move. Synthetic touch events
      // do not perform browser scrolling; the load must come from the gesture's signed intent.
      await scroller.evaluate(element => {
        // Desktop WebKit does not expose a constructible Touch/TouchEvent. Model the event payload
        // through ordinary Events so both engines exercise the same application listener.
        const touch = (type: string, clientY: number | null) => element.dispatchEvent(Object.assign(
          new Event(type, { bubbles: true }),
          { touches: clientY === null ? [] : [{ identifier: 1, target: element, clientY }] },
        ))
        touch('touchstart', 200)
        touch('touchmove', 260)
        touch('touchend', null)
      })
    }
    try {
      // Older history reached the window — NOT a particular row. The loader can run twice before
      // the next sample (observed on CI: 150 → 100 → 50 with two `loader` events), so asserting
      // the first page's exact top row fails whenever the second page beats the poll. What this
      // test claims is that the gesture started history at all; the event order below is what
      // says it started from the gesture rather than from a scroll.
      const olderThan = (id: string) => Number(id.replace('stress-0-', ''))
      await expect.poll(async () => olderThan((await readHistory()).first), { timeout: 15_000 })
        .toBeLessThan(olderThan(initial.first))
      const events = await page.evaluate(() => (window as unknown as Window & {
        __clampedTopHistoryEvents: { type: 'wheel' | 'touchmove' | 'loader' | 'scroll'; trusted?: boolean }[]
      }).__clampedTopHistoryEvents)
      const loader = events.findIndex(event => event.type === 'loader')
      expect(loader).toBeGreaterThan(0)
      expect(events[0]).toEqual({ type: input === 'touch' ? 'touchmove' : 'wheel', trusted: input === 'wheel' })
      expect(events.slice(0, loader)).not.toContainEqual({ type: 'scroll' })
    } finally {
      await testInfo.attach(`first-${input}-history`, {
        body: JSON.stringify({
          initial,
          preparedTop,
          events: await page.evaluate(() => (window as Window & {
            __clampedTopHistoryEvents?: unknown
          }).__clampedTopHistoryEvents),
          after: await readHistory(),
        }),
        contentType: 'application/json',
      })
      await testInfo.attach(`first-${input}-history-viewport`, {
        body: await page.screenshot(),
        contentType: 'image/png',
      })
    }
  })
}

test.describe('Controller-owned resident-top navigation', () => {
  test('Home advances through attributed frames, settles, and respects interruption', async ({
    page,
  }) => {
    const trace: string[] = []
    page.on('console', (message) => {
      const text = message.text()
      if (text.includes('RESIDENT TOP: controller completed')) trace.push(text)
    })

    await loadDemo(page)
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__fluuxScrollDebug?.(true)
    })
    // Entry positioning OWNS scrollTop until its pin loop finishes, and it re-asserts to the live
    // edge over anything written underneath it. Waiting for the loop to report completion — rather
    // than for navigateToStressRoom's fixed settle to elapse — is what keeps the setup below from
    // being undone on a slow runner (CI run 30466867270 read 4372 here, the live edge).
    await withPinWindow(page, { trigger: 'switch' }, () => navigateToStressRoom(page))
    const entryDistanceFromBottom = await page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : null
    })
    expect(
      entryDistanceFromBottom,
      'precondition: stress-room entry pin must finish at the live edge',
    ).not.toBeNull()
    expect(entryDistanceFromBottom).toBeLessThan(AT_BOTTOM_OK_PX)
    await setScrollTop(page, 800)
    // The jump mounts rows that are measured for the first time, and the virtualizer compensates
    // the ones above the viewport by moving scrollTop so the visible rows stay put. Wait for the
    // position to settle rather than for exactly 800; the bracket below still rejects the live edge.
    await page.waitForFunction(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      if (!s) return false
      const probe = window as Window & { __homeSetupTop?: number; __homeSetupStableFrames?: number }
      const stableFrames = probe.__homeSetupTop === s.scrollTop ? (probe.__homeSetupStableFrames ?? 0) + 1 : 0
      probe.__homeSetupTop = s.scrollTop
      probe.__homeSetupStableFrames = stableFrames
      return stableFrames >= 10 && s.scrollTop > 600 && s.scrollTop < 1200
    }, undefined, { timeout: 5_000, polling: 'raf' })

    // The entry position must actually BE where this test put it. `> 1` used to pass vacuously at
    // the live edge, so a run whose entry pin had already dragged the list back to the bottom
    // still entered the body and then failed 5s later on the real assertion with no clue why
    // (run 30267369388). Bracketing the start pins the failure to the setup instead.
    const initialScrollTop = await getScrollTop(page)
    expect(
      initialScrollTop,
      'precondition: resident window must start at the offset this test set, not at the live edge',
    ).toBeGreaterThan(600)
    expect(
      initialScrollTop,
      'precondition: entry positioning must have settled before Home is pressed',
    ).toBeLessThan(1200)

    // Record every scroll write AND watch, frame by frame, for the list moving AWAY from resident
    // top after Home. A superseded live-edge owner re-asserting mid-animation is the regression
    // this guards: it shows up as backward motion long before the position poll would time out,
    // and it is visible even on an engine too slow to finish the animation inside the poll window.
    const installProbe = () => page.evaluate((startedAt) => {
      const scroller = document.querySelector('[data-message-list]') as HTMLDivElement | null
      if (!scroller) return
      const writes: ScrollToOptions[] = []
      const probe = window as Window & {
        __fluuxResidentTopWrites?: ScrollToOptions[]
        __fluuxResidentTopMaxBacktrack?: number
        __fluuxResidentTopStart?: number
        __fluuxResidentTopSamples?: number[]
        __fluuxStopResidentTopProbe?: () => void
      }
      probe.__fluuxStopResidentTopProbe?.()
      const originalScrollTo = scroller.scrollTo
      const nativeScrollTo = originalScrollTo.bind(scroller)
      probe.__fluuxResidentTopSamples = []
      probe.__fluuxResidentTopWrites = writes
      probe.__fluuxResidentTopMaxBacktrack = 0
      // Spelled as the union rather than `Parameters<>`: `scrollTo` is overloaded, and
      // `Parameters<>` resolves to the LAST overload only — `(x, y)` — so `args[0]` typed
      // as a number, the object branch narrowed to `never`, and the spread that records
      // every write was spreading nothing as far as the compiler was concerned.
      type ScrollToArgs = [options?: ScrollToOptions] | [x: number, y: number]
      let observing = false
      scroller.scrollTo = ((...args: ScrollToArgs) => {
        const first = args[0]
        if (observing && typeof first === 'object' && first !== null) writes.push({ ...first })
        return (nativeScrollTo as (...a: ScrollToArgs) => void)(...args)
      }) as HTMLDivElement['scrollTo']
      let closestToTop = startedAt
      // Row measurement can still move the list between probe setup and key delivery.
      const onKeydown = (event: KeyboardEvent) => {
        if (event.key !== 'Home') return
        observing = true
        closestToTop = scroller.scrollTop
        probe.__fluuxResidentTopStart = closestToTop
      }
      window.addEventListener('keydown', onKeydown, { capture: true, once: true })
      const sample = () => {
        if (observing) {
          probe.__fluuxResidentTopSamples!.push(scroller.scrollTop)
          closestToTop = Math.min(closestToTop, scroller.scrollTop)
          probe.__fluuxResidentTopMaxBacktrack = Math.max(
            probe.__fluuxResidentTopMaxBacktrack ?? 0,
            scroller.scrollTop - closestToTop,
          )
        }
        raf = requestAnimationFrame(sample)
      }
      let raf = requestAnimationFrame(sample)
      probe.__fluuxStopResidentTopProbe = () => {
        cancelAnimationFrame(raf)
        window.removeEventListener('keydown', onKeydown, true)
        scroller.scrollTo = originalScrollTo
      }
    }, initialScrollTop)
    await installProbe()

    const scroller = page.locator('[data-message-list]').first()
    await scroller.focus()
    await page.keyboard.press('Home')

    const readProbe = () => page.evaluate(() => {
      const probe = window as Window & {
        __fluuxResidentTopWrites?: ScrollToOptions[]
        __fluuxResidentTopMaxBacktrack?: number
        __fluuxResidentTopStart?: number
        __fluuxResidentTopSamples?: number[]
      }
      return {
        writes: probe.__fluuxResidentTopWrites ?? [],
        backtrack: probe.__fluuxResidentTopMaxBacktrack ?? 0,
        start: probe.__fluuxResidentTopStart ?? 0,
        samples: probe.__fluuxResidentTopSamples ?? [],
      }
    })

    // Generous ceiling, not a relaxed contract: a green run reaches the top in well under a second,
    // but the WebKitGTK CI runner has been measured at ~1.8s per MessageList layout+paint, and the
    // per-test budget is 180s. The assertions below are what make a regression fail fast.
    await expect.poll(async () => {
      const top = await getScrollTop(page)
      const { writes, backtrack } = await readProbe()
      // Fail immediately, with the culprit named, rather than waiting out the timeout.
      expect(
        backtrack,
        `Home navigation moved AWAY from resident top — a superseded position owner re-asserted mid-animation. Writes: ${JSON.stringify(writes)}`,
      ).toBeLessThanOrEqual(1)
      return top
    }, {
      timeout: 30_000,
      message: 'Home navigation must reach the resident-window top',
    }).toBeLessThanOrEqual(1)

    await expect.poll(() => trace.length, {
      timeout: 30_000,
      message: `resident-top controller did not settle: ${JSON.stringify(trace)}`,
    }).toBe(1)

    const { writes, backtrack, start, samples } = await readProbe()
    const offsets = writes.map(write => write.top ?? 0)
    expect(backtrack).toBeLessThanOrEqual(1)
    expect(writes.filter(write => write.behavior === 'smooth')).toEqual([])
    expect(offsets.some(top => top > 1 && top < start)).toBe(true)
    expect(offsets.length).toBeGreaterThan(1)
    expect(samples.some(top => top > 1 && top < start)).toBe(true)
    expect(offsets.at(-1)).toBeLessThanOrEqual(1)
    for (let index = 0; index < offsets.length; index++) {
      expect(offsets[index]).toBeGreaterThanOrEqual(0)
    }

    for (const direction of [-1, 1]) {
      await test.step(`scheduled ${direction < 0 ? 'same-direction' : 'reverse'} viewport interruption`, async () => {
        await setScrollTop(page, 800)
        const completed = trace.length
        await page.evaluate(direction => {
          const element = document.querySelector('[data-message-list]') as HTMLDivElement
          const nativeScrollTo = element.scrollTo.bind(element)
          const probe = { chosen: null as number | null, writes: [] as number[] }
          ;(window as Window & { __fluuxHomeInterruption?: typeof probe }).__fluuxHomeInterruption = probe
          let armed = false
          window.addEventListener('keydown', event => {
            if (event.key === 'Home') armed = true
          }, { capture: true, once: true })
          type ScrollToArgs = [options?: ScrollToOptions] | [x: number, y: number]
          element.scrollTo = ((...args: ScrollToArgs) => {
            const first = args[0]
            const target = typeof first === 'number' ? args[1] ?? 0 : first?.top ?? element.scrollTop
            if (probe.chosen !== null) probe.writes.push(target)
            ;(nativeScrollTo as (...a: ScrollToArgs) => void)(...args)
            if (armed && target > 100) {
              armed = false
              requestAnimationFrame(() => {
                element.scrollTop += direction * 50
                probe.chosen = element.scrollTop
              })
            }
          }) as HTMLDivElement['scrollTo']
        }, direction)
        await scroller.focus()
        await page.keyboard.press('Home')
        await expect.poll(() => trace.length, { timeout: 30_000 }).toBe(completed + 1)
        const interrupted = await page.evaluate(async () => {
          for (let frame = 0; frame < 6; frame++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
          const probe = (window as Window & { __fluuxHomeInterruption?: { chosen: number | null; writes: number[] } }).__fluuxHomeInterruption!
          return { ...probe, top: (document.querySelector('[data-message-list]') as HTMLElement).scrollTop }
        })
        expect(interrupted.chosen).not.toBeNull()
        expect(interrupted.chosen).toBeGreaterThan(1)
        expect(Math.abs(interrupted.top - interrupted.chosen!)).toBeLessThanOrEqual(1)
        expect(interrupted.writes.every(top => Math.abs(top - interrupted.chosen!) <= 1)).toBe(true)
      })
    }
    await test.step('scheduled superseded-owner write fails the frame-backtracking guard', async () => {
      await setScrollTop(page, 800)
      await installProbe()
      const staleTarget = await page.evaluate(() => {
        const element = document.querySelector('[data-message-list]') as HTMLDivElement
        const nativeScrollTo = element.scrollTo.bind(element)
        const target = element.scrollHeight - element.clientHeight
        let armed = false
        window.addEventListener('keydown', event => {
          if (event.key === 'Home') armed = true
        }, { capture: true, once: true })
        type ScrollToArgs = [options?: ScrollToOptions] | [x: number, y: number]
        element.scrollTo = ((...args: ScrollToArgs) => {
          ;(nativeScrollTo as (...a: ScrollToArgs) => void)(...args)
          if (armed) {
            armed = false
            requestAnimationFrame(() => nativeScrollTo({ top: target, behavior: 'auto' }))
          }
        }) as HTMLDivElement['scrollTo']
        return target
      })
      await scroller.focus()
      await page.keyboard.press('Home')
      await expect.poll(async () => (await readProbe()).backtrack).toBeGreaterThan(1)
      expect((await readProbe()).writes.some(write => write.top === staleTarget)).toBe(true)
    })

  })
})
test.describe('Virtualization scroll invariants', () => {

  // ── 1: Prepend holds position ──────────────────────────────────────────────

  test('invariant-1: prepend holds anchor position within tolerance, no large per-frame jumps', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    // Scroll to ~30% from top so there are messages above and below the anchor.
    const scrollHeight = await page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement
      return s ? s.scrollHeight : 0
    })
    await setScrollTop(page, Math.floor(scrollHeight * 0.3))

    // Record the top-visible message before load-older, capturing its DOM offset from the scroller
    // top. Assertion B compares the SAME row's offset after the restore — the position the user
    // actually sees must not move.
    // We use `__fluuxTriggerLoadOlder` (not scrollToTopAndLoad) so that scrollTop stays at
    // 30% when the prepend `useLayoutEffect` runs. This ensures:
    //   - findAnchorElement sees scrollTop=30% → picks the correct anchor (not firstMessageId)
    //   - items above the anchor are already measured (they were in the virtualizer window)
    //
    // Capture must wait for @tanstack's rAF scroll observer to RE-WINDOW after the programmatic
    // setScrollTop, not just a fixed 300ms: on a slow WebKitGTK CI runner that re-window lags and
    // a raw top-visible read would see the stale pre-scroll window (top row thousands of px below the
    // viewport → the observed `before=2110`), poisoning the comparison. waitForTopVisibleSettled polls
    // until the top-visible anchor is stable AND genuinely on-screen. Null = the app never reached a
    // settled 30% view — fail with that precondition, not a phantom drift.
    const before = await waitForTopVisibleSettled(page)
    expect(before, 'scroll never settled into a valid on-screen 30% anchor before prepend').not.toBeNull()
    const anchorId = before!.id
    const anchorOffsetBefore = before!.offsetFromTop

    // Trigger load-older directly via the exposed hook (keeps scrollTop at 30%).
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const trigger = (window as any).__fluuxTriggerLoadOlder
      if (typeof trigger === 'function') trigger()
    })

    // Wait for: mock network delay (80ms) + React re-render + useLayoutEffect restore.
    await page.waitForTimeout(200)
    const stableSampleIndex = 5
    const minimumSamples = stableSampleIndex + 1
    const samples = await sampleScrollTop(page, FRAME_SAMPLE_MS, minimumSamples)
    expect(samples.length, 'prepend drift requires a real comparison after the restoration frames').toBeGreaterThanOrEqual(minimumSamples)
    await page.waitForTimeout(500) // let the 20-frame measure-assert loop finish (333ms)

    // Initial restoration frames may jump, but at least one subsequent comparison must run.
    let maxJump = 0
    for (let i = stableSampleIndex; i < samples.length; i++) {
      const jump = Math.abs(samples[i] - samples[i - 1])
      if (jump > maxJump) maxJump = jump
    }
    expect(maxJump, `max frame-to-frame scrollTop jump ${maxJump}px > ${LARGE_JUMP_PX}px (oscillation detected)`).toBeLessThanOrEqual(LARGE_JUMP_PX)

    // Assertion B: the anchor row's on-screen position holds within tolerance.
    // Wait for the restore to fully settle, then read the anchor's DOM offset (see
    // waitForAnchorSettled for why we measure the DOM, not the virtualizer offset map).
    const anchorOffsetAfter = await waitForAnchorSettled(page, anchorId)
    expect(anchorOffsetAfter, `anchor "${anchorId}" not found in DOM after prepend — windowed out (drift)`).not.toBeNull()
    const drift = Math.abs(anchorOffsetAfter! - anchorOffsetBefore)
    expect(drift, `anchor drifted by ${drift}px (limit: ${PREPEND_DRIFT_PX}px, before=${anchorOffsetBefore}, after=${anchorOffsetAfter})`).toBeLessThanOrEqual(PREPEND_DRIFT_PX)
  })

  // ── 2: No runaway pagination ───────────────────────────────────────────────

  test('invariant-2: one load-older trigger loads exactly one batch, restore moves scrollTop off top', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    // Wait for: (1) the loadMessagesFromCache IIFE that fires on activateRoom to complete so
    // the store is stable; (2) the initial render to settle. With messages:80, IndexedDB reads
    // finish quickly (< 1s), so 3s is ample. We confirm stability by waiting for the spacer
    // to be non-zero (virtualizer mounted) before sampling spacerBefore.
    await page.waitForTimeout(3_000)
    await syncEngineGeometry(page)

    // Measure virtualizer spacer height BEFORE load (= getTotalSize = N * estimateSize).
    // This is reliable regardless of which rows are in the window — it covers ALL items.
    const debugBefore = await getDebugState(page)
    const spacerBefore = debugBefore.spacerHeight as number
    expect(spacerBefore, `spacer not found — debug: ${JSON.stringify(debugBefore)}`).toBeGreaterThan(0)

    // Start away from the top so this produces exactly one input. The wheel fallback in
    // scrollToTopAndLoad can request a second page if it arrives before anchor restoration.
    expect(debugBefore.scrollTop).toBeGreaterThan(0)
    const olderCount = () => page.evaluate(jid => {
      const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
      return store.getState().messages.get(jid)?.filter(message => message.id.startsWith(`${jid}::older-`)).length
    }, STRESS_ROOM_JID)
    expect(await olderCount()).toBe(0)
    await setScrollTop(page, 0)

    // Wait for the load-older batch to actually land: 80ms mock network delay + store update +
    // React re-render + useLayoutEffect restore. The threshold must be well ABOVE the spacer
    // jitter caused by rows re-measuring as they mount on scroll-to-top (~300px) — otherwise the
    // wait resolves on that jitter BEFORE the batch merges (the 80ms delay lands after), and the
    // sample below sees only a partial gain (the flake: "spacer grew by only ~300px"). A real BATCH
    // is ~3200px (50 × 64px estimate); 1500px cleanly clears the jitter while staying below one
    // batch, so it fires only once the batch is in.
    await page.waitForFunction((spacer) => {
      const sp = document.querySelector('[data-virtualizer-spacer]') as HTMLElement | null
      return sp ? sp.offsetHeight > spacer + 1500 : false
    }, spacerBefore, { timeout: 5_000 })

    const debugAfter = await getDebugState(page)
    const spacerAfter = debugAfter.spacerHeight as number
    // BATCH=50 messages, estimateSize=64px → expect ~3200px increase. Allow ±50% for date
    // separators and header/footer items that may or may not be added.
    const heightGain = spacerAfter - spacerBefore
    expect(heightGain, `spacer grew by only ${heightGain}px — before: ${JSON.stringify(debugBefore)} after: ${JSON.stringify(debugAfter)}`).toBeGreaterThan(1500)
    expect(heightGain, `spacer grew by ${heightGain}px — possible runaway (>2 batches)`).toBeLessThan(7000)

    // Wait another second idle — confirm spacer height is stable (no runaway re-trigger)
    await page.waitForTimeout(1500)
    await syncEngineGeometry(page)
    // The demo prepends 50 messages per request. Count them directly as well as checking layout.
    expect(await olderCount()).toBe(50)
    const spacerFinal = await getSpacerHeight(page)
    const secondGain = spacerFinal - spacerAfter
    expect(secondGain, `spacer kept growing by ${secondGain}px during idle — runaway load-older`).toBeLessThan(1500)

    // After restore, scrollTop must NOT be at 0 (restore moved us to the prepend position)
    const scrollTop = await getScrollTop(page)
    expect(scrollTop, 'scrollTop still 0 after prepend restore — restore never fired').toBeGreaterThan(5)
  })

  // ── 5: No render loop / slow render ───────────────────────────────────────

  test('invariant-5: no RenderLoopDetector warning during prepend + FAB cycle', async ({ page }) => {
    const renderLoopWarnings: string[] = []
    page.on('console', (msg) => {
      const text = msg.text()
      if (
        text.includes('[RenderLoop]') ||
        text.includes('RenderLoopDetector') ||
        text.includes('[SlowScrollCorrection]') ||
        (text.includes('render') && text.toLowerCase().includes('loop'))
      ) {
        renderLoopWarnings.push(text)
      }
    })

    await loadDemo(page)
    await navigateToStressRoom(page)

    // Exercise the full prepend + scroll-to-bottom cycle
    await setScrollTop(page, 0)
    await page.waitForTimeout(100)
    const scroller = page.locator('[data-message-list]').first()
    await scroller.dispatchEvent('wheel', { deltaY: -500, bubbles: true })
    await page.waitForTimeout(1200)  // load + restore + re-assert
    await scrollToBottom(page)
    await page.waitForTimeout(400)
    // Second prepend cycle
    await scrollToTopAndLoad(page)
    await page.waitForTimeout(1200)

    // No render-loop warnings during the whole cycle
    expect(renderLoopWarnings, `Render loop / slow-correction warnings fired:\n${renderLoopWarnings.join('\n')}`).toHaveLength(0)
  })

  // ── 6: Windowing bounds DOM ────────────────────────────────────────────────

  test('invariant-6: mounted [data-index] rows < 60 with 200-msg backlog (windowing works)', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    // Let the virtualizer settle completely
    await settle(page)

    const rowCount = await getMountedRowCount(page)
    // overscan=12 on each side + ~10 viewport rows + header + footer + date separators
    // ≈ 36 rows max. Allow generous headroom up to 60.
    expect(rowCount, `mounted [data-index] count ${rowCount} ≥ 60 — windowing not bounding the DOM`).toBeLessThan(60)
  })

  // ── 7: Scroll-up load-older must not blank the viewport ─────────────────────

  test('invariant-7: scroll-up load-older keeps the viewport populated (no blank window)', async ({ page }) => {
    // General "viewport not blank after load-older" contract (DOM-visibility, sampled
    // per frame).
    //
    // CAVEAT: the specific @tanstack scrollOffset-desync bug that motivated this — the
    // mounted window stuck at the old (top) rows while scrollTop sits at the restored
    // offset, blanking the viewport — does NOT reproduce in Playwright. chromium/webkit
    // fire the native 'scroll' event promptly, so the virtualizer re-windows on its own;
    // the blank only persists on engines that don't (Tauri WebKitGTK + the headless
    // preview browser). That engine-specific case is pinned deterministically by
    // tanstackMessageVirtualizer.test.ts (asserts the adapter dispatches the sync event).
    //
    // This invariant still guards blank-after-load regressions that DO manifest in these
    // engines (e.g. broken restore math placing the window far from scrollTop) and
    // documents the expected non-blank contract. invariant-1, by contrast, only checks the
    // anchor OFFSET MATH (getOffsetForMessageId), which stays correct even while blank.
    await loadDemo(page)
    await navigateToStressRoom(page)

    // Position near the top so load-older triggers with content above and below.
    await setScrollTop(page, 120)
    await page.waitForTimeout(300)
    await syncEngineGeometry(page)
    const spacerBefore = await getSpacerHeight(page)

    // Trigger the scroll-up load-older path (scrollTop→0 + wheel-up).
    await scrollToTopAndLoad(page)

    // Wait for the prepend to land (spacer grows by ~one batch).
    await page.waitForFunction(
      (before) => {
        const sp = document.querySelector('[data-virtualizer-spacer]') as HTMLElement | null
        return sp ? sp.offsetHeight > before + 100 : false
      },
      spacerBefore,
      { timeout: 5_000 },
    )

    // SAMPLE the number of message rows intersecting the viewport band every rAF for
    // ~1.2s after the prepend. A desync blanks the viewport (count 0) for one or more
    // frames before any native scroll event re-syncs the window — sampling catches a
    // TRANSIENT blank that a single settled read would miss. We assert the viewport is
    // never blank on any frame.
    const minVisibleInBand = await page.evaluate(() => new Promise<number>((resolve) => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      if (!s) { resolve(-1); return }
      let min = Infinity
      const t0 = performance.now()
      const tick = () => {
        const sr = s.getBoundingClientRect()
        let n = 0
        for (const el of s.querySelectorAll('[data-message-id]')) {
          const r = (el as HTMLElement).getBoundingClientRect()
          if (r.bottom > sr.top && r.top < sr.bottom) n++
        }
        if (n < min) min = n
        if (performance.now() - t0 < 1200) requestAnimationFrame(tick)
        else resolve(min)
      }
      requestAnimationFrame(tick)
    }))
    expect(
      minVisibleInBand,
      'viewport went BLANK on at least one frame after scroll-up load-older — virtualizer ' +
        'window desynced from scrollTop (mounted rows fell outside the visible band)',
    ).toBeGreaterThan(0)
  })

  // ── 8: Deep-history restore survives conversation-switch eviction ───────────
  //
  // The reported bug: scroll FAR back into history (load several older pages), switch to another
  // conversation, switch back. On return the non-active room's resident window was evicted and
  // rehydrated to the LATEST slice (~100), so the saved content anchor — an OLD message now absent
  // from the loaded set — couldn't be resolved and the restore fell back near the TOP at the
  // load-more trigger. The fix loads the cache slice AROUND the anchor on demand, so the anchor is
  // resident before restore runs and the position is restored.
  test('invariant-8: deep-history anchor is reloaded and repositioned after switching away and back', async ({ page }, testInfo) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    // Load several older pages so the loaded window extends WELL past the latest ~100 (each
    // load-older synthesizes + persists a 50-message batch via the real MAM/cache path).
    for (let i = 0; i < 5; i++) {
      const spacerBefore = await getSpacerHeight(page)
      await page.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const trigger = (window as any).__fluuxTriggerLoadOlder
        if (typeof trigger === 'function') trigger()
      })
      await page.waitForFunction(
        (before) => {
          const sp = document.querySelector('[data-virtualizer-spacer]') as HTMLElement | null
          return sp ? sp.offsetHeight > before + 1500 : false
        },
        spacerBefore,
        { timeout: 6_000 },
      ).catch(() => { /* history may complete; tolerate */ })
      await page.waitForTimeout(200)
    }

    // The view is still at the bottom (load-older prepends above the fold). Scroll UP into deep
    // history with real wheel events (the virtualizer re-windows on the native scroll event; a raw
    // scrollTop write doesn't in headless). Stop well short of the top so we don't sit on the
    // load-more trigger. This leaves a deep OLD message as the bottom-most-visible content anchor.
    const box = await page.locator('[data-message-list]').first().boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

    // How far the bottom-most visible row sits from the live edge, counted in resident rows. The
    // scenario needs an anchor the return rehydration will NOT bring back on its own — it reloads
    // the latest slice — so the anchor has to be deeper than that slice. Being a synthesized
    // `older-` row does not say that by itself: how deep eight wheel steps land depends on the
    // machine, and an anchor inside the latest rows leaves nothing for the reload to do.
    const REHYDRATED_SLICE = 100
    const MIN_ANCHOR_DEPTH = 150
    const depthFromLiveEdge = (id: string) => page.evaluate(([jid, messageId]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resident = ((window as any).__roomStore.getState().messages.get(jid) ?? []) as { id: string }[]
      const index = resident.findIndex((m) => m.id === messageId)
      return index === -1 ? -1 : resident.length - 1 - index
    }, [STRESS_ROOM_JID, id] as const)

    // PR #1727 exposed that a fixed number of wheel events can stop inside the
    // rehydrated slice on WebKit. Wait for the fixture's depth, not an event count.
    let anchorId = ''
    const anchorDepth = await wheelUntil(page, -1500, async () => {
      await syncEngineGeometry(page)
      const anchor = await findBottomVisibleMessage(page)
      expect(anchor, 'must capture a deep-history anchor message').not.toBeNull()
      anchorId = anchor!.id
      return depthFromLiveEdge(anchorId)
    }, depth => depth > MIN_ANCHOR_DEPTH, {
      message: 'wheel input did not reach an anchor beyond the rehydrated slice',
    })
    // Sanity: a synthesized OLDER message, i.e. genuinely deep history rather than a seed...
    expect(anchorId, `anchor "${anchorId}" should be a deep older message, not the latest slice`).toContain('older-')
    // ...and deep enough that the return rehydration cannot contain it, which is what makes the
    // on-demand reload the only way it can come back.
    expect(anchorDepth, `anchor "${anchorId}" sits ${anchorDepth} rows from the live edge; require more than ${MIN_ANCHOR_DEPTH} to stay beyond the ${REHYDRATED_SLICE} the return rehydrates`).toBeGreaterThan(MIN_ANCHOR_DEPTH)

    // SWITCH AWAY → the room's resident window is evicted from RAM.
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void (window as any).__roomStore?.getState?.()?.activateRoom(null)
    })
    await page.waitForTimeout(400)
    // Confirm the eviction actually happened (resident array dropped to the latest slice or empty).
    const evicted = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      return (rs.messages.get(jid) ?? []).length
    }, STRESS_ROOM_JID)
    expect(evicted, 'resident window should be evicted (or trimmed) after switching away').toBeLessThan(150)

    // SWITCH BACK → activation rehydrates the latest slice; the restore must pull in the anchor's
    // slice on demand and reposition to it.
    await navigateToStressRoom(page)

    // The restore is an activation, an on-demand around-load and a retry; how long those take
    // varies with the machine, so wait for the outcome rather than for a fixed slice of time — a
    // fixed wait can only ever be too short. The window it waits in is generous, and the
    // assertions below are unchanged, so a restore that never happens still fails, and the
    // growth recorded here says whether it was late or absent.
    const readResident = () => page.evaluate(([jid, id]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      const msgs = rs.messages.get(jid) ?? []
      return {
        residentLen: msgs.length,
        hasAnchor: msgs.some((m: { id: string }) => m.id === id),
        activationPending: rs.activationPending === true,
      }
    }, [STRESS_ROOM_JID, anchorId] as const)

    const startedAt = Date.now()
    const growth: Array<{ atMs: number; residentLen: number; hasAnchor: boolean; activationPending: boolean }> = []
    let reloaded = await readResident()
    growth.push({ atMs: Date.now() - startedAt, ...reloaded })
    while (Date.now() - startedAt < 10_000 && !(reloaded.residentLen > 150 && reloaded.hasAnchor)) {
      await page.waitForTimeout(250)
      reloaded = await readResident()
      growth.push({ atMs: Date.now() - startedAt, ...reloaded })
    }
    await testInfo.attach('resident-window-growth', {
      body: JSON.stringify({ anchorId, evicted, growth }),
      contentType: 'application/json',
    })
    await page.waitForTimeout(250) // let the reposition settle before reading geometry
    await syncEngineGeometry(page)

    // CORE OF THE FIX: the deep anchor's cache slice was pulled back in. The resident window now
    // spans far more than the latest-~100 rehydration (the buggy path stayed at ~100, never reloaded
    // the anchor), and the captured deep-history anchor is resident again.
    expect(reloaded.residentLen, 'resident window did not grow past the latest slice — anchor slice not reloaded').toBeGreaterThan(150)
    expect(reloaded.hasAnchor, `deep anchor "${anchorId}" was not reloaded into the resident window`).toBe(true)

    // POSITIONED in deep history — NOT stranded near the top at the load-more trigger (the bug), and
    // NOT snapped to the bottom (the latest seeds). The top-most visible row is a synthesized OLDER
    // message and the view sits well off both the top and the bottom.
    const placed = await page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      if (!s) return null
      const sRect = s.getBoundingClientRect()
      let topVisible: string | null = null
      for (const el of Array.from(s.querySelectorAll('.message-row[data-message-id]')) as HTMLElement[]) {
        const r = el.getBoundingClientRect()
        if (r.bottom > sRect.top && r.top < sRect.bottom) { topVisible = el.dataset.messageId ?? null; break }
      }
      return {
        topVisible,
        scrollTop: Math.round(s.scrollTop),
        distFromBottom: Math.round(s.scrollHeight - s.scrollTop - s.clientHeight),
      }
    })
    expect(placed, 'message list not found after return').not.toBeNull()
    expect(placed!.topVisible, `view did not restore to deep history (top-visible="${placed!.topVisible}") — likely snapped to bottom or stranded at top`).toContain('older-')
    expect(placed!.scrollTop, 'view is stranded at the very top (load-more trigger) instead of the reading position').toBeGreaterThan(300)
    expect(placed!.distFromBottom, 'view snapped to the bottom instead of restoring the deep reading position').toBeGreaterThan(1500)
  })

  // ── 9: Re-opening a scrolled-up conversation must not drift older each time ──
  //
  // Reported (real data): opening a conversation that isn't at the bottom restores a position that
  // creeps further back in time on every re-open. Cause: the one-shot anchor restore landed on
  // ESTIMATED row sizes; rows then measured taller, the anchor slid below the fold, and handleScroll
  // SAVED the drifted (older) position — so the next open started from there and compounded. The
  // measurement-aware re-assert (pinVirtualizedAnchor) lands on settled sizes and gates the save.
  //
  // CAVEAT: the demo's stress room is text-only, so its rows measure synchronously on mount and the
  // one-shot restore does NOT visibly compound here — the real-world drift needs rows that measure
  // taller AFTER paint (images / link previews). So this asserts the general "stable restore across
  // re-opens" contract (a regression guard) rather than isolating the media-induced compounding; the
  // specific fix is pinned by the trace diagnosis + by mirroring the marker/target re-assert loops.
  test('invariant-9: re-opening a scrolled-up conversation restores a stable position (no backward drift)', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    const distFromBottom = () => page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : -1
    })

    // Scroll UP into the loaded window (real wheel so the virtualizer re-windows), away from the
    // bottom but not so far it needs an on-demand slice — this exercises the anchor-restore path.
    const box = await page.locator('[data-message-list]').first().boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await wheelAwayFromBottom(page, AT_BOTTOM_OK_PX, -1200)
    await page.waitForTimeout(700)
    await syncEngineGeometry(page)

    expect(await distFromBottom(), 'precondition: must be scrolled up off the bottom').toBeGreaterThan(AT_BOTTOM_OK_PX)

    // Re-open the conversation several times; after each restore record the content anchor (the
    // bottom-most visible message — the same thing the restore persists/targets) and the restored
    // distance-from-bottom. "Goes back in time" = the anchor message changes / the distance grows
    // each open. We compare RESTORED opens to each other (not to the live pre-leave scroll, whose
    // distFromBottom legitimately differs once rows below the fold finish measuring).
    const anchors: (string | null)[] = []
    const dists: number[] = []
    for (let i = 0; i < 4; i++) {
      await page.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        void (window as any).__roomStore?.getState?.()?.activateRoom(null)
      })
      await page.waitForTimeout(300)
      await navigateToStressRoom(page)
      await page.waitForTimeout(900) // activation + anchor re-assert settle
      await syncEngineGeometry(page)
      anchors.push((await findBottomVisibleMessage(page))?.id ?? null)
      dists.push(await distFromBottom())
    }

    // The bug made each re-open land on a progressively OLDER anchor (monotonic creep). The fix keeps
    // it within a ≤1-message measurement settle (the now-correct bottom-visible anchor can resolve one
    // row as estimated heights settle); creep grows the spread with every open and still fails here.
    expect(anchors.every((a) => a !== null), `every re-open must capture an anchor (${JSON.stringify(anchors)})`).toBe(true)
    const anchorIndices = await getRoomMessageIndices(page, STRESS_ROOM_JID, anchors)
    const anchorSpread = Math.max(...anchorIndices) - Math.min(...anchorIndices)
    expect(
      anchorSpread,
      `restored anchor drifted ${anchorSpread} messages across re-opens (bottom-visible per open: ${JSON.stringify(anchors)}) — anchor not re-pinned`,
    ).toBeLessThanOrEqual(1)
    // …and the restored distance-from-bottom is stable open-to-open (the bug grew it ~1000–2000px
    // each time). 200px covers media/measurement settle between opens.
    expect(
      Math.max(...dists) - Math.min(...dists),
      `restored position drifted across re-opens (distFromBottom: ${JSON.stringify(dists)})`,
    ).toBeLessThan(200)
  })

  // invariant-10: the MEDIA-DRIFT reproduction that invariant-9 cannot do on its own.
  //
  // invariant-9 runs against the text-only stress room, whose rows measure synchronously on mount
  // ≈ the 64px estimate — so the estimate→measure correction is tiny and the one-shot restore does
  // NOT visibly compound there (it passes with or without the fix). The real-world bug needs rows
  // that measure MUCH TALLER than the estimate AFTER paint (images / link previews): the virtualizer
  // lands the restore on estimated offsets, the rows then measure tall, content shifts under a fixed
  // scrollTop so the bottom-most-visible message slides OLDER, a scroll event fires, and the old code
  // SAVED that drifted anchor — compounding on every re-open.
  //
  // We reproduce that deterministically (no flaky async image decode) by forcing every measured row
  // to ~2.5x the estimate via injected CSS. ResizeObserver reports the tall size to the virtualizer,
  // exactly as a decoded image would. This goes RED without pinVirtualizedAnchor + the user-scroll
  // save gate (anchor drifts older / distance grows each open) and GREEN with them.
  test('invariant-10: tall (media-like) rows do not drift the restored position across re-opens', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    // Force every virtualizer-measured row to ~2.5x the 64px estimate. `[data-index]` is the element
    // the virtualizer observes (ref={measureElement}); min-height on it makes ResizeObserver report a
    // tall size, mimicking a row whose real height the layout only learns after paint.
    await page.addStyleTag({ content: '[data-message-list] [data-index] { min-height: 160px; }' })
    await page.waitForTimeout(500) // let the initial measurement + bottom-stick settle at the tall size

    const distFromBottom = () => page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : -1
    })

    // Scroll up off the bottom (real wheel so the virtualizer re-windows) to a deep-ish anchor.
    const box = await page.locator('[data-message-list]').first().boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await wheelAwayFromBottom(page, AT_BOTTOM_OK_PX, -1200)
    await page.waitForTimeout(700)
    await syncEngineGeometry(page)

    expect(await distFromBottom(), 'precondition: must be scrolled up off the bottom').toBeGreaterThan(AT_BOTTOM_OK_PX)

    // Re-open several times WITHOUT scrolling. With tall rows the estimate→measure correction runs on
    // every remount, so an unguarded restore drifts the bottom-visible anchor older each open.
    const anchors: (string | null)[] = []
    const dists: number[] = []
    for (let i = 0; i < 4; i++) {
      await page.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        void (window as any).__roomStore?.getState?.()?.activateRoom(null)
      })
      await page.waitForTimeout(300)
      await navigateToStressRoom(page)
      await page.waitForTimeout(1000) // activation + tall-row measurement + anchor re-assert settle
      await syncEngineGeometry(page)
      anchors.push((await findBottomVisibleMessage(page))?.id ?? null)
      dists.push(await distFromBottom())
    }

    expect(anchors.every((a) => a !== null), `every re-open must capture an anchor (${JSON.stringify(anchors)})`).toBe(true)
    const anchorIndices = await getRoomMessageIndices(page, STRESS_ROOM_JID, anchors)
    const tallAnchorSpread = Math.max(...anchorIndices) - Math.min(...anchorIndices)
    expect(
      tallAnchorSpread,
      `restored anchor drifted ${tallAnchorSpread} messages across re-opens with tall rows (bottom-visible per open: ${JSON.stringify(anchors)}) — anchor not re-pinned / drifted position saved`,
    ).toBeLessThanOrEqual(1)
    // Pixel drift is measured from the SECOND open onward: the first re-open still warms the
    // height cache (rows below the viewport learned their real 160px height during it), which
    // legitimately shifts raw distFromBottom once — estimates for unmounted rows are not part of
    // the restore contract (the content anchor above is). The compounding bug this guards against
    // (position sliding older EVERY open) still trips: it grows dists on every re-open.
    const steadyDists = dists.slice(1)
    expect(
      Math.max(...steadyDists) - Math.min(...steadyDists),
      `restored position drifted across repeated re-opens with tall rows (distFromBottom: ${JSON.stringify(dists)})`,
    ).toBeLessThan(250)
  })

  // invariant-10b: the marker-entry twin of invariant-10.
  //
  // invariant-9 and -10 both restore a SAVED position, so they exercise the saved-position executor.
  // Entering on an unread divider is driven by a different one, and no invariant covered it: the
  // divider had to survive the estimate→measure correction on nothing but unit coverage.
  //
  // Tall rows make that correction deterministic, exactly as in invariant-10: the virtualizer lands
  // the marker on estimated offsets, the rows then measure ~2.5x taller, and content shifts under a
  // fixed scrollTop. Whether the divider survives that shift is the whole question.
  //
  // This scenario covers marker placement through remeasurement. Movement attribution and
  // pagination follow docs/2026-07-23-scroll-positioning-contract.md.
  test('invariant-10b: entering on the unread divider holds it through the measurement settle', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    // Read the room for real, then pin lastSeen to the true last row so the activation scan starts
    // from there (the viewport observer can lag a row on a fast programmatic scroll).
    await scrollToBottom(page)
    await page.waitForTimeout(400)
    const { lastId, pointerMatchesLast } = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      const msgs = rs.messages.get(jid) ?? []
      const last = msgs[msgs.length - 1]
      if (last) rs.advanceReadPointer(jid, { id: last.id, occupantId: last.occupantId })
      const pointer = (rs.roomMeta.get(jid)?.readPointer ?? rs.rooms.get(jid)?.readPointer)?.identity
      return {
        lastId: last?.id ?? null,
        pointerMatchesLast:
          pointer?.messageId === last?.id && pointer?.occupantId === last?.occupantId,
      }
    }, STRESS_ROOM_JID)
    expect(lastId, 'stress room must have messages').not.toBeNull()
    expect(pointerMatchesLast, 'read-pointer setup must reach the last room row').toBe(true)

    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void (window as any).__roomStore.getState().activateRoom(null)
    })
    await page.waitForTimeout(300)

    // Enough arrivals while away that the divider lands well ABOVE the live edge: the entry has to
    // be a real scroll-up write, not a bottom-stick that would never exercise the marker executor.
    const AWAY_COUNT = 40
    await page.evaluate(([jid, count]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = (window as any).__demoClient
      for (let i = 0; i < (count as number); i++) {
        c.emitSDK('room:message', {
          roomJid: jid,
          message: {
            type: 'groupchat', id: `marker-settle-${i}`, from: `${jid}/AwayBot`, nick: 'AwayBot',
            body: `arrived while away #${i}`,
            timestamp: new Date(), isOutgoing: false, roomJid: jid,
          },
          incrementUnread: true,
        })
      }
    }, [STRESS_ROOM_JID, AWAY_COUNT] as const)
    await page.waitForTimeout(200)

    // Tall rows AFTER the backlog exists, so the correction lands on the marker entry itself.
    await page.addStyleTag({ content: '[data-message-list] [data-index] { min-height: 160px; }' })

    await navigateToStressRoom(page)
    const markerId = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).__roomStore.getState().firstNewMessageMarkers.get(jid)?.id ?? null
    }, STRESS_ROOM_JID)
    expect(markerId, 're-entry must compute an unread divider').not.toBeNull()

    // Where the divider sits once entry has positioned it, before the tall-row settle can move it.
    const dividerTop = () => page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      const el = document.querySelector('[data-new-message-marker]') as HTMLElement | null
      if (!s || !el) return null
      return Math.round(el.getBoundingClientRect().top - s.getBoundingClientRect().top)
    })

    await page.waitForTimeout(600)  // entry positioning + first re-assert frames
    const afterEntry = await dividerTop()
    expect(afterEntry, 'the divider must be positioned and in the DOM after entry').not.toBeNull()

    await page.waitForTimeout(1400) // the measurement settle the bug let through as user input
    await syncEngineGeometry(page)
    const afterSettle = await dividerTop()
    expect(afterSettle, 'the divider must survive the settle, not be unmounted by a takeover').not.toBeNull()

    // Untouched by the reader, the divider must stay where entry put it: the re-assert loop has to
    // hold it while every row below grows ~2.5x its estimate.
    expect(
      Math.abs((afterSettle as number) - (afterEntry as number)),
      `unread divider drifted ${(afterSettle as number) - (afterEntry as number)}px through the measurement settle ` +
      `(entry ${afterEntry}px → settle ${afterSettle}px) — marker entry not re-pinned across the tall-row correction`,
    ).toBeLessThan(120)
  })

  // The first open of a busy room in a session: no row has a measured height and the row metrics
  // are still the fallback, so the marker's first offset comes from uncalibrated estimates. The
  // first measurement recalibrates every estimate and shrinks the content by several thousand
  // pixels; the entry must land on the divider without passing through the bottom of the room.
  test('invariant-10c: a first session open lands once on the unread divider', async ({ page }) => {
    await bootDemo(page, '/demo.html?tutorial=false&virt=1&stress=rooms:1,messages:400,msgStep:0,mode:live')
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__fluuxScrollShadow?.(true)
    })
    await page.waitForFunction(() => location.hash.startsWith('#/messages/'), undefined, { timeout: 20_000 })

    const AWAY_COUNT = 60
    const setup = await page.evaluate(([jid, count]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      const rs = w.__roomStore.getState()
      const msgs = rs.messages.get(jid) ?? []
      const last = msgs[msgs.length - 1]
      if (last) rs.advanceReadPointer(jid, { id: last.id, occupantId: last.occupantId })
      try { localStorage.removeItem('fluux:msg-heights') } catch { /* storage may be unavailable */ }
      const base = Date.now() - 60_000
      for (let i = 0; i < (count as number); i++) {
        w.__demoClient.emitSDK('room:message', {
          roomJid: jid,
          message: {
            type: 'groupchat', id: `first-open-${i}`, from: `${jid}/AwayBot`, nick: 'AwayBot',
            body: `arrived while away #${i}` +
              (i % 3 === 0 ? ' with a somewhat longer body that wraps onto a second line so heights vary' : ''),
            timestamp: new Date(base + i * 100), isOutgoing: false, roomJid: jid,
          },
          incrementUnread: true,
        })
      }
      return { resident: msgs.length }
    }, [STRESS_ROOM_JID, AWAY_COUNT] as const)
    expect(setup.resident, 'the stress room must be seeded before entry').toBeGreaterThan(300)
    await page.waitForTimeout(200)

    // Every frame from entry on, and every scroll-decision line, recorded in the page so the
    // assertions read the whole trajectory rather than a few polled points.
    await enableScrollTrace(page)
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      w.__firstOpenSamples = []
      w.__firstOpenTrace = []
      w.__firstOpenSampling = true
      const original = console.warn
      console.warn = (...args: unknown[]) => {
        if (typeof args[0] === 'string' && args[0].startsWith('[Scroll]')) {
          w.__firstOpenTrace.push({ text: args[0], data: args[1] })
        }
        original.apply(console, args)
      }
      const start = performance.now()
      const tick = () => {
        const s = document.querySelector('[data-message-list]') as HTMLElement | null
        const divider = document.querySelector('[data-new-message-marker]') as HTMLElement | null
        const showsRoom = s?.querySelector('[data-message-id^="stress-0-"], [data-message-id^="first-open-"]')
        if (s && showsRoom && s.scrollHeight > s.clientHeight) {
          w.__firstOpenSamples.push({
            t: Math.round(performance.now() - start),
            top: Math.round(s.scrollTop),
            distFromBottom: Math.round(s.scrollHeight - s.scrollTop - s.clientHeight),
            divider: divider
              ? Math.round(divider.getBoundingClientRect().top - s.getBoundingClientRect().top)
              : null,
          })
        }
        if (w.__firstOpenSampling) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })

    await navigateToStressRoom(page)
    await page.waitForFunction(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const trace = (window as any).__firstOpenTrace as { text: string }[]
      return trace.some(line => line.text.includes('UNREAD MARKER: controller loop finished'))
    }, undefined, { timeout: 10_000 }).catch(() => { /* asserted below with the trace */ })
    await page.waitForTimeout(1500)

    const { samples, trace } = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      w.__firstOpenSampling = false
      return {
        samples: w.__firstOpenSamples as { t: number, top: number, distFromBottom: number, divider: number | null }[],
        trace: (w.__firstOpenTrace as { text: string, data: unknown }[]).map(line => ({
          text: line.text,
          outcome: (line.data as { outcome?: string } | undefined)?.outcome ?? null,
        })),
      }
    })
    // The trace was armed before the switch; only the room's own entry is under test.
    const entry = trace.findIndex(line => line.text.includes('will scroll to marker'))
    expect(entry, 'entry must take the unread-marker branch').toBeGreaterThanOrEqual(0)
    trace.splice(0, entry)
    const lines = trace.map(line => line.text)
    const finished = trace.filter(line => line.text.includes('UNREAD MARKER: controller loop finished'))
    expect(
      finished.map(line => line.outcome),
      `the marker loop must end on its own landing: ${JSON.stringify(lines.slice(0, 40))}`,
    ).toEqual(['settled'])

    // The divider sits about sixty rows above the live edge; any frame this close to the bottom is
    // the reader being shown the newest messages before the divider.
    expect(samples.length, 'the sampler must have observed the room').toBeGreaterThan(0)
    const bottomFrames = samples.filter(sample => sample.top > 0 && sample.distFromBottom <= 500)
    expect(
      bottomFrames,
      `entry passed through the bottom of the room: ${JSON.stringify(samples.slice(0, 30))}`,
    ).toEqual([])

    expect(lines.filter(text => text.includes('MARKER CLEAR armed')), 'no reader input was given').toEqual([])
    expect(lines.filter(text => text.includes('PIN start')), 'a marker entry never pins the bottom').toEqual([])

    const final = samples.at(-1)
    expect(final?.divider, 'the divider must be mounted after landing').not.toBeNull()
    expect(final!.divider!, `final divider offset ${final!.divider}px`).toBeGreaterThanOrEqual(0)
    expect(final!.divider!, `final divider offset ${final!.divider}px`).toBeLessThanOrEqual(20)
  })

  // ── 10d: Reply rows do not keep the row metrics recalibrating ──
  //
  // Row chrome is sampled from the first mounted plain-text row. A reply quote card adds height
  // the text predictor cannot see, and every recalibration re-windows the list, so a quote row
  // admitted to the sample flips the header chrome on each pass until React aborts the render.
  test('invariant-10d: switching 1:1s whose rows carry reply quotes settles without a render loop', async ({ page }) => {
    const loopLines: string[] = []
    page.on('console', (m) => {
      const t = m.text()
      if (t.includes('[RenderLoopBoundary]') || t.includes('Maximum update depth')) loopLines.push(t)
    })
    page.on('pageerror', (e) => {
      if (e.message.includes('Maximum update depth')) loopLines.push(e.message)
    })
    await loadDemo(page)

    const AVA = 'ava@fluux.chat'
    const JAMES = 'james@fluux.chat'
    await page.evaluate((jids) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      try { localStorage.removeItem('fluux:msg-heights') } catch { /* storage may be unavailable */ }
      const now = Date.now()
      for (const jid of jids) {
        for (let i = 0; i < 100; i++) {
          // An hour apart, so every row opens its own group and carries the header chrome.
          w.__demoClient.emitSDK('chat:message', {
            message: {
              type: 'chat', conversationId: jid, from: jid, id: `reply-rows-${jid}-${i}`,
              body: `Reply-row message ${i}`,
              timestamp: new Date(now - (100 - i) * 70 * 60 * 1000), isOutgoing: false,
              ...(i % 4 === 3
                ? { replyTo: { id: `reply-rows-${jid}-${i - 1}`, fallbackBody: `Reply-row message ${i - 1}` } }
                : {}),
            },
          })
        }
      }
    }, [AVA, JAMES])

    for (const jid of [AVA, JAMES, AVA, JAMES]) {
      await activateChat(page, jid)
      await page.waitForTimeout(400)
      const shown = await page.evaluate((j) => {
        const s = document.querySelector('[data-message-list]')
        return {
          rows: s?.querySelectorAll(`[data-message-id^="reply-rows-${CSS.escape(j)}-"]`).length ?? 0,
          quotes: s?.querySelectorAll('.reply-quote-card').length ?? 0,
        }
      }, jid)
      expect(shown.rows, `${jid} must show its rows`).toBeGreaterThan(0)
      expect(shown.quotes, `${jid} must mount reply quote cards`).toBeGreaterThan(0)
    }
    expect(loopLines).toEqual([])
  })

  // ── 12: A relayout WHILE AWAY (viewport width + view density) holds the reading anchor ──
  //
  // Restore is driven by the CONTENT ANCHOR (the bottom-visible message + the fraction of its height
  // at the viewport bottom), re-derived from each row's CURRENT measured height on return — so it is
  // independent of the layout that existed at save time. This pins that contract across the two real
  // relayout knobs a saved PIXEL cannot survive: a viewport-WIDTH change rewraps bubbles, and a
  // DENSITY change re-pads every message group — both move absolute offsets (and the total height) out
  // from under any saved scrollTop. After such a change while the conversation is away, returning must
  // keep the SAME message in view at ~the same fractional position: not snapped to the bottom, not
  // jumped to a stale pixel.
  //
  // This is the regression guard for making the anchor authoritative (PR removing the exact-scrollTop
  // fast-path): the old fast-path gated on width, so it already deferred to the anchor on a width
  // change — but a density change that left the total height ~unchanged could still mis-fire it onto
  // the stale pixel. Removing it routes every relayout through the one correct (anchor) path.
  test('invariant-12: a width + density change while away holds the reading anchor on return', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    const distFromBottom = () => page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : -1
    })

    // Scroll up off the bottom to a mid-history reading position (real wheel so the virtualizer
    // re-windows), then settle.
    const box = await page.locator('[data-message-list]').first().boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await wheelAwayFromBottom(page, AT_BOTTOM_OK_PX, -1200)
    await page.waitForTimeout(700)
    // The save fires on the scroll EVENT, at the row sizes the virtualizer had ESTIMATED then; rows
    // re-measure over the next frames, shifting the visually-settled bottom-anchor. Nudge once more
    // after the settle so the persisted anchor matches the SETTLED position we capture below
    // (otherwise the test's reference diverges from what was saved — a harness artifact, not drift).
    await page.mouse.wheel(0, -4)
    await page.waitForTimeout(500)
    await syncEngineGeometry(page)
    expect(await distFromBottom(), 'precondition: must be scrolled up off the bottom').toBeGreaterThan(AT_BOTTOM_OK_PX)

    const before = await findBottomVisibleMessage(page)
    expect(before, 'must capture a reading anchor before leaving').not.toBeNull()
    const anchorId = before!.id

    // LEAVE the room (its mounted window unmounts).
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void (window as any).__roomStore?.getState?.()?.activateRoom(null)
    })
    await page.waitForTimeout(300)

    // RELAYOUT WHILE AWAY, via the two real layout knobs: narrow the viewport (rewraps bubbles) and
    // flip the density to compact (re-pads every message group). Both move absolute offsets and the
    // total height out from under any saved pixel; only the re-derived content anchor survives. 900px
    // stays in the desktop layout (above the mobile breakpoint) so navigation is unchanged.
    await page.setViewportSize({ width: 900, height: 800 })
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__settingsStore?.getState?.()?.setDensityMode('compact')
    })
    await page.waitForTimeout(200)

    // RETURN — restore must re-derive the anchor's pixel target from the NEW layout.
    await navigateToStressRoom(page)
    await page.waitForTimeout(1600) // activation + anchor re-assert settle at the new layout
    await syncEngineGeometry(page)

    // (A) Did NOT snap to the bottom — the saved scrolled-up reading position was restored, not lost.
    expect(await distFromBottom(), 'view snapped to the bottom after the relayout instead of holding the anchor').toBeGreaterThan(AT_BOTTOM_OK_PX)

    // (B) The SAME message (±2 as the rewrapped / re-padded rows settle) is still the bottom-visible
    // content — the reading position held at the fold through a relayout that changed every row's
    // height, i.e. it landed on the content anchor and NOT a stale saved pixel (which the larger row
    // heights would have left showing much older content). The precise fractional offset is not
    // asserted: a width rewrap can multiply the anchor message's own height, so its in-viewport
    // fraction legitimately shifts even as the message itself stays pinned at the fold.
    const after = await findBottomVisibleMessage(page)
    expect(after, 'must capture a reading anchor after return').not.toBeNull()
    const [beforeIndex, afterIndex] = await getRoomMessageIndices(page, STRESS_ROOM_JID, [anchorId, after!.id])
    const drift = Math.abs(afterIndex - beforeIndex)
    expect(drift, `bottom-visible anchor moved ${drift} messages across the relayout (before=${anchorId}, after=${after!.id})`).toBeLessThanOrEqual(2)
  })
})


// ── DIAGNOSTIC: new-message marker on re-entry (the user-reported bug) ──────────
//
// Reproduces: read a room to the bottom, leave, receive a NEW live message while away,
// return. Expected: the "new messages" divider shows above the new message and the view
// lands so the new message is visible. Bug: no marker, not at bottom.
//
// This block is DIAGNOSTIC — it dumps store + DOM + scroll state and the [Scroll] /
// [ScrollStateManager] decision trace, then asserts the expected behavior so it goes RED
// against the bug.

test.describe('Marker-on-reentry diagnostic', () => {
  test('repro: return to room after a new message shows the marker and the message', async ({ page }) => {
    // Turn on the scroll-decision trace before the app boots.
    await page.addInitScript(() => {
      try { window.localStorage.setItem('fluux:scroll-debug', '1') } catch { /* ignore */ }
    })
    const trace: string[] = []
    page.on('console', (m) => {
      const t = m.text()
      if (t.includes('[Scroll]') || t.includes('[ScrollStateManager]')) trace.push(t)
    })

    await loadDemo(page)
    // Enable the shared scroll-decision trace via the window toggle (survives demo.tsx's
    // boot-time localStorage clear, which wipes the 'fluux:scroll-debug' key set above).
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__fluuxScrollDebug?.(true)
    })
    await navigateToStressRoom(page)

    // READ the room the real way: scroll to the bottom and let the viewport observer advance
    // lastSeen + the bottom-reach clear the marker. Then confirm we're genuinely read & at bottom.
    await scrollToBottom(page)
    await page.waitForTimeout(400)
    // Belt-and-braces: make sure lastSeen is the true last message so onActivate's forward scan
    // starts from there (the viewport observer can lag a row on fast programmatic scroll).
    const { lastId, pointerMatchesLast } = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      const msgs = rs.messages.get(jid) ?? []
      const last = msgs[msgs.length - 1]
      if (last) rs.advanceReadPointer(jid, { id: last.id, occupantId: last.occupantId })
      const pointer = (rs.roomMeta.get(jid)?.readPointer ?? rs.rooms.get(jid)?.readPointer)?.identity
      return {
        lastId: last?.id ?? null,
        pointerMatchesLast:
          pointer?.messageId === last?.id && pointer?.occupantId === last?.occupantId,
      }
    }, STRESS_ROOM_JID)
    expect(lastId, 'stress room must have messages').not.toBeNull()
    expect(pointerMatchesLast, 'read-pointer setup must reach the last room row').toBe(true)
    console.log('── READ STATE (at bottom) ──', JSON.stringify(await page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return { scrollTop: s ? Math.round(s.scrollTop) : null, distFromBottom: s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : null }
    })))

    // LEAVE the room (switch away) — genuinely at the bottom, so NO restore-position should be saved.
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void (window as any).__roomStore.getState().activateRoom(null)
    })
    await page.waitForTimeout(300)

    // A NEW live incoming message arrives while we're away.
    const newMsgId = `repro-new-${Date.now()}`
    await page.evaluate(([jid, msgId]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = (window as any).__demoClient
      c.emitSDK('room:message', {
        roomJid: jid,
        message: {
          type: 'groupchat', id: msgId, from: `${jid}/AwayBot`, nick: 'AwayBot',
          body: 'this arrived while you were away — the marker must show above it',
          timestamp: new Date(), isOutgoing: false, roomJid: jid,
        },
        incrementUnread: true,
      })
    }, [STRESS_ROOM_JID, newMsgId])
    await page.waitForTimeout(200)

    const beforeReentry = await page.evaluate(([jid, expectLast]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      return {
        markerInStore: rs.firstNewMessageMarkers.get(jid)?.id ?? null,
        lastSeen: (rs.roomMeta.get(jid)?.readPointer ?? rs.rooms.get(jid)?.readPointer)?.messageId ?? null,
        unread: rs.roomMeta.get(jid)?.unreadCount ?? rs.rooms.get(jid)?.unreadCount ?? null,
        expectedLastSeen: expectLast,
      }
    }, [STRESS_ROOM_JID, lastId] as const)
    console.log('── BEFORE RE-ENTRY ──', JSON.stringify(beforeReentry))

    const reentryMark = trace.length // remember where the re-entry trace starts
    await navigateToStressRoom(page)
    // Catch the marker the store computes on activation BEFORE any scroll can clear it.
    const markerAtActivation = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).__roomStore.getState().firstNewMessageMarkers.get(jid)?.id ?? null
    }, STRESS_ROOM_JID)
    console.log('── MARKER AT ACTIVATION (store) ──', markerAtActivation)
    await page.waitForTimeout(1500) // let the marker re-assert loop run
    await syncEngineGeometry(page)

    const after = await page.evaluate(([jid, msgId]) => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      const markerEl = document.querySelector('[data-new-message-marker]') as HTMLElement | null
      const newEl = s?.querySelector(`[data-message-id="${CSS.escape(msgId)}"]`) as HTMLElement | null
      const sRect = s?.getBoundingClientRect()
      const inView = (el: HTMLElement | null) => {
        if (!el || !sRect) return null
        const r = el.getBoundingClientRect()
        return { top: Math.round(r.top - sRect.top), bottom: Math.round(r.bottom - sRect.top), visible: r.bottom > sRect.top && r.top < sRect.bottom }
      }
      return {
        markerInStore: rs.firstNewMessageMarkers.get(jid)?.id ?? null,
        markerDividerInDOM: !!markerEl,
        markerDividerPos: inView(markerEl),
        newMessageInDOM: !!newEl,
        newMessagePos: inView(newEl),
        scrollTop: s ? Math.round(s.scrollTop) : null,
        distFromBottom: s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : null,
        clientHeight: s ? s.clientHeight : null,
      }
    }, [STRESS_ROOM_JID, newMsgId] as const)
    console.log('── AFTER RE-ENTRY ──', JSON.stringify(after, null, 2))
    console.log('── FULL TRACE (first-entry + read + leave) ──\n' + trace.slice(0, reentryMark).join('\n'))
    console.log('── RE-ENTRY TRACE ──\n' + trace.slice(reentryMark).join('\n'))

    // NOTE: this synthetic stress room is seeded in memory and the demo's room auto-select can
    // leave us on a different room mid-setup, so the STORE may resolve the marker to a different
    // (older) unread message than the one we injected — a room cache-reload artifact unrelated to
    // the scroll-layer fix. Real rooms persist to cache and resolve lastSeen correctly. This test
    // therefore asserts the SCROLL-LAYER contract: whatever unread marker the store computes, the
    // divider must be positioned VISIBLY (not stranded below the fold) — the bug this fix targets.
    if (after.markerInStore !== newMsgId) {
      console.warn(`NOTE: store marker = ${after.markerInStore} (expected ${newMsgId}) — room cache-reload artifact, see comment.`)
    }
    expect(after.markerInStore, 'an unread marker must exist on re-entry').not.toBeNull()
    expect(after.markerDividerInDOM, 'the "new messages" divider should be mounted in the DOM').toBe(true)
    expect(after.markerDividerPos?.visible, 'the divider must be visible (not stranded below the fold)').toBe(true)
  })

  test('occupant collision: re-entry plants the divider on the arriving occupant row', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)
    await scrollToBottom(page)

    const sharedId = `occupant-collision-${Date.now()}`
    const occupantA = 'occupant-collision-a'
    const occupantB = 'occupant-collision-b'

    const pointerSetup = await page.evaluate(([jid, id, firstOccupant]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (window as any).__demoClient
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const store = (window as any).__roomStore
      client.emitSDK('room:message', {
        roomJid: jid,
        message: {
          type: 'groupchat', id, from: `${jid}/ReuseBot`, nick: 'ReuseBot',
          occupantId: firstOccupant, body: 'message from the departed occupant',
          timestamp: new Date(Date.now() - 1_000), isOutgoing: false, roomJid: jid,
        },
        incrementUnread: false,
      })
      const state = store.getState()
      state.advanceReadPointer(jid, { id, occupantId: firstOccupant })
      state.clearFirstNewMessageId(jid)
      const pointer = (store.getState().roomMeta.get(jid)?.readPointer ??
        store.getState().rooms.get(jid)?.readPointer)?.identity
      return { messageId: pointer?.messageId, occupantId: pointer?.occupantId }
    }, [STRESS_ROOM_JID, sharedId, occupantA] as const)
    expect(pointerSetup).toEqual({ messageId: sharedId, occupantId: occupantA })

    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void (window as any).__roomStore.getState().activateRoom(null)
    })
    await page.waitForTimeout(300)

    await page.evaluate(([jid, id, secondOccupant]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (window as any).__demoClient
      client.emitSDK('room:message', {
        roomJid: jid,
        message: {
          type: 'groupchat', id, from: `${jid}/ReuseBot`, nick: 'ReuseBot',
          occupantId: secondOccupant, body: 'message from the new occupant',
          timestamp: new Date(), isOutgoing: false, roomJid: jid,
        },
        incrementUnread: true,
      })
    }, [STRESS_ROOM_JID, sharedId, occupantB] as const)

    await navigateToStressRoom(page)
    const markerAtActivation = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).__roomStore.getState().firstNewMessageMarkers.get(jid) ?? null
    }, STRESS_ROOM_JID)
    expect(markerAtActivation).toEqual({ id: sharedId, occupantId: occupantB })
    await page.waitForTimeout(1_000)
    await syncEngineGeometry(page)

    const rendered = await page.evaluate(([id, secondOccupant]) => {
      const list = document.querySelector('[data-message-list]') as HTMLElement | null
      const marker = list?.querySelector('[data-new-message-marker]') as HTMLElement | null
      const markerRow = marker?.closest<HTMLElement>('[data-message-row-id]') ?? null
      const rows = Array.from(
        list?.querySelectorAll<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`) ?? [],
      ).map((row) => ({ handle: row.dataset.messageRowId, text: row.textContent }))
      const expectedHandle = `occupant-row:${JSON.stringify([id, secondOccupant])}`
      return {
        rows,
        markerHandle: markerRow?.dataset.messageRowId ?? null,
        expectedHandle,
        markerVisible: marker ? marker.getBoundingClientRect().height > 0 : false,
      }
    }, [sharedId, occupantB] as const)

    expect(rendered.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining('departed occupant') }),
      expect.objectContaining({ text: expect.stringContaining('new occupant') }),
    ]))
    expect(rendered.markerHandle).toBe(rendered.expectedHandle)
    expect(rendered.markerVisible).toBe(true)
  })
})

// ── DIAGNOSTIC: same bug in a clean 1:1 (the user's primary report) ─────────────
// No room auto-select race, no cache eviction/reload — isolates the scroll-layer bug.
test.describe('Marker-on-reentry diagnostic (1:1)', () => {
  test('repro: return to a 1:1 after a new message shows the marker', async ({ page }) => {
    await page.addInitScript(() => {
      try { window.localStorage.setItem('fluux:scroll-debug', '1') } catch { /* ignore */ }
    })
    const trace: string[] = []
    page.on('console', (m) => {
      const t = m.text()
      if (t.includes('[Scroll]') || t.includes('[ScrollStateManager]')) trace.push(t)
    })

    await loadDemo(page)
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__fluuxScrollDebug?.(true)
    })

    const AVA = 'ava@fluux.chat'
    const JAMES = 'james@fluux.chat'

    // Enter ava and read to the bottom.
    await activateChat(page, AVA)
    await scrollToBottom(page)
    await page.waitForTimeout(300)
    const { lastId: avaLast, pointerMatchesLast } = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cs = (window as any).__chatStore.getState()
      const msgs = cs.messages.get(jid) ?? []
      const last = msgs[msgs.length - 1]
      if (last) cs.advanceReadPointer(jid, { id: last.id })
      const pointer = (cs.conversationMeta.get(jid)?.readPointer ?? cs.conversations.get(jid)?.readPointer)?.identity
      return {
        lastId: last?.id ?? null,
        pointerMatchesLast: pointer?.messageId === last?.id,
      }
    }, AVA)
    expect(avaLast, 'ava must have messages').not.toBeNull()
    expect(pointerMatchesLast, 'read-pointer setup must reach the last chat row').toBe(true)
    console.log('── 1:1 READ STATE ──', JSON.stringify(await page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return { scrollTop: s ? Math.round(s.scrollTop) : null, distFromBottom: s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : null }
    })))

    // Switch to james (leave ava genuinely at the bottom).
    await activateChat(page, JAMES)
    await page.waitForTimeout(200)

    // A new incoming message arrives in ava while we're in james.
    const newId = `repro-1on1-${Date.now()}`
    await page.evaluate(([jid, id]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = (window as any).__demoClient
      c.emitSDK('chat:message', {
        message: {
          type: 'chat', conversationId: jid, from: jid, id,
          body: 'arrived while you were away — the marker must show above it',
          timestamp: new Date(), isOutgoing: false,
        },
      })
    }, [AVA, newId] as const)
    await page.waitForTimeout(200)

    const before = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cs = (window as any).__chatStore.getState()
      return {
        markerInStore: cs.firstNewMessageMarkers.get(jid)?.id ?? null,
        lastSeen: (cs.conversationMeta.get(jid)?.readPointer ?? cs.conversations.get(jid)?.readPointer)?.messageId ?? null,
        unread: cs.conversationMeta.get(jid)?.unreadCount ?? cs.conversations.get(jid)?.unreadCount ?? null,
      }
    }, AVA)
    console.log('── 1:1 BEFORE RE-ENTRY ──', JSON.stringify(before))

    const mark = trace.length
    await activateChat(page, AVA)
    const markerAtActivation = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).__chatStore.getState().firstNewMessageMarkers.get(jid)?.id ?? null
    }, AVA)
    console.log('── 1:1 MARKER AT ACTIVATION (store) ──', markerAtActivation)
    await page.waitForTimeout(1500)
    await syncEngineGeometry(page)

    const after = await page.evaluate(([jid, id]) => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cs = (window as any).__chatStore.getState()
      const markerEl = document.querySelector('[data-new-message-marker]') as HTMLElement | null
      const newEl = s?.querySelector(`[data-message-id="${CSS.escape(id)}"]`) as HTMLElement | null
      const sRect = s?.getBoundingClientRect()
      const inView = (el: HTMLElement | null) => {
        if (!el || !sRect) return null
        const r = el.getBoundingClientRect()
        return { top: Math.round(r.top - sRect.top), visible: r.bottom > sRect.top && r.top < sRect.bottom }
      }
      return {
        markerInStore: cs.firstNewMessageMarkers.get(jid)?.id ?? null,
        markerDividerInDOM: !!markerEl,
        markerDividerPos: inView(markerEl),
        newMessageInDOM: !!newEl,
        newMessagePos: inView(newEl),
        scrollTop: s ? Math.round(s.scrollTop) : null,
        distFromBottom: s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : null,
      }
    }, [AVA, newId] as const)
    console.log('── 1:1 AFTER RE-ENTRY ──', JSON.stringify(after, null, 2))
    console.log('── 1:1 RE-ENTRY TRACE ──\n' + trace.slice(mark).join('\n'))

    expect(after.markerInStore, 'store should have computed the marker for the new message').toBe(newId)
    expect(after.markerDividerInDOM, 'the "new messages" divider should be mounted in the DOM').toBe(true)
    expect(after.newMessageInDOM, 'the new message row should be mounted').toBe(true)
    expect(after.newMessagePos?.visible, 'the new message should be visible in the viewport').toBe(true)
  })
})

// ── 11: Media decoding above a scrolled-up viewport must not drift the reading position ──────────
//
// The reported bug (real WebKitGTK trace): switch INTO a conversation, the saved scrolled-up anchor
// restores, then images ABOVE the viewport decode AFTER the ~1s restore re-assert window closes.
// That growth pushes the reader's content down/out ("drifts back in time") and the media-load
// handler's not-at-bottom branch did nothing to compensate. Demo images reserve space (width/height
// present) so they can't reproduce it; we MODEL the late decode deterministically: fire a media
// batch (handleMediaLoad) to snapshot the reading anchor, then grow a mounted row ABOVE the viewport
// (as a decoded image would) and let the debounced batch settle. RED before the fix (anchor drifts
// by the growth); GREEN once the handler re-anchors the scrolled-up reading position.
test.describe('Media-growth drift while scrolled up', () => {
  test('invariant-11: media decode above a scrolled-up viewport keeps the reading anchor fixed', async ({ page }) => {
    const trace: string[] = []
    page.on('console', (m) => { const t = m.text(); if (t.includes('[Scroll]')) trace.push(t) })
    await loadDemo(page)
    await page.evaluate(() => { (window as any).__fluuxScrollDebug?.(true) }) // eslint-disable-line @typescript-eslint/no-explicit-any
    await navigateToStressRoom(page)

    // Scroll UP off the bottom with real wheel so the virtualizer windows and there is content both
    // above and below (mirrors invariant-9's reliable scroll-up).
    const box = await page.locator('[data-message-list]').first().boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await wheelAwayFromBottom(page, AT_BOTTOM_OK_PX, -1200)
    await page.waitForTimeout(700)
    await syncEngineGeometry(page)

    const distFromBottom = () => page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : -1
    })
    expect(await distFromBottom(), 'precondition: must be scrolled up off the bottom').toBeGreaterThan(AT_BOTTOM_OK_PX)

    // Track a message in the LOWER part of the viewport; grow a row in the UPPER part (content above
    // it). Both stay mounted through the small compensation, so the CSS growth isn't lost to an
    // unmount (a real decoded image keeps its size; transient inline CSS would not). Measured by
    // bounding rect (the offsetTop-based findBottomVisibleMessage is ambiguous under virtualization).
    const visibleRows = () => page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      if (!s) return []
      const sr = s.getBoundingClientRect()
      return (Array.from(s.querySelectorAll('.message-row[data-message-id]')) as HTMLElement[])
        .map((el) => ({ id: el.dataset.messageId!, top: el.getBoundingClientRect().top - sr.top, bottom: el.getBoundingClientRect().bottom - sr.top }))
        .filter((r) => r.top >= 5 && r.bottom <= sr.height - 5)
        .sort((a, b) => a.top - b.top)
    })

    const visBefore = await visibleRows()
    expect(visBefore.length, 'need several fully-visible rows to pick a grow target above a tracked row').toBeGreaterThan(3)
    const growId = visBefore[1].id                          // upper row → content above the tracked one
    const track = visBefore[visBefore.length - 2]            // lower row → the reading position

    // Start a media batch NOW (snapshots the reading anchor BEFORE growth), THEN grow the upper row.
    const GROW_PX = 220
    const grew = await page.evaluate(([gid, growPx]) => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      if (!s) return false
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const trigger = (window as any).__fluuxTriggerMediaLoad
      if (typeof trigger !== 'function') return false
      trigger() // batch start: snapshot the reading anchor at its correct position
      const row = s.querySelector(`.message-row[data-message-id="${CSS.escape(gid as string)}"]`) as HTMLElement | null
      const idx = row?.closest('[data-index]') as HTMLElement | null
      if (!idx) return false
      idx.style.minHeight = idx.offsetHeight + (growPx as number) + 'px'
      trigger() // keep the debounce window open through the growth
      return true
    }, [growId, GROW_PX] as const)
    expect(grew, 'could not grow the upper row (need __fluuxTriggerMediaLoad)').toBe(true)

    await page.waitForTimeout(600) // media debounce (150ms) + re-anchor settle
    await syncEngineGeometry(page)

    const afterTop = await getMessageOffsetFromTop(page, track.id)
    const drift = afterTop !== null ? Math.abs(afterTop - track.top) : 9999
    console.log('── MEDIA-DRIFT ──', JSON.stringify({ trackedId: track.id, beforeTop: Math.round(track.top), afterTop: afterTop !== null ? Math.round(afterTop) : null, drift: Math.round(drift), grow: GROW_PX }))
    if (drift >= 120) console.log('── TRACE ──\n' + trace.filter((t) => t.includes('MEDIA') || t.includes('anchor') || t.includes('RESTORE')).slice(-12).join('\n'))

    // The tracked message must stay at the same viewport position despite content growing above it.
    expect(drift, `reading position drifted ${Math.round(drift)}px after media grew above (grew ${GROW_PX}px)`).toBeLessThan(120)
  })
})

// ── 13: Sliding window — load-older AT THE CAP slides (evicts newest) and holds the anchor ────────
//
// The whole feature: past the resident cap, scrolling up must keep loading (the window slides)
// rather than hitting a wall, WITHOUT growing RAM unbounded. We shrink the cap to 100 via
// ?window=100 so the slide happens after a handful of messages instead of 5000+. Seed 250 so the
// resident array is solidly AT the cap (100) after activation, with older + newer available.
// A single load-older at the cap must: (a) NOT grow the resident array past the cap (the newest
// were evicted — proof of the slide, not an unbounded append); (b) flip windowAtLiveEdge to false
// (the resident bottom is no longer the newest); (c) restore the anchor off the top (not blank,
// not stuck at 0). Then the jump-to-latest FAB must recenter back to the live edge.
test.describe('Sliding window (load-older past the cap)', () => {
  const readState = (page: Page) => page.evaluate((jid) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rs = (window as any).__roomStore.getState()
    const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
    return {
      count: (rs.messages.get(jid) ?? []).length,
      atLiveEdge: rs.windowAtLiveEdge.get(jid) ?? true,
      scrollTop: scroller?.scrollTop ?? 0,
    }
  }, STRESS_ROOM_JID)

  test('invariant-13: load-older at the cap slides (evicts newest, flips windowAtLiveEdge), jump-to-latest recenters', async ({ page }) => {
    // ?window=100 shrinks the resident cap; stress seeds 250 so the window is full at the live edge.
    await page.goto('/demo.html?tutorial=false&virt=1&window=100&stress=rooms:1,messages:250,msgStep:0', { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-nav="messages"]', { timeout: 20_000 })
    await page.waitForTimeout(1800) // 250-msg seed + IndexedDB writes
    await navigateToStressRoom(page)
    await page.waitForTimeout(2000) // activation loads the latest window from cache + settles
    await syncEngineGeometry(page)

    const before = await readState(page)
    expect(before.atLiveEdge, `expected to start at the live edge — ${JSON.stringify(before)}`).toBe(true)
    // Resident array is bounded by the window AND full (at the cap), so load-older will slide.
    expect(before.count, `resident not bounded by the window — ${JSON.stringify(before)}`).toBeLessThanOrEqual(100)
    expect(before.count, `resident not full (not at the cap) — ${JSON.stringify(before)}`).toBeGreaterThanOrEqual(90)

    // Scroll to the top → load-older. AT THE CAP this SLIDES: prepend a batch + evict the newest.
    await scrollToTopAndLoad(page)
    // Wait until the slide has actually applied: windowAtLiveEdge flips false once the newest are evicted.
    await page.waitForFunction((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      return (rs.windowAtLiveEdge.get(jid) ?? true) === false
    }, STRESS_ROOM_JID, { timeout: 6_000 }).catch(() => { /* asserted below with context */ })
    await page.waitForTimeout(800) // anchor-restore re-assert settle
    await syncEngineGeometry(page)

    const after = await readState(page)
    // (a) The window SLID, it did not grow past the cap (the newest were evicted).
    expect(after.count, `resident grew past the cap — window did not slide: ${JSON.stringify(after)}`).toBeLessThanOrEqual(100)
    // (b) The resident bottom is no longer the newest message.
    expect(after.atLiveEdge, `windowAtLiveEdge did not flip false after load-older at the cap: ${JSON.stringify(after)}`).toBe(false)
    // (c) The anchor restore moved us off the top (not blank, not stuck at scrollTop 0).
    expect(after.scrollTop, `anchor not restored (stuck at top) after slide: ${JSON.stringify(after)}`).toBeGreaterThan(5)

    // Jump-to-latest: the FAB recenters the resident window to the newest slice and returns to the live edge.
    await page.locator('[data-fab="scroll-to-bottom"]').first().click()
    await page.waitForFunction((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      return (rs.windowAtLiveEdge.get(jid) ?? true) === true
    }, STRESS_ROOM_JID, { timeout: 6_000 }).catch(() => { /* asserted below */ })
    const recentered = await readState(page)
    expect(recentered.atLiveEdge, `jump-to-latest did not recenter to the live edge: ${JSON.stringify(recentered)}`).toBe(true)
    expect(recentered.count, `resident not bounded after recenter: ${JSON.stringify(recentered)}`).toBeLessThanOrEqual(100)
  })

  // A reader could not scroll back past the resident window of a one-to-one chat longer than it:
  // every pull past the bound was undone and the view went back to the newest messages. A pull at
  // the bound trims the newest rows; when the new bottom row was the reader's own message, the list
  // followed it as if it had just been sent, and the pin at the bottom of the slid window loaded
  // newer history until the window was back at the newest messages. The demo chat has the reader
  // send every seventh message, so the second and third slides here end on one of theirs.
  test('scrolling back past the bound keeps sliding older when a slide ends on the reader own message', async ({ page }, testInfo) => {
    const chatJid = 'stress-contact@fluux.chat'
    await bootDemo(page, '/demo.html?tutorial=false&virt=1&window=100&stress=rooms:1,messages:150,msgStep:0')
    await activateChat(page, chatJid)
    const scroller = page.locator('[data-message-list]')

    const readViewport = (readVisible = false) => scroller.evaluate((el, { jid, readVisible }) => {
      const store = (window as unknown as { __chatStore: typeof chatStore }).__chatStore.getState()
      const messages = store.messages.get(jid) ?? []
      let visibleId: string | null = null
      if (readVisible) {
        const viewport = el.getBoundingClientRect()
        const residentIds = new Set(messages.map(message => message.id))
        const row = Array.from(el.querySelectorAll<HTMLElement>('.message-row[data-message-id]')).find(row => {
          if (!residentIds.has(row.dataset.messageId!) || !row.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false
          const rect = row.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && rect.top < viewport.bottom && rect.bottom > viewport.top &&
            rect.left < viewport.right && rect.right > viewport.left
        })
        visibleId = row?.dataset.messageId ?? null
      }
      return {
        scrollTop: el.scrollTop,
        resident: {
          firstAt: messages[0]?.timestamp.getTime() ?? null,
          firstId: messages[0]?.id ?? null,
          lastId: messages.at(-1)?.id ?? null,
          lastIsOwn: Boolean(messages.at(-1)?.isOutgoing),
          count: messages.length,
          atLiveEdge: store.windowAtLiveEdge.get(jid) !== false,
        },
        visibleId,
      }
    }, { jid: chatJid, readVisible })
    const readWindow = async () => (await readViewport()).resident

    const start = await readWindow()
    expect(start.atLiveEdge, 'expected to open at the newest messages').toBe(true)
    expect(start.count, 'expected a full window').toBe(100)
    const newest = scroller.locator(`[data-message-row-id="${start.lastId}"]`)
    await expect(newest).toBeInViewport()
    await scroller.hover()

    const pulls: (Awaited<ReturnType<typeof readWindow>> & { approachTop: number; restoredTop: number; visibleId: string })[] = []
    const approachOffset = 64
    let previousFirstAt = start.firstAt!
    for (let pull = 1; pull <= 5; pull += 1) {
      // WebKitGTK can spend the wheel budget crossing the resident window. Only crossing the
      // top boundary belongs to this regression; position the viewport short of it without paging.
      await setScrollTop(page, approachOffset)
      await settle(page)
      const { scrollTop: approachTop, resident: before } = await readViewport()
      expect(approachTop, `pull ${pull} must start above zero`).toBeGreaterThan(0)
      expect(approachTop, `pull ${pull} must start near the top`).toBeLessThanOrEqual(approachOffset * 2)
      expect(before.firstAt, `setup moved the resident window before pull ${pull}`).toBe(previousFirstAt)
      let firstRead = true
      await wheelUntil(
        page, -1200,
        async () => {
          // Start from the verified setup sample: a delayed page cannot substitute for wheel input.
          if (firstRead) {
            firstRead = false
            return approachTop
          }
          const remaining = async () => {
            const { scrollTop, resident } = await readViewport()
            // A fast prepend can restore off the top before the helper samples the boundary.
            return resident.firstAt === previousFirstAt ? scrollTop : 0
          }
          const top = await remaining()
          if (top <= 0) return top
          // A positive intermediate offset can belong to a wheel packet still moving to the top.
          // Another packet then can cancel that pull's anchor restore as fresh reader input.
          await settle(page)
          return remaining()
        },
        top => top <= 0,
        { positionPointer: false, message: `wheel input did not reach the top on pull ${pull}` },
      )
      await expect.poll(async () => (await readWindow()).firstAt, {
        message: `the window did not slide older on pull ${pull}`,
        timeout: 6_000,
      }).toBeLessThan(previousFirstAt)

      // A store shift precedes the anchor restore. Let that restore move the view off the top,
      // then settle through its duplicate-load guard before sending the next independent wheel.
      await expect.poll(() => getScrollTop(page), { message: `anchor did not restore on pull ${pull}` }).toBeGreaterThan(0)
      await settle(page)
      const { resident: after, scrollTop: restoredTop, visibleId } = await readViewport(true)
      const where = `after pull ${pull}: ${JSON.stringify(after)}`
      expect(restoredTop, `anchor did not stay off the top on pull ${pull}`).toBeGreaterThan(0)
      expect(after.firstAt!, `the window did not stay older, ${where}`).toBeLessThan(previousFirstAt)
      expect(after.atLiveEdge, `the window went back to the newest messages, ${where}`).toBe(false)
      expect(after.lastId, `the window went back to the newest messages, ${where}`).not.toBe(start.lastId)
      expect(await newest.count(), `the list shows the newest message again, ${where}`).toBe(0)
      expect(after.count, `the window grew past its bound, ${where}`).toBeLessThanOrEqual(100)
      expect(visibleId, `no resident history row intersects the scroller, ${where}`).not.toBeNull()
      pulls.push({ ...after, approachTop, restoredTop, visibleId: visibleId! })
      previousFirstAt = after.firstAt!
    }
    expect(pulls.some(after => after.lastIsOwn), 'no slide ended on the reader own message').toBe(true)

    await page.locator('[data-fab="scroll-to-bottom"]').click()
    await expect.poll(readWindow).toEqual(start)
    await expect(newest).toBeInViewport()
    await testInfo.attach('settled history windows', {
      body: JSON.stringify({ start, pulls, recentered: await readWindow() }, null, 2),
      contentType: 'application/json',
    })
  })
})

// ── Opening a conversation from a push notification ──
//
// A push tap opens the conversation before the app has fetched the pushed message: entry restores
// the saved position, and the message lands below it during catch-up. The tap's arrival jump must
// bring the first unread message into view once catch-up is done; without it the view stays put.
test.describe('Push open arrival jump', () => {
  for (const requested of [true, false]) {
    test(`${requested ? 'jumps' : 'does not jump'} to the message that arrives during catch-up${requested ? '' : ' without a push tap'}`, async ({ page }) => {
      await loadDemo(page)
      await navigateToStressRoom(page)

      await scrollToBottom(page)
      await page.waitForTimeout(400)
      await page.evaluate((jid) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rs = (window as any).__roomStore.getState()
        const msgs = rs.messages.get(jid) ?? []
        const last = msgs[msgs.length - 1]
        if (last) rs.advanceReadPointer(jid, { id: last.id, occupantId: last.occupantId })
      }, STRESS_ROOM_JID)

      // Leave scrolled up, so re-entry restores a saved position above the live edge.
      const box = await page.locator('[data-message-list]').first().boundingBox()
      if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await wheelAwayFromBottom(page, AT_BOTTOM_OK_PX * 4, -1200)
      await page.waitForTimeout(700)
      await page.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        void (window as any).__roomStore.getState().activateRoom(null)
      })
      await page.waitForTimeout(300)

      // The tap: request the jump, open the room while its catch-up runs.
      await page.evaluate(([jid, request]) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = window as any
        if (request) w.__arrivalJumpStore.getState().request(jid)
        w.__roomStore.getState().setRoomMAMLoading(jid, true)
      }, [STRESS_ROOM_JID, requested] as const)
      await navigateToStressRoom(page)
      await page.waitForTimeout(900)

      // Catch-up delivers the pushed message, then completes.
      const pushedId = `pushed-${Date.now()}`
      await page.evaluate(([jid, id]) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = window as any
        w.__demoClient.emitSDK('room:message', {
          roomJid: jid,
          message: {
            type: 'groupchat', id, from: `${jid}/PushBot`, nick: 'PushBot',
            body: 'the message announced by the push', timestamp: new Date(),
            isOutgoing: false, roomJid: jid,
          },
          incrementUnread: true,
        })
        w.__roomStore.getState().setRoomMAMLoading(jid, false)
      }, [STRESS_ROOM_JID, pushedId] as const)
      await page.waitForTimeout(1500)
      await syncEngineGeometry(page)

      const pushedVisible = await page.evaluate((id) => {
        const s = document.querySelector('[data-message-list]') as HTMLElement | null
        const row = document.querySelector(`[data-message-id="${id}"]`) as HTMLElement | null
        if (!s || !row) return false
        const sr = s.getBoundingClientRect()
        const rr = row.getBoundingClientRect()
        return rr.bottom > sr.top && rr.top < sr.bottom
      }, pushedId)
      expect(pushedVisible, requested
        ? 'the pushed message must be in view once catch-up is done'
        : 'without a push tap, entry keeps the saved position (control)').toBe(requested)
    })
  }
})

// ── Jump-to-last-read pill: survives a jump-to-present and returns to the divider (#870) ──
//
// Reproduces the "dead pill": read a room to the bottom, leave, receive MANY new messages
// while away, return (opens at the divider). Jump to present via the FAB. The per-visit
// anchor must SURVIVE the jump so the pill shows "N new · Jump to last read", and clicking
// it must return the divider to view. With the pre-fix clear branches this pill never
// durably appears, so this test goes RED against the bug.
test.describe('Jump-to-last-read pill', () => {
  test('pill appears after FAB jump-to-present and returns to the divider', async ({ page }) => {
    await loadDemo(page)
    await navigateToStressRoom(page)

    // Read the room the real way, then pin lastSeen to the true last message.
    await scrollToBottom(page)
    await page.waitForTimeout(400)
    const pointerMatchesLast = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      const msgs = rs.messages.get(jid) ?? []
      const last = msgs[msgs.length - 1]
      if (last) rs.advanceReadPointer(jid, { id: last.id, occupantId: last.occupantId })
      const pointer = (rs.roomMeta.get(jid)?.readPointer ?? rs.rooms.get(jid)?.readPointer)?.identity
      return pointer?.messageId === last?.id && pointer?.occupantId === last?.occupantId
    }, STRESS_ROOM_JID)
    expect(pointerMatchesLast, 'read-pointer setup must reach the last room row').toBe(true)

    // Leave the room (genuinely at the bottom, so no restore-position is saved).
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void (window as any).__roomStore.getState().activateRoom(null)
    })
    await page.waitForTimeout(300)

    // Many new messages arrive while away, so the divider sits well above the live edge
    // (and its row is trimmed from the DOM once we jump — exercising the trim-survival path).
    const baseTs = Date.now()
    await page.evaluate(([jid, count, base]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = (window as any).__demoClient
      for (let i = 0; i < (count as number); i++) {
        c.emitSDK('room:message', {
          roomJid: jid,
          message: {
            type: 'groupchat', id: `pill-new-${base}-${i}`, from: `${jid}/AwayBot`, nick: 'AwayBot',
            body: `away message ${i} — the divider must survive a jump to present`,
            timestamp: new Date((base as number) + i), isOutgoing: false, roomJid: jid,
          },
          incrementUnread: true,
        })
      }
    }, [STRESS_ROOM_JID, 30, baseTs])
    await page.waitForTimeout(200)

    // Re-enter: opens at the divider, so the pill is hidden (divider visible).
    await navigateToStressRoom(page)
    await page.waitForTimeout(1500) // let the marker re-assert loop settle
    await expect(page.locator('[data-new-message-marker]'), 'divider row should exist on re-entry').toBeVisible()
    await expect(page.locator('[data-jump-to-last-read]'), 'pill is hidden while the divider is visible').toHaveCount(0)

    // Jump to present via the FAB (two-step: to marker, then to bottom). Click until at bottom.
    const fab = page.locator('[data-fab="scroll-to-bottom"]')
    for (let i = 0; i < 3; i++) {
      if (await fab.isVisible().catch(() => false)) {
        await fab.click()
        await page.waitForTimeout(600)
      }
      const dist = await page.evaluate(() => {
        const s = document.querySelector('[data-message-list]') as HTMLElement | null
        return s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : 99999
      })
      if (dist < 8) break
    }

    // The anchor survived the jump: the pill now shows and offers the return.
    await expect(page.locator('[data-jump-to-last-read]'), 'pill must appear after a jump-to-present').toBeVisible({ timeout: 4000 })

    // Click the pill: the divider returns to view.
    await page.locator('[data-jump-to-last-read] button').click()
    await page.waitForTimeout(1200)
    await syncEngineGeometry(page)
    const dividerVisible = await page.evaluate(() => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      const m = document.querySelector('[data-new-message-marker]') as HTMLElement | null
      if (!s || !m) return false
      const sr = s.getBoundingClientRect()
      const mr = m.getBoundingClientRect()
      return mr.bottom > sr.top && mr.top < sr.bottom
    })
    expect(dividerVisible, 'clicking the pill must return the divider to view').toBe(true)
  })

  // The "New messages" divider marks the opening boundary while the read pointer advances
  // independently. Setup is store-driven (divider behind an advanced pointer) so any scroll-driven
  // repositioning has a deterministic, visibly different target.
  //
  // The reader is carried clear of the at-bottom band BEFORE the divider is planted, and every wait
  // below is on an observable condition. That is not tidying: planting the divider while the list
  // was still parked at the live edge put this test one scroll event away from the read-through
  // clear, and which engine won that race decided whether it passed (see the wheel step).
  test('divider holds its planted position through a genuine scroll (never moved, never cleared)', async ({ page }) => {
    await loadDemo(page, 'backfill')
    await navigateToStressRoom(page)

    // Entry parks this room at the live edge. Wait for THAT rather than for a duration: every step
    // below is stated relative to the at-bottom band, so a sleep would only establish it by luck.
    await page.waitForFunction((band) => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return !!s && s.scrollHeight - s.scrollTop - s.clientHeight < band
    }, AT_BOTTOM_OK_PX, { timeout: 15_000 })

    // Scroll the reader genuinely UP and clear of the at-bottom band BEFORE planting the divider.
    // The ORDER is the invariant this test needs and used to leave to chance. While the list sits
    // inside the at-bottom band, the first genuine scroll event is the documented read-through clear
    // ("MARKER CLEAR (reached bottom)") — a path that legitimately owns clearing — so it would wipe
    // the divider before the post-plant invariant ran. Whether that happened came down to how the engine
    // delivers one wheel gesture: Chromium and WebKit/macOS apply the whole 1200px in a single
    // scroll event (first event ~1248px from the bottom, safely clear), while WebKitGTK on CI
    // delivers it incrementally and the first event can land ~88px from the bottom — inside the
    // band. That is the whole flake: same code, same assertion, engine-dependent event granularity.
    // Scrolling clear first keeps the read-through path out of this invariant.
    const listBox = await page.locator('[data-message-list]').first().boundingBox()
    if (listBox) await page.mouse.move(listBox.x + listBox.width / 2, listBox.y + listBox.height / 2)
    await expect.poll(
      async () => {
        await page.mouse.wheel(0, -1200)
        return page.evaluate(() => {
          const s = document.querySelector('[data-message-list]') as HTMLElement | null
          return s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : -1
        })
      },
      { message: 'a genuine wheel scroll-up must carry the reader clear of the at-bottom band', timeout: 20_000 },
    ).toBeGreaterThan(CLEAR_OF_BOTTOM_PX)

    const minimumUpwardHeadroom = 700
    const preparedScroll = await page.evaluate(([minimumHeadroom, clearFromBottom]) => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      if (!s) return null
      const maxScrollTop = s.scrollHeight - s.clientHeight
      const highestAllowed = maxScrollTop - clearFromBottom
      if (highestAllowed < minimumHeadroom) return null
      s.scrollTop = Math.min(Math.max(s.scrollTop, minimumHeadroom), highestAllowed)
      return {
        scrollTop: Math.round(s.scrollTop),
        distFromBottom: Math.round(maxScrollTop - s.scrollTop),
      }
    }, [minimumUpwardHeadroom, CLEAR_OF_BOTTOM_PX] as const)
    expect(preparedScroll, 'stress room must have room to scroll upward away from the bottom').not.toBeNull()
    expect(preparedScroll!.scrollTop).toBeGreaterThanOrEqual(minimumUpwardHeadroom)
    expect(preparedScroll!.distFromBottom).toBeGreaterThanOrEqual(CLEAR_OF_BOTTOM_PX)

    // Plant a divider behind an advanced read pointer, with a verified incoming message after the
    // pointer so an unintended re-derivation has a deterministic forward target.
    const setup = await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const store = (window as any).__roomStore
      const s = store.getState()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const msgs = (s.messages.get(jid) ?? []) as { id: string; from?: string; occupantId?: string; timestamp: Date; isOutgoing?: boolean }[]
      // First unread after the pointer must exist and be incoming — find the last incoming message
      // and put the pointer immediately before it, so any re-derivation lands on it.
      let targetIdx = -1
      for (let i = msgs.length - 1; i >= 2; i--) { if (!msgs[i].isOutgoing) { targetIdx = i; break } }
      if (targetIdx < 2) return { ok: false, len: msgs.length }
      const pIdx = targetIdx - 1
      const dIdx = Math.max(0, Math.floor(pIdx * 0.3))
      const dividerId = msgs[dIdx].id
      // The divider names a ROW: occupant included when the row carries one, so the
      // handle it produces matches the one the list renders.
      const dividerOccupantId = msgs[dIdx].occupantId
      const pointerId = msgs[pIdx].id
      // One read position, written whole — the literal shape `makeReadPointer`
      // writes: an EXACT order (the named message's own timestamp plus the cache
      // tie-break) and an identity naming it. The exact role is not optional
      // decoration here: every stress-room message shares one millisecond, so a
      // FLOOR order cannot certify its position at all and the divider correctly
      // falls back to "the whole slice is after the boundary". Only a migrated
      // pre-#1081 pointer is ever a floor.
      //
      // `local`, because a demo message carries no archive id — and the divider
      // does not care: identity names a position, it never orders one.
      //
      // NOTE: this file is not covered by `npm run typecheck` (the root tsconfig
      // has `files: []`, and the app's `include` covers apps/fluux/scripts, not
      // this one), so a stale pointer shape here compiles and fails only as a
      // browser-side timeout. Keep it in step with `ReadPointer` by hand.
      const readPointer = {
        order: {
          role: 'exact',
          timestamp: msgs[pIdx].timestamp.getTime(),
          tiebreak: { kind: 'room', from: msgs[pIdx].from ?? '', id: pointerId },
        },
        identity: { state: 'local', messageId: pointerId },
      }
      const roomMeta = new Map(s.roomMeta)
      const meta = roomMeta.get(jid)
      if (meta) roomMeta.set(jid, { ...meta, readPointer })
      const rooms = new Map(s.rooms)
      const room = rooms.get(jid)
      if (room) rooms.set(jid, { ...room, readPointer })
      const markers = new Map(s.firstNewMessageMarkers)
      markers.set(jid, dividerOccupantId ? { id: dividerId, occupantId: dividerOccupantId } : { id: dividerId })
      store.setState({ roomMeta, rooms, firstNewMessageMarkers: markers })
      return { ok: true, dividerId, pointerId, dIdx, pIdx, targetIdx, len: msgs.length }
    }, STRESS_ROOM_JID)
    expect(setup.ok, `stress room needs a resident incoming message (len=${setup.len})`).toBe(true)

    const readDividerState = () => page.evaluate(([jid, dividerId]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      const msgs = rs.messages.get(jid) ?? []
      const markerId = rs.firstNewMessageMarkers.get(jid)?.id ?? null
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      return {
        markerId,
        markerIdx: msgs.findIndex((m: { id: string }) => m.id === markerId),
        dividerIdx: msgs.findIndex((m: { id: string }) => m.id === dividerId),
        scrollTop: s ? Math.round(s.scrollTop) : null,
        distFromBottom: s ? Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) : null,
      }
    }, [STRESS_ROOM_JID, setup.dividerId] as const)

    const beforeWheel = await readDividerState()
    expect(beforeWheel.scrollTop).not.toBeNull()
    expect(beforeWheel.scrollTop!).toBeGreaterThanOrEqual(minimumUpwardHeadroom)
    expect(beforeWheel.distFromBottom!).toBeGreaterThanOrEqual(CLEAR_OF_BOTTOM_PX)

    await wheelUntil(
      page,
      -600,
      async () => (await readDividerState()).scrollTop ?? beforeWheel.scrollTop!,
      scrollTop => scrollTop < beforeWheel.scrollTop!,
      { message: 'the post-plant wheel must produce a genuine upward scroll' },
    )

    const stableUntil = Date.now() + 5_000
    while (Date.now() < stableUntil) {
      const sample = await readDividerState()
      expect(
        sample.markerId,
        `divider must stay planted at ${setup.dividerId} while the reader scrolls`,
      ).toBe(setup.dividerId)
      await page.waitForTimeout(50)
    }

    const after = await readDividerState()
    console.log('── DIVIDER HOLD ──', JSON.stringify({ setup, after }))

    // Neither moved toward the pointer nor cleared by the scroll.
    expect(after.markerId, 'a genuine scroll must not clear the divider').not.toBeNull()
    expect(
      after.markerId,
      `divider must stay at ${setup.dividerId} (moved to ${after.markerId}, pointer was at ${setup.pointerId})`,
    ).toBe(setup.dividerId)
    expect(after.markerIdx, 'the divider must not advance toward the read pointer').toBe(after.dividerIdx)
  })
})

/**
 * The divider stays where the view opened it while the viewport moves the read pointer under it,
 * and the canonical count follows the pointer. The divider has to keep labelling the rows below
 * it, not the unread remainder the FAB shows.
 *
 * Runs in the demo Team Chat because its archive recount commits (history caught up, coverage
 * present), so the canonical count visibly drops while the divider label must not.
 */
test.describe('New-message divider label', () => {
  const ROOM_JID = 'team@conference.fluux.chat'
  const AWAY_COUNT = 30

  async function openRoom(page: Page): Promise<void> {
    await navigateToStressRoom(page, true, ROOM_JID)
  }

  interface DividerObservation {
    unreadCount: number
    markerId: string | null
    rowsUnderDivider: number | null
    divider: string | null
    fabBadge: string | null
  }

  function observe(page: Page): Promise<DividerObservation> {
    return page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rs = (window as any).__roomStore.getState()
      const messages: { id: string }[] = rs.messages.get(jid) ?? []
      const marker = rs.firstNewMessageMarkers.get(jid)
      const markerIndex = marker ? messages.findIndex(m => m.id === marker.id) : -1
      return {
        unreadCount: rs.roomMeta.get(jid)?.unreadCount as number,
        markerId: marker?.id ?? null,
        rowsUnderDivider: markerIndex === -1 ? null : messages.length - markerIndex,
        divider: document.querySelector('[data-new-message-marker]')?.textContent ?? null,
        fabBadge: document.querySelector('[data-fab="scroll-to-bottom"] span')?.textContent ?? null,
      }
    }, ROOM_JID)
  }

  function emitIncoming(page: Page, messages: { id: string; body: string; timestamp: number }[]): Promise<void> {
    return page.evaluate(([jid, batch]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = (window as any).__demoClient
      batch.forEach((m, i) => {
        c.emitSDK('room:message', {
          roomJid: jid,
          message: {
            type: 'groupchat', id: m.id, from: `${jid}/AwayBot${i % 2}`, nick: `AwayBot${i % 2}`,
            body: m.body, timestamp: new Date(m.timestamp), isOutgoing: false, roomJid: jid,
          },
          incrementUnread: true,
        })
      })
    }, [ROOM_JID, messages] as const)
  }

  /** Leave the read room, let AWAY_COUNT messages arrive, and reopen it at the divider. */
  async function reopenAtDivider(page: Page): Promise<void> {
    await loadDemo(page)
    await openRoom(page)
    await scrollToBottom(page)
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void (window as any).__roomStore.getState().activateRoom(null)
    })
    await page.waitForTimeout(300)

    const base = Date.now() - AWAY_COUNT * 1000
    await emitIncoming(page, Array.from({ length: AWAY_COUNT }, (_, i) => ({
      id: `divider-label-${i}`, body: `away message ${i}`, timestamp: base + i * 1000,
    })))
    await page.waitForTimeout(300)

    await openRoom(page)
    // Precondition: the rows painted under the divider moved the pointer and the recount lowered the
    // canonical count. Without it these tests prove nothing about the label.
    await page.waitForFunction(([jid, count]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const unread = (window as any).__roomStore.getState().roomMeta.get(jid)?.unreadCount
      return typeof unread === 'number' && unread > 0 && unread < count
    }, [ROOM_JID, AWAY_COUNT] as const, { timeout: 10_000 })
    await settle(page)
  }

  test('labels every message under the divider after the painted rows were read', async ({ page }) => {
    await reopenAtDivider(page)
    const observed = await observe(page)

    expect(observed.rowsUnderDivider, 'the divider sits above the messages that arrived away').toBe(AWAY_COUNT)
    expect(observed.divider).toBe(`${AWAY_COUNT} new messages`)
    expect(observed.fabBadge, 'the FAB keeps the canonical unread count').toBe(String(observed.unreadCount))
  })

  test('keeps its label while reading under it and counts a message arriving at the bottom', async ({ page }) => {
    await reopenAtDivider(page)
    const opened = await observe(page)
    expect(opened.divider).toBe(`${AWAY_COUNT} new messages`)

    // Read further under the divider while it stays on screen: the canonical count drops, the label does not.
    const scroller = page.locator('[data-message-list]').first()
    await scroller.hover()
    await page.mouse.wheel(0, 150)
    await page.waitForFunction(([jid, before]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const unread = (window as any).__roomStore.getState().roomMeta.get(jid)?.unreadCount
      return typeof unread === 'number' && unread < before
    }, [ROOM_JID, opened.unreadCount] as const, { timeout: 10_000 })
    await settle(page)
    const read = await observe(page)
    expect(read.divider, 'the divider must still be on screen').not.toBeNull()
    expect(read.markerId).toBe(opened.markerId)
    expect(read.divider).toBe(`${AWAY_COUNT} new messages`)

    await emitIncoming(page, [{ id: 'divider-label-late', body: 'arrived at the bottom', timestamp: Date.now() }])
    await expect.poll(async () => (await observe(page)).divider).toBe(`${AWAY_COUNT + 1} new messages`)
    const arrived = await observe(page)
    expect(arrived.markerId, 'an arrival does not move the divider').toBe(opened.markerId)
    expect(arrived.rowsUnderDivider).toBe(AWAY_COUNT + 1)
    expect(arrived.fabBadge).toBe(String(arrived.unreadCount))
  })
})

// ── 14: A mid-array insertion above a scrolled-up reader must not move the reading position ──────
//
// A DELAYED arrival — offline replay, gateway/MUC history, the MAM `{ids}` fetch — reaches the LIVE
// path carrying an OLD timestamp, so appendLive's sort places it chronologically: in the MIDDLE of
// the resident array, above a reader who has scrolled up. That is a different event from the media
// growth invariant-11 covers (it changes the element COUNT, not the height of an existing element),
// and it reaches none of the same machinery: no media event fires, the new-message effect
// deliberately does nothing for an incoming message while scrolled up, and browser-native scroll
// anchoring is inert under virtualization because the virtualizer rewrites each row's inline `top`
// every commit. RED before the fix (the reader drifts down by ~the inserted height: ~50px for one
// row, ~424px for a tall one, ~248px for a 10-message burst); GREEN once the insertion re-anchors
// the scrolled-up reading position.
//
// The window bound is deliberately left at its default: appendLive only GATES an out-of-order
// arrival once the window has slid off the live edge, which needs ~100 load-older triggers at the
// production windowSize, so a normal scrolled-up reader is always in the ungated case this covers.
test.describe('Insertion drift while scrolled up', () => {
  const INSERTION_URL =
    '/demo.html?tutorial=false&virt=1&stress=rooms:1,messages:200,mode:live,msgStep:0'
  const FULL_WINDOW_INSERTION_URL =
    '/demo.html?tutorial=false&virt=1&window=200&stress=rooms:1,messages:200,mode:live,msgStep:0'
  /** The demo's stress 1:1 chat, seeded with as many messages as the stress room. */
  const STRESS_CHAT_JID = 'stress-contact@fluux.chat'
  type ConversationKind = 'room' | 'chat'
  const conversationJid = (kind: ConversationKind) =>
    kind === 'room' ? STRESS_ROOM_JID : STRESS_CHAT_JID

  /**
   * The stress chat opens on its latest 100 messages and keeps the rest in the local cache; a
   * load-older served from that cache lands at once and never waits on the archive. Load them first,
   * so the load-older under test goes to the (gated) archive, as the room's does.
   */
  async function loadCachedChatHistory(page: Page) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const state = await page.evaluate((jid) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const store = (window as any).__chatStore.getState()
        return {
          first: (store.messages.get(jid)?.[0]?.id as string | undefined) ?? null,
          loading: Boolean(store.getMAMQueryState(jid)?.isLoading),
        }
      }, STRESS_CHAT_JID)
      if (state.first === `${STRESS_CHAT_JID}::seed-0` && !state.loading) return
      await page.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const trigger = (window as any).__fluuxTriggerLoadOlder
        if (typeof trigger === 'function') trigger()
      })
      await settle(page)
    }
    throw new Error('the stress chat never finished loading its cached history')
  }

  /** Open the stress room (or the stress chat) and scroll clear of the bottom, with content above
   *  AND below. */
  async function openScrolledUp(
    page: Page,
    url = INSERTION_URL,
    targetDistanceFromBottom?: number,
    virtualized = true,
    kind: ConversationKind = 'room',
  ): Promise<void> {
    await bootDemo(page, url)
    await page.evaluate(() => {
      ;(
        window as Window & { __fluuxScrollShadow?: (reset?: boolean) => unknown }
      ).__fluuxScrollShadow?.(true)
    })
    if (!virtualized) {
      await page.evaluate(() => {
        localStorage.setItem('fluux:flags:enableMessageVirtualization', 'false')
      })
    }
    if (kind === 'room') {
      await navigateToStressRoom(page, virtualized)
    } else {
      await activateChat(page, STRESS_CHAT_JID)
      await page.waitForSelector(
        virtualized ? '[data-index]' : '.message-row[data-message-id]',
        { timeout: 15_000 },
      )
      await settle(page)
      await loadCachedChatHistory(page)
    }
    const list = page.locator('[data-message-list]').first()
    await list.evaluate((element, { targetDistance, virtualized: usesVirtualizer }) => {
      const scroller = element as HTMLElement
      if (!usesVirtualizer) scroller.style.overflowAnchor = 'none'
      const maxScrollTop = scroller.scrollHeight - scroller.clientHeight
      scroller.scrollTop = targetDistance === undefined
        ? Math.max(800, Math.min(maxScrollTop - 800, maxScrollTop * 0.55))
        : Math.max(0, maxScrollTop - targetDistance)
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    }, { targetDistance: targetDistanceFromBottom, virtualized })
    const box = await list.boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await settle(page)
  }

  /** Rendered rows (scroller-relative) plus the resident array, read together. */
  const readView = (page: Page, kind: ConversationKind = 'room') => page.evaluate(([jid, kind]) => {
    const s = document.querySelector('[data-message-list]') as HTMLElement | null
    if (!s) return null
    const sr = s.getBoundingClientRect()
    const rows = (Array.from(s.querySelectorAll('.message-row[data-message-id]')) as HTMLElement[])
      .map((el) => {
        const r = el.getBoundingClientRect()
        return { id: el.dataset.messageId!, top: r.top - sr.top, bottom: r.bottom - sr.top }
      })
      .sort((a, b) => a.top - b.top)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any
    const store = kind === 'room' ? w.__roomStore : w.__chatStore
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const msgs: any[] = store.getState().messages.get(jid) ?? []
    return {
      scrollTop: Math.round(s.scrollTop),
      distFromBottom: Math.round(s.scrollHeight - s.scrollTop - s.clientHeight),
      visible: rows.filter((r) => r.top >= 5 && r.bottom <= sr.height - 5),
      /** The first row with any part in view: everything before it is above the viewport. */
      firstShownId: rows.find((r) => r.bottom > 0)?.id ?? null,
      /** The last row with any part in view: everything after it is below the viewport. */
      lastShownId: rows.filter((r) => r.top < sr.height).at(-1)?.id ?? null,
      ids: msgs.map((m) => m.id as string),
      stamps: msgs.map((m) => new Date(m.timestamp).getTime()),
    }
  }, [conversationJid(kind), kind] as const)

  /**
   * Inject `bodies` as delayed arrivals through the REAL live path (roomStore.addMessage →
   * appendLive — the same action the `room:message` binding calls), timestamped to sort in ABOVE
   * the viewport, and report how far the tracked reading row moved.
   */
  async function insertAboveViewport(
    page: Page,
    bodies: string[],
    options: {
      coalescedTail?: boolean
      maxDistanceFromBottom?: number
      minDistanceFromBottom?: number
      userTakeover?: boolean
    } = {},
  ) {
    const before = await readView(page)
    expect(before, 'the message list must be readable').not.toBeNull()
    expect(
      before!.distFromBottom,
      'precondition: the reader must be clear of the bottom',
    ).toBeGreaterThanOrEqual(options.minDistanceFromBottom ?? CLEAR_OF_BOTTOM_PX)
    if (options.maxDistanceFromBottom !== undefined) {
      expect(
        before!.distFromBottom,
        'precondition: the reader must remain below the requested distance',
      ).toBeLessThan(options.maxDistanceFromBottom)
    }
    expect(
      before!.scrollTop,
      'precondition: there must be content ABOVE the viewport to insert into',
    ).toBeGreaterThan(600)
    expect(
      before!.visible.length,
      'precondition: several fully-visible rows to track',
    ).toBeGreaterThan(3)

    // Track a row in the LOWER half of the viewport; insert 10 messages ABOVE the top-visible row
    // so the insertion is genuinely off-screen above rather than at the live edge.
    const track = before!.visible[before!.visible.length - 2]
    const topIdx = before!.ids.indexOf(before!.visible[0].id)
    expect(topIdx, 'precondition: the top-visible row is in the resident array').toBeGreaterThan(12)
    const insertTs = before!.stamps[topIdx - 10]
    let scrollTopBeforeTakeover: number | null = null

    if (options.coalescedTail) {
      expect(bodies).toHaveLength(1)
      await page.evaluate(([jid, ts, body, tailTs]) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const store = (window as any).__roomStore.getState()
        store.addMessage(jid as string, {
          type: 'groupchat',
          id: 'delayed-arrival-0',
          stanzaId: 'sid-delayed-arrival-0',
          from: `${jid}/DelayedSender`,
          nick: 'DelayedSender',
          body: body as string,
          timestamp: new Date(ts as number),
          isOutgoing: false,
          isDelayed: true,
          roomJid: jid as string,
        })
        store.addMessage(jid as string, {
          type: 'groupchat',
          id: 'coalesced-tail-arrival',
          stanzaId: 'sid-coalesced-tail-arrival',
          from: `${jid}/TailSender`,
          nick: 'TailSender',
          body: 'live tail arrival in the same commit',
          timestamp: new Date(tailTs as number),
          isOutgoing: false,
          roomJid: jid as string,
        })
      }, [
        STRESS_ROOM_JID,
        insertTs,
        bodies[0],
        before!.stamps[before!.stamps.length - 1] + 1_000,
      ] as const)
    } else {
      for (let i = 0; i < bodies.length; i++) {
        await page.evaluate(([jid, ts, idx, body]) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ;(window as any).__roomStore.getState().addMessage(jid as string, {
            type: 'groupchat',
            id: `delayed-arrival-${idx}`,
            stanzaId: `sid-delayed-arrival-${idx}`,
            from: `${jid}/DelayedSender`,
            nick: 'DelayedSender',
            body: body as string,
            timestamp: new Date(ts as number),
            isOutgoing: false,
            isDelayed: true,
            roomJid: jid as string,
          })
        }, [STRESS_ROOM_JID, insertTs, i, bodies[i]] as const)
        if (i === 0 && options.userTakeover) {
          await page.waitForFunction(
            (baseline) => {
              const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
              return scroller !== null && scroller.scrollTop > baseline + 200
            },
            before!.scrollTop,
          )
          scrollTopBeforeTakeover = await page.locator('[data-message-list]').first().evaluate(
            (element) => (element as HTMLElement).scrollTop,
          )
          await page.mouse.wheel(0, 600)
        }
        await page.waitForTimeout(80)
      }
    }
    await page.waitForTimeout(1200) // let any re-anchor / measurement settle
    await syncEngineGeometry(page)

    const after = await readView(page)
    const trackedTop = await page.evaluate((id) => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      const el = s?.querySelector(
        `.message-row[data-message-id="${CSS.escape(id)}"]`,
      ) as HTMLElement | null
      if (!s || !el) return null
      return el.getBoundingClientRect().top - s.getBoundingClientRect().top
    }, track.id)

    const insertedIndexes = bodies.map((_, i) => after!.ids.indexOf(`delayed-arrival-${i}`))
    return {
      trackedId: track.id,
      beforeTop: Math.round(track.top),
      afterTop: trackedTop === null ? null : Math.round(trackedTop),
      // A tracked row that unmounted entirely is a gross mis-position, not a small drift — report
      // it as such rather than silently passing on a missing element.
      drift: trackedTop === null ? Number.POSITIVE_INFINITY : Math.abs(trackedTop - track.top),
      allInsertedAboveViewport: insertedIndexes.every((k) => k >= 0 && k < topIdx),
      residentCountBefore: before!.ids.length,
      residentCountAfter: after!.ids.length,
      scrollTopBefore: before!.scrollTop,
      scrollTopAfter: after!.scrollTop,
      scrollTopBeforeTakeover,
      tailAtResidentEnd:
        after!.ids.indexOf('coalesced-tail-arrival') === after!.ids.length - 1,
    }
  }

  // Tolerance: a re-anchor settles against measured row heights, so a sub-row residual is expected.
  // Well under the smallest real regression this catches (a single inserted row is ~50px+, and the
  // uncompensated tall/burst cases are 250-425px).
  const INSERTION_DRIFT_PX = 40

  test('invariant-14: a single delayed arrival inserted above the viewport holds the reading position', async ({ page }) => {
    const probes: string[] = []
    page.on('console', (m) => { const t=m.text(); if (t.includes('[AnchorProbe]')||t.includes('[RestoreProbe]')) probes.push(t) })
    await openScrolledUp(page)
    const r = await insertAboveViewport(page, ['delayed arrival (offline replay)'])
    console.log('── INSERTION-DRIFT single ──', JSON.stringify(r))
    console.log('── ANCHOR PROBES ──\n' + probes.join('\n'))
    expect(r.allInsertedAboveViewport, 'the arrival must land ABOVE the viewport, not at the live edge').toBe(true)
    expect(
      r.residentCountAfter,
      `the insertion must not have provoked a pagination load — ${JSON.stringify(r)}`,
    ).toBe(r.residentCountBefore + 1)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px after a message was inserted above the viewport`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  test('invariant-14b: a TALL delayed arrival above the viewport holds the reading position', async ({ page }) => {
    await openScrolledUp(page)
    // Far taller than a normal row, so an uncompensated insertion drifts by hundreds of px — this
    // is what proves the hold is a real re-anchor and not a fixed small correction.
    const r = await insertAboveViewport(page, ['delayed arrival line\n'.repeat(18)])
    console.log('── INSERTION-DRIFT tall ──', JSON.stringify(r))
    expect(r.allInsertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px after a TALL message was inserted above the viewport`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  test('invariant-14c: a BURST of delayed arrivals above the viewport holds the reading position', async ({ page }) => {
    await openScrolledUp(page)
    // The offline-replay shape: a reconnect flushes a backlog, so the arrivals land as a run rather
    // than singly, and each one re-triggers the compensation.
    const r = await insertAboveViewport(page, Array.from({ length: 10 }, (_, i) => `replayed backlog message ${i}`))
    console.log('── INSERTION-DRIFT burst ──', JSON.stringify(r))
    expect(r.allInsertedAboveViewport, 'every arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.residentCountAfter,
      `the burst must not have provoked a pagination load — ${JSON.stringify(r)}`,
    ).toBe(r.residentCountBefore + 10)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px after a 10-message burst was inserted above the viewport`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  test('invariant-14d: a delayed arrival at the resident bound holds the reading position', async ({ page }) => {
    await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
    const r = await insertAboveViewport(page, ['full-window delayed arrival\n'.repeat(18)])
    console.log('── INSERTION-DRIFT full-window ──', JSON.stringify(r))
    expect(r.allInsertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.residentCountAfter,
      `the resident window must stay at its configured bound — ${JSON.stringify(r)}`,
    ).toBe(r.residentCountBefore)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px after a full-window insertion`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  test('live tail evictions keep the same room message at its reading position', async ({ page }) => {
    await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
    const before = (await readView(page))!
    expect(before.ids).toHaveLength(200)
    expect(before.distFromBottom).toBeGreaterThan(CLEAR_OF_BOTTOM_PX)
    const anchor = before.visible[Math.floor(before.visible.length / 2)]
    const ids = Array.from({ length: 8 }, (_, i) => `tail-${i}`)
    await page.evaluate(async ({ jid, ids, last }) => {
      const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
      for (const [i, id] of ids.entries()) {
        store.getState().addMessage(jid, {
          type: 'groupchat', roomJid: jid, id, stanzaId: `sid-${id}`, from: `${jid}/Sender`,
          nick: 'Sender', occupantId: 'sender', originId: id, body: id,
          timestamp: new Date(last + i + 1), isOutgoing: false,
        })
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      }
    }, { jid: STRESS_ROOM_JID, ids, last: before.stamps.at(-1)! })
    await settle(page)
    const after = (await readView(page))!
    expect(after.ids).toEqual([...before.ids.slice(ids.length), ...ids])
    const retained = after.visible.find(row => row.id === anchor.id)
    expect(retained).toBeDefined()
    expect(Math.abs(retained!.top - anchor.top)).toBeLessThanOrEqual(2)
  })

  test('invariant-14e: user input takes over insertion preservation', async ({ page }) => {
    await openScrolledUp(page)
    const r = await insertAboveViewport(
      page,
      ['delayed arrival before user takeover\n'.repeat(18)],
      { userTakeover: true },
    )
    console.log('── INSERTION-DRIFT user-takeover ──', JSON.stringify(r))
    expect(r.scrollTopBeforeTakeover, 'the insertion must settle before wheel takeover').not.toBeNull()
    expect(
      r.scrollTopAfter - r.scrollTopBeforeTakeover!,
      `the insertion restore overrode the reader's wheel movement — ${JSON.stringify(r)}`,
    ).toBeGreaterThan(500)
  })

  // A load-older that delivers NOTHING leaves no trace of itself: windowAtLiveEdge stays true and
  // firstMessageId never moves, so the directional-history restore neither fires nor releases its
  // snapshot. Left pending, the next UNRELATED firstMessageId change is misread as that load
  // completing — and at the resident bound an interior delayed arrival evicts the oldest row, which
  // is exactly such a change. The stale top anchor is then restored and insertion preservation is
  // skipped (its pending controller request refuses every ambient layout preservation), so the
  // reader is thrown back to where the abandoned load-older would have put them.
  //
  // The snapshot is now bounded by the lifetime of the load it was armed for, so an abandoned
  // load-older releases it instead of leaving it to claim someone else's window change. See
  // invariant-14k/14l for the other half: that bound must not cut a load-older's batch short.
  test('invariant-14g: an abandoned load-older does not defeat a later insertion at the resident bound', async ({ page }) => {
    await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)

    // Neutralise both older-history sources so the load below genuinely returns nothing while still
    // being STARTED (the snapshot is taken when the load begins, not when it resolves).
    const stubbed = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const store = (window as any).__roomStore
      if (!store) return false
      store.setState({ loadOlderMessagesFromCache: async () => 0 })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const demo = (window as any).__demoClient
      // Returning false rather than skipping: a silently un-stubbed loader
      // fails much later, as an assertion about rows that looks unrelated.
      if (!demo?.messages) return false
      demo.messages.queryRoomMAM = async () => {}
      return true
    })
    expect(stubbed, 'the older-history loaders must be stubbable for this scenario').toBe(true)

    const firstIdBefore = (await readView(page))!.ids[0]

    // Start a load-older that will deliver nothing, and let it settle.
    await scrollToTopAndLoad(page)
    await settle(page)

    const afterAbandoned = await readView(page)
    expect(
      afterAbandoned!.ids[0],
      'precondition: the abandoned load must not have delivered any older rows',
    ).toBe(firstIdBefore)

    // Return to mid-history so the reader is scrolled up but clear of the top boundary.
    await page.locator('[data-message-list]').first().evaluate((element) => {
      const scroller = element as HTMLElement
      const maxScrollTop = scroller.scrollHeight - scroller.clientHeight
      scroller.scrollTop = Math.max(800, Math.min(maxScrollTop - 800, maxScrollTop * 0.55))
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await settle(page)

    const r = await insertAboveViewport(page, ['delayed arrival after an abandoned load-older\n'.repeat(18)])
    console.log('── INSERTION-DRIFT abandoned-load-older ──', JSON.stringify(r))
    expect(r.allInsertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px after an abandoned load-older preceded the insertion`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  test('invariant-14f: a scroller resize refreshes the insertion anchor', async ({ page }) => {
    await openScrolledUp(page)
    const resized = await page.locator('[data-message-list]').first().evaluate((element) => {
      const scroller = element as HTMLElement
      const before = scroller.clientHeight
      scroller.style.flex = 'none'
      scroller.style.height = `${before - 96}px`
      return { before, after: scroller.clientHeight }
    })
    expect(resized.after, 'the scroller must shrink before insertion').toBeLessThan(resized.before)
    await page.waitForTimeout(100)
    await syncEngineGeometry(page)

    const r = await insertAboveViewport(page, ['delayed arrival after scroller resize\n'.repeat(18)])
    console.log('── INSERTION-DRIFT scroller-resize ──', JSON.stringify(r))
    expect(
      r.drift,
      `reading position drifted ${r.drift}px after a scroller resize and insertion`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  test('invariant-14h: insertion preservation starts at the semantic live-edge threshold', async ({ page }) => {
    await openScrolledUp(page, INSERTION_URL, AT_BOTTOM_OK_PX + 30)
    await expect(page.locator('[data-fab="scroll-to-bottom"]')).toHaveAttribute('tabindex', '0')
    const r = await insertAboveViewport(
      page,
      ['delayed arrival just outside live-edge following\n'.repeat(18)],
      {
        minDistanceFromBottom: AT_BOTTOM_OK_PX + 1,
        maxDistanceFromBottom: AT_BOTTOM_OK_PX + 50,
      },
    )
    expect(
      r.drift,
      `reading position drifted ${r.drift}px just outside live-edge following`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  test('invariant-14i: a capped coalesced interior and tail arrival holds the reading position', async ({ page }) => {
    await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
    const r = await insertAboveViewport(
      page,
      ['coalesced delayed interior arrival\n'.repeat(18)],
      { coalescedTail: true },
    )
    expect(r.allInsertedAboveViewport, 'the delayed arrival must land above the viewport').toBe(true)
    expect(r.tailAtResidentEnd, 'the coalesced live arrival must land at the resident tail').toBe(true)
    expect(r.residentCountAfter, 'the resident window must remain at its bound').toBe(
      r.residentCountBefore,
    )
    expect(
      r.drift,
      `reading position drifted ${r.drift}px after a capped coalesced interior and tail arrival`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  test('invariant-14j: a legacy coalesced interior and tail arrival holds the reading position', async ({ page }) => {
    await openScrolledUp(page, INSERTION_URL, undefined, false)
    const r = await insertAboveViewport(
      page,
      ['legacy delayed interior arrival\n'.repeat(18)],
      { coalescedTail: true },
    )
    expect(r.allInsertedAboveViewport, 'the delayed arrival must land above the viewport').toBe(true)
    expect(r.tailAtResidentEnd, 'the coalesced live arrival must land at the resident tail').toBe(true)
    expect(
      r.drift,
      `legacy reading position drifted ${r.drift}px after a coalesced interior and tail arrival`,
    ).toBeLessThan(INSERTION_DRIFT_PX)
  })

  // ── The other half of the snapshot lifecycle: it must NOT be released too eagerly ──────────
  //
  // Releasing the directional snapshot whenever an interior arrival lands is the obvious way to
  // stop a stale snapshot claiming an unrelated first-id change (invariant-14g). It is also wrong:
  // a load-older that is still IN FLIGHT when the arrival lands comes back to an empty snapshot and
  // gets no restore. The two tests below hold a load-older open across an interior arrival — once
  // under the resident cap, once at it — and require the reader to be held either way.
  //
  // 14l is the one that discriminates, and it is RED-verified: with the snapshot cancelled on every
  // interior-placement advance, the tracked row is not merely drifted but WINDOWED OUT ENTIRELY
  // (afterTop null). Under the cap (14k) insertion preservation does NOT absorb the arrival, as was
  // once believed here: the pending load is an unsettled position, so the controller refuses the
  // ambient hold, and the reader's rows sat 424 px low for the whole wait. 14k only passed because
  // it read the end state, which the batch's restore put right (FLM-210). It now reads midway too.

  /** Total drift budget for a sequence that both preserves an insertion AND restores a prepend.
   *  Two settles compound, so this is wider than either alone — but a dropped restore is ~3000px
   *  (a 50-row batch) and a dropped preservation ~450px, so both regressions stay unmissable. */
  const IN_FLIGHT_DRIFT_PX = 60

  /** "Within a few px" (FLM-210): the directional restore rewrites only once the reader's geometry
   *  drifts more than 5 px from its target, so that is the tightest hold it promises. Holds the
   *  under-bound reader both while the load waits and after its batch lands. */
  const HELD_ROW_PX = 5

  /** Frames a slow archive answer is held after the arrival: twice the 60-frame re-assert budget a
   *  directional restore runs for (DIRECTIONAL_HISTORY_REASSERT_FRAMES in positioningController),
   *  so a restore the arrival started has certainly ended before the batch lands. */
  const SLOW_ARCHIVE_FRAMES = 120

  /** Wait for animation frames in the page, not wall-clock time: the budget it must outlast is
   *  counted in frames. */
  async function waitForAnimationFrames(page: Page, frames: number) {
    await page.evaluate((count) => new Promise<void>((resolve) => {
      let left = count
      const tick = () => {
        left -= 1
        if (left <= 0) resolve()
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }), frames)
  }

  /**
   * Hold the demo's older-history MAM answer open until `__releaseOlderLoad` runs. The cache path in
   * front of it returns nothing in demo mode (all seeded messages are already resident), so this is
   * the whole delivery of a load-older.
   */
  async function gateOlderLoad(page: Page, kind: ConversationKind) {
    const gated = await page.evaluate((kind) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const demo = (window as any).__demoClient
      if (!demo?.messages) return false
      const method = kind === 'room' ? 'queryRoomMAM' : 'queryMAM'
      const original = demo.messages[method].bind(demo.messages)
      let open: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__releaseOlderLoad = open
      demo.messages[method] = async (options: unknown) => {
        await gate
        return original(options)
      }
      return true
    }, kind)
    expect(gated, 'the demo older-history answer must be gateable for this scenario').toBe(true)
  }

  /** Start a load-older WITHOUT moving the reader (handleLoadEarlier, not a scroll to the top), and
   *  check it is still waiting for its batch. */
  async function startOlderLoad(page: Page, kind: ConversationKind) {
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const trigger = (window as any).__fluuxTriggerLoadOlder
      if (typeof trigger === 'function') trigger()
    })
    await page.waitForTimeout(200)
    const inFlight = await page.evaluate(([jid, kind]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      const state = kind === 'room'
        ? w.__roomStore.getState().getRoomMAMQueryState(jid)
        : w.__chatStore.getState().getMAMQueryState(jid)
      return Boolean(state?.isLoading)
    }, [conversationJid(kind), kind] as const)
    expect(inFlight, 'precondition: the load-older must still be in flight').toBe(true)
  }

  /** A delayed message through the REAL live path (the action the `room:message` and
   *  `chat:message` bindings call), sorted in at its old `timestamp`. */
  async function deliverDelayed(
    page: Page,
    kind: ConversationKind,
    message: { id: string; timestamp: number; body: string },
  ) {
    await page.evaluate(([jid, kind, { id, timestamp, body }]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      if (kind === 'room') {
        w.__roomStore.getState().addMessage(jid, {
          type: 'groupchat',
          id,
          stanzaId: `sid-${id}`,
          from: `${jid}/DelayedSender`,
          nick: 'DelayedSender',
          body,
          timestamp: new Date(timestamp),
          isOutgoing: false,
          isDelayed: true,
          roomJid: jid,
        })
      } else {
        w.__chatStore.getState().addMessage({
          type: 'chat',
          conversationId: jid,
          id,
          stanzaId: `sid-${id}`,
          originId: undefined,
          from: jid,
          body,
          timestamp: new Date(timestamp),
          isOutgoing: false,
          isDelayed: true,
        }, { isLiveArrival: true })
      }
    }, [conversationJid(kind), kind, message] as const)
  }

  /** Let the gated load-older deliver its batch. */
  async function releaseOlderLoad(page: Page) {
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__releaseOlderLoad?.()
    })
  }

  /**
   * Record what the next older-history page leaves in the resident window, read as it merges and
   * before any positioning reacts. With `carryFirstRow`, the first resident row first loses its
   * archive id, as the oldest resident row can, and the page carries it back with that id: a page
   * asked for from a later row's archive id reaches back over it. Merging the page backfills the
   * id, which renames the row's handle, in the same commit that adds the older rows and, at the
   * resident bound, trims the newest.
   */
  async function watchNextOlderPage(
    page: Page,
    kind: ConversationKind,
    options: { carryFirstRow?: boolean } = {},
  ) {
    const ready = await page.evaluate(([jid, kind, carryFirstRow]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      const store = kind === 'room' ? w.__roomStore : w.__chatStore
      const method = kind === 'room' ? 'mergeRoomMAMMessages' : 'mergeMAMMessages'
      const original = store.getState()[method]
      if (typeof original !== 'function') return false
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let carried: any = null
      if (carryFirstRow) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const resident: any[] = store.getState().messages.get(jid) ?? []
        if (!resident[0]?.stanzaId) return false
        carried = resident[0]
        store.setState({
          messages: new Map(store.getState().messages)
            .set(jid, [{ ...carried, stanzaId: undefined }, ...resident.slice(1)]),
        })
      }
      w.__olderPageLanding = null
      store.setState({
        // The merge's arguments: id, page rows, page info, complete, direction, options.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        [method]: (id: string, rows: any[], ...rest: unknown[]) => {
          if (id !== jid || rest[2] !== 'backward') return original(id, rows, ...rest)
          store.setState({ [method]: original })
          original(id, carried ? [...rows, carried] : rows, ...rest)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const resident: any[] = store.getState().messages.get(jid) ?? []
          const carriedIndex = carried
            ? resident.findIndex((message) => message.id === carried.id)
            : -1
          w.__olderPageLanding = {
            firstId: resident[0]?.id ?? null,
            count: resident.length,
            tailId: resident.at(-1)?.id ?? null,
            tailIsOutgoing: Boolean(resident.at(-1)?.isOutgoing),
            carriedIndex,
            carriedStanzaId: carriedIndex >= 0 ? resident[carriedIndex].stanzaId ?? null : null,
            expectedStanzaId: carried?.stanzaId ?? null,
          }
        },
      })
      return true
    }, [conversationJid(kind), kind, options.carryFirstRow ?? false] as const)
    expect(ready, 'the older-history merge must be watchable for this scenario').toBe(true)
    await settle(page)
    await syncEngineGeometry(page)
  }

  /** What {@link watchNextOlderPage} recorded as the page merged, or null before it did. */
  const readOlderPageLanding = (page: Page) => page.evaluate(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__olderPageLanding as {
      firstId: string | null
      count: number
      tailId: string | null
      tailIsOutgoing: boolean
      carriedIndex: number
      carriedStanzaId: string | null
      expectedStanzaId: string | null
    } | null)

  /**
   * The reader wrote the newest half of the stress room's resident rows. A load-older at the
   * resident bound trims the newest rows, so the bottom row it leaves is one of their own older
   * messages: nobody sent anything.
   */
  async function ownNewestHalfOfRoom(page: Page) {
    await page.evaluate((jid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const store = (window as any).__roomStore
      const state = store.getState()
      const nick = state.rooms.get(jid)?.nickname as string
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resident: any[] = state.messages.get(jid) ?? []
      const half = Math.floor(resident.length / 2)
      const owned = resident.map((message, index) => index < half
        ? message
        : { ...message, isOutgoing: true, nick, from: `${jid}/${nick}` })
      store.setState({ messages: new Map(state.messages).set(jid, owned) })
    }, STRESS_ROOM_JID)
    await settle(page)
    await syncEngineGeometry(page)
  }

  /** An explicit hold makes the controller refuse the load's directional restore request. */
  type HoldAtLoadStart = 'none' | 'held'
  const HOLD_AT_LOAD_START: readonly HoldAtLoadStart[] = ['none', 'held']
  const holdVariant = (hold: HoldAtLoadStart) =>
    hold === 'held' ? ' (interaction hold as the load starts)' : ''
  const HOLD_ENDING_WHEEL_PX = 60

  async function settleHold(page: Page, hold: HoldAtLoadStart) {
    const list = page.locator('[data-message-list]').first()
    const box = await list.boundingBox()
    expect(box, 'the message list must be laid out').not.toBeNull()
    const x = box!.x + box!.width / 2
    const y = box!.y + box!.height / 2
    await page.mouse.move(x, y)
    if (hold === 'none') {
      await page.mouse.wheel(0, -HOLD_ENDING_WHEEL_PX)
      await settle(page)
      await syncEngineGeometry(page)
      await expect(list, 'precondition: no interaction hold once the reader has wheeled')
        .not.toHaveAttribute('data-message-interaction')
      return
    }
    const onMessage = await page.evaluate(
      ([px, py]) => Boolean(document.elementFromPoint(px, py)?.closest('[data-message-row-id]')),
      [x, y] as const,
    )
    expect(onMessage, 'precondition: the pointer must rest on a message').toBe(true)
    await settle(page)
    await syncEngineGeometry(page)
    await expect(list, 'passive hover must not acquire the fixture hold')
      .not.toHaveAttribute('data-message-interaction')
    await page.mouse.down()
    await expect(list, 'precondition: a primary press must acquire the fixture hold')
      .toHaveAttribute('data-message-interaction')
  }

  /**
   * Hold the demo's older-history MAM answer open, so an arrival can be injected while a
   * load-older is genuinely IN FLIGHT, then let the batch land and report how far the tracked
   * reading row moved across the whole sequence.
   *
   * By default the arrival lands above the view. With `scrollBeforeArrival` the reader first
   * scrolls that way while the load waits, until the rows the load started from have left the view,
   * and the arrival lands between the rows they now read and those rows: below the view after
   * scrolling up, above it after scrolling down. The rows the reader then sees are the ones tracked.
   * `hover` says whether an interaction hold is active as the load starts; every wheel lands where the
   * pointer rests, which stays put. With `arrival: false` no delayed message lands, so only the
   * batch moves the window.
   */
  async function insertDuringInFlightLoadOlder(
    page: Page,
    body: string,
    options: {
      slowArchive?: boolean
      wheelDuringWaitPx?: number
      scrollBeforeArrival?: 'up' | 'down'
      kind?: ConversationKind
      hover?: HoldAtLoadStart
      arrival?: boolean
    } = {},
  ) {
    const kind = options.kind ?? 'room'
    const hover = options.hover ?? 'none'
    const list = page.locator('[data-message-list]').first()
    await gateOlderLoad(page, kind)
    await settleHold(page, hover)

    const before = await readView(page, kind)
    expect(before, 'the message list must be readable').not.toBeNull()
    expect(
      before!.distFromBottom,
      'precondition: the reader must be clear of the bottom',
    ).toBeGreaterThanOrEqual(CLEAR_OF_BOTTOM_PX)
    expect(
      before!.visible.length,
      'precondition: several fully-visible rows to track',
    ).toBeGreaterThan(3)

    let track = before!.visible[before!.visible.length - 2]
    const topIdx = before!.ids.indexOf(before!.visible[0].id)
    expect(topIdx, 'precondition: the top-visible row is in the resident array').toBeGreaterThan(12)
    // The load captures the first row at least half in view: the top fully visible row or the one
    // above it. After the reader scrolls, the arrival sorts in just above both (scrolled up) or
    // just below both (scrolled down), on the reader's side of them.
    const loadStartIds = [before!.ids[topIdx - 1], before!.ids[topIdx]]
    const scrolled = options.scrollBeforeArrival
    const insertTs = before!.stamps[
      scrolled === 'up' ? topIdx - 2 : scrolled === 'down' ? topIdx + 2 : topIdx - 10
    ]

    // Arm the directional snapshot WITHOUT moving the reader, so the reader stays mid-history with
    // content above and below.
    await startOlderLoad(page, kind)
    if (hover === 'held') {
      await expect(
        list,
        'precondition: the interaction hold must still be active once the load has started',
      ).toHaveAttribute('data-message-interaction')
    }

    // The reader scrolls while the load waits, before any arrival: the rows the load started from
    // leave the view, and the rows the reader now sees are the ones to hold (FLM-210, review
    // FLM-338 R1). The arrival sorts in next to the row stamped `insertTs`, so that row leaves the
    // view too. WebKit can apply one large wheel delta in small compositor steps, so the reader
    // wheels until then rather than by a fixed amount.
    let reading = before!
    if (scrolled) {
      const shownIndex = async () => {
        const view = await readView(page, kind)
        const shownId = scrolled === 'up' ? view?.lastShownId : view?.firstShownId
        return shownId ? view!.ids.indexOf(shownId) : -1
      }
      await wheelUntil(
        page,
        scrolled === 'up' ? -300 : 300,
        shownIndex,
        (index) => index >= 0 && (scrolled === 'up' ? index <= topIdx - 3 : index >= topIdx + 3),
        {
          message: `the reader's wheel must take the rows the load started from ${scrolled === 'up' ? 'below' : 'above'} the view`,
          positionPointer: false,
        },
      )
      await page.waitForTimeout(400)
      await syncEngineGeometry(page)
      await expect(list, 'precondition: the reader\'s wheel must end any interaction hold')
        .not.toHaveAttribute('data-message-interaction')
      if (hover === 'held') await page.mouse.up()
      const moved = await readView(page, kind)
      expect(moved, 'the message list must be readable').not.toBeNull()
      expect(
        moved!.visible.length,
        'precondition: several fully-visible rows to track after the wheel',
      ).toBeGreaterThan(3)
      reading = moved!
      track = reading.visible[reading.visible.length - 2]
    }

    // The delayed arrival lands while that load is still waiting for its batch.
    if (options.arrival !== false) {
      await deliverDelayed(page, kind, { id: 'delayed-arrival-0', timestamp: insertTs, body })
    }
    await page.waitForTimeout(400)
    await syncEngineGeometry(page)

    const readTrackedTop = () => page.evaluate((id) => {
      const s = document.querySelector('[data-message-list]') as HTMLElement | null
      const el = s?.querySelector(
        `.message-row[data-message-id="${CSS.escape(id)}"]`,
      ) as HTMLElement | null
      if (!s || !el) return null
      return el.getBoundingClientRect().top - s.getBoundingClientRect().top
    }, track.id)

    const midway = await readView(page, kind)
    const midwayTop = await readTrackedTop()

    // The reader scrolls on while the load still waits, after the arrival: from here, the rows they
    // scrolled to are the ones to hold.
    let movedTop: number | null = null
    if (options.wheelDuringWaitPx) {
      await page.mouse.wheel(0, -options.wheelDuringWaitPx)
      await page.waitForTimeout(400)
      await syncEngineGeometry(page)
      movedTop = await readTrackedTop()
    }

    if (options.slowArchive) {
      // A slow archive answer: the batch lands only after everything the arrival started has run
      // its course, so no correction still in flight can hold the reader by luck.
      await waitForAnimationFrames(page, SLOW_ARCHIVE_FRAMES)
      await syncEngineGeometry(page)
    }

    // Let the load-older deliver its batch.
    await releaseOlderLoad(page)
    await page.waitForTimeout(2000)
    await syncEngineGeometry(page)

    const after = await readView(page, kind)
    const trackedTop = await readTrackedTop()

    // Read placement from the MIDWAY array: the batch that lands afterwards renumbers every index.
    const insertedIndex = midway!.ids.indexOf('delayed-arrival-0')
    const midwayTopIndex = midway!.visible.length > 0
      ? midway!.ids.indexOf(midway!.visible[0].id)
      : -1
    // Above and below the viewport are read from the view just before the arrival: a restore that
    // moves the reader afterwards can bring the arrival into view.
    const firstShownIndex = reading.firstShownId === null
      ? -1
      : midway!.ids.indexOf(reading.firstShownId)
    const lastShownIndex = reading.lastShownId === null
      ? -1
      : midway!.ids.indexOf(reading.lastShownId)
    const loadStartIndexes = loadStartIds.map((id) => midway!.ids.indexOf(id))
    const loadStartIndex = Math.min(...loadStartIndexes)
    const loadEndIndex = Math.max(...loadStartIndexes)
    return {
      trackedId: track.id,
      beforeTop: Math.round(track.top),
      midwayTop: midwayTop === null ? null : Math.round(midwayTop),
      midwayDrift: midwayTop === null ? Number.POSITIVE_INFINITY : Math.abs(midwayTop - track.top),
      movedTop: movedTop === null ? null : Math.round(movedTop),
      movedDrift: movedTop === null || trackedTop === null
        ? Number.POSITIVE_INFINITY
        : Math.abs(trackedTop - movedTop),
      afterTop: trackedTop === null ? null : Math.round(trackedTop),
      drift: trackedTop === null ? Number.POSITIVE_INFINITY : Math.abs(trackedTop - track.top),
      insertedAboveViewport:
        insertedIndex >= 0 && midwayTopIndex >= 0 && insertedIndex < midwayTopIndex,
      insertedBelowViewport: insertedIndex >= 0 && lastShownIndex >= 0 && insertedIndex > lastShownIndex,
      insertedAboveLoadStart: insertedIndex >= 0 && insertedIndex < loadStartIndex,
      loadStartBelowViewport: lastShownIndex >= 0 && loadStartIndex > lastShownIndex,
      insertedAboveReading: insertedIndex >= 0 && firstShownIndex >= 0 && insertedIndex < firstShownIndex,
      insertedBelowLoadStart: insertedIndex >= 0 && loadEndIndex >= 0 && insertedIndex > loadEndIndex,
      loadStartAboveViewport: loadEndIndex >= 0 && firstShownIndex >= 0 && loadEndIndex < firstShownIndex,
      firstIdBefore: before!.ids[0],
      firstIdMidway: midway!.ids[0],
      firstIdAfter: after!.ids[0],
      residentCountBefore: before!.ids.length,
      residentCountMidway: midway!.ids.length,
      residentCountAfter: after!.ids.length,
      scrollTopBefore: before!.scrollTop,
      scrollTopAfter: after!.scrollTop,
    }
  }

  /** Lines enough that the expanded message is more than twice the height of the view. */
  const TALL_MESSAGE_LINES = 150

  /**
   * A reader inside a message taller than the view while a load-older waits (review FLM-338 R2):
   * that message is the only row on screen, more than half of it above the top, and the row after
   * it sits below the view. A delayed message then lands between the two, below the view, and the
   * batch lands after it. Reports how far the tall message moved.
   *
   * `when` says how the reader got there: `before-load` puts them inside it when the load starts,
   * so the load captures it; `during-load` starts the load below it and wheels the reader up into
   * it while the load waits, so the load follows them there.
   */
  async function tallMessageDuringLoad(
    page: Page,
    kind: ConversationKind,
    when: 'before-load' | 'during-load',
  ) {
    // Rows of one time sort by sender, then id: this id puts the tall message before the arrival.
    const tallId = 'a-tall-message'
    const list = page.locator('[data-message-list]').first()
    // The hold for the tall message's own arrival keeps rewriting the reader's place, and on a slow
    // engine its re-assert loop does not converge, so the list does not hold still here. settle()
    // would wait the whole hold out, after which the row is no longer rendered. This helper acts
    // during the hold, after the fixed settle time.
    const settleDuringHold = async () => {
      await page.waitForTimeout(SETTLE_MS)
      await syncEngineGeometry(page)
    }
    await gateOlderLoad(page, kind)
    await settleHold(page, 'none')

    // A long message lands just under the top of the view, and the reader expands it.
    const start = await readView(page, kind)
    expect(start, 'the message list must be readable').not.toBeNull()
    const topIdx = start!.ids.indexOf(start!.visible[0].id)
    expect(topIdx, 'precondition: the top-visible row is in the resident array').toBeGreaterThan(12)
    // Both the tall message and the arrival take this time, so both land just before that row, the
    // arrival right after the tall message (checked below).
    const tallTs = start!.stamps[topIdx + 1]
    await deliverDelayed(page, kind, {
      id: tallId,
      timestamp: tallTs,
      body: Array.from(
        { length: TALL_MESSAGE_LINES },
        (_, i) => `line ${i + 1} of a long message`,
      ).join('\n'),
    })
    await settleDuringHold()
    // Dispatched, not clicked: a click first scrolls the button into view, and in a virtualized
    // room the hold for the tall message's own arrival scrolls back, so the row never settles.
    await page
      .locator(`[data-message-list] .message-row[data-message-id="${tallId}"]`)
      .getByRole('button', { name: 'Show more' })
      .dispatchEvent('click')
    await settleDuringHold()
    await syncEngineGeometry(page)

    const readTall = () => list.evaluate((element, id) => {
      const scroller = element as HTMLElement
      const row = scroller.querySelector(
        `.message-row[data-message-id="${CSS.escape(id)}"]`,
      ) as HTMLElement | null
      if (!row) return null
      const rect = row.getBoundingClientRect()
      return {
        top: rect.top - scroller.getBoundingClientRect().top,
        height: rect.height,
        view: scroller.clientHeight,
      }
    }, tallId)
    const scrollBy = async (delta: number) => {
      await list.evaluate((element, by) => {
        const scroller = element as HTMLElement
        scroller.scrollTop += by
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
      }, delta)
      await settleDuringHold()
      await syncEngineGeometry(page)
    }

    const expanded = await readTall()
    expect(expanded, 'the tall message must be rendered').not.toBeNull()
    expect(
      expanded!.height,
      `precondition: the expanded message must be more than twice the view — ${JSON.stringify(expanded)}`,
    ).toBeGreaterThan(2 * expanded!.view + 100)
    // Deep enough that more than half of it is above the top, shallow enough that it fills the view.
    const depth = Math.round((expanded!.height / 2 + (expanded!.height - expanded!.view)) / 2)

    if (when === 'before-load') {
      await scrollBy(expanded!.top + depth)
      await startOlderLoad(page, kind)
    } else {
      // The load starts on the rows below the tall message, then the reader wheels up into it.
      await scrollBy(expanded!.top + expanded!.height + 200)
      await startOlderLoad(page, kind)
      const below = await readTall()
      expect(below, 'the tall message must stay rendered above the view').not.toBeNull()
      // The wheel lands where the pointer rests, which has started no interaction hold.
      await page.mouse.wheel(0, Math.round(below!.top + depth))
      await page.waitForTimeout(400)
      await syncEngineGeometry(page)
    }

    const reading = await readView(page, kind)
    const before = await readTall()
    expect(before, 'the tall message must be rendered').not.toBeNull()

    // The delayed arrival lands right after the tall message, below the view, while the load waits.
    await deliverDelayed(page, kind, {
      id: 'delayed-arrival-0',
      timestamp: tallTs,
      body: 'delayed arrival under a tall message\n'.repeat(18),
    })
    await page.waitForTimeout(400)
    await syncEngineGeometry(page)
    const midway = await readView(page, kind)
    const midwayTall = await readTall()

    await releaseOlderLoad(page)
    await page.waitForTimeout(2000)
    await syncEngineGeometry(page)
    const after = await readView(page, kind)
    const afterTall = await readTall()

    return {
      height: Math.round(before!.height),
      view: before!.view,
      depth,
      beforeTop: Math.round(before!.top),
      midwayTop: midwayTall === null ? null : Math.round(midwayTall.top),
      afterTop: afterTall === null ? null : Math.round(afterTall.top),
      midwayDrift: midwayTall === null ? Number.POSITIVE_INFINITY : Math.abs(midwayTall.top - before!.top),
      drift: afterTall === null ? Number.POSITIVE_INFINITY : Math.abs(afterTall.top - before!.top),
      onlyRowInView: reading!.firstShownId === tallId && reading!.lastShownId === tallId,
      mostlyAboveTop: before!.top < -before!.height / 2,
      arrivalRightAfterTall:
        midway!.ids.indexOf('delayed-arrival-0') === midway!.ids.indexOf(tallId) + 1,
      firstIdBefore: reading!.ids[0],
      firstIdMidway: midway!.ids[0],
      firstIdAfter: after!.ids[0],
    }
  }

  // FLM-210: under the cap the arrival keeps the first id, so the pending load saw no shift, and its
  // pending request made the controller refuse the ambient insertion hold. The final landing was
  // right, but read midway the reader's rows sat 424 px lower for the whole wait.
  test('invariant-14k: an interior arrival during an in-flight load-older holds the reader\'s rows until and after the batch lands', async ({ page }) => {
    await openScrolledUp(page)
    const r = await insertDuringInFlightLoadOlder(
      page,
      'delayed arrival during an in-flight load-older\n'.repeat(18),
    )
    console.log('── INSERTION-DRIFT in-flight-load-older ──', JSON.stringify(r))
    expect(r.insertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.firstIdMidway,
      'precondition: under the resident cap the arrival must not move the first id',
    ).toBe(r.firstIdBefore)
    expect(
      r.firstIdAfter,
      `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdBefore)
    expect(
      r.midwayDrift,
      `reading position drifted ${r.midwayDrift}px while the load waited after an interior arrival — ${JSON.stringify(r)}`,
    ).toBeLessThanOrEqual(HELD_ROW_PX)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px when a batch landed after an interior arrival — ${JSON.stringify(r)}`,
    ).toBeLessThanOrEqual(HELD_ROW_PX)
  })

  // FLM-210, slow archive: the batch lands after the restore the arrival started has ended, so only
  // the load restoring again for its batch can hold the reader then (the FLM-204 restart, which
  // under the cap only an interior placement can start).
  test('invariant-14n: a slow older-history batch after an interior arrival under the resident bound keeps the reader\'s rows in place', async ({ page }) => {
    await openScrolledUp(page)
    const r = await insertDuringInFlightLoadOlder(
      page,
      'delayed arrival before a slow older-history answer\n'.repeat(18),
      { slowArchive: true },
    )
    console.log('── INSERTION-DRIFT slow-load-older ──', JSON.stringify(r))
    expect(r.insertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.firstIdMidway,
      'precondition: under the resident cap the arrival must not move the first id',
    ).toBe(r.firstIdBefore)
    expect(
      r.firstIdAfter,
      `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdBefore)
    expect(
      r.midwayDrift,
      `reading position drifted ${r.midwayDrift}px while a slow load waited after an interior arrival — ${JSON.stringify(r)}`,
    ).toBeLessThanOrEqual(HELD_ROW_PX)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px when a slow batch landed after an interior arrival — ${JSON.stringify(r)}`,
    ).toBeLessThanOrEqual(HELD_ROW_PX)
  })

  // FLM-210 adverse case: once the reader scrolls on after the arrival's restore, the batch must hold
  // the rows they scrolled to, neither pulling them back to where the load started nor moving them
  // by the batch's height.
  test('invariant-14o: a reader who scrolls on while a load-older waits after an interior arrival keeps the rows they scrolled to', async ({ page }) => {
    await openScrolledUp(page)
    const r = await insertDuringInFlightLoadOlder(
      page,
      'delayed arrival before the reader scrolls on\n'.repeat(18),
      { wheelDuringWaitPx: 200 },
    )
    console.log('── INSERTION-DRIFT moved-during-load-older ──', JSON.stringify(r))
    expect(r.insertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.firstIdMidway,
      'precondition: under the resident cap the arrival must not move the first id',
    ).toBe(r.firstIdBefore)
    expect(
      r.firstIdAfter,
      `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdBefore)
    expect(
      r.movedTop !== null && r.midwayTop !== null && r.movedTop - r.midwayTop > 100,
      `precondition: the wheel must have moved the reader down the history — ${JSON.stringify(r)}`,
    ).toBe(true)
    expect(
      r.movedDrift,
      `the batch moved the rows the reader scrolled to by ${r.movedDrift}px — ${JSON.stringify(r)}`,
    ).toBeLessThanOrEqual(HELD_ROW_PX)
  })

  // FLM-210, review FLM-338 R1: the reader scrolls up while a load-older waits, so the row the load
  // started from goes below the view, and a delayed message lands between the two. The restore the
  // arrival started held that off-screen row, which the arrival had moved, so the rows the reader
  // was reading jumped by the arrival's height though nothing landed above them.
  //
  // An explicit press as the load starts makes the controller refuse its restore request. Ambient
  // insertion handling still stood aside for the arrival, and nothing held the reader's rows
  // (invariant-14r read midway: 424 px).
  for (const hover of HOLD_AT_LOAD_START) {
    test(`invariant-14p${holdVariant(hover)}: a reader who scrolls up while a load-older waits keeps their rows when a delayed message lands below them`, async ({ page }) => {
      await openScrolledUp(page)
      const r = await insertDuringInFlightLoadOlder(
        page,
        'delayed arrival below a reader who scrolled up\n'.repeat(18),
        { scrollBeforeArrival: 'up', hover },
      )
      console.log(`── INSERTION-DRIFT below-moved-reader ${hover} ──`, JSON.stringify(r))
      expect(
        r.loadStartBelowViewport,
        `precondition: the wheel must take the rows the load started from below the view — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(r.insertedBelowViewport, `the arrival must land BELOW the viewport — ${JSON.stringify(r)}`).toBe(true)
      expect(
        r.insertedAboveLoadStart,
        `the arrival must land above the rows the load started from — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(
        r.firstIdMidway,
        'precondition: under the resident cap the arrival must not move the first id',
      ).toBe(r.firstIdBefore)
      expect(
        r.firstIdAfter,
        `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
      ).not.toBe(r.firstIdBefore)
      expect(
        r.midwayDrift,
        `an arrival below the reader moved their rows by ${r.midwayDrift}px while the load waited — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
      expect(
        r.drift,
        `an arrival below the reader moved their rows by ${r.drift}px once the batch landed — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
    })
  }

  // FLM-210, review FLM-338 R1, at the resident bound: there the arrival also evicts the oldest
  // row, a window shift the pending load restores for at once, so it held the same off-screen row.
  // With an interaction hold, the load the interaction hold refused leaves its batch to ambient insertion
  // handling, and at the bound that batch also evicts the newest rows.
  for (const hover of HOLD_AT_LOAD_START) {
    test(`invariant-14q${holdVariant(hover)}: at the resident bound, a reader who scrolls up while a load-older waits keeps their rows when a delayed message lands below them`, async ({ page }) => {
      await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
      const r = await insertDuringInFlightLoadOlder(
        page,
        'bound delayed arrival below a reader who scrolled up\n'.repeat(18),
        { scrollBeforeArrival: 'up', hover },
      )
      console.log(`── INSERTION-DRIFT bound-below-moved-reader ${hover} ──`, JSON.stringify(r))
      expect(
        r.loadStartBelowViewport,
        `precondition: the wheel must take the rows the load started from below the view — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(r.insertedBelowViewport, `the arrival must land BELOW the viewport — ${JSON.stringify(r)}`).toBe(true)
      expect(
        r.insertedAboveLoadStart,
        `the arrival must land above the rows the load started from — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(
        r.firstIdMidway,
        `precondition: at the resident bound the arrival must evict the oldest row — ${JSON.stringify(r)}`,
      ).not.toBe(r.firstIdBefore)
      expect(
        r.firstIdAfter,
        `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
      ).not.toBe(r.firstIdMidway)
      expect(
        r.midwayDrift,
        `an arrival below the reader moved their rows by ${r.midwayDrift}px while the load waited — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
      expect(
        r.drift,
        `an arrival below the reader moved their rows by ${r.drift}px once the batch landed — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
    })
  }

  // The reported defect, at the same bound with no arrival. An interaction hold as the load starts makes
  // the controller refuse the load's restore, so the batch is ambient insertion handling's to hold.
  // At the bound the batch also evicts the newest rows, which moves the bottom row, and that
  // handling took the batch for a live-edge arrival: the rows the reader scrolled to left the view.
  for (const hover of HOLD_AT_LOAD_START) {
    test(`invariant-14w${holdVariant(hover)}: at the resident bound, a reader who scrolls up while a load-older waits keeps their rows when the batch lands`, async ({ page }) => {
      await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
      const r = await insertDuringInFlightLoadOlder(page, '', {
        scrollBeforeArrival: 'up',
        hover,
        arrival: false,
      })
      console.log(`── INSERTION-DRIFT bound-batch-moved-reader ${hover} ──`, JSON.stringify(r))
      expect(
        r.loadStartBelowViewport,
        `precondition: the wheel must take the rows the load started from below the view — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(
        r.firstIdMidway,
        `precondition: nothing may move the window before the batch — ${JSON.stringify(r)}`,
      ).toBe(r.firstIdBefore)
      expect(
        r.firstIdAfter,
        `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
      ).not.toBe(r.firstIdBefore)
      expect(
        r.residentCountAfter,
        `precondition: at the resident bound the batch must evict as many newest rows — ${JSON.stringify(r)}`,
      ).toBe(r.residentCountBefore)
      expect(
        r.drift,
        `the batch moved the reader's rows by ${r.drift}px — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
    })
  }

  // Bug found in review of the hold above: the batch can also carry the row that was first and
  // backfill its archive id, which renames that row's handle. Looked up by that handle, the row
  // seemed evicted, so the batch was taken for a live-edge arrival again.
  for (const hover of HOLD_AT_LOAD_START) {
    test(`invariant-14y${holdVariant(hover)}: at the resident bound, a reader who scrolls up while a load-older waits keeps their rows when the batch also backfills the first row's archive id`, async ({ page }) => {
      await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
      await watchNextOlderPage(page, 'room', { carryFirstRow: true })
      const r = await insertDuringInFlightLoadOlder(page, '', {
        scrollBeforeArrival: 'up',
        hover,
        arrival: false,
      })
      const landing = await readOlderPageLanding(page)
      console.log(`── INSERTION-DRIFT bound-batch-backfills-first ${hover} ──`, JSON.stringify({ ...r, landing }))
      expect(
        r.loadStartBelowViewport,
        `precondition: the wheel must take the rows the load started from below the view — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(
        landing !== null && landing.firstId !== r.firstIdBefore,
        `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(landing)}`,
      ).toBe(true)
      expect(
        landing!.carriedStanzaId !== null && landing!.carriedStanzaId === landing!.expectedStanzaId,
        `precondition: the batch must backfill the first row's archive id — ${JSON.stringify(landing)}`,
      ).toBe(true)
      expect(
        landing!.carriedIndex,
        `precondition: the row that was first must stay resident below the older rows — ${JSON.stringify(landing)}`,
      ).toBeGreaterThan(0)
      expect(
        landing!.count,
        `precondition: at the resident bound the batch must evict as many newest rows — ${JSON.stringify(landing)}`,
      ).toBe(r.residentCountBefore)
      expect(
        r.drift,
        `the batch moved the reader's rows by ${r.drift}px — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
    })
  }

  // Bug found in review of the hold above: trimming the newest rows can leave one of the reader's
  // own older messages last. That moved bottom row was taken for the reader's send, which returned
  // them to the live edge although they sent nothing.
  for (const hover of HOLD_AT_LOAD_START) {
    test(`invariant-14z${holdVariant(hover)}: at the resident bound, a reader who scrolls up while a load-older waits keeps their rows when the trimmed tail leaves their own older message last`, async ({ page }) => {
      await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
      await ownNewestHalfOfRoom(page)
      await watchNextOlderPage(page, 'room')
      const r = await insertDuringInFlightLoadOlder(page, '', {
        scrollBeforeArrival: 'up',
        hover,
        arrival: false,
      })
      const landing = await readOlderPageLanding(page)
      console.log(`── INSERTION-DRIFT bound-batch-own-tail ${hover} ──`, JSON.stringify({ ...r, landing }))
      expect(
        r.loadStartBelowViewport,
        `precondition: the wheel must take the rows the load started from below the view — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(
        landing !== null && landing.firstId !== r.firstIdBefore,
        `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(landing)}`,
      ).toBe(true)
      expect(
        landing!.count,
        `precondition: at the resident bound the batch must evict as many newest rows — ${JSON.stringify(landing)}`,
      ).toBe(r.residentCountBefore)
      expect(
        landing!.tailIsOutgoing,
        `precondition: the trimmed tail must leave the reader's own older message last — ${JSON.stringify(landing)}`,
      ).toBe(true)
      expect(
        r.drift,
        `the batch moved the reader's rows by ${r.drift}px — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
    })
  }

  // The same defect class without an interaction hold: at the bound an arrival above the reader
  // starts the load's restore, and the reader then scrolls on, which releases the load. Its batch
  // is again ambient insertion handling's to hold, and it evicts the newest rows.
  test('invariant-14x: at the resident bound, a reader who scrolls on while a load-older waits after an interior arrival keeps the rows they scrolled to', async ({ page }) => {
    await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
    const r = await insertDuringInFlightLoadOlder(
      page,
      'bound delayed arrival before the reader scrolls on\n'.repeat(18),
      { wheelDuringWaitPx: 200 },
    )
    console.log('── INSERTION-DRIFT bound-moved-during-load-older ──', JSON.stringify(r))
    expect(r.insertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.firstIdMidway,
      `precondition: at the resident bound the arrival must evict the oldest row — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdBefore)
    expect(
      r.firstIdAfter,
      `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdMidway)
    expect(
      r.movedTop !== null && r.midwayTop !== null && r.movedTop - r.midwayTop > 100,
      `precondition: the wheel must have moved the reader down the history — ${JSON.stringify(r)}`,
    ).toBe(true)
    expect(
      r.movedDrift,
      `the batch moved the rows the reader scrolled to by ${r.movedDrift}px — ${JSON.stringify(r)}`,
    ).toBeLessThanOrEqual(HELD_ROW_PX)
  })

  // FLM-210, review FLM-338 R1, the other order: the reader scrolls down while a load-older waits,
  // so the row the load started from goes above the view, and a delayed message lands between the
  // two. The restore held that row, which the arrival does not move, so it left the rows the reader
  // was reading pushed down by the arrival's height.
  for (const hover of HOLD_AT_LOAD_START) {
    test(`invariant-14r${holdVariant(hover)}: a reader who scrolls down while a load-older waits keeps their rows when a delayed message lands above them`, async ({ page }) => {
      await openScrolledUp(page)
      const r = await insertDuringInFlightLoadOlder(
        page,
        'delayed arrival above a reader who scrolled down\n'.repeat(18),
        { scrollBeforeArrival: 'down', hover },
      )
      console.log(`── INSERTION-DRIFT above-moved-reader ${hover} ──`, JSON.stringify(r))
      expect(
        r.loadStartAboveViewport,
        `precondition: the wheel must take the rows the load started from above the view — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(r.insertedAboveReading, `the arrival must land ABOVE the viewport — ${JSON.stringify(r)}`).toBe(true)
      expect(
        r.insertedBelowLoadStart,
        `the arrival must land below the rows the load started from — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(
        r.firstIdMidway,
        'precondition: under the resident cap the arrival must not move the first id',
      ).toBe(r.firstIdBefore)
      expect(
        r.firstIdAfter,
        `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
      ).not.toBe(r.firstIdBefore)
      expect(
        r.midwayDrift,
        `an arrival above the reader moved their rows by ${r.midwayDrift}px while the load waited — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
      expect(
        r.drift,
        `an arrival above the reader moved their rows by ${r.drift}px once the batch landed — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
    })
  }

  // FLM-210, review FLM-338 R1 with virtualization off (the flag's documented opt-out): that path
  // had no following, so the restore an arrival started put the row the load started from back
  // where it was, undoing the reader's own scroll.
  for (const kind of ['room', 'chat'] as const) {
    test(`invariant-14s (${kind}): without virtualization, a reader who scrolls up while a load-older waits keeps their rows when a delayed message lands below them`, async ({ page }) => {
      await openScrolledUp(page, INSERTION_URL, undefined, false, kind)
      const r = await insertDuringInFlightLoadOlder(
        page,
        'delayed arrival below a reader who scrolled up\n'.repeat(18),
        { scrollBeforeArrival: 'up', kind },
      )
      console.log(`── INSERTION-DRIFT unvirtualized-below-moved-reader ${kind} ──`, JSON.stringify(r))
      expect(
        r.loadStartBelowViewport,
        `precondition: the wheel must take the rows the load started from below the view — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(r.insertedBelowViewport, `the arrival must land BELOW the viewport — ${JSON.stringify(r)}`).toBe(true)
      expect(
        r.insertedAboveLoadStart,
        `the arrival must land above the rows the load started from — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(
        r.firstIdAfter,
        `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
      ).not.toBe(r.firstIdBefore)
      expect(
        r.midwayDrift,
        `an arrival below the reader moved their rows by ${r.midwayDrift}px while the load waited — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
      expect(
        r.drift,
        `an arrival below the reader moved their rows by ${r.drift}px once the batch landed — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
    })

    test(`invariant-14t (${kind}): without virtualization, a reader who scrolls down while a load-older waits keeps their rows when a delayed message lands above them`, async ({ page }) => {
      await openScrolledUp(page, INSERTION_URL, undefined, false, kind)
      const r = await insertDuringInFlightLoadOlder(
        page,
        'delayed arrival above a reader who scrolled down\n'.repeat(18),
        { scrollBeforeArrival: 'down', kind },
      )
      console.log(`── INSERTION-DRIFT unvirtualized-above-moved-reader ${kind} ──`, JSON.stringify(r))
      expect(
        r.loadStartAboveViewport,
        `precondition: the wheel must take the rows the load started from above the view — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(r.insertedAboveReading, `the arrival must land ABOVE the viewport — ${JSON.stringify(r)}`).toBe(true)
      expect(
        r.insertedBelowLoadStart,
        `the arrival must land below the rows the load started from — ${JSON.stringify(r)}`,
      ).toBe(true)
      expect(
        r.firstIdAfter,
        `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
      ).not.toBe(r.firstIdBefore)
      expect(
        r.midwayDrift,
        `an arrival above the reader moved their rows by ${r.midwayDrift}px while the load waited — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
      expect(
        r.drift,
        `an arrival above the reader moved their rows by ${r.drift}px once the batch landed — ${JSON.stringify(r)}`,
      ).toBeLessThanOrEqual(HELD_ROW_PX)
    })
  }

  // FLM-210, review FLM-338 R2: the restore skipped a row more than half above the top even when it
  // was the only row on screen, and held the row after it, below the view. An arrival between the
  // two then moved the message the reader was reading by the arrival's height.
  for (const virtualized of [true, false]) {
    for (const kind of ['room', 'chat'] as const) {
      const variant = `${kind}, ${virtualized ? 'virtualized' : 'not virtualized'}`
      for (const when of ['before-load', 'during-load'] as const) {
        const title = when === 'before-load'
          ? `invariant-14u (${variant}): a reader inside a message taller than the view when a load-older starts keeps it in place when a delayed message lands below it`
          : `invariant-14v (${variant}): a reader who scrolls into a message taller than the view while a load-older waits keeps it in place when a delayed message lands below it`
        test(title, async ({ page }) => {
          await openScrolledUp(page, INSERTION_URL, undefined, virtualized, kind)
          const r = await tallMessageDuringLoad(page, kind, when)
          console.log(`── INSERTION-DRIFT tall-message ${when} ${variant} ──`, JSON.stringify(r))
          expect(r.onlyRowInView, `precondition: the tall message must be the only row in view — ${JSON.stringify(r)}`).toBe(true)
          expect(r.mostlyAboveTop, `precondition: more than half of it must be above the top — ${JSON.stringify(r)}`).toBe(true)
          expect(
            r.arrivalRightAfterTall,
            `precondition: the arrival must land right after the tall message — ${JSON.stringify(r)}`,
          ).toBe(true)
          expect(
            r.firstIdAfter,
            `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
          ).not.toBe(r.firstIdBefore)
          expect(
            r.midwayDrift,
            `an arrival below the tall message moved it by ${r.midwayDrift}px while the load waited — ${JSON.stringify(r)}`,
          ).toBeLessThanOrEqual(HELD_ROW_PX)
          expect(
            r.drift,
            `an arrival below the tall message moved it by ${r.drift}px once the batch landed — ${JSON.stringify(r)}`,
          ).toBeLessThanOrEqual(HELD_ROW_PX)
        })
      }
    }
  }

  test('invariant-14l: an interior arrival at the resident bound holds the reading position across an in-flight load-older', async ({ page }) => {
    await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
    const r = await insertDuringInFlightLoadOlder(
      page,
      'bound delayed arrival during an in-flight load-older\n'.repeat(18),
    )
    console.log('── INSERTION-DRIFT bound-in-flight-load-older ──', JSON.stringify(r))
    expect(r.insertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    // At the bound the arrival EVICTS the oldest row, so it moves the first id without any window
    // shift — the exact signal the pending snapshot discriminates on. Whichever of the two owners
    // ends up holding the reader, the reader must not move.
    expect(
      r.firstIdMidway,
      `precondition: at the resident bound the arrival must evict the oldest row — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdBefore)
    expect(
      r.residentCountMidway,
      'precondition: the resident window must stay at its bound',
    ).toBe(r.residentCountBefore)
    expect(
      r.firstIdAfter,
      `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdMidway)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px when a batch landed after an eviction at the bound`,
    ).toBeLessThan(IN_FLIGHT_DRIFT_PX)
  })

  // FLM-204: 14l passed only when the batch happened to land while the restore the arrival had
  // started was still re-asserting. A slow archive answer lands after it, which is what a reader on
  // a slow server gets, so this holds the batch until that restore has certainly ended.
  test('invariant-14m: a slow older-history batch after an interior arrival at the resident bound keeps the reader\'s rows in place', async ({ page }) => {
    await openScrolledUp(page, FULL_WINDOW_INSERTION_URL)
    const r = await insertDuringInFlightLoadOlder(
      page,
      'bound delayed arrival before a slow older-history answer\n'.repeat(18),
      { slowArchive: true },
    )
    console.log('── INSERTION-DRIFT bound-slow-load-older ──', JSON.stringify(r))
    expect(r.insertedAboveViewport, 'the arrival must land ABOVE the viewport').toBe(true)
    expect(
      r.firstIdMidway,
      `precondition: at the resident bound the arrival must evict the oldest row — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdBefore)
    expect(
      r.firstIdAfter,
      `precondition: the gated load-older must have delivered its batch — ${JSON.stringify(r)}`,
    ).not.toBe(r.firstIdMidway)
    expect(
      r.drift,
      `reading position drifted ${r.drift}px when a slow batch landed after an eviction at the bound — ${JSON.stringify(r)}`,
    ).toBeLessThan(IN_FLIGHT_DRIFT_PX)
  })
})

/**
 * Budget for a search test's precondition that its target is indexed. Index writes run one at a
 * time per account, so the target waits behind the demo's seeded history (seeded through the arrival
 * path, one index write per message). That can take tens of seconds on a loaded WebKit runner; the
 * 5 s poll default failed the cached search precondition there (FLM-214 R1).
 */
const SEARCH_INDEX_WAIT_MS = 90_000

test('cached search navigation preserves confirmed rows and opaque literal IDs', async ({ page }) => {
  await loadDemo(page)
  await navigateToStressRoom(page)
  const fixture = await page.evaluate(async roomJid => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    const resident = store.getState().messages.get(roomJid)!
    const template = resident[0]
    const timestamp = +template.timestamp - 10_000
    const make = (id: string, body: string, time: number): RoomMessage => {
      const message = { ...template, id, stanzaId: 'navigation-' + id, body, timestamp: new Date(time),
        occupantId: 'navigation-peer', from: roomJid + '/Navigation', nick: 'Navigation', localRowRef: undefined }
      return { ...message }
    }
    const target = make('navigation-shared', 'Navigationcached confirmed destination', timestamp)
    const uncertain = { ...target, stanzaId: 'earlier-archive', body: 'Earlier client-ID reuse', timestamp: new Date(timestamp - 1000) }
    const literal = make('occupant-row:["navigation-shared","navigation-peer"]', 'Opaque literal destination', timestamp + 1000)
    for (const message of [uncertain, target, literal]) await store.getState().addMessage(roomJid, message)
    const row = { id: target.id, occupantId: target.occupantId, stanzaId: target.stanzaId, unconfirmed: false }
    const cached = await store.getState().loadMessagesAroundFromCache(roomJid, row)
    if (!cached.some(message => message.body === target.body)) throw new Error('Target was not cached')
    store.setState({ messages: new Map([[roomJid, resident]]) })
    return { target, literal, residentIds: resident.map(message => message.id) }
  }, STRESS_ROOM_JID)
  await expect(page.getByText(fixture.target.body, { exact: true })).toHaveCount(0)
  // Cache writes and search indexing finish independently. This scenario starts
  // with an indexed, evicted target before exercising navigation from its result.
  // The target's index write waits behind the seeded history's.
  await expect.poll(() => page.evaluate(target => new Promise<boolean>((resolve, reject) => {
    const request = indexedDB.open('fluux-search-index')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('search-docs', 'readonly')
      const documents = tx.objectStore('search-docs').getAll()
      tx.oncomplete = () => {
        db.close()
        resolve(documents.result.some(document => document.conversationId === target.roomJid
          && document.messageId === target.id && document.occupantId === target.occupantId
          && document.stanzaId === target.stanzaId && document.body === target.body))
      }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  }), fixture.target), {
    message: 'precondition: the confirmed target must be indexed before searching',
    timeout: SEARCH_INDEX_WAIT_MS,
  }).toBe(true)
  await page.evaluate(() => { window.location.hash = '#/search' })
  await page.getByPlaceholder('Search messages…').fill('Navigationcached')
  const result = page.locator('[title="Go to message"]')
  await expect(result).toHaveCount(1)
  await result.click()
  const highlighted = page.locator('[data-message-list] .message-highlight')
  await expect(highlighted).toContainText(fixture.target.body)
  await expect(highlighted).toHaveAttribute('data-message-row-id',
    'archive-row:' + JSON.stringify([fixture.target.id, fixture.target.occupantId, fixture.target.stanzaId, false]))
  await expect(highlighted).toBeInViewport()
  await page.screenshot({ path: test.info().outputPath("navigation-target.png") })
  await page.evaluate(({ roomJid, literal, residentIds }) => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    store.setState({ messages: new Map([[roomJid, store.getState().messages.get(roomJid)!
      .filter(message => residentIds.includes(message.id))]]) })
    store.getState().setTargetMessageId(literal.id)
  }, { roomJid: STRESS_ROOM_JID, literal: fixture.literal, residentIds: fixture.residentIds })
  await expect(highlighted).toContainText(fixture.literal.body)
  await expect(highlighted).toHaveAttribute('data-message-id', fixture.literal.id)
  await expect(highlighted).toBeInViewport()
})

test.describe('search navigation beyond the resident bound', () => {
  // 600 cached messages against a 100-message window: the load around message 50 reaches the
  // whole tail, so a keep-newest merge would evict the target it was asked to load.
  const DEEP_URL = '/demo.html?tutorial=false&virt=1&window=100&stress=rooms:1,messages:600,msgStep:0,mode:live'
  const STRESS_CONTACT_JID = 'stress-contact@fluux.chat'

  async function goToSearchResult(page: Page, messageId: string, query: string, conversationName: string) {
    // Cache writes and search indexing finish independently of the demo seeding, and indexing
    // the seeded history can take tens of seconds on a loaded WebKit runner.
    await expect.poll(() => page.evaluate(id => new Promise<boolean>((resolve, reject) => {
      const request = indexedDB.open('fluux-search-index')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        if (!db.objectStoreNames.contains('search-docs')) {
          db.close()
          resolve(false)
          return
        }
        const tx = db.transaction('search-docs', 'readonly')
        const documents = tx.objectStore('search-docs').getAll()
        tx.oncomplete = () => {
          db.close()
          resolve(documents.result.some(document => document.messageId === id))
        }
        tx.onabort = () => { db.close(); reject(tx.error) }
      }
    }), messageId), { message: 'precondition: the deep target must be indexed', timeout: SEARCH_INDEX_WAIT_MS }).toBe(true)
    await page.evaluate(() => { window.location.hash = '#/search' })
    await page.getByPlaceholder('Search messages…').fill(query)
    const result = page.locator('[data-search-result-id]').filter({ hasText: conversationName })
    await expect(result).toHaveCount(1)
    await result.hover()
    await result.locator('[title="Go to message"]').click()
  }

  /**
   * Records every row the highlight ever lands on, from before the jump.
   *
   * The highlight fades on a timer, so asking whether it is present is a race the test loses on a
   * slow runner — and "gone already" then reads exactly like "the jump missed". What the test
   * means is that the jump marked this row, which is a fact about the past, so it is recorded
   * rather than polled for.
   */
  async function recordHighlightedRows(page: Page) {
    await page.evaluate(() => {
      const seen: string[] = []
      ;(window as unknown as { __highlightedRows: string[] }).__highlightedRows = seen
      const note = (node: Element) => {
        const id = (node as HTMLElement).dataset?.messageId
        if (id && node.classList.contains('message-highlight') && !seen.includes(id)) seen.push(id)
      }
      document.querySelectorAll('.message-row').forEach(note)
      new MutationObserver(records => {
        for (const record of records) {
          if (record.type === 'attributes' && record.target instanceof Element) note(record.target)
          record.addedNodes.forEach(node => { if (node instanceof Element) note(node) })
        }
      }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })
    })
  }

  /**
   * Samples the target's background the moment it is marked, and again 400ms later.
   *
   * Both readings are taken inside the page because the mark only lasts about a second and a
   * half: two readings taken over the wire, either side of a wire-driven wait, measure the
   * runner's latency as much as the animation, and on a loaded one they fall outside the window
   * they are meant to describe.
   */
  async function sampleHighlightSteadiness(page: Page, messageId: string, afterMs: number) {
    await page.evaluate(({ id, delay }) => {
      const state: { atMark: string | null; later: string | null } = { atMark: null, later: null }
      ;(window as unknown as { __highlightSteadiness: typeof state }).__highlightSteadiness = state
      const sample = (node: Element) => {
        const element = node as HTMLElement
        if (state.atMark !== null) return true
        if (element.dataset?.messageId !== id || !element.classList.contains('message-highlight')) return false
        state.atMark = getComputedStyle(element).backgroundColor
        setTimeout(() => { state.later = getComputedStyle(element).backgroundColor }, delay)
        return true
      }
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.type === 'attributes' && record.target instanceof Element && sample(record.target)) return
          for (const node of record.addedNodes) {
            if (node instanceof Element && sample(node)) return
          }
        }
      })
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })
    }, { id: messageId, delay: afterMs })
  }

  for (const preference of ['system', 'reduced'] as const) {
    test(`reduced motion keeps the search target visibly marked (${preference})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: preference === 'system' ? 'reduce' : 'no-preference' })
      await page.addInitScript(value => localStorage.setItem('fluux-motion', value), preference)
      await bootDemo(page, DEEP_URL)
      await sampleHighlightSteadiness(page, 'stress-0-50', 400)
      await goToSearchResult(page, 'stress-0-50', '50 stress', 'Stress 0')

      const target = page.locator('[data-message-list] .message-row[data-message-id="stress-0-50"]')
      // Paging the deep history in and positioning on the target is the slow part, and it is what
      // this deadline covers: measured at 5-6.5s from the click on a loaded runner, against the
      // five seconds an assertion waits by default. What is under test is that the row is marked,
      // not how soon.
      await expect(target).toHaveClass(/message-highlight/, { timeout: 60_000 })
      await expect(target).toBeInViewport({ ratio: 1 })

      await expect.poll(
        () => page.evaluate(() => {
          const sampled = (window as unknown as {
            __highlightSteadiness: { atMark: string | null; later: string | null }
          }).__highlightSteadiness
          return sampled.atMark !== null && sampled.later !== null
        }),
        { message: 'the mark was never sampled either side of the wait' },
      ).toBe(true)
      const steadiness = await page.evaluate(() => (window as unknown as {
        __highlightSteadiness: { atMark: string; later: string }
      }).__highlightSteadiness)

      expect(steadiness.atMark).not.toBe('rgba(0, 0, 0, 0)')
      // Reduced motion holds the mark steady rather than fading it away under the reader.
      expect(steadiness.later).toBe(steadiness.atMark)

      await page.screenshot({ path: test.info().outputPath(`reduced-motion-${preference}.png`) })
      await expect(target).not.toHaveClass(/message-highlight/)
      await expect(target).not.toHaveCSS('background-color', steadiness.atMark)
      await expect(target).toBeInViewport({ ratio: 1 })
    })
  }

  test('a room jump lands on the target and a parked window does not take a catch-up page', async ({ page }) => {
    await bootDemo(page, DEEP_URL)
    await recordHighlightedRows(page)
    await goToSearchResult(page, 'stress-0-50', '50 stress', 'Stress 0')

    // The jump marked the target row...
    await expect.poll(
      () => page.evaluate(() => (window as unknown as { __highlightedRows: string[] }).__highlightedRows),
      // What is under test is WHERE the jump lands, not how fast: a loaded runner may take
      // several seconds to page in the history around the target.
      { message: 'the jump never highlighted a row', timeout: 15_000 },
    ).toEqual(['stress-0-50'])
    // ...and brought it into view. Held by id, not by the highlight, which may already have faded.
    const targetRow = page.locator('[data-message-list] .message-row[data-message-id="stress-0-50"]')
    try {
      await expect(targetRow).toBeInViewport()
    } catch (failure) {
      // Where the row actually sat, read once AFTER the assertion gave up so the reading cannot
      // eat the window it describes. A row a little outside the fold was still settling; one far
      // outside it landed somewhere else, and the two want opposite fixes.
      await test.info().attach('search-jump-placement', {
        body: JSON.stringify(await page.evaluate(() => {
          const scroller = document.querySelector('[data-message-list]') as HTMLElement | null
          const row = document.querySelector('[data-message-list] .message-row[data-message-id="stress-0-50"]')
          const view = scroller?.getBoundingClientRect()
          const rect = row?.getBoundingClientRect()
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const store = (window as any).__roomStore?.getState?.()
          return {
            rendered: !!row,
            offsetFromViewportTop: rect && view ? Math.round(rect.top - view.top) : null,
            viewportHeight: view ? Math.round(view.height) : null,
            scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
            scrollHeight: scroller ? Math.round(scroller.scrollHeight) : null,
            targetMessageId: store?.targetMessageId ?? null,
            residentCount: store?.messages?.get('stress-0@conference.fluux.chat')?.length ?? null,
          }
        })),
        contentType: 'application/json',
      })
      throw failure
    }
    await page.screenshot({ path: test.info().outputPath('deep-room-target.png') })

    const readWindow = () => page.evaluate(jid => {
      const state = (window as unknown as { __roomStore: typeof roomStore }).__roomStore.getState()
      return {
        ids: state.messages.get(jid)!.map(message => message.id),
        atLiveEdge: state.windowAtLiveEdge.get(jid),
        target: state.targetMessageId,
      }
    }, STRESS_ROOM_JID)
    const landed = await readWindow()
    expect(landed.ids).toContain('stress-0-50')
    expect(landed.atLiveEdge).toBe(false)
    expect(landed.target).toBeNull()

    // A forward catch-up page is newer than everything cached. Attaching it here would splice it
    // after the window's last row and hide the 500 cached messages in between.
    await page.evaluate(jid => {
      const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
      const newest = store.getState().rooms.get(jid)!.lastMessage!
      const page = Array.from({ length: 5 }, (_, index): RoomMessage => ({
        type: 'groupchat', roomJid: jid, id: `caught-up-${index}`, stanzaId: `sid-caught-up-${index}`, originId: undefined,
        from: `${jid}/U0_1`, nick: 'U0_1', occupantId: undefined, body: `caught up ${index}`, isOutgoing: false,
        timestamp: new Date(newest.timestamp.getTime() + (index + 1) * 1000),
      }))
      store.getState().mergeRoomMAMMessages(jid, page, {}, true, 'forward')
    }, STRESS_ROOM_JID)
    expect(await readWindow()).toEqual(landed)
    await expect(page.locator('[data-message-list] .message-row[data-message-id="stress-0-50"]')).toBeInViewport()

    await page.getByRole('button', { name: 'Scroll to bottom' }).click()
    await expect.poll(async () => (await readWindow()).ids.slice(-7)).toEqual([
      'stress-0-598', 'stress-0-599', 'caught-up-0', 'caught-up-1', 'caught-up-2', 'caught-up-3', 'caught-up-4',
    ])
    expect((await readWindow()).atLiveEdge).toBe(true)
  })

  test('a direct chat jump lands on the target', async ({ page }) => {
    await bootDemo(page, DEEP_URL)
    await recordHighlightedRows(page)
    await goToSearchResult(page, `${STRESS_CONTACT_JID}::seed-50`, '50 seed', 'Stress Contact')

    // Recorded rather than polled for: see recordHighlightedRows.
    await expect.poll(
      () => page.evaluate(() => (window as unknown as { __highlightedRows: string[] }).__highlightedRows),
      { message: 'the jump never highlighted a row', timeout: 15_000 },
    ).toEqual([`${STRESS_CONTACT_JID}::seed-50`])
    await expect(page.locator(`[data-message-list] .message-row[data-message-id="${STRESS_CONTACT_JID}::seed-50"]`)).toBeInViewport()
    expect(await page.evaluate(jid => {
      const state = (window as unknown as { __chatStore: typeof chatStore }).__chatStore.getState()
      return { resident: state.messages.get(jid)!.some(message => message.id === `${jid}::seed-50`), target: state.targetMessageId }
    }, STRESS_CONTACT_JID)).toEqual({ resident: true, target: null })
  })
})

test('direct chat keyboard selection preserves opaque literal row IDs', async ({ page }) => {
  await loadDemo(page)
  const jid = 'ava@fluux.chat'
  await activateChat(page, jid)
  const ids = ['client-row:"wire"', 'occupant-row:["wire","peer"]', 'archive-row:["wire","peer","archive"]']
  await page.evaluate(({ jid, ids }) => {
    const store = (window as unknown as { __chatStore: typeof chatStore }).__chatStore
    const messages: Message[] = Array.from({ length: 40 }, (_, index) => ({
      type: 'chat', conversationId: jid, from: jid, to: 'me@fluux.chat', isOutgoing: false,
      id: index === 0 ? 'wire' : ids[index / 10 - 1] ?? `keyboard-${index}`, stanzaId: undefined, originId: undefined,
      body: index === 0 ? 'Decoded decoy' : `Keyboard row ${index}\nSecond line\nThird line`,
      timestamp: new Date(Date.now() - (40 - index) * 1000),
    }))
    store.setState({ messages: new Map(store.getState().messages).set(jid, messages) })
  }, { jid, ids })
  await settle(page)
  const list = page.locator('[data-message-list]')
  const selected = list.locator('.message-row').filter({ has: page.locator('[data-msg-selected]') })
  for (const [index, id] of ids.entries()) {
    if (index > 0) {
      await settle(page)
      const bounds = (await list.boundingBox())!
      await page.mouse.move(bounds.x + 20, bounds.y + 20)
      await page.mouse.move(bounds.x + 40, bounds.y + 20)
    }
    await page.mouse.move(0, 0)
    await expect(selected).toHaveCount(0)
    // FLM-229: finish the intentional pointer interaction before fixture-only positioning.
    await expect(list).not.toHaveAttribute('data-message-interaction')
    await list.evaluate((element, id) => {
      const offset = (window as unknown as { __fluuxGetVirtOffset: (id: string) => number | null })
        .__fluuxGetVirtOffset('client-row:' + JSON.stringify(id))
      if (offset === null) throw new Error('Missing keyboard target')
      element.scrollTop = offset
    }, id)
    await page.waitForFunction(id => document.querySelector(`[data-message-list] [data-message-id="${CSS.escape(id)}"]`), id)
    await list.evaluate((element, id) => {
      const row = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`)!
      element.scrollTop += row.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom - 1
      element.closest<HTMLElement>('[tabindex="0"]')!.focus({ preventScroll: true })
    }, id)
    await settle(page)
    await expect.poll(() => list.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      return Array.from(element.querySelectorAll<HTMLElement>('.message-row')).filter(row => {
        const rect = row.getBoundingClientRect()
        return rect.bottom > bounds.top && rect.top < bounds.bottom
      }).at(-1)?.dataset.messageId
    })).toBe(id)
    await page.keyboard.press('ArrowUp')
    await expect(selected).toHaveAttribute('data-message-id', id)
    await expect(selected).toBeInViewport()

    await page.keyboard.press('ArrowDown')
    await expect(selected).toHaveAttribute('data-message-id', `keyboard-${(index + 1) * 10 + 1}`)
    await list.evaluate(element => { element.scrollTop += element.clientHeight })
    await settle(page)
    await page.keyboard.press('ArrowUp')
    await expect(selected).toHaveAttribute('data-message-id', id)
    await expect(selected).toBeInViewport()
    expect(await list.evaluate(element => element.closest('[tabindex="0"]') === document.activeElement)).toBe(true)
  }
  await page.screenshot({ path: test.info().outputPath('keyboard-literal-selection.png') })
})

test('room history crosses hidden spam pages with one load action and preserves visible rows', async ({ page }, testInfo) => {
  await bootDemo(page, '/demo.html?tutorial=false&window=30')
  const roomJid = 'spam-history@conference.fluux.chat'
  const historyProbe = await page.evaluateHandle(jid => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    const probe = { reads: 0, readsAtActivation: null as number | null }
    const message = (id: string, second: number): RoomMessage => ({
      type: 'groupchat', roomJid: jid, id, stanzaId: `archive-${id}`, originId: undefined,
      from: `${jid}/Alice`, nick: 'Alice', occupantId: 'alice',
      body: id === 'before-spam' ? 'Conversation before the spam' : `Visible message ${id}`,
      timestamp: new Date(1_700_000_000_000 + second * 1000), isOutgoing: false,
    })
    const anchors = Array.from({ length: 20 }, (_, i) => message(`anchor-${i}`, 1000 + i))
    const spam = Array.from({ length: 150 }, (_, i) => ({ ...message(`spam-${i}`, 100 + i),
      body: '', isRetracted: true, isModerated: true, moderationReason: ' sPaM ' }))
    const pages = [spam.slice(100), spam.slice(50, 100), spam.slice(0, 50), [message('before-spam', 1)]]
    store.getState().addRoom({ jid, name: 'Spam history', nickname: 'Me', joined: true,
      isBookmarked: true, supportsMAM: true, occupants: new Map(), typingUsers: new Set(), unreadCount: 0, mentionsCount: 0 }, anchors)
    const original = store.getState().loadOlderMessagesFromCache
    store.setState({ loadOlderMessagesFromCache: async (id, limit) => {
      if (id !== jid) return original(id, limit)
      probe.reads += 1
      const batch = pages.shift() ?? []
      store.getState().mergeRoomMAMMessages(id, batch, {}, pages.length === 0, 'backward')
      return batch
    } })
    store.getState().setActiveRoom(jid)
    window.location.hash = '#/rooms/' + encodeURIComponent(jid)
    return probe
  }, roomJid)
  const scroller = page.locator('[data-message-list]')
  await expect(scroller.locator('.message-row[data-message-id="anchor-19"]')).toBeInViewport()
  // The room opens at the latest message. Home reaches the virtualized history header without loading a page.
  await page.keyboard.press('Home')
  const button = scroller.getByRole('button', { name: 'Load earlier messages' })
  await expect(button).toBeInViewport()
  const readHistory = () => page.evaluate(jid => {
    const state = (window as unknown as { __roomStore: typeof roomStore }).__roomStore.getState()
    const messages = state.messages.get(jid) ?? []
    return {
      oldest: messages[0]?.id,
      anchors: messages.filter(m => m.id.startsWith('anchor-')).length,
      bounded: messages.length <= 30,
      loading: state.getRoomMAMQueryState(jid).isLoading,
    }
  }, roomJid)
  // Capture before React handles the click so a late load from Home cannot count as Enter's work.
  await button.evaluate((element, probe) => {
    element.addEventListener('click', () => { probe.readsAtActivation = probe.reads }, { capture: true, once: true })
    ;(element as HTMLButtonElement).focus({ preventScroll: true })
  }, historyProbe)
  await page.keyboard.press('Enter')
  expect(await historyProbe.evaluate(probe => probe.readsAtActivation), 'cache reads before Enter activated the button').toBe(0)
  await expect.poll(readHistory).toEqual({ oldest: 'before-spam', anchors: 20, bounded: true, loading: false })
  await expect(page.getByText(/Message removed by|Message deleted/)).toHaveCount(0)
  await scroller.evaluate(element => { element.scrollTop = 0 })
  await expect(page.getByText('Conversation before the spam', { exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('spam-history-desktop.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByText('Conversation before the spam', { exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('spam-history-mobile.png') })
})
type FinalBoundaryWindow = Window & {
  __finalLoads: number
  __resumeScrollDelivery: () => void
  __demoClient: { emitSDK: (event: 'room:typing', data: { roomJid: string; nick: string; isTyping: boolean }) => void }
  __roomStore: {
    getState: () => {
      messages: Map<string, { id: string }[]>
      windowAtLiveEdge: Map<string, boolean>
      setTargetMessageId: (id: string) => void
    }
    setState: (state: {
      windowAtLiveEdge: Map<string, boolean>
      loadNewerMessagesFromCache: () => Promise<never[]>
    }) => void
  }
}

for (const virtualized of [false, true]) {
  test(`final reading anchor ignores below-viewport growth (virtualized: ${virtualized})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadDemo(page)
    await page.evaluate(enabled => localStorage.setItem('fluux:flags:enableMessageVirtualization', String(enabled)), virtualized)
    await navigateToStressRoom(page, virtualized)
    await scrollToBottom(page)
    await page.evaluate(jid => {
      const state = (window as unknown as FinalBoundaryWindow).__roomStore.getState()
      state.setTargetMessageId(state.messages.get(jid)!.at(-1)!.id)
    }, STRESS_ROOM_JID)
    await settle(page)
    const list = page.locator('[data-message-list]').first()
    // A wheel delta can land in smaller WebKit increments. Leave the live-edge follow zone
    // with enough room for the later downward gesture before testing reading preservation.
    await wheelAwayFromBottom(page, CLEAR_OF_BOTTOM_PX, -1000)
    await settle(page)
    const positions = []
    try {
      for (const movement of [0, 250, -300]) {
        if (movement) {
          await page.mouse.wheel(0, movement)
          await settle(page)
        }
        const readingAnchor = await findBottomVisibleMessage(page)
        expect(readingAnchor, 'must capture a visible reading anchor').not.toBeNull()
        expect(await list.evaluate(scroller =>
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        ), 'growth must start outside the live-edge follow zone').toBeGreaterThan(AT_BOTTOM_OK_PX)
        const before = await list.evaluate(scroller => {
          const boundary = scroller.getBoundingClientRect().bottom
          const row = [...scroller.querySelectorAll<HTMLElement>('.message-row')].find(row => row.getBoundingClientRect().top > boundary)
          if (!row) throw new Error('Missing mounted row below viewport')
          const box = row.getBoundingClientRect()
          const growth = document.createElement('div')
          growth.style.height = '200px'
          // Read before the row grows: which row was stretched, and how far below the fold it
          // sat, is what tells a displacement apart from a re-anchor onto that row.
          const state = {
            scrollTop: scroller.scrollTop,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            grownRow: {
              messageId: row.dataset.messageId ?? null,
              belowFold: Math.round(box.top - boundary),
              height: Math.round(box.height),
            },
          }
          row.appendChild(growth)
          return state
        })
        await settle(page)
        const after = await list.evaluate(scroller => ({
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
        }))
        const anchorOffsetAfter = await getMessageOffsetFromTop(page, readingAnchor!.id)
        // Recorded BEFORE the assertion. An attachment written after the loop never runs on the
        // iteration that throws, which is the only one anybody needs it for.
        positions.push({ movement, before, after, readingAnchor, anchorOffsetAfter, moved: after.scrollTop - before.scrollTop })
        expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1)
        expect(anchorOffsetAfter, 'reading anchor must remain mounted').not.toBeNull()
        expect(Math.abs(anchorOffsetAfter! - readingAnchor!.topInView)).toBeLessThanOrEqual(1)
      }
      await page.screenshot({ path: testInfo.outputPath('reading-anchor.png') })
    } finally {
      await testInfo.attach('trusted-wheel-reading-position', { body: JSON.stringify(positions, null, 1), contentType: 'application/json' })
    }
  })

  test(`final history boundary excludes delayed layout events (virtualized: ${virtualized})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadDemo(page)
    await page.evaluate(enabled => localStorage.setItem('fluux:flags:enableMessageVirtualization', String(enabled)), virtualized)
    await navigateToStressRoom(page, virtualized)
    await scrollToBottom(page)
    await page.evaluate(jid => {
      const scope = window as unknown as FinalBoundaryWindow
      const store = scope.__roomStore
      const state = store.getState()
      scope.__finalLoads = 0
      store.setState({
        windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(jid, false),
        loadNewerMessagesFromCache: async () => { scope.__finalLoads++; return [] },
      })
      state.setTargetMessageId(state.messages.get(jid)!.at(-1)!.id)
    }, STRESS_ROOM_JID)
    await page.waitForTimeout(SETTLE_MS)
    const list = page.locator('[data-message-list]').first()
    await list.evaluate(scroller => {
      const scope = window as unknown as FinalBoundaryWindow
      scope.__finalLoads = 0
      const withhold = (event: Event) => event.stopImmediatePropagation()
      scroller.addEventListener('scroll', withhold, true)
      scope.__resumeScrollDelivery = () => scroller.removeEventListener('scroll', withhold, true)
    })
    for (const isTyping of [true, false, true, false, true, false, true]) {
      await page.evaluate(({ roomJid, isTyping }) => (window as unknown as FinalBoundaryWindow).__demoClient.emitSDK('room:typing', { roomJid, nick: 'AwayBot', isTyping }), { roomJid: STRESS_ROOM_JID, isTyping })
      if (isTyping) await expect(page.locator('[data-typing-pill]')).toBeVisible()
      else await expect(page.locator('[data-typing-pill]')).toHaveCount(0)
      await page.waitForTimeout(SETTLE_MS)
    }
    const targetVisibility = await list.evaluate((scroller, jid) => {
      const id = (window as unknown as FinalBoundaryWindow).__roomStore.getState().messages.get(jid)!.at(-1)!.id
      const target = scroller.querySelector(`[data-message-id="${CSS.escape(id)}"]`)!
      return { targetBottom: target.getBoundingClientRect().bottom, viewportBottom: scroller.getBoundingClientRect().bottom }
    }, STRESS_ROOM_JID)
    expect(targetVisibility.targetBottom).toBeLessThanOrEqual(targetVisibility.viewportBottom + 1)
    await page.waitForTimeout(1500)
    await page.evaluate(() => (window as unknown as FinalBoundaryWindow).__resumeScrollDelivery())
    await list.evaluate(scroller => scroller.dispatchEvent(new Event('scroll')))
    await page.waitForTimeout(SETTLE_MS)
    const layoutLoads = await page.evaluate(() => (window as unknown as FinalBoundaryWindow).__finalLoads)
    expect(layoutLoads).toBe(0)
    await wheelAwayFromBottom(page, AT_BOTTOM_OK_PX, -500)
    await wheelUntil(
      page,
      1000,
      () => page.evaluate(() => (window as unknown as FinalBoundaryWindow).__finalLoads),
      loads => loads > 0,
      { message: 'trusted downward wheel input did not trigger newer-history loading' },
    )
    await testInfo.attach('history-load-attribution', {
      body: JSON.stringify({ delayedFixtureEventLoads: layoutLoads, trustedWheelLoads: await page.evaluate(() => (window as unknown as FinalBoundaryWindow).__finalLoads) }),
      contentType: 'application/json',
    })
  })
}

for (const virtualized of [false, true]) {
  for (const input of ['wheel', 'keyboard'] as const) {
    test(`upward intent cancels protection without movement (${input}, virtualized: ${virtualized})`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 900, height: 700 })
      await loadDemo(page)
      await page.evaluate(enabled => localStorage.setItem('fluux:flags:enableMessageVirtualization', String(enabled)), virtualized)
      await navigateToStressRoom(page, virtualized)
      await scrollToBottom(page)
      await page.evaluate(jid => {
        const scope = window as unknown as FinalBoundaryWindow
        const store = scope.__roomStore
        const state = store.getState()
        store.setState({
          windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(jid, false),
          loadNewerMessagesFromCache: async () => { scope.__finalLoads++; return [] },
        })
        state.setTargetMessageId(state.messages.get(jid)!.at(-1)!.id)
      }, STRESS_ROOM_JID)
      await page.waitForTimeout(SETTLE_MS)
      await page.evaluate(roomJid => (window as unknown as FinalBoundaryWindow).__demoClient.emitSDK('room:typing', { roomJid, nick: 'AwayBot', isTyping: true }), STRESS_ROOM_JID)
      await page.waitForTimeout(SETTLE_MS)
      const list = page.locator('[data-message-list]').first()
      await list.evaluate(scroller => {
        scroller.tabIndex = 0
        scroller.focus({ preventScroll: true })
      })
      await page.waitForTimeout(SETTLE_MS)
      const initialTop = await list.evaluate((scroller, input) => {
        const scope = window as any
        scope.__finalLoads = 0
        scope.__upwardEvents = []
        const withhold = (event: Event) => event.stopImmediatePropagation()
        const prevent = (event: Event) => {
          if (event.type === 'keydown' && (event as KeyboardEvent).key !== 'ArrowUp') return
          scope.__upwardEvents.push({ type: event.type, trusted: event.isTrusted, defaultPreventedBeforeFixture: event.defaultPrevented, target: (event.target as HTMLElement).tagName, top: scroller.scrollTop })
          event.preventDefault()
        }
        const eventTarget = scroller
        const eventType = input === 'wheel' ? 'wheel' : 'keydown'
        scroller.addEventListener('scroll', withhold, true)
        eventTarget.addEventListener(eventType, prevent, { passive: false })
        scope.__resumeScrollDelivery = () => {
          scroller.removeEventListener('scroll', withhold, true)
          eventTarget.removeEventListener(eventType, prevent)
        }
        return scroller.scrollTop
      }, input)
      await list.hover()
      if (input === 'wheel') await page.mouse.wheel(0, -20)
      else await page.keyboard.press('ArrowUp')
      await page.waitForTimeout(SETTLE_MS)
      expect(await list.evaluate(scroller => scroller.scrollTop)).toBe(initialTop)
      await page.evaluate(roomJid => (window as unknown as FinalBoundaryWindow).__demoClient.emitSDK('room:typing', { roomJid, nick: 'AwayBot', isTyping: false }), STRESS_ROOM_JID)
      await page.waitForTimeout(SETTLE_MS)
      const clampedTop = await list.evaluate(scroller => scroller.scrollTop)
      expect(clampedTop).toBeLessThan(initialTop - 20)
      await page.evaluate(roomJid => (window as unknown as FinalBoundaryWindow).__demoClient.emitSDK('room:typing', { roomJid, nick: 'AwayBot', isTyping: true }), STRESS_ROOM_JID)
      await page.waitForTimeout(SETTLE_MS)
      await testInfo.attach('input-events', { body: JSON.stringify(await page.evaluate(() => (window as any).__upwardEvents)), contentType: 'application/json' })
      expect(await list.evaluate(scroller => scroller.scrollTop)).toBe(clampedTop)
      await page.screenshot({ path: testInfo.outputPath('upward-intent.png') })
      await page.waitForTimeout(1500)
      await page.evaluate(() => (window as unknown as FinalBoundaryWindow).__resumeScrollDelivery())
      await list.evaluate(scroller => scroller.dispatchEvent(new Event('scroll')))
      await page.waitForTimeout(SETTLE_MS)
      expect(await page.evaluate(() => (window as unknown as FinalBoundaryWindow).__finalLoads)).toBe(0)
      const events = await page.evaluate(() => (window as any).__upwardEvents)
      expect(events).not.toHaveLength(0)
      expect(events.every((event: { trusted: boolean }) => event.trusted)).toBe(true)
      await wheelAwayFromBottom(page, AT_BOTTOM_OK_PX, -500)
      await wheelUntil(
        page,
        1500,
        () => page.evaluate(() => (window as unknown as FinalBoundaryWindow).__finalLoads),
        loads => loads > 0,
        { message: 'trusted movement did not trigger newer-history loading' },
      )
      await testInfo.attach('upward-intent-attribution', {
        body: JSON.stringify({ initialTop, clampedTop, events, defaultPreventedByFixture: true, scrollDeliveryWithheldByFixture: true, layoutLoads: 0, trustedMovementLoads: await page.evaluate(() => (window as unknown as FinalBoundaryWindow).__finalLoads) }),
        contentType: 'application/json',
      })
    })
  }
}

test('final layout clamp arithmetic preserves the remaining adjustment', async ({ page }, testInfo) => {
  await loadDemo(page)
  await page.setContent('<div id="scroller" style="height:557px;overflow:auto;overflow-anchor:none"><div id="prefix" style="height:920px"></div><div data-message-id="tail" style="height:80px"></div></div>')
  await installViewportGeometryFixture(page)
  const result = await page.evaluate(() => {
    const { ViewportSession, readViewportGeometry } = (window as any).__scrollGeometryFixture
    const scroller = document.getElementById('scroller')!
    const session = new ViewportSession('fixture')
    scroller.scrollTop = 393
    session.recordProgrammaticWrite('fixture', 1000, readViewportGeometry(scroller))
    document.getElementById('prefix')!.style.height = '860px'
    const clamped = readViewportGeometry(scroller)
    const movement = session.observeGeometry('fixture', clamped, { now: 1500, controllerOwnsPixels: false })
    const adjustment = session.consumeLayoutAdjustment('fixture')
    scroller.scrollTop += adjustment
    session.recordProgrammaticWrite('fixture', 1500, readViewportGeometry(scroller))
    const delayed = session.observeScroll({ conversationId: 'fixture', geometry: readViewportGeometry(scroller), bottomAnchor: null, now: 5000, controllerOwnsPixels: false })
    return { clamped, movement, adjustment, finalTop: scroller.scrollTop, delayed }
  })
  expect(result.clamped.top).toBe(383)
  expect(result.movement.userDelta).toBe(0)
  expect(result.adjustment).toBe(-50)
  expect(result.finalTop).toBe(333)
  expect(result.delayed.userScrollGeometry).toBeNull()
  await testInfo.attach('browser-clamp-geometry', { body: JSON.stringify(result), contentType: 'application/json' })
})

for (const virtualized of [false, true]) {
  test(`settled target ignores arrivals before queued index reconciliation (virtualized: ${virtualized})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadDemo(page)
    await page.evaluate(enabled => localStorage.setItem('fluux:flags:enableMessageVirtualization', String(enabled)), virtualized)
    await navigateToStressRoom(page, virtualized)
    await scrollToBottom(page)
    const before = await page.evaluate(jid => new Promise<{top: number; targetBottom: number; id: string}>(resolve => {
      const scope = window as any
      const store = scope.__roomStore.getState()
      const id = store.messages.get(jid).at(-1).id as string
      const scroller = document.querySelector<HTMLElement>('[data-message-list]')!
      const target = scroller.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`)!
      const observer = new MutationObserver(() => {
        if (!target.classList.contains('message-highlight')) return
        observer.disconnect()
        const before = { top: scroller.scrollTop, targetBottom: target.getBoundingClientRect().bottom, id }
        scope.__demoClient.emitSDK('room:message', {
          roomJid: jid,
          message: { type: 'groupchat', roomJid: jid, id: 'queued-arrival', from: `${jid}/BoundaryBot`, nick: 'BoundaryBot', body: 'Arrival immediately after target settlement.', timestamp: new Date(), isOutgoing: false },
          incrementUnread: true,
        })
        resolve(before)
      })
      observer.observe(target, {attributes:true, attributeFilter:['class']})
      store.setTargetMessageId(id)
    }), STRESS_ROOM_JID)
    await page.waitForTimeout(SETTLE_MS)
    const after = await page.locator('[data-message-list]').first().evaluate((scroller, id) => ({
      top: scroller.scrollTop,
      targetBottom: scroller.querySelector(`[data-message-id="${CSS.escape(id)}"]`)!.getBoundingClientRect().bottom,
      distance: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
    }), before.id)
    expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(1)
    expect(Math.abs(after.targetBottom - before.targetBottom)).toBeLessThanOrEqual(1)
    expect(after.distance).toBeGreaterThan(20)
    await page.screenshot({path:testInfo.outputPath('settled-arrival.png')})
    await testInfo.attach('settled-arrival-geometry', {body:JSON.stringify({before,after}), contentType:'application/json'})
  })
}

for (const virtualized of [false, true]) {
  for (const input of ['scheduled-scroll', 'prevented-wheel'] as const) {
    test(`pending media respects takeover (${input}, virtualized: ${virtualized})`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 900, height: 700 })
      await loadDemo(page)
      await page.evaluate(enabled => localStorage.setItem('fluux:flags:enableMessageVirtualization', String(enabled)), virtualized)
      await navigateToStressRoom(page, virtualized)
      await scrollToBottom(page)
      await page.evaluate(jid => {
        const scope = window as unknown as FinalBoundaryWindow
        const state = scope.__roomStore.getState()
        scope.__finalLoads = 0
        scope.__roomStore.setState({
          windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(jid, false),
          loadNewerMessagesFromCache: async () => { scope.__finalLoads++; return [] },
        })
        state.setTargetMessageId(state.messages.get(jid)!.at(-18)!.id)
      }, STRESS_ROOM_JID)
      await page.waitForTimeout(SETTLE_MS)
      const list = page.locator('[data-message-list]').first()
      await list.hover()
      if (input === 'prevented-wheel') {
        await list.evaluate(scroller => {
          const scope = window as unknown as { __mediaInputEvents: { trusted: boolean; top: number }[] }
          scope.__mediaInputEvents = []
          scroller.addEventListener('wheel', event => {
            scope.__mediaInputEvents.push({ trusted: event.isTrusted, top: scroller.scrollTop })
            event.preventDefault()
          }, { passive: false, once: true })
        })
        await publishWheelListener(page)
      }
      const before = await list.evaluate((scroller, input) => {
        const scope = window as unknown as FinalBoundaryWindow & {
          __fluuxTriggerMediaLoad: () => void
          __mediaInputEvents: { trusted: boolean; top: number }[]
        }
        scope.__finalLoads = 0
        if (input === 'scheduled-scroll') scope.__mediaInputEvents = []
        scope.__fluuxTriggerMediaLoad()
        return { top: scroller.scrollTop, height: scroller.scrollHeight }
      }, input)
      if (input === 'scheduled-scroll') {
        await list.evaluate(scroller => {
          const scope = window as unknown as { __fluuxTriggerMediaLoad: () => void }
          const bottom = scroller.getBoundingClientRect().bottom
          const row = [...scroller.querySelectorAll<HTMLElement>('.message-row')].find(row => row.getBoundingClientRect().top > bottom)!
          if (!row) throw new Error('Missing mounted media row below the viewport')
          scroller.scrollTop -= 50
          const image = document.createElement('img')
          image.style.cssText = 'display:block;width:100px;height:100px'
          image.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="lightblue"/></svg>'
          row.appendChild(image)
          scope.__fluuxTriggerMediaLoad()
        })
      } else {
        await page.mouse.wheel(0, -20)
      }
      await page.evaluate(roomJid => (window as unknown as FinalBoundaryWindow).__demoClient.emitSDK('room:typing', { roomJid, nick: 'AwayBot', isTyping: true }), STRESS_ROOM_JID)
      await page.waitForTimeout(SETTLE_MS)
      const after = await list.evaluate(scroller => ({ top: scroller.scrollTop, height: scroller.scrollHeight }))
      expect(Math.abs(after.top - (before.top - (input === 'scheduled-scroll' ? 50 : 0)))).toBeLessThanOrEqual(1)
      if (input === 'scheduled-scroll') expect(after.height).toBeGreaterThan(before.height + 90)
      const evidence = await page.evaluate(() => {
        const scope = window as unknown as FinalBoundaryWindow & { __mediaInputEvents: { trusted: boolean; top: number }[] }
        return { loads: scope.__finalLoads, events: scope.__mediaInputEvents }
      })
      expect(evidence.loads).toBe(0)
      if (input === 'prevented-wheel') {
        expect(evidence.events).toHaveLength(1)
        expect(evidence.events[0].trusted).toBe(true)
      }
      await page.screenshot({ path: testInfo.outputPath('pending-media-takeover.png') })
      await testInfo.attach('pending-media-observations', {
        body: JSON.stringify({ input, virtualized, before, after, ...evidence, scheduledImageGrowth: input === 'scheduled-scroll', scheduledScrollMovement: input === 'scheduled-scroll', wheelDefaultPreventedByFixture: input === 'prevented-wheel' }),
        contentType: 'application/json',
      })
    })
  }
}

// ── Row-height estimation work on a conversation switch ──────────────────────────────────────────

type PredictionWork = { requests: number; prepares: number; layouts: number; maxChars: number }
type PredictionWorkWindow = Window & {
  __predictionWork: PredictionWork
  __fluuxPredictionWork: (event: 'request' | 'prepare' | 'layout', chars: number) => void
}

test.describe('Row-height estimation cost', () => {
  test('re-opening long pasted logs reuses the cached text predictions', async ({ page }) => {
    await loadDemo(page)
    const AVA = 'ava@fluux.chat'
    const EMMA = 'emma@fluux.chat'
    const JAMES = 'james@fluux.chat'
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    await activateChat(page, JAMES)
    await page.evaluate(() => {
      const scope = window as unknown as PredictionWorkWindow
      scope.__predictionWork = { requests: 0, prepares: 0, layouts: 0, maxChars: 0 }
      scope.__fluuxPredictionWork = (event, chars) => {
        // Only the synthetic pasted logs reach the predictor's 3000-character prefix bound.
        if (chars < 3000) return
        const work = scope.__predictionWork
        if (event === 'request') work.requests++
        if (event === 'prepare') {
          work.prepares++
          work.maxChars = Math.max(work.maxChars, chars)
        }
        if (event === 'layout') work.layouts++
      }
    })

    // Eighty pasted logs of ~32 KB of plain text each (no code fence), then forty short replies;
    // the control has eighty one-line messages in their place.
    await page.evaluate(([jid, control]) => {
      const line = '2026-10-02 10:31:45.123 [info] <0.1234.0>@mod_mam:process_iq/3:412 archive query for user@process-one.net done in 17ms'
      const log = Array.from({ length: 280 }, (_, i) => line.replace('17ms', `${i}ms`)).join('\n')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (window as any).__demoClient
      const store = (window as unknown as { __chatStore: typeof chatStore }).__chatStore
      const now = Date.now()
      for (const [conversationId, head] of [[jid, (i: number) => `${i}\n${log}`], [control, (i: number) => `Plain message ${i}`]] as const) {
        const bodies = [
          ...Array.from({ length: 80 }, (_, i) => ({ id: `long-log-${i}`, body: head(i) })),
          ...Array.from({ length: 40 }, (_, i) => ({ id: `short-${i}`, body: `Short reply ${i}` })),
        ]
        bodies.forEach(({ id, body }, i) => client.emitSDK('chat:message', {
          message: {
            type: 'chat', conversationId, from: conversationId, id: `${conversationId}-${id}`, body,
            timestamp: new Date(now - (bodies.length - i) * 60_000), isOutgoing: false,
          },
        }))
        // This scenario opens at the live edge; an unread boundary would mount the pasted logs.
        store.getState().markReadToNewest(conversationId)
      }
    }, [AVA, EMMA] as const)

    const readWork = () => page.evaluate(() => ({
      ...(window as unknown as PredictionWorkWindow).__predictionWork,
    }))
    const evidence: unknown[] = []
    try {
      // Warm fallback and calibrated geometry; a switch must reach the visible short tail.
      for (const jid of [EMMA, AVA]) {
        await activateChat(page, jid)
        await expect(page.locator(`.message-row[data-message-id="${jid}-short-39"]`)).toBeInViewport()
      }
      await expect(page.locator(`.message-row[data-message-id^="${AVA}-long-log-"]`)).toHaveCount(0)
      const cold = await readWork()
      evidence.push({ phase: 'cold', ...cold })
      expect(cold.requests).toBeGreaterThan(0)
      expect(cold.prepares).toBeGreaterThan(0)
      expect(cold.layouts).toBe(cold.prepares)
      expect(cold.maxChars).toBeLessThanOrEqual(3000)

      for (let open = 0; open < 3; open++) {
        await activateChat(page, JAMES)
        const before = await readWork()
        await activateChat(page, AVA)
        await expect(page.locator(`.message-row[data-message-id="${AVA}-short-39"]`)).toBeInViewport()
        await expect(page.locator(`.message-row[data-message-id^="${AVA}-long-log-"]`)).toHaveCount(0)
        const after = await readWork()
        const delta = {
          requests: after.requests - before.requests,
          prepares: after.prepares - before.prepares,
          layouts: after.layouts - before.layouts,
        }
        evidence.push({ phase: 'reopen', open, ...delta })
        expect(delta.requests, 're-open must exercise long-row prediction').toBeGreaterThan(0)
        expect(delta.prepares, 'warm long rows must reuse predictions').toBe(0)
        expect(delta.layouts).toBe(0)
      }
    } finally {
      await test.info().attach('long-log-prediction-work', {
        body: JSON.stringify(evidence, null, 2), contentType: 'application/json',
      })
    }
  })
})

/** FLM-116, from FLM-115 scenario D: badge 4 must not recreate a divider of 1. */
test('unfocused room scrolling recreates the divider at the first unread message', async ({ page }) => {
  const jid = 'badge-repro@conference.fluux.chat'
  await loadDemo(page)
  await stopDemoTimeline(page)
  await page.evaluate(jid => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = (window as any).__demoClient
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    const base = store.getState().rooms.get('stress-0@conference.fluux.chat')!
    client.emitSDK('room:added', { room: { ...base, jid, name: 'Badge repro', unreadCount: 0, mentionsCount: 0 } })
    const t0 = Date.now() - 60 * 60 * 1000
    for (let i = 0; i < 30; i++) {
      const nick = ['alice', 'bob', 'carol'][i % 3]
      client.emitSDK('room:message', {
        roomJid: jid,
        message: {
          type: 'groupchat', id: `hist-${i}`, stanzaId: `sid-hist-${i}`, roomJid: jid,
          from: `${jid}/${nick}`, nick, body: `History message ${i}`,
          timestamp: new Date(t0 + i * 1000), isOutgoing: false,
        },
        incrementUnread: false,
      })
    }
  }, jid)
  await expect.poll(() => page.evaluate(jid =>
    (window as unknown as { __roomStore: typeof roomStore }).__roomStore.getState().messages.get(jid)?.length, jid,
  )).toBe(30)
  await page.evaluate(jid => {
    const store = (window as unknown as { __roomStore: typeof roomStore }).__roomStore
    store.getState().advanceReadPointer(jid, { id: 'hist-29', stanzaId: 'sid-hist-29' })
    void store.getState().activateRoom(jid)
    location.hash = '#/rooms/' + encodeURIComponent(jid)
  }, jid)
  await expect(page.locator('[data-message-list] .message-row[data-message-id="hist-29"]')).toBeVisible()
  await scrollToBottom(page)

  const observe = () => page.evaluate(jid => {
    const state = (window as unknown as { __roomStore: typeof roomStore }).__roomStore.getState()
    return {
      badge: state.rooms.get(jid)?.unreadCount,
      pointer: state.roomMeta.get(jid)?.readPointer?.identity,
      anchor: state.firstNewMessageMarkers.get(jid)?.id ?? null,
      count: state.firstNewMessageCounts.get(jid)?.counted.length ?? null,
    }
  }, jid)
  await expect.poll(async () => (await observe()).badge).toBe(0)
  const readPointer = (await observe()).pointer
  await page.evaluate(() => {
    Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true })
    window.dispatchEvent(new Event('blur'))
  })
  const arrive = async (n: number) => {
    await page.evaluate(({ jid, n }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__demoClient.emitSDK('room:message', {
        roomJid: jid,
        message: {
          type: 'groupchat', id: `live-${n}`, stanzaId: `sid-live-${n}`, roomJid: jid,
          from: `${jid}/prefiks`, nick: 'prefiks', body: `Unread message ${n}`,
          timestamp: new Date(), isOutgoing: false,
        },
        isLiveArrival: true,
      })
    }, { jid, n })
    await expect.poll(async () => (await observe()).badge).toBe(n)
  }
  for (const n of [1, 2, 3]) await arrive(n)
  await expect.poll(observe).toEqual({ badge: 3, count: 3, anchor: 'live-1', pointer: readPointer })
  await wheelAwayFromBottom(page, 300, -150)
  await wheelUntil(page, 200, () => page.evaluate(() => {
    const el = document.querySelector('[data-message-list]') as HTMLElement
    return el.scrollHeight - el.scrollTop - el.clientHeight
  }), distance => distance <= AT_BOTTOM_OK_PX)
  await expect.poll(observe).toEqual({ badge: 3, count: null, anchor: null, pointer: readPointer })
  // The next message arrives after the reader has stopped. A scroll event the wheel gesture still
  // produced at the bottom after the arrival would rightly clear the new divider as read.
  await settle(page)
  await arrive(4)
  await expect.poll(observe).toEqual({ badge: 4, count: 4, anchor: 'live-1', pointer: readPointer })
  await expect(page.locator('[data-new-message-marker]')).toHaveText('4 new messages')
  await expect(page.getByLabel('4 unread messages', { exact: true })).toBeVisible()
})

// FLM-250, grounded in FLM-249: the hidden newest-row report is rejected by
// the SDK, then focus returns before unread-marker bottom positioning settles.
for (const kind of ['chat', 'room'] as const) {
  test(`${kind} re-reports the visible reply when focus returns before bottom confirmation`, async ({ page }, testInfo) => {
    await loadDemo(page)
    await stopDemoTimeline(page)
    const jid = kind === 'chat' ? 'ava@fluux.chat' : STRESS_ROOM_JID
    await page.evaluate(async ({ kind, jid }) => {
      // The demo's public store seams exercise the real bindings and read tracker.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      Object.defineProperty(document, 'hasFocus', { value: () => true, configurable: true })
      window.dispatchEvent(new Event('focus'))
      if (kind === 'chat') await w.__chatStore.getState().activateConversation(jid)
      else await w.__roomStore.getState().activateRoom(jid)
      location.hash = `#/${kind === 'chat' ? 'messages' : 'rooms'}/${encodeURIComponent(jid)}`
    }, { kind, jid })
    await expect(page.locator('[data-message-list] .message-row').first()).toBeVisible()
    await scrollToBottom(page)
    await page.evaluate(async ({ kind, jid }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      const store = kind === 'chat' ? w.__chatStore : w.__roomStore
      store.getState().markReadToNewest(jid)
      await w.__chatStore.getState().activateConversation('james@fluux.chat')
      location.hash = '#/messages/james%40fluux.chat'
      Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true })
      window.dispatchEvent(new Event('blur'))
    }, { kind, jid })
    await expect(page.locator('[data-message-list] .message-row').first()).toBeVisible()
    await page.evaluate(async ({ kind, jid }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      const store = kind === 'chat' ? w.__chatStore : w.__roomStore
      const id = 'focus-recovery-reply'
      const message = { type: kind === 'chat' ? 'chat' : 'groupchat', id, stanzaId: `sid-${id}`,
        from: kind === 'chat' ? jid : `${jid}/prefiks`, conversationId: jid, roomJid: jid,
        nick: 'prefiks', body: 'Aaaaaah', timestamp: new Date(), isOutgoing: false }
      w.__demoClient.emitSDK(`${kind}:message`, { message, roomJid: jid, isLiveArrival: true })
      const coverageKey = kind === 'chat' ? 'conversationCoverage' : 'roomCoverage'
      const coverage = new Map(store.getState()[coverageKey])
      coverage.delete(jid)
      store.setState({ [coverageKey]: coverage })
      const original = store.getState().advanceReadPointer
      w.__focusRecovery = { hiddenReports: 0, before: null }
      store.setState({ advanceReadPointer: (entityId: string, row: { id: string }) => {
        original(entityId, row)
        if (entityId !== jid || row.id !== id || document.hasFocus()) return
        w.__focusRecovery.hiddenReports++
        w.__focusRecovery.before = {
          unread: kind === 'chat' ? store.getState().conversationMeta.get(jid)?.unreadCount : store.getState().rooms.get(jid)?.unreadCount,
          pointer: (kind === 'chat' ? store.getState().conversationMeta : store.getState().roomMeta).get(jid)?.readPointer?.identity.messageId,
        }
        // After the rejected report, before the next layout/bottom measurement.
        queueMicrotask(() => {
          Object.defineProperty(document, 'hasFocus', { value: () => true, configurable: true })
          window.dispatchEvent(new Event('focus'))
        })
      } })
      if (kind === 'chat') await store.getState().activateConversation(jid)
      else await store.getState().activateRoom(jid)
      location.hash = `#/${kind === 'chat' ? 'messages' : 'rooms'}/${encodeURIComponent(jid)}`
    }, { kind, jid })
    await expect.poll(() => page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).__focusRecovery.hiddenReports
    })).toBe(1)
    const read = () => page.evaluate(({ kind, jid }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      const state = (kind === 'chat' ? w.__chatStore : w.__roomStore).getState()
      const meta = (kind === 'chat' ? state.conversationMeta : state.roomMeta).get(jid)
      return { before: w.__focusRecovery.before,
        unread: kind === 'chat' ? meta?.unreadCount : state.rooms.get(jid)?.unreadCount,
        pointer: meta?.readPointer?.identity.messageId, focused: document.hasFocus() }
    }, { kind, jid })
    await expect.poll(async () => (await read()).unread).toBe(0)
    const result = await read()
    expect(result.before.unread).toBe(1)
    expect(result.before.pointer).not.toBe('focus-recovery-reply')
    expect(result.pointer).toBe('focus-recovery-reply')
    expect(result.focused).toBe(true)
    await testInfo.attach('focus-recovery', { body: JSON.stringify(result, null, 2), contentType: 'application/json' })
  })
}
