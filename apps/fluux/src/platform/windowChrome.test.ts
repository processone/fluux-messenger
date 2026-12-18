import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { setPlatformForTesting, type PlatformOS, type PlatformShell } from './index'
import { DEFAULT_WINDOW_TITLE, detectWindowChrome, setCustomWindowChromeForTesting, useCustomWindowChrome } from './windowChrome'

const isDecorated = vi.fn<() => Promise<boolean>>()
const setTitle = vi.fn<(title: string) => Promise<void>>()
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ isDecorated, setTitle }),
}))

describe('window chrome detection', () => {
  let restorePlatform: (() => void) | undefined
  let restoreChrome: (() => void) | undefined

  function host(shell: PlatformShell, os: PlatformOS) {
    restorePlatform = setPlatformForTesting({ shell, os })
  }

  beforeEach(() => {
    isDecorated.mockReset()
    setTitle.mockReset().mockResolvedValue(undefined)
    // Every case starts from, and is restored to, native chrome.
    restoreChrome = setCustomWindowChromeForTesting(false)
  })

  afterEach(() => {
    restoreChrome?.()
    restorePlatform?.()
    restorePlatform = undefined
  })

  it('clears the previous native title after a WebView reload before exposing custom chrome', async () => {
    host('desktop', 'windows')
    isDecorated.mockResolvedValue(false)
    let title = 'Fluux Messenger — Design Review'
    let finishReset!: () => void
    const reset = new Promise<void>((resolve) => { finishReset = resolve })
    setTitle.mockImplementation(async (nextTitle) => {
      await reset
      title = nextTitle
    })
    const { result } = renderHook(() => useCustomWindowChrome())
    expect(result.current).toBe(false)

    await act(async () => {
      const detection = detectWindowChrome()
      try {
        await waitFor(() => expect(setTitle).toHaveBeenCalled())
        expect(document.documentElement.dataset.windowChrome).toBeUndefined()
      } finally {
        finishReset()
        await detection
      }
    })

    expect(title).toBe(DEFAULT_WINDOW_TITLE)
    expect(result.current).toBe(true)
    expect(document.documentElement.dataset.windowChrome).toBe('custom')
  })

  it('still exposes custom chrome when Windows refuses the title reset', async () => {
    host('desktop', 'windows')
    isDecorated.mockResolvedValue(false)
    setTitle.mockRejectedValue(new Error('not allowed'))
    const { result } = renderHook(() => useCustomWindowChrome())

    await act(() => detectWindowChrome())

    expect(setTitle).toHaveBeenCalledWith(DEFAULT_WINDOW_TITLE)
    expect(result.current).toBe(true)
  })

  it('stays native when the Windows window still has its frame', async () => {
    host('desktop', 'windows')
    isDecorated.mockResolvedValue(true)
    const { result } = renderHook(() => useCustomWindowChrome())

    await act(() => detectWindowChrome())

    expect(result.current).toBe(false)
    expect(document.documentElement.dataset.windowChrome).toBeUndefined()
    expect(setTitle).not.toHaveBeenCalled()
  })

  it('stays native when the window cannot be asked', async () => {
    host('desktop', 'windows')
    isDecorated.mockRejectedValue(new Error('not allowed'))
    const { result } = renderHook(() => useCustomWindowChrome())

    await act(() => detectWindowChrome())

    expect(result.current).toBe(false)
  })

  it.each([
    ['desktop', 'macos'],
    ['desktop', 'linux'],
    ['web', 'windows'],
  ] as const)('never asks on %s %s, even if the window would report no frame', async (shell, os) => {
    host(shell, os)
    isDecorated.mockResolvedValue(false)
    const { result } = renderHook(() => useCustomWindowChrome())

    await act(() => detectWindowChrome())

    expect(isDecorated).not.toHaveBeenCalled()
    expect(setTitle).not.toHaveBeenCalled()
    expect(result.current).toBe(false)
  })
})
