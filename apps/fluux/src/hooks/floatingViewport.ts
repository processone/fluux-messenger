export interface FloatingViewport {
  width: number
  /** Bottom viewport coordinate in CSS pixels, including any reserved top strip. */
  height: number
  /** First usable y coordinate in CSS pixels; omitted means zero. */
  top?: number
}

export function getFloatingViewport(): FloatingViewport {
  const style = getComputedStyle(document.documentElement)
  const height = style.getPropertyValue('--fluux-window-titlebar-height').trim()
  const titlebar = (parseFloat(height) || 0) * (height.endsWith('rem') ? parseFloat(style.fontSize) : 1)
  // #root's top padding is --fluux-safe-area-inset-top resolved to pixels, such as the Android
  // status bar in landscape. The desktop and native iPhone apps keep it at zero on purpose
  // (index.css), so their menus keep ignoring the top inset their WebView reports.
  const root = document.getElementById('root')
  const inset = root ? parseFloat(getComputedStyle(root).paddingTop) || 0 : 0
  return { width: window.innerWidth, height: window.innerHeight, top: titlebar + inset }
}

export function limitFloatingHeight(element: HTMLElement, viewport: FloatingViewport, padding = 8): () => void {
  if (!viewport.top) return () => {}
  const { maxHeight, overflowY } = element.style
  const limit = parseFloat(getComputedStyle(element).maxHeight)
  element.style.maxHeight = `${Math.min(Number.isFinite(limit) ? limit : Infinity, Math.max(0, viewport.height - viewport.top - padding * 2))}px`
  element.style.overflowY = 'auto'
  return () => {
    element.style.maxHeight = maxHeight
    element.style.overflowY = overflowY
  }
}
