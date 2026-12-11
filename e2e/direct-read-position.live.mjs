import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import { client, xml } from '@xmpp/client'
import { parse } from 'ltx'
import { createServer } from 'vite'

// FLM-1477: on the second device, first open shows the divider immediately after
// the server's last-read message, including before chat discovery and off-page.
const trial = process.argv[2] ?? 'cold'
assert.ok(trial === 'cold' || trial === 'live', 'Choose cold or live')
assert.ok(process.env.FLUUX_LIVE_ACCOUNTS, 'Set FLUUX_LIVE_ACCOUNTS to a fresh loopback fixture')
const { ws, users } = JSON.parse(readFileSync(process.env.FLUUX_LIVE_ACCOUNTS, 'utf8'))
const endpoint = new URL(ws)
assert.equal(endpoint.protocol, 'ws:')
assert.equal(endpoint.hostname, '127.0.0.1')
assert.equal(users.alice.jid, 'alice@localhost')
assert.equal(users.bob.jid, 'bob@localhost')
const alice = users.alice.jid
const bob = users.bob.jid
const lastRead = 12
const total = trial === 'cold' ? 44 : 29
const mamNode = 'urn:xmpp:mam:2'
const markerNode = 'urn:xmpp:mds:displayed:0'
const text = (number) => `Release checklist ${String(number).padStart(3, '0')}: please review the staging notes before Friday.`

function parseFrame(payload) {
  if (typeof payload !== 'string') return undefined
  try { return parse(payload) } catch { return undefined }
}

function archiveId(frames, number) {
  for (const frame of frames) {
    const result = frame.getChild('result', mamNode)
    const message = result ? result.getChild('forwarded')?.getChild('message') : frame
    if (message?.getChildText('body') !== text(number)) continue
    const id = result?.attrs.id ?? message.getChildren('stanza-id').find(node =>
      node.attrs.by === alice || node.attrs.by === 'localhost')?.attrs.id
    if (id) return id
  }
}

function hasMarker(frame, kind, id) {
  const node = kind === 'live' ? frame.getChild('event')?.getChild('items')
    : frame.getChild('pubsub')?.getChild(kind === 'get' ? 'items' : 'publish')
  return node?.attrs.node === markerNode && node.getChildren('item').some(item =>
    item.attrs.id === bob && item.getChild('displayed')?.getChild('stanza-id')?.attrs.id === id)
}

async function observe(label, read) {
  const until = Date.now() + 16_000
  while (Date.now() < until) {
    const value = read()
    if (value) return value
    await delay(50)
  }
  throw new Error(`Missing prerequisite: ${label}`)
}

async function open(page) {
  await page.bringToFront()
  await page.locator(`[data-conv-id="${bob}"]`).first().click()
  await page.locator('[data-message-list] [data-message-body]').first().waitFor({ state: 'visible' })
}

function openingView(page) {
  return page.evaluate(async () => {
    // Give the virtual scroller its layout pass without waiting for any particular row.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const list = document.querySelector('[data-message-list]')
    const bounds = list.getBoundingClientRect()
    const rows = [...list.querySelectorAll('[data-message-body]')].flatMap(element => {
      const match = element.textContent.match(/Release checklist (\d+)/)
      const rect = element.getBoundingClientRect()
      return match ? [{ number: Number(match[1]), top: rect.top - bounds.top, bottom: rect.bottom - bounds.top }] : []
    })
    const marker = list.querySelector('[data-new-message-marker]')
    const y = marker ? marker.getBoundingClientRect().top - bounds.top : null
    return {
      visible: rows.filter(row => row.bottom > 0 && row.top < list.clientHeight).map(row => row.number),
      divider: y === null ? null : { y, before: rows.find(row => row.top >= y)?.number },
      height: list.clientHeight,
    }
  })
}

