import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { connectionStore, type ConnectionErrorKind, type DiscoveryFailure } from '@fluux/sdk'
import { LoginScreen } from './LoginScreen'
import { useLoginPrefillStore } from '@/stores/loginPrefillStore'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { useToastStore } from '@/stores/toastStore'
import { markLoggedOut } from '@/utils/reconnectIntent'
import { LAUNCH_LINK_WAIT_MS } from '@/utils/deepLinkRouter'
import { LAST_LOGIN_JID } from '@/utils/loginMinimum'
import { savedPasswordKept } from '@/utils/savedPasswordNotice'
import { installNativeLocalStorage, storageKeys, type StorageChange } from '@/utils/nativeLocalStorage'
import { storagePair } from '@/test-utils/phoneStorage'

const mockConnect = vi.fn()
const reviewNative = vi.hoisted(() => ({
    getCertificateReview: vi.fn(), trustCertificate: vi.fn(), withdrawCertificateReview: vi.fn(),
}))
vi.mock('@/utils/certificateTrust', async (original) => ({ ...(await original<object>()), ...reviewNative }))

// Mock the SDK hooks
const mockUseConnection = vi.fn<() => {
    status: string
    error: string | null
    errorKind?: ConnectionErrorKind | null
    connect: typeof mockConnect
    discoveryFailure?: DiscoveryFailure | null
}>(() => ({
    status: 'offline',
    error: null as string | null,
    connect: mockConnect,
}))

const mockDeleteFastToken = vi.fn()

// The SDK client's announcement that the server accepted a sign-in.
const { signInListeners, announceSignIn } = vi.hoisted(() => {
    const signInListeners = new Set<(event: { jid: string; authentication?: unknown }) => void>()
    return {
        signInListeners,
        announceSignIn: (event: { jid: string; authentication?: unknown }) => {
            for (const listener of [...signInListeners]) listener(event)
        },
    }
})

// LoginScreen now reads status/error via useConnectionStatus() and the connect
// action via useConnectionActions(). Both are driven from the single
// mockUseConnection fixture so existing test cases keep setting one object.
// The value mockConnect resolves with is the request's authenticated event,
// which the SDK announces before connect() resolves.
vi.mock('@fluux/sdk', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@fluux/sdk')>()),
    useConnectionStatus: () => {
        const { status, error, errorKind, discoveryFailure } = mockUseConnection()
        return { status, error, errorKind, discoveryFailure }
    },
    useConnectionActions: () => ({
        connect: async (options: { jid: string }) => {
            const authenticated = await mockUseConnection().connect(options)
            if (authenticated) announceSignIn({ jid: options.jid, ...authenticated })
            return authenticated
        },
    }),
    useXMPPContext: () => ({
        client: {
            subscribe: (_event: string, listener: (event: { jid: string; authentication?: unknown }) => void) => {
                signInListeners.add(listener)
                return () => { signInListeners.delete(listener) }
            },
        },
    }),
    deleteFastToken: (...args: unknown[]) => mockDeleteFastToken(...args),
    classifyConnectionError: (error: string) => {
        if (!error) return 'unknown'
        const m = error.match(/tls-error[:\s]+([a-z][a-z-]*)/i)
        if (m) {
            const c = m[1].toLowerCase()
            if (c.startsWith('certificate')) return 'tls-certificate'
            if (c === 'timeout') return 'timeout'
            if (c === 'refused') return 'connection-refused'
            return 'tls-other'
        }
        const lower = error.toLowerCase()
        if (lower.includes('not-authorized') || lower.includes('authentication failed')) return 'auth'
        return 'unknown'
    },
    extractTransportErrorClass: (text: string) => {
        const m = text.match(/tls-error[:\s]+([a-z][a-z-]*)/i)
        return m ? m[1].toLowerCase() : null
    },
}))

// Mock react-i18next
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, opts?: Record<string, unknown>) => {
            if (opts) return `${key}:${JSON.stringify(opts)}`
            return key
        },
        i18n: { language: 'en', changeLanguage: vi.fn() },
    }),
}))

// Mock useLoginPrefillDeepLink — no-op in unit tests (desktop-only Tauri hook)
vi.mock('@/hooks/useLoginPrefillDeepLink', () => ({
    useLoginPrefillDeepLink: vi.fn(),
}))

// Mock hooks
vi.mock('@/hooks', () => ({
    useWindowDrag: () => ({
        dragRegionProps: {},
    }),
}))

// Mock session storage
const { mockSaveSession } = vi.hoisted(() => ({ mockSaveSession: vi.fn() }))
vi.mock('@/utils/sessionStorage', async (original) => ({
    ...(await original<typeof import('@/utils/sessionStorage')>()),
    saveSession: mockSaveSession,
}))

// Mock utils
vi.mock('@/utils/xmppResource', () => ({
    getResource: () => 'test-resource',
}))

const { mockGetDomainFromJid, mockGetFallbackWebsocketUrlForDomain } = vi.hoisted(() => ({
    mockGetDomainFromJid: vi.fn(),
    mockGetFallbackWebsocketUrlForDomain: vi.fn(),
}))

// Keychain + Tauri detection are overridable per-test so the desktop
// (keychain-backed) paths can be exercised. Defaults keep the web behaviour
// (not Tauri, no saved credentials) used by the bulk of the suite.
const { mockHasSavedCredentials, mockGetCredentials, mockSaveCredentials, mockDeleteCredentials } = vi.hoisted(() => ({
    mockHasSavedCredentials: vi.fn(() => false),
    mockGetCredentials: vi.fn(),
    mockSaveCredentials: vi.fn(),
    mockDeleteCredentials: vi.fn(async () => true),
}))

// The real keychain module, for a test that erases through its native call.
const keychainModule = vi.hoisted(() => ({} as { actual?: typeof import('@/utils/keychain') }))
vi.mock('@/utils/keychain', async (original) => {
    keychainModule.actual = await original<typeof import('@/utils/keychain')>()
    return {
        hasSavedCredentials: mockHasSavedCredentials,
        getCredentials: mockGetCredentials,
        saveCredentials: mockSaveCredentials,
        deleteCredentials: mockDeleteCredentials,
        markCredentialErasePending: keychainModule.actual.markCredentialErasePending,
        isEarlierErasePending: keychainModule.actual.isEarlierErasePending,
    }
})
// Answers the native erase the real keychain module records and runs. Other
// native calls keep the real (absent) Tauri bridge.
const mockNativeDelete = vi.hoisted(() => vi.fn())
const mockNativeRecord = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async (original) => {
    const actual = await original<typeof import('@tauri-apps/api/core')>()
    return {
        ...actual,
        invoke: (...params: Parameters<typeof actual.invoke>) => {
            if (params[0] === 'delete_credentials') return mockNativeDelete(params[1])
            if (params[0] === 'record_credential_erase') return mockNativeRecord(params[1])
            return actual.invoke(...params)
        },
    }
})

import { setPlatformForTesting } from '@/platform'

// What the iPhone's native storage does with a write; a test may refuse one.
const nativeStorageApply = vi.fn(async (_change: StorageChange) => {})
let restoreStorage: (() => void) | undefined

function storedItems(storage: Storage): Record<string, string> {
  return Object.fromEntries(storageKeys(storage).map(key => [key, storage.getItem(key)!]))
}

// The iPhone app routes localStorage through native storage from launch on,
// starting from what is stored; switching platform keeps the stored items.
function routeStorageNatively(on: boolean) {
  restoreStorage?.()
  restoreStorage = undefined
  if (!on) return
  const [storage] = storagePair()
  const initial = storedItems(localStorage)
  vi.stubGlobal('localStorage', storage)
  const installed = installNativeLocalStorage(storage, initial, { load: async () => initial, apply: change => nativeStorageApply(change) })
  restoreStorage = () => {
    const items = storedItems(storage)
    installed.uninstall()
    vi.unstubAllGlobals()
    localStorage.clear()
    for (const [key, value] of Object.entries(items)) localStorage.setItem(key, value)
  }
}

// One seam for the platform, shared with the app code under test.
let restorePlatform: (() => void) | undefined
function setTestPlatform(shell: 'desktop' | 'web' | 'mobile', os: 'macos' | 'windows' | 'linux' | 'ios' | 'android' = 'macos') {
  restorePlatform?.()
  restorePlatform = setPlatformForTesting({ shell, os })
  routeStorageNatively(os === 'ios')
}

afterEach(() => {
  restorePlatform?.()
  restorePlatform = undefined
  routeStorageNatively(false)
  // A sign-in a test left unfinished must not hear the next test's.
  signInListeners.clear()
})

vi.mock('@/config/wellKnownServers', () => ({
    getConnectionServerOptions: (jid: string, server: string) => {
        const domain = mockGetDomainFromJid(jid) as string | null
        const target = server || domain || ''
        const fallbackWebSocketUrl = domain && target.toLowerCase() === domain.toLowerCase()
            ? mockGetFallbackWebsocketUrlForDomain(domain) || undefined
            : undefined
        return { server: target, fallbackWebSocketUrl }
    },
}))

