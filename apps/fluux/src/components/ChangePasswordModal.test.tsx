import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { ChangePasswordModal } from './ChangePasswordModal'
import { useToastStore } from '@/stores/toastStore'
import { setPlatformForTesting } from '@/platform'
import { hasSavedCredentials, resetKeychainLaunchStateForTesting, saveCredentials } from '@/utils/keychain'
import { standaloneStartupReconnect } from '@/utils/startupReconnect'
import { getSession, saveSession } from '@/utils/sessionStorage'

const { mockChangePassword, mockInvoke } = vi.hoisted(() => ({
  mockChangePassword: vi.fn(),
  mockInvoke: vi.fn(),
}))

vi.mock('@fluux/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fluux/sdk')>()),
  useConnection: () => ({ changePassword: mockChangePassword, jid: 'fixture@example.invalid' }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

// The keychain helpers run for real; only the native credential commands are
// replaced. The page number a page's first save asks for is answered as the
// app gives it once it read every saved sign-in; mockInvoke answers the rest.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => args[0] === 'begin_credential_page'
    ? Promise.resolve({ page: 1_798_000_000_000, proven: true })
    : mockInvoke(...args),
}))

// A server address entered in the login form's server field, which the login
// form saves with the password and the session keeps.
const CUSTOM_SERVER = 'tcp://chat.example.invalid:5222'

// What the Linux keyring command answers when the login keyring is locked and
// its unlock prompt is dismissed during the save.
const LOCKED_KEYRING_SAVE_ERROR = 'keychain-unavailable: Keychain locked or inaccessible during save: '
  + "Couldn't access platform secure storage: Secret Service: unlock prompt was dismissed"

let restorePlatform: (() => void) | undefined

function submitNewPassword(onClose: () => void) {
  const { container } = render(<ChangePasswordModal onClose={onClose} />)
  fireEvent.change(container.querySelector('#new-password')!, { target: { value: 'new-local-secret' } })
  fireEvent.change(container.querySelector('#confirm-password')!, { target: { value: 'new-local-secret' } })
  fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
}

describe('ChangePasswordModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    resetKeychainLaunchStateForTesting()
    useToastStore.setState({ toasts: [] })
    restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    // Signed in earlier with Remember me: the keychain holds the current password.
    localStorage.setItem('xmpp-has-saved-credentials', 'true')
    // Signed in through a custom server, as the login form and startup record
    // it. A reload of the tab signs in from this session.
    saveSession('fixture@example.invalid', 'current-local-secret', CUSTOM_SERVER)
  })

  afterEach(() => {
    restorePlatform?.()
    localStorage.clear()
    sessionStorage.clear()
    useToastStore.setState({ toasts: [] })
  })

  it('keeps the dialog open and says the change failed when the server refuses it', async () => {
    mockChangePassword.mockRejectedValueOnce(new Error('not-acceptable'))
    const onClose = vi.fn()

    submitNewPassword(onClose)

    expect(await screen.findByText('profile.failedToChangePassword')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    expect(mockInvoke).not.toHaveBeenCalled()
    expect(hasSavedCredentials()).toBe(true)
    expect(getSession('fixture@example.invalid')?.password).toBe('current-local-secret')
  })

  // Without this, a reload of the tab signs in with the old password and fails.
  it('saves the new password in this tab\'s session once the server accepts it', async () => {
    // Signed in without Remember me: nothing in the keychain to update.
    localStorage.removeItem('xmpp-has-saved-credentials')
    mockChangePassword.mockResolvedValueOnce(undefined)
    const onClose = vi.fn()

    submitNewPassword(onClose)

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(getSession('fixture@example.invalid')).toEqual({
      jid: 'fixture@example.invalid',
      password: 'new-local-secret',
      server: CUSTOM_SERVER,
    })
  })

  // The server took the new password, so the change succeeded; only the
  // keychain kept the old one, which would fail at the next start.
  it('closes, says the new password was not saved and stops using the old one when only the keychain update fails', async () => {
    mockChangePassword.mockResolvedValueOnce(undefined)
    mockInvoke.mockRejectedValueOnce(LOCKED_KEYRING_SAVE_ERROR)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onClose = vi.fn()

    submitNewPassword(onClose)

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(mockInvoke).toHaveBeenCalledWith('save_credentials', expect.objectContaining({ password: 'new-local-secret' }))
    expect(screen.queryByText('profile.failedToChangePassword')).toBeNull()
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: 'profile.newPasswordNotSaved' }),
    ])
    // The next start neither reads the keychain nor signs in with the old password.
    expect(hasSavedCredentials()).toBe(false)
    expect(standaloneStartupReconnect()).toBeNull()
    errors.mockRestore()
  })

  // The login form saves the password ("Remember me") when the server accepts
  // the sign-in. A change accepted before that save is done must still end
  // with the new password in the keychain, or the next start signs in with the
  // old one and fails.
  it('saves the new password after a first Remember me save still running when the change is accepted', async () => {
    localStorage.removeItem('xmpp-has-saved-credentials')
    let finishFirstSave = () => {}
    mockInvoke.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishFirstSave = () => resolve(true) }))
    const firstSave = saveCredentials('fixture@example.invalid', 'current-local-secret', CUSTOM_SERVER)
    mockChangePassword.mockResolvedValueOnce(undefined)
    mockInvoke.mockResolvedValueOnce(true)
    const onClose = vi.fn()

    submitNewPassword(onClose)
    await waitFor(() => expect(mockChangePassword).toHaveBeenCalledTimes(1))
    for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve() })
    finishFirstSave()
    await firstSave

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(mockInvoke.mock.calls.map(([, args]) => (args as { password: string }).password))
      .toEqual(['current-local-secret', 'new-local-secret'])
    expect(hasSavedCredentials()).toBe(true)
    expect(useToastStore.getState().toasts).toEqual([])
  })

  // The next start and the login form read the server from this entry, so
  // dropping it would send a custom-server account to domain discovery.
  it('saves the new password with the server the session signed in with and closes without a message when the keychain update works', async () => {
    mockChangePassword.mockResolvedValueOnce(undefined)
    mockInvoke.mockResolvedValueOnce(true)
    const onClose = vi.fn()

    submitNewPassword(onClose)

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
      page: expect.any(Number), seq: expect.any(Number), jid: 'fixture@example.invalid', password: 'new-local-secret', server: CUSTOM_SERVER,
    })
    expect(useToastStore.getState().toasts).toEqual([])
    expect(standaloneStartupReconnect()).toEqual({ kind: 'keychain' })
  })
})
