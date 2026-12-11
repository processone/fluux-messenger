import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { generateKey, createMessage, encrypt } from 'openpgp'
// @ts-expect-error @xmpp/client has no published declarations.
import { client as xmppClient, xml } from '@xmpp/client'
import { test, expect, type Browser, type BrowserContext, type ConsoleMessage, type Page } from '@playwright/test'

// Intent: issue #1453's approved room-only contract. Two actual application
// sessions, actual server discovery, reflected identities and archived markers.
// Control peers supply room setup, encrypted packets, private sync and occupant
// sessions. The app still owns viewing, focus, opt-out and nickname changes.
//
// FLUUX_LIVE_APP=http://localhost:5173 FLUUX_LIVE_ACCOUNTS=/path/accounts.json \
// FLUUX_LIVE_EVIDENCE=/path/evidence npx playwright test --config e2e/playwright.room-read-live.config.ts
// accounts.json uses the saved-messages.live.ts setup: { ws, users: { alice, bob } }.
// FLUUX_ROOM_READ_BEFORE=1 captures the unchanged base application's views.
// With --project=refocus-chromium or --project=refocus-webkit, the base run
// intentionally fails the row-motion check; it still checks remote Off.
const accountsFile = process.env.FLUUX_LIVE_ACCOUNTS
const evidence = process.env.FLUUX_LIVE_EVIDENCE
const videoDir = process.env.FLUUX_LIVE_VIDEO
const before = process.env.FLUUX_ROOM_READ_BEFORE === '1'
// Pin only disposable room names for serial, matched Before/After captures.
const fixtureId = process.env.FLUUX_ROOM_READ_FIXTURE_ID
if (fixtureId && !/^[a-f0-9]{8}$/.test(fixtureId)) throw new Error('Room fixture ID must contain eight lowercase hexadecimal characters')
const roomId = () => fixtureId ?? randomUUID().slice(0, 8)
const config = accountsFile ? JSON.parse(readFileSync(accountsFile, 'utf8')) as {
  ws: string; users: Record<'alice' | 'bob', { jid: string; password: string }>
} : undefined
const local = new Set(['localhost', '127.0.0.1', '[::1]'])
if (config) {
  if (!local.has(new URL(config.ws).hostname) || !process.env.FLUUX_LIVE_APP || !local.has(new URL(process.env.FLUUX_LIVE_APP).hostname)) throw new Error('Room proof requires loopback app and server')
  for (const name of ['alice', 'bob'] as const) if (config.users[name]?.jid !== `${name}@localhost`) throw new Error('Room proof refuses non-disposable accounts')
}
test.skip(!config, 'FLUUX_LIVE_ACCOUNTS is not set')
const MUC = 'http://jabber.org/protocol/muc'
const OWNER = `${MUC}#owner`
const ADMIN = `${MUC}#admin`
const DATA = 'jabber:x:data'
const MARKERS = 'urn:xmpp:chat-markers:0'
const BOOKMARKS = 'urn:xmpp:bookmarks:1'
const PUBSUB = 'http://jabber.org/protocol/pubsub'
const DISCO = 'http://jabber.org/protocol/disco#info'
const title = 'Read marker proof'
const publicTitle = 'Public room proof'
const otherTitle = 'Other private room proof'
const content = ['Room reading proof: first message', 'Room reading proof: focused advance', 'Room reading proof: sharing stopped']
interface App { page: Page; context: BrowserContext; sent: string[]; received: string[]; name: string; started: number; marks: Record<string, number>; sentObservers: Set<() => void>; quietChecks: { name: string; count: number; durationMs: number }[] }
const mark = (client: App, name: string) => { client.marks[name] = (Date.now() - client.started) / 1000 }
type PublicationLog = Pick<App, 'sent' | 'sentObservers' | 'quietChecks'>
const isRoomMarker = (frame: string) => /^<message\b/.test(frame) && frame.includes(MARKERS) && /type=['"]groupchat['"]/.test(frame)
const displayed = (app: Pick<App, 'sent'>) => app.sent.filter(isRoomMarker)
/** Observe a finite real-stream window; this is a negative check, not a retry. */
async function noPublication(client: PublicationLog, count: number, name: string) {
  expect(displayed(client)).toHaveLength(count)
  let timer: ReturnType<typeof setTimeout> | undefined
  let observed!: () => void
  const started = Date.now()
  try {
    await new Promise<void>((resolve, reject) => {
      observed = () => { if (displayed(client).length !== count) reject(new Error(`Unexpected room publication during ${name}`)) }
      client.sentObservers.add(observed)
      timer = setTimeout(resolve, 650)
    })
    expect(displayed(client)).toHaveLength(count)
    client.quietChecks.push({ name, count, durationMs: Date.now() - started })
  } finally { clearTimeout(timer); client.sentObservers.delete(observed) }
}
const shot = async (page: Page, name: string) => {
  if (!evidence) return
  await page.mouse.move(1270, 790)
  // Keep the recording at real speed, but photograph the completed view rather
  // than an opening dialog's first translucent frame. Ignore infinite pulses.
  await page.evaluate(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    await Promise.all(document.getAnimations()
      .filter(animation => animation.playState === 'running' && Number.isFinite(animation.effect?.getComputedTiming().iterations))
      .map(animation => animation.finished.catch(() => {})))
  })
  await page.screenshot({ path: `${evidence}/room-read-${before ? 'before' : 'after'}-${name}.png` })
}
async function app(browser: Browser, name: 'alice' | 'bob', touch = false, prepare?: (page: Page) => Promise<void>): Promise<App> {
  if (videoDir) mkdirSync(videoDir, { recursive: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: touch,
    ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } } : {}) })
  const started = Date.now()
  const page = await context.newPage()
  await prepare?.(page)
  const startupError = (error: Error) => console.error('Live app startup error:', error.message)
  const startupConsole = (message: ConsoleMessage) => { if (message.type() === 'error') console.error('Live app startup console error:', message.text()) }
  page.on('pageerror', startupError)
  page.on('console', startupConsole)
  const sent: string[] = [], received: string[] = []
  const sentObservers = new Set<() => void>()
  page.on('websocket', socket => {
    socket.on('framesent', frame => { if (typeof frame.payload === 'string') { sent.push(frame.payload); for (const observe of sentObservers) observe() } })
    socket.on('framereceived', frame => { if (typeof frame.payload === 'string') received.push(frame.payload) })
  })
  await page.addInitScript(() => { localStorage.setItem('i18nextLng', 'en'); localStorage.setItem('fluux-theme', 'dark') })
  try {
    await page.goto('/')
    await page.locator('#jid').fill(config!.users[name].jid)
  } catch (error) {
    if (evidence) {
      const prefix = `${evidence}/room-read-${before ? 'before' : 'after'}-startup-${name}`
      try {
        await page.screenshot({ path: `${prefix}.png` })
        writeFileSync(`${prefix}.html`, await page.content())
      } catch { console.error('Live app startup evidence could not be captured') }
    }
    throw error
  } finally {
    // Stop startup diagnostics before any disposable password enters the page.
    page.off('pageerror', startupError)
    page.off('console', startupConsole)
  }
  await page.locator('input[type=password]').first().fill(config!.users[name].password)
  await page.keyboard.press('Control+,')
  await page.locator('#server').fill(config!.ws)
  await page.getByText('Remember me').click()
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible({ timeout: 30_000 })
  return { page, context, sent, received, name, started, marks: {}, sentObservers, quietChecks: [] }
}
async function peer(name: 'alice' | 'bob') {
  const client = xmppClient({ service: config!.ws, domain: 'localhost', username: name,
    password: config!.users[name].password, resource: `room-proof-${randomUUID()}` })
  client.on('error', () => {})
  await client.start()
  return client
}
async function joinControl(client: Awaited<ReturnType<typeof peer>>, jid: string, nick = 'Setup') {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { client.off('stanza', handler); reject(new Error('Control room join did not complete')) }, 15_000)
    const handler = (stanza: ReturnType<typeof xml>) => {
      if (stanza.attrs.from !== `${jid}/${nick}` || !stanza.is('presence')) return
      if (stanza.attrs.type === 'error') { clearTimeout(timer); client.off('stanza', handler); reject(new Error('Control room join refused')); return }
      if (!stanza.getChild('x', `${MUC}#user`)?.getChildren('status').some((status: ReturnType<typeof xml>) => status.attrs.code === '110')) return
      clearTimeout(timer); client.off('stanza', handler); resolve()
    }
    client.on('stanza', handler)
    void client.send(xml('presence', { to: `${jid}/${nick}` }, xml('x', { xmlns: MUC }))).catch(reject)
  })
}
async function bookmark(client: Awaited<ReturnType<typeof peer>>, room: string, name: string, nick: string, remove = false) {
  const field = (key: string, value: string) => xml('field', { var: key }, xml('value', {}, value))
  await client.iqCaller.request(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
    remove ? xml('retract', { node: BOOKMARKS, notify: 'true' }, xml('item', { id: room }))
      : xml('publish', { node: BOOKMARKS }, xml('item', { id: room }, xml('conference', { xmlns: BOOKMARKS, name, autojoin: 'true' }, xml('nick', {}, nick)))),
    ...(!remove ? [xml('publish-options', {}, xml('x', { xmlns: DATA, type: 'submit' },
      xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, `${PUBSUB}#publish-options`)),
      field('pubsub#persist_items', 'true'), field('pubsub#access_model', 'whitelist'), field('pubsub#max_items', 'max'), field('pubsub#send_last_published_item', 'never')))] : []))))
}
async function provision(owner: Awaited<ReturnType<typeof peer>>, room: string, name: string, listed: boolean) {
  await joinControl(owner, room)
  const form = await owner.iqCaller.request(xml('iq', { type: 'get', to: room }, xml('query', { xmlns: OWNER })))
  const fields = form.getChild('query', OWNER)?.getChild('x', DATA)?.getChildren('field') ?? []
  const values: Record<string, string> = {
    'muc#roomconfig_roomname': name, 'muc#roomconfig_persistentroom': '1', 'muc#roomconfig_publicroom': listed ? '1' : '0',
    'muc#roomconfig_membersonly': '1', 'muc#roomconfig_whois': 'anyone', 'mam': '1',
  }
  for (const key of Object.keys(values)) if (!fields.some((field: ReturnType<typeof xml>) => field.attrs.var === key)) throw new Error(`Lab room configuration lacks ${key}`)
  await owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: OWNER },
    xml('x', { xmlns: DATA, type: 'submit' },
      xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, `${MUC}#roomconfig`)), ...Object.entries(values).map(([key, value]) => xml('field', { var: key }, xml('value', {}, value)))))))
  await owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: ADMIN },
    xml('item', { jid: 'bob@localhost', affiliation: 'member' }))))
  await owner.send(xml('presence', { type: 'unavailable', to: `${room}/Setup` }))
}
async function openRoom(client: App, name = title) {
  await client.page.getByRole('button', { name: 'Rooms', exact: true }).first().click()
  await client.page.getByRole('complementary').getByText(name, { exact: true }).first().click()
  const join = client.page.getByRole('button', { name: 'Join room to participate', exact: true })
  if (await join.isVisible()) {
    await join.click()
    const confirm = client.page.getByRole('button', { name: 'Join anyway', exact: true })
    if (await confirm.isVisible()) await confirm.click()
  }
  await expect(client.page.getByRole('combobox', { name: `Message #${name}`, exact: true })).toBeVisible({ timeout: 30_000 })
}
async function privacy(client: App) {
  await client.page.getByRole('button', { name: 'Settings', exact: true }).click()
  await client.page.getByRole('button', { name: 'Privacy', exact: true }).click()
}
async function roomConsent(client: App, enabled: boolean, captureName = enabled ? 'room-details' : 'room-details-disabled') {
  await client.page.getByTestId('room-info-area').getByRole('button').click()
  const control = client.page.getByRole('switch', { name: 'Share my read position', exact: true })
  await expect(control).toHaveAttribute('aria-checked', String(!enabled))
  await control.click()
  await expect(control).toHaveAttribute('aria-checked', String(enabled))
  await shot(client.page, captureName)
  await client.page.keyboard.press('Escape')
}
async function say(client: App, body: string) {
  const composer = client.page.getByRole('combobox', { name: /^Message / })
  await composer.fill(body); await composer.press('Enter')
  await expect(client.page.locator('[data-message-body]').filter({ hasText: body })).toBeVisible()
}

