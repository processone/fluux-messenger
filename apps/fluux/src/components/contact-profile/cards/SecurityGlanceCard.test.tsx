import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { SecurityGlanceCard } from './SecurityGlanceCard'

describe('SecurityGlanceCard', () => {
  it('shows verified label and calls onOpen when clicked', () => {
    const onOpen = vi.fn()
    render(<SecurityGlanceCard state={{ kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', fingerprint: 'AB', trust: 'verified' }} onOpen={onOpen} />)
    const btn = screen.getByRole('button', { name: 'Verified and encrypted' })
    fireEvent.click(btn)
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it('shows unverified label for an unverified encrypted state', () => {
    render(<SecurityGlanceCard state={{ kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', fingerprint: 'AB', trust: 'tofu', canVerify: true }} onOpen={() => {}} />)
    expect(screen.getByText('Encrypted, not verified')).toBeInTheDocument()
  })

  it('P3: labels temporary encryption unavailability without blaming the contact’s keys', () => {
    render(<SecurityGlanceCard state={{ kind: 'listUnavailable', reason: 'strategy-unavailable', retry: vi.fn() }} onOpen={() => {}} />)
    expect(screen.getByRole('button', { name: 'contacts.encryption.unavailableNowTitle' })).toBeInTheDocument()
  })

  it('does not label a failed lookup as plaintext', () => {
    render(<SecurityGlanceCard state={{ kind: 'unsupported', listError: { retry: vi.fn() } }} onOpen={() => {}} />)
    expect(screen.getByRole('button', { name: 'contacts.encryption.listErrorTitle' })).toBeVisible()
  })

  it('renders nothing for the disabled state', () => {
    const { container } = render(<SecurityGlanceCard state={{ kind: 'disabled' }} onOpen={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })
})
