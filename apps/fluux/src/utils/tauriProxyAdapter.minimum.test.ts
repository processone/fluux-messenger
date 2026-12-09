import { afterEach, describe, expect, it, vi } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { tauriProxyAdapter } from './tauriProxyAdapter'
import { loadNativeMinimumLevels } from './nativeMinimumLevels'

const native = vi.hoisted(() => ({
  invoke: vi.fn(async (command: string): Promise<unknown> => command === 'get_xmpp_minimum_levels' ? [1, 2, 3] : { url: 'ws://127.0.0.1:54321' }),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
let restore: (() => void) | undefined
afterEach(() => { restore?.(); vi.clearAllMocks() })

// Desktop-only enforcement must reach the native command with its policy,
// without changing legacy calls or advertising unqualified mobile support.
describe('minimum policy native boundary', () => {
  it('passes the numbered requirement to the real adapter command', async () => {
    restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    expect(tauriProxyAdapter.supportsMinimumConnectionLevel).toBe(false)
    await loadNativeMinimumLevels()
    expect(tauriProxyAdapter.supportsMinimumConnectionLevel).toBe(true)
    expect(tauriProxyAdapter.supportsMinimumLevel?.(3)).toBe(true)
    await tauriProxyAdapter.startProxy('tls://127.0.0.1:5223', { minimumLevel: 3 })
    expect(native.invoke).toHaveBeenCalledWith('start_xmpp_proxy', { server: 'tls://127.0.0.1:5223', minimumLevel: 3 })
  })
  it('keeps No minimum commands unchanged', async () => {
    await tauriProxyAdapter.startProxy('tls://127.0.0.1:5223')
    expect(native.invoke).toHaveBeenCalledWith('start_xmpp_proxy', { server: 'tls://127.0.0.1:5223' })
  })
  it('advertises only what the native build reports, never Level 3 on a classical mobile build', async () => {
    restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    native.invoke.mockImplementationOnce(async () => [])
    await loadNativeMinimumLevels()
    expect(tauriProxyAdapter.supportsMinimumConnectionLevel).toBe(false)
    native.invoke.mockImplementationOnce(async () => [1, 2])
    await loadNativeMinimumLevels()
    expect(tauriProxyAdapter.supportsMinimumConnectionLevel).toBe(true)
    expect(tauriProxyAdapter.supportsMinimumLevel?.(2)).toBe(true)
    expect(tauriProxyAdapter.supportsMinimumLevel?.(3)).toBe(false)
  })
})
