import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { ShieldAlert } from 'lucide-react'
import { useXMPPContext } from '@fluux/sdk'
import { getOpenPGPTrustView, subscribeOpenPGPTrustView, useTrustStateVerdict } from '@/e2ee/openpgpTrustView'
import { useToastStore } from '@/stores/toastStore'

type RecoverablePlugin = {
  resealTrustState?: () => Promise<void>
}

type Step = 'alert' | 'guide' | 'confirm'

export function TrustStateCompromisedBanner() {
  const { t } = useTranslation()
  const { client } = useXMPPContext()
  const navigate = useNavigate()
  const verdict = useTrustStateVerdict()
  const { status, details } = verdict
  const [step, setStep] = useState<Step>('alert')
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [technicalOpen, setTechnicalOpen] = useState(false)
  const addToast = useToastStore((s) => s.addToast)
  const headingRef = useRef<HTMLHeadingElement>(null)

  // The plugin keeps the same verdict object when a trust change leaves the
  // status and details as they were, for instance a migration that finished
  // meanwhile. Any change it reports, or another plugin registering, means what
  // the person reviewed may no longer be what is stored: start the review again.
  // An error from a save in progress is kept, so the person still reads why.
  useEffect(
    () =>
      subscribeOpenPGPTrustView(() => {
        setStep('alert')
        setAcknowledged(false)
      }),
    [],
  )

  const previousStep = useRef<Step>('alert')
  useEffect(() => {
    // Back and Keep warning unmount the focused button; keep focus in the panel.
    if (step !== 'alert' || previousStep.current !== 'alert') headingRef.current?.focus()
    previousStep.current = step
  }, [step])

  const openConfirmation = () => {
    setAcknowledged(false)
    setError(null)
    setStep('confirm')
  }

  const handleSave = useCallback(async () => {
    if (busy || !acknowledged) return
    const plugin = client.e2ee?.getPlugin('openpgp') as RecoverablePlugin | null
    if (!plugin?.resealTrustState) {
      setError(
        t(
          'settings.encryption.trustStateCompromised.unavailable',
          "OpenPGP can't save decisions right now. Restart Fluux and try again. Your warning stays in place.",
        ),
      )
      return
    }
    setBusy(true)
    setError(null)
    try {
      await plugin.resealTrustState()
      // The plugin returns without sealing when it has no usable own key or
      // the account changed during the save. It throws, rather than returns,
      // when the state checked after moving older data is still compromised.
      if (getOpenPGPTrustView()?.getTrustState().status === 'sealed') {
        addToast(
          'success',
          t('settings.encryption.trustStateCompromised.saved', 'Current decisions saved as the new trusted record.'),
        )
      } else {
        setAcknowledged(false)
        setError(
          t(
            'settings.encryption.trustStateCompromised.notSaved',
            "Fluux didn't accept the current decisions, so the warning stays. Review your contacts' keys again and retry.",
          ),
        )
      }
    } catch (err) {
      // A refusal may mean the state changed since it was reviewed.
      setAcknowledged(false)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [client, busy, acknowledged, addToast, t])

  if (status !== 'compromised') return null

  const button = 'rounded px-3 py-1 text-xs font-medium disabled:opacity-50'
  const secondary = `${button} border border-red-300 text-fluux-error hover:bg-red-100 dark:border-red-800 dark:hover:bg-red-950`
  const primary = `${button} bg-red-600 text-white hover:bg-red-700`

  return (
    <div className="rounded-lg border border-red-300 bg-red-50 p-4 dark:border-red-800 dark:bg-red-950/30">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-fluux-error" />
        <div className="min-w-0 flex-1 space-y-2">
          {step === 'alert' && (
            <>
              <h3 ref={headingRef} tabIndex={-1} className="text-sm font-medium text-fluux-error">
                {t('settings.encryption.trustStateCompromised.alertTitle', 'Check your OpenPGP trust decisions')}
              </h3>
              <p className="text-xs text-fluux-error">
                {t(
                  'settings.encryption.trustStateCompromised.alertBody',
                  "Fluux couldn't confirm that the key decisions on this device match the last trusted record. This warning doesn't identify a contact or prove that anyone changed your data.",
                )}
              </p>
              {error && (
                <p role="alert" className="text-xs font-medium text-fluux-error">
                  {error}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button type="button" className={primary} onClick={() => setStep('guide')}>
                  {t('settings.encryption.trustStateCompromised.showHow', 'Show me how to check')}
                </button>
                {details && details.length > 0 && (
                  <button
                    type="button"
                    className="text-xs text-fluux-error underline"
                    aria-expanded={technicalOpen}
                    aria-controls="trust-state-technical-details"
                    onClick={() => setTechnicalOpen(!technicalOpen)}
                  >
                    {t('settings.encryption.trustStateCompromised.technicalDetails', 'Technical details')}
                  </button>
                )}
              </div>
              {technicalOpen && details && details.length > 0 && (
                <ul id="trust-state-technical-details" className="list-disc pl-4 text-xs text-fluux-error">
                  {details.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              )}
            </>
          )}

          {step === 'guide' && (
            <>
              <h3 ref={headingRef} tabIndex={-1} className="text-sm font-medium text-fluux-error">
                {t('settings.encryption.trustStateCompromised.guideTitle', 'How to check your contacts’ keys')}
              </h3>
              <ol className="list-decimal space-y-1 pl-4 text-xs text-fluux-error">
                <li>
                  {t(
                    'settings.encryption.trustStateCompromised.guideStep1',
                    "Open a contact's profile and find the OpenPGP fingerprint under Security details.",
                  )}
                </li>
                <li>
                  {t(
                    'settings.encryption.trustStateCompromised.guideStep2',
                    'Compare the full fingerprint in person or over a call to a number you already trust. Mark the key verified only if it matches.',
                  )}
                </li>
                <li>
                  {t(
                    'settings.encryption.trustStateCompromised.guideStep3',
                    'As a precaution, close other Fluux sessions, then return to Settings → Encryption → OpenPGP.',
                  )}
                </li>
              </ol>
              <p className="text-xs text-fluux-error">
                {t(
                  'settings.encryption.trustStateCompromised.guideCaution',
                  "If a key doesn't match, you can't confirm a fingerprint, or a decision is unexplained, leave the warning in place.",
                )}
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <button type="button" className={secondary} onClick={() => navigate('/contacts')}>
                  {t('settings.encryption.trustStateCompromised.openContacts', 'Open Contacts')}
                </button>
                <button type="button" className={primary} onClick={openConfirmation}>
                  {t('settings.encryption.trustStateCompromised.continueToConfirmation', 'Continue to confirmation')}
                </button>
                <button type="button" className={secondary} onClick={() => setStep('alert')}>
                  {t('common.back', 'Back')}
                </button>
              </div>
            </>
          )}

          {step === 'confirm' && (
            <>
              <h3 ref={headingRef} tabIndex={-1} className="text-sm font-medium text-fluux-error">
                {t('settings.encryption.trustStateCompromised.confirmTitle', 'Use this device’s decisions as the new reference?')}
              </h3>
              <p className="text-xs text-fluux-error">
                {t(
                  'settings.encryption.trustStateCompromised.confirmBody',
                  "Saving accepts the current decisions as the new trusted record. It doesn't verify any contact's keys, and it includes any unauthorized changes that are present.",
                )}
              </p>
              <label className="flex items-start gap-2 text-xs text-fluux-error">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={acknowledged}
                  disabled={busy}
                  onChange={(e) => setAcknowledged(e.target.checked)}
                />
                <span>
                  {t(
                    'settings.encryption.trustStateCompromised.acknowledge',
                    "I've reviewed the decisions and any unexpected fingerprints",
                  )}
                </span>
              </label>
              {error && (
                <p role="alert" className="text-xs font-medium text-fluux-error">
                  {error}
                </p>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                <button type="button" className={secondary} disabled={busy} onClick={() => setStep('alert')}>
                  {t('settings.encryption.trustStateCompromised.keepWarning', 'Keep warning')}
                </button>
                <button type="button" className={primary} disabled={!acknowledged || busy} onClick={handleSave}>
                  {busy
                    ? t('common.loading', 'Loading…')
                    : t('settings.encryption.trustStateCompromised.saveDecisions', 'Save current decisions')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
