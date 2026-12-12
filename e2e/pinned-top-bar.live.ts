import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
// @ts-expect-error @xmpp/client ships no type declarations; the live proof only needs the loose shape used below.
import { client as xmppClient, xml } from '@xmpp/client'
import { test, expect, type Browser, type Locator, type Page } from '@playwright/test'

// Live pin and archive checks against disposable loopback ejabberd: both app clients
// share one account, and a separate client reads the private items back from the server.
//
//   FLUUX_LIVE_APP=http://127.0.0.1:4395 FLUUX_LIVE_ACCOUNTS=/path/accounts.json FLUUX_LIVE_EVIDENCE=/path/dir \
//     npx playwright test --config e2e/playwright.pinned-live.config.ts
// accounts.json: { "ws": "ws://127.0.0.1:PORT/ws", "users": { "alice"|"bob"|"carol"|"dave": { "jid", "password" } } }
// Set FLUUX_LIVE_VIDEO to a scratch directory to record the delayed touch journey.
const accountsFile = process.env.FLUUX_LIVE_ACCOUNTS
test.skip(!accountsFile, 'FLUUX_LIVE_ACCOUNTS is not set')
const config = accountsFile ? JSON.parse(readFileSync(accountsFile, 'utf8')) as {
  ws: string; users: Record<string, { jid: string; password: string }>
} : null
const loopback = ['127.0.0.1', 'localhost', '[::1]']
if (config) {
  if (!loopback.includes(new URL(config.ws).hostname)) throw new Error('live proof refuses a non-loopback server')
  if (!process.env.FLUUX_LIVE_APP || !loopback.includes(new URL(process.env.FLUUX_LIVE_APP).hostname)) throw new Error('live proof refuses a non-loopback app')
}
const evidence = process.env.FLUUX_LIVE_EVIDENCE
const NODE = 'urn:xmpp:fluux:pinned-conversations:0'
const PUBSUB = 'http://jabber.org/protocol/pubsub'
const PEERS = ['bob', 'carol', 'dave'] as const

const CONVERSATIONS = 'urn:xmpp:fluux:conversations:0'
const BOOKMARKS = 'urn:xmpp:bookmarks:1'
const ROOM = 'release-planning@conference.localhost'
type Pin = { jid: string; kind: 'chat' | 'room' }
const chatPin = (name: string): Pin => ({ jid: `${name}@localhost`, kind: 'chat' })
const roomPin: Pin = { jid: ROOM, kind: 'room' }

async function connect(browser: Browser, touch = false, videoDir?: string) {
  const { jid, password } = config!.users.alice
  const viewport = touch ? { width: 390, height: 844 } : { width: 1280, height: 800 }
  const context = await browser.newContext({
    viewport, hasTouch: touch, isMobile: touch,
    ...(videoDir && { recordVideo: { dir: videoDir, size: viewport } }),
  })
  const page = await context.newPage()
  const frames: string[] = []
  page.on('websocket', ws => ws.on('framesent', f => { if (typeof f.payload === 'string') frames.push(f.payload) }))
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await page.goto('/')
  await page.locator('#jid').fill(jid)
  await page.locator('input[type=password]').first().fill(password)
  await page.getByRole('switch', { name: 'Advanced mode', exact: true }).click()
  await page.locator('#server').fill(config!.ws)
  await page.getByText('Remember me').click()
  await page.getByRole('button', { name: 'Connect' }).click()
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible({ timeout: 30_000 })
  return { page, context, frames }
}

