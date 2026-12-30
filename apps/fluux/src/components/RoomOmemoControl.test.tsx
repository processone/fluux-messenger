import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { requiresRoomOmemo, roomProtocol, useRoomOmemoPolicy } from '@/e2ee/roomOmemoPolicy'
import { RoomOmemoControl } from './RoomOmemoControl'

const account = 'me@example.org'
const room = 'team@conference.example.org'
const resolve = vi.fn()
const client = {
  rooms: { resolveOmemoRecipients: async () => ({ status: 'ready', jids: [account, 'alice@example.org'], isCurrent: () => true }) },
  e2ee: { getAccountJid: () => account, resolveOmemoRoomDevices: resolve, onConversationSecurityChanged: () => () => {} },
  subscribe: () => () => {},
}
vi.mock('@fluux/sdk', () => ({ getStorageScopeJid: () => account, useXMPPContext: () => ({ client }) }))
vi.mock('@/stores/encryptionSettingsStore', () => ({ useEncryptionSettingsStore: () => true }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const ready = vi.fn()
function Control() {
  const policy = useRoomOmemoPolicy(account, room)
  return <RoomOmemoControl account={account} room={room} policy={policy} connected revision={0} onReady={ready} />
}
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

it('shows coverage separately from verification and requires confirmation to return to plaintext', async () => {
  resolve.mockResolvedValue({ status: 'ready', account, roomJid: room, isCurrent: () => true,
    devices: [{ jid: 'alice@example.org', deviceId: 7, trust: 'tofu', version: 'omemo2' }], excluded: [] })
  render(<Control />)
  fireEvent.click(screen.getByRole('button', { name: /OMEMO/ }))
  await screen.findByText('alice@example.org')
  expect(screen.getByText(/0\/1/)).toBeTruthy()
  fireEvent.click(screen.getByText('settings.encryption.omemo.label'))
  expect(requiresRoomOmemo(account, room)).toBe(true)
  fireEvent.click(await screen.findByText('settings.encryption.omemoDevices.turnOff'))
  expect(requiresRoomOmemo(account, room)).toBe(true)
  fireEvent.click(screen.getAllByText('settings.encryption.omemoDevices.turnOff').at(-1)!)
  expect(requiresRoomOmemo(account, room)).toBe(false)
})

it('keeps sending paused while a member has no devices and offers a fresh check', async () => {
  resolve.mockResolvedValue({ status: 'blocked', reason: 'coverage', issues: [{ jid: 'alice@example.org', code: 'no-devices' }] })
  render(<Control />)
  fireEvent.click(screen.getByRole('button', { name: /OMEMO/ }))
  await screen.findByText('chat.encryption.omemoNoActiveDevices')
  expect(screen.getByText(/0\/1/)).toBeTruthy()
  expect(screen.getByText('settings.encryption.omemo.label').hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByText('chat.retry'))
  await screen.findByText('chat.encryption.omemoNoActiveDevices')
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(ready).not.toHaveBeenCalledWith(true)
})

it('previews a version before enabling and keeps protection when the selected version becomes unavailable', async () => {
  resolve.mockImplementation(async (_members, preview) => {
    const pinned = roomProtocol(account, room)
    if (pinned === 'omemo2') return { status: 'blocked', reason: 'coverage',
      issues: [{ jid: 'alice@example.org', code: 'protocol-mismatch' }] }
    return { status: 'ready', account, roomJid: room, isCurrent: () => true,
      devices: [{ jid: 'alice@example.org', deviceId: 7, trust: 'tofu', version: preview ?? pinned ?? 'omemo2' }], excluded: [] }
  })
  render(<Control />)
  fireEvent.click(screen.getByRole('button', { name: /OMEMO/ }))
  const select = screen.getByRole('combobox', { name: 'rooms.omemoProtocol' })
  fireEvent.change(select, { target: { value: 'legacy' } })
  await screen.findByText('alice@example.org')
  expect(resolve).toHaveBeenLastCalledWith(expect.anything(), 'legacy')
  expect(requiresRoomOmemo(account, room)).toBe(false)
  fireEvent.click(screen.getByText('settings.encryption.omemo.label'))
  await screen.findByText('alice@example.org')
  expect(ready).toHaveBeenLastCalledWith(true)
  fireEvent.change(select, { target: { value: 'omemo2' } })
  await screen.findByText('rooms.omemoMismatch')
  expect(requiresRoomOmemo(account, room)).toBe(true)
  expect(ready).toHaveBeenLastCalledWith(false)
})
