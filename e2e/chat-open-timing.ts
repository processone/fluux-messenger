import { expect, test, type Page } from '@playwright/test'
import type { chatStore } from '@fluux/sdk/stores'
import { bootDemo } from './harness/demoBoot'

const ava = ['ava@fluux.chat', 'Ava Martinez'] as const
const emma = ['emma@fluux.chat', 'Emma Wilson'] as const
const james = ['james@fluux.chat', 'James Chen'] as const
const prefix = '[ChatOpenTiming] '

declare global {
  interface Window {
    __demoClient?: { stopAnimation(): void }
    __chatStore?: typeof chatStore
  }
}

type Timing = {
  session: string
  open: number
  chat: number
  entry: string
  pinned: boolean
  clickTimeMs: number
  outcome: string
  headerMs: number | null
  firstContentMs: number | null
  cacheMs: number | null
  readContextMs: number | null
  archiveProviderMs: number | null
  archivePending: boolean
  activationMs: number | null
  firstResidentMs: number | null
  renderMs: number | null
}

const row = (page: Page, id: string) => page.getByRole('complementary').locator(`[data-conv-id="${id}"]`)

async function boot(page: Page) {
  const lines: string[] = []
  page.on('console', message => {
    const text = message.text()
    if (text.startsWith(prefix)) lines.push(text.slice(prefix.length))
  })
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, '/demo.html?tutorial=false&chatOpenTiming=1')
  await page.evaluate(() => {
    if (!window.__demoClient) throw new Error('Demo client is unavailable')
    window.__demoClient.stopAnimation()
  })
  await page.evaluate(id => { window.location.hash = `/messages/${encodeURIComponent(id)}` }, emma[0])
  await expect(page.getByRole('main').getByRole('heading', { name: emma[1], exact: true })).toBeVisible()
  for (const [id] of [ava, james]) {
    await row(page, id).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin chat', exact: true }).click()
  }
  return lines
}

async function open(page: Page, [id, name]: readonly [string, string], source = 'sidebar') {
  const pin = source === 'pin-bar' ? page.getByTestId('pinned-chips').locator(`[data-pin-jid="${id}"]`) : row(page, id)
  await pin.click()
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { name, exact: true })).toBeVisible()
  await expect(main.locator('.message-hover-surface').first()).toBeVisible()
}

test('reports visible direct chat opens with only a session-local label and timings', async ({ page, browser }) => {
  // FLM-1708: compare pinned and ordinary sidebar opens without logging names or message contents.
  const lines = await boot(page)
  await open(page, ava)
  await open(page, james, 'pin-bar')
  await open(page, emma)
  await expect.poll(() => lines.length).toBe(3)
  const logs = lines.map(line => JSON.parse(line) as Timing)
  expect(logs.map(record => [record.open, record.chat, record.entry, record.pinned, record.outcome])).toEqual([
    [1, 1, 'sidebar', true, 'shown'], [2, 2, 'pin-bar', true, 'shown'], [3, 3, 'sidebar', false, 'shown'],
  ])
  for (const log of logs) {
    expect(log).toEqual({
      session: logs[0].session, open: expect.any(Number), chat: expect.any(Number), entry: expect.any(String),
      pinned: expect.any(Boolean), clickTimeMs: expect.any(Number), outcome: 'shown', headerMs: expect.any(Number),
      firstContentMs: expect.any(Number), cacheMs: expect.any(Number), renderMs: expect.any(Number),
      readContextMs: null, archiveProviderMs: null, archivePending: false,
      activationMs: expect.any(Number), firstResidentMs: log.activationMs,
    })
    expect(log.session).toMatch(/^[a-f0-9-]{36}$/)
    expect(log.headerMs!).toBeGreaterThanOrEqual(0)
    expect(log.firstContentMs!).toBeGreaterThanOrEqual(log.headerMs!)
    expect(log.renderMs!).toBeLessThanOrEqual(log.firstContentMs!)
    expect(log.cacheMs!).toBeGreaterThanOrEqual(0)
  }

  const next = await browser.newPage()
  try {
    const nextLines = await boot(next)
    await open(next, james)
    await expect.poll(() => nextLines.length).toBe(1)
    const newSession = JSON.parse(nextLines[0]) as Timing
    expect(newSession.chat).toBe(1)
    expect(newSession.session).not.toBe(logs[0].session)
  } finally {
    await next.close()
  }
})

