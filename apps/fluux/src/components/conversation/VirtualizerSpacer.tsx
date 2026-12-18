import { useLayoutEffect, useRef, type ReactNode } from 'react'

interface VirtualizerSpacerProps {
  height: number
  commitLayout: (commit: () => void) => void
  children: ReactNode
}

export function VirtualizerSpacer({ height, commitLayout, children }: VirtualizerSpacerProps) {
  const elementRef = useRef<HTMLDivElement | null>(null)
  const initialStyle = useRef({ height, position: 'relative' as const, width: '100%' }).current

  useLayoutEffect(() => {
    const element = elementRef.current
    const nextHeight = `${height}px`
    if (!element || element.style.height === nextHeight) return
    // A spacer shrink can clamp scrollTop before a later row commit grows the range again.
    // Observe the write synchronously, while that reduced range is still visible.
    commitLayout(() => { element.style.height = nextHeight })
  }, [height, commitLayout])

  return <div ref={elementRef} data-virtualizer-spacer style={initialStyle}>{children}</div>
}
