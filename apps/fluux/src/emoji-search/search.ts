import catalog, { type Emoji, type EmojiMartData } from '@emoji-mart/data'
import { SearchIndex } from 'emoji-mart'
import { supportedLanguages, type SupportedLanguage } from '@/i18n/languages'
import { platform } from '@/platform'
import { emojiSearchCacheName, isJsonPackResponse, readEmojiPack, type EmojiSearchPack } from './cachePolicy'

type PickerSearch = (query: string) => Promise<Emoji[] | null | undefined>

const urls = import.meta.glob<string>('./packs/emoji-search-*.json', {
  eager: true, import: 'default', query: '?url&no-inline',
})
const data = catalog as unknown as EmojiMartData
const localizedSearches = new Map<SupportedLanguage, Promise<PickerSearch>>()
const resultLimit = 90 // Emoji Mart's default result limit.

export function resolveEmojiSearchLocale(locale: string | undefined) {
  return supportedLanguages.find(language => language === locale)
}

function normalize(value: string) {
  return value.toLowerCase().normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC').trim().replace(/\s+/gu, ' ')
}

export function createLocalizedEmojiSearch(pack: EmojiSearchPack): PickerSearch {
  const terms = Object.entries(pack.entries).map(([id, [name, ...keywords]]) => ({
    id, name: normalize(name), keywords: keywords.map(normalize),
  }))
  return async query => {
    const english: Emoji[] | null | undefined = await SearchIndex.search(query)
    const normalized = normalize(query)
    if (!normalized) return english
    const words = normalized.split(' ')
    const exactNames: Emoji[] = []
    const exactKeywords: Emoji[] = []
    const loose: Emoji[] = []
    const visibleIds = new Set(data.categories.flatMap(category => category.emojis))
    for (const { id, name, keywords } of terms) {
      if (!visibleIds.has(id) || !Object.hasOwn(data.emojis, id)) continue
      if (name === normalized) exactNames.push(data.emojis[id])
      else if (keywords.includes(normalized)) exactKeywords.push(data.emojis[id])
      else if (words.every(word => name.includes(word) || keywords.some(term => term.includes(word)))) {
        loose.push(data.emojis[id])
      }
    }
    if (!exactNames.length && !exactKeywords.length && !loose.length) return english
    const exactEnglish = english?.find(emoji => emoji.id === query.trim().toLowerCase())
    const ordered = [...(exactEnglish ? [exactEnglish] : []), ...exactNames, ...exactKeywords, ...(english ?? []), ...loose]
    const results = new Map<string, Emoji>()
    for (const emoji of ordered) {
      results.set(emoji.id, emoji)
      if (results.size === resultLimit) break
    }
    return [...results.values()]
  }
}

async function fetchPack(url: string, locale: SupportedLanguage) {
  // The first page may open the picker before Workbox claims it.
  const initialCache = import.meta.env.PROD && platform().shell === 'web'
    && navigator.serviceWorker && !navigator.serviceWorker.controller
    ? await globalThis.caches?.open(emojiSearchCacheName).catch(() => undefined)
    : undefined
  const cached = await initialCache?.match(url).catch(() => undefined)
  const cachedPack = cached && await readEmojiPack(cached, locale)
  if (cachedPack) return cachedPack
  // Reopen against the same asset URL after a failed response without reusing the HTTP cache.
  const response = await fetch(url, { cache: 'reload' })
  const cacheable = initialCache && isJsonPackResponse(response) ? response.clone() : undefined
  const pack = await readEmojiPack(response, locale)
  if (pack && cacheable) void initialCache?.put(url, cacheable).catch(() => undefined)
  return pack
}

export async function loadLocalizedEmojiSearch(locale: SupportedLanguage | undefined): Promise<PickerSearch | undefined> {
  if (!locale || locale === 'en') return
  const url = urls[`./packs/emoji-search-${locale}.json`]
  if (!url) return
  const current = localizedSearches.get(locale)
  if (current) return current.catch(() => undefined)

  const pending = (async () => {
    const pack = await fetchPack(url, locale)
    if (!pack) throw new Error('Emoji search pack unavailable')
    return createLocalizedEmojiSearch(pack)
  })()
  localizedSearches.set(locale, pending)
  try {
    return await pending
  } catch {
    // Retry on a later open if this one failed, for example while offline.
    localizedSearches.delete(locale)
  }
}
