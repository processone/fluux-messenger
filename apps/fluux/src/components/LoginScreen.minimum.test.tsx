import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { XMPPProvider } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import { setPlatformForTesting } from '@/platform'
import { readConnectionMinimum, saveConnectionMinimum, setMinimumRetirement } from '@/utils/connectionMinimum'
import en from '@/i18n/locales/en.json'
import { loadNativeMinimumLevels } from '@/utils/nativeMinimumLevels'
import { LoginScreen } from './LoginScreen'

vi.unmock('@fluux/sdk')

const native = vi.hoisted(() => ({ levels: [] as number[] }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => native.levels }))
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

  // The approved plan requires every sign-in to honor the floor: while a change from this screen is
  // still retiring older credentials, submitting must wait for it instead of opening a socket under the old floor.
  it('holds a manual sign-in until a pending floor change has been saved', async () => {
    let release!: () => void
    const retired = new Promise<void>(resolve => { release = resolve })
    setMinimumRetirement({ begin: () => retired, end: () => {} })
    try {
      const i18n = createInstance()
      await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
      render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
      await screen.findByText(en.connectionMinimum.failureTitle)
      await waitFor(() => expect(policyRead).toHaveBeenCalled())
      await new Promise(resolve => setTimeout(resolve, 50))
      const readsBefore = policyRead.mock.calls.length
      fireEvent.change(await screen.findByLabelText(en.connectionMinimum.label), { target: { value: '0' } })
      fireEvent.change(screen.getByLabelText(en.login.passwordLabel), { target: { value: 'fixture-corrected-password' } })
      fireEvent.click(screen.getByRole('button', { name: en.login.connect }))
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(policyRead.mock.calls.length).toBe(readsBefore)
      expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(3)
      release()
      await waitFor(() => expect(policyRead.mock.calls.length).toBeGreaterThan(readsBefore))
      expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(0)
    } finally { release(); setMinimumRetirement(undefined) }
  })

  // The approved plan keeps recovery and the qualified levels reachable through the real sign-in
  // screen on a phone, not only through the leaf control.
  it('keeps a saved floor the phone build cannot offer visible and changeable on the sign-in screen', async () => {
    restore(); restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    native.levels = []
    await loadNativeMinimumLevels()
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
    const select = await screen.findByLabelText(en.connectionMinimum.label)
    expect(select).toHaveValue('3')
    expect([...select.querySelectorAll('option')].map(option => option.value)).toEqual(['0', '3'])
    fireEvent.change(select, { target: { value: '0' } })
    await waitFor(() => expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(0))
  })

  it('lists the reported classical levels on the sign-in screen of a qualified phone build', async () => {
    restore(); restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    localStorage.clear()
    native.levels = [1, 2]
    await loadNativeMinimumLevels()
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
    const select = await screen.findByLabelText(en.connectionMinimum.label)
    expect([...select.querySelectorAll('option')].map(option => option.value)).toEqual(['0', '1', '2'])
  })
})
