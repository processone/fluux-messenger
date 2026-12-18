import { expect, test, type Locator, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { chatStore, connectionStore, roomStore } from '@fluux/sdk/stores'
import { ANNOUNCEMENTS_ROOM_JID, BOARD_ROOM_JID, DESIGN_ROOM_JID, ROOM_JID } from '../apps/fluux/src/demo/constants'
import { bootDemo } from './harness/demoBoot'

const chips = (page: Page) => page.getByTestId('pinned-chips').locator('[data-pin-jid]')
const names = (page: Page) => chips(page).locator(':scope > span[dir="auto"]').allTextContents()

async function boot(page: Page, width: number, height = 844) {
  await page.setViewportSize({ width, height })
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => (window as unknown as { __demoClient: DemoClient }).__demoClient.stopAnimation())
}

test('pins a chat and a room, reorders them, opens one and saves the order', async ({ page }) => {
  await boot(page, 1280)
  await expect(page.getByTestId('pinned-chips')).toHaveCount(0)

  await page.locator('[data-nav="messages"]').click()
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin chat' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])

  await page.locator('[data-nav="rooms"]').click()
  await page.getByRole('complementary').getByText('Design Review', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin room' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson', 'Design Review'])

  // The row menu now offers the opposite action; pinning twice adds nothing.
  await page.getByRole('complementary').getByText('Design Review', { exact: true }).click({ button: 'right' })
  await expect(page.getByRole('button', { name: 'Unpin room' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson', 'Design Review'])

  // Move right / left from the chip menu; the ends are disabled.
  await chips(page).first().click({ button: 'right' })
  await expect(page.getByRole('button', { name: 'Move left' })).toBeDisabled()
  await page.getByRole('button', { name: 'Move right' }).click()
  await expect.poll(() => names(page)).toEqual(['Design Review', 'Emma Wilson'])
  await page.screenshot({ path: test.info().outputPath('pinned-bar.png'), clip: { x: 0, y: 0, width: 1280, height: 60 } })

  // Clicking a chip opens its conversation and highlights it.
  await chips(page).filter({ hasText: 'Emma Wilson' }).click()
  await expect(page.getByRole('heading', { name: 'Emma Wilson', exact: true })).toBeVisible()
  await expect(chips(page).filter({ hasText: 'Emma Wilson' })).toHaveAttribute('aria-current', 'true')

  // The saved list, which a reload hydrates from, holds the same order. The demo wipes
  // storage on load, so the reload itself is covered by the store's unit tests.
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('fluux:pinned-conversations') ?? '{}').pins.map((p: { jid: string }) => p.jid))
  expect(saved).toEqual(['design@conference.fluux.chat', 'emma@fluux.chat'])

  // Unpin from the keyboard.
  await chips(page).first().focus()
  await page.keyboard.press('Shift+F10')
  await page.getByRole('button', { name: 'Unpin', exact: true }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])
})

// Intent: the conversation header's ⋯ menu pins and unpins the open chat or room, like the sidebar row menu.
test('pins and unpins from the conversation header menu', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Emma Wilson', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Pin chat' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])

  await page.locator('[data-nav="rooms"]').click()
  await page.getByRole('complementary').getByText('Design Review', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Show room info: Design Review', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Room actions' }).click()
  await page.getByRole('menuitem', { name: 'Pin room' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson', 'Design Review'])

  await page.getByRole('button', { name: 'Room actions' }).click()
  await page.getByRole('menuitem', { name: 'Unpin room' }).click()
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])
})

// Intent: Alt+P pins and unpins the open chat or room from the keyboard, as the captain asked.
test('pins and unpins the open conversation with Alt+P', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click()
  await expect(page.locator('[data-conversation-thread="emma@fluux.chat"]')).toBeVisible()
  await page.keyboard.press('Alt+KeyP')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])
  // Unpin and pin again with the focus in the message box, where Alt+P must still work.
  const composer = page.locator('textarea, [contenteditable="true"]').last()
  await composer.click()
  await page.keyboard.press('Alt+KeyP')
  await expect(page.getByTestId('pinned-chips')).toHaveCount(0)
  await page.keyboard.press('Alt+KeyP')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])

  await page.locator('[data-nav="rooms"]').click()
  await page.getByRole('complementary').getByText('Design Review', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Show room info: Design Review' })).toBeVisible()
  await page.keyboard.press('Alt+KeyP')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson', 'Design Review'])
  await page.keyboard.press('Alt+KeyP')
  await expect.poll(() => names(page)).toEqual(['Emma Wilson'])
})

const help = (page: Page) => page.locator('[data-modal="true"]').filter({
  has: page.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true }),
})
const pinHelp = (page: Page) => help(page).getByRole('heading', { name: 'Pinned conversations', exact: true }).locator('..')

