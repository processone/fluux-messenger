// XEP-0085 forbids repeating a standalone state during the same composing burst.
import { test, expect, type Page } from '@playwright/test'
import type { subscribeDiagnostics } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { DESIGN_ROOM_JID, ROOM_JID } from '../apps/fluux/src/demo/constants'
import { bootDemo } from './harness/demoBoot'
import { activateChat, navigateToStressRoom } from './harness/scrollHarness'

type Stanza = { to: string | null; type: string | null; states: string[]; body: string | null; xml: string }
type DemoWindow = {
  __demoClient: { stopAnimation(): void; messages: Pick<XMPPClient['messages'], 'sendMessage'> }
  __roomStore: typeof import('@fluux/sdk/stores').roomStore
  __fluuxDiagnostics: typeof subscribeDiagnostics
  __typingStanzas?: Stanza[]
  __heldTypingSend?: { started: boolean; release: () => void }
}

test.beforeEach(async ({ page }) => {
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => {
    const demo = window as unknown as DemoWindow
    demo.__demoClient.stopAnimation()
    const captured: Stanza[] = []
    demo.__typingStanzas = captured
    demo.__fluuxDiagnostics(event => {
      if (event.kind !== 'application-stanza-out' || event.stanza.name !== 'message') return
      const xml = String(event.stanza)
      const stanza = new DOMParser().parseFromString(xml, 'application/xml').documentElement
      const children = [...stanza.children]
      const states = children.filter(child => child.namespaceURI === 'http://jabber.org/protocol/chatstates')
        .map(child => child.localName)
      if (states.length) captured.push({
        to: stanza.getAttribute('to'), type: stanza.getAttribute('type'), states,
        body: children.find(child => child.localName === 'body')?.textContent ?? null, xml,
      })
    }, { kinds: ['application-stanza-out'] })
  })
  await page.clock.install()
})

const read = (page: Page) => page.evaluate(() => (window as unknown as DemoWindow).__typingStanzas ?? [])

test.afterEach(async ({ page }, info) => {
  await info.attach('outgoing-chat-states', { body: JSON.stringify(await read(page), null, 2), contentType: 'application/json' })
})

const conversations = [
  { type: 'chat', first: { jid: 'emma@fluux.chat', name: 'Emma Wilson' }, second: { jid: 'ava@fluux.chat', name: 'Ava Martinez' } },
  { type: 'groupchat', first: { jid: ROOM_JID, name: 'Team Chat' }, second: { jid: DESIGN_ROOM_JID, name: 'Design Review' } },
] as const

