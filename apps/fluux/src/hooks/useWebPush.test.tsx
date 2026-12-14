import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { XMPPClient } from '@fluux/sdk/core'
import { XMPPProvider } from '@fluux/sdk/react'
import { connectionStore } from '@fluux/sdk/stores'

vi.mock('@fluux/sdk', async () => ({
  connectionStore: (await import('@fluux/sdk/stores')).connectionStore,
  useXMPPContext: (await import('@fluux/sdk/react')).useXMPPContext,
}))
vi.mock('@fluux/sdk/react', async importOriginal => {
  const { XMPPProvider, useXMPPContext } = await importOriginal<typeof import('@fluux/sdk/react')>()
  return { XMPPProvider, useXMPPContext }
})
vi.mock('@/platform', () => ({ platform: () => ({ usesWebPush: true }) }))

const previous = { jid: 'morgan@alpha.test', password: 'fixture-password', server: 'wss://alpha.test/ws' }
const next = { jid: 'jamie@beta.test', password: 'fixture-password', server: 'wss://beta.test/ws' }

afterEach(() => {
  cleanup()
  connectionStore.getState().reset()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// FLM-1629: browser push work begun on the outgoing service cannot register on the next account.
it('registers only the next account after the service worker becomes ready', async () => {
  const endpoint = 'https://push.example.net/send/browser'
  const subscription = { endpoint, toJSON: () => ({ endpoint, keys: { p256dh: 'browser-key', auth: 'subscription-auth' } }) }
  const worker = { scope: 'https://chat.example.net/', pushManager: { getSubscription: async () => subscription } }
  let releaseWorker!: (registration: typeof worker) => void
  const ready = new Promise<typeof worker>(resolve => { releaseWorker = resolve })
  const readyRead = vi.fn(() => ready)
  vi.stubGlobal('PushManager', class {})
  vi.stubGlobal('Notification', { permission: 'granted' })
  const original = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, get: () => ({ get ready() { return readyRead() } }) })
  const client = new XMPPClient({ debug: false })
  vi.spyOn(client.connection, 'connect').mockResolvedValue(undefined)
  const sent = vi.spyOn(client.push, 'registerSubscription').mockResolvedValue(undefined)
  const wasEnabled = connectionStore.getState().webPushEnabled
  try {
    const { useWebPush } = await import('./useWebPush')
    await client.connect(previous)
    connectionStore.getState().setWebPushEnabled(true)
    connectionStore.getState().setWebPushServicesAndStatus([{ appId: 'alpha-web', vapidKey: 'BMf8X_1-9GU' }], 'available')
    renderHook(useWebPush, {
      wrapper: ({ children }: { children: ReactNode }) => <XMPPProvider client={client}>{children}</XMPPProvider>,
    })
    expect(readyRead).toHaveBeenCalledTimes(1)

    await client.connect(next)
    connectionStore.getState().setWebPushServicesAndStatus([{ appId: 'beta-web', vapidKey: 'BFc3PhWG7QA' }], 'available')
    releaseWorker(worker)

    await waitFor(() => expect(sent.mock.calls).toEqual([[endpoint, 'browser-key', 'subscription-auth', 'beta-web']]))
  } finally {
    cleanup()
    connectionStore.getState().setWebPushEnabled(wasEnabled)
    client.destroy()
    if (original) Object.defineProperty(navigator, 'serviceWorker', original)
    else Reflect.deleteProperty(navigator, 'serviceWorker')
  }
})
