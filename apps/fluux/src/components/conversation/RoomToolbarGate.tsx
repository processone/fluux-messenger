import { createContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'

export const RoomToolbarMode = createContext<'deferred' | 'on-demand' | 'keyboard'>('deferred')

export function RoomToolbarGate({ children, hasMessages }: { children: ReactNode, hasMessages: boolean }) {
  const [keyboard, setKeyboard] = useState(false)

  useLayoutEffect(() => {
    if (keyboard || !hasMessages) return
    // The browser chooses the next focus target immediately after keydown.
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Tab') return
      // A trapped Tab must leave the dialog's return-focus target mounted.
      if (event.target instanceof Element && event.target.closest('[aria-modal="true"]')) return
      flushSync(() => setKeyboard(true))
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [keyboard, hasMessages])

  return <RoomToolbarMode.Provider value={keyboard ? 'keyboard' : 'on-demand'}>{children}</RoomToolbarMode.Provider>
}
