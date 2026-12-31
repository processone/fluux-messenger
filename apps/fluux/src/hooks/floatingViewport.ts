export interface FloatingViewport {
  /** Right edge of the usable area in CSS pixels, left of any bar on that side. */
  width: number
  /** Bottom edge of the usable area in CSS pixels, above any bar on that edge. */
  height: number
  /** First usable y coordinate in CSS pixels, below the title bar and any bar on the top edge; omitted means zero. */
  top?: number
  /** First usable x coordinate in CSS pixels, right of any bar on the left edge; omitted means zero. */
  left?: number
}

let edgeProbe: HTMLElement | null = null

/**
 * The four --fluux-edge-* values resolved to pixels. One fixed probe resolves max(env(), native) for
 * us and stays after the page body, so the body's own children keep their positions. Only the first read
 * installs it, so call this from an effect or an event, never from render.
 */
function readEdges() {
  if (!edgeProbe?.isConnected) {
    edgeProbe = document.createElement('div')
    edgeProbe.setAttribute('aria-hidden', 'true')
    edgeProbe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;inset:0 auto auto 0;width:0;height:0;' +
      'padding:var(--fluux-edge-top,0px) var(--fluux-edge-right,0px) var(--fluux-edge-bottom,0px) var(--fluux-edge-left,0px)'
    document.documentElement.append(edgeProbe)
  }
  const style = getComputedStyle(edgeProbe)
  const read = (value: string) => parseFloat(value) || 0
  return { top: read(style.paddingTop), right: read(style.paddingRight), bottom: read(style.paddingBottom), left: read(style.paddingLeft) }
}

/**
 * The window less its title bar and the bars on all four edges, for every menu and pop-up placed in
 * script. The desktop app (data-tauri) reserves none: its macOS overlay title bar reports a top inset
 * that the title bar already accounts for.
 */
export function getFloatingViewport(): FloatingViewport {
  const style = getComputedStyle(document.documentElement)
  const height = style.getPropertyValue('--fluux-window-titlebar-height').trim()
  const titlebar = (parseFloat(height) || 0) * (height.endsWith('rem') ? parseFloat(style.fontSize) : 1)
  const edges = document.documentElement.dataset.tauri ? { top: 0, right: 0, bottom: 0, left: 0 } : readEdges()
  return {
    width: window.innerWidth - edges.right,
    height: window.innerHeight - edges.bottom,
    top: titlebar + edges.top,
    left: edges.left,
  }
}

export function limitFloatingHeight(element: HTMLElement, viewport: FloatingViewport, padding = 8): () => void {
  if (!viewport.top && viewport.height >= window.innerHeight) return () => {}
  const { maxHeight, overflowY } = element.style
  const limit = parseFloat(getComputedStyle(element).maxHeight)
  element.style.maxHeight = `${Math.min(Number.isFinite(limit) ? limit : Infinity, Math.max(0, viewport.height - (viewport.top ?? 0) - padding * 2))}px`
  element.style.overflowY = 'auto'
  return () => {
    element.style.maxHeight = maxHeight
    element.style.overflowY = overflowY
  }
}
