import { expect, test, type Page } from '@playwright/test'
import { join } from 'node:path'
import type { DemoClient } from '@fluux/sdk/demo'
import type { chatStore, roomStore, connectionStore } from '@fluux/sdk/stores'
import { bootDemo } from './harness/demoBoot'

const targets = [
  { view: 'messages', jid: 'james@fluux.chat', name: 'James Chen', empty: 'Private Conversations', attr: 'data-conv-id' },
  { view: 'rooms', jid: 'team@conference.fluux.chat', name: 'Team Chat', empty: 'Chat Rooms', attr: 'data-room-jid' },
] as const
type Target = typeof targets[number]
type DesktopOS = 'macos' | 'linux' | 'windows'
type Demo = {
  __demoClient: DemoClient
  __chatStore: typeof chatStore
  __roomStore: typeof roomStore
  __connectionStore: typeof connectionStore
  __setPlatformForTesting: (host: { shell: 'desktop'; os: DesktopOS }) => void
  __releaseCloseTestRead?: () => Promise<void>
}

const composer = (page: Page) => page.locator('main .message-input')
const sidebarList = (page: Page) => page.getByTestId('sidebar-pane').locator('.focus-zone').first()
const detailRoute = (target: Target) => `#/${target.view}/${encodeURIComponent(target.jid)}`
const row = (page: Page, target: Target) => page.locator(`[${target.attr}="${target.jid}"]`)
const draft = 'Draft for the release meeting'
const text = (page: Page) => composer(page).evaluate(el => el instanceof HTMLTextAreaElement ? el.value : el.textContent)

test.use({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })

async function boot(page: Page, os?: DesktopOS) {
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(os => {
    const demo = window as unknown as Demo
    demo.__demoClient.stopAnimation()
    if (os) demo.__setPlatformForTesting({ shell: 'desktop', os })
  }, os)
}

async function open(page: Page, target: Target) {
  await page.locator(`[data-nav="${target.view}"]`).click()
  await row(page, target).click()
  await expect(page).toHaveURL(url => url.hash === detailRoute(target))
  if (target.view === 'messages') {
    await expect(page.getByRole('heading', { name: target.name, exact: true })).toBeVisible()
  } else {
    await expect(page.getByRole('button', { name: `Show room info: ${target.name}`, exact: true })).toBeVisible()
  }
  await expect(composer(page)).toBeVisible()
}

async function readState(page: Page, target: Target) {
  return page.evaluate(({ view, jid }) => {
    const demo = window as unknown as Demo
    const chat = demo.__chatStore.getState()
    const room = demo.__roomStore.getState()
    return {
      entry: history.state.idx,
      presence: demo.__connectionStore.getState().status,
      joined: room.rooms.get(jid)?.joined ?? null,
      archived: chat.archivedConversations.has(jid),
      pointer: (view === 'messages' ? chat.conversationMeta : room.roomMeta).get(jid)?.readPointer ?? null,
      pins: Array.from(document.querySelectorAll('[data-pin-jid]'), pin => pin.getAttribute('data-pin-jid')),
    }
  }, target)
}

