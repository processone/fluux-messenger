import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { chatStore, roomStore } from '@fluux/sdk/stores'
import { BOARD_ROOM_JID, DESIGN_ROOM_JID, ROOM_JID } from '../apps/fluux/src/demo/constants'
import { bootDemo } from './harness/demoBoot'

const ava = 'ava@fluux.chat'
const emma = 'emma@fluux.chat'
const james = 'james@fluux.chat'
const mia = 'mia@fluux.chat'

type View = 'messages' | 'rooms'
type DemoWindow = typeof window & {
  __demoClient: DemoClient
  __chatStore: typeof chatStore
  __roomStore: typeof roomStore
}

const chatRow = (page: Page, id: string) => page.locator(`[data-conv-id="${id}"]`)
const chatThread = (page: Page, id: string) => page.getByRole('main').locator(`[data-conversation-thread="${id}"]`)
const roomRow = (page: Page, id: string) => page.locator(`[data-room-jid="${id}"]`)
const roomTitle = (page: Page, name: string) => page.getByRole('main').getByRole('button', { name: `Show room info: ${name}` })
const route = (page: Page) => page.evaluate(() => window.location.hash)
const historyLength = (page: Page) => page.evaluate(() => window.history.length)
const chatPath = (view: View, id: string) => `#/${view}/${encodeURIComponent(id)}`

async function boot(page: Page) {
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => (window as DemoWindow).__demoClient.stopAnimation())
  await expect(page.getByRole('main').locator('[data-conversation-thread]')).toBeVisible()
}

async function record(name: string, value: unknown) {
  await test.info().attach(name, { contentType: 'application/json', body: JSON.stringify(value) })
}

async function holdOpens(page: Page, view: View, ids: string[]) {
  return page.evaluateHandle(({ view, ids }) => {
    const { __chatStore: chats, __roomStore: rooms } = window as DemoWindow
    const probe = new Map(ids.map(id => {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      return [id, { starts: 0, returnedRows: 0, rowsAtFirstActivation: null as number | null, gate, release, openings: [] as Promise<void>[] }]
    }))
    async function read<T>(id: string, load: () => Promise<T[]>) {
      const target = probe.get(id)
      if (!target) return load()
      target.starts++
      await target.gate
      const rows = await load()
      target.returnedRows += rows.length
      return rows
    }
    function activate(id: string | null, open: () => Promise<void>) {
      const opening = open()
      if (id) probe.get(id)?.openings.push(opening)
      return opening
    }
    function recordActivation(active: string | null, previous: string | null) {
      const target = active && probe.get(active)
      if (target && active !== previous && target.rowsAtFirstActivation === null) {
        target.rowsAtFirstActivation = target.returnedRows
      }
    }
    const active = () => view === 'messages' ? chats.getState().activeConversationId : rooms.getState().activeRoomJid
    const pending = () => (view === 'messages' ? chats : rooms).getState()
    const stop = view === 'messages'
      ? chats.subscribe((state, last) => recordActivation(state.activeConversationId, last.activeConversationId))
      : rooms.subscribe((state, last) => recordActivation(state.activeRoomJid, last.activeRoomJid))
    const { loadMessagesFromCache: readChat, activateConversation } = chats.getState()
    const { loadMessagesFromCache: readRoom, activateRoom } = rooms.getState()
    if (view === 'messages') {
      chats.setState({
        loadMessagesFromCache: (jid, options) => read(jid, () => readChat(jid, options)),
        activateConversation: id => activate(id, () => activateConversation(id)),
      })
    } else {
      rooms.setState({
        loadMessagesFromCache: (jid, options) => read(jid, () => readRoom(jid, options)),
        activateRoom: id => activate(id, () => activateRoom(id)),
      })
    }
    return {
      state(id: string) {
        const { starts, returnedRows, rowsAtFirstActivation, openings } = probe.get(id)!
        const { activationPending, activationTarget } = pending()
        return {
          route: location.hash, active: active(), pending: activationPending ? activationTarget : null,
          starts, returnedRows, rowsAtFirstActivation, openings: openings.length,
        }
      },
      async release(id: string) {
        const target = probe.get(id)!
        target.release()
        await Promise.all(target.openings)
      },
      async restore() {
        for (const target of probe.values()) target.release()
        await Promise.all([...probe.values()].flatMap(target => target.openings))
        stop()
        if (view === 'messages') chats.setState({ loadMessagesFromCache: readChat, activateConversation })
        else rooms.setState({ loadMessagesFromCache: readRoom, activateRoom })
      },
    }
  }, { view, ids })
}

type CacheProbe = Awaited<ReturnType<typeof holdOpens>>

async function expectHeldOpen(page: Page, cache: CacheProbe, view: View, id: string) {
  await expect.poll(() => route(page)).toBe(chatPath(view, id))
  // Allow the route-to-store layout and passive effects to reconcile while the read is held.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const state = await cache.evaluate((probe, id) => probe.state(id), id)
  await record(`held-${id}`, state)
  expect(state).toMatchObject({ pending: id, starts: 1, openings: 1, rowsAtFirstActivation: null })
  expect(state.active).not.toBe(id)
}

