import { chatArchivePair, messageRowRef } from '@fluux/sdk'
import { searchResultMessageIdentity } from '@/utils/searchResultIdentity'
import { isSpamModerated } from '@/utils/spamModeration'
import { useRef, useEffect, useLayoutEffect, useCallback, useState, useMemo, memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useSearch, useRoomMessageSnapshots, chatStore, roomStore, getLocalPart, setSearchLocale, parseSearchFilters, roomSenderValue, removeSearchFilter, hasTokenFilters } from '@fluux/sdk'
import { useRoomStore, useRosterStore } from '@fluux/sdk/react'
import type { SearchResult, SearchResultContext, SearchFilterType, RoomMessage, SearchFilterToken } from '@fluux/sdk'
import { Avatar } from '../Avatar'
import { RoomAvatar } from '../RoomAvatar'
import { useLocation, useNavigationType } from 'react-router'
import { noteListScroll, listRestoreTop, restoreScroll, sourceOf } from '@/utils/listOrigin'
import { useNavigateToTarget } from '@/hooks/useNavigateToTarget'
import { useListKeyboardNav } from '@/hooks'
import { formatConversationTime } from '@/utils/dateFormat'
import { useDayChange } from '@/hooks/useDayChange'
import { detectRenderLoop, notifyUserInput } from '@/utils/renderLoopDetector'
import { useSettingsStore, type TimeFormat } from '@/stores/settingsStore'
import { useSidebarZone } from './types'
import { Search, SearchX, X, Loader2, ExternalLink, Cloud, Users, MessageSquare, Hash, CalendarDays, AlertTriangle, Filter, User, Link, Image, Paperclip, BarChart3 } from 'lucide-react'
import { applySuggestion, filterChipLabel, operatorSuggestions, type SenderOption } from './searchOperators'
import { TextInput } from '../ui/TextInput'
import { SearchFilterPanel } from './SearchFilterPanel'
import { ListEmpty } from '../ui/ListEmpty'

const SEARCH_ERROR_KEYS = new Map([
  ['Invalid search filters', 'search.panel.invalidFilters'],
  ['Search failed', 'search.errors.failed'],
  ['Server does not support archive search for rooms', 'search.errors.archiveRooms'],
  ['Server does not support archive search. Try searching within a conversation.', 'search.errors.archiveUnsupported'],
  ['Server search failed', 'search.errors.serverFailed'],
  ['The server archive needs words to search', 'search.errors.serverNeedsWords'],
])

const EMPTY_PICKED_FILTERS: string[] = []
const CHIP_ICONS = { link: Link, image: Image, file: Paperclip, poll: BarChart3 } as const

/** The icon of a chip: who for from: and is:, what for has:, a calendar for dates. */
function chipIcon(filter: SearchFilterToken) {
  if (!filter.valid) return AlertTriangle
  if (filter.op === 'from' || filter.op === 'is') return User
  if (filter.op === 'has') return CHIP_ICONS[filter.value.toLowerCase() as keyof typeof CHIP_ICONS] ?? Filter
  return CalendarDays
}

/**
 * Who `from:` can name: in a room scope its occupants by nick, otherwise the
 * one-to-one conversations by JID and the occupants of every joined room.
 */
function senderOptions(scope: string | null): SenderOption[] {
  const options: SenderOption[] = []
  const seen = new Set<string>()
  const add = (value: string, label: string) => {
    if (seen.has(value.toLowerCase())) return
    seen.add(value.toLowerCase())
    options.push({ value, label })
  }
  for (const [jid, room] of roomStore.getState().rooms) {
    if (scope && scope !== jid) continue
    // The reader is from:me, not their own nick
    for (const occupant of room.occupants?.values() ?? []) if (occupant.nick !== room.nickname) add(roomSenderValue(jid, occupant.occupantId ?? '', occupant.nick), scope ? occupant.nick : `${occupant.nick} · ${room.name || jid}`)
  }
  if (!scope || !roomStore.getState().rooms.has(scope)) {
    for (const [jid, entity] of chatStore.getState().conversationEntities) {
      if (!scope || scope === jid) add(jid, entity.name || jid)
    }
  }
  return options
}

