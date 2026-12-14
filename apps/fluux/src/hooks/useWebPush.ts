import { useEffect, useRef, useCallback } from 'react'
import { connectionStore, useXMPPContext, type WebPushService } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { platform } from '@/platform'

/**
 * Whether Web Push is supported in the current environment.
 * Requires: not Tauri, browser with ServiceWorker and PushManager APIs.
 */
export const isWebPushSupported =
  typeof window !== 'undefined' &&
  platform().usesWebPush &&
  'serviceWorker' in navigator &&
  'PushManager' in window

export function captureWebPushService(client: XMPPClient, service: WebPushService): () => boolean {
  const jid = client.getJid()
  // Discovery replaces the service object, so switching away and back cannot revive old work.
  return () => !!jid && client.getJid() === jid && connectionStore.getState().webPushServices.includes(service)
}

export function matchesWebPushService(subscription: PushSubscription, service: WebPushService): boolean {
  const key = subscription.options.applicationServerKey
  if (!key) return false
  const actual = new Uint8Array(key)
  const expected = urlBase64ToUint8Array(service.vapidKey)
  return actual.length === expected.length && actual.every((byte, i) => byte === expected[i])
}

/**
 * Perform the actual push registration with the browser and XMPP server.
 *
 * @param service - VAPID service to register with
 * @param skipIfNoPermission - When true, skip if notification permission is 'default'
 *   (for auto-registration without user gesture). When false, request permission
 *   (requires user-gesture context on mobile).
 */
async function registerPush(
  client: XMPPClient,
  service: WebPushService,
  skipIfNoPermission: boolean
): Promise<void> {
  const isCurrent = captureWebPushService(client, service)
  if (!isCurrent()) return
  console.log('[WebPush] Starting registration with service:', service)
  try {
    console.log('[WebPush] Notification.permission =', Notification.permission)
    if (Notification.permission === 'denied') {
      console.warn('[WebPush] Notification permission denied, aborting')
      return
    }
    if (Notification.permission === 'default') {
      if (skipIfNoPermission) {
        console.log('[WebPush] Permission not yet granted, needs user gesture — skipping auto-registration')
        return
      }
      const perm = await Notification.requestPermission()
      console.log('[WebPush] Permission request result:', perm)
      if (perm !== 'granted' || !isCurrent()) return
    }

    console.log('[WebPush] Waiting for service worker ready...')
    const swReg = await navigator.serviceWorker.ready
    if (!isCurrent()) return
    console.log('[WebPush] Service worker ready, scope:', swReg.scope)

    let subscription = await swReg.pushManager.getSubscription()
    if (!isCurrent()) return
    console.log('[WebPush] Existing subscription:', subscription ? 'yes' : 'no')

    if (!subscription) {
      const vapidKeyBytes = urlBase64ToUint8Array(service.vapidKey)
      console.log('[WebPush] Subscribing with VAPID key length:', vapidKeyBytes.length)
      subscription = await swReg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidKeyBytes.buffer as ArrayBuffer,
      })
      if (!isCurrent()) return
      console.log('[WebPush] New subscription created, endpoint:', subscription.endpoint)
    }

    if (!matchesWebPushService(subscription, service)) return
    const json = subscription.toJSON()
    const endpoint = json.endpoint ?? subscription.endpoint
    const p256dh = json.keys?.p256dh
    const auth = json.keys?.auth
    if (!p256dh || !auth) {
      console.error('[WebPush] Missing subscription keys')
      return
    }

    console.log('[WebPush] Registering with XMPP server, endpoint:', endpoint)
    await client.push.registerSubscription(endpoint, p256dh, auth, service.appId)
    console.log('[WebPush] Registration complete!')
  } catch (err) {
    console.error('[WebPush] Registration failed:', err)
  }
}

/**
 * Hook for automatic Web Push registration on fresh sessions.
 *
 * Auto-registers only when notification permission is already 'granted'.
 * When permission is 'default', auto-registration is skipped because
 * mobile browsers require a user gesture to request permission.
 * Use `requestWebPushRegistration` from a button handler instead.
 */
export function useWebPush(): void {
  const { client } = useXMPPContext()
  const registering = useRef<WebPushService | null>(null)

  const tryRegister = useCallback(async (service: WebPushService, skipIfNoPermission: boolean) => {
    if (registering.current === service) return
    registering.current = service
    try {
      await registerPush(client, service, skipIfNoPermission)
    } finally {
      if (registering.current === service) registering.current = null
    }
  }, [client])

  useEffect(() => {
    if (!isWebPushSupported) {
      return
    }
    console.log('[WebPush] Hook active, subscribing to store changes')

    const tryAutoRegister = (status: string, services: WebPushService[], enabled: boolean) => {
      if (!enabled || status !== 'available' || services.length === 0) return
      void tryRegister(services[0], true)
    }

    const unsub = connectionStore.subscribe(
      (state) => ({ status: state.webPushStatus, services: state.webPushServices, enabled: state.webPushEnabled }),
      ({ status, services, enabled }) => {
        console.log('[WebPush] Store changed: status =', status,
          '| services =', services.length, '| enabled =', enabled, '| registering =', registering.current !== null)
        tryAutoRegister(status, services, enabled)
      },
      { equalityFn: (a, b) => a.status === b.status && a.services === b.services && a.enabled === b.enabled }
    )

    const { webPushStatus, webPushServices, webPushEnabled } = connectionStore.getState()
    console.log('[WebPush] Initial state: status =', webPushStatus,
      '| services =', webPushServices.length, '| enabled =', webPushEnabled)
    tryAutoRegister(webPushStatus, webPushServices, webPushEnabled)

    return unsub
  }, [client, tryRegister])
}

/**
 * Trigger web push registration from a user-gesture context (button click).
 * Mobile browsers require a user gesture to call Notification.requestPermission().
 *
 * @param client - The XMPP client instance from useXMPPContext()
 */
export function requestWebPushRegistration(client: XMPPClient): void {
  if (!isWebPushSupported) return
  const { webPushServices } = connectionStore.getState()
  if (webPushServices.length === 0) return
  void registerPush(client, webPushServices[0], false)
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = atob(base64)
  return Uint8Array.from(rawData, (char) => char.charCodeAt(0))
}
