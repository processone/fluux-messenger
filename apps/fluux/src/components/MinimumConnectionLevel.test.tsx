import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@/i18n/locales/en.json'
import { readConnectionMinimum, saveConnectionMinimum, setMinimumRetirement } from '@/utils/connectionMinimum'
import { AccountMinimumConnectionLevel, LoginMinimumConnectionLevel } from './MinimumConnectionLevel'
import { LoginErrorPanel } from './LoginErrorPanel'
import { classifyConnectionError, connectionStore } from '@fluux/sdk'
import { setPlatformForTesting } from '@/platform'
import { availableMinimumLevels, loadNativeMinimumLevels } from '@/utils/nativeMinimumLevels'

const native = vi.hoisted(() => ({ levels: [1, 2, 3] as number[] }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => { if (!native.levels) throw new Error('unavailable'); return native.levels } }))

const session = vi.hoisted(() => ({ jid: 'alex@xmpp.fixture.test/native-check', isConnected: true, isConnecting: false, reconnect: vi.fn() }))
vi.mock('@fluux/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@fluux/sdk')>(),
  useConnection: () => session,
  useXMPPContext: () => ({ client: { connection: { reconnectForPolicyChange: session.reconnect } } }),
}))
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } })
const view = (children: React.ReactNode) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
let restorePlatform: (() => void) | undefined
beforeEach(async () => {
  native.levels = [1, 2, 3]
  await loadNativeMinimumLevels()
  restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'linux' }); localStorage.clear(); session.reconnect.mockReset(); session.jid = 'alex@xmpp.fixture.test/native-check'; session.isConnected = true; session.isConnecting = false; connectionStore.getState().setJid(session.jid) })

afterEach(() => restorePlatform?.())