const appRoot = fileURLToPath(new URL('../apps/fluux/', import.meta.url))
process.chdir(appRoot)
const server = await createServer({ root: appRoot, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
const peer = client({ service: ws, domain: 'localhost', username: 'bob', password: users.bob.password, resource: 'sender' })
peer.on('error', () => {})
let browser
try {
  await server.listen()
  const app = `http://127.0.0.1:${server.httpServer.address().port}`
  await peer.start()
  await peer.send(xml('presence', {}, xml('priority', {}, '5')))
  browser = await chromium.launch()
  async function connect(width) {
    const context = await browser.newContext({ viewport: { width, height: 660 } })
    const page = await context.newPage()
    const sent = [], received = []
    page.on('websocket', socket => {
      if (socket.url() !== ws) return
      socket.on('framesent', ({ payload }) => { const frame = parseFrame(payload); if (frame) sent.push(frame) })
      socket.on('framereceived', ({ payload }) => { const frame = parseFrame(payload); if (frame) received.push(frame) })
    })
    await page.addInitScript(() => {
      localStorage.setItem('i18nextLng', 'en')
      localStorage.setItem('fluux-advanced-mode', 'true')
    })
    await page.goto(app)
    await page.locator('#jid').fill(alice)
    await page.locator('input[type=password]').first().fill(users.alice.password)
    if (!await page.locator('#server').isVisible()) await page.getByRole('switch', { name: 'Advanced' }).click()
    await page.locator('#server').fill(ws)
    const remember = page.getByText('Remember me', { exact: true })
    if (await remember.isVisible()) await remember.click()
    await page.getByRole('button', { name: 'Connect', exact: true }).click()
    await page.getByRole('button', { name: 'Settings', exact: true }).waitFor({ timeout: 25_000 })
    return { context, page, sent, received }
  }
  async function send(first, last) {
    for (let number = first; number <= last; number++) {
      const id = randomUUID()
      await peer.send(xml('message', { to: alice, type: 'chat', id },
        xml('body', {}, text(number)), xml('origin-id', { xmlns: 'urn:xmpp:sid:0', id })))
      // Space the fixture's messages so archive timestamps distinguish their order.
      await delay(18)
    }
  }

  const a = await connect(1080)
  let b = trial === 'live' ? await connect(430) : undefined
  await send(1, lastRead)
  const marker = await observe('A received the final read message with its archive ID', () => archiveId(a.received, lastRead))
  await open(a.page)
  await a.page.locator('[data-message-list]').getByText(text(lastRead), { exact: true }).waitFor({ state: 'attached' })
  await a.page.locator('[data-message-list]').hover()
  await a.page.mouse.wheel(0, 2000)
  await observe('server acknowledged A’s publication for message 12', () => {
    const publication = a.sent.find(frame => hasMarker(frame, 'publish', marker))
    return publication && a.received.some(frame => frame.is('iq') && frame.attrs.type === 'result' && frame.attrs.id === publication.attrs.id)
  })
  assert.ok((await openingView(a.page)).visible.includes(lastRead), 'A showed the message it marked read')
  if (b) await observe('B received the same marker live', () => b.received.some(frame => hasMarker(frame, 'live', marker)))
  await a.context.close()
  await send(lastRead + 1, total)
  let coldPrerequisites
  if (b) {
    await observe('B received the remaining messages', () => archiveId(b.received, total))
  } else {
    b = await connect(430)
    await observe('B fetched A’s exact marker from the server', () => b.received.some(frame => hasMarker(frame, 'get', marker)))
    const newest = await observe('B received the latest message in its initial archive preview', () => archiveId(b.received, total))
    const markerFrame = b.received.findIndex(frame => hasMarker(frame, 'get', marker))
    const firstArchiveFrame = b.received.findIndex(frame => frame.getChild('result', mamNode))
    assert.ok(markerFrame >= 0 && markerFrame < firstArchiveFrame, 'B receives the marker before archive discovery')
    const cacheModule = `/@fs${fileURLToPath(new URL('../packages/fluux-sdk/src/utils/messageCache.ts', import.meta.url))}`
    const cached = await b.page.waitForFunction(async ({ cacheModule, alice, bob, newest, marker }) => {
      const cache = await import(cacheModule)
      const hasArchiveRow = async (id) => {
        const row = await cache.readChatMessageByArchiveId(bob, id)
        return row === null ? null : row?.ownArchiveId === id && row.ownArchiveBy === alice
      }
      if (!await hasArchiveRow(newest)) return false
      const cachedMarker = await hasArchiveRow(marker)
      return cachedMarker === null ? false : { cachedMarker }
    }, { cacheModule, alice, bob, newest, marker })
    const { cachedMarker } = await cached.jsonValue()
    await cached.dispose()
    assert.equal(cachedMarker, false, 'The acknowledged marker is outside B’s initial cache')
    coldPrerequisites = { markerBeforeArchiveDiscovery: true, cachedMarker }
  }
  assert.equal(await b.page.locator('[data-message-list]').count(), 0, 'B must not auto-open before the tap')
  await open(b.page)
  const view = await openingView(b.page)
  console.log(JSON.stringify({ browser: browser.version(), trial, total, acknowledged: lastRead, markerReceipt: trial, coldPrerequisites, view }))
  if (process.env.FLUUX_OPENING_PICTURE) await b.page.screenshot({ path: process.env.FLUUX_OPENING_PICTURE })
  assert.equal(view.divider?.before ?? null, lastRead + 1, 'B’s first unread row after A read message 12')
  assert.ok(view.divider.y >= -2 && view.divider.y < view.height, 'B opens with the divider in the viewport')
  assert.ok(view.visible.includes(lastRead + 1), 'B opens with message 13 visible')
} finally {
  try { await browser?.close() } finally {
    try { await peer.stop() } finally { await server.close() }
  }
}
