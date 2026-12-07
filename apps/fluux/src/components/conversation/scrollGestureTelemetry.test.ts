import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Intent: FLM-1041 part 2 samples gestures the reader saw; a page that changed visibility stops its
// frames, so its open gesture is dropped.
describe('the live scroll gesture sampler', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** A gesture whose first movement takes 150 ms, which is worth a line. */
  async function slowGesture(whileOpen: () => void): Promise<string[]> {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { getScrollGestureSampler } = await import('./scrollGestureTelemetry')
    const sampler = getScrollGestureSampler()
    const context = { mountedRows: () => 40, residentMessages: () => 320, historyLoading: () => false }
    sampler.input(context, 'wheel', 100, 0, 0)
    vi.advanceTimersByTime(150)
    whileOpen()
    sampler.scrolled(40)
    vi.advanceTimersByTime(1000)
    return warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('[ScrollGesture]'))
  }

  it('writes the line of a slow gesture on a page that stayed visible', async () => {
    expect(await slowGesture(() => {})).toHaveLength(1)
  })

  it('drops the open gesture when the document reports a visibility change', async () => {
    expect(await slowGesture(() => document.dispatchEvent(new Event('visibilitychange')))).toEqual([])
  })
})
