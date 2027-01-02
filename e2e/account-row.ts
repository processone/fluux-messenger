/**
 * Sidebar account row (FLM-508 layout B), in the real demo app: one 48 px row that opens one
 * menu, reachable by Tab, Enter and Alt+Y, a bottom sheet on a phone, one height in every
 * connection state, and the full name and displayed status on hover. jsdom has no layout, so
 * geometry and the real focus trap are proven here.
 *
 * Set ACCOUNT_ROW_SHOTS=<dir> to also save screenshots.
 */
import { execFileSync } from 'node:child_process'
import { test, expect, type Page } from '@playwright/test'
import { bootDemo, reloadDemo } from './harness/demoBoot'
import pkg from '../apps/fluux/package.json' with { type: 'json' }

const SHOTS = process.env.ACCOUNT_ROW_SHOTS
const GRACE_MS = 2000
const LONG_NAME = 'Alexandria Montgomery-Featherstonehaugh the Third'
const LONG_STATUS = 'Out of office until the end of next week, please leave a message and I will answer'

type W = Window & {
  __connectionStore?: { getState(): { setStatus(s: never): void; setReconnectState(a: number, t: number | null): void; jid: string | null } }
  __eventsStore?: { getState(): { addSystemNotification(type: string, title: string, message: string): void } }
}

async function boot(page: Page, sidebarWidth?: number) {
  if (sidebarWidth) await page.addInitScript(w => localStorage.setItem('sidebar-width', String(w)), sidebarWidth)
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => (window as unknown as { __demoClient: { stopAnimation(): void } }).__demoClient.stopAnimation())
}

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

// Safari on macOS uses Option-Tab to include links and buttons with its default keyboard settings.
const settingsTab = (browserName: string) => browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'

const row = (page: Page) => page.getByTestId('account-row')
const rowHeight = (page: Page) => row(page).evaluate(el => el.getBoundingClientRect().height)

const setConnection = (page: Page, status: string, attempt = 0, targetInMs: number | null = null) =>
  page.evaluate(([s, a, t]) => {
    const store = (window as W).__connectionStore!.getState()
    const jid = (store.jid ?? 'demo@example.com').split('/')[0]
    sessionStorage.setItem(`xmpp-session:${jid}`, JSON.stringify({ jid, password: 'x', server: 'example.com' }))
    store.setReconnectState(a as number, t === null ? null : Date.now() + (t as number))
    store.setStatus(s as never)
  }, [status, attempt, targetInMs] as const)

