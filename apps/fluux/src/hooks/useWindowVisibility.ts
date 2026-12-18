import { recordBadgeDiagnostic } from '@/utils/badgeDiagnostics'
import { useEffect } from 'react'
import { connectionStore, chatStore, roomStore } from '@fluux/sdk'
import { listen } from '@tauri-apps/api/event'
import { checkWindowsForeground, invalidateWindowsForeground, usesWindowsForeground } from '@/utils/windowsForeground'
import { dismissNotification } from '@/utils/dismissNotification'
import { refreshCurrentDay } from '@/stores/currentDayStore'
import { isViewportAtBottom } from '@/utils/viewportAtBottom'

/**
 * Hook to track window focus and update the SDK store.
 *
 * The Windows desktop uses the native top-level window; other hosts use
 * document focus and visibility.
 *
 * When the window regains focus, active entities (conversation/room) are
 * marked as read since the user is now seeing the messages.
 *
 * This hook is intentionally minimal and doesn't return any values
 * to avoid causing re-renders.
 */
export function useWindowVisibility(): void {
  useEffect(() => {
    const applyFocus = (isFocused: boolean, allowFocusRegain = true) => {
      // Coming back to the window may be the first render opportunity since the day
      // rolled over; re-read it here so relative labels ("Today" / "Yesterday") are
      // not left frozen at last night's answer. A no-op when the day is unchanged.
      refreshCurrentDay()

      const wasFocused = connectionStore.getState().windowVisible
      recordBadgeDiagnostic({ phase: 'visibility', status: 'observed', visible: isFocused,
        focused: document.hasFocus(), pageVisible: document.visibilityState === 'visible' })

      // Update store directly without going through React state
      connectionStore.getState().setWindowVisible(isFocused)

      // When the window regains focus, mark active entities as read — but ONLY when
      // their viewport is actually showing the newest message (issue #1076).
      //
      // Focusing the app is not evidence of reading: the last-open view is usually
      // just whatever was open when the user left. markAsRead advances the read
      // pointer to the live edge, which drops the "new messages" divider and gets
      // published over XEP-0490, so an unconditional call here silently discards a
      // read position the user never caught up to. Gajim gates the same transition
      // on view_is_at_bottom(); this is that gate.
      //
      // Only other platforms dismiss on focus. On Windows, the OS alert stays until the
      // foreground viewport confirms the read or the store commits a synced read.
      if (!wasFocused && isFocused && allowFocusRegain) {
        const activeConversationId = chatStore.getState().activeConversationId
        if (activeConversationId) {
          const atEdge = isViewportAtBottom('conversation', activeConversationId)
          recordBadgeDiagnostic({ phase: 'visibility', status: 'observed', entityKind: 'chat', entityId: activeConversationId, active: true, visible: isFocused, viewportAtEdge: atEdge })
          if (atEdge && !usesWindowsForeground()) {
            chatStore.getState().markAsRead(activeConversationId)
          }
          void dismissNotification('conversation', activeConversationId)
        }
        const activeRoomJid = roomStore.getState().activeRoomJid
        if (activeRoomJid) {
          const atEdge = isViewportAtBottom('room', activeRoomJid)
          recordBadgeDiagnostic({ phase: 'visibility', status: 'observed', entityKind: 'room', entityId: activeRoomJid, active: true, visible: isFocused, viewportAtEdge: atEdge })
          if (atEdge && !usesWindowsForeground()) {
            roomStore.getState().markAsRead(activeRoomJid)
          }
          void dismissNotification('room', activeRoomJid)
        }
      }
    }

    if (usesWindowsForeground()) {
      let stopped = false
      let revision = 0
      let unlisten: (() => void) | undefined
      // The SDK must not mark a Windows arrival read before its view measures the row.
      connectionStore.setState({ windowVisible: false, requireViewportReadEvidence: true })
      const refresh = (allowFocusRegain = true) => {
        const atRevision = ++revision
        void checkWindowsForeground().then(inFront => {
          if (!stopped && revision === atRevision) applyFocus(inFront, allowFocusRegain)
        })
      }
      void listen<boolean>('windows-foreground-changed', ({ payload }) => {
        if (stopped) return
        invalidateWindowsForeground()
        if (payload) refresh()
        else {
          revision++
          applyFocus(false)
        }
      }, { target: { kind: 'WebviewWindow', label: 'main' } }).then(stop => {
        if (stopped) stop()
        else {
          unlisten = stop
          if (revision === 0) refresh(false)
        }
      }).catch(() => {
        if (!stopped && revision === 0) refresh(false)
      })

      // Renderer events can invalidate evidence or trigger recovery, but cannot confirm focus.
      const retry = () => { invalidateWindowsForeground(); refresh() }
      document.addEventListener('visibilitychange', retry)
      window.addEventListener('focus', retry)
      window.addEventListener('blur', retry)
      return () => {
        stopped = true
        invalidateWindowsForeground()
        unlisten?.()
        document.removeEventListener('visibilitychange', retry)
        window.removeEventListener('focus', retry)
        window.removeEventListener('blur', retry)
        connectionStore.setState({ windowVisible: false, requireViewportReadEvidence: false })
      }
    }

    const handleFocusChange = () => {
      // ⌘H can hide the page without a blur, leaving hasFocus() true.
      applyFocus(document.hasFocus() && document.visibilityState === 'visible')
    }
    handleFocusChange()

    // Listen to multiple events for reliable focus detection:
    // - visibilitychange: fires when page becomes hidden/visible (minimize, tab switch)
    // - focus/blur: fires when window gains/loses focus (app switch)
    document.addEventListener('visibilitychange', handleFocusChange)
    window.addEventListener('focus', handleFocusChange)
    window.addEventListener('blur', handleFocusChange)

    return () => {
      document.removeEventListener('visibilitychange', handleFocusChange)
      window.removeEventListener('focus', handleFocusChange)
      window.removeEventListener('blur', handleFocusChange)
    }
  }, [])
}
