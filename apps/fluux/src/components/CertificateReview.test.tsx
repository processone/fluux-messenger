import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { CertificateReview } from './CertificateReview'
import { formatFingerprint } from '@/utils/certificateTrust'

// Source: FLM-1215 fingerprint-check answer, then the captain's reply that checking is up to the
// user: the field starts empty, Trust and retry works on an empty or exactly matching field and
// not on a differing one, Cancel is the default, and the panel saves nothing itself.
const FINGERPRINT = 'ab01'.repeat(16)
const api = vi.hoisted(() => ({
  getCertificateReview: vi.fn(), trustCertificate: vi.fn(), withdrawCertificateReview: vi.fn(),
  forgetTrustedCertificate: vi.fn(),
}))
const shell = vi.hoisted(() => ({ current: 'desktop' }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }) }))
vi.mock('@/platform', () => ({ platform: () => ({ shell: shell.current, nativeXmppProxy: shell.current !== 'web' }) }))
vi.mock('@/utils/certificateTrust', async (original) => ({ ...(await original<object>()), ...api }))

const review = (over = {}) => ({
  challenge: 'c1', kind: 'unknown-issuer', account: 'me@example.org', domain: 'example.org',
  host: 'xmpp.example.org', port: 5223, route: 'direct-tls', fingerprint: FINGERPRINT,
  savedFingerprint: null, notBefore: 1_700_000_000, notAfter: 1_800_000_000, reviewable: true, ...over,
})

beforeEach(() => {
  Object.values(api).forEach(fn => fn.mockReset().mockResolvedValue(undefined))
  shell.current = 'desktop'
})

