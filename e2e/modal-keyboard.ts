import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { bootDemo } from './harness/demoBoot'

// A real software keyboard needs the iOS simulator. This exercises the layout
// response to the same VisualViewport events in both browser engines.
for (const form of ['join', 'members']) {
  for (const height of [400, 230]) {
    test(`${form} form actions remain reachable with ${height}px above the keyboard`, async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem('i18nextLng', 'en')
        const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 })
        Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true })
      })
      await page.goto('/demo.html?tutorial=false', { waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav="rooms"]').click()
      if (form === 'join') {
        await page.getByRole('button', { name: 'Options', exact: true }).click()
        await page.getByText('Join room', { exact: true }).click()
      } else {
        await page.getByText('Team Chat', { exact: true }).click()
        await page.getByRole('button', { name: 'Room actions', exact: true }).click()
        // A submenu row: a menuitem in the pointer dropdown, a button in the touch menu.
        await page.getByRole('menuitem', { name: 'Manage room', exact: true })
          .or(page.getByRole('button', { name: 'Manage room', exact: true }))
          .click()
        await page.getByText('Manage Membership', { exact: true }).click()
      }
      const panel = page.locator('[data-modal] > .fluux-glass')
      await expect(panel).toBeVisible()
      await page.evaluate((height) => {
        Object.assign(window.visualViewport!, { height, offsetTop: 30 })
        window.visualViewport!.dispatchEvent(new Event('resize'))
      }, height)
      await expect.poll(async () => {
        const box = await panel.boundingBox()
        return box ? box.y >= 30 && box.y + box.height <= height + 30 : false
      }).toBe(true)
      if (form === 'members') {
        const add = panel.getByRole('button', { name: 'Add', exact: true })
        await add.scrollIntoViewIfNeeded()
        const addBox = await add.boundingBox()
        expect(addBox!.y).toBeGreaterThanOrEqual(30)
        expect(addBox!.y + addBox!.height).toBeLessThanOrEqual(height + 30)
      }
      const cancel = panel.getByRole('button', { name: form === 'join' ? 'Cancel' : 'Close', exact: true })
      await cancel.scrollIntoViewIfNeeded()
      const box = await cancel.boundingBox()
      expect(box!.y + box!.height).toBeLessThanOrEqual(height + 30)
      await page.screenshot({ path: `test-results/modal-keyboard-${form}-${height}-${test.info().project.name}.png` })
      await page.evaluate(() => {
        Object.assign(window.visualViewport!, { height: window.innerHeight, offsetTop: 0 })
        window.visualViewport!.dispatchEvent(new Event('resize'))
      })
      await expect(page.locator('[data-modal]')).not.toHaveAttribute('data-keyboard', 'true')
      await cancel.click()
      await expect(panel).toBeHidden()
    })
  }
}

test.describe('XMPP Console opening focus', () => {
  test.use({ viewport: { width: 1280, height: 900 }, hasTouch: false })

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('i18nextLng', 'en')
      localStorage.setItem('fluux-advanced-mode', 'true')
    })
    await bootDemo(page, '/demo.html?tutorial=false')
    await page.evaluate(() => {
      const client = (window as unknown as { __demoClient: DemoClient }).__demoClient
      client.stopAnimation()
      client.emitSDK('connection:server-info', { info: {
        domain: 'fluux.chat', identities: [{ category: 'server', type: 'im', name: 'ejabberd' }],
        features: ['http://jabber.org/protocol/disco#info', 'urn:xmpp:mam:2'],
      } })
    })
    // The shell's own delayed mount focus must finish before measuring console opening.
    await expect(page.locator('.chrome-shell')).toBeFocused()
  })

  test('opening the XMPP Console on its own focuses the log', async ({ page }) => {
    await page.keyboard.press('F12')
    await expect(page.locator('.xmpp-console-log')).toBeFocused()
  })

  test('a selected packet toggles once per keyboard activation', async ({ page }) => {
    await page.keyboard.press('F12')
    await expect(page.locator('.xmpp-console-log')).toBeFocused()
    await page.evaluate(() => {
      const client = (window as unknown as { __demoClient: DemoClient }).__demoClient
      client.emitSDK('console:packet', { direction: 'incoming', xml: '<message from="keyboard@example.com"><body>Hello</body></message>' })
    })
    const row = page.locator('.xmpp-console-entry').filter({ hasText: 'keyboard' })
    await expect(row).toBeVisible()
    await row.click()
    await expect(row).toHaveAttribute('aria-expanded', 'true')
    await row.press('Enter')
    await expect(row).toHaveAttribute('aria-expanded', 'false')
    await row.press('Space')
    await expect(row).toHaveAttribute('aria-expanded', 'true')
  })

  test('a delayed XMPP Console opening frame leaves focus inside Server Information', async ({ page }) => {
    const release = await holdAnimationFrames(page)
    await page.keyboard.press('F12')
    const opener = page.getByRole('button', { name: 'Server info', exact: true })
    await expect(opener).toBeEnabled()
    await opener.press('Enter')

    const dialog = page.locator('[data-modal="true"]').filter({
      has: page.getByRole('heading', { name: 'Server Information', exact: true }),
    })
    await expect(dialog).toBeVisible()
    const focusedInside = () => dialog.evaluate(el => el.contains(document.activeElement))
    expect(await focusedInside()).toBe(true)

    const focusedBefore = await page.evaluateHandle(() => document.activeElement)
    expect(await release.evaluate(run => run())).toBeGreaterThan(0)
    expect(await focusedBefore.evaluate(el => ({
      sameTarget: document.activeElement === el,
      insideModal: !!document.activeElement?.closest('[data-modal="true"]'),
      onConsoleLog: !!document.activeElement?.matches('.xmpp-console-log'),
    }))).toEqual({ sameTarget: true, insideModal: true, onConsoleLog: false })
    await expect(dialog).toBeVisible()
    // Start at the last control so native Tab alone cannot satisfy containment.
    const close = dialog.getByRole('button').and(dialog.getByText('Close', { exact: true }))
    await close.focus()
    await expect(close).toBeFocused()
    await page.keyboard.press('Tab')
    expect(await focusedInside()).toBe(true)
    await expect(close).not.toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(opener).toBeFocused()
  })
})

async function holdAnimationFrames(page: Page) {
  // Control delivery, not focus: run the app's original callbacks in a native frame.
  return page.evaluateHandle(() => {
    const request = window.requestAnimationFrame
    const cancel = window.cancelAnimationFrame
    const pending = new Map<number, FrameRequestCallback>()
    let nextId = 0
    window.requestAnimationFrame = callback => {
      pending.set(--nextId, callback)
      return nextId
    }
    window.cancelAnimationFrame = id => {
      if (id < 0) pending.delete(id)
      else cancel(id)
    }
    return () => new Promise<number>((resolve, reject) => {
      window.requestAnimationFrame = request
      request(time => {
        let delivered = 0
        try {
          for (const [id, callback] of pending) {
            pending.delete(id)
            callback(time)
            delivered++
          }
          resolve(delivered)
        } catch (error) {
          reject(error)
        } finally {
          window.cancelAnimationFrame = cancel
        }
      })
    })
  })
}