// FLM-1465: same-view route replacement, displaced focus, and ordinary draft persistence.
for (const width of [1280, 650]) {
  test(`closes a chat and a room without losing drafts at ${width}px`, async ({ page, browserName }) => {
    await boot(page, 'macos')
    const proof = process.env.FLUUX_CLOSE_PROOF
    for (const target of targets) {
      await open(page, target)
      await page.keyboard.press('Alt+KeyP')
      const pin = page.locator(`[data-pin-jid="${target.jid}"]`)
      await expect(pin).toBeVisible()
      await page.setViewportSize({ width, height: 800 })
      await composer(page).fill(draft)
      await expect.poll(() => text(page)).toBe(draft)
      const timeline = page.locator('main [data-message-body][data-message-id]')
      const lastMessageId = await timeline.last().getAttribute('data-message-id')
      expect(lastMessageId).toBeTruthy()
      const before = await readState(page, target)
      await page.keyboard.press('Meta+KeyW')
      await expect(page).toHaveURL(url => url.hash === `#/${target.view}`)
      await expect(composer(page)).toHaveCount(0)
      await expect(sidebarList(page)).toBeFocused()
      const empty = page.getByRole('heading', { name: target.empty, exact: true })
      if (width === 1280) await expect(empty).toBeVisible()
      else await expect(page.getByRole('main')).toBeHidden()
      // A new press while empty neither opens a row nor falls through to window close.
      await page.keyboard.press('Meta+KeyW')
      await expect(page).toHaveURL(url => url.hash === `#/${target.view}`)
      expect(await readState(page, target)).toEqual(before)
      if (proof && browserName === 'chromium') await page.screenshot({ path: join(proof, `after-${target.view}-${width}.png`) })
      await row(page, target).click()
      await expect.poll(() => text(page)).toBe(draft)
      await expect(timeline.and(page.locator(`[data-message-id="${lastMessageId}"]`))).toBeVisible()
      await page.setViewportSize({ width: 1280, height: 800 })
    }
  })
}

for (const target of targets) {
  test(`cancels ${target.view} activation while its cache read is pending`, async ({ page }) => {
    await boot(page, 'windows')
    await page.locator(`[data-nav="${target.view}"]`).click()
    await page.evaluate(({ view, jid }) => {
      const demo = window as unknown as Demo
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      // Let the real store own activation and cancellation; hold only its underlying read.
      if (view === 'messages') {
        const store = demo.__chatStore
        const { activateConversation, loadMessagesFromCache } = store.getState()
        let activation: Promise<void> | undefined
        store.setState({
          async loadMessagesFromCache(id, options) {
            if (id === jid) await held
            return loadMessagesFromCache(id, options)
          },
          activateConversation(id) {
            const started = activateConversation(id)
            if (id === jid) activation = started
            return started
          },
        })
        demo.__releaseCloseTestRead = async () => { release(); await activation }
      } else {
        const store = demo.__roomStore
        const { activateRoom, loadMessagesFromCache } = store.getState()
        let activation: Promise<void> | undefined
        store.setState({
          async loadMessagesFromCache(id, options) {
            if (id === jid) await held
            return loadMessagesFromCache(id, options)
          },
          activateRoom(id) {
            const started = activateRoom(id)
            if (id === jid) activation = started
            return started
          },
        })
        demo.__releaseCloseTestRead = async () => { release(); await activation }
      }
    }, target)
    await row(page, target).click()
    await expect(page).toHaveURL(url => url.hash === detailRoute(target))
    const pending = () => page.evaluate(view => {
      const demo = window as unknown as Demo
      const store = view === 'messages' ? demo.__chatStore : demo.__roomStore
      return store.getState().activationPending
    }, target.view)
    await expect.poll(pending).toBe(true)
    await sidebarList(page).focus()
    await page.keyboard.press('Control+KeyW')
    await expect(page).toHaveURL(url => url.hash === `#/${target.view}`)
    await expect.poll(pending).toBe(false)
    await page.evaluate(() => (window as unknown as Demo).__releaseCloseTestRead!())
    await expect(page.getByRole('heading', { name: target.empty, exact: true })).toBeVisible()
    await expect(sidebarList(page)).toBeFocused()
    await expect(composer(page)).toHaveCount(0)
  })
}

