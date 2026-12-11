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

it('folds Latin accents but retains Arabic combining marks', async () => {
  const french = createLocalizedEmojiSearch(loadPack('fr'))
  expect((await french('visage stupefait'))?.[0]?.id).toBe('astonished')
  const arabic = createLocalizedEmojiSearch(loadPack('ar'))
  expect((await arabic('وجه يقبّل'))?.[0]?.id).toBe('kissing')
  expect((await arabic('وجه يقبل'))?.some(({ id }) => id === 'kissing')).toBe(false)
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
