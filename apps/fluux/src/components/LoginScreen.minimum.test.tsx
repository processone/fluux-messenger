import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { XMPPProvider } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import { setPlatformForTesting } from '@/platform'
import { readConnectionMinimum, saveConnectionMinimum } from '@/utils/connectionMinimum'
import en from '@/i18n/locales/en.json'
import { LoginScreen } from './LoginScreen'

vi.unmock('@fluux/sdk')

const credentials = vi.hoisted(() => ({
  save: vi.fn(),
  remove: vi.fn(),
}))
vi.mock('@/utils/keychain', () => ({
  hasSavedCredentials: () => true,
  getCredentials: async () => ({ jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'tls://127.0.0.1:5223' }),
  saveCredentials: credentials.save,
  deleteCredentials: credentials.remove,
}))

let restore: () => void
let client: XMPPClient
const policyRead = vi.fn(readConnectionMinimum)
beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  sessionStorage.clear()
  restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  client = new XMPPClient({ getMinimumConnectionLevel: policyRead })
  saveConnectionMinimum('alex@xmpp.fixture.test', 3)
})
afterEach(async () => {
  cleanup()
  await client.disconnect()
  restore()
})

// The accepted fail-closed contract covers saved-credential auto-login and a
// corrected manual retry; neither may replace credentials before acceptance.
describe('LoginScreen minimum refusal', () => {
  it('preserves saved credentials through auto-login and a modified-password refusal', async () => {
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
    await screen.findByText(en.connectionMinimum.failureTitle)
    expect(credentials.save).not.toHaveBeenCalled()
    expect(credentials.remove).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(en.login.passwordLabel), { target: { value: 'fixture-corrected-password' } })
    fireEvent.click(screen.getByRole('button', { name: en.login.connect }))
    await waitFor(() => expect(policyRead).toHaveBeenCalledTimes(2))
    expect(credentials.save).not.toHaveBeenCalled()
    expect(credentials.remove).not.toHaveBeenCalled()
    expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(3)
  })
})
