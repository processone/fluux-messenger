import { test, expect } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { chatStore, roomStore } from '@fluux/sdk/stores'
import { bootDemo } from './harness/demoBoot'
import {
  activateChat, CLEAR_OF_BOTTOM_PX, findBottomVisibleMessage, settle,
  waitForAnchorSettled, wheelAwayFromBottom, wheelUntil,
} from './harness/scrollHarness'
import { arrive, keepJson, stableFrames, waitForActions } from './harness/messageInteraction'
import { ROOM_JID as ROOM, DESIGN_ROOM_JID as SOURCE } from '../apps/fluux/src/demo/constants'

// Room links (docs/URL_SCHEMES.md): copy a link, receive it in another chat, click
// it inside Fluux and land on the highlighted row. Demo history is the fixture;
// clipboard observation replaces the OS clipboard in this browser integration
// test. Actual archive and native launch boundaries have separate live scenarios.
test('copy a room message link and jump to it from another chat', async ({ page }) => {
  let copied = ''
  await page.exposeFunction('__captureMessageLink', (value: string) => { copied = value })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: (text: string) => (window as unknown as { __captureMessageLink: (text: string) => Promise<void> }).__captureMessageLink(text),
    } })
    localStorage.setItem('i18nextLng', 'en')
  })
  await bootDemo(page, `/demo.html?tutorial=false#/rooms/${encodeURIComponent(ROOM)}`)
  const targetId = 'demo-room-whisper-pub'
  const stanzaId = await page.evaluate(async ({ roomJid, targetId }) => {
    const scope = window as unknown as { __demoClient: DemoClient; __roomStore: typeof roomStore }
    scope.__demoClient.stopAnimation()
    await scope.__roomStore.getState().activateRoom(roomJid)
    return scope.__roomStore.getState().messages.get(roomJid)!.find(row => row.id === targetId)!.stanzaId!
  }, { roomJid: ROOM, targetId })
  const row = page.locator(`[data-message-id="${targetId}"][data-message-body]`)
  await row.scrollIntoViewIfNeeded()
  await page.mouse.move(1, 1)
  await page.mouse.move(0, 0)
  await row.hover()
  await waitForActions(page, targetId)
  await row.getByRole('button', { name: 'More options', exact: true }).click()
  await row.getByRole('button', { name: 'Copy message link', exact: true }).click()
  await expect.poll(() => copied).toBe(`xmpp:${ROOM}?join;msg=${encodeURIComponent(stanzaId)}`)

  await page.evaluate(link => {
    const scope = window as unknown as { __demoClient: DemoClient }
    const peer = 'emma@fluux.chat'
    scope.__demoClient.emitSDK('chat:message', { message: {
      type: 'chat', id: 'shared-room-link', conversationId: peer, from: peer, body: link,
      stanzaId: undefined, originId: undefined, timestamp: new Date(), isOutgoing: false,
    }, isLiveArrival: true })
    location.hash = `#/messages/${encodeURIComponent(peer)}`
  }, copied)
  const link = page.locator('[data-message-id="shared-room-link"][data-message-body]').getByRole('link', { name: copied, exact: true })
  await expect(link).toBeVisible()
  await link.click()
  await expect(page).toHaveURL(new RegExp(`/rooms/${encodeURIComponent(ROOM)}$`))
  const highlighted = page.locator(`[data-message-id="${targetId}"].message-highlight`)
  await expect(highlighted).toBeInViewport()
  await expect(highlighted).toHaveCount(1)
  expect(page.context().pages()).toHaveLength(1)
})

