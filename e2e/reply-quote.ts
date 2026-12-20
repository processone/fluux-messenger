import { test, expect, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { useSettingsStore } from '../apps/fluux/src/stores/settingsStore'
import { bootDemo } from './harness/demoBoot'

const teamRoom = 'team@conference.fluux.chat'
const replyId = 'morning-shift-reply'
const replyBody = 'Thanks, that covers the morning.'
const fallbackBody = 'I can take the morning shift.'

async function deliverReplyToUnavailableOccupant(page: Page, nick: string) {
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(({ roomJid, id, body, nick, fallbackBody }) => {
    const { __demoClient: demo } = window as unknown as { __demoClient: DemoClient }
    demo.stopAnimation()
    demo.emitSDK('room:message', {
      roomJid,
      message: {
        id, type: 'groupchat', roomJid, nick: 'Bob', from: `${roomJid}/Bob`,
        stanzaId: undefined, originId: undefined, occupantId: undefined, isOutgoing: false, timestamp: new Date(), body,
        replyTo: { id: 'alice-plan', to: `${roomJid}/${nick}`, fallbackBody },
      },
      isLiveArrival: true,
      incrementUnread: false,
    })
  }, { roomJid: teamRoom, id: replyId, body: replyBody, nick, fallbackBody })
  return page.locator(`[data-message-id="${replyId}"][data-message-body]`).locator('.reply-quote-card')
}

test('room search preserves the full nickname when the quoted original is unavailable', async ({ page }) => {
  const quote = await deliverReplyToUnavailableOccupant(page, 'Alice/Work')
  // The local search observes a committed index, not the live room store.
  await expect.poll(() => page.evaluate(async ({ roomJid, id }) => {
    const name = 'fluux-search-index'
    if (!(await indexedDB.databases()).some(db => db.name === name)) return false
    return new Promise<boolean>((resolve, reject) => {
      const open = indexedDB.open(name)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        if (!db.objectStoreNames.contains('search-docs')) {
          db.close()
          resolve(false)
          return
        }
        const tx = db.transaction('search-docs', 'readonly')
        const docs = tx.objectStore('search-docs').index('conversationId').getAll(roomJid)
        tx.oncomplete = () => { db.close(); resolve(docs.result.some(doc => doc.messageId === id)) }
        tx.onabort = () => { db.close(); reject(tx.error) }
      }
    })
  }, { roomJid: teamRoom, id: replyId }), { timeout: 30_000 }).toBe(true)
  await page.locator('[data-nav="search"]').click()
  await page.getByPlaceholder('Search messages…', { exact: true }).fill('covers the morning')
  await page.locator('[data-search-result-id]').filter({ hasText: replyBody }).click({ timeout: 15_000 })
  await expect(page.getByText('You are viewing a search result preview', { exact: true })).toBeVisible()
  await expect(quote).toHaveAccessibleName(`Alice/Work ${fallbackBody}`)
})

test('a long unavailable room quote author wraps within the preview at narrow width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const nick = 'NorthAmericaOperationsCoverageCoordinatorPrimaryEscalation/Work'
  const quote = await deliverReplyToUnavailableOccupant(page, nick)
  await page.evaluate(jid => { location.hash = `#/rooms/${encodeURIComponent(jid)}` }, teamRoom)
  const author = quote.getByText(nick, { exact: true })
  await expect(author).toBeVisible()
  await page.evaluate(async () => { await document.fonts.ready })
  const { contained, lineCount } = await author.evaluate(element => {
    const card = element.closest('.reply-quote-card')!.getBoundingClientRect()
    const range = document.createRange()
    range.selectNodeContents(element)
    const lines = [...range.getClientRects()].filter(rect => rect.width > 0)
    return {
      contained: lines.every(line => line.left >= card.left - 1 && line.right <= card.right + 1),
      lineCount: new Set(lines.map(line => line.top)).size,
    }
  })
  expect(contained, 'all nickname glyphs stay inside the quote card').toBe(true)
  expect(lineCount, 'the full nickname wraps instead of overflowing').toBeGreaterThan(1)
})

for (const width of [390, 820]) {
  for (const kind of ['chat', 'room'] as const) {
    for (const theme of ['light', 'dark'] as const) {
      for (const direction of ['ltr', 'rtl'] as const) {
        test(`${kind} ${theme} ${direction} at ${width}px: long reply quotes fit their bubbles`, async ({ page }) => {
          await page.setViewportSize({ width, height: 844 })
          await bootDemo(page, '/demo.html?tutorial=false')
          await page.evaluate(({ kind, theme, direction }) => {
            const demo = window as unknown as {
              __demoClient: DemoClient
              __settingsStore: typeof useSettingsStore
            }
            demo.__demoClient.stopAnimation()
            demo.__settingsStore.getState().setThemeMode(theme)
            document.documentElement.dir = direction
            const jid = kind === 'chat' ? 'emma@fluux.chat' : 'team@conference.fluux.chat'
            for (const isOutgoing of [false, true]) {
              const id = `quote-overflow-${isOutgoing ? 'own' : 'other'}`
              const message = {
                id, stanzaId: undefined, originId: undefined,
                from: kind === 'chat' ? jid : `${jid}/Adrien`,
                timestamp: new Date(), isOutgoing,
                body: 'This reply stays inside its message bubble.',
                replyTo: {
                  id: `missing-original-${id}`, to: kind === 'chat' ? jid : `${jid}/Adrien`,
                  fallbackBody: `A long URL:\nhttps://example.invalid/${'unbroken'.repeat(80)}\nMore quoted context.`,
                },
              }
              if (kind === 'chat') {
                demo.__demoClient.emitSDK('chat:message', {
                  message: { ...message, type: 'chat', conversationId: jid }, isLiveArrival: true,
                })
              } else {
                demo.__demoClient.emitSDK('room:message', {
                  roomJid: jid,
                  message: { ...message, type: 'groupchat', roomJid: jid, nick: isOutgoing ? 'Mickael' : 'Adrien', occupantId: undefined },
                  isLiveArrival: true, incrementUnread: false,
                })
              }
            }
            location.hash = `#/${kind === 'chat' ? 'messages' : 'rooms'}/${encodeURIComponent(jid)}`
          }, { kind, theme, direction })

          for (const owner of ['other', 'own']) {
            const row = page.locator(`[data-message-id="quote-overflow-${owner}"][data-message-body]`)
            const quote = row.locator('.reply-quote-card')
            await expect(quote).toBeVisible({ timeout: 30_000 })
            await expect.poll(() => quote.evaluate(card => {
              const bubble = card.closest('[data-msg-chrome]')!.getBoundingClientRect()
              const rect = card.getBoundingClientRect()
              const preview = card.querySelector<HTMLElement>('.reply-quote-preview')!
              return {
                contained: rect.left >= bubble.left - 1 && rect.right <= bubble.right + 1,
                textFits: preview.scrollWidth <= preview.clientWidth + 1,
                heightBounded: preview.getBoundingClientRect().height <= 64,
              }
            })).toEqual({ contained: true, textFits: true, heightBounded: true })
          }
        })
      }
    }
  }
}
