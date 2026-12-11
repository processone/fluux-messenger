import { useEffect, useRef, useSyncExternalStore } from 'react'
import {
  subscribeToDragState,
  subscribeToFileDrop,
  getNativeFileDragTarget,
  hasNativeFileDrop,
} from '@/utils/tauriFileDrop'

const isPaneDrag = () => getNativeFileDragTarget().kind === 'pane'

/**
 * Hook for handling file drops in Tauri using the native onDragDropEvent API.
 * This is needed because Tauri 2.0 intercepts drag events before they reach
 * the webview's HTML5 drag-drop handlers.
 *
 * Uses a global listener that's set up immediately when the app loads,
 * so the drop zone is ready before React renders.
 *
 * @param onFileDrop - Callback when file(s) are dropped
 * @param enabled - Whether drop handling is enabled
 */
export function useTauriFileDrop(
  onFileDrop: (paths: string[]) => void,
  enabled: boolean = true
) {
  const isDragging = useSyncExternalStore(subscribeToDragState, isPaneDrag)
  const onFileDropRef = useRef(onFileDrop)
  const nativeFileDrop = hasNativeFileDrop()

  // Keep ref updated to avoid stale closures
  useEffect(() => {
    onFileDropRef.current = onFileDrop
  }, [onFileDrop])

  // Keep the drop subscription active even when the sidebar owns hover feedback.
  useEffect(() => {
    if (!nativeFileDrop || !enabled) return

    return subscribeToFileDrop((paths) => {
      onFileDropRef.current(paths)
    })
  }, [nativeFileDrop, enabled])

  return {
    isDragging: nativeFileDrop && enabled && isDragging,
    nativeFileDrop,
  }
}