test('a room link stays clickable when the preview loads during a press', async ({ page }) => {
  await bootDemo(page, `/demo.html?tutorial=false#/rooms/${encodeURIComponent(ROOM)}`)
  const targetId = 'demo-room-whisper-pub'
  const peer = 'emma@fluux.chat'
  type Scope = Window & { __demoClient: DemoClient; __roomStore: typeof roomStore; releasePreview: () => void }
  const target = await page.evaluate(async ({ room, targetId }) => {
    const scope = window as unknown as Scope
    scope.__demoClient.stopAnimation()
    await scope.__roomStore.getState().activateRoom(room)
    const row = scope.__roomStore.getState().messages.get(room)!.find(message => message.id === targetId)!
    return { body: row.body, link: `xmpp:${room}?join;msg=${encodeURIComponent(row.stanzaId!)}` }
  }, { room: ROOM, targetId })
  await activateChat(page, peer)
  await page.evaluate(({ peer, link, room }) => {
    const scope = window as unknown as Scope
    // A background cache reload can repopulate the inactive room. Exercise the
    // async lookup even when it finished after the switch.
    const messages = new Map(scope.__roomStore.getState().messages)
    messages.delete(room)
    scope.__roomStore.setState({ messages })
    const client = scope.__demoClient
    const read = client.messages.readRoomMessagePreview.bind(client.messages)
    const gate = new Promise<void>(resolve => { scope.releasePreview = resolve })
    client.messages.readRoomMessagePreview = async (...args) => {
      const result = await read(...args)
      await gate
      return result
    }
    client.emitSDK('chat:message', { message: {
      type: 'chat', id: 'pending-room-link', conversationId: peer, from: peer, body: link,
      stanzaId: undefined, originId: undefined, timestamp: new Date(), isOutgoing: false,
    }, isLiveArrival: true })
  }, { peer, link: target.link, room: ROOM })
  const row = page.locator('[data-message-id="pending-room-link"][data-message-body]')
  const link = row.getByRole('link', { name: target.link, exact: true })
  const preview = row.locator('[data-room-message-preview]')
  await expect(preview).toContainText('Open message in room')
  await stableFrames(page, 'pending-room-link')
  await link.hover()
  await page.mouse.down()
  await page.evaluate(() => (window as unknown as Scope).releasePreview())
  await expect(preview).toContainText(target.body)
  await stableFrames(page, 'pending-room-link')
  // Navigation still belongs to the native click, never to pointerdown.
  await expect(page).toHaveURL(new RegExp(`/messages/${encodeURIComponent(peer)}$`))
  await page.mouse.up()
  await expect(page).toHaveURL(new RegExp(`/rooms/${encodeURIComponent(ROOM)}$`))
  await expect(page.locator(`[data-message-id="${targetId}"].message-highlight`)).toBeInViewport()
})

// Approved preview piece: the reader builds the quote from its own room copy;
// an unjoined room discloses only its address and the deliberate Join action.
test('shared links show member quotes, deleted targets and non-member Join chips', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, `/demo.html?tutorial=false#/rooms/${encodeURIComponent(ROOM)}`)
  const target = await page.evaluate(async roomJid => {
    const scope = window as unknown as { __demoClient: DemoClient; __roomStore: typeof roomStore }
    scope.__demoClient.stopAnimation()
    await scope.__roomStore.getState().activateRoom(roomJid)
    const row = scope.__roomStore.getState().messages.get(roomJid)!.find(row => row.id === 'demo-room-whisper-pub')!
    return { id: row.id, stanzaId: row.stanzaId!, body: row.body, nick: row.nick }
  }, ROOM)
  await activateChat(page, 'emma@fluux.chat')
  const link = `xmpp:${ROOM}?join;msg=${encodeURIComponent(target.stanzaId)}`
  const outside = 'xmpp:engineering@conference.fluux.chat?join;msg=1731490000123456'
  await page.evaluate(({ link, outside }) => {
    const scope = window as unknown as { __demoClient: DemoClient }
    const peer = 'emma@fluux.chat'
    for (const [id, body, references] of [
      ['member-link', link, undefined],
      ['reference-link', 'See the room update', [{ type: 'data', uri: link }]],
      ['nonmember-link', outside, undefined],
    ] as const) scope.__demoClient.emitSDK('chat:message', { message: {
      type: 'chat', id, body, references: references ? [...references] : undefined,
      conversationId: peer, from: peer, stanzaId: undefined, originId: undefined,
      timestamp: new Date(), isOutgoing: false,
    }, isLiveArrival: true })
  }, { link, outside })
  const member = page.locator('[data-message-id="member-link"][data-message-body] [data-room-message-preview]')
  const reference = page.locator('[data-message-id="reference-link"][data-message-body] [data-room-message-preview]')
  const nonmember = page.locator('[data-message-id="nonmember-link"][data-message-body] [data-room-message-preview]')
  await expect(member).toContainText(target.body)
  await expect(member).toContainText(target.nick)
  await expect(reference).toContainText(target.body)
  await expect(nonmember).toContainText('Join the room to see it')
  await expect(nonmember).not.toContainText(target.body)
  await nonmember.getByRole('link').click()
  await expect(page.getByRole('button', { name: /Join room/ })).toBeVisible()
  expect(await page.evaluate(jid => (window as unknown as { __roomStore: typeof roomStore }).__roomStore.getState().rooms.get(jid)?.joined,
    'engineering@conference.fluux.chat')).toBe(false)
  await activateChat(page, 'emma@fluux.chat')
  await member.getByRole('link').click()
  await expect(page.locator(`[data-message-id="${target.id}"].message-highlight`)).toBeInViewport()
  expect(page.context().pages()).toHaveLength(1)
  await activateChat(page, 'emma@fluux.chat')
  await page.evaluate(({ roomJid, target }) => {
    const scope = window as unknown as { __demoClient: DemoClient }
    scope.__demoClient.emitSDK('room:message-updated', { roomJid, messageId: target.id,
      updates: { isRetracted: true, body: '' } })
  }, { roomJid: ROOM, target })
  await expect(member).toContainText('Message deleted')
  await expect(reference).not.toContainText(target.body)
})

