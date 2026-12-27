// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import catalog from '@emoji-mart/data'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmojiSearchPack } from '@/emoji-search/cachePolicy'
import { localizedSearchTerms } from '@/emoji-search/localTerms'
import type { SupportedLanguage } from '@/i18n/languages'
import { settleDynamicImports } from '@/test-utils/dynamicImports'
import {
  emojiCandidatePool,
  matchEmojiAutocomplete,
  useEmojiAutocomplete,
  type EmojiAutocompleteData,
  type EmojiCandidatePool,
} from './useEmojiAutocomplete'

// The real Emoji Mart catalog and the committed CLDR 49 packs: only the pack download
// and the app language are stand-ins.
const appLanguage = vi.hoisted(() => ({ current: 'fr' }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { resolvedLanguage: appLanguage.current } }),
}))
const loadEmojiSearchPack = vi.hoisted(() => vi.fn<(locale?: SupportedLanguage) => Promise<EmojiSearchPack | undefined>>())
vi.mock('@/emoji-search/packLoader', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/emoji-search/packLoader')>(),
  loadEmojiSearchPack,
}))

const data = catalog as unknown as EmojiAutocompleteData
const readPack = (locale: SupportedLanguage): EmojiSearchPack => JSON.parse(
  readFileSync(join(import.meta.dirname, `../emoji-search/packs/emoji-search-${locale}.json`), 'utf8'),
)
const french = localizedSearchTerms(readPack('fr'))
const russian = localizedSearchTerms(readPack('ru'))
const danish = localizedSearchTerms(readPack('da'))
const ids = (matches: Array<{ id: string }>) => matches.map(({ id }) => id)

function deferredPack() {
  let resolve!: (pack: EmojiSearchPack | undefined) => void
  const promise = new Promise<EmojiSearchPack | undefined>((done) => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  appLanguage.current = 'fr'
  loadEmojiSearchPack.mockReset()
  loadEmojiSearchPack.mockImplementation(async (locale) => (locale ? readPack(locale) : undefined))
})

// Intent: composer completion finds emoji by their names and keywords in the app language,
// from the packs the picker searches.
describe('matching in the app language', () => {
  it('finds a French emoji by its CLDR name and shows that name', () => {
    expect(matchEmojiAutocomplete(data, 'yeux', french)[0]).toEqual({ id: 'eyes', name: 'yeux', native: '👀' })
  })

  // Same order as the picker: exact local names and keywords lead English shortcode prefixes.
  it('puts the French monkeys ahead of the English singer shortcodes for singe', () => {
    expect(ids(matchEmojiAutocomplete(data, 'singe', french))).toEqual([
      'monkey', 'monkey_face', 'see_no_evil', 'speak_no_evil', 'hear_no_evil', 'orangutan', 'singer', 'male-singer',
    ])
  })

  it('finds a Russian emoji by its Cyrillic name, whatever the case of the query', () => {
    expect(matchEmojiAutocomplete(data, 'глаза', russian)[0]).toEqual({ id: 'eyes', name: 'глаза', native: '👀' })

    const smiles = matchEmojiAutocomplete(data, 'Улыб', russian)
    expect(ids(smiles)).toContain('grinning')
    expect(smiles).toHaveLength(8)
    for (const { name } of smiles) expect(name).toMatch(/улыб/)
  })

  // Most keyboards have no œ key, so people type :coeur for the CLDR name cœur. 🫀 is named
  // exactly cœur; the other names start with the word cœur, shortest first, then by shortcode.
  it('suggests the French hearts, red heart included, for coeur typed without the œ ligature', () => {
    expect(ids(matchEmojiAutocomplete(data, 'coeur', french))).toEqual([
      'anatomical_heart', 'black_heart', 'blue_heart', 'green_heart', 'grey_heart', 'pink_heart', 'broken_heart', 'heart',
    ])
  })

  // Spelling œ out must not reorder names: cœur rouge has 10 letters as written, pomme rouge 11,
  // so the red heart stays the suggestion Enter picks.
  it('keeps the red heart ahead of the red apple for rouge', () => {
    expect(ids(matchEmojiAutocomplete(data, 'rouge', french)).slice(0, 2)).toEqual(['heart', 'apple'])
  })

  // æ folds to ae as œ does. These emoji have the keyword kærlighed, shortest Danish name first.
  it.each(['kærlighed', 'kaerlighed', 'KÆRLIGHED'])('suggests the Danish love emoji for %s', (query) => {
    expect(ids(matchEmojiAutocomplete(data, query, danish))).toEqual([
      'couplekiss', 'rose', 'wedding', 'two_hearts', 'heart', 'broken_heart', 'heart_hands', 'couple_with_heart',
    ])
  })

  // Accent folding is for Latin letters only: й is its own letter, not и with a mark.
  it('keeps й distinct from и in Russian', () => {
    expect(matchEmojiAutocomplete(data, 'Поцелуй', russian)[0]).toEqual({ id: 'couplekiss', name: 'поцелуй', native: '💏' })
    expect(matchEmojiAutocomplete(data, 'Поцелуи', russian)).toEqual([])
  })

  it('builds the terms of a pack once for the picker and every composer', () => {
    const pack = readPack('fr')
    expect(localizedSearchTerms(pack)).toBe(localizedSearchTerms(pack))
  })
})

