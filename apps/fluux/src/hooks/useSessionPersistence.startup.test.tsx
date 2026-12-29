import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { StrictMode } from 'react'
import { renderHook, waitFor, act } from '@testing-library/react'
import { ConnectionError, type ConnectionStatus } from '@fluux/sdk'
import { useSessionPersistence, startupReconnectExpected } from './useSessionPersistence'
import { getSession, saveSession, updateSessionPassword } from '@/utils/sessionStorage'
import { markLoggedOut, markConnectActive } from '@/utils/reconnectIntent'
import { setPlatformForTesting } from '@/platform'
import { AndroidPushInvalidationError } from '@/platform/android/push'
import { useLoginPrefillStore } from '@/stores/loginPrefillStore'
import { resetDeepLinkRouterForTests, takeQueuedDeepLinks } from '@/utils/deepLinkRouter'
import { resetShutdownStateForTests, markShuttingDown } from '@/utils/appShutdown'

// Source: captain FLM-13 — « A la réouverture, l'écran de connexion apparait
// brièvement, même quand on a toutes les infos pour se reconnecter en auto.
// On ne devrait revenir à cet écran que lorsque qu'il y a un vrai problème de
// reconnection » — and the decisions kept from its review: a login link
// replaces the saved account at any moment during startup; room-join and
// message links are navigation only.
//
// useSessionPersistence is the single owner of the startup reconnect. These
// tests drive it with the real deep link router and a mocked SDK connect.

const mockConnect = vi.fn()
const mockDisconnect = vi.fn()
const mockGetCredentials = vi.fn()
const mockPrewarm = vi.fn()
const mockGetCurrentUrls = vi.fn()
const mockOnOpenUrl = vi.fn()
const statusHolder = { value: 'disconnected' as ConnectionStatus }
// The SDK client's announcement that the server accepted a sign-in.
const signInListeners = new Set<(event: { jid: string }) => void>()
function announceSignIn(event: { jid: string }): void {
  for (const listener of [...signInListeners]) listener(event)
}
const pushGate: { wait: Promise<void> | null } = { wait: null }

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'fr' } }),
}))
vi.mock('@/utils/keychain', async (importOriginal) => ({
  hasSavedCredentials: (await importOriginal<typeof import('@/utils/keychain')>()).hasSavedCredentials,
  getCredentials: (...args: unknown[]) => mockGetCredentials(...args),
}))
vi.mock('@/utils/openpgpPrewarm', () => ({
  prewarmOpenpgpUnlock: (...args: unknown[]) => { mockPrewarm(...args); return Promise.resolve() },
}))
vi.mock('@tauri-apps/plugin-deep-link', () => ({
  getCurrent: () => mockGetCurrentUrls(),
  onOpenUrl: (...args: unknown[]) => mockOnOpenUrl(...args),
}))
vi.mock('@/hooks/useNativePush', () => ({
  prepareNativePushAccount: () => pushGate.wait ?? Promise.resolve(),
}))
vi.mock('@fluux/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fluux/sdk')>()
  return {
    ...actual,
    // A connect() that succeeds has had its sign-in accepted by then, unless
    // it handed a failed attempt to the automatic reconnection (status
    // 'reconnecting'): that one is accepted later, if at all.
    useConnectionActions: () => ({
      connect: async (options: { jid: string }) => {
        const result = await mockConnect(options)
        if (statusHolder.value !== 'reconnecting') announceSignIn({ jid: options.jid })
        return result
      },
    }),
    useXMPPContext: () => ({
      client: {
        disconnect: mockDisconnect,
        profile: { restoreOwnAvatarFromCache: vi.fn() },
        subscribe: (_event: string, listener: (event: { jid: string }) => void) => {
          signInListeners.add(listener)
          return () => { signInListeners.delete(listener) }
        },
      },
    }),
    connectionStore: {
      getState: () => ({ status: statusHolder.value, jid: null, setStatus: vi.fn(), setError: vi.fn() }),
      subscribe: vi.fn(() => vi.fn()),
    },
  }
})
vi.mock('@fluux/sdk/react', () => ({
  useConnectionStore: (selector: (s: unknown) => unknown) => selector({
    status: statusHolder.value, setServerInfo: vi.fn(), setHttpUploadService: vi.fn(),
    setOwnNickname: vi.fn(), updateOwnResource: vi.fn(),
  }),
  useRosterStore: (selector: (s: unknown) => unknown) => selector({ setContacts: vi.fn() }),
}))

