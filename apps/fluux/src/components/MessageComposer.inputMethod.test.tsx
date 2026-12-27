import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { EmojiSearchPack } from '@/emoji-search/cachePolicy'
import type { SupportedLanguage } from '@/i18n/languages'
import { settleDynamicImports } from '@/test-utils/dynamicImports'
import { MessageComposer } from './MessageComposer'

// The real Emoji Mart catalog and the committed Korean CLDR pack: only the pack
// download and the app language are stand-ins.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'ko' } }),
}))
vi.mock('@/emoji-search/packLoader', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/emoji-search/packLoader')>(),
  loadEmojiSearchPack: async (locale?: SupportedLanguage): Promise<EmojiSearchPack | undefined> => locale && JSON.parse(
    readFileSync(join(import.meta.dirname, `../emoji-search/packs/emoji-search-${locale}.json`), 'utf8'),
  ),
}))
vi.mock('./EmojiPicker', () => ({ EmojiPicker: () => null }))

// Korean syllables are composed by the input method, so the last one of :고양이 is
// still being composed when the suggestions for it are already open.
describe('MessageComposer with an input method composing', () => {
  it('leaves Enter and the arrows to the input method, then completes after composition', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    render(<MessageComposer placeholder="Type a message" onSend={onSend} />)
    const textarea = screen.getByRole('combobox', { name: 'Type a message' }) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: ':고양이', selectionStart: 4, selectionEnd: 4 } })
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
