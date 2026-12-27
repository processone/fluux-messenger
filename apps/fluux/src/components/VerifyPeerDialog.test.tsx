import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { VerifyPeerDialog } from './VerifyPeerDialog'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const baseProps = {
  peerName: 'Bob', peerFingerprint: '7c92e1a3cbbe04ac8340a82dc0dcf21105d951d2e596fce43f986325795d4a1b',
  ownJid: 'alice@example.com', onConfirm: vi.fn(), onCancel: vi.fn(),
}

describe('OMEMO fingerprint dialog', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('shows the revoke button only when already verified and permitted', () => {
    const onRevoke = vi.fn()
    const { rerender } = render(<VerifyPeerDialog {...baseProps} alreadyVerified={false} onRevoke={onRevoke} />)
    expect(screen.queryByRole('button', { name: 'chat.verifyPeer.revokeAction' })).toBeNull()
    rerender(<VerifyPeerDialog {...baseProps} alreadyVerified onRevoke={onRevoke} />)
    fireEvent.click(screen.getByRole('button', { name: 'chat.verifyPeer.revokeAction' }))
    expect(onRevoke).toHaveBeenCalledOnce()
  })

  it('keeps the panel full-screen on small screens', () => {
    const { container } = render(<VerifyPeerDialog {...baseProps} />)
    const panel = container.querySelector('.fluux-glass') as HTMLElement
    expect(panel.className).toContain('max-md:h-[100dvh]')
    expect(panel.className).toContain('max-md:rounded-none')
  })
})
