import { expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { XMPPProvider, connectionStore, useConnection } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import { setPlatformForTesting } from '@/platform'
import en from '@/i18n/locales/en.json'
import { connectionMinimumForSignIn, saveConnectionMinimum } from '@/utils/connectionMinimum'
import { whenNativeLevelsKnown } from '@/utils/nativeMinimumLevels'
import { saveSession } from '@/utils/sessionStorage'
import { AccountMinimumConnectionLevel } from '@/components/MinimumConnectionLevel'
import { LoginScreen } from '@/components/LoginScreen'
import { useSessionPersistence } from './useSessionPersistence'

vi.unmock('@fluux/sdk')
vi.unmock('@fluux/sdk/react')
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null }))
const account = { jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'tls://127.0.0.1:5223' }

// The approved plan keeps recovery usable without a native answer: No minimum saved from Account
// while the remembered startup is still preparing returns to sign-in, which then connects.
it('replaces a remembered startup when No minimum is saved from Account', async () => {
  localStorage.clear()
  sessionStorage.clear()
  const restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  saveConnectionMinimum(account.jid, 3)
  saveSession(account.jid, account.password, account.server)
  const startProxy = vi.fn(async () => { throw new Error('synthetic-proxy') })
  const waiting = new XMPPClient({
    getMinimumConnectionLevel: connectionMinimumForSignIn,
    proxyAdapter: {
      startProxy, stopProxy: async () => {}, supportsMinimumLevel: () => false,
      minimumLevelsKnown: (jid, retired) => whenNativeLevelsKnown(jid, retired),
    },
  })
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  function Shell() {
    const { startupPending } = useSessionPersistence()
    const { status } = useConnection()
    // App's own routing between the signed-in shell, which holds Account, and the sign-in screen.
    return !startupPending && (status === 'disconnected' || status === 'error') ? <LoginScreen /> : <AccountMinimumConnectionLevel />
  }
  try {
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={waiting}><Shell /></XMPPProvider></I18nextProvider>)
    await waitFor(() => expect(connectionStore.getState().status).toBe('connecting'))
    expect(startProxy).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: en.common.save }))
    await screen.findByRole('button', { name: en.login.connect })
    expect(connectionStore.getState().status).not.toBe('connecting')
    fireEvent.change(screen.getByLabelText(en.login.jidLabel), { target: { value: account.jid } })
    fireEvent.change(screen.getByLabelText(en.login.passwordLabel), { target: { value: account.password } })
    fireEvent.click(screen.getByRole('button', { name: en.login.connect }))
    await waitFor(() => expect(startProxy).toHaveBeenCalled())
  } finally { cleanup(); await waiting.disconnect(); restore() }
})