// Intent: the requested shortcut is discoverable in help and names the exact pin it opens.
for (const { os, navigatorPlatform, modifier, firstKey, range, toggle } of [
  { os: 'macos', navigatorPlatform: 'MacIntel', modifier: 'Meta', firstKey: '⌘ 1', range: '⌘ 1–9', toggle: '⌥ P' },
  { os: 'linux', navigatorPlatform: 'Linux x86_64', modifier: 'Control', firstKey: 'Ctrl+1', range: 'Ctrl+1–9', toggle: 'Alt+P' },
  { os: 'windows', navigatorPlatform: 'Win32', modifier: 'Control', firstKey: 'Ctrl+1', range: 'Ctrl+1–9', toggle: 'Alt+P' },
] as const) {
  test(`shows the pinned shortcuts in the ${os} desktop tooltip and help`, async ({ page }) => {
    // Win+digit belongs to the Windows taskbar and must not be announced by Fluux.
    const accessibleKey = (slot: number) => os === 'windows' ? `Control+${slot}` : `Meta+${slot} Control+${slot}`
    await page.addInitScript((value) => Object.defineProperty(navigator, 'platform', { value }), navigatorPlatform)
    await boot(page, 1280)
    await page.evaluate((os) => {
      const demo = window as unknown as {
        __installNotificationSettingsFixture: (authorization: string, badges: string, host: { shell: 'desktop'; os: 'macos' | 'linux' | 'windows' }) => void
      }
      demo.__installNotificationSettingsFixture('granted', 'enabled', { shell: 'desktop', os })
    }, os)
    // Navigation re-renders the layout under the fixture's desktop capabilities.
    await page.locator('[data-nav="rooms"]').click()
    await page.locator('[data-nav="messages"]').click()

    await page.keyboard.press('Control+?')
    await expect(pinHelp(page).getByText('Open pinned conversation', { exact: true })).toBeVisible()
    await expect(pinHelp(page).getByText('Pin or unpin conversation', { exact: true })).toBeVisible()
    await expect(pinHelp(page).locator('kbd')).toHaveText([range, toggle])
    await page.keyboard.press('Escape')
    await expect(help(page)).toHaveCount(0)

    await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin chat', exact: true }).click()
    const emma = chips(page).filter({ hasText: 'Emma Wilson' })
    await emma.hover()
    const tooltip = page.getByRole('tooltip').filter({ has: page.getByText('Emma Wilson', { exact: true }) })
    await expect(tooltip.locator('kbd')).toHaveText(firstKey)
    await expect(emma).toHaveAttribute('aria-keyshortcuts', accessibleKey(1))
    await expect(emma).not.toHaveAttribute('aria-current')
    await page.keyboard.press(`${modifier}+Digit1`)
    await expect(emma).toHaveAttribute('aria-current', 'true')

    await page.locator('[data-nav="rooms"]').click()
    await page.getByRole('complementary').getByText('Design Review', { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin room', exact: true }).click()
    await page.keyboard.press(`${modifier}+Digit1`)
    await expect(emma).toHaveAttribute('aria-current', 'true')
    const design = chips(page).filter({ hasText: 'Design Review' })
    await design.focus()
    const designHint = page.getByRole('tooltip').filter({ has: page.getByText('Design Review', { exact: true }) })
    await expect(designHint).toBeVisible()
    await expect(design).toHaveAttribute('aria-keyshortcuts', accessibleKey(2))
    const centerError = async () => {
      const [tab, hint] = await Promise.all([design.boundingBox(), designHint.boundingBox()])
      return tab && hint ? Math.abs(tab.x + tab.width / 2 - hint.x - hint.width / 2) : Infinity
    }
    await expect.poll(centerError).toBeLessThan(2)

    // Keyboard unpinning leaves the room button focused while the chat before it disappears.
    await expect(page.locator('[data-conversation-thread="emma@fluux.chat"]')).toBeVisible()
    await page.keyboard.press('Alt+KeyP')
    await expect(emma).toHaveCount(0)
    await expect(design).toBeFocused()
    await expect(designHint.locator('kbd')).toHaveText(firstKey)
    await expect(design).toHaveAttribute('aria-keyshortcuts', accessibleKey(1))
    await expect.poll(centerError, { message: 'the open hint follows the pin after unpinning the preceding chip' }).toBeLessThan(2)
  })
}

// Intent: the requested hints must not claim desktop-only keys in the browser.
test('shows only the available pinning shortcut in wide web help', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Linux x86_64' }))
  await boot(page, 1280)
  await page.keyboard.press('Control+?')
  await expect(pinHelp(page).getByText('Pin or unpin conversation', { exact: true })).toBeVisible()
  await expect(pinHelp(page).locator('kbd')).toHaveText(['Alt+P'])
  await expect(help(page).getByText('Open pinned conversation', { exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(help(page)).toHaveCount(0)

  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin chat', exact: true }).click()
  const emma = chips(page).filter({ hasText: 'Emma Wilson' })
  await expect(emma).not.toHaveAttribute('aria-keyshortcuts')
  await emma.hover()
  const tooltip = page.getByRole('tooltip').filter({ has: page.getByText('Emma Wilson', { exact: true }) })
  await expect(tooltip).toHaveText('Emma Wilson')
  await expect(tooltip.locator('kbd')).toHaveCount(0)
})

test('offers a pin entry without the app bar or Alt+P on a narrow window', async ({ page }) => {
  await boot(page, 390)
  await page.locator('[data-nav="messages"]').click()
  await page.getByRole('complementary').getByText('Emma Wilson', { exact: true }).click({ button: 'right' })
  await expect(page.getByRole('button', { name: 'Pin chat', exact: true })).toBeVisible()
  await expect(page.getByTestId('pinned-chips')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await sidebar(page).getByRole('button', { name: /recruiter/i }).click()
  const preview = page.getByRole('main')
  await expect(preview.getByText('Message request', { exact: true })).toBeVisible()
  await expect(preview.getByRole('button', { name: 'More actions', exact: true })).toHaveCount(0)
  await page.keyboard.press('Alt+KeyP')
  expect(await page.evaluate(() => localStorage.getItem('fluux:pinned-conversations'))).toBeNull()
  await preview.getByRole('button', { name: 'Back', exact: true }).click()
  await sidebar(page).getByText('Emma Wilson', { exact: true }).click()
  await page.keyboard.press('Alt+KeyP')
  await expect(page.getByTestId('pinned-chips')).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('fluux:pinned-conversations'))).toBeNull()
})

// Intent: however narrow the window gets, the chips fold into +N and the bar keeps at least 160 px free to drag.
test('keeps 160 px of the bar free while pins fold into +N', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  const rows = page.getByRole('complementary').locator('[data-conv-id]')
  const total = Math.min(await rows.count(), 8)
  expect(total).toBeGreaterThanOrEqual(6)
  for (let i = 0; i < total; i++) {
    await rows.nth(i).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin chat' }).click()
  }
  await expect.poll(async () => (await chips(page).count())).toBeGreaterThan(0)
  const freeWidth = () => page.evaluate(() => {
    const row = document.querySelector('[data-testid="pinned-chips"]') as HTMLElement
    const pill = document.querySelector('.window-drag-region [aria-label="Open command palette"]') as HTMLElement
    return Math.round(pill.getBoundingClientRect().left - row.getBoundingClientRect().right)
  })
  let previousVisible = Infinity
  for (const width of [1280, 1000, 800]) {
    await page.setViewportSize({ width, height: 844 })
    await expect.poll(freeWidth).toBeGreaterThanOrEqual(160)
    const visible = await chips(page).count()
    expect(visible).toBeLessThanOrEqual(previousVisible)
    previousVisible = visible
    const hidden = total - visible
    if (hidden > 0) await expect(page.locator('[data-pin-more]')).toHaveText(`+${hidden}`)
    else await expect(page.locator('[data-pin-more]')).toHaveCount(0)
  }
  expect(previousVisible).toBeLessThan(total)
  await page.screenshot({ path: test.info().outputPath('folded-bar.png'), clip: { x: 0, y: 0, width: 800, height: 60 } })
})

// Intent: pinned one-to-one contacts show live presence, but room pins do not.
test('shows live presence on pinned contacts in the bar and overflow, but never on rooms', async ({ page }) => {
  await boot(page, 1440)
  const sidebar = page.getByRole('complementary')
  const contactJid = 'emma@fluux.chat'
  const contactPin = page.locator(`[data-pin-jid="${contactJid}"]`)
  const roomPin = page.locator('[data-pin-jid="design@conference.fluux.chat"]')
  const desktop = `${contactJid}/desktop`

  await page.locator('[data-nav="messages"]').click()
  for (const name of ['James Chen', 'Sophia Rodriguez', 'Olivia Park', 'Mia Thompson', 'Liam Brooks', 'Ava Martinez', 'Emma Wilson']) {
    await sidebar.getByText(name, { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin chat' }).click()
  }
  await page.locator('[data-nav="rooms"]').click()
  await sidebar.getByText('Design Review', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin room' }).click()

  const contactPill = contactPin.locator('.rounded-full.border-2')
  const roomPill = roomPin.locator('.rounded-full.border-2')
  await expect(roomPin).toBeVisible()
  await expect(roomPill).toHaveCount(0)
  await expect(contactPill).toBeVisible()
  await expect(contactPill).toHaveAttribute('style', /--fluux-presence-online\b/)

  await page.evaluate(fullJid => (window as unknown as { __demoClient: DemoClient }).__demoClient.emitSDK('contacts:presence', {
    fullJid, show: 'away', priority: 5, statusMessage: 'Back soon',
  }), desktop)
  await expect(contactPill).toHaveAttribute('style', /--fluux-presence-away\b/)

  await page.evaluate(fullJid => (window as unknown as { __demoClient: DemoClient }).__demoClient.emitSDK('contacts:presence-offline', { fullJid }), desktop)
  await expect(contactPill).toHaveAttribute('style', /--fluux-presence-offline\b/)

  await page.setViewportSize({ width: 800, height: 844 })
  await expect(contactPin).toHaveCount(0)
  await expect(roomPin).toHaveCount(0)
  await page.locator('[data-pin-more]').click()
  await expect(roomPin).toBeVisible()
  await expect(roomPill).toHaveCount(0)
  await expect(contactPill).toBeVisible()
  await expect(contactPill).toHaveAttribute('style', /--fluux-presence-offline\b/)
  const menuBackground = await roomPin.locator('..').evaluate(menu => getComputedStyle(menu).backgroundColor)
  await expect(contactPill).toHaveCSS('border-top-color', menuBackground)
})

const sidebar = (page: Page) => page.getByRole('complementary')
const chatRows = (page: Page) => sidebar(page).locator('[data-conv-id]')
const roomRows = (page: Page) => sidebar(page).locator('[data-room-jid]')
const firstRoomUnder = (page: Page, heading: string) => sidebar(page).getByRole('heading', { name: heading, exact: true })
  .locator('xpath=following-sibling::*[1]').locator('[data-room-jid]')
const rowIds = (rows: Locator, attr: string) => rows.evaluateAll((elements, name) => elements.map((row) => row.getAttribute(name)), attr)
const pinnedMarker = (row: Locator) => row.getByRole('img', { name: 'Pinned', exact: true })
const pinMenuAction = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const panelRow = (rows: Locator, page: Page, name: string) => rows.filter({ has: page.getByText(name, { exact: true }) })

// FLM-1426: pointer hover can highlight a different row without changing its keyboard target.
test('Enter and the keyboard menu act on the focused row despite pointer hover', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  const rows = chatRows(page)
  const james = panelRow(rows, page, 'James Chen')
  const emma = panelRow(rows, page, 'Emma Wilson')
  await james.focus()
  await page.keyboard.press('Shift+F10')
  await pinMenuAction(page, 'Pin chat').press('Enter')
  await expect(james).toBeFocused()
  await emma.hover()
  await expect(emma).toHaveClass(/(?:^|\s)bg-fluux-hover(?:\s|$)/)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'James Chen', exact: true })).toBeVisible()
  await expect(james).toBeFocused()
  await page.keyboard.press('Shift+F10')
  await expect(pinMenuAction(page, 'Unpin chat')).toBeFocused()
})

function holdChatCache(page: Page, jid: string) {
  return page.evaluateHandle(heldJid => {
    const { __chatStore: store } = window as unknown as { __chatStore: typeof chatStore }
    const { activateConversation, loadMessagesFromCache } = store.getState()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const starts: string[] = []
    const reads: string[] = []
    const held: Promise<void>[] = []
    store.setState({
      activateConversation: id => {
        if (id) starts.push(id)
        const activation = activateConversation(id)
        if (id === heldJid) held.push(activation)
        return activation
      },
      loadMessagesFromCache: async (id, opts) => {
        reads.push(id)
        if (id === heldJid) await gate
        return loadMessagesFromCache(id, opts)
      },
    })
    return { starts, reads, release: async () => { release(); await Promise.all(held) } }
  }, jid)
}

// FLM-1426: a keyboard pin action follows the row as it moves; Alt+Arrow uses the new visual order.
test('keyboard pinning follows the chat through reorder and leaves it in Archive when archived', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  const rows = chatRows(page)
  const emma = 'emma@fluux.chat'
  const james = 'james@fluux.chat'
  const emmaRow = rows.and(page.locator(`[data-conv-id="${emma}"]`))
  const jamesRow = rows.and(page.locator(`[data-conv-id="${james}"]`))
  await expect(jamesRow).toBeVisible()
  const initial = await rowIds(rows, 'data-conv-id')
  const remaining = initial.filter(id => id !== emma && id !== james)

  await jamesRow.focus()
  await page.keyboard.press('Shift+F10')
  await expect(pinMenuAction(page, 'Pin chat')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(jamesRow).toBeFocused()
  await expect(pinnedMarker(jamesRow)).toHaveCount(1)
  await expect(jamesRow.getByRole('button')).toHaveCount(0)
  await emmaRow.click({ button: 'right' })
  await pinMenuAction(page, 'Pin chat').click()
  await expect.poll(() => rowIds(rows, 'data-conv-id')).toEqual([james, emma, ...remaining])

  await chips(page).filter({ hasText: 'Emma Wilson' }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Move left', exact: true }).click()
  await expect.poll(() => rowIds(rows, 'data-conv-id')).toEqual([emma, james, ...remaining])
  await expect(sidebar(page).getByRole('heading', { name: /Message requests/ })).toBeVisible()
  await expect(emmaRow.locator('.sidebar-row-time')).toBeVisible()

  await emmaRow.click()
  await expect(page.getByRole('heading', { name: 'Emma Wilson', exact: true })).toBeVisible()
  await emmaRow.focus()
  await page.keyboard.press('Control+Alt+ArrowDown')
  await expect(page.getByRole('heading', { name: 'James Chen', exact: true })).toBeVisible()
  await expect(jamesRow).toBeFocused()
  await expect(jamesRow).toHaveClass(/bg-fluux-sidebar-item-active\b/)
  await expect(emmaRow).not.toHaveClass(/bg-fluux-sidebar-item-active\b/)
  await page.keyboard.press('Shift+F10')
  await expect(pinMenuAction(page, 'Unpin chat')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(jamesRow).toBeFocused()

  const emmaChip = chips(page).and(page.locator(`[data-pin-jid="${emma}"]`))
  const jamesThread = page.getByRole('main').locator(`[data-conversation-thread="${james}"]`)
  await expect(jamesThread).toBeVisible()
  const cache = await holdChatCache(page, emma)
  try {
    await emmaChip.focus()
    await page.keyboard.press('Enter')
    const pending = page.locator(`[data-opening-chat="${emma}"]`)
    await expect(pending.getByRole('heading', { name: 'Emma Wilson', exact: true })).toBeVisible()
    await expect(emmaChip).toBeFocused()
    await emmaRow.focus()
    await page.keyboard.press('Control+Alt+ArrowDown')
    await expect(jamesRow).toBeFocused()
    await expect(pending).toHaveCount(0)
  } finally {
    await cache.evaluate(observation => observation.release())
    await cache.dispose()
  }
  await expect(jamesThread).toBeVisible()
  await sidebar(page).locator('.focus-zone').focus()
  await page.keyboard.press('ArrowUp')
  await expect(emmaRow).toBeFocused()

  await jamesRow.click({ button: 'right' })
  await pinMenuAction(page, 'Archive').click()
  await expect(jamesRow).toHaveCount(0)
  await expect(chips(page).filter({ hasText: 'James Chen' })).toBeVisible()
  await page.getByRole('button', { name: 'Show archived conversations' }).click()
  await expect(pinnedMarker(jamesRow)).toHaveCount(1)
  await jamesRow.click({ button: 'right' })
  await pinMenuAction(page, 'Unpin chat').click()
  await expect(pinnedMarker(jamesRow)).toHaveCount(0)
  await expect(jamesRow).toHaveCount(1)
})

// FLM-1602: pinning must not move rooms out of their section or its count.
// FLM-1426: Alt+Arrow skips unjoined bookmarks, even when pinned.
test('room pins go first within their counted sections and navigation skips unjoined rooms', async ({ page }) => {
  await boot(page, 1280)
  await page.evaluate(jid => {
    const { __roomStore } = window as unknown as { __roomStore: typeof roomStore }
    __roomStore.getState().addRoom({
      jid, name: 'Announcements', nickname: 'You', joined: false, isBookmarked: true, autojoin: false,
      unreadCount: 0, mentionsCount: 0, typingUsers: new Set(), occupants: new Map(),
    })
  }, ANNOUNCEMENTS_ROOM_JID)
  await page.locator('[data-nav="rooms"]').click()
  const rows = roomRows(page)
  const board = rows.and(page.locator(`[data-room-jid="${BOARD_ROOM_JID}"]`))
  const design = rows.and(page.locator(`[data-room-jid="${DESIGN_ROOM_JID}"]`))
  await expect(firstRoomUnder(page, 'Bookmarked — 2')).toHaveAttribute('data-room-jid', ANNOUNCEMENTS_ROOM_JID)
  await board.click({ button: 'right' })
  await pinMenuAction(page, 'Pin room').click()
  await design.click({ button: 'right' })
  await pinMenuAction(page, 'Pin room').click()
  await expect(firstRoomUnder(page, 'Bookmarked — 2')).toHaveAttribute('data-room-jid', BOARD_ROOM_JID)
  await expect(firstRoomUnder(page, 'Joined — 2')).toHaveAttribute('data-room-jid', DESIGN_ROOM_JID)
  await expect.poll(() => rowIds(rows, 'data-room-jid')).toEqual([DESIGN_ROOM_JID, ROOM_JID, BOARD_ROOM_JID, ANNOUNCEMENTS_ROOM_JID])
  await expect(pinnedMarker(board)).toHaveCount(1)

  await rows.and(page.locator(`[data-room-jid="${ROOM_JID}"]`)).click()
  await expect(page.getByRole('button', { name: 'Show room info: Team Chat' })).toBeVisible()
  await page.keyboard.press('Control+Alt+ArrowUp')
  await expect(page.getByRole('button', { name: 'Show room info: Design Review' })).toBeVisible()
  await page.keyboard.press('Control+Alt+ArrowUp')
  await expect(page.getByRole('button', { name: 'Show room info: Design Review' })).toBeVisible()
  await board.click()
  await expect(page.getByRole('button', { name: 'Join room to participate' })).toBeVisible()

  await board.focus()
  await page.keyboard.press('Shift+F10')
  await pinMenuAction(page, 'Unpin room').focus()
  await page.keyboard.press('Enter')
  await expect(board).toBeFocused()
  await expect(firstRoomUnder(page, 'Bookmarked — 2')).toHaveAttribute('data-room-jid', ANNOUNCEMENTS_ROOM_JID)
})

type PinnedJoinDemo = { __demoClient: DemoClient; __releasePinnedJoin?: () => Promise<void> }

// FLM-1426: a pinned bookmark keeps the existing password-required join flow.
// FLM-1602: the pin and counts stay put until the service confirms the join.
test('a pinned bookmark stays in its section until the room password succeeds', async ({ page }, info) => {
  await boot(page, 1280)
  await page.evaluate(jid => {
    const demo = window as unknown as PinnedJoinDemo
    // Hold the first demo service response; leave the SDK's join state machine running.
    const transport = demo.__demoClient as unknown as {
      beginStanzaSend(stanza: { name: string; attrs: { to?: string } }): Promise<void>
    }
    const send = transport.beginStanzaSend.bind(transport)
    transport.beginStanzaSend = async stanza => {
      if (stanza.name === 'presence' && stanza.attrs.to?.startsWith(`${jid}/`)) {
        demo.__releasePinnedJoin = () => {
          transport.beginStanzaSend = send
          return send(stanza)
        }
        return
      }
      return send(stanza)
    }
  }, BOARD_ROOM_JID)
  await page.locator('[data-nav="rooms"]').click()
  const board = roomRows(page).and(page.locator(`[data-room-jid="${BOARD_ROOM_JID}"]`))
  const joinedBeforeConfirmation = sidebar(page).getByRole('heading', { name: 'Joined — 2', exact: true })
  const joining = board.getByText('Joining...', { exact: true })
  await board.click({ button: 'right' })
  await pinMenuAction(page, 'Pin room').click()
  await expect(pinnedMarker(board)).toHaveCount(1)
  await board.click({ button: 'right' })
  await pinMenuAction(page, 'Join room').click()
  await page.waitForFunction(() => !!(window as unknown as PinnedJoinDemo).__releasePinnedJoin)
  await expect(joining).toBeVisible()
  await expect(board.locator('svg.animate-spin')).toBeVisible()
  await expect(firstRoomUnder(page, 'Bookmarked — 1')).toHaveAttribute('data-room-jid', BOARD_ROOM_JID)
  await expect(joinedBeforeConfirmation).toBeVisible()
  await page.evaluate(() => (window as unknown as PinnedJoinDemo).__releasePinnedJoin!())
  const password = page.getByLabel('Password', { exact: true })
  await expect(password).toBeVisible()
  await expect(joining).toHaveCount(0)
  await expect(firstRoomUnder(page, 'Bookmarked — 1')).toHaveAttribute('data-room-jid', BOARD_ROOM_JID)
  await expect(joinedBeforeConfirmation).toBeVisible()
  if (info.repeatEachIndex === 0) await page.screenshot({ path: info.outputPath('pinned-room-password.png') })
  await password.fill('fluux')
  await password.press('Enter')
  await expect.poll(() => page.evaluate(jid => {
    const { __roomStore } = window as unknown as { __roomStore: typeof roomStore }
    return __roomStore.getState().getRoom(jid)?.joined
  }, BOARD_ROOM_JID)).toBe(true)
  await expect(firstRoomUnder(page, 'Joined — 3')).toHaveAttribute('data-room-jid', BOARD_ROOM_JID)
  await expect(sidebar(page).getByRole('heading', { name: /^Bookmarked/ })).toHaveCount(0)
  await board.click()
  await expect(page.getByRole('button', { name: 'Show room info: Board' })).toBeVisible()
  await expect(page.getByRole('main').getByRole('combobox')).toBeVisible()
  await expect(pinnedMarker(board)).toHaveCount(1)
})

// FLM-1426: pin promotion leaves the drag target and attachment staging on the existing row.
test('a pinned chat highlights a file drop and stages it in the right thread', async ({ page }, info) => {
  await boot(page, 1280)
  await page.evaluate(() => {
    const { __connectionStore } = window as unknown as { __connectionStore: typeof connectionStore }
    __connectionStore.getState().setHttpUploadService({ jid: 'upload.fluux.chat', maxFileSize: 10_000_000 })
  })
  await page.locator('[data-nav="messages"]').click()
  const ava = panelRow(chatRows(page), page, 'Ava Martinez')
  const emma = panelRow(chatRows(page), page, 'Emma Wilson')
  await ava.click()
  await expect(page.getByRole('heading', { name: 'Ava Martinez', exact: true })).toBeVisible()
  await emma.click({ button: 'right' })
  await pinMenuAction(page, 'Pin chat').click()
  await expect(pinnedMarker(emma)).toHaveCount(1)
  const file = await page.evaluateHandle(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['Release checklist\n- Review translations'], 'release-checklist.txt', { type: 'text/plain' }))
    return transfer
  })
  await expect(emma).not.toHaveClass(/ring-fluux-brand/)
  await emma.dispatchEvent('dragenter', { dataTransfer: file })
  await emma.dispatchEvent('dragover', { dataTransfer: file })
  await expect(emma).toHaveClass(/ring-fluux-brand/)
  await expect(pinnedMarker(emma)).toHaveCount(1)
  if (info.repeatEachIndex === 0) await sidebar(page).screenshot({ path: info.outputPath('pinned-chat-drop-target.png') })
  await emma.dispatchEvent('drop', { dataTransfer: file })
  await expect(page.getByRole('heading', { name: 'Emma Wilson', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Remove attachment' })).toBeVisible()
  await expect(page.getByText('release-checklist.txt', { exact: true })).toBeVisible()
  await expect(emma).not.toHaveClass(/ring-fluux-brand/)
  await expect(pinnedMarker(emma)).toHaveCount(1)
})

// FLM-1426: the pin stays at the end of the name line without hiding the file-drop recipient.
for (const list of ['Messages', 'Archive'] as const) {
  test(`a pinned ${list} row keeps its name, timestamp and pin at the drop width boundary`, async ({ page }, info) => {
    await boot(page, 1280)
    const recipient = 'Emma Wilson-Santos'
    await page.evaluate(name => {
      const { __connectionStore, __chatStore } = window as unknown as {
        __connectionStore: typeof connectionStore
        __chatStore: typeof chatStore
      }
      __connectionStore.getState().setHttpUploadService({ jid: 'upload.fluux.chat', maxFileSize: 10_000_000 })
      __chatStore.getState().updateConversationName('emma@fluux.chat', name)
    }, recipient)
    await page.locator('[data-nav="messages"]').click()
    const row = panelRow(chatRows(page), page, recipient)
    await row.click({ button: 'right' })
    await pinMenuAction(page, 'Pin chat').click()
    if (list === 'Archive') {
      await row.click({ button: 'right' })
      await pinMenuAction(page, 'Archive').click()
      await page.getByRole('button', { name: 'Show archived conversations' }).click()
    }
    const name = row.getByText(recipient, { exact: true })
    const pin = pinnedMarker(row)
    const clip = row.locator('svg.lucide-paperclip')
    const stamp = row.locator('.sidebar-row-time')
    const resizeBy = async (delta: number) => {
      const { x, y, width } = (await page.locator('[role="separator"][aria-orientation="vertical"]').boundingBox())!
      await page.mouse.move(x + width / 2, y + 100)
      await page.mouse.down()
      await page.mouse.move(x + width / 2 + delta, y + 100)
      await page.mouse.up()
    }
    const geometry = () => name.evaluate(element => {
      const label = element.closest('p')!
      const line = label.parentElement!
      return { text: element.getBoundingClientRect().width, line: line.clientWidth, gap: parseFloat(getComputedStyle(line).columnGap), fits: label.scrollWidth <= label.clientWidth + 1, bottom: label.getBoundingClientRect().bottom }
    })
    const transfer = await page.evaluateHandle(() => {
      const data = new DataTransfer()
      data.items.add(new File(['Review the launch schedule on Friday.'], 'notes.txt', { type: 'text/plain' }))
      return data
    })
    const hover = () => row.dispatchEvent('dragenter', { dataTransfer: transfer })
    const leave = () => row.dispatchEvent('dragleave', { dataTransfer: transfer })
    const initial = await geometry()
    await resizeBy(110)
    await expect.poll(async () => (await geometry()).line).toBeGreaterThan(initial.line + 70)
    const widePin = (await pin.boundingBox())!
    await hover()
    await expect(clip).toBeVisible()
    const wide = await geometry()
    const clipBox = (await clip.boundingBox())!
    expect(clipBox.y).toBeLessThan(wide.bottom)
    expect(clipBox.x + clipBox.width).toBeLessThan(widePin.x)
    expect((await pin.boundingBox())!.x).toBeCloseTo(widePin.x, 0)
    await leave()

    const withoutPin = wide.text + clipBox.width + wide.gap
    const withPin = withoutPin + widePin.width + wide.gap
    await resizeBy(Math.round((withoutPin + withPin) / 2 - wide.line))
    const narrow = await geometry()
    expect(narrow.fits).toBe(true)
    expect(narrow.line).toBeGreaterThan(withoutPin)
    expect(narrow.line).toBeLessThan(withPin)
    const narrowPin = (await pin.boundingBox())!
    const timestamp = await stamp.innerText()
    expect(timestamp.trim()).not.toBe('')
    await hover()
    await expect(clip).toBeVisible()
    await expect.poll(async () => (await clip.boundingBox())!.y).toBeGreaterThanOrEqual(narrow.bottom)
    await expect(row.getByText('Attach file', { exact: true })).toBeHidden()
    expect((await geometry()).fits).toBe(true)
    expect((await pin.boundingBox())!.x).toBeCloseTo(narrowPin.x, 0)
    await expect(stamp).toHaveText(timestamp)
    const timeBox = (await stamp.boundingBox())!
    expect(timeBox.x + timeBox.width).toBeLessThanOrEqual((await clip.boundingBox())!.x)
    if (info.repeatEachIndex === 0) await row.screenshot({ path: info.outputPath('pinned-drop-width-boundary.png') })
    await leave()
    await transfer.dispose()
  })
}

// FLM-1652: compare both entry points at the real cache boundary, including cross-entry retries.
for (const firstOpen of ['sidebar', 'top bar'] as const) {
  test(`${firstOpen} shares a pending chat open with the other entry point`, async ({ page }, info) => {
    await boot(page, 1280)
    await page.locator('[data-nav="messages"]').click()
    const avaJid = 'ava@fluux.chat'
    const ava = panelRow(chatRows(page), page, 'Ava Martinez')
    const emma = panelRow(chatRows(page), page, 'Emma Wilson')
    const james = panelRow(chatRows(page), page, 'James Chen')
    const chip = chips(page).and(page.locator(`[data-pin-jid="${avaJid}"]`))
    const main = page.getByRole('main')
    const heading = (name: string) => main.getByRole('heading', { name, exact: true })
    const thread = (jid: string) => main.locator(`[data-conversation-thread="${jid}"]`)
    await emma.click()
    await expect(thread('emma@fluux.chat')).toBeVisible()
    await ava.click({ button: 'right' })
    await pinMenuAction(page, 'Pin chat').click()
    const cache = await holdChatCache(page, avaJid)
    const log = () => cache.evaluate(({ starts, reads }) => ({ starts, reads }))
    try {
      const [first, other] = firstOpen === 'sidebar' ? [ava, chip] : [chip, ava]
      await first.click()
      await expect(page).toHaveURL(url => url.hash === `#/messages/${encodeURIComponent(avaJid)}`)
      const pending = main.locator(`[data-opening-chat="${avaJid}"]`)
      await expect(pending.getByRole('heading', { name: 'Ava Martinez', exact: true })).toBeVisible()
      await expect(heading('Emma Wilson')).toHaveCount(0)
      await expect(thread('emma@fluux.chat')).toHaveCount(0)
      await first.click()
      await other.click()
      await ava.focus()
      await page.keyboard.press('Enter')
      expect(await log()).toEqual({ starts: [avaJid], reads: [avaJid] })

      await james.click()
      await expect(thread('james@fluux.chat')).toBeVisible()
      await cache.evaluate(observation => observation.release())
      await expect(thread('james@fluux.chat')).toBeVisible()
      await page.goBack()
      await expect(heading('Ava Martinez')).toBeVisible()
      await expect(page.getByRole('main').locator('[data-message-id]').first()).toBeVisible()
      await page.goBack()
      await expect(heading('Emma Wilson')).toBeVisible()
    } finally {
      await info.attach('open-order', { body: JSON.stringify(await log(), null, 2), contentType: 'application/json' })
      await cache.dispose()
    }
  })
}

// FLM-1652: reselecting a chat is not leaving the Admin tab, which is still ahead in history.
test('reselecting a Messages row preserves the Admin category ahead in history', async ({ page }) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  const emma = panelRow(chatRows(page), page, 'Emma Wilson')
  const heading = page.getByRole('main').getByRole('heading', { name: 'Emma Wilson', exact: true })
  const category = page.getByRole('navigation', { name: 'breadcrumb' }).locator('[aria-current="page"]')
  await emma.click()
  await expect(heading).toBeVisible()
  await page.locator('[data-nav="admin"]').click()
  await sidebar(page).getByRole('button', { name: /^Users\b/ }).click()
  await expect(category).toHaveText('Users')
  await page.goBack()
  await expect(heading).toBeVisible()
  await emma.click()
  await page.goForward()
  await expect(category).toHaveText('Users')
})

// FLM-1652: an explicit sidebar open must honor a one-to-one read pointer, not just load rows.
test('opening a Messages row lands at its saved unread boundary', async ({ page }, info) => {
  await boot(page, 1280)
  await page.locator('[data-nav="messages"]').click()
  const main = page.getByRole('main')
  await panelRow(chatRows(page), page, 'Emma Wilson').click()
  await expect(main.locator('[data-conversation-thread="emma@fluux.chat"]')).toBeVisible()
  const jid = 'ava@fluux.chat'
  const savedPointer = await page.evaluate(jid => {
    const { __demoClient: client, __chatStore: store } = window as unknown as {
      __demoClient: { emitSDK(event: string, payload: unknown): void }
      __chatStore: typeof chatStore
    }
    const bodies = ['I have checked the staging instructions.', 'Can you review the deployment checklist?', 'The test environment is available now.']
    const now = Date.now()
    for (const [index, body] of bodies.entries()) {
      const id = `deployment-review-${index + 1}`
      client.emitSDK('chat:message', {
        message: { type: 'chat', conversationId: jid, from: jid, id, body, timestamp: new Date(now - (3 - index) * 1000), isOutgoing: false },
        isLiveArrival: true,
      })
      if (index === 0) store.getState().advanceReadPointer(jid, { id })
    }
    return store.getState().conversationMeta.get(jid)?.readPointer?.identity.messageId
  }, jid)
  expect(savedPointer, 'The fixture must save the first deployment message as read before opening Ava').toBe('deployment-review-1')

  await panelRow(chatRows(page), page, 'Ava Martinez').click()
  await expect(main.getByRole('heading', { name: 'Ava Martinez', exact: true })).toBeVisible()
  const firstUnread = main.locator('[data-message-id="deployment-review-2"]')
  const divider = firstUnread.locator('[data-new-message-marker]')
  await expect(divider).toHaveText('2 new messages')
  await expect(divider).toBeInViewport()
  await expect(firstUnread.getByText('Can you review the deployment checklist?', { exact: true })).toBeInViewport()
  if (info.repeatEachIndex === 0) await page.screenshot({ path: info.outputPath('sidebar-saved-read-boundary.png') })
})

// FLM-1652: use browser input, not a row dispatch or a fresh touch that resets the hold state.
test.describe('held touch followed by a fresh row selection', () => {
  test.use({ hasTouch: true })
  test('release does not open a chat; the next mouse click or tap does', async ({ page, browserName }, info) => {
    test.skip(browserName !== 'chromium', 'Browser-native held touch uses Chromium input dispatch.')
    await boot(page, 1280)
    const ava = panelRow(chatRows(page), page, 'Ava Martinez')
    const emma = panelRow(chatRows(page), page, 'Emma Wilson')
    const heading = (name: string) => page.getByRole('main').getByRole('heading', { name, exact: true })
    await emma.tap()
    await expect(heading('Emma Wilson')).toBeVisible()

    const observed = await page.evaluateHandle(() => {
      const events: { type: string; row: string | null; trusted: boolean; canceled: boolean }[] = []
      for (const type of ['touchstart', 'touchend', 'click']) {
        window.addEventListener(type, event => {
          const row = (event.target as Element).closest?.('[data-conv-id]')
          if (row) events.push({ type, row: row.getAttribute('data-conv-id'), trusted: event.isTrusted, canceled: event.defaultPrevented })
        })
      }
      return events
    })
    const input = await page.context().newCDPSession(page)
    const hold = async (row: Locator, action: string) => {
      await row.scrollIntoViewIfNeeded()
      const box = (await row.boundingBox())!
      await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] })
      await expect(pinMenuAction(page, action)).toBeVisible()
    }
    const release = () => input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    try {
      await hold(ava, 'Pin chat')
      await release()
      await expect(heading('Emma Wilson')).toBeVisible()
      await expect(pinnedMarker(ava)).toHaveCount(0)
      await pinMenuAction(page, 'Pin chat').click()
      await expect(pinnedMarker(ava)).toBeVisible()
      await input.send('Emulation.setTouchEmulationEnabled', { enabled: false })
      await ava.click()
      await expect(heading('Ava Martinez')).toBeVisible()

      await input.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await hold(emma, 'Pin chat')
      await page.keyboard.press('Escape')
      await expect(pinMenuAction(page, 'Pin chat')).toBeHidden()
      await release()
      await expect(heading('Ava Martinez')).toBeVisible()
      await input.send('Emulation.setTouchEmulationEnabled', { enabled: false })
      await emma.click()
      await expect(heading('Emma Wilson')).toBeVisible()

      await input.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await hold(ava, 'Unpin chat')
      await release()
      await page.keyboard.press('Escape')
      await ava.tap()
      await expect(heading('Ava Martinez')).toBeVisible()
      const events = await observed.jsonValue()
      expect(events.filter(event => event.type === 'touchend' && event.trusted && event.canceled).map(event => event.row))
        .toEqual(['ava@fluux.chat', 'emma@fluux.chat', 'ava@fluux.chat'])
    } finally {
      await info.attach('row-input', { body: JSON.stringify(await observed.jsonValue(), null, 2), contentType: 'application/json' })
      await observed.dispose()
      await input.detach()
    }
  })
})

