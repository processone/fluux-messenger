import { test, expect, devices, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import type { cacheMigrationStore, chatStore, roomStore } from '@fluux/sdk'

/**
 * The history-loading announcement. The conversation header also mounts an
 * empty live region for the connection step, so only non-empty status regions
 * count here.
 */
const historyStatus = (main: Locator) => main.getByRole('status').filter({ hasText: /\S/ })

type DemoWindow = Window & {
  __chatStore: typeof chatStore
  __roomStore: typeof roomStore
  __cacheMigrationStore: typeof cacheMigrationStore
  __i18n: { changeLanguage(language: string): Promise<unknown> }
  __releaseHistoryRead?: () => void
  __historyOpening?: Promise<void>
  __setPlatformForTesting(host: { shell: 'mobile'; os: 'ios' }): void
}

for (const kind of ['chat', 'room'] as const) {
  test(`${kind}: local migration progress stays readable on desktop and mobile`, async ({ page }, testInfo) => {
    await bootDemo(page, '/demo.html?tutorial=false')
    await page.locator(`[data-nav="${kind === 'chat' ? 'messages' : 'rooms'}"]`).click()
    await page.evaluate(entity => {
      const w = window as unknown as DemoWindow
      if (entity === 'chat') w.__chatStore.setState({ activeConversationId: null, activationPending: true })
      else w.__roomStore.setState({ activeRoomJid: null, activationPending: true })
      w.__cacheMigrationStore.setState({ progress: { percent: null } })
    }, kind)
    const main = page.getByRole('main')
    await expect(historyStatus(main)).toHaveText('Updating local history…')
    await expect(main.getByRole('progressbar')).toHaveCount(0)
    await page.evaluate(() => {
      (window as unknown as DemoWindow).__cacheMigrationStore.setState({ progress: { percent: 45 } })
    })
    for (const width of [1106, 390]) {
      await page.setViewportSize({ width, height: 844 })
      const bar = main.getByRole('progressbar', { name: 'Updating local history…' })
      await expect(bar).toBeVisible()
      await expect(bar).toHaveAttribute('aria-valuenow', '45')
      await expect(main.getByText('45%')).toBeVisible()
      const bounds = await bar.boundingBox()
      expect(bounds!.x).toBeGreaterThanOrEqual(0)
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
      await page.screenshot({ path: testInfo.outputPath(`migration-${width}.png`) })
    }
    await page.evaluate(async () => {
      await (window as unknown as DemoWindow).__i18n.changeLanguage('fr')
    })
    await expect(historyStatus(main)).toHaveText('Mise à jour de l’historique local…')
    await expect(main.getByText(/45\s*%/)).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('migration-fr-mobile.png') })
    await page.setViewportSize({ width: 1106, height: 786 })
    await page.screenshot({ path: testInfo.outputPath('migration-fr-desktop.png') })
    await page.setViewportSize(devices['iPhone 13'].viewport)
    await page.evaluate(async () => {
      await (window as unknown as DemoWindow).__i18n.changeLanguage('en')
    })
    await page.evaluate(() => {
      (window as unknown as DemoWindow).__cacheMigrationStore.setState({ progress: null })
    })
    await expect(historyStatus(main)).toHaveText('Loading messages...')
    await expect(main.getByRole('progressbar')).toHaveCount(0)
    await main.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page.getByTestId('sidebar-pane')).toBeVisible()
  })
}

async function holdHistory(page: Page, kind: 'chat' | 'room') {
  // Hold the actual SDK activation at its cache boundary; retain the real
  // token cancellation, routing, store subscriptions and mobile layout.
  await page.evaluate((entity) => {
    const w = window as unknown as DemoWindow
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    if (entity === 'chat') {
      const read = w.__chatStore.getState().loadMessagesFromCache
      const activate = w.__chatStore.getState().activateConversation
      w.__chatStore.setState({
        loadMessagesFromCache: async (...args) => { await gate; return read(...args) },
        activateConversation: id => {
          const opening = activate(id)
          if (id) w.__historyOpening = opening
          return opening
        },
      })
      w.__releaseHistoryRead = () => { w.__chatStore.setState({ loadMessagesFromCache: read, activateConversation: activate }); release() }
    } else {
      const read = w.__roomStore.getState().loadMessagesFromCache
      const activate = w.__roomStore.getState().activateRoom
      w.__roomStore.setState({
        loadMessagesFromCache: async (...args) => { await gate; return read(...args) },
        activateRoom: id => {
          const opening = activate(id)
          if (id) w.__historyOpening = opening
          return opening
        },
      })
      w.__releaseHistoryRead = () => { w.__roomStore.setState({ loadMessagesFromCache: read, activateRoom: activate }); release() }
    }
  }, kind)
}

