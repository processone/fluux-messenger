import { supportedLanguages, type SupportedLanguage } from '@/i18n/languages'

type Entry = [name: string, ...keywords: string[]]
export type EmojiSearchPack = { locale: SupportedLanguage; entries: Record<string, Entry> }

export const emojiSearchCacheName = 'fluux-emoji-search'

export function emojiPackLocale(path: string) {
  const match = /^emoji-search-(.+)-[\w-]{8}\.json$/.exec(path)
  return supportedLanguages.find(locale => locale !== 'en' && locale === match?.[1])
}

// A missing file may return the site's HTML fallback with status 200.
export function isJsonPackResponse(response: Response) {
  return response.status === 200
    && /^application\/json\b/i.test(response.headers.get('content-type') ?? '')
}

export async function readEmojiPack(response: Response, locale: SupportedLanguage) {
  if (!response.ok) return
  const pack: unknown = await response.json().catch(() => undefined)
  if (!pack || typeof pack !== 'object' || !('locale' in pack) || pack.locale !== locale
    || !('entries' in pack) || !pack.entries || typeof pack.entries !== 'object' || Array.isArray(pack.entries)) return
  const entries = Object.values(pack.entries)
  if (!entries.length || !entries.every(entry => Array.isArray(entry) && entry.length
    && entry.every(term => typeof term === 'string') && entry.some(term => term))) return
  return pack as EmojiSearchPack
}
