import { supportedLanguages, type SupportedLanguage } from '@/i18n/languages'
import { platform } from '@/platform'
import { emojiSearchCacheName, isJsonPackResponse, readEmojiPack, type EmojiSearchPack } from './cachePolicy'

const urls = import.meta.glob<string>('./packs/emoji-search-*.json', {
  eager: true, import: 'default', query: '?url&no-inline',
})
const packs = new Map<SupportedLanguage, Promise<EmojiSearchPack>>()

export function resolveEmojiSearchLocale(locale: string | undefined) {
  return supportedLanguages.find(language => language === locale)
}

async function fetchPack(url: string, locale: SupportedLanguage) {
  // The first page may load a pack before Workbox claims it.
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

/**
 * The CLDR names and keywords of a non-English app language. The picker and composer
 * completion share one download per language.
 */
export async function loadEmojiSearchPack(locale: SupportedLanguage | undefined): Promise<EmojiSearchPack | undefined> {
  if (!locale || locale === 'en') return
  const url = urls[`./packs/emoji-search-${locale}.json`]
  if (!url) return
  let pending = packs.get(locale)
  if (!pending) {
    pending = fetchPack(url, locale).then(pack => {
      if (!pack) throw new Error('Emoji search pack unavailable')
      return pack
    })
    packs.set(locale, pending)
  }
  try {
    return await pending
  } catch {
    // Retry on a later request if this one failed, for example while offline.
    if (packs.get(locale) === pending) packs.delete(locale)
  }
}
