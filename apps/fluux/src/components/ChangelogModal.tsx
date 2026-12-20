import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import { Sparkles } from 'lucide-react'
import { ModalShell } from './ModalShell'
import { RegionErrorBoundary } from './RegionErrorBoundary'

const ChangelogContent = lazy(() => import('./ChangelogContent').then(m => ({ default: m.ChangelogContent })))

export function ChangelogModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const label = t('changelog.title')
  const title = (
    <span className="flex items-center gap-2">
      <Sparkles className="size-5 text-fluux-brand" />
      {label}
    </span>
  )

  // Keep the focus trap mounted while the chunk settles behind another dialog.
  return (
    <ModalShell title={title} dialogLabel={label} onClose={onClose} closeInTabOrder
      width="max-w-lg" panelClassName="max-h-[80vh] flex flex-col" initialFocus="panel">
      <RegionErrorBoundary region="changelog" fallback={(
        <div className="space-y-2 p-4 text-fluux-muted">
          <h3 className="font-semibold text-fluux-text">{t('errorBoundary.title')}</h3>
          <p>{t('errorBoundary.description')}</p>
        </div>
      )}>
        <Suspense fallback={null}>
          <ChangelogContent />
        </Suspense>
      </RegionErrorBoundary>
    </ModalShell>
  )
}
