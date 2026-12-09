import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
// @ts-expect-error @xmpp/client ships no type declarations; the live proof only needs the loose shape used below.
import { client as xmppClient, xml } from '@xmpp/client'
import { test, expect, type Browser, type Page } from '@playwright/test'

// Live proof of synced pinned conversations against a disposable local ejabberd (loopback only):
// two real app clients of one account and scripted peers; the private node is read back from the server.
//
//   FLUUX_LIVE_APP=http://127.0.0.1:4395 FLUUX_LIVE_ACCOUNTS=/path/accounts.json FLUUX_LIVE_EVIDENCE=/path/dir \
//     npx playwright test --config e2e/playwright.pinned-live.config.ts
// accounts.json: { "ws": "ws://127.0.0.1:PORT/ws", "users": { "alice"|"bob"|"carol"|"dave": { "jid", "password" } } }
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

async function connect(browser: Browser) {
  const { jid, password } = config!.users.alice
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  const frames: string[] = []
  page.on('websocket', ws => ws.on('framesent', f => { if (typeof f.payload === 'string') frames.push(f.payload) }))
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await page.goto('/')
  await page.locator('#jid').fill(jid)
  await page.locator('input[type=password]').first().fill(password)
  await page.keyboard.press('Control+,')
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
    /** The jids the node's single item lists, in order; undefined when the node does not exist, [] when it holds an empty list. */
    async pins(): Promise<string[] | undefined> {
      const reply = await c.iqCaller.request(xml('iq', { type: 'get' }, xml('pubsub', { xmlns: PUBSUB }, xml('items', { node: NODE })))).catch((error: { element?: { getChild(n: string): unknown } }) => {
        if (error.element?.getChild('item-not-found')) return undefined
        throw error
      })
      const item = reply?.getChild('pubsub', PUBSUB)?.getChild('items')?.getChildren('item')[0]
      return item ? item.getChild('pinned')?.getChildren('pin').map((p: { attrs: { jid: string } }) => p.attrs.jid) ?? [] : undefined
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
const shot = async (page: Page, name: string) => { await page.mouse.move(1270, 790); await page.waitForTimeout(500); await page.screenshot({ path: evidence ? `${evidence}/pinned-live-${name}.png` : undefined, clip: { x: 0, y: 0, width: 1280, height: 400 } }) }
async function pinFromRow(page: Page, peer: string) {
  await page.getByRole('button', { name: 'Messages' }).first().click()
  await page.getByRole('complementary').getByText(peer, { exact: true }).first().click({ button: 'right' })
  await page.getByRole('button', { name: 'Pin to top bar' }).click()
}

test('two clients of one account converge on merged pins, and removals unpin', async ({ browser }) => {
  test.setTimeout(240_000)
  const reader = await script('alice')
  const peers = Object.fromEntries(await Promise.all(PEERS.map(async (n) => [n, await script(n)]))) as Record<typeof PEERS[number], Awaited<ReturnType<typeof script>>>
  await reader.dropNode()
  const A = await connect(browser)
  const B = await connect(browser)
  try {
    expect(await reader.pins()).toBeUndefined()
    for (const n of PEERS) await peers[n].say('alice', `hello from ${n}`)
    for (const c of [A, B]) for (const n of PEERS) await expect(c.page.getByRole('complementary').getByText(n, { exact: true }).first()).toBeVisible({ timeout: 30_000 })
    // The node is still absent: neither session published after reading it, and no pin exists yet.
    expect(await reader.pins()).toBeUndefined()

    // A pins bob from the row menu: B shows the chip from the server's push, and the node holds it.
    await pinFromRow(A.page, 'bob')
    await expect.poll(() => reader.pins(), { timeout: 15_000 }).toEqual(['bob@localhost'])
    await expect.poll(() => chipJids(B.page), { timeout: 15_000 }).toEqual(['bob@localhost'])
    await shot(B.page, 'b-shows-bob')

    // B pins carol: both converge on bob, carol.
    await pinFromRow(B.page, 'carol')
    await expect.poll(() => reader.pins(), { timeout: 15_000 }).toEqual(['bob@localhost', 'carol@localhost'])
    await expect.poll(() => chipJids(A.page), { timeout: 15_000 }).toEqual(['bob@localhost', 'carol@localhost'])
    await shot(A.page, 'a-converged')

    // Unpin on one device reaches the other and the node.
    await chips(A.page).first().click({ button: 'right' })
    await A.page.getByRole('button', { name: 'Unpin', exact: true }).click()
    await expect.poll(() => reader.pins(), { timeout: 15_000 }).toEqual(['carol@localhost'])
    await expect.poll(() => chipJids(B.page), { timeout: 15_000 }).toEqual(['carol@localhost'])

    // Deleting a pinned chat unpins it everywhere.
    await A.page.getByRole('complementary').getByText('carol', { exact: true }).first().click({ button: 'right' })
    await A.page.getByRole('button', { name: 'Delete', exact: true }).click()
    await A.page.getByRole('button', { name: 'Delete', exact: true }).last().click()
    await expect.poll(() => reader.pins(), { timeout: 15_000 }).toEqual([])
    await expect.poll(() => chipJids(B.page), { timeout: 15_000 }).toEqual([])

    // After a reload the pin shows again once the app has signed in and read the node (the node also holds it).
    await pinFromRow(A.page, 'dave')
    await expect.poll(() => reader.pins(), { timeout: 15_000 }).toEqual(['dave@localhost'])
    await A.page.reload()
    await expect(chips(A.page)).toHaveCount(1, { timeout: 15_000 })
    expect(await chipJids(A.page)).toEqual(['dave@localhost'])
    await shot(A.page, 'a-after-reload')

    // The app published whole lists to the one node only, never a second node.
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
    for (const c of [A, B]) for (const n of PEERS) await expect(c.page.getByRole('complementary').getByText(n, { exact: true }).first()).toBeVisible({ timeout: 30_000 })
    await pinFromRow(A.page, 'bob')
    await expect.poll(() => chipJids(B.page), { timeout: 15_000 }).toEqual(['bob@localhost'])

    // A loses its connection and pins dave; meanwhile B pins carol and unpins bob.
    await A.context.setOffline(true)
    await pinFromRow(A.page, 'dave')
    await expect.poll(() => chipJids(A.page)).toEqual(['bob@localhost', 'dave@localhost'])
    await pinFromRow(B.page, 'carol')
    await chips(B.page).first().click({ button: 'right' })
    await B.page.getByRole('button', { name: 'Unpin', exact: true }).click()
    await expect.poll(() => reader.pins(), { timeout: 15_000 }).toEqual(['carol@localhost'])
    expect(await chipJids(A.page)).toEqual(['bob@localhost', 'dave@localhost'])
    await shot(A.page, 'a-offline-edit')

    await A.context.setOffline(false)
    // Both devices' edits survive: carol was added there, bob removed there, dave added here.
    await expect.poll(() => reader.pins(), { timeout: 90_000 }).toEqual(['carol@localhost', 'dave@localhost'])
    await expect.poll(() => chipJids(A.page), { timeout: 30_000 }).toEqual(['carol@localhost', 'dave@localhost'])
    await expect.poll(() => chipJids(B.page), { timeout: 30_000 }).toEqual(['carol@localhost', 'dave@localhost'])
    await shot(A.page, 'a-merged')
  } finally {
    await A.context.close(); await B.context.close()
    await reader.stop(); await Promise.all(PEERS.map((n) => peers[n].stop()))
  }
})
