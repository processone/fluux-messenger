import { afterEach, describe, expect, it, vi } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { setAndroidStatusBarTheme } from './statusBar'

const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

let restore = () => {}
afterEach(() => { restore(); invoke.mockReset().mockResolvedValue(undefined) })

// The Android status bar's clock and icons must be light over Fluux's dark theme and dark over its light theme.
describe('Android status bar theme boundary', () => {
  it.each(['light', 'dark'] as const)('sends %s to the native status bar', async theme => {
    restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    setAndroidStatusBarTheme(theme)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledExactlyOnceWith('android_status_bar_theme', { theme }))
  })

  it('keeps one command in flight and then sends only the latest theme', async () => {
    restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    let release = () => {}
    invoke.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    setAndroidStatusBarTheme('light')
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    setAndroidStatusBarTheme('light')
    setAndroidStatusBarTheme('dark')
    await Promise.resolve()
    expect(invoke).toHaveBeenCalledTimes(1)
    release()
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
    expect(invoke).toHaveBeenLastCalledWith('android_status_bar_theme', { theme: 'dark' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('sends a later theme after the native side rejected one', async () => {
    restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    invoke.mockRejectedValueOnce(new Error('No activity'))
    setAndroidStatusBarTheme('dark')
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    await new Promise(resolve => setTimeout(resolve, 0))
    setAndroidStatusBarTheme('light')
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
    expect(invoke).toHaveBeenLastCalledWith('android_status_bar_theme', { theme: 'light' })
  })

  it.each([{ shell: 'web', os: 'android' }, { shell: 'mobile', os: 'ios' }, { shell: 'desktop', os: 'windows' }] as const)('does nothing on $shell/$os', async host => {
    restore = setPlatformForTesting(host)
    setAndroidStatusBarTheme('dark')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(invoke).not.toHaveBeenCalled()
  })
})
