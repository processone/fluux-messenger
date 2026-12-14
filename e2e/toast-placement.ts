/**
 * In-app notices sit at the top end, under the conversation header, so they never
 * cover the composer the user is typing in, and never take the draft or focus
 * (FLM-228). jsdom has no layout, so the overlap can only be checked on real boxes.
 */
import { test, expect } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import type { useToastStore } from '../apps/fluux/src/stores/toastStore'

const DEMO_URL = '/demo.html?tutorial=false'
const WIDTHS = [1400, 700, 390]
/** 600 is a normal short window; 380 leaves little room above an 8-line draft. */
const HEIGHTS = [600, 380]
const VIEWS = ['chat', 'room'] as const
const DRAFT = Array.from({ length: 8 }, (_, i) => `Draft line ${i + 1} that the notice must not hide`).join('\n')
const NOTICES = [
  ['info', 'Mia Thompson: Just the regression test pass — James is running it now. We should be good to ship on schedule'],
  ['error', 'Message not sent: the server took too long to answer. Check your connection and try again in a moment, then resend it'],
  ['success', 'Copied'],
] as const

for (const view of VIEWS) {
  for (const width of WIDTHS) {
    for (const height of HEIGHTS) {
      test(`${view}: notice stays clear of the composer at ${width}x${height}`, async ({ page }) => {
        await page.setViewportSize({ width, height })
        await bootDemo(page, DEMO_URL)

        const title = view === 'chat' ? 'Emma Wilson' : 'Team Chat'
        if (view === 'room') await page.locator('[data-nav="rooms"]').click()
        const name = page.getByText(title, { exact: true })
        await name.first().click()

        // The outgoing composer can stay visible while the selected conversation loads.
        const titleHeader = page.locator('header').filter({ has: name })
        const conversation = page.locator('main').filter({ has: titleHeader })
        const composer = conversation.locator(view === 'chat'
          ? 'textarea.message-input'
          : '.message-input[contenteditable="true"]')
        await composer.waitFor({ state: 'visible', timeout: 30_000 })
        await composer.focus()
        for (const [i, line] of DRAFT.split('\n').entries()) {
          if (i > 0) await page.keyboard.press('Shift+Enter')
          await page.keyboard.insertText(line)
        }
        // Both editors expose value; the room editor's rendered DOM splits lines into nodes.
        const readDraft = () => composer.evaluate(el => 'value' in el ? el.value : undefined)
        expect(await readDraft(), 'full draft before notices').toBe(DRAFT)

        await page.evaluate(notices => {
          const demo = window as unknown as {
            __demoClient: { stopAnimation: () => void }
            __toastStore: typeof useToastStore
          }
          // A scripted arrival can evict an entering notice and cancel its animation.
          demo.__demoClient.stopAnimation()
          const { toasts, removeToast, addToast } = demo.__toastStore.getState()
          for (const { id } of toasts) removeToast(id)
          for (const [type, message] of notices) addToast(type, message, 0)
        }, NOTICES)
        const stack = page.locator('[data-toast-stack]')
        await expect(stack.getByRole('status')).toHaveText(NOTICES.map(([, message]) => message))
        await stack.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)))

        expect(await readDraft(), 'full draft after notices').toBe(DRAFT)
        await expect(composer).toBeFocused()

        // The stack is under the header and never reaches the composer (it may be empty).
        const s = (await stack.boundingBox())!
        const c = (await composer.boundingBox())!
        const h = (await conversation.locator(titleHeader).boundingBox())!
        expect(s.y).toBeGreaterThanOrEqual(h.y + h.height)
        // An empty stack (no room left above the composer) covers nothing.
        if (s.height > 0) expect(s.y + s.height).toBeLessThanOrEqual(c.y)

        // Opening Find while notices are shown keeps the stack under the Find bar.
        await page.keyboard.press('ControlOrMeta+f')
        const find = page.locator('[data-find-on-page-bar]')
        await find.waitFor({ state: 'visible' })
        await expect.poll(async () => {
          const f = (await find.boundingBox())!
          const st = (await stack.boundingBox())!
          const c2 = (await composer.boundingBox())!
          return st.y >= f.y + f.height && (st.height === 0 || st.y + st.height <= c2.y)
        }).toBe(true)
      })
    }
  }
}
