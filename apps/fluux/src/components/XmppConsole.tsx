import React, { useState, useRef, useEffect, useMemo, useCallback, useId } from 'react'
import { useTranslation } from 'react-i18next'
import { format } from 'date-fns'
import { X, Trash2, Send, ChevronDown, ChevronUp, Search, Download, Server, ArrowDownToLine, Copy } from 'lucide-react'
import { useConsole, useXMPP, type XmppPacket } from '@fluux/sdk'
import { tryCopyToClipboard } from '@/utils/clipboard'
import { useToastStore } from '@/stores/toastStore'
import { readRecountDeferrals } from '@/utils/recountDeferralTally'
import { useConnectionStore } from '@fluux/sdk/react'
import { formatStanzaPreview, formatStanzaXml } from '@/utils/stanzaPreviewFormatter'
import { useVirtualizer } from '@tanstack/react-virtual'
import { TextInput, TextArea } from './ui/TextInput'
import { Tooltip } from './Tooltip'
import { ModalOverlay } from './ModalOverlay'
import { platform } from '@/platform'
import { buildXmppConsoleExport } from '@/utils/xmppConsoleExport'

const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform)

type FilterType = 'message' | 'presence' | 'iq' | 'sm' | 'other' | 'event'
type DirectionFilter = 'all' | 'incoming' | 'outgoing'