test.describe('desktop keyboard navigation', () => {
  test.use({ isMobile: false, hasTouch: false, userAgent: devices['Desktop Chrome'].userAgent })
  test('Alt+P can pin the visible room while the same room refreshes', async ({ page }) => {
    const jid = 'team@conference.fluux.chat'
    await page.setViewportSize({ width: 1280, height: 800 })
    await bootDemo(page, '/demo.html?tutorial=false')
    await page.locator('[data-nav="rooms"]').click()
    await page.locator(`[data-room-jid="${jid}"]`).click()
    await expect(page.locator(`[data-conversation-thread="${jid}"]`)).toBeVisible()
    await holdHistory(page, 'room')
    await page.evaluate(id => {
      const store = (window as unknown as DemoWindow).__roomStore
      void store.getState().activateRoom(id)
    }, jid)
    await page.keyboard.press('Alt+KeyP')
    const pin = page.locator(`[data-pin-jid="${jid}"]`)
    await expect(pin).toBeVisible()
    // A different pending target must not unpin the outgoing room or pin the next one.
    const start = new Date()
    await page.clock.install({ time: start })
    await page.clock.pauseAt(new Date(start.getTime() + 1000))
    await page.evaluate(() => {
      location.hash = '#/rooms/design%40conference.fluux.chat'
    })
    await expect(page.locator('main [inert] [data-conversation-thread]')).toBeVisible()
    await page.keyboard.press('Alt+KeyP')
    await expect(pin).toBeVisible()
    await expect(page.locator('[data-pin-jid]')).toHaveCount(1)
    await page.clock.resume()
    await page.evaluate(() => (window as unknown as DemoWindow).__releaseHistoryRead?.())
  })
})

for (const kind of ['chat', 'room'] as const) {
  for (const speed of ['fast', 'slow'] as const) {
    test(`${kind}: switching keeps the old draft inert during a ${speed} read`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 })
      const chat = kind === 'chat'
      const view = chat ? 'messages' : 'rooms'
      const first = chat ? 'james@fluux.chat' : 'team@conference.fluux.chat'
      const second = chat ? 'emma@fluux.chat' : 'design@conference.fluux.chat'
      const route = (id: string) => `#/${view}/${encodeURIComponent(id)}`
      await bootDemo(page, '/demo.html?tutorial=false')
      await page.locator(`[data-nav="${view}"]`).click()
      await page.getByTestId('sidebar-pane').getByText(chat ? 'James Chen' : 'Team Chat', { exact: true }).click()
      const main = page.locator('main.content-panel')
      const thread = (id: string) => main.locator(`[data-conversation-thread="${id}"]`)
      const editor = thread(first).locator('textarea, [contenteditable="true"]').last()
      await expect(editor).toBeVisible()
      await editor.fill('draft for first only')
      await holdHistory(page, kind)
      const start = new Date()
      await page.clock.install({ time: start })
      await page.clock.pauseAt(new Date(start.getTime() + 1000))
      await editor.focus()
      await expect(editor).toBeFocused()
      // Check the focus at the end of the commit, before a later paint can
      // clear it for us. WebKitGTK can keep the old editor active while inert.
      const retainedFocus = await editor.evaluate((el, hash) => new Promise<boolean>(resolve => {
        const observer = new MutationObserver(() => {
          if (!el.closest('[inert]')) return
          observer.disconnect()
          resolve(document.activeElement === el)
        })
        observer.observe(el.closest('main')!, { subtree: true, attributeFilter: ['inert'] })
        location.hash = hash
      }), route(second))
      expect(retainedFocus).toBe(false)
      expect(await thread(first).evaluate(el => !!el.closest('[inert]'))).toBe(true)
      await expect(main).not.toHaveAttribute('inert')
      await expect(thread(first)).toBeVisible()
      await expect(thread(second)).toHaveCount(0)
      const row = page.locator(`[${chat ? 'data-conv-id' : 'data-room-jid'}="${second}"]`)
      await expect(row).toHaveClass(/bg-fluux-sidebar-item-active/)
      expect(await editor.evaluate(el => { el.focus(); return document.activeElement === el })).toBe(false)
      await page.keyboard.press('Enter')
      // A queued submission can still target a form after it becomes inert.
      await editor.evaluate(el => el.closest('form')!.requestSubmit())
      await expect(thread(first).locator('[data-message-list]')).not.toContainText('draft for first only')
      await page.clock.runFor(149)
      await expect(thread(first)).toBeVisible()
      if (speed === 'slow') {
        await page.clock.runFor(1)
        await expect(thread(first)).toHaveCount(0)
        await expect(historyStatus(main)).toHaveText('Loading messages...')
        await expect(main).not.toHaveAttribute('inert')
      }
      await page.evaluate(async () => {
        const w = window as unknown as DemoWindow
        w.__releaseHistoryRead?.()
        await w.__historyOpening
      })
      await expect(thread(second)).toBeVisible()
      await expect(main).not.toHaveAttribute('inert')
      expect(await thread(second).evaluate(el => !!el.closest('[inert]'))).toBe(false)
      await page.clock.runFor(200)
      await expect(thread(second)).toBeVisible()
      await page.clock.resume()
      await expect(thread(second).locator('textarea, [contenteditable="true"]').last()).toBeEmpty()
      await page.evaluate(hash => { location.hash = hash }, route(first))
      await expect(editor).toBeVisible()
      await expect.poll(() => editor.evaluate(el => el instanceof HTMLTextAreaElement ? el.value : el.textContent)).toContain('draft for first only')
    })
  }
}

