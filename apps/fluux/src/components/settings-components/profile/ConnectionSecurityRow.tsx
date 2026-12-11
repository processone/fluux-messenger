import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight } from 'lucide-react'
import { useConnection, type TlsAlgorithm } from '@fluux/sdk'
import { ModalShell } from '@/components/ModalShell'
import { SettingsRow } from '@/components/ui/SettingsRow'
import { platform } from '@/platform'
import { TlsLevelHelp } from '@/components/TlsLevelHelp'

export function ConnectionSecurityRow() {
  const { t } = useTranslation()
  const { status, isConnected, connectionMethod, connectionSecurity } = useConnection()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const state = isConnected ? connectionSecurity?.status ?? 'unavailable'
    : status === 'connecting' || status === 'reconnecting' ? 'checking' : 'disconnected'
  const label = t(`profile.tls.${state}`)
  // A browser negotiates TLS itself and never tells Fluux which algorithms it chose, so the web
  // offers no security level and no details. It still says whether the connection is plain (ws)
  // or encrypted (wss), and when it is being checked, because those need no TLS reading.
  if (!platform().nativeXmppProxy) {
    const notice = state === 'plaintext' || state === 'checking' ? label
      : state === 'unknown' ? t('profile.tls.encrypted') : undefined
    return connectionMethod || notice ? (
      <SettingsRow label={t('profile.connection')} description={notice}>
        {connectionMethod && <span className="text-sm text-fluux-muted">{t(`profile.connectionMethod_${connectionMethod}`)}</span>}
      </SettingsRow>
    ) : null
  }
  const live = isConnected && connectionSecurity?.status !== 'disconnected' ? connectionSecurity : null
  const algorithm = (value: TlsAlgorithm | null) => value
    ? `${value.name} (0x${value.id.toString(16).padStart(4, '0').toUpperCase()})`
    : null
  const facts = (live ? [
    ['route', t('profile.tls.route'), t(`profile.tls.route_${live.route}`)],
    ['version', t('profile.tls.version'), algorithm(live.version)],
    ['suite', t('profile.tls.suite'), algorithm(live.suite)],
    ['group', t('profile.tls.group'), algorithm(live.group)],
    ['identity', t('profile.tls.identity'), live.identity === 'unknown' ? null : t(`profile.tls.identity_${live.identity}`)],
  ] as const : []).filter(([, , value]) => value !== null)

  return (
    <>
      <SettingsRow testId="connection-row" label={t('profile.connection')} description={label} onClick={event => {
        // WebKit pointer activation need not focus the button; the trap must capture this opener.
        event.currentTarget.focus({ preventScroll: true })
        setDetailsOpen(true)
      }}>
        <div className="flex items-center gap-2 text-sm text-fluux-muted">
          {connectionMethod && <span>{t(`profile.connectionMethod_${connectionMethod}`)}</span>}
          <ChevronRight className="size-4 rtl-mirror" aria-hidden />
        </div>
      </SettingsRow>
      <div className="px-4 py-1"><TlsLevelHelp /></div>
      {detailsOpen && (
        <ModalShell title={t('profile.tls.details')} dialogLabel={t('profile.tls.details')} onClose={() => setDetailsOpen(false)} width="max-w-lg" panelClassName="max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden" initialFocus="panel">
          <div role="region" aria-label={t('profile.tls.details')} tabIndex={0} className="min-h-0 px-4 py-4 space-y-4 overflow-y-auto">
            <p className="text-sm font-medium text-fluux-text" role="status">{label}</p>
            {facts.length > 0 && (
              <dl className="space-y-3 text-sm">
                {facts.map(([id, name, value]) => (
                  <div key={id} className="min-w-0">
                    <dt className="text-fluux-muted">{name}</dt>
                    <dd className="text-fluux-text break-all" data-testid={`tls-fact-${id}`}>{value}</dd>
                  </div>
                ))}
              </dl>
            )}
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
