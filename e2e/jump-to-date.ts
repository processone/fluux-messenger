import { expect, test, type Page, type Locator } from '@playwright/test'
import type { chatStore } from '@fluux/sdk/stores'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { bootDemo } from './harness/demoBoot'
import { activateChat, navigateToStressRoom, settle, wheelUntil } from './harness/scrollHarness'

// Approved day-pill plan: exercise the real picker and timeline, with the existing
// disposable demo histories. These browser checks do not qualify native phone pickers.
type Kind = 'chat' | 'room'
test.use({ colorScheme: 'dark', timezoneId: 'Europe/Paris' })
const MESSAGE_DAY = '2026-03-02'
const HISTORY_DAY = '2026-03-01'
const ABSENT_DAY = '2024-02-29'
const thread = (page: Page) => page.locator('[data-conversation-thread]:not([inert])')
const actions = (page: Page) => thread(page).locator('[data-header-overflow-trigger]')
const list = (page: Page) => thread(page).locator('[data-message-list]')
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Jump to date', exact: true })
const separator = (page: Page) => thread(page).locator('[data-date-separator] [data-date-pill]').first()
const floating = (page: Page) => thread(page).locator('[data-floating-date] [data-date-pill]')

async function setup(page: Page, kind: Kind, virtualized = true) {
  await page.clock.setFixedTime(new Date('2026-03-02T00:30:00Z'))
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, `/demo.html?tutorial=false&virt=${virtualized ? 1 : 0}`)
  await page.evaluate(() => {
    const scope = window as unknown as { __demoClient: { stopAnimation(): void }; __toastStore: { setState(value: { toasts: never[] }): void } }
    scope.__demoClient.stopAnimation()
    scope.__toastStore.setState({ toasts: [] })
  })
  if (kind === 'chat') await activateChat(page, 'emma@fluux.chat')
  else await navigateToStressRoom(page, virtualized, 'team@conference.fluux.chat')
  await list(page).evaluate(el => { el.scrollTop = 0 })
  await settle(page)
  // Initial inactive-conversation notices can be queued during activation; dismiss them
  // after activation settles so a touch intended for the timeline cannot open another chat.
  await page.evaluate(() => (window as unknown as { __toastStore: { setState(value: { toasts: never[] }): void } }).__toastStore.setState({ toasts: [] }))
  await expect(page.locator('[data-toast-stack]')).toHaveCount(0)
}

async function shot(page: Page, name: string) {
  const folder = process.env.FLUUX_DATE_SHOTS
  if (!folder) return
  mkdirSync(folder, { recursive: true })
  await page.screenshot({ path: join(folder, `${name}.png`), animations: 'disabled' })
}

async function pickerReady(page: Page) {
  await expect(dialog(page)).toBeVisible()
  // Measure settled hit targets, not the panel's temporary enter-animation scale.
  await dialog(page).evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)) })
}