describe('LoginScreen', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        mockConnect.mockResolvedValue(undefined)
        mockGetDomainFromJid.mockReturnValue(null)
        mockGetFallbackWebsocketUrlForDomain.mockReturnValue(null)
        // Reset to default offline state
        mockUseConnection.mockReturnValue({
            status: 'offline',
            error: null,
            connect: mockConnect,
        })
        // Reset advanced mode so tests don't leak into each other
        useAdvancedModeStore.setState({ advancedMode: false })
    })

    it.each([
        ['mobile', 'android', 'login.protectedByAndroidKeystore'],
        ['desktop', 'windows', 'login.storedInWindowsCredentialManager'],
        ['desktop', 'linux', 'login.storedInSystemKeyring'],
        ['desktop', 'macos', 'login.storedInKeychain'],
        ['mobile', 'ios', 'login.storedInKeychain'],
        ['web', 'android', 'login.staySignedIn'],
    ] as const)('uses the right Remember me hint on %s/%s', async (shell, os, hint) => {
        setTestPlatform(shell, os)
        render(<LoginScreen />)

        expect(await screen.findByRole('checkbox', { name: `login.rememberMe ${hint}` })).toBeInTheDocument()
    })

    // FLM-1853: desktop renewal approval must not become an ordinary login or discover WSS.
    it.each([false, true])('sends one desktop retry (plain Connect supersedes it: %s)', async (plainConnect) => {
        setTestPlatform('desktop', 'macos')
        mockUseConnection.mockReturnValue({ status: 'error', error: 'tls-error: certificate-untrusted', connect: mockConnect })
        const fingerprint = '17596809a6250e4953dd25deaea73b75714fc09c7fa1e17b3602c61030f2eeb9'
        reviewNative.getCertificateReview.mockResolvedValue({
            challenge: 'fixture-review', kind: 'unknown-issuer', account: 'alex@xmpp.fixture.test',
            domain: 'xmpp.fixture.test', host: 'xmpp.fixture.test', port: 5223, route: 'direct-tls',
            fingerprint, notBefore: 1_577_836_800, notAfter: 4_733_510_400, reviewable: true,
        })
        reviewNative.trustCertificate.mockResolvedValue(undefined)
        reviewNative.withdrawCertificateReview.mockResolvedValue(undefined)
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        const claimConnection = vi.fn(async () => { await held; return true })
        render(<LoginScreen claimConnection={claimConnection} />)
        fireEvent.change(screen.getByLabelText('login.jidLabel'), { target: { value: 'alex@xmpp.fixture.test' } })
        fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'fixture-password' } })
        fireEvent.click(await screen.findByText('login.certificate.review'))
        const approve = screen.getByText('login.certificate.trust')
        fireEvent.click(approve)
        fireEvent.click(approve)
        await waitFor(() => expect(claimConnection).toHaveBeenCalledTimes(1))
        if (plainConnect) {
            fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
            await waitFor(() => expect(claimConnection).toHaveBeenCalledTimes(2))
        }
        await act(async () => { release(); await held })
        await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1))
        if (plainConnect) {
            expect(mockConnect.mock.calls[0][0]).not.toHaveProperty('certificateApproval')
            expect(reviewNative.withdrawCertificateReview).toHaveBeenCalledWith('alex@xmpp.fixture.test', 'fixture-review')
        } else {
            expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ certificateApproval: 'fixture-review' }))
        }
        expect(reviewNative.trustCertificate).toHaveBeenCalledExactlyOnceWith('alex@xmpp.fixture.test', 'fixture-review', fingerprint)
    })

    function setupPhoneReview() {
        setTestPlatform('mobile', 'ios')
        mockUseConnection.mockReturnValue({ status: 'error', error: 'tls-error: certificate-untrusted', connect: mockConnect })
        reviewNative.getCertificateReview.mockResolvedValue({
            challenge: 'fixture-review', kind: 'unknown-issuer', account: 'alex@xmpp.fixture.test',
            domain: 'xmpp.fixture.test', host: 'xmpp.fixture.test', port: 5223, route: 'direct-tls',
            fingerprint: '17596809a6250e4953dd25deaea73b75714fc09c7fa1e17b3602c61030f2eeb9',
            notBefore: 1_700_000_000, notAfter: 1_800_000_000, reviewable: true,
        })
        reviewNative.withdrawCertificateReview.mockResolvedValue(undefined)
    }

    // FLM-1852: one explicit, challenge-bearing retry after blank approval, even with repeated taps.
    it('retries once with the approved challenge when the phone fingerprint is left blank', async () => {
        setupPhoneReview()
        let approve!: () => void
        const approval = new Promise<void>(resolve => { approve = resolve })
        reviewNative.trustCertificate.mockReturnValue(approval)
        render(<LoginScreen />)
        fireEvent.change(screen.getByLabelText('login.jidLabel'), { target: { value: 'alex@xmpp.fixture.test' } })
        fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'fixture-password' } })
        fireEvent.click(await screen.findByText('login.certificate.review'))
        const trust = screen.getByText('login.certificate.trust')
        fireEvent.click(trust)
        fireEvent.click(trust)
        expect(reviewNative.trustCertificate).toHaveBeenCalledTimes(1)
        expect(mockConnect).not.toHaveBeenCalled()
        await act(async () => { approve(); await approval })
        expect(mockConnect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            jid: 'alex@xmpp.fixture.test', certificateApproval: 'fixture-review',
        }))
    })

    // FLM-1215 and FLM-1852: edits and Cancel retire a pending phone retry, including blank approval.
    it.each([
        ['a password edit', 'approval IPC'],
        ['a password edit', 'sign-in preflight'],
        ['Cancel', 'sign-in preflight'],
        ['a fingerprint edit', 'sign-in preflight'],
        ['a sign-in link for another account', 'sign-in preflight'],
        ['a sign-in link for another route', 'sign-in preflight'],
    ])('does not retry after %s during %s', async (interruption, stage) => {
        setupPhoneReview()
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        reviewNative.trustCertificate.mockImplementation(async () => { if (stage === 'approval IPC') await held })
        const claimConnection = vi.fn(async () => { if (stage === 'sign-in preflight') await held; return true })
        render(<LoginScreen claimConnection={claimConnection} />)
        fireEvent.change(screen.getByLabelText('login.jidLabel'), { target: { value: 'alex@xmpp.fixture.test' } })
        const password = screen.getByLabelText('login.passwordLabel')
        fireEvent.change(password, { target: { value: 'fixture-old-password' } })
        fireEvent.click(await screen.findByText('login.certificate.review'))
        fireEvent.click(screen.getByText('login.certificate.trust'))
        if (stage === 'sign-in preflight') await waitFor(() => expect(claimConnection).toHaveBeenCalled())
        else expect(reviewNative.trustCertificate).toHaveBeenCalled()
        switch (interruption) {
            case 'Cancel':
                fireEvent.click(screen.getByText('login.certificate.cancel'))
                break
            case 'a fingerprint edit':
                fireEvent.change(screen.getByRole('textbox', { name: 'login.certificate.paste' }), { target: { value: '17:59' } })
                break
            case 'a sign-in link for another account':
                act(() => useLoginPrefillStore.getState().setPrefill({ jid: 'mira@xmpp.fixture.test' }))
                expect(screen.getByLabelText('login.jidLabel')).toHaveValue('mira@xmpp.fixture.test')
                break
            case 'a sign-in link for another route':
                act(() => useLoginPrefillStore.getState().setPrefill({ server: 'tls://route.fixture.test:5223' }))
                expect(screen.getByPlaceholderText('login.serverPlaceholderDesktop')).toHaveValue('tls://route.fixture.test:5223')
                break
            default:
                fireEvent.change(password, { target: { value: 'fixture-new-password' } })
        }
        await act(async () => { release(); await held })
        expect(reviewNative.withdrawCertificateReview).toHaveBeenCalledWith('alex@xmpp.fixture.test', 'fixture-review')
        expect(mockConnect).not.toHaveBeenCalled()
    })

    it('restores a native proxy endpoint on iOS without accessing the keychain', async () => {
        setTestPlatform('mobile', 'ios')
        localStorage.setItem('xmpp-last-server', 'chat.process-one.net:5222')
        render(<LoginScreen />)
        expect(await screen.findByPlaceholderText('login.serverPlaceholderDesktop')).toHaveValue('chat.process-one.net:5222')
        expect(mockGetCredentials).not.toHaveBeenCalled()
    })

    describe('rendering', () => {
        it('should render login form with JID and password fields', () => {
            render(<LoginScreen />)

            expect(screen.getByLabelText('login.jidLabel')).toBeInTheDocument()
            expect(screen.getByLabelText('login.passwordLabel')).toBeInTheDocument()
        })

        it('should hide server field by default', () => {
            render(<LoginScreen />)

            // Server label and input should not be rendered by default
            expect(screen.queryByText('login.serverLabel')).not.toBeInTheDocument()
            expect(screen.queryByPlaceholderText('login.serverPlaceholder')).not.toBeInTheDocument()
        })

        it('should show server field when advanced mode is toggled', async () => {
            render(<LoginScreen />)

            // Turn on Advanced mode
            fireEvent.click(screen.getByRole('switch', { name: 'login.advancedMode' }))

            // Server input should now be visible
            expect(await screen.findByPlaceholderText('login.serverPlaceholder')).toBeInTheDocument()
        })

        it('should render connect button', () => {
            render(<LoginScreen />)

            expect(screen.getByRole('button', { name: 'login.connect' })).toBeInTheDocument()
        })

        it('should reveal server field on non-auth connection error', () => {
            mockUseConnection.mockReturnValue({
                status: 'error',
                error: 'Connection refused',
                connect: vi.fn(),
            })

            render(<LoginScreen />)

            // Server input should be automatically revealed for non-auth errors
            expect(screen.getByPlaceholderText('login.serverPlaceholder')).toBeInTheDocument()
        })

        it('should not reveal server field on auth error', () => {
            mockUseConnection.mockReturnValue({
                status: 'error',
                error: 'Authentication failed',
                connect: vi.fn(),
            })

            render(<LoginScreen />)

            // Server input should remain hidden for auth errors
            expect(screen.queryByPlaceholderText('login.serverPlaceholder')).not.toBeInTheDocument()
        })
    })

    describe('password visibility toggle', () => {
        it('should render password field with type="password" by default', () => {
            render(<LoginScreen />)

            const passwordInput = screen.getByLabelText('login.passwordLabel')
            expect(passwordInput).toHaveAttribute('type', 'password')
        })

        it('should render toggle button with show password label', () => {
            render(<LoginScreen />)

            const toggleButton = screen.getByRole('button', { name: 'login.showPassword' })
            expect(toggleButton).toBeInTheDocument()
        })

        it('should toggle password visibility when clicking the toggle button', () => {
            render(<LoginScreen />)

            const passwordInput = screen.getByLabelText('login.passwordLabel')
            const toggleButton = screen.getByRole('button', { name: 'login.showPassword' })

            // Initially password is hidden
            expect(passwordInput).toHaveAttribute('type', 'password')

            // Click to show password
            fireEvent.click(toggleButton)
            expect(passwordInput).toHaveAttribute('type', 'text')

            // Button label should now be "hide password"
            expect(screen.getByRole('button', { name: 'login.hidePassword' })).toBeInTheDocument()

            // Click again to hide password
            fireEvent.click(screen.getByRole('button', { name: 'login.hidePassword' }))
            expect(passwordInput).toHaveAttribute('type', 'password')

            // Button label should be back to "show password"
            expect(screen.getByRole('button', { name: 'login.showPassword' })).toBeInTheDocument()
        })

        it('should keep password value when toggling visibility', () => {
            render(<LoginScreen />)

            const passwordInput = screen.getByLabelText('login.passwordLabel')
            const toggleButton = screen.getByRole('button', { name: 'login.showPassword' })

            // Enter a password
            fireEvent.change(passwordInput, { target: { value: 'mySecretPassword' } })
            expect(passwordInput).toHaveValue('mySecretPassword')

            // Toggle to show
            fireEvent.click(toggleButton)
            expect(passwordInput).toHaveValue('mySecretPassword')

            // Toggle to hide
            fireEvent.click(screen.getByRole('button', { name: 'login.hidePassword' }))
            expect(passwordInput).toHaveValue('mySecretPassword')
        })

        it('should disable toggle button when connecting', () => {
            mockUseConnection.mockReturnValue({
                status: 'connecting',
                error: null,
                connect: vi.fn(),
            })

            render(<LoginScreen />)

            const toggleButton = screen.getByRole('button', { name: 'login.showPassword' })
            expect(toggleButton).toBeDisabled()
        })

        it('should not be focusable via tab navigation', () => {
            render(<LoginScreen />)

            const toggleButton = screen.getByRole('button', { name: 'login.showPassword' })
            expect(toggleButton).toHaveAttribute('tabIndex', '-1')
        })
    })

    describe('server resolution priority', () => {
        it('should connect to the domain and offer the known endpoint as a fallback', async () => {
            mockGetDomainFromJid.mockReturnValue('process-one.net')
            mockGetFallbackWebsocketUrlForDomain.mockReturnValue('wss://chat.process-one.net/xmpp')

            render(<LoginScreen />)

            fireEvent.change(screen.getByLabelText('login.jidLabel'), { target: { value: 'alice@process-one.net' } })
            fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'secret' } })
            fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

            // The domain is the target, so XEP-0156 discovery runs; the known
            // endpoint only answers if the domain advertises none.
            await waitFor(() => {
                expect(mockConnect).toHaveBeenCalledWith({
                    jid: 'alice@process-one.net',
                    password: 'secret',
                    server: 'process-one.net',
                    fallbackWebSocketUrl: 'wss://chat.process-one.net/xmpp',
                    resource: 'test-resource',
                    lang: 'en',
                    disableSmKeepalive: false,
                    rememberSession: false,
                })
            })
        })

        it('should keep explicit server input over well-known mapping', async () => {
            mockGetDomainFromJid.mockReturnValue('process-one.net')
            mockGetFallbackWebsocketUrlForDomain.mockReturnValue('wss://chat.process-one.net/xmpp')

            render(<LoginScreen />)

            fireEvent.change(screen.getByLabelText('login.jidLabel'), { target: { value: 'alice@process-one.net' } })
            fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'secret' } })
            fireEvent.click(screen.getByRole('switch', { name: 'login.advancedMode' }))
            const serverInput = await screen.findByPlaceholderText('login.serverPlaceholder')
            fireEvent.change(serverInput, { target: { value: 'chat.custom.net' } })
            fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

            await waitFor(() => {
                expect(mockConnect).toHaveBeenCalledWith({
                    jid: 'alice@process-one.net',
                    password: 'secret',
                    server: 'chat.custom.net',
                    fallbackWebSocketUrl: undefined,
                    resource: 'test-resource',
                    lang: 'en',
                    disableSmKeepalive: false,
                    rememberSession: false,
                })
            })
        })
    })

    describe('server persistence on submit', () => {
        it('should store resolved domain when server field is empty', async () => {
            // Domain not in well-known list, so resolveServerForConnection falls back to bare domain
            mockGetDomainFromJid.mockReturnValue('chat.example.com')
            mockGetFallbackWebsocketUrlForDomain.mockReturnValue(null)

            render(<LoginScreen />)

            fireEvent.change(screen.getByLabelText('login.jidLabel'), { target: { value: 'alice@chat.example.com' } })
            fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'secret' } })
            fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

            await waitFor(() => {
                expect(mockConnect).toHaveBeenCalled()
            })

            // Should store the domain (from resolveServerForConnection), not empty string
            expect(localStorage.getItem('xmpp-last-server')).toBe('chat.example.com')
        })

        it('should store the domain rather than the known endpoint', async () => {
            mockGetDomainFromJid.mockReturnValue('process-one.net')
            mockGetFallbackWebsocketUrlForDomain.mockReturnValue('wss://chat.process-one.net/xmpp')

            render(<LoginScreen />)

            fireEvent.change(screen.getByLabelText('login.jidLabel'), { target: { value: 'alice@process-one.net' } })
            fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'secret' } })
            fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

            await waitFor(() => {
                expect(mockConnect).toHaveBeenCalled()
            })

            // Remembering the endpoint would skip discovery on the next login.
            expect(localStorage.getItem('xmpp-last-server')).toBe('process-one.net')
        })

        it('should store an explicit lowercase WebSocket address unchanged', async () => {
            mockGetDomainFromJid.mockReturnValue('example.com')
            mockGetFallbackWebsocketUrlForDomain.mockReturnValue(null)

            render(<LoginScreen />)

            fireEvent.change(screen.getByLabelText('login.jidLabel'), { target: { value: 'alice@example.com' } })
            fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'secret' } })
            // Show and fill server field via the Advanced mode switch
            fireEvent.click(screen.getByRole('switch', { name: 'login.advancedMode' }))
            const serverInput = await screen.findByPlaceholderText('login.serverPlaceholder')
            fireEvent.change(serverInput, { target: { value: 'wss://custom.example.com/ws' } })
            fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

            await waitFor(() => {
                expect(mockConnect).toHaveBeenCalled()
            })

            expect(localStorage.getItem('xmpp-last-server')).toBe('wss://custom.example.com/ws')
        })
    })

    describe('LoginErrorPanel integration', () => {
        it('uses the SDK category independently of misleading message text', () => {
            mockUseConnection.mockReturnValue({
                status: 'error', error: 'Authentication failed', errorKind: 'connection-policy', connect: mockConnect,
            })
            localStorage.setItem('xmpp-last-jid', 'alice@example.com')
            render(<LoginScreen />)
            expect(screen.getByText('connectionMinimum.refusal.setup.title')).toBeInTheDocument()
            expect(mockDeleteFastToken).not.toHaveBeenCalled()
        })

        it('passes discovery failure context to the error panel', () => {
            mockUseConnection.mockReturnValue({
                status: 'error', error: 'Connection refused', connect: mockConnect,
                discoveryFailure: { domain: 'example.com', target: 'wss://example.com/ws', transport: 'websocket' },
            })
            render(<LoginScreen />)
            expect(screen.getByText('login.errors.discoveryFailed:{"domain":"example.com","target":"wss://example.com/ws"}')).toBeInTheDocument()
        })

        it('renders the structured cert panel for a TLS certificate error', () => {
            mockUseConnection.mockReturnValue({
                status: 'error',
                error: 'Bridge closed: tls-error certificate-expired',
                connect: mockConnect,
            })
            render(<LoginScreen />)
            expect(screen.getByRole('alert')).toBeInTheDocument()
            expect(screen.getByText('login.errors.tlsCertTitle')).toBeInTheDocument()
        })

        it('renders the raw string (no alert role) for an unknown connection error', () => {
            mockUseConnection.mockReturnValue({
                status: 'error',
                error: 'WebSocket ECONNERROR',
                connect: mockConnect,
            })
            render(<LoginScreen />)
            expect(screen.getByText('WebSocket ECONNERROR')).toBeInTheDocument()
            expect(screen.queryByRole('alert')).toBeNull()
        })
    })

    describe('FAST token cleanup on auth error', () => {
        it('should delete FAST token on authentication error', () => {
            localStorage.setItem('xmpp-last-jid', 'user@example.com')

            mockUseConnection.mockReturnValue({
                status: 'error',
                error: 'not-authorized: invalid credentials',
                connect: mockConnect,
            })

            render(<LoginScreen />)

            expect(mockDeleteFastToken).toHaveBeenCalledWith('user@example.com')
        })

        it('should NOT delete FAST token on non-auth connection errors', () => {
            localStorage.setItem('xmpp-last-jid', 'user@example.com')

            mockUseConnection.mockReturnValue({
                status: 'error',
                error: 'Connection refused',
                connect: mockConnect,
            })

            render(<LoginScreen />)

            expect(mockDeleteFastToken).not.toHaveBeenCalled()
        })

        it('should not crash when no saved JID exists', () => {
            mockUseConnection.mockReturnValue({
                status: 'error',
                error: 'not-authorized: bad password',
                connect: mockConnect,
            })

            // No xmpp-last-jid in localStorage
            expect(() => render(<LoginScreen />)).not.toThrow()
        })
    })

    // A `not-authorized` auth error is NOT proof the saved password is wrong:
    // the SDK maps both a genuine SASL credential rejection and a transient,
    // server-side stream-level <stream:error>not-authorized to the same string
    // (issue #907). Deleting the OS-keychain password on it would erase a valid
    // credential over a hiccup, leaving the user to re-enter it every restart.
    describe('keychain credential preservation on auth error (desktop)', () => {
        beforeEach(() => {
            setTestPlatform('desktop')
            mockHasSavedCredentials.mockReturnValue(true)
            mockGetCredentials.mockResolvedValue({
                jid: 'user@example.com',
                password: 'stored-secret',
                server: null,
            })
            useLoginPrefillStore.getState().clearPrefill()
        })

        afterEach(() => {
            setTestPlatform('web')
            mockHasSavedCredentials.mockReturnValue(false)
            mockGetCredentials.mockReset()
        })

        it('does NOT delete the stored keychain password on a not-authorized error', async () => {
            mockUseConnection.mockReturnValue({
                status: 'error',
                error: 'not-authorized - invalid username or password',
                connect: mockConnect,
            })

            const { container } = render(<LoginScreen />)

            // Wait until the keychain credentials have been loaded into the form
            // (loadedFromKeychain is now true and the auth-error effect has run).
            await waitFor(() => {
                const jidInput = container.querySelector('#jid') as HTMLInputElement
                expect(jidInput?.value).toBe('user@example.com')
            })
            // Let any queued microtasks/effects settle.
            await new Promise((resolve) => setTimeout(resolve, 0))

            expect(mockDeleteCredentials).not.toHaveBeenCalled()
        })
    })
})

