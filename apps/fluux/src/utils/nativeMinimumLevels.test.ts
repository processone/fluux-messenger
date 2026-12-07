import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NATIVE_LEVELS_WAIT_MS, availableMinimumLevels, loadNativeMinimumLevels, waitForNativeLevels, whenNativeLevelsKnown } from './nativeMinimumLevels'

const native = vi.hoisted(() => ({ reply: null as null | ((levels: number[]) => void) }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: () => new Promise<number[]>(resolve => { native.reply = resolve }),
}))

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

describe('whenNativeLevelsKnown', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  // The shell may already be showing when the answer comes; a numbered attempt that started
  // meanwhile must decide on that answer, not on its absence.
  it('settles with a reply that arrives after the shell rendered, and not before', async () => {
    const loading = loadNativeMinimumLevels()
    const rendered = vi.fn()
    void waitForNativeLevels(loading).then(rendered)
    const known = vi.fn()
    void whenNativeLevelsKnown('alex@xmpp.fixture.test').then(known)
    await vi.advanceTimersByTimeAsync(NATIVE_LEVELS_WAIT_MS + 1)
    expect(rendered).toHaveBeenCalledTimes(1)
    expect(known).not.toHaveBeenCalled()
    expect(availableMinimumLevels()).toEqual([])
    native.reply?.([1, 2])
    await vi.advanceTimersByTimeAsync(0)
    expect(known).toHaveBeenCalledTimes(1)
    expect(availableMinimumLevels()).toEqual([1, 2])
  })
})

describe('whenNativeLevelsKnown without any reply', () => {
  // The approved plan separates a missing answer from a definitive one: waiting never turns into "unsupported".
  it('keeps waiting, and keeps the levels unreported, however long the reply takes', async () => {
    vi.useFakeTimers()
    vi.resetModules()
    const fresh = await import('./nativeMinimumLevels')
    const known = vi.fn()
    void fresh.whenNativeLevelsKnown('alex@xmpp.fixture.test').then(known)
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(known).not.toHaveBeenCalled()
    expect(fresh.availableMinimumLevels()).toEqual([])
    vi.useRealTimers()
  })

  // The approved plan keys the floor per account: another account's save is not an answer for this one.
  it('ignores another account’s save, and settles for its own or when the attempt is retired', async () => {
    vi.resetModules()
    localStorage.clear()
    const fresh = await import('./nativeMinimumLevels')
    const floor = await import('./connectionMinimum')
    const own = vi.fn()
    const retired = vi.fn()
    const attempt = new AbortController()
    void fresh.whenNativeLevelsKnown('alex@xmpp.fixture.test').then(own)
    void fresh.whenNativeLevelsKnown('alex@xmpp.fixture.test', attempt.signal).then(retired)
    await floor.commitConnectionMinimum('sam@xmpp.fixture.test', 2)
    expect(own).not.toHaveBeenCalled()
    expect(retired).not.toHaveBeenCalled()
    attempt.abort()
    await Promise.resolve()
    expect(retired).toHaveBeenCalledTimes(1)
    expect(own).not.toHaveBeenCalled()
    await floor.commitConnectionMinimum('Alex@XMPP.fixture.test', 0)
    expect(own).toHaveBeenCalledTimes(1)
  })
})
