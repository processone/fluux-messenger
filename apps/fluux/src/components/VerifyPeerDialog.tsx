import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldCheck, ShieldOff, AlertTriangle, Check, ChevronDown, ChevronRight } from 'lucide-react'
import { deriveSas, splitSas, type E2EEManager, type PeerIdentity } from '@fluux/sdk'
import { OMEMO_ID } from '@/e2ee/omemoProtocolPreference'
import { ModalOverlay } from './ModalOverlay'

type OmemoFingerprintSource = Pick<E2EEManager, 'getOwnFingerprint'>

interface VerifyPeerDialogProps {
  protocolId: string
  peerIdentity?: PeerIdentity
  /** Display name of the peer (the "Are you talking to {name}?" subject). */
  peerName: string
  /** Bare JID of the peer — used to assign each side its half of the SAS. */
  peerJid: string
  /** Hex fingerprint of the peer's public key, no separators. */
  peerFingerprint: string
  /** Bare or full JID of the local account — used to assign our half of
   *  the SAS. The resource is stripped internally so either form works. */
  ownJid: string
  /** The local OpenPGP fingerprint used to derive the short code, if available. */
  ownFingerprint: string | null
  /** The local OMEMO fingerprint is optional and may arrive after the dialog opens. */
  omemoFingerprintSource?: OmemoFingerprintSource | null
  /** Shows the existing verification and changes the OpenPGP short-code button to "re-verify". */
  alreadyVerified?: boolean
  /** Called with `peerFingerprint` when the user confirms the match
   *  (via either the SAS input or the manual fingerprint comparison). */
  onConfirm: (fingerprint: string) => void
  onCancel: () => void
  /** Called when the user explicitly removes the existing verification.
   *  Only shown when `alreadyVerified` is true. */
  onRevoke?: () => void
}

/**
 * OMEMO uses the full device fingerprint: another OMEMO client need not
 * implement Fluux's four-digit OpenPGP comparison. OpenPGP keeps that code
 * as its primary path and offers full fingerprints for cross-client use.
 *
 * Either path records `verified` for that one identity, through the SDK. The
 * decision belongs to the key, not the contact: a key the contact adds later
 * is not verified, and while the contact has a verified key it receives no
 * messages until the user approves it.
 */