describe('LoginScreen keychain on iOS', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        useLoginPrefillStore.getState().clearPrefill()
        mockGetDomainFromJid.mockReturnValue(null)
        mockGetFallbackWebsocketUrlForDomain.mockReturnValue(null)
        mockConnect.mockResolvedValue(undefined)
        mockUseConnection.mockReturnValue({ status: 'offline', error: null, connect: mockConnect })
        useAdvancedModeStore.setState({ advancedMode: false })
        setTestPlatform('mobile', 'ios')
    })

    afterEach(() => {
        setTestPlatform('web')
        mockHasSavedCredentials.mockReturnValue(false)
        mockGetCredentials.mockReset()
    })

    it('signs in with the credentials saved in the keychain', async () => {
        mockHasSavedCredentials.mockReturnValue(true)
        mockGetCredentials.mockResolvedValue({ jid: 'user@example.com', password: 'stored-secret', server: null })

        render(<LoginScreen />)

        await waitFor(() => expect(mockConnect).toHaveBeenCalledWith(
            expect.objectContaining({ jid: 'user@example.com', password: 'stored-secret', rememberSession: true }),
        ))
    })

    it('saves the credentials in the keychain when the user asks to be remembered', async () => {
        mockConnect.mockResolvedValue({ jid: 'user@example.com', authentication: { method: 'password', mechanism: 'PLAIN' } })
        mockGetDomainFromJid.mockReturnValue('example.com')
        const { container } = render(<LoginScreen />)
        expect(await screen.findByText('login.storedInKeychain')).toBeInTheDocument()

        fireEvent.change(container.querySelector('#jid')!, { target: { value: 'user@example.com' } })
        fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'typed-secret' } })
        fireEvent.click(container.querySelector('#remember')!)
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

        await waitFor(() => expect(mockSaveCredentials).toHaveBeenCalledWith('user@example.com', 'typed-secret', expect.anything()))
    })
})

