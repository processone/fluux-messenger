import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '@/stores/settingsStore'
import { useGraphicsAccelerationStore } from '@/stores/graphicsAccelerationStore'
import { SettingsGroup } from '@/components/ui/SettingsGroup'
import { SettingsRow } from '@/components/ui/SettingsRow'
import { Toggle } from '@/components/ui/Toggle'
import { platform } from '@/platform'
import { GraphicsAccelerationSettings } from './GraphicsAccelerationSettings'

export function PerformanceSettings() {
  const { t } = useTranslation()
  const visualEffects = useSettingsStore((s) => s.visualEffects)
  const setVisualEffects = useSettingsStore((s) => s.setVisualEffects)
  const accelerated = useGraphicsAccelerationStore((s) => s.status?.accelerated ?? false)

  return (
    <section className="w-full space-y-4">
      <SettingsGroup>
        <SettingsRow
          label={t('settings.visualEffectsSection')}
          description={t('settings.performance.visualEffectsDescription')}
          htmlFor="visual-effects"
        >
          <Toggle
            id="visual-effects"
            checked={visualEffects === 'full'}
            onChange={(enabled) => setVisualEffects(enabled ? 'full' : 'reduced')}
          />
        </SettingsRow>
      </SettingsGroup>
      {platform().rendersWithoutGpu && !accelerated && (
        <p className="px-4 text-xs text-fluux-muted">{t('settings.performance.softwareRenderingNote')}</p>
      )}
      <GraphicsAccelerationSettings />
    </section>
  )
}
