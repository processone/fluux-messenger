import { Pin } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export function SidebarPinMarker({ grouped = false }: { grouped?: boolean }) {
  const { t } = useTranslation()
  return (
    <span className={`${grouped ? '' : 'ms-auto '}shrink-0 text-fluux-muted`} role="img" aria-label={t('pins.pinned')}>
      <Pin className="size-3" aria-hidden="true" />
    </span>
  )
}