// FLM-2167 review, FLM-2197: unticking Remember me erases a saved sign-in the
// form did not load, such as one a failed logout erase left, on Android as on
// desktop.
describe('LoginScreen Remember me opt-out with a saved sign-in the form did not load', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        useLoginPrefillStore.getState().clearPrefill()
        mockGetDomainFromJid.mockReturnValue(null)
        mockConnect.mockResolvedValue(undefined)
        mockUseConnection.mockReturnValue({ status: 'offline', error: null, connect: mockConnect })
        useAdvancedModeStore.setState({ advancedMode: false })
        mockHasSavedCredentials.mockReturnValue(true)
        mockGetCredentials.mockResolvedValue(null)
        markLoggedOut()
    })

    afterEach(() => {
        setTestPlatform('web')
        mockHasSavedCredentials.mockReturnValue(false)
        mockGetCredentials.mockReset()
        mockDeleteCredentials.mockReset()
        localStorage.clear()
    })

    async function signIn(container: HTMLElement, jid = 'user@example.com', rememberMe = false) {
        // Desktop first waits for a link that opened the app.
        await waitFor(() => expect(container.querySelector('#jid')).toBeEnabled(), { timeout: LAUNCH_LINK_WAIT_MS + 1000 })
        fireEvent.change(container.querySelector('#jid')!, { target: { value: jid } })
        fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'typed-secret' } })
        expect(container.querySelector('#remember')).not.toBeChecked()
        if (rememberMe) fireEvent.click(container.querySelector('#remember')!)
        mockConnect.mockClear()
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(mockConnect).toHaveBeenCalled())
    }
    const signInWithoutRememberMe = (container: HTMLElement) => signIn(container)

    it.each([
        ['mobile', 'android', true],
        ['desktop', 'linux', true],
    ] as const)('on %s %s erases it: %s', async (shell, os, erases) => {
        setTestPlatform(shell, os)
        const { container } = render(<LoginScreen />)

        await signInWithoutRememberMe(container)

        // On desktop the form also reruns the logout's erase; this counts the sign-in's.
        const signInErases = (mockDeleteCredentials.mock.calls as unknown as [{ recorded?: unknown }?][])
            .filter(([options]) => options?.recorded !== undefined)
        expect(signInErases).toHaveLength(erases ? 1 : 0)
    })

    // FLM-2197 review: Windows finds a saved sign-in only under the exact
    // name it was saved with. The sign-in prefill may be the only place that
    // still holds it, and the sign-in replaces that prefill before it erases.
    it('erases under the exact name of the prefill the sign-in replaces, on Windows', async () => {
        setTestPlatform('desktop', 'windows')
        localStorage.setItem('xmpp-last-jid', 'alex@bücher.example')
        const { container } = render(<LoginScreen />)

        await signInWithoutRememberMe(container)

        expect(mockNativeRecord).toHaveBeenCalledWith(expect.objectContaining({
            accounts: expect.arrayContaining(['alex@bücher.example', 'user@example.com']),
        }))
    })

    // FLM-2207 review: a Remember me sign-in under another name replaces
    // that prefill too, and its save erases only the sign-in the app's
    // pointer names, which may be a third account. The logout after it
    // still erases under the replaced prefill's exact name.
    it('keeps the exact name of a replaced prefill for a later logout, on Windows', async () => {
        setTestPlatform('desktop', 'windows')
        localStorage.setItem('xmpp-last-jid', 'alex@bücher.example')
        const { container } = render(<LoginScreen />)

        await signIn(container, 'carol@example.com', true)
        await keychainModule.actual!.markCredentialErasePending({ force: true })

        expect(mockNativeRecord).toHaveBeenCalledOnce()
        expect(mockNativeRecord.mock.calls[0][0].accounts).toContain('alex@bücher.example')
    })

    // FLM-2207 review: only Windows needs a replaced prefill's exact name,
    // so a switch on a host whose keychain lists its items keeps none.
    it.each([
        ['desktop', 'macos'],
        ['desktop', 'linux'],
        ['mobile', 'ios'],
    ] as const)('keeps no replaced prefill name on %s/%s', async (shell, os) => {
        setTestPlatform(shell, os)
        localStorage.setItem('xmpp-last-jid', 'alex@bücher.example')
        const { container } = render(<LoginScreen />)

        await signIn(container, 'carol@example.com', true)

        expect(localStorage.getItem('xmpp-last-jid')).toBe('carol@example.com')
        expect(storageKeys(localStorage).filter(key => key.startsWith('fluux:replaced-login:'))).toEqual([])
    })

    // FLM-2207 review: when the app refuses the record of an unticked
    // sign-in's erase, a later unticked sign-in, which no longer finds the
    // replaced name in the prefill, still erases under it.
    it('erases under a replaced prefill\'s exact name again after the app refused the first erase, on Windows', async () => {
        setTestPlatform('desktop', 'windows')
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            localStorage.setItem('xmpp-last-jid', 'alex@bücher.example')
            mockNativeRecord.mockRejectedValueOnce(new Error('The app could not keep the erase record'))
            const first = render(<LoginScreen />)
            await signIn(first.container)
            await waitFor(() => expect(mockNativeRecord).toHaveBeenCalledOnce())
            first.unmount()

            const { container } = render(<LoginScreen />)
            await signIn(container, 'carol@example.com')

            await waitFor(() => expect(mockNativeRecord).toHaveBeenCalledTimes(2))
            expect(localStorage.getItem('xmpp-last-jid')).toBe('carol@example.com')
            expect(mockNativeRecord.mock.calls[1][0].accounts).toContain('alex@bücher.example')
        } finally { errors.mockRestore() }
    })
})