// English shortcodes keep working in every app language.
describe('English shortcodes in a localized app', () => {
  it.each([
    ['French', french, 'cœur rouge'],
    ['Russian', russian, 'алое сердце'],
  ])('keeps the exact shortcode first in %s and names it in that language', (_, terms, name) => {
    expect(matchEmojiAutocomplete(data, 'heart', terms)[0]).toEqual({ id: 'heart', name, native: '❤️' })
  })

  it('keeps English keyword prefixes that no French term matches', () => {
    expect(ids(matchEmojiAutocomplete(data, 'thumbs', french))).toEqual(['+1', '-1'])
  })

  // French names the TGV, the station and the locomotive with the exact keyword "train".
  it('keeps the exact shortcode :train ahead of the French train keyword', () => {
    const trains = ids(matchEmojiAutocomplete(data, 'train', french, Infinity))
    expect(trains.slice(0, 2)).toEqual(['train', 'train2'])
    expect(trains).toContain('steam_locomotive')
  })
})

describe('incremental narrowing with app-language terms', () => {
  // No English name, shortcode or keyword contains "chou": the French terms are chou
  // (broccoli, leafy green), chouette (owl), atchoum (sneezing) and tchou tchou (steam locomotive).
  it('keeps every French-only match while narrowing chou to chouette', () => {
    const expected: Array<[string, string[]]> = [
      ['chou', ['broccoli', 'leafy_green', 'owl', 'sneezing_face', 'steam_locomotive']],
      ['chouet', ['owl']],
      ['chouette', ['owl']],
    ]
    let pool: EmojiCandidatePool | undefined
    for (const [query, candidates] of expected) {
      pool = emojiCandidatePool(data, query, pool, french)
      expect(ids(pool.candidates).sort(), query).toEqual(candidates)
    }
  })

  it('keeps every Russian match while narrowing поцел to поцелуй', () => {
    const kisses = [
      'couplekiss', 'kiss', 'kissing', 'kissing_cat', 'kissing_closed_eyes', 'kissing_heart',
      'kissing_smiling_eyes', 'man-kiss-man', 'woman-kiss-man', 'woman-kiss-woman',
    ]
    let pool: EmojiCandidatePool | undefined
    for (const query of ['поцел', 'поцелу', 'поцелуй']) {
      pool = emojiCandidatePool(data, query, pool, russian)
      expect(ids(pool.candidates).sort(), query).toEqual(kisses)
    }
  })

  // The pack can arrive between two keystrokes: a pool matched without it says nothing about it.
  it('rescans once the app-language terms arrive', () => {
    const english = emojiCandidatePool(data, 'yeu')
    expect(ids(english.candidates)).not.toContain('eyes')

    expect(ids(emojiCandidatePool(data, 'yeux', english, french).candidates)).toContain('eyes')
  })
})

