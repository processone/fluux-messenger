import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { E2EEManager, SasSession } from '@fluux/sdk'
import { LiveVerifyPeerDialog } from './LiveVerifyPeerDialog'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const fingerprint = 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2'
const request: SasSession = {
  id: '0123456789abcdef0123456789abcdef', peer: 'bob@example.com', role: 'initiator',
  state: 'requested', protocolId: 'openpgp', ownFingerprint: 'BAF0DF7BE3E7B61C891E7FEB3E37798300000001',
  peerFingerprint: '', peerIdentityId: '',
}
const code: SasSession = { ...request, state: 'code', peerFingerprint: fingerprint, peerIdentityId: fingerprint, code: { mine: '7223', theirs: '3847' } }

function setup() {
  let listener: ((session: SasSession) => void) | null = null
  let current: SasSession | null = request
  const manager = {
    onSasSession: (callback: (session: SasSession) => void) => { listener = callback; return () => { listener = null } },
    startSasCheck: vi.fn(async () => request),
    acceptSasCheck: vi.fn(async () => {}),
    cancelSasCheck: vi.fn(async () => {}),
    releaseSasCheck: vi.fn(() => { current = null }),
    getSasCheck: () => current,
    setIdentityTrust: vi.fn(async () => {}),
  }
  const onClose = vi.fn()
  const onSaved = vi.fn()
  const view = render(<LiveVerifyPeerDialog manager={manager as unknown as E2EEManager} peerJid={request.peer} peerName="Bob" peerFingerprint={fingerprint} peerIdentityId={fingerprint} ownFingerprint={request.ownFingerprint} onClose={onClose} onSaved={onSaved} />)
  fireEvent.click(screen.getByRole('button', { name: 'chat.verifyPeer.startCheck' }))
  const emit = (session: SasSession) => act(() => { current = session.state === 'ended' ? null : session; listener?.(session) })
  return { manager, emit, onClose, onSaved, view }
}

// Intent: the approved live-verification dialog requires the live code and mutual confirmation.
describe('live verification dialog', () => {
  it('waits, shows the two halves, and saves the authenticated key only after both confirmations', async () => {
    const h = setup()
    await screen.findByText('chat.verifyPeer.waiting')
    expect(screen.getByRole('dialog', { name: 'chat.verifyPeer.dialogTitle' })).toHaveAttribute('aria-modal', 'true')
    h.emit(code)
    expect(screen.getByText('7223')).toBeVisible()
    const input = screen.getByRole('textbox')
    const confirm = screen.getByRole('button', { name: 'chat.verifyPeer.confirmAction' })
    expect(confirm).toBeDisabled()
    fireEvent.change(input, { target: { value: '3847' } })
    expect(confirm).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'chat.verifyPeer.theyConfirmed' }))
    expect(confirm).toBeEnabled()
    fireEvent.click(confirm)
    await waitFor(() => expect(h.onSaved).toHaveBeenCalledOnce())
    expect(h.manager.setIdentityTrust).toHaveBeenCalledExactlyOnceWith('openpgp', request.peer, fingerprint, 'verified')
  })

  it('closes before starting without a failed-check notification', () => {
    const manager = { onSasSession: () => () => {}, startSasCheck: vi.fn() }
    const onClose = vi.fn()
    render(<LiveVerifyPeerDialog manager={manager as unknown as E2EEManager} peerJid={request.peer} peerName="Bob" peerFingerprint={fingerprint} peerIdentityId={fingerprint} ownFingerprint={request.ownFingerprint} onClose={onClose} onSaved={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(onClose).toHaveBeenCalledExactlyOnceWith('not-started')
    expect(manager.startSasCheck).not.toHaveBeenCalled()
  })

  it('starts only one check when React replays effects', async () => {
    const manager = {
      onSasSession: () => () => {},
      startSasCheck: vi.fn(async () => request),
      cancelSasCheck: vi.fn(async () => {}),
    }
    render(<StrictMode><LiveVerifyPeerDialog manager={manager as unknown as E2EEManager} peerJid={request.peer} peerName="Bob" peerFingerprint={fingerprint} peerIdentityId={fingerprint} ownFingerprint={request.ownFingerprint} onClose={() => {}} onSaved={() => {}} /></StrictMode>)
    expect(manager.startSasCheck).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'chat.verifyPeer.startCheck' }))
    await screen.findByText('chat.verifyPeer.waiting')
    expect(manager.startSasCheck).toHaveBeenCalledOnce()
    expect(manager.cancelSasCheck).not.toHaveBeenCalled()
  })

  it('ends a mismatched check without saving trust', async () => {
    const h = setup()
    await screen.findByText('chat.verifyPeer.waiting')
    h.emit(code)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '0000' } })
    expect(screen.getByRole('alert')).toHaveTextContent('chat.verifyPeer.notCompleted')
    expect(screen.queryByRole('textbox')).toBeNull()
    await waitFor(() => expect(h.manager.cancelSasCheck).toHaveBeenCalledExactlyOnceWith(request.peer, request.id))
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })

  it('offers only full fingerprints when the request expires', async () => {
    const h = setup()
    await screen.findByText('chat.verifyPeer.waiting')
    h.emit({ ...request, state: 'ended', endReason: 'expired' })
    expect(screen.getByRole('alert')).toHaveTextContent('chat.verifyPeer.notCompleted')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(await screen.findByText('A1B2 C3D4 E5F6 A1B2 C3D4 E5F6 A1B2 C3D4 E5F6 A1B2')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'chat.verifyPeer.confirmByFingerprint' }))
    await waitFor(() => expect(h.onSaved).toHaveBeenCalledOnce())
    expect(h.manager.setIdentityTrust).toHaveBeenCalledExactlyOnceWith('openpgp', request.peer, fingerprint, 'verified')
  })

  it('never offers the short code when the authenticated fingerprint is different', async () => {
    const h = setup()
    await screen.findByText('chat.verifyPeer.waiting')
    h.emit({ ...code, peerFingerprint: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B3' })
    expect(screen.getByRole('alert')).toHaveTextContent('chat.verifyPeer.notCompleted')
    expect(screen.queryByText('7223')).toBeNull()
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })

  it('keeps the check incomplete when the trust save is refused', async () => {
    const h = setup()
    await screen.findByText('chat.verifyPeer.waiting')
    h.emit(code)
    h.manager.setIdentityTrust.mockRejectedValueOnce(new Error('key is no longer announced'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '3847' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'chat.verifyPeer.theyConfirmed' }))
    fireEvent.click(screen.getByRole('button', { name: 'chat.verifyPeer.confirmAction' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('chat.verifyPeer.notCompleted'))
    expect(h.onSaved).not.toHaveBeenCalled()
  })

  it('closes quietly when an incoming crossed request replaces this attempt', async () => {
    const h = setup()
    await screen.findByText('chat.verifyPeer.waiting')
    h.emit({ ...request, state: 'ended', endReason: 'crossed' })
    await waitFor(() => expect(h.onClose).toHaveBeenCalledExactlyOnceWith('crossed'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })

  it('cancels the current attempt immediately when the dialog is closed', async () => {
    const h = setup()
    await screen.findByText('chat.verifyPeer.waiting')
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(h.onClose).toHaveBeenCalledOnce()
    await waitFor(() => expect(h.manager.cancelSasCheck).toHaveBeenCalledExactlyOnceWith(request.peer, request.id))
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })
})