// The accepted settings design owns explicit selection and Save-and-reconnect,
// not negotiated TLS classification or actual authentication on the socket.
describe('minimum connection level controls', () => {
  it('saves sign-in choices immediately and shows each account’s saved minimum', async () => {
    const { rerender } = render(view(<LoginMinimumConnectionLevel jid={session.jid} disabled={false} />))
    const select = screen.getByRole('combobox', { name: 'Minimum connection level' })
    expect(select).toHaveValue('0')
    fireEvent.change(select, { target: { value: '3' } })
    await waitFor(() => expect(readConnectionMinimum(session.jid)).toBe(3))
    expect(select).toHaveValue('3')
    rerender(view(<LoginMinimumConnectionLevel jid="second@xmpp.fixture.test" disabled={false} />))
    expect(select).toHaveValue('0')
    rerender(view(<LoginMinimumConnectionLevel jid={session.jid} disabled={false} />))
    expect(select).toHaveValue('3')
  })

  // A render-time storage read can be memoized by the production compiler; the saved requirement is an external store.
  it.each(['sign-in', 'Account'])('keeps the mounted %s selection synchronized with the saved requirement', entry => {
    render(view(entry === 'sign-in'
      ? <LoginMinimumConnectionLevel jid={session.jid} disabled={false} />
      : <AccountMinimumConnectionLevel />))
    expect(screen.getByRole('combobox')).toHaveValue('0')
    act(() => saveConnectionMinimum(session.jid, 3))
    expect(screen.getByRole('combobox')).toHaveValue('3')
  })

  it('does not alter the live account floor until Save and reconnect', async () => {
    saveConnectionMinimum(session.jid, 1)
    let applied: number | undefined
    session.reconnect.mockImplementation(() => { applied = readConnectionMinimum(session.jid) })
    render(view(<AccountMinimumConnectionLevel />))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '3' } })
    expect(readConnectionMinimum(session.jid)).toBe(1)
    expect(session.reconnect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save and reconnect' }))
    await waitFor(() => expect(session.reconnect).toHaveBeenCalledOnce())
    expect(applied).toBe(3)
    expect(readConnectionMinimum(session.jid)).toBe(3)
  })

  // Initial restore owns its policy snapshot until setup settles; Account must not cancel it mid-flight.
  it('defers Account policy changes while the initial connection is in flight', async () => {
    saveConnectionMinimum(session.jid, 1)
    session.isConnected = false
    const { rerender } = render(view(<AccountMinimumConnectionLevel />))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '3' } })
    session.isConnecting = true
    rerender(view(<AccountMinimumConnectionLevel />))
    expect(screen.getByRole('combobox')).toBeDisabled()
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(readConnectionMinimum(session.jid)).toBe(1)
    expect(session.reconnect).not.toHaveBeenCalled()
    session.isConnecting = false
    session.isConnected = true
    rerender(view(<AccountMinimumConnectionLevel />))
    fireEvent.click(screen.getByRole('button', { name: 'Save and reconnect' }))
    await waitFor(() => expect(session.reconnect).toHaveBeenCalledOnce())
    expect(readConnectionMinimum(session.jid)).toBe(3)
  })

  // A remembered startup hides the sign-in screen, so Account is where a person recovers while an
  // attempt waits for a native answer that may never come.
  it('keeps Account changeable while a connecting attempt waits for the native answer', async () => {
    vi.resetModules()
    // The reset gives the component a new platform module, which starts as the web build.
    ;(await import('@/platform')).setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    const fresh = await import('./MinimumConnectionLevel')
    const floor = await import('@/utils/connectionMinimum')
    floor.saveConnectionMinimum(session.jid, 1)
    session.isConnected = false
    session.isConnecting = true
    render(view(<fresh.AccountMinimumConnectionLevel />))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(floor.readConnectionMinimum(session.jid)).toBe(0))
  })

  it('explains policy refusal separately and retains the native failure reason', () => {
    const reason = 'Minimum connection level is unsupported by this TLS provider'
    render(view(<LoginErrorPanel kind={classifyConnectionError(reason)} rawError={reason} />))
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(en.connectionMinimum.refusal.unavailable.title)
    expect(alert).toHaveTextContent(en.connectionMinimum.refusal.unavailable.body)
    fireEvent.click(screen.getByText('Technical details'))
    expect(screen.getByText(reason)).toBeVisible()
  })

  it.each(['sign-in', 'Account'])('says a refused %s save left the earlier level in force', async entry => {
    saveConnectionMinimum(session.jid, 1)
    setMinimumRetirement({ begin: () => Promise.reject(new Error('synthetic keychain write failure')), end: () => {} })
    try {
      render(view(entry === 'sign-in'
        ? <LoginMinimumConnectionLevel jid={session.jid} disabled={false} />
        : <AccountMinimumConnectionLevel />))
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '2' } })
      if (entry === 'Account') fireEvent.click(screen.getByRole('button', { name: en.connectionMinimum.saveReconnect }))
      expect(await screen.findByRole('alert')).toHaveTextContent(en.connectionMinimum.notSaved)
      const cause = screen.getByText(/synthetic keychain write failure/)
      expect(cause).not.toBeVisible()
      fireEvent.click(screen.getByText('Technical details'))
      expect(cause).toBeVisible()
      expect(readConnectionMinimum(session.jid)).toBe(1)
    } finally { setMinimumRetirement(undefined) }
  })

  it('asks to correct an account address that cannot hold a level', async () => {
    const address = 'alex@xmpp.fixture.test:5222'
    render(view(<LoginMinimumConnectionLevel jid={address} disabled={false} />))
    const select = screen.getByRole('combobox')
    expect(select).toHaveValue('0')
    expect(screen.queryByRole('option', { name: en.connectionMinimum.invalid })).toBeNull()
    fireEvent.change(select, { target: { value: '2' } })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(en.connectionMinimum.accountAddress)
    expect(alert).not.toHaveTextContent(en.connectionMinimum.notSaved)
  })

  // Save and reconnect applies to the account that asked, judged by who is signed in when the save
  // finishes, even after the settings that asked have been closed.
  it.each([
    ['another account has signed in', 'other@xmpp.fixture.test/native-check', 0],
    ['the same account is spelled differently', 'Alex@XMPP.fixture.test./phone', 1],
  ])('judges a delayed save after Account closed when %s', async (_case, current, reconnects) => {
    let release!: () => void
    const retired = new Promise<void>(resolve => { release = resolve })
    let ended!: () => void
    const done = new Promise<void>(resolve => { ended = resolve })
    setMinimumRetirement({ begin: () => retired, end: () => ended() })
    try {
      const { unmount } = render(view(<AccountMinimumConnectionLevel />))
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '2' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save and reconnect' }))
      unmount()
      connectionStore.getState().setJid(current)
      release()
      await done
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(2)
      expect(session.reconnect).toHaveBeenCalledTimes(reconnects)
    } finally { release(); setMinimumRetirement(undefined) }
  })

  it('shows an invalid stored requirement without silently selecting No minimum', async () => {
    saveConnectionMinimum(session.jid, 3)
    localStorage.setItem(localStorage.key(0)!, '4')
    render(view(<AccountMinimumConnectionLevel />))
    expect(screen.getByRole('combobox')).toHaveValue('-1')
    expect(screen.getByRole('button', { name: 'Save and reconnect' })).toBeDisabled()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and reconnect' }))
    await waitFor(() => expect(readConnectionMinimum(session.jid)).toBe(2))
  })

  // The approved plan lists a level only where the native build reports it, and keeps an
  // existing floor visible so it can be changed explicitly, at both real entry points.
  it.each([
    ['sign-in', <LoginMinimumConnectionLevel jid="alex@xmpp.fixture.test" disabled={false} />],
    ['Account', <AccountMinimumConnectionLevel />],
  ])('%s lists only reported levels on mobile and keeps an unsupported saved floor changeable', async (_entry, entry) => {
    restorePlatform?.()
    restorePlatform = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    // Unqualified mobile build: nothing reported, no saved floor, so no selector.
    native.levels = []
    await act(async () => loadNativeMinimumLevels())
    const { unmount } = render(view(entry))
    expect(screen.queryByRole('combobox')).toBeNull()
    unmount()
    // A saved floor the build cannot offer stays visible, with No minimum as the explicit way out.
    saveConnectionMinimum(session.jid, 3)
    const saved = render(view(entry))
    expect(screen.getByRole('combobox')).toHaveValue('3')
    expect(screen.getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['0', '3'])
    saved.unmount()
    // A qualified classical build lists Levels 1 and 2 only.
    localStorage.clear()
    native.levels = [1, 2]
    await act(async () => loadNativeMinimumLevels())
    render(view(entry))
    expect(screen.getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['0', '1', '2'])
  })

  // The approved plan offers a minimum only where a native build enforces it (bug: a value left in
  // web storage showed the selector, though web sign-in never applies it).
  it.each([
    ['sign-in', <LoginMinimumConnectionLevel jid="alex@xmpp.fixture.test" disabled={false} />],
    ['Account', <AccountMinimumConnectionLevel />],
  ])('%s offers no selector on the web, even with a value saved in web storage', async (_entry, entry) => {
    restorePlatform?.()
    restorePlatform = setPlatformForTesting({ shell: 'web' })
    native.levels = []
    await act(async () => loadNativeMinimumLevels())
    saveConnectionMinimum(session.jid, 2)
    render(view(entry))
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  // A failed or empty native answer is not an enabling answer.
  it('does not list levels when the native answer fails', async () => {
    native.levels = null as never
    await act(async () => loadNativeMinimumLevels())
    expect(availableMinimumLevels()).toEqual([])
    render(view(<LoginMinimumConnectionLevel jid={session.jid} disabled={false} />))
    expect(screen.queryByRole('combobox')).toBeNull()
  })
})
