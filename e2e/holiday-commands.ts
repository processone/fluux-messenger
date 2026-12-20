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
  name: string
  getChild(name: string, xmlns?: string): unknown
  toString(): string
}
type DemoWindow = {
  __demoClient: {
    stopAnimation(): void
    beginStanzaSend(stanza: Stanza, beforeWrite?: () => void): Promise<void>
  }
  __sentMessages: string[]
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

async function captureStanzas(page: Page, rejectCelebration = false) {
  await page.evaluate(({ ns, rejectCelebration }) => {
    const win = window as unknown as DemoWindow
    const client = win.__demoClient
    const original = client.beginStanzaSend.bind(client)
    win.__sentMessages = []
    // Observe the completed stanza at the demo transport, without bypassing the SDK.
    client.beginStanzaSend = (stanza, beforeWrite) => {
      const celebration = stanza.getChild('easter-egg', ns)
      if (stanza.name === 'message' && (celebration || stanza.getChild('body'))) {
        win.__sentMessages.push(stanza.toString())
      }
      if (celebration && rejectCelebration) return Promise.reject(new Error('Socket not available'))
      return original(stanza, beforeWrite)
    }
  }, { ns: CELEBRATION_NS, rejectCelebration })
}

for (const context of ['chat', 'room'] as const) {
  for (const { command, animation } of CELEBRATIONS) {
    test(`${context}: ${command} sends and plays ${animation}`, async ({ page }) => {
      const field = await openComposer(page, context)
      await captureStanzas(page)
      await field.pressSequentially(command)
      await field.press('Enter')
      await expect.poll(() => field.evaluate(node => node instanceof HTMLTextAreaElement ? node.value : node.textContent)).toBe('')
      // A new draft enables Send only after the previous submission settles. Capture
      // the entire submission, including any body-bearing copy, before asserting.
      await field.pressSequentially('Ready for the next message')
      await expect(field.locator('xpath=ancestor::form').getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
      const stanzas = await page.evaluate(ns => (window as unknown as DemoWindow).__sentMessages.map(raw => {
        const xml = new DOMParser().parseFromString(raw, 'application/xml').documentElement
        return {
          tag: xml.localName,
          to: xml.getAttribute('to'),
          type: xml.getAttribute('type'),
          animation: xml.getElementsByTagNameNS(ns, 'easter-egg')[0]?.getAttribute('animation'),
          noStore: xml.getElementsByTagNameNS('urn:xmpp:hints', 'no-store').length,
          bodies: xml.getElementsByTagName('body').length,
          raw,
        }
      }), CELEBRATION_NS)
      expect(stanzas).toEqual([expect.objectContaining({
        tag: 'message',
        to: context === 'chat' ? PEER : ROOM_JID,
        type: context === 'chat' ? 'chat' : 'groupchat',
        animation,
        noStore: 1,
        bodies: 0,
      })])
      const overlay = animation === 'christmas'
        ? page.getByText('Merry Christmas!', { exact: true })
        : animation === 'birthday'
          ? page.getByLabel('Birthday cake', { exact: true })
          : page.locator('[aria-hidden="true"]:has-text("Click anywhere to dismiss") > canvas')
      await expect(overlay).toBeVisible()
      // The fireworks canvas assertion covers mounting. Played frames and their
      // actual palettes are checked separately in the visual proof.
      console.log(`${context} ${command}: ${stanzas[0].raw}; overlay mounted=${animation}`)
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

// A rejected celebration follows the normal room composer draft recovery path.
test('room: a rejected birthday send restores the command', async ({ page }) => {
  const field = await openComposer(page, 'room')
  await captureStanzas(page, true)
  await field.pressSequentially('/birthday')
  await field.press('Enter')
  await expect(page.getByText('Failed to send message', { exact: true })).toBeVisible()
  await expect(field).toHaveText('/birthday')
  await expect(page.getByLabel('Birthday cake', { exact: true })).toHaveCount(0)
})

for (const preference of ['full', 'reduced'] as const) {
  test(`birthday follows Fluux ${preference} motion instead of the OS`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: preference === 'full' ? 'reduce' : 'no-preference' })
    await page.addInitScript(value => localStorage.setItem('fluux-motion', value), preference)
    const field = await openComposer(page, 'chat')
    await expect(page.locator('html')).toHaveAttribute('data-motion', preference)
    await field.pressSequentially('/birthday')
    await field.press('Enter')
    const cake = page.getByLabel('Birthday cake', { exact: true })
    await expect(cake).toBeVisible()
    const bursts = cake.locator('g').first()
    const shower = page.locator('[data-birthday-shower]')
    if (preference === 'reduced') {
      await expect(bursts).toBeHidden()
      await expect(shower.filter({ visible: true })).toHaveCount(0)
      return
    }

    await expect(bursts).toBeVisible()
    await expect(shower).toBeVisible()
    const showerTime = () => shower.evaluate(layer => Number(layer.getAnimations({ subtree: true })[0]?.currentTime ?? 0))
    const initialTime = await showerTime()
    await expect.poll(showerTime).toBeGreaterThan(initialTime)
    // Seek only after observing playback, so refresh rate and test load do not affect the geometry sample.
    const { upper, lower, cleared } = await shower.evaluate((layer) => {
      const animations = layer.getAnimations({ subtree: true })
      const sample = (ms: number) => {
        for (const animation of animations) {
          animation.pause()
          animation.currentTime = ms
        }
        return Array.from(layer.children, (piece) => {
          const box = piece.getBoundingClientRect()
          return { x: box.x / innerWidth, y: box.y / innerHeight, opacity: Number(getComputedStyle(piece).opacity) }
        })
      }
      return { upper: sample(950), lower: sample(1370), cleared: sample(2900) }
    })
    // The approved shower should be sparse but reach both sides and fall well past the cake.
    const visible = upper.filter(piece => piece.opacity > 0.1)
    expect(visible.some(piece => piece.x < 0.15 && piece.y < 0.45)).toBe(true)
    expect(visible.some(piece => piece.x > 0.85 && piece.y < 0.45)).toBe(true)
    expect(lower.some((piece, i) => piece.opacity > 0.1 && piece.y > upper[i].y + 0.15 && piece.y > 0.65)).toBe(true)
    expect(cleared.every(piece => piece.opacity === 0)).toBe(true)
    await expect(cake).toBeVisible()
  })
}

// The approved one-shot shower must not replay while the same cake is open.
test('birthday shower does not replay when System motion changes', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => localStorage.setItem('fluux-motion', 'system'))
  await page.clock.install()
  const field = await openComposer(page, 'room')
  const root = page.locator('html')
  await expect(root).toHaveAttribute('data-motion', 'full')
  await field.pressSequentially('/birthday')

  // Fix Date so protocol latency cannot move the page clock past the pause
  // target. Pausing JavaScript timers leaves the CSS timeline running.
  const now = await page.evaluate(() => Date.now())
  await page.clock.setFixedTime(now)
  await page.clock.pauseAt(now)
  const cake = page.getByLabel('Birthday cake', { exact: true })
  const shower = page.locator('[data-birthday-shower]')
  try {
    const originalAnimations = await test.step('Send /birthday and let the Full motion shower finish', async () => {
      await field.press('Enter')
      await expect(cake).toBeVisible()
      await expect(shower).toBeVisible()
      const animations = await shower.evaluateHandle(layer => layer.getAnimations({ subtree: true })
        .map(animation => ({ animation, finished: animation.finished })))
      await expect.poll(() => animations.evaluate(list =>
        list.length > 0 && list.every(({ animation }) => animation.playState === 'finished')
      )).toBe(true)
      return animations
    })

    await test.step('Reduced motion hides the mounted shower, not the cake', async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await expect(root).toHaveAttribute('data-motion', 'reduced')
      await expect(shower).toHaveCSS('visibility', 'hidden')
      await expect(cake).toBeVisible()
    })

    await test.step('Returning to Full motion reveals the layer without replaying it', async () => {
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await expect(root).toHaveAttribute('data-motion', 'full')
      await expect(cake).toBeVisible()
      await expect(shower).toBeVisible()
      // Leaving the finished state replaces the promise even if the same
      // animation finishes again before this check.
      const stayedFinished = await shower.evaluate((layer, original) => {
        const current = layer.getAnimations({ subtree: true })
        return current.length === original.length && original.every(({ animation, finished }) =>
          current.includes(animation) && animation.playState === 'finished' && animation.finished === finished
        )
      }, originalAnimations)
      expect(stayedFinished, 'the original shower animations stayed finished').toBe(true)
    })
  } finally {
    await page.clock.setSystemTime(now)
    await page.clock.resume()
  }
})
