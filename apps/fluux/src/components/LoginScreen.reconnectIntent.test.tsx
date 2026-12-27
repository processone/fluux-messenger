import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { LoginScreen } from './LoginScreen'
import { markLoggedOut, markConnectActive } from '@/utils/reconnectIntent'
import { getCredentials } from '@/utils/keychain'
import { LAUNCH_LINK_WAIT_MS } from '@/utils/deepLinkRouter'

const mockConnect = vi.fn().mockResolvedValue(undefined)

// Tauri + saved keychain credentials => the keychain auto-connect effect arms.
vi.mock('@fluux/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fluux/sdk')>()),
  useConnectionStatus: () => ({ status: 'offline', error: null }),
  useConnectionActions: () => ({ connect: mockConnect }),
  useXMPPContext: () => ({ client: { subscribe: () => () => {} } }),
  deleteFastToken: vi.fn(),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}))
vi.mock('@/hooks', () => ({ useWindowDrag: () => ({ dragRegionProps: {} }) }))
vi.mock('@/utils/sessionStorage', () => ({ saveSession: vi.fn() }))
vi.mock('@/utils/xmppResource', () => ({ getResource: () => 'test-resource' }))
import { setPlatformForTesting } from '@/platform'

// These suites describe the desktop app: keychain auto-connect and the
// webview reload before a second login are both desktop-only behaviours.
let restorePlatform: (() => void) | undefined
beforeEach(() => {
  restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
})
afterEach(() => {
  restorePlatform?.()
})
vi.mock('@/utils/keychain', () => ({
  hasSavedCredentials: () => true,
  getCredentials: vi.fn().mockResolvedValue({
    jid: 'user@example.com',
    password: 'secret',
    server: 'wss://example.com/ws',
  }),
  saveCredentials: vi.fn(),
  deleteCredentials: vi.fn(),
}))
vi.mock('@/config/wellKnownServers', () => ({
  getConnectionServerOptions: (jid: string, server: string) => ({
    server: server || jid.split('@')[1] || '',
    fallbackWebSocketUrl: undefined,
  }),
}))
vi.mock('@/stores/encryptionSettingsStore', () => ({ isOpenpgpEnabled: () => false }))

describe('LoginScreen — keychain auto-connect respects reconnect intent', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    mockConnect.mockClear()
  })

  // Positive control: proves the keychain auto-connect path actually fires here,
  // so the "not called" assertion below is meaningful.
  it('auto-connects from the keychain when intent is active', async () => {
    markConnectActive()

    render(<LoginScreen />)

    await waitFor(() => expect(mockConnect).toHaveBeenCalled())
  })

  // ★ After an explicit logout, the keychain must not silently log the user back
  // in — even if keychain credential deletion lost its race and creds remain.
  it('does NOT auto-connect from the keychain after logout (intent = logged-out)', async () => {
    markLoggedOut()

    render(<LoginScreen />)

    // Give the credential-load + auto-connect effects time to run.
    await new Promise((r) => setTimeout(r, 50))

    expect(mockConnect).not.toHaveBeenCalled()
  })
})

// FLM-2167 review: Android's logout opens the form before its erase runs, and
// the erase can fail; the eye button would show a password loaded meanwhile.
// The other platforms still load it, as before (their erasure is tracked apart).
describe.each([
  ['mobile', 'android', ''],
  ['desktop', 'macos', 'secret'],
] as const)('LoginScreen — saved password after logout on %s %s', (shell, os, shown) => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    mockConnect.mockClear()
    vi.mocked(getCredentials).mockClear()
    restorePlatform?.()
    restorePlatform = setPlatformForTesting({ shell, os })
  })

  // Desktop first waits for a link that opened the app.
  const formReady = (container: HTMLElement) =>
    waitFor(() => expect(container.querySelector('#jid')).toBeEnabled(), { timeout: LAUNCH_LINK_WAIT_MS + 1000 })

  it(`shows "${shown}" in the password field when the form opens after logout`, async () => {
    markLoggedOut()

    const { container } = render(<LoginScreen />)
    await formReady(container)

    expect(getCredentials).toHaveBeenCalledTimes(shown ? 1 : 0)
    expect(container.querySelector('#password')).toHaveValue(shown)
  })

  it(`shows "${shown}" for a saved password that arrives after logout began`, async () => {
    markConnectActive()
    let answer!: (credentials: Awaited<ReturnType<typeof getCredentials>>) => void
    vi.mocked(getCredentials).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))

    const { container } = render(<LoginScreen />)
    await waitFor(() => expect(getCredentials).toHaveBeenCalled(), { timeout: LAUNCH_LINK_WAIT_MS + 1000 })
    markLoggedOut()
    answer({ jid: 'user@example.com', password: 'secret', server: 'wss://example.com/ws' })
    await formReady(container)

    expect(container.querySelector('#password')).toHaveValue(shown)
    expect(mockConnect).not.toHaveBeenCalled()
  })
})
