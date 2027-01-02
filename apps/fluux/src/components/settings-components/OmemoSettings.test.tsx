import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildScopedStorageKey, E2EEManager, InMemoryStorageBackend } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { NS_BUNDLES, NS_DEVICES, OmemoPlugin } from '@fluux/omemo-plugin'
import { createMockPluginContext } from '../../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { NS_LEGACY_DEVICELIST } from '../../../../../packages/omemo-plugin/src/namespaces'
import { fetchDeviceList, legacyBundleNode } from '../../../../../packages/omemo-plugin/src/pep'
import { useE2EEPluginRegistration } from '@/hooks/useE2EEPluginRegistration'
import { useToastStore } from '@/stores/toastStore'
import { resetPlatformDetection, setPlatformForTesting } from '@/platform'
import { loadOmemoEnabled, useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { prepareAccountEncryption } from '@/e2ee/sealedAccountIdentity'
import { setStorageScopeJid } from '../../../../../packages/fluux-sdk/src/utils/storageScope'
import { OmemoSettings } from './OmemoSettings'

const account = 'camille@example.org'
const label = 'settings.encryption.omemo'
const installed = new OmemoPlugin()
const withdrawIdentity = vi.spyOn(installed, 'withdrawIdentity')
const unregister = vi.fn()
let owner = account
const defaultManager = {
  getAccountJid: () => account,
  getPlugin: (id: string) => id === installed.descriptor.id ? installed : null,
  unregister,
}
let manager: E2EEManager | typeof defaultManager = defaultManager
const client = { notifyE2EEKeyUnlocked: vi.fn(), getJid: () => `${owner}/laptop`, get e2ee() { return manager }, subscribe: () => () => {} }
const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen }))
vi.mock('./OmemoDevicesSection', () => ({ OmemoDevicesSection: () => null }))
vi.mock('@fluux/sdk', async (original) => ({
  ...await original<typeof import('@fluux/sdk')>(),
  useXMPPContext: () => ({ client }),
  useConnectionStatus: () => ({ jid: client.getJid(), status: 'online' }),
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }) }))

beforeEach(async () => {
  owner = account
  manager = defaultManager
  listen.mockReset().mockResolvedValue(() => {})
  setPlatformForTesting({ shell: 'desktop', os: 'macos' })
  invoke.mockReset().mockImplementation(async (command, args) => command === 'e2ee_store_account_key' ? args.account : 'available')
  setStorageScopeJid(account)
  await prepareAccountEncryption(account)
  invoke.mockClear()
  withdrawIdentity.mockReset().mockResolvedValue(undefined)
  unregister.mockReset()
  useToastStore.setState({ toasts: [] })
  useEncryptionSettingsStore.getState().setOmemoEnabled(false)
})

afterEach(() => {
  setStorageScopeJid(null)
  resetPlatformDetection()
})

it('does not offer local OMEMO opt-in in the browser', () => {
  setPlatformForTesting({ shell: 'web', os: 'macos' })
  render(<OmemoSettings />)
  expect(screen.queryByRole('switch', { name: `${label}.label` })).not.toBeInTheDocument()
})

// FLM-1950: a phone with an available sealed store offers a way to opt in.
it.each(['android', 'ios'] as const)('offers an actionable OMEMO switch on %s', async (os) => {
  setPlatformForTesting({ shell: 'mobile', os })
  render(<OmemoSettings />)
  const toggle = screen.getByRole('switch', { name: `${label}.label` })
  await waitFor(() => expect(toggle).toBeEnabled())
})

it('explains why Flatpak on Btrfs cannot opt in and leaves the switch disabled (FLM-1201 part 3)', async () => {
  invoke.mockResolvedValue('flatpak-btrfs')
  render(<OmemoSettings />)
  const reason = await screen.findByText(`${label}.availability.flatpak-btrfs`)
  const toggle = screen.getByRole<HTMLButtonElement>('switch', { name: `${label}.label` })
  expect(toggle.disabled).toBe(true)
  expect(toggle.getAttribute('aria-describedby')).toBe(reason.id)
  expect(toggle.getAttribute('aria-checked')).toBe('false')
})

// OMEMO roadmap session 04: the status is read-only and follows the opted-in Linux account.
const storageStatusCommand = 'e2ee_store_linux_status'
const storageLabel = `${label}.storage`

