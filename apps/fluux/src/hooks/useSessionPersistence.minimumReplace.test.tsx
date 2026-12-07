import { expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { ConnectionCancelledError, XMPPProvider, connectionStore, sessionStorageAdapter, useConnection } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import { setPlatformForTesting } from '@/platform'
import en from '@/i18n/locales/en.json'
import { connectionMinimumForSignIn, saveConnectionMinimum } from '@/utils/connectionMinimum'
import { whenNativeLevelsKnown } from '@/utils/nativeMinimumLevels'
import { getSession, saveSession } from '@/utils/sessionStorage'
import { AccountMinimumConnectionLevel } from '@/components/MinimumConnectionLevel'
import { LoginScreen } from '@/components/LoginScreen'
import { useSessionPersistence } from './useSessionPersistence'

vi.unmock('@fluux/sdk')
vi.unmock('@fluux/sdk/react')
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null }))
const account = { jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'tls://127.0.0.1:5223' }

// The approved plan keeps recovery usable without a native answer: No minimum saved from Account
// while the remembered startup is still preparing returns to sign-in, which then connects. The
// snapshot read happens before the connection state machine starts, the capability wait after.
it.each(['snapshot read', 'capability wait'])('replaces a remembered startup held at its %s when No minimum is saved from Account', async held => {
  localStorage.clear()
  sessionStorage.clear()
  const restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  saveConnectionMinimum(account.jid, 3)
  saveSession(account.jid, account.password, account.server)
  const startProxy = vi.fn(async () => { throw new Error('synthetic-proxy') })
  let release: (() => void) | undefined
  const getRoster = vi.fn((jid: string) => release
    ? sessionStorageAdapter.getRoster!(jid)
    : new Promise<null>(resolve => { release = () => resolve(null) }))
  const waiting = new XMPPClient({
    storageAdapter: held === 'snapshot read' ? { ...sessionStorageAdapter, getRoster } : undefined,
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
    const connect = vi.spyOn(waiting, 'connect')
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={waiting}><Shell /></XMPPProvider></I18nextProvider>)
    await waitFor(() => expect(connectionStore.getState().status).toBe('connecting'))
    if (held === 'snapshot read') await waitFor(() => expect(getRoster).toHaveBeenCalled())
    expect(startProxy).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: en.common.save }))
    await screen.findByRole('button', { name: en.login.connect })
    expect(connectionStore.getState().status).not.toBe('connecting')
    expect(getSession()).toMatchObject({ jid: account.jid })
    fireEvent.change(screen.getByLabelText(en.login.jidLabel), { target: { value: account.jid } })
    fireEvent.change(screen.getByLabelText(en.login.passwordLabel), { target: { value: account.password } })
    // The sign-in screen keeps Connect disabled until it has looked up saved credentials.
    await waitFor(() => expect(screen.getByRole('button', { name: en.login.connect })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: en.login.connect }))
    await waitFor(() => expect(startProxy).toHaveBeenCalled())
    // The session the replacement saves once accepted is its own: the retired request ending later,
    // here when its snapshot read returns, must leave it in place.
    saveSession(account.jid, 'replacement-password', account.server)
    release?.()
    // A saved floor answers the capability wait itself, which refuses the request as changed.
    await expect(connect.mock.results[0].value).rejects.toThrow(held === 'snapshot read' ? ConnectionCancelledError : 'changed while sign-in was waiting')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getSession()).toMatchObject({ jid: account.jid, password: 'replacement-password' })
  } finally { release?.(); cleanup(); await waiting.disconnect(); restore() }
})
