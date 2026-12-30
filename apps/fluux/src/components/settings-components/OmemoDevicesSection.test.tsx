/**
 * OMEMO devices in Settings > Encryption (FLM-263: the account's own devices, both lists, a confirmed Remove).
 * The device-list module has its own tests against other clients' lists; here the section is checked against it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import type { OwnDeviceLists } from '@fluux/omemo-plugin/devices'
import { OmemoDevicesSection } from './OmemoDevicesSection'
import { useToastStore } from '@/stores/toastStore'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import type { OmemoPeerIdentity } from '@fluux/omemo-plugin'

const readOwnDeviceLists = vi.fn<(...a: unknown[]) => Promise<OwnDeviceLists>>()
const removeOwnDevices = vi.fn<(...a: unknown[]) => Promise<{ removed: number[]; missing: number[] }>>()
const pep = { query: vi.fn(), publish: vi.fn() }

vi.mock('@fluux/omemo-plugin/devices', () => ({
  pepAccessFor: () => pep,
  readOwnDeviceLists: (...a: unknown[]) => readOwnDeviceLists(...a),
  removeOwnDevices: (...a: unknown[]) => removeOwnDevices(...a),
}))

let mockStatus = 'online'
const plugin = {
  listPeerIdentities: vi.fn<() => Promise<OmemoPeerIdentity[]>>(),
  listLegacyOwnIdentities: vi.fn<() => Promise<OmemoPeerIdentity[]>>(),
  getLocalDeviceId: vi.fn<() => Promise<number | null>>(),
  setOwnFingerprintDecision: vi.fn<() => Promise<void>>(),
  refuseOwnFingerprint: vi.fn<(fingerprint: string) => Promise<void>>(),
  setIdentityTrust: vi.fn<(contact: string, id: string, decision: string) => Promise<void>>(),
  resetSession: vi.fn<(owner: string, id: string) => Promise<void>>(),
}
const manager = {
  getAccountJid: () => 'me@example.com',
  getPlugin: () => plugin,
  onConversationSecurityChanged: () => () => {},
}
const mockClient = { e2ee: manager, getJid: () => 'me@example.com/laptop' }
vi.mock('@fluux/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fluux/sdk')>()
  return {
    ...actual,
    useConnection: () => ({ status: mockStatus, jid: 'me@example.com/laptop' }),
    useXMPPContext: () => ({ client: mockClient }),
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}${Object.entries(opts).map(([k, v]) => `|${k}=${v}`).join('')}` : key,
    i18n: { language: 'en' },
  }),
}))

const FP = 'ab'.repeat(32)
const lists = (): OwnDeviceLists => ({
  omemo2: { ok: true, devices: [{ id: 111, label: 'Phone', fingerprint: FP }, { id: 222 }] },
  legacy: { ok: true, devices: [{ id: 333, label: 'Old laptop' }] },
})

beforeEach(() => {
  mockStatus = 'online'
  readOwnDeviceLists.mockReset().mockResolvedValue(lists())
  removeOwnDevices.mockReset().mockResolvedValue({ removed: [111], missing: [] })
  useToastStore.setState({ toasts: [] })
  useEncryptionSettingsStore.setState({ omemoRegistered: false })
  plugin.listPeerIdentities.mockReset().mockResolvedValue([])
  plugin.listLegacyOwnIdentities.mockReset().mockResolvedValue([])
  plugin.getLocalDeviceId.mockReset().mockResolvedValue(101)
  plugin.setOwnFingerprintDecision.mockReset().mockResolvedValue(undefined)
  plugin.refuseOwnFingerprint.mockReset().mockResolvedValue(undefined)
  plugin.setIdentityTrust.mockReset().mockResolvedValue(undefined)
})

describe('OmemoDevicesSection', () => {
  it('lists the OMEMO 2 and legacy devices with name, id and fingerprint', async () => {
    render(<OmemoDevicesSection />)
    const omemo2 = await screen.findByTestId('omemo-list-omemo2')
    expect(within(omemo2).getByText('Phone')).toBeTruthy()
    expect(within(omemo2).getByText('settings.encryption.omemoDevices.unnamed')).toBeTruthy()
    const groups = FP.match(/.{8}/g)!
    const spans = within(omemo2).getAllByText(groups[0])
    expect(spans).toHaveLength(groups.length)
    expect(spans[0].parentElement!.textContent).toBe(groups.join(' '))
    // Each group of eight is unbreakable, so a line wraps only between groups.
    for (const span of spans) expect(span.className).toContain('whitespace-nowrap')
    expect(within(omemo2).getByText('settings.encryption.omemoDevices.noFingerprint')).toBeTruthy()
    expect(within(screen.getByTestId('omemo-list-legacy')).getByText('Old laptop')).toBeTruthy()
    expect(readOwnDeviceLists).toHaveBeenCalledWith(pep, 'me@example.com')
  })

  it('shows a list that could not be read without hiding the other one', async () => {
    readOwnDeviceLists.mockResolvedValue({ ...lists(), legacy: { ok: false, error: new Error('boom') } })
    render(<OmemoDevicesSection />)
    const legacy = await screen.findByTestId('omemo-list-legacy')
    expect(within(legacy).getByText('settings.encryption.omemoDevices.listUnreadable')).toBeTruthy()
    expect(within(screen.getByTestId('omemo-list-omemo2')).getByText('Phone')).toBeTruthy()
  })

  it('offers a retry when a list could not be read, and reads again', async () => {
    // The real helper reports a failed read per list; it does not reject.
    const failed = { ok: false as const, error: new Error('timeout') }
    readOwnDeviceLists.mockResolvedValueOnce({ omemo2: failed, legacy: failed })
    render(<OmemoDevicesSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'settings.encryption.omemoDevices.retry' }))
    expect(await screen.findByText('Phone')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'settings.encryption.omemoDevices.retry' })).toBeNull()
  })

  it('keeps the readable list and still offers a retry when only one list failed', async () => {
    readOwnDeviceLists.mockResolvedValue({ ...lists(), legacy: { ok: false, error: new Error('boom') } })
    render(<OmemoDevicesSection />)
    expect(await screen.findByText('Phone')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'settings.encryption.omemoDevices.retry' })).toBeTruthy()
  })

  it('offers a retry when the read itself rejects', async () => {
    readOwnDeviceLists.mockRejectedValueOnce(new Error('offline'))
    render(<OmemoDevicesSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'settings.encryption.omemoDevices.retry' }))
    expect(await screen.findByText('Phone')).toBeTruthy()
  })

  it('cannot be dismissed while the removal is running', async () => {
    let finish!: (r: { removed: number[]; missing: number[] }) => void
    removeOwnDevices.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    render(<OmemoDevicesSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'settings.encryption.omemoDevices.removeDevice|name=Phone' }))
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.omemoDevices.removeAction' }))
    await waitFor(() => expect(removeOwnDevices).toHaveBeenCalled())
    const cancel = screen.getByRole('button', { name: 'common.cancel' }) as HTMLButtonElement
    expect(cancel.disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(document.querySelector('[data-modal] > button') as HTMLElement)
    expect(screen.getByText('settings.encryption.omemoDevices.removeTitle')).toBeTruthy()
    finish({ removed: [111], missing: [] })
    await waitFor(() => expect(screen.queryByText('settings.encryption.omemoDevices.removeTitle')).toBeNull())
  })

  it('reads nothing while disconnected', () => {
    mockStatus = 'offline'
    render(<OmemoDevicesSection />)
    expect(screen.getByText('settings.encryption.omemoDevices.offline')).toBeTruthy()
    expect(readOwnDeviceLists).not.toHaveBeenCalled()
  })

  it('removes nothing until the confirmation is accepted', async () => {
    render(<OmemoDevicesSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'settings.encryption.omemoDevices.removeDevice|name=Phone' }))
    expect(removeOwnDevices).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(removeOwnDevices).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByText('settings.encryption.omemoDevices.removeTitle')).toBeNull())
  })

  it('removes the chosen device from its own list, then reads the lists again', async () => {
    render(<OmemoDevicesSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'settings.encryption.omemoDevices.removeDevice|name=Old laptop' }))
    readOwnDeviceLists.mockResolvedValue({ omemo2: lists().omemo2, legacy: { ok: true, devices: [] } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.omemoDevices.removeAction' }))
    await waitFor(() => expect(removeOwnDevices).toHaveBeenCalledWith(expect.objectContaining({ query: pep.query }), 'me@example.com', 'legacy', [333], { otherVersion: false }))
    await waitFor(() => expect(screen.queryByText('Old laptop')).toBeNull())
    expect(useToastStore.getState().toasts.some((x) => x.type === 'success')).toBe(true)
  })

  it('reports the legacy failure when the confirmed device is unlisted only from OMEMO 2 (FLM-1201 part 5)', async () => {
    readOwnDeviceLists.mockResolvedValue({ ...lists(), legacy: { ok: true, devices: [{ id: 111, label: 'Phone', fingerprint: FP }] } })
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    removeOwnDevices.mockImplementation(async (_pep, _owner, version) => {
      if (version === 'legacy') throw new Error('Legacy list write forbidden')
      return { removed: [111], missing: [] }
    })
    render(<OmemoDevicesSection />)
    const modern = within(await screen.findByTestId('omemo-list-omemo2'))
    fireEvent.click(modern.getByRole('button', { name: 'settings.encryption.omemoDevices.removeDevice|name=Phone' }))
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.omemoDevices.removeAction' }))
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: expect.stringContaining('omemoDevices.protocol.legacy: settings.encryption.omemoDevices.unlistFailed') }),
    ]))
    expect(plugin.refuseOwnFingerprint).toHaveBeenCalledWith(FP)
  })

  it('offers Turn off on this device and Trust on a refused inactive device (FLM-1201 part 3)', async () => {
    const turnOff = vi.fn()
    plugin.getLocalDeviceId.mockResolvedValue(111)
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    plugin.listPeerIdentities.mockResolvedValue([
      { id: 'local', deviceId: 111, fingerprint: FP, trust: 'verified', usedForEncryption: false, allowedDecisions: [], isThisDevice: true },
      { id: 'lost', deviceId: 832, fingerprint: 'cd'.repeat(32), trust: 'untrusted', usedForEncryption: false,
        allowedDecisions: ['tofu'], inactiveSince: Date.parse('2026-12-01T10:00:00Z') },
    ])
    render(<OmemoDevicesSection onTurnOff={turnOff} />)
    const local = (await screen.findByText('settings.encryption.omemoDevices.thisDevice')).closest('li')!
    expect(within(local).getAllByRole('button').map((button) => button.textContent)).toEqual(['settings.encryption.omemoDevices.turnOff'])
    fireEvent.click(within(local).getByRole('button'))
    expect(turnOff).toHaveBeenCalledOnce()
    const inactive = (await screen.findByText('settings.encryption.omemoDevices.inactive')).closest('li')!
    expect(within(inactive).getAllByRole('button').map((button) => button.textContent)).toEqual(['settings.encryption.omemoDevices.trust'])
    fireEvent.click(within(inactive).getByRole('button'))
    expect(plugin.setIdentityTrust).toHaveBeenCalledWith('me@example.com', 'lost', 'tofu')
    expect(removeOwnDevices).not.toHaveBeenCalled()
    expect(await screen.findByText('settings.encryption.omemoDevices.inactive')).toBeTruthy()
  })

  it('explains an own device that stopped offering OMEMO 2 and lets the user accept that', async () => {
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    readOwnDeviceLists.mockResolvedValue({ omemo2: { ok: true, devices: [] }, legacy: { ok: true, devices: [{ id: 333, label: 'Tablet', fingerprint: FP }] } })
    plugin.listPeerIdentities.mockResolvedValue([{ id: '333', deviceId: 333, fingerprint: FP, trust: 'verified', version: 'legacy', usedForEncryption: false,
      notUsedReason: 'protocol-downgrade', allowedDecisions: ['accept-downgrade', 'tofu', 'untrusted'] }])
    render(<OmemoDevicesSection />)
    const row = within((await screen.findByText('Tablet')).closest('li')!)
    expect(row.getByText('contacts.encryption.receivesNoMessages: contacts.encryption.notUsedReason.protocol-downgrade')).toBeTruthy()
    fireEvent.click(row.getByRole('button', { name: 'contacts.encryption.acceptDowngradeButton' }))
    await waitFor(() => expect(plugin.setIdentityTrust).toHaveBeenCalledWith('me@example.com', '333', 'accept-downgrade'))
    expect(plugin.setOwnFingerprintDecision).not.toHaveBeenCalled()
  })

  it('offers a new session for an own device once, in the list of the version it uses', async () => {
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    const device = { id: 333, label: 'Tablet', fingerprint: FP }
    readOwnDeviceLists.mockResolvedValue({ omemo2: { ok: true, devices: [device] }, legacy: { ok: true, devices: [device] } })
    plugin.listPeerIdentities.mockResolvedValue([{ id: '333', deviceId: 333, fingerprint: FP, trust: 'tofu', version: 'omemo2', usedForEncryption: true,
      allowedDecisions: [], canResetSession: true }])
    plugin.resetSession.mockReset().mockResolvedValue(undefined)
    render(<OmemoDevicesSection />)
    const button = await screen.findByRole('button', { name: 'contacts.encryption.resetSession' })
    expect(screen.getByTestId('omemo-list-omemo2')).toContainElement(button)
    fireEvent.click(button)
    expect(plugin.resetSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('contacts.encryption.confirmRepair'))
    await waitFor(() => expect(useToastStore.getState().toasts).toMatchObject([{ type: 'success', message: 'contacts.encryption.resetSessionDone' }]))
    expect(plugin.resetSession.mock.calls).toEqual([['me@example.com', '333']])
  })

  it('protects the sealed local ID when the trust listing fails (FLM-1201 part 3)', async () => {
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    plugin.getLocalDeviceId.mockResolvedValue(111)
    plugin.listPeerIdentities.mockRejectedValue(new Error('Device trust unavailable'))
    render(<OmemoDevicesSection onTurnOff={() => {}} />)
    const local = (await screen.findByText('settings.encryption.omemoDevices.thisDevice')).closest('li')!
    expect(within(local).getAllByRole('button').map((button) => button.textContent)).toEqual(['settings.encryption.omemoDevices.turnOff'])
  })

  it('offers only Turn off for this desktop in the legacy list too (OMEMO part 5)', async () => {
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    plugin.getLocalDeviceId.mockResolvedValue(111)
    readOwnDeviceLists.mockResolvedValue({ ...lists(), legacy: { ok: true, devices: [{ id: 111, fingerprint: FP }] } })
    const turnOff = vi.fn()
    render(<OmemoDevicesSection onTurnOff={turnOff} />)
    const legacy = within(await screen.findByTestId('omemo-list-legacy'))
    expect(legacy.getByText('settings.encryption.omemoDevices.thisDevice')).toBeInTheDocument()
    const [action] = legacy.getAllByRole('button')
    expect(action).toHaveTextContent('settings.encryption.omemoDevices.turnOff')
    expect(legacy.getAllByRole('button')).toHaveLength(1)
    fireEvent.click(action)
    expect(turnOff).toHaveBeenCalledOnce()
    expect(removeOwnDevices).not.toHaveBeenCalled()
  })

  it('offers Trust on a removed legacy device without adding it back (FLM-1229)', async () => {
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    readOwnDeviceLists.mockResolvedValue({ ...lists(), legacy: { ok: true, devices: [] } })
    const inactiveSince = Date.parse('2026-12-01T10:00:00Z')
    plugin.listLegacyOwnIdentities.mockResolvedValue([
      { id: FP, deviceId: 333, label: 'Old laptop', fingerprint: FP, trust: 'untrusted',
        usedForEncryption: false, allowedDecisions: ['tofu'], inactiveSince },
    ])
    render(<OmemoDevicesSection />)
    const row = (await screen.findByText('Old laptop')).closest('li')!
    expect(within(row).getByText('settings.encryption.omemoDevices.inactive')).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { name: 'settings.encryption.omemoDevices.trust' }))
    expect(plugin.setOwnFingerprintDecision).toHaveBeenCalledWith(FP, 'tofu', { deviceId: 333, label: 'Old laptop', inactiveSince })
    expect(removeOwnDevices).not.toHaveBeenCalled()
    expect(await screen.findByText('settings.encryption.omemoDevices.inactive')).toBeTruthy()
  })

  it('reports unlisting and refusal separately and refuses only the shown fingerprint (FLM-1201 part 3)', async () => {
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    removeOwnDevices.mockRejectedValue(new Error('forbidden'))
    render(<OmemoDevicesSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'settings.encryption.omemoDevices.removeDevice|name=Phone' }))
    expect(screen.getByText(/settings\.encryption\.omemoDevices\.removeAccessWarning/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.omemoDevices.removeAction' }))
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: 'settings.encryption.omemoDevices.unlistFailed settings.encryption.omemoDevices.refused' }),
    ]))
    expect(plugin.refuseOwnFingerprint).toHaveBeenCalledExactlyOnceWith(FP)
  })

  it('reports no refusal if the device has no fingerprint (FLM-1201 part 3)', async () => {
    useEncryptionSettingsStore.setState({ omemoRegistered: true })
    render(<OmemoDevicesSection />)
    const list = await screen.findByTestId('omemo-list-omemo2')
    fireEvent.click(within(list).getByRole('button', { name: 'settings.encryption.omemoDevices.removeDevice|name=settings.encryption.omemoDevices.unnamed' }))
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.omemoDevices.removeAction' }))
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'success', message: 'settings.encryption.omemoDevices.unlisted settings.encryption.omemoDevices.refusalNoFingerprint' }),
    ]))
    expect(plugin.refuseOwnFingerprint).not.toHaveBeenCalled()
  })

  it('reports a failed removal and keeps the list as the account holds it', async () => {
    removeOwnDevices.mockRejectedValue(new Error('not-allowed'))
    render(<OmemoDevicesSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'settings.encryption.omemoDevices.removeDevice|name=Phone' }))
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.omemoDevices.removeAction' }))
    await waitFor(() => expect(useToastStore.getState().toasts.some((x) => x.type === 'error')).toBe(true))
    expect(await screen.findByText('Phone')).toBeTruthy()
  })
})
