// @vitest-environment node

import { readFileSync, readdirSync } from 'node:fs'
import catalog, { type EmojiMartData } from '@emoji-mart/data'
import { init, SearchIndex } from 'emoji-mart'
import { beforeAll, expect, it } from 'vitest'
import { supportedLanguages, type SupportedLanguage } from '@/i18n/languages'
import { readEmojiPack, type EmojiSearchPack } from './cachePolicy'
import { createLocalizedEmojiSearch } from './search'

const data = catalog as unknown as EmojiMartData
const packDirectory = new URL('./packs/', import.meta.url)
const loadPack = (locale: SupportedLanguage): EmojiSearchPack => JSON.parse(
  readFileSync(new URL(`emoji-search-${locale}.json`, packDirectory), 'utf8'),
)
const visibleIds = new Set(data.categories.flatMap(category => category.emojis))

/** Visible emoji whose name or a keyword, as the pack writes it, contains one of `spellings`. */
function packIdsContaining(locale: SupportedLanguage, spellings: string[]) {
  return Object.entries(loadPack(locale).entries)
    .filter(([id, terms]) => visibleIds.has(id)
      && terms.some(term => spellings.some(spelling => term.toLowerCase().includes(spelling))))
    .map(([id]) => id)
    .sort()
}

beforeAll(async () => {
  // Use the whole native catalog without applying this test runner's font limitations.
  await init({ data, set: 'apple' })
})

// Picker localization plan: widen search without changing Emoji Mart's English index.
it('ranks the exact French name above keyword matches without leaking into English', async () => {
  const search = createLocalizedEmojiSearch(loadPack('fr'))
  const results = await search('yeux')
  expect(results?.[0]?.id).toBe('eyes')
  expect(results?.some(({ id }) => id === 'heart_eyes')).toBe(true)
  const english = await search('eyes')
  expect(english?.[0]?.skins[0]?.native).toBe('👀')
  expect(english?.filter(({ id }) => id === 'eyes')).toHaveLength(1)
  expect(await SearchIndex.search('yeux')).toEqual([])
})

// Approved ranking decision: a full English prefix list must not hide exact local keywords.
it('keeps exact French keywords for neck within the result cap', async () => {
  const french = createLocalizedEmojiSearch(loadPack('fr'))
  const results = await french('cou')
  expect(results).toHaveLength(90)
  expect(results?.map(({ id }) => id)).toEqual(expect.arrayContaining(['giraffe_face', 'scarf']))
  expect(new Set(results?.map(({ id }) => id)).size).toBe(90)
})

// Approved French ordering: six birthday matches lead, without removing broader anniversaries.
it.each(['anniversaire', '  ANNIV  '])('puts birthday emoji first for French %s and keeps all 18 matches', async query => {
  const french = createLocalizedEmojiSearch(loadPack('fr'))
  const ids = (await french(query))?.map(({ id }) => id) ?? []
  expect(ids.slice(0, 6)).toEqual(['birthday', 'gift', 'balloon', 'tada', 'confetti_ball', 'partying_face'])
  expect(ids).toHaveLength(18)
  expect(new Set(ids.slice(6))).toEqual(new Set([
    'gift_heart', 'revolving_hearts', 'two_hearts', 'couplekiss', 'woman-kiss-man', 'man-kiss-man',
    'woman-kiss-woman', 'couple_with_heart', 'woman-heart-man', 'man-heart-man', 'woman-heart-woman', 'bouquet',
  ]))
  expect(await SearchIndex.search(query.trim().toLowerCase())).toEqual([])
  expect((await french('anniversaire de'))?.[0]?.id).not.toBe('birthday')
})

// Locale baseline: a name prefix, a partial phrase and unsegmented text can all move cake up.
it.each([
  ['de', 'Geburtstag'],
  ['pt', 'aniv'],
  ['ar', 'عيد مي'],
  ['zh-CN', '生日'],
] as const)('finds birthday cake first in %s for %s', async (locale, query) => {
  const search = createLocalizedEmojiSearch(loadPack(locale))
  expect((await search(query))?.[0]?.id).toBe('birthday')
})

