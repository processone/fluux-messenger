import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import type { PeerIdentity, PeerIdentityGroup } from '@fluux/sdk'
import { SecurityTab } from './SecurityTab'
import type { ConversationEncryptionState } from '@/hooks/useConversationEncryptionState'
import { useToastStore } from '@/stores/toastStore'

const noop = () => {}

const identity = (over: Partial<PeerIdentity> & Pick<PeerIdentity, 'id'>): PeerIdentity => ({
  fingerprint: over.id,
  trust: 'tofu',
  usedForEncryption: true,
  allowedDecisions: [],
  ...over,
})

const encrypted = (groups: PeerIdentityGroup[]): ConversationEncryptionState => ({
  kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', trust: 'tofu', groups,
})

function renderTab(state: ConversationEncryptionState, onDecide = noop, onResetSession = async (_protocolId: string, _identity: PeerIdentity) => {}) {
  return render(
    <SecurityTab state={state} onDecide={onDecide} onResetSession={onResetSession} onDisableEncryption={noop} onEnableEncryption={noop} />,
  )
}

describe('SecurityTab key list', () => {
  it('offers contact trust decisions while chat encryption is off', () => {
    const onDecide = vi.fn()
    const key = identity({ id: '7', trust: 'unknown', usedForEncryption: false, notUsedReason: 'awaiting-decision', allowedDecisions: ['verified', 'untrusted'] })
    renderTab({ kind: 'plaintextForced', groups: [{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: false, identities: [key] }] }, onDecide)
    expect(screen.getByText('contacts.encryption.disabledByYouTitle')).toBeInTheDocument()
    expect(screen.getByText('contacts.encryption.notUsedReason.awaiting-decision')).toBeInTheDocument()
    expect(screen.queryByText(/contacts.encryption.receivesNoMessages/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.omemoDevices.trust' }))
    expect(onDecide).toHaveBeenCalledWith('omemo:2', key, 'verified')
  })

  it('explains a replacement key in the device list', () => {
    renderTab(encrypted([{
      protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true,
      identities: [identity({ id: '7', usedForEncryption: false, trust: 'unknown',
        notUsedReason: 'awaiting-decision', decisionReason: 'changed-key' })],
    }]))
    expect(screen.getByTestId('identity-row')).toHaveTextContent('contacts.encryption.notUsedReason.changed-key')
  })

  it('lists one row per key with its trust tag and whether it receives messages', () => {
    renderTab(encrypted([{
      protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true,
      identities: [
        identity({ id: 'AAAA1111', trust: 'verified' }),
        identity({ id: 'BBBB2222', trust: 'unknown', usedForEncryption: false, notUsedReason: 'awaiting-decision' }),
      ],
    }]))
    const rows = screen.getAllByTestId('identity-row')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('contacts.encryption.keyTrust.verified')).toBeInTheDocument()
    expect(within(rows[0]).getByText('contacts.encryption.receivesMessages')).toBeInTheDocument()
    expect(within(rows[1]).getByText('contacts.encryption.keyTrust.unknown')).toBeInTheDocument()
    expect(rows[1].textContent).toContain('contacts.encryption.receivesNoMessages: contacts.encryption.notUsedReason.awaiting-decision')
  })

  it('says why a device that stopped offering OMEMO 2 receives nothing, and lets the user accept that', () => {
    const onDecide = vi.fn()
    const device = identity({ id: '7', trust: 'verified', version: 'legacy', usedForEncryption: false, notUsedReason: 'protocol-downgrade',
      allowedDecisions: ['accept-downgrade', 'tofu', 'untrusted'] })
    renderTab({ kind: 'unsupported', needsDecision: true, waiting: 1, groups: [{
      protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [device],
    }] }, onDecide)
    const row = within(screen.getByTestId('identity-row'))
    expect(row.getByText('contacts.encryption.receivesNoMessages: contacts.encryption.notUsedReason.protocol-downgrade')).toBeInTheDocument()
    expect(row.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'contacts.encryption.acceptDowngradeButton', 'settings.encryption.omemoDevices.dontTrust',
    ])
    fireEvent.click(row.getByRole('button', { name: 'contacts.encryption.acceptDowngradeButton' }))
    expect(onDecide).toHaveBeenCalledWith('omemo:2', device, 'accept-downgrade')
  })

  it.each([['success', 'resetSessionDone', true], ['error', 'resetSessionFailed', false]] as const)(
    'offers a new session only for a device that has one, and reports %s', async (type, message, works) => {
      useToastStore.setState({ toasts: [] })
      let finish!: () => void
      const onResetSession = vi.fn(() => new Promise<void>((resolve, reject) => { finish = works ? resolve : () => reject(new Error('offline')) }))
      const device = identity({ id: '7', canResetSession: true })
      renderTab(encrypted([{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [device, identity({ id: '8' })] }]), noop, onResetSession)
      const button = screen.getByRole('button', { name: 'contacts.encryption.resetSession' })
      fireEvent.click(button)
      expect(onResetSession).not.toHaveBeenCalled()
      fireEvent.click(screen.getByText('contacts.encryption.confirmRepair'))
      expect(button).toBeDisabled()
      fireEvent.click(button)
      expect(onResetSession.mock.calls).toEqual([['omemo:2', device]])
      finish()
      await waitFor(() => expect(button).toBeEnabled())
      expect(useToastStore.getState().toasts).toMatchObject([{ type, message: `contacts.encryption.${message}` }])
    })

  // A key waiting for trust data of an earlier version or of the account's other
  // devices is labelled with that wait, not as one waiting for a decision; its
  // decisions stay offered.
  it('labels a key waiting for earlier trust decisions with that wait, and still offers its decisions', () => {
    renderTab({ kind: 'unsupported', needsDecision: true, groups: [{
      protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true,
      identities: [identity({
        id: 'AAAA1111', trust: 'unknown', usedForEncryption: false, notUsedReason: 'trust-pending',
        allowedDecisions: ['verified', 'tofu', 'untrusted'],
      })],
    }] })
    const row = screen.getByTestId('identity-row')
    expect(within(row).getByText('contacts.encryption.trustPendingTitle')).toBeInTheDocument()
    expect(within(row).queryByText('contacts.encryption.keyTrust.unknown')).not.toBeInTheDocument()
    expect(row.textContent).toContain('contacts.encryption.receivesNoMessages: contacts.encryption.notUsedReason.trust-pending')
    expect(within(row).getByRole('button', { name: 'contacts.encryption.trustButton' })).toBeInTheDocument()
  })

  it('shows a retry and retains the verified device when its list cannot be read (FLM-1201 part 5)', () => {
    const retry = vi.fn()
    renderTab({ kind: 'listUnavailable', retry, groups: [{
      protocolId: 'omemo:2', displayName: 'OMEMO 2', inUse: false, listUnavailable: true,
      identities: [identity({
        id: '2065886932', fingerprint: '64f2851657f7430640cc65b05d9d5348e9223606a14401c806552afef6938342',
        trust: 'verified', version: 'omemo2', usedForEncryption: false,
      })],
    }] })
    const row = within(screen.getByTestId('identity-row'))
    expect(row.getByText('contacts.encryption.keyTrust.verified')).toBeInTheDocument()
    expect(screen.queryByText('contacts.encryption.rejectedDescription')).not.toBeInTheDocument()
    expect(row.queryByText(/notUsedReason\.no-key|omemoDevices\.inactive/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'contacts.encryption.tryAgain' }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it('P3: describes temporary encryption unavailability and keeps the retry button', () => {
    const retry = vi.fn()
    renderTab({ kind: 'listUnavailable', reason: 'strategy-unavailable', retry })
    expect(screen.getByText('contacts.encryption.unavailableNowTitle')).toBeInTheDocument()
    expect(screen.queryByText('contacts.encryption.listErrorDescription')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'contacts.encryption.tryAgain' }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it('groups keys by method and marks the one in use only when there are several methods', () => {
    const openpgp: PeerIdentityGroup = { protocolId: 'openpgp', displayName: 'OpenPGP', inUse: false, identities: [identity({ id: 'AAAA1111' })] }
    const omemo: PeerIdentityGroup = { protocolId: 'omemo', displayName: 'OMEMO', inUse: true, identities: [identity({ id: '42', fingerprint: 'CCCC3333' })] }
    const { unmount } = renderTab(encrypted([omemo, openpgp]))
    const omemoSection = screen.getByRole('region', { name: 'OMEMO' })
    expect(within(omemoSection).getByText('contacts.encryption.methodInUse')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'OpenPGP' })).queryByText('contacts.encryption.methodInUse')).not.toBeInTheDocument()
    unmount()
    renderTab(encrypted([{ ...openpgp, inUse: true }]))
    expect(screen.queryByText('contacts.encryption.methodInUse')).not.toBeInTheDocument()
  })

  it('offers exactly the decisions the SDK allows and reports the choice with the key', () => {
    const onDecide = vi.fn()
    const key = identity({ id: 'AAAA1111', trust: 'unknown', allowedDecisions: ['verified', 'tofu', 'untrusted'] })
    renderTab(encrypted([{ protocolId: 'omemo', displayName: 'OMEMO', inUse: true, identities: [key] }]), onDecide)
    fireEvent.click(screen.getByRole('button', { name: 'contacts.encryption.trustButton' }))
    expect(onDecide).toHaveBeenCalledWith('omemo', key, 'tofu')
    fireEvent.click(screen.getByRole('button', { name: 'Verify fingerprint' }))
    expect(onDecide).toHaveBeenLastCalledWith('omemo', key, 'verified')
    fireEvent.click(screen.getByRole('button', { name: 'contacts.encryption.distrustButton' }))
    expect(onDecide).toHaveBeenLastCalledWith('omemo', key, 'untrusted')
  })

  it('shows an inactive OMEMO device with only Trust and Don’t trust (FLM-1201 part 3)', () => {
    const onDecide = vi.fn()
    const device = {
      ...identity({ id: '832', fingerprint: 'cd'.repeat(32), trust: 'unknown', usedForEncryption: false, allowedDecisions: ['verified', 'tofu', 'untrusted'] }),
      inactiveSince: Date.parse('2026-12-01T10:00:00Z'),
    }
    renderTab(encrypted([{ protocolId: 'omemo:2', displayName: 'OMEMO 2', inUse: true, identities: [device] }]), onDecide)
    const row = within(screen.getByTestId('identity-row'))
    expect(row.getByText('settings.encryption.omemoDevices.inactive')).toBeInTheDocument()
    expect(row.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'settings.encryption.omemoDevices.trust', 'settings.encryption.omemoDevices.dontTrust',
    ])
    fireEvent.click(row.getByRole('button', { name: 'settings.encryption.omemoDevices.trust' }))
    fireEvent.click(row.getByRole('button', { name: 'settings.encryption.omemoDevices.dontTrust' }))
    expect(onDecide.mock.calls).toEqual([['omemo:2', device, 'verified'], ['omemo:2', device, 'untrusted']])
  })

  it('labels the wire version per receiving device (OMEMO part 5)', () => {
    renderTab(encrypted([{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [
      identity({ id: '832', version: 'legacy' }), identity({ id: '933', version: 'omemo2' }),
    ] }]))
    const [legacy, modern] = screen.getAllByTestId('identity-row')
    expect(within(legacy).getByText('settings.encryption.omemoDevices.protocol.legacy')).toBeInTheDocument()
    expect(within(modern).getByText('settings.encryption.omemoDevices.protocol.omemo2')).toBeInTheDocument()
  })

  it('offers Remove verification on a verified key and no action on a key without decisions', () => {
    renderTab(encrypted([{
      protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true,
      identities: [
        identity({ id: 'AAAA1111', trust: 'verified', allowedDecisions: ['tofu'] }),
        identity({ id: 'BBBB2222', trust: 'unknown', usedForEncryption: false, notUsedReason: 'invalid-key', problem: { code: 'uid_mismatch', detail: 'x' } }),
      ],
    }]))
    const rows = screen.getAllByTestId('identity-row')
    expect(within(rows[0]).getByRole('button', { name: 'contacts.encryption.removeVerification' })).toBeInTheDocument()
    expect(within(rows[1]).queryByRole('button')).not.toBeInTheDocument()
    expect(within(rows[1]).getByText('uid_mismatch')).toBeInTheDocument()
  })

  it('offers no decision on either of two active keys the SDK allows none for, and lists a rejected certificate apart', () => {
    renderTab(encrypted([{
      protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true,
      identities: [
        identity({ id: 'AAAA1111', trust: 'verified' }),
        identity({ id: 'BBBB2222' }),
        identity({ id: 'CCCC3333', trust: 'unknown', usedForEncryption: false, notUsedReason: 'invalid-key', problem: { code: 'uid_mismatch', detail: 'x' } }),
      ],
    }]))
    const rows = screen.getAllByTestId('identity-row')
    expect(rows).toHaveLength(3)
    for (const row of rows) expect(within(row).queryByRole('button')).not.toBeInTheDocument()
    expect(within(rows[2]).getByText('contacts.encryption.receivesNoMessages: contacts.encryption.notUsedReason.invalid-key')).toBeInTheDocument()
  })

  it('qualifies a usable key of a method not in use as one that would receive', () => {
    renderTab(encrypted([
      { protocolId: 'omemo', displayName: 'OMEMO', inUse: true, identities: [identity({ id: '1' })] },
      { protocolId: 'openpgp', displayName: 'OpenPGP', inUse: false, identities: [identity({ id: 'AAAA1111' })] },
    ]))
    const rows = screen.getAllByTestId('identity-row')
    expect(within(rows[0]).getByText('contacts.encryption.receivesMessages')).toBeInTheDocument()
    expect(within(rows[1]).getByText('contacts.encryption.wouldReceiveMessages')).toBeInTheDocument()
  })

  it('lists the keys of a rejected contact, with the decisions the SDK allows', () => {
    renderTab({
      kind: 'rejected', reasons: [{ id: 'C', code: 'uid_mismatch', detail: 'x' }],
      groups: [{ protocolId: 'openpgp', displayName: 'OpenPGP', inUse: false, identities: [
        identity({ id: 'CCCC3333', trust: 'unknown', usedForEncryption: false, notUsedReason: 'invalid-key', problem: { code: 'uid_mismatch', detail: 'x' } }),
      ] }],
    })
    expect(screen.getByText('contacts.encryption.rejectedTitle')).toBeInTheDocument()
    expect(screen.getAllByTestId('identity-row')).toHaveLength(1)
  })

  it('says no OMEMO device can receive when the chosen method has only invalid ones', () => {
    renderTab({
      kind: 'rejected', reasons: [{ id: '7', code: 'invalid-key', detail: '' }],
      groups: [{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [
        identity({ id: '7', trust: 'unknown', usedForEncryption: false, notUsedReason: 'invalid-key' }),
      ] }],
    })
    expect(screen.getByText('contacts.encryption.omemoUnreachableDescription')).toBeInTheDocument()
    expect(screen.queryByText('contacts.encryption.rejectedDescription')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('identity-row')).toHaveLength(1)
  })

  it('lists the keys of a locked contact', () => {
    renderTab({ kind: 'keyLocked', groups: [{ protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true, identities: [identity({ id: 'AAAA1111' })] }] })
    expect(screen.getByText('chat.encryption.keyLocked')).toBeInTheDocument()
    expect(screen.getAllByTestId('identity-row')).toHaveLength(1)
  })

  it('offers a decision on each key of a contact waiting for one', () => {
    const onDecide = vi.fn()
    const key = identity({ id: 'AAAA1111', trust: 'unknown', usedForEncryption: false, notUsedReason: 'awaiting-decision', allowedDecisions: ['tofu'] })
    renderTab({ kind: 'unsupported', needsDecision: true, groups: [{ protocolId: 'omemo', displayName: 'OMEMO', inUse: true, identities: [key] }] }, onDecide)
    expect(screen.getByText('contacts.encryption.needsDecisionTitle')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'contacts.encryption.trustButton' }))
    expect(onDecide).toHaveBeenCalledWith('omemo', key, 'tofu')
  })

  it('shows a list error with Try again that calls the retry', () => {
    const retry = vi.fn()
    renderTab({ kind: 'unsupported', listError: { retry } })
    expect(screen.getByText('contacts.encryption.listErrorTitle')).toBeInTheDocument()
    expect(screen.queryByText('contacts.encryption.notAvailableTitle')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'contacts.encryption.tryAgain' }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it.each<[string, string, (retry: () => void) => ConversationEncryptionState]>([
    ['still starting', 'chat.encryption.checking', (retry) => ({ kind: 'checking', listError: { retry } })],
    ['unable to start', 'contacts.encryption.unavailableNowTitle', (retry) => ({ kind: 'listUnavailable', reason: 'registration', listError: { retry } })],
    ['rejecting its certificates', 'chat.encryption.rejectionCode.uid_mismatch', (retry) => ({
      kind: 'rejected', reasons: [{ id: 'C', code: 'uid_mismatch', detail: 'x' }],
      groups: [{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: false, listUnavailable: true, identities: [], retry }],
    })],
    ['rejecting its certificates while another key is unread', 'chat.encryption.rejectionCode.uid_mismatch', (retry) => ({
      kind: 'rejected', reasons: [{ id: 'C', code: 'uid_mismatch', detail: 'x' }], listError: { retry },
    })],
  ])('keeps the retry for unread keys beside a method %s', (_name, status, state) => {
    const retry = vi.fn()
    renderTab(state(retry))
    expect(screen.getByText(status)).toBeInTheDocument()
    expect(screen.getByText('contacts.encryption.listErrorTitle')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'contacts.encryption.tryAgain' }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it('does not say what happens to messages while a rejected contact’s check is unfinished', () => {
    renderTab({ kind: 'rejected', reasons: [{ id: 'C', code: 'uid_mismatch', detail: 'x' }], listError: { retry: noop } })
    expect(screen.queryByText(/contacts.encryption.(rejected|plaintextBlocked)Description/)).not.toBeInTheDocument()
  })

  it('does not say a locked contact key receives messages before the own key is unlocked', () => {
    renderTab({ kind: 'keyLocked', groups: [{ protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true, identities: [identity({ id: 'AAAA1111' })] }] })
    expect(screen.queryByText('contacts.encryption.receivesMessages')).not.toBeInTheDocument()
    expect(screen.getByText('contacts.encryption.receivesWhenUnlocked')).toBeInTheDocument()
  })

  it('shows the detail of a rejected certificate beside its reason', () => {
    renderTab(encrypted([{
      protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true,
      identities: [identity({ id: 'CCCC3333', trust: 'unknown', usedForEncryption: false, notUsedReason: 'invalid-key', problem: { code: 'no_encryption_subkey', detail: 'no subkey' } })],
    }]))
    expect(screen.getByText('no subkey')).toBeInTheDocument()
  })

  it('says only the method in use receives once unlocked; an unused method keeps its wording', () => {
    renderTab({ kind: 'keyLocked', groups: [
      { protocolId: 'omemo', displayName: 'OMEMO', inUse: true, identities: [identity({ id: '1' })] },
      { protocolId: 'openpgp', displayName: 'OpenPGP', inUse: false, identities: [identity({ id: 'AAAA1111' })] },
    ] })
    const rows = screen.getAllByTestId('identity-row')
    expect(within(rows[0]).getByText('contacts.encryption.receivesWhenUnlocked')).toBeInTheDocument()
    expect(within(rows[1]).getByText('contacts.encryption.wouldReceiveMessages')).toBeInTheDocument()
  })

  it('shows the list error beside an encrypted conversation and retries', () => {
    const retry = vi.fn()
    renderTab({ kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', trust: 'tofu', groups: [], listError: { retry } })
    fireEvent.click(screen.getByRole('button', { name: 'contacts.encryption.tryAgain' }))
    expect(retry).toHaveBeenCalledOnce()
  })
})
