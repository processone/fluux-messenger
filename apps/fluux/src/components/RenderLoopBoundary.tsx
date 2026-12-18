import { Component, Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import i18n from 'i18next'
import { isRenderLoopError } from '@/utils/renderLoopError'
import { resetRenderLoopDetector, getRenderStats, getSelectorHistory } from '@/utils/renderLoopDetector'

interface Props {
  children: ReactNode
}

interface SelectorHistoryEntry {
  componentName: string
  selectorName: string
  value: unknown
  extra?: string
  timestamp: number
}

interface State {
  hasError: boolean
  error: Error | null
  renderStats: Record<string, { count: number; windowMs: number; triggered: boolean }> | null
  selectorHistory: SelectorHistoryEntry[] | null
  copyStatus: 'idle' | 'copied' | 'failed'
}

/**
 * Error boundary that catches render loop errors and provides recovery options.
 *
 * When a render loop is detected (by renderLoopDetector throwing an error),
 * this boundary catches it and shows a recovery UI instead of crashing the app.
 */
export class RenderLoopBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props)
    this.state = {
      hasError: false,
      error: null,
      renderStats: null,
      selectorHistory: null,
      copyStatus: 'idle',
    }
  }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    // A child can throw a non-Error value (a string, a plain object, a DOM
    // event). Reading `.message` on those would throw *inside* the boundary,
    // which makes React tear down the whole tree — a silent blank "freeze"
    // with no recovery UI. Normalize to an Error first.
    const normalized = error instanceof Error ? error : new Error(String(error))
    const isRenderLoop = isRenderLoopError(normalized)
    return {
      hasError: true,
      error: normalized,
      renderStats: isRenderLoop ? getRenderStats() : null,
      selectorHistory: isRenderLoop ? getSelectorHistory() : null,
      copyStatus: 'idle',
    }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error('[RenderLoopBoundary] Caught error:', error)
    console.error('[RenderLoopBoundary] Component stack:', errorInfo.componentStack)
  }

  handleRetry = (): void => {
    resetRenderLoopDetector()
    this.setState({ hasError: false, error: null, renderStats: null, selectorHistory: null, copyStatus: 'idle' })
  }

  handleReload = (): void => {
    window.location.reload()
  }

  buildDiagnosticText = (): string => {
    const lines: string[] = []
    lines.push('=== Render Loop Diagnostic ===')
    lines.push(`Timestamp: ${new Date().toISOString()}`)
    lines.push(`User agent: ${navigator.userAgent}`)
    lines.push(`Viewport: ${window.innerWidth}x${window.innerHeight}`)
    lines.push('')

    if (this.state.error) {
      lines.push('--- Error ---')
      lines.push(this.state.error.message)
      lines.push('')
    }

    if (this.state.renderStats) {
      lines.push('--- Render stats (triggered components) ---')
      const entries = Object.entries(this.state.renderStats)
        .filter(([, stats]) => stats.triggered || stats.count > 10)
        .sort(([, a], [, b]) => b.count - a.count)
      for (const [name, stats] of entries) {
        const rate = stats.windowMs > 0 ? (stats.count / (stats.windowMs / 1000)).toFixed(1) : 'n/a'
        lines.push(`${name}: ${stats.count} renders in ${stats.windowMs}ms (${rate}/s) ${stats.triggered ? '[TRIGGERED]' : ''}`)
      }
      lines.push('')
    }

    if (this.state.selectorHistory && this.state.selectorHistory.length > 0) {
      lines.push('--- Last selector value changes (newest last) ---')
      const last = this.state.selectorHistory.slice(-40)
      const baseTs = last[0]?.timestamp ?? 0
      for (const entry of last) {
        const dt = entry.timestamp - baseTs
        const extra = entry.extra ? ` (${entry.extra})` : ''
        lines.push(`+${String(dt).padStart(4)}ms  ${entry.componentName}.${entry.selectorName} = ${String(entry.value)}${extra}`)
      }
    }

    return lines.join('\n')
  }

  handleCopy = async (): Promise<void> => {
    const text = this.buildDiagnosticText()
    try {
      await navigator.clipboard.writeText(text)
      this.setState({ copyStatus: 'copied' })
      setTimeout(() => this.setState({ copyStatus: 'idle' }), 2000)
    } catch {
      // Fallback: create a hidden textarea and use execCommand
      try {
        const textarea = document.createElement('textarea')
        textarea.value = text
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        document.execCommand('copy')
        document.body.removeChild(textarea)
        this.setState({ copyStatus: 'copied' })
        setTimeout(() => this.setState({ copyStatus: 'idle' }), 2000)
      } catch {
        this.setState({ copyStatus: 'failed' })
        setTimeout(() => this.setState({ copyStatus: 'idle' }), 2000)
      }
    }
  }

  render(): ReactNode {
    if (this.state.hasError) {
      // The global instance, not a hook: this boundary sits above every provider.
      const t = i18n.t.bind(i18n)
      const isRenderLoop = isRenderLoopError(this.state.error)
      return (
        <div className="edge-top [--edge-top-min:2rem] fixed inset-0 z-[9999] flex items-center justify-center bg-fluux-bg p-8">
          {/* The only caption a frameless window has once the app tree is gone.
              Zero-height wherever the OS draws the title bar. */}
          <div data-tauri-drag-region className="absolute top-0 inset-x-0 h-[var(--fluux-window-titlebar-height)]" />
          <div className="max-w-lg rounded-lg border border-red-500/30 bg-red-500/10 p-6 text-center">
            <h2 className="mb-4 text-xl font-semibold text-red-400">
              {isRenderLoop ? t('errorBoundary.renderLoopTitle') : t('errorBoundary.title')}
            </h2>
            <p className="mb-4 text-fluux-text-secondary">
              {isRenderLoop ? t('errorBoundary.renderLoopDescription') : t('errorBoundary.appDescription')}
            </p>
            {this.state.renderStats && Object.keys(this.state.renderStats).length > 0 && (
              <div className="mb-4 text-sm text-fluux-text-muted">
                {Object.entries(this.state.renderStats)
                  .filter(([, stats]) => stats.triggered)
                  .map(([name, stats]) => (
                    <p key={name}>
                      {name}: {stats.count} renders in {stats.windowMs}ms
                    </p>
                  ))}
              </div>
            )}
            {isRenderLoop && this.state.selectorHistory && this.state.selectorHistory.length > 0 && (
              <details className="mb-4 text-start" open>
                <summary className="cursor-pointer text-sm text-fluux-text-secondary hover:text-fluux-text">
                  {t('errorBoundary.recentStateChanges', { count: this.state.selectorHistory.length })}
                </summary>
                <pre className="mt-2 max-h-64 overflow-auto rounded bg-black/20 p-2 text-[10px] leading-tight text-fluux-text-muted">
                  {(() => {
                    const last = this.state.selectorHistory!.slice(-25)
                    const base = last[0]?.timestamp ?? 0
                    return last.map((e) => {
                      const dt = e.timestamp - base
                      const extra = e.extra ? ` (${e.extra})` : ''
                      return `+${String(dt).padStart(4)}ms  ${e.componentName}.${e.selectorName} = ${String(e.value)}${extra}`
                    }).join('\n')
                  })()}
                </pre>
              </details>
            )}
            {this.state.error && (
              <details className="mb-4 text-start">
                <summary className="cursor-pointer text-sm text-fluux-text-secondary hover:text-fluux-text">
                  {t('errorBoundary.technicalDetails')}
                </summary>
                <pre className="mt-2 overflow-auto rounded bg-black/20 p-2 text-xs text-fluux-text-muted">
                  {this.state.error.message}
                </pre>
              </details>
            )}
            <div className="flex flex-wrap justify-center gap-3">
              {isRenderLoop && (
                <>
                  <button
                    type="button"
                    onClick={this.handleCopy}
                    className="rounded border border-fluux-border px-4 py-2 text-fluux-text hover:bg-fluux-surface"
                  >
                    {this.state.copyStatus === 'copied'
                      ? t('common.copied')
                      : this.state.copyStatus === 'failed'
                        ? t('errorBoundary.copyFailed')
                        : t('errorBoundary.copyDiagnostic')}
                  </button>
                  <button
                    type="button"
                    onClick={this.handleRetry}
                    className="rounded bg-fluux-brand px-4 py-2 text-fluux-text-on-accent hover:bg-fluux-brand/80"
                  >
                    {t('errorBoundary.retry')}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={this.handleReload}
                className={`rounded px-4 py-2 ${isRenderLoop ? 'border border-fluux-border text-fluux-text hover:bg-fluux-surface' : 'bg-fluux-brand text-fluux-text-on-accent hover:bg-fluux-brand/80'}`}
              >
                {t('errorBoundary.reloadApp')}
              </button>
            </div>
            <p className="mt-4 text-xs text-fluux-text-muted">
              {t('errorBoundary.forceReloadHint')}
            </p>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}

function DevelopmentRenderLoopWarningLayout({ children }: Props) {
  const appAreaRef = useRef<HTMLDivElement>(null)
  return (
    <div className="flex h-full flex-col">
      <div ref={appAreaRef} className="render-warning-app min-h-0 flex-1 overflow-clip">{children}</div>
      <RenderLoopWarningBanner appAreaRef={appAreaRef} />
    </div>
  )
}

// Release builds keep the existing app layout and never mount the diagnostic.
export const RenderLoopWarningLayout = import.meta.env.DEV ? DevelopmentRenderLoopWarningLayout : Fragment

/** Reserve a bounded row instead of covering app controls while inspecting the warning. */
export function RenderLoopWarningBanner({ appAreaRef }: { appAreaRef?: RefObject<HTMLDivElement | null> }) {
  const rowRef = useRef<HTMLDivElement>(null)
  const [warning, setWarning] = useState<{ componentName: string; renderCount: number; windowMs: number } | null>(null)
  const [history, setHistory] = useState<SelectorHistoryEntry[]>([])
  const [stats, setStats] = useState<Record<string, { count: number; windowMs: number; triggered: boolean }>>({})
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ componentName: string; renderCount: number; windowMs: number }>).detail
      if (!detail) return
      // Snapshot history + stats at the moment the warning fires
      setWarning(detail)
      setHistory(getSelectorHistory())
      setStats(getRenderStats())
      setDismissed(false)
    }
    window.addEventListener('fluux:render-loop-warning', handler)
    return () => window.removeEventListener('fluux:render-loop-warning', handler)
  }, [])

  const visible = warning !== null && !dismissed
  useLayoutEffect(() => {
    const row = rowRef.current
    const app = appAreaRef?.current
    if (!visible || !row || !app) return
    const inset = '--fluux-render-warning-height'
    const sync = () => app.style.setProperty(inset, `${row.getBoundingClientRect().height}px`)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(row, { box: 'border-box' })
    return () => {
      observer.disconnect()
      app.style.removeProperty(inset)
    }
  }, [appAreaRef, visible])

  if (!warning || dismissed) return null

  const buildText = () => {
    const lines: string[] = []
    lines.push('=== Render Loop Warning ===')
    lines.push(`Timestamp: ${new Date().toISOString()}`)
    lines.push(`User agent: ${navigator.userAgent}`)
    lines.push(`Viewport: ${window.innerWidth}x${window.innerHeight}`)
    lines.push(`Component: ${warning.componentName} — ${warning.renderCount} renders in ${warning.windowMs}ms`)
    lines.push('')
    lines.push('--- Render stats (top components) ---')
    const entries = Object.entries(stats)
      .filter(([, s]) => s.count > 5)
      .sort(([, a], [, b]) => b.count - a.count)
      .slice(0, 10)
    for (const [name, s] of entries) {
      const rate = s.windowMs > 0 ? (s.count / (s.windowMs / 1000)).toFixed(1) : 'n/a'
      lines.push(`${name}: ${s.count} renders in ${s.windowMs}ms (${rate}/s)`)
    }
    lines.push('')
    lines.push('--- Last selector value changes (newest last) ---')
    const last = history.slice(-40)
    const base = last[0]?.timestamp ?? 0
    for (const e of last) {
      const dt = e.timestamp - base
      const extra = e.extra ? ` (${e.extra})` : ''
      lines.push(`+${String(dt).padStart(4)}ms  ${e.componentName}.${e.selectorName} = ${String(e.value)}${extra}`)
    }
    return lines.join('\n')
  }

  const handleCopy = async () => {
    const text = buildText()
    try {
      await navigator.clipboard.writeText(text)
      setCopyStatus('copied')
      setTimeout(() => setCopyStatus('idle'), 2000)
    } catch {
      try {
        const textarea = document.createElement('textarea')
        textarea.value = text
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        document.execCommand('copy')
        document.body.removeChild(textarea)
        setCopyStatus('copied')
        setTimeout(() => setCopyStatus('idle'), 2000)
      } catch {
        setCopyStatus('failed')
        setTimeout(() => setCopyStatus('idle'), 2000)
      }
    }
  }

  const last = history.slice(-15)
  const base = last[0]?.timestamp ?? 0

  return (
    <div
      ref={rowRef}
      id="fluux-render-loop-warning"
      className="pb-safe-2 max-h-[40%] shrink-0 overflow-y-auto overscroll-contain border-t border-amber-500/40 bg-fluux-float px-3 pt-2 text-xs text-fluux-text"
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="break-words font-semibold">
          ⚠️ Render loop warning: {warning.componentName} ({warning.renderCount} renders/{warning.windowMs}ms)
        </div>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          className="shrink-0 rounded px-2 py-0.5 hover:bg-amber-500/20"
          aria-label="Dismiss"
        >
          ✕
        </button>
      </div>
      <details>
        <summary className="w-fit cursor-pointer text-fluux-text-secondary">
          Recent selectors ({history.length})
        </summary>
        <pre className="my-2 max-h-[min(6rem,15dvh)] overflow-auto whitespace-pre-wrap break-words rounded bg-fluux-bg p-2 text-[10px] leading-tight text-fluux-text-secondary md:max-h-[min(8rem,22dvh)]">
          {last.length === 0
            ? '(no tracked selectors)'
            : last.map((e) => {
                const dt = e.timestamp - base
                const extra = e.extra ? ` (${e.extra})` : ''
                return `+${String(dt).padStart(4)}ms  ${e.componentName}.${e.selectorName} = ${String(e.value)}${extra}`
              }).join('\n')}
        </pre>
        <button
          type="button"
          onClick={handleCopy}
          className="rounded border border-amber-500/40 px-3 py-1 hover:bg-amber-500/20"
        >
          {copyStatus === 'copied' ? 'Copied ✓' : copyStatus === 'failed' ? 'Copy failed' : 'Copy diagnostic'}
        </button>
      </details>
    </div>
  )
}
