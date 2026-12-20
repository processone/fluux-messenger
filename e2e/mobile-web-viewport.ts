import { expect, test, type Locator, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { roomStore } from '@fluux/sdk/stores'
import { ROOM_JID } from '../apps/fluux/src/demo/constants'
import { bootDemo } from './harness/demoBoot'
import { syncEngineGeometry } from './harness/compositorSync'
import { setInteractionTyping } from './harness/messageInteraction'
import { activateChat } from './harness/scrollHarness'

// Safari on iPhone 18 Pro reports a 714 CSS px layout viewport and 384 visible px with its keyboard open.
const LAYOUT_HEIGHT = 714
const SHORT_VIEWPORT_HEIGHT = 384

// Playwright has no mobile soft keyboard. Supply its geometry to the browser API, not to the app's styles.
async function changeVisibleArea(page: Page, height: number, top: number, event = 'resize') {
  await page.evaluate(({ height, top, event }) => {
    const viewport = window.visualViewport!
    Object.defineProperties(viewport, {
      height: { configurable: true, value: height },
      offsetTop: { configurable: true, value: top },
    })
    viewport.dispatchEvent(new Event(event))
  }, { height, top, event })
}

const verticalBounds = (control: Locator) => control.evaluate(el => {
  const { top, bottom } = el.getBoundingClientRect()
  return { top: Math.round(top), bottom: Math.round(bottom) }
})

async function expectWithin(control: Locator, top: number, bottom: number) {
  await expect(control).toBeVisible()
  await expect.poll(async () => {
    const bounds = await verticalBounds(control)
    return bounds.top >= top && bounds.bottom <= bottom
  }).toBe(true)
}

test.describe('sign-in scrolling', () => {
  // Playwright mobile WebKit has no swipe or wheel action. Keep the phone viewport,
  // user agent and touch support but let WebKit deliver a real wheel scroll.
  test.use({ isMobile: false })

  // Mobile web overflow report: the form, not the document behind the keyboard, must scroll to Connect.
  test('keeps Connect reachable inside the shorter sign-in view', async ({ page }) => {
    await page.goto('/')
    const app = page.locator('#root')
    const form = page.locator('.login-surface')
    const address = page.locator('#jid')
    const connect = page.getByRole('button', { name: 'Connect', exact: true })
    await address.focus()
    await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, 0)
    await expect.poll(() => verticalBounds(app)).toEqual({ top: 0, bottom: SHORT_VIEWPORT_HEIGHT })
    expect((await verticalBounds(connect)).bottom).toBeGreaterThan(SHORT_VIEWPORT_HEIGHT)

    const scrollBefore = await form.evaluate(el => el.scrollTop)
    await page.mouse.move(201, 300)
    await page.mouse.wheel(0, LAYOUT_HEIGHT)
    await expect.poll(() => form.evaluate(el => el.scrollTop)).toBeGreaterThan(scrollBefore)
    await expectWithin(connect, 0, SHORT_VIEWPORT_HEIGHT)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)

    await address.blur()
    await changeVisibleArea(page, LAYOUT_HEIGHT, 0)
    await expect.poll(() => verticalBounds(app)).toEqual({ top: 0, bottom: LAYOUT_HEIGHT })
  })
})

