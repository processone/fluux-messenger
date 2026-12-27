import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SasSession } from '@fluux/sdk'
import { rosterStore } from '@fluux/sdk/stores'

vi.unmock('@fluux/sdk/react')
vi.unmock('@fluux/sdk/stores')
import { IncomingSasCheck } from './IncomingSasCheck'

const fixture = vi.hoisted(() => ({ client: { e2ee: null as unknown, subscribe: () => () => {} } }))
vi.mock('@fluux/sdk', async (original) => ({ ...(await original<typeof import('@fluux/sdk')>()), useXMPPContext: () => ({ client: fixture.client }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { name?: string }) => key === 'chat.verifyPeer.incomingBody' ? `${key}:${values?.name}` : key }) }))

const fingerprint = 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2'
const incoming: SasSession = {
  id: '0123456789abcdef0123456789abcdef', peer: 'bob@example.com', role: 'responder', state: 'incoming',
  protocolId: 'openpgp', ownFingerprint: 'BAF0DF7BE3E7B61C891E7FEB3E37798300000001', peerFingerprint: fingerprint, peerIdentityId: fingerprint,
}

function setup() {
  let current: SasSession | null = null
  const requests = new Set<(session: SasSession) => void>()
  const sessions = new Set<(session: SasSession) => void>()
  const manager = {
    onSasRequest: (callback: (session: SasSession) => void) => { requests.add(callback); return () => { requests.delete(callback) } },
    onSasSession: (callback: (session: SasSession) => void) => { sessions.add(callback); return () => { sessions.delete(callback) } },
    getSasCheck: () => current,
    startSasCheck: vi.fn(async () => incoming),
    acceptSasCheck: vi.fn(async () => {}),
    declineSasCheck: vi.fn(async () => {}),
    cancelSasCheck: vi.fn(async () => {}),
    releaseSasCheck: vi.fn(),
    setIdentityTrust: vi.fn(async () => {}),
  }
  fixture.client.e2ee = manager
  render(<IncomingSasCheck />)
  const request = () => act(() => { current = incoming; requests.forEach((callback) => callback(incoming)) })
  const emit = (session: SasSession) => act(() => { current = session.state === 'ended' ? null : session; sessions.forEach((callback) => callback(session)) })
  return { manager, request, emit }
}

// Intent: the approved live-verification dialog lets an incoming contact accept or decline.
describe('incoming live verification', () => {
  beforeEach(() => {
    fixture.client.e2ee = null
    rosterStore.getState().setContacts([{ jid: 'bob@example.com', name: 'Bob', presence: 'online', subscription: 'both' }])
  })

  it('accepts a request and displays the contact code in the same verification dialog', async () => {
    const h = setup()
    h.request()
    expect(screen.getByRole('dialog', { name: 'chat.verifyPeer.incomingTitle' })).toHaveAttribute('aria-modal', 'true')
    expect(screen.getByText('chat.verifyPeer.incomingBody:Bob')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'common.accept' }))
    await waitFor(() => expect(h.manager.acceptSasCheck).toHaveBeenCalledExactlyOnceWith(incoming.peer, incoming.id))
    h.emit({ ...incoming, state: 'code', code: { mine: '3847', theirs: '7223' } })
    expect(screen.getByText('3847')).toBeVisible()
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })

  it('declines without recording trust', async () => {
    const h = setup()
    h.request()
    fireEvent.click(screen.getByRole('button', { name: 'events.decline' }))
    await waitFor(() => expect(h.manager.declineSasCheck).toHaveBeenCalledExactlyOnceWith(incoming.peer, incoming.id))
    expect(screen.queryByText('chat.verifyPeer.incomingBody:Bob')).toBeNull()
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })
})
