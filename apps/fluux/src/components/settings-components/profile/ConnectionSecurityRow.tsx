import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight } from 'lucide-react'
import { useConnection, type TlsAlgorithm } from '@fluux/sdk'
import { ModalShell } from '@/components/ModalShell'
import { SettingsRow } from '@/components/ui/SettingsRow'

export function ConnectionSecurityRow() {
  const { t } = useTranslation()
  const { status, isConnected, connectionMethod, connectionSecurity } = useConnection()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const openerRef = useRef<HTMLButtonElement | null>(null)
  const restoreOpener = useCallback(() => {
    if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true })
  }, [])
  const live = isConnected && connectionSecurity?.status !== 'disconnected' ? connectionSecurity : null
  const state = isConnected ? connectionSecurity?.status ?? 'unavailable'
    : status === 'connecting' || status === 'reconnecting' ? 'checking' : 'disconnected'
  const label = t(`profile.tls.${state}`)
  const unavailable = t('profile.tls.unavailable')
  const algorithm = (value: TlsAlgorithm | null | undefined) => value
    ? `${value.name} (0x${value.id.toString(16).padStart(4, '0').toUpperCase()})`
    : unavailable
  const facts = [
    [t('profile.tls.route'), live ? t(`profile.tls.route_${live.route}`) : unavailable],
    [t('profile.tls.version'), algorithm(live?.version)],
    [t('profile.tls.suite'), algorithm(live?.suite)],
    [t('profile.tls.group'), algorithm(live?.group)],
    [t('profile.tls.identity'), live ? t(`profile.tls.identity_${live.identity}`) : unavailable],
  ]

  return (
    <>
      <SettingsRow label={t('profile.connection')} description={label} onClick={event => {
        // WebKit pointer activation need not focus the button; activeElement may be a different control.
        openerRef.current = event.currentTarget
        setDetailsOpen(true)
      }}>
        <div className="flex items-center gap-2 text-sm text-fluux-muted">
          {connectionMethod && <span>{t(`profile.connectionMethod_${connectionMethod}`)}</span>}
          <ChevronRight className="size-4 rtl-mirror" aria-hidden />
        </div>
      </SettingsRow>
      {detailsOpen && (
        <ModalShell title={t('profile.tls.details')} dialogLabel={t('profile.tls.details')} onClose={() => setDetailsOpen(false)} width="max-w-lg" panelClassName="max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden" initialFocus="panel" restoreFocus={restoreOpener}>
          <div role="region" aria-label={t('profile.tls.details')} tabIndex={0} className="min-h-0 px-4 py-4 space-y-4 overflow-y-auto">
            <p className="text-sm font-medium text-fluux-text" role="status">{label}</p>
            <dl className="space-y-3 text-sm">
              {facts.map(([name, value]) => (
                <div key={name} className="min-w-0">
                  <dt className="text-fluux-muted">{name}</dt>
                  <dd className="text-fluux-text break-all">{value}</dd>
                </div>
              ))}
            </dl>
            {live?.obsolete.map(warning => (
              <p key={`${warning.kind}-${warning.id}`} className="text-sm text-fluux-text break-words">
                {t(`profile.tls.${warning.reason}`)} · 0x{warning.id.toString(16).padStart(4, '0').toUpperCase()}
              </p>
            ))}
            {state === 'level3' && <p className="text-xs text-fluux-muted">{t('profile.tls.hybridNote')}</p>}
            <p className="text-xs text-fluux-muted">{t('profile.tls.reportingOnly')}</p>
          </div>
        </ModalShell>
      )}
    </>
  )
}
