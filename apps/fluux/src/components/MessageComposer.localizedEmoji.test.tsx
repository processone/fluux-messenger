import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmojiSearchPack } from '@/emoji-search/cachePolicy'
import type { SupportedLanguage } from '@/i18n/languages'
import { settleDynamicImports } from '@/test-utils/dynamicImports'
import { MessageComposer } from './MessageComposer'

// The real Emoji Mart catalog and the committed CLDR packs: only the pack download,
// the app language and the full emoji picker are stand-ins.
const appLanguage = vi.hoisted(() => ({ current: 'ko' }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: appLanguage.current } }),
}))
const loadEmojiSearchPack = vi.hoisted(() => vi.fn<(locale?: SupportedLanguage) => Promise<EmojiSearchPack | undefined>>())
vi.mock('@/emoji-search/packLoader', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/emoji-search/packLoader')>(),
  loadEmojiSearchPack,
}))
vi.mock('./EmojiPicker', () => ({ EmojiPicker: () => <div data-testid="full-emoji-picker" /> }))

const readPack = (locale: SupportedLanguage): EmojiSearchPack => JSON.parse(
  readFileSync(join(import.meta.dirname, `../emoji-search/packs/emoji-search-${locale}.json`), 'utf8'),
)

beforeEach(() => {
  appLanguage.current = 'ko'
  loadEmojiSearchPack.mockReset()
  loadEmojiSearchPack.mockImplementation(async (locale) => (locale ? readPack(locale) : undefined))
})

function renderComposer() {
  const onSend = vi.fn().mockResolvedValue(true)
  render(<MessageComposer placeholder="Type a message" onSend={onSend} />)
  const textarea = screen.getByRole('combobox', { name: 'Type a message' }) as HTMLTextAreaElement
  const type = (value: string) =>
    fireEvent.change(textarea, { target: { value, selectionStart: value.length, selectionEnd: value.length } })
  return { onSend, textarea, type }
}

// Korean syllables are composed by the input method, so the last one of :고양이 is
// still being composed when the suggestions for it are already open.
describe('MessageComposer with an input method composing', () => {
  it('leaves Enter and the arrows to the input method, then completes after composition', async () => {
    const { onSend, textarea, type } = renderComposer()
    type(':고양이')
    await settleDynamicImports()
    const cat = await screen.findByRole('option', { name: /^:cat2:\s*고양이$/ })
    expect(textarea).toHaveAttribute('aria-activedescendant', cat.id)

    fireEvent.keyDown(textarea, { key: 'ArrowDown', isComposing: true })
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(textarea, { key: 'Tab', isComposing: true })
    expect(textarea).toHaveValue(':고양이')
    expect(textarea).toHaveAttribute('aria-activedescendant', cat.id)
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.keyDown(textarea, { key: 'Enter' })
    await waitFor(() => expect(textarea).toHaveValue('🐈'))
    expect(onSend).not.toHaveBeenCalled()
  })
})

// :yeux matches nothing in English, so its suggestions open only once the French pack
// arrives, which can be after the person has opened a drawer.
describe('MessageComposer drawers opened while the French names load', () => {
  const drawers = {
    'attachment menu': {
      toggle: () => screen.getByLabelText('upload.attachFile'),
      panel: () => screen.queryByText('upload.attachFile'),
    },
    'emoji picker': {
      toggle: () => document.querySelector<HTMLButtonElement>('[class*="grid-area:emoji"] > button')!,
      panel: () => screen.queryByTestId('full-emoji-picker'),
    },
  }

  it.each(Object.keys(drawers) as Array<keyof typeof drawers>)(
    'keeps the %s open when the French matches arrive, and new typing opens suggestions again',
    async (drawer) => {
      appLanguage.current = 'fr'
      let resolvePack!: (pack: EmojiSearchPack) => void
      loadEmojiSearchPack.mockReturnValueOnce(new Promise((resolve) => { resolvePack = resolve }))
      const { type } = renderComposer()
      type(':yeux')
      await settleDynamicImports()
      fireEvent.click(drawers[drawer].toggle())
      await waitFor(() => expect(drawers[drawer].panel()).toBeInTheDocument())

      await act(async () => resolvePack(readPack('fr')))
      await settleDynamicImports()
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
      expect(drawers[drawer].panel()).toBeInTheDocument()

      type(':yeu')
      expect(await screen.findByRole('listbox')).toBeInTheDocument()
      await waitFor(() => expect(drawers[drawer].panel()).not.toBeInTheDocument())
    },
  )
})