test.describe('mobile message links', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('releasing the opening touch leaves Copy message link ready for a deliberate tap', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Browser-native held touch requires Chromium input dispatch; geometry is covered in both engines.')
    await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
    await bootDemo(page, `/demo.html?tutorial=false#/rooms/${encodeURIComponent(ROOM)}`)
    const targetId = 'demo-room-whisper-pub'
    const target = await page.evaluate(async ({ roomJid, targetId }) => {
      const scope = window as unknown as { __demoClient: DemoClient; __roomStore: typeof roomStore }
      scope.__demoClient.stopAnimation()
      await scope.__roomStore.getState().activateRoom(roomJid)
      const row = scope.__roomStore.getState().messages.get(roomJid)!.find(row => row.id === targetId)!
      return { stanzaId: row.stanzaId!, body: row.body }
    }, { roomJid: ROOM, targetId })
    const row = page.locator(`[data-message-id="${targetId}"][data-message-body]`)
    const content = row.locator('[data-msg-chrome]')
    const sheet = page.getByRole('dialog', { name: 'More options', exact: true })
    const copyLink = sheet.getByRole('button', { name: 'Copy message link', exact: true })
    const touch = await page.context().newCDPSession(page)
    const observation = await page.evaluateHandle(() => {
      const observed = { openingTouch: null as { trusted: boolean; messageId: string | null } | null, clipboardWrites: [] as string[] }
      document.addEventListener('touchstart', event => {
        const row = event.target instanceof Element ? event.target.closest('[data-message-id][data-message-body]') : null
        observed.openingTouch = { trusted: event.isTrusted, messageId: row?.getAttribute('data-message-id') ?? null }
      }, { capture: true, passive: true, once: true })
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async (text: string) => { observed.clipboardWrites.push(text) },
      } })
      return observed
    })
    try {
      await row.scrollIntoViewIfNeeded()
      // A stale point during virtual-list realignment can hit the neighboring poll.
      await stableFrames(page, targetId)
      await content.evaluate(element => {
        const list = element.closest('[data-message-list]')!
        const box = element.getBoundingClientRect()
        list.scrollBy({ top: box.y + box.height / 2 - (list.getBoundingClientRect().bottom - 22), behavior: 'instant' })
      })
      await stableFrames(page, targetId)
      const point = await content.evaluate(element => {
        const { x, y, width, height } = element.getBoundingClientRect()
        return { x: x + width / 2, y: y + height / 2 }
      })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
      await expect(sheet).toBeVisible()
      expect((await observation.jsonValue()).openingTouch).toEqual({ trusted: true, messageId: targetId })
      const preview = sheet.locator('[data-message-preview] [data-msg-chrome]')
      await expect(preview).toHaveCSS('opacity', '1')
      await expect(preview.getByText(target.body, { exact: true })).toBeVisible()
      // The portaled Copy action must receive a hit here if release is misinterpreted as a tap.
      await expect(copyLink).toBeEnabled()
      await expect.poll(() => copyLink.evaluate((button, { x, y }) =>
        button.contains(document.elementFromPoint(x, y)), point), { message: 'Copy message link covers the release point' }).toBe(true)
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await expect(sheet).toBeVisible()
      const afterRelease = await observation.jsonValue()
      expect(afterRelease.clipboardWrites).toEqual([])

      await copyLink.tap()
      await expect(sheet).toBeHidden()
      const afterTap = await observation.jsonValue()
      const expectedLink = `xmpp:${ROOM}?join;msg=${encodeURIComponent(target.stanzaId)}`
      expect(afterTap.clipboardWrites).toEqual([expectedLink])
      await keepJson('held-touch-copy', { point, expectedLink, afterRelease, afterTap })
    } finally {
      await observation.dispose()
      await touch.detach()
    }
  })
})

