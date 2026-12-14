import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { bootDemo } from './harness/demoBoot'
import { installUpdateIPC } from './harness/updateIPC'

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

test.describe('Update dialog keyboard focus', () => {
  test.use({ viewport: { width: 1280, height: 900 }, hasTouch: false })

  // Regression: activating Update Now used to replace the focused button and strand Tab outside the dialog.
  test('Update Now traps focus during download and at Restart Now', async ({ page }) => {
    const updater = await installUpdateIPC(page)
    await bootDemo(page, '/demo.html?tutorial=false')
    await expect(page.locator('.chrome-shell')).toBeFocused()
    await updater.advance('available')

    const dialog = page.locator('[data-modal="true"]').filter({
      has: page.getByRole('heading', { name: 'Update Available', exact: true }),
    })
    const focusInside = () => dialog.evaluate(el => el.contains(document.activeElement))
    const updateNow = dialog.getByRole('button', { name: 'Update Now', exact: true })
    await expect(updateNow).toBeVisible()
    for (let i = 0; i < 3 && !await updateNow.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press('Tab')
    }
    await expect(updateNow).toBeFocused()
    // The tracker captures Date.now when the download starts; fix that clock without advancing app timers.
    const downloadStart = await page.evaluate(() => Date.now())
    await page.clock.setFixedTime(downloadStart)
    await page.keyboard.down('Enter')

    await expect(dialog.getByRole('button', { name: 'Downloading...', exact: true })).toBeDisabled()
    expect(await focusInside(), 'focus after entering download').toBe(true)
    await page.clock.setFixedTime(downloadStart + 1_000)
    await updater.advance('progress')
    await expect(dialog.getByText('25%', { exact: true })).toBeVisible()
    expect(await focusInside(), 'focus after progress').toBe(true)
    for (const key of ['Tab', 'Shift+Tab', 'Escape']) {
      await page.keyboard.press(key)
      await expect(dialog).toBeVisible()
      expect(await focusInside(), `focus after ${key} during download`).toBe(true)
    }

    await page.screenshot({ path: test.info().outputPath('update-download-progress.png') })
    await updater.advance('finished')
    const restart = dialog.getByRole('button', { name: 'Restart Now', exact: true })
    await expect(dialog.getByText('100%', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Downloading...', exact: true })).toBeDisabled()
    await expect(restart).toHaveCount(0)
    expect(await focusInside(), 'focus while native installation is pending').toBe(true)
    await page.keyboard.down('Enter')
    for (const key of ['Tab', 'Tab', 'Shift+Tab']) {
      await page.keyboard.press(key)
      expect(await focusInside(), `${key} stays inside while installation is pending`).toBe(true)
    }
    await expect(restart).toHaveCount(0)
    expect(await updater.restartRequests(), 'a repeated Enter during installation did not request a restart').toBe(0)
    await page.screenshot({ path: test.info().outputPath('update-native-install-pending.png') })

    await updater.advance('installed')
    await expect(restart).toBeVisible()
    await expect(restart).not.toBeFocused()
    await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    await expect(dialog.getByText('100%', { exact: true })).toHaveCount(0)
    expect(await focusInside(), 'focus after install completes').toBe(true)
    for (let i = 0; i < 3 && !await restart.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press('Tab')
      expect(await focusInside(), 'forward Tab at Restart Now').toBe(true)
    }
    await expect(restart).toBeFocused()
    await page.keyboard.press('Tab')
    expect(await focusInside(), 'Tab wraps past the last control').toBe(true)
    await expect(restart).not.toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(restart).toBeFocused()
    expect(await updater.restartRequests(), 'a repeated Enter did not request a restart').toBe(0)
    await page.screenshot({ path: test.info().outputPath('update-restart-keyboard-focus.png') })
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