it.each([
  ['os-keyring', 'os-keyring'],
  ['local-file', 'local-file'],
  ['unknown', 'unknown'],
  ['api-error', 'unknown'],
])('shows %s storage as %s on Linux', async (response, expected) => {
  setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  useEncryptionSettingsStore.getState().setOmemoEnabled(true)
  invoke.mockImplementation(async (command) => {
    if (command === 'e2ee_omemo_availability') return 'available'
    if (command === storageStatusCommand && response !== 'api-error') return response
    throw new Error('Unknown command')
  })
  render(<OmemoSettings />)
  await waitFor(() => expect(invoke.mock.calls).toEqual([
    ['e2ee_omemo_availability'], [storageStatusCommand, { account }],
  ]))
  expect(await screen.findByText(`${storageLabel}.${expected}`)).toBeVisible()
  if (expected === 'local-file') {
    expect(screen.getByText(`${storageLabel}.localFileExplanation`)).toBeVisible()
  } else {
    expect(screen.queryByText(`${storageLabel}.localFileExplanation`)).not.toBeInTheDocument()
  }
  expect(screen.getByRole('switch', { name: `${label}.label` })).toBeEnabled()
})

it('does not show the previous account storage mode when its response arrives late', async () => {
  setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  useEncryptionSettingsStore.getState().setOmemoEnabled(true)
  let finishPrevious!: (mode: string) => void
  const previous = new Promise<string>(resolve => { finishPrevious = resolve })
  invoke.mockImplementation(async (command, args) => {
    if (command === 'e2ee_omemo_availability') return 'available'
    if (command === storageStatusCommand) return args.account === account ? previous : 'local-file'
    throw new Error('Unknown command')
  })
  const { rerender } = render(<OmemoSettings />)
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(storageStatusCommand, { account }))
  owner = 'robin@example.org'
  rerender(<OmemoSettings />)
  expect(await screen.findByText(`${storageLabel}.local-file`)).toBeVisible()
  await act(async () => finishPrevious('os-keyring'))
  expect(screen.getByText(`${storageLabel}.local-file`)).toBeVisible()
  expect(screen.queryByText(`${storageLabel}.os-keyring`)).not.toBeInTheDocument()
})

it('refreshes confirmed storage for the active account and rejects older refresh results', async () => {
  setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  useEncryptionSettingsStore.getState().setOmemoEnabled(true)
  const stop = vi.fn()
  let notify!: () => void
  listen.mockImplementation(async (_event, handler) => {
    notify = handler
    return stop
  })
  let response: string | Promise<string> = 'os-keyring'
  invoke.mockImplementation(async (command, args) => {
    if (command === 'e2ee_omemo_availability') return 'available'
    if (command === storageStatusCommand && args.account === account) return response
    throw new Error('Unexpected native command')
  })
  const { unmount } = render(<OmemoSettings />)
  expect(await screen.findByText(`${storageLabel}.os-keyring`)).toBeVisible()
  expect(listen).toHaveBeenCalledWith('e2ee-store-linux-status-changed', expect.any(Function))
  response = 'unknown'
  await act(async () => notify())
  expect(await screen.findByText(`${storageLabel}.unknown`)).toBeVisible()
  let finishOld!: (result: string) => void
  response = new Promise<string>(resolve => { finishOld = resolve })
  const callsBefore = invoke.mock.calls.length
  await act(async () => notify())
  await waitFor(() => expect(invoke.mock.calls.slice(callsBefore)).toEqual([[storageStatusCommand, { account }]]))
  response = 'os-keyring'
  await act(async () => notify())
  expect(await screen.findByText(`${storageLabel}.os-keyring`)).toBeVisible()
  await act(async () => finishOld('unknown'))
  expect(screen.getByText(`${storageLabel}.os-keyring`)).toBeVisible()
  unmount()
  expect(stop).toHaveBeenCalledOnce()
})

