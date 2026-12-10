import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { platform } from '@/platform'
import {
  forgetTrustedCertificate, getCertificateReview, normalizeFingerprint,
  trustCertificate, withdrawCertificateReview, type CertificateReview as Review,
} from '@/utils/certificateTrust'
import { CertificateFingerprint } from './CertificateFingerprint'

interface CertificateReviewProps {
  /** Bare address the refused sign-in was for. */
  account: string
  /** The refusal text; a new one is a new attempt and withdraws the review. */
  rawError: string
  /** Signs in again; the native side runs a fresh handshake. */
  onRetry: (certificateApproval?: string) => void
  onCancelApproval?: (challenge: string) => void
}

/**
 * Review certificate, Certificate changed and Forget certificate, on the refusal panel.
 * Trust is never saved here: Trust and retry approves one native challenge for the certificate
 * shown, and only the fresh handshake that follows saves it. Phones require the administrator's
 * fingerprint. Only desktop permits an empty field to trust the presented certificate.
 */
export function CertificateReview({ account, rawError, onRetry, onCancelApproval }: CertificateReviewProps) {
  const { t, i18n } = useTranslation()
  const [review, setReview] = useState<Review | null>(null)
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [message, setMessage] = useState('')
  const submitted = useRef<string | null>(null)
  const activeChallenge = useRef<string | null>(null)
  const handedOff = useRef<string | null>(null)
  const { nativeXmppProxy: supported, shell } = platform()
  const fingerprintRequired = shell === 'mobile'

  useEffect(() => {
    if (!supported) return
    let live = true
    let challenge: string | null = null
    setReview(null)
    setOpen(false)
    setTyped('')
    setMessage('')
    getCertificateReview(account).then(found => {
      if (!live) return
      challenge = found?.challenge ?? null
      activeChallenge.current = challenge
      setReview(found)
    }, () => undefined)
    // Leaving, editing the address or a new attempt withdraws what was approved or pending.
    return () => {
      live = false
      activeChallenge.current = null
      if (challenge && challenge !== handedOff.current) void withdrawCertificateReview(account, challenge).catch(() => undefined)
    }
  }, [account, rawError, supported])

  if (!supported || !review) return null

  const date = (seconds: number) =>
    new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' }).format(new Date(seconds * 1000))
  const empty = typed.trim() === ''
  const matches = normalizeFingerprint(typed) === review.fingerprint
  const mismatch = !empty && !matches
  const fail = (error: unknown) => setMessage(t('login.certificate.failed', { error: String(error) }))

  const forget = async () => {
    try {
      await forgetTrustedCertificate(account)
      await withdrawCertificateReview(account, review.challenge)
      setReview(null)
      setOpen(false)
      setMessage(t('login.certificate.forgotten'))
    } catch (error) {
      fail(error)
    }
  }

  const cancel = () => {
    setOpen(false)
    setTyped('')
    if (!fingerprintRequired || submitted.current !== review.challenge) return
    activeChallenge.current = null
    setReview(null)
    onCancelApproval?.(review.challenge)
    void withdrawCertificateReview(account, review.challenge).catch(() => undefined)
  }

  const trust = async () => {
    try {
      if (fingerprintRequired && (!matches || submitted.current === review.challenge)) return
      if (fingerprintRequired) submitted.current = review.challenge
      try {
        await trustCertificate(account, review.challenge, empty ? review.fingerprint : typed)
      } catch (error) {
        submitted.current = null
        if (fingerprintRequired) void withdrawCertificateReview(account, review.challenge).catch(() => undefined)
        throw error
      }
      if (!fingerprintRequired) onRetry()
      else if (activeChallenge.current === review.challenge) {
        handedOff.current = review.challenge
        onRetry(review.challenge)
      } else void withdrawCertificateReview(account, review.challenge).catch(() => undefined)
    } catch (error) {
      fail(error)
    }
  }

  const changed = review.kind === 'changed'
  return (
    <div className="mt-2 space-y-2 border-t border-fluux-red/30 pt-2 text-fluux-text" data-testid="certificate-review" data-kind={review.kind}>
      {changed && (
        <>
          <p className="font-medium">{t('login.certificate.changedTitle')}</p>
          <dl className="space-y-1 text-xs">
            <div><dt className="text-fluux-muted">{t('login.certificate.trusted')}</dt>
              <dd className="font-mono" data-testid="certificate-saved-fingerprint"><CertificateFingerprint value={review.savedFingerprint ?? ''} /></dd></div>
            <div><dt className="text-fluux-muted">{t('login.certificate.sent')}</dt>
              <dd className="font-mono" data-testid="certificate-sent-fingerprint"><CertificateFingerprint value={review.fingerprint} /></dd></div>
          </dl>
          {!review.reviewable && <p className="text-xs">{t('login.certificate.notReviewable')}</p>}
        </>
      )}
      {!open && (
        <div className="flex flex-wrap gap-2">
          {review.reviewable && (
            <button type="button" data-testid="certificate-open" onClick={() => setOpen(true)}
              className="px-3 py-1.5 rounded-lg bg-fluux-brand text-fluux-text-on-accent text-sm">
              {t('login.certificate.review')}
            </button>
          )}
          {changed && (
            <button type="button" data-testid="certificate-forget" onClick={forget}
              className="px-3 py-1.5 rounded-lg border border-fluux-muted/40 text-sm">
              {t('login.certificate.forget')}
            </button>
          )}
        </div>
      )}
      {open && (
        <div className="space-y-2" role="group" aria-label={t('login.certificate.review')}>
          <p className="text-xs">{t(fingerprintRequired ? 'login.certificate.mobileIntro' : 'login.certificate.intro')}</p>
          <dl className="space-y-1 text-xs">
            <div><dt className="text-fluux-muted">{t('login.certificate.account')}</dt><dd className="break-all">{review.account}</dd></div>
            <div><dt className="text-fluux-muted">{t('login.certificate.domain')}</dt><dd className="break-all">{review.domain}</dd></div>
            <div><dt className="text-fluux-muted">{t('login.certificate.address')}</dt>
              <dd className="break-all">{review.host}:{review.port} · {t(`profile.tls.route_${review.route}`)}</dd></div>
            <div><dt className="text-fluux-muted">{t('login.certificate.validity', { from: date(review.notBefore), to: date(review.notAfter) })}</dt></div>
            <div><dt className="text-fluux-muted">{t('login.certificate.fingerprint')}</dt>
              <dd className="font-mono select-all" data-testid="certificate-fingerprint"><CertificateFingerprint value={review.fingerprint} /></dd></div>
          </dl>
          <label className="block text-xs">
            {t(fingerprintRequired ? 'login.certificate.administratorFingerprint' : 'login.certificate.paste')}
            <input type="text" dir="ltr" data-testid="certificate-typed" value={typed} onChange={event => {
              if (fingerprintRequired && submitted.current === review.challenge) cancel()
              else setTyped(event.target.value)
            }}
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
              aria-invalid={mismatch} aria-required={fingerprintRequired}
              className="mt-1 w-full rounded-lg border border-fluux-muted/30 bg-fluux-bg px-2 py-1.5 font-mono text-xs" />
          </label>
          {mismatch && <p role="alert" className="text-xs">{t('login.certificate.mismatch')}</p>}
          {!fingerprintRequired && <p className="text-xs">{t('login.certificate.risk')}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" autoFocus data-testid="certificate-cancel" onClick={cancel}
              className="px-3 py-1.5 rounded-lg bg-fluux-brand text-fluux-text-on-accent text-sm">
              {t('login.certificate.cancel')}
            </button>
            <button type="button" data-testid="certificate-trust" disabled={mismatch || (fingerprintRequired && !matches)} onClick={trust}
              className="px-3 py-1.5 rounded-lg border border-fluux-muted/40 text-sm disabled:opacity-50">
              {t('login.certificate.trust')}
            </button>
          </div>
        </div>
      )}
      {message && <p role="status" className="text-xs">{message}</p>}
    </div>
  )
}