// A saved password fills the form only for the account and server entered
// last, and never travels with a change to another one. Android keeps its own
// store; iPhone and macOS stand for the other keychains, which share this code.
describe.each([
    { name: 'iPhone', shell: 'mobile', os: 'ios' },
    { name: 'macOS', shell: 'desktop', os: 'macos' },
    { name: 'Android', shell: 'mobile', os: 'android' },
] as const)('LoginScreen saved password on $name', ({ shell, os }) => {
    // As the form saves it: the server is the target the empty field resolved to.
    const saved = { jid: 'first@example.com', password: 'first-secret', server: 'example.com' }

    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        sessionStorage.clear()
        useLoginPrefillStore.getState().clearPrefill()
        mockGetDomainFromJid.mockImplementation((jid: string) => jid.split('@')[1] ?? null)
        // The sign-in that saved it, the last one entered.
        localStorage.setItem(LAST_LOGIN_JID, 'first@example.com')
        localStorage.setItem('xmpp-last-server', 'example.com')
        mockConnect.mockResolvedValue(undefined)
        // A remembered sign-in that failed: the form waits for the person.
        mockUseConnection.mockReturnValue({ status: 'error', error: 'Connection failed', connect: mockConnect })
        useAdvancedModeStore.setState({ advancedMode: false })
        mockHasSavedCredentials.mockReturnValue(true)
        mockGetCredentials.mockResolvedValue(saved)
        setTestPlatform(shell, os)
    })

    afterEach(() => {
        setTestPlatform('web')
        mockHasSavedCredentials.mockReturnValue(false)
        mockGetCredentials.mockReset()
        useLoginPrefillStore.getState().clearPrefill()
        localStorage.clear()
        sessionStorage.clear()
    })

    const field = (container: HTMLElement, id: 'jid' | 'password' | 'server') => container.querySelector(`#${id}`) as HTMLInputElement

    // Another server than the one it was saved for asks for the password again too.
    it.each([
        ['account', LAST_LOGIN_JID, 'second@example.com', 'jid'],
        ['server', 'xmpp-last-server', 'other.example.net', 'server'],
    ] as const)('leaves the saved password out when the %s entered last is another', async (_, key, value, id) => {
        localStorage.setItem(key, value)
        const { container } = render(<LoginScreen />)

        await waitFor(() => expect(field(container, 'jid')).toBeEnabled())

        expect(mockGetCredentials).toHaveBeenCalledOnce()
        expect(field(container, id)).toHaveValue(value)
        expect(field(container, 'password')).toHaveValue('')
    })

    it.each(['typed', 'link'] as const)('drops the saved password when the account is changed (%s)', async (change) => {
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'password')).toHaveValue('first-secret'))

        if (change === 'typed') fireEvent.change(field(container, 'jid'), { target: { value: 'other@example.com' } })
        else act(() => useLoginPrefillStore.getState().setPrefill({ jid: 'other@example.com' }))

        await waitFor(() => expect(field(container, 'jid')).toHaveValue('other@example.com'))
        expect(field(container, 'password')).toHaveValue('')
        // FLM-2167 review: nor does the form still say it filled the password.
        expect(screen.queryByText('login.credentialsLoaded')).toBeNull()
    })

    it.each(['typed', 'link'] as const)('drops the saved password when the server is changed (%s)', async (change) => {
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'password')).toHaveValue('first-secret'))

        if (change === 'typed') fireEvent.change(field(container, 'server'), { target: { value: 'other.example.net' } })
        else act(() => useLoginPrefillStore.getState().setPrefill({ server: 'wss://other.example.net/ws' }))

        await waitFor(() => expect(field(container, 'server')).not.toHaveValue('example.com'))
        expect(field(container, 'password')).toHaveValue('')
        expect(screen.queryByText('login.credentialsLoaded')).toBeNull()
    })

    it('keeps the saved password while the server still leads to the same place', async () => {
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'password')).toHaveValue('first-secret'))

        // An empty field connects to the account's domain, where the password was saved.
        fireEvent.change(field(container, 'server'), { target: { value: '' } })

        expect(field(container, 'password')).toHaveValue('first-secret')
    })

    it('keeps a password the person typed when the account is changed', async () => {
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'password')).toHaveValue('first-secret'))

        fireEvent.change(field(container, 'password'), { target: { value: 'typed-secret' } })
        fireEvent.change(field(container, 'jid'), { target: { value: 'other@example.com' } })

        expect(field(container, 'password')).toHaveValue('typed-secret')
    })

    it('sends the saved password again for a retry on the account entered last', async () => {
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'password')).toHaveValue('first-secret'))

        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

        await waitFor(() => expect(mockConnect).toHaveBeenCalledWith(
            expect.objectContaining({ jid: 'first@example.com', password: 'first-secret' }),
        ))
    })

    // A reload restores the tab's session before it reads the keychain: once
    // the person signs in to another account or server, the session they
    // replaced must not reopen it.
    it.each([
        ['account', 'jid', 'second@example.com'],
        ['server', 'server', 'other.example.net'],
    ] as const)('retires the tab session of the replaced %s even when the new sign-in fails', async (_, id, value) => {
        const { saveSession, getSession } = await vi.importActual<typeof import('@/utils/sessionStorage')>('@/utils/sessionStorage')
        saveSession(saved.jid, saved.password, saved.server)
        mockConnect.mockRejectedValue(new Error('not-authorized'))
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'password')).toHaveValue('first-secret'))

        fireEvent.change(field(container, id), { target: { value } })
        fireEvent.change(field(container, 'password'), { target: { value: 'second-secret' } })
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

        await waitFor(() => expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ password: 'second-secret' })))
        expect(getSession()).toBeNull()
    })

    it('keeps the tab session when the person signs in to the same account again', async () => {
        const { saveSession, getSession } = await vi.importActual<typeof import('@/utils/sessionStorage')>('@/utils/sessionStorage')
        saveSession(saved.jid, saved.password, saved.server)
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'password')).toHaveValue('first-secret'))

        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

        await waitFor(() => expect(mockConnect).toHaveBeenCalled())
        expect(getSession()).toEqual({ jid: saved.jid, password: saved.password, server: saved.server })
    })

    it('leaves the saved password out when a link chooses the account during the read', async () => {
        let answer!: (credentials: typeof saved) => void
        mockGetCredentials.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(mockGetCredentials).toHaveBeenCalled())

        act(() => useLoginPrefillStore.getState().setPrefill({ jid: 'link@example.com' }))
        answer(saved)
        await waitFor(() => expect(field(container, 'jid')).toBeEnabled())

        expect(field(container, 'jid')).toHaveValue('link@example.com')
        expect(field(container, 'password')).toHaveValue('')
    })
})

// Startup reads the account and server entered last to choose what it restores,
// so on iPhone they are on disk before a sign-in to another one starts; when the
// phone cannot save them, the form says so instead of signing in.
describe('LoginScreen account choice on iPhone', () => {
    const field = (container: HTMLElement, id: 'jid' | 'password') => container.querySelector(`#${id}`) as HTMLInputElement
    const signIn = (container: HTMLElement, jid: string, password: string) => {
        fireEvent.change(field(container, 'jid'), { target: { value: jid } })
        fireEvent.change(field(container, 'password'), { target: { value: password } })
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
    }

    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        useLoginPrefillStore.getState().clearPrefill()
        mockGetDomainFromJid.mockImplementation((jid: string) => jid.split('@')[1] ?? null)
        mockGetFallbackWebsocketUrlForDomain.mockReturnValue(null)
        localStorage.setItem(LAST_LOGIN_JID, 'first@example.com')
        localStorage.setItem('xmpp-last-server', 'example.com')
        mockConnect.mockResolvedValue(undefined)
        mockUseConnection.mockReturnValue({ status: 'offline', error: null, connect: mockConnect })
        useAdvancedModeStore.setState({ advancedMode: false })
        connectionStore.getState().setError(null)
        setTestPlatform('mobile', 'ios')
    })

    afterEach(() => {
        setTestPlatform('web')
        nativeStorageApply.mockImplementation(async () => {})
        connectionStore.getState().setError(null)
        connectionStore.getState().setDiscoveryFailure(null)
        localStorage.clear()
        sessionStorage.clear()
    })

    it('signs in to another account only once the phone has saved it', async () => {
        let store!: () => void
        nativeStorageApply.mockImplementation((change) => LAST_LOGIN_JID in change.set
            ? new Promise<void>((resolve) => { store = resolve })
            : Promise.resolve())
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'jid')).toHaveValue('first@example.com'))

        signIn(container, 'second@example.com', 'second-secret')

        await waitFor(() => expect(nativeStorageApply).toHaveBeenCalledWith(
            { clear: false, set: { [LAST_LOGIN_JID]: 'second@example.com', 'xmpp-last-server': 'example.com' }, remove: [] },
        ))
        expect(mockConnect).not.toHaveBeenCalled()
        await act(async () => store())
        await waitFor(() => expect(mockConnect).toHaveBeenCalledWith(
            expect.objectContaining({ jid: 'second@example.com', password: 'second-secret', server: 'example.com' }),
        ))
        expect(localStorage.getItem(LAST_LOGIN_JID)).toBe('second@example.com')
    })

    it('does not sign in, and says why on its own, when the phone cannot save another account', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        nativeStorageApply.mockImplementation(async (change) => {
            if (LAST_LOGIN_JID in change.set) throw new Error('No space left on device')
        })
        // The form shows the earlier account's failed sign-in, as the connection store holds it.
        connectionStore.getState().setError('WebSocket ECONNERROR wss://example.com/ws', 'unknown')
        connectionStore.getState().setDiscoveryFailure({ domain: 'example.com', target: 'wss://example.com/ws', transport: 'websocket' })
        mockUseConnection.mockImplementation(() => ({ ...connectionStore.getState(), status: 'error', connect: mockConnect }))
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'jid')).toHaveValue('first@example.com'))
        expect(screen.getByText('WebSocket ECONNERROR wss://example.com/ws')).toBeInTheDocument()

        signIn(container, 'second@example.com', 'second-secret')

        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('login.accountChoiceNotSaved'))
        expect(screen.queryByText('WebSocket ECONNERROR wss://example.com/ws')).toBeNull()
        expect(screen.queryByText(/login\.errors\.discoveryFailed/)).toBeNull()
        expect(mockConnect).not.toHaveBeenCalled()
        expect(localStorage.getItem(LAST_LOGIN_JID)).toBe('first@example.com')
        expect(localStorage.getItem('xmpp-last-server')).toBe('example.com')
        consoleError.mockRestore()
    })

    it('compares a choice made while another is being saved with what that save leaves', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        let store!: () => void
        nativeStorageApply.mockImplementation((change) => {
            if (change.set[LAST_LOGIN_JID] === 'second@example.com') return new Promise<void>((resolve) => { store = resolve })
            if (change.set[LAST_LOGIN_JID] === 'first@example.com') return Promise.reject(new Error('No space left on device'))
            return Promise.resolve()
        })
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'jid')).toHaveValue('first@example.com'))

        signIn(container, 'second@example.com', 'second-secret')
        await waitFor(() => expect(nativeStorageApply).toHaveBeenCalled())
        // Back to the first account before the phone has saved the second one.
        signIn(container, 'first@example.com', 'first-secret')
        await act(async () => store())

        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('login.accountChoiceNotSaved'))
        expect(nativeStorageApply).toHaveBeenCalledWith(
            { clear: false, set: { [LAST_LOGIN_JID]: 'first@example.com', 'xmpp-last-server': 'example.com' }, remove: [] },
        )
        expect(mockConnect).not.toHaveBeenCalled()
        expect(localStorage.getItem(LAST_LOGIN_JID)).toBe('second@example.com')
        consoleError.mockRestore()
    })

    it('retires the replaced tab session once the choice is saved, even when an edit stops the sign-in', async () => {
        const { saveSession, getSession } = await vi.importActual<typeof import('@/utils/sessionStorage')>('@/utils/sessionStorage')
        saveSession('first@example.com', 'first-secret', 'example.com')
        let store!: () => void
        nativeStorageApply.mockImplementation((change) => LAST_LOGIN_JID in change.set
            ? new Promise<void>((resolve) => { store = resolve })
            : Promise.resolve())
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'jid')).toHaveValue('first@example.com'))

        signIn(container, 'second@example.com', 'second-secret')
        await waitFor(() => expect(nativeStorageApply).toHaveBeenCalled())
        fireEvent.change(field(container, 'password'), { target: { value: 'second-secret-edited' } })
        await act(async () => store())

        await waitFor(() => expect(getSession()).toBeNull())
        expect(localStorage.getItem(LAST_LOGIN_JID)).toBe('second@example.com')
        expect(mockConnect).not.toHaveBeenCalled()
    })

    it('signs in again to the same account without waiting for the phone to save anything', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        nativeStorageApply.mockImplementation(async () => { throw new Error('No space left on device') })
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(field(container, 'jid')).toHaveValue('first@example.com'))

        signIn(container, 'first@example.com', 'first-secret')

        await waitFor(() => expect(mockConnect).toHaveBeenCalledWith(
            expect.objectContaining({ jid: 'first@example.com', password: 'first-secret' }),
        ))
        expect(connectionStore.getState().error).toBeNull()
        consoleError.mockRestore()
    })
})