test('two real clients share only opted-in focused reading, keep identity and replay the archive', async ({ browser }) => {
  if (evidence) mkdirSync(evidence, { recursive: true })
  const owner = await peer('alice'), member = await peer('bob')
  const room = `read-${roomId()}@conference.localhost`
  const publicRoom = `public-${roomId()}@conference.localhost`
  const otherRoom = `other-${roomId()}@conference.localhost`
  const clients: App[] = []
  const crowd: Awaited<ReturnType<typeof peer>>[] = []
  try {
    await provision(owner, room, title, false)
    await provision(owner, publicRoom, publicTitle, true)
    await provision(owner, otherRoom, otherTitle, false)
    for (const [client, nick] of [[owner, 'Alice'], [member, 'Bob']] as const) {
      await bookmark(client, room, title, nick); await bookmark(client, publicRoom, publicTitle, nick); await bookmark(client, otherRoom, otherTitle, nick)
    }
    const alice = await app(browser, 'alice'); clients.push(alice)
    const bob = await app(browser, 'bob', true); clients.push(bob)
    await openRoom(alice); await openRoom(bob)
    await say(bob, content[0])
    if (before) mark(bob, 'reading-focus')
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: content[0] })).toBeInViewport()
    await noPublication(alice, 0, 'default-off')
    await bob.page.bringToFront()
    await shot(bob.page, 'timeline')
    if (before) {
      await bob.page.setViewportSize({ width: 390, height: 800 })
      await shot(bob.page, 'phone-timeline')
      await bob.page.setViewportSize({ width: 1280, height: 800 })
    }
    await alice.page.bringToFront()
    await privacy(alice)
    if (before) {
      await expect(alice.page.getByRole('switch', { name: 'Share room read positions', exact: true })).toHaveAttribute('aria-checked', 'false')
      await shot(alice.page, 'privacy')
      await openRoom(alice)
      await alice.page.getByTestId('room-info-area').getByRole('button').click()
      await shot(alice.page, 'room-details')
      return
    }
    await expect(alice.page.getByRole('switch', { name: 'Share room read positions', exact: true })).toHaveCount(0)
    await shot(alice.page, 'privacy')
    await openRoom(alice)
    mark(bob, 'reading-focus')
    await roomConsent(alice, true)
    // Closing the chooser exposes the timeline without an artificial refocus.
    await expect.poll(() => displayed(alice).length).toBe(1)
    await bob.page.bringToFront()
    const readerNames = bob.page.locator('[data-read-marker-names]').filter({ hasText: /^Alice$/ })
    await privacy(bob)
    await expect(bob.page.getByRole('switch', { name: 'Share room read positions', exact: true })).toHaveCount(0)
    await openRoom(bob)
    await roomConsent(bob, true)
    // A short list is now plain text. The demo browser suite owns overflow
    // activation and dialog focus; this journey owns actual-service visibility.
    await expect(readerNames).toBeVisible()
    await expect(readerNames.locator('..').getByRole('button')).toHaveCount(0)
    await roomConsent(bob, false)
    await expect(readerNames).toHaveCount(0)
    await roomConsent(bob, true)
    await expect(readerNames).toBeVisible()
    await shot(bob.page, 'timeline')
    await bob.page.setViewportSize({ width: 390, height: 800 })
    await shot(bob.page, 'phone-timeline')
    await bob.page.setViewportSize({ width: 1280, height: 800 })

    // A focused window is not viewing while a dialog covers the timeline.
    await alice.page.bringToFront()
    await alice.page.getByTestId('room-info-area').getByRole('button').click()
    await expect(alice.page.locator('[data-modal="true"]')).toBeVisible()
    const modalHeld = displayed(alice).length
    await bob.page.bringToFront(); await say(bob, 'A dialog covers this new message')
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: 'A dialog covers this new message' })).toHaveCount(1)
    await noPublication(alice, modalHeld, 'open-dialog')
    await shot(alice.page, 'covered-dialog')
    await alice.page.keyboard.press('Escape')
    await expect.poll(() => displayed(alice).length).toBe(modalHeld + 1)

    // The phone members pane makes the conversation inert, not a modal.
    await alice.page.setViewportSize({ width: 390, height: 800 })
    await alice.page.getByRole('button', { name: 'Show members', exact: true }).click()
    await expect.poll(() => alice.page.locator('.message-input[contenteditable="true"]').evaluate(element => !!element.closest('[inert]'))).toBe(true)
    const paneHeld = displayed(alice).length
    await bob.page.bringToFront(); await say(bob, 'The members pane covers this new message')
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: 'The members pane covers this new message' })).toHaveCount(1)
    await noPublication(alice, paneHeld, 'covered-phone-members')
    await shot(alice.page, 'covered-phone-members')
    await alice.page.getByRole('heading', { name: 'Members', exact: true }).locator('..').getByRole('button').click()
    await expect.poll(() => alice.page.locator('.message-input[contenteditable="true"]').evaluate(element => !!element.closest('[inert]'))).toBe(false)
    await expect.poll(() => displayed(alice).length).toBe(paneHeld + 1)
    await alice.page.setViewportSize({ width: 1280, height: 800 })

    // The headed runner can lose real focus without changing document visibility.
    // Disable its default focus emulation only for this native focus boundary.
    const focusSession = await alice.context.newCDPSession(alice.page)
    const focusLog = await alice.page.evaluateHandle(markers => {
      const controller = new AbortController()
      const events: ('focus' | 'blur')[] = []
      let hides = 0, temporaryPageClosed = false
      window.addEventListener('focus', () => events.push('focus'), { signal: controller.signal })
      window.addEventListener('blur', () => events.push('blur'), { signal: controller.signal })
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') hides++
      }, { signal: controller.signal })
      const read = () => ({
        focused: document.hasFocus(), visible: document.visibilityState === 'visible', events: [...events], hides, temporaryPageClosed,
      })
      const sends: { frame: string; focus: ReturnType<typeof read> }[] = []
      // Pair the real wire frame with the renderer state at send, not with a later poll.
      const send = WebSocket.prototype.send
      WebSocket.prototype.send = function (frame) {
        send.call(this, frame)
        if (typeof frame === 'string' && frame.includes(markers)) sends.push({ frame, focus: read() })
      }
      return {
        read, sends,
        closed: () => { temporaryPageClosed = true },
        stop: () => { controller.abort(); WebSocket.prototype.send = send },
      }
    }, MARKERS)
    const readFocus = () => focusLog.evaluate(log => log.read())
    const waitForFocus = async (focused: boolean) => {
      const matches = (state: Awaited<ReturnType<typeof readFocus>>) => state.focused === focused && (!focused || state.visible)
      let first = await readFocus()
      await expect.poll(async () => {
        if (!matches(first)) first = await readFocus()
        return matches(first)
      }).toBe(true)
      return first
    }
    let away: Page | undefined
    try {
      await focusSession.send('Emulation.setFocusEmulationEnabled', { enabled: false })
      away = await alice.context.newPage(); await away.goto('about:blank'); await away.bringToFront()
      const unfocused = await waitForFocus(false)
      const held = displayed(alice).length
      await say(bob, content[1])
      await expect.poll(() => alice.received.some(frame => frame.includes(content[1]))).toBe(true)
      await noPublication(alice, held, 'unfocused-window')
      const afterQuiet = await readFocus()
      expect(afterQuiet, 'room stays unfocused through the quiet wire window').toMatchObject({ focused: false, events: unfocused.events })
      const afterQuietCount = displayed(alice).length

      // Leave another window active during close so Chromium cannot refocus the reader mid-close.
      await bob.page.bringToFront()
      await away.close(); away = undefined
      await focusLog.evaluate(log => log.closed())
      await alice.page.bringToFront()
      const refocused = await waitForFocus(true)
      await expect.poll(() => displayed(alice).length).toBe(held + 1)
      const { state: afterPublication, sends } = await focusLog.evaluate(log => ({ state: log.read(), sends: log.sends }))
      expect(afterPublication, 'room stays focused and visible through the new displayed marker').toEqual(refocused)
      const wireMarkers = displayed(alice)
      expect(wireMarkers, 'exact marker count at the end of the focus assertion').toHaveLength(held + 1)
      const markerSends = sends.filter(({ frame }) => isRoomMarker(frame))
      expect(markerSends, 'the wire marker is sent in the same post-close foreground interval').toEqual([
        { frame: wireMarkers[held], focus: refocused },
      ])
      if (evidence) writeFileSync(`${evidence}/room-read-native-focus.json`, JSON.stringify({
        unfocused, held, afterQuiet, afterQuietCount, temporaryPageClosed: refocused.temporaryPageClosed,
        refocused, markerAtSend: markerSends[0].focus, afterPublication, afterPublicationCount: wireMarkers.length,
      }, null, 2))
    } finally {
      await focusLog.evaluate(log => log.stop()).catch(() => {})
      await focusLog.dispose().catch(() => {})
      await away?.close().catch(() => {})
      await focusSession.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
      await focusSession.detach().catch(() => {})
    }
    await roomConsent(alice, false)
    const stopped = displayed(alice).length
    await bob.page.bringToFront(); await say(bob, content[2])
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: content[2] })).toBeInViewport()
    await noPublication(alice, stopped, 'room-opt-out')

    // The actual app's slash command changes this session's nick.
    const composer = alice.page.getByRole('combobox', { name: /^Message / })
    await composer.fill('/nick AliceRenamed'); await composer.press('Enter')
    await bob.page.bringToFront()
    await expect(bob.page.locator('[data-read-marker-names]').filter({ hasText: /^AliceRenamed$/ })).toBeVisible()
    await shot(bob.page, 'nick-change')

    // Remove only protocol resumption state after unload has flushed it, while
    // preserving the tab's sign-in. A fresh stream must replay archived markers.
    await bob.page.addInitScript(() => {
      const sessionPrefixes = ['fluux:session:', 'fluux:session-unconfirmed:', 'fluux:session-inbound-ack:']
      for (const key of Object.keys(sessionStorage)) {
        if (sessionPrefixes.some(prefix => key.startsWith(prefix))) sessionStorage.removeItem(key)
      }
    })
    const replayStart = bob.sent.length
    try {
      await bob.page.reload()
      await openRoom(bob)
      await expect(bob.page.locator('[data-read-marker-names]').filter({ hasText: /^AliceRenamed$/ })).toBeVisible({ timeout: 30_000 })
      expect(bob.sent.slice(replayStart).filter(frame => /<(?:[\w.-]+:)?resume(?:\s|\/?>)/.test(frame)),
        'archive replay uses a fresh stream, not stream resumption').toHaveLength(0)
      await noPublication(bob, 0, 'replay-without-new-incoming-reading')
      await shot(bob.page, 'archive-replay')
    } catch (error) {
      if (evidence) await bob.page.screenshot({ path: `${evidence}/room-read-after-archive-replay-failure.png`,
        mask: [bob.page.locator('input[type=password]')] }).catch(() => console.error('Archive-replay failure view could not be captured'))
      throw error
    }

    // Even explicit room consent cannot override a positive public-listing flag.
    await openRoom(alice, publicTitle)
    await roomConsent(alice, true, 'public-room-details')
    await openRoom(bob, publicTitle)
    const publicBefore = displayed(alice).length
    await say(bob, 'Public room reading must stay private')
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: 'Public room reading must stay private' })).toBeInViewport()
    await noPublication(alice, publicBefore, 'public-room')
    // Choosing one eligible room must not enable another eligible room.
    await openRoom(alice, otherTitle); await openRoom(bob, otherTitle)
    const otherBefore = displayed(alice).length
    await say(bob, 'This private room was not chosen')
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: 'This private room was not chosen' })).toBeInViewport()
    await noPublication(alice, otherBefore, 'unchosen-room')
    await alice.page.getByTestId('room-info-area').getByRole('button').click()
    await expect(alice.page.getByRole('switch', { name: 'Share my read position', exact: true })).toHaveAttribute('aria-checked', 'false')
    await alice.page.keyboard.press('Escape')

    const archiveId = async (needle: string) => {
      const frame = alice.received.find(frame => frame.startsWith('<message') && frame.includes(needle))
      if (!frame) throw new Error('Expected incoming room packet was not received')
      return alice.page.evaluate(({ frame, room }) => {
        const packet = new DOMParser().parseFromString(frame, 'application/xml')
        const id = Array.from(packet.getElementsByTagNameNS('urn:xmpp:sid:0', 'stanza-id'))
          .find(item => item.getAttribute('by') === room)?.getAttribute('id')
        if (!id) throw new Error('Expected incoming room packet has no room archive ID')
        return id
      }, { frame, room })
    }
    // These are real incoming encrypted and private-sync packets, not viewport stand-ins.
    await openRoom(alice); await roomConsent(alice, true, 'room-details-reenabled')
    await openRoom(bob)
    const resumedId = await archiveId(content[2])
    await alice.page.bringToFront()
    await expect.poll(() => displayed(alice).some(frame => frame.includes(resumedId))).toBe(true)
    const { publicKey } = await generateKey({ type: 'ecc', curve: 'curve25519Legacy',
      userIDs: [{ name: 'Disposable room proof' }], format: 'object' })
    const ciphertext = await encrypt({ message: await createMessage({ text: 'Private room reading proof' }), encryptionKeys: publicKey, format: 'binary' })
    const encryptedId = randomUUID()
    await joinControl(member, room, 'EncryptedSender')
    const controlId = randomUUID()
    const controlBody = 'Plaintext control with the encrypted sender present'
    await member.send(xml('message', { type: 'groupchat', to: room, id: controlId }, xml('body', {}, controlBody)))
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: controlBody })).toBeInViewport()
    const controlArchiveId = await archiveId(controlId)
    await expect.poll(() => displayed(alice).some(frame => frame.includes(controlArchiveId))).toBe(true)
    const encryptedHeld = displayed(alice).length
    await member.send(xml('message', { type: 'groupchat', to: room, id: encryptedId },
      xml('body', {}, 'Protected room payload fallback'),
      xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: 'urn:xmpp:openpgp:0', name: 'OpenPGP' }),
      xml('openpgp', { xmlns: 'urn:xmpp:openpgp:0' }, Buffer.from(ciphertext).toString('base64'))))
    await alice.page.bringToFront()
    await expect.poll(() => alice.received.some(frame => frame.includes(encryptedId))).toBe(true)
    const encryptedRow = alice.page.locator(`[data-stanza-id="${await archiveId(encryptedId)}"]`)
    await expect(encryptedRow).toBeInViewport()
    await expect(encryptedRow.getByText('Encryption disabled. Enable it in the settings', { exact: true })).toBeVisible()
    await expect(encryptedRow).not.toContainText('Protected room payload fallback')
    await shot(alice.page, 'encrypted-row')
    await noPublication(alice, encryptedHeld, 'encrypted-row')
    await member.send(xml('presence', { to: `${room}/EncryptedSender`, type: 'unavailable' }))
    await expect.poll(() => alice.received.some(frame => frame.includes(`${room}/EncryptedSender`) && /type=['"]unavailable['"]/.test(frame))).toBe(true)

    await openRoom(alice, otherTitle)
    const syncHeld = displayed(alice).length
    const syncBody = 'Another device read this private room message'
    await bob.page.bringToFront(); await say(bob, syncBody)
    await expect.poll(() => alice.received.some(frame => frame.includes(syncBody))).toBe(true)
    const unread = alice.page.locator(`[data-room-jid="${room}"]`).getByRole('img', { name: /unread message/ })
    await expect(unread).toBeVisible()
    const mds = 'urn:xmpp:mds:displayed:0'
    const syncId = await archiveId(syncBody)
    await owner.send(xml('presence'))
    await owner.iqCaller.request(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
      xml('publish', { node: mds }, xml('item', { id: room }, xml('displayed', { xmlns: mds },
        xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: room, id: syncId })))))))
    await expect.poll(() => alice.received.some(frame => frame.includes(mds) && frame.includes(syncId))).toBe(true)
    await expect(unread).toHaveCount(0)
    await noPublication(alice, syncHeld, 'incoming-private-sync')
    await openRoom(alice)
    await expect.poll(() => displayed(alice).some(frame => frame.includes(syncId))).toBe(true)

    // Occupants are actual sessions on the disposable service; discovery must agree with the live roster.
    for (let i = 1; i <= 17; i++) {
      const client = await peer('alice'); crowd.push(client)
      await joinControl(client, room, `Crowd${i}`)
    }
    await expect.poll(() => alice.received.some(frame => frame.includes(`${room}/Crowd17`))).toBe(true)
    const readCount = async () => {
      const reply = await owner.iqCaller.request(xml('iq', { type: 'get', to: room }, xml('query', { xmlns: DISCO })))
      const count = reply.getChild('query', DISCO)?.getChild('x', DATA)?.getChildren('field')
        .find((field: ReturnType<typeof xml>) => field.attrs.var === 'muc#roominfo_occupants')?.getChildText('value')
      return { count: Number(count), stanza: reply.toString() }
    }
    const at19 = await readCount()
    expect(at19.count).toBe(19)
    const nineteenHeld = displayed(alice).length
    await bob.page.bringToFront(); await say(bob, 'Nineteen occupants may share reading')
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: 'Nineteen occupants may share reading' })).toBeInViewport()
    await expect.poll(() => displayed(alice).length).toBeGreaterThan(nineteenHeld)
    const twentieth = await peer('alice'); crowd.push(twentieth)
    await joinControl(twentieth, room, 'Crowd18')
    await expect.poll(() => alice.received.some(frame => frame.includes(`${room}/Crowd18`))).toBe(true)
    const at20 = await readCount()
    expect(at20.count).toBe(20)
    const twentyHeld = displayed(alice).length
    await bob.page.bringToFront(); await say(bob, 'Twenty occupants must not share reading')
    await alice.page.bringToFront()
    await expect(alice.page.locator('[data-message-body]').filter({ hasText: 'Twenty occupants must not share reading' })).toBeInViewport()
    await noPublication(alice, twentyHeld, 'twenty-occupants')
    if (evidence) writeFileSync(`${evidence}/room-read-eligibility-and-sync.json`, JSON.stringify({ at19, at20, controlArchiveId, encryptedArchiveId: await archiveId(encryptedId), privateSyncArchiveId: syncId }, null, 2))
    const disco = await owner.iqCaller.request(xml('iq', { type: 'get', to: room }, xml('query', { xmlns: DISCO })))
    const publicDisco = await owner.iqCaller.request(xml('iq', { type: 'get', to: publicRoom }, xml('query', { xmlns: DISCO })))
    if (evidence) {
      writeFileSync(`${evidence}/room-read-protocol-fixtures.json`, JSON.stringify({
        eligibleRoom: disco.toString(), publicRoom: publicDisco.toString(),
        quietChecks: clients.map(client => ({ client: client.name, checks: client.quietChecks })),
        sentMarkers: displayed(alice), reflectedMarkers: bob.received.filter(frame => frame.includes(MARKERS) && /type=['"]groupchat['"]/.test(frame)),
      }, null, 2))
    }
  } finally {
    await Promise.allSettled(crowd.map(client => client.stop()))
    for (const client of clients) {
      await client.context.close()
      if (videoDir && client.page.video()) {
        const path = await client.page.video()!.path()
        writeFileSync(`${videoDir}/${before ? 'before' : 'after'}-${client.name}-clip.json`, JSON.stringify({ path, marks: client.marks }, null, 2))
      }
    }
    for (const roomJid of [room, publicRoom, otherRoom]) {
      await Promise.allSettled([bookmark(owner, roomJid, '', '', true), bookmark(member, roomJid, '', '', true),
        owner.iqCaller.request(xml('iq', { type: 'set', to: roomJid }, xml('query', { xmlns: OWNER }, xml('destroy'))))])
    }
    await owner.stop().catch(() => {}); await member.stop().catch(() => {})
  }
})