// Web fallback: download using blob URL
function downloadAsBlob(content: string, filename: string) {
  const blob = new Blob([content], { type: 'text/plain' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

function getEntryFilterType(entry: XmppPacket): FilterType {
  // Events have their own filter
  if (entry.type === 'event') return 'event'

  // For packets, determine type from XML content
  const xml = entry.content.trim()
  if (xml.startsWith('<message')) return 'message'
  if (xml.startsWith('<presence')) return 'presence'
  if (xml.startsWith('<iq')) return 'iq'
  // Stream Management packets (XEP-0198)
  if (xml.startsWith('<r ') || xml.startsWith('<r>') ||
      xml.startsWith('<a ') || xml.startsWith('<a>') ||
      xml.startsWith('<enable') || xml.startsWith('<enabled') ||
      xml.startsWith('<resume') || xml.startsWith('<resumed') ||
      xml.startsWith('<failed')) return 'sm'
  return 'other'
}

interface ConsoleEntryProps {
  entry: XmppPacket
  isSelected: boolean
  expanded: boolean
  copyStanzaLabel: string
  onCopy: (xml: string) => Promise<void>
  onToggle: (entryId: string) => void
  onSelect: (entryId: string) => void
}

const ConsoleEntry = React.memo(function ConsoleEntry({ entry, isSelected, expanded, copyStanzaLabel, onCopy, onToggle, onSelect }: ConsoleEntryProps) {
  const isEvent = entry.type === 'event'
  const isIncoming = entry.type === 'incoming'

  const selectedClass = isSelected ? 'bg-fluux-hover border border-fluux-brand' : 'border border-transparent hover:bg-fluux-bg/30'

  // Different styling for events vs packets
  if (isEvent) {
    return (
      <div
        role="button"
        tabIndex={0}
        className={`xmpp-console-entry ${selectedClass} cursor-pointer border-s-4 border-s-orange-500`}
        onClick={() => onSelect(entry.id)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(entry.id) } }}
      >
        <div className="flex items-start gap-2 px-3 py-2">
          <span className="text-fluux-muted text-xs font-mono whitespace-nowrap">
            [{format(entry.timestamp, 'HH:mm:ss.SSS')}]
          </span>
          <span className="font-mono text-orange-500">⚡</span>
          <span className="font-mono text-xs text-orange-600 dark:text-orange-400 flex-1">
            {entry.content}
          </span>
        </div>
      </div>
    )
  }

  const directionIcon = isIncoming ? '←' : '→'
  const directionColor = isIncoming ? 'text-blue-400' : 'text-green-400'
  const borderColor = isIncoming ? 'border-s-blue-500' : 'border-s-green-500'
  const stanzaPreview = formatStanzaPreview(entry.content)

  // Type badge colors
  const typeColors: Record<string, string> = {
    MSG: 'bg-purple-600',
    PRES: 'bg-teal-600',
    IQ: 'bg-orange-600',
    SM: 'bg-gray-600',
  }

  // Subtype badge colors for specific subtypes
  const subtypeColors: Record<string, string> = {
    error: 'bg-red-600',
    unavailable: 'bg-gray-500',
    subscribe: 'bg-yellow-600',
    subscribed: 'bg-green-600',
    unsubscribe: 'bg-orange-500',
    unsubscribed: 'bg-red-500',
  }

  return (
    <div className={`grid grid-cols-[minmax(0,1fr)_auto] items-center ${selectedClass} border-s-4 ${borderColor}`}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        className="xmpp-console-entry flex items-center gap-2 px-3 py-2 cursor-pointer select-none"
        onClick={() => { onSelect(entry.id); onToggle(entry.id); }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(entry.id); onToggle(entry.id); } }}
      >
        <span className="text-fluux-muted text-xs font-mono whitespace-nowrap">
          [{format(entry.timestamp, 'HH:mm:ss.SSS')}]
        </span>
        <span className={`font-mono ${directionColor}`}>{directionIcon}</span>

        {stanzaPreview ? (
          <>
            {/* Type badge. leading-none keeps the pill tight to the text so it
                stays well clear of the row's focus ring (a taller pill crowds and
                visually crosses the ring on the selected row). */}
            <span className={`px-1.5 py-0.5 text-xs font-bold leading-none rounded ${typeColors[stanzaPreview.type] || 'bg-gray-600'} text-white`}>
              {stanzaPreview.type}
            </span>

            {/* Subtype */}
            <span className={`px-1.5 py-0.5 text-xs leading-none rounded ${subtypeColors[stanzaPreview.subtype] || 'bg-fluux-bg'} text-fluux-text`}>
              {stanzaPreview.subtype}
            </span>

            {/* From/To */}
            {(stanzaPreview.from || stanzaPreview.to) && (
              <span className="text-xs text-fluux-muted truncate max-w-[200px]">
                {stanzaPreview.from && <span className="text-fluux-text">{stanzaPreview.from}</span>}
                {stanzaPreview.from && stanzaPreview.to && <span className="mx-1">→</span>}
                {stanzaPreview.to && <span className="text-fluux-text">{stanzaPreview.to}</span>}
              </span>
            )}

            {/* Payloads or spacer - ensures chevron is always right-aligned */}
            <span className="text-xs text-fluux-muted flex-1 truncate">
              {stanzaPreview.payloads.length > 0 && `[${stanzaPreview.payloads.join(', ')}]`}
            </span>
          </>
        ) : (
          // Fallback to raw preview for unrecognized stanzas
          <span className={`font-mono text-xs flex-1 truncate ${isIncoming ? 'text-blue-300' : 'text-green-300'}`}>
            {entry.content.split('\n')[0]}
          </span>
        )}

        {expanded ? (
          <ChevronUp className="size-4 text-fluux-muted flex-shrink-0" />
        ) : (
          <ChevronDown className="size-4 text-fluux-muted flex-shrink-0" />
        )}
      </div>
      <Tooltip content={copyStanzaLabel} position="left" className="me-2 flex">
        <button
          type="button"
          data-copy-stanza
          aria-label={copyStanzaLabel}
          className="focus-ring-inset rounded p-2 text-fluux-muted hover:bg-fluux-bg/50 hover:text-fluux-text"
          onClick={() => { void onCopy(entry.content) }}
        >
          <Copy aria-hidden="true" className="size-4" />
        </button>
      </Tooltip>
      {expanded && (
        <pre className="col-span-2 px-3 pb-2 text-xs font-mono text-fluux-text bg-fluux-bg/50 overflow-x-auto whitespace-pre">
          {formatStanzaXml(entry.content)}
        </pre>
      )}
    </div>
  )
})

