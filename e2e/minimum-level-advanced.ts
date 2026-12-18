/**
 * FLM-1128 locates the legacy minimum picker after the server field and in Profile > Account.
 * FLM-1551 makes the picker discoverable at first native sign-in and offers a WebSocket choice.
 * The browser TLS hint is web-only and requires Advanced mode; native picker reveal is independent of that hint.
 * The demo exercises the rendered controls, not native TLS negotiation.
 *
 * Set MINIMUM_LEVEL_SHOTS=<dir> to also save a picture of each state.
 */
import { test, expect, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import en from '../apps/fluux/src/i18n/locales/en.json' with { type: 'json' }
import fr from '../apps/fluux/src/i18n/locales/fr.json' with { type: 'json' }

const SHOTS = process.env.MINIMUM_LEVEL_SHOTS
const ACCOUNT = 'alex@xmpp.fixture.test'
const LABEL = 'Minimum connection level'

type W = Window & {
  __setPlatformForTesting(host: { shell: 'desktop'; os: 'linux' } | { shell: 'web' }): void
  __advancedModeStore: { getState(): { setAdvancedMode(on: boolean): void } }
  __loadNativeMinimumLevels(): Promise<void>
  __connectionStore: { getState(): { setStatus(status: string): void } }
}

async function boot(page: Page, shell: 'desktop' | 'web', levels: number[], locale: 'en' | 'fr' = 'en') {
  await page.addInitScript(locale => localStorage.setItem('i18nextLng', locale), locale)
  await bootDemo(page, '/demo.html?tutorial=false')
  // Installed after boot: a native bridge present at load would send the demo down the desktop startup path.
  await page.evaluate(async ([shell, levels]) => {
    const w = window as unknown as W & { __demoClient: { stopAnimation(): void }; __TAURI_INTERNALS__: unknown }
    w.__TAURI_INTERNALS__ = { invoke: async (command: string) => command === 'get_xmpp_minimum_levels' ? levels : null }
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
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-${name}.png`, animations: 'disabled' })
}

const selector = (page: Page) => page.getByLabel(LABEL)
const englishOptions = [
  ['0', 'No minimum'],
  ['1', 'Level 1 or higher — TLS 1.2+'],
  ['2', 'Level 2 or higher — TLS 1.3'],
  ['3', 'Level 3 only — TLS 1.3 hybrid'],
]
const optionValuesAndLabels = (select: ReturnType<typeof selector>) => select.locator('option')
  .evaluateAll((options: HTMLOptionElement[]) => options.map(({ value, label }) => [value, label]))

test.describe('Minimum connection level in Advanced mode', () => {
  test.beforeEach(({ page }) => page.setViewportSize({ width: 1280, height: 800 }))

  test('sign-in: hidden for legacy No minimum with Advanced mode off', async ({ page }, info) => {
    await boot(page, 'desktop', [1, 2, 3])
    await page.evaluate(account => localStorage.setItem('xmpp-last-jid', account), ACCOUNT)
    await setAdvanced(page, false)
    await openSignIn(page)
    await expect(selector(page)).toHaveCount(0)
    await expect(page.locator('#server')).toHaveCount(0)
    await shot(page, 'signin-advanced-off', info)
  })

  test('sign-in: keeps the WebSocket choice in tab order at a short viewport', async ({ page }, info) => {
    await page.setViewportSize({ width: 800, height: 320 })
    await boot(page, 'desktop', [1, 2, 3])
    await setAdvanced(page, false)
    await openSignIn(page)
    await expect(selector(page)).toBeVisible()
    await page.getByRole('switch', { name: 'Advanced mode' }).click()
    await page.locator('#password').fill('fixture-password')
    await page.locator('#server').fill('WSS://xmpp.fixture.test/xmpp-websocket')
    const notice = page.getByRole('status').filter({ hasText: en.connectionMinimum.webSocketChoice })
    await expect(notice).toBeVisible()
    await notice.scrollIntoViewIfNeeded()
    await expect(notice).toBeInViewport()
    await expect(page.getByRole('button', { name: en.login.connect, exact: true })).toBeDisabled()
    await shot(page, 'signin-websocket-choice', info)
    await page.locator('#server').press('Tab')
    await expect(selector(page)).toBeFocused()
    await selector(page).selectOption('0')
    await expect(page.getByRole('button', { name: en.login.connect, exact: true })).toBeEnabled()
  })

  test('sign-in: Advanced mode on shows the server field, then the selector after it', async ({ page }, info) => {
    await boot(page, 'desktop', [1, 2, 3])
    await page.evaluate(account => localStorage.setItem('xmpp-last-jid', account), ACCOUNT)
    await setAdvanced(page, false)
    await openSignIn(page)
    await expect(selector(page)).toHaveCount(0)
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
    await selector(page).selectOption('1')
    await shot(page, 'signin-advanced-on', info)
    await expect(page.getByText('Your browser controls TLS', { exact: false })).toHaveCount(0)
    expect(await optionValuesAndLabels(selector(page))).toEqual(englishOptions)
    await selector(page).selectOption('0')
    await expect(selector(page)).toHaveValue('0')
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
    await selector(page).selectOption('3')
    await shot(page, 'account-advanced-on', info)
    expect(await optionValuesAndLabels(selector(page))).toEqual(englishOptions)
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
    await setAdvanced(page, false)
    await openSignIn(page)
    await expect(page.locator('#server')).toHaveCount(0)
    await expect(selector(page)).toHaveCount(0)
    await page.getByRole('switch', { name: 'Advanced mode' }).click()
    await expect(selector(page)).toHaveCount(0)
    await expect(page.getByText('About minimum levels', { exact: true })).toHaveCount(0)
    await shot(page, 'web-signin', info)
    const hint = page.locator('#server + p')
    await expect(hint).toContainText(en.login.serverHint)
    const browserHint = hint.getByText('Your browser controls TLS for secure WebSocket (wss://). Fluux cannot set a minimum here.', { exact: true })
    await expect(browserHint).toBeVisible()
    await expect(browserHint).toHaveCSS('display', 'block')
    await page.locator('#server').fill('wss://xmpp.fixture.test/xmpp-websocket')
    await page.getByRole('switch', { name: 'Advanced mode' }).click()
    await expect(page.locator('#server')).toBeVisible()
    await expect(hint).toHaveText(en.login.serverHint)
    await expect(selector(page)).toHaveCount(0)
  })
})

// The accepted inline guide is reference material, not another way to change or save the floor.
test.describe('minimum level inline guide', () => {
  test.use({ hasTouch: true })
  for (const locale of ['en', 'fr'] as const) for (const [width, height] of [[1280, 800], [390, 800], [800, 320]]) for (const surface of ['account', 'signin']) {
    test(`${locale} ${surface} guide preserves choices without Level 3 at ${width}×${height}`, async ({ page }, info) => {
      const copy = locale === 'fr' ? fr : en
      await page.setViewportSize({ width, height })
      await boot(page, 'desktop', [1, 2], locale)
      await setAdvanced(page, true)
      if (surface === 'account') {
        await page.getByRole('button', { name: locale === 'fr' ? 'Paramètres' : 'Settings', exact: true }).click()
        await page.getByRole('button', { name: locale === 'fr' ? 'Profil' : 'Profile', exact: true }).click()
      } else {
        await saveLevel(page, 0)
        await openSignIn(page)
      }
      const select = page.getByRole('combobox', { name: copy.connectionMinimum.label })
      await expect(select).toHaveValue('0')
      expect(await optionValuesAndLabels(select)).toEqual(locale === 'fr' ? [
        ['0', 'Aucun minimum'],
        ['1', 'Niveau 1 ou supérieur — TLS 1.2+'],
        ['2', 'Niveau 2 ou supérieur — TLS 1.3'],
      ] : englishOptions.slice(0, 3))
      expect(await select.evaluate(element => {
        const { left, right } = element.getBoundingClientRect()
        return left >= 0 && right <= innerWidth
      })).toBe(true)
      const summary = page.locator('summary').filter({ hasText: copy.tlsHelp.minimumTitle })
      const guide = page.locator('details').filter({ has: summary })
      await expect(guide).not.toHaveAttribute('open')
      expect(await guide.evaluate(element => element.previousElementSibling?.textContent)).toBe(copy.connectionMinimum.description)
      await expect(guide.getByText(copy.tlsHelp.rule, { exact: true })).not.toBeVisible()
      const persistedBefore = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('fluux:tls-minimum:')))
      const save = page.getByRole('button', { name: copy.connectionMinimum.saveReconnect, exact: true })
      if (surface === 'account') await expect(save).toBeDisabled()
      await summary.focus()
      await page.keyboard.press('Enter')
      await expect(summary).toMatchAriaSnapshot(`- button "${copy.tlsHelp.minimumTitle}" [expanded]`)
      await expect(summary).toHaveCSS('outline-width', '2px')
      expect(await guide.locator('summary + div > :first-child').textContent()).toBe(copy.tlsHelp.rule)
      await shot(page, `guide-${locale}-${surface}-${width}-start`, info)
      for (const text of [copy.tlsHelp.none, copy.tlsHelp.accept1, copy.tlsHelp.accept2, copy.tlsHelp.accept3, copy.tlsHelp.availability, copy.tlsHelp.scope, copy.tlsHelp.requirements, copy.tlsHelp.level1, copy.tlsHelp.level2, copy.tlsHelp.level3, copy.profile.tls.hybridNote]) {
        const line = guide.getByText(text, { exact: true })
        await line.scrollIntoViewIfNeeded()
        await expect(line).toBeInViewport()
        expect(await line.evaluate(element => {
          const range = document.createRange()
          range.selectNodeContents(element)
          return Array.from(range.getClientRects()).every(rect => rect.left >= 0 && rect.right <= innerWidth)
        })).toBe(true)
      }
      await expect(guide.getByText(copy.tlsHelp.level0, { exact: true })).toHaveCount(0)
      await shot(page, `guide-${locale}-${surface}-${width}-end`, info)
      if (surface === 'account') await expect(save).toBeDisabled()
      await expect(select).toHaveValue('0')
      expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('fluux:tls-minimum:')))).toEqual(persistedBefore)
      await summary.focus()
      await page.keyboard.press('Space')
      await expect(guide).not.toHaveAttribute('open')
      await expect(summary).toBeFocused()
      await summary.click()
      await expect(guide).toHaveAttribute('open')
      await expect(summary).toHaveCSS('outline-style', 'none')
      await summary.click()
      await expect(guide).not.toHaveAttribute('open')
      if (surface === 'signin') {
        await page.locator('#jid').fill('alex@')
        await expect(select).toBeDisabled()
      } else {
        await select.selectOption('2')
        await expect(save).toBeEnabled()
      }
      const valueBefore = await select.inputValue()
      await summary.tap()
      await expect(guide).toHaveAttribute('open')
      await summary.tap()
      await expect(guide).not.toHaveAttribute('open')
      await expect(select).toHaveValue(valueBefore)
      if (surface === 'account') {
        await expect(save).toBeEnabled()
        expect(await guide.evaluate((element, label) => {
          const button = Array.from(element.parentElement!.parentElement!.querySelectorAll('button')).find(button => button.textContent === label)!
          return Boolean(element.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)
        }, copy.connectionMinimum.saveReconnect)).toBe(true)
      }
      expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('fluux:tls-minimum:')))).toEqual(persistedBefore)
    })
  }
})