test.describe('account row (desktop)', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('one row opens one menu with every former item, and choices apply', async ({ page }) => {
    await boot(page)
    expect(await rowHeight(page)).toBe(48)
    // The bottom block holds exactly one control: no separate three-dot button.
    await expect(row(page).locator('xpath=ancestor::div[contains(@class,"pb-safe-2")]').getByRole('button')).toHaveCount(1)
    await shot(page, 'desktop-row')
    await row(page).click()
    const menu = page.getByRole('menu').first()
    await expect(menu).toBeVisible()
    await shot(page, 'desktop-menu')
    for (const name of ['Online', 'Away', 'Do Not Disturb']) {
      await expect(menu.getByRole('menuitemradio', { name })).toBeVisible()
    }
    await expect(menu.getByLabel('Status Message')).toBeVisible()
    for (const name of ['Help & info', 'About', 'View profile', 'Log out']) {
      await expect(menu.getByRole('menuitem', { name: new RegExp(name, 'i') })).toBeVisible()
    }
    // The menu reads help, About, presence, status message, then profile beside Log out.
    const order = await menu.locator('[role=menuitem], [role=menuitemradio], input').evaluateAll(els => els.map(e => e instanceof HTMLInputElement ? 'status message' : e.textContent?.trim()))
    expect(order).toEqual(['Help & info', 'About', 'Online', 'Away', 'Do Not Disturb', 'status message', 'View profile', 'Log out'])
    // Help items sit one step further: hover, Enter, Space or ArrowRight open the flyout.
    await expect(page.getByRole('menuitem', { name: "What's New" })).toHaveCount(0)
    await menu.getByRole('menuitem', { name: 'Help & info' }).hover()
    const flyout = page.getByRole('menu', { name: 'Help & info' })
    await expect(flyout).toBeVisible()
    for (const name of ["What's New", 'Keyboard Shortcuts', 'Report an issue']) {
      await expect(flyout.getByRole('menuitem', { name })).toBeVisible()
    }
    await expect(flyout.getByRole('menuitem', { name: /console/i })).toHaveCount(0)
    const [menuBox, flyBox] = [await menu.boundingBox(), await flyout.boundingBox()]
    expect(flyBox!.x).toBeGreaterThanOrEqual(menuBox!.x + menuBox!.width - 1)
    expect(flyBox!.y + flyBox!.height).toBeLessThanOrEqual(800)
    await shot(page, 'desktop-help-flyout')
    await menu.getByRole('menuitemradio', { name: 'Away' }).hover()
    await expect(flyout).toHaveCount(0)
    await menu.getByRole('menuitemradio', { name: 'Away' }).click()
    await expect(menu).toHaveCount(0)
    await expect(row(page)).toContainText('Away')
    await row(page).click()
    await page.getByRole('menu').getByLabel('Status Message').fill('In a meeting')
    await page.getByRole('menu').getByRole('button', { name: 'Save' }).click()
    await expect(row(page)).toContainText('In a meeting')
    await row(page).click()
    await page.getByRole('menuitem', { name: /view profile/i }).click()
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(page).toHaveURL(/settings\/profile/)
  })

  test('the help flyout opens from the keyboard, Escape and ArrowLeft close only the flyout, and the items work', async ({ page }) => {
    await boot(page)
    await row(page).click()
    const menu = page.getByRole('menu').first()
    const help = menu.getByRole('menuitem', { name: 'Help & info' })
    const flyout = page.getByRole('menu', { name: 'Help & info' })
    for (const key of ['Enter', 'Space', 'ArrowRight']) {
      await help.focus()
      await page.keyboard.press(key)
      await expect(flyout.getByRole('menuitem', { name: "What's New" })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(flyout).toHaveCount(0)
      await expect(help).toBeFocused()
      await expect(menu).toBeVisible()
    }
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowLeft')
    await expect(flyout).toHaveCount(0)
    await expect(help).toBeFocused()
    await page.keyboard.press('ArrowDown')
    const about = menu.getByRole('menuitem', { name: 'About', exact: true })
    await expect(about).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(page).toHaveURL(/#\/settings\/about$/)
    await expect(page.getByRole('heading', { name: 'About', exact: true })).toBeFocused()
  })

  test('focus follows a hover-opened flyout into a key press or a pointerless click, and back out', async ({ page }) => {
    await boot(page)
    await row(page).click()
    const menu = page.getByRole('menu').first()
    const help = menu.getByRole('menuitem', { name: 'Help & info' })
    const flyout = page.getByRole('menu', { name: 'Help & info' })
    const first = flyout.getByRole('menuitem', { name: "What's New" })
    const away = menu.getByRole('menuitemradio', { name: 'Away' })
    for (const activate of [() => page.keyboard.press('Enter'), () => help.evaluate((el: HTMLElement) => el.click())]) {
      await help.focus()
      await help.hover()
      await expect(flyout).toBeVisible()
      await expect(help).toBeFocused()
      await activate()
      await expect(first).toBeFocused()
      // The pointer moves on while the flyout owns focus: the row takes it back.
      await away.hover()
      await expect(flyout).toHaveCount(0)
      await expect(help).toBeFocused()
    }
  })

  test('every help item reaches its destination, and the console row follows advanced mode', async ({ page }) => {
    await boot(page)
    const flyout = page.getByRole('menu', { name: 'Help & info' })
    const modal = page.locator('[data-modal="true"]')
    const openHelp = async () => {
      await row(page).click()
      await page.getByRole('menuitem', { name: 'Help & info' }).click()
      await expect(flyout).toBeVisible()
    }
    await openHelp()
    await expect(flyout.getByRole('menuitem', { name: /console/i })).toHaveCount(0)
    const report = flyout.getByRole('menuitem', { name: 'Report an issue' })
    await expect(report).toHaveAttribute('href', 'https://github.com/processone/fluux-messenger/issues')
    await expect(report).toHaveAttribute('target', '_blank')
    for (const [item, dialog] of [["What's New", "What's New"], ['Keyboard Shortcuts', /shortcuts/i]] as const) {
      await flyout.getByRole('menuitem', { name: item }).click()
      await expect(page.getByRole('menu')).toHaveCount(0)
      await expect(modal.filter({ hasText: dialog })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(modal).toHaveCount(0)
      await openHelp()
    }
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toHaveCount(0)
  })

  for (const entry of ['Account', 'About', 'About on arrival']) {
    const openChangelog = async (page: Page) => {
      await row(page).click()
      if (entry === 'About on arrival') {
        // Acts in the turn the About page commits, before React runs that page's effects: the page's
        // arrival focus must not take focus from the button, or the changelog records the heading as its opener.
        await page.evaluate(() => {
          new MutationObserver((_records, observer) => {
            const button = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "What's New")
            if (!button) return
            observer.disconnect()
            button.focus()
            button.click()
          }).observe(document.body, { childList: true, subtree: true })
        })
        await page.getByRole('menuitem', { name: 'About', exact: true }).click()
        return page.getByRole('button', { name: "What's New", exact: true })
      }
      if (entry === 'Account') {
        await page.getByRole('menuitem', { name: 'Help & info' }).click()
        await page.getByRole('menuitem', { name: "What's New", exact: true }).click()
        return row(page)
      }
      await page.getByRole('menuitem', { name: 'About', exact: true }).click()
      const opener = page.getByRole('button', { name: "What's New", exact: true })
      await opener.focus()
      await page.keyboard.press('Enter')
      return opener
    }

    test(`FLM-1973: shortcut help closes before What's New from ${entry}`, async ({ page }) => {
      await boot(page)
      const opener = await openChangelog(page)
      const changelog = page.locator('[data-modal="true"] > .fluux-glass').filter({
        has: page.getByRole('heading', { name: "What's New", exact: true }),
      })
      const shortcuts = page.getByRole('dialog', { name: 'Keyboard Shortcuts', exact: true })
      await expect(changelog).toBeFocused()
      await page.keyboard.press('Control+Shift+Slash')
      await expect(shortcuts.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(shortcuts).toHaveCount(0)
      await expect(changelog).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(changelog).toHaveCount(0)
      await expect(opener).toBeFocused()
    })

    // The same-turn arrival only matters to the focus return above; the cases below add no coverage for it.
    if (entry === 'About on arrival') continue

    for (const outcome of ['loads', 'fails']) {
      test(`FLM-1973: shortcut help keeps focus when What's New from ${entry} ${outcome} behind it`, async ({ page }) => {
        let requested!: () => void
        const pending = new Promise<void>(resolve => { requested = resolve })
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        await page.route(/\/Changelog(?:Modal|Content)[^/]*\.js(?:\?.*)?$/, async route => {
          requested()
          await gate
          if (outcome === 'fails') await route.abort()
          else await route.continue()
        })
        await boot(page)
        const opener = await openChangelog(page)
        const shortcuts = page.getByRole('dialog', { name: 'Keyboard Shortcuts', exact: true })
        const heading = shortcuts.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })
        try {
          await pending
          await page.keyboard.press('Control+Shift+Slash')
          await expect(heading).toBeFocused()
        } finally {
          release()
        }
        const settled = outcome === 'fails'
          ? page.getByRole('heading', { name: 'Something went wrong', exact: true })
          : page.getByRole('link', { name: /full changelog/i })
        await expect(settled).toBeVisible()
        await expect(heading).toBeFocused()
        await page.keyboard.press('Tab')
        await expect(shortcuts.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
        await page.keyboard.press('Escape')
        await expect(shortcuts).toHaveCount(0)
        const changelog = page.getByRole('dialog', { name: "What's New", exact: true })
        await expect(changelog).toBeFocused()
        await page.keyboard.press('Escape')
        await expect(changelog).toHaveCount(0)
        await expect(opener).toBeFocused()
      })
    }

    test(`FLM-1973: a failed changelog download from ${entry} leaves the app usable`, async ({ page, browserName }) => {
      await page.route(/\/Changelog(?:Modal|Content)[^/]*\.js(?:\?.*)?$/, route => route.abort())
      await boot(page)
      const opener = await openChangelog(page)
      const failure = page.getByRole('dialog', { name: "What's New", exact: true })
      await expect(failure.getByRole('heading', { name: 'Something went wrong', exact: true })).toBeVisible()
      await expect(failure.getByText("This part of Fluux couldn't be displayed. The rest of the app keeps working.")).toBeVisible()
      await expect(failure).toBeFocused()
      await page.keyboard.press(settingsTab(browserName))
      await expect(failure.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(failure).toHaveCount(0)
      await expect(opener).toBeFocused()
      await row(page).click()
      await page.getByRole('menuitem', { name: 'About', exact: true }).click()
      await expect(page.getByText(`Version ${pkg.version}`, { exact: true })).toBeVisible()
    })
  }

  test('with advanced mode on, the help flyout lists the console and toggles it', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('fluux-advanced-mode', 'true'))
    await boot(page)
    const flyout = page.getByRole('menu', { name: 'Help & info' })
    const openHelp = async () => {
      await row(page).click()
      await page.getByRole('menuitem', { name: 'Help & info' }).click()
      await expect(flyout).toBeVisible()
    }
    await openHelp()
    const names = await flyout.getByRole('menuitem').evaluateAll(els => els.map(e => e.textContent?.trim()))
    expect(names).toEqual(["What's New", 'Keyboard Shortcuts', 'Report an issue', 'Show Console'])
    await flyout.getByRole('menuitem', { name: 'Show Console' }).click()
    await expect(page.getByText('XMPP Console').first()).toBeVisible()
    await openHelp()
    await expect(flyout.getByRole('menuitem', { name: 'Hide Console' })).toBeVisible()
  })

  test('FLM-1973: both routes share version and copy, and About keeps the help actions', async ({ page, browserName }) => {
    await boot(page)
    const version = `Version ${pkg.version}`
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    const about = page.getByRole('heading', { name: 'About', exact: true })
    const copy = page.getByRole('button', { name: 'Copy version info', exact: true })
    const readback = `Fluux Messenger ${pkg.version}\nCommit: ${commit}`
    await page.context().grantPermissions(browserName === 'chromium'
      ? ['clipboard-read', 'clipboard-write'] : ['clipboard-read'])
    const copyFromHeading = async () => {
      await expect(about).toBeFocused()
      await page.keyboard.press(settingsTab(browserName))
      await expect(copy).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toBeAttached()
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(readback)
    }
    const startingUrl = page.url()
    await row(page).click()
    await page.getByRole('menuitem', { name: 'About', exact: true }).click()
    await expect(about).toBeVisible()
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(page.getByText(version, { exact: true })).toBeInViewport()
    await expect(page.getByText(commit, { exact: true })).toBeVisible()
    await copyFromHeading()
    await page.goBack()
    await expect(page).toHaveURL(startingUrl)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible()
    await shot(page, 'wide-general')
    await page.getByRole('button', { name: 'About', exact: true }).click()
    await expect(page.getByText(version, { exact: true })).toBeVisible()
    await expect(page.getByText('Community Edition', { exact: true })).toBeVisible()
    await expect(page.getByText(commit, { exact: true })).toBeVisible()
    await shot(page, 'wide-about')
    await copyFromHeading()
    for (const name of ['View on GitHub', 'ProcessOne', 'Contact us']) {
      await page.keyboard.press(settingsTab(browserName))
      await expect(page.getByRole('link', { name, exact: true })).toBeFocused()
    }
    for (const label of ["What's New", 'Keyboard Shortcuts']) {
      const opener = page.getByRole('button', { name: label, exact: true })
      await page.keyboard.press(settingsTab(browserName))
      await expect(opener).toBeFocused()
      await page.keyboard.press('Enter')
      const dialogHeading = page.getByRole('heading', { name: label, exact: true })
      await expect(dialogHeading).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(dialogHeading).toHaveCount(0)
      await expect(opener).toBeFocused()
    }
    const report = page.getByRole('link', { name: 'Report an issue' })
    await page.keyboard.press(settingsTab(browserName))
    await expect(report).toBeFocused()
    await expect(report).toHaveAttribute('href', 'https://github.com/processone/fluux-messenger/issues')
    await expect(report).toHaveAttribute('target', '_blank')
    await reloadDemo(page)
    await expect(page).toHaveURL(/#\/settings\/about$/)
    await expect(about).toBeVisible()
    await expect(page.getByText(version, { exact: true })).toBeVisible()
  })

  test('FLM-1973: Advanced settings opens the same console only while the mode is on', async ({ page, browserName }) => {
    await boot(page)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Advanced', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Advanced', exact: true })).toBeVisible()
    const mode = page.getByRole('switch', { name: 'Advanced mode' })
    const show = page.getByRole('button', { name: 'Show Console', exact: true })
    const hide = page.getByRole('button', { name: 'Hide Console', exact: true })
    const log = page.locator('.xmpp-console-log')
    await expect(show).toHaveCount(0)
    await shot(page, 'wide-advanced-off')
    await mode.focus()
    await page.keyboard.press('Enter')
    await expect(show).toBeVisible()
    await shot(page, 'wide-advanced-on')
    await page.keyboard.press(settingsTab(browserName))
    await expect(show).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(log).toBeFocused()
    await expect(hide).toBeVisible()
    await hide.click()
    await expect(log).toHaveCount(0)
    await show.click()
    await expect(log).toBeVisible()
    await mode.click()
    await expect(log).toHaveCount(0)
    await expect(show).toHaveCount(0)
  })

  test('FLM-1973: browser Back to About keeps focus in the open shortcut dialog', async ({ page }) => {
    await boot(page)
    await row(page).click()
    await page.getByRole('menuitem', { name: 'About', exact: true }).click()
    // Settings is a lazy chunk: until it loads, the pane is a loading fallback with no scroll container.
    await expect(page.getByRole('heading', { name: 'About', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Profile', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible()
    // The Settings pane keeps one scroll container across pages, so Back must reset it for About.
    await page.setViewportSize({ width: 1280, height: 300 })
    const scrolled = await page.evaluate(() => {
      const pane = [...document.querySelectorAll<HTMLElement>('.overflow-y-auto:not(.sidebar-scroll)')].find(el => el.scrollHeight > el.clientHeight + 40)
      if (!pane) return false
      pane.dataset.testSettingsPane = ''
      pane.scrollTop = 40
      return pane.scrollTop > 0
    })
    expect(scrolled).toBe(true)
    await row(page).click()
    await page.getByRole('menuitem', { name: 'Help & info' }).click()
    await page.getByRole('menuitem', { name: 'Keyboard Shortcuts' }).click()
    const shortcuts = page.getByRole('dialog', { name: 'Keyboard Shortcuts' })
    await expect(shortcuts.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(/#\/settings\/about$/)
    await expect.poll(() => page.locator('[data-test-settings-pane]').evaluate(el => el.scrollTop)).toBe(0)
    await expect(shortcuts.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(shortcuts.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  })

  test('an open flyout stays beside the menu and inside the window when the window shrinks', async ({ page }) => {
    await boot(page)
    await row(page).click()
    await page.getByRole('menuitem', { name: 'Help & info' }).click()
    const menu = page.getByRole('menu').first()
    const flyout = page.getByRole('menu', { name: 'Help & info' })
    await expect(flyout).toBeVisible()
    // Park the pointer outside the menu: pointing at another row would rightly dismiss the flyout.
    await page.mouse.move(700, 60)
    await page.setViewportSize({ width: 900, height: 420 })
    await expect(async () => {
      const [m, f] = [await menu.boundingBox(), await flyout.boundingBox()]
      expect(f!.x).toBeCloseTo(m!.x + m!.width, 0)
      expect(f!.y).toBeGreaterThanOrEqual(0)
      expect(f!.y + f!.height).toBeLessThanOrEqual(420)
      expect(f!.x + f!.width).toBeLessThanOrEqual(900)
    }).toPass()
    await shot(page, 'desktop-help-flyout-resized')
  })

  test('in a right-to-left script the flyout opens on the left and the arrow keys swap', async ({ page }) => {
    await boot(page)
    await page.evaluate(() => { document.documentElement.dir = 'rtl' })
    await row(page).click()
    const menu = page.getByRole('menu').first()
    const help = menu.getByRole('menuitem', { name: 'Help & info' })
    const flyout = page.getByRole('menu', { name: 'Help & info' })
    await help.focus()
    await page.keyboard.press('ArrowRight')
    await expect(flyout).toHaveCount(0)
    await page.keyboard.press('ArrowLeft')
    await expect(flyout.getByRole('menuitem', { name: "What's New" })).toBeFocused()
    const [m, f] = [await menu.boundingBox(), await flyout.boundingBox()]
    expect(f!.x + f!.width).toBeLessThanOrEqual(m!.x + 1)
    await page.keyboard.press('ArrowLeft')
    await expect(flyout).toBeVisible()
    await page.keyboard.press('ArrowRight')
    await expect(flyout).toHaveCount(0)
    await expect(help).toBeFocused()
  })

  test('opening focus cannot steal status message input on the next frame', async ({ page }) => {
    await page.clock.install()
    await boot(page)
    const menu = page.getByRole('menu')
    await row(page).click()
    await menu.getByRole('menuitemradio', { name: 'Away' }).click()
    await expect(row(page)).toContainText('Away')

    // Recreate the WebKit shard failure: the second open and field focus happen
    // before the next frame, which must not move focus back to the presence item.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
    await row(page).press('Enter')
    const away = menu.getByRole('menuitemradio', { name: 'Away', checked: true })
    const openedOnAway = await away.evaluate(el => el === document.activeElement)
    const status = menu.getByLabel('Status Message')
    await status.focus()
    await page.clock.runFor(32)
    const keptFocus = await status.evaluate(el => el === document.activeElement)
    await page.keyboard.insertText('In a meeting')
    const typed = await status.inputValue()
    await page.clock.resume()
    await menu.getByRole('button', { name: 'Save' }).click()
    await expect(menu).toHaveCount(0)
    const displayed = await row(page).innerText()
    await shot(page, 'status-after-fast-open')
    expect({ openedOnAway, keptFocus, typed, displayed }).toEqual({
      openedOnAway: true,
      keptFocus: true,
      typed: 'In a meeting',
      displayed: expect.stringContaining('In a meeting'),
    })

    await row(page).click()
    await expect(status).toHaveValue('In a meeting')
  })

  test('a long name and a long status end in ellipses inside the sidebar and hover discloses both in full', async ({ page }) => {
    await boot(page, 200)
    await page.evaluate(n => (window as unknown as { __connectionStore: { getState(): { setOwnNickname(n: string): void } } }).__connectionStore.getState().setOwnNickname(n), LONG_NAME)
    await expect(row(page)).toContainText('Alexandria')
    await row(page).click()
    await page.getByRole('menu').getByLabel('Status Message').fill(LONG_STATUS)
    await page.getByRole('menu').getByRole('button', { name: 'Save' }).click()
    await expect(row(page)).toContainText('Out of office')
    const geo = await row(page).evaluate(el => {
      const pane = el.closest('[data-testid="sidebar-pane"]')!.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      const line = [...el.querySelectorAll('span.truncate')].find(s => s.textContent?.startsWith('Out of office')) as HTMLElement
      const nameEl = [...el.querySelectorAll('span.truncate')].find(s => s.textContent?.startsWith('Alexandria')) as HTMLElement
      const chevron = el.querySelector('svg:last-of-type')!.getBoundingClientRect()
      const ends = (n: HTMLElement) => ({ truncated: n.scrollWidth > n.clientWidth, overflow: getComputedStyle(n).textOverflow })
      return { rowRight: r.right, paneRight: pane.right, chevronRight: chevron.right, status: ends(line), name: ends(nameEl) }
    })
    expect(geo.rowRight).toBeLessThanOrEqual(geo.paneRight)
    expect(geo.chevronRight).toBeLessThanOrEqual(geo.rowRight)
    expect(geo.status).toEqual({ truncated: true, overflow: 'ellipsis' })
    expect(geo.name).toEqual({ truncated: true, overflow: 'ellipsis' })
    await row(page).hover()
    const tip = page.getByRole('tooltip')
    await expect(tip).toContainText(LONG_STATUS, { timeout: 3000 })
    await expect(tip).toContainText(LONG_NAME)
    await expect(row(page)).toHaveAccessibleName(new RegExp(`${LONG_NAME}, ${LONG_STATUS}`))
    await shot(page, 'desktop-long-status-tooltip')
  })

  test('Tab order is composer, account row, sidebar list; Shift+Tab reverses; Enter, arrows, Escape and Alt+Y work', async ({ page }) => {
    await boot(page)
    await page.locator('[data-nav="messages"]').click()
    await page.getByTestId('sidebar-pane').getByText('Emma Wilson', { exact: true }).first().click()
    const composer = page.getByPlaceholder('Message Emma Wilson', { exact: true })
    const sidebarList = page.getByTestId('sidebar-pane').locator('.focus-zone')
    await composer.click()
    await expect(composer).toBeFocused()
    // Tab from the composer lands on the account row, the fourth area.
    await page.keyboard.press('Tab')
    await expect(row(page)).toBeFocused()
    // The next Tab wraps to the sidebar list; Shift+Tab from there returns to the row.
    await page.keyboard.press('Tab')
    await expect(sidebarList).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(row(page)).toBeFocused()
    // Shift+Tab from the row goes back to the composer.
    await page.keyboard.press('Shift+Tab')
    await expect(composer).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(row(page)).toBeFocused()

    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitemradio', { name: 'Online' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(menu.getByRole('menuitemradio', { name: 'Away' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(row(page)).toBeFocused()

    // Alt+Y from the message list opens the menu.
    await page.locator('[data-message-id]').first().click()
    await expect(row(page)).not.toBeFocused()
    await page.keyboard.press('Alt+y')
    await expect(page.getByRole('menu')).toBeVisible()
    await expect(page.getByRole('menu').getByRole('menuitemradio', { name: 'Online' })).toBeFocused()
  })

  test('the row keeps 48 px in every connection state and recovery actions stay available', async ({ page }, info) => {
    await boot(page)
    const baseline = await rowHeight(page)
    expect(baseline).toBe(48)
    const heights: string[] = []
    const check = async (label: string) => {
      const h = await rowHeight(page)
      heights.push(`${label}=${h}`)
      expect(h).toBe(baseline)
    }
    await check('online')

    // A brief drop that recovers inside the grace window never flashes anything.
    await setConnection(page, 'reconnecting', 1, 30_000)
    await page.waitForTimeout(GRACE_MS - 1200)
    await setConnection(page, 'online')
    await page.waitForTimeout(GRACE_MS)
    await expect(row(page)).toContainText('Online')
    await expect(row(page).locator('.animate-spin')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Cancel reconnection' })).toHaveCount(0)
    await check('brief-drop-recovered')

    // A real outage: within the grace window nothing changes.
    await page.evaluate(() => {
      const w = window as unknown as { __cancelCalls: number; __demoClient: { cancelReconnect: () => void } }
      w.__cancelCalls = 0
      w.__demoClient.cancelReconnect = () => { w.__cancelCalls++ }
    })
    await setConnection(page, 'reconnecting', 2, 30_000)
    await page.waitForTimeout(GRACE_MS - 800)
    await expect(page.getByRole('button', { name: 'Cancel reconnection' })).toHaveCount(0)
    await expect(row(page)).toContainText('Online')

    await expect(row(page)).toContainText(/\d+\s?s/, { timeout: 3000 })
    await check('reconnecting')
    // The hover text is the countdown the row displays.
    await expect(row(page)).toHaveAccessibleName(/\d+\s?s/)
    await shot(page, 'desktop-reconnecting')

    // Recovery actions: presence is disabled, Log out is not.
    await row(page).click()
    const menu = page.getByRole('menu')
    for (const radio of await menu.getByRole('menuitemradio').all()) await expect(radio).toBeDisabled()
    await expect(menu.getByLabel('Status Message')).toBeDisabled()
    await expect(menu.getByRole('button', { name: 'Save' })).toBeDisabled()
    await expect(menu.getByRole('menuitem', { name: /log out/i })).toBeEnabled()
    await shot(page, 'desktop-reconnecting-menu')
    await page.keyboard.press('Escape')
    await check('reconnecting-menu-closed')
    const cancel = page.getByRole('button', { name: 'Cancel reconnection' })
    await expect(cancel).toBeVisible()
    await check('reconnecting-with-cancel')
    await cancel.click()
    expect(await page.evaluate(() => (window as unknown as { __cancelCalls: number }).__cancelCalls)).toBe(1)

    await setConnection(page, 'verifying')
    await expect(row(page)).toContainText('Verifying')
    await check('verifying')

    await setConnection(page, 'online')
    await expect(row(page)).toContainText('Online')
    await expect(cancel).toHaveCount(0)
    await check('recovered')

    await page.evaluate(() => (window as W).__eventsStore!.getState().addSystemNotification('auth-error', 'Sign-in expired', 'Sign in again'))
    await expect(row(page)).toContainText('Sign-in expired')
    await check('sign-in-alert')
    await expect(row(page)).toHaveAccessibleName(/Sign-in expired/)
    await shot(page, 'desktop-alert')
    info.annotations.push({ type: 'row-height', description: heights.join(' ') })
  })

  test('a connection error replaces the sidebar with the login screen, so the row never shows it', async ({ page }) => {
    await boot(page)
    await expect(row(page)).toBeVisible()
    await setConnection(page, 'error')
    await expect(row(page)).toHaveCount(0)
    await expect(page.getByTestId('sidebar-pane')).toHaveCount(0)
  })
})

test.describe('account row (phone)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('FLM-1973: About opens from the phone sheet and Settings, with a way back to the list', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('fluux-advanced-mode', 'true'))
    await boot(page)
    await row(page).tap()
    const menu = page.getByRole('menu')
    await shot(page, 'narrow-menu')
    await menu.getByRole('menuitem', { name: 'Help & info' }).tap()
    await expect(menu.getByRole('menuitem', { name: 'About', exact: true })).toHaveCount(0)
    await shot(page, 'narrow-help')
    await menu.getByRole('menuitem', { name: 'Back' }).tap()
    await menu.getByRole('menuitem', { name: 'About', exact: true }).tap()
    await expect(menu).toHaveCount(0)
    await expect(page).toHaveURL(/#\/settings\/about$/)
    await expect(page.getByText(`Version ${pkg.version}`, { exact: true })).toBeInViewport()
    await shot(page, 'narrow-about')
    await expect(page.getByRole('button', { name: 'Keyboard Shortcuts', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: "What's New", exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Report an issue' })).toBeVisible()
    await page.getByRole('button', { name: 'Back', exact: true }).tap()
    const about = page.getByRole('button', { name: 'About', exact: true })
    await expect(about).toBeInViewport()
    await shot(page, 'narrow-general')
    await about.tap()
    await reloadDemo(page)
    await expect(page).toHaveURL(/#\/settings\/about$/)
    await expect(page.getByText(`Version ${pkg.version}`, { exact: true })).toBeInViewport()
    await page.getByRole('button', { name: 'Back', exact: true }).tap()
    await page.getByRole('button', { name: 'Advanced', exact: true }).tap()
    await expect(page.getByRole('switch', { name: 'Advanced mode' })).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByRole('button', { name: /^(Show|Hide) Console$/ })).toHaveCount(0)
    await shot(page, 'narrow-advanced')
  })

  // FLM-960: the Android capture measured 63 physical pixels at 2.625 DPR (24 CSS px).
  test('keeps the Android gesture edge below the account button without counting it twice', async ({ page, browserName }) => {
    await boot(page)
    const clearance = () => row(page).evaluate(button => innerHeight - button.getBoundingClientRect().bottom)
    const nativeInset = (value: string) => page.evaluate(inset => {
      document.documentElement.style.setProperty('--android-navigation-inset-bottom', inset)
    }, value)
    await expect.poll(clearance, { message: 'ordinary footer gap' }).toBe(8)
    await nativeInset('24px')
    await expect.poll(clearance, { message: 'native inset when env() reports zero' }).toBe(32)

    await page.evaluate(() => { document.documentElement.dataset.keyboardDocked = 'true' })
    await expect.poll(clearance, { message: 'ordinary gap above the docked keyboard' }).toBe(8)
    await page.evaluate(() => { document.documentElement.dataset.keyboardDocked = 'false' })

    if (browserName === 'chromium') {
      const session = await page.context().newCDPSession(page)
      await session.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 24 } })
      const safeArea = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement('span'))
        probe.style.paddingBottom = 'env(safe-area-inset-bottom)'
        const inset = getComputedStyle(probe).paddingBottom
        probe.remove()
        return inset
      })
      expect(safeArea).toBe('24px')
      await expect.poll(clearance, { message: 'matching native and WebView insets' }).toBe(32)
      await nativeInset('0px')
      await expect.poll(clearance, { message: 'WebView inset without a native inset' }).toBe(32)
      await session.detach()
    }
  })

  for (const online of [true, false]) {
    test(`opens a bottom sheet with 44 px rows and Tab wraps once at both ends (${online ? 'online' : 'offline'})`, async ({ page }) => {
      await boot(page)
      if (!online) {
        await setConnection(page, 'reconnecting', 1, 30_000)
        await page.waitForTimeout(GRACE_MS + 300)
      }
      expect(await rowHeight(page)).toBe(48)
      await row(page).tap()
      const sheet = page.getByRole('dialog')
      await expect(sheet).toBeVisible()
      // Let the slide-up animation finish before the picture.
      await page.waitForTimeout(600)
      await shot(page, `phone-sheet-${online ? 'online' : 'offline'}`)
      const rows = await sheet.getByRole('menuitem').evaluateAll(els => els.map(el => el.getBoundingClientRect().height))
      expect(rows.length).toBe(4)
      for (const h of rows) expect(h).toBeGreaterThanOrEqual(44)
      const box = await sheet.boundingBox()
      expect(box!.y + box!.height).toBeGreaterThan(844 - 2)

      const names = () => sheet.evaluate(el => {
        const items = [...el.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled)')]
        const i = items.indexOf(document.activeElement as HTMLElement)
        return { first: i === 0, last: i === items.length - 1, count: items.length, index: i }
      })
      const lastIndex = (await names()).count - 1
      await sheet.evaluate(el => {
        const items = [...el.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled)')]
        items[items.length - 1].focus()
      })
      expect((await names()).last).toBe(true)
      await page.keyboard.press('Tab')
      expect((await names()).index).toBe(0)
      await page.keyboard.press('Shift+Tab')
      expect((await names()).index).toBe(lastIndex)
    })
  }
})

test.describe('About in the landscape drawer', () => {
  test.use({ viewport: { width: 667, height: 375 }, hasTouch: true, isMobile: true })

  test('FLM-1973: either About opener dismisses the drawer before focusing the pane', async ({ page }) => {
    await boot(page)
    const messages = page.locator('[data-nav="messages"]')
    const settings = page.locator('[data-nav="settings"]')
    const backdrop = page.getByTestId('slide-over-backdrop')
    const heading = page.getByRole('heading', { name: 'About', exact: true })
    const version = page.getByText(`Version ${pkg.version}`, { exact: true })
    await page.locator('.sidebar-row').filter({ hasText: 'Emma Wilson' }).first().tap()
    await expect(page.locator('[data-conversation-column]')).toBeVisible()
    await messages.tap()
    await expect(backdrop).toBeVisible()
    await row(page).tap()
    await page.getByRole('menuitem', { name: 'About', exact: true }).tap()
    await expect(page).toHaveURL(/#\/settings\/about$/)
    await expect(backdrop).toHaveCount(0)
    await expect(heading).toBeFocused()
    await expect(version).toBeInViewport()
    await settings.tap()
    await expect(backdrop).toBeVisible()
    await page.getByRole('button', { name: 'About', exact: true }).tap()
    await expect(page).toHaveURL(/#\/settings\/about$/)
    await expect(backdrop).toHaveCount(0)
    await expect(heading).toBeFocused()
    await expect(version).toBeInViewport()
  })
})

test.describe('account row (short phone viewport)', () => {
  test.use({ viewport: { width: 390, height: 420 }, hasTouch: true, isMobile: true })

  test('the sheet stays inside the viewport, scrolls, and every item is reachable', async ({ page }) => {
    await boot(page)
    expect(await rowHeight(page)).toBe(48)
    await row(page).tap()
    const sheet = page.getByRole('dialog')
    await expect(sheet).toBeVisible()
    await page.waitForTimeout(600)
    const geo = await sheet.evaluate(el => {
      const scroller = [...el.querySelectorAll<HTMLElement>('div')].find(d => getComputedStyle(d).overflowY === 'auto')!
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom, scrolls: scroller.scrollHeight > scroller.clientHeight }
    })
    expect(geo.top).toBeGreaterThanOrEqual(0)
    expect(geo.bottom).toBeLessThanOrEqual(420)
    expect(geo.scrolls).toBe(true)
    await shot(page, 'phone-short-sheet')
    // Log out, the last item, is reachable by scrolling and by keyboard.
    const logout = sheet.getByRole('menuitem', { name: /log out/i })
    await logout.scrollIntoViewIfNeeded()
    await expect(logout).toBeInViewport()
    await sheet.getByRole('menuitem', { name: 'Help & info' }).focus()
    await page.keyboard.press('Shift+Tab')
    await expect(logout).toBeFocused()
    await expect(logout).toBeInViewport()
    // Help and info is a second page, with a back row first, and its items are reachable too.
    await sheet.getByRole('menuitem', { name: 'Help & info' }).tap()
    const back = sheet.getByRole('menuitem', { name: 'Back' })
    await expect(back).toBeFocused()
    await shot(page, 'phone-short-help')
    for (const name of ["What's New", 'Report an issue']) {
      const item = sheet.getByRole('menuitem', { name })
      await item.scrollIntoViewIfNeeded()
      await expect(item).toBeInViewport()
    }
    await expect(sheet.getByRole('menuitem', { name: /shortcuts|console/i })).toHaveCount(0)
    const report = sheet.getByRole('menuitem', { name: 'Report an issue' })
    await report.focus()
    await page.keyboard.press('Tab')
    await expect(back).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(report).toBeFocused()
    await back.tap()
    await expect(sheet.getByRole('menuitem', { name: 'Help & info' })).toBeFocused()
    // Escape on the help page closes the whole sheet.
    await sheet.getByRole('menuitem', { name: 'Help & info' }).tap()
    await expect(back).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
  })
})

test.describe('account row (very short phone viewport)', () => {
  test.use({ viewport: { width: 390, height: 145 }, hasTouch: true, isMobile: true })

  test('the help page itself overflows, scrolls to an item that opens, and the sheet reopens on its main page', async ({ page }) => {
    await boot(page)
    await row(page).tap()
    const sheet = page.getByRole('dialog')
    await expect(sheet).toBeVisible()
    await page.waitForTimeout(600)
    await sheet.getByRole('menuitem', { name: 'Help & info' }).tap()
    await expect(sheet.getByRole('menuitem', { name: 'Back' })).toBeFocused()
    const overflow = () => sheet.evaluate(el => {
      const scroller = [...el.querySelectorAll<HTMLElement>('div')].find(d => getComputedStyle(d).overflowY === 'auto')!
      return { scrolls: scroller.scrollHeight > scroller.clientHeight, bottom: el.getBoundingClientRect().bottom }
    })
    const geo = await overflow()
    expect(geo.scrolls).toBe(true)
    expect(geo.bottom).toBeLessThanOrEqual(145)
    await shot(page, 'phone-tiny-help')
    const report = sheet.getByRole('menuitem', { name: 'Report an issue' })
    await report.scrollIntoViewIfNeeded()
    await expect(report).toBeInViewport()
    await sheet.getByRole('menuitem', { name: "What's New" }).tap()
    await expect(page.getByRole('heading', { name: "What's New", exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await row(page).tap()
    await expect(page.getByRole('dialog').getByRole('menuitem', { name: 'Help & info' })).toBeVisible()
    await expect(page.getByRole('dialog').getByRole('menuitem', { name: 'Back' })).toHaveCount(0)
  })
})

// The desktop shell below the flyout's needs: only native window IPC is replaced, so this
// proves the rendered layout and focus in the real app code, not a native window manager.
test.describe('account row (desktop shell stand-in, narrow window)', () => {
  test.use({ viewport: { width: 360, height: 700 } })

  const asDesktopShell = (page: Page) => page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'Win32', configurable: true })
    Object.defineProperty(Navigator.prototype, 'userAgent', {
      get: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36', configurable: true,
    })
    localStorage.setItem('fluux:disable-tcp-proxy', 'true')
    const callbacks = new Map<number, unknown>()
    let next = 0
    const w = window as unknown as Record<string, unknown>
    w.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: (callback: unknown) => { callbacks.set(++next, callback); return next },
      unregisterCallback: (id: number) => callbacks.delete(id),
      convertFileSrc: (file: string) => file,
      invoke: async (command: string) => {
        if (command === 'plugin:window|is_decorated' || command === 'plugin:window|is_fullscreen' || command === 'plugin:window|is_maximized') return false
        if (command === 'plugin:event|listen') return ++next
        return null
      },
    }
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} }
  })

  // A narrow desktop window shows the conversation pane first; the sidebar is one Back away.
  const openAccountMenu = async (page: Page) => {
    const back = page.getByRole('button', { name: 'Back to conversations' })
    await expect(back).toBeVisible()
    await back.click()
    await expect(row(page)).toBeInViewport()
    await row(page).click()
  }

  test('at 360 px one full-width menu shows Help & info as a page, with Back, inside the window', async ({ page }) => {
    await asDesktopShell(page)
    await boot(page)
    await openAccountMenu(page)
    const menu = page.getByRole('menu')
    await menu.getByRole('menuitem', { name: 'Help & info' }).hover()
    await expect(menu).toHaveCount(1)
    await menu.getByRole('menuitem', { name: 'Help & info' }).click()
    await expect(menu).toHaveCount(1)
    const back = menu.getByRole('menuitem', { name: 'Back' })
    await expect(back).toBeFocused()
    const box = (await menu.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(360)
    for (const name of ["What's New", 'Keyboard Shortcuts', 'Report an issue']) {
      const item = await menu.getByRole('menuitem', { name }).boundingBox()
      expect(item!.x).toBeGreaterThanOrEqual(box.x)
      expect(item!.x + item!.width).toBeLessThanOrEqual(box.x + box.width + 1)
    }
    await shot(page, 'desktop-narrow-help-page')
    await page.keyboard.press('ArrowLeft')
    await expect(menu.getByRole('menuitem', { name: 'Help & info' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(back).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu.getByRole('menuitem', { name: 'Help & info' })).toBeFocused()
    await menu.getByRole('menuitem', { name: 'About', exact: true }).click()
    await expect(page).toHaveURL(/#\/settings\/about$/)
    await expect(page.getByRole('heading', { name: 'About', exact: true })).toBeFocused()
    await expect(page.getByRole('button', { name: 'Keyboard Shortcuts', exact: true })).toBeVisible()
  })

  test('with 150% text in a 768 px window the panels no longer fit, so help is a page', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 700 })
    await asDesktopShell(page)
    await boot(page)
    await page.addStyleTag({ content: 'html { font-size: 24px !important; }' })
    await row(page).click()
    const menu = page.getByRole('menu')
    await menu.getByRole('menuitem', { name: 'Help & info' }).click()
    await expect(menu).toHaveCount(1)
    await expect(menu.getByRole('menuitem', { name: 'Back' })).toBeFocused()
    const box = (await menu.boundingBox())!
    expect(box.width).toBeGreaterThan(300)
    expect(box.x + box.width).toBeLessThanOrEqual(768)
    await shot(page, 'desktop-scaled-help-page')
  })

  test('a resize across the fit boundary keeps focus inside the menu in both directions', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await asDesktopShell(page)
    await boot(page)
    await page.addStyleTag({ content: 'html { font-size: 24px !important; }' })
    await row(page).click()
    const menu = page.getByRole('menu').first()
    await menu.getByRole('menuitem', { name: 'Help & info' }).focus()
    await page.keyboard.press('Enter')
    const flyout = page.getByRole('menu', { name: 'Help & info' })
    await expect(flyout.getByRole('menuitem', { name: "What's New" })).toBeFocused()
    await page.mouse.move(1200, 20)
    await page.setViewportSize({ width: 768, height: 700 })
    await expect(page.getByRole('menu')).toHaveCount(1)
    await expect(page.getByRole('menuitem', { name: 'Back' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('menuitem', { name: "What's New" })).toBeFocused()
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(page.getByRole('menu')).toHaveCount(2)
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[role=menu]'))).toBe(true)
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('menu', { name: 'Help & info' }).getByRole('menuitem').nth(1)).toBeFocused()
  })

  test('in a right-to-left script the Back page closes with ArrowRight', async ({ page }) => {
    await asDesktopShell(page)
    await boot(page)
    await page.evaluate(() => { document.documentElement.dir = 'rtl' })
    await openAccountMenu(page)
    const menu = page.getByRole('menu')
    await menu.getByRole('menuitem', { name: 'Help & info' }).focus()
    await page.keyboard.press('ArrowLeft')
    await expect(menu.getByRole('menuitem', { name: 'Back' })).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(menu.getByRole('menuitem', { name: 'Back' })).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(menu.getByRole('menuitem', { name: 'Help & info' })).toBeFocused()
  })
})