// Intent: a presence change in the room never drops a marker being sent or received,
// and nothing the new checks reject is sent or shown. A third account changes presence, or the room
// changes, while one chosen request from a real app session is held on the wire.
// accounts.json also needs users.carol. FLUUX_ROOM_READ_BEFORE=1 stops after the
// receiving view that the unchanged application gets wrong.
interface Wire extends PublicationLog {
  prepare: (page: Page) => Promise<void>
  received: string[]
  delayReply?: (frame: string) => Promise<void> | undefined
  trap?: { name: string; match: (frame: string) => boolean; action: () => Promise<void>; held?: { frame: string; from: number; done: Promise<void> } }
  until: (match: (frame: string) => boolean, from?: number) => Promise<string>
}
function wire(): Wire {
  const waiting = new Set<() => void>()
  const self: Wire = {
    sent: [], received: [], sentObservers: new Set(), quietChecks: [],
    until: (match, from = 0) => new Promise<string>((resolve, reject) => {
      const check = () => {
        const found = self.received.slice(from).find(match)
        if (found === undefined) return
        clearTimeout(timer); waiting.delete(check); resolve(found)
      }
      const timer = setTimeout(() => { waiting.delete(check); reject(new Error('Expected frame did not arrive')) }, 15_000)
      waiting.add(check); check()
    }),
    prepare: page => page.routeWebSocket(config!.ws, socket => {
      const server = socket.connectToServer()
      // One queue keeps frame order while a trapped request is held.
      let queue = Promise.resolve()
      socket.onMessage(message => {
        queue = queue.then(async () => {
          const frame = String(message)
          const trap = self.trap
          if (trap && !trap.held && trap.match(frame)) {
            const done = trap.action()
            trap.held = { frame, from: self.received.length, done }
            await done
          }
          self.sent.push(frame); server.send(message)
          for (const observe of self.sentObservers) observe()
        })
      })
      server.onMessage(message => {
        const frame = String(message)
        const deliver = () => {
          self.received.push(frame); socket.send(message)
          for (const check of waiting) check()
        }
        const delay = self.delayReply?.(frame)
        if (delay) void delay.then(deliver)
        else deliver()
      })
    }),
  }
  return self
}
const attribute = (tag: string, name: string) => new RegExp(`\\s${name}=(["'])(.*?)\\1`).exec(tag)?.[2]
const markersOf = (client: Wire, room: string, id: string) => client.sent.filter(frame => {
  const message = /^<message\b[^>]*>/.exec(frame)?.[0]
  const marker = /<displayed\b[^>]*>/.exec(frame)?.[0]
  return !!message && !!marker && attribute(message, 'type') === 'groupchat' && attribute(message, 'to') === room
    && attribute(marker, 'xmlns') === MARKERS && attribute(marker, 'id') === id
})
const roomCheck = (room: string) => (frame: string) => frame.startsWith('<iq') && frame.includes(DISCO) && frame.includes(room)
const consentRead = (frame: string) => frame.startsWith('<iq') && /type=['"]get['"]/.test(frame) && frame.includes('urn:fluux:room-preferences')
const orderProof = (room: string) => (frame: string) => frame.startsWith('<iq') && frame.includes(room) && frame.includes('urn:xmpp:mam:2')
  && /<max>100<\/max>/.test(frame) && frame.includes('<after>')

test('room read markers survive presence changes on both sides and still refuse a changed room', async ({ browser }) => {
  const carolUser = (config!.users as Record<string, { jid: string; password: string }>).carol
  test.skip(!carolUser, 'accounts.json has no carol')
  if (carolUser.jid !== 'carol@localhost') throw new Error('Room proof refuses non-disposable accounts')
  if (evidence) mkdirSync(evidence, { recursive: true })
  const owner = await peer('alice'), member = await peer('bob')
  const carol = xmppClient({ service: config!.ws, domain: 'localhost', username: 'carol', password: carolUser.password, resource: `room-proof-${randomUUID()}` })
  carol.on('error', () => {})
  await carol.start()
  const room = `presence-${roomId()}@conference.localhost`
  const clients: App[] = []
  const crowd: Awaited<ReturnType<typeof peer>>[] = []
  const log: string[] = []
  const note = (line: string) => { log.push(line); console.log(line) }
  try {
    await provision(owner, room, title, false)
    await joinControl(owner, room)
    await owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: ADMIN }, xml('item', { jid: carolUser.jid, affiliation: 'member' }))))
    await bookmark(owner, room, title, 'Alice'); await bookmark(member, room, title, 'Bob')
    await joinControl(carol, room, 'Carol')
    await owner.send(xml('presence', { type: 'unavailable', to: `${room}/Setup` }))

    const aliceWire = wire(), bobWire = wire()
    const alice = await app(browser, 'alice', false, aliceWire.prepare); clients.push(alice)
    let bob = await app(browser, 'bob', false, bobWire.prepare); clients.push(bob)
    const away = (client: App) => client.page.getByRole('button', { name: 'Settings', exact: true }).click()
    let changes = 0
    /** Carol's status changes; resolves once the watching client has received it. */
    const presence = async (watcher: Wire) => {
      const status = `presence-change-${++changes}`, from = watcher.received.length
      await carol.send(xml('presence', { to: `${room}/Carol` }, xml('show', {}, 'away'), xml('status', {}, status)))
      await watcher.until(frame => frame.includes(status), from)
    }
    /** Carol posts; returns the room's archive ID once Alice and Bob hold the message. */
    const post = async (body: string) => {
      await carol.send(xml('message', { to: room, type: 'groupchat', id: randomUUID() }, xml('body', {}, body)))
      const [frame] = await Promise.all([aliceWire.until(text => text.includes(body)), bobWire.until(text => text.includes(body))])
      return /<stanza-id\b[^>]*\bid=['"]([^'"]+)['"]/.exec(frame)![1]
    }
    const arm = (client: Wire, name: string, match: (frame: string) => boolean, action: () => Promise<void>) => {
      client.trap = { name, match, action }
    }
    /** The trap's change is complete and the server has answered the request it held. */
    const fired = async (client: Wire) => {
      await expect.poll(() => !!client.trap!.held, { message: `${client.trap!.name} trap` }).toBe(true)
      const { frame, from, done } = client.trap!.held!
      await done
      const id = attribute(/^<iq\b[^>]*>/.exec(frame)![0], 'id')!
      await client.until(reply => reply.startsWith('<iq') && attribute(/^<iq\b[^>]*>/.exec(reply)![0], 'id') === id, from)
    }
    // A finite window in which a late or duplicate stanza would show, not a retry.
    const settle = () => new Promise(resolve => setTimeout(resolve, 3_000))
    const sentOnce = async (id: string, step: string) => {
      await expect.poll(() => markersOf(aliceWire, room, id).length, { message: step }).toBeGreaterThan(0)
      await settle()
      expect(markersOf(aliceWire, room, id), step).toHaveLength(1)
      note(`${step}: Alice's app sent one displayed marker for ${id}`)
    }
    const readUnder = (client: App, body: string) => client.page.locator('[data-message-id]').filter({ hasText: body })
      .locator('[data-read-marker-names]').filter({ hasText: 'Alice' })

    await openRoom(alice); await roomConsent(alice, true)
    await openRoom(bob); await roomConsent(bob, true)
    await away(alice)
    const first = await post('Release notes are ready')
    await openRoom(alice)
    await sentOnce(first, 'quiet room')
    await expect(readUnder(bob, 'Release notes are ready')).toBeVisible()
    await away(alice)

    // Receiving, order proof: a fresh Bob has the restored position but no order up to a new message.
    await bob.context.close(); clients.splice(clients.indexOf(bob), 1)
    bobWire.received.length = 0; bobWire.sent.length = 0
    bob = await app(browser, 'bob', false, bobWire.prepare); clients.push(bob)
    await openRoom(bob)
    await expect(readUnder(bob, 'Release notes are ready')).toBeVisible()
    // Bob keeps the room mounted under its info dialog, so live markers arrive but
    // Bob views (and orders) nothing, and no history query on reopening can restore a dropped one.
    const cover = () => bob.page.getByTestId('room-info-area').getByRole('button').click()
    const uncover = () => bob.page.keyboard.press('Escape')
    await cover()
    const second = await post('Hello')
    arm(bobWire, 'receive order proof', orderProof(room), () => presence(bobWire))
    await openRoom(alice)
    await sentOnce(second, 'receive order proof: marker sent')
    await bobWire.until(frame => frame.includes(MARKERS) && frame.includes(second))
    await fired(bobWire)
    await uncover()
    if (before) {
      // A bounded settle for the negative picture: the unchanged app never moves the line.
      await bob.page.waitForTimeout(3_000)
      await expect(readUnder(bob, 'Release notes are ready')).toBeVisible()
      await expect(readUnder(bob, 'Hello')).toHaveCount(0)
      await shot(bob.page, 'presence-receive')
      note('before: presence during the receive order proof left the line under the older message')
      return
    }
    await expect(readUnder(bob, 'Hello')).toBeVisible()
    await shot(bob.page, 'presence-receive')
    note("receive order proof: Bob's line moved to the new message")
    await away(alice)
    await cover()

    // Receiving, room check: the marker arrives while Bob's room check is held, then presence changes again.
    const third = await post('Second round')
    arm(bobWire, 'receive room check', roomCheck(room), async () => {
      const from = bobWire.received.length
      await openRoom(alice)
      await bobWire.until(frame => frame.includes(MARKERS) && frame.includes(third), from)
      await presence(bobWire)
    })
    await presence(bobWire)
    await fired(bobWire)
    await uncover()
    await expect(readUnder(bob, 'Second round')).toBeVisible()
    await sentOnce(third, 'receive room check: marker sent')
    note("receive room check: Bob's line moved to the new message")
    await away(alice)

    // Refusal, receiving: the twentieth occupant joins while Bob's room check is held, so the new check rejects it.
    await cover()
    const join = async () => {
      const client = await peer('alice'), nick = `Crowd${crowd.length + 1}`
      crowd.push(client)
      const from = bobWire.received.length
      await joinControl(client, room, nick)
      await bobWire.until(frame => frame.startsWith('<presence') && frame.includes(`${room}/${nick}`), from)
    }
    // Alice, Bob, Carol and sixteen more: the largest room that still shares.
    while (crowd.length < 16) await join()
    const unshown = await post('Crowded round')
    arm(bobWire, 'receive refused', roomCheck(room), async () => {
      const from = bobWire.received.length
      await openRoom(alice)
      await bobWire.until(frame => frame.includes(MARKERS) && frame.includes(unshown), from)
      await join()
    })
    await presence(bobWire)
    await fired(bobWire)
    const held = bobWire.trap!.held!
    const heldId = attribute(/^<iq\b[^>]*>/.exec(held.frame)![0], 'id')
    // The held reply is stale by then; a further room check must have seen twenty occupants.
    await bobWire.until(reply => reply.startsWith('<iq') && attribute(/^<iq\b[^>]*>/.exec(reply)![0], 'id') !== heldId
      && /muc#roominfo_occupants(?:(?!<\/field>)[\s\S])*<value>20<\/value>/.test(reply), held.from)
    await settle()
    // Eighteen sessions at once can raise the dev build's render-rate warning,
    // which covers the controls the next steps click.
    for (const client of clients) {
      await client.page.addLocatorHandler(client.page.locator('#fluux-render-loop-warning'), async warning => {
        note(`${client.name}: dismissed the dev build's render-rate warning`)
        await warning.getByRole('button', { name: 'Dismiss', exact: true }).click()
      })
    }
    await uncover()
    await expect(readUnder(bob, 'Crowded round')).toHaveCount(0)
    note('room filled during the receive room check: Bob rechecked at twenty and shows no line on the new message')
    const leave = async () => {
      const client = crowd[crowd.length - 1]
      await client.stop()
      crowd.pop()
    }
    await leave()
    await expect(readUnder(bob, 'Second round')).toBeVisible()
    await expect(readUnder(bob, 'Crowded round')).toHaveCount(0)
    note("room qualifies again: Bob's line is still on the earlier message")
    while (crowd.length) await leave()
    await away(alice)

    // Sending, room check.
    const fourth = await post('Third round')
    arm(aliceWire, 'send room check', roomCheck(room), async () => {
      await openRoom(alice)
      // Bounded wait so the view joins the held room check before the change.
      await alice.page.waitForTimeout(500)
      await presence(aliceWire)
    })
    await presence(aliceWire)
    await fired(aliceWire)
    await sentOnce(fourth, 'send room check')
    await away(alice)

    // Sending, consent read.
    const fifth = await post('Fourth round')
    arm(aliceWire, 'send consent read', consentRead, () => presence(aliceWire))
    await openRoom(alice)
    await fired(aliceWire)
    await sentOnce(fifth, 'send consent read')

    // Sending, order proof after a fresh session.
    await alice.context.close(); clients.splice(clients.indexOf(alice), 1)
    aliceWire.received.length = 0; aliceWire.sent.length = 0; aliceWire.trap = undefined
    const fresh = await app(browser, 'alice', false, aliceWire.prepare); clients.push(fresh)
    await openRoom(fresh)
    await away(fresh)
    const sixth = await post('Fifth round')
    arm(aliceWire, 'send order proof', orderProof(room), () => presence(aliceWire))
    await openRoom(fresh)
    await fired(aliceWire)
    await sentOnce(sixth, 'send order proof')
    await away(fresh)

    // Refusal: the room becomes listed while the consent read is held.
    const configure = async (listed: boolean) => {
      const from = aliceWire.received.length
      await owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: OWNER }, xml('x', { xmlns: DATA, type: 'submit' },
        xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, `${MUC}#roomconfig`)),
        xml('field', { var: 'muc#roomconfig_publicroom' }, xml('value', {}, listed ? '1' : '0'))))))
      await aliceWire.until(frame => frame.startsWith('<message') && frame.includes(`${MUC}#user`) && frame.includes(room), from)
    }
    const quiet = async (client: Wire, id: string, step: string) => {
      await settle()
      expect(markersOf(client, room, id), step).toHaveLength(0)
      note(`${step}: no displayed marker in 3 s`)
    }
    const seventh = await post('Sixth round')
    arm(aliceWire, 'room listed during consent read', consentRead, () => configure(true))
    await openRoom(fresh)
    await fired(aliceWire)
    await quiet(aliceWire, seventh, 'room became listed during the consent read')
    await configure(false)
    await away(fresh)

    // Refusal: the viewer is removed from the room while their room check is held.
    await away(bob)
    const eighth = await post('Seventh round')
    arm(bobWire, 'viewer removed during room check', roomCheck(room), async () => {
      await openRoom(bob)
      await bob.page.waitForTimeout(500)
      const from = bobWire.received.length
      await owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: ADMIN }, xml('item', { jid: 'bob@localhost', affiliation: 'none' }))))
      await bobWire.until(frame => frame.startsWith('<presence') && frame.includes(`${room}/Bob`) && frame.includes('unavailable'), from)
    })
    await presence(bobWire)
    await fired(bobWire)
    await quiet(bobWire, eighth, 'viewer removed during the room check')
  } finally {
    if (evidence) writeFileSync(`${evidence}/room-read-${before ? 'before' : 'after'}-presence.log`, log.join('\n') + '\n')
    for (const client of clients) await client.context.close()
    await Promise.allSettled(crowd.map(client => client.stop()))
    await Promise.allSettled([bookmark(owner, room, '', '', true), bookmark(member, room, '', '', true),
      owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: OWNER }, xml('destroy'))))])
    await Promise.allSettled([owner.stop(), member.stop(), carol.stop()])
  }
})


