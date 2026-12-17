import { lazy, Suspense, useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { X, Download, RefreshCw, CheckCircle, AlertCircle } from 'lucide-react'
import { Tooltip } from './Tooltip'
import { ModalOverlay } from './ModalOverlay'
import type { UpdateState } from '@/hooks'

const Markdown = lazy(() => import('react-markdown'))

interface UpdateModalProps {
  state: UpdateState
  onDownload: () => void
  onRelaunch: () => void
  onDismiss: () => void
}

export function UpdateModal({ state, onDownload, onRelaunch, onDismiss }: UpdateModalProps) {
  const { t } = useTranslation()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const headingId = useId()
  const notes = !state.downloading && !state.downloaded ? state.releaseNotes : null
  // Only strip the release template's title when the header shows the same version.
  const releaseNotes = notes?.replace(/^## What's New in v(\S+)[ \t]*(?:\r?\n|$)/,
    (title, version) => version === state.version ? '' : title)

  return (
    <ModalOverlay
      focusRef={headingRef}
      panelProps={{ role: 'dialog', 'aria-modal': true, 'aria-labelledby': headingId }}
      onClose={onDismiss}
      width={releaseNotes ? 'max-w-3xl' : 'max-w-sm'}
      panelClassName="flex max-h-[calc(100%-2rem)] flex-col overflow-hidden"
      dismissable={!state.downloading}
    >
      {({ close }) => (
        <>
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-fluux-hover">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <h2 ref={headingRef} id={headingId} tabIndex={-1} className="text-lg font-semibold text-fluux-text no-focus-ring">{t('update.title')}</h2>
            {releaseNotes && state.version && (
              <span className="text-sm text-fluux-muted">
                {t('update.version', { version: state.version })}
              </span>
            )}
          </div>
          {!state.downloading && (
            <Tooltip content={t('common.close')}>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={close}
                className="p-1 text-fluux-muted hover:text-fluux-text rounded hover:bg-fluux-hover"
              >
                <X className="size-4" />
              </button>
            </Tooltip>
          )}
        </div>

        {/* Content */}
        <div className="flex flex-col overflow-y-auto p-6">
          {!releaseNotes && (
            <div className="text-center mb-4">
              <div className="size-12 mx-auto mb-3 rounded-full bg-fluux-brand/10 flex items-center justify-center">
                {state.downloaded ? (
                  <CheckCircle className="size-6 text-fluux-green" />
                ) : state.error ? (
                  <AlertCircle className="size-6 text-fluux-error" />
                ) : (
                  <Download className="size-6 text-fluux-brand" />
                )}
              </div>
              <h3 className="text-lg font-semibold text-fluux-text mb-1">
                {state.downloaded
                  ? t('update.readyToInstall')
                  : state.error && !state.available ? t('common.error') : t('update.newVersionAvailable')}
              </h3>
              {state.version && (
                <p className="text-fluux-muted text-sm">
                  {t('update.version', { version: state.version })}
                </p>
              )}
            </div>
          )}

          {/* Release notes */}
          {releaseNotes && (
            <div className="mb-4 min-h-20 max-h-[72dvh] overflow-y-auto rounded bg-fluux-bg p-4 text-sm text-fluux-text
              [overflow-wrap:anywhere] space-y-2 [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold
              [&_ul]:list-disc [&_ol]:list-decimal [&_:is(ul,ol)]:pl-5 [&_li+li]:mt-1
              [&_pre]:whitespace-pre-wrap [&_blockquote]:border-l-2 [&_blockquote]:pl-2">
              <Suspense fallback={null}>
                <Markdown
                  skipHtml
                  components={{
                    img: ({ alt }) => alt,
                    a: ({ href, children }) => href && /^https?:\/\//.test(href)
                      ? <a href={href} className="text-fluux-link underline">{children}</a>
                      : <>{children}</>,
                  }}
                >
                  {releaseNotes}
                </Markdown>
              </Suspense>
            </div>
          )}

          {/* Progress bar */}
          {state.downloading && (
            <div className="mb-4">
              <div className="flex items-center justify-between mb-1">
                <span className="text-sm text-fluux-muted">{t('update.downloading')}</span>
                <span className="text-sm text-fluux-muted">{Math.round(state.progress)}%</span>
              </div>
              <div className="h-2 bg-fluux-bg rounded-full overflow-hidden">
                <div
                  className="h-full bg-fluux-brand transition-all duration-300"
                  style={{ width: `${state.progress}%` }}
                />
              </div>
            </div>
          )}

          {/* Error message */}
          {state.error && (
            <div className="mb-4 p-3 rounded bg-fluux-red/10 border border-fluux-red/20">
              <p className="text-sm text-fluux-error">{t(state.error)}</p>
            </div>
          )}

          {/* Actions */}
          <div className="flex gap-3">
            {state.downloaded ? (
              <button
                type="button"
                onClick={onRelaunch}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-fluux-brand text-fluux-text-on-accent rounded-lg hover:bg-fluux-brand/90 transition-colors"
              >
                <RefreshCw className="size-4" />
                {t('update.restartNow')}
              </button>
            ) : state.downloading ? (
              <button
                type="button"
                disabled
                className="flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-fluux-muted/20 text-fluux-muted rounded-lg cursor-not-allowed"
              >
                <Download className="size-4 animate-bounce" />
                {t('update.downloading')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={close}
                  className="flex-1 px-4 py-2 text-fluux-muted hover:text-fluux-text border border-fluux-border rounded-lg hover:bg-fluux-hover transition-colors"
                >
                  {t('update.later')}
                </button>
                {state.available && <button
                  type="button"
                  onClick={() => {
                    // The focused action disappears during download; the title survives both transitions.
                    headingRef.current?.focus({ preventScroll: true })
                    onDownload()
                  }}
                  className="flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-fluux-brand text-fluux-text-on-accent rounded-lg hover:bg-fluux-brand/90 transition-colors"
                >
                  <Download className="size-4" />
                  {t('update.updateNow')}
                </button>}
              </>
            )}
          </div>
        </div>
        </>
      )}
    </ModalOverlay>
  )
}
