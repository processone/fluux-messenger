import { useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { SettingsSection } from '@/components/ui/SettingsSection'
import { Toggle } from '@/components/ui/Toggle'
import { readAndroidPushStatus, retryAndroidPush, setAndroidPushOptIn, subscribeAndroidPushStatus } from '@/platform/android/push'

export function AndroidNotificationsCard() {
  const { t } = useTranslation()
  const { provider, optedIn, phase } = useSyncExternalStore(subscribeAndroidPushStatus, readAndroidPushStatus)
  const [changing, setChanging] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!provider || phase === 'unavailable') return null

  const change = async (enabled: boolean) => {
    setChanging(true)
    setFailed(false)
    try { await setAndroidPushOptIn(enabled) } catch { setFailed(true) }
    finally { setChanging(false) }
  }
  const retry = async () => {
    setChanging(true)
    setFailed(false)
    try { await retryAndroidPush() } catch { setFailed(true) }
    finally { setChanging(false) }
  }
  const title = t('settings.closedAppPush.title')
  return (
    <SettingsSection title={title}>
      <div className="flex items-center justify-between gap-4 p-4 fluux-card">
        <div>
          <label htmlFor="android-closed-app-push" className="text-sm font-medium text-fluux-text">
            {t('settings.androidPush.label')}
          </label>
          <p role="status" className="text-xs text-fluux-muted">
            {t(`settings.androidPush.${failed ? 'failed' : phase}`, { provider })}
          </p>
          {optedIn && phase === 'permission' && (
            <button type="button" className="text-sm text-fluux-brand" disabled={changing} onClick={() => void change(true)}>
              {t('settings.requestPermission')}
            </button>
          )}
          {phase === 'failed' && (
            <button type="button" className="text-sm text-fluux-brand" disabled={changing} onClick={() => void retry()}>
              {t('settings.closedAppPush.retry')}
            </button>
          )}
        </div>
        <Toggle id="android-closed-app-push" checked={optedIn} disabled={changing || (!optedIn && phase === 'failed')} onChange={enabled => void change(enabled)} />
      </div>
    </SettingsSection>
  )
}