test.use({
  viewport: devices['iPhone 13'].viewport,
  userAgent: devices['iPhone 13'].userAgent,
  isMobile: true,
  hasTouch: true,
})

for (const kind of ['chat', 'room'] as const) {
  for (const action of ['button', 'browser', 'finish', 'tab', ...(kind === 'chat' ? ['swipe'] as const : [])] as const) {
    test(`${kind}: slow cache read handles ${action}`, async ({ page }, testInfo) => {
      await bootDemo(page, '/demo.html?tutorial=false')
      if (action === 'swipe') await page.evaluate(() => (window as unknown as DemoWindow).__setPlatformForTesting({ shell: 'mobile', os: 'ios' }))
      await page.locator(`[data-nav="${kind === 'chat' ? 'messages' : 'rooms'}"]`).click()
      const sidebar = page.getByTestId('sidebar-pane')
      await expect(sidebar).toBeVisible()

      await holdHistory(page, kind)

      await sidebar.getByText(kind === 'chat' ? 'Ava Martinez' : 'Team Chat', { exact: true }).click()
      const main = page.getByRole('main')
      await expect(historyStatus(main)).toHaveText('Loading messages...')
      await expect(sidebar).toBeHidden()
      await page.screenshot({ path: testInfo.outputPath('history-loading.png') })

      if (action === 'button') {
        const name = kind === 'chat' ? 'Back to conversations' : 'Back'
        await main.getByRole('button', { name, exact: true }).click()
      }
      if (action === 'swipe') {
        // FLM-1708: the reply can land after the reader starts dragging but before Back commits.
        await expect.poll(() => main.evaluate(pane => pane.style.transform)).toBe('')
        await main.evaluate(pane => {
          for (const [type, x] of [['touchstart', 8], ['touchmove', 150]] as const) {
            const event = new Event(type, { bubbles: true })
            Object.defineProperty(event, 'touches', { value: [{ identifier: 1, clientX: x, clientY: 120 }] })
            pane.dispatchEvent(event)
          }
        })
        await expect.poll(() => main.evaluate(pane => pane.style.transform)).toContain('142px')
        await page.evaluate(async () => {
          const w = window as unknown as DemoWindow
          w.__releaseHistoryRead?.()
          await w.__historyOpening
        })
        await expect(main.locator('[data-conversation-thread]')).toBeAttached()
        await main.evaluate(pane => {
          const event = new Event('touchend', { bubbles: true })
          Object.defineProperty(event, 'changedTouches', { value: [{ identifier: 1, clientX: 150, clientY: 120 }] })
          pane.dispatchEvent(event)
        })
        await expect(main).toBeHidden()
      }
      if (action === 'browser') await page.goBack()
      if (action === 'tab') {
        // The navigation rail shares the hidden sidebar on phones. A wider
        // viewport exposes it while the conversation is still loading.
        await page.setViewportSize({ width: 1024, height: 844 })
        await page.locator('[data-nav="contacts"]').click()
      }
      if (action !== 'finish') await expect(sidebar).toBeVisible()

      if (action !== 'swipe') await page.evaluate(async () => {
        const w = window as unknown as DemoWindow
        w.__releaseHistoryRead?.()
        await w.__historyOpening
      })
      await expect.poll(() => page.evaluate((entity) => {
        const w = window as unknown as DemoWindow
        const state = entity === 'chat' ? w.__chatStore.getState() : w.__roomStore.getState()
        return state.activationPending
      }, kind)).toBe(false)
      if (action === 'finish') {
        await expect(historyStatus(main)).toBeHidden()
        await expect(main.locator('[data-message-id]').first()).toBeVisible()
      } else {
        if (action === 'tab') await page.setViewportSize(devices['iPhone 13'].viewport)
        await expect(sidebar).toBeVisible()
        await expect(main).toBeHidden()
      }
    })
  }
}
