import { expect, test, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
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
    const readDraft = () => editor.evaluate(el => (el as HTMLTextAreaElement).value)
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
    const scrollTop = () => editor.evaluate(el => el.scrollTop)
    await editor.focus()
    for (const [index, line] of LONG_DRAFT.entries()) {
      if (index) await page.keyboard.press('Shift+Enter')
      await page.keyboard.insertText(line)
    }
    await expect.poll(readDraft).toBe(LONG_DRAFT.join('\n'))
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
    const short = await editorSize()
    expect(short).toMatchObject({ overflow: 'auto' })
    expect(short.height % short.line).toBe(0)
    expect(short.height).toBeLessThan(short.content)
    const remaining = await page.locator('[data-conversation-messages]').evaluate(el => {
      const style = getComputedStyle(el)
      return el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    })
    expect(remaining).toBeLessThan(short.line)
    await expect(editor).toBeFocused()

    for (const _ of LONG_DRAFT) await page.keyboard.press('ArrowUp')
    await expect.poll(scrollTop).toBe(0)
    for (const _ of LONG_DRAFT) await page.keyboard.press('ArrowDown')
    await expect.poll(scrollTop).toBeGreaterThan(0)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)

    await changeVisibleArea(page, LAYOUT_HEIGHT, 0)
    await expect.poll(async () => {
      const { height, line } = await editorSize()
      return height / line
    }).toBe(LONG_DRAFT.length)
    await expect.poll(readDraft).toBe(LONG_DRAFT.join('\n'))
  })
}
