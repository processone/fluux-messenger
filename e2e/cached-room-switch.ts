import { benchmarkSwitches, installCounters, type ReadCounter } from './harness/cachedSwitch'
import { expect, test, type Page } from '@playwright/test'
import type { roomStore } from '@fluux/sdk/stores'
import type { DemoClient } from '@fluux/sdk/demo'
import type { RoomOpenDetails } from '../apps/fluux/src/utils/roomOpenTiming'
import { activationMs } from '../apps/fluux/src/demo/cachedRoomBudget'
import { bootDemo } from './harness/demoBoot'
import { settle } from './harness/scrollHarness'

test.use({ viewport: { width: 1280, height: 800 } })

const rooms = ['stress-0@conference.fluux.chat', 'stress-1@conference.fluux.chat']
type Demo = Window & {
  __demoClient: DemoClient
  __roomStore: typeof roomStore
  __perf: { measureCachedSwitch(jid: string): Promise<RoomOpenDetails & { visibleMs: number }> }
  __cacheReads?: ReadCounter
}

async function prepareCache(page: Page) {
  await bootDemo(page, '/demo.html?tutorial=false&virt=1&perf=1&stress=rooms:2,messages:600,occupants:1000,msgStep:0')
  await page.evaluate(() => (window as unknown as Demo).__demoClient.stopAnimation())
  // waitForFunction treats the promise itself as truthy, even if it resolves to false.
  await expect.poll(() => page.evaluate(async jids => {
    const name = (await indexedDB.databases()).find(db => db.name?.startsWith('fluux-message-cache'))?.name
    if (!name || !(window as unknown as Demo).__perf) return false
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      const storeName = 'room-messages-canonical'
      const index = db.transaction(storeName).objectStore(storeName).index('roomJid')
      const counts = await Promise.all(jids.map(jid => new Promise<number>((resolve, reject) => {
        const request = index.count(jid)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })))
      if (!counts.every(count => count === 600)) return false

      const demo = window as unknown as Demo
      const counter = { target: jids[0], pages: 0, requests: 0, bounded: false }
      const assertRequests = (expected: number, message: string) => {
        if (counter.requests !== expected) throw new Error(`${message}: expected ${expected}, counted ${counter.requests}`)
      }
      demo.__cacheReads = counter
      try {
        const reads = db.transaction(storeName).objectStore(storeName)
        for (const jid of jids) {
          reads.index('roomCorrections').getKey([jid, ''])
          reads.index('identityKeys').getAllKeys(IDBKeyRange.only(`room\0${jid}\0stanzaId\0probe`))
          reads.index('roomJid').getKey(jid)
        }
        assertRequests(3, 'Room read counter failed to isolate the destination')

        // The same lookup can belong to indexing or activation. The room
        // index budget excludes the former, not all identity or unscoped reads.
        const key = `room\0${jids[0]}\0stanzaId\0sid-stress-0-0`
        const searchReads = db.transaction(['messages-canonical', storeName]).objectStore(storeName)
        searchReads.index('identityKeys').getAll(key)
        assertRequests(3, 'Room read counter included a search identity probe')
        reads.index('identityKeys').getAll(key)
        reads.index('ids').getAll('stress-0-0')
        assertRequests(5, 'Room read counter missed room-only identity or unscoped reads')
      } finally { delete demo.__cacheReads }

      // Nine edits per room keep the sparse correction index non-empty
      // without overlapping the 100-message page we will read.
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error ?? new Error('Incomplete correction fixture'))
        const store = tx.objectStore(storeName)
        for (const jid of jids) {
          const range = IDBKeyRange.bound([jid, 0], [jid, Number.MAX_SAFE_INTEGER])
          const oldest = store.index('room_timestamp').getAll(range, 9)
          oldest.onsuccess = () => {
            if (oldest.result.length !== 9) return tx.abort()
            for (const row of oldest.result) {
              store.put({ ...row, originalBody: row.body, body: 'older edit', isEdited: true, correctionArchiveId: row.stanzaId })
            }
          }
        }
      })
      return true
    } finally { db.close() }
  }, rooms), { message: 'both stress rooms are cached', intervals: [250], timeout: 90_000 }).toBe(true)
}

async function switchRoom(page: Page, room: number) {
  const jid = rooms[room]
  const timing = await page.evaluate(async target => {
    const demo = window as unknown as Demo
    // On software-rendered WebKit the first visible frame can trail cache
    // release by hundreds of ms. Background reconciliation in that interval
    // does not belong to the activation. Keep timing until visibility.
    const counter = { target, pages: 0, requests: 0, bounded: false }
    const unsubscribe = demo.__roomStore.subscribe(state => {
      if (state.activationPending && state.activationTarget === target) demo.__cacheReads = counter
      else delete demo.__cacheReads
    })
    try {
      const sample = await demo.__perf.measureCachedSwitch(target)
      const { pages, requests, bounded } = counter
      return { ...sample, pages, requests, bounded }
    } finally {
      unsubscribe()
      delete demo.__cacheReads
    }
  }, jid)
  await settle(page)
  const result = await page.evaluate(({ jid, room }) => {
    const state = (window as unknown as Demo).__roomStore.getState()
    const rows = state.messages.get(jid) ?? []
    const list = document.querySelector<HTMLElement>(`[data-conversation-thread="${jid}"] [data-message-list]`)!
    const latest = list.querySelector(`[data-message-id="stress-${room}-599"]`)
    return {
      active: state.activeRoomJid === jid && !state.activationPending,
      fresh: rows.length === 100 && rows.every((row, i) =>
        row.id === `stress-${room}-${500 + i}` && row.body === `stress message ${500 + i}`),
      latest: latest?.textContent?.includes('stress message 599') ?? false,
      gap: Math.abs(list.scrollHeight - list.scrollTop - list.clientHeight),
      rows: list.querySelectorAll('.message-row[data-message-id]').length,
      nodes: list.querySelectorAll('*').length,
    }
  }, { jid, room })
  return { ...timing, activationMs: activationMs(timing), ...result }
}

test('cached room activation stays bounded and shows the latest page', async ({ page, browserName, browser }, info) => {
  test.setTimeout(360_000)
  await installCounters(page)
  await prepareCache(page)
  await benchmarkSwitches({ page, browserName, browser }, info, 'room', switchRoom, (sample, reason) => {
    expect(sample.requests, reason).toBeLessThanOrEqual(8)
    expect(sample.initialRows, reason).toBeLessThanOrEqual(16)
    expect(sample.rows, reason).toBeLessThanOrEqual(32)
    expect(sample.nodes, reason).toBeLessThanOrEqual(650)
  })
})
