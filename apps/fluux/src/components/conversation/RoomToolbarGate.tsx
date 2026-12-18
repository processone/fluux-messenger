import { createContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'

export const RoomToolbarsPending = createContext(false)

// One schedule for the first populated list in each room. React can finish
// deferred work before the browser has painted the positioned message rows.
export function RoomToolbarGate({ children, hasMessages }: { children: ReactNode, hasMessages: boolean }) {
  const [pending, setPending] = useState(true)

  useLayoutEffect(() => {
    if (!pending || !hasMessages) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setPending(false))
    })
    // The browser chooses the next focus target immediately after keydown.
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Tab') flushSync(() => setPending(false))
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [pending, hasMessages])

  return <RoomToolbarsPending.Provider value={pending}>{children}</RoomToolbarsPending.Provider>
}