for (const { type, first, second } of conversations) {
  const open = async (page: Page, { jid, name }: { jid: string; name: string }, frozenClock = false) => {
    if (frozenClock) {
      await page.evaluate(route => { location.hash = route }, `#/${type === 'chat' ? 'messages' : 'rooms'}/${encodeURIComponent(jid)}`)
      await page.clock.runFor(250)
    } else if (type === 'chat') await activateChat(page, jid)
    else await navigateToStressRoom(page, true, jid)
    const editor = type === 'chat'
      ? page.getByPlaceholder(`Message ${name}`, { exact: true })
      : page.locator(`[contenteditable="true"][aria-placeholder="Message #${name}"]`)
    await expect(editor).toBeVisible()
    return editor
  }
  const state = (to: string, value: string, body: string | null = null) => ({ to, type, states: [value], body })
  const transcript = async (page: Page) => (await read(page)).map(({ to, type, states, body }) => ({ to, type, states, body }))
  const composing = state(first.jid, 'composing')
  const paused = state(first.jid, 'paused')

  test(`${type}: continued typing stays composing until a pause and restart`, async ({ page }) => {
    const editor = await open(page, first)
    await editor.fill('Can we')
    await page.clock.fastForward(2500)
    await editor.fill('Can we move')
    await page.clock.fastForward(2500)
    await editor.fill('Can we move the meeting?')
    expect.soft(await transcript(page)).toEqual([composing])
    await page.clock.fastForward(5100)
    expect.soft(await transcript(page)).toEqual([composing, paused])
    await editor.fill('Can we move the meeting to Friday?')
    expect(await transcript(page)).toEqual([composing, paused, composing])
  })

  test(`${type}: sending puts active on the message only and ends the burst`, async ({ page }) => {
    const editor = await open(page, first)
    const body = 'Friday afternoon works for me.'
    await editor.fill(body)
    await editor.press('Enter')
    await expect(page.locator('[data-message-list]').getByText(body, { exact: true })).toBeVisible()
    await page.clock.fastForward(5100)
    expect(await transcript(page)).toEqual([composing, state(first.jid, 'active', body)])
    await editor.fill('I will send the invite.')
    expect(await transcript(page)).toEqual([composing, state(first.jid, 'active', body), composing])
  })

  test(`${type}: content sent late does not end typing in the next draft`, async ({ page }) => {
    const editor = await open(page, first)
    await page.evaluate(() => {
      const demo = window as unknown as DemoWindow
      const messages = demo.__demoClient.messages
      const send = messages.sendMessage.bind(messages)
      let release!: () => void
      const released = new Promise<void>(resolve => { release = resolve })
      const hold = { started: false, release }
      demo.__heldTypingSend = hold
      messages.sendMessage = async (...args) => {
        hold.started = true
        await released
        return send(...args)
      }
    })
    const body = 'Friday afternoon works for me.'
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
    await editor.fill(body)
    await editor.press('Enter')
    await expect.poll(() => page.evaluate(() => (window as unknown as DemoWindow).__heldTypingSend?.started)).toBe(true)
    await editor.fill('Can you send a calendar invite?')
    await page.clock.runFor(2500)
    expect(await transcript(page)).toEqual([composing])
    await page.evaluate(() => (window as unknown as DemoWindow).__heldTypingSend!.release())
    const afterSend = [composing, state(first.jid, 'active', body), composing]
    await expect.poll(() => transcript(page)).toEqual(afterSend)
    await page.clock.runFor(2600)
    expect(await transcript(page)).toEqual([...afterSend, paused])
  })

  test(`${type}: switching conversations ends the old burst and isolates the next one`, async ({ page }) => {
    const editor = await open(page, first)
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
    await editor.fill('Are we still meeting on Friday?')
    const other = await open(page, second, true)
    expect.soft(await transcript(page)).toEqual([composing, paused])
    await other.fill('I can bring the notes.')
    const otherComposing = state(second.jid, 'composing')
    const otherPaused = state(second.jid, 'paused')
    const previous = await open(page, first, true)
    await page.clock.runFor(5100)
    expect.soft(await transcript(page)).toEqual([composing, paused, otherComposing, otherPaused])
    await previous.fill('Are we still meeting on Friday at noon?')
    expect(await transcript(page)).toEqual([composing, paused, otherComposing, otherPaused, composing])
  })

  if (type !== 'groupchat') continue
  for (const route of ['room', 'whisper'] as const) {
    test(`groupchat: ${route} closes its burst at the typing cutoff without starting another`, async ({ page }) => {
      let editor = await open(page, first)
      if (route === 'whisper') {
        const showMembers = page.getByRole('button', { name: 'Show members', exact: true })
        if (await showMembers.isVisible()) await showMembers.click()
        await page.locator('.touch-menu-row').filter({ hasText: 'Emma' }).first().click({ button: 'right' })
        await page.getByRole('button', { name: 'Whisper', exact: true }).click()
        editor = page.getByRole('combobox', { name: 'Whisper to Emma...', exact: true })
      }
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
      const fillRoomTo = (size: number) => page.evaluate(({ jid, size }) => {
        const rooms = (window as unknown as DemoWindow).__roomStore.getState()
        const count = rooms.getRoom(jid)!.occupants.size
        for (let i = count; i < size; i++) {
          rooms.addOccupant(jid, { nick: `Attendee ${i + 1}`, affiliation: 'member', role: 'participant' })
        }
      }, { jid: first.jid, size })
      const to = route === 'room' ? first.jid : `${first.jid}/Emma`
      const stanzaType = route === 'room' ? 'groupchat' : 'chat'
      const opening = { to, type: stanzaType, states: ['composing'], body: null }
      const closing = { to, type: stanzaType, states: ['paused'], body: null }
      await fillRoomTo(299)
      await editor.fill('Can we start the presentation?')
      expect(await transcript(page)).toEqual([opening])
      await fillRoomTo(300)
      await page.clock.runFor(5100)
      expect.soft(await transcript(page)).toEqual([opening, closing])
      await editor.fill('I can share my screen.')
      expect(await transcript(page)).toEqual([opening, closing])
    })
  }
}
