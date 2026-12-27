import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { LoginScreen } from './LoginScreen'
import { setPlatformForTesting } from '@/platform'
import { isStartupReconnectAllowed, markReconnectCancelled } from '@/utils/reconnectIntent'

const connect = vi.fn().mockResolvedValue(undefined)
vi.mock('@fluux/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@fluux/sdk')>()),
  useConnectionStatus: () => ({ status: 'disconnected', error: null }),
  useConnectionActions: () => ({ connect }),
  useXMPPContext: () => ({ client: { subscribe: () => () => {} } }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('@/hooks', () => ({ useWindowDrag: () => ({ dragRegionProps: {} }) }))
vi.mock('@/utils/keychain', () => ({
  hasSavedCredentials: () => true,
  getCredentials: async () => ({
    jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'tls://127.0.0.1:5223',
  }),
  saveCredentials: vi.fn(),
  deleteCredentials: vi.fn(async () => true),
  markCredentialErasePending: vi.fn(),
}))
vi.mock('@/stores/encryptionSettingsStore', () => ({ isOpenpgpEnabled: () => false }))

let restore: () => void
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  connect.mockClear()
  restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
})
afterEach(() => restore())

// Cancel must stop the independent remembered-password effect, not explicit submission.
it('loads remembered credentials after cancellation but connects only on explicit submit', async () => {
  markReconnectCancelled()
  render(<LoginScreen />)
  await screen.findByText('login.credentialsLoaded')
  expect(screen.getByDisplayValue('alex@xmpp.fixture.test')).toBeTruthy()
  expect(screen.getByDisplayValue('fixture-password')).toBeTruthy()
  expect(connect).not.toHaveBeenCalled()

  let fallbackEligibleAtConnect: boolean | undefined
  connect.mockImplementationOnce(async () => { fallbackEligibleAtConnect = isStartupReconnectAllowed() })
  fireEvent.click(screen.getByRole('button', { name: 'login.connect' }))
  await waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
  expect(fallbackEligibleAtConnect).toBe(true)
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({
    jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'tls://127.0.0.1:5223',
  }))
})