async function expectCacheFirstOpen(page: Page, view: View, id: string, key: string, repeat = false) {
  const cache = await holdOpens(page, view, [id])
  try {
    const previousLength = await historyLength(page)
    await page.keyboard.press(key)
    await expectHeldOpen(page, cache, view, id)
    if (repeat) {
      await page.keyboard.press(key)
      await expectHeldOpen(page, cache, view, id)
    }
    expect(await historyLength(page)).toBe(previousLength + 1)
    await cache.evaluate((probe, id) => probe.release(id), id)
    const landed = await cache.evaluate((probe, id) => probe.state(id), id)
    await record(`landed-${id}`, landed)
    expect(landed).toMatchObject({ active: id, pending: null })
    expect(landed.rowsAtFirstActivation).toBeGreaterThan(0)
  } finally {
    await cache.evaluate(probe => probe.restore())
    await cache.dispose()
  }
}

async function seedChatUnreads(page: Page, entries: { id: string; minutesAgo: number }[]) {
  await page.evaluate(entries => {
    const chats = (window as DemoWindow).__chatStore.getState()
    for (const id of chats.conversations.keys()) chats.markAsRead(id)
    for (const { id, minutesAgo } of entries) {
      const chat = chats.conversations.get(id)
      if (!chat?.lastMessage) throw new Error(`Missing demo history for ${id}`)
      chats.addConversation({
        ...chat, unreadCount: 2,
        lastMessage: { ...chat.lastMessage, timestamp: new Date(Date.now() - minutesAgo * 60_000) },
      })
    }
  }, entries)
}

async function seedRoomUnread(page: Page, id: string) {
  await page.evaluate(id => {
    const rooms = (window as DemoWindow).__roomStore.getState()
    rooms.markAllRoomsRead()
    rooms.updateRoom(id, { unreadCount: 2, mentionsCount: 1 })
  }, id)
}

async function scrollAwayFromLatest(page: Page) {
  const list = page.getByRole('main').locator('[data-message-list]')
  await list.hover()
  await page.mouse.wheel(0, -1600)
  // WebKit can deliver the first wheel frame while the app still considers the latest messages in view.
  await expect(page.getByRole('main').getByRole('button', { name: 'Scroll to bottom', exact: true }))
    .toHaveJSProperty('tabIndex', 0)
}

test('adjacent direct-chat shortcuts use pinned order and replace an older pending open', async ({ page }) => {
  await boot(page)
  for (const id of [ava, james, emma]) {
    await chatRow(page, id).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin chat', exact: true }).click()
  }
  await chatRow(page, ava).click()
  await expect(chatThread(page, ava)).toBeVisible()
  const cache = await holdOpens(page, 'messages', [james, emma])
  try {
    await page.keyboard.press('Meta+Alt+ArrowDown')
    await expectHeldOpen(page, cache, 'messages', james)
    await page.keyboard.press('Control+Alt+ArrowDown')
    await expectHeldOpen(page, cache, 'messages', emma)
    await cache.evaluate((probe, id) => probe.release(id), emma)
    await expect(chatThread(page, emma)).toBeVisible()
    await cache.evaluate((probe, id) => probe.release(id), james)
    const settled = await cache.evaluate((probe, ids) => ids.map(id => probe.state(id)), [james, emma])
    await record('after-late-read', settled)
    expect(settled[0]).toMatchObject({ route: chatPath('messages', emma), active: emma, pending: null, rowsAtFirstActivation: null })
    expect(settled[0].returnedRows).toBeGreaterThan(0)
    expect(settled[1].rowsAtFirstActivation).toBeGreaterThan(0)
    await expect(chatThread(page, emma)).toBeVisible()
  } finally {
    await cache.evaluate(probe => probe.restore())
    await cache.dispose()
  }
  await page.keyboard.press('Control+Alt+ArrowUp')
  await expect(chatThread(page, james)).toBeVisible()
})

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

