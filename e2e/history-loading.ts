import { test, expect, devices, type Locator } from '@playwright/test'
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
