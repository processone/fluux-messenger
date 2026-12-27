import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldCheck, ShieldOff, AlertTriangle } from 'lucide-react'
import type { E2EEManager, PeerIdentity } from '@fluux/sdk'
import { OMEMO_ID } from '@/e2ee/omemoProtocolPreference'
import { ModalOverlay } from './ModalOverlay'

type OmemoFingerprintSource = Pick<E2EEManager, 'getOwnFingerprint'>

interface VerifyPeerDialogProps {
  peerIdentity?: PeerIdentity
  peerName: string
  peerFingerprint: string
  ownJid: string
  /** The local fingerprint may arrive after the dialog opens. */
  omemoFingerprintSource?: OmemoFingerprintSource | null
  alreadyVerified?: boolean
  onConfirm: (fingerprint: string) => void
  onCancel: () => void
  onRevoke?: () => void
}

/**
 * OMEMO compares the full fingerprint because other clients need not support
 * the OpenPGP short code. Trust belongs to a key, not a contact: a new key is
 * not verified and waits for a decision after a contact has been verified.
 */
export function VerifyPeerDialog({
  peerIdentity,
  peerName,
  peerFingerprint,
  ownJid,
  omemoFingerprintSource,
  alreadyVerified = false,
  onConfirm,
  onCancel,
  onRevoke,
}: VerifyPeerDialogProps) {
  const { t } = useTranslation()
  const deviceId = peerIdentity && 'deviceId' in peerIdentity && typeof peerIdentity.deviceId === 'number'
    ? peerIdentity.deviceId
    : null
  const version = peerIdentity?.version
  const deviceDetails = [
    version === 'omemo2' || version === 'legacy' ? t(`settings.encryption.omemoDevices.protocol.${version}`) : null,
    deviceId !== null ? t('settings.encryption.omemoDevices.deviceId', { id: deviceId }) : null,
  ].filter(Boolean).join(' · ')
  const [localOmemo, setLocalOmemo] = useState<{ source: OmemoFingerprintSource; jid: string; fingerprint: string | null } | null>(null)
  const displayedOwnFingerprint = localOmemo?.jid === ownJid && localOmemo.source === omemoFingerprintSource
    ? localOmemo.fingerprint
    : null

  useEffect(() => {
    if (!omemoFingerprintSource) return
    let cancelled = false
    // A failed local read leaves the independent peer comparison available.
    void omemoFingerprintSource.getOwnFingerprint(OMEMO_ID).catch(() => null).then((fingerprint) => {
      if (!cancelled) setLocalOmemo({ source: omemoFingerprintSource, jid: ownJid, fingerprint })
    })
    return () => { cancelled = true }
  }, [omemoFingerprintSource, ownJid])

  return (
    <ModalOverlay
      onClose={onCancel}
      width="max-w-md"
      panelClassName="flex flex-col overflow-hidden md:max-h-[calc(100vh-2rem)] max-md:mx-0 max-md:max-w-none max-md:h-[100dvh] max-md:rounded-none"
    >
      <div className="px-5 pt-5 pb-3">
        <h3 className="text-lg font-semibold text-fluux-text mb-1">
          {t('chat.verifyPeer.omemoTitle', { name: peerName })}
        </h3>
        {deviceDetails && <p className="text-xs text-fluux-muted mb-2">{deviceDetails}</p>}
        <p className="text-sm text-fluux-muted">{t('chat.verifyPeer.omemoBody', { name: peerName })}</p>
      </div>
      <div className="flex-1 overflow-y-auto min-h-0 px-5">
        {alreadyVerified && (
          <div className="flex gap-2 p-3 mb-4 rounded-lg bg-green-500/10 text-xs text-fluux-muted leading-snug">
            <ShieldCheck className="size-4 text-fluux-encryption flex-shrink-0 mt-0.5" />
            <p className="font-medium text-fluux-text">
              {t('chat.verifyPeer.alreadyVerifiedBanner', { name: peerName })}
            </p>
          </div>
        )}
        <div className="flex gap-2 p-3 mb-4 rounded-lg bg-yellow-500/10 text-xs text-fluux-muted leading-snug">
          <AlertTriangle className="size-4 text-fluux-yellow flex-shrink-0 mt-0.5" />
          <p className="font-medium text-fluux-text">{t('chat.verifyPeer.dialogWarning')}</p>
        </div>
        <div className="mb-4">
          <label className="block text-sm font-medium text-fluux-text mb-1">
            {t('chat.verifyPeer.peerFingerprintLabel', { name: peerName })}
          </label>
          <div className="rounded-lg border border-fluux-border bg-fluux-bg p-2 mb-3">
            <code dir="ltr" className="block text-xs font-mono text-fluux-text break-words leading-relaxed">
              {formatFingerprint(peerFingerprint)}
            </code>
          </div>
          {displayedOwnFingerprint && (
            <>
              <label className="block text-sm font-medium text-fluux-text mb-1">
                {t('chat.verifyPeer.ownFingerprintLabel')}
              </label>
              <div className="rounded-lg border border-fluux-border bg-fluux-bg p-2 mb-3">
                <code dir="ltr" className="block text-xs font-mono text-fluux-text break-words leading-relaxed">
                  {formatFingerprint(displayedOwnFingerprint)}
                </code>
              </div>
            </>
          )}
        </div>
      </div>
      <div className="px-5 pb-5 pt-3">
        <div className={`flex gap-2 ${alreadyVerified && onRevoke ? 'justify-between' : 'justify-end'}`}>
          {alreadyVerified && onRevoke && (
            <button
              type="button"
              onClick={onRevoke}
              className="flex items-center gap-1.5 px-4 py-2 text-sm text-fluux-error border border-fluux-red/50 hover:bg-fluux-red/10 rounded-lg transition-colors"
            >
              <ShieldOff className="size-3.5" />
              {t('chat.verifyPeer.revokeAction')}
            </button>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2 text-sm text-fluux-text bg-fluux-hover hover:bg-fluux-active rounded-lg transition-colors"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              onClick={() => onConfirm(peerFingerprint)}
              className="flex items-center gap-1.5 px-4 py-2 text-sm text-white bg-fluux-brand hover:opacity-90 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ShieldCheck className="size-3.5" />
              {t('chat.verifyPeer.confirmByFingerprint')}
            </button>
          </div>
        </div>
      </div>
    </ModalOverlay>
  )
}

// Keep the fingerprint grouping identical to SecurityTab's formatFingerprint.
function formatFingerprint(fp: string): string {
  return fp.match(/.{1,4}/g)?.join(' ') ?? fp
}
