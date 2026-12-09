import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { useTauriCloseHandler } from './useTauriCloseHandler'
import { isShuttingDown, resetShutdownStateForTests } from '@/utils/appShutdown'
import { BADGE_DIAGNOSTICS_KEY, recordBadgeDiagnostic, resetBadgeDiagnosticsForTesting } from '@/utils/badgeDiagnostics'

// Captures the `graceful-shutdown` callback Rust would invoke on quit.
let shutdownHandler: (() => Promise<void>) | null = null
const mockListen = vi.fn(async (event: string, cb: () => Promise<void>) => {
  if (event === 'graceful-shutdown') shutdownHandler = cb
  return () => {}
})
const mockInvoke = vi.fn().mockResolvedValue(undefined)

vi.mock('@tauri-apps/api/event', () => ({ listen: (...a: unknown[]) => mockListen(...(a as [string, () => Promise<void>])) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => mockInvoke(...a) }))

// vi.hoisted so the (hoisted) vi.mock('@fluux/sdk', ...) factory below can
// reference the value directly (not inside a lazy closure) without a TDZ error.
const { mockFlush } = vi.hoisted(() => ({ mockFlush: vi.fn() }))

// Records whether shutdown was already marked, whether the flush had already
// run, and the saved badge journal, at the moment disconnect ran.
let shuttingDownAtDisconnect: boolean | null = null
let flushedAtDisconnect: boolean | null = null
let journalAtDisconnect: string | null = null
let recordWhileDisconnecting = false
const mockDisconnect = vi.fn(async () => {
  shuttingDownAtDisconnect = isShuttingDown()
  flushedAtDisconnect = mockFlush.mock.calls.length > 0
  journalAtDisconnect = localStorage.getItem(BADGE_DIAGNOSTICS_KEY)
  if (recordWhileDisconnecting) recordBadgeDiagnostic({ phase: 'badge-request', status: 'pending', count: 0 })
})

vi.mock('@fluux/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fluux/sdk')>()),
  useXMPPContext: () => ({ client: { disconnect: mockDisconnect } }),
  flushPersistentStorage: mockFlush,
}))

describe('useTauriCloseHandler — shutdown marking', () => {
  beforeEach(() => {
    shutdownHandler = null
    shuttingDownAtDisconnect = null
    flushedAtDisconnect = null
    journalAtDisconnect = null
    recordWhileDisconnecting = false
    resetBadgeDiagnosticsForTesting()
    localStorage.clear()
    mockDisconnect.mockClear()
    mockInvoke.mockReset().mockResolvedValue(undefined)
    mockFlush.mockClear()
    resetShutdownStateForTests()
    // The hook only registers on desktop platforms.
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Win32',
    })
  })

  afterEach(() => { resetBadgeDiagnosticsForTesting(); localStorage.clear() })

  // ★ The flag must be set BEFORE disconnect(), because disconnect()
  // synchronously flips the store to 'disconnected' — which is exactly what
  // remounts LoginScreen and arms its reload / auto-connect effects. Marking it
  // after the await would be too late to suppress them.
  it('marks shutdown before disconnecting', async () => {
    renderHook(() => useTauriCloseHandler())

    await waitFor(() => expect(shutdownHandler).not.toBeNull())

    // Control: nothing has marked shutdown before the event arrives.
    expect(isShuttingDown()).toBe(false)

    await shutdownHandler!()

    expect(mockDisconnect).toHaveBeenCalled()
    expect(shuttingDownAtDisconnect).toBe(true)
  })

  it('flushes persisted storage before disconnecting', async () => {
    renderHook(() => useTauriCloseHandler())
    await waitFor(() => expect(shutdownHandler).not.toBeNull())

    await shutdownHandler!()

    // Not merely "was called" — that passes with the flush placed AFTER
    // disconnect, where a 2s race and exit_app can beat it.
    expect(flushedAtDisconnect).toBe(true)
  })

  // The badge journal survives ordinary restarts, and quitting is one: its
  // write waits up to a second, which the quit does not.
  it('saves the badge journal before disconnecting, and what disconnecting records before exit', async () => {
    renderHook(() => useTauriCloseHandler())
    await waitFor(() => expect(shutdownHandler).not.toBeNull())
    recordBadgeDiagnostic({ phase: 'arrival', status: 'accepted', entityKind: 'chat', entityId: 'peer@example.test', messageKey: 'last-before-quit', unreadAfter: 1 })
    expect(localStorage.getItem(BADGE_DIAGNOSTICS_KEY)).not.toContain('"arrival"')
    recordWhileDisconnecting = true
    let journalAtExit: string | null = null
    mockInvoke.mockImplementation(async (command: unknown) => {
      if (command === 'exit_app') journalAtExit = localStorage.getItem(BADGE_DIAGNOSTICS_KEY)
    })

    await shutdownHandler!()

    expect(JSON.parse(journalAtDisconnect!)).toEqual([expect.objectContaining({ phase: 'arrival', status: 'accepted', unreadAfter: 1 })])
    expect(JSON.parse(journalAtExit!)).toEqual([
      expect.objectContaining({ phase: 'arrival', status: 'accepted', unreadAfter: 1 }),
      expect.objectContaining({ phase: 'badge-request', status: 'pending', count: 0 }),
    ])
  })

  it('still tears down the proxy and exits after disconnect', async () => {
    renderHook(() => useTauriCloseHandler())

    await waitFor(() => expect(shutdownHandler).not.toBeNull())
    await shutdownHandler!()

    expect(mockInvoke).toHaveBeenCalledWith('stop_xmpp_proxy')
    expect(mockInvoke).toHaveBeenCalledWith('exit_app')
  })
})