const JID = 'user@example.com'
// Android keeps its own store; iPhone and macOS stand for the other keychains,
// which share this code.
const SAVED_PASSWORD_PLATFORMS = [
  { name: 'iPhone', shell: 'mobile', os: 'ios' },
  { name: 'macOS', shell: 'desktop', os: 'macos' },
  { name: 'Android', shell: 'mobile', os: 'android' },
] as const
const LOGIN_LINK = 'xmpp:alice@other.example?connect;server=wss://other.example/ws'
const JOIN_LINK = 'xmpp:team@conference.example.com?join'

// A password is saved only from a Remember me sign-in, whose choice the form saves.
function seedKeychain(jid = JID, server = 'example.com'): void {
  localStorage.setItem('xmpp-remember-me', 'true')
  localStorage.setItem('xmpp-has-saved-credentials', 'true')
  localStorage.setItem('xmpp-last-jid', jid)
  localStorage.setItem('xmpp-last-server', server)
}
function seedFastToken(jid = JID, server = 'example.com'): void {
  localStorage.setItem('xmpp-remember-me', 'true')
  localStorage.setItem('xmpp-last-jid', jid)
  localStorage.setItem('xmpp-last-server', server)
  localStorage.setItem(`fluux:fast-token:${jid}`, JSON.stringify({
    mechanism: 'HT-SHA-256-NONE', token: 'tok', expiry: new Date(Date.now() + 86_400_000).toISOString(),
  }))
}
/** A connect() the test settles itself, as the server would. */
function pendingConnect() {
  let settle: { resolve: () => void; reject: (err: Error) => void } = { resolve: () => {}, reject: () => {} }
  mockConnect.mockImplementation(() => {
    statusHolder.value = 'connecting'
    return new Promise<void>((resolve, reject) => { settle = { resolve, reject } })
  })
  return { resolve: () => settle.resolve(), reject: (err: Error) => settle.reject(err) }
}
/** The one live deep-link listener the router installed. */
function liveListener(): (urls: string[]) => void {
  const cb = mockOnOpenUrl.mock.calls[0]?.[0]
  if (!cb) throw new Error('router listener not installed')
  return cb
}
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve() })
}

