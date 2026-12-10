import { test, expect, type Page } from '@playwright/test'
import type { ConnectionSecurity } from '../packages/fluux-sdk/src/core/types/proxy'
import { bootDemo } from './harness/demoBoot'
import en from '../apps/fluux/src/i18n/locales/en.json' with { type: 'json' }
import fr from '../apps/fluux/src/i18n/locales/fr.json' with { type: 'json' }

// The approved Profile reporting design requires readable narrow layouts and keyboard-accessible details.
// TLS negotiation is proved by the native fixture journey, not by this demo's injected reading.
const reading: ConnectionSecurity = {
  status: 'level3', route: 'direct-tls', identity: 'verified',
  version: { id: 0x0304, name: 'TLSv1_3' }, group: { id: 0x11ec, name: 'X25519MLKEM768' },
  suite: { id: 0x1302, name: 'TLS13_AES_256_GCM_SHA384' }, obsolete: [],
}

type Host = { shell: 'desktop' | 'mobile'; os: 'linux' | 'android' }

// The demo runs in a browser, so it is the web unless a journey presents it as an app that reads
// the native TLS report.
async function boot(page: Page, host: Host | 'web' = { shell: 'desktop', os: 'linux' }, locale: 'en' | 'fr' = 'en') {
  await page.addInitScript(locale => localStorage.setItem('i18nextLng', locale), locale)
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(host => {
    const w = window as unknown as { __demoClient: { stopAnimation(): void }; __setPlatformForTesting(host: Host): void }
    w.__demoClient.stopAnimation()
    if (host !== 'web') w.__setPlatformForTesting(host)
  }, host)
  await page.getByRole('button', { name: locale === 'fr' ? 'Paramètres' : 'Settings', exact: true }).click()
  await page.getByRole('button', { name: locale === 'fr' ? 'Profil' : 'Profile', exact: true }).click()
  await page.getByRole('heading', { name: locale === 'fr' ? 'Profil' : 'Profile', exact: true }).waitFor()
}

async function nativeReading(page: Page) {
  await page.evaluate(report => {
    const store = (window as unknown as { __connectionStore: { getState(): { setConnectionMethod(method: string): void; setConnectionSecurity(report: ConnectionSecurity): void } } }).__connectionStore.getState()
    store.setConnectionMethod('proxy')
    store.setConnectionSecurity(report)
  }, reading)
}

async function capture(page: Page, name: string) {
  if (process.env.CONNECTION_SECURITY_SHOTS) await page.screenshot({ path: `${process.env.CONNECTION_SECURITY_SHOTS}/${test.info().project.name}-${name}.png`, animations: 'disabled' })
}

