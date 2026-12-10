import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { platform } from '@/platform'

function TlsLevelGlossary({ mobile }: { mobile: boolean }) {
  const { t } = useTranslation()
  return <>
    <p>{t('tlsHelp.scope')}</p>
    <p>{t(mobile ? 'tlsHelp.requirementsMobile' : 'tlsHelp.requirements')}</p>
    <dl className="space-y-3">
      {[1, 2, 3].map(level => <div key={level}>
        <dt className="font-medium text-fluux-text">{t('tlsHelp.level', { level })}</dt>
        <dd>{t(`tlsHelp.level${level}`)}</dd>
      </div>)}
    </dl>
    <p>{t('profile.tls.hybridNote')}</p>
  </>
}

export function TlsLevelHelp({ minimum = false }: { minimum?: boolean }) {
  const { t } = useTranslation()
  const contentId = useId()
  const [expanded, setExpanded] = useState(false)
  const { shell } = platform()
  if (shell === 'web') return null
  return <details onToggle={event => setExpanded(event.currentTarget.open)} className="min-w-0 text-sm text-fluux-muted">
    <summary role="button" aria-expanded={expanded} aria-controls={contentId} className="cursor-pointer rounded py-2 text-fluux-text">
      {t(minimum ? 'tlsHelp.minimumTitle' : 'tlsHelp.liveTitle')}
    </summary>
    <div id={contentId} className="space-y-3 break-words py-2">
      {minimum && <>
        <p>{t('tlsHelp.rule')}</p>
        <dl className="space-y-3">
          {[0, 1, 2, 3].map(level => <div key={level}>
            <dt className="font-medium text-fluux-text">{level === 0 ? t('connectionMinimum.none') : level === 3 ? t('connectionMinimum.only') : t('connectionMinimum.atLeast', { level })}</dt>
            <dd>{t(level === 0 ? 'tlsHelp.none' : `tlsHelp.accept${level}`)}</dd>
          </div>)}
        </dl>
        <p>{t('tlsHelp.availability')}</p>
      </>}
      <TlsLevelGlossary mobile={shell === 'mobile'} />
      {!minimum && <p>{t('tlsHelp.level0')}</p>}
    </div>
  </details>
}