// FLM-1426: a portaled row menu acts before the compact-landscape sidebar closes.
test.describe('compact slide-over row menu', () => {
  test.use({ hasTouch: true, isMobile: true })
  test('Tab reaches Pin room and Escape closes only the menu', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await boot(page, 667, 375)
    await page.evaluate(jid => {
      const { __roomStore } = window as unknown as { __roomStore: typeof roomStore }
      __roomStore.getState().updateRoom(jid, { joined: false, isBookmarked: true })
    }, BOARD_ROOM_JID)
    const roomsNav = page.locator('[data-nav="rooms"]')
    await roomsNav.tap()
    await panelRow(roomRows(page), page, 'Design Review').tap()
    await expect(page.getByRole('button', { name: 'Show room info: Design Review' })).toBeVisible()
    await roomsNav.tap()
    const backdrop = page.getByTestId('slide-over-backdrop')
    await expect(backdrop).toBeVisible()
    const board = roomRows(page).and(page.locator(`[data-room-jid="${BOARD_ROOM_JID}"]`))
    await board.scrollIntoViewIfNeeded()
    await board.evaluate(row => (row as HTMLElement).focus({ preventScroll: true }))
    await expect(board).toBeFocused()
    await page.keyboard.press('Shift+F10')
    await expect(pinMenuAction(page, 'Join room')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(pinMenuAction(page, 'Pin room')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(pinMenuAction(page, 'Pin room')).toHaveCount(0)
    await expect(backdrop).toBeVisible()
    await expect(board).toBeFocused()

    await board.click({ button: 'right' })
    await expect(pinMenuAction(page, 'Pin room')).toBeVisible()
    const last = sidebar(page).getByRole('button', { name: 'you, Online', exact: true })
    await last.evaluate(button => (button as HTMLElement).focus({ preventScroll: true }))
    await page.keyboard.press('Tab')
    await expect(page.locator('[data-nav="messages"]')).toBeFocused()
    await expect(pinMenuAction(page, 'Pin room')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(pinMenuAction(page, 'Pin room')).toHaveCount(0)
    await expect(backdrop).toBeVisible()
  })
})

async function startHold(row: Locator) {
  const box = (await row.boundingBox())!
  const touch = { identifier: 1, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
  await row.dispatchEvent('touchstart', { touches: [touch], changedTouches: [touch] })
  return {
    end: () => row.evaluate(el => !el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true }))),
    move: () => {
      const moved = { ...touch, clientY: touch.clientY - 30 }
      return row.dispatchEvent('touchmove', { touches: [moved], changedTouches: [moved] })
    },
  }
}