test('does not assign late stages from a superseded open to the newer pin', async ({ page }) => {
  // Dev timing decision: two pins need independent records even when one cache read outlives its open.
  const lines = await boot(page)
  const hold = await page.evaluateHandle(ids => {
    const store = window.__chatStore
    if (!store) throw new Error('Demo chat store is unavailable')
    const { loadMessagesFromCache, activateConversation } = store.getState()
    const waits = new Map<string, { gate: Promise<void>; release: () => void }>()
    const opens = new Map<string, Promise<void>[]>()
    for (const id of ids) {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      waits.set(id, { gate, release })
    }
    store.setState({
      loadMessagesFromCache: async (target, options) => {
        await waits.get(target)?.gate
        return loadMessagesFromCache(target, options)
      },
      activateConversation: target => {
        const opening = activateConversation(target)
        if (target && waits.has(target)) opens.set(target, [...(opens.get(target) ?? []), opening])
        return opening
      },
    })
    return {
      async release(id: string) {
        waits.get(id)?.release()
        await Promise.all(opens.get(id) ?? [])
      },
      async restore() {
        store.setState({ loadMessagesFromCache, activateConversation })
        for (const wait of waits.values()) wait.release()
        await Promise.all([...opens.values()].flat())
      },
    }
  }, [james[0], ava[0]])
  const pending = () => page.evaluate(() => window.__chatStore?.getState().activationTarget)
  try {
    await row(page, james[0]).click()
    await expect.poll(pending).toBe(james[0])
    await expect(page.getByRole('main').getByRole('heading', { name: james[1], exact: true })).toBeVisible()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await row(page, james[0]).click()
    await row(page, ava[0]).click()
    await expect.poll(pending).toBe(ava[0])
    await hold.evaluate((value, id) => value.release(id), james[0])
    await expect.poll(pending).toBe(ava[0])
    await hold.evaluate((value, id) => value.release(id), ava[0])
    await expect(page.getByRole('main').getByRole('heading', { name: ava[1], exact: true })).toBeVisible()
    await expect.poll(() => lines.length).toBe(2)
    const [old, latest] = lines.map(line => JSON.parse(line) as Timing)
    expect(old).toMatchObject({ open: 1, chat: 1, outcome: 'superseded', headerMs: expect.any(Number), firstContentMs: null, renderMs: null })
    expect(latest).toMatchObject({ open: 2, chat: 2, outcome: 'shown', cacheMs: expect.any(Number) })
    expect(latest.cacheMs!).toBeGreaterThanOrEqual(0)
  } finally {
    await hold.evaluate(value => value.restore())
    await hold.dispose()
  }
})

test('waits for a message bubble and does not charge post-activation data to rendering', async ({ page }) => {
  // Dev timing decision: neither a visible unread divider nor a cache fill counts as rendering a message.
  const lines = await boot(page)
  const hidden = await page.addStyleTag({ content: '[data-message-list] .message-hover-surface { display: none; }' })
  const cache = await page.evaluateHandle(id => {
    const store = window.__chatStore
    if (!store) throw new Error('Demo chat store is unavailable')
    const { messages, loadMessagesFromCache, loadMessagesAroundFromCache } = store.getState()
    // Demo boot seeds rows in memory too; blocking reads alone does not make this a cold open.
    const residentMessages = new Map(messages)
    residentMessages.delete(id)
    store.setState({
      messages: residentMessages,
      loadMessagesFromCache: (target, options) => target === id ? Promise.resolve([]) : loadMessagesFromCache(target, options),
      loadMessagesAroundFromCache: (target, row, options, signal) => target === id
        ? Promise.resolve([]) : loadMessagesAroundFromCache(target, row, options, signal),
    })
    return {
      async showUnreadDivider() {
        const rows = await loadMessagesFromCache(id, { limit: 100 })
        const marker = rows.at(-1)!
        const firstNewMessageMarkers = new Map(store.getState().firstNewMessageMarkers).set(id, { id: marker.id })
        store.setState({ firstNewMessageMarkers })
      },
      restore() { store.setState({ loadMessagesFromCache, loadMessagesAroundFromCache }) },
    }
  }, ava[0])
  try {
    await row(page, ava[0]).click()
    const main = page.getByRole('main')
    await expect(main.getByRole('heading', { name: ava[1], exact: true })).toBeVisible()
    await expect(main.locator('.message-hover-surface')).toHaveCount(0)
    await cache.evaluate(value => value.showUnreadDivider())
    await expect(main.locator('[data-new-message-marker]')).toBeInViewport()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(lines).toHaveLength(0)
    await hidden.evaluate(node => { node.parentNode?.removeChild(node) })
    await expect.poll(() => lines.length).toBe(1)
    const log = JSON.parse(lines[0]) as Timing
    expect(log).toMatchObject({ outcome: 'shown', renderMs: null })
    expect(log.firstResidentMs!).toBeGreaterThan(log.activationMs!)
    expect(log.firstContentMs!).toBeGreaterThanOrEqual(log.firstResidentMs!)
  } finally {
    await hidden.evaluate(node => { node.parentNode?.removeChild(node) })
    await hidden.dispose()
    await cache.evaluate(value => value.restore())
    await cache.dispose()
  }
})