// Forward sends one ordinary message: comment, attributed quote and room link, with the
// quote and link marked as XEP-0428 fallback; a contact also gets the XEP-0297 copy it stands for, a room never does. Exercise the actual demo SDK serializer and observe its local
// transport boundary; no external account receives these messages.
async function prepareForward(page: import('@playwright/test').Page) {
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, `/demo.html?tutorial=false&virt=1#/rooms/${encodeURIComponent(ROOM)}`)
  return page.evaluate(async roomJid => {
    type Stanza = { name: string; getChildText: (name: string) => string; toString: () => string }
    const scope = window as unknown as {
      __demoClient: DemoClient; __roomStore: typeof roomStore; __forwardStanzas: string[]
    }
    scope.__demoClient.stopAnimation()
    await scope.__roomStore.getState().activateRoom(roomJid)
    const row = scope.__roomStore.getState().messages.get(roomJid)!.find(row => row.id === 'demo-room-whisper-pub')!
    const transport = scope.__demoClient as unknown as { beginStanzaSend: (stanza: Stanza) => Promise<void> }
    const original = transport.beginStanzaSend.bind(transport)
    scope.__forwardStanzas = []
    transport.beginStanzaSend = async stanza => {
      if (stanza.name === 'message' && stanza.getChildText('body')) scope.__forwardStanzas.push(stanza.toString())
      await original(stanza)
    }
    return { id: row.id, body: row.body, nick: row.nick, stanzaId: row.stanzaId! }
  }, ROOM)
}

const FORWARD_QUOTE = 'urn:fluux:forward-quote:0'
const FORWARD_COPY = 'urn:xmpp:forward:0'
const quoteOf = (target: { nick: string; body: string }) => `> ${target.nick} wrote:\n${target.body.split('\n').map(line => `> ${line}`).join('\n')}\n`

async function assertForwardStanza(page: import('@playwright/test').Page, to: string, type: string, body: string, link: string, fallbackText: string) {
  const stanzas = await page.evaluate(() => (window as unknown as { __forwardStanzas: string[] }).__forwardStanzas)
  expect(stanzas).toHaveLength(1)
  const parsed = await page.evaluate(xml => {
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    const ref = doc.getElementsByTagNameNS('urn:xmpp:reference:0', 'reference')[0]
    return {
      to: doc.documentElement.getAttribute('to'), type: doc.documentElement.getAttribute('type'),
      body: doc.getElementsByTagName('body')[0]?.textContent,
      reference: ref ? { type: ref.getAttribute('type'), uri: ref.getAttribute('uri') } : undefined,
      forwardedCopies: doc.getElementsByTagNameNS('urn:xmpp:forward:0', 'forwarded').length,
      fallback: Array.from(doc.getElementsByTagNameNS('urn:xmpp:fallback:0', 'fallback')).map(el => ({
        for: el.getAttribute('for'), range: el.getElementsByTagNameNS('urn:xmpp:fallback:0', 'body')[0]?.getAttributeNames().map(name => [name, el.getElementsByTagNameNS('urn:xmpp:fallback:0', 'body')[0].getAttribute(name)]),
      })),
    }
  }, stanzas[0])
  // A chat forward carries the copy and marks the quote for it; a room has no copy and keeps the private marker.
  const marker = parsed.fallback.find(item => item.for === (type === 'chat' ? FORWARD_COPY : FORWARD_QUOTE))
  const range = Object.fromEntries(marker?.range ?? []) as { start: string; end: string }
  // The marker covers exactly the generated quote and link, in code points, never the comment.
  expect(Array.from(body).slice(Number(range.start), Number(range.end)).join('')).toBe(fallbackText)
  expect({ ...parsed, fallback: undefined }).toEqual({ to, type, body, reference: { type: 'data', uri: link }, forwardedCopies: type === 'chat' ? 1 : 0, fallback: undefined })
  await test.info().attach('outgoing-stanza', { body: stanzas[0], contentType: 'application/xml' })
  if (process.env.FLUUX_FORWARD_EVIDENCE) {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(`${process.env.FLUUX_FORWARD_EVIDENCE}/${type}-stanza.xml`, stanzas[0])
  }
}

