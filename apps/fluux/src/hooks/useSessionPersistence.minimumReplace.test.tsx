import { expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
vi.mock('@tauri-apps/plugin-deep-link', () => ({
  onOpenUrl: async () => () => {},
  getCurrent: async () => null,
}))
const account = { jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'tls://127.0.0.1:5223' }

// Platform regression coverage requires recovery from Account without a native answer.
// A snapshot can block before the connection state machine starts; capability discovery can block after.
it.each(['snapshot read', 'capability wait'])('replaces a remembered startup held at its %s when No minimum is saved from Account', async held => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  localStorage.clear()
  sessionStorage.clear()
  const restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  saveConnectionMinimum(account.jid, 3)
  saveSession(account.jid, account.password, account.server)
  // Login reads the last server separately from the remembered session. A bare JID would try live WebSocket discovery.
  localStorage.setItem('xmpp-last-server', account.server)
  const discovery = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected discovery in the loopback TLS fixture'))
  let finishProxy!: (listener: { url: string }) => void
  const proxyReply = new Promise<{ url: string }>(resolve => { finishProxy = resolve })
  const startProxy = vi.fn((_target: string) => proxyReply)
  let releaseSnapshot: (() => void) | undefined
  const getRoster = vi.fn((jid: string) => releaseSnapshot
    ? sessionStorageAdapter.getRoster!(jid)
    : new Promise<null>(resolve => { releaseSnapshot = () => resolve(null) }))
  const minimumLevelsKnown = vi.fn(whenNativeLevelsKnown)
  const waiting = new XMPPClient({
    storageAdapter: held === 'snapshot read' ? { ...sessionStorageAdapter, getRoster } : undefined,
    getMinimumConnectionLevel: connectionMinimumForSignIn,
    proxyAdapter: { startProxy, stopProxy: async () => {}, supportsMinimumLevel: () => false, minimumLevelsKnown },
  })
  function Shell() {
    const { startupPending } = useSessionPersistence()
    const { status } = useConnection()
    // App's own routing between the signed-in shell, which holds Account, and the sign-in screen.
    return !startupPending && (status === 'disconnected' || status === 'error') ? <LoginScreen /> : <AccountMinimumConnectionLevel />
  }
  const connect = vi.spyOn(waiting, 'connect')
  const replacementPassword = 'replacement-password'
  try {
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={waiting}><Shell /></XMPPProvider></I18nextProvider>)
    await waitFor(() => {
      expect(connectionStore.getState().status).toBe('connecting')
      if (held === 'snapshot read') expect(getRoster).toHaveBeenCalledWith(account.jid)
      else expect(minimumLevelsKnown).toHaveBeenCalledWith(account.jid, expect.any(AbortSignal))
    })
    expect(startProxy).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '0' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.common.save })) })
    await waitFor(() => expect(screen.getByLabelText(en.login.passwordLabel)).toBeEnabled())
    expect(connectionStore.getState().status).not.toBe('connecting')
    expect(getSession()).toMatchObject({ jid: account.jid })
    fireEvent.change(screen.getByLabelText(en.login.jidLabel), { target: { value: account.jid } })
    fireEvent.change(screen.getByLabelText(en.login.passwordLabel), { target: { value: replacementPassword } })
    const submit = screen.getByRole('button', { name: en.login.connect })
    expect(submit).toBeEnabled()
    await act(async () => { fireEvent.click(submit) })
    await waitFor(() => {
      expect(discovery).not.toHaveBeenCalled()
      expect(startProxy).toHaveBeenCalledExactlyOnceWith(account.server)
    })
    // Stand in for the session an accepted sign-in saves; the proxy is still held before any socket opens.
    saveSession(account.jid, replacementPassword, account.server)
    await act(async () => {
      releaseSnapshot?.()
      await expect(connect.mock.results[0].value).rejects.toThrow(held === 'snapshot read' ? ConnectionCancelledError : 'changed while sign-in was waiting')
    })
    expect(getSession()).toEqual({ jid: account.jid, password: replacementPassword, server: account.server })
  } finally {
    cleanup()
    // Retire the request before unblocking the proxy so no real socket is opened during teardown.
    const disconnected = waiting.disconnect()
    finishProxy({ url: 'ws://127.0.0.1:5280/xmpp-websocket' })
    releaseSnapshot?.()
    try {
      await disconnected
      await Promise.allSettled(connect.mock.results.map(({ value }) => value))
    } finally {
      discovery.mockRestore()
      restore()
    }
  }
})
