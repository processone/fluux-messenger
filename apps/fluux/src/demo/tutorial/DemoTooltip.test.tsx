import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DemoTooltip } from './DemoTooltip'
import { getTutorialStep } from './tutorialSteps'

// When the window reserves a top inset, such as the Android status bar in landscape, the
// tutorial bubble limits its height and scrolls. Its pointer arrow and completion badge are
// drawn past the bubble's edge, so anything that scrolls around them would cut them off.

/** The nearest ancestor that clips its content, which is where a scroller cuts drawing off. */
function clippingAncestor(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    if (!['', 'visible'].includes(getComputedStyle(node).overflowY)) return node
  }
  return null
}

afterEach(() => {
  document.getElementById('root')?.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('DemoTooltip under a top inset', () => {
  it('scrolls only its text, so the arrow and the completion badge stay drawn', () => {
    vi.useFakeTimers()
    vi.stubGlobal('innerHeight', 360)
    const root = document.createElement('div')
    root.id = 'root'
    root.style.paddingTop = '24px'
    document.body.appendChild(root)
    const step = getTutorialStep('welcome-hint')!

    render(<DemoTooltip step={step} onSkip={vi.fn()} onComplete={vi.fn()} />)

    const scroller = clippingAncestor(screen.getByRole('button', { name: 'Skip' }))
    // 360 px window, less the 24 px inset, the 12 px margins and the bubble's 12 px padding.
    expect(scroller?.style.maxHeight).toBe('288px')
    expect(clippingAncestor(screen.getByTestId('demo-tooltip-arrow'))).toBeNull()

    act(() => { vi.advanceTimersByTime(8_000) })
    expect(clippingAncestor(screen.getByTestId('demo-tooltip-done'))).toBeNull()
  })
})