// Traverse the application's real zone route rather than directly focusing a pill.
async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 40; step++) {
    if (await target.evaluate(el => el === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  await expect(target).toBeFocused()
}

async function openMenu(page: Page) {
  await actions(page).click()
  await page.getByRole('menuitem', { name: 'Jump to date', exact: true })
    .or(page.getByRole('button', { name: 'Jump to date', exact: true })).click()
  await pickerReady(page)
}

async function showFloating(page: Page) {
  await list(page).evaluate(el => {
    el.scrollTop = Math.min(300, el.scrollHeight - el.clientHeight - 150)
    el.dispatchEvent(new Event('scroll'))
  })
  await expect(thread(page).locator('[data-floating-date]')).toHaveAttribute('aria-hidden', 'false')
  await settle(page)
}

const unreadChat = 'ava@fluux.chat'
const readThrough = 12
const firstUnreadId = `release-checklist-${readThrough + 1}`
const unreadLabel = (page: Page) => list(page).locator(`[data-message-id="${firstUnreadId}"] [data-new-message-marker]`).getByText('17 new messages', { exact: true })
const capsule = (page: Page) => floating(page).locator(':scope > span')

async function seedNarrowUnread(page: Page) {
  const total = 29
  await page.setViewportSize({ width: 430, height: 660 })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.clock.setFixedTime(new Date('2026-03-02T18:00:00Z'))
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, '/demo.html?tutorial=false&virt=1')
  await page.evaluate(({ chat, readThrough, total }) => {
    const { __demoClient: client, __chatStore: store } = window as unknown as {
      __demoClient: { stopAnimation(): void; emitSDK(event: string, payload: unknown): void }
      __chatStore: typeof chatStore
    }
    client.stopAnimation()
    for (let number = 1; number <= total; number++) {
      client.emitSDK('chat:message', {
        message: {
          type: 'chat', conversationId: chat, from: chat, id: `release-checklist-${number}`,
          body: `Release checklist ${String(number).padStart(3, '0')}: please review the staging notes before Friday.`,
          timestamp: new Date(Date.now() - (total - number) * 1000), isOutgoing: false,
        },
        isLiveArrival: number > readThrough,
      })
      if (number === readThrough) store.getState().advanceReadPointer(chat, { id: `release-checklist-${number}` })
    }
  }, { chat: unreadChat, readThrough, total })
}

async function dismissUnreadDemoToast(page: Page) {
  await page.evaluate(() => (window as unknown as { __toastStore: { setState(value: { toasts: never[] }): void } }).__toastStore.setState({ toasts: [] }))
  await expect(page.locator('[data-toast-stack]')).toHaveCount(0)
}

type Bounds = Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left'>
type UnreadFrame = {
  at: number
  scrollTop: number
  viewport: Bounds
  label: Bounds
  message: Bounds | null
  capsule: Bounds | null
  capsulePainted: boolean
}
type EntryCapture = Window & { stopUnreadFrames?: () => UnreadFrame[] }

async function captureUnreadEntry(page: Page) {
  await page.evaluate(id => {
    const frames: UnreadFrame[] = []
    let nextFrame = 0
    const bounds = (el: Element) => {
      const { top, right, bottom, left } = el.getBoundingClientRect()
      return { top, right, bottom, left }
    }
    const start = performance.now()
    const sample = (now: number) => {
      const row = document.querySelector(`[data-message-id="${id}"]`)
      const list = row?.closest('[data-message-list]')
      const label = row?.querySelector('[data-new-message-marker] span')
      const thread = list?.closest('[data-conversation-thread]:not([inert])')
      if (row && thread && list && label) {
        const viewport = bounds(list)
        const labelBounds = bounds(label)
        if (labelBounds.bottom > viewport.top && labelBounds.top < viewport.bottom) {
          const overlay = thread.querySelector('[data-floating-date]')
          const painted = overlay?.querySelector('[data-date-pill] > span')
          const message = row.querySelector('[data-message-body]')
          frames.push({
            at: Math.round(now - start), scrollTop: list.scrollTop, viewport, label: labelBounds,
            message: message ? bounds(message) : null,
            capsule: painted ? bounds(painted) : null,
            capsulePainted: !!overlay && !!painted && getComputedStyle(painted).visibility === 'visible' && Number(getComputedStyle(overlay).opacity) > 0,
          })
        }
      }
      nextFrame = requestAnimationFrame(sample)
    }
    nextFrame = requestAnimationFrame(sample)
    ;(window as EntryCapture).stopUnreadFrames = () => {
      cancelAnimationFrame(nextFrame)
      delete (window as EntryCapture).stopUnreadFrames
      return frames
    }
  }, firstUnreadId)
  return () => page.evaluate(() => (window as EntryCapture).stopUnreadFrames!())
}

function overlaps(a: Bounds | null, b: Bounds) {
  return !!a && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

function fullyInView(bounds: Bounds | null, viewport: Bounds) {
  return !!bounds && bounds.left >= viewport.left && bounds.right <= viewport.right &&
    bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
}

// FLM-1488: even the first visible divider frames give its label priority over the date.
test('narrow unread entry keeps its label clear and restores the date action while scrolling back', async ({ page, browserName }) => {
  await seedNarrowUnread(page)
  const stopCapture = await captureUnreadEntry(page)
  await page.locator(`[data-conv-id="${unreadChat}"]`).click()
  await page.mouse.move(2, 2)
  const label = unreadLabel(page)
  const message = list(page).locator(`[data-message-id="${firstUnreadId}"]`).getByText(/^Release checklist 013:/)
  const pill = floating(page)
  await expect(label).toBeInViewport({ ratio: 1 })
  await expect(message).toBeInViewport({ ratio: 1 })
  await settle(page)
  const frames = await stopCapture()
  await test.info().attach('unread-entry-frames', { body: JSON.stringify(frames), contentType: 'application/json' })
  const landing = frames.find(frame => fullyInView(frame.label, frame.viewport))
  expect(landing, 'the sampler must capture the divider fully in view').toBeDefined()
  expect(fullyInView(landing!.message, landing!.viewport), 'the first unread message must already be in view on the first fully visible divider frame').toBe(true)
  const intersectingFrames = frames.filter(frame => overlaps(frame.capsule, frame.label))
  expect(intersectingFrames.length, 'the fixture must land the label in the painted date slot').toBeGreaterThan(0)
  expect.soft(intersectingFrames.filter(frame => frame.capsulePainted).length, 'no entry frame may paint the date capsule over the unread label').toBe(0)
  await dismissUnreadDemoToast(page)
  const entry = { label: (await label.boundingBox())!, message: (await message.boundingBox())! }
  await shot(page, `${browserName}-unread-entry`)

  const entryCapsule = (await capsule(page).boundingBox())!
  const capsuleBottom = entryCapsule.y + entryCapsule.height
  await list(page).hover()
  // Leave room for the virtual list's last row-height correction after the wheel movement.
  await wheelUntil(page, -120, async () => (await label.boundingBox())?.y ?? -Infinity,
    y => y >= capsuleBottom + 24,
    { positionPointer: false, message: 'scrolling back did not clear the unread label from the date slot' })
  await page.mouse.move(2, 2)
  await expect(pill).toBeVisible()
  await expect(label).toBeInViewport({ ratio: 1 })
  await settle(page)
  const clear = { label: (await label.boundingBox())!, capsule: (await capsule(page).boundingBox())! }
  expect(clear.label.y).toBeGreaterThan(clear.capsule.y + clear.capsule.height)
  await shot(page, `${browserName}-unread-clear`)
  await pill.click()
  await pickerReady(page)
  await shot(page, `${browserName}-unread-picker`)
  await test.info().attach('unread-date-geometry', { body: JSON.stringify({ entry, clear, pickerOpened: true }), contentType: 'application/json' })
})

test.describe('narrow unread divider on touch', () => {
  test.use({ hasTouch: true, isMobile: true })

  // FLM-1488: row reflow changes the collision at fixed scroll; transparent tap padding does not.
  test('fixed-scroll reflow keeps the 44 px date action when only tap padding overlaps', async ({ page, browserName }) => {
    await seedNarrowUnread(page)
    await page.locator(`[data-conv-id="${unreadChat}"]`).tap()
    const label = unreadLabel(page)
    const pill = floating(page)
    await expect(label).toBeInViewport({ ratio: 1 })
    await expect(capsule(page)).toBeAttached()
    await settle(page)
    await dismissUnreadDemoToast(page)

    const previousBody = list(page).locator(`[data-message-id="release-checklist-${readThrough}"] [data-msg-text]`)
    await previousBody.evaluate(el => {
      // Isolate the virtual row commit from the browser's separate scroll anchoring policy.
      el.closest<HTMLElement>('[data-message-list]')!.style.overflowAnchor = 'none'
    })
    const geometry = async () => ({
      scrollTop: await list(page).evaluate(el => el.scrollTop),
      label: (await label.boundingBox())!, capsule: (await capsule(page).boundingBox())!, button: (await pill.boundingBox())!,
    })
    // Leave the preceding row partly in view rather than growing it at the unread anchor.
    const entryScroll = await list(page).evaluate(el => {
      const entry = el.scrollTop
      el.scrollTop -= 6
      return entry
    })
    await settle(page)
    const covered = await geometry()
    expect(covered.scrollTop).toBeLessThan(entryScroll)
    const capsuleBottom = covered.capsule.y + covered.capsule.height
    const buttonBottom = covered.button.y + covered.button.height
    expect(covered.label.y).toBeLessThan(capsuleBottom)
    expect(covered.label.y + covered.label.height).toBeGreaterThan(covered.capsule.y)
    expect(covered.button.height).toBeGreaterThanOrEqual(44)
    await shot(page, `${browserName}-unread-touch-covered`)
    await expect(pill).toBeHidden()

    const extra = Math.round((capsuleBottom + buttonBottom) / 2 - covered.label.y)
    const reflow = (padding: number) => previousBody.evaluate((el, px) => { (el as HTMLElement).style.paddingBottom = `${px}px` }, padding)
    await reflow(extra)
    await expect.poll(async () => (await label.boundingBox())?.y ?? 0).toBeGreaterThan(capsuleBottom)
    await settle(page)
    const paddingOnly = await geometry()
    expect(paddingOnly.scrollTop).toBe(covered.scrollTop)
    expect(paddingOnly.label.y).toBeGreaterThan(capsuleBottom)
    expect(paddingOnly.label.y).toBeLessThan(buttonBottom)
    await expect(pill).toBeVisible()
    await shot(page, `${browserName}-unread-touch-padding`)

    await reflow(0)
    await expect.poll(async () => (await label.boundingBox())?.y ?? Infinity).toBeLessThan(capsuleBottom)
    await expect(pill).toBeHidden()
    const coveredAgain = await geometry()
    expect(coveredAgain.scrollTop).toBe(covered.scrollTop)

    await reflow(extra)
    await expect(pill).toBeVisible()
    await page.touchscreen.tap(paddingOnly.button.x + paddingOnly.button.width / 2, paddingOnly.button.y + 2)
    await pickerReady(page)
    await shot(page, `${browserName}-unread-touch-picker`)
    await test.info().attach('unread-touch-reflow', { body: JSON.stringify({ covered, paddingOnly, coveredAgain, pickerOpened: true }), contentType: 'application/json' })
  })
})

for (const kind of ['chat', 'room'] as const) {
  test(`${kind}: separator, floating pill and menu keep their date and keyboard focus`, async ({ page, browserName }) => {
    await setup(page, kind)
    const top = await list(page).evaluate(el => el.scrollTop)
    await tabTo(page, separator(page))
    await expect(separator(page)).toHaveAttribute('aria-haspopup', 'dialog')
    await expect(separator(page).locator('svg')).toHaveAttribute('aria-hidden', 'true')
    await shot(page, `after-${browserName}-${kind}-separator`)
    await page.keyboard.press('Enter')
    await expect(dialog(page).getByLabel('Date', { exact: true })).toHaveValue(HISTORY_DAY)
    await expect(dialog(page).getByLabel('Date', { exact: true })).toBeFocused()
    // Native date inputs have internal segments; the trap still treats the input as one tab stop.
    await page.keyboard.press('Shift+Tab')
    await expect(dialog(page).getByRole('button', { name: 'A year ago', exact: true })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(dialog(page).getByLabel('Date', { exact: true })).toBeFocused()
    await shot(page, `after-${browserName}-${kind}-picker`)
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
    await expect(separator(page)).toBeFocused()
    expect(await list(page).evaluate(el => el.scrollTop)).toBe(top)

    // Today's first message is known from the demo fixture; park just inside it,
    // not on its separator, so the floating opener has a different day.
    await list(page).evaluate((el, id) => {
      const row = el.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top + 4
      el.dispatchEvent(new Event('scroll'))
    }, kind === 'chat' ? 'demo-emma-1' : 'demo-room-5')
    await expect(thread(page).locator('[data-floating-date]')).toHaveAttribute('aria-hidden', 'false')
    await settle(page)
    const label = await floating(page).getAttribute('aria-label')
    await tabTo(page, floating(page))
    await shot(page, `after-${browserName}-${kind}-floating`)
    await page.clock.setFixedTime(new Date('2026-03-03T00:30:00Z'))
    await page.keyboard.press('Space')
    await expect(dialog(page)).toBeVisible()
    expect(label).toContain('Jump to date')
    await expect(dialog(page).getByLabel('Date', { exact: true })).toHaveValue(MESSAGE_DAY)
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
    await expect(floating(page)).toBeFocused()
    // The menu uses the new today, not either pill's historical day.
    await tabTo(page, actions(page))
    await page.keyboard.press('Space')
    await tabTo(page, page.getByRole('menuitem', { name: 'Jump to date', exact: true }))
    await page.keyboard.press('Enter')
    await pickerReady(page)
    await expect(dialog(page).getByLabel('Date', { exact: true })).toHaveValue('2026-03-03')
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
    await expect(actions(page)).toBeFocused()
  })

  test(`${kind}: disappearing pills leave focus on conversation actions`, async ({ page }) => {
    await setup(page, kind)
    await separator(page).click()
    await expect(dialog(page)).toBeVisible()
    await list(page).evaluate(el => { el.scrollTop = 300; el.dispatchEvent(new Event('scroll')) })
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
    await expect(actions(page)).toBeFocused()

    await showFloating(page)
    await floating(page).focus()
    await list(page).evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')) })
    const overlay = thread(page).locator('[data-floating-date]')
    await expect(overlay).toHaveAttribute('aria-hidden', 'true')
    await expect(overlay).toHaveAttribute('inert')
    await expect(actions(page)).toBeFocused()
    await expect(floating(page)).toHaveAttribute('tabindex', '-1')
    // With no visible date pill, the existing menu still opens the same picker.
    await openMenu(page)
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
    await expect(actions(page)).toBeFocused()
  })

  test(`${kind}: Tab enters the conversation when the sidebar is hidden`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await setup(page, kind)
    await thread(page).getByRole('button', { name: kind === 'chat' ? 'Back to conversations' : 'Back to rooms', exact: true }).focus()
    await page.keyboard.press('Tab')
    await expect(actions(page)).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(thread(page).locator('[data-date-focus-target]')).toBeFocused()
    await tabTo(page, separator(page))
    await page.keyboard.press('Enter')
    await expect(dialog(page)).toBeVisible()
  })

  test(`${kind}: touch controls fit 320 and 390 pixel screens`, async ({ browser, browserName }) => {
    for (const width of [320, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true, colorScheme: 'dark', timezoneId: 'Europe/Paris' })
      try {
        const page = await context.newPage()
        await setup(page, kind)
        const pillBox = (await separator(page).boundingBox())!
        expect(pillBox.width).toBeGreaterThanOrEqual(44)
        expect(pillBox.height).toBeGreaterThanOrEqual(44)
        const row = (await separator(page).locator('..').boundingBox())!
        // Only the compact target is interactive, not the full-width date row.
        expect(pillBox.width).toBeLessThan(row.width)
        await list(page).evaluate(el => {
          el.addEventListener('touchstart', () => { (el as HTMLElement).dataset.outsideTouch = 'true' }, { once: true, passive: true })
        })
        await page.touchscreen.tap(row.x + 4, pillBox.y + pillBox.height / 2)
        await expect(list(page)).toHaveAttribute('data-outside-touch', 'true')
        await expect(dialog(page)).toHaveCount(0)
        if (browserName === 'chromium') {
          const session = await context.newCDPSession(page)
          try {
            const scroller = (await list(page).boundingBox())!
            const x = row.x + 4
            const y = scroller.y + scroller.height * 0.75
            await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
            for (let step = 1; step <= 12; step++) {
              await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - step * 12 }] })
              await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
            }
            await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            await expect.poll(() => list(page).evaluate(el => el.scrollTop)).toBeGreaterThan(0)
          } finally { await session.detach() }
          await list(page).evaluate(el => { el.scrollTop = 0 })
          await settle(page)
        }
        await separator(page).tap()
        await pickerReady(page)
        const controls = dialog(page).locator('input, button')
        for (const control of await controls.all()) {
          const box = (await control.boundingBox())!
          expect(box.height).toBeGreaterThanOrEqual(44)
          expect(box.width).toBeGreaterThanOrEqual(44)
          expect(box.x).toBeGreaterThanOrEqual(0)
          expect(box.x + box.width).toBeLessThanOrEqual(width)
          expect(box.y).toBeGreaterThanOrEqual(0)
          expect(box.y + box.height).toBeLessThanOrEqual(844)
        }
        await shot(page, `after-${browserName}-${kind}-touch-${width}-picker`)
        await dialog(page).getByRole('button', { name: 'Close', exact: true }).tap()
        await expect(dialog(page)).toHaveCount(0)
        await expect(separator(page)).toBeFocused()
        await list(page).evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')) })
        await openMenu(page)
        await dialog(page).getByRole('button', { name: 'Close', exact: true }).tap()
        await expect(dialog(page)).toHaveCount(0)
      } finally { await context.close() }
    }
  })

  test(`${kind}: archive errors are announced and a pending dialog does not focus the next conversation`, async ({ page }) => {
    await setup(page, kind)
    // Only the disposable demo archive boundary is held; the real picker, lookup and close guard run.
    await page.evaluate(kind => {
      const scope = window as unknown as { __demoClient: { messages: Record<string, (options: Record<string, unknown>) => Promise<unknown>> }; __dateOriginalArchive?: (options: Record<string, unknown>) => Promise<unknown> }
      const method = kind === 'chat' ? 'queryMAM' : 'queryRoomMAM'
      const original = scope.__demoClient.messages[method].bind(scope.__demoClient.messages)
      scope.__dateOriginalArchive = original
      scope.__demoClient.messages[method] = options => options.dateLookup
        ? Promise.reject(new Error('Archive unavailable in isolated demo check')) : original(options)
    }, kind)
    await openMenu(page)
    const absentDay = ABSENT_DAY
    await dialog(page).getByLabel('Date', { exact: true }).fill(absentDay)
    await dialog(page).getByRole('button', { name: 'Go', exact: true }).click()
    await expect(dialog(page).getByRole('alert')).toHaveText('Could not reach the message archive. Try again once you are online.')
    expect(await dialog(page).ariaSnapshot()).toContain('alert: Could not reach the message archive')
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)

    await page.evaluate(kind => {
      const scope = window as unknown as {
        __demoClient: { messages: Record<string, (options: Record<string, unknown>) => Promise<unknown>> }
        __dateRelease?: () => void
        __datePending?: boolean
        __dateActionsFocused: number
        __dateOriginalArchive: (options: Record<string, unknown>) => Promise<unknown>
        __dateArchivePending: number
      }
      const method = kind === 'chat' ? 'queryMAM' : 'queryRoomMAM'
      const original = scope.__dateOriginalArchive
      scope.__dateArchivePending = 0
      const read = (options: Record<string, unknown>) => {
        scope.__dateArchivePending++
        return original(options).finally(() => { scope.__dateArchivePending-- })
      }
      let hold = true
      scope.__demoClient.messages[method] = options => {
        if (!options.dateLookup) return original(options)
        if (!hold) return read(options)
        hold = false
        scope.__datePending = true
        return new Promise((resolve, reject) => { scope.__dateRelease = () => { void read(options).then(resolve, reject) } })
      }
      scope.__dateActionsFocused = 0
      document.addEventListener('focusin', event => {
        if (event.target instanceof HTMLElement && event.target.hasAttribute('data-header-overflow-trigger')) scope.__dateActionsFocused++
      })
    }, kind)
    await openMenu(page)
    await dialog(page).getByLabel('Date', { exact: true }).fill(absentDay)
    await dialog(page).getByRole('button', { name: 'Go', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { __datePending?: boolean }).__datePending)
    // Ignore focus events from opening the menu: only the conversation switch is under test.
    await page.evaluate(() => { (window as unknown as { __dateActionsFocused: number }).__dateActionsFocused = 0 })
    if (kind === 'chat') await activateChat(page, 'james@fluux.chat')
    else {
      const next = await page.evaluate(() => (window as unknown as { __roomStore: { getState(): { joinedRooms(): { jid: string }[] } } }).__roomStore.getState().joinedRooms().find(room => room.jid !== 'team@conference.fluux.chat')!.jid)
      await navigateToStressRoom(page, true, next)
    }
    await expect(dialog(page)).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __dateActionsFocused: number }).__dateActionsFocused)).toBe(0)
    const composer = thread(page).locator('.message-input')
    await composer.focus()
    await settle(page)
    const before = await list(page).evaluate(el => ({ scroll: el.scrollTop, rows: [...el.querySelectorAll<HTMLElement>('[data-message-row-id]')].map(row => row.dataset.messageRowId), selected: el.querySelector<HTMLElement>('.message-highlight')?.dataset.messageId }))
    await page.evaluate(() => (window as unknown as { __dateRelease: () => void }).__dateRelease())
    await page.waitForFunction(() => (window as unknown as { __dateArchivePending: number }).__dateArchivePending === 0)
    await settle(page)
    await expect(composer).toBeFocused()
    expect(await list(page).evaluate(el => ({ scroll: el.scrollTop, rows: [...el.querySelectorAll<HTMLElement>('[data-message-row-id]')].map(row => row.dataset.messageRowId), selected: el.querySelector<HTMLElement>('.message-highlight')?.dataset.messageId }))).toEqual(before)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })

  for (const route of ['pill', 'menu'] as const) {
    test(`${kind}: stacked cancellation returns to its ${route} opener`, async ({ page }) => {
      await setup(page, kind)
      const top = await list(page).evaluate(el => el.scrollTop)
      if (route === 'pill') { await separator(page).click(); await pickerReady(page) }
      else await openMenu(page)
      // Keep both keydowns in one browser task so the foreground opens within the exit window.
      const connected = await page.evaluate(isMac => {
        const input = document.querySelector<HTMLInputElement>('#jump-to-date')!
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: !isMac, metaKey: isMac, bubbles: true }))
        return input.isConnected
      }, process.platform === 'darwin')
      expect(connected).toBe(true)
      await expect(page.getByPlaceholder('Go to...', { exact: true })).toBeFocused()
      await expect(dialog(page)).toHaveCount(0)
      await expect(page.getByPlaceholder('Go to...', { exact: true })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(route === 'pill' ? separator(page) : actions(page)).toBeFocused()
      expect(await list(page).evaluate(el => el.scrollTop)).toBe(top)
    })
  }

  for (const outcome of ['cancel', 'foreground'] as const) {
    test(`${kind}: pending lookup retains focus and respects ${outcome}`, async ({ page }) => {
      await setup(page, kind)
      // Delay the demo archive, then release its real answer rather than inventing a landing row.
      await page.evaluate(kind => {
        const scope = window as unknown as {
          __demoClient: { messages: Record<string, (options: Record<string, unknown>) => Promise<unknown>> }
          __dateRelease: () => void
          __datePending: boolean
          __dateRequests: number
        }
        const method = kind === 'chat' ? 'queryMAM' : 'queryRoomMAM'
        const original = scope.__demoClient.messages[method].bind(scope.__demoClient.messages)
        let hold = true
        scope.__dateRequests = 0
        scope.__demoClient.messages[method] = options => {
          if (!options.dateLookup) return original(options)
          scope.__dateRequests++
          if (!hold) return original(options)
          hold = false
          scope.__datePending = true
          return new Promise((resolve, reject) => { scope.__dateRelease = () => { void original(options).then(resolve, reject) } })
        }
      }, kind)
      await openMenu(page)
      const input = dialog(page).getByLabel('Date', { exact: true })
      await input.fill(ABSENT_DAY)
      await input.press('Enter')
      await page.waitForFunction(() => (window as unknown as { __datePending: boolean }).__datePending)
      await expect(input).toBeFocused()
      await page.keyboard.press('Tab')
      const go = dialog(page).getByRole('button', { name: 'Searching...', exact: true })
      await expect(go).toBeFocused()
      await page.keyboard.press('Enter')
      expect(await page.evaluate(() => (window as unknown as { __dateRequests: number }).__dateRequests)).toBe(1)
      const top = await list(page).evaluate(el => el.scrollTop)
      if (outcome === 'cancel') await page.keyboard.press('Escape')
      else {
        await page.keyboard.press('ControlOrMeta+k')
        await expect(page.getByPlaceholder('Go to...', { exact: true })).toBeFocused()
      }
      await page.evaluate(() => (window as unknown as { __dateRelease: () => void }).__dateRelease())
      await expect(dialog(page)).toHaveCount(0)
      if (outcome === 'cancel') {
        await expect(actions(page)).toBeFocused()
        expect(await list(page).evaluate(el => el.scrollTop)).toBe(top)
      } else {
        await expect(page.getByPlaceholder('Go to...', { exact: true })).toBeFocused()
        await settle(page)
        const landedScroll = await list(page).evaluate(el => el.scrollTop)
        await page.keyboard.press('Escape')
        await expect(page.getByRole('dialog')).toHaveCount(0)
        await expect(thread(page).locator('[data-date-focus-target]')).toBeFocused()
        expect(await list(page).evaluate(el => el.scrollTop)).toBe(landedScroll)
      }
    })
  }

  test(`${kind}: larger text preserves the reader and completed jumps focus messages`, async ({ page }) => {
    await setup(page, kind)
    await showFloating(page)
    if (kind === 'room') {
      // A settled scrollport can still have an old slot for the quote just above the reader.
      await expect.poll(() => list(page).evaluate(el => {
        const reply = el.querySelector('.message-row[data-message-id="demo-room-3"]')
        const quote = reply?.querySelector('.reply-quote-card')
        if (!quote?.getBoundingClientRect().height) return 'Reply quote is not laid out'
        const row = quote.closest<HTMLElement>('[data-index]')
        const next = row?.nextElementSibling
        if (!row || !(next instanceof HTMLElement) || Number(next.dataset.index) !== Number(row.dataset.index) + 1) {
          return 'Adjacent virtual rows are not mounted'
        }
        const slot = parseFloat(next.style.top) - parseFloat(row.style.top)
        const height = row.getBoundingClientRect().height
        return { slot, height, measured: Math.abs(slot - height) < 0.5 }
      }), { message: 'Room reply demo-room-3 must occupy its measured quote height before the anchor baseline' })
        .toMatchObject({ measured: true })
    }
    const anchor = await list(page).evaluate(el => {
      const bounds = el.getBoundingClientRect()
      const row = [...el.querySelectorAll<HTMLElement>('[data-message-id]')].find(row => row.getBoundingClientRect().top >= bounds.top)
      return { id: row!.dataset.messageId!, top: row!.getBoundingClientRect().top }
    })
    const dateRow = thread(page).locator('[data-date-separator]').first()
    const dateHeight = (await dateRow.boundingBox())!.height
    await page.addStyleTag({ content: '[data-date-pill] { font-size: 200%; line-height: 1.5 } [data-date-pill] > span { font-size: inherit; line-height: inherit; white-space: normal }' })
    await settle(page)
    expect((await dateRow.boundingBox())!.height).toBeGreaterThan(dateHeight)
    const currentTop = await page.locator(`[data-message-id="${anchor.id}"]`).first().evaluate(el => el.getBoundingClientRect().top)
    expect(Math.abs(currentTop - anchor.top)).toBeLessThanOrEqual(2)
    await openMenu(page)
    const input = dialog(page).getByLabel('Date', { exact: true })
    await input.fill(MESSAGE_DAY)
    await page.evaluate(() => {
      const target = document.querySelector<HTMLElement>('[data-conversation-thread]:not([inert]) [data-date-focus-target]')!
      const focus = target.focus.bind(target)
      target.focus = options => {
        const scroller = target.querySelector('[data-message-list]')!
        const before = scroller.scrollTop
        focus(options)
        ;(window as unknown as { __dateFocusScroll: { before: number; after: number } }).__dateFocusScroll = { before, after: scroller.scrollTop }
      }
    })
    // At 01:30 Paris time, Emma's first current-day message is 45 minutes old;
    // the team's first current-day message is its 1.5-hour-old deployment report.
    const expectedId = kind === 'chat' ? 'demo-emma-1' : 'demo-room-5'
    const landed = list(page).locator(`[data-message-row-id][data-message-id="${expectedId}"]`)
    await dialog(page).getByRole('button', { name: 'Go', exact: true }).click()
    await expect(dialog(page)).toHaveCount(0)
    await expect(landed).toHaveClass(/message-highlight/)
    await expect(thread(page).locator('[data-date-focus-target]')).toBeFocused()
    await settle(page)
    const focusScroll = await page.evaluate(() => (window as unknown as { __dateFocusScroll: { before: number; after: number } }).__dateFocusScroll)
    expect(focusScroll.after).toBe(focusScroll.before)
    await expect(landed).toBeVisible()
    const bounds = (await list(page).boundingBox())!
    const row = (await landed.boundingBox())!
    expect(row.y).toBeGreaterThanOrEqual(bounds.y)
    expect(row.y).toBeLessThan(bounds.y + bounds.height)
  })
}

