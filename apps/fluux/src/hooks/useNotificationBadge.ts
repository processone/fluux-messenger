import { recordBadgeDiagnostic } from '@/utils/badgeDiagnostics'
import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useEvents, computeBadgeCount, chatStore, roomStore } from '@fluux/sdk'
import { useChatStore, useRoomStore } from '@fluux/sdk/react'
import { notificationDebug } from '@/utils/notificationDebug'
import { setWebAppBadge } from '@/utils/appBadge'
import { pushBadgeState, sharePushBadge } from '@/utils/pushBadge'
import { DESKTOP_WIDGET_HEARTBEAT_MS, startUnreadWidgetPublisher } from '@/utils/unreadWidget'
import { platform } from '@/platform'

// Set Tauri dock/taskbar badge
async function setTauriBadge(count: number, requestId: string): Promise<void> {
  if (!platform().hasNativeAppBadge) return

  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window')
    const window = getCurrentWindow()
    // Pass undefined to clear badge, number to set it
    await window.setBadgeCount(count > 0 ? count : undefined)
    recordBadgeDiagnostic({ phase: 'badge-result', status: 'succeeded', count, requestId, badgeTarget: 'desktop-native' })
  } catch {
    recordBadgeDiagnostic({ phase: 'badge-result', status: 'failed', count, requestId, badgeTarget: 'desktop-native' })
    // Badge API may not be available on all platforms
  }
}

let windowsTrayWrite = Promise.resolve()

function setWindowsTrayUnread(unread: boolean): void {
  // Wait for the previous invoke: Windows IPC can deliver independent writes out of order.
  windowsTrayWrite = windowsTrayWrite
    .then(() => invoke<void>('set_tray_unread', { unread }))
    .catch((error: unknown) => {
      console.warn('Could not update the Windows tray icon', error)
    })
}

let badgeRequestSequence = 0

// Browser favicon badge implementation
class FaviconBadge {
  private originalFavicon: string | null = null
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private faviconLink: HTMLLinkElement | null = null
  private faviconImage: HTMLImageElement | null = null
  private isReady = false

  constructor() {
    if (typeof document === 'undefined') return

    this.canvas = document.createElement('canvas')
    this.canvas.width = 32
    this.canvas.height = 32
    this.ctx = this.canvas.getContext('2d')

    // Find or create favicon link
    this.faviconLink = document.querySelector('link[rel="icon"]')
    if (!this.faviconLink) {
      this.faviconLink = document.createElement('link')
      this.faviconLink.rel = 'icon'
      document.head.appendChild(this.faviconLink)
    }

    // Store original favicon
    this.originalFavicon = this.faviconLink.href || '/favicon.png'

    // Load the original favicon image
    this.faviconImage = new Image()
    this.faviconImage.crossOrigin = 'anonymous'
    this.faviconImage.onload = () => {
      this.isReady = true
    }
    this.faviconImage.src = this.originalFavicon
  }

  setBadge(count: number): void {
    if (!this.ctx || !this.canvas || !this.faviconLink) return

    // Clear canvas
    this.ctx.clearRect(0, 0, 32, 32)

    // Draw original favicon if loaded
    if (this.isReady && this.faviconImage) {
      this.ctx.drawImage(this.faviconImage, 0, 0, 32, 32)
    } else {
      // Fallback: draw a simple icon
      this.ctx.fillStyle = '#5865F2'
      this.ctx.fillRect(0, 0, 32, 32)
    }

    // Draw badge if count > 0
    if (count > 0) {
      // Red circle
      this.ctx.beginPath()
      this.ctx.arc(24, 8, 8, 0, 2 * Math.PI)
      this.ctx.fillStyle = '#ED4245'
      this.ctx.fill()

      // Badge text
      if (count < 100) {
        this.ctx.fillStyle = '#FFFFFF'
        this.ctx.font = 'bold 10px sans-serif'
        this.ctx.textAlign = 'center'
        this.ctx.textBaseline = 'middle'
        this.ctx.fillText(count.toString(), 24, 9)
      }
    }

    // Update favicon
    this.faviconLink.href = this.canvas.toDataURL('image/png')
  }