async function forwardPicture(page: import('@playwright/test').Page, name: string) {
  if (process.env.FLUUX_FORWARD_EVIDENCE) {
    const engine = test.info().project.name.split('-').at(-1)
    await page.screenshot({ path: `${process.env.FLUUX_FORWARD_EVIDENCE}/${name}-${engine}.png`, animations: 'disabled', scale: 'css' })
  }
}

test('Forward sends a room link with an optional comment to a chosen contact', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const target = await prepareForward(page)
  const link = `xmpp:${ROOM}?join;msg=${encodeURIComponent(target.stanzaId)}`
  const row = page.locator(`[data-message-id="${target.id}"][data-message-body]`)
  await row.scrollIntoViewIfNeeded()
  await page.mouse.move(1, 1)
  await page.mouse.move(0, 0)
  await row.hover()
  await waitForActions(page, target.id)
  await forwardPicture(page, 'after-desktop')
  await row.getByRole('button', { name: 'Forward message', exact: true }).click()
  const picker = page.getByRole('dialog', { name: 'Forward message', exact: true })
  await expect(picker.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  // The destination is the shared type-to-filter picker: it opens focused, typing
  // narrows its list, and Enter picks the highlighted entry.
  const destination = picker.getByLabel('Chat or room')
  const choices = page.getByTestId('contact-suggestions').getByRole('button')
  await expect(destination).toBeFocused()
  await expect(choices.filter({ hasText: 'Team Chat' })).toHaveCount(1)
  expect(await choices.count()).toBeGreaterThan(1)
  await forwardPicture(page, 'after-picker-open')
  await destination.fill('stranger@example.org')
  await expect(page.getByTestId('contact-suggestions')).toHaveText('No contacts found')
  await destination.press('Enter')
  await expect(picker.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await forwardPicture(page, 'after-picker-no-match')
  await destination.fill('emm')
  await expect(choices).toHaveCount(1)
  await expect(choices).toContainText('Emma Wilson')
  await forwardPicture(page, 'after-picker-filtered')
  await destination.press('Enter')
  await expect(picker.getByLabel('Comment (optional)')).toBeFocused()
  await expect(picker.getByText('Emma Wilson', { exact: true })).toBeVisible()
  await picker.getByLabel('Comment (optional)').fill('Please review')
  await expect(page.locator('[data-message-list]')).not.toHaveAttribute('data-message-interaction', target.id)
  await arrive(page, 'room', Array.from({ length: 80 }, (_, index) => `forward-arrival-${index}`))
  await expect(row).toHaveCount(0)
  await expect(picker.getByText('Emma Wilson', { exact: true })).toBeVisible()
  await expect(picker.getByLabel('Comment (optional)')).toHaveValue('Please review')
  await forwardPicture(page, 'after-picker')
  await picker.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(picker).toBeHidden()
  await assertForwardStanza(page, 'emma@fluux.chat', 'chat', `Please review\n${quoteOf(target)}${link}`, link, `${quoteOf(target)}${link}`)
  await activateChat(page, 'emma@fluux.chat')
  const sent = page.locator('[data-message-body]').filter({ hasText: 'Please review' }).last()
  await expect(sent).toBeVisible()
  // The copy stands for the quote and link, so the recipient sees the copied text, not the generated quote or room preview.
  await expect(sent.locator('[data-forwarded-copy]')).toContainText(target.body)
  await expect(sent).not.toContainText('wrote:')
  await expect(sent.getByRole('link', { name: link, exact: true })).toHaveCount(0)
  await forwardPicture(page, 'after-recipient')
  // The copy does not depend on access to the room.
  const setJoined = (joined: boolean) => page.evaluate(({ jid, joined }) =>
    (window as unknown as { __roomStore: typeof roomStore }).__roomStore.getState().updateRoom(jid, { joined }), { jid: ROOM, joined })
  await setJoined(false)
  await expect(sent.locator('[data-forwarded-copy]')).toContainText(target.body)
  await expect(sent).not.toContainText('wrote:')
  await forwardPicture(page, 'after-recipient-no-access')
})

// The room route runs in both engines with the desktop picker; the touch journey below is Chromium-only.
test('Forward sends the quote and link to a joined room and the real preview replaces them', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const target = await prepareForward(page)
  const link = `xmpp:${ROOM}?join;msg=${encodeURIComponent(target.stanzaId)}`
  const row = page.locator(`[data-message-id="${target.id}"][data-message-body]`)
  await row.scrollIntoViewIfNeeded()
  await page.mouse.move(1, 1)
  await page.mouse.move(0, 0)
  await row.hover()
  await waitForActions(page, target.id)
  await row.getByRole('button', { name: 'Forward message', exact: true }).click()
  const picker = page.getByRole('dialog', { name: 'Forward message', exact: true })
  await picker.getByLabel('Chat or room').fill('team')
  await page.getByTestId('contact-suggestions').getByRole('button', { name: /Team Chat/ }).click()
  await picker.getByLabel('Comment (optional)').fill('For the room')
  await picker.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(picker).toBeHidden()
  await assertForwardStanza(page, ROOM, 'groupchat', `For the room\n${quoteOf(target)}${link}`, link, `${quoteOf(target)}${link}`)
  const sent = page.locator('[data-message-body]').filter({ hasText: 'For the room' }).last()
  await expect(sent.locator('[data-room-message-preview]')).toContainText(target.body)
  await expect(sent).not.toContainText('wrote:')
  await sent.scrollIntoViewIfNeeded()
  await forwardPicture(page, 'after-room-desktop')
})

