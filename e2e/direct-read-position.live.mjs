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
const keyboardSwitch = trial === 'held-switch-keyboard'
const switchesTarget = trial === 'held-switch' || keyboardSwitch
const heldOpening = switchesTarget || ['held-ordinary', 'held-pinned', 'held-back', 'held-marker', 'held-account', 'reconnect', 'continuation'].includes(trial)
const readThrough = trial === 'read-through'
assert.ok(['cold', 'live'].includes(trial) || heldOpening || readThrough, 'Unknown direct-read-position trial')
assert.ok(process.env.FLUUX_LIVE_ACCOUNTS, 'Set FLUUX_LIVE_ACCOUNTS to a fresh loopback fixture')
const { ws, users } = JSON.parse(readFileSync(process.env.FLUUX_LIVE_ACCOUNTS, 'utf8'))
const endpoint = new URL(ws)
assert.equal(endpoint.protocol, 'ws:')
assert.equal(endpoint.hostname, '127.0.0.1')
assert.equal(users.alice.jid, 'alice@localhost')
assert.equal(users.bob.jid, 'bob@localhost')
if (switchesTarget) assert.equal(users.carol?.jid, 'carol@localhost')
const alice = users.alice.jid
const bob = users.bob.jid
const lastRead = 12
const total = trial === 'live' ? 29 : 44
const connectionModule = `/@fs${fileURLToPath(new URL('../packages/fluux-sdk/src/stores/connectionStore.ts', import.meta.url))}`
const sdkStore = `/@fs${fileURLToPath(new URL('../packages/fluux-sdk/src/stores/chatStore.ts', import.meta.url))}`
const mamNode = 'urn:xmpp:mam:2'
const rsm = 'http://jabber.org/protocol/rsm'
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
    const value = await read()
    if (value) return value
    await delay(50)
  }
  throw new Error(`Missing prerequisite: ${label}`)
}

async function open(page, id = bob) {
  await page.bringToFront()
  await page.locator(`[data-conv-id="${id}"]`).first().click()
  await page.locator(`[data-conversation-thread="${id}"] [data-message-body]`).first().waitFor({ state: 'visible' })
}

// FLM-1708: hold the response to the real marker probe, not the SDK method.
// This also catches a duplicate probe sent by the foreground before release.
async function holdMarkerProbe(page, marker, shortenFirstPage = false) {
  const requests = []
  const publications = []
  let release
  let holding = true
  let firstPage
  let continuationCursor
  const cursors = []
  const pageSizes = []
  const resume = () => { holding = false; release?.() }
  await page.routeWebSocket(ws, socket => {
    const upstream = socket.connectToServer()
    let heldId
    socket.onMessage(raw => {
      const frame = parseFrame(raw)
      const set = frame?.getChild('query', mamNode)?.getChild('set', rsm)
      if (set?.getChildText('before') === marker && set.getChildText('max') === '1') {
        requests.push('anchor-probe')
        heldId ??= frame.attrs.id
      }
      const after = set?.getChildText('after')
      if (after === marker || (continuationCursor && after === continuationCursor)) {
        requests.push(after === marker ? 'context-page' : 'continuation')
        cursors.push(after)
        pageSizes.push(Number(set.getChildText('max')))
        if (shortenFirstPage && after === marker && !firstPage) {
          firstPage = frame.attrs.id
          set.getChild('max').children = ['1']
          raw = frame.toString()
        }
      }
      const node = frame?.getChild('pubsub')?.getChild('publish')
      if (node?.attrs.node === markerNode && node.getChild('item')?.attrs.id === bob) publications.push('read')
      upstream.send(raw)
    })
    upstream.onMessage(raw => {
      const frame = parseFrame(raw)
      if (firstPage && frame?.attrs.id === firstPage) continuationCursor = frame.getChild('fin', mamNode)?.getChild('set', rsm)?.getChildText('last')
      if (holding && frame?.is('iq') && frame.attrs.id === heldId) release = () => socket.send(raw)
      else socket.send(raw)
    })
  })
  return { requests, cursors, pageSizes, publications, cursor: () => continuationCursor, held: () => release && resume, resume }
}

