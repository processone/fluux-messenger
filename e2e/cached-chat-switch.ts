import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { chatStore } from '@fluux/sdk/stores'
import { activationMs } from '../apps/fluux/src/demo/cachedRoomBudget'
import type { RoomOpenDetails } from '../apps/fluux/src/utils/roomOpenTiming'
import { benchmarkSwitches, installCounters, type ReadCounter } from './harness/cachedSwitch'
import { bootDemo } from './harness/demoBoot'
import { settle } from './harness/scrollHarness'

test.use({ viewport: { width: 1280, height: 800 } })

const account = 'you@fluux.chat'
const peers = ['bench0@fluux.chat', 'bench1@fluux.chat']
type Demo = Window & {
  __demoClient: DemoClient
  __chatStore: typeof chatStore
  __perf: { measureCachedChatSwitch(jid: string): Promise<RoomOpenDetails & { visibleMs: number }> }
  __cacheReads?: ReadCounter
}

async function prepareChats(page: Page, scattered: boolean) {
  await bootDemo(page, '/demo.html?tutorial=false&virt=1&perf=1&cachedChats=1#/messages/james%40fluux.chat')
  await page.evaluate(({ account, peers, scattered }) => {
    const { __demoClient: client, __chatStore: store } = window as unknown as Demo
    client.stopAnimation()
    const start = Date.now() - 620_000
    for (const [peer, id] of peers.entries()) {
      store.getState().addConversation({ id, name: id, type: 'chat', unreadCount: 0 })
      for (let i = 0; i < 600; i++) {
        const key = `bench-${peer}-${String(i).padStart(3, '0')}`
        // 197 is coprime to 600. Preserve unique IDs while spreading the
        // latest 100 across an interval much wider than the 150-row cap.
        const archive = scattered ? (197 * i) % 600 : i
        client.emitSDK('chat:message', {
          isLiveArrival: false,
          message: {
            type: 'chat', conversationId: id, from: i % 2 ? id : account, isOutgoing: i % 2 === 0,
            id: key, stanzaId: 'sid-' + key, originId: undefined, ownArchiveBy: account,
            ownArchiveId: `arch-${peer}-${String(archive).padStart(3, '0')}`,
            body: 'stress message ' + i, timestamp: new Date(start + i * 1000),
          },
        })
      }
    }
  }, { account, peers, scattered })

  // Wait for the scoped write queue. Opening a missing DB would create it.
  // waitForFunction treats the promise itself as truthy, even if it resolves to false.
  await expect.poll(() => page.evaluate(async ({ account, peers }) => {
    const name = 'fluux-message-cache:' + account
    if (!(await indexedDB.databases()).some(db => db.name === name)) return false
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      const index = db.transaction('messages-canonical').objectStore('messages-canonical').index('ownArchive')
      const counts = await Promise.all(peers.map(id => new Promise<number>((resolve, reject) => {
        const request = index.count(IDBKeyRange.bound([id, ''], [id, []]))
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })))
      if (!counts.every(n => n === 600)) return false

      // Same destination and archive key, but only one transaction reconciles
      // history. A concurrent marker lookup must remain visible separately.
      const demo = window as unknown as Demo
      const archive = { probes: 0, ranges: 0, exact: 0, unexpected: 0 }
      const counter: ReadCounter = { target: peers[0], pages: 0, requests: 0, bounded: false, archive }
      demo.__cacheReads = counter
      try {
        for (const stores of [['messages-canonical'], ['messages-canonical', 'archive-signals']]) {
          db.transaction(stores).objectStore('messages-canonical').index('ownArchive').getAll([peers[0], 'arch-0-000'])
        }
        if (archive.exact !== 1 || counter.standaloneArchiveReads !== 1 || counter.requests !== 2) {
          throw new Error('Chat read counter failed to isolate archive reconciliation')
        }
      } finally { delete demo.__cacheReads }
      return true
    } finally { db.close() }
  }, { account, peers }), { message: 'both conversations are cached', intervals: [250], timeout: 90_000 }).toBe(true)
  await page.evaluate(ids => {
    for (const id of ids) (window as unknown as Demo).__chatStore.getState().markAsRead(id)
  }, peers)
}

async function switchChat(page: Page, peer: number, scattered: boolean) {
  const target = peers[peer]
  const timing = await page.evaluate(async target => {
    const demo = window as unknown as Demo
    const resident = demo.__chatStore.getState().messages.get(target)?.length ?? 0
    const archive = { probes: 0, ranges: 0, exact: 0, unexpected: 0 }
    const counter = { target, pages: 0, requests: 0, bounded: false, archive }
    const unsubscribe = demo.__chatStore.subscribe(state => {
      if (state.activationPending && state.activationTarget === target) demo.__cacheReads = counter
      else delete demo.__cacheReads
    })
    try {
      const sample = await demo.__perf.measureCachedChatSwitch(target)
      return { ...sample, ...counter, resident }
    } finally {
      unsubscribe()
      delete demo.__cacheReads
    }
  }, target)
  await settle(page)
  const result = await page.evaluate(({ target, peer, scattered, account }) => {
    const state = (window as unknown as Demo).__chatStore.getState()
    const rows = state.messages.get(target) ?? []
    const list = document.querySelector<HTMLElement>(`[data-conversation-thread="${target}"] [data-message-list]`)!
    const latest = list.querySelector(`[data-message-id="bench-${peer}-599"]`)
    return {
      active: state.activeConversationId === target && !state.activationPending,
      fresh: rows.length === 100 && rows.every((row, i) => {
        const n = 500 + i
        const archive = scattered ? (197 * n) % 600 : n
        return row.id === `bench-${peer}-${n}` && row.body === 'stress message ' + n &&
          row.ownArchiveBy === account && row.ownArchiveId === `arch-${peer}-${String(archive).padStart(3, '0')}`
      }),
      latest: latest?.textContent?.includes('stress message 599') ?? false,
      gap: Math.abs(list.scrollHeight - list.scrollTop - list.clientHeight),
      rows: list.querySelectorAll('.message-row[data-message-id]').length,
      nodes: list.querySelectorAll('*').length,
    }
  }, { target, peer, scattered, account })
  return { ...timing, activationMs: activationMs(timing), ...result }
}

for (const shape of ['clustered', 'scattered'] as const) {
  test(`cached 1:1 activation with ${shape} archive IDs`, async ({ page, browserName, browser }, info) => {
    test.setTimeout(360_000)
    const scattered = shape === 'scattered'
    await installCounters(page)
    await prepareChats(page, scattered)
    await benchmarkSwitches({ page, browserName, browser }, info, shape,
      (page, peer) => switchChat(page, peer, scattered),
      (sample, reason) => {
        expect(sample.resident, reason).toBe(0)
        expect(sample.archive, reason).toEqual(scattered
          ? { probes: 0, ranges: 0, exact: 100, unexpected: 0 }
          : { probes: 1, ranges: 1, exact: 0, unexpected: 0 })
      })
  })
}
