// Intent: the holiday command repair preserves hidden discovery and sends each
// approved celebration with the right animation in direct chats and rooms.
import { expect, test, type Page } from '@playwright/test'
import { ROOM_JID } from '../apps/fluux/src/demo/constants'
import { bootDemo } from './harness/demoBoot'

const PEER = 'emma@fluux.chat'
const CELEBRATIONS = [
  { command: '/christmas', animation: 'christmas' },
  { command: '/bastille', animation: 'fireworks' },
  { command: '/newyear', animation: 'newyear-fireworks' },
  { command: '/birthday', animation: 'birthday' },
] as const
const HIDDEN_NAME = /^\/(?:christmas|bastille|newyear|birthday)\b/
const CELEBRATION_NS = 'urn:fluux:easter-egg:0'

type Stanza = {
  getChild(name: string, xmlns: string): unknown
  toString(): string
}
type DemoWindow = {
  __demoClient: {
    stopAnimation(): void
    beginStanzaSend(stanza: Stanza, beforeWrite?: () => void): Promise<void>
  }
  __celebrationStanzas: string[]
}

async function openComposer(page: Page, context: 'chat' | 'room') {
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => (window as unknown as DemoWindow).__demoClient.stopAnimation())
  if (context === 'room') {
    await page.locator('[data-nav="rooms"]').click()
    await page.getByText('Team Chat', { exact: true }).first().click()
    return page.getByRole('combobox', { name: 'Message #Team Chat', exact: true })
  }
  await page.getByText('Emma Wilson', { exact: true }).first().click()
  return page.getByPlaceholder('Message Emma Wilson', { exact: true })
}

async function captureStanzas(page: Page) {
  await page.evaluate(ns => {
    const win = window as unknown as DemoWindow
    const client = win.__demoClient
    const original = client.beginStanzaSend.bind(client)
    win.__celebrationStanzas = []
    // Observe the completed stanza at the demo transport, without bypassing the SDK.
    client.beginStanzaSend = (stanza, beforeWrite) => {
      if (stanza.getChild('easter-egg', ns)) win.__celebrationStanzas.push(stanza.toString())
      return original(stanza, beforeWrite)
    }
  }, CELEBRATION_NS)
}

for (const context of ['chat', 'room'] as const) {
  for (const { command, animation } of CELEBRATIONS) {
    test(`${context}: ${command} sends and plays ${animation}`, async ({ page }) => {
      const field = await openComposer(page, context)
      await captureStanzas(page)
      await field.pressSequentially(command)
      await field.press('Enter')
      await expect.poll(() => page.evaluate(() => (window as unknown as DemoWindow).__celebrationStanzas.length)).toBe(1)
      const wire = await page.evaluate(ns => {
        const [raw] = (window as unknown as DemoWindow).__celebrationStanzas
        const xml = new DOMParser().parseFromString(raw, 'application/xml').documentElement
        return {
          tag: xml.localName,
          to: xml.getAttribute('to'),
          type: xml.getAttribute('type'),
          animation: xml.getElementsByTagNameNS(ns, 'easter-egg')[0]?.getAttribute('animation'),
          noStore: xml.getElementsByTagNameNS('urn:xmpp:hints', 'no-store').length,
          raw,
        }
      }, CELEBRATION_NS)
      expect(wire).toMatchObject({
        tag: 'message',
        to: context === 'chat' ? PEER : ROOM_JID,
        type: context === 'chat' ? 'chat' : 'groupchat',
        animation,
        noStore: 1,
      })
      const overlay = animation === 'christmas'
        ? page.getByText('Merry Christmas!', { exact: true })
        : animation === 'birthday'
          ? page.getByLabel('Birthday cake', { exact: true })
          : page.locator('[aria-hidden="true"]:has-text("Click anywhere to dismiss") > canvas')
      await expect(overlay).toBeVisible()
      console.log(`${context} ${command}: ${wire.raw}; visible overlay=${animation}`)
    })
  }

  test(`${context}: celebration commands stay hidden`, async ({ page }) => {
    const field = await openComposer(page, context)
    const hiddenSuggestions = page.getByRole('button', { name: HIDDEN_NAME })
    await field.pressSequentially('/')
    if (context === 'room') await expect(page.getByRole('button', { name: /^\/help / })).toBeVisible()
    await expect(hiddenSuggestions).toHaveCount(0)
    await field.pressSequentially('new')
    await expect(hiddenSuggestions).toHaveCount(0)
    await field.fill('')
    await field.pressSequentially('/birth')
    await expect(hiddenSuggestions).toHaveCount(0)
    await field.fill('')
    await field.pressSequentially('/help ')
    await field.press('Enter')
    await expect(page.getByText('Available commands', { exact: true })).toBeVisible()
    const listed = page.getByRole('listitem').filter({ hasText: /^\/help/ })
    await expect(listed).toBeVisible()
    await expect(page.getByRole('listitem').filter({ hasText: HIDDEN_NAME })).toHaveCount(0)
    console.log(`${context}: help listed /help; no celebration suggestions or help entries`)
  })
}
