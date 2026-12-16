import { test, expect, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { loadDemo, activateChat } from './harness/scrollHarness'

/**
 * Only the last row of a run of messages from one sender carries `message-group-end` (the extra
 * bottom padding). When a message arrives, the row that used to be last must lose it at once.
 *
 * This runs in the browser, not in vitest, because the bug only exists in the compiled app:
 * the derived group array is extended in place, MessageRowContent is memoized, and React
 * Compiler caches `renderMessage` in ChatView. Vitest does not run the compiler.
 */
const JID = 'emma@fluux.chat'

async function arrive(page: Page, id: string) {
  await page.evaluate(({ id, jid }) => {
    const demo = window as unknown as { __demoClient: DemoClient }
    demo.__demoClient.emitSDK('chat:message', {
      message: {
        id, stanzaId: undefined, originId: undefined, from: jid, type: 'chat', conversationId: jid,
        body: `Group end ${id}`, timestamp: new Date(), isOutgoing: false,
      },
      isLiveArrival: true,
    })
  }, { id, jid: JID })
  await expect(page.locator(`[data-message-id="${id}"][data-message-body]`)).toBeVisible()
}

/** Ids of the mounted rows that currently carry the group-end class, in document order. */
async function groupEndIds(page: Page, ids: string[]): Promise<string[]> {
  return page.evaluate((ids) => ids.filter((id) => {
    const bubble = document.querySelector(`[data-message-id="${CSS.escape(id)}"][data-message-body]`)
    return bubble?.classList.contains('message-group-end') ?? false
  }), ids)
}

test('a direct chat keeps group-end padding on the newest row only as messages arrive', async ({ page }) => {
  await loadDemo(page)
  await page.evaluate(() => (window as unknown as { __demoClient: DemoClient }).__demoClient.stopAnimation())
  await activateChat(page, JID)

  const ids: string[] = []
  for (const n of [1, 2, 3, 4]) {
    const id = `group-end-${n}`
    ids.push(id)
    await arrive(page, id)
    // Re-render settles within a frame or two; poll rather than sleep.
    await expect.poll(() => groupEndIds(page, ids), { message: `after arrival ${n}` }).toEqual([id])
  }
})