it.each([
  { os: 'linux', enabled: false, availability: 'available' },
  { os: 'linux', enabled: true, availability: 'flatpak-btrfs' },
  { os: 'linux', enabled: true, availability: 'flatpak-filesystem-unknown' },
  { os: 'macos', enabled: true, availability: 'available' },
  { os: 'windows', enabled: true, availability: 'available' },
] as const)('does not request storage mode on $os with enabled=$enabled and availability=$availability', async ({ os, enabled, availability }) => {
  setPlatformForTesting({ shell: 'desktop', os })
  useEncryptionSettingsStore.getState().setOmemoEnabled(enabled)
  invoke.mockResolvedValue(availability)
  render(<OmemoSettings />)
  await screen.findByText(availability === 'available' ? `${label}.description` : `${label}.availability.${availability}`)
  expect(invoke.mock.calls).toEqual([['e2ee_omemo_availability']])
  expect(listen).not.toHaveBeenCalled()
  expect(screen.queryByText(`${storageLabel}.title`)).not.toBeInTheDocument()
})

it('erases only the confirmed account and warns first (FLM-1201 part 3)', async () => {
  render(<OmemoSettings />)
  const erase = await screen.findByRole('button', { name: `${label}.eraseAction` })
  fireEvent.click(erase)
  expect(screen.getByText(`${label}.eraseWarning`)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
  await waitFor(() => expect(screen.queryByText(`${label}.eraseWarning`)).toBeNull())
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['e2ee_omemo_availability'])
  fireEvent.click(erase)
  const [, confirm] = screen.getAllByRole('button', { name: `${label}.eraseAction` })
  fireEvent.click(confirm)
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('e2ee_store_erase_account', { account, confirmed: true }))
})

it('erases an unreadable sealed store and reports failed server withdrawal separately (FLM-1201 part 3)', async () => {
  useEncryptionSettingsStore.getState().setOmemoEnabled(true)
  useEncryptionSettingsStore.setState({ omemoEnabled: false })
  withdrawIdentity.mockRejectedValueOnce(new Error('Sealed identity unreadable'))
  render(<OmemoSettings />)
  fireEvent.click(await screen.findByRole('button', { name: `${label}.eraseAction` }))
  const [, confirm] = screen.getAllByRole('button', { name: `${label}.eraseAction` })
  fireEvent.click(confirm)
  await waitFor(() => expect(useToastStore.getState().toasts).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'error', message: `${label}.failure.omemo-withdraw-list` }),
    expect.objectContaining({ type: 'success', message: `${label}.erased` }),
  ])))
  expect(unregister).toHaveBeenCalledWith('omemo:2')
  expect(invoke).toHaveBeenLastCalledWith('e2ee_store_erase_account', { account, confirmed: true })
  expect(useEncryptionSettingsStore.getState().omemoEnabled).toBe(false)
})

it.each([
  ['e2ee-profile-busy: Fluux is already open on this profile', 'profileBusy'],
  ['e2ee-keys-unconfirmed: Secrets changed; quit and reopen this app', 'keysUnconfirmed'],
])('keeps OMEMO on when the native store refuses erasure with %s', async (busy, message) => {
  useEncryptionSettingsStore.getState().setOmemoEnabled(true)
  withdrawIdentity.mockRejectedValueOnce(busy)
  invoke.mockImplementation(async (command, args) => {
    if (command === 'e2ee_store_account_key') return args.account
    if (command === 'e2ee_omemo_availability') return 'available'
    throw busy
  })
  render(<OmemoSettings />)
  fireEvent.click(await screen.findByRole('button', { name: `${label}.eraseAction` }))
  const [, confirm] = screen.getAllByRole('button', { name: `${label}.eraseAction` })
  fireEvent.click(confirm)
  await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
    // The whole explanation stays readable rather than cut to three lines.
    expect.objectContaining({ type: 'error', message: `settings.encryption.${message}`, wrap: true }),
  ]))
  expect(unregister).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalledWith('e2ee_store_erase_account', expect.anything())
  expect(loadOmemoEnabled(account)).toBe(true)
})