async function script(name: string) {
  const { password } = config!.users[name]
  const c = xmppClient({ service: config!.ws, domain: 'localhost', username: name, password, resource: `aaa-${randomUUID().slice(0, 6)}` })
  c.on('error', () => {})
  await c.start()
  return {
    c,
    say: (to: string, body: string) => c.send(xml('message', { to: `${to}@localhost`, type: 'chat', id: randomUUID() }, xml('body', {}, body))),
    async bookmarkRoom() {
      await c.iqCaller.request(xml('iq', { type: 'set' },
        xml('pubsub', { xmlns: PUBSUB }, xml('publish', { node: BOOKMARKS },
          xml('item', { id: ROOM }, xml('conference', { xmlns: BOOKMARKS, name: 'Release planning', autojoin: 'false' }))))))
    },
    /** Undefined means the node does not exist; an empty list means the item has no pins. */
    async pins(): Promise<Pin[] | undefined> {
      const reply = await c.iqCaller.request(xml('iq', { type: 'get' }, xml('pubsub', { xmlns: PUBSUB }, xml('items', { node: NODE })))).catch((error: { element?: { getChild(n: string): unknown } }) => {
        if (error.element?.getChild('item-not-found')) return undefined
        throw error
      })
      const item = reply?.getChild('pubsub', PUBSUB)?.getChild('items')?.getChildren('item')[0]
      return item ? item.getChild('pinned')?.getChildren('pin').map((p: { attrs: { jid: string; type: Pin['kind'] } }) => ({ jid: p.attrs.jid, kind: p.attrs.type })) ?? [] : undefined
    },
    async archived(jid: string): Promise<boolean | undefined> {
      const reply = await c.iqCaller.request(xml('iq', { type: 'get' }, xml('pubsub', { xmlns: PUBSUB }, xml('items', { node: CONVERSATIONS }))))
        .catch((error: { element?: { getChild(n: string): unknown } }) => {
          if (error.element?.getChild('item-not-found')) return undefined
          throw error
        })
      const item = reply?.getChild('pubsub', PUBSUB)?.getChild('items')?.getChildren('item')[0]
      const conversation = item?.getChild('conversations', CONVERSATIONS)?.getChildren('conversation')
        .find((entry: { attrs: { jid: string } }) => entry.attrs.jid === jid)
      return conversation ? conversation.attrs.archived === 'true' : undefined
    },
    /** Start from a server that has never seen the node, so a rerun on the same lab proves the same thing. */
    async dropNode() {
      await c.iqCaller.request(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: `${PUBSUB}#owner` }, xml('delete', { node: NODE })))).catch(() => {})
    },
    stop: () => c.stop().catch(() => {}),
  }
}

const chips = (page: Page) => page.getByTestId('pinned-chips').locator('[data-pin-jid]')
const chipJids = (page: Page) => chips(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-pin-jid')))
const sidebar = (page: Page) => page.getByRole('complementary')
const chatRow = (page: Page, peer: string) => sidebar(page).locator(`[data-conv-id="${peer}@localhost"]`)
const roomRow = (page: Page) => sidebar(page).locator(`[data-room-jid="${ROOM}"]`)
const marker = (row: ReturnType<typeof chatRow>) => row.getByRole('img', { name: 'Pinned', exact: true })
const sidebarPins = (page: Page) => sidebar(page).locator('[data-conv-id]').filter({
  has: page.getByRole('img', { name: 'Pinned', exact: true }),
}).evaluateAll((rows) => rows.map((row) => row.getAttribute('data-conv-id')))
async function shot(page: Page, name: string) {
  if (!evidence || test.info().repeatEachIndex !== 0) return
  await sidebar(page).screenshot({ path: `${evidence}/pinned-live-${name}.png` })
}
async function openTouchRowMenu(row: Locator, action: Locator) {
  await expect(row).toBeInViewport()
  const box = (await row.boundingBox())!
  const contact = { identifier: 1, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
  await row.dispatchEvent('touchstart', { touches: [contact], changedTouches: [contact] })
  await expect(action).toBeVisible()
  expect(await row.evaluate(el => !el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true })))).toBe(true)
}

async function pinFromRow(page: Page, row: ReturnType<typeof chatRow>, kind: Pin['kind'], touch = false) {
  const pin = page.getByRole('button', { name: `Pin ${kind}`, exact: true })
  if (touch) {
    await openTouchRowMenu(row, pin)
    await expect(marker(row)).toHaveCount(0)
    await expect(pin).toBeVisible()
    await pin.tap()
  } else {
    await row.click({ button: 'right' })
    await pin.click()
  }
}