test('keeps menus, dialogs and staged attachments open', async ({ page }) => {
  await boot(page, 'linux')
  const target = targets[0]
  await open(page, target)
  await page.keyboard.press('Control+?')
  const help = page.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })
  await expect(help).toBeVisible()
  await page.keyboard.press('Control+KeyW')
  await expect(help).toBeVisible()
  await expect(page).toHaveURL(url => url.hash === detailRoute(target))
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()
  await page.getByRole('button', { name: 'More actions' }).click()
  const menu = page.getByRole('menuitem', { name: 'Pin to top bar', exact: true })
  await expect(menu).toBeVisible()
  await page.keyboard.press('Control+KeyW')
  await expect(menu).toBeVisible()
  await expect(page).toHaveURL(url => url.hash === detailRoute(target))
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()

  await page.evaluate(() => (window as unknown as Demo).__connectionStore.getState().setHttpUploadService({ jid: 'upload.fluux.chat', maxFileSize: 10_000_000 }))
  await page.locator('main input[type=file]').setInputFiles({
    name: 'release-agenda.txt', mimeType: 'text/plain', buffer: Buffer.from('Review the release notes'),
  })
  const remove = page.getByRole('button', { name: 'Remove attachment', exact: true })
  await expect(remove).toBeVisible()
  await composer(page).fill(draft)
  await expect.poll(() => text(page)).toBe(draft)
  await sidebarList(page).focus()
  await page.keyboard.press('Control+KeyW')
  await expect(page).toHaveURL(url => url.hash === detailRoute(target))
  await expect(remove).toBeVisible()
  expect(await text(page)).toBe(draft)
})

test('keeps unsent edits and private replies with their target', async ({ page }) => {
  await boot(page, 'linux')
  await open(page, targets[0])
  await composer(page).press('ArrowUp')
  await expect(page.getByText('Editing message', { exact: true })).toBeVisible()
  await composer(page).fill('Correction for the meeting notes')
  await page.keyboard.press('Control+KeyW')
  await expect(page.getByText('Editing message', { exact: true })).toBeVisible()
  expect(await text(page)).toBe('Correction for the meeting notes')
  await composer(page).press('Escape')

  await open(page, targets[1])
  const showMembers = page.getByRole('button', { name: 'Show members', exact: true })
  if (await showMembers.isVisible()) await showMembers.click()
  await page.locator('.touch-menu-row').filter({ has: page.getByText('Emma', { exact: true }) }).first().click({ button: 'right' })
  await page.getByRole('button', { name: 'Whisper', exact: true }).click()
  const privateTarget = page.getByText('Whispering privately to Emma', { exact: true })
  await expect(privateTarget).toBeVisible()
  await composer(page).fill('Private draft for Emma')
  await sidebarList(page).focus()
  await page.keyboard.press('Control+KeyW')
  await expect(privateTarget).toBeVisible()
  expect(await text(page)).toBe('Private draft for Emma')
})

test('does not close a message request preview or the chat behind it', async ({ page }) => {
  await boot(page, 'linux')
  await open(page, targets[0])
  await page.getByRole('button', { name: /recruiter.*open to new roles/i }).click()
  const request = page.getByRole('main').getByText('Message request', { exact: true })
  await expect(request).toBeVisible()
  const before = page.url()
  await page.keyboard.press('Control+KeyW')
  await expect(request).toBeVisible()
  await expect(page).toHaveURL(before)
  const active = await page.evaluate(() => (window as unknown as Demo).__chatStore.getState().activeConversationId)
  expect(active).toBe(targets[0].jid)
})

for (const [os, key] of [['macos', '⌘ W'], ['linux', 'Ctrl+W'], ['windows', 'Ctrl+W'], ['web', null]] as const) {
  test(`shows only the ${os} close-conversation shortcut in help`, async ({ page, browserName }) => {
    await boot(page, os === 'web' ? undefined : os)
    await open(page, targets[0])
    if (os === 'web') {
      const uncanceled = await composer(page).evaluate(el => [
        { metaKey: true }, { ctrlKey: true },
      ].map(mod => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', bubbles: true, cancelable: true, ...mod }))))
      expect(uncanceled).toEqual([true, true])
      await expect(page).toHaveURL(url => url.hash === detailRoute(targets[0]))
    }
    await page.keyboard.press('Control+?')
    const help = page.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })
    await expect(help).toBeVisible()
    const label = page.getByText('Close conversation', { exact: true })
    if (key) await expect(label.locator('..').locator('kbd')).toHaveText(key)
    else await expect(label).toHaveCount(0)
    const proof = process.env.FLUUX_CLOSE_PROOF
    if (proof && os === 'macos' && browserName === 'chromium') {
      await label.scrollIntoViewIfNeeded()
      await page.screenshot({ path: join(proof, 'after-keyboard-shortcuts.png') })
    }
  })
}
