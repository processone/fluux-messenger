import { useCallback, useEffect, useRef, useState } from 'react'

const FADE_MS = 500

export function useCelebrationDismiss(onComplete: () => void, duration: number) {
  const [isVisible, setIsVisible] = useState(true)
  const dismissingRef = useRef(false)

  const dismiss = useCallback(() => {
    if (dismissingRef.current) return
    dismissingRef.current = true
    setIsVisible(false)
  }, [])

  useEffect(() => {
    const timer = isVisible ? setTimeout(dismiss, duration) : setTimeout(onComplete, FADE_MS)
    // A replacement can mount while this overlay is already fading out.
    return () => clearTimeout(timer)
  }, [dismiss, duration, isVisible, onComplete])

  return { dismiss, dismissingRef, isVisible }
}
