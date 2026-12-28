import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { XMPPProvider, connectionStore, useConnection } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import { setPlatformForTesting } from '@/platform'
import { readConnectionMinimum, resetConnectionMinimumForTesting, saveConnectionMinimum, setMinimumRetirement } from '@/utils/connectionMinimum'
import en from '@/i18n/locales/en.json'
import { loadNativeMinimumLevels, resetNativeMinimumLevelsForTesting } from '@/utils/nativeMinimumLevels'
import { commitConnectionMinimum, connectionMinimumForSignIn } from '@/utils/connectionMinimum'
import { LoginScreen } from './LoginScreen'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { installPhoneStorage } from '@/test-utils/phoneStorage'

vi.unmock('@fluux/sdk')

const native = vi.hoisted(() => ({ levels: [] as number[] }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => native.levels }))
// Tests that only read the form turn the saved-credential sign-in off: it would still be running on a client
// that afterEach has disconnected, and its late result would land in the next test's panel.
const credentials = vi.hoisted(() => ({
  saved: true,
  save: vi.fn(),
  remove: vi.fn(async () => true),
  record: vi.fn(),
}))
vi.mock('@/utils/keychain', () => ({
  hasSavedCredentials: () => credentials.saved,
  getCredentials: async () => ({ jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'tls://127.0.0.1:5223' }),
  saveCredentials: credentials.save,
  deleteCredentials: credentials.remove,
  markCredentialErasePending: credentials.record,
}))

// A server that refuses every connection: the browser socket reports an error, then closes unclean.
class RefusedSocket extends EventTarget {
  constructor() {
    super()
    setTimeout(() => {
      this.dispatchEvent(new Event('error'))
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '', wasClean: false }))
    })
  }
  send() {}
  close() {}
}

let restore: () => void
let restoreStorage: (() => Promise<void>) | undefined
let client: XMPPClient
const policyRead = vi.fn(readConnectionMinimum)
beforeEach(() => {
  vi.clearAllMocks()
  credentials.saved = true
  connectionStore.getState().reset()
  localStorage.clear()
  sessionStorage.clear()
  useAdvancedModeStore.getState().setAdvancedMode(false)
  // Both modules keep their state for the whole file: a refused change or a native answer left
  // by one test would otherwise decide how the next one signs in.
  resetConnectionMinimumForTesting()
  resetNativeMinimumLevelsForTesting()
  native.levels = []
  restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  client = new XMPPClient({ getMinimumConnectionLevel: policyRead })
  saveConnectionMinimum('alex@xmpp.fixture.test', 3)
})
afterEach(async () => {
  cleanup()
  await client.disconnect()
  await restoreStorage?.()
  restoreStorage = undefined
  restore()
})