// Mobile web overflow report: when Safari pans to the composer, keep both edges of the conversation in view.
test('follows keyboard resize and pan without losing the chat draft', async ({ page }) => {
  await bootDemo(page, '/demo.html?tutorial=false')
  await activateChat(page, 'emma@fluux.chat')
  const app = page.locator('#root')
  const editor = page.getByPlaceholder('Message Emma Wilson', { exact: true })
  const header = page.locator('header').filter({ has: page.getByRole('heading', { name: 'Emma Wilson', exact: true }) })
  const composer = page.locator('[data-conversation-tail] .composer-card')
  await editor.focus()
  const pan = LAYOUT_HEIGHT - SHORT_VIEWPORT_HEIGHT
  await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, pan)
  await expect.poll(() => verticalBounds(app)).toEqual({ top: pan, bottom: LAYOUT_HEIGHT })
  await expectWithin(header, pan, LAYOUT_HEIGHT)
  await expectWithin(composer, pan, LAYOUT_HEIGHT)
  await expect(editor).toBeFocused()

  // Dispatch scroll alone so a resize-only listener cannot pass the pan check.
  const movedTop = pan - 24
  const movedBottom = movedTop + SHORT_VIEWPORT_HEIGHT
  await changeVisibleArea(page, SHORT_VIEWPORT_HEIGHT, movedTop, 'scroll')
  await expect.poll(() => verticalBounds(app)).toEqual({ top: movedTop, bottom: movedBottom })
  await expectWithin(header, movedTop, movedBottom)
  await expectWithin(composer, movedTop, movedBottom)
  await expect(editor).toBeFocused()

  await page.keyboard.type('Can we sync at four?')
  await editor.blur()
  await changeVisibleArea(page, LAYOUT_HEIGHT, 0)
  await expect.poll(() => verticalBounds(app)).toEqual({ top: 0, bottom: LAYOUT_HEIGHT })
  await expect(editor).toHaveValue('Can we sync at four?')
})

// The chosen mobile-web behavior keeps the controls visible and scrolls the draft, in both editor types.
const TIGHT_VIEWPORT_HEIGHT = 286 // Safari measured this while editing a draft with the keyboard open.
const LONG_DRAFT = [
  'I have the files ready.', 'The first set is checked.', 'The second set is in review.',
  'I will update the notes.', 'The meeting moved to four.', 'We can review the examples.',
  'I will keep this as a draft.', 'See you this afternoon.',
]

async function typeLongDraft(page: Page, editor: Locator) {
  await editor.focus()
  for (const [index, line] of LONG_DRAFT.entries()) {
    if (index) await page.keyboard.press('Shift+Enter')
    await page.keyboard.insertText(line)
  }
  await expect.poll(() => readDraft(editor)).toBe(LONG_DRAFT.join('\n'))
}

const readDraft = (editor: Locator) => editor.evaluate(el => (el as HTMLTextAreaElement).value)
const messageSpace = (page: Page) => page.locator('[data-conversation-messages]').evaluate(el => {
  const style = getComputedStyle(el)
  return el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
})