// FLM-2167 review: an erase Android refused is shown on the form itself, even
// when the sign-in after it fails, and apart from connection errors.
describe('LoginScreen refused erase notice on Android', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        useLoginPrefillStore.getState().clearPrefill()
        mockGetDomainFromJid.mockReturnValue(null)
        mockUseConnection.mockReturnValue({ status: 'offline', error: null, connect: mockConnect })
        useAdvancedModeStore.setState({ advancedMode: false })
        setTestPlatform('mobile', 'android')
    })

    afterEach(() => {
        act(() => savedPasswordKept.setState(false, true))
        setTestPlatform('web')
        localStorage.clear()
    })

    it('shows that the saved password was not erased, and still after a failed sign-in', async () => {
        mockConnect.mockRejectedValue(new Error('Connection failed'))
        const { container, rerender } = render(<LoginScreen />)
        await waitFor(() => expect(container.querySelector('#jid')).toBeEnabled())
        expect(screen.queryByText('login.savedPasswordNotErased')).toBeNull()

        act(() => savedPasswordKept.setState(true, true))

        expect(screen.getByRole('alert')).toHaveTextContent('login.savedPasswordNotErased')
        expect(container.querySelector('#server')).toBeNull()

        fireEvent.change(container.querySelector('#jid')!, { target: { value: 'user@example.com' } })
        fireEvent.change(screen.getByLabelText('login.passwordLabel'), { target: { value: 'typed-secret' } })
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(mockConnect).toHaveBeenCalled())
        mockUseConnection.mockReturnValue({ status: 'error', error: 'Connection failed', connect: mockConnect })
        rerender(<LoginScreen />)

        expect(screen.getByText('login.savedPasswordNotErased')).toBeInTheDocument()
    })
})

describe('LoginScreen prefill', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        useLoginPrefillStore.getState().clearPrefill()
        mockGetDomainFromJid.mockReturnValue(null)
        mockGetFallbackWebsocketUrlForDomain.mockReturnValue(null)
        mockConnect.mockResolvedValue(undefined)
        mockUseConnection.mockReturnValue({
            status: 'offline',
            error: null,
            connect: mockConnect,
        })
        // Reset advanced mode so tests don't leak into each other
        useAdvancedModeStore.setState({ advancedMode: false })
    })

    it('seeds the JID field from a prefill', async () => {
        useLoginPrefillStore.getState().setPrefill({ jid: 'alice@example.com' })
        const { container } = render(<LoginScreen />)
        const jidInput = container.querySelector('#jid')
        await waitFor(() => expect((jidInput as HTMLInputElement).value).toBe('alice@example.com'))
        // prefill is one-shot: cleared after consumption
        expect(useLoginPrefillStore.getState().prefill).toBeNull()
    })

    it('reveals the server field and shows the custom-server note', async () => {
        useLoginPrefillStore.getState().setPrefill({
            jid: 'alice@example.com',
            server: 'wss://custom.example.com:5443/ws',
        })
        const { container } = render(<LoginScreen />)
        const serverInput = container.querySelector('#server')
        await waitFor(() =>
            expect((serverInput as HTMLInputElement).value).toBe('wss://custom.example.com:5443/ws')
        )
        // host shown in the calm note
        expect(await screen.findByText(/custom\.example\.com/)).toBeTruthy()
    })

    it('reveals the field and shows the note for a native (bare-domain) server', async () => {
        useLoginPrefillStore.getState().setPrefill({
            jid: 'alice@example.com',
            server: 'process-one.net',
        })
        const { container } = render(<LoginScreen />)
        const serverInput = container.querySelector('#server')
        await waitFor(() =>
            expect((serverInput as HTMLInputElement).value).toBe('process-one.net')
        )
        // host shown in the calm note even though the value is not a URL
        expect(await screen.findByText(/process-one\.net/)).toBeTruthy()
    })

    it('lets a prefill JID override the localStorage seed', async () => {
        localStorage.setItem('xmpp-last-jid', 'old@example.com')
        useLoginPrefillStore.getState().setPrefill({ jid: 'new@example.com' })
        const { container } = render(<LoginScreen />)
        const jidInput = container.querySelector('#jid')
        await waitFor(() => expect((jidInput as HTMLInputElement).value).toBe('new@example.com'))
    })
})

describe('LoginScreen — Aurora branding', () => {
  beforeEach(() => {
    useAdvancedModeStore.setState({ advancedMode: false })
    mockUseConnection.mockReturnValue({ status: 'offline', error: null, connect: mockConnect })
  })

  it('renders a brand mark svg + display-font heading (no flat logo img)', () => {
    render(<LoginScreen />)
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading.className).toMatch(/font-display/)
    expect(screen.queryByRole('img')).toBeNull()
    // brand mark is an inline svg of whichever variant is active
    expect(document.querySelector('svg.hollow-icon-mark, svg.app-icon-mark')).not.toBeNull()
  })
})