// FLM-1426: a narrow touch client and a desktop client use the same private account order.
test('a touch client and desktop converge through pin, reorder, activity, reload and unpin', async ({ browser }) => {
  test.setTimeout(240_000)
  const reader = await script('alice')
  const peers = Object.fromEntries(await Promise.all(PEERS.map(async (n) => [n, await script(n)]))) as Record<typeof PEERS[number], Awaited<ReturnType<typeof script>>>
  await reader.dropNode()
  await reader.bookmarkRoom()
  const A = await connect(browser)
  const B = await connect(browser, true)
  const bob = chatPin('bob')
  const carol = chatPin('carol')
  const state = async (order: Pin[]) => {
    await expect.poll(() => reader.pins()).toEqual(order)
    await expect.poll(() => chipJids(A.page)).toEqual(order.map(pin => pin.jid))
    const chatOrder = order.filter(pin => pin.kind === 'chat').map(pin => pin.jid)
    await expect.poll(() => sidebarPins(A.page)).toEqual(chatOrder)
    await expect.poll(() => sidebarPins(B.page)).toEqual(chatOrder)
    await expect(chips(B.page)).toHaveCount(0)
    const ids = await sidebar(B.page).locator('[data-conv-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-conv-id')))
    expect(ids.slice(0, chatOrder.length)).toEqual(chatOrder)
    expect(new Set(ids).size).toBe(ids.length)
  }
  const go = (page: Page, view: 'rooms' | 'messages') => page.locator(`[data-nav="${view}"]`).click()
  const rooms = async (pinned: boolean) => {
    for (const { page } of [A, B]) {
      await go(page, 'rooms')
      await expect(roomRow(page)).toHaveCount(1)
      await expect(marker(roomRow(page))).toHaveCount(pinned ? 1 : 0)
    }
  }
  try {
    expect(await reader.pins()).toBeUndefined()
    for (const n of PEERS) await peers[n].say('alice', `hello from ${n}`)
    for (const c of [A, B]) for (const n of PEERS) await expect(chatRow(c.page, n)).toBeVisible({ timeout: 30_000 })
    expect(await reader.pins()).toBeUndefined()

    await pinFromRow(B.page, chatRow(B.page, 'bob'), 'chat', true)
    await state([bob])
    await rooms(false)
    await pinFromRow(B.page, roomRow(B.page), 'room', true)
    await expect.poll(() => reader.pins()).toEqual([bob, roomPin])
    await rooms(true)
    for (const { page } of [A, B]) await go(page, 'messages')
    await state([bob, roomPin])
    await pinFromRow(A.page, chatRow(A.page, 'carol'), 'chat')
    await state([bob, roomPin, carol])

    const carolChip = chips(A.page).and(A.page.locator(`[data-pin-jid="${carol.jid}"]`))
    for (const _ of [1, 2]) {
      await carolChip.click({ button: 'right' })
      await A.page.getByRole('button', { name: 'Move left', exact: true }).click()
    }
    await state([carol, bob, roomPin])

    await B.page.reload()
    await expect(chatRow(B.page, 'carol')).toBeVisible({ timeout: 30_000 })
    await state([carol, bob, roomPin])
    await rooms(true)
    await shot(B.page, 'touch-room-pin-after-reload')
    await shot(A.page, 'desktop-matching-room-pin')
    for (const { page } of [A, B]) await go(page, 'messages')
    const activity = 'The revised release notes are ready to review.'
    await peers.bob.say('alice', activity)
    await expect(chatRow(B.page, 'bob').getByText(activity, { exact: true })).toBeVisible()
    await state([carol, bob, roomPin])
    await shot(B.page, 'touch-after-reload-and-activity')
    await shot(A.page, 'desktop-matching-order')

    await chatRow(B.page, 'bob').tap()
    await B.page.getByRole('button', { name: 'More actions', exact: true }).tap()
    await B.page.getByRole('menuitem', { name: 'Unpin chat', exact: true }).tap()
    await B.page.getByRole('button', { name: 'Back to conversations', exact: true }).tap()
    await state([carol, roomPin])

    await chatRow(A.page, 'carol').click({ button: 'right' })
    await A.page.getByRole('button', { name: 'Delete', exact: true }).click()
    await A.page.getByRole('button', { name: 'Delete', exact: true }).last().click()
    await state([roomPin])
    await rooms(true)
    await roomRow(B.page).click({ button: 'right' })
    await B.page.getByRole('button', { name: 'Unpin room', exact: true }).tap()
    await rooms(false)
    for (const { page } of [A, B]) await go(page, 'messages')
    await state([])

    const nodes = new Set([...A.frames, ...B.frames].flatMap((f) => [...f.matchAll(/node="(urn:xmpp:fluux:pinned[^"]*)"/g)].map((m) => m[1])))
    expect([...nodes]).toEqual([NODE])
  } finally {
    await A.context.close(); await B.context.close()
    await reader.stop(); await Promise.all(PEERS.map((n) => peers[n].stop()))
  }
})