// Approved ranking safeguards: do not boost single-code-point matches or displace an exact English ID.
it('preserves the catalog order of tied Chinese single-character matches', async () => {
  const search = createLocalizedEmojiSearch(loadPack('zh-CN'))
  const results = await search('生')
  expect(results?.slice(0, 6).map(({ id }) => id)).toEqual([
    'mask', 'face_with_thermometer', 'face_vomiting', 'sneezing_face', 'partying_face', 'face_holding_back_tears',
  ])
})

// The same safeguard holds for a letter that search spells with two, such as æ.
it('preserves the Danish pack order for the one-letter query æ', async () => {
  const search = createLocalizedEmojiSearch(loadPack('da'))
  const results = await search('æ')
  expect(results?.slice(0, 6).map(({ id }) => id)).toEqual([
    'grin', 'rolling_on_the_floor_laughing', 'joy', 'smiling_face_with_3_hearts', 'heart_eyes', 'yum',
  ])
})

it('ranks the exact English train ID ahead of the French name of a different emoji', async () => {
  const search = createLocalizedEmojiSearch(loadPack('fr'))
  const results = await search('train')
  expect(results?.slice(0, 2).map(({ id }) => id)).toEqual(['train', 'train2'])
})

it('folds Latin accents but retains Arabic combining marks', async () => {
  const french = createLocalizedEmojiSearch(loadPack('fr'))
  expect((await french('visage stupefait'))?.[0]?.id).toBe('astonished')
  const arabic = createLocalizedEmojiSearch(loadPack('ar'))
  expect((await arabic('وجه يقبّل'))?.[0]?.id).toBe('kissing')
  expect((await arabic('وجه يقبل'))?.some(({ id }) => id === 'kissing')).toBe(false)
})

// Most keyboards have no œ or æ key, so people type coeur for the CLDR name cœur.
it.each(['coeur', 'CŒUR', 'cœur'])('finds every emoji the French pack tags cœur for %s', async query => {
  const ids = (await createLocalizedEmojiSearch(loadPack('fr'))(query))?.map(({ id }) => id) ?? []
  expect(ids).toContain('heart')
  expect(ids.sort()).toEqual(packIdsContaining('fr', ['cœur', 'coeur']))
})

it.each(['kaerlighed', 'KÆRLIGHED'])('finds the Danish love emoji for %s', async query => {
  const ids = (await createLocalizedEmojiSearch(loadPack('da'))(query))?.map(({ id }) => id) ?? []
  expect(ids.sort()).toEqual(packIdsContaining('da', ['kærlighed']))
})

it('caps broad results and still finds an English ID missing from the local data', async () => {
  const maltese = loadPack('mt')
  expect(maltese.entries).not.toHaveProperty('melting_face')
  expect((await createLocalizedEmojiSearch(maltese)('melting_face'))?.[0]?.id).toBe('melting_face')
  expect(await createLocalizedEmojiSearch(loadPack('fr'))('visage')).toHaveLength(90)
})

it('accepts a matching dictionary but rejects a wrong locale and a truncated response', async () => {
  const french = JSON.stringify(loadPack('fr'))
  expect((await readEmojiPack(new Response(french), 'fr'))?.entries.eyes[0]).toBe('yeux')
  expect(await readEmojiPack(new Response(french), 'ar')).toBeUndefined()
  expect(await readEmojiPack(new Response(french.slice(0, -1)), 'fr')).toBeUndefined()
})

it('ships one pack per supported non-English locale with canonical IDs and real derived sequences', () => {
  const locales = supportedLanguages.filter(locale => locale !== 'en')
  expect(readdirSync(packDirectory).sort()).toEqual(locales.map(locale => `emoji-search-${locale}.json`).sort())
  for (const locale of locales) {
    const pack = loadPack(locale)
    expect(pack.locale).toBe(locale)
    expect(Object.keys(pack.entries).every(id => Object.hasOwn(data.emojis, id)), locale).toBe(true)
  }
  const french = loadPack('fr').entries
  expect(french.fr[0]).toBe('drapeau : France')
  expect(french['female-technologist'][0]).toBe('informaticienne')
  expect(loadPack('nb').entries.eyes[0]).toBe('øyne')
  expect(loadPack('zh-CN').entries.eyes[0]).toBe('双眼')
})
