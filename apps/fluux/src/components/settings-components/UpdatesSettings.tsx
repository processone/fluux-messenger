import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Download, RefreshCw, CheckCircle, Loader2 } from 'lucide-react'
import { useAutoUpdate } from '@/hooks'
import { ModalShell } from '@/components/ModalShell'
import { SettingsSection } from '@/components/ui/SettingsSection'

export function UpdatesSettings() {
  const { t } = useTranslation()
  const update = useAutoUpdate()
  const [confirmBeta, setConfirmBeta] = useState(false)
  const locked = update.downloading || update.downloaded || update.switching || !update.initialized

  return (
    <section className="w-full">
      <SettingsSection>
        <div className="space-y-3">
        {update.updaterEnabled && (
          <div className="p-4 fluux-card space-y-3">
            <label htmlFor="update-channel" className="block text-sm font-medium text-fluux-text">{t('update.channel')}</label>
            <select id="update-channel" value={update.channel} disabled={locked}
              className="rounded-md border border-fluux-border bg-fluux-bg px-3 py-2 text-sm text-fluux-text disabled:opacity-50"
              onChange={event => {
                if (event.target.value === 'beta') setConfirmBeta(true)
                else void update.setUpdateChannel('stable')
              }}>
              <option value="stable">Stable</option>
              <option value="beta">Beta</option>
            </select>
            {update.waitingForStable && <p role="status" className="text-sm text-fluux-muted">{t('update.waitingForStable')}</p>}
          </div>
        )}
        <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:justify-between p-4 fluux-card">
          <div className="flex min-w-0 items-center gap-3">
            {update.downloaded ? (
              <CheckCircle className="size-5 text-fluux-green" />
            ) : update.available ? (
              <Download className="size-5 text-fluux-brand" />
            ) : update.checking ? (
              <Loader2 className="size-5 text-fluux-muted animate-spin" />
            ) : (
              <CheckCircle className="size-5 text-fluux-green" />
            )}
            <div>
              <p className="text-sm font-medium text-fluux-text">
                {t('about.version', { version: update.installedVersion })}
              </p>
              <p className="text-xs text-fluux-muted">
                {update.downloaded && t('update.readyToInstall')}
                {update.available && !update.downloading && !update.downloaded && t('update.newVersionAvailable')}
                {update.downloading && t('update.downloading')}
                {update.checking && t('update.checking')}
                {update.noRelease && !update.checking && t('update.errorNoReleases')}
                {!update.available && !update.checking && !update.downloaded && !update.error && !update.waitingForStable && !update.noRelease && t('update.upToDate')}
              </p>
            </div>
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {update.available && (
              <span className="px-2 py-0.5 text-xs font-medium bg-fluux-brand/20 text-fluux-brand-on-tint rounded-full">
                {update.version}
              </span>
            )}
            {update.downloaded ? (
              <button
                type="button"
                onClick={update.relaunchApp}
                className="flex max-w-full items-center gap-1.5 px-3 py-1.5 text-sm text-fluux-text-on-accent
                           bg-fluux-brand hover:bg-fluux-brand/90 rounded-md transition-colors"
              >
                <RefreshCw className="size-4 shrink-0" />
                {t('update.restart')}
              </button>
            ) : update.available && !update.downloading ? (
              <button
                type="button"
                onClick={update.downloadAndInstall}
                className="flex max-w-full items-center gap-1.5 px-3 py-1.5 text-sm text-fluux-text-on-accent
                           bg-fluux-brand hover:bg-fluux-brand/90 rounded-md transition-colors"
              >
                <Download className="size-4 shrink-0" />
                {t('update.install')}
              </button>
            ) : update.downloading ? (
              <span className="text-sm text-fluux-muted">
                {Math.round(update.progress)}%
              </span>
            ) : !update.checking ? (
              <button
                type="button"
                onClick={update.checkForUpdate}
                className="flex max-w-full items-center gap-1.5 px-3 py-1.5 text-sm text-fluux-brand-on-tint hover:text-fluux-text
                           bg-fluux-brand/10 hover:bg-fluux-brand/20 rounded-md transition-colors"
              >
                <RefreshCw className="size-4 shrink-0" />
                {t('update.checkForUpdates')}
              </button>
            ) : null}
          </div>
        </div>

        {/* Download progress bar */}
        {update.downloading && (
          <div className="h-1.5 bg-fluux-bg rounded-full overflow-hidden">
            <div
              className="h-full bg-fluux-brand transition-all duration-300"
              style={{ width: `${update.progress}%` }}
            />
          </div>
        )}

        {/* Error message */}
        {update.error && (
          <p className="text-xs text-fluux-error">{t(update.error)}</p>
        )}
        </div>
      </SettingsSection>
      {confirmBeta && (
        <ModalShell title={t('update.chooseBeta')} onClose={() => setConfirmBeta(false)}>
          <div className="p-4 space-y-4">
            <p className="text-sm text-fluux-text">{t('update.betaWarning')}</p>
            <div className="flex gap-3 justify-end">
              <button type="button" className="px-3 py-2 text-fluux-muted" onClick={() => setConfirmBeta(false)}>{t('common.cancel')}</button>
              <button type="button" className="px-3 py-2 rounded-md bg-fluux-brand text-fluux-text-on-accent" onClick={() => {
                setConfirmBeta(false)
                void update.setUpdateChannel('beta')
              }}>{t('update.chooseBeta')}</button>
            </div>
          </div>
        </ModalShell>
      )}
    </section>
  )
}