  reset(): void {
    if (this.faviconLink && this.originalFavicon) {
      this.faviconLink.href = this.originalFavicon
    }
  }
}

/**
 * Hook to manage notification badges for unread messages and inbox events.
 * - In Tauri: Sets the dock/taskbar badge count and the Windows tray unread mark
 * - On iOS: Sets the app icon badge through the push plugin and keeps the
 *   widget's unread list current
 * - In Browser: Updates the favicon with a notification indicator
 *
 * Badge count is a simple sum of store-maintained unread counts.
 * The stores keep unreadCounts accurate via onWindowBecameVisible transitions
 * (triggered by useWindowVisibility), so no independent focus tracking is needed.
 */
export function useNotificationBadge(): void {
  const { pendingCount: eventsPendingCount } = useEvents()
  const roomsWithUnreadCount = useRoomStore((s) => s.roomsWithUnreadCount())

  // Count conversations with unread messages
  const conversationsUnreadCount = useChatStore((s) => {
    let count = 0
    for (const conv of s.conversations.values()) {
      if (conv.unreadCount > 0) count++
    }
    return count
  })

  const totalCount = computeBadgeCount({
    conversationsUnreadCount,
    roomsWithUnreadCount,
    eventsPendingCount,
  })
  const hasUnread = totalCount > 0
  const { shell, os } = platform()

  // The same cleanup covers the last read and leaving the signed-in layout.
  useEffect(() => {
    if (shell !== 'desktop' || os !== 'windows' || !hasUnread) return
    setWindowsTrayUnread(true)
    return () => setWindowsTrayUnread(false)
  }, [shell, os, hasUnread])

  const faviconBadgeRef = useRef<FaviconBadge | null>(null)

  // The home-screen widget lists the conversations this badge counts. It reads
  // the stores itself, since a new message in a listed conversation changes the
  // list without changing any count above.
  useEffect(() => {
    if (!platform().publishesUnreadWidget) return
    return startUnreadWidgetPublisher(() => eventsPendingCount, platform().os === 'macos' ? DESKTOP_WIDGET_HEARTBEAT_MS : undefined)
  }, [eventsPendingCount])

  // Initialize favicon badge handler (browser only)
  useEffect(() => {
    if (!platform().hasNativeAppBadge && !platform().usesNativePush && typeof document !== 'undefined') {
      faviconBadgeRef.current = new FaviconBadge()
    }

    return () => {
      faviconBadgeRef.current?.reset()
    }
  }, [])

  // Update badge when any unread count changes
  useEffect(() => {
    notificationDebug.dockBadge({
      count: totalCount,
      reason: 'badge-update',
      breakdown: {
        conversationsUnread: conversationsUnreadCount,
        eventsPending: eventsPendingCount,
        roomsUnread: roomsWithUnreadCount,
      },
    })

    const requestId = String(++badgeRequestSequence)
    recordBadgeDiagnostic({ phase: 'badge-request', status: 'pending', requestId, count: totalCount,
      chats: conversationsUnreadCount, rooms: roomsWithUnreadCount, events: eventsPendingCount,
      badgeTarget: platform().hasNativeAppBadge ? 'desktop-native' : platform().publishesUnreadWidget ? 'widget-publisher' : platform().usesNativePush ? 'native-push' : 'web' })
    if (platform().hasNativeAppBadge) {
      void setTauriBadge(totalCount, requestId)
    } else if (platform().publishesUnreadWidget) {
      // The store publisher sends badge membership and widget rows from the same snapshot,
      // including same-total membership changes and the end of wake catch-up.
    } else if (platform().usesNativePush) {
      // Native push platforms without the widget publisher own their badge here.
      void sharePushBadge(pushBadgeState(
        chatStore.getState().conversations.values(),
        roomStore.getState(),
        eventsPendingCount,
      ))
    } else {
      faviconBadgeRef.current?.setBadge(totalCount)
      // Installed-PWA icon badge (Badging API): exact count while the app runs.
      void setWebAppBadge(totalCount)
    }
  }, [totalCount, conversationsUnreadCount, eventsPendingCount, roomsWithUnreadCount])
}
