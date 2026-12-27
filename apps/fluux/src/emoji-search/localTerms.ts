import type { EmojiSearchPack } from './cachePolicy'

/** One emoji's app-language name and keywords, normalized for matching. */
export interface LocalizedSearchTerm {
  id: string
  /** The CLDR name as written, for display. */
  label: string
  name: string
  /** The name's length before œ and æ are spelled out, so ranking by length orders names as written. */
  nameLength: number
  keywords: string[]
  nameTokens: string[]
  keywordTokens: string[][]
}

/** A pack's terms keyed by emoji ID, in pack order. */
export type LocalizedSearchTerms = ReadonlyMap<string, LocalizedSearchTerm>

/** How a term matched, strongest first. */
export type LocalizedMatchTier =
  | 'exactName' | 'namePhrase' | 'exactKeyword' | 'bothPrefix' | 'namePrefix' | 'keywordPrefix' | 'loose'

export interface LocalizedQuery {
  normalized: string
  words: string[]
  tokens: string[]
}

/** Case- and Latin-accent-insensitive; marks on other scripts, such as Arabic, keep their meaning. */
function foldCaseAndLatinAccents(value: string) {
  return value.toLowerCase().normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC').trim().replace(/\s+/gu, ' ')
}

/**
 * CLDR writes cœur, but most keyboards have no œ key, so people type coeur. Runs after
 * accent folding, which turns ǽ into æ, and after lowercasing, which turns Œ and Æ into œ and æ.
 */
function foldLigatures(value: string) {
  return value.replace(/œ/gu, 'oe').replace(/æ/gu, 'ae')
}

export function normalizeLocalizedSearchText(value: string) {
  return foldLigatures(foldCaseAndLatinAccents(value))
}

function boundaryTokens(value: string) {
  return value.split(/[\p{P}\s]+/u).filter(Boolean)
}

function phraseMatch(tokens: string[], query: string[]): 'whole' | 'prefix' | undefined {
  const last = query.length - 1
  let match: 'prefix' | undefined
  for (let start = 0; start + query.length <= tokens.length; start++) {
    if (!query.every((token, index) => index === last || token === tokens[start + index])) continue
    if (tokens[start + last] === query[last]) return 'whole'
    if (tokens[start + last].startsWith(query[last])) match = 'prefix'
  }
  return match
}

const termsByPack = new WeakMap<EmojiSearchPack, LocalizedSearchTerms>()

/** Built once per loaded pack and shared by the picker and every composer. */
export function localizedSearchTerms(pack: EmojiSearchPack): LocalizedSearchTerms {
  let terms = termsByPack.get(pack)
  if (!terms) {
    terms = new Map(Object.entries(pack.entries).map(([id, [label, ...keywords]]) => {
      const typedName = foldCaseAndLatinAccents(label)
      const name = foldLigatures(typedName)
      const normalizedKeywords = keywords.map(normalizeLocalizedSearchText)
      return [id, {
        id, label, name, nameLength: typedName.length, keywords: normalizedKeywords,
        nameTokens: boundaryTokens(name), keywordTokens: normalizedKeywords.map(boundaryTokens),
      }]
    }))
    termsByPack.set(pack, terms)
  }
  return terms
}

export function prepareLocalizedQuery(query: string): LocalizedQuery | undefined {
  const typed = foldCaseAndLatinAccents(query)
  const normalized = foldLigatures(typed)
  if (!normalized) return
  return {
    normalized,
    words: normalized.split(' '),
    // Boundaries affect rank only: older substring matches must stay eligible, including unsegmented scripts.
    // The length is counted as typed, so a lone æ stays a one-letter query that boosts no word prefix.
    tokens: Array.from(typed).length > 1 ? boundaryTokens(normalized) : [],
  }
}

/**
 * How `term` matches `query`, or undefined when it does not. Every word of the query must
 * occur somewhere in the name or keywords; word boundaries only decide the tier.
 */
export function classifyLocalizedTerm(term: LocalizedSearchTerm, query: LocalizedQuery): LocalizedMatchTier | undefined {
  const { normalized, words, tokens } = query
  if (term.name === normalized) return 'exactName'
  const exactKeyword = term.keywords.includes(normalized)
  if (!exactKeyword
    && !words.every(word => term.name.includes(word) || term.keywords.some(keyword => keyword.includes(word)))) return

  const nameMatch = tokens.length ? phraseMatch(term.nameTokens, tokens) : undefined
  if (nameMatch === 'whole' || (exactKeyword && nameMatch === 'prefix')) return 'namePhrase'
  if (exactKeyword) return 'exactKeyword'
  const keywordPrefix = tokens.length > 0 && term.keywordTokens.some(keywordTokens => phraseMatch(keywordTokens, tokens))
  if (nameMatch && keywordPrefix) return 'bothPrefix'
  if (nameMatch) return 'namePrefix'
  if (keywordPrefix) return 'keywordPrefix'
  return 'loose'
}
