import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { CertificateReview } from './CertificateReview'
import { formatFingerprint } from '@/utils/certificateTrust'

// Source: FLM-1215 fingerprint-check answer, then the captain's reply that checking is up to the
// user: the field starts empty, Trust and retry works on an empty or exactly matching field and
// not on a differing one, Cancel is the default, and the panel saves nothing itself.
// OpenSSL SHA-256 digests of the disposable Rust TLS fixtures.
const FINGERPRINT = '17596809a6250e4953dd25deaea73b75714fc09c7fa1e17b3602c61030f2eeb9'
const LEAF = '5fac0a301a572ee320089b63b405d3ee34fe1e55f9958a8424a44461ccfc5b2a'
const OLD_LEAF = '1a8d2c7c1e72a296b4d808f22a5c89db884ee45286e3443abd1d457342d4b3bb'
const OLD_KEY = '777b9c94e709e92fd79a380430f95c2ee2166d7dd298ca36b98dc4d13172284a'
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
  presentedLeafFingerprint: LEAF, savedFingerprint: null, notBefore: 1_700_000_000, notAfter: 1_800_000_000, reviewable: true, ...over,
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
    await waitFor(() => expect(onRetry).toHaveBeenCalledExactlyOnceWith('c1'))
    expect(api.trustCertificate).toHaveBeenCalledWith('me@example.org', 'c1', FINGERPRINT.toUpperCase().match(/.{2}/g)!.join(':'))
  })

  // FLM-1852: a phone can approve the shown key without an administrator comparison.
  it.each([
    { kind: 'unknown-issuer', savedFingerprint: null, entry: '' },
    { kind: 'key-changed', savedFingerprint: OLD_KEY, entry: '   ' },
    { kind: 'changed', savedFingerprint: OLD_LEAF, entry: '' },
  ])('approves the $kind key from a blank phone field with an explicit warning', async ({ entry, ...refusal }) => {
    shell.current = 'mobile'
    api.getCertificateReview.mockResolvedValue(review(refusal))
    const onRetry = vi.fn()
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={onRetry} />)
    fireEvent.click(await screen.findByText('login.certificate.review'))
    const field = screen.getByRole('textbox', { name: 'login.certificate.paste' })
    expect(field).toHaveValue('')
    expect(field).not.toBeRequired()
    expect(field).toHaveAccessibleDescription('login.certificate.risk')
    expect(screen.getByText('login.certificate.cancel')).toHaveFocus()
    if (entry) fireEvent.change(field, { target: { value: entry } })
    const trust = screen.getByText('login.certificate.trust')
    expect(trust).toBeEnabled()
    expect(api.trustCertificate).not.toHaveBeenCalled()
    fireEvent.click(trust)
    await waitFor(() => expect(onRetry).toHaveBeenCalledExactlyOnceWith('c1'))
    expect(api.trustCertificate).toHaveBeenCalledExactlyOnceWith('me@example.org', 'c1', FINGERPRINT)
  })

  // FLM-1852: an entry is optional, but if supplied, it must be the exact SPKI digest.
  it('rejects invalid phone entries and forwards a matching entry without rewriting it', async () => {
    shell.current = 'mobile'
    api.getCertificateReview.mockResolvedValue(review())
    const onRetry = vi.fn()
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={onRetry} />)
    fireEvent.click(await screen.findByText('login.certificate.review'))
    const field = screen.getByRole('textbox')
    const trust = screen.getByText('login.certificate.trust')
    for (const invalid of [' : : ', FINGERPRINT.slice(0, -1), `${FINGERPRINT.slice(0, -1)}z`, LEAF, OLD_KEY]) {
      fireEvent.change(field, { target: { value: invalid } })
      expect(screen.getByRole('alert')).toHaveTextContent('login.certificate.mismatch')
      expect(field).toHaveAttribute('aria-invalid', 'true')
      expect(trust).toBeDisabled()
      fireEvent.click(trust)
      expect(api.trustCertificate).not.toHaveBeenCalled()
      expect(onRetry).not.toHaveBeenCalled()
    }
    const entry = ` ${formatFingerprint(FINGERPRINT)} `
    fireEvent.change(field, { target: { value: entry } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('login.certificate.risk')).not.toBeInTheDocument()
    expect(trust).toBeEnabled()
    fireEvent.click(trust)
    await waitFor(() => expect(onRetry).toHaveBeenCalledExactlyOnceWith('c1'))
    expect(api.trustCertificate).toHaveBeenCalledExactlyOnceWith('me@example.org', 'c1', entry)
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

  it('submits the shown key for one explicit retry when the desktop field is empty', async () => {
    api.getCertificateReview.mockResolvedValue(review())
    const onRetry = vi.fn()
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={onRetry} />)
    fireEvent.click(await screen.findByText('login.certificate.review'))
    expect(screen.getByText('login.certificate.risk')).toBeTruthy()
    expect((screen.getByText('login.certificate.trust') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByText('login.certificate.trust'))
    await waitFor(() => expect(onRetry).toHaveBeenCalledExactlyOnceWith('c1'))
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

  // FLM-1853: a key mismatch and a legacy leaf mismatch compare like with like.
  it.each([
    ['key-changed', OLD_KEY, FINGERPRINT, 'keyChangedTitle', 'trustedKey', 'forgetKey'],
    ['changed', OLD_LEAF, LEAF, 'changedTitle', 'trusted', 'forget'],
  ])('labels and compares the saved and presented digests for %s', async (kind, saved, sent, title, trustedLabel, forget) => {
    api.getCertificateReview.mockResolvedValue(review({ kind, savedFingerprint: saved }))
    render(<CertificateReview account="me@example.org" rawError="e" onRetry={vi.fn()} />)
    expect(await screen.findByText(`login.certificate.${title}`)).toBeTruthy()
    expect(screen.getByText(`login.certificate.${trustedLabel}`).closest('div')).toContainElement(screen.getByTestId('certificate-saved-fingerprint'))
    expect(screen.getByTestId('certificate-saved-fingerprint').textContent).toBe(formatFingerprint(saved))
    expect(screen.getByTestId('certificate-sent-fingerprint').textContent).toBe(formatFingerprint(sent))
    if (kind === 'changed') {
      fireEvent.click(screen.getByText('login.certificate.review'))
      expect(screen.getByText('login.certificate.fingerprint').closest('div')).toContainElement(screen.getByTestId('certificate-fingerprint'))
      expect(screen.getByTestId('certificate-fingerprint').textContent).toBe(formatFingerprint(FINGERPRINT))
      fireEvent.click(screen.getByText('login.certificate.cancel'))
    }
    fireEvent.click(screen.getByText(`login.certificate.${forget}`))
    await waitFor(() => expect(api.forgetTrustedCertificate).toHaveBeenCalledWith('me@example.org'))
  })

  it('offers no review for an expired or wrong-name certificate', async () => {
    api.getCertificateReview.mockResolvedValue(review({ kind: 'changed', savedFingerprint: OLD_LEAF, reviewable: false }))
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
