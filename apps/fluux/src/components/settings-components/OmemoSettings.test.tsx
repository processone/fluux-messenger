import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useToastStore } from '@/stores/toastStore'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { prepareAccountEncryption } from '@/e2ee/sealedAccountIdentity'
import { setStorageScopeJid } from '../../../../../packages/fluux-sdk/src/utils/storageScope'
import { OmemoSettings } from './OmemoSettings'

const account = 'camille@example.org'
const label = 'settings.encryption.omemo'
const withdrawIdentity = vi.fn()
const unregister = vi.fn()
const client = { getJid: () => `${account}/laptop`, e2ee: { getAccountJid: () => account,
  getPlugin: () => ({ withdrawIdentity }), unregister,
} }
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@/platform', () => ({ platform: () => ({ shell: 'desktop' }) }))
vi.mock('./OmemoDevicesSection', () => ({ OmemoDevicesSection: () => null }))
vi.mock('@fluux/sdk', async (original) => ({
  ...await original<typeof import('@fluux/sdk')>(),
  useXMPPContext: () => ({ client }),
  useConnectionStatus: () => ({ jid: client.getJid(), status: 'online' }),
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }) }))

beforeEach(async () => {
  invoke.mockReset().mockImplementation(async (command, args) => command === 'e2ee_store_account_key' ? args.account : 'available')
  setStorageScopeJid(account)
  await prepareAccountEncryption(account)
  invoke.mockClear()
  withdrawIdentity.mockReset()
  unregister.mockReset()
  useToastStore.setState({ toasts: [] })
  useAdvancedModeStore.setState({ advancedMode: true })
  useEncryptionSettingsStore.getState().setOmemoEnabled(false)
})

afterEach(() => setStorageScopeJid(null))

it('keeps the experimental switch in Advanced mode (FLM-1201 part 3)', () => {
  useAdvancedModeStore.setState({ advancedMode: false })
  render(<OmemoSettings />)
  expect(screen.queryByRole('switch', { name: `${label}.label` })).toBeNull()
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