it('withdraws without publishing when canonical identity first resolves during confirmed erasure (FLM-1201 part 3)', async () => {
  owner = 'robin@example.org'
  const { ctx, publishes } = createMockPluginContext(owner)
  manager = new E2EEManager({ storage: new InMemoryStorageBackend(), xmpp: ctx.xmpp, account: ctx.account })
  const omemo = new OmemoPlugin()
  await manager.register(omemo)
  const identity = await omemo.ensureIdentity()
  const localId = Number(identity.devices?.[0]?.deviceId)
  const publishedBefore = publishes.length
  const optIn = buildScopedStorageKey('fluux-e2ee-omemo-enabled', owner)
  setStorageScopeJid(owner)
  localStorage.setItem(optIn, '1')
  useEncryptionSettingsStore.setState({ openpgpEnabled: false })
  let rejectLookup = true
  invoke.mockImplementation(async (command, args) => {
    if (command === 'e2ee_store_account_key') {
      if (rejectLookup) throw new Error('Canonical account identity unavailable')
      return args.account
    }
    if (command === 'e2ee_omemo_availability') return 'available'
    if (command === 'e2ee_store_erase_account') return
    throw new Error(`Unexpected native command: ${command}`)
  })
  const registration = renderHook(() => useE2EEPluginRegistration(client as unknown as XMPPClient, async () => {}))
  try {
    render(<OmemoSettings />)
    fireEvent.click(await screen.findByRole('button', { name: `${label}.eraseAction` }))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('e2ee_store_account_key', { account: owner }))
    rejectLookup = false
    const [, confirm] = screen.getAllByRole('button', { name: `${label}.eraseAction` })
    fireEvent.click(confirm)
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'success', message: `${label}.erased` }),
    ]))
    expect(publishes.slice(publishedBefore).map(({ node }) => node).sort()).toEqual([NS_DEVICES, NS_LEGACY_DEVICELIST].sort())
    expect(await fetchDeviceList(ctx.xmpp, owner)).toEqual([])
    expect(await fetchDeviceList(ctx.xmpp, owner, 'legacy')).toEqual([])
    expect(await ctx.xmpp.queryPEP(owner, NS_BUNDLES)).toEqual([])
    expect(await ctx.xmpp.queryPEP(owner, legacyBundleNode(localId))).toEqual([])
    expect(invoke).toHaveBeenLastCalledWith('e2ee_store_erase_account', { account: owner, confirmed: true })
  } finally {
    registration.unmount()
    localStorage.removeItem(optIn)
  }
})

it.each([
  ['e2ee-profile-busy', 'profileBusy'], ['e2ee-keys-unconfirmed', 'keysUnconfirmed'],
])('explains %s', async (code, message) => {
  useEncryptionSettingsStore.getState().setOmemoEnabled(true)
  useEncryptionSettingsStore.getState().setOmemoRegistration(false, { kind: 'transient', code })
  render(<OmemoSettings />)
  expect(await screen.findByText(new RegExp(`settings\\.encryption\\.${message}`))).toBeInTheDocument()
  // Unconfirmed keys advise choosing this label, as in OpenPGP Settings.
  expect(screen.getByRole('button', { name: 'contacts.encryption.tryAgain' })).toBeInTheDocument()
})

it('retries held macOS access only on an explicit OMEMO retry', async () => {
  useEncryptionSettingsStore.getState().setOmemoEnabled(true)
  useEncryptionSettingsStore.getState().setOmemoRegistration(false, { kind: 'transient', code: 'e2ee-keychain-refused' })
  render(<OmemoSettings />)
  const retry = await screen.findByRole('button', { name: 'settings.encryption.keychainRetry.action' })
  expect(invoke).not.toHaveBeenCalledWith('e2ee_store_retry_keychain_access', expect.anything())
  invoke.mockRejectedValueOnce('e2ee-keychain-refused: still locked')
  fireEvent.click(retry)
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('e2ee_store_retry_keychain_access', { account }))
  await waitFor(() => expect(retry).toBeEnabled())
  expect(useEncryptionSettingsStore.getState().omemoRegistered).toBe(false)
})

it('retries deferred messages once after the explicit keychain unlock', async () => {
  const settings = useEncryptionSettingsStore.getState()
  settings.setOmemoEnabled(true)
  settings.setOmemoRegistration(false, { kind: 'transient', code: 'e2ee-keychain-refused' })
  const identity = vi.spyOn(installed, 'ensureIdentity').mockResolvedValue({ fingerprint: 'test' })
  try {
    render(<OmemoSettings />)
    const retry = await screen.findByRole('button', { name: 'settings.encryption.keychainRetry.action' })
    invoke.mockResolvedValueOnce(true)
    fireEvent.click(retry)
    await waitFor(() => expect(client.notifyE2EEKeyUnlocked).toHaveBeenCalledTimes(1))
  } finally { identity.mockRestore() }
})
