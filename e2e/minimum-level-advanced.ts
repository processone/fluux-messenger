/**
 * Browser journey for FLM-1128: the Minimum connection level appears only in Advanced mode or with
 * a saved level, after the server field on sign-in, in Profile > Account after sign-in, and never on
 * the web. The demo is a browser, so it is presented as a desktop app that lists native levels.
 *
 * Set MINIMUM_LEVEL_SHOTS=<dir> to also save a picture of each state.
 */
import { test, expect, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'

const SHOTS = process.env.MINIMUM_LEVEL_SHOTS
const ACCOUNT = 'alex@xmpp.fixture.test'
const LABEL = 'Minimum connection level'

type W = Window & {
  __setPlatformForTesting(host: { shell: 'desktop'; os: 'linux' } | { shell: 'web' }): void
  __advancedModeStore: { getState(): { setAdvancedMode(on: boolean): void } }
  __loadNativeMinimumLevels(): Promise<void>
  __connectionStore: { getState(): { setStatus(status: string): void } }
}

async function boot(page: Page, shell: 'desktop' | 'web', levels: number[]) {
  await bootDemo(page, '/demo.html?tutorial=false')
  // Installed after boot: a native bridge present at load would send the demo down the desktop startup path.
  await page.evaluate(async ([shell, levels]) => {
    const w = window as unknown as W & { __demoClient: { stopAnimation(): void }; __TAURI_INTERNALS__: unknown }
    w.__TAURI_INTERNALS__ = { invoke: async () => levels }
    w.__demoClient.stopAnimation()
    w.__setPlatformForTesting(shell === 'web' ? { shell: 'web' } : { shell: 'desktop', os: 'linux' })
    await w.__loadNativeMinimumLevels()
  }, [shell, levels] as const)
}

const setAdvanced = (page: Page, on: boolean) =>
  page.evaluate(on => (window as unknown as W).__advancedModeStore.getState().setAdvancedMode(on), on)

async function saveLevel(page: Page, level: number, account = ACCOUNT) {
  await page.evaluate(([account, level]) => localStorage.setItem(`fluux:tls-minimum:${encodeURIComponent(account as string)}`, String(level)), [account, level] as const)
}

async function openSignIn(page: Page) {
  await page.evaluate(() => {
    sessionStorage.clear()
    ;(window as unknown as W).__connectionStore.getState().setStatus('disconnected')
  })
  await page.locator('#jid').waitFor()
  await page.locator('#jid').fill(ACCOUNT)
}

async function shot(page: Page, name: string, testInfo: { project: { name: string } }) {
  // Let the switch finish its slide before the picture.
  if (SHOTS) await page.waitForTimeout(500)
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-${name}.png` })
}

const selector = (page: Page) => page.getByLabel(LABEL)

test.describe('Minimum connection level in Advanced mode', () => {
  test.beforeEach(({ page }) => page.setViewportSize({ width: 1280, height: 800 }))

  test('sign-in: hidden with Advanced mode off and no saved level', async ({ page }, info) => {
    await boot(page, 'desktop', [1, 2, 3])
    await setAdvanced(page, false)
    await openSignIn(page)
    await expect(selector(page)).toHaveCount(0)
    await expect(page.locator('#server')).toHaveCount(0)
    await shot(page, 'signin-advanced-off', info)
  })

  test('sign-in: Advanced mode on shows the server field, then the selector after it', async ({ page }, info) => {
    await boot(page, 'desktop', [1, 2, 3])
    await setAdvanced(page, false)
    await openSignIn(page)
    const advancedSwitch = page.getByRole('switch', { name: 'Advanced mode' })
    await advancedSwitch.click()
    await expect(advancedSwitch).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('#server')).toBeVisible()
    await expect(selector(page)).toBeVisible()
    const order = await page.evaluate(() => {
      const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
      const toggle = document.querySelector('#login-advanced-mode')!
      const server = document.querySelector('#server')!
      const select = document.querySelector('select')!
      return { toggleBeforeServer: follows(toggle, server), serverBeforeSelect: follows(server, select) }
    })
    expect(order).toEqual({ toggleBeforeServer: true, serverBeforeSelect: true })
    await shot(page, 'signin-advanced-on', info)
    // Revealed for this address, the selector stays when the switch that revealed it goes off again.
    await setAdvanced(page, false)
    await expect(selector(page)).toBeVisible()
  })

  test('sign-in: a saved Level 2 keeps the selector with Advanced mode off', async ({ page }, info) => {
    await boot(page, 'desktop', [1, 2, 3])
    await saveLevel(page, 2)
    await setAdvanced(page, false)
    await openSignIn(page)
    await expect(selector(page)).toHaveValue('2')
    await expect(page.locator('#server')).toHaveCount(0)
    await shot(page, 'signin-saved-level-advanced-off', info)
  })

  test('after sign-in: Profile > Account lists the selector under Connection, and Advanced says where it is', async ({ page }, info) => {
    await boot(page, 'desktop', [1, 2, 3])
    await setAdvanced(page, true)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Profile', exact: true }).click()
    await expect(selector(page)).toBeVisible()
    await shot(page, 'account-advanced-on', info)
    await page.getByRole('button', { name: 'Advanced', exact: true }).click()
    await page.getByRole('button', { name: 'Where to find these tools' }).click()
    await expect(page.getByText(/minimum connection level appears on the sign-in screen/)).toBeVisible()
    await shot(page, 'advanced-locations', info)
  })

  test('the web never shows the selector, even with Advanced mode on and a saved level', async ({ page }, info) => {
    await boot(page, 'web', [])
    await saveLevel(page, 2)
    // Profile shows the demo's signed-in account, so its own level is saved too: a hidden selector there is the web rule's doing.
    const signedIn = await page.evaluate(() => (window as unknown as { __connectionStore: { getState(): { jid: string | null } } }).__connectionStore.getState().jid)
    expect(signedIn).toBeTruthy()
    await saveLevel(page, 2, signedIn!.split('/')[0])
    await setAdvanced(page, true)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Profile', exact: true }).click()
    await page.getByRole('heading', { name: 'Profile', exact: true }).waitFor()
    await expect(selector(page)).toHaveCount(0)
    await page.getByRole('button', { name: 'Advanced', exact: true }).click()
    await page.getByRole('button', { name: 'Where to find these tools' }).click()
    await expect(page.getByText(/appears on the sign-in screen/)).toHaveCount(1)
    await expect(page.getByText(/minimum connection level appears/)).toHaveCount(0)
    await openSignIn(page)
    await expect(selector(page)).toHaveCount(0)
    await shot(page, 'web-signin', info)
  })
})