function translateSearchError(t: TFunction, message: string): string {
  return t(SEARCH_ERROR_KEYS.get(message) ?? 'search.errors.failed')
}

function getConversationName(conversationId: string): string {
  const room = roomStore.getState().rooms.get(conversationId)
  if (room) return room.name || conversationId
  const entity = chatStore.getState().conversationEntities.get(conversationId)
  return entity?.name || conversationId
}

/** `restore` shows the results at the position of that history entry, as an edge swipe reveals them. */
export function SearchView({ restore }: { restore?: { key: string } } = {}) {
  detectRenderLoop('SearchView')
  const { t, i18n } = useTranslation()
  const {
    query, results: rawResults, isSearching, error, search, clearSearch, previewResult, setPreviewResult,
    isSearchingMAM, mamSearched: archiveRequested, mamResults: rawMamResults, hasMoreMAMResults, mamError, searchScope,
    searchMAM, loadMoreMAMResults, setSearchScope, resultContext,
    searchFilter, setSearchFilter,
    inPrefixSuggestions, isInPrefixActive, selectInPrefixSuggestion, filtersBuilding, pickedFilters = EMPTY_PICKED_FILTERS, setPickedFilters, filtersIncomplete, filtersUnavailable, retryFilters,
  } = useSearch()
  const { navigateToConversation, navigateToRoom } = useNavigateToTarget()
  const inputRef = useRef<HTMLInputElement>(null)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const routedType = useNavigationType()
  const navigationType = restore ? 'POP' : routedType
  const routedKey = useLocation().key
  const entryKey = restore?.key ?? routedKey
  // The results list owns Search's scroll: Back from a chat opened out of it returns here.
  useLayoutEffect(() => {
    const top = listRestoreTop('search', entryKey, navigationType)
    if (top !== null && listRef.current) return restoreScroll(listRef.current, top)
  }, [])
  const [inPrefixHighlight, setInPrefixHighlight] = useState(-1)
  // The query whose operator suggestions Escape dismissed; typing brings them back
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)
  const currentLang = i18n.language.split('-')[0]
  const timeFormat = useSettingsStore((s) => s.timeFormat)
  const zoneRef = useSidebarZone()

  // Numeric dates in after:, before: and on: read in the interface language's order
  useEffect(() => setSearchLocale(i18n.language), [i18n.language])

  // Auto-focus search input on mount
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // Reference-stable row callbacks for the memoized SearchResultItem (lazy-init + latest
  // ref; compiler-proof — useCallback is stripped for JSX-only callbacks, which would
  // break the row memo on every keystroke / selection change).
  const latestRef = useRef({ setPreviewResult, navigateToRoom, navigateToConversation })
  latestRef.current = { setPreviewResult, navigateToRoom, navigateToConversation }
  const rowHandlersRef = useRef<{
    onSelect: (result: SearchResult) => void
    onGoToMessage: (e: React.MouseEvent, result: SearchResult) => void
  } | null>(null)
  if (!rowHandlersRef.current) {
    rowHandlersRef.current = {
      onSelect: (result) => latestRef.current.setPreviewResult(result),
      onGoToMessage: (e, result) => {
        e.stopPropagation()
        latestRef.current.setPreviewResult(null)
        if (result.isRoom) {
          latestRef.current.navigateToRoom(result.conversationId, messageRowRef(searchResultMessageIdentity(result)), { fromList: sourceOf('search') })
        } else {
          const target = chatArchivePair(result) ? messageRowRef(searchResultMessageIdentity(result)) : result.messageId
          latestRef.current.navigateToConversation(result.conversationId, target, { fromList: sourceOf('search') })
        }
      },
    }
  }
  const rowHandlers = rowHandlersRef.current

  const roomResults = useMemo(() => [...rawResults, ...rawMamResults].filter(result => result.isRoom), [rawResults, rawMamResults])
  const matchSnapshots = useMemo<RoomMessage[]>(() => roomResults.map(result => ({
    type: 'groupchat', roomJid: result.conversationId, id: result.messageId, stanzaId: result.stanzaId,
    originId: result.originId, occupantId: result.occupantId, from: result.from, nick: result.nick ?? getLocalPart(result.from),
    body: result.body, timestamp: new Date(result.timestamp), isOutgoing: false,
  })), [roomResults])
  const currentMatches = useRoomMessageSnapshots(undefined, matchSnapshots)
  const hiddenResults = useMemo(() => new Set(roomResults.filter((_, index) => isSpamModerated(currentMatches[index]))
    .map(result => result.indexId)), [roomResults, currentMatches])
  const results = useMemo(() => rawResults.filter(result => !hiddenResults.has(result.indexId)), [rawResults, hiddenResults])
  const mamResults = useMemo(() => rawMamResults.filter(result => !hiddenResults.has(result.indexId)), [rawMamResults, hiddenResults])
  const allResults = useMemo(() => [...results, ...mamResults], [results, mamResults])

  useEffect(() => {
    if (previewResult && hiddenResults.has(previewResult.indexId)) latestRef.current.setPreviewResult(null)
  }, [previewResult, hiddenResults])

  // Read in the same locale the store gets from the effect above
  const parsedInput = useMemo(() => parseSearchFilters(query, i18n.language), [query, i18n.language])
  const pickedChips = useMemo(() => parseSearchFilters('', i18n.language, pickedFilters).filters, [pickedFilters, i18n.language])
  const chips = [...parsedInput.filters, ...pickedChips]
  const hasQuery = !!query.trim() || pickedFilters.length > 0
  const combinedInput = parseSearchFilters(query, i18n.language, pickedFilters)
  const invalidFilters = chips.some(filter => !filter.valid) ||
    (combinedInput.after !== undefined && combinedInput.before !== undefined && combinedInput.after >= combinedInput.before)
  const operatorOptions = useMemo(
    () => (filtersOpen || dismissedFor === query ? [] : operatorSuggestions(query, new Date(),
      /\bfrom:\S*$/i.test(query) ? senderOptions(searchScope) : [])),
    [query, filtersOpen, dismissedFor, searchScope],
  )
  // Dates only narrow a search: alone they leave nothing to look for
  const needsWords = hasQuery && !isInPrefixActive && !combinedInput.text && !hasTokenFilters(combinedInput)
  const archiveNeedsWords = hasQuery && !combinedInput.text && (!searchScope || roomStore.getState().rooms.has(searchScope))
  const suggestionCount = isInPrefixActive ? inPrefixSuggestions.length : operatorOptions.length
  const suggestionsOpen = suggestionCount > 0 && dismissedFor !== query && !filtersOpen

  const { selectedIndex, isKeyboardNav, getItemProps, getItemAttribute, getContainerProps } = useListKeyboardNav({
    enabled: !suggestionsOpen,
    items: allResults,
    onSelect: rowHandlers.onSelect,
    listRef,
    searchInputRef: inputRef,
    getItemId: (result) => encodeURIComponent(result.indexId),
    itemAttribute: 'data-search-result-id',
    zoneRef,
    activateOnAltNav: true,
  })

  // Reset highlight when suggestions change
  useEffect(() => {
    setInPrefixHighlight(-1)
  }, [inPrefixSuggestions, operatorOptions])

  const replaceQuery = useCallback((next: string) => {
    notifyUserInput()
    search(next)
    inputRef.current?.focus()
  }, [search])

  const acceptSuggestion = useCallback((index: number) => {
    if (isInPrefixActive) selectInPrefixSuggestion(inPrefixSuggestions[index])
    else {
      const option = operatorOptions[index]
      if (option.pickedFilter) {
        setPickedFilters([...pickedFilters, option.pickedFilter])
        replaceQuery(applySuggestion(query, { insert: '' }).trimEnd())
      } else replaceQuery(applySuggestion(query, option))
    }
  }, [isInPrefixActive, selectInPrefixSuggestion, inPrefixSuggestions, replaceQuery, query, operatorOptions, pickedFilters, setPickedFilters])

  const handleSuggestionKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!suggestionsOpen) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setInPrefixHighlight((prev) => Math.min(prev + 1, suggestionCount - 1))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setInPrefixHighlight((prev) => Math.max(prev - 1, -1))
      } else if (e.key === 'Enter' && inPrefixHighlight >= 0) {
        e.preventDefault()
        acceptSuggestion(Math.max(inPrefixHighlight, 0))
      } else if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedFor(query)
      }
    },
    [suggestionsOpen, suggestionCount, inPrefixHighlight, acceptSuggestion, isInPrefixActive, clearSearch, query]
  )

  const filterOptions: { key: SearchFilterType; label: string; icon: typeof Users }[] = [
    { key: 'all', label: t('search.filter.all'), icon: Search },
    { key: 'conversations', label: t('search.filter.conversations'), icon: MessageSquare },
    { key: 'rooms', label: t('search.filter.rooms'), icon: Hash },
  ]

  return (
    <div className="flex flex-col h-full">
      {/* Search input */}
      <div className="px-3 pt-3 pb-2">
        <div className="relative">
          <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 size-4 text-fluux-muted pointer-events-none" />
          <TextInput
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              // Each keystroke re-renders this controlled input for the query, then
              // again for the debounced search cycle (isSearching → results) — about
              // 3× per key, which normal typing speed multiplies past the render-loop
              // *warning* threshold with no loop present. Arm the interaction grace,
              // as the composer does; the hard loop-break threshold is unaffected.
              notifyUserInput()
              search(e.target.value)
            }}
            onKeyDown={handleSuggestionKeyDown}
            placeholder={t('search.placeholder')}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggestionsOpen}
            aria-controls={suggestionsOpen ? 'search-suggestions' : undefined}
            aria-activedescendant={suggestionsOpen && inPrefixHighlight >= 0 ? `search-suggestion-${inPrefixHighlight}` : undefined}
            className="w-full ps-8 pe-8 py-1.5 text-sm bg-fluux-bg border border-fluux-border rounded-md
                       text-fluux-text placeholder-fluux-muted"
          />
          {query && (
            <button
              type="button"
              onClick={clearSearch}
              className="absolute end-2 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-fluux-hover text-fluux-muted tap-target"
              aria-label={t('common.clear')}
            >
              <X className="size-3.5" />
            </button>
          )}

          {/* in: and operator autocomplete dropdown */}
          {suggestionsOpen && (
            <div id="search-suggestions" role="listbox" aria-label={t('search.operators.label')}
              className="absolute inset-x-0 top-full mt-1 fluux-popover rounded-md z-50 max-h-48 overflow-y-auto">
              {!isInPrefixActive && operatorOptions.map((option, i) => (
                <button
                  type="button"
                  key={option.id}
                  id={`search-suggestion-${i}`}
                  role="option"
                  aria-selected={i === inPrefixHighlight}
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => acceptSuggestion(i)}
                  className={`w-full px-3 py-1.5 text-start text-sm flex items-center gap-2 transition-colors
                    ${i === inPrefixHighlight ? 'bg-fluux-hover text-fluux-text' : 'text-fluux-muted hover:bg-fluux-hover hover:text-fluux-text'}`}
                >
                  <span className="font-mono text-fluux-text flex-shrink-0 max-w-[45%] truncate">{option.insert}</span>
                  <span className="min-w-0 break-words text-xs">{option.label ?? t(option.hintKey)}</span>
                </button>
              ))}
              {isInPrefixActive && inPrefixSuggestions.map((s, i) => (
                <button
                  type="button"
                  key={s.id}
                  id={`search-suggestion-${i}`}
                  role="option"
                  aria-selected={i === inPrefixHighlight}
                  tabIndex={-1}
                  onClick={() => selectInPrefixSuggestion(s)}
                  className={`w-full px-3 py-1.5 text-start text-sm flex items-center gap-2 transition-colors
                    ${i === inPrefixHighlight ? 'bg-fluux-hover text-fluux-text' : 'text-fluux-muted hover:bg-fluux-hover hover:text-fluux-text'}`}
                >
                  <Avatar identifier={s.id} name={s.name} size="xs" />
                  <span className="truncate flex-1">{s.name}</span>
                  {s.isRoom ? (
                    <Hash className="size-3 text-fluux-muted flex-shrink-0" />
                  ) : (
                    <MessageSquare className="size-3 text-fluux-muted flex-shrink-0" />
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Scope and filter chips: each removes its scope or operator */}
      {(searchScope || chips.length > 0) && (
        <ul className="flex flex-wrap items-center gap-1 px-3 pb-1" aria-label={t('search.chip.list')}>
          {searchScope && (
            <li className="flex items-center gap-0.5 min-w-0 max-w-full text-xs bg-fluux-hover rounded ps-2 text-fluux-muted">
              <span className="truncate">{t('search.scopeLabel', { name: getConversationName(searchScope) })}</span>
              <button
                type="button"
                onClick={() => setSearchScope(null)}
                className="p-0.5 rounded hover:bg-fluux-hover-strong text-fluux-muted flex-shrink-0 tap-target"
                aria-label={t('search.clearScope')}
                title={t('search.clearScope')}
              >
                <X className="size-3" />
              </button>
            </li>
          )}
          {chips.map((filter, index) => {
            const label = filterChipLabel(filter, t, currentLang)
            const Icon = chipIcon(filter)
            return (
              <li key={`${index}-${filter.raw}`}
                className={`flex items-center gap-1 min-w-0 max-w-full text-xs rounded ps-2 ${filter.valid
                  ? 'bg-fluux-brand/15 text-fluux-text' : 'bg-fluux-red/20 text-fluux-error'}`}
                title={filter.valid ? undefined : t('search.chip.invalid', { filter: filter.raw })}
              >
                <Icon className="size-3 flex-shrink-0" aria-hidden />
                <span className="truncate">{label}</span>
                {!filter.valid && <span>{t('search.chip.invalid', { filter: filter.raw })}</span>}
                <button
                  type="button"
                  onClick={() => {
                    if (index < parsedInput.filters.length) replaceQuery(removeSearchFilter(query, filter))
                    else setPickedFilters(pickedFilters.filter((_, pickedIndex) => pickedIndex !== index - parsedInput.filters.length))
                    inputRef.current?.focus()
                  }}
                  className="p-0.5 rounded hover:bg-fluux-hover-strong flex-shrink-0 tap-target"
                  aria-label={t('search.chip.remove', { label })}
                  title={t('search.chip.remove', { label })}
                >
                  <X className="size-3" />
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className="px-3 pb-2">
        <button type="button" aria-haspopup="dialog" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(true)}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md bg-fluux-hover text-fluux-text hover:bg-fluux-hover-strong">
          <Filter className="size-3.5" aria-hidden />{t('search.panel.title')}
        </button>
      </div>
      {filtersOpen && <SearchFilterPanel filters={chips.map(filter => filter.raw)} senders={senderOptions(searchScope)}
        onApply={next => { setPickedFilters(next); search(parsedInput.text) }} onClose={() => { setFiltersOpen(false); inputRef.current?.focus() }} />}

      {/* Type filter pills */}
      {hasQuery && !isInPrefixActive && (
        <div className="flex flex-wrap items-center gap-1 px-3 pb-1">
          {filterOptions.map(({ key, label, icon: Icon }) => (
            <button
              type="button"
              key={key}
              onClick={() => setSearchFilter(key)}
              className={`text-xs rounded-full px-2.5 py-0.5 transition-colors flex items-center gap-1 ${
                searchFilter === key
                  ? 'bg-fluux-brand text-fluux-text-on-accent'
                  : 'bg-fluux-hover text-fluux-muted hover:text-fluux-text'
              }`}
            >
              <Icon className="size-3" />
              {label}
            </button>
          ))}
        </div>
      )}

      {/* Results area */}
      <div ref={listRef} onScroll={(e) => noteListScroll('search', entryKey, e.currentTarget.scrollTop)} className="flex-1 overflow-y-auto px-1" {...getContainerProps()}>
        {isSearching && (
          <div className="flex items-center justify-center gap-2 py-8 text-fluux-muted text-sm">
            <Loader2 className="size-4 animate-spin" />
            {t('search.searching')}
          </div>
        )}

        {!isSearching && filtersBuilding && (
          <p role="status" className="flex items-start gap-2 mx-2 my-3 p-2 rounded bg-fluux-hover text-xs text-fluux-muted">
            <Loader2 className="size-3.5 mt-0.5 flex-shrink-0 animate-spin" aria-hidden />
            {t('search.filtersBuilding')}
          </p>
        )}

        {!isSearching && filtersIncomplete && <p role="status" className="mx-2 my-3 text-xs text-fluux-muted">{t('search.panel.incomplete')}</p>}
        {!isSearching && filtersUnavailable && <div role="alert" className="mx-2 my-3 text-sm text-fluux-error">
          <p>{t('search.panel.unavailable')}</p><p>{filtersUnavailable}</p>
          <button type="button" className="underline py-2" onClick={retryFilters}>{t('chat.retry')}</button>
        </div>}
        {!isSearching && invalidFilters && <p role="alert" className="mx-2 my-3 text-sm text-fluux-error">{t('search.panel.invalidFilters')}</p>}

        {!isSearching && !invalidFilters && needsWords && (
          <ListEmpty icon={Filter} title={t('search.needsWords')} />
        )}

        {!isSearching && !isInPrefixActive && !filtersBuilding && !needsWords && !invalidFilters && !error && !filtersUnavailable && hasQuery && results.length === 0 && mamResults.length === 0 && !isSearchingMAM && (
          <ListEmpty icon={SearchX} title={t('search.panel.localEmpty')} />
        )}

        {error && !invalidFilters && (
          <div className="text-center py-4 text-red-400 text-sm">{translateSearchError(t, error)}</div>
        )}

        {!isSearchingMAM && !mamError && mamResults.length === 0 && archiveRequested && <p role="status" className="mx-2 my-3 text-xs text-fluux-muted">
          {t(hasMoreMAMResults ? 'search.panel.pageEmpty' : 'search.panel.archiveEmpty')}
        </p>}

        {/* Local results */}
        {!isSearching && results.length > 0 && (
          <div className="space-y-0.5">
            {results.map((result, index) => (
              <SearchResultItem
                key={result.indexId}
                result={result}
                context={resultContext.get(result.indexId)}
                isActive={previewResult?.indexId === result.indexId}
                isSelected={selectedIndex === index}
                isKeyboardNav={isKeyboardNav}
                onSelect={rowHandlers.onSelect}
                onGoToMessage={rowHandlers.onGoToMessage}
                {...getItemProps(index)}
                {...getItemAttribute(index)}
                currentLang={currentLang}
                timeFormat={timeFormat}
              />
            ))}
          </div>
        )}

        {!isSearching && !invalidFilters && !needsWords && archiveNeedsWords && <p className="mx-2 my-3 text-xs text-fluux-muted">{t('search.errors.serverNeedsWords')}</p>}

        {/* MAM search button */}
        {!isSearching && !isInPrefixActive && !needsWords && !invalidFilters && !archiveNeedsWords && hasQuery && !isSearchingMAM && !hasMoreMAMResults && mamResults.length === 0 && (
          <div className="px-2 py-3">
            <button
              type="button"
              onClick={searchMAM}
              className="w-full flex items-center justify-center gap-2 py-2 text-sm text-fluux-muted
                         hover:text-fluux-text hover:bg-fluux-hover rounded-md transition-colors"
            >
              <Cloud className="size-4" />
              {t('search.searchServer')}
            </button>
          </div>
        )}

        {/* MAM search loading */}
        {isSearchingMAM && (
          <div className="flex items-center justify-center gap-2 py-4 text-fluux-muted text-sm">
            <Loader2 className="size-4 animate-spin" />
            {t('search.searchingServer')}
          </div>
        )}

        {/* MAM results */}
        {mamResults.length > 0 && (
          <div className="space-y-0.5">
            <div className="px-2 pt-2 pb-1">
              <span className="text-xs text-fluux-muted font-medium flex items-center gap-1">
                <Cloud className="size-3" />
                {t('search.serverResults')}
              </span>
            </div>
            {mamResults.map((result, i) => {
              const globalIndex = results.length + i
              return (
                <SearchResultItem
                  key={result.indexId}
                  result={result}
                  context={resultContext.get(result.indexId)}
                  isActive={previewResult?.indexId === result.indexId}
                  isSelected={selectedIndex === globalIndex}
                  isKeyboardNav={isKeyboardNav}
                  onSelect={rowHandlers.onSelect}
                  onGoToMessage={rowHandlers.onGoToMessage}
                  {...getItemProps(globalIndex)}
                  {...getItemAttribute(globalIndex)}
                  currentLang={currentLang}
                  timeFormat={timeFormat}
                />
              )
            })}
          </div>
        )}

        {/* Load more MAM results */}
        {hasMoreMAMResults && !isSearchingMAM && (
          <div className="px-2 py-2">
            <button
              type="button"
              onClick={loadMoreMAMResults}
              className="w-full flex items-center justify-center gap-2 py-1.5 text-xs text-fluux-muted
                         hover:text-fluux-text hover:bg-fluux-hover rounded-md transition-colors"
            >
              {t('search.loadMore')}
            </button>
          </div>
        )}

        {/* MAM error */}
        {mamError && (
          <div className="text-center py-2 px-3 text-fluux-muted text-xs">{translateSearchError(t, mamError)}</div>
        )}

        {!hasQuery && <ListEmpty icon={Search} title={t('search.hint')} />}
      </div>
    </div>
  )
}

interface SearchResultItemProps {
  result: SearchResult
  context?: SearchResultContext
  isActive: boolean
  isSelected: boolean
  isKeyboardNav: boolean
  onSelect: (result: SearchResult) => void
  onGoToMessage: (e: React.MouseEvent, result: SearchResult) => void
  onMouseEnter?: (e: React.MouseEvent) => void
  onMouseMove?: (e: React.MouseEvent) => void
  'data-selected'?: boolean
  'data-search-result-id'?: string
  currentLang: string
  timeFormat: TimeFormat
}

export const SearchResultItem = memo(function SearchResultItem({ result, context, isActive, isSelected, isKeyboardNav, onSelect, onGoToMessage, onMouseEnter, onMouseMove, currentLang, timeFormat, ...rest }: SearchResultItemProps) {
  // Self-source t (like ContactItem/RoomItem/OccupantRow) — a t passed as a prop is a
  // fresh function each parent render and would break this row's memo.
  const { t } = useTranslation()
  // Re-render when the local day rolls over: this row's timestamp label is relative
  // ("Yesterday" / a time-of-day for today), and the row is memoized, so nothing
  // else would re-evaluate it after midnight.
  useDayChange()
  const timestamp = new Date(result.timestamp)

  const highlighted = isActive || isSelected

  // Resolve the avatar REACTIVELY (per-key store subscription) — a render-time
  // roomStore/rosterStore getState() read freezes this memoized row on the
  // letter-avatar fallback when the profile-details / room-avatar fetch resolves AFTER the
  // row first rendered (frozen-derived-value-in-a-memo class; cf. useReferencedMessage).
  const roomAvatar = useRoomStore((s) => s.rooms.get(result.conversationId)?.avatar)
  const contactAvatar = useRosterStore((s) => s.contacts.get(result.conversationId)?.avatar)
  const snapshots = useMemo(() => [...context?.before ?? [], ...context?.after ?? []]
    .map(message => message.roomMessage).filter((message): message is RoomMessage => !!message), [context])
  const currentSnapshots = useRoomMessageSnapshots(result.isRoom ? result.conversationId : undefined, snapshots)
  const currentContext = new Map(snapshots.map((message, index) => [message, currentSnapshots[index]]))
  const resolveContext = (message: SearchResultContext['before'][number]) =>
    message.roomMessage ? currentContext.get(message.roomMessage) ?? message : message

  return (
    // Keyboard activation (Arrow + Enter) lives on the list container via
    // useListKeyboardNav — see SearchView's getContainerProps / onSelect.
    // The row is therefore a plain div (matching ConversationItem) so it can
    // host the real "Go to message" button without nesting <button> in <button>.
    // itemProps/itemAttribute are spread at the call site so the row receives flat,
    // reference-stable props (onMouseEnter/onMouseMove cached by id) — the memo bails
    // unless THIS row's data actually changes.
    <div
      {...rest}
      onMouseEnter={onMouseEnter}
      onMouseMove={onMouseMove}
      onClick={() => onSelect(result)}
      className={`w-full px-2 py-1.5 rounded flex items-start gap-2.5 text-start cursor-pointer
                 transition-colors group/result ${
                   highlighted
                     ? 'bg-fluux-hover text-fluux-text'
                     : isKeyboardNav
                       ? 'text-fluux-muted'
                       : 'text-fluux-muted hover:bg-fluux-hover hover:text-fluux-text'
                 }`}
    >
      {/* Avatar / icon — rooms are rounded-squares (with a Hash fallback), people are circles. */}
      <div className="flex-shrink-0 mt-0.5">
        {result.isRoom ? (
          <RoomAvatar
            identifier={result.conversationId}
            name={result.conversationName}
            avatarUrl={roomAvatar}
            size="xs"
          />
        ) : (
          <Avatar
            identifier={result.conversationId}
            name={result.conversationName}
            avatarUrl={contactAvatar}
            size="xs"
          />
        )}
      </div>

      {/* Content */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-fluux-text truncate">
            {result.conversationName}
          </span>
          <div className="flex items-center gap-1 flex-shrink-0">
            {result.source === 'mam' && (
              <Cloud className="size-3 text-fluux-muted" />
            )}
            <span className="text-xs text-fluux-muted">
              {formatConversationTime(timestamp, t, currentLang, timeFormat)}
            </span>
            <button
              type="button"
              onClick={(e) => onGoToMessage(e, result)}
              className="p-0.5 rounded opacity-0 group-hover/result:opacity-100 focus-visible:opacity-100 touch:opacity-100 transition-opacity hover:bg-fluux-hover-strong tap-target"
              title={t('search.goToMessage')}
            >
              <ExternalLink className="size-3 text-fluux-muted" />
            </button>
          </div>
        </div>
        {/* Context before */}
        {context?.before.map(resolveContext).filter(msg => !isSpamModerated(msg)).map((msg, i) => (
          <ContextLine key={`before-${i}`} body={msg.body} isRetracted={msg.isRetracted} nick={msg.nick} from={msg.from} isRoom={result.isRoom} />
        ))}
        {/* Match snippet */}
        {result.matchSnippet && (
          <HighlightedSnippet snippet={result.matchSnippet} nick={result.isRoom ? result.nick : undefined} />
        )}
        {/* Context after */}
        {context?.after.map(resolveContext).filter(msg => !isSpamModerated(msg)).map((msg, i) => (
          <ContextLine key={`after-${i}`} body={msg.body} isRetracted={msg.isRetracted} nick={msg.nick} from={msg.from} isRoom={result.isRoom} />
        ))}
      </div>
    </div>
  )
})

/**
 * One line of conversation context around a search hit.
 *
 * A retracted neighbour shows the same localized "message deleted" notice the
 * sidebar and the notifications use, in italic, rather than its `body`: the
 * cache keeps that body so the bubble can be replaced in place, so rendering it
 * here would resurface text the sender deleted. Known retractions are excluded
 * when local or archive results are projected, so the notice appears only in
 * the surrounding context.
 */
function ContextLine({
  body,
  isRetracted,
  nick,
  from,
  isRoom,
}: {
  body: string
  isRetracted?: boolean
  nick?: string
  from: string
  isRoom: boolean
}) {
  const { t } = useTranslation()
  if (!isRetracted && !body) return null
  const senderName = isRoom ? nick : getLocalPart(from)
  const truncated = body.length > 80 ? body.slice(0, 80) + '…' : body
  return (
    <p className="text-xs text-fluux-muted/60 line-clamp-1 mt-0.5">
      {senderName && <span className="font-medium">{senderName}: </span>}
      {isRetracted ? <span className="italic">{t('chat.messageDeleted')}</span> : truncated}
    </p>
  )
}

function HighlightedSnippet({
  snippet,
  nick,
}: {
  snippet: { text: string; matchStart: number; matchEnd: number }
  nick?: string
}) {
  const before = snippet.text.slice(0, snippet.matchStart)
  const match = snippet.text.slice(snippet.matchStart, snippet.matchEnd)
  const after = snippet.text.slice(snippet.matchEnd)

  return (
    <p className="text-xs text-fluux-muted line-clamp-1 mt-0.5">
      {nick && <span className="font-medium text-fluux-text">{nick}: </span>}
      {before}
      {match && (
        <mark className="search-match px-0.5">
          {match}
        </mark>
      )}
      {after}
    </p>
  )
}
