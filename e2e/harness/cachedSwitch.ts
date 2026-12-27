import { readPanelShadow } from './panelShadow'
import { appendFile, writeFile } from 'node:fs/promises'
import { expect, type Browser, type Page, type TestInfo } from '@playwright/test'
import type { RoomOpenDetails } from '../../apps/fluux/src/utils/roomOpenTiming'
import { BUDGET_MS, percentiles, SAMPLE_COUNT, switchTimingPolicy, timingWarnings } from '../../apps/fluux/src/demo/cachedRoomBudget'

const warmups = 6
export type ReadCounter = {
  target: string
  pages: number
  requests: number
  bounded: boolean
  standaloneArchiveReads?: number
  archive?: { probes: number; ranges: number; exact: number; unexpected: number }
}

// Count actual requests, including a fallback to the timestamp cursor. Start
// before boot because idb can retain wrapped methods. Only count timed opens.
export async function installCounters(page: Page) {
  await page.addInitScript(() => {
    // The store is shared across conversations. Count unscoped reads conservatively,
    // but exclude write transactions and queries known to target another conversation.
    function targetsEntity(index: IDBIndex, arg: unknown, target: string) {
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
          const reads = (window as Window & { __cacheReads?: ReadCounter }).__cacheReads
          if (reads && this.objectStore.name === (reads.archive ? 'messages-canonical' : 'room-messages-canonical') && targetsEntity(this, args[0], reads.target)) {
            reads.requests++
            if (reads.archive && this.name === 'ownArchive') {
              const key = args[0]
              const archive = reads.archive
              if (method === 'getAllKeys' && key instanceof IDBKeyRange && args[1] === 151) archive.probes++
              else if (method === 'getAll' && key instanceof IDBKeyRange && args[1] === 150) archive.ranges++
              else if (method === 'getAll' && Array.isArray(key) && key[0] === reads.target) {
                // chatReconcileHistoryMessages also reads pending signals in
                // this transaction. Standalone marker reads share the same key.
                if (this.objectStore.transaction.objectStoreNames.contains('archive-signals')) archive.exact++
                else reads.standaloneArchiveReads = (reads.standaloneArchiveReads ?? 0) + 1
              } else archive.unexpected++
            }
            if (this.name === 'room_timestamp' || this.name === 'conv_timestamp') {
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

type Sample = RoomOpenDetails & Omit<ReadCounter, 'target'> & {
  activationMs: number
  visibleMs: number
  active: boolean
  fresh: boolean
  latest: boolean
  gap: number
  rows: number
  nodes: number
}

export async function benchmarkSwitches<T extends Sample>(
  { page, browserName, browser }: { page: Page; browserName: string; browser: Browser },
  info: TestInfo,
  scenario: 'room' | 'clustered' | 'scattered',
  measure: (page: Page, index: number) => Promise<T>,
  validate: (sample: T, reason: string) => void,
) {
  const { profile } = info.project.metadata
  expect(['web', 'tauri-linux-css']).toContain(profile)
  const linux = profile === 'tauri-linux-css'
  // The theme reapplies platform().os on mount. Keep the web shell so the
  // Linux CSS path never enables native APIs. Each test has a fresh page.
  if (linux) {
    await page.evaluate(() => {
      const demo = window as unknown as {
        __setPlatformForTesting(host: { shell: 'web'; os: 'linux' }): void
      }
      demo.__setPlatformForTesting({ shell: 'web', os: 'linux' })
      document.documentElement.dataset.platform = 'linux'
      document.documentElement.dataset.tauri = 'true'
    })
  }
  const readPanel = async () => {
    const { cachedShadow, outerShadow } = await readPanelShadow(page.locator('main.content-panel'))
    return { cachedShadow, outerShadow }
  }
  const panel = await readPanel()
  const cachedShadow = linux || (browserName === 'webkit' && process.platform === 'linux')
  expect(panel).toEqual({ cachedShadow, outerShadow: !cachedShadow })

  const samples: T[] = []
  for (let i = 0; i < warmups + SAMPLE_COUNT; i++) {
    if (i > 0) {
      // Let WebKit finish painting the previous settle() probe's removal
      // before starting the next activation, including the first timed one.
      await page.evaluate(() => new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))
    }
    const sample = await measure(page, i % 2)
    if (i >= warmups) samples.push(sample)
  }

  // One-off, same-page comparison on the benchmark runner only.
  const shadowBlocks = []
  const proof: Record<string, string> = {}
  if (!linux) {
    const control = await page.addStyleTag({ content: '/* panel control */' })
    const select = async (variant: 'before' | 'after') => {
      const enabled = variant === 'after' && cachedShadow
      await control.evaluate((sheet, useOriginal) => {
        sheet.textContent = useOriginal ? `
          main.content-panel {
            box-shadow: var(--fluux-shadow-panel) !important;
            border-image: none !important;
            outline: none !important;
          }
        ` : ''
      }, variant === 'before' && cachedShadow)
      expect(await readPanel()).toEqual({ cachedShadow: enabled, outerShadow: !enabled })
    }
    const order = ['before', 'after', 'after', 'before', 'before', 'after'] as const
    for (const variant of order) {
      await select(variant)
      const rows = []
      for (let i = 0; i < 12; i++) {
        await page.evaluate(() => new Promise<void>(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }))
        const sample = await measure(page, i % 2)
        if (i >= 2) rows.push(sample)
      }
      const observed = await readPanel()
      const enabled = variant === 'after' && cachedShadow
      expect(observed).toEqual({ cachedShadow: enabled, outerShadow: !enabled })
      shadowBlocks.push({ variant, observed, samples: rows })
    }
    if (scenario === 'room') {
      await page.addStyleTag({ content: '* { animation: none !important; transition: none !important; caret-color: transparent !important; }' })
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('light'))).toBe(theme === 'light')
        for (const variant of ['before', 'after'] as const) {
          await select(variant)
          await page.evaluate(async () => {
            await document.fonts.ready
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          })
          proof[theme + '-' + variant] = (await page.screenshot()).toString('base64')
        }
      }
    }
  }

  const timings = ['activationMs', 'visibleMs', 'cacheMs', 'otherActivationMs', 'reactCommitWaitMs', 'visibleFrameWaitMs'] as const
  const summary = Object.fromEntries(timings.map(key => [key, percentiles(samples.map(s => s[key]))]))
  const strictRooms = process.env.FLUUX_STRICT_ROOM_TIMING === '1'
  const ci = process.env.CI === 'true' || process.env.CI === '1'
  const room = scenario === 'room'
  const { strict, budgetsMs } = switchTimingPolicy(room ? 'room' : 'chat', browserName, { ci, strictRooms })
  const name = room ? 'cached-room-switch' : `cached-chat-switch-${scenario}`
  const title = room ? 'Cached room switches' : `Cached 1:1 switches · ${scenario} IDs · observation only`
  const warnings = timingWarnings(samples.map(s => s.visibleMs), budgetsMs)
  const maxima = Object.fromEntries((['pages', 'requests', 'initialRows', 'rows', 'nodes', 'gap'] as const)
    .map(key => [key, Math.max(...samples.map(s => s[key]))]))
  const report = {
    scenario, profile, panel, strict, browserName, version: browser.version(), retry: info.retry, workers: info.config.workers,
    trace: info.project.use.trace, viewport: page.viewportSize(), warmups,
    targetsMs: BUDGET_MS, budgetsMs, summary, maxima, warnings, samples, shadowBlocks, proof,
  }
  const json = JSON.stringify(report, null, 2)
  const path = info.outputPath(`${name}.json`)
  await writeFile(path, json)
  await info.attach(`${name}.json`, { path, contentType: 'application/json' })
  const line = `[${name}] ${browserName} ${profile} n=${samples.length} ${JSON.stringify({ summary, maxima, budgetsMs }, (_, value) =>
    typeof value === 'number' ? Math.round(value * 10) / 10 : value)}`
  console.log(line, path)
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `### ${title} · ${profile} · ${browserName} ${browser.version()}\n\n` +
      `First-visible P50 / P90 target ${BUDGET_MS.p50} / ${BUDGET_MS.p90} ms · warning limits ${budgetsMs.p50} / ${budgetsMs.p90} ms\n\n` +
      (warnings.length ? `**Repeated first-visible overruns** ${warnings.join(', ')}\n\n` : '') +
      `Peak counts: ${JSON.stringify(maxima)}\n\nMetric | P50 (ms) | P90 (ms)\n--- | ---: | ---:\n` +
      timings.map(key => `${key} | ${summary[key].p50.toFixed(1)} | ${summary[key].p90.toFixed(1)}`).join('\n') + '\n')
  }

  expect(await readPanel()).toEqual(panel)
  for (const [i, sample] of [...samples, ...shadowBlocks.flatMap(block => block.samples)].entries()) {
    const reason = `Switch ${i + 1}: ${JSON.stringify(sample)}`
    expect(sample, reason).toMatchObject({ active: true, fresh: true, latest: true, pages: 1, bounded: true })
    expect(sample.gap, reason).toBeLessThanOrEqual(2)
    validate(sample, reason)
  }
  if (warnings.length) {
    const message = `${browserName} ${profile} ${name} first-visible time exceeded ${warnings.map(k => k + ' ' + budgetsMs[k] + ' ms').join(', ')} in at least two blocks`
    console.warn(process.env.GITHUB_ACTIONS ? '::warning::' + message : message)
    info.annotations.push({ type: 'warning', description: message })
    if (strict) throw new Error(message)
  }
}
