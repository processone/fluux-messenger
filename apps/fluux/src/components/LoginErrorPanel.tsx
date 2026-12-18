import { useTranslation } from 'react-i18next'
import { ShieldAlert, AlertTriangle } from 'lucide-react'
import { CertificateReview } from './CertificateReview'
import { extractTransportErrorClass, type ConnectionErrorKind, type DiscoveryFailure } from '@fluux/sdk'
import { minimumRefusal } from '@/utils/minimumRefusal'

interface LoginErrorPanelProps {
  kind: ConnectionErrorKind
  /** Raw SDK error string. Used for the cert sub-class and the fallback render. */
  rawError: string
  discoveryFailure?: DiscoveryFailure | null
  /** Bare address of the refused sign-in, with a way to retry it; both enable certificate review. */
  account?: string
  onRetry?: (certificateApproval?: string) => void
  onCancelApproval?: (challenge: string) => void
}

/** Map a cert sub-class (from `extractTransportErrorClass`) to its body i18n key. */
function certBodyKey(sub: string | null): string {
  switch (sub) {
    case 'certificate-expired':
      return 'expired'
    case 'certificate-name-mismatch':
      return 'nameMismatch'
    case 'certificate-untrusted':
      return 'untrusted'
    case 'certificate-changed':
      return 'changed'
    case 'certificate-retry-leaf':
      return 'retryLeaf'
    default:
      return 'generic'
  }
}

const plainBoxClass =
  'p-3 bg-fluux-red/20 border border-fluux-red/50 rounded-lg text-fluux-error text-sm'

export function LoginErrorPanel({ kind, rawError, discoveryFailure, account, onRetry, onCancelApproval }: LoginErrorPanelProps) {
  const { t } = useTranslation()

  const discoveryHint = discoveryFailure ? (
    <p className="mt-2 break-words">
      {t(discoveryFailure.transport === 'native-tcp' ? 'login.errors.discoveryFailedTcp' : 'login.errors.discoveryFailed', {
        domain: discoveryFailure.domain,
        target: discoveryFailure.target,
      })}
    </p>
  ) : null

  if (kind === 'auth' || kind === 'unknown') {
    return <div className={plainBoxClass}>{rawError}{discoveryHint}</div>
  }

  let title: string
  let body: string
  if (kind === 'connection-policy') {
    const refusal = minimumRefusal(rawError)
    title = t(`connectionMinimum.refusal.${refusal === 'storage' ? 'invalid' : refusal}.title`)
    body = t(refusal === 'storage' ? 'connectionMinimum.storageUnavailable' : `connectionMinimum.refusal.${refusal}.body`)
  } else if (kind === 'tls-certificate') {
    title = t('login.errors.tlsCertTitle')
    body = t(`login.errors.cert.${certBodyKey(extractTransportErrorClass(rawError))}`)
  } else if (kind === 'timeout') {
    title = t('login.errors.unreachableTitle')
    body = t('login.errors.timeoutBody')
  } else if (kind === 'connection-refused') {
    title = t('login.errors.unreachableTitle')
    body = t('login.errors.refusedBody')
  } else {
    // tls-other
    title = t('login.errors.tlsOtherTitle')
    body = t('login.errors.tlsOtherBody')
  }

  const Icon = kind === 'tls-certificate' ? ShieldAlert : AlertTriangle

  return (
    <div role="alert" className={`${plainBoxClass} flex gap-2`}>
      <Icon className="size-4 shrink-0 mt-0.5" aria-hidden="true" />
      <div className="space-y-1">
        <p className="font-medium">{title}</p>
        <p className="text-fluux-error/90">{body}</p>
        {kind === 'connection-policy' && <details className="break-words">
          <summary>{t('errorBoundary.technicalDetails')}</summary>
          <p>{rawError}</p>
        </details>}
        {discoveryHint}
        {kind === 'tls-certificate' && account && onRetry && ['certificate-untrusted', 'certificate-changed']
          .includes(extractTransportErrorClass(rawError) ?? '') && (
          <CertificateReview account={account} rawError={rawError} onRetry={onRetry} onCancelApproval={onCancelApproval} />
        )}
      </div>
    </div>
  )
}