export function VerifyPeerDialog({
  protocolId,
  peerIdentity,
  peerName,
  peerJid,
  peerFingerprint,
  ownJid,
  ownFingerprint,
  omemoFingerprintSource,
  alreadyVerified = false,
  onConfirm,
  onCancel,
  onRevoke,
}: VerifyPeerDialogProps) {
  const { t } = useTranslation()
  const isOmemo = protocolId === OMEMO_ID
  const deviceId = peerIdentity && 'deviceId' in peerIdentity && typeof peerIdentity.deviceId === 'number'
    ? peerIdentity.deviceId
    : null
  const version = peerIdentity?.version
  const deviceDetails = isOmemo ? [
    version === 'omemo2' || version === 'legacy' ? t(`settings.encryption.omemoDevices.protocol.${version}`) : null,
    deviceId !== null ? t('settings.encryption.omemoDevices.deviceId', { id: deviceId }) : null,
  ].filter(Boolean).join(' · ') : ''
  const fingerprintWrap = isOmemo ? 'break-words' : 'break-all'
  const [sas, setSas] = useState<{ mine: string; theirs: string } | null>(null)
  const [input, setInput] = useState('')
  const [showFingerprints, setShowFingerprints] = useState(false)
  const [localOmemo, setLocalOmemo] = useState<{ source: OmemoFingerprintSource; jid: string; fingerprint: string | null } | null>(null)
  const displayedOwnFingerprint = isOmemo
    ? (localOmemo?.jid === ownJid && localOmemo.source === omemoFingerprintSource ? localOmemo.fingerprint : null)
    : ownFingerprint

  useEffect(() => {
    if (!isOmemo || !omemoFingerprintSource) return
    let cancelled = false
    // A failed local read leaves the independent peer comparison available.
    void omemoFingerprintSource.getOwnFingerprint(OMEMO_ID).catch(() => null).then((fingerprint) => {
      if (!cancelled) setLocalOmemo({ source: omemoFingerprintSource, jid: ownJid, fingerprint })
    })
    return () => { cancelled = true }
  }, [isOmemo, omemoFingerprintSource, ownJid])

  // Derive the SAS once both fingerprints are available. Cleared if the
  // dialog re-mounts with a different peer (cancellation guard against
  // a late promise resolving for the previous peer's keys).
  useEffect(() => {
    if (isOmemo || !ownFingerprint) {
      setSas(null)
      return
    }
    let cancelled = false
    void deriveSas(peerFingerprint, ownFingerprint).then((full) => {
      if (cancelled) return
      setSas(splitSas(ownJid, peerJid, full))
    })
    return () => {
      cancelled = true
    }
  }, [isOmemo, peerFingerprint, ownFingerprint, ownJid, peerJid])

  const inputMatches = useMemo(
    () => sas !== null && input.length === 4 && input === sas.theirs,
    [sas, input],
  )
  const inputMismatch = sas !== null && input.length === 4 && input !== sas.theirs

  return (
    <ModalOverlay
      onClose={onCancel}
      width="max-w-md"
      panelClassName="flex flex-col overflow-hidden md:max-h-[calc(100vh-2rem)] max-md:mx-0 max-md:max-w-none max-md:h-[100dvh] max-md:rounded-none"
    >
        <div className="px-5 pt-5 pb-3">
          <h3 className="text-lg font-semibold text-fluux-text mb-1">
            {t(isOmemo ? 'chat.verifyPeer.omemoTitle' : 'chat.verifyPeer.dialogTitle', { name: peerName })}
          </h3>
          {deviceDetails && <p className="text-xs text-fluux-muted mb-2">{deviceDetails}</p>}
          <p className="text-sm text-fluux-muted">
            {t(isOmemo ? 'chat.verifyPeer.omemoBody' : 'chat.verifyPeer.dialogBody', { name: peerName })}
          </p>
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
          <p className="font-medium text-fluux-text">
            {t('chat.verifyPeer.dialogWarning')}
          </p>
        </div>

        {!isOmemo && (sas ? (
          <>
            <label className="block text-sm font-medium text-fluux-text mb-1">
              {t('chat.verifyPeer.myCodeLabel', { name: peerName })}
            </label>
            <div className="rounded-lg border border-fluux-border bg-fluux-bg p-3 mb-1 text-center">
              <code className="text-2xl font-mono font-semibold text-fluux-text tracking-widest">
                {sas.mine}
              </code>
            </div>
            <p className="text-xs text-fluux-muted mb-4">
              {t('chat.verifyPeer.myCodeHelp')}
            </p>

            <label htmlFor="verify-peer-sas-input" className="block text-sm font-medium text-fluux-text mb-1">
              {t('chat.verifyPeer.theirCodeLabel', { name: peerName })}
            </label>
            <div className="relative mb-1">
              <input
                id="verify-peer-sas-input"
                type="text"
                inputMode="numeric"
                pattern="\d{4}"
                maxLength={4}
                autoComplete="off"
                autoFocus
                value={input}
                onChange={(e) => setInput(e.target.value.replace(/\D/g, '').slice(0, 4))}
                placeholder={t('chat.verifyPeer.theirCodePlaceholder')}
                aria-invalid={inputMismatch}
                className={`w-full rounded-lg border bg-fluux-bg p-3 text-center text-2xl font-mono font-semibold tracking-widest text-fluux-text placeholder:text-fluux-muted/50 placeholder:font-normal ${
                  inputMatches
                    ? 'border-green-500/60'
                    : inputMismatch
                      ? 'border-fluux-red'
                      : 'border-fluux-hover'
                }`}
              />
              {inputMatches && (
                <Check className="absolute right-3 top-1/2 -translate-y-1/2 size-5 text-green-600 dark:text-green-400" />
              )}
            </div>
            {inputMismatch ? (
              <p className="text-xs text-fluux-error mb-4">
                {t('chat.verifyPeer.theirCodeMismatch', { name: peerName })}
              </p>
            ) : (
              <div className="mb-4" />
            )}
          </>
        ) : (
          <div className="rounded-lg border border-fluux-border bg-fluux-bg p-3 mb-4">
            <p className="text-xs text-fluux-muted italic">
              {t('chat.verifyPeer.codeUnavailable')}
            </p>
          </div>
        ))}

        {!isOmemo && <button
          type="button"
          onClick={() => setShowFingerprints((v) => !v)}
          className="flex items-center gap-1 text-xs text-fluux-muted hover:text-fluux-text mb-2"
        >
          {showFingerprints ? (
            <ChevronDown className="size-3.5" />
          ) : (
            <ChevronRight className="size-3.5" />
          )}
          {t(showFingerprints ? 'chat.verifyPeer.hideFullFingerprints' : 'chat.verifyPeer.showFullFingerprints')}
        </button>}

        {(isOmemo || showFingerprints) && (
          <div className="mb-4">
            <label className="block text-sm font-medium text-fluux-text mb-1">
              {t('chat.verifyPeer.peerFingerprintLabel', { name: peerName })}
            </label>
            <div className="rounded-lg border border-fluux-border bg-fluux-bg p-2 mb-3">
              <code dir={isOmemo ? 'ltr' : undefined} className={`block text-xs font-mono text-fluux-text ${fingerprintWrap} leading-relaxed`}>
                {formatFingerprint(peerFingerprint)}
              </code>
            </div>

            {(!isOmemo || displayedOwnFingerprint) && (
              <>
                <label className="block text-sm font-medium text-fluux-text mb-1">
                  {t('chat.verifyPeer.ownFingerprintLabel')}
                </label>
                <div className="rounded-lg border border-fluux-border bg-fluux-bg p-2 mb-3">
                  {displayedOwnFingerprint ? (
                    <code dir={isOmemo ? 'ltr' : undefined} className={`block text-xs font-mono text-fluux-text ${fingerprintWrap} leading-relaxed`}>
                      {formatFingerprint(displayedOwnFingerprint)}
                    </code>
                  ) : (
                    <p className="text-xs text-fluux-muted italic">
                      {t('chat.verifyPeer.ownFingerprintUnavailable')}
                    </p>
                  )}
                </div>
              </>
            )}

            {!isOmemo && (
              <button
                type="button"
                onClick={() => onConfirm(peerFingerprint)}
                className="w-full flex items-center justify-center gap-1.5 px-4 py-2 text-sm text-fluux-text border border-fluux-border hover:bg-fluux-hover rounded-lg transition-colors"
              >
                <ShieldCheck className="size-3.5" />
                {t('chat.verifyPeer.confirmByFingerprint')}
              </button>
            )}
          </div>
        )}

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
                disabled={!isOmemo && !inputMatches}
                className="flex items-center gap-1.5 px-4 py-2 text-sm text-white bg-fluux-brand hover:opacity-90 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ShieldCheck className="size-3.5" />
                {t(isOmemo ? 'chat.verifyPeer.confirmByFingerprint' : alreadyVerified ? 'chat.verifyPeer.reconfirmAction' : 'chat.verifyPeer.confirmAction')}
              </button>
            </div>
          </div>
        </div>
    </ModalOverlay>
  )
}

/**
 * Group a hex fingerprint into space-separated blocks of 4 for display.
 * Mirrors the formatter in `EncryptionSettings.tsx` so the fingerprint
 * reads identically wherever it appears in the UI.
 */
function formatFingerprint(fp: string): string {
  return fp.match(/.{1,4}/g)?.join(' ') ?? fp
}
