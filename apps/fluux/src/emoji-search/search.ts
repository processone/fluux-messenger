import catalog, { type Emoji, type EmojiMartData } from '@emoji-mart/data'
import { SearchIndex } from 'emoji-mart'
import type { SupportedLanguage } from '@/i18n/languages'
import type { EmojiSearchPack } from './cachePolicy'
import { classifyLocalizedTerm, localizedSearchTerms, prepareLocalizedQuery, type LocalizedMatchTier } from './localTerms'
import { loadEmojiSearchPack } from './packLoader'

type PickerSearch = (query: string) => Promise<Emoji[] | null | undefined>

const data = catalog as unknown as EmojiMartData
const localizedSearches = new WeakMap<EmojiSearchPack, PickerSearch>()
const resultLimit = 90 // Emoji Mart's default result limit.

const frenchBirthdayOrder = ['birthday', 'gift', 'balloon', 'tada', 'confetti_ball', 'partying_face']

export function createLocalizedEmojiSearch(pack: EmojiSearchPack): PickerSearch {
  const terms = localizedSearchTerms(pack)
  return async query => {
    const english: Emoji[] | null | undefined = await SearchIndex.search(query)
    const localQuery = prepareLocalizedQuery(query)
    if (!localQuery) return english
    const frenchBirthday = pack.locale === 'fr'
      && (localQuery.normalized === 'anniversaire' || localQuery.normalized === 'anniv')
    const tiers: Record<LocalizedMatchTier, Emoji[]> = {
      exactName: [], namePhrase: [], exactKeyword: [], bothPrefix: [], namePrefix: [], keywordPrefix: [], loose: [],
    }
    const promoted = new Map<string, Emoji>()
    let hasLocalMatch = false
    const visibleIds = new Set(data.categories.flatMap(category => category.emojis))
    for (const term of terms.values()) {
      if (!visibleIds.has(term.id) || !Object.hasOwn(data.emojis, term.id)) continue
      const tier = classifyLocalizedTerm(term, localQuery)
      if (!tier) continue

      hasLocalMatch = true
      const emoji = data.emojis[term.id]
      if (tier !== 'exactName' && frenchBirthday && frenchBirthdayOrder.includes(term.id)) promoted.set(term.id, emoji)
      else tiers[tier].push(emoji)
    }
    if (!hasLocalMatch) return english
    const exactEnglish = english?.find(emoji => emoji.id === query.trim().toLowerCase())
    const frenchPromotions = frenchBirthdayOrder.flatMap(id => promoted.get(id) ?? [])
    const ordered = [
      ...(exactEnglish ? [exactEnglish] : []), ...tiers.exactName, ...frenchPromotions,
      ...tiers.namePhrase, ...tiers.exactKeyword, ...(english ?? []),
      ...tiers.bothPrefix, ...tiers.namePrefix, ...tiers.keywordPrefix, ...tiers.loose,
    ]
    const results = new Map<string, Emoji>()
    for (const emoji of ordered) {
      results.set(emoji.id, emoji)
      if (results.size === resultLimit) break
    }
    return [...results.values()]
  }
}

export async function loadLocalizedEmojiSearch(locale: SupportedLanguage | undefined): Promise<PickerSearch | undefined> {
  const pack = await loadEmojiSearchPack(locale)
  if (!pack) return
  let search = localizedSearches.get(pack)
  if (!search) {
    search = createLocalizedEmojiSearch(pack)
    localizedSearches.set(pack, search)
  }
  return search
}