// The accepted fail-closed contract covers saved-credential auto-login and a
// corrected manual retry; neither may replace credentials before acceptance.
describe('LoginScreen minimum refusal', () => {
  it('preserves saved credentials through auto-login and a modified-password refusal', async () => {
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
    await screen.findByText(en.connectionMinimum.refusal.unavailable.title)
    expect(credentials.save).not.toHaveBeenCalled()
    expect(credentials.record).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(en.login.passwordLabel), { target: { value: 'fixture-corrected-password' } })
    fireEvent.click(screen.getByRole('button', { name: en.login.connect }))
    await waitFor(() => expect(policyRead).toHaveBeenCalledTimes(2))
    expect(credentials.save).not.toHaveBeenCalled()
    expect(credentials.record).not.toHaveBeenCalled()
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
      await screen.findByText(en.connectionMinimum.refusal.unavailable.title)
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

  // The approved plan requires an explicit choice before lower protection is used: a raise that
  // starts after the sign-in was submitted, and then fails, must stop that sign-in.
  it('abandons a sign-in when a floor raise fails during its preparation', async () => {
    saveConnectionMinimum('alex@xmpp.fixture.test', 1)
    let claim!: (claimed: boolean) => void
    const claimed = new Promise<boolean>(resolve => { claim = resolve })
    const claimConnection = vi.fn(() => claimed)
    const connect = vi.spyOn(client, 'connect')
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen claimConnection={claimConnection} /></XMPPProvider></I18nextProvider>)
    await waitFor(() => expect(claimConnection).toHaveBeenCalled())
    setMinimumRetirement({ begin: () => Promise.reject(new Error('synthetic-retirement-failure')), end: () => {} })
    try {
      await expect(commitConnectionMinimum('alex@xmpp.fixture.test', 3)).rejects.toThrow('synthetic-retirement-failure')
      claim(true)
      await screen.findByText(en.connectionMinimum.refusal.notSaved.title)
      expect(connect).not.toHaveBeenCalled()
    } finally { claim(false); setMinimumRetirement(undefined) }
  })

  // The approved plan requires an explicit choice before lower protection is used: after a refused
  // raise no attempt, started before or after, gets a floor until a person saves one or connects.
  it('keeps every sign-in refused after a failed raise until a person connects or saves', async () => {
    saveConnectionMinimum('alex@xmpp.fixture.test', 1)
    vi.stubGlobal('fetch', async () => { throw new TypeError('offline') })
    const startProxy = vi.fn(async () => { throw new Error('synthetic-proxy') })
    const gated = new XMPPClient({
      getMinimumConnectionLevel: connectionMinimumForSignIn,
      proxyAdapter: { startProxy, stopProxy: async () => {}, supportsMinimumConnectionLevel: true },
    })
    const refuse = async () => {
      setMinimumRetirement({ begin: () => Promise.reject(new Error('synthetic-retirement-failure')), end: () => {} })
      try { await expect(commitConnectionMinimum('alex@xmpp.fixture.test', 2)).rejects.toThrow('synthetic-retirement-failure') }
      finally { setMinimumRetirement(undefined) }
    }
    try {
      await refuse()
      const i18n = createInstance()
      await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
      render(<I18nextProvider i18n={i18n}><XMPPProvider client={gated}><LoginScreen /></XMPPProvider></I18nextProvider>)
      // The saved-credential sign-in is automatic, so it is refused.
      await screen.findByText(en.connectionMinimum.refusal.notSaved.title)
      expect(startProxy).not.toHaveBeenCalled()
      expect(() => connectionMinimumForSignIn('Alex@XMPP.fixture.test')).toThrow('was not saved')
      expect(connectionMinimumForSignIn('sam@xmpp.fixture.test')).toBe(0)
      await waitFor(() => expect(screen.getByRole('button', { name: en.login.connect })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: en.login.connect }))
      await waitFor(() => expect(startProxy).toHaveBeenCalled())
      expect(connectionMinimumForSignIn('alex@xmpp.fixture.test')).toBe(1)
      await refuse()
      await commitConnectionMinimum('alex@xmpp.fixture.test', 2)
      expect(connectionMinimumForSignIn('alex@xmpp.fixture.test')).toBe(2)
    } finally { cleanup(); await gated.disconnect(); vi.unstubAllGlobals() }
  })

  // FLM-1001 asks for explicit recovery: a reconnection ended by a refused change shows the reason
  // on the real sign-in screen, which sends nothing with the remembered password by itself.
  it('waits for Connect after a refused change ends a reconnection', async () => {
    saveConnectionMinimum('alex@xmpp.fixture.test', 0)
    const gated = new XMPPClient({ getMinimumConnectionLevel: connectionMinimumForSignIn })
    const connect = vi.spyOn(gated, 'connect')
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    function Shell() {
      const { status } = useConnection()
      // App's own routing to the sign-in screen once a session has ended.
      return status === 'disconnected' || status === 'error' ? <LoginScreen /> : <p>{status}</p>
    }
    try {
      // The first attempt is refused by the server, so the client starts retrying.
      vi.stubGlobal('WebSocket', RefusedSocket)
      void gated.connect({ jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'ws://127.0.0.1:5280/ws', skipDiscovery: true, autoRetryOnTransientFailure: true }).catch(() => {})
      await waitFor(() => expect(connectionStore.getState().status).toBe('reconnecting'), { timeout: 5000 })
      setMinimumRetirement({ begin: () => Promise.reject(new Error('synthetic-retirement-failure')), end: () => {} })
      try { await expect(commitConnectionMinimum('alex@xmpp.fixture.test', 2)).rejects.toThrow('synthetic-retirement-failure') }
      finally { setMinimumRetirement(undefined) }
      render(<I18nextProvider i18n={i18n}><XMPPProvider client={gated}><Shell /></XMPPProvider></I18nextProvider>)
      await screen.findByText(en.connectionMinimum.refusal.notSaved.title, undefined, { timeout: 5000 })
      await waitFor(() => expect(screen.getByRole('button', { name: en.login.connect })).toBeEnabled())
      expect(connect).toHaveBeenCalledTimes(1)
      expect(screen.getByText(en.connectionMinimum.refusal.notSaved.title)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: en.login.connect }))
      await waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    } finally { cleanup(); await gated.disconnect(); vi.unstubAllGlobals() }
  }, 15_000)

  // Every authentication path reads the floor through this: none may use the old one mid-save.
  it('gives no floor to authenticate with while one is being saved', async () => {
    let release!: () => void
    const retired = new Promise<void>(resolve => { release = resolve })
    setMinimumRetirement({ begin: () => retired, end: () => {} })
    try {
      const commit = commitConnectionMinimum('alex@xmpp.fixture.test', 0)
      expect(() => connectionMinimumForSignIn('Alex@XMPP.fixture.test')).toThrow('being saved')
      release()
      await commit
      expect(connectionMinimumForSignIn('alex@xmpp.fixture.test')).toBe(0)
    } finally { release(); setMinimumRetirement(undefined) }
  })

  // The approved plan keeps recovery usable without a native answer: choosing No minimum ends the
  // waiting attempt, and the next one signs in without that answer ever arriving.
  it('lets No minimum sign in while the native answer never comes', async () => {
    vi.resetModules()
    const fresh = {
      screen: await import('./LoginScreen'),
      floor: await import('@/utils/connectionMinimum'),
      platform: await import('@/platform'),
      sdk: await import('@fluux/sdk'),
      core: await import('@fluux/sdk/core'),
      levels: await import('@/utils/nativeMinimumLevels'),
    }
    const restoreFresh = fresh.platform.setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    const startProxy = vi.fn(async () => { throw new Error('synthetic-proxy') })
    const waiting = new fresh.core.XMPPClient({
      getMinimumConnectionLevel: fresh.floor.connectionMinimumForSignIn,
      proxyAdapter: { startProxy, stopProxy: async () => {}, minimumLevelsKnown: (jid, retired) => fresh.levels.whenNativeLevelsKnown(jid, retired), supportsMinimumLevel: () => false },
    })
    try {
      const i18n = createInstance()
      await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
      const connect = vi.spyOn(waiting, 'connect')
      render(<I18nextProvider i18n={i18n}><fresh.sdk.XMPPProvider client={waiting}><fresh.screen.LoginScreen /></fresh.sdk.XMPPProvider></I18nextProvider>)
      await waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
      const button = screen.getByRole('button', { name: new RegExp(`${en.login.connect}|${en.login.connecting}`) })
      expect(button).toBeDisabled()
      fireEvent.change(await screen.findByLabelText(en.connectionMinimum.label), { target: { value: '0' } })
      await waitFor(() => expect(screen.getByRole('button', { name: en.login.connect })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: en.login.connect }))
      await waitFor(() => expect(startProxy).toHaveBeenCalled())
    } finally { cleanup(); await waiting.disconnect(); restoreFresh() }
  })

  // The approved plan keeps recovery and the qualified levels reachable through the real sign-in
  // screen on a phone, not only through the leaf control.
  it('keeps a saved floor the phone build cannot offer visible and changeable on the sign-in screen', async () => {
    restore(); restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    const floorKey = `fluux:tls-minimum:${encodeURIComponent('alex@xmpp.fixture.test')}`
    restoreStorage = installPhoneStorage({ [floorKey]: '3' })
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
    credentials.saved = false
    restore(); restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    localStorage.clear()
    useAdvancedModeStore.getState().setAdvancedMode(true)
    native.levels = [1, 2]
    await loadNativeMinimumLevels()
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
    const select = await screen.findByLabelText(en.connectionMinimum.label)
    expect([...select.querySelectorAll('option')].map(option => option.value)).toEqual(['0', '1', '2'])
  })

  // FLM-1128: a saved level stays enforced with Advanced mode off, and the refused person sees the selector.
  it('refuses a saved Level 2 with Advanced mode off and shows the selector beside the refusal', async () => {
    saveConnectionMinimum('alex@xmpp.fixture.test', 2)
    native.levels = [1, 2, 3]
    await loadNativeMinimumLevels()
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
    // The wording of each refusal belongs to the refusal panel's own tests; this test owns that the refused
    // sign-in leaves the selector beside the panel and the saved level in force.
    const refusal = await waitFor(() => {
      const alert = screen.getAllByRole('alert').find(element => /minimum/i.test(element.textContent ?? ''))
      expect(alert).toBeDefined()
      return alert!
    })
    const select = screen.getByLabelText(en.connectionMinimum.label)
    expect(select).toHaveValue('2')
    expect(useAdvancedModeStore.getState().advancedMode).toBe(false)
    expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(2)
    expect(refusal).toBeVisible()
  })

  // FLM-1128 spec 3: the selector follows the server field, in DOM and therefore Tab order.
  it('places the selector after the Advanced mode switch and the server field', async () => {
    credentials.saved = false
    useAdvancedModeStore.getState().setAdvancedMode(true)
    native.levels = [1, 2, 3]
    await loadNativeMinimumLevels()
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
    const select = await screen.findByLabelText(en.connectionMinimum.label)
    const toggle = screen.getByRole('switch', { name: en.login.advancedMode })
    const server = document.getElementById('server')!
    const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(follows(toggle, server)).toBe(true)
    expect(follows(server, select)).toBe(true)
  })
})
