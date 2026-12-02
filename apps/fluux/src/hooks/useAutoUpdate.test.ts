import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetPlatformDetection } from '@/platform'
import { getVisibleCategories } from '@/components/settings-components/types'
import { useDesktopUpdateStore } from '@/stores/desktopUpdateStore'
import { useAutoUpdate } from './useAutoUpdate'

const { invoke, relaunch } = vi.hoisted(() => ({ invoke: vi.fn(), relaunch: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class { onmessage = () => {} } }))
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch }))
const installed = { channel: 'stable' as const, installedVersion: '0.19.0', version: null, releaseNotes: null, waitingForStable: false, noRelease: false, downloaded: false }
const offered = { ...installed, version: '0.20.0', releaseNotes: 'Desktop update' }

// #1386 and the accepted channel plan: communication support retains the single native updater.
describe('communication-enabled shared updater', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    vi.stubGlobal('__TAURI_OS_PLUGIN_INTERNALS__', { platform: 'macos' })
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })
    useDesktopUpdateStore.setState({ ...installed, available: false, checking: false, switching: false, downloading: false, progress: 0, error: null, initialized: false })
    invoke.mockReset().mockImplementation(async (command: string) => command === 'desktop_update_state' ? installed : command === 'desktop_update_check' ? offered : undefined)
    relaunch.mockReset().mockResolvedValue(undefined)
    resetPlatformDetection()
  })
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); resetPlatformDetection() })

  it.each([true, undefined])('retains Updates, checks and installation with communication marker %s', async marker => {
    vi.stubGlobal('__FLUUX_COMMUNICATION__', marker)
    const { result } = renderHook(() => useAutoUpdate({ autoCheck: true }))
    expect(result.current.updaterEnabled).toBe(true)
    expect(getVisibleCategories().map(category => category.id)).toContain('updates')
    await act(async () => { await vi.runOnlyPendingTimersAsync() })
    expect(invoke.mock.calls.filter(([command]) => command === 'desktop_update_check')).toHaveLength(1)
    expect(result.current.available).toBe(true)
    await act(async () => { await result.current.checkForUpdate() })
    expect(invoke.mock.calls.filter(([command]) => command === 'desktop_update_check')).toHaveLength(2)
    await act(async () => { await result.current.downloadAndInstall() })
    expect(invoke.mock.calls.filter(([command]) => command === 'desktop_update_install')).toHaveLength(1)
    await act(async () => { await result.current.relaunchApp() })
    expect(relaunch).toHaveBeenCalledOnce()
  })

  it('shares offers across callers and ignores the old check after a channel switch', async () => {
    const startup = renderHook(() => useAutoUpdate())
    const settings = renderHook(() => useAutoUpdate())
    await act(async () => { await Promise.resolve() })
    let resolveOld!: (value: typeof offered) => void
    const old = new Promise<typeof offered>(resolve => { resolveOld = resolve })
    invoke.mockImplementation((command: string) => command === 'desktop_update_check' ? old : Promise.resolve())
    let check!: Promise<void>
    await act(async () => { check = startup.result.current.checkForUpdate(); await Promise.resolve() })
    invoke.mockImplementation(async (command: string) => command === 'desktop_update_check' ? { ...installed, channel: 'beta' } : undefined)
    await act(async () => { await settings.result.current.setUpdateChannel('beta') })
    expect(startup.result.current.channel).toBe('beta')
    await act(async () => { resolveOld(offered); await check })
    expect(startup.result.current.available).toBe(false)
    expect(settings.result.current.releaseNotes).toBeNull()
    expect(startup.result.current.checking).toBe(false)
    expect(invoke.mock.calls.some(([command]) => command === 'desktop_update_install')).toBe(false)
  })

  it('clears a withdrawn offer and refuses switching while awaiting restart', async () => {
    const { result } = renderHook(() => useAutoUpdate())
    await act(async () => { await result.current.checkForUpdate() })
    invoke.mockResolvedValueOnce(installed)
    await act(async () => { await result.current.checkForUpdate() })
    expect(result.current.available).toBe(false)
    expect(result.current.version).toBeNull()
    expect(result.current.releaseNotes).toBeNull()
    await act(async () => { await result.current.checkForUpdate(); await result.current.downloadAndInstall() })
    const calls = invoke.mock.calls.length
    await act(async () => { await result.current.setUpdateChannel('beta') })
    expect(invoke.mock.calls).toHaveLength(calls)
    expect(result.current.channel).toBe('stable')
  })
  // Review repair: native rejection invalidates the offer but leaves feedback for the open modal.
  it('clears a rejected install candidate and retains its error for presentation', async () => {
    const { result } = renderHook(() => useAutoUpdate())
    await act(async () => { await result.current.checkForUpdate() })
    invoke.mockRejectedValueOnce(new Error('Invalid signature'))
    await act(async () => { await result.current.downloadAndInstall() })
    expect(result.current.available).toBe(false)
    expect(result.current.version).toBeNull()
    expect(result.current.releaseNotes).toBeNull()
    expect(result.current.error).toBe('update.errorGeneric')
    const calls = invoke.mock.calls.length
    await act(async () => { await result.current.downloadAndInstall() })
    expect(invoke.mock.calls).toHaveLength(calls)
  })

})