test.describe('touch forwarding', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })
  test('Forward opens from the action sheet, cancels without sending and shares to a joined room', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Held touch uses Chromium input dispatch; the shared picker runs in both engines above.')
    const target = await prepareForward(page)
    // Whispers remain outside the link-sharing action boundary.
    const whisper = page.locator('[data-message-id="demo-room-whisper-out"][data-message-body]')
    await expect(whisper).toHaveCount(1)
    await expect(whisper.getByRole('button', { name: 'Forward message', exact: true })).toHaveCount(0)
    const link = `xmpp:${ROOM}?join;msg=${encodeURIComponent(target.stanzaId)}`
    const row = page.locator(`[data-message-id="${target.id}"][data-message-body]`)
    const open = async () => {
      await row.scrollIntoViewIfNeeded()
      const box = (await row.locator('[class~="touch:select-none"]').first().boundingBox())!
      const touch = await page.context().newCDPSession(page)
      try {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] })
        const sheet = page.getByRole('dialog', { name: 'More options', exact: true })
        await expect(sheet).toBeVisible()
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await expect(sheet.getByRole('button', { name: 'Forward message', exact: true })).toBeVisible()
        await forwardPicture(page, 'after-touch')
        await sheet.getByRole('button', { name: 'Forward message', exact: true }).tap()
      } finally { await touch.detach() }
    }
    await open()
    const picker = page.getByRole('dialog', { name: 'Forward message', exact: true })
    await picker.getByRole('button', { name: 'Cancel', exact: true }).tap()
    await expect(picker).toBeHidden()
    expect(await page.evaluate(() => (window as unknown as { __forwardStanzas: string[] }).__forwardStanzas)).toHaveLength(0)
    await open()
    await picker.getByLabel('Chat or room').fill('team')
    await forwardPicture(page, 'after-touch-filtered')
    await page.getByTestId('contact-suggestions').getByRole('button', { name: /Team Chat/ }).tap()
    await expect(picker.getByText('Team Chat', { exact: true })).toBeVisible()
    await arrive(page, 'room', Array.from({ length: 80 }, (_, index) => `forward-touch-arrival-${index}`))
    await expect(row).toHaveCount(0)
    await expect(picker.getByText('Team Chat', { exact: true })).toBeVisible()
    await forwardPicture(page, 'after-touch-picker')
    await picker.getByRole('button', { name: 'Send', exact: true }).tap()
    await expect(picker).toBeHidden()
    await assertForwardStanza(page, ROOM, 'groupchat', `${quoteOf(target)}${link}`, link, `${quoteOf(target)}${link}`)
    const sent = page.locator('[data-message-body]').filter({ has: page.locator('[data-room-message-preview]') }).last()
    await expect(sent.locator('[data-room-message-preview]')).toContainText(target.body)
    await expect(sent).not.toContainText('wrote:')
    await forwardPicture(page, 'after-room-recipient')
  })
})

type PendingRoomWindow = typeof window & {
  __demoClient: DemoClient
  __roomStore: typeof roomStore
  releaseRoomRead?: () => void
  exposedToSource?: boolean
}

