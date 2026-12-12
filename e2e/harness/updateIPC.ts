import type { Page } from '@playwright/test'

type UpdateSignal = 'available' | 'progress' | 'finished' | 'installed'

type UpdateFixture = {
  advance: (signal: UpdateSignal) => Promise<void>
  restartRequests: number
}

type UpdateWindow = Window & { __updateFixture: UpdateFixture }

export async function installUpdateIPC(page: Page) {
  // Leave the JS updater plugin, its ordered event channel, and the app's update state intact.
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en')
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel', configurable: true })
    Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', configurable: true })

    const callbacks = new Map<number, (payload: unknown) => void>()
    let nextId = 0
    let showUpdate: () => void
    const offered = new Promise<void>(resolve => { showUpdate = resolve })
    let finishInstall: () => void
    const installed = new Promise<void>(resolve => { finishInstall = resolve })
    let deliver: ((payload: unknown) => void) | undefined
    let index = 0
    let startedAt = 0
    const emit = (message: unknown) => {
      if (!deliver) throw new Error('The updater has not opened a download channel')
      deliver({ index: index++, message })
    }
    const fixture: UpdateFixture = {
      restartRequests: 0,
      async advance(signal) {
        switch (signal) {
          case 'available': showUpdate(); break
          case 'progress': {
            // Space the first chunk past the real progress tracker's throttle window.
            const remaining = 120 - (performance.now() - startedAt)
            if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining))
            emit({ event: 'Progress', data: { chunkLength: 4 * 1024 * 1024 } })
            break
          }
          case 'finished': emit({ event: 'Finished' }); break
          case 'installed':
            if (!deliver) throw new Error('The updater has not opened a download channel')
            deliver({ index, end: true })
            finishInstall()
            break
        }
      },
    }
    Object.assign(window, {
      __updateFixture: fixture,
      __TAURI_OS_PLUGIN_INTERNALS__: { platform: 'macos', version: '26.0' },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: (callback: (payload: unknown) => void) => {
          callbacks.set(++nextId, callback)
          return nextId
        },
        unregisterCallback: (id: number) => callbacks.delete(id),
        convertFileSrc: (file: string) => file,
        invoke: async (command: string, args?: { onEvent?: { id: number } }) => {
          switch (command) {
            case 'plugin:updater|check':
              await offered
              return { rid: 1, currentVersion: '0.19.0', version: '0.19.1', body: 'Bug fixes and stability improvements.' }
            case 'plugin:updater|download_and_install':
              deliver = args?.onEvent ? callbacks.get(args.onEvent.id) : undefined
              startedAt = performance.now()
              emit({ event: 'Started', data: { contentLength: 16 * 1024 * 1024 } })
              return installed
            case 'plugin:process|restart': fixture.restartRequests++; return null
            case 'plugin:event|listen': return ++nextId
            case 'plugin:share-inbox|list': return []
            default: return null
          }
        },
      },
    })
  })

  return {
    advance: (signal: UpdateSignal) => page.evaluate(value => (window as UpdateWindow).__updateFixture.advance(value), signal),
    restartRequests: () => page.evaluate(() => (window as UpdateWindow).__updateFixture.restartRequests),
  }
}