test('an offline pin merges with what the other client changed meanwhile', async ({ browser }) => {
  test.setTimeout(240_000)
  const reader = await script('alice')
  const peers = Object.fromEntries(await Promise.all(PEERS.map(async (n) => [n, await script(n)]))) as Record<typeof PEERS[number], Awaited<ReturnType<typeof script>>>
  await reader.dropNode()
  const A = await connect(browser)
  const B = await connect(browser)
  try {
    for (const n of PEERS) await peers[n].say('alice', `hello from ${n}`)
    for (const c of [A, B]) for (const n of PEERS) await expect(chatRow(c.page, n)).toBeVisible({ timeout: 30_000 })
    await pinFromRow(A.page, chatRow(A.page, 'bob'), 'chat')
    await expect.poll(() => chipJids(B.page), { timeout: 15_000 }).toEqual(['bob@localhost'])

    // A loses its connection and pins dave; meanwhile B pins carol and unpins bob.
    await A.context.setOffline(true)
    await pinFromRow(A.page, chatRow(A.page, 'dave'), 'chat')
    await expect.poll(() => chipJids(A.page)).toEqual(['bob@localhost', 'dave@localhost'])
    await pinFromRow(B.page, chatRow(B.page, 'carol'), 'chat')
    await chips(B.page).first().click({ button: 'right' })
    await B.page.getByRole('button', { name: 'Unpin', exact: true }).click()
    await expect.poll(() => reader.pins(), { timeout: 15_000 }).toEqual([chatPin('carol')])
    expect(await chipJids(A.page)).toEqual(['bob@localhost', 'dave@localhost'])
    await shot(A.page, 'a-offline-edit')

    await A.context.setOffline(false)
    // Both devices' edits survive: carol was added there, bob removed there, dave added here.
    await expect.poll(() => reader.pins(), { timeout: 90_000 }).toEqual([chatPin('carol'), chatPin('dave')])
    await expect.poll(() => chipJids(A.page), { timeout: 30_000 }).toEqual(['carol@localhost', 'dave@localhost'])
    await expect.poll(() => chipJids(B.page), { timeout: 30_000 }).toEqual(['carol@localhost', 'dave@localhost'])
    await shot(A.page, 'a-merged')
  } finally {
    await A.context.close(); await B.context.close()
    await reader.stop(); await Promise.all(PEERS.map((n) => peers[n].stop()))
  }
})

// FLM-1426: a synchronized archive is a visibility change, not a change to the private pin item.
test('a server-confirmed archived pin stays in Archive after touch reload', async ({ browser }) => {
  const reader = await script('alice')
  const bob = await script('bob')
  const carol = await script('carol')
  await reader.dropNode()
  const A = await connect(browser)
  const B = await connect(browser, true)
  const pin = chatPin('bob')
  const verifyArchive = async (page: Page) => {
    await expect(chatRow(page, 'carol')).toBeVisible()
    await expect(chatRow(page, 'bob')).toHaveCount(0)
    await page.getByRole('button', { name: 'Show archived conversations' }).click()
    await expect(chatRow(page, 'bob')).toHaveCount(1)
    await expect(marker(chatRow(page, 'bob'))).toHaveCount(1)
  }
  try {
    await bob.say('alice', 'Could you review the revised release notes?')
    await carol.say('alice', 'The release checklist is ready.')
    for (const { page } of [A, B]) await expect(chatRow(page, 'bob')).toBeVisible()
    await pinFromRow(B.page, chatRow(B.page, 'bob'), 'chat', true)
    await expect.poll(() => reader.pins()).toEqual([pin])
    await chatRow(B.page, 'bob').click({ button: 'right' })
    await B.page.getByRole('button', { name: 'Archive', exact: true }).tap()

    await expect.poll(() => reader.archived(pin.jid)).toBe(true)
    for (const { page } of [A, B]) await verifyArchive(page)
    await expect.poll(() => reader.pins()).toEqual([pin])
    await B.page.getByRole('button', { name: 'Show active conversations' }).tap()
    await B.page.reload()
    await verifyArchive(B.page)
    await expect.poll(() => reader.archived(pin.jid)).toBe(true)
    await expect.poll(() => reader.pins()).toEqual([pin])
    await shot(B.page, 'touch-archived-pin-after-reload')
    await B.page.getByRole('button', { name: 'Show active conversations' }).tap()
    await expect(chatRow(B.page, 'carol')).toBeVisible()
    await expect(chatRow(B.page, 'bob')).toHaveCount(0)
  } finally {
    await A.context.close(); await B.context.close()
    await reader.stop(); await bob.stop(); await carol.stop()
  }
})

function isConversationListRequest(frame: string) {
  return frame.includes('<items ') && frame.includes(`node="${CONVERSATIONS}"`)
}