for (const entry of ['link', 'reaction notification'] as const) {
  test(`pending room jump from a ${entry} belongs only to its destination`, async ({ page }) => {
    await bootDemo(page, `/demo.html?tutorial=false#/rooms/${encodeURIComponent(ROOM)}`)
    const targetId = entry === 'link' ? 'demo-room-whisper-pub' : 'demo-room-3'
    const link = await page.evaluate(async ({ room, source, targetId }) => {
      const { __demoClient: client, __roomStore: store } = window as PendingRoomWindow
      client.stopAnimation()
      await store.getState().activateRoom(room)
      const target = store.getState().messages.get(room)!.find(row => row.id === targetId)!
      location.hash = `#/rooms/${encodeURIComponent(source)}`
      return `xmpp:${room}?join;msg=${encodeURIComponent(target.stanzaId ?? '')}`
    }, { room: ROOM, source: SOURCE, targetId })
    const thread = page.locator(`[data-conversation-thread="${SOURCE}"]`)
    await expect(thread.locator('[data-message-list]')).toBeVisible()
    await page.evaluate(async ({ room, source, targetId, link, entry }) => {
      const scope = window as PendingRoomWindow
      const { __demoClient: client, __roomStore: store } = scope
      // Client IDs can collide across rooms. The outgoing list could satisfy a bare ID.
      client.emitSDK('room:message', { roomJid: source, message: {
        type: 'groupchat', id: targetId, stanzaId: 'source-only', originId: undefined, occupantId: undefined,
        roomJid: source, from: source + '/Adrien', nick: 'Adrien', timestamp: new Date(),
        body: entry === 'link' ? link : 'Unrelated message', isOutgoing: false,
      }, isLiveArrival: true, incrementUnread: true })
      await store.getState().waitForMessageArrivals(source)
      const load = store.getState().loadMessagesFromCache
      store.setState({ loadMessagesFromCache: async (jid, options) => {
        if (jid === room) await new Promise<void>(resolve => { scope.releaseRoomRead = resolve })
        return load(jid, options)
      } })
      store.subscribe(state => {
        if (state.activeRoomJid === source && state.targetMessageId) scope.exposedToSource = true
      })
      if (entry === 'reaction notification') {
        client.emitSDK('room:reactions', {
          roomJid: room, messageId: targetId, reactorNick: 'RaceTester', emojis: ['👍'], isLive: true,
        })
      }
    }, { room: ROOM, source: SOURCE, targetId, link, entry })
    const collision = thread.locator(`[data-message-id="${targetId}"][data-message-body]`)
    await expect(collision).toBeVisible()
    // Keep the source mounted for the collision check even on a busy runner.
    // The loading fallback intentionally replaces it at 150 ms.
    const start = new Date()
    await page.clock.install({ time: start })
    await page.clock.pauseAt(new Date(start.getTime() + 1000))
    if (entry === 'link') await collision.getByRole('link', { name: link, exact: true }).click()
    else await page.getByRole('button', { name: /RaceTester/ }).click()
    await expect.poll(() => page.evaluate(() => !!(window as PendingRoomWindow).releaseRoomRead)).toBe(true)
    await expect(thread).toBeVisible()
    const stable = stableFrames(page, targetId, 2)
    await page.clock.runFor(100)
    await stable
    await expect.soft(thread.locator('.message-highlight')).toHaveCount(0)
    expect.soft(await page.evaluate(() => {
      const scope = window as PendingRoomWindow
      const active = scope.__roomStore.getState().activeRoomJid
      scope.releaseRoomRead!()
      return { active, leaked: !!scope.exposedToSource }
    })).toEqual({ active: SOURCE, leaked: false })
    await page.clock.resume()
    await expect(page.locator(`[data-conversation-thread="${ROOM}"] [data-message-id="${targetId}"].message-highlight`)).toBeInViewport()
    await expect.poll(() => page.evaluate(() => (window as PendingRoomWindow).__roomStore.getState().targetMessageId)).toBeNull()
  })
}

type PendingChatWindow = typeof window & {
  __demoClient: DemoClient
  __chatStore: typeof chatStore
  releaseChatRead?: () => void
  chatReadDone?: boolean
  wrongTargets: string[]
}