function readFindCoverage(target: Locator) {
  return target.evaluate(element => {
    const bounds = (element: Element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect()
      return { left, right, top, bottom }
    }
    const pill = bounds(element)
    const bar = bounds(element.closest('[data-conversation-thread]')!.querySelector('[data-find-on-page-bar]')!)
    return {
      covered: pill.right > pill.left && pill.bottom > pill.top &&
        bar.left <= pill.left && bar.right >= pill.right && bar.top <= pill.top && bar.bottom >= pill.bottom,
      pill, bar,
    }
  })
}

// Find keeps its front layer; only day controls completely covered by it leave the keyboard route.
for (const kind of ['chat', 'room'] as const) {
  for (const width of [320, 390]) {
    test(`${kind}: Find excludes covered day pills at ${width}px and preserves the menu fallback`, async ({ page, browserName }) => {
      await setup(page, kind)
      await showFloating(page)
      await page.keyboard.press('ControlOrMeta+f')
      const find = thread(page).locator('[data-find-on-page-bar]')
      await expect(find).toBeVisible()
      await floating(page).click()
      await expect(dialog(page).getByLabel('Date', { exact: true })).toBeFocused()
      await page.setViewportSize({ width, height: 844 })
      await settle(page)
      const floatingCoverage = await readFindCoverage(floating(page))
      expect(floatingCoverage.covered).toBe(true)
      const floatingName = (await floating(page).getAttribute('aria-label'))!
      await page.keyboard.press('Escape')
      await expect(dialog(page)).toHaveCount(0)
      await shot(page, `find-${browserName}-${kind}-${width}-covered`)
      await expect(actions(page)).toBeFocused()
      await expect(floating(page)).not.toBeVisible()
      await expect(thread(page).getByRole('button', { name: floatingName, exact: true }).and(floating(page))).toHaveCount(0)
      const inline = thread(page).locator(`[data-date-separator="${HISTORY_DAY}"] [data-date-pill]`)
      // Late row measurements after a resize can move a scripted offset.
      // Wheel input gives the reader control; center the pill from the settled geometry.
      const start = await readFindCoverage(inline)
      await list(page).hover()
      await page.mouse.wheel(0, Math.round(start.pill.top - start.bar.top))
      await page.mouse.move(2, 2)
      await settle(page)
      const scroll = await inline.evaluate(element => {
        const scroller = element.closest('[data-message-list]')!
        const bar = element.closest('[data-conversation-thread]')!.querySelector('[data-find-on-page-bar]')!.getBoundingClientRect()
        const pill = element.getBoundingClientRect()
        const from = scroller.scrollTop
        const target = Math.round(from + (pill.top + pill.bottom - bar.top - bar.bottom) / 2)
        scroller.scrollTop = target
        return { from, target }
      })
      await settle(page)
      const inlineCoverage = await readFindCoverage(inline)
      const settledScroll = await list(page).evaluate(element => element.scrollTop)
      await test.info().attach('find-covered-date-controls', {
        body: JSON.stringify({ kind, width, floatingCoverage, floatingName, start, scroll, settledScroll, inlineCoverage }),
        contentType: 'application/json',
      })
      expect(inlineCoverage.covered, 'the settled inline pill must fit fully behind Find').toBe(true)
      const separatorName = (await inline.getAttribute('aria-label'))!
      await expect(inline).not.toBeVisible()
      await expect(thread(page).getByRole('button', { name: separatorName, exact: true }).and(inline)).toHaveCount(0)
      await page.keyboard.press('Tab')
      await page.keyboard.press('Tab')
      await expect(inline).not.toBeFocused()
      await shot(page, `find-${browserName}-${kind}-${width}-inline-covered`)
      await openMenu(page)
      await page.keyboard.press('Escape')
      await expect(dialog(page)).toHaveCount(0)
      await expect(actions(page)).toBeFocused()
      await find.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
      await expect(find).toHaveCount(0)
      await expect(inline).toBeVisible()
      await tabTo(page, inline)
      await page.keyboard.press('Enter')
      await expect(dialog(page)).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(dialog(page)).toHaveCount(0)
      await expect(inline).toBeFocused()
      await shot(page, `find-${browserName}-${kind}-${width}-inline-restored`)
    })
  }
}