function receivedProbeReply(browser, marker) {
  const probe = browser.sent.find(frame => frame.getChild('query', mamNode)?.getChild('set', rsm)?.getChildText('before') === marker)
  return probe && browser.received.some(frame => frame.is('iq') && frame.attrs.id === probe.attrs.id && frame.getChild('fin', mamNode))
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
let otherResource
let otherPeer
try {
  await server.listen()
  const app = `http://127.0.0.1:${server.httpServer.address().port}`
  await peer.start()
  await peer.send(xml('presence', {}, xml('priority', {}, '5')))
  browser = await chromium.launch()
  async function login(page, user) {
    await page.locator('#jid').fill(user.jid)
    await page.locator('input[type=password]').first().fill(user.password)
    if (!await page.locator('#server').isVisible()) await page.getByRole('switch', { name: 'Advanced' }).click()
    await page.locator('#server').fill(ws)
    const remember = page.getByText('Remember me', { exact: true })
    if (await remember.isVisible()) await remember.click()
    await page.getByRole('button', { name: 'Connect', exact: true }).click()
    await page.getByRole('button', { name: 'Settings', exact: true }).waitFor({ timeout: 25_000 })
  }
  async function connect(width, heldMarker, existingProfile) {
    const context = existingProfile ?? await browser.newContext({ viewport: { width, height: 660 } })
    const page = await context.newPage()
    const hold = heldMarker ? await holdMarkerProbe(page, heldMarker, trial === 'continuation') : undefined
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
    await login(page, users.alice)
    return { context, page, sent, received, hold }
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

  async function otherDevice() {
    if (!otherResource) {
      otherResource = client({ service: ws, domain: 'localhost', username: 'alice', password: users.alice.password, resource: 'read-control' })
      otherResource.on('error', () => {})
      await otherResource.start()
      await otherResource.send(xml('presence', {}, xml('priority', {}, '-1')))
    }
    return otherResource
  }
  async function publish(id) {
    const other = await otherDevice()
    await other.iqCaller.request(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: 'http://jabber.org/protocol/pubsub' },
      xml('publish', { node: markerNode }, xml('item', { id: bob }, xml('displayed', { xmlns: markerNode },
        xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: alice, id })))))))
  }
  async function pointer(page) {
    return page.evaluate(async ({ sdkStore, bob }) => {
      const { chatStore } = await import(sdkStore)
      return chatStore.getState().conversationMeta.get(bob)?.readPointer?.identity.archiveId
    }, { sdkStore, bob })
  }
  async function sendOther(number) {
    const id = randomUUID()
    await otherPeer.send(xml('message', { to: alice, type: 'chat', id },
      xml('body', {}, text(number)), xml('origin-id', { xmlns: 'urn:xmpp:sid:0', id })))
  }
  async function closeChat(page) {
    await page.getByRole('main').getByRole('button', { name: /back/i }).click()
    await page.locator(`[data-conv-id="${bob}"]`).first().waitFor({ state: 'visible' })
  }
  const a = await connect(readThrough ? 430 : 1080)
  let b = trial === 'live' ? await connect(430) : undefined
  await send(1, readThrough ? total : lastRead)
  const marker = await observe('A received the final read message with its archive ID', () => archiveId(a.received, lastRead))
  await open(a.page)
  if (readThrough) {
    const newest = await observe('read-through chat has a newest archive row', () => archiveId(a.received, total))
    const list = a.page.locator('[data-message-list]')
    await list.hover()
    await a.page.keyboard.press('Escape')
    await a.page.locator('[data-message-list]').getByText(text(total), { exact: true }).waitFor({ state: 'visible' })
    await observe('server acknowledged the read-through position', () => {
      const publication = a.sent.find(frame => hasMarker(frame, 'publish', newest))
      return publication && a.received.some(frame => frame.is('iq') && frame.attrs.type === 'result' && frame.attrs.id === publication.attrs.id)
    })
    assert.equal(await pointer(a.page), newest)
    await closeChat(a.page)
    const before = a.sent.length
    const beforePublish = a.received.length
    await publish(marker)
    await observe('the older position actually arrived', () => a.received.slice(beforePublish).some(frame => hasMarker(frame, 'live', marker)))
    await open(a.page)
    const liveEdge = await openingView(a.page)
    assert.ok(liveEdge.visible.includes(total))
    assert.equal(liveEdge.divider, null)
    assert.equal(await pointer(a.page), newest)
    const pages = a.sent.slice(before).filter(frame => frame.getChild('query', mamNode)?.getChild('set', rsm)?.getChildText('after') === marker)
    assert.equal(pages.length, 0)
    await list.hover()
    await a.page.mouse.wheel(0, -315)
    await a.page.waitForFunction(() => {
      const list = document.querySelector('[data-message-list]')
      return list && list.scrollHeight - list.clientHeight - list.scrollTop > 150
    })
    const saved = await openingView(a.page)
    assert.ok(!saved.visible.includes(total))
    await closeChat(a.page)
    await a.context.setOffline(true)
    await open(a.page)
    const offline = await openingView(a.page)
    assert.deepEqual(offline.visible, saved.visible)
    assert.equal(await pointer(a.page), newest)
    await a.context.setOffline(false)
    await a.page.evaluate(async path => { window.__connectionStatus = (await import(path)).connectionStore.getState }, connectionModule)
    await a.page.waitForFunction(() => window.__connectionStatus().status === 'online')
    await a.page.locator('[data-header-overflow-trigger]').click()
    await a.page.getByRole('menuitem', { name: 'Jump to date', exact: true })
      .or(a.page.getByRole('button', { name: 'Jump to date', exact: true })).click()
    const picker = a.page.getByRole('dialog', { name: 'Jump to date', exact: true })
    await picker.getByRole('button', { name: 'Go', exact: true }).click()
    await picker.waitFor({ state: 'hidden' })
    const jump = await openingView(a.page)
    assert.ok(jump.visible.includes(1), 'The explicit date jump takes priority over the saved position')
    assert.equal(await pointer(a.page), newest)
    console.log(JSON.stringify({ trial, liveEdge, saved, offline, jump, forwardPages: pages.length, newestPointerPreserved: true }))
  } else {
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
    if (switchesTarget) {
      otherPeer = client({ service: ws, domain: 'localhost', username: 'carol', password: users.carol.password, resource: 'other-chat' })
      otherPeer.on('error', () => {})
      await otherPeer.start()
      await sendOther(51)
      await otherPeer.iqCaller.request(xml('iq', { type: 'get' }, xml('ping', { xmlns: 'urn:xmpp:ping' })))
    }
    if (trial === 'continuation') {
      const other = await otherDevice()
      const id = randomUUID()
      await other.send(xml('message', { to: bob, type: 'chat', id },
        xml('body', {}, 'I will take the next checklist item.'), xml('origin-id', { xmlns: 'urn:xmpp:sid:0', id })))
      await other.iqCaller.request(xml('iq', { type: 'get' }, xml('ping', { xmlns: 'urn:xmpp:ping' })))
    }
    await send(lastRead + 1, total)
    let coldPrerequisites
    if (b) {
      await observe('B received the remaining messages', () => archiveId(b.received, total))
    } else {
      b = await connect(switchesTarget ? 1080 : 430, marker)
      await observe('B fetched A’s exact marker from the server', () => b.received.some(frame => hasMarker(frame, 'get', marker)))
      const newest = await observe('B received the latest message in its initial archive preview', () => archiveId(b.received, total))
      const markerFrame = b.received.findIndex(frame => hasMarker(frame, 'get', marker))
      const firstArchiveFrame = b.received.findIndex(frame => frame.getChild('result', mamNode))
      assert.ok(markerFrame >= 0 && markerFrame < firstArchiveFrame, 'B receives the marker before archive discovery')
      const cacheModule = `/@fs${fileURLToPath(new URL('../packages/fluux-sdk/src/utils/messageCache.ts', import.meta.url))}`
      const { cachedMarker } = await observe('the initial archive preview is committed to the local cache', () =>
        b.page.evaluate(async ({ cacheModule, alice, bob, newest, marker }) => {
          const cache = await import(cacheModule)
          const latestRow = await cache.readChatMessageByArchiveId(bob, newest)
          if (latestRow?.ownArchiveId !== newest || latestRow.ownArchiveBy !== alice) return false
          const markerRow = await cache.readChatMessageByArchiveId(bob, marker)
          return markerRow === null ? false : { cachedMarker: markerRow !== undefined }
        }, { cacheModule, alice, bob, newest, marker }))
      assert.equal(cachedMarker, false, 'The acknowledged marker is outside B’s initial cache')
      coldPrerequisites = { markerBeforeArchiveDiscovery: true, cachedMarker }
    }
    assert.equal(await b.page.locator('[data-message-list]').count(), 0, 'B must not auto-open before the tap')
    if (heldOpening) {
      const { page, hold } = b
      const release = await observe('one prefetch is in flight before selection', hold.held)
      const sidebarRow = page.locator(`[data-conv-id="${bob}"]`).first()
      const otherChat = users.carol?.jid
      if (trial === 'held-pinned') {
        await sidebarRow.click({ button: 'right' })
        await page.getByRole('button', { name: 'Pin chat', exact: true }).click()
      }
      if (keyboardSwitch) {
        const unread = async (jid, body) => page.evaluate(async ({ sdkStore, jid, body }) => {
          const { chatStore } = await import(sdkStore)
          const chat = chatStore.getState().conversations.get(jid)
          return chat && chat.unreadCount > 0 && chat.lastMessage?.body === body
        }, { sdkStore, jid, body })
        await sendOther(52)
        await observe('the second chat receives an unread live message', () => unread(otherChat, text(52)))
        await send(total + 1, total + 1)
        await observe('the loading target receives a newer unread live message', () => unread(bob, text(total + 1)))
      }
      await page.evaluate(async ({ sdkStore, bob }) => {
        const { chatStore } = await import(sdkStore)
        const before = chatStore.getState().conversationMeta.get(bob)?.readPointer
        const observations = { waitingReadChanges: 0, observedWait: false, committed: false, headerAfterFrames: null }
        window.__directOpening = observations
        chatStore.subscribe(state => {
          if (state.activationPending && state.activationTarget === bob) {
            observations.observedWait = true
            if (state.conversationMeta.get(bob)?.readPointer !== before) observations.waitingReadChanges++
          }
          if (!state.activationPending && state.activeConversationId === bob) observations.committed = true
        })
        document.addEventListener('click', event => {
          if (event.target.closest('[data-conv-id]')?.dataset.convId !== bob) return
          const start = performance.now()
          const sample = frames => {
            if (document.querySelector('[data-opening-chat] h2')) observations.headerAfterFrames = { frames, ms: Math.round(performance.now() - start) }
            else if (frames < 12 && !observations.committed) requestAnimationFrame(() => sample(frames + 1))
          }
          requestAnimationFrame(() => sample(1))
        }, { capture: true })
      }, { sdkStore, bob })
      await sidebarRow.click()
      const pending = page.locator(`[data-opening-chat="${bob}"]`)
      await pending.getByRole('heading', { level: 2, name: /bob/i }).waitFor({ state: 'visible' })
      await pending.getByRole('status').filter({ hasText: /loading/i }).waitFor({ state: 'visible' })
      assert.equal(await page.locator('main [data-message-list], main [contenteditable="true"]').count(), 0)
      const frames = await page.waitForFunction(() => window.__directOpening.headerAfterFrames)
      const header = await frames.jsonValue()
      await frames.dispose()
      assert.ok(header.frames <= 2, 'The selected header appears by the second frame, without the archive response')
      assert.deepEqual(hold.requests, ['anchor-probe'])
      assert.deepEqual(hold.publications, [])
      if (process.env.FLUUX_PENDING_PICTURE) await page.screenshot({ path: process.env.FLUUX_PENDING_PICTURE })
      if (switchesTarget) {
        if (keyboardSwitch) {
          const unread = await page.evaluate(async ({ sdkStore, bob, otherChat }) => {
            const { chatStore } = await import(sdkStore)
            const state = chatStore.getState()
            const candidates = [bob, otherChat].map(jid => state.conversations.get(jid))
            return candidates.map(chat => ({ unread: chat?.unreadCount, newest: chat?.lastMessage?.timestamp?.getTime() }))
          }, { sdkStore, bob, otherChat })
          assert.ok(unread.every(chat => chat.unread > 0) && unread[0].newest > unread[1].newest,
            `The loading chat must rank before another unread chat: ${JSON.stringify(unread)}`)
          await page.keyboard.press('Control+u')
          await page.locator(`[data-conversation-thread="${otherChat}"] [data-message-body]`).first().waitFor({ state: 'visible', timeout: 3000 })
        } else {
          await open(page, otherChat)
        }
        assert.equal(await page.evaluate(() => window.__directOpening.committed), false, 'The first chat did not commit while its reply was held')
        const before = await openingView(page)
        release()
        await observe('the held reply arrived after selecting another chat', () => receivedProbeReply(b, marker))
        assert.deepEqual(await openingView(page), before, 'The late reply must not move the second chat’s viewport')
        assert.equal(await page.evaluate(() => window.__directOpening.committed), false, 'The old chat must not reactivate after its late reply')
        assert.deepEqual(hold.requests, ['anchor-probe'])
        assert.deepEqual(hold.publications, [])
        console.log(JSON.stringify({ trial, switchedTarget: true, lateReply: true, view: before, requests: hold.requests }))
      } else if (trial === 'held-account') {
        // Exercise the backed SDK account reset while keeping the old transport alive long enough to deliver.
        const scopeModule = `/@fs${fileURLToPath(new URL('../packages/fluux-sdk/src/utils/storageScope.ts', import.meta.url))}`
        await page.evaluate(async ({ sdkStore, scopeModule, bob }) => {
          const { chatStore } = await import(sdkStore)
          const { setStorageScopeJid } = await import(scopeModule)
          setStorageScopeJid(bob)
          chatStore.getState().switchAccount(bob)
        }, { sdkStore, scopeModule, bob })
        await pending.waitFor({ state: 'detached' })
        release()
        await observe('the old account reply arrived on the still-open socket', () => receivedProbeReply(b, marker))
        assert.equal(await pointer(page), undefined)
        assert.equal(await page.evaluate(() => window.__directOpening.committed), false)
        const rows = await page.evaluate(async ({ cacheModule, bob }) => (await (await import(cacheModule)).getMessages('chat', bob)).length,
          { cacheModule: `/@fs${fileURLToPath(new URL('../packages/fluux-sdk/src/utils/messageCache.ts', import.meta.url))}`, bob })
        assert.equal(rows, 0)
        assert.deepEqual(hold.requests, ['anchor-probe'])
        console.log(JSON.stringify({ trial, replacedAccountScope: true, lateReply: true, cachedRows: rows, requests: hold.requests }))
      } else if (trial === 'reconnect') {
        release()
        const thread = page.locator(`[data-conversation-thread="${bob}"]`)
        await thread.locator('[data-message-body]').first().waitFor({ state: 'visible' })
        const newest = await observe('the archive supplied the newest row identity', () => archiveId(b.received, total))
        await page.keyboard.press('Escape')
        await observe('the first connection published the newest read position', () => {
          const publication = b.sent.find(frame => hasMarker(frame, 'publish', newest))
          return publication && b.received.some(frame => frame.is('iq') && frame.attrs.type === 'result' && frame.attrs.id === publication.attrs.id)
        })
        await closeChat(page)
        await page.waitForFunction(({ alice, newest }) => localStorage.getItem(`xmpp-chat-storage:${alice}`)?.includes(newest), { alice, newest })
        await page.close()
        const fresh = await connect(430, newest, b.context)
        await observe('the new connection fetched the same server marker', () => fresh.received.some(frame => hasMarker(frame, 'get', newest)))
        assert.equal(await pointer(fresh.page), newest)
        await open(fresh.page)
        const view = await openingView(fresh.page)
        assert.ok(view.visible.includes(total))
        assert.equal(view.divider, null)
        assert.equal(await pointer(fresh.page), newest)
        assert.deepEqual(hold.requests, ['anchor-probe', 'context-page'])
        const catchUp = `/@fs${fileURLToPath(new URL('../packages/fluux-sdk/src/utils/mamCatchUpUtils.ts', import.meta.url))}`
        const coverageSize = await fresh.page.evaluate(async path => (await import(path)).MAM_CATCHUP_FORWARD_MAX, catchUp)
        assert.ok(!fresh.hold.requests.includes('anchor-probe'), 'The retained marker must not be probed again')
        assert.ok(fresh.hold.pageSizes.every(size => size === coverageSize), 'Only coverage catch-up may request the live-edge cursor')
        console.log(JSON.stringify({ trial, view, retainedPointer: true, previousRequests: hold.requests,
          newMarkerProbes: 0, newReadContextPages: 0, coveragePageSizes: fresh.hold.pageSizes }))
      } else if (trial === 'held-marker') {
        const newer = await observe('the replacement is a verified newer archive row', () => archiveId(b.received, total))
        await publish(newer)
        await observe('B received the replacement marker', () => b.received.some(frame => hasMarker(frame, 'live', newer)))
        await page.locator(`[data-conversation-thread="${bob}"] [data-message-body]`).first().waitFor({ state: 'visible' })
        const before = await openingView(page)
        release()
        await observe('the old probe reply arrived after the replacement committed', () => receivedProbeReply(b, marker))
        const after = await openingView(page)
        assert.deepEqual(after, before)
        assert.equal(await pointer(page), newer)
        assert.ok(after.visible.includes(total))
        assert.equal(after.divider, null)
        assert.deepEqual(hold.requests, ['anchor-probe'])
        console.log(JSON.stringify({ trial, before, after, replacementHeld: true, requests: hold.requests }))
      } else if (trial === 'held-back') {
        await pending.getByRole('button', { name: /back/i }).click()
        await sidebarRow.waitFor({ state: 'visible' })
        await pending.waitFor({ state: 'detached' })
        release()
        await observe('the held reply reaches the browser after Back', () => receivedProbeReply(b, marker))
        const state = await page.evaluate(() => window.__directOpening)
        assert.equal(state.observedWait, true)
        assert.equal(state.waitingReadChanges, 0)
        assert.equal(state.committed, false)
        assert.equal(await page.locator('main [data-message-list]').count(), 0)
        assert.deepEqual(hold.requests, ['anchor-probe'])
        assert.deepEqual(hold.publications, [])
        console.log(JSON.stringify({ heldOpening: trial, header, ...state, lateReply: true, requests: hold.requests }))
      } else {
        release()
        await page.locator(`[data-conversation-thread="${bob}"] [data-message-list] [data-message-body]`).first().waitFor({ state: 'visible' })
        if (trial === 'continuation') {
          assert.deepEqual(hold.requests, ['anchor-probe', 'context-page', 'continuation'])
          assert.ok(hold.cursor() && hold.cursor() !== marker)
          assert.deepEqual(hold.cursors, [marker, hold.cursor()])
        } else assert.deepEqual(hold.requests, ['anchor-probe', 'context-page'])
        const state = await page.evaluate(() => window.__directOpening)
        assert.equal(state.observedWait, true, 'The store observer saw the selected target waiting')
        assert.equal(state.waitingReadChanges, 0)
        assert.equal(state.committed, true, 'The same target committed when its context arrived')
        console.log(JSON.stringify({ heldOpening: trial, header, ...state, requests: hold.requests }))
      }
    } else {
      b.hold?.resume()
      await open(b.page)
    }
    if (!switchesTarget && !['held-back', 'held-marker', 'held-account', 'reconnect'].includes(trial)) {
      const view = await openingView(b.page)
      console.log(JSON.stringify({ browser: browser.version(), trial, total, acknowledged: lastRead, markerReceipt: trial, coldPrerequisites, view }))
      if (process.env.FLUUX_OPENING_PICTURE) await b.page.screenshot({ path: process.env.FLUUX_OPENING_PICTURE })
      assert.equal(view.divider?.before ?? null, lastRead + 1, 'B’s first unread row after A read message 12')
      assert.ok(view.divider.y >= -2 && view.divider.y < view.height, 'B opens with the divider in the viewport')
      assert.ok(view.visible.includes(lastRead + 1), 'B opens with message 13 visible')
    }
  }
} finally {
  try { await browser?.close() } finally {
    try { await otherResource?.stop() } finally {
      try { await otherPeer?.stop() } finally {
        try { await peer.stop() } finally { await server.close() }
      }
    }
  }
}
