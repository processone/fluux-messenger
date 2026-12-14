import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { createECDH } from 'node:crypto'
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

// A PushSubscription belongs to the public key used to create it, not to the app ID sent in the IQ.
it('leaves the outgoing subscription untouched and registers only the compatible endpoint', async () => {
  const publicKey = (scalar: number) => {
    const pair = createECDH('prime256v1')
    pair.setPrivateKey(Buffer.from([scalar]))
    return new Uint8Array(pair.getPublicKey())
  }
  const alphaKey = publicKey(1)
  const betaKey = publicKey(2)
  const vapid = (key: Uint8Array) => Buffer.from(key).toString('base64url')
  const oldService = { appId: 'alpha-web', vapidKey: vapid(alphaKey) }
  const newService = { appId: 'beta-web', vapidKey: vapid(betaKey) }
  const subscription = (id: string, key: Uint8Array) => {
    const endpoint = `https://push.example.net/send/${id}`
    return { endpoint, options: { applicationServerKey: key.buffer }, unsubscribe: vi.fn(),
      toJSON: () => ({ endpoint, keys: { p256dh: 'browser-key', auth: 'subscription-auth' } }) }
  }
  const oldSubscription = subscription('alpha', alphaKey)
  const newSubscription = subscription('beta', betaKey)
  let release!: (subscription: typeof oldSubscription) => void
  const creating = new Promise<typeof oldSubscription>(resolve => { release = resolve })
  const subscribe = vi.fn(() => creating)
  const getSubscription = vi.fn().mockResolvedValueOnce(null).mockReturnValueOnce(creating).mockResolvedValue(newSubscription)
  const worker = { scope: 'https://chat.example.net/', pushManager: { getSubscription, subscribe } }
  vi.stubGlobal('PushManager', class {})
  vi.stubGlobal('Notification', { permission: 'granted' })
  const original = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(worker) } })
  const client = new XMPPClient({ debug: false })
  vi.spyOn(client.connection, 'connect').mockResolvedValue(undefined)
  const sent = vi.spyOn(client.push, 'registerSubscription').mockResolvedValue(undefined)
  const wasEnabled = connectionStore.getState().webPushEnabled
  try {
    const { useWebPush } = await import('./useWebPush')
    await client.connect(previous)
    connectionStore.getState().setWebPushEnabled(true)
    connectionStore.getState().setWebPushServicesAndStatus([oldService], 'available')
    renderHook(useWebPush, {
      wrapper: ({ children }: { children: ReactNode }) => <XMPPProvider client={client}>{children}</XMPPProvider>,
    })
    await waitFor(() => expect(subscribe).toHaveBeenCalledOnce())

    await client.connect(next)
    connectionStore.getState().setWebPushServicesAndStatus([newService], 'available')
    await waitFor(() => expect(getSubscription).toHaveBeenCalledTimes(2))
    release(oldSubscription)
    await creating
    expect(oldSubscription.unsubscribe).not.toHaveBeenCalled()
    expect(sent).not.toHaveBeenCalled()

    connectionStore.getState().setWebPushServicesAndStatus([{ ...newService }], 'available')
    await waitFor(() => expect(sent.mock.calls).toEqual([[newSubscription.endpoint, 'browser-key', 'subscription-auth', 'beta-web']]))
    expect(subscribe).toHaveBeenCalledOnce()
  } finally {
    cleanup()
    connectionStore.getState().setWebPushEnabled(wasEnabled)
    client.destroy()
    if (original) Object.defineProperty(navigator, 'serviceWorker', original)
    else Reflect.deleteProperty(navigator, 'serviceWorker')
  }
})
