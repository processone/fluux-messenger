import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NATIVE_LEVELS_WAIT_MS, waitForNativeLevels } from './nativeMinimumLevels'

describe('waitForNativeLevels', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  // The approved plan keeps recovery usable while the capability read is pending, so a reply
  // that never comes must not hold the first render.
  it('lets the app render when the native query never answers', async () => {
    const rendered = vi.fn()
    void waitForNativeLevels(new Promise<void>(() => {})).then(rendered)
    await vi.advanceTimersByTimeAsync(NATIVE_LEVELS_WAIT_MS - 1)
    expect(rendered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(rendered).toHaveBeenCalledTimes(1)
  })

  it('renders as soon as the answer arrives, before the wait is over', async () => {
    let answer!: () => void
    const rendered = vi.fn()
    void waitForNativeLevels(new Promise<void>(resolve => { answer = resolve })).then(rendered)
    await vi.advanceTimersByTimeAsync(100)
    expect(rendered).not.toHaveBeenCalled()
    answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(rendered).toHaveBeenCalledTimes(1)
  })
})
