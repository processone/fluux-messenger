import { useLayoutEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import { SettingsGroup } from '@/components/ui/SettingsGroup'
import { SettingsRow } from '@/components/ui/SettingsRow'
import { Toggle } from '@/components/ui/Toggle'
import {
  keepGraphicsAcceleration,
  restartForGraphicsAcceleration,
  setGraphicsAcceleration,
  useGraphicsAccelerationStore,
} from '@/stores/graphicsAccelerationStore'

/** Renders nothing where the setting does not exist: only Linux desktops report a status. */
export function GraphicsAccelerationSettings() {
  const { t } = useTranslation()
  const status = useGraphicsAccelerationStore((s) => s.status)
  const saveFailed = useGraphicsAccelerationStore((s) => s.saveFailed)

  // Before the first paint, so that the banner does not flash over the row.
  useLayoutEffect(() => {
    useGraphicsAccelerationStore.setState({ shownInSettings: true })
    return () => useGraphicsAccelerationStore.setState({ shownInSettings: false })
  }, [])

  if (!status) return null

  const trialDescription = status.automatic
    ? `${t('settings.graphicsAcceleration.trialAutomatic')} ${t('settings.graphicsAcceleration.trialDescription')}`
    : t('settings.graphicsAcceleration.trialDescription')

  return (
    <div className="space-y-2">
      <SettingsGroup>
        <SettingsRow
          label={t('settings.graphicsAcceleration.label')}
          description={t('settings.graphicsAcceleration.description')}
          htmlFor="graphics-acceleration"
        >
          <Toggle
            id="graphics-acceleration"
            checked={status.enabled}
            onChange={(enabled) => void setGraphicsAcceleration(enabled)}
          />
        </SettingsRow>
        {status.trial && (
          <SettingsRow
            label={t('settings.graphicsAcceleration.trialTitle')}
            description={trialDescription}
          >
            <button
              type="button"
              onClick={() => void keepGraphicsAcceleration()}
              className="px-3 py-1.5 text-sm text-fluux-text-on-accent bg-fluux-brand hover:bg-fluux-brand/90 rounded-md transition-colors"
            >
              {t('settings.graphicsAcceleration.keep')}
            </button>
          </SettingsRow>
        )}
        {status.restartNeeded && (
          <SettingsRow label={t('settings.graphicsAcceleration.restartNeeded')}>
            <button
              type="button"
              onClick={() => void restartForGraphicsAcceleration()}
              className="flex max-w-full items-center gap-1.5 px-3 py-1.5 text-sm text-fluux-text-on-accent
                         bg-fluux-brand hover:bg-fluux-brand/90 rounded-md transition-colors"
            >
              <RefreshCw className="size-4 shrink-0" aria-hidden="true" />
              {t('update.restart')}
            </button>
          </SettingsRow>
        )}
      </SettingsGroup>
      <div role="status" className="space-y-1 px-4 text-xs text-fluux-muted">
        {status.decidedBy && (
          <p>{t('settings.graphicsAcceleration.decidedBy', { variable: status.decidedBy })}</p>
        )}
        {status.fellBack && !status.enabled && <p>{t('settings.graphicsAcceleration.fellBack')}</p>}
        {saveFailed && <p className="text-fluux-error">{t('settings.graphicsAcceleration.saveFailed')}</p>}
      </div>
    </div>
  )
}
