import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { Trash2, Loader2, Check, Search, FolderOpen, Download } from 'lucide-react'
import { formatBytes } from '@/hooks'
import { getMediaCacheSize, clearMediaCache } from '@/utils/mediaCache'
import { rebuildSearchIndex } from '@fluux/sdk'
import type { RebuildProgress } from '@fluux/sdk'
import { SettingsSection } from '@/components/ui/SettingsSection'
import { SettingsDisclosure } from '@/components/ui/SettingsDisclosure'
import { platform } from '@/platform'
import { readStoreCounts } from '@/utils/environmentReport'

export function StorageSettings() {
  const { t } = useTranslation()
  const [cacheSize, setCacheSize] = useState<number | null>(null)
  const [isClearing, setIsClearing] = useState(false)
  const [cleared, setCleared] = useState(false)
  const [isRebuilding, setIsRebuilding] = useState(false)
  const [rebuilt, setRebuilt] = useState<number | false>(false)
  const [progress, setProgress] = useState<RebuildProgress | null>(null)
  const [diagnostics, setDiagnostics] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')

  const loadCacheSize = useCallback(async () => {
    setCacheSize(null)
    const size = await getMediaCacheSize()
    setCacheSize(size)
  }, [])

  useEffect(() => {
    void loadCacheSize()
  }, [loadCacheSize])

  const handleClear = async () => {
    setIsClearing(true)
    setCleared(false)
    await clearMediaCache()
    setCacheSize(0)
    setIsClearing(false)
    setCleared(true)
    // Reset "cleared" feedback after a few seconds
    setTimeout(() => setCleared(false), 3000)
  }

  const handleRebuildIndex = async () => {
    setIsRebuilding(true)
    setRebuilt(false)
    setProgress(null)
    try {
      const count = await rebuildSearchIndex((p) => setProgress(p))
      setRebuilt(count)
      setTimeout(() => setRebuilt(false), 5000)
    } catch (error) {
      console.error('[StorageSettings] Search index rebuild failed:', error)
    } finally {
      setIsRebuilding(false)
      setProgress(null)
    }
  }

  const handleOpenLogs = async () => {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('open_logs_folder')
    } catch (error) {
      console.error('[StorageSettings] Failed to open logs folder:', error)
    }
  }

  const handleSaveDiagnostics = async () => {
    setDiagnostics('saving')
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const saved = await invoke<boolean>('save_diagnostics', {
        exportNote: `[Export] stores=${readStoreCounts()}`,
      })
      setDiagnostics(saved ? 'saved' : 'idle')
    } catch (error) {
      console.error('[StorageSettings] Failed to save diagnostics:', error)
      setDiagnostics('failed')
    }
  }

  const progressPercent = progress && progress.total > 0
    ? Math.round((progress.indexed / progress.total) * 100)
    : 0

  return (
    <section className="w-full space-y-8">
      <SettingsSection
        title={t('settings.storage.mediaCache')}
        description={t('settings.storage.mediaCacheDescription')}
      >
        <div className="flex flex-wrap items-center justify-between gap-4 p-4 fluux-card">
          <div className="space-y-1">
            <p className="text-xs text-fluux-muted">{t('settings.storage.cacheSize')}</p>
            <p className="text-lg font-semibold text-fluux-text">
              {cacheSize === null ? t('settings.storage.calculating') : formatBytes(cacheSize)}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClear}
            disabled={isClearing || cacheSize === 0}
            className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors
              bg-fluux-hover hover:bg-fluux-border text-fluux-text
              disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isClearing ? (
              <Loader2 className="size-4 animate-spin" />
            ) : cleared ? (
              <Check className="size-4 text-fluux-green" />
            ) : (
              <Trash2 className="size-4" />
            )}
            {cleared ? t('settings.storage.cacheCleared') : t('settings.storage.clearCache')}
          </button>
        </div>
      </SettingsSection>

      <SettingsDisclosure title={t('settings.storage.troubleshooting')} stayOpen={isRebuilding}>
        {/* Search index */}
        <SettingsSection title={t('settings.storage.searchIndex', 'Search Index')}>
          <div className="space-y-4">
            <p className="text-xs text-fluux-muted">
              {t('settings.storage.searchIndexDescription', 'The search index allows full-text search across your message history. Rebuild it if search results seem incomplete.')}
            </p>

            {/* Progress bar */}
            {isRebuilding && progress && progress.total > 0 && (
              <div className="space-y-1">
                <div className="h-2 rounded-full bg-fluux-hover overflow-hidden">
                  <div
                    className="h-full rounded-full bg-fluux-brand transition-all duration-300"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <p role="status" className="text-xs text-fluux-muted text-end">
                  {progress.indexed} / {progress.total} ({progressPercent}%)
                </p>
              </div>
            )}

            <button
              type="button"
              onClick={handleRebuildIndex}
              disabled={isRebuilding}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors
                bg-fluux-hover hover:bg-fluux-border text-fluux-text
                disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isRebuilding ? (
                <Loader2 className="size-4 animate-spin" />
              ) : rebuilt !== false ? (
                <Check className="size-4 text-fluux-green" />
              ) : (
                <Search className="size-4" />
              )}
              {isRebuilding
                ? t('settings.storage.rebuildingIndex', 'Rebuilding…')
                : rebuilt !== false
                  ? t('settings.storage.indexRebuilt', '{{count}} messages indexed', { count: rebuilt })
                  : t('settings.storage.rebuildIndex', 'Rebuild search index')}
            </button>
          </div>
        </SettingsSection>

        {platform().hasNativeLogFiles && (
          <SettingsSection
            title={t('settings.storage.logs')}
            description={t('settings.storage.logsDescription')}
          >
            <button
              type="button"
              onClick={() => void handleOpenLogs()}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors bg-fluux-hover hover:bg-fluux-border text-fluux-text"
            >
              <FolderOpen className="size-4" />
              {t('settings.storage.openLogs')}
            </button>
            <p className="mt-4 mb-2 text-xs text-fluux-muted">
              {t('settings.storage.saveDiagnosticsDescription')}
            </p>
            <button
              type="button"
              onClick={() => void handleSaveDiagnostics()}
              disabled={diagnostics === 'saving'}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors bg-fluux-hover hover:bg-fluux-border text-fluux-text disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {diagnostics === 'saving' ? (
                <Loader2 className="size-4 animate-spin" />
              ) : diagnostics === 'saved' ? (
                <Check className="size-4 text-fluux-green" />
              ) : (
                <Download className="size-4" />
              )}
              {diagnostics === 'saved'
                ? t('settings.storage.diagnosticsSaved')
                : t('settings.storage.saveDiagnostics')}
            </button>
            {diagnostics === 'failed' && (
              <p role="alert" className="mt-2 text-xs text-fluux-red">
                {t('settings.storage.diagnosticsSaveFailed')}
              </p>
            )}
          </SettingsSection>
        )}
      </SettingsDisclosure>
    </section>
  )
}