describe('useSessionPersistence — startup owner', () => {
  let restorePlatform: () => void

  beforeEach(() => {
    restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    localStorage.clear()
    sessionStorage.clear()
    statusHolder.value = 'disconnected'
    pushGate.wait = null
    mockConnect.mockReset().mockImplementation(() => { statusHolder.value = 'online'; return Promise.resolve(null) })
    mockDisconnect.mockReset().mockImplementation(() => { statusHolder.value = 'disconnected'; return Promise.resolve() })
    mockGetCredentials.mockReset().mockResolvedValue({ jid: JID, password: 'pw', server: 'example.com' })
    mockPrewarm.mockReset()
    mockGetCurrentUrls.mockReset().mockResolvedValue(null)
    mockOnOpenUrl.mockReset().mockResolvedValue(() => {})
    resetDeepLinkRouterForTests()
    resetShutdownStateForTests()
    useLoginPrefillStore.getState().clearPrefill()
    markConnectActive()
  })
  afterEach(() => {
    restorePlatform()
  })

  describe.each([
    { name: 'web', shell: 'web', os: 'other', nativeKeepalive: false, nativeKeychain: false },
    { name: 'desktop', shell: 'desktop', os: 'macos', nativeKeepalive: true, nativeKeychain: true },
    { name: 'iOS', shell: 'mobile', os: 'ios', nativeKeepalive: false, nativeKeychain: true },
  ] as const)('connection options on $name', ({ shell, os, nativeKeepalive, nativeKeychain }) => {
    const jid = 'user@process-one.net'
    const commonOptions = {
      jid,
      server: 'process-one.net',
      fallbackWebSocketUrl: 'wss://chat.process-one.net/xmpp',
      resource: 'fluux-w12345',
      lang: 'fr',
    }

    beforeEach(() => {
      setPlatformForTesting({ shell, os })
      // Both stores carry the same valid resource to make forwarding observable
      // regardless of whether the host has a stable install identity.
      sessionStorage.setItem('xmpp-resource', commonOptions.resource)
      localStorage.setItem('xmpp-resource', commonOptions.resource)
    })

    it.each([null, 'false', 'true'])('preserves session options with remember-me=%s', async (rememberMe) => {
      saveSession(jid, 'session-password', 'process-one.net')
      if (rememberMe !== null) localStorage.setItem('xmpp-remember-me', rememberMe)

      renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      expect(mockConnect.mock.calls[0][0]).toStrictEqual({
        ...commonOptions,
        password: 'session-password',
        disableSmKeepalive: nativeKeepalive,
        rememberSession: rememberMe === 'true' ? true : undefined,
        autoRetryOnTransientFailure: true,
        previouslyJoinedRooms: undefined,
      })
    })

    it('preserves FAST options without a password and derives the missing server', async () => {
      seedFastToken(jid, '')

      renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      expect(mockConnect.mock.calls[0][0]).toStrictEqual({
        ...commonOptions,
        password: undefined,
        disableSmKeepalive: false,
        rememberSession: true,
        autoRetryOnTransientFailure: true,
      })
      await waitFor(() => expect(getSession()).toMatchObject({ jid, password: '', server: 'process-one.net' }))
    })

    if (nativeKeychain) {
      it('forwards a matching keychain password on the FAST path without changing its policy', async () => {
        seedFastToken(jid)
        seedKeychain(jid)
        mockGetCredentials.mockResolvedValue({ jid: `${jid}/other-resource`, password: 'fallback-password', server: 'example.com' })

        renderHook(() => useSessionPersistence())
        await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
        expect(mockConnect.mock.calls[0][0]).toStrictEqual({
          ...commonOptions,
          server: 'example.com',
          fallbackWebSocketUrl: undefined,
          password: 'fallback-password',
          disableSmKeepalive: false,
          rememberSession: true,
          autoRetryOnTransientFailure: true,
        })
      })

      it('leaves transient retry at the SDK default for a direct keychain startup', async () => {
        seedKeychain(jid, 'process-one.net')
        mockGetCredentials.mockResolvedValue({ jid: ` ${jid} `, password: 'keychain-password', server: '' })

        renderHook(() => useSessionPersistence())
        await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
        expect(mockConnect.mock.calls[0][0]).toStrictEqual({
          ...commonOptions,
          password: 'keychain-password',
          disableSmKeepalive: nativeKeepalive,
          rememberSession: true,
        })
        await waitFor(() => expect(getSession()).toMatchObject({ jid, password: 'keychain-password', server: 'process-one.net' }))
      })

      it('keeps JavaScript keepalive and transient retries for the keychain error fallback', async () => {
        seedKeychain(jid, '')
        mockGetCredentials.mockResolvedValue({ jid, password: 'retry-password', server: null })
        statusHolder.value = 'error'

        renderHook(() => useSessionPersistence())
        await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
        expect(mockConnect.mock.calls[0][0]).toStrictEqual({
          ...commonOptions,
          password: 'retry-password',
          disableSmKeepalive: false,
          rememberSession: true,
          autoRetryOnTransientFailure: true,
        })
        await waitFor(() => expect(getSession()).toMatchObject({ jid, password: 'retry-password', server: 'process-one.net' }))
      })
    }
  })

  // Startup receives the original rejection, but diagnostics need only its class.
  it('logs only the connection failure class during startup reconnect', async () => {
    saveSession(JID, 'session-password', 'example.com')
    const failure = new ConnectionError('Policy refused https://chat.example.com/team/xmpp?access=fixture', 'connection-policy')
    mockConnect.mockRejectedValueOnce(failure)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      renderHook(() => useSessionPersistence())
      await waitFor(() => expect(log.mock.calls.filter(([message]) => message === '[Auth] Reconnection failed:')).toEqual([
        ['[Auth] Reconnection failed:', 'connection-policy'],
      ]))
      expect(getSession()).toMatchObject({ jid: JID, server: 'example.com' })
    } finally {
      log.mockRestore()
    }
  })

  describe('what a reopen can reconnect with', () => {
    it('expects a startup reconnect for a tab session, a FAST token or a keychain password, and for nothing else', () => {
      expect(startupReconnectExpected()).toBe(false)
      seedFastToken()
      expect(startupReconnectExpected()).toBe(true)
      localStorage.clear()
      seedKeychain()
      expect(startupReconnectExpected()).toBe(true)
      localStorage.clear()
      saveSession(JID, 'pw', 'example.com')
      expect(startupReconnectExpected()).toBe(true)
    })

    it('expects none after a logout, while quitting, or when a login link (web URL parameters) names an account', () => {
      seedFastToken()
      markLoggedOut()
      expect(startupReconnectExpected()).toBe(false)
      markConnectActive()
      markShuttingDown()
      expect(startupReconnectExpected()).toBe(false)
      resetShutdownStateForTests()
      useLoginPrefillStore.getState().setPrefill({ jid: 'alice@other.example' })
      expect(startupReconnectExpected()).toBe(false)
    })
  })

  it('keeps saved Android credentials when push ownership cannot be confirmed on startup', async () => {
    setPlatformForTesting({ shell: 'mobile', os: 'android' })
    saveSession(JID, 'session-password', 'example.com')
    pushGate.wait = Promise.reject(new AndroidPushInvalidationError('Could not confirm Android push account change'))
    const { result } = renderHook(() => useSessionPersistence())
    await waitFor(() => expect(result.current.startupPending).toBe(false))
    expect(mockConnect).not.toHaveBeenCalled()
    expect(getSession()).toMatchObject({ jid: JID, password: 'session-password', server: 'example.com' })
  })

  describe('remembered FAST token (tab closed and reopened)', () => {
    it('is pending from the first render, connects, and ends pending once online', async () => {
      seedFastToken()
      const { result, rerender } = renderHook(() => useSessionPersistence())
      expect(result.current.startupPending).toBe(true)
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ jid: JID, rememberSession: true, autoRetryOnTransientFailure: true }))
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      expect(getSession()).toMatchObject({ jid: JID })
    })

    it('stays pending through the attempt and ends it only when the error is final (no keychain fallback)', async () => {
      seedFastToken()
      mockConnect.mockImplementation(() => { statusHolder.value = 'error'; return Promise.reject(new Error('not-authorized')) })
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      await flush()
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      expect(getSession()).toBeNull()
      // No password in the keychain: the refused token is deleted, as before.
      expect(localStorage.getItem(`fluux:fast-token:${JID}`)).toBeNull()
    })

    // A password saved for another server is not sent to the server chosen
    // since: the person types it again.
    it.each(SAVED_PASSWORD_PLATFORMS)('offers no fallback password on $name when it was saved for another server', async ({ shell, os }) => {
      setPlatformForTesting({ shell, os })
      seedFastToken(JID, 'other.example.net')
      seedKeychain(JID, 'other.example.net')
      renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      expect(mockGetCredentials).toHaveBeenCalled()
      expect(mockConnect.mock.calls[0][0]).toMatchObject({ server: 'other.example.net', password: undefined })
    })

    it('keeps the startup pending while the one keychain retry runs after a refused token', async () => {
      seedFastToken()
      seedKeychain()
      // The keychain is locked at startup (no fallback password), then readable.
      mockGetCredentials.mockResolvedValueOnce(null)
      const first = pendingConnect()
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      expect(mockConnect.mock.calls[0][0]).toMatchObject({ password: undefined })

      // Refused: the error is not final, the retry with the keychain password follows.
      const second = pendingConnect()
      statusHolder.value = 'error'
      await act(async () => { first.reject(new Error('not-authorized')) })
      rerender()
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(2))
      expect(mockConnect.mock.calls[1][0]).toMatchObject({ password: 'pw' })
      rerender()
      expect(result.current.startupPending).toBe(true)

      statusHolder.value = 'online'
      await act(async () => { second.resolve() })
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      expect(getSession()).toMatchObject({ jid: JID, password: 'pw' })
    })

    // connect() returns once the automatic reconnection owns a failed attempt;
    // the sign-in that reconnection makes is the one a reload and a later
    // password change rely on.
    it('saves the tab session when the automatic reconnection signs in after connect() returned', async () => {
      seedFastToken()
      seedKeychain()
      mockConnect.mockImplementation(() => { statusHolder.value = 'reconnecting'; return Promise.resolve(null) })
      renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      await flush()
      expect(getSession()).toBeNull()

      statusHolder.value = 'online'
      act(() => announceSignIn({ jid: JID }))
      expect(getSession()).toEqual({ jid: JID, password: 'pw', server: 'example.com' })
    })

    it('ends the startup when a pending attempt is torn down (cancelled reconnect, logout, takeover)', async () => {
      seedFastToken()
      pendingConnect()
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      rerender()
      expect(result.current.startupPending).toBe(true)
      statusHolder.value = 'disconnected'
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
    })

    it('does not connect, and is not pending, after a logout even though the token survived', async () => {
      seedFastToken()
      markLoggedOut()
      const { result } = renderHook(() => useSessionPersistence())
      expect(result.current.startupPending).toBe(false)
      await flush()
      expect(mockConnect).not.toHaveBeenCalled()
    })

    it('does not connect when the user logs out while the startup is still preparing', async () => {
      seedFastToken()
      let releasePush: () => void = () => {}
      pushGate.wait = new Promise<void>((resolve) => { releasePush = resolve })
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await flush()
      markLoggedOut()
      await act(async () => { releasePush() })
      await flush()
      expect(mockConnect).not.toHaveBeenCalled()
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
    })

    it('runs the startup once under StrictMode', async () => {
      seedFastToken()
      renderHook(() => useSessionPersistence(), { wrapper: StrictMode })
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      await flush()
      expect(mockConnect).toHaveBeenCalledTimes(1)
    })
  })

  describe('keychain password without a FAST token (desktop, iOS, Android)', () => {
    it('is pending from the first render and connects with the keychain credentials, prewarming the key', async () => {
      seedKeychain()
      const { result, rerender } = renderHook(() => useSessionPersistence())
      expect(result.current.startupPending).toBe(true)
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ jid: JID, password: 'pw', rememberSession: true }))
      expect(mockConnect.mock.calls[0][0].autoRetryOnTransientFailure).toBeUndefined()
      expect(mockPrewarm).toHaveBeenCalledWith(JID)
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      expect(getSession()).toMatchObject({ jid: JID, password: 'pw' })
    })

    // Settings can change the password once the server accepts the sign-in,
    // while connect() still waits for the setup that follows: a reload of the
    // tab must then sign in with the new password, not the keychain's.
    it('keeps a password changed while the sign-in finishes its setup', async () => {
      seedKeychain()
      const attempt = pendingConnect()
      renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))

      act(() => announceSignIn({ jid: JID }))
      updateSessionPassword(JID, 'changed-pw')

      statusHolder.value = 'online'
      await act(async () => { attempt.resolve() })
      await flush()
      expect(getSession()).toMatchObject({ jid: JID, password: 'changed-pw' })
    })

    it('ends the startup with no attempt when the keychain holds nothing usable', async () => {
      seedKeychain()
      mockGetCredentials.mockResolvedValue(null)
      const { result, rerender } = renderHook(() => useSessionPersistence())
      expect(result.current.startupPending).toBe(true)
      await flush()
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      expect(mockConnect).not.toHaveBeenCalled()
    })

    it('spends the one automatic attempt: a refused password ends the startup without a second try', async () => {
      seedKeychain()
      mockConnect.mockImplementation(() => { statusHolder.value = 'error'; return Promise.reject(new Error('not-authorized')) })
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      await flush()
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      await flush()
      expect(mockConnect).toHaveBeenCalledTimes(1)
      expect(getSession()).toBeNull()
    })

    // The keychain still holds an earlier account when the account entered
    // last was not saved: startup must not reopen it.
    it.each(SAVED_PASSWORD_PLATFORMS)('does not reopen on $name a saved sign-in for another account than the last one entered', async ({ shell, os }) => {
      setPlatformForTesting({ shell, os })
      seedKeychain('second@example.com')
      mockGetCredentials.mockResolvedValue({ jid: 'first@example.com', password: 'first-pw', server: 'example.com' })
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockGetCredentials).toHaveBeenCalled())
      await flush()
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      expect(mockConnect).not.toHaveBeenCalled()
    })

    // The saved password is bound to its server too: a server chosen since
    // asks for the password again.
    it.each(SAVED_PASSWORD_PLATFORMS)('does not reopen on $name a saved sign-in for another server than the last one entered', async ({ shell, os }) => {
      setPlatformForTesting({ shell, os })
      seedKeychain(JID, 'other.example.net')
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockGetCredentials).toHaveBeenCalled())
      await flush()
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      expect(mockConnect).not.toHaveBeenCalled()
    })

    // On iPhone a reload can land after the form stored another account or
    // server, before it retired the tab session it replaced: that session must
    // not reopen the earlier account, and one that fits the stored choice stays.
    describe('when a reload on iPhone still holds the tab session of an earlier choice', () => {
      const FIRST = 'first@example.com'
      beforeEach(() => {
        setPlatformForTesting({ shell: 'mobile', os: 'ios' })
        saveSession(FIRST, 'session-pw', 'example.com')
        mockGetCredentials.mockResolvedValue({ jid: FIRST, password: 'first-pw', server: 'example.com' })
      })

      it.each([
        { change: 'account', jid: 'second@example.com', server: 'example.com' },
        { change: 'server', jid: FIRST, server: 'other.example.net' },
      ])('does not sign in with it once another $change is stored', async ({ jid, server }) => {
        seedKeychain(jid, server)
        const { result, rerender } = renderHook(() => useSessionPersistence())
        await flush()
        rerender()
        await waitFor(() => expect(result.current.startupPending).toBe(false))
        expect(mockConnect).not.toHaveBeenCalled()
        expect(getSession()).toBeNull()
      })

      it('does not reconnect, and removes it, when nothing else is saved', async () => {
        localStorage.setItem('xmpp-last-jid', 'second@example.com')
        localStorage.setItem('xmpp-last-server', 'example.com')
        expect(startupReconnectExpected()).toBe(false)
        const { result } = renderHook(() => useSessionPersistence())
        expect(result.current.startupPending).toBe(false)
        await flush()
        expect(mockConnect).not.toHaveBeenCalled()
        expect(getSession()).toBeNull()
      })

      it('signs in with it when it fits the account and server stored', async () => {
        seedKeychain(FIRST, 'example.com')
        renderHook(() => useSessionPersistence())
        await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
        expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ jid: FIRST, password: 'session-pw' }))
        expect(mockGetCredentials).not.toHaveBeenCalled()
      })
    })

    // FLM-2167 review: a save that landed after an unticked Remember me sign-in
    // leaves the saved-password flag set; the saved choice still says no.
    it('does not reopen on Android a saved sign-in once Remember me was unticked', async () => {
      setPlatformForTesting({ shell: 'mobile', os: 'android' })
      seedKeychain()
      localStorage.setItem('xmpp-remember-me', 'false')
      const { result } = renderHook(() => useSessionPersistence())
      await flush()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      expect(mockGetCredentials).not.toHaveBeenCalled()
      expect(mockConnect).not.toHaveBeenCalled()
    })
  })

  describe('links during startup (desktop, iOS)', () => {
    it('a login link that launched the app replaces the saved account before anything connects', async () => {
      seedKeychain()
      mockGetCurrentUrls.mockResolvedValue([LOGIN_LINK])
      const { result, rerender } = renderHook(() => useSessionPersistence())
      expect(result.current.startupPending).toBe(true)
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
      await flush()
      expect(mockGetCredentials).not.toHaveBeenCalled()
      expect(mockConnect).not.toHaveBeenCalled()
      expect(mockDisconnect).not.toHaveBeenCalled()
      expect(useLoginPrefillStore.getState().prefill).toMatchObject({ jid: 'alice@other.example', server: 'wss://other.example/ws' })
    })

    it('a login link arriving while the connection is in flight cancels it and saves nothing', async () => {
      seedFastToken()
      const attempt = pendingConnect()
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))

      await act(async () => { liveListener()([LOGIN_LINK]) })
      expect(mockDisconnect).toHaveBeenCalledTimes(1)
      expect(useLoginPrefillStore.getState().prefill).toMatchObject({ jid: 'alice@other.example' })
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))

      // The SDK rejects the cancelled request; even a quiet resolution saves nothing.
      await act(async () => { attempt.resolve() })
      await flush()
      expect(getSession()).toBeNull()
    })

    // The link names another account, so a reload must not sign the abandoned one back in.
    it('a login link arriving while a reload is signing in drops that tab session', async () => {
      saveSession(JID, 'pw', 'example.com')
      pendingConnect()
      renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))

      await act(async () => { liveListener()([LOGIN_LINK]) })

      expect(mockDisconnect).toHaveBeenCalledTimes(1)
      expect(getSession()).toBeNull()
    })

    it('a login link arriving during the keychain lookup stops the startup before it connects', async () => {
      seedKeychain()
      let releaseCredentials: () => void = () => {}
      mockGetCredentials.mockImplementation(() => new Promise((resolve) => {
        releaseCredentials = () => resolve({ jid: JID, password: 'pw', server: 'example.com' })
      }))
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockGetCredentials).toHaveBeenCalledTimes(1))
      await act(async () => { liveListener()([LOGIN_LINK]) })
      await act(async () => { releaseCredentials() })
      await flush()
      expect(mockConnect).not.toHaveBeenCalled()
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
    })

    it('a room-join link is navigation: the startup continues and the link waits for the connected app', async () => {
      seedFastToken()
      mockGetCurrentUrls.mockResolvedValue([JOIN_LINK])
      const { result, rerender } = renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      expect(useLoginPrefillStore.getState().prefill).toBeNull()
      expect(mockDisconnect).not.toHaveBeenCalled()
      expect(takeQueuedDeepLinks()).toEqual([JOIN_LINK])
      rerender()
      await waitFor(() => expect(result.current.startupPending).toBe(false))
    })

    it('navigation received for an abandoned startup does not replay for the replacement account', async () => {
      seedFastToken()
      pendingConnect()
      renderHook(() => useSessionPersistence())
      await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
      await act(async () => { liveListener()([JOIN_LINK]) })
      await act(async () => { liveListener()([LOGIN_LINK]) })
      expect(takeQueuedDeepLinks()).toEqual([])
    })
  })
})