for (const [width, height] of [[1280, 800], [390, 800], [800, 320]]) {
  test(`Connection details remain readable and dismiss with keyboard at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await boot(page)
    await nativeReading(page)
    const row = page.getByRole('button', { name: /Connection Level 3/ })
    await expect(row).toContainText('TCP/TLS')
    await expect(page.getByText('SCRAM-SHA-256', { exact: true })).toBeVisible()
    await capture(page, `account-${width}`)
    await row.focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Connection security' })
    await expect(dialog.getByText('X25519MLKEM768 (0x11EC)', { exact: true })).toBeVisible()
    const fit = await dialog.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      const values = Array.from(element.querySelectorAll('dd')).map(value => {
        const range = document.createRange()
        range.selectNodeContents(value)
        return Array.from(range.getClientRects()).every(rect => rect.left >= bounds.left && rect.right <= bounds.right)
      })
      return { values, withinViewport: bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight, fits: element.scrollWidth <= element.clientWidth }
    })
    expect(fit).toEqual({ values: [true, true, true, true, true], withinViewport: true, fits: true })
    const scroller = dialog.getByRole('region', { name: 'Connection security', exact: true })
    await page.keyboard.press('Tab')
    await expect(scroller).toBeFocused()
    await page.keyboard.press('End')
    if (height === 320) await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
    await expect(dialog.getByText(/The live connection level is separate/)).toBeInViewport()
    await expect(dialog.getByRole('heading', { name: 'Connection security' })).toBeInViewport()
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport()
    await capture(page, `details-${width}`)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(row).toBeFocused()
  })
}

// Pointer opening must restore the row because WebKit clicking need not focus buttons.
test('pointer-opened Connection details restore the row after Escape and Close', async ({ page }) => {
  await boot(page)
  await nativeReading(page)
  const row = page.getByRole('button', { name: /Connection Level 3/ })
  const dialog = page.getByRole('dialog', { name: 'Connection security' })
  for (const dismissal of ['Escape', 'Close']) {
    await page.getByRole('button', { name: 'Profile', exact: true }).focus()
    // Preserve pre-click focus to cover WebKit's non-focusing button behavior on every runner.
    await row.evaluate(element => element.addEventListener('mousedown', event => event.preventDefault(), { once: true }))
    await row.getByText('TCP/TLS', { exact: true }).click()
    await expect(dialog).toBeVisible()
    if (dismissal === 'Escape') await page.keyboard.press('Escape')
    else await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await capture(page, `pointer-closed-${dismissal}`)
    await expect(row).toBeFocused()
  }
})

test('an open Connection detail follows checking and disconnect rather than keeping its previous level', async ({ page }) => {
  // Desktop reloads its webview before the next sign-in and the demo would come back as the web,
  // so this journey reads the native report as Android, which keeps the sign-in screen in place.
  await boot(page, { shell: 'mobile', os: 'android' })
  await nativeReading(page)
  await page.getByRole('button', { name: /Connection Level 3/ }).click()
  await page.evaluate(() => {
    const store = (window as unknown as { __connectionStore: { getState(): { jid: string | null; setStatus(status: string): void } } }).__connectionStore.getState()
    const jid = store.jid!.split('/')[0]
    sessionStorage.setItem(`xmpp-session:${jid}`, JSON.stringify({ jid, password: 'fixture-password', server: 'localhost' }))
    store.setStatus('reconnecting')
  })
  const dialog = page.getByRole('dialog', { name: 'Connection security' })
  await expect(dialog.getByRole('status')).toHaveText('Checking connection')
  await expect(dialog.getByText(/X25519MLKEM768/)).toHaveCount(0)
  await page.evaluate(() => (window as unknown as { __connectionStore: { getState(): { setStatus(status: string): void } } }).__connectionStore.getState().setStatus('disconnected'))
  await expect(dialog).toHaveCount(0)
  await expect(page.getByLabel('JID (Jabber ID)', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /Connection Level 3/ })).toHaveCount(0)
})

test('the web shows the WebSocket transport without a security level or details', async ({ page }) => {
  await boot(page, 'web')
  await page.evaluate(() => {
    const store = (window as unknown as { __connectionStore: { getState(): { setConnectionMethod(method: string): void; setConnectionSecurity(report: ConnectionSecurity): void } } }).__connectionStore.getState()
    store.setConnectionMethod('websocket')
    store.setConnectionSecurity({ status: 'unknown', route: 'websocket', identity: 'browser', version: null, group: null, suite: null, obsolete: [] })
  })
  const account = page.locator('section', { has: page.getByRole('heading', { name: 'Account', exact: true }) }).last()
  await expect(account.getByText('Connection', { exact: true })).toBeVisible()
  await expect(account.getByText('WebSocket', { exact: true })).toBeVisible()
  await expect(account.getByText('SCRAM-SHA-256', { exact: true })).toBeVisible()
  await expect(account.getByText('Encrypted', { exact: true })).toBeVisible()
  await expect(account.getByText(/level unknown|Not available|Not encrypted/)).toHaveCount(0)
  await expect(account.getByRole('button', { name: /^Connection/ })).toHaveCount(0)
  await expect(account.getByLabel('Minimum connection level')).toHaveCount(0)
  await expect(page.getByText('About TLS levels', { exact: true })).toHaveCount(0)
  await expect(page.getByText('About minimum levels', { exact: true })).toHaveCount(0)
  await capture(page, 'web-account')
  await account.getByText('Connection', { exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Connection security' })).toHaveCount(0)
})

test('the web says a WebSocket is not encrypted, then checking, without offering details', async ({ page }) => {
  await boot(page, 'web')
  await page.evaluate(() => {
    const store = (window as unknown as { __connectionStore: { getState(): { setConnectionMethod(method: string): void; setConnectionSecurity(report: ConnectionSecurity): void } } }).__connectionStore.getState()
    store.setConnectionMethod('websocket')
    store.setConnectionSecurity({ status: 'plaintext', route: 'websocket', identity: 'unknown', version: null, group: null, suite: null, obsolete: [] })
  })
  const account = page.locator('section', { has: page.getByRole('heading', { name: 'Account', exact: true }) }).last()
  await expect(account.getByText('Not encrypted', { exact: true })).toBeVisible()
  await expect(account.getByText('WebSocket', { exact: true })).toBeVisible()
  await expect(account.getByRole('button', { name: /^Connection/ })).toHaveCount(0)
  await capture(page, 'web-account-plain')
  await page.evaluate(() => {
    const store = (window as unknown as { __connectionStore: { getState(): { jid: string | null; setStatus(status: string): void } } }).__connectionStore.getState()
    const jid = store.jid!.split('/')[0]
    sessionStorage.setItem(`xmpp-session:${jid}`, JSON.stringify({ jid, password: 'fixture-password', server: 'localhost' }))
    store.setStatus('reconnecting')
  })
  await expect(account.getByText('Checking connection', { exact: true })).toBeVisible()
  await expect(account.getByText('WebSocket', { exact: true })).toBeVisible()
  await expect(account.getByRole('button', { name: /^Connection/ })).toHaveCount(0)
  await capture(page, 'web-account-checking')
  await account.getByText('Connection', { exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Connection security' })).toHaveCount(0)
})

// The approved inline reference must remain independent of the live report and technical dialog.
test.describe('inline TLS level guide', () => {
  test.use({ hasTouch: true })
  for (const locale of ['en', 'fr'] as const) for (const [width, height] of [[1280, 800], [390, 800], [800, 320]]) {
    test(`${locale} guide opens in place by keyboard and touch at ${width}×${height}`, async ({ page }) => {
      const copy = locale === 'fr' ? fr : en
      await page.setViewportSize({ width, height })
      await boot(page, { shell: 'desktop', os: 'linux' }, locale)
      await nativeReading(page)
      const summary = page.locator('summary').filter({ hasText: copy.tlsHelp.liveTitle })
      const guide = page.locator('details').filter({ has: summary })
      const row = page.getByRole('button', { name: new RegExp(`^${copy.profile.connection} ${copy.profile.tls.level3}`) })
      await expect(guide).not.toHaveAttribute('open')
      expect(await row.evaluate((element, title) => element.nextElementSibling?.querySelector('summary')?.textContent === title, copy.tlsHelp.liveTitle)).toBe(true)
      await summary.focus()
      await page.keyboard.press('Enter')
      await expect(summary).toMatchAriaSnapshot(`- button "${copy.tlsHelp.liveTitle}" [expanded]`)
      await expect(summary).toHaveCSS('outline-width', '2px')
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await capture(page, `guide-${locale}-${width}-start`)
      await expect(guide.getByText(copy.tlsHelp.scope, { exact: true })).toBeVisible()
      await expect(guide.getByText(copy.tlsHelp.requirements, { exact: true })).toBeVisible()
      for (const text of [copy.tlsHelp.level1, copy.tlsHelp.level2, copy.tlsHelp.level3, copy.profile.tls.hybridNote, copy.tlsHelp.level0]) {
        const line = guide.getByText(text, { exact: true })
        await line.scrollIntoViewIfNeeded()
        await expect(line).toBeInViewport()
        expect(await line.evaluate(element => {
          const range = document.createRange()
          range.selectNodeContents(element)
          return Array.from(range.getClientRects()).every(rect => rect.left >= 0 && rect.right <= innerWidth)
        })).toBe(true)
      }
      await capture(page, `guide-${locale}-${width}-end`)
      await expect(row).toContainText(copy.profile.tls.level3)
      await summary.focus()
      await page.keyboard.press('Space')
      await expect(guide).not.toHaveAttribute('open')
      await expect(summary).toBeFocused()
      await summary.click()
      await expect(guide).toHaveAttribute('open')
      await expect(summary).toHaveCSS('outline-style', 'none')
      await summary.click()
      await expect(guide).not.toHaveAttribute('open')
      await summary.tap()
      await expect(guide).toHaveAttribute('open')
      await summary.tap()
      await expect(guide).not.toHaveAttribute('open')
      await row.click()
      const dialog = page.getByRole('dialog', { name: copy.profile.tls.details })
      await expect(dialog.getByText('X25519MLKEM768 (0x11EC)', { exact: true })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(row).toBeFocused()
      await expect(guide).not.toHaveAttribute('open')
    })
  }

  test('an unranked live reading does not mark a glossary category as measured', async ({ page }) => {
    await boot(page)
    const summary = page.locator('summary').filter({ hasText: 'About TLS levels' })
    await summary.click()
    const guide = page.locator('details').filter({ has: summary })
    const reports: (ConnectionSecurity | null)[] = [
      null,
      { status: 'unknown', route: 'websocket', identity: 'browser', version: null, group: null, suite: null, obsolete: [] },
      { ...reading, status: 'outside-defined-levels', group: { id: 0x0100, name: 'ffdhe2048' } },
    ]
    for (const report of reports) {
      await page.evaluate(report => (window as unknown as { __connectionStore: { getState(): { setConnectionSecurity(report: ConnectionSecurity | null): void } } }).__connectionStore.getState().setConnectionSecurity(report), report)
      await expect(guide.getByRole('term')).toHaveText(['Level 1', 'Level 2', 'Level 3'])
      await expect(guide.getByRole('status')).toHaveCount(0)
    }
  })
})
