import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MonitorCog, X } from 'lucide-react'
import {
  initializeGraphicsAcceleration,
  keepGraphicsAcceleration,
  restartForGraphicsAcceleration,
  setGraphicsAcceleration,
  useGraphicsAccelerationStore,
} from '@/stores/graphicsAccelerationStore'

const focusRing = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fluux-brand'

/**
 * Asks whether a first accelerated start works, and says when one did not. That
 * start may be Fluux's own choice, which the banner then explains.
 *
 * Only the user can tell that the window is visible, so leaving the question
 * unanswered counts as no: the native side turns acceleration off at the next
 * start. It sits beside the app, not in it, to show on the login screen too,
 * and gives way to the settings row while that is on screen.
 */
export function GraphicsAccelerationBanner() {
  const { t } = useTranslation()
  const status = useGraphicsAccelerationStore((s) => s.status)
  const saveFailed = useGraphicsAccelerationStore((s) => s.saveFailed)
  const shownInSettings = useGraphicsAccelerationStore((s) => s.shownInSettings)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => { void initializeGraphicsAcceleration() }, [])

  const trial = status?.trial ?? false
  const fellBack = status !== null && status.fellBack && !status.enabled
  if (dismissed || shownInSettings || !(trial || fellBack)) return null

  const turnOff = async () => {
    if (await setGraphicsAcceleration(false)) await restartForGraphicsAcceleration()
  }

  return (
    <div
      className="pointer-events-none fixed inset-x-0 z-[9000] flex justify-center px-4"
      style={{ top: 'calc(var(--fluux-window-titlebar-height, 0px) + 0.75rem)' }}
    >
      <div
        role="status"
        className="fluux-popover pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-lg p-3"
      >
        <MonitorCog className="mt-0.5 size-4 shrink-0 text-fluux-muted" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          {trial ? (
            <>
              <p className="text-sm font-medium text-fluux-text">{t('settings.graphicsAcceleration.trialTitle')}</p>
              {status?.automatic && (
                <p className="mt-0.5 text-xs text-fluux-muted">{t('settings.graphicsAcceleration.trialAutomatic')}</p>
              )}
              <p className="mt-0.5 text-xs text-fluux-muted">{t('settings.graphicsAcceleration.trialDescription')}</p>
              {saveFailed && (
                <p className="mt-1 text-xs text-fluux-error">{t('settings.graphicsAcceleration.saveFailed')}</p>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void keepGraphicsAcceleration()}
                  className={`rounded-md bg-fluux-brand px-3 py-1.5 text-xs font-medium text-fluux-text-on-accent hover:bg-fluux-brand/80 ${focusRing}`}
                >
                  {t('settings.graphicsAcceleration.keep')}
                </button>
                <button
                  type="button"
                  onClick={() => void turnOff()}
                  className={`rounded-md bg-fluux-hover px-3 py-1.5 text-xs font-medium text-fluux-text ${focusRing}`}
                >
                  {t('settings.graphicsAcceleration.turnOff')}
                </button>
              </div>
            </>
          ) : (
            <p className="text-sm text-fluux-text">{t('settings.graphicsAcceleration.fellBack')}</p>
          )}
        </div>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label={t('common.dismiss')}
          className={`shrink-0 rounded-md p-1 text-fluux-muted hover:bg-fluux-hover hover:text-fluux-text ${focusRing}`}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
