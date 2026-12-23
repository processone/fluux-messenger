import { appendFile, writeFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import type { roomStore } from '@fluux/sdk/stores'
import type { DemoClient } from '@fluux/sdk/demo'
import type { RoomOpenDetails } from '../apps/fluux/src/utils/roomOpenTiming'
import { activationMs, BUDGET_MS, percentiles, SAMPLE_COUNT, timingBudget, timingWarnings } from '../apps/fluux/src/demo/cachedRoomBudget'
import { bootDemo } from './harness/demoBoot'
import { settle } from './harness/scrollHarness'

test.use({ viewport: { width: 1280, height: 800 } })

const rooms = ['stress-0@conference.fluux.chat', 'stress-1@conference.fluux.chat']
const warmups = 6
type Demo = Window & {
  __demoClient: DemoClient
  __roomStore: typeof roomStore
  __perf: { measureCachedSwitch(jid: string): Promise<RoomOpenDetails & { visibleMs: number }> }
  __roomReads?: { target: string; pages: number; requests: number; bounded: boolean }
}

// Count actual requests, including a fallback to the timestamp cursor. Start
// before boot because idb can retain wrapped methods. Only count timed opens.
async function installCounters(page: Page) {
  await page.addInitScript(() => {
    // The store is shared across rooms. Count unscoped reads conservatively,
    // but exclude write transactions and queries known to target another room.
    function targetsRoom(index: IDBIndex, arg: unknown, target: string) {
      if (index.objectStore.transaction.mode !== 'readonly') return false
      const query = arg && typeof arg === 'object' && 'query' in arg ? arg.query : arg
      const owner = (key: unknown) => {
        if (Array.isArray(key)) return key[0]
        if (typeof key !== 'string') return undefined
        if (index.name === 'identityKeys') return key.startsWith('room\0') ? key.split('\0')[1] : undefined
        if (index.name === 'roomJid' || index.name === 'uncoveredRoom') return key
      }
      const lower = owner(query instanceof IDBKeyRange ? query.lower : query)
      const upper = query instanceof IDBKeyRange ? owner(query.upper) : lower
      return !lower || lower !== upper || lower === target
    }
    for (const method of ['get', 'getKey', 'getAll', 'getAllKeys', 'openCursor', 'openKeyCursor'] as const) {
      const original = IDBIndex.prototype[method]
      Object.defineProperty(IDBIndex.prototype, method, {
        configurable: true, writable: true,
        value(this: IDBIndex, ...args: unknown[]) {
          const reads = (window as unknown as Demo).__roomReads
          if (reads && this.objectStore.name === 'room-messages-canonical' && targetsRoom(this, args[0], reads.target)) {
            reads.requests++
            if (this.name === 'room_timestamp') {
              reads.pages++
              const options = args[0] as { direction?: string; count?: number } | undefined
              reads.bounded = method === 'getAll'
                ? options?.direction === 'prev' && options.count === 101
                : method === 'openCursor' && args[1] === 'prev' && !('getAllRecords' in IDBIndex.prototype)
            }
          }
          return Reflect.apply(original, this, args)
        },
      })
    }
  })
}

async function prepareCache(page: Page) {
  await bootDemo(page, '/demo.html?tutorial=false&virt=1&perf=1&stress=rooms:2,messages:600,occupants:1000,msgStep:0')
  await page.evaluate(() => (window as unknown as Demo).__demoClient.stopAnimation())
  // Stress seeding finishes before its asynchronous persistence queue.
  await page.waitForFunction(async jids => {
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

      // Exercise the counter before measuring. Background lookups can overlap
      // the first timed switch, including identity ranges from a different room.
      const demo = window as unknown as Demo
      demo.__roomReads = { target: jids[0], pages: 0, requests: 0, bounded: false }
      try {
        const reads = db.transaction(storeName).objectStore(storeName)
        for (const jid of jids) {
          reads.index('roomCorrections').getKey([jid, ''])
          reads.index('identityKeys').getAllKeys(IDBKeyRange.only(`room\0${jid}\0stanzaId\0probe`))
          reads.index('roomJid').getKey(jid)
        }
        if (demo.__roomReads.requests !== 3) throw new Error('Room read counter failed to isolate the destination')
      } finally { delete demo.__roomReads }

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
  }, rooms, { polling: 250, timeout: 90_000 })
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
      if (state.activationPending && state.activationTarget === target) demo.__roomReads = counter
      else delete demo.__roomReads
    })
    try {
      const sample = await demo.__perf.measureCachedSwitch(target)
      const { pages, requests, bounded } = counter
      return { ...sample, pages, requests, bounded }
    } finally {
      unsubscribe()
      delete demo.__roomReads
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
  const samples: Awaited<ReturnType<typeof switchRoom>>[] = []
  for (let i = 0; i < warmups + SAMPLE_COUNT; i++) {
    if (i > 0) {
      // Let WebKit finish painting the previous settle() probe's removal
      // before starting the next activation, including the first timed one.
      await page.evaluate(() => new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))
    }
    const sample = await switchRoom(page, i % 2)
    if (i >= warmups) samples.push(sample)
  }

  const timings = ['activationMs', 'visibleMs', 'cacheMs', 'otherActivationMs', 'reactCommitWaitMs', 'visibleFrameWaitMs'] as const
  const summary = Object.fromEntries(timings.map(key => [key, percentiles(samples.map(s => s[key]))]))
  const strict = process.env.FLUUX_STRICT_ROOM_TIMING === '1'
  const ci = process.env.CI === 'true' || process.env.CI === '1'
  const budgetsMs = timingBudget(browserName, { ci, strict })
  const warnings = timingWarnings(samples.map(s => s.visibleMs), budgetsMs)
  const maxima = Object.fromEntries((['pages', 'requests', 'initialRows', 'rows', 'nodes', 'gap'] as const)
    .map(key => [key, Math.max(...samples.map(s => s[key]))]))
  const report = {
    browserName, version: browser.version(), retry: info.retry, workers: info.config.workers,
    trace: info.project.use.trace, viewport: page.viewportSize(), warmups,
    targetsMs: BUDGET_MS, budgetsMs, summary, maxima, warnings, samples,
  }
  const json = JSON.stringify(report, null, 2)
  const path = info.outputPath('cached-room-switch.json')
  await writeFile(path, json)
  await info.attach('cached-room-switch.json', { path, contentType: 'application/json' })
  const line = `[cached-room-switch] ${browserName} n=${samples.length} ${JSON.stringify({ summary, maxima, budgetsMs }, (_, value) =>
    typeof value === 'number' ? Math.round(value * 10) / 10 : value)}`
  console.log(line, path)
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Cached room switches · ${browserName} ${browser.version()}\n\n` +
      `First-visible P50 / P90 target ${BUDGET_MS.p50} / ${BUDGET_MS.p90} ms · warning limits ${budgetsMs.p50} / ${budgetsMs.p90} ms\n\n` +
      (warnings.length ? `**Repeated first-visible overruns** ${warnings.join(', ')}\n\n` : '') +
      `Peak counts: ${JSON.stringify(maxima)}\n\nMetric | P50 (ms) | P90 (ms)\n--- | ---: | ---:\n` +
      timings.map(key => `${key} | ${summary[key].p50.toFixed(1)} | ${summary[key].p90.toFixed(1)}`).join('\n') + '\n')
  }

  for (const [i, sample] of samples.entries()) {
    const reason = `Switch ${i + 1}: ${JSON.stringify(sample)}`
    expect(sample, reason).toMatchObject({ active: true, fresh: true, latest: true, pages: 1, bounded: true })
    expect(sample.gap, reason).toBeLessThanOrEqual(2)
    expect(sample.requests, reason).toBeLessThanOrEqual(8)
    expect(sample.initialRows, reason).toBeLessThanOrEqual(16)
    expect(sample.rows, reason).toBeLessThanOrEqual(32)
    expect(sample.nodes, reason).toBeLessThanOrEqual(650)
  }
  if (warnings.length) {
    const message = `${browserName} cached switch first-visible time exceeded ${warnings.map(k => k + ' ' + budgetsMs[k] + ' ms').join(', ')} in at least two blocks`
    console.warn(process.env.GITHUB_ACTIONS ? '::warning::' + message : message)
    info.annotations.push({ type: 'warning', description: message })
    if (strict) throw new Error(message)
  }
})