// Reader text spacing can move a separator without changing the pill or the viewport.
for (const kind of ['chat', 'room'] as const) {
  for (const virtualized of [true, false]) {
    for (const direction of ['reveal', 'cover'] as const) {
      test(`${kind}: Find ${direction}s a separator after fixed-scroll reflow in the ${virtualized ? 'virtual' : 'plain'} list`, async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 })
        await setup(page, kind, virtualized)
        // Enter keyboard traversal before positioning the row for the focus hold.
        if (!virtualized) await page.keyboard.press('Tab')
        await page.keyboard.press('ControlOrMeta+f')
        // Larger Find text leaves part of the preceding message visible, so that
        // message's reflow moves the separator rather than an offscreen anchor.
        await page.addStyleTag({ content: '[data-find-on-page-bar] input { font-size: 200%; line-height: 1.5 }' })
        const pill = thread(page).locator(`[data-date-separator="${MESSAGE_DAY}"] [data-date-pill]`)
        await expect(pill).toBeAttached()
        const rowId = await pill.evaluate(element => {
          const scroller = element.closest<HTMLElement>('[data-message-list]')!
          // This fixture isolates coverage from the browser's independent anchor policy.
          scroller.style.overflowAnchor = 'none'
          const row = [...scroller.querySelectorAll<HTMLElement>('[data-message-row-id]')]
            .filter(candidate => candidate.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1)!
          return row.dataset.messageRowId!
        })
        const escapedRowId = await page.evaluate(value => CSS.escape(value), rowId)
        const row = list(page).locator(`[data-message-row-id="${escapedRowId}"]`)
        const text = row.locator('[data-msg-text]')
        const body = await text.count() ? text : row.getByTitle('Scroll to original poll', { exact: true })
        const originalSpacing = await body.evaluate(element => (element as HTMLElement).style.lineHeight)
        if (direction === 'cover') await body.evaluate(element => { (element as HTMLElement).style.lineHeight = '1.75' })
        await settle(page)
        const target = direction === 'reveal' ? -1 : 1
        const offsetError = (pillBottom: number, findBottom: number) => Math.abs(pillBottom - findBottom - target)
        // A late virtual row measurement can move a pill that already looks aligned.
        // Settle even on that path before accepting the starting offset.
        await expect.poll(async () => {
          await pill.evaluate((element, offset) => {
            const scroller = element.closest<HTMLElement>('[data-message-list]')!
            const bar = element.closest('[data-conversation-thread]')!.querySelector('[data-find-on-page-bar]')!
            const delta = element.getBoundingClientRect().bottom - bar.getBoundingClientRect().bottom - offset
            if (Math.abs(delta) >= 1) scroller.scrollTop += delta
          }, target)
          await settle(page)
          const { pill: bounds, bar } = await readFindCoverage(pill)
          return offsetError(bounds.bottom, bar.bottom)
        }, {
          // Allow two 10-second settles plus compositor frames on slow WebKit.
          timeout: 30_000,
          message: 'the settled pill must start one pixel from the Find edge',
        }).toBeLessThan(1)
        if (!virtualized) {
          // An existing toolbar focus hold keeps this row's top, not a later reading anchor.
          await row.getByRole('button', { name: 'More options', exact: true }).evaluate(element => (element as HTMLElement).focus({ preventScroll: true }))
          await expect(list(page)).toHaveAttribute('data-message-interaction', rowId)
          await settle(page)
        }
        const read = async () => pill.evaluate((element, previousId) => {
          const scroller = element.closest<HTMLElement>('[data-message-list]')!
          const previous = [...scroller.querySelectorAll<HTMLElement>('[data-message-row-id]')].find(row => row.dataset.messageRowId === previousId)!
          const bar = element.closest('[data-conversation-thread]')!.querySelector('[data-find-on-page-bar]')!
          return { scroll: scroller.scrollTop, pill: element.getBoundingClientRect().toJSON(), previous: previous.getBoundingClientRect().toJSON(), viewport: scroller.getBoundingClientRect().toJSON(), find: bar.getBoundingClientRect().toJSON(), hidden: element.hasAttribute('data-find-covered') }
        }, rowId)
        if (direction === 'reveal') await expect(pill).not.toBeVisible()
        else await expect(pill).toBeVisible()
        const before = await read()
        expect(before.previous.bottom).toBeGreaterThan(before.viewport.top)
        expect(offsetError(before.pill.bottom, before.find.bottom), 'the pill must still be aligned before reflow').toBeLessThan(1)
        await body.evaluate((element, value) => { (element as HTMLElement).style.lineHeight = value }, direction === 'reveal' ? '1.75' : originalSpacing)
        await settle(page)
        const changed = await read()
        expect(changed.scroll).toBe(before.scroll)
        expect(changed.pill.height).toBe(before.pill.height)
        expect(changed.find).toEqual(before.find)
        if (direction === 'reveal') {
          expect(changed.previous.height).toBeGreaterThan(before.previous.height)
          expect(changed.pill.top).toBeGreaterThan(before.pill.top)
        } else {
          expect(changed.previous.height).toBeLessThan(before.previous.height)
          expect(changed.pill.top).toBeLessThan(before.pill.top)
        }
        await test.info().attach('find-row-reflow', { body: JSON.stringify({ kind, virtualized, direction, rowId, originalSpacing, before, changed }), contentType: 'application/json' })
        if (direction === 'reveal') {
          await expect(pill).toBeVisible()
          await expect(pill).not.toHaveAttribute('inert')
        } else {
          await expect(pill).not.toBeVisible()
          await expect(pill).toHaveAttribute('inert')
          await expect(pill).toHaveAttribute('aria-hidden', 'true')
        }
        const name = (await pill.getAttribute('aria-label'))!
        await expect(thread(page).getByRole('button', { name, exact: true }).and(pill)).toHaveCount(direction === 'reveal' ? 1 : 0)
      })
    }
  }
}
