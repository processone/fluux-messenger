import { useLayoutEffect, type RefObject } from 'react'
import { platform } from '@/platform'

function isAndroidKeyboardOpen(): boolean {
  const { shell, os } = platform()
  return shell === 'mobile' && os === 'android' && window.innerHeight < window.screen.height - 8
}

/** The caller's max-height as a min() argument beside the padded wrapper height; calc() keeps a relative value valid. */
function capBeside(limit: string): string {
  if (!limit || limit === 'none') return '100%'
  return /^[\d.]+px$/.test(limit) ? `min(${limit}, 100%)` : `min(calc(${limit.replace(/^calc\((.*)\)$/, '$1')}), 100%)`
}

/**
 * iOS fixed overlays retain the layout viewport when the keyboard covers it.
 * Android's native inset padding resizes both viewports; dialogs still need
 * whole-panel scrolling.
 */
export function useModalViewport(rootRef: RefObject<HTMLDivElement | null>, panelRef: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    const root = rootRef.current
    const panel = panelRef.current
    if (!viewport || !root || !panel) return
    const originalMaxHeight = panel.style.maxHeight
    const restore = () => {
      for (const property of ['top', 'left', 'width', 'height', 'bottom', 'right']) root.style.removeProperty(property)
      delete root.dataset.keyboard
      panel.style.maxHeight = originalMaxHeight
    }
    const update = () => {
      // Pinch zoom must retain its layout so the user can pan around it.
      if (viewport.scale !== 1) return
      restore()
      const computedLimit = getComputedStyle(panel).maxHeight
      const callerLimit = parseFloat(computedLimit)
      if (viewport.height >= window.innerHeight - 1 && !isAndroidKeyboardOpen()) {
        // The centred code viewer's own cap reads the bars live in CSS; a snapshot here would go
        // stale when a bar arrives without a resize.
        if (panel.classList.contains('expanded-code-panel')) return
        // The wrapper's padding (index.css) holds the system bars off the panel; 100% is that padded
        // height, so it follows the bars without a measurement. The caller's own limit stays beside
        // it as a CSS length, so a relative one such as calc(100% - 2rem) is not lost.
        panel.style.maxHeight = capBeside(computedLimit)
        return
      }
      Object.assign(root.style, {
        top: `${viewport.offsetTop}px`, left: `${viewport.offsetLeft}px`,
        width: `${viewport.width}px`, height: `${viewport.height}px`, bottom: 'auto', right: 'auto',
      })
      root.dataset.keyboard = 'true'
      const style = getComputedStyle(root)
      const padding = (parseFloat(style.paddingTop) || 16) + (parseFloat(style.paddingBottom) || 16)
      panel.style.maxHeight = `${Math.max(0, Math.min(Number.isFinite(callerLimit) ? callerLimit : Infinity, viewport.height - padding))}px`
      const active = document.activeElement
      if (active instanceof HTMLElement && panel.contains(active)) {
        const field = active.getBoundingClientRect()
        const bounds = panel.getBoundingClientRect()
        if (field.bottom > bounds.bottom) panel.scrollTop += field.bottom - bounds.bottom
        else if (field.top < bounds.top) panel.scrollTop -= bounds.top - field.top
      }
    }
    update()
    viewport.addEventListener('resize', update)
    viewport.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    return () => {
      viewport.removeEventListener('resize', update)
      viewport.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      restore()
    }
  }, [rootRef, panelRef])
}