// FLM-1426: exercise both browser event paths, not a physical handset. A real tap follows the held menu.
for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
  test.describe(`barless touch at ${viewport.width}×${viewport.height}`, () => {
    test.use({ hasTouch: true, isMobile: true })
    test('holds to pin in Messages and Rooms, taps to open, and unpins in the header', async ({ page }) => {
      await boot(page, viewport.width, viewport.height)
      await page.clock.install()
      await expect(page.getByRole('button', { name: 'Open command palette' })).toHaveCount(0)
      for (const [view, name, kind, actions, back] of [
        ['messages', 'Emma Wilson', 'chat', 'More actions', 'Back to conversations'],
        ['rooms', 'Design Review', 'room', 'Room actions', 'Back to rooms'],
      ] as const) {
        await page.locator(`[data-nav="${view}"]`).tap()
        const rows = view === 'messages' ? chatRows(page) : roomRows(page)
        const row = panelRow(rows, page, name)
        await row.scrollIntoViewIfNeeded()
        await expect(row).toBeInViewport()
        const attr = view === 'messages' ? 'data-conv-id' : 'data-room-jid'
        const original = kind === 'chat' ? await rowIds(rows, attr) : []
        const id = await row.getAttribute(attr)
        const signal = row.locator('.sidebar-row-time')
        await expect(signal).toBeVisible()
        const time = await signal.textContent()
        const route = page.url()
        const pin = pinMenuAction(page, `Pin ${kind}`)
        const canceled = await startHold(row)
        await canceled.move()
        await page.clock.fastForward(600)
        await expect(pin).toHaveCount(0)
        expect(await canceled.end()).toBe(false)
        await expect(page).toHaveURL(route)

        const hold = await startHold(row)
        await expect(pin).toBeVisible()
        expect(await hold.end()).toBe(true)
        await expect(page).toHaveURL(route)
        await expect(pinnedMarker(row)).toHaveCount(0)
        await expect(pin).toBeVisible()
        await pin.tap()
        if (kind === 'chat') {
          await expect.poll(() => rowIds(rows, attr)).toEqual([id, ...original.filter(value => value !== id)])
        } else {
          await expect(firstRoomUnder(page, 'Joined — 2')).toHaveAttribute('data-room-jid', DESIGN_ROOM_JID)
          await expect(sidebar(page).getByRole('heading', { name: 'Bookmarked — 1', exact: true })).toBeVisible()
        }
        const banner = sidebar(page).getByRole('heading', { name: view === 'messages' ? /^Message requests/ : /^Invitations/ })
        expect(await row.evaluate((element, headingText) => {
          const headings = element.closest('aside')?.querySelectorAll('h3') ?? []
          const heading = [...headings].find((candidate) => candidate.textContent === headingText)
          return !!heading && !!(heading.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)
        }, await banner.textContent())).toBe(true)
        await expect(pinnedMarker(row)).toHaveCount(1)
        await expect(signal).toHaveText(time!)
        await expect(chips(page)).toHaveCount(0)

        if (view === 'messages') {
          await page.setViewportSize({ width: viewport.width, height: 390 })
          await row.scrollIntoViewIfNeeded()
          const reopened = await startHold(row)
          const unpin = pinMenuAction(page, 'Unpin chat')
          await expect(unpin).toBeVisible()
          expect(await reopened.end()).toBe(true)
          await sidebar(page).locator('.sidebar-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
          await expect(unpin).toHaveCount(0)
          await expect(row).not.toBeInViewport()
          await page.setViewportSize(viewport)
        }

        await row.tap()
        if (kind === 'chat') await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
        else await expect(page.getByRole('button', { name: `Show room info: ${name}`, exact: true })).toBeVisible()
        await page.getByRole('button', { name: actions, exact: true }).tap()
        await page.getByRole('menuitem', { name: `Unpin ${kind}`, exact: true }).tap()
        await expect(page.getByRole('button', { name: actions, exact: true })).toBeVisible()
        if (viewport.width < 768) await page.getByRole('button', { name: back, exact: true }).tap()
        await expect(pinnedMarker(row)).toHaveCount(0)
      }
    })
  })
}