for (const view of ['chat', 'room'] as const) {
  test(`keeps the ${view} header and controls visible when a long draft scrolls`, async ({ page }) => {
    await bootDemo(page, '/demo.html?tutorial=false')
    if (view === 'room') {
      await page.locator('[data-nav="rooms"]').click()
      await page.getByText('Team Chat', { exact: true }).first().click()
    } else {
      await activateChat(page, 'emma@fluux.chat')
    }
    const editor = page.locator(view === 'chat' ? 'textarea.message-input' : '.message-input[contenteditable="true"]')
    const composer = page.locator('[data-conversation-tail] .composer-card')
    const header = page.locator('[data-conversation-column] > header')
    const actions = [
      composer.getByRole('button', { name: 'Attach file' }),
      composer.getByRole('button', { name: 'Send' }),
      composer.locator('button').filter({ has: page.locator('svg.lucide-smile') }),
    ]
    const editorSize = () => editor.evaluate(el => ({
      height: el.clientHeight,
      content: el.scrollHeight,
      line: parseFloat(getComputedStyle(el).lineHeight),
      overflow: getComputedStyle(el).overflowY,
    }))
    const draftPosition = () => editor.evaluate(el => {
      const input = el as HTMLTextAreaElement
      const line = parseFloat(getComputedStyle(el).lineHeight)
      return {
        scroll: el.scrollTop,
        caret: input.selectionStart,
        firstLineVisible: el.scrollTop < line / 2,
        lastLineVisible: el.scrollTop + el.clientHeight > el.scrollHeight - line / 2,
        pageScroll: window.scrollY,
      }
    })
    const moveThroughDraft = async (direction: 'ArrowUp' | 'ArrowDown') => {
      for (const _ of LONG_DRAFT) await page.keyboard.press(direction)
    }
    await typeLongDraft(page, editor)
    await expect.poll(async () => {
      const { height, line } = await editorSize()
      return height / line
    }).toBe(LONG_DRAFT.length)

    const fullHeader = await verticalBounds(header)
    await changeVisibleArea(page, TIGHT_VIEWPORT_HEIGHT, 0)
    await expectWithin(composer, 0, TIGHT_VIEWPORT_HEIGHT)
    await expectWithin(header, 0, TIGHT_VIEWPORT_HEIGHT)
    const shortHeader = await verticalBounds(header)
    expect(shortHeader.bottom - shortHeader.top).toBe(fullHeader.bottom - fullHeader.top)
    for (const action of actions) await expectWithin(action, 0, TIGHT_VIEWPORT_HEIGHT)
    const scroller = page.locator('[data-message-list]')
    const unreadJump = page.locator('[data-jump-to-last-read]').getByRole('button')
    if (view === 'chat') {
      // Moving past the demo's unread divider exposes the shortcut without disturbing draft focus.
      await scroller.evaluate(el => el.scrollTo(0, el.scrollHeight))
      await expect(unreadJump).toBeVisible()
      await expect.poll(async () => {
        const pill = await verticalBounds(unreadJump)
        return pill.top >= shortHeader.bottom && pill.bottom <= (await verticalBounds(composer)).top
      }, { message: 'Unread history shortcut fits above the composer' }).toBe(true)
    }
    const short = await editorSize()
    expect(short).toMatchObject({ overflow: 'auto' })
    expect(short.height % short.line).toBe(0)
    expect(short.height).toBeLessThan(short.content)
    await expect(editor).toBeFocused()

    const expectFirstLine = () => expect.poll(async () => {
      const pos = await draftPosition()
      return pos.firstLineVisible && pos.caret <= LONG_DRAFT[0].length && pos.pageScroll === 0
    }, { message: 'The caret reaches the visible first draft line without scrolling the page' }).toBe(true)
    await moveThroughDraft('ArrowUp')
    await expectFirstLine()
    const firstScroll = (await draftPosition()).scroll

    await moveThroughDraft('ArrowDown')
    const lastLineStart = LONG_DRAFT.slice(0, -1).join('\n').length + 1
    await expect.poll(async () => {
      const pos = await draftPosition()
      return pos.lastLineVisible && pos.caret >= lastLineStart && pos.scroll > firstScroll && pos.pageScroll === 0
    }, { message: 'The editor scrolls down to the last draft line, not the page' }).toBe(true)
    const lastScroll = (await draftPosition()).scroll

    await moveThroughDraft('ArrowUp')
    await expectFirstLine()
    expect((await draftPosition()).scroll).toBeLessThan(lastScroll)
    await expect(editor).toBeFocused()
    for (const action of actions) await expectWithin(action, 0, TIGHT_VIEWPORT_HEIGHT)

    if (view === 'chat') {
      const marker = page.locator('[data-new-message-marker]')
      const dividerFits = async () => {
        if (await marker.count() !== 1) return false
        const bounds = await verticalBounds(marker)
        const list = await verticalBounds(scroller)
        return bounds.top >= list.top && bounds.bottom <= list.bottom
      }
      // A late typing notice must not take the space reserved for the unread divider.
      await setInteractionTyping(page, 'chat', 'one')
      await expect(editor).toBeFocused()
      await unreadJump.click()
      await expect.poll(dividerFits, { message: 'The full unread divider fits with the typing notice visible' }).toBe(true)
      await syncEngineGeometry(page)
      await expect.poll(dividerFits, { message: 'The full unread divider stays in view after the composer settles' }).toBe(true)
      await setInteractionTyping(page, 'chat', 'off')
    }

    await changeVisibleArea(page, LAYOUT_HEIGHT, 0)
    await expect.poll(async () => {
      const { height, line } = await editorSize()
      return height / line
    }).toBe(LONG_DRAFT.length)
    await expect.poll(() => readDraft(editor)).toBe(LONG_DRAFT.join('\n'))
  })
}

