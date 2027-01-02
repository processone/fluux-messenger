import { expect, test, type Page } from '@playwright/test'
import type { connectionStore, roomStore } from '@fluux/sdk/stores'
import type { useRoomRetryStore } from '../apps/fluux/src/stores/roomRetryStore'
import { loadDemo, navigateToStressRoom } from './harness/scrollHarness'

// Text an interrupted encrypted room send kept for a checked retry. Long enough to need more
// than two lines at a laptop width, so opening it is measurable at both supported widths.
const KEPT = 'Kept for a checked retry: the budget draft moves to Thursday, the venue needs the signed form back '
  + 'by noon, the supplier asked us to confirm the delivery window before the end of the week, the caterer '
  + 'wants the final head count and any dietary needs by Wednesday evening, and the printer can only hold '
  + 'the Friday slot if the artwork arrives before lunch on Tuesday, so please check the proofs tonight and '
  + 'reply in the room with any corrections to the seating plan, the name badges or the printed agenda.'

type RetryWindow = Window & {
  __roomStore: typeof roomStore
  __connectionStore: typeof connectionStore
  __roomRetryStore: typeof useRoomRetryStore
  __setDemoStorageScope: (jid: string | null) => string | null
}

interface Reading {
  lines: number
  clipped: boolean
  listHeight: number
  listMaxHeight: number
}

async function readKeptText(page: Page): Promise<Reading> {
  return page.getByRole('region', { name: 'Delivery unconfirmed' }).evaluate(notice => {
    const text = notice.querySelector('li bdi') as HTMLElement
    const list = notice.querySelector('ul') as HTMLElement
    const lineHeight = parseFloat(getComputedStyle(text).lineHeight)
    return {
      lines: Math.round(text.getBoundingClientRect().height / lineHeight),
      clipped: text.scrollHeight > text.clientHeight + 1,
      listHeight: list.getBoundingClientRect().height,
      listMaxHeight: parseFloat(getComputedStyle(list).maxHeight),
    }
  })
}

// Review of the room retry notice: the kept text reads as a two-line preview, and its own button
// opens the whole text inside the notice, at a laptop width and at the narrowest supported width.
for (const size of [{ width: 1440, height: 900 }, { width: 360, height: 800 }]) {
  test(`kept room text shows two lines until its button opens it at ${size.width} px`, async ({ page }) => {
    await page.setViewportSize(size)
    await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
    await loadDemo(page)
    // The demo keeps no account storage by default, and a room only shows text kept for its account.
    const account = await page.evaluate(() => {
      const scope = window as unknown as RetryWindow
      return scope.__setDemoStorageScope(scope.__connectionStore.getState().jid)
    })
    expect(account).toBeTruthy()
    await navigateToStressRoom(page)
    await page.evaluate(({ account, body }) => {
      const scope = window as unknown as RetryWindow
      const room = scope.__roomStore.getState().activeRoomJid
      if (!room) throw new Error('No room to keep the text for')
      scope.__roomRetryStore.getState().add(account, room, { id: 'e2e-kept-text', body })
    }, { account: account!, body: KEPT })

    const preview = page.getByRole('region', { name: 'Delivery unconfirmed' }).getByRole('button', { name: /^Kept for a checked retry/ })
    await expect(preview).toHaveAttribute('aria-expanded', 'false')
    const collapsed = await readKeptText(page)
    expect(collapsed).toMatchObject({ lines: 2, clipped: true })

    await preview.click()
    await expect(preview).toHaveAttribute('aria-expanded', 'true')
    const opened = await readKeptText(page)
    expect(opened.clipped).toBe(false)
    expect(opened.lines).toBeGreaterThan(2)
    expect(opened.listHeight).toBeLessThanOrEqual(opened.listMaxHeight + 1)

    await preview.click()
    await expect(preview).toHaveAttribute('aria-expanded', 'false')
    expect(await readKeptText(page)).toMatchObject({ lines: 2, clipped: true })
  })
}