async function holdReconnectConversationList(page: Page, direction: 'request' | 'response') {
  let held: string | undefined
  let liveList: string | undefined
  let release: (() => void) | undefined
  let released = false
  const iqId = (frame: string) => /^<iq\b[^>]*\sid=(['"])([^'"]+)\1/.exec(frame)?.[2]
  await page.routeWebSocket(config!.ws, socket => {
    const server = socket.connectToServer()
    let requestId: string | undefined
    const queued: Array<string | Buffer> = []
    const toServer = direction === 'request'
    // Queue subsequent frames in the same direction to preserve XEP-0198 ordering.
    socket.onMessage(frame => {
      if (!released && !requestId && typeof frame === 'string' && isConversationListRequest(frame)) {
        requestId = iqId(frame)
        if (toServer) held = frame
      }
      if (!released && toServer && held) queued.push(frame)
      else server.send(frame)
    })
    server.onMessage(frame => {
      if (!released && typeof frame === 'string') {
        if (frame.includes(`${PUBSUB}#event`) && frame.includes(CONVERSATIONS)) liveList = frame
        if (!toServer && !held && requestId && iqId(frame) === requestId) held = frame
      }
      if (!released && !toServer && held) queued.push(frame)
      else socket.send(frame)
    })
    release = () => {
      released = true
      for (const frame of queued.splice(0)) (toServer ? server : socket).send(frame)
    }
  })
  return { held: () => held, liveList: () => liveList, release: () => release?.() }
}

for (const timing of ['ordinary response', 'late response', 'live notification'] as const) {
  test(`touch Unarchive after reconnect keeps both clients in sync (${timing})`, async ({ browser }) => {
    const late = timing === 'late response'
    const overlap = timing === 'live notification'
    const tag = overlap ? 'unarchive-live-overlap' : late ? 'unarchive-late' : 'unarchive-ordinary'
    const jid = 'bob@localhost'
    const reader = await script('alice')
    const bob = await script('bob')
    const carol = await script('carol')
    const contacts = [jid, 'carol@localhost']
    for (const jid of contacts) {
      await reader.c.iqCaller.request(xml('iq', { type: 'set' }, xml('query', { xmlns: 'jabber:iq:roster' }, xml('item', { jid }))))
    }
    await reader.c.iqCaller.request(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
      xml('publish', { node: CONVERSATIONS }, xml('item', { id: 'current' }, xml('conversations', { xmlns: CONVERSATIONS },
        ...contacts.map(jid => xml('conversation', { jid }))))),
      xml('publish-options', {}, xml('x', { xmlns: 'jabber:x:data', type: 'submit' },
        xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, `${PUBSUB}#publish-options`)),
        xml('field', { var: 'pubsub#persist_items' }, xml('value', {}, 'true')),
        xml('field', { var: 'pubsub#access_model' }, xml('value', {}, 'whitelist')))))))
    const desktop = await connect(browser)
    const touch = await connect(browser, true, late ? process.env.FLUUX_LIVE_VIDEO : undefined)
    const a = desktop.page
    const b = touch.page
    let document = 0
    let fetchedListDocument = -1
    b.on('framenavigated', frame => { if (frame === b.mainFrame()) document++ })
    b.on('console', message => {
      if (/^\[Fluux\] Conversation sync: merged \d+ conversations from reconnect fetch$/.test(message.text())) fetchedListDocument = document
    })
    const listCheckpoint = () => ({ frames: touch.frames.length, document })
    const waitForReconnectFetch = async (checkpoint: ReturnType<typeof listCheckpoint>) => {
      await expect.poll(() => touch.frames.slice(checkpoint.frames).some(isConversationListRequest)).toBe(true)
      await expect.poll(() => fetchedListDocument).toBeGreaterThan(checkpoint.document)
    }
    const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
    const messages = (page: Page) => page.getByRole('heading', { name: 'Messages', exact: true })
    const bobPreview = 'Would Thursday work for the review?'
    const carolPreview = 'The release checklist is ready.'
    try {
      for (const client of [desktop, touch]) {
        await expect.poll(() => client.frames.some(frame => /^<presence[ >]/.test(frame))).toBe(true)
      }
      await bob.say('alice', bobPreview)
      await carol.say('alice', carolPreview)
      for (const page of [a, b]) {
        await expect(chatRow(page, 'bob').getByText(bobPreview, { exact: true })).toBeVisible()
        await expect(chatRow(page, 'carol').getByText(carolPreview, { exact: true })).toBeVisible()
      }
      const archiveFromDesktop = async (peer: string) => {
        await chatRow(a, peer).click({ button: 'right' })
        await button(a, 'Archive').click()
      }
      await archiveFromDesktop('bob')
      await expect.poll(() => reader.archived(jid)).toBe(true)
      for (const page of [a, b]) await expect(chatRow(page, 'bob')).toHaveCount(0)
      console.log(`${timing}: both clients and ejabberd confirmed the archive`)

      const delayed = late || overlap ? await holdReconnectConversationList(b, overlap ? 'request' : 'response') : undefined
      const firstReconnect = listCheckpoint()
      await b.reload()
      if (!delayed) await waitForReconnectFetch(firstReconnect)
      await expect(messages(b)).toBeVisible()
      await expect(chatRow(b, 'carol')).toBeVisible()
      await expect(chatRow(b, 'bob')).toHaveCount(0)
      await button(b, 'Show archived conversations').tap()
      await expect(chatRow(b, 'bob')).toBeVisible()
      await shot(b, `${tag}-archive`)
      const unarchive = button(b, 'Unarchive')
      await openTouchRowMenu(chatRow(b, 'bob'), unarchive)
      await shot(b, `${tag}-menu`)
      const bobArchived = /<conversation [^>]*jid=['"]bob@localhost['"][^>]*archived=['"]true['"]/
      if (delayed) {
        if (overlap) await expect.poll(() => delayed.held()?.includes(CONVERSATIONS)).toBe(true)
        else await expect.poll(delayed.held).toMatch(bobArchived)
      }
      await unarchive.tap()
      await expect(chatRow(b, 'bob')).toHaveCount(0)
      await button(b, 'Show active conversations').tap()
      await expect(messages(b)).toBeVisible()
      await expect(chatRow(b, 'bob')).toBeVisible()
      console.log(`${timing}: touch moved Bob to Messages${late ? ' before delivery of the archived server snapshot' : ''}`)

      try {
        if (overlap && delayed) {
          await archiveFromDesktop('carol')
          await expect.poll(delayed.liveList).toMatch(bobArchived)
          await expect.poll(delayed.liveList).toMatch(/<conversation [^>]*jid=['"]carol@localhost['"][^>]*archived=['"]true['"]/)
          await expect(chatRow(b, 'carol')).toHaveCount(0)
          console.log('live notification: desktop archived Carol; the full list still showed Bob archived')
          await expect(chatRow(b, 'bob')).toBeVisible()
        }
        delayed?.release()
        if (late) await waitForReconnectFetch(firstReconnect)
        await expect.poll(() => reader.archived(jid)).toBe(false)
        for (const page of [a, b]) {
          await expect(chatRow(page, 'bob')).toHaveCount(1)
          await expect(chatRow(page, 'bob')).toBeVisible()
        }
      } finally {
        await shot(b, `${tag}-touch-messages`)
        await shot(a, `${tag}-desktop-messages`)
      }
      console.log(`${timing}: Bob is active in the actual server item and visible once in both clients`)
      if (overlap) {
        await expect.poll(() => reader.archived('carol@localhost')).toBe(true)
        for (const page of [a, b]) {
          await expect(chatRow(page, 'carol')).toHaveCount(0)
          await button(page, 'Show archived conversations').click()
          await expect(chatRow(page, 'carol')).toBeVisible()
          await expect(chatRow(page, 'bob')).toHaveCount(0)
        }
        await shot(b, `${tag}-touch-archive`)
        await button(a, 'Show active conversations').click()
        // Use the same touch session so a reload cannot mask uncleared protection.
        await archiveFromDesktop('bob')
        await expect.poll(() => reader.archived(jid)).toBe(true)
        await expect(chatRow(b, 'bob')).toBeVisible()
        await expect(chatRow(a, 'bob')).toHaveCount(0)
        console.log('live notification: both choices synchronized; a later desktop archive of Bob applied on touch without reload')
        return
      }
      const secondReconnect = listCheckpoint()
      await b.reload()
      await waitForReconnectFetch(secondReconnect)
      await expect(messages(b)).toBeVisible()
      await expect(chatRow(b, 'bob')).toBeVisible()
      await button(b, 'Show archived conversations').tap()
      await expect(chatRow(b, 'bob')).toHaveCount(0)
      await expect.poll(() => reader.archived(jid)).toBe(false)
      console.log(`${timing}: after the second reconnect, Bob is still in Messages and not Archive`)
    } finally {
      await Promise.all([desktop.context.close(), touch.context.close(), reader.stop(), bob.stop(), carol.stop()])
    }
  })
}
