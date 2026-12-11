import { useRef, type TouchEvent } from 'react'
import { platform } from '@/platform'

const TOUCH_SLOP = 12

interface RowTouch {
  row: Element
  id: number
  x: number
  y: number
  moved: boolean
}

export function useIosSidebarTouchRelease() {
  const active = useRef<RowTouch | null>(null)
  const host = platform()

  return (event: TouchEvent) => {
    if (host.shell !== 'mobile' || host.os !== 'ios') return

    if (event.type === 'touchstart') {
      const touch = event.changedTouches[0]
      active.current = event.touches.length === 1 && touch
        ? { row: event.currentTarget, id: touch.identifier, x: touch.clientX, y: touch.clientY, moved: false }
        : null
      return
    }

    const origin = active.current
    if (!origin || origin.row !== event.currentTarget) return
    const touch = Array.from(event.changedTouches).find(({ identifier }) => identifier === origin.id)
    if (!touch) return

    if (event.type === 'touchcancel' || event.type === 'touchend') active.current = null
    if (event.type === 'touchcancel') return

    origin.moved ||= Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) >= TOUCH_SLOP
    // Cancel the moved release before WebKit synthesizes its click, not the scroll gesture.
    if (event.type === 'touchend' && event.cancelable && origin.moved) event.preventDefault()
  }
}
