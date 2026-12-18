import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useConnection } from '@fluux/sdk'
import { SettingsRow } from '@/components/ui/SettingsRow'
import { platform } from '@/platform'
import { CertificateFingerprint } from '@/components/CertificateFingerprint'
import { forgetTrustedCertificate, getTrustedCertificate, type TrustedCertificate } from '@/utils/certificateTrust'

/** Legacy pins are still certificate fingerprints, not server key fingerprints. */
export function TrustedCertificateRow() {
  const { t } = useTranslation()
  const { jid } = useConnection()
  const [saved, setSaved] = useState<TrustedCertificate | null>(null)
  const [error, setError] = useState('')
  const supported = platform().nativeXmppProxy

  useEffect(() => {
    if (!supported || !jid) return
    let live = true
    setSaved(null)
    getTrustedCertificate(jid).then(found => { if (live) setSaved(found) }, () => undefined)
    return () => { live = false }
  }, [supported, jid])

  if (!supported || !jid || !saved) return null
  const forget = async () => {
    try {
      await forgetTrustedCertificate(jid)
      setSaved(null)
    } catch (failure) {
      setError(t('login.certificate.failed', { error: String(failure) }))
    }
  }
  // The translation places the fingerprint; this marker is where its element goes.
  const keyPin = saved.pinKind === 'spki-sha256'
  const [before, after] = t(keyPin ? 'profile.trustedServerKeyDescription' : 'profile.trustedCertificateDescription', { domain: saved.domain, fingerprint: '\uFFFC' }).split('\uFFFC')
  return (
    <SettingsRow
      label={t(keyPin ? 'login.certificate.trustedKey' : 'profile.trustedCertificate')}
      description={error || <>{before}<CertificateFingerprint value={saved.fingerprint} />{after}</>}
      // The button drops below the text rather than squeezing a fingerprint into a few characters a line.
      className="flex-wrap [&>div:first-child]:basis-48 [&>div:first-child]:grow [&_p]:break-words"
    >
      <button type="button" data-testid="trusted-certificate-forget" onClick={forget}
        className="px-3 py-1.5 rounded-lg border border-fluux-muted/40 text-sm">
        {t(keyPin ? 'login.certificate.forgetKey' : 'login.certificate.forget')}
      </button>
    </SettingsRow>
  )
}
