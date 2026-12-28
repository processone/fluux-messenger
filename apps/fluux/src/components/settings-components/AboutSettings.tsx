import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, Copy, Check, ExternalLink, Keyboard, Sparkles } from 'lucide-react'
import { Tooltip } from '@/components/Tooltip'
import { SettingsGroup } from '@/components/ui/SettingsGroup'
import { SettingsRow } from '@/components/ui/SettingsRow'
import { PRIVACY_POLICY_URL, PRIVACY_POLICY_URL_FR, REPORT_ISSUE_URL } from '@/constants/ui'
import { useIsMobileWeb } from '@/hooks/useIsMobileWeb'
import { useModalStore } from '@/stores/modalStore'
import { useAutoUpdate } from '@/hooks/useAutoUpdate'

export function AboutSettings() {
  const { t, i18n } = useTranslation()
  const update = useAutoUpdate()
  const version = update.updaterEnabled ? update.installedVersion : __APP_VERSION__
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const isMobile = useIsMobileWeb()
  const openModal = useModalStore((s) => s.open)

  useEffect(() => () => clearTimeout(copyTimer.current), [])

  const copyVersionInfo = async () => {
    const info = `Fluux Messenger ${version}\nCommit: ${__GIT_COMMIT__}`
    try {
      await navigator.clipboard.writeText(info)
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy:', err)
    }
  }

  return (
    <section className="space-y-4">
      <div className="fluux-card p-6 text-center select-text">
        <img
          src="/logo.png"
          alt="Fluux Messenger"
          className="size-16 mx-auto mb-4"
        />
        <h3 className="text-xl font-bold text-fluux-text mb-1">Fluux Messenger</h3>
        <p className="text-fluux-muted text-sm mb-1">
          {t('about.version', { version })}
        </p>
        <p className="text-fluux-brand text-xs font-medium mb-2">
          {t('about.edition')}
        </p>
        <div className="flex items-center justify-center gap-2 mb-4">
          <p className="text-fluux-muted text-xs font-mono">
            {__GIT_COMMIT__}
          </p>
          <Tooltip content={copied ? t('common.copied') : t('about.copyVersionInfo')}>
            <button
              type="button"
              aria-label={t('about.copyVersionInfo')}
              onClick={copyVersionInfo}
              className="p-1 text-fluux-muted hover:text-fluux-text rounded hover:bg-fluux-hover"
            >
              {copied ? (
                <Check className="size-3.5 text-green-500" />
              ) : (
                <Copy className="size-3.5" />
              )}
            </button>
          </Tooltip>
          <span role="status" className="sr-only">{copied ? t('common.copied') : ''}</span>
        </div>
        <p className="text-fluux-text text-sm mb-4">
          {t('about.description')}
        </p>
        <a
          href="https://github.com/processone/fluux-messenger"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-fluux-muted text-xs hover:text-fluux-brand mb-4"
        >
          <Code className="size-3.5" />
          {t('about.viewOnGithub')}
        </a>
        <p className="text-fluux-muted text-xs mb-3">
          {t('about.madeBy')}{' '}
          <a
            href="https://www.process-one.net"
            target="_blank"
            rel="noopener noreferrer"
            className="text-fluux-brand hover:underline"
          >
            ProcessOne
          </a>
        </p>
        <p className="text-fluux-muted text-xs">
          {t('about.commercialLicense')}{' '}
          <a
            href="https://www.process-one.net/contact/"
            target="_blank"
            rel="noopener noreferrer"
            className="text-fluux-brand hover:underline"
          >
            {t('about.contactUs')}
          </a>.
        </p>
      </div>
      <SettingsGroup>
        <SettingsRow label={t('menu.whatsNew')} onClick={(event) => {
          event.currentTarget.focus()
          openModal('changelog')
        }}>
          <Sparkles className="size-4 text-fluux-muted" aria-hidden="true" />
        </SettingsRow>
        {!isMobile && (
          <SettingsRow label={t('menu.keyboardShortcuts')} onClick={(event) => {
            event.currentTarget.focus()
            openModal('shortcutHelp')
          }}>
            <Keyboard className="size-4 text-fluux-muted" aria-hidden="true" />
          </SettingsRow>
        )}
        <a
          href={REPORT_ISSUE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-fluux-text fluux-card-row-hover transition-colors"
        >
          {t('menu.reportIssue')}
          <ExternalLink className="size-4 text-fluux-muted" aria-hidden="true" />
        </a>
        <a
          href={i18n.language.startsWith('fr') ? PRIVACY_POLICY_URL_FR : PRIVACY_POLICY_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-fluux-text fluux-card-row-hover transition-colors"
        >
          {t('menu.privacyPolicy')}
          <ExternalLink className="size-4 text-fluux-muted" aria-hidden="true" />
        </a>
      </SettingsGroup>
    </section>
  )
}