for (const landing of ['destination', 'original chat', 'third chat'] as const) {
  test(`pending 1:1 notification jump with matching IDs — ${landing}`, async ({ page }) => {
    const source = 'sophia@fluux.chat'
    const destination = 'emma@fluux.chat'
    const target = 'demo-emma-1'
    const collisionIndex = 70
    await bootDemo(page, `/demo.html?tutorial=false#/messages/${encodeURIComponent(destination)}`)
    await page.evaluate(() => (window as PendingChatWindow).__demoClient.stopAnimation())
    await activateChat(page, destination)
    await activateChat(page, source)
    await page.evaluate(({ source, target, collisionIndex }) => {
      const client = (window as PendingChatWindow).__demoClient
      const start = Date.now() - 80
      for (let i = 0; i < 80; i++) {
        client.emitSDK('chat:message', { message: {
          type: 'chat', conversationId: source, from: source, isOutgoing: false,
          id: i === collisionIndex ? target : `source-${i}`, stanzaId: undefined, originId: undefined,
          body: `Unrelated row ${i}`, timestamp: new Date(start + i),
        }, isLiveArrival: true })
      }
    }, { source, target, collisionIndex })
    await expect(page.locator('.message-row[data-message-id="source-79"]')).toBeInViewport()
    await settle(page)
    // Keep the multi-step scroll that exercises late row measurement.
    await wheelAwayFromBottom(page, CLEAR_OF_BOTTOM_PX, -600)
    // Row heights vary. Continue only if the matching row hasn't cleared the viewport.
    await wheelUntil(page, -240, async () => {
      const bottom = await findBottomVisibleMessage(page)
      const match = bottom?.id.match(/^source-(\d+)$/)
      return match ? Number(match[1]) : collisionIndex
    }, index => index < collisionIndex, {
      positionPointer: false,
      message: 'Did not scroll above the matching source message',
    })
    await settle(page)
    const anchor = await findBottomVisibleMessage(page)
    expect(anchor).not.toBeNull()
    await expect(page.locator(`.message-row[data-message-id="${target}"]`)).not.toBeInViewport()

    await page.evaluate(({ destination, target }) => {
      const scope = window as PendingChatWindow
      const store = scope.__chatStore
      const load = store.getState().loadMessagesFromCache
      const gate = new Promise<void>(resolve => { scope.releaseChatRead = resolve })
      store.setState({ loadMessagesFromCache: async (id, options) => {
        if (id !== destination) return load(id, options)
        await gate
        const rows = await load(id, options)
        scope.chatReadDone = true
        return rows
      } })
      scope.wrongTargets = []
      store.subscribe(state => {
        if (state.targetMessageId && state.activeConversationId !== destination) {
          scope.wrongTargets.push(state.activeConversationId ?? 'no active chat')
        }
      })
      scope.__demoClient.emitSDK('chat:reactions', {
        conversationId: destination, messageId: target, reactorJid: 'RaceTester@fluux.chat', emojis: ['👍'], isLive: true,
      })
    }, { destination, target })
    await page.getByRole('button', { name: /RaceTester/i }).click()
    await page.waitForFunction(id => {
      const state = (window as PendingChatWindow).__chatStore.getState()
      return state.activationPending && state.activationTarget === id
    }, destination)
    const expected = landing === 'destination' ? destination : landing === 'original chat' ? source : 'james@fluux.chat'
    const thread = page.locator(`[data-conversation-thread="${expected}"]`)
    if (landing !== 'destination') {
      await page.locator('.sidebar-row-content').getByText(landing === 'original chat' ? 'Sophia Rodriguez' : /^James /).first().click()
      await expect(thread.locator('[data-message-list]')).toBeVisible()
    }
    await page.evaluate(() => (window as PendingChatWindow).releaseChatRead!())
    await page.waitForFunction(() => (window as PendingChatWindow).chatReadDone)
    if (landing === 'destination') {
      await expect(thread.locator(`[data-message-id="${target}"].message-highlight`)).toBeInViewport()
    } else {
      await settle(page)
      await expect(thread.locator('[data-message-list]')).toBeVisible()
      await expect(thread.locator('.message-highlight')).toHaveCount(0)
      if (landing === 'original chat') {
        const restored = await waitForAnchorSettled(page, anchor!.id)
        expect(restored).not.toBeNull()
        expect(Math.abs(restored! - anchor!.topInView)).toBeLessThanOrEqual(2)
      }
    }
    expect(await page.evaluate(() => (window as PendingChatWindow).wrongTargets)).toEqual([])
    await expect.poll(() => page.evaluate(() => (window as PendingChatWindow).__chatStore.getState().targetMessageId)).toBeNull()
  })
}