describe('CertificateReview', () => {
  it('keeps Trust and retry off for a differing fingerprint and retries after an exact one', async () => {
    api.getCertificateReview.mockResolvedValue(review())
    const onRetry = vi.fn()
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={onRetry} />)
    fireEvent.click(await screen.findByText('login.certificate.review'))
    const field = screen.getByLabelText('login.certificate.paste') as HTMLInputElement
    const trust = screen.getByText('login.certificate.trust') as HTMLButtonElement
    expect(field.value).toBe('')
    fireEvent.change(field, { target: { value: FINGERPRINT.slice(0, 63) } })
    expect(trust.disabled).toBe(true)
    expect(screen.getByRole('alert')).toBeTruthy()
    fireEvent.change(field, { target: { value: FINGERPRINT.toUpperCase().match(/.{2}/g)!.join(':') } })
    expect(trust.disabled).toBe(false)
    fireEvent.click(trust)
    await waitFor(() => expect(onRetry).toHaveBeenCalled())
    expect(api.trustCertificate).toHaveBeenCalledWith('me@example.org', 'c1', FINGERPRINT.toUpperCase().match(/.{2}/g)!.join(':'))
  })

  // The approved phone build requires the administrator's fingerprint; the desktop choice is unchanged.
  it('requires all 64 matching digits before a phone retries', async () => {
    shell.current = 'mobile'
    api.getCertificateReview.mockResolvedValue(review())
    const onRetry = vi.fn()
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={onRetry} />)
    fireEvent.click(await screen.findByText('login.certificate.review'))
    const trust = screen.getByText('login.certificate.trust') as HTMLButtonElement
    expect(screen.getByText('login.certificate.mobileIntro')).toBeTruthy()
    expect(screen.getByText('login.certificate.fingerprint')).toBeTruthy()
    const field = screen.getByLabelText('login.certificate.administratorFingerprint')
    expect(trust.disabled).toBe(true)
    fireEvent.change(field, { target: { value: `f${FINGERPRINT.slice(1)}` } })
    expect(trust.disabled).toBe(true)
    fireEvent.change(field, { target: { value: FINGERPRINT } })
    expect(trust.disabled).toBe(false)
    fireEvent.click(trust)
    await waitFor(() => expect(onRetry).toHaveBeenCalledExactlyOnceWith('c1'))
    expect(api.trustCertificate).toHaveBeenCalledWith('me@example.org', 'c1', FINGERPRINT)
  })

  // FLM-1215: cancel a phone approval even while the native command is unresolved.
  it('withdraws a phone review cancelled during approval IPC and never retries', async () => {
    shell.current = 'mobile'
    api.getCertificateReview.mockResolvedValue(review())
    let reply!: () => void
    const pending = new Promise<void>(resolve => { reply = resolve })
    api.trustCertificate.mockReturnValue(pending)
    const onRetry = vi.fn()
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={onRetry} />)
    fireEvent.click(await screen.findByText('login.certificate.review'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: FINGERPRINT } })
    fireEvent.click(screen.getByText('login.certificate.trust'))
    fireEvent.click(screen.getByText('login.certificate.cancel'))
    expect(api.withdrawCertificateReview).toHaveBeenCalledWith('me@example.org', 'c1')
    await act(async () => { reply(); await pending })
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('trusts the shown certificate when the field is left empty', async () => {
    api.getCertificateReview.mockResolvedValue(review())
    const onRetry = vi.fn()
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={onRetry} />)
    fireEvent.click(await screen.findByText('login.certificate.review'))
    expect(screen.getByText('login.certificate.risk')).toBeTruthy()
    expect((screen.getByText('login.certificate.trust') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByText('login.certificate.trust'))
    await waitFor(() => expect(onRetry).toHaveBeenCalled())
    expect(api.trustCertificate).toHaveBeenCalledWith('me@example.org', 'c1', FINGERPRINT)
  })

  it('makes Cancel the focused default and trusts nothing', async () => {
    api.getCertificateReview.mockResolvedValue(review())
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={vi.fn()} />)
    fireEvent.click(await screen.findByText('login.certificate.review'))
    expect(document.activeElement).toBe(screen.getByText('login.certificate.cancel'))
    fireEvent.click(screen.getByText('login.certificate.cancel'))
    expect(api.trustCertificate).not.toHaveBeenCalled()
  })

  it('shows both fingerprints for a changed certificate and Forget certificate', async () => {
    const saved = 'cd02'.repeat(16)
    api.getCertificateReview.mockResolvedValue(review({ kind: 'changed', savedFingerprint: saved }))
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={vi.fn()} />)
    expect(await screen.findByText('login.certificate.changedTitle')).toBeTruthy()
    expect(screen.getByTestId('certificate-saved-fingerprint').textContent).toBe(formatFingerprint(saved))
    expect(screen.getByTestId('certificate-sent-fingerprint').textContent).toBe(formatFingerprint(FINGERPRINT))
    fireEvent.click(screen.getByText('login.certificate.forget'))
    await waitFor(() => expect(api.forgetTrustedCertificate).toHaveBeenCalledWith('me@example.org'))
  })

  it('offers no review for an expired or wrong-name certificate', async () => {
    api.getCertificateReview.mockResolvedValue(review({ kind: 'changed', savedFingerprint: 'x', reviewable: false }))
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={vi.fn()} />)
    await screen.findByText('login.certificate.notReviewable')
    expect(screen.queryByText('login.certificate.review')).toBeNull()
  })

  it('withdraws the pending review when a new attempt replaces the refusal', async () => {
    api.getCertificateReview.mockResolvedValue(review())
    const { rerender } = render(<CertificateReview account="me@example.org" rawError="a" onRetry={vi.fn()} />)
    await screen.findByText('login.certificate.review')
    rerender(<CertificateReview account="me@example.org" rawError="b" onRetry={vi.fn()} />)
    await waitFor(() => expect(api.withdrawCertificateReview).toHaveBeenCalledWith('me@example.org', 'c1'))
  })

  it('renders nothing and asks nothing on the web', () => {
    shell.current = 'web'
    const { container } = render(<CertificateReview account="me@example.org" rawError="e" onRetry={vi.fn()} />)
    expect(container.innerHTML).toBe('')
    expect(api.getCertificateReview).not.toHaveBeenCalled()
  })
})
