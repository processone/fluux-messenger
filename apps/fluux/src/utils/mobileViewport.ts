import { isMobileDevice } from '@/platform'

/** Phone browsers can keep the layout viewport taller than the area above the keyboard.
 * Safari and WKWebView can also pan that viewport despite overflow:hidden;
 * using the visible height without its top offset would still clip the app.
 */
export function installMobileViewport(): () => void {
  const viewport = window.visualViewport
  const root = document.getElementById('root')
  if (!isMobileDevice() || !viewport || !root) return () => {}

  const previous = {
    position: root.style.position,
    top: root.style.top,
    left: root.style.left,
    right: root.style.right,
    height: root.style.height,
  }

  const update = () => {
    // Preserve the full layout while zooming; resizing to the magnified area
    // would reflow content and prevent the user from panning over it.
    if (viewport.scale !== 1) return
    Object.assign(root.style, {
      position: 'fixed',
      top: `${viewport.offsetTop}px`,
      left: '0',
      right: '0',
      height: `${viewport.height}px`,
    })
  }

  viewport.addEventListener('resize', update)
  viewport.addEventListener('scroll', update)
  update()

  return () => {
    viewport.removeEventListener('resize', update)
    viewport.removeEventListener('scroll', update)
    Object.assign(root.style, previous)
  }
}
