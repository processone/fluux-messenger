import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { chatStore, roomStore } from '@fluux/sdk/stores'
import { DESIGN_ROOM_JID, ROOM_JID } from '../apps/fluux/src/demo/constants'
import { bootDemo } from './harness/demoBoot'

const ava = 'ava@fluux.chat'
const emma = 'emma@fluux.chat'
const james = 'james@fluux.chat'

type DemoWindow = Window & {
  __demoClient: DemoClient
  __chatStore: typeof chatStore
  __roomStore: typeof roomStore
}

const chatRow = (page: Page, id: string) => page.locator(`[data-conv-id="${id}"]`)
const roomRow = (page: Page, id: string) => page.locator(`[data-room-jid="${id}"]`)
const chatTitle = (page: Page, name: string) => page.getByRole('main').getByRole('heading', { name, exact: true })
const roomTitle = (page: Page, name: string) => page.getByRole('main').getByRole('button', { name: `Show room info: ${name}` })

async function boot(page: Page) {
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => (window as DemoWindow).__demoClient.stopAnimation())
  await expect(page.getByRole('main').locator('[data-conversation-thread]')).toBeVisible()
}

async function expectCacheFirstOpen(page: Page, view: 'messages' | 'rooms', id: string, key: string, repeat = false) {
  const cache = await page.evaluateHandle(({ view, id }) => {
    const { __chatStore: chats, __roomStore: rooms } = window as DemoWindow
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let starts = 0
    let returnedRows = 0
    let rowsAtActivation: number | null = null
    async function read<T>(target: string, load: () => Promise<T[]>) {
      if (target !== id) return load()
      starts++
      await gate
      const rows = await load()
      returnedRows += rows.length
      return rows
    }
    function recordActivation(active: string | null, previous: string | null) {
      if (active === id && active !== previous) rowsAtActivation = returnedRows
    }
    const active = () => view === 'messages' ? chats.getState().activeConversationId : rooms.getState().activeRoomJid
    const pending = () => (view === 'messages' ? chats : rooms).getState().activationPending
    const stop = view === 'messages'
      ? chats.subscribe((state, previous) => recordActivation(state.activeConversationId, previous.activeConversationId))
      : rooms.subscribe((state, previous) => recordActivation(state.activeRoomJid, previous.activeRoomJid))
    const readChat = chats.getState().loadMessagesFromCache
    const readRoom = rooms.getState().loadMessagesFromCache
    if (view === 'messages') chats.setState({ loadMessagesFromCache: (jid, options) => read(jid, () => readChat(jid, options)) })
    else rooms.setState({ loadMessagesFromCache: (jid, options) => read(jid, () => readRoom(jid, options)) })
    return {
      state: () => ({ active: active(), pending: pending(), starts, rowsAtActivation }),
      release,
      restore() {
        release()
        stop()
        if (view === 'messages') chats.setState({ loadMessagesFromCache: readChat })
        else rooms.setState({ loadMessagesFromCache: readRoom })
      },
    }
  }, { view, id })
  const history = () => page.evaluate(() => window.history.length)
  const route = () => page.evaluate(() => window.location.hash)
  const destination = `#/${view}/${encodeURIComponent(id)}`
  try {
    const previousLength = await history()
    await page.keyboard.press(key)
    await expect.poll(() => cache.evaluate(probe => probe.state().starts)).toBe(1)
    if (repeat) await page.keyboard.press(key)
    const opening = await cache.evaluate(probe => probe.state())
    expect(opening).toMatchObject({ pending: true, starts: 1, rowsAtActivation: null })
    expect(opening.active).not.toBe(id)
    await expect.poll(route).toBe(destination)
    expect(await history()).toBe(previousLength + 1)
    await cache.evaluate(probe => probe.release())
    await expect.poll(() => cache.evaluate(probe => probe.state())).toMatchObject({ active: id, pending: false })
    expect((await cache.evaluate(probe => probe.state())).rowsAtActivation).toBeGreaterThan(0)
  } finally {
    await cache.evaluate(probe => probe.restore())
    await cache.dispose()
  }
}

// Separate shortcut fix: arrows follow the sidebar's explicit selection without bypassing cache hydration.
test('adjacent direct-chat shortcuts open the pinned neighbors through navigation', async ({ page }) => {
  await boot(page)
  for (const id of [ava, james]) {
    await chatRow(page, id).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin chat', exact: true }).click()
  }
  await chatRow(page, james).click()
  await expect(page.getByRole('main').locator(`[data-conversation-thread="${james}"]`)).toBeVisible()
  await expectCacheFirstOpen(page, 'messages', ava, 'Meta+Alt+ArrowUp', true)
  await expect(chatTitle(page, 'Ava Martinez')).toBeVisible()
  await page.keyboard.press('Control+Alt+ArrowDown')
  await expect(chatTitle(page, 'James Chen')).toBeVisible()
})

// Separate shortcut fix: cycling rooms must reuse an already pending open of the same room.
test('repeating the adjacent room shortcut reuses its pending cache read', async ({ page }) => {
  await boot(page)
  await page.locator('[data-nav="rooms"]').click()
  await roomRow(page, DESIGN_ROOM_JID).click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin room', exact: true }).click()
  await roomRow(page, ROOM_JID).click()
  await expect(roomTitle(page, 'Team Chat')).toBeVisible()
  await expectCacheFirstOpen(page, 'rooms', DESIGN_ROOM_JID, 'Control+Alt+ArrowUp', true)
  await expect(roomTitle(page, 'Design Review')).toBeVisible()
  await page.keyboard.press('Meta+Alt+ArrowDown')
  await expect(roomTitle(page, 'Team Chat')).toBeVisible()
})

// Separate shortcut fix: next unread uses the same cache-first open for direct chats and rooms.
test('next unread prefers a direct chat and reuses a pending unread room open', async ({ page }) => {
  await boot(page)
  await chatRow(page, james).click()
  await expect(page.getByRole('main').locator(`[data-conversation-thread="${james}"]`)).toBeVisible()
  await page.evaluate(({ emma, design }) => {
    const { __chatStore: chats, __roomStore: rooms } = window as DemoWindow
    const { conversations, markAsRead } = chats.getState()
    for (const id of conversations.keys()) if (id !== emma) markAsRead(id)
    rooms.getState().markAllRoomsRead()
    rooms.getState().updateRoom(design, { unreadCount: 2, mentionsCount: 1 })
  }, { emma, design: DESIGN_ROOM_JID })
  await expectCacheFirstOpen(page, 'messages', emma, 'Meta+u')
  await expect(chatTitle(page, 'Emma Wilson')).toBeVisible()
  await page.evaluate(id => (window as DemoWindow).__chatStore.getState().markAsRead(id), emma)
  await expectCacheFirstOpen(page, 'rooms', DESIGN_ROOM_JID, 'Control+u', true)
  await expect(roomTitle(page, 'Design Review')).toBeVisible()
})
