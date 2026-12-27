import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldCheck, ShieldOff, AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react'
import type { E2EEManager } from '@fluux/sdk'
import { LiveSasController } from '@/e2ee/liveSasController'
import { ModalOverlay } from './ModalOverlay'

interface LiveVerifyPeerDialogProps {
  manager: E2EEManager | null
  controller?: LiveSasController
  peerJid: string
  peerName: string
  peerFingerprint: string
  peerIdentityId: string
  ownFingerprint: string | null
  alreadyVerified?: boolean
  incomingFailed?: boolean
  onClose: (reason?: 'crossed' | 'not-started') => void
  onSaved: () => void
  onRevoke?: () => void
}

function formatFingerprint(value: string): string {
  return value.match(/.{1,4}/g)?.join(' ') ?? value
}

export function LiveVerifyPeerDialog({
  manager, controller: existing, peerJid, peerName, peerFingerprint, peerIdentityId,
  ownFingerprint, alreadyVerified, incomingFailed, onClose, onSaved, onRevoke,
}: LiveVerifyPeerDialogProps) {
  const { t } = useTranslation()
  const [controller] = useState(() => existing ?? (manager ? new LiveSasController(manager, peerJid, peerFingerprint) : null))
  const [state, setState] = useState(() => controller?.getState() ?? null)
  const [failed, setFailed] = useState(false)
  const [startRequested, setStartRequested] = useState(false)
  const [input, setInput] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [showFingerprints, setShowFingerprints] = useState(false)
  const [saving, setSaving] = useState(false)
  const lease = useRef<{ controller: LiveSasController | null } | null>(null)
  const started = useRef(false)

  useEffect(() => {
    const current = { controller }
    lease.current = current
    setState(controller?.getState() ?? null)
    const unsubscribe = controller?.subscribe(setState)
    if (!existing && controller && startRequested && !started.current) {
      started.current = true
      void controller.start().catch(() => setFailed(true))
    }
    return () => {
      unsubscribe?.()
      // Strict Mode immediately remounts effects; only the last lease owns cancellation.
      queueMicrotask(() => {
        if (lease.current === current || lease.current?.controller !== controller) controller?.close()
      })
    }
  }, [controller, existing, startRequested])

  const close = () => {
    controller?.close()
    onClose(!existing && !started.current ? 'not-started' : undefined)
  }
  const saveLive = async () => {
    if (!controller || saving) return
    setSaving(true)
    try {
      await controller.saveAuthenticated(input, confirmed)
      onSaved()
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  const saveFingerprint = async () => {
    if (!manager || !ownFingerprint || !peerIdentityId || saving) { setFailed(true); return }
    setSaving(true)
    controller?.close()
    try {
      await manager.setIdentityTrust('openpgp', peerJid, peerIdentityId, 'verified')
      onSaved()
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  const code = state?.phase === 'code' ? state.session?.code : undefined
  const crossed = state?.phase === 'ended' && state.session?.endReason === 'crossed'
  const incomplete = !controller || failed || incomingFailed || (state?.phase === 'ended' && !crossed)

  useEffect(() => { if (crossed) onClose('crossed') }, [crossed, onClose])
  useEffect(() => { if (incomplete) setShowFingerprints(true) }, [incomplete])

  return (
    <ModalOverlay
      onClose={close}
      dismissable={!saving}
      width="max-w-md"
      panelProps={{ role: 'dialog', 'aria-modal': true, 'aria-label': t('chat.verifyPeer.dialogTitle', { name: peerName }) }}
      panelClassName="flex flex-col overflow-hidden md:max-h-[calc(100vh-2rem)] max-md:mx-0 max-md:max-w-none max-md:h-[100dvh] max-md:rounded-none"
    >
      <div className="px-5 pt-5 pb-3">
        <h3 className="text-lg font-semibold text-fluux-text mb-1">
          {t('chat.verifyPeer.dialogTitle', { name: peerName })}
        </h3>
        {!existing && (!started.current || state?.phase === 'starting' || state?.phase === 'waiting') && !incomplete && (
          <p className="text-sm text-fluux-muted">{t('chat.verifyPeer.liveBody', { name: peerName })}</p>
        )}
      </div>
      <div className="flex-1 overflow-y-auto min-h-0 px-5">
        {alreadyVerified && (
          <div className="flex gap-2 p-3 mb-4 rounded-lg bg-green-500/10 text-xs text-fluux-muted leading-snug">
            <ShieldCheck className="size-4 text-fluux-encryption flex-shrink-0 mt-0.5" />
            <p className="font-medium text-fluux-text">{t('chat.verifyPeer.alreadyVerifiedBanner', { name: peerName })}</p>
          </div>
        )}
        <div className="flex gap-2 p-3 mb-4 rounded-lg bg-yellow-500/10 text-xs text-fluux-muted leading-snug">
          <AlertTriangle className="size-4 text-fluux-yellow flex-shrink-0 mt-0.5" />
          <p className="font-medium text-fluux-text">{t('chat.verifyPeer.dialogWarning')}</p>
        </div>
        {!existing && controller && !started.current && (
          <button type="button" onClick={() => setStartRequested(true)} className="px-4 py-2 text-sm text-white bg-fluux-brand rounded-lg">
            {t('chat.verifyPeer.startCheck')}
          </button>
        )}
        {(state?.phase === 'starting' || state?.phase === 'waiting') && (
          <p role="status" className="text-sm text-fluux-muted">{t('chat.verifyPeer.waiting', { name: peerName })}</p>
        )}
        {incomplete && <p role="alert" className="text-sm text-fluux-error">{t('chat.verifyPeer.notCompleted')}</p>}
        {code && !incomplete && (
          <>
            <label className="block text-sm font-medium text-fluux-text mb-1">{t('chat.verifyPeer.myCodeLabel', { name: peerName })}</label>
            <div className="rounded-lg border border-fluux-border bg-fluux-bg p-3 mb-1 text-center">
              <code className="text-2xl font-mono font-semibold tracking-widest">{code.mine}</code>
            </div>
            <p className="text-xs text-fluux-muted mb-4">{t('chat.verifyPeer.myCodeHelp')}</p>
            <label htmlFor="live-verify-code" className="block text-sm font-medium text-fluux-text mb-1">
              {t('chat.verifyPeer.theirCodeLabel', { name: peerName })}
            </label>
            <input
              id="live-verify-code"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              value={input}
              onChange={(event) => {
                const digits = event.target.value.replace(/\D/g, '').slice(0, 4)
                setInput(digits)
                if (digits.length === 4 && digits !== code.theirs) { controller?.close(); setFailed(true) }
              }}
              placeholder={t('chat.verifyPeer.theirCodePlaceholder')}
              className="w-full rounded-lg border border-fluux-border bg-fluux-bg p-3 text-center text-2xl font-mono tracking-widest"
            />
            <label className="flex gap-2 text-sm text-fluux-text mt-4">
              <input type="checkbox" disabled={input !== code.theirs} checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
              {t('chat.verifyPeer.theyConfirmed', { name: peerName })}
            </label>
          </>
        )}
        <button
          type="button"
          onClick={() => setShowFingerprints((value) => !value)}
          className="flex items-center gap-1 text-xs text-fluux-muted hover:text-fluux-text my-4"
        >
          {showFingerprints ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          {t(showFingerprints ? 'chat.verifyPeer.hideFullFingerprints' : 'chat.verifyPeer.showFullFingerprints')}
        </button>
        {showFingerprints && (
          <div className="mb-4">
            <p className="text-sm font-medium">{t('chat.verifyPeer.peerFingerprintLabel', { name: peerName })}</p>
            <div className="rounded-lg border border-fluux-border bg-fluux-bg p-2 mb-3">
              <code className="block break-all text-xs font-mono leading-relaxed">{formatFingerprint(peerFingerprint)}</code>
            </div>
            <p className="text-sm font-medium">{t('chat.verifyPeer.ownFingerprintLabel')}</p>
            <div className="rounded-lg border border-fluux-border bg-fluux-bg p-2 mb-3">
              <code className="block break-all text-xs font-mono leading-relaxed">
                {ownFingerprint ? formatFingerprint(ownFingerprint) : t('chat.verifyPeer.ownFingerprintUnavailable')}
              </code>
            </div>
            <button
              type="button"
              disabled={saving || !ownFingerprint || !peerIdentityId}
              onClick={() => void saveFingerprint()}
              className="w-full px-4 py-2 text-sm border border-fluux-border rounded-lg disabled:opacity-40"
            >
              {t('chat.verifyPeer.confirmByFingerprint')}
            </button>
          </div>
        )}
      </div>
      <div className="flex justify-between gap-2 px-5 pb-5 pt-3">
        {alreadyVerified && onRevoke && (
          <button
            type="button"
            disabled={saving}
            onClick={() => { controller?.close(); onRevoke() }}
            className="flex items-center gap-1 px-4 py-2 text-sm text-fluux-error border border-fluux-red/50 rounded-lg"
          >
            <ShieldOff className="size-3.5" />{t('chat.verifyPeer.revokeAction')}
          </button>
        )}
        <div className="flex gap-2 ms-auto">
          <button type="button" disabled={saving} onClick={close} className="px-4 py-2 text-sm bg-fluux-hover rounded-lg">
            {t('common.cancel')}
          </button>
          {code && (
            <button
              type="button"
              disabled={saving || !!incomplete || input !== code.theirs || !confirmed}
              onClick={() => void saveLive()}
              className="flex items-center gap-1.5 px-4 py-2 text-sm text-white bg-fluux-brand rounded-lg disabled:opacity-40"
            >
              <ShieldCheck className="size-3.5" />
              {t(alreadyVerified ? 'chat.verifyPeer.reconfirmAction' : 'chat.verifyPeer.confirmAction')}
            </button>
          )}
        </div>
      </div>
    </ModalOverlay>
  )
}