test('next unread prefers the newest eligible chat, then the newest eligible room', async ({ page }) => {
  await boot(page)
  await chatRow(page, james).click()
  await expect(chatThread(page, james)).toBeVisible()
  await seedChatUnreads(page, [{ id: emma, minutesAgo: 2 }, { id: mia, minutesAgo: 7 }, { id: ava, minutesAgo: 1 }])
  await page.evaluate(async ({ ava, team, design, board }) => {
    const { __chatStore: chats, __roomStore: rooms } = window as DemoWindow
    chats.getState().archiveConversation(ava)
    const state = rooms.getState()
    const fixtures = new Map<string, Awaited<ReturnType<typeof state.loadMessagesFromCache>>>()
    for (const [jid, minutesAgo] of [[team, 5], [design, 2], [board, 1]] as const) {
      const [last] = await state.loadMessagesFromCache(jid, { limit: 1 })
      if (!last) throw new Error(`Missing demo history for ${jid}`)
      fixtures.set(jid, [{ ...last, timestamp: new Date(Date.now() - minutesAgo * 60_000) }])
      state.updateRoom(jid, { unreadCount: 2, mentionsCount: 1 })
    }
    rooms.setState({ messages: fixtures })
  }, { ava, team: ROOM_JID, design: DESIGN_ROOM_JID, board: BOARD_ROOM_JID })
  await expectCacheFirstOpen(page, 'messages', emma, 'Meta+u')
  await expect(chatThread(page, emma)).toBeVisible()
  const direct = await route(page)
  await seedChatUnreads(page, [])
  await page.keyboard.press('Control+u')
  await expect(roomTitle(page, 'Design Review')).toBeVisible()
  await record('ranked-targets', { direct, room: await route(page) })
  expect(await route(page)).toBe(chatPath('rooms', DESIGN_ROOM_JID))
})

test('next unread reuses one open while the only eligible room is pending', async ({ page }) => {
  await boot(page)
  await seedChatUnreads(page, [])
  await seedRoomUnread(page, DESIGN_ROOM_JID)
  await expectCacheFirstOpen(page, 'rooms', DESIGN_ROOM_JID, 'Control+u', true)
  await expect(roomTitle(page, 'Design Review')).toBeVisible()
})

test('next unread leaves offscreen unread messages in both outgoing tabs', async ({ page }) => {
  await boot(page)
  await chatRow(page, james).click()
  await expect(chatThread(page, james)).toBeVisible()
  await seedChatUnreads(page, [])
  await scrollAwayFromLatest(page)
  // Deactivation recounts from the actual message history, not a seeded badge count.
  await page.evaluate(id => (window as DemoWindow).__chatStore.getState().addMessage({
    type: 'chat', id: 'demo-keyboard-chat-arrival', stanzaId: 'demo-keyboard-chat-arrival', originId: undefined,
    from: id, conversationId: id, body: 'I sent the revised plan for tomorrow.', timestamp: new Date(), isOutgoing: false,
  }), james)
  await seedRoomUnread(page, ROOM_JID)
  const unread = () => page.evaluate(({ james, team }) => {
    const { __chatStore: chats, __roomStore: rooms } = window as DemoWindow
    const room = rooms.getState().getRoom(team)
    return { chat: chats.getState().conversations.get(james)?.unreadCount, room: room?.unreadCount, mentions: room?.mentionsCount }
  }, { james, team: ROOM_JID })
  await expect.poll(unread).toMatchObject({ chat: 1 })
  await page.keyboard.press('Meta+u')
  await expect(roomTitle(page, 'Team Chat')).toBeVisible()
  const afterChat = await unread()
  expect(afterChat.chat).toBe(1)

  await page.evaluate(id => (window as DemoWindow).__roomStore.getState().markAsRead(id), ROOM_JID)
  await scrollAwayFromLatest(page)
  await page.evaluate(id => (window as DemoWindow).__roomStore.getState().addMessage(id, {
    type: 'groupchat', id: 'demo-keyboard-room-arrival', stanzaId: 'demo-keyboard-room-arrival',
    originId: undefined, occupantId: undefined, from: `${id}/Emma`, nick: 'Emma', roomJid: id,
    body: 'You: can you check the revised plan tomorrow?',
    timestamp: new Date(), isOutgoing: false,
  }, { incrementMentions: true }), ROOM_JID)
  await expect.poll(unread).toMatchObject({ room: 1, mentions: 1 })
  const beforeRoom = await unread()
  await seedChatUnreads(page, [{ id: emma, minutesAgo: 1 }])
  await page.keyboard.press('Control+u')
  await expect(chatThread(page, emma)).toBeVisible()
  const afterRoom = await unread()
  expect(afterRoom).toMatchObject({ room: 1, mentions: 1 })
  await record('unread-on-departure', { afterChat, beforeRoom, afterRoom })
})

test('Back restores Admin Users after the next-unread shortcut opens a room', async ({ page }) => {
  await boot(page)
  await page.locator('[data-nav="admin"]').click()
  await page.getByRole('button', { name: /^Users\b/ }).click()
  const users = page.getByRole('main').getByRole('button', { name: 'Add user', exact: true })
  await expect(users).toBeVisible()
  const adminRoute = await route(page)
  await seedChatUnreads(page, [])
  await seedRoomUnread(page, DESIGN_ROOM_JID)
  await page.keyboard.press('Meta+u')
  await expect(roomTitle(page, 'Design Review')).toBeVisible()
  const opened = await route(page)
  await page.goBack()
  await expect(users).toBeVisible()
  await expect.poll(() => route(page)).toBe(adminRoute)
  await record('admin-history', { before: adminRoute, opened, back: await route(page) })
})
