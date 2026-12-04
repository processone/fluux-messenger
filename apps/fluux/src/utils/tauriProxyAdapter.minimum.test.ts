import { afterEach, describe, expect, it, vi } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { tauriProxyAdapter } from './tauriProxyAdapter'

const native = vi.hoisted(() => ({ invoke: vi.fn(async () => ({ url: 'ws://127.0.0.1:54321' })) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
let restore: (() => void) | undefined
afterEach(() => { restore?.(); vi.clearAllMocks() })

// Desktop-only enforcement must reach the native command with its policy,
// without changing legacy calls or advertising unqualified mobile support.
describe('minimum policy native boundary', () => {
  it('passes the numbered requirement to the real adapter command', async () => {
    restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    expect(tauriProxyAdapter.supportsMinimumConnectionLevel).toBe(true)
    await tauriProxyAdapter.startProxy('tls://127.0.0.1:5223', { minimumLevel: 3 })
    expect(native.invoke).toHaveBeenCalledWith('start_xmpp_proxy', { server: 'tls://127.0.0.1:5223', minimumLevel: 3 })
  })
  it('keeps No minimum commands unchanged', async () => {
    await tauriProxyAdapter.startProxy('tls://127.0.0.1:5223')
    expect(native.invoke).toHaveBeenCalledWith('start_xmpp_proxy', { server: 'tls://127.0.0.1:5223' })
  })
  it('does not advertise mobile enforcement before its separate qualification', () => {
    restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    expect(tauriProxyAdapter.supportsMinimumConnectionLevel).toBe(false)
  })
})
