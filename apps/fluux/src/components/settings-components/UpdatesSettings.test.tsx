import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@/i18n/locales/en.json'
import { resetPlatformDetection } from '@/platform'
import { UpdatesSettings } from './UpdatesSettings'

const { invoke } = vi.hoisted(() => ({invoke: vi.fn()}))
vi.mock('@tauri-apps/api/core', () => ({invoke, Channel: class { onmessage = () => {} }}))
const i18n = createInstance()
beforeAll(async () => { await i18n.init({lng:'en', resources:{en:{translation:en}}, interpolation:{escapeValue:false}}) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetPlatformDetection() })

// Accepted plan: a Beta switch needs confirmation, persists once, checks immediately and never installs.
it('confirms Beta and shows the forward-only Stable waiting state through the real settings component', async () => {
  vi.stubGlobal('navigator', {platform:'MacIntel', userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'})
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.stubGlobal('__TAURI_OS_PLUGIN_INTERNALS__', {platform:'macos'})
  resetPlatformDetection()
  let channel = 'stable'
  let empty = false
  const snapshot = () => ({channel, installedVersion:'0.16.0-beta.5', version:null, releaseNotes:null, waitingForStable:channel === 'stable' && !empty, noRelease:empty, downloaded:false})
  invoke.mockImplementation(async (command: string, args?: {channel: string}) => {
    if (command === 'desktop_update_channel') { channel = args!.channel; return }
    if (command === 'desktop_update_state' || command === 'desktop_update_check') return snapshot()
  })
  render(<I18nextProvider i18n={i18n}><UpdatesSettings /></I18nextProvider>)
  const select = await screen.findByLabelText(en.update.channel)
  await waitFor(() => expect(select).toBeEnabled())
  expect(screen.getByText('Version 0.16.0-beta.5')).toBeVisible()
  fireEvent.change(select,{target:{value:'beta'}})
  expect(screen.getByText(en.update.betaWarning)).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:en.common.cancel}))
  await waitFor(() => expect(screen.queryByText(en.update.betaWarning)).not.toBeInTheDocument())
  expect(invoke.mock.calls.filter(([command]) => command === 'desktop_update_channel')).toHaveLength(0)
  fireEvent.change(select,{target:{value:'beta'}})
  await act(async () => { fireEvent.click(screen.getByRole('button',{name:en.update.chooseBeta})) })
  expect(invoke).toHaveBeenCalledWith('desktop_update_channel',{channel:'beta'})
  expect(invoke).toHaveBeenCalledWith('desktop_update_check')
  expect(select).toHaveValue('beta')
  await act(async () => { fireEvent.change(select,{target:{value:'stable'}}) })
  expect(await screen.findByText(en.update.waitingForStable)).toBeVisible()
  expect(screen.queryByText(en.update.upToDate)).not.toBeInTheDocument()
  empty = true
  await act(async () => { fireEvent.click(screen.getByRole('button',{name:en.update.checkForUpdates})) })
  expect(await screen.findByText(en.update.errorNoReleases)).toBeVisible()
  expect(screen.queryByText(en.update.waitingForStable)).not.toBeInTheDocument()
  expect(screen.queryByText(en.update.upToDate)).not.toBeInTheDocument()
  expect(invoke.mock.calls.some(([command]) => command === 'desktop_update_install')).toBe(false)
})