export function XmppConsole() {
  const { t } = useTranslation()
  const { isOpen, height, entries, toggle, setHeight, clearEntries } = useConsole()
  // Use focused selectors instead of useConnection() to avoid re-renders when unrelated values change
  const status = useConnectionStore((s) => s.status)
  const serverInfo = useConnectionStore((s) => s.serverInfo)
  const connectionMethod = useConnectionStore((s) => s.connectionMethod)
  const { client, sendRawXml } = useXMPP()
  const [inputXml, setInputXml] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [autoScroll, setAutoScroll] = useState(true)
  const [searchQuery, setSearchQuery] = useState('')
  const [showServerInfo, setShowServerInfo] = useState(false)
  const serverInfoHeadingRef = useRef<HTMLHeadingElement>(null)
  const serverInfoHeadingId = useId()
  const [enabledTypes, setEnabledTypes] = useState<Set<FilterType>>(
    new Set(['message', 'iq', 'event'])
  )
  const [directionFilter, setDirectionFilter] = useState<DirectionFilter>('all')
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null)
  const [expandedEntries, setExpandedEntries] = useState<Set<string>>(new Set())
  const [isResizing, setIsResizing] = useState(false)
  const [isResizeHover, setIsResizeHover] = useState(false)
  const packetsContainerRef = useRef<HTMLDivElement>(null)
  const resizeRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // Filter entries by type, direction, and search query
  const filteredEntries = useMemo(() => {
    return entries.filter((entry) => {
      // Filter by direction (events pass through all direction filters)
      if (entry.type !== 'event' && directionFilter !== 'all') {
        if (directionFilter !== entry.type) return false
      }

      // Filter by entry type
      const filterType = getEntryFilterType(entry)
      if (!enabledTypes.has(filterType)) return false

      // Filter by search query
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase()
        if (!entry.content.toLowerCase().includes(query)) return false
      }

      return true
    })
  }, [entries, directionFilter, enabledTypes, searchQuery])

  const virtualizer = useVirtualizer({
    count: filteredEntries.length,
    getScrollElement: () => packetsContainerRef.current,
    estimateSize: () => 36,
    overscan: 10,
  })

  const toggleType = (type: FilterType) => {
    setEnabledTypes((prev) => {
      const next = new Set(prev)
      if (next.has(type)) {
        next.delete(type)
      } else {
        next.add(type)
      }
      return next
    })
  }

  const toggleEntryExpanded = useCallback((entryId: string) => {
    setExpandedEntries((prev) => {
      const next = new Set(prev)
      if (next.has(entryId)) {
        next.delete(entryId)
      } else {
        next.add(entryId)
      }
      return next
    })
  }, [])

  // Re-measure virtualized items when entries are expanded/collapsed
  useEffect(() => {
    virtualizer.measure()
  }, [expandedEntries, virtualizer])

  const handleCopyStanza = useCallback(async (xml: string) => {
    if (!await tryCopyToClipboard(xml)) {
      useToastStore.getState().addToast('error', t('errorBoundary.copyFailed'))
    }
  }, [t])

  const handleLogKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target
    if (e.defaultPrevented || !(target instanceof HTMLElement) || filteredEntries.length === 0) return

    if (e.key === 'Tab' && !e.nativeEvent.isComposing && !e.altKey && !e.ctrlKey && !e.metaKey) {
      // Claim only movement between a packet and its copy action, leaving the app's focus cycle at either end.
      const onCopy = target.hasAttribute('data-copy-stanza')
      if (e.shiftKey !== onCopy) return
      const row = target.closest('[data-entry-id]') ?? (target === e.currentTarget && selectedEntryId
        ? Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-entry-id]')).find(row => row.dataset.entryId === selectedEntryId)
        : null)
      const next = row?.querySelector<HTMLElement>(onCopy ? '.xmpp-console-entry' : '[data-copy-stanza]')
      next?.focus()
      if (next && document.activeElement === next) e.preventDefault()
      return
    }

    // Native row actions keep their own activation and must not move log selection.
    if (target instanceof HTMLButtonElement) return

    const currentIndex = selectedEntryId
      ? filteredEntries.findIndex((entry) => entry.id === selectedEntryId)
      : -1

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        if (currentIndex < filteredEntries.length - 1) {
          const nextEntry = filteredEntries[currentIndex + 1]
          setSelectedEntryId(nextEntry.id)
          setAutoScroll(false)
        }
        break
      case 'ArrowUp':
        e.preventDefault()
        if (currentIndex > 0) {
          const prevEntry = filteredEntries[currentIndex - 1]
          setSelectedEntryId(prevEntry.id)
          setAutoScroll(false)
        } else if (currentIndex === -1 && filteredEntries.length > 0) {
          // Select last entry if none selected
          setSelectedEntryId(filteredEntries[filteredEntries.length - 1].id)
          setAutoScroll(false)
        }
        break
      case 'Enter':
      case ' ':
        e.preventDefault()
        if (selectedEntryId) {
          const entry = filteredEntries.find((e) => e.id === selectedEntryId)
          // Only toggle if it's not an event (events don't expand)
          if (entry && entry.type !== 'event') {
            toggleEntryExpanded(selectedEntryId)
          }
        }
        break
      case 'Escape':
        setSelectedEntryId(null)
        // Re-enable auto-scroll when exiting keyboard navigation
        if (packetsContainerRef.current) {
          const { scrollTop, scrollHeight, clientHeight } = packetsContainerRef.current
          const isAtBottom = scrollHeight - scrollTop - clientHeight < 50
          setAutoScroll(isAtBottom)
        }
        break
    }
  }

  // Scroll selected entry into view
  useEffect(() => {
    if (selectedEntryId) {
      const index = filteredEntries.findIndex((e) => e.id === selectedEntryId)
      if (index >= 0) {
        virtualizer.scrollToIndex(index, { align: 'auto' })
      }
    }
  }, [selectedEntryId, filteredEntries, virtualizer])

  // Auto-scroll to bottom when new entries arrive
  useEffect(() => {
    if (isOpen && autoScroll && filteredEntries.length > 0) {
      virtualizer.scrollToIndex(filteredEntries.length - 1, { align: 'end' })
    }
  }, [entries, autoScroll, isOpen, filteredEntries.length, virtualizer])

  // Opening scroll still runs when a newer dialog owns focus.
  // Refs avoid re-triggering opening behavior for new entries or virtualizer changes.
  const filteredEntriesLengthRef = useRef(filteredEntries.length)
  filteredEntriesLengthRef.current = filteredEntries.length
  const virtualizerRef = useRef(virtualizer)
  virtualizerRef.current = virtualizer

  useEffect(() => {
    if (isOpen) {
      requestAnimationFrame(() => {
        if (filteredEntriesLengthRef.current > 0) {
          virtualizerRef.current.scrollToIndex(filteredEntriesLengthRef.current - 1, { align: 'end' })
        }
        // A dialog can take focus between console opening and this frame.
        if (!document.activeElement?.closest('[data-modal="true"]')) {
          packetsContainerRef.current?.focus()
        }
      })
    }
  }, [isOpen])

  // Auto-resize textarea based on content (1-8 lines)
  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    const lineHeight = 20 // approximate line height in px
    const minHeight = lineHeight * 1.2
    const maxHeight = lineHeight * 8
    textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, minHeight), maxHeight)}px`
  }, [inputXml])

  // Handle scroll to detect if user scrolled up
  const handleScroll = () => {
    if (!packetsContainerRef.current) return
    const { scrollTop, scrollHeight, clientHeight } = packetsContainerRef.current
    const isAtBottom = scrollHeight - scrollTop - clientHeight < 50
    setAutoScroll(isAtBottom)
  }

  // Resize handle
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    setIsResizing(true)
    const startY = e.clientY
    const startHeight = height

    const handleMouseMove = (e: MouseEvent) => {
      const delta = startY - e.clientY
      const newHeight = Math.min(Math.max(startHeight + delta, 150), window.innerHeight - 200)
      setHeight(newHeight)
    }

    const handleMouseUp = () => {
      setIsResizing(false)
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
  }

  const validateXml = (xml: string): string | null => {
    if (!xml.startsWith('<') || !xml.endsWith('>')) {
      return t('console.invalidXml')
    }
    // Use DOMParser to validate XML structure
    const parser = new DOMParser()
    const doc = parser.parseFromString(xml, 'application/xml')
    const parseError = doc.querySelector('parsererror')
    if (parseError) {
      return t('console.invalidXml')
    }
    return null
  }

  const handleSend = async () => {
    if (!inputXml.trim()) return

    setError(null)

    const trimmed = inputXml.trim()
    const validationError = validateXml(trimmed)
    if (validationError) {
      setError(validationError)
      return
    }

    try {
      await sendRawXml(trimmed)
      setInputXml('')
    } catch (err) {
      setError(err instanceof Error ? err.message : t('console.failedToSend'))
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      void handleSend()
    }
  }

  const handleExport = useCallback(async () => {
    const exportedAt = new Date()
    const machineSnapshot = client.connectionActor.getSnapshot()
    const machineContext = machineSnapshot.context
    const streamManagement = client.getStreamManagementState()
    const content = buildXmppConsoleExport({
      entries,
      appVersion: __APP_VERSION__,
      gitCommit: __GIT_COMMIT__,
      exportedAt,
      connectionMethod,
      serverInfo,
      health: {
        status,
        machineState: machineSnapshot.value,
        reconnectAttempt: machineContext.reconnectAttempt,
        nextRetryDelayMs: machineContext.nextRetryDelayMs,
        reconnectTargetTime: machineContext.reconnectTargetTime,
        smResumeViable: machineContext.smResumeViable,
        displayAsleep: machineContext.displayAsleep,
        browserOnline: typeof navigator === 'undefined' ? null : navigator.onLine,
        visibilityState: typeof document === 'undefined' ? null : document.visibilityState,
        focused: typeof document === 'undefined' || typeof document.hasFocus !== 'function'
          ? null
          : document.hasFocus(),
        streamManagement: streamManagement
          ? { inbound: streamManagement.inbound, outbound: streamManagement.outbound }
          : null,
      },
      // Read-only: the export renders these tallies and never feeds one back into a
      // recount decision, which is what keeps the SDK counter passive.
      recountDeferrals: readRecountDeferrals(),
    })
    const defaultFilename = `xmpp-log-${format(exportedAt, 'yyyy-MM-dd-HHmmss')}.txt`

    // Use native save dialog in Tauri, fallback to blob download for web
    if (platform().nativeDownloads) {
      try {
        const { save } = await import('@tauri-apps/plugin-dialog')
        const { writeTextFile } = await import('@tauri-apps/plugin-fs')

        const filePath = await save({
          defaultPath: defaultFilename,
          filters: [{ name: 'Text Files', extensions: ['txt', 'log'] }],
        })

        if (filePath) {
          await writeTextFile(filePath, content)
        }
      } catch (err) {
        console.error('Failed to save file:', err)
        // Fallback to web download if Tauri save fails
        downloadAsBlob(content, defaultFilename)
      }
    } else {
      downloadAsBlob(content, defaultFilename)
    }
  }, [client, connectionMethod, entries, serverInfo, status])

  if (!isOpen) return null

  const isConnected = status === 'online'
  const copyStanzaLabel = t('console.copyStanza')

  return (
    <div
      data-xmpp-console
      className="bg-fluux-sidebar border-t border-fluux-bg flex flex-col flex-shrink-0"
      style={{ height }}
    >
      {/* Resize handle */}
      <div
        ref={resizeRef}
        role="separator"
        aria-orientation="horizontal"
        aria-hidden="true"
        className={`h-1 cursor-ns-resize transition-colors ${
          isResizing ? 'bg-fluux-brand/40' : isResizeHover ? 'bg-fluux-brand/20' : 'bg-fluux-bg'
        }`}
        onMouseDown={handleMouseDown}
        onMouseEnter={() => setIsResizeHover(true)}
        onMouseLeave={() => setIsResizeHover(false)}
      />

      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 bg-fluux-bg">
        <div className="flex items-center gap-4">
          <h3 className="font-semibold text-fluux-text">{t('console.title')}</h3>
          <span className="text-xs text-fluux-muted">
            {filteredEntries.length !== entries.length
              ? `${filteredEntries.length}/${entries.length}`
              : entries.length} entr{entries.length !== 1 ? 'ies' : 'y'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {/* Direction filter */}
          <div className="flex items-center gap-0.5 border-e border-fluux-bg/50 pe-2">
            {(['all', 'incoming', 'outgoing'] as DirectionFilter[]).map((dir) => (
              <Tooltip key={dir} content={dir === 'all' ? t('console.showAll') : dir === 'incoming' ? t('console.showReceived') : t('console.showSent')} position="bottom">
                <button
                  type="button"
                  onClick={() => setDirectionFilter(dir)}
                  className={`px-2 py-0.5 text-xs rounded transition-colors ${
                    directionFilter === dir
                      ? dir === 'incoming' ? 'bg-blue-600 text-white' : dir === 'outgoing' ? 'bg-green-600 text-white' : 'bg-fluux-brand text-fluux-text-on-accent'
                      : 'bg-fluux-bg/50 text-fluux-muted hover:text-fluux-text'
                  }`}
                >
                  {dir === 'all' ? '⇄' : dir === 'incoming' ? '←' : '→'}
                </button>
              </Tooltip>
            ))}
          </div>
          {/* Entry type filters */}
          <div className="flex items-center gap-1">
            {(['message', 'presence', 'iq', 'sm', 'other', 'event'] as FilterType[]).map((type) => (
              <Tooltip key={type} content={enabledTypes.has(type) ? t('console.hideType', { type: type === 'event' ? 'events' : type + ' packets' }) : t('console.showType', { type: type === 'event' ? 'events' : type + ' packets' })} position="bottom">
                <button
                  type="button"
                  onClick={() => toggleType(type)}
                  className={`px-2 py-0.5 text-xs rounded transition-colors ${
                    enabledTypes.has(type)
                      ? type === 'event' ? 'bg-orange-600 text-white' : 'bg-fluux-brand text-fluux-text-on-accent'
                      : 'bg-fluux-bg/50 text-fluux-muted hover:text-fluux-text'
                  }`}
                >
                  {type}
                </button>
              </Tooltip>
            ))}
          </div>
          {/* Search input */}
          <div className="relative">
            <Search className="absolute start-2 top-1/2 -translate-y-1/2 size-3.5 text-fluux-muted" />
            <TextInput
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('console.filter')}
              className="w-32 ps-7 pe-2 py-1 text-xs bg-fluux-sidebar text-fluux-text rounded border border-fluux-bg/50 placeholder:text-fluux-muted"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute end-1.5 top-1/2 -translate-y-1/2 text-fluux-muted hover:text-fluux-text"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
          <Tooltip content={t('console.serverInfo')} position="bottom">
            <button
              type="button"
              onClick={() => setShowServerInfo(true)}
              disabled={!serverInfo}
              className="p-1.5 text-fluux-muted hover:text-fluux-text hover:bg-fluux-bg/50 rounded disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={t('console.serverInfo')}
            >
              <Server className="size-4" />
            </button>
          </Tooltip>
          <Tooltip content={t('console.export')} position="bottom">
            <button
              type="button"
              onClick={handleExport}
              disabled={entries.length === 0}
              className="p-1.5 text-fluux-muted hover:text-fluux-text hover:bg-fluux-bg/50 rounded disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={t('console.export')}
            >
              <Download className="size-4" />
            </button>
          </Tooltip>
          <Tooltip content={t('console.clear')} position="bottom">
            <button
              type="button"
              onClick={clearEntries}
              className="p-1.5 text-fluux-muted hover:text-fluux-text hover:bg-fluux-bg/50 rounded"
              aria-label={t('console.clear')}
            >
              <Trash2 className="size-4" />
            </button>
          </Tooltip>
          <Tooltip content={t('console.close')} position="left">
            <button
              type="button"
              onClick={toggle}
              className="p-1.5 text-fluux-muted hover:text-fluux-text hover:bg-fluux-bg/50 rounded"
              aria-label={t('console.close')}
            >
              <X className="size-4" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Entry list */}
      <div className="relative flex-1">
        <div
          ref={packetsContainerRef}
          tabIndex={0}
          // Transparent borders inset the scroll clip away from the focus ring
          // (outline-offset: -1px). Top/bottom get a 4px inset so scrolling rows
          // are clipped a few px clear of the ring line — otherwise a row's badge
          // can scroll up to the ring and its background paints over it. Left/right
          // stay at 1px so the per-row accent bars still hug the edge.
          className="xmpp-console-log absolute inset-0 overflow-y-auto overflow-x-hidden border-x border-y-4 border-transparent"
          onScroll={handleScroll}
          onKeyDown={handleLogKeyDown}
        >
          {entries.length === 0 ? (
            <div className="flex items-center justify-center h-full text-fluux-muted">
              {t('console.noEntries')}. {isConnected ? t('console.trafficWillAppear') : t('console.connectToSeeTraffic')}
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="flex items-center justify-center h-full text-fluux-muted">
              {t('console.noEntriesMatchFilters')}{searchQuery && ` "${searchQuery}"`}
            </div>
          ) : (
            <div
              style={{
                height: virtualizer.getTotalSize(),
                width: '100%',
                position: 'relative',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualizer.getVirtualItems()[0]?.start ?? 0}px)`,
                }}
              >
                {virtualizer.getVirtualItems().map((virtualRow) => {
                  const entry = filteredEntries[virtualRow.index]
                  return (
                    <div
                      key={entry.id}
                      data-index={virtualRow.index}
                      ref={virtualizer.measureElement}
                      data-entry-id={entry.id}
                    >
                      <ConsoleEntry
                        entry={entry}
                        isSelected={entry.id === selectedEntryId}
                        expanded={expandedEntries.has(entry.id)}
                        copyStanzaLabel={copyStanzaLabel}
                        onCopy={handleCopyStanza}
                        onToggle={toggleEntryExpanded}
                        onSelect={setSelectedEntryId}
                      />
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {/* Leave the trailing copy buttons outside the floating control's hit area. */}
        {!autoScroll && filteredEntries.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setAutoScroll(true)
              setSelectedEntryId(null)
              if (filteredEntries.length > 0) {
                virtualizer.scrollToIndex(filteredEntries.length - 1, { align: 'end', behavior: 'smooth' })
              }
            }}
            className="absolute bottom-4 end-14 flex items-center gap-2 px-3 py-2 bg-fluux-brand text-fluux-text-on-accent text-sm font-medium rounded-full shadow-lg hover:bg-fluux-brand/90 transition-colors"
          >
            <ArrowDownToLine className="size-4" />
            {t('console.goToLive')}
          </button>
        )}
      </div>

      {/* Input area */}
      <div className="p-3">
        {error && (
          <div className="text-red-400 text-xs mb-2">{error}</div>
        )}
        <div className="flex gap-2">
          <TextArea
            ref={textareaRef}
            value={inputXml}
            onChange={(e) => setInputXml(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={isConnected ? t('console.enterStanza', { modifier: isMac ? '⌘' : 'Ctrl' }) : t('console.connectToSend')}
            disabled={!isConnected}
            className="flex-1 bg-fluux-bg text-fluux-text text-sm font-mono px-3 py-2 rounded resize-none disabled:opacity-50 disabled:cursor-not-allowed overflow-hidden"
            rows={1}
          />
          <Tooltip content={t('console.sendStanza', { modifier: isMac ? '⌘' : 'Ctrl' })} position="top">
            <button
              type="button"
              onClick={handleSend}
              disabled={!isConnected || !inputXml.trim()}
              className="px-4 bg-fluux-brand text-fluux-text-on-accent rounded hover:bg-fluux-brand/80 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              aria-label={t('console.sendStanza', { modifier: isMac ? '⌘' : 'Ctrl' })}
            >
              <Send className="rtl-mirror size-4" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Server Info Modal */}
      {showServerInfo && serverInfo && (
        <ModalOverlay
          onClose={() => setShowServerInfo(false)}
          focusRef={serverInfoHeadingRef}
          panelProps={{ role: 'dialog', 'aria-modal': true, 'aria-labelledby': serverInfoHeadingId }}
          width="max-w-2xl"
          panelClassName="max-h-[80vh] flex flex-col"
        >
            {/* Modal Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-fluux-bg">
              <div className="flex items-center gap-2">
                <Server className="size-5 text-fluux-brand" />
                <h2 ref={serverInfoHeadingRef} id={serverInfoHeadingId} tabIndex={-1} className="no-focus-ring text-lg font-semibold text-fluux-text">{t('console.serverInformation')}</h2>
              </div>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setShowServerInfo(false)}
                className="p-1 text-fluux-muted hover:text-fluux-text rounded"
              >
                <X className="size-5" />
              </button>
            </div>

            {/* Modal Content */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              {/* Domain */}
              <div>
                <h3 className="text-sm font-medium text-fluux-muted mb-1">Domain</h3>
                <p className="text-fluux-text font-mono">{serverInfo.domain}</p>
              </div>

              {/* Identities */}
              {serverInfo.identities.length > 0 && (
                <div>
                  <h3 className="text-sm font-medium text-fluux-muted mb-2">Identity</h3>
                  <div className="space-y-1">
                    {serverInfo.identities.map((identity, idx) => (
                      <div key={idx} className="text-fluux-text">
                        <span className="font-medium">{identity.name || 'Unknown'}</span>
                        <span className="text-fluux-muted ms-2">({identity.category}/{identity.type})</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Features */}
              <div>
                <h3 className="text-sm font-medium text-fluux-muted mb-2">
                  Features ({serverInfo.features.length})
                </h3>
                <div className="bg-fluux-bg rounded p-3 max-h-64 overflow-y-auto">
                  <div className="grid gap-1">
                    {serverInfo.features.map((feature, idx) => (
                      <code key={idx} className="text-xs text-fluux-text font-mono break-all">
                        {feature}
                      </code>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="px-4 py-3 border-t border-fluux-bg flex justify-end">
              <button
                type="button"
                onClick={() => setShowServerInfo(false)}
                className="px-4 py-2 bg-fluux-bg text-fluux-text rounded hover:bg-fluux-bg/70 transition-colors"
              >
                {t('common.close')}
              </button>
            </div>
        </ModalOverlay>
      )}
    </div>
  )
}
