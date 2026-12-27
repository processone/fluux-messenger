import { useState, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { SupportedLanguage } from '@/i18n/languages'
import {
  classifyLocalizedTerm,
  localizedSearchTerms,
  prepareLocalizedQuery,
  type LocalizedMatchTier,
  type LocalizedQuery,
  type LocalizedSearchTerm,
  type LocalizedSearchTerms,
} from '@/emoji-search/localTerms'
import { loadEmojiSearchPack, resolveEmojiSearchLocale } from '@/emoji-search/packLoader'

export interface EmojiMatch {
  id: string
  /** In the app language when its pack names this emoji, otherwise in English. */
  name: string
  native: string
}

export interface EmojiAutocompleteState {
  isActive: boolean
  query: string
  triggerIndex: number
  selectedIndex: number
  /** Counts Up/Down moves made by the key handler; lets the menu tell a handled move from a reset. */
  navSerial?: number
  matches: EmojiMatch[]
}

export interface EmojiAutocompleteDataEntry {
  name: string
  keywords?: string[]
  skins?: Array<{ native?: string }>
}

export interface EmojiAutocompleteData {
  emojis?: Record<string, EmojiAutocompleteDataEntry>
}

export interface EmojiAutocompleteTrigger {
  query: string
  /** Whether the shortcode was terminated by a closing colon, as in `:+1:`. */
  closed: boolean
  triggerIndex: number
  token: string
  identity: string
}

export interface EmojiCompletion {
  newText: string
  newCursorPosition: number
}

const MAX_EMOJI_MATCHES = 8
/**
 * A single ASCII character after the colon is an emoticon (`:D`, `:p`, `:3`), not a
 * shortcode prefix. Matching those would open completion on almost every one and
 * let it swallow the Enter meant to send the message, so require two characters.
 */
const MIN_EMOJI_QUERY_LENGTH = 2

export function normalizeEmojiSearchText(value: string): string {
  return value.normalize('NFKC').toLowerCase()
}

/** A database entry flattened to just what matching and rendering need. */
export interface EmojiCandidate {
  id: string
  name: string
  native: string
  keywords?: string[]
  /** The emoji's name and keywords in the app language, when its pack has them. */
  local?: LocalizedSearchTerm
}

/** Every emoji matching `query`, plus the query they were matched against. */
export interface EmojiCandidatePool {
  /** Normalized, so it can be compared against the next normalized query. */
  query: string
  /** The same query in the app-language normalization, which narrows separately. */
  localQuery?: string
  candidates: EmojiCandidate[]
  /** The app-language terms the candidates were matched with, if any. */
  terms?: LocalizedSearchTerms
}

/** Pure: find the emoji shortcode token immediately before the caret. */
export function matchEmojiAutocompleteTrigger(
  text: string,
  cursorPosition: number,
): EmojiAutocompleteTrigger | null {
  const beforeCursor = text.slice(0, cursorPosition)
  let colonIndex = -1

  for (let index = beforeCursor.length - 1; index >= 0; index--) {
    if (beforeCursor[index] === ':') {
      if (index === 0 || /\s/.test(beforeCursor[index - 1])) {
        colonIndex = index
        break
      }
    }

    if (/\s/.test(beforeCursor[index])) break
  }

  if (colonIndex === -1) return null

  const token = beforeCursor.slice(colonIndex + 1)
  if (/\s/.test(token)) return null

  // A trailing colon terminates the shortcode — it is punctuation, not query
  // text — so `:+1:` searches for "+1" the same way `:+1` does.
  const closed = token.endsWith(':')
  const query = closed ? token.slice(0, -1) : token
  // The two-character floor only guards the open form, where `:D` and `:p` are
  // emoticons rather than shortcode prefixes. Nobody types `:v:` as a smiley. One
  // character outside ASCII is no emoticon and can be a whole app-language name,
  // such as 猫, which completes only when a name matches it exactly.
  const emoticon = !closed && query.length < MIN_EMOJI_QUERY_LENGTH && query.charCodeAt(0) < 0x80
  if (query.length === 0 || emoticon) return null

  return {
    query: normalizeEmojiSearchText(query),
    closed,
    triggerIndex: colonIndex,
    token,
    identity: JSON.stringify([colonIndex, token]),
  }
}

type EmojiAutocompleteDataModule = { default: EmojiAutocompleteData }
type EmojiAutocompleteDataLoader = () => Promise<EmojiAutocompleteDataModule>

/** Load emoji data without leaking import failures into the composer or console. */
export async function loadEmojiAutocompleteData(
  loader: EmojiAutocompleteDataLoader = () => import('@emoji-mart/data'),
): Promise<EmojiAutocompleteData | null> {
  try {
    const module = await loader()
    return module.default
  } catch {
    return null
  }
}

/** Keep asynchronous data loading independent from trigger parsing and result matching. */
function useEmojiAutocompleteData(enabled: boolean): EmojiAutocompleteData | null {
  const [emojiData, setEmojiData] = useState<EmojiAutocompleteData | null>(null)

  useEffect(() => {
    if (!enabled || emojiData) return

    let cancelled = false
    void loadEmojiAutocompleteData().then((data) => {
      if (!cancelled && data) setEmojiData(data)
    })

    return () => {
      cancelled = true
    }
  }, [enabled, emojiData])

  return emojiData
}

/**
 * The app language's emoji names and keywords, from the pack the picker searches.
 * Null while the pack loads, when it failed to load, and for English. A failed load is
 * retried on the next trigger.
 */
function useLocalizedEmojiTerms(
  enabled: boolean,
  locale: SupportedLanguage | undefined,
): LocalizedSearchTerms | null {
  const [loaded, setLoaded] = useState<{ locale: SupportedLanguage; terms: LocalizedSearchTerms } | null>(null)
  const terms = loaded !== null && loaded.locale === locale ? loaded.terms : null

  useEffect(() => {
    if (!enabled || !locale || terms) return

    let cancelled = false
    void loadEmojiSearchPack(locale).then((pack) => {
      if (!cancelled && pack) setLoaded({ locale, terms: localizedSearchTerms(pack) })
    })

    return () => {
      cancelled = true
    }
  }, [enabled, locale, terms])

  return terms
}

/** Length of the shortest keyword the query is a prefix of, or null when none match. */
function shortestKeywordPrefixLength(
  keywords: string[] | undefined,
  normalizedQuery: string,
): number | null {
  let shortest: number | null = null

  for (const keyword of keywords ?? []) {
    const normalized = normalizeEmojiSearchText(keyword)
    if (!normalized.startsWith(normalizedQuery)) continue
    if (shortest === null || normalized.length < shortest) shortest = normalized.length
  }

  return shortest
}

/** A query normalized once for both the English catalog and the app-language terms. */
interface EmojiQuery {
  normalized: string
  local?: LocalizedQuery
}

function prepareEmojiQuery(query: string): EmojiQuery {
  return { normalized: normalizeEmojiSearchText(query), local: prepareLocalizedQuery(query) }
}

interface EmojiScore {
  rank: number
  matchLength: number
}

/**
 * Ranks of the app-language tiers the picker uses, between the English ones: exact
 * names, name words and keywords lead English shortcode and keyword prefixes, as in the
 * picker, and word prefixes lead English name substrings.
 */
const LOCALIZED_RANKS: Record<LocalizedMatchTier, number> = {
  exactName: 1,
  namePhrase: 2,
  exactKeyword: 3,
  bothPrefix: 6,
  namePrefix: 7,
  keywordPrefix: 8,
  loose: 10,
}

/**
 * Score one candidate's English shortcode, keywords and name, or null if none match.
 * Exact shortcode matches come first, followed by shortcode prefixes, keyword prefixes,
 * and name matches. Within a tier the query covering more of the matched text wins, so
 * "thumbs" prefers `thumbsup` over `thumbsdown` and "hea" prefers `heart` over
 * `heart_decoration`, rather than falling back to how the shortcodes happen to sort.
 */
function scoreEnglish(candidate: EmojiCandidate, normalizedQuery: string): EmojiScore | null {
  const normalizedId = normalizeEmojiSearchText(candidate.id)

  if (normalizedId === normalizedQuery) return { rank: 0, matchLength: normalizedId.length }
  if (normalizedId.startsWith(normalizedQuery)) return { rank: 4, matchLength: normalizedId.length }

  const keywordLength = shortestKeywordPrefixLength(candidate.keywords, normalizedQuery)
  if (keywordLength !== null) return { rank: 5, matchLength: keywordLength }

  const normalizedName = normalizeEmojiSearchText(candidate.name)
  if (normalizedName.includes(normalizedQuery)) return { rank: 9, matchLength: normalizedName.length }

  return null
}

/** Within an app-language tier the shorter local name wins, as the query covers more of it. */
function scoreLocalized(term: LocalizedSearchTerm, query: LocalizedQuery): EmojiScore | null {
  const tier = classifyLocalizedTerm(term, query)
  return tier ? { rank: LOCALIZED_RANKS[tier], matchLength: term.name.length } : null
}

/** A candidate's better score of its English and app-language matches, or null if neither matches. */
function scoreEmojiCandidate(candidate: EmojiCandidate, query: EmojiQuery): EmojiScore | null {
  const english = scoreEnglish(candidate, query.normalized)
  const local = candidate.local && query.local ? scoreLocalized(candidate.local, query.local) : null
  if (!english || !local) return english ?? local
  return local.rank < english.rank ? local : english
}

/**
 * Every emoji matching `query`, narrowed from `previous` when possible.
 *
 * Each predicate is monotonic over query prefixes — anything matching `heart`
 * also matches `hea` — so extending a query can only ever shrink the match set,
 * and the next set can be filtered from the previous one instead of rescanning
 * all ~1900 emojis. The guard compares *normalized* queries because NFKC
 * composition is not prefix-preserving: normalized `café` does not start with
 * normalized `cafe`, so there the set grows and only a full scan is correct.
 *
 * The app-language predicates are substring tests on the picker's normalization of
 * the same query, which keeps compatibility characters such as ！ that NFKC folds, so
 * both normalized forms must extend the previous ones. A pool built with other
 * app-language terms, or none, says nothing about these terms' matches and is rescanned.
 *
 * The pool deliberately holds every match rather than the visible top eight: a
 * candidate ranked below the cut for a short query can rank first once the query
 * grows, so narrowing a limited set would lose it.
 */
export function emojiCandidatePool(
  data: EmojiAutocompleteData,
  query: string,
  previous?: EmojiCandidatePool,
  terms?: LocalizedSearchTerms,
): EmojiCandidatePool {
  const emojiQuery = prepareEmojiQuery(query)
  const normalizedQuery = emojiQuery.normalized
  const localQuery = emojiQuery.local?.normalized
  const canNarrow =
    previous !== undefined &&
    previous.query.length > 0 &&
    previous.terms === terms &&
    normalizedQuery.startsWith(previous.query) &&
    (localQuery ?? '').startsWith(previous.localQuery ?? '')

  if (canNarrow) {
    return {
      query: normalizedQuery,
      localQuery,
      candidates: previous.candidates.filter(
        (candidate) => scoreEmojiCandidate(candidate, emojiQuery) !== null
      ),
      terms,
    }
  }

  const emojis = data.emojis
  if (!normalizedQuery || !emojis) return { query: normalizedQuery, localQuery, candidates: [], terms }

  const candidates: EmojiCandidate[] = []
  for (const [id, emoji] of Object.entries(emojis)) {
    const native = emoji.skins?.[0]?.native
    if (!native) continue

    const candidate: EmojiCandidate = {
      id, name: emoji.name, native, keywords: emoji.keywords, local: terms?.get(id),
    }
    if (scoreEmojiCandidate(candidate, emojiQuery) !== null) candidates.push(candidate)
  }

  return { query: normalizedQuery, localQuery, candidates, terms }
}

/** Order a pool's candidates best-match-first. The caller applies any display limit. */
export function rankEmojiCandidates(candidates: EmojiCandidate[], query: string): EmojiMatch[] {
  const emojiQuery = prepareEmojiQuery(query)

  return candidates
    .map((candidate) => ({ candidate, score: scoreEmojiCandidate(candidate, emojiQuery) }))
    .filter((entry): entry is { candidate: EmojiCandidate; score: EmojiScore } => entry.score !== null)
    .sort(
      (a, b) =>
        a.score.rank - b.score.rank ||
        a.score.matchLength - b.score.matchLength ||
        a.candidate.id.localeCompare(b.candidate.id)
    )
    .map(({ candidate }) => ({
      id: candidate.id,
      name: candidate.local?.label ?? candidate.name,
      native: candidate.native,
    }))
}

/**
 * Match and rank emoji suggestions independently of the source data's insertion order.
 * The result limit is applied only after all candidates are ranked.
 */
export function matchEmojiAutocomplete(
  data: EmojiAutocompleteData,
  query: string,
  terms?: LocalizedSearchTerms,
  limit = MAX_EMOJI_MATCHES,
): EmojiMatch[] {
  if (limit <= 0) return []

  return rankEmojiCandidates(emojiCandidatePool(data, query, undefined, terms).candidates, query).slice(0, limit)
}

/** Emoji whose app-language name is exactly `query`, for a one-character token such as 猫. */
function matchExactLocalNames(
  data: EmojiAutocompleteData,
  query: string,
  terms: LocalizedSearchTerms | undefined,
): EmojiMatch[] {
  const localQuery = prepareLocalizedQuery(query)
  if (!terms || !localQuery || !data.emojis) return []

  const candidates: EmojiCandidate[] = []
  for (const term of terms.values()) {
    const emoji = term.name === localQuery.normalized ? data.emojis[term.id] : undefined
    const native = emoji?.skins?.[0]?.native
    if (emoji && native) candidates.push({ id: term.id, name: emoji.name, native, local: term })
  }

  return rankEmojiCandidates(candidates, query).slice(0, MAX_EMOJI_MATCHES)
}

/** The emoji whose shortcode is exactly `query`, used to resolve a closed `:name:`. */
export function findExactEmojiShortcode(
  data: EmojiAutocompleteData,
  query: string,
): EmojiMatch | null {
  const normalizedQuery = normalizeEmojiSearchText(query)
  if (!normalizedQuery || !data.emojis) return null

  for (const [id, emoji] of Object.entries(data.emojis)) {
    const native = emoji.skins?.[0]?.native
    if (native && normalizeEmojiSearchText(id) === normalizedQuery) {
      return { id, name: emoji.name, native }
    }
  }

  return null
}

/**
 * Hook for inline emoji autocomplete in the message composer.
 *
 * Detects `:` followed by characters and matches them against the @emoji-mart/data
 * shortcodes, keywords and names, and against the app language's names and keywords
 * from the pack the emoji picker searches.
 */
export function useEmojiAutocomplete(
  text: string,
  /** `null` when the caret is unknown for the current text — no trigger is possible. */
  cursorPosition: number | null,
): {
  state: EmojiAutocompleteState
  selectMatch: (index: number) => EmojiCompletion
  completeClosedShortcode: (text: string, cursorPosition: number) => EmojiCompletion | null
  moveSelection: (direction: 'up' | 'down') => void
  dismiss: () => void
} {
  // The selection follows its emoji rather than its row, so the app-language pack
  // re-ranking an open list does not move the highlight onto another emoji. It
  // belongs to one token: a changed token starts with the first match again.
  const [selection, setSelection] = useState<{ identity: string; id: string } | null>(null)
  const [navSerial, setNavSerial] = useState(0)
  const { i18n } = useTranslation()
  const locale = resolveEmojiSearchLocale(i18n.resolvedLanguage)
  const [dismissedTriggerIdentity, setDismissedTriggerIdentity] = useState<string | null>(null)
  const trigger = useMemo(
    () => (cursorPosition === null ? null : matchEmojiAutocompleteTrigger(text, cursorPosition)),
    [text, cursorPosition],
  )
  const triggerIdentity = trigger?.identity ?? null
  const isTriggerActive = trigger !== null && triggerIdentity !== dismissedTriggerIdentity
  const query = trigger?.query ?? ''
  const triggerIndex = trigger?.triggerIndex ?? -1
  const emojiData = useEmojiAutocompleteData(isTriggerActive)
  const localizedTerms = useLocalizedEmojiTerms(isTriggerActive, locale)
  // Matching starts from the token as typed: each vocabulary applies its own
  // normalization. A closing colon resolves only English shortcodes, so a closed
  // token keeps its English-only suggestions and `:yeux:` still sends as typed.
  const matchQuery = trigger === null ? '' : trigger.closed ? trigger.token.slice(0, -1) : trigger.token
  const matchTerms = trigger?.closed ? undefined : localizedTerms ?? undefined
  const selectedId = selection !== null && selection.identity === triggerIdentity ? selection.id : null

  // Extending a query only ever shrinks the match set, so each keystroke filters
  // the previous candidates instead of rescanning the whole database. The cache is
  // a pure optimization — `emojiCandidatePool` falls back to a full scan whenever
  // the previous pool cannot cover the new query — so a stale or dropped entry can
  // only cost time, never change the result.
  const poolRef = useRef<EmojiCandidatePool | undefined>(undefined)
  const ranked = useMemo((): EmojiMatch[] => {
    if (!isTriggerActive || !emojiData || !matchQuery) return []
    if (!trigger?.closed && Array.from(matchQuery).length === 1) {
      return matchExactLocalNames(emojiData, matchQuery, matchTerms)
    }

    const pool = emojiCandidatePool(emojiData, matchQuery, poolRef.current, matchTerms)
    poolRef.current = pool

    return rankEmojiCandidates(pool.candidates, matchQuery)
  }, [isTriggerActive, matchQuery, emojiData, matchTerms, trigger?.closed])
  // A chosen emoji that re-ranking pushed below the cut takes the last row, so Enter
  // still inserts the emoji the user picked.
  const matches = useMemo((): EmojiMatch[] => {
    const visible = ranked.slice(0, MAX_EMOJI_MATCHES)
    if (selectedId === null || visible.some((match) => match.id === selectedId)) return visible
    const selected = ranked.find((match) => match.id === selectedId)
    return selected ? [...visible.slice(0, MAX_EMOJI_MATCHES - 1), selected] : visible
  }, [ranked, selectedId])
  const selectedIndex = Math.max(0, matches.findIndex((match) => match.id === selectedId))

  // A changed token represents a new completion interaction, even at the same position.
  // Coming back to an earlier token, by typing a character and deleting it, starts at
  // the first match too rather than reviving the emoji chosen before.
  useEffect(() => {
    setDismissedTriggerIdentity((dismissedIdentity) =>
      dismissedIdentity !== null && dismissedIdentity !== triggerIdentity
        ? null
        : dismissedIdentity
    )
    setSelection((current) => (current !== null && current.identity !== triggerIdentity ? null : current))
  }, [triggerIdentity])

  const selectMatch = (index: number): { newText: string; newCursorPosition: number } => {
    const match = matches[index]
    if (!match || cursorPosition === null) {
      return { newText: text, newCursorPosition: cursorPosition ?? text.length }
    }

    // Replace :query with the emoji character
    const beforeTrigger = text.slice(0, triggerIndex)
    const afterCursor = text.slice(cursorPosition)
    const replacement = match.native
    const newText = beforeTrigger + replacement + afterCursor
    const newCursorPosition = triggerIndex + replacement.length

    return { newText, newCursorPosition }
  }

  /**
   * Resolve `:name:` the moment the closing colon lands, the way every other
   * chat client does — no menu, no extra keystroke. Takes the incoming text and
   * caret rather than reading state so the caller can apply it during the same
   * change event that produced them.
   */
  const completeClosedShortcode = (
    nextText: string,
    nextCursorPosition: number,
  ): EmojiCompletion | null => {
    if (!emojiData) return null

    const nextTrigger = matchEmojiAutocompleteTrigger(nextText, nextCursorPosition)
    if (!nextTrigger?.closed) return null

    const match = findExactEmojiShortcode(emojiData, nextTrigger.query)
    if (!match) return null

    return {
      newText:
        nextText.slice(0, nextTrigger.triggerIndex) + match.native + nextText.slice(nextCursorPosition),
      newCursorPosition: nextTrigger.triggerIndex + match.native.length,
    }
  }

  const moveSelection = (direction: 'up' | 'down') => {
    if (matches.length === 0 || triggerIdentity === null) return

    setNavSerial((n) => n + 1)
    setSelection((previousSelection) => {
      const previousId = previousSelection?.identity === triggerIdentity ? previousSelection.id : null
      const previous = Math.max(0, matches.findIndex((match) => match.id === previousId))
      const next = direction === 'up'
        ? previous <= 0 ? matches.length - 1 : previous - 1
        : previous >= matches.length - 1 ? 0 : previous + 1
      return { identity: triggerIdentity, id: matches[next].id }
    })
  }

  const dismiss = () => {
    setDismissedTriggerIdentity(triggerIdentity)
    setSelection(null)
  }

  return {
    state: {
      isActive: isTriggerActive && matches.length > 0,
      query,
      triggerIndex,
      selectedIndex,
      navSerial,
      matches,
    },
    selectMatch,
    completeClosedShortcode,
    moveSelection,
    dismiss,
  }
}
