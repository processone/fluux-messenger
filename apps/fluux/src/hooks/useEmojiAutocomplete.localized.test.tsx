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
})

describe('incremental narrowing with app-language terms', () => {
  it.each([
    ['French', french, ['ye', 'yeu', 'yeux']],
    ['Russian', russian, ['гл', 'гла', 'глаз', 'глаза']],
  ])('produces what a full scan produces at every %s prefix', (_, terms, queries) => {
    let pool: EmojiCandidatePool | undefined
    for (const query of queries) {
      pool = emojiCandidatePool(data, query, pool, terms)
      expect(ids(pool.candidates).sort(), query).toEqual(ids(emojiCandidatePool(data, query, undefined, terms).candidates).sort())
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

  // A closing colon resolves only English shortcodes; a local name stays as typed.
  it('resolves :eyes: but leaves :yeux: as typed', async () => {
    const { result } = await renderLoaded(':yeux')
    await waitFor(() => expect(result.current.state.matches[0]?.id).toBe('eyes'))

    expect(result.current.completeClosedShortcode(':yeux:', 6)).toBeNull()
    expect(result.current.completeClosedShortcode(':eyes:', 6)).toEqual({ newText: '👀', newCursorPosition: '👀'.length })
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