describe('useEmojiAutocomplete in the app language', () => {
  async function renderLoaded(text: string) {
    const rendered = renderHook(({ value }) => useEmojiAutocomplete(value, value.length), {
      initialProps: { value: text },
    })
    await settleDynamicImports()
    return rendered
  }

  it('loads the app language pack on the first trigger and completes from it', async () => {
    const { result, rerender } = await renderLoaded('Super')
    expect(loadEmojiSearchPack).not.toHaveBeenCalled()

    rerender({ value: 'Super :yeux' })
    await settleDynamicImports()
    await waitFor(() => expect(result.current.state.matches[0]).toEqual({ id: 'eyes', name: 'yeux', native: '👀' }))
    expect(loadEmojiSearchPack).toHaveBeenCalledWith('fr')

    expect(result.current.selectMatch(0)).toEqual({ newText: 'Super 👀', newCursorPosition: 6 + '👀'.length })
  })

  it('completes Russian names when Russian is the app language', async () => {
    appLanguage.current = 'ru'
    const { result } = await renderLoaded(':глаза')

    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('eyes'))
    expect(loadEmojiSearchPack).toHaveBeenCalledWith('ru')
  })

  // A closing colon resolves only English shortcodes; a local name stays as typed and
  // offers nothing, so Enter still sends it.
  it('resolves :eyes: but leaves :yeux: as typed', async () => {
    const { result, rerender } = await renderLoaded(':yeux')
    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('eyes'))

    expect(result.current.completeClosedShortcode(':yeux:', 6)).toBeNull()
    expect(result.current.completeClosedShortcode(':eyes:', 6)).toEqual({ newText: '👀', newCursorPosition: '👀'.length })

    rerender({ value: ':yeux:' })
    expect(result.current.state.isActive).toBe(false)
  })

  // One character is a whole Chinese name such as 猫, but an emoticon in ASCII; a
  // closed one-character token keeps its English suggestions.
  it('completes a one-character Chinese name only when it is a whole name', async () => {
    appLanguage.current = 'zh-CN'
    const { result, rerender } = await renderLoaded(':猫')
    await waitFor(() => expect(result.current.state.matches).toEqual([{ id: 'cat2', name: '猫', native: '🐈' }]))

    for (const token of [':！', ':Ｄ', ':D']) {
      rerender({ value: token })
      expect(result.current.state.isActive, token).toBe(false)
    }
    rerender({ value: ':q:' })
    expect(result.current.state.matches[0]?.id).toBe('question')
  })

  // NFKC would turn the fullwidth ！！ of the Chinese annotation into !!, which it no longer matches.
  it('completes a Chinese keyword typed in fullwidth punctuation', async () => {
    appLanguage.current = 'zh-CN'
    const { result } = await renderLoaded(':！！')
    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('bangbang'))
  })

  it('keeps the highlighted emoji when the French results arrive', async () => {
    const pack = deferredPack()
    loadEmojiSearchPack.mockReturnValueOnce(pack.promise)
    const { result } = await renderLoaded('Wait :wow')
    await waitFor(() => expect(ids(result.current.state.matches)).toEqual(['exclamation', 'grey_exclamation', 'open_mouth']))

    act(() => result.current.moveSelection('down'))
    expect(result.current.state.selectedIndex).toBe(1)

    await act(async () => pack.resolve(readPack('fr')))
    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('star-struck'))
    const { matches, selectedIndex } = result.current.state
    expect(matches[selectedIndex]?.id).toBe('grey_exclamation')
    expect(result.current.selectMatch(selectedIndex).newText).toBe('Wait ❕')
  })

  // French ranks eight other emoji above the cactus for "act", which would push it off the list.
  it('keeps the highlighted emoji on the list when the French results push it below the cut', async () => {
    const pack = deferredPack()
    loadEmojiSearchPack.mockReturnValueOnce(pack.promise)
    const { result } = await renderLoaded('Look :act')
    await waitFor(() => expect(result.current.state.matches[1]?.id).toBe('cactus'))
    act(() => result.current.moveSelection('down'))

    await act(async () => pack.resolve(readPack('fr')))
    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('performing_arts'))
    const { matches, selectedIndex } = result.current.state
    expect(matches).toHaveLength(8)
    expect(selectedIndex).toBe(7)
    expect(matches[7]?.id).toBe('cactus')
    expect(result.current.selectMatch(selectedIndex).newText).toBe('Look 🌵')
  })

  // Typing a character and deleting it leaves the token, as on the default branch.
  it('starts at the first match after leaving the token and coming back', async () => {
    const { result, rerender } = await renderLoaded('Look :act')
    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('performing_arts'))
    act(() => result.current.moveSelection('down'))
    expect(result.current.state.selectedIndex).toBe(1)

    rerender({ value: 'Look :acti' })
    rerender({ value: 'Look :act' })
    expect(result.current.state.selectedIndex).toBe(0)
    expect(result.current.selectMatch(0).newText).toBe('Look 🎭')
  })

  it('completes English while the pack is unavailable and tries again on the next trigger', async () => {
    loadEmojiSearchPack.mockResolvedValueOnce(undefined)
    const { result, rerender } = await renderLoaded(':eyes')
    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('eyes'))
    rerender({ value: ':yeux' })
    expect(result.current.state.isActive).toBe(false)

    rerender({ value: '' })
    rerender({ value: ':yeux' })
    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('eyes'))
    expect(loadEmojiSearchPack).toHaveBeenCalledTimes(2)
  })
})