// The chosen browser layout must keep controls visible as a room notice arrives without a viewport resize.
test('makes room for an arriving poll without hiding composer actions', async ({ page }) => {
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.locator('[data-nav="rooms"]').click()
  await page.getByText('Team Chat', { exact: true }).first().click()
  const pollTitle = 'Sprint retrospective format?'
  const banner = page.getByRole('button', { name: `Tap to vote on ${pollTitle}` })
  await expect(banner).toBeVisible()
  await banner.locator('..').getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(banner).toBeHidden()

  const editor = page.locator('.message-input[contenteditable="true"]')
  const attach = page.locator('.composer-card').getByRole('button', { name: 'Attach file' })
  const draftHeight = () => editor.evaluate(el => el.clientHeight)
  await typeLongDraft(page, editor)
  await changeVisibleArea(page, TIGHT_VIEWPORT_HEIGHT, 0)
  await expectWithin(attach, 0, TIGHT_VIEWPORT_HEIGHT)
  await syncEngineGeometry(page)
  // Use up the leftover space above the footer so the poll cannot shrink the message area.
  const fixedHeight = TIGHT_VIEWPORT_HEIGHT - await messageSpace(page)
  await changeVisibleArea(page, fixedHeight, 0)
  await expect.poll(() => messageSpace(page)).toBe(0)
  await expectWithin(attach, 0, fixedHeight)
  await syncEngineGeometry(page)
  // Drain resize feedback from the height change before simulating a separate arrival.
  await syncEngineGeometry(page)
  const before = await draftHeight()
  await page.evaluate(({ roomJid, pollTitle }) => {
    const { __demoClient, __roomStore } = window as unknown as { __demoClient: DemoClient; __roomStore: typeof roomStore }
    const message = __roomStore.getState().messages.get(roomJid)?.find(row => row.poll?.title === pollTitle)
    if (!message) throw new Error('Demo poll was not loaded')
    __demoClient.emitSDK('room:message', {
      roomJid, isLiveArrival: true, incrementUnread: false,
      message: {
        type: 'groupchat', roomJid, id: `${message.id}-next`, from: message.from, nick: message.nick,
        body: message.body, isOutgoing: false, timestamp: new Date(), poll: message.poll,
        occupantId: undefined, stanzaId: undefined, originId: undefined,
      },
    })
  }, { roomJid: ROOM_JID, pollTitle })

  await expect(banner).toBeVisible()
  await expectWithin(attach, 0, fixedHeight)
  expect(await draftHeight()).toBeLessThan(before)

  const withPoll = await draftHeight()
  await setInteractionTyping(page, 'room', 'one')
  await expect.poll(draftHeight, { message: 'The room editor makes space for a late typing notice without a resize' }).toBeLessThan(withPoll)
  await expectWithin(page.locator('[data-typing-pill]'), 0, (await verticalBounds(editor)).top)
  await expectWithin(attach, 0, fixedHeight)
  await expect(editor).toBeFocused()
  expect(await readDraft(editor)).toBe(LONG_DRAFT.join('\n'))
})

// Native-layout compatibility: the web-only cap must not replace either native editor cap.
for (const os of ['ios', 'android'] as const) {
  test(`keeps the native ${os} composer at eight lines`, async ({ page }) => {
    await bootDemo(page, '/demo.html?tutorial=false')
    await page.evaluate(os => {
      const demo = window as unknown as { __setPlatformForTesting(host: { shell: 'mobile'; os: typeof os }): void }
      demo.__setPlatformForTesting({ shell: 'mobile', os })
    }, os)
    await activateChat(page, 'emma@fluux.chat')
    const editor = page.getByPlaceholder('Message Emma Wilson', { exact: true })
    await typeLongDraft(page, editor)
    await changeVisibleArea(page, TIGHT_VIEWPORT_HEIGHT, 0)
    await expect.poll(() => verticalBounds(page.locator('#root'))).toEqual({ top: 0, bottom: TIGHT_VIEWPORT_HEIGHT })
    await syncEngineGeometry(page)
    await syncEngineGeometry(page)
    const visibleLines = await editor.evaluate(el => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))
    expect(visibleLines).toBe(LONG_DRAFT.length)
    await expect(editor).toBeFocused()
  })
}