describe('LoginScreen — advanced-mode toggle', () => {
  beforeEach(() => {
    useAdvancedModeStore.setState({ advancedMode: false })
    mockUseConnection.mockReturnValue({ status: 'offline', error: null, connect: mockConnect })
  })

  it('renders the toggle off and hides the server field by default', () => {
    render(<LoginScreen />)
    expect(screen.getByRole('switch', { name: 'login.advancedMode' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByText('login.serverLabel')).not.toBeInTheDocument()
    expect(document.querySelector('#login-advanced-mode')).toHaveAttribute('role', 'switch')
  })

  it('places the server field after the switch, after Remember me, in document order (not Tab traversal)', () => {
    useAdvancedModeStore.setState({ advancedMode: true })
    render(<LoginScreen />)
    const remember = document.querySelector('#remember') as HTMLElement
    const sw = document.querySelector('#login-advanced-mode') as HTMLElement
    const server = document.querySelector('#server') as HTMLElement
    const order = Array.from(document.querySelectorAll('#remember, #login-advanced-mode, #server'))
    expect(order).toEqual([remember, sw, server])
  })

  it.each([
    ['login.jidLabel', 'email'],
    ['login.serverLabel', 'url'],
  ])('requests an address keyboard without capitals or corrections for %s', (label, mode) => {
    useAdvancedModeStore.setState({ advancedMode: true })
    render(<LoginScreen />)
    const field = screen.getByLabelText(label)
    expect(field).toHaveAttribute('inputmode', mode)
    expect(field).toHaveAttribute('type', 'text')
    expect(field).toHaveAttribute('autocapitalize', 'none')
    expect(field).toHaveAttribute('autocorrect', 'off')
    expect(field).toHaveAttribute('spellcheck', 'false')
  })

  it('has no legacy pressed button for Advanced mode', () => {
    render(<LoginScreen />)
    expect(screen.queryByRole('button', { name: 'login.advancedMode' })).toBeNull()
    expect(document.querySelector('#advanced-mode')).toBeNull()
  })

  it('turns Advanced mode off from the switch, hiding a field it alone revealed', async () => {
    useAdvancedModeStore.setState({ advancedMode: true })
    render(<LoginScreen />)
    fireEvent.click(screen.getByRole('switch', { name: 'login.advancedMode' }))
    await waitFor(() => {
      expect(screen.queryByText('login.serverLabel')).not.toBeInTheDocument()
    })
    expect(useAdvancedModeStore.getState().advancedMode).toBe(false)
  })

  it('flips the switch when its label row is clicked', () => {
    render(<LoginScreen />)
    fireEvent.click(screen.getByText('login.advancedMode'))
    expect(useAdvancedModeStore.getState().advancedMode).toBe(true)
  })

  describe('with a saved server address', () => {
    beforeEach(() => {
      localStorage.setItem('xmpp-last-server', 'wss://saved.example/ws')
      useAdvancedModeStore.setState({ advancedMode: true })
    })
    afterEach(() => {
      localStorage.removeItem('xmpp-last-server')
    })

    it('lets Off through while the saved server independently keeps the field shown', async () => {
      render(<LoginScreen />)
      const sw = screen.getByRole('switch', { name: 'login.advancedMode' })
      await waitFor(() => expect(screen.getByLabelText('login.serverLabel')).toHaveValue('wss://saved.example/ws'))
      expect(sw).not.toBeDisabled()
      fireEvent.click(sw)
      expect(useAdvancedModeStore.getState().advancedMode).toBe(false)
      expect(screen.getByLabelText('login.serverLabel')).toHaveValue('wss://saved.example/ws')
    })

    it('treats a whitespace-only address as an override the switch protects', () => {
      localStorage.removeItem('xmpp-last-server')
      render(<LoginScreen />)
      const sw = screen.getByRole('switch', { name: 'login.advancedMode' })
      expect(sw).not.toBeDisabled()
      fireEvent.change(screen.getByLabelText('login.serverLabel'), { target: { value: '  ' } })
      // The typed value reveals the field, so Off would keep it: still enabled.
      expect(sw).not.toBeDisabled()
      fireEvent.keyDown(window, { key: ',', ctrlKey: true })
      expect(sw).toBeDisabled()
    })

    it('shows the switch on but disabled when Off would hide the saved address', async () => {
      render(<LoginScreen />)
      await waitFor(() => expect(screen.getByLabelText('login.serverLabel')).toHaveValue('wss://saved.example/ws'))
      fireEvent.keyDown(window, { key: ',', ctrlKey: true })
      const sw = screen.getByRole('switch', { name: 'login.advancedMode' })
      expect(sw).toHaveAttribute('aria-checked', 'true')
      expect(sw).toBeDisabled()
      fireEvent.click(sw)
      expect(useAdvancedModeStore.getState().advancedMode).toBe(true)
    })
  })
})

describe('LoginScreen — icon-style variant', () => {
  beforeEach(() => {
    useAdvancedModeStore.setState({ advancedMode: false })
    mockUseConnection.mockReturnValue({ status: 'offline', error: null, connect: mockConnect })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('defaults to the hollow mark when the flag is unset', () => {
    render(<LoginScreen />)
    expect(document.querySelector('svg.hollow-icon-mark')).not.toBeNull()
    expect(document.querySelector('svg.app-icon-mark')).toBeNull()
  })

  it('renders the plain glass mark when VITE_FLUUX_ICON_STYLE=plain', () => {
    vi.stubEnv('VITE_FLUUX_ICON_STYLE', 'plain')
    render(<LoginScreen />)
    expect(document.querySelector('svg.app-icon-mark')).not.toBeNull()
    expect(document.querySelector('svg.hollow-icon-mark')).toBeNull()
  })

  it('falls back to the hollow mark for an unknown flag value', () => {
    vi.stubEnv('VITE_FLUUX_ICON_STYLE', 'sparkly')
    render(<LoginScreen />)
    expect(document.querySelector('svg.hollow-icon-mark')).not.toBeNull()
  })
})


describe('LoginScreen credential validation', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        useLoginPrefillStore.getState().clearPrefill()
        useAdvancedModeStore.setState({ advancedMode: false })
        setTestPlatform('mobile', 'ios')
        mockHasSavedCredentials.mockReturnValue(false)
        mockGetDomainFromJid.mockReturnValue('example.invalid')
        mockGetFallbackWebsocketUrlForDomain.mockReturnValue(null)
        mockUseConnection.mockReturnValue({ status: 'offline', error: null, connect: mockConnect })
        keychainModule.actual!.resetKeychainLaunchStateForTesting()
    })
    afterEach(() => {
        mockHasSavedCredentials.mockReturnValue(false)
        mockGetCredentials.mockReset()
        mockDeleteCredentials.mockReset()
        mockNativeRecord.mockReset()
        mockNativeDelete.mockReset()
    })
    it.each(['password', 'fast-token', null])('saves a changed password only after password authentication, got %s', async (method) => {
        mockConnect.mockResolvedValue({ jid: 'fixture@example.invalid', authentication: method ? { method, mechanism: method === 'password' ? 'PLAIN' : 'HT-SHA-256-NONE' } : null })
        const { container } = render(<LoginScreen />)
        await screen.findByText('login.storedInKeychain')
        fireEvent.change(container.querySelector('#jid')!, { target: { value: 'fixture@example.invalid' } })
        fireEvent.change(container.querySelector('#password')!, { target: { value: 'local-secret' } })
        fireEvent.click(container.querySelector('#remember')!)
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(mockConnect).toHaveBeenCalledOnce())
        await new Promise(resolve => setTimeout(resolve, 0))
        if (method === 'password') expect(mockSaveCredentials).toHaveBeenCalledWith('fixture@example.invalid', 'local-secret', expect.anything())
        else expect(mockSaveCredentials).not.toHaveBeenCalled()
    })
    // A password changed in Settings while the sign-in finishes its setup must
    // not be overwritten by the password typed here once connect() resolves.
    it('saves the typed password when the server accepts the sign-in, not again after the setup', async () => {
        let finishSetup!: () => void
        mockConnect.mockImplementation(async ({ jid }: { jid: string }) => {
            const authenticated = { jid, authentication: { method: 'password', mechanism: 'PLAIN' } }
            // The SDK reports the session online before it announces the sign-in.
            mockUseConnection.mockReturnValue({ status: 'online', error: null, connect: mockConnect })
            announceSignIn(authenticated)
            await new Promise<void>(resolve => { finishSetup = resolve })
            return authenticated
        })
        const { container } = render(<LoginScreen />)
        await screen.findByText('login.storedInKeychain')
        fireEvent.change(container.querySelector('#jid')!, { target: { value: 'fixture@example.invalid' } })
        fireEvent.change(container.querySelector('#password')!, { target: { value: 'local-secret' } })
        fireEvent.click(container.querySelector('#remember')!)
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

        // Accepted and still setting up: Settings can change the password from here on.
        await waitFor(() => expect(mockSaveCredentials).toHaveBeenCalledExactlyOnceWith('fixture@example.invalid', 'local-secret', expect.anything()))
        expect(mockSaveSession).toHaveBeenCalledExactlyOnceWith('fixture@example.invalid', 'local-secret', expect.anything())

        finishSetup()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(mockSaveSession).toHaveBeenCalledOnce()
        expect(mockSaveCredentials).toHaveBeenCalledOnce()
    })
    // #1224: a Linux desktop without a running Secret Service signs in, but
    // the keyring refuses the password the user asked to be remembered.
    it('tells the user when the keychain could not save the password', async () => {
        setTestPlatform('desktop', 'linux')
        useToastStore.setState({ toasts: [] })
        mockConnect.mockResolvedValue({ jid: 'fixture@example.invalid', authentication: { method: 'password', mechanism: 'PLAIN' } })
        mockSaveCredentials.mockRejectedValueOnce('keychain-unavailable: Keychain platform error during save: '
            + 'Platform secure storage failure: DBus error: The name org.freedesktop.secrets was not provided by any .service files')
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(container.querySelector('#jid')).toBeEnabled(), { timeout: LAUNCH_LINK_WAIT_MS + 1000 })
        fireEvent.change(container.querySelector('#jid')!, { target: { value: 'fixture@example.invalid' } })
        fireEvent.change(container.querySelector('#password')!, { target: { value: 'local-secret' } })
        fireEvent.click(container.querySelector('#remember')!)
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
            expect.objectContaining({ type: 'error', message: 'login.keychainSaveFailed' }),
        ]))
        errors.mockRestore()
        useToastStore.setState({ toasts: [] })
    })
    // FLM-2197 review, captain's choice: no password is saved while an older
    // one could not be erased, as when macOS refuses to remove a copy an
    // earlier version left. The message says so, not that the keychain is
    // locked, and shows its steps to try again whole.
    it('tells the user Remember me waits until a password saved earlier is erased', async () => {
        setTestPlatform('desktop', 'macos')
        useToastStore.setState({ toasts: [] })
        mockConnect.mockResolvedValue({ jid: 'fixture@example.invalid', authentication: { method: 'password', mechanism: 'PLAIN' } })
        mockSaveCredentials.mockRejectedValueOnce('earlier-erase-pending:Failed to delete old item: User canceled the operation.')
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        const { container } = render(<LoginScreen />)
        await screen.findByText('login.storedInKeychain')
        fireEvent.change(container.querySelector('#jid')!, { target: { value: 'fixture@example.invalid' } })
        fireEvent.change(container.querySelector('#password')!, { target: { value: 'local-secret' } })
        fireEvent.click(container.querySelector('#remember')!)
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
            expect.objectContaining({ type: 'error', message: 'login.keychainEarlierErasePending', wrap: true }),
        ]))
        errors.mockRestore()
        useToastStore.setState({ toasts: [] })
    })
    // FLM-2197 review: logout opens this form, on desktop after a reload, and
    // the form runs the erase the logout recorded again. When that erase is
    // not done, the form says a saved password may remain and how to try
    // again; once it is done, it says nothing. FLM-2206 review: on Windows,
    // where trying again may not reach a password an earlier version saved,
    // it also says where to remove one by hand.
    it.each([
        ['is done', 'windows', true, null],
        ['fails', 'windows', false, 'login.keychainEraseNotKeptWindows'],
        ['fails', 'linux', false, 'login.keychainEraseNotKept'],
    ] as const)('tells whether a saved password may remain when the erase a logout left %s on %s', async (_, os, done, notice) => {
        setTestPlatform('desktop', os)
        markLoggedOut()
        mockDeleteCredentials.mockImplementation(keychainModule.actual!.deleteCredentials)
        if (done) mockNativeDelete.mockResolvedValue(undefined)
        else mockNativeDelete.mockRejectedValue('keychain-unavailable: Keychain platform error during delete last_user')
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            render(<LoginScreen />)
            await waitFor(() => expect(mockDeleteCredentials.mock.results[0]?.value).toBeDefined())
            await act(() => mockDeleteCredentials.mock.results[0].value)

            expect(mockDeleteCredentials).toHaveBeenCalledExactlyOnceWith({ purpose: 'logout' })
            expect(mockNativeDelete).toHaveBeenCalledOnce()
            expect(mockNativeRecord).not.toHaveBeenCalled()
            expect(screen.queryByText(/^login\.keychainEraseNotKept/)?.textContent ?? null).toBe(notice)
        } finally { errors.mockRestore() }
    })
    // FLM-2197: unticking Remember me erases a saved sign-in even when the
    // form did not load it, here because a link chose the account, and signs
    // in only once the keychain has answered that erase.
    it.each([
        ['desktop', 'macos'],
        ['desktop', 'windows'],
        ['desktop', 'linux'],
        ['mobile', 'ios'],
    ] as const)('erases a saved sign-in the form did not load when Remember me is unticked on %s/%s', async (shell, os) => {
        setTestPlatform(shell, os)
        localStorage.setItem('xmpp-has-saved-credentials', 'true')
        mockHasSavedCredentials.mockReturnValue(true)
        mockGetCredentials.mockResolvedValue({ jid: 'saved@example.invalid', password: 'saved-secret', server: null })
        mockDeleteCredentials.mockImplementation(keychainModule.actual!.deleteCredentials)
        mockNativeRecord.mockResolvedValue(undefined)
        let answerErase!: () => void
        mockNativeDelete.mockImplementationOnce(() => new Promise<void>(resolve => { answerErase = resolve }))
        mockConnect.mockResolvedValue({ jid: 'fixture@example.invalid', authentication: { method: 'password', mechanism: 'PLAIN' } })
        useLoginPrefillStore.getState().setPrefill({ jid: 'fixture@example.invalid' })
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect((container.querySelector('#jid') as HTMLInputElement).value).toBe('fixture@example.invalid'))
        expect((container.querySelector('#remember') as HTMLInputElement).checked).toBe(false)
        fireEvent.change(container.querySelector('#password')!, { target: { value: 'typed-secret' } })
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(mockNativeDelete).toHaveBeenCalledOnce())
        expect(mockNativeRecord).toHaveBeenCalledExactlyOnceWith({ explicit: false, accounts: expect.any(Array), page: expect.any(String), seq: expect.any(Number), earlier: [], sweep: true })
        expect(mockNativeRecord.mock.invocationCallOrder[0]).toBeLessThan(mockNativeDelete.mock.invocationCallOrder[0])
        await act(() => new Promise(resolve => setTimeout(resolve, 0)))
        expect(mockConnect).not.toHaveBeenCalled()

        answerErase()
        await waitFor(() => expect(mockConnect).toHaveBeenCalledOnce())
        expect(mockGetCredentials).not.toHaveBeenCalled()
        expect(mockDeleteCredentials).toHaveBeenCalledOnce()
        expect(mockSaveCredentials).not.toHaveBeenCalled()
    })
    // FLM-2197: an earlier version can leave a saved password while the
    // webview's saved-credentials flag is gone; unticking Remember me still
    // asks the keychain to erase it before signing in. FLM-2206: that erase
    // may sweep what earlier versions left for accounts nothing names.
    it('erases a password an earlier version left when Remember me is unticked', async () => {
        setTestPlatform('desktop', 'windows')
        mockHasSavedCredentials.mockReturnValue(false)
        mockDeleteCredentials.mockImplementation(keychainModule.actual!.deleteCredentials)
        mockNativeRecord.mockResolvedValue(undefined)
        mockNativeDelete.mockResolvedValue(undefined)
        mockConnect.mockResolvedValue({ jid: 'fixture@example.invalid', authentication: { method: 'password', mechanism: 'PLAIN' } })
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(container.querySelector('#jid')).toBeEnabled(), { timeout: LAUNCH_LINK_WAIT_MS + 1000 })
        expect((container.querySelector('#remember') as HTMLInputElement).checked).toBe(false)
        fireEvent.change(container.querySelector('#jid')!, { target: { value: 'fixture@example.invalid' } })
        fireEvent.change(container.querySelector('#password')!, { target: { value: 'typed-secret' } })
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

        await waitFor(() => expect(mockConnect).toHaveBeenCalledOnce())
        expect(mockNativeRecord).toHaveBeenCalledExactlyOnceWith({ explicit: false, accounts: expect.any(Array), page: expect.any(String), seq: expect.any(Number), earlier: [], sweep: true })
        expect(mockNativeDelete).toHaveBeenCalledOnce()
    })
    // FLM-2197 review: an unticked sign-in's erase that the app did not
    // record, or that failed, leaves a saved password that may remain. The
    // sign-in goes on, and the chat view's toasts say so, whole. FLM-2206
    // review: on Windows they also say where to remove a password an earlier
    // version saved by hand.
    it.each([
        ['records and runs it', 'windows', true, true, null],
        ['does not record it', 'windows', false, true, 'login.keychainEraseNotKeptWindows'],
        ['records it but the erase fails', 'windows', true, false, 'login.keychainEraseNotKeptWindows'],
        ['records it but the erase fails', 'linux', true, false, 'login.keychainEraseNotKept'],
    ] as const)('tells whether a saved password may remain when the app %s for an unticked sign-in on %s', async (_, os, records, erases, notice) => {
        setTestPlatform('desktop', os)
        useToastStore.setState({ toasts: [] })
        mockDeleteCredentials.mockImplementation(keychainModule.actual!.deleteCredentials)
        if (records) mockNativeRecord.mockResolvedValue(undefined)
        else mockNativeRecord.mockRejectedValue('Keychain task panicked')
        if (erases) mockNativeDelete.mockResolvedValue(undefined)
        else mockNativeDelete.mockRejectedValue('earlier-erase-pending:denied')
        mockConnect.mockResolvedValue({ jid: 'fixture@example.invalid', authentication: { method: 'password', mechanism: 'PLAIN' } })
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            const { container } = render(<LoginScreen />)
            await waitFor(() => expect(container.querySelector('#jid')).toBeEnabled(), { timeout: LAUNCH_LINK_WAIT_MS + 1000 })
            fireEvent.change(container.querySelector('#jid')!, { target: { value: 'fixture@example.invalid' } })
            fireEvent.change(container.querySelector('#password')!, { target: { value: 'typed-secret' } })
            fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))

            await waitFor(() => expect(mockConnect).toHaveBeenCalledOnce())
            expect(mockNativeRecord).toHaveBeenCalledOnce()
            expect(mockNativeDelete).toHaveBeenCalledTimes(records ? 1 : 0)
            expect(useToastStore.getState().toasts).toEqual(notice ? [
                expect.objectContaining({ type: 'error', message: notice, wrap: true }),
            ] : [])
        } finally { errors.mockRestore(); useToastStore.setState({ toasts: [] }) }
    })
    it('preserves a prefilled keychain password after FAST and replaces it only after password validation', async () => {
        mockHasSavedCredentials.mockReturnValue(true)
        mockGetCredentials.mockResolvedValue({ jid: 'fixture@example.invalid', password: 'previous-secret', server: null })
        mockConnect.mockRejectedValueOnce(new Error('not-authorized'))
        const { container } = render(<LoginScreen />)
        await waitFor(() => expect(mockConnect).toHaveBeenCalledOnce())
        mockConnect.mockResolvedValue({ jid: 'fixture@example.invalid', authentication: { method: 'fast-token', mechanism: 'HT-SHA-256-NONE' } })
        fireEvent.change(container.querySelector('#password')!, { target: { value: 'unverified-secret' } })
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(2))
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(mockSaveCredentials).not.toHaveBeenCalled()
        expect(mockDeleteCredentials).not.toHaveBeenCalled()
        mockConnect.mockResolvedValue({ jid: 'fixture@example.invalid', authentication: { method: 'password', mechanism: 'PLAIN' } })
        fireEvent.change(container.querySelector('#password')!, { target: { value: 'validated-secret' } })
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(mockSaveCredentials).toHaveBeenCalledExactlyOnceWith('fixture@example.invalid', 'validated-secret', expect.anything()))
    })
    it('trims the submitted and remembered JID without changing the password', async () => {
        mockConnect.mockResolvedValue({ authentication: { method: 'password', mechanism: 'PLAIN' } })
        const { container } = render(<LoginScreen />)
        await screen.findByText('login.storedInKeychain')
        fireEvent.change(container.querySelector('#jid')!, { target: { value: ' fixture@example.invalid  ' } })
        fireEvent.change(container.querySelector('#password')!, { target: { value: ' local-secret ' } })
        fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
        await waitFor(() => expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ jid: 'fixture@example.invalid', password: ' local-secret ' })))
        expect(localStorage.getItem('xmpp-last-jid')).toBe('fixture@example.invalid')
    })
    it('keeps keyboard corrections disabled when the password is revealed', async () => {
        const { container } = render(<LoginScreen />)
        const showPassword = screen.getByRole('button', { name: 'login.showPassword' })
        await waitFor(() => expect(showPassword).toBeEnabled())
        const jid = container.querySelector('#jid')!
        const password = container.querySelector('#password')! as HTMLInputElement
        fireEvent.change(password, { target: { value: "local-'quote-secret" } })
        const assertTraits = () => {
            for (const field of [jid, password]) {
                expect(field).toHaveAttribute('autocapitalize', 'none')
                expect(field).toHaveAttribute('autocorrect', 'off')
                expect(field).toHaveAttribute('spellcheck', 'false')
            }
            expect(jid).toHaveAttribute('autocomplete', 'username')
            expect(password).toHaveAttribute('autocomplete', 'current-password')
            expect(password.value).toBe("local-'quote-secret")
        }
        assertTraits()
        fireEvent.click(showPassword)
        expect(password.type).toBe('text')
        assertTraits()
    })
})
