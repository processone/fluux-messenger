// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useCelebrationDismiss } from './useCelebrationDismiss'

it('cancels the fading celebration’s completion when a new one replaces it', () => {
  vi.useFakeTimers()
  try {
    const first = vi.fn()
    const before = renderHook(() => useCelebrationDismiss(first, 6000))
    act(before.result.current.dismiss)
    before.unmount()

    const second = vi.fn()
    const after = renderHook(() => useCelebrationDismiss(second, 6000))
    act(() => vi.advanceTimersByTime(500))
    expect(first).not.toHaveBeenCalled()
    expect(after.result.current.isVisible).toBe(true)
    after.unmount()
  } finally {
    vi.useRealTimers()
  }
})