// FLM: switching back to an idle room must not move any message rows, even
// though consent and peer names are unavailable while the window is away.
test('idle room refocus keeps rows still and honors remote Off', async ({ browser, browserName }, info) => {
  // Repeated captures share account credentials, not each other's server choices.
  const room = `focus-${randomUUID().slice(0, 8)}@conference.localhost`
  const owner = await peer('alice'), member = await peer('bob')
  const clients: App[] = []
  try {
    await provision(owner, room, title, false)
    await bookmark(owner, room, title, 'Alice'); await bookmark(member, room, title, 'Bob')
    const size = (page: Page) => page.setViewportSize({ width: 1270, height: 720 })
    const alice = await app(browser, 'alice', false, size); clients.push(alice)
    const bobWire = wire()
    const bob = await app(browser, 'bob', false, async page => { await size(page); await bobWire.prepare(page) }); clients.push(bob)
    const focusDriver = async ({ context, page }: App) => {
      if (browserName === 'chromium') {
        const session = await context.newCDPSession(page)
        await session.send('Emulation.setFocusEmulationEnabled', { enabled: false })
        const { windowId } = await session.send('Browser.getWindowForTarget')
        return (active: boolean) => session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: active ? 'normal' : 'minimized' } })
      }
      // WebKit's headless page proxy drives real window/visibility events.
      // Playwright exposes no public API to deactivate a window in this engine.
      const client = page as unknown as { _connection: { toImpl(page: Page): { delegate: { _pageProxySession: { send(method: string, params: object): Promise<void> } } } } }
      const proxy = client._connection.toImpl(page).delegate._pageProxySession
      return (active: boolean) => proxy.send('Emulation.setActiveAndFocused', { active })
    }
    const aliceFocus = await focusDriver(alice), bobFocus = await focusDriver(bob)
    const focus = async (client: App, drive: typeof bobFocus, active: boolean) => {
      await drive(active)
      if (active && browserName === 'chromium') await client.page.bringToFront()
      await expect.poll(() => client.page.evaluate(() => document.hasFocus())).toBe(active)
    }
    await focus(alice, aliceFocus, true); await openRoom(alice)
    await focus(bob, bobFocus, true); await openRoom(bob); await roomConsent(bob, true, 'refocus-sharing')
    const fixture = [
      'I posted the draft agenda for Friday. Can you check whether the demo still fits in the first ten minutes?',
      'The demo is ready. I also made an offline copy of the screenshots in case the venue connection is patchy.',
      'The venue confirmed we can arrive an hour early to test the projector and the audio before people arrive.',
      'Thanks. Please leave the presenter notes in the shared folder and tell me if the final slide needs another pass.',
      'I checked the notes. The final slide is ready, and I updated the link to the release notes.',
      'The release checklist is now up to date. Please use the revised schedule rather than the copy that went out last week.',
      'I checked the first three items this morning. The meeting room is available, the guest passes are ready, and the signup link works.',
      'I can bring the spare adapter and a second microphone. Could someone check whether we need to bring our own extension cable?',
      'Facilities has a cable available. They asked us to leave the room as it was and return the key to the desk after the meeting.',
      'The calendar invitation has the new room number. The old room is being used by the training team on Friday morning.',
      'I have a printed copy of the agenda. I will put one on the registration desk and keep another near the stage.',
    ]
    const warmup = [
      'I reserved the large meeting room and checked that it is also on the office calendar.',
      'Catering needs the final headcount by Tuesday. Please put dietary notes in the private event form.',
      'Please send the schedule to reception so they know when visitors will begin to arrive.',
      'The demo laptop is charging in the equipment cupboard. I marked it with a paper label.',
      'The presenter has the event link. I am waiting for confirmation from the two panelists.',
      'The audio recording is optional. Please check with each speaker before we start recording.',
      'I will collect feedback on the handout instead of asking people to scan another QR code.',
      'The training session ends at noon, so we will have time to clear their supplies before we set up.',
      'The hallway signs are printed. I left them at the reception desk and will put them up on Friday.',
      'Please send me the final photo credit so I can update the handout before it goes to print.',
      'I tested the guest network from the lobby. The password card at the desk is current.',
      'I will send the first reminder after lunch, once the calendar invitation has the final agenda.',
      'Facilities added a note that the north entrance is closed this week. Tell guests to use the main door.',
      'The registration form is closed. I will print the final names on Thursday afternoon.',
      'The short caption under the agenda should say that the talk ends before the lunch break.',
      'Please carry the spare badges back to the front desk when we have finished packing up.',
    ]
    for (const body of [...warmup, ...fixture.slice(0, 7)]) await say(bob, body)
    await focus(alice, aliceFocus, true); await roomConsent(alice, true, 'refocus-peer-sharing')
    await expect.poll(() => displayed(alice).length).toBeGreaterThan(0)
    await focus(alice, aliceFocus, false)
    await focus(bob, bobFocus, true)
    for (const body of fixture.slice(7)) await say(bob, body)
    const names = bob.page.locator('[data-read-marker-names]').filter({ hasText: /^Alice$/ })
    await expect(names).toBeVisible()
    await bob.page.mouse.move(400, 40)
    await shot(bob.page, 'refocus-steady')
    const sample = await bob.page.evaluateHandle(async texts => {
      const list = document.querySelector<HTMLElement>('[data-message-list]')!
      await document.fonts.ready
      // The last send animates its row. Measure focus against stationary rows
      // whether or not optional screenshots waited for the animation already.
      await Promise.all(list.getAnimations({ subtree: true })
        .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().iterations))
        .map(animation => animation.finished.catch(() => {})))
      const rows = texts.map(text => list.querySelector(`[data-message-body="${CSS.escape(text)}"]`)?.closest('[data-message-row-id]'))
      if (rows.some(row => !row)) throw new Error('Expected three rendered message rows')
      const read = () => ({
        offsets: rows.map(row => row!.isConnected ? row!.getBoundingClientRect().top - list.getBoundingClientRect().top : null),
        distance: list.scrollHeight - list.clientHeight - list.scrollTop, height: list.clientHeight,
        visible: document.visibilityState === 'visible', focused: document.hasFocus(),
        hasRefocused: focusEvents.includes(true),
        names: list.querySelectorAll('[data-read-marker-names]').length,
      })
      const frames: ReturnType<typeof read>[] = []
      const focusEvents: boolean[] = []
      const onFocus = (event: Event) => focusEvents.push(event.isTrusted)
      window.addEventListener('focus', onFocus)
      const baseline = read()
      let raf = 0
      const sample = () => { frames.push(read()); raf = requestAnimationFrame(sample) }
      raf = requestAnimationFrame(sample)
      return { read, stop: () => { cancelAnimationFrame(raf); window.removeEventListener('focus', onFocus); return { baseline, frames, focusEvents } } }
    }, [fixture[1], fixture[8], fixture[10]])
    const id = JSON.stringify([room, 'read-position'])
    const node = `urn:fluux:room-preferences:0:${createHash('sha256').update(id).digest('hex')}`
    const iqId = (frame: string) => attribute(/^<iq\b[^>]*>/.exec(frame)?.[0] ?? '', 'id')
    const consentIds = (from: number) => bobWire.sent.slice(from)
      .filter(frame => consentRead(frame) && frame.includes(node) && frame.includes('<items')).map(iqId)
    const replyTo = (ids: (string | undefined)[], frame: string) => {
      const id = iqId(frame)
      return id !== undefined && ids.includes(id)
    }
    const markersAt = displayed(bobWire).length
    mark(bob, 'away')
    await focus(bob, bobFocus, false)
    await expect(names).toHaveCount(0)
    // Wait for the away layout to reach the live edge rather than racing the
    // virtualizer's measurement of the removed line on the unchanged build.
    await expect.poll(async () => Math.abs((await sample.evaluate(probe => probe.read())).distance)).toBeLessThanOrEqual(1)
    const sentAt = bobWire.sent.length, receivedAt = bobWire.received.length
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const heldReplies: string[] = []
    bobWire.delayReply = frame => {
      if (!replyTo(consentIds(sentAt), frame)) return
      heldReplies.push(frame)
      return pending
    }
    mark(bob, 'return')
    try {
      await focus(bob, bobFocus, true)
      await expect.poll(() => heldReplies.length, { message: 'real post-focus room preference reply held' }).toBeGreaterThan(0)
      expect(heldReplies[0]).toMatch(/value=["']on["']/)
      await expect(bob.page.locator('[data-read-marker-names], [data-read-marker-row]')).toHaveCount(0)
      expect((await sample.evaluate(probe => probe.read())).names).toBe(0)
      expect(displayed(bobWire)).toHaveLength(markersAt)
      await shot(bob.page, 'refocus-pending')
    } finally { bobWire.delayReply = undefined; release() }
    await bobWire.until(frame => replyTo(consentIds(sentAt), frame) && /value=["']on["']/.test(frame), receivedAt)
    await expect(names).toBeVisible()
    await bob.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const { baseline, frames, focusEvents } = await sample.evaluate(probe => probe.stop())
    await sample.dispose()
    const focused = frames.filter(frame => frame.hasRefocused && frame.focused && frame.visible)
    expect(focusEvents).toContain(true)
    expect(Math.abs(baseline.distance), 'the room was at the live edge before blur').toBeLessThanOrEqual(1)
    expect(baseline.offsets.every(y => y !== null && y >= 0 && y < baseline.height)).toBe(true)
    expect(focused.length).toBeGreaterThan(0)
    const maxDelta = Math.max(...focused.flatMap(frame => frame.offsets.map((y, i) => y === null ? Infinity : Math.abs(y - baseline.offsets[i]!))))
    const consentReads = consentIds(sentAt).length
    expect(displayed(bobWire), 'idle refocus must not publish a new marker').toHaveLength(markersAt)
    const readings = JSON.stringify({ baseline, frames, maxDelta, consentReads, heldConsentReplies: heldReplies.length })
    await info.attach('refocus-frames', { body: readings, contentType: 'application/json' })
    if (evidence) writeFileSync(`${evidence}/refocus-${before ? 'before' : 'after'}-${browserName}.json`, readings)
    console.log(`Refocus: ${focused.length} visible frames, largest row shift ${maxDelta} CSS px, ${consentReads} consent reads; names absent while the On reply was held`)
    expect.soft(maxDelta, 'every message anchor stays at its pre-blur position during refocus').toBeLessThanOrEqual(1)

    const receiveWhileAway = async (body: string) => {
      const from = bobWire.received.length
      await focus(alice, aliceFocus, true)
      await say(alice, body)
      await focus(alice, aliceFocus, false)
      const frame = await bobWire.until(frame => frame.startsWith('<message') && frame.includes(body), from)
      const archive = [...frame.matchAll(/<stanza-id\b[^>]*>/g)].find(([tag]) => attribute(tag, 'by') === room)?.[0]
      const id = archive && attribute(archive, 'id')
      if (!id) throw new Error('The incoming message has no room archive id')
      return { id, row: bob.page.locator(`[data-message-row-id][data-stanza-id="${id}"]`) }
    }
    await focus(bob, bobFocus, false)
    const allowed = await receiveWhileAway('I put the printed attendee list next to the spare badges.')
    expect(markersOf(bobWire, room, allowed.id)).toHaveLength(0)
    await focus(bob, bobFocus, true)
    await expect(allowed.row).toBeInViewport({ ratio: 0.6 })
    await expect.poll(() => markersOf(bobWire, room, allowed.id).length, { message: 'Bob publishes this eligible read when On' }).toBe(1)
    await expect(names).toBeVisible()

    const held = displayed(bobWire).length
    await focus(bob, bobFocus, false)
    await expect(names).toHaveCount(0)
    // Bob's second resource publishes a real Off without touching the first
    // window's local storage or replacing a reply in its connection.
    await member.iqCaller.request(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
      xml('publish', { node }, xml('item', { id }, xml('setting', { xmlns: 'urn:fluux:room-preferences:0', room, key: 'read-position', value: 'off' }))))))
    const denied = await receiveWhileAway('The front desk moved the spare lanyards to the top drawer.')
    const offSentAt = bobWire.sent.length, offReceivedAt = bobWire.received.length
    await focus(bob, bobFocus, true)
    await bobWire.until(frame => replyTo(consentIds(offSentAt), frame) && /value=["']off["']/.test(frame), offReceivedAt)
    await expect(denied.row).toBeInViewport({ ratio: 0.6 })
    await expect(bob.page.locator('[data-read-marker-names], [data-read-marker-row]')).toHaveCount(0)
    await noPublication(bobWire, held, 'remote Off after refocus')
    await shot(bob.page, 'refocus-remote-off')
    await bob.page.getByTestId('room-info-area').getByRole('button').click()
    await expect(bob.page.getByRole('switch', { name: 'Share my read position', exact: true })).toHaveAttribute('aria-checked', 'false')
    await bob.page.keyboard.press('Escape')
    await expect(bob.page.locator('[data-read-marker-names], [data-read-marker-row]')).toHaveCount(0)
    console.log(`Remote Off: the On control published once; server returned Off, names stayed hidden, ${displayed(bobWire).length - held} new displayed markers`)
  } finally {
    for (const session of clients) {
      await session.context.close()
      if (videoDir && session.name === 'bob' && session.page.video()) {
        const path = await session.page.video()!.path()
        writeFileSync(`${videoDir}/${browserName}-refocus-clip.json`, JSON.stringify({ path, marks: session.marks }))
      }
    }
    await Promise.allSettled([bookmark(owner, room, '', '', true), bookmark(member, room, '', '', true),
      owner.iqCaller.request(xml('iq', { type: 'set', to: room }, xml('query', { xmlns: OWNER }, xml('destroy'))))])
    await Promise.allSettled([owner.stop(), member.stop()])
  }
})
