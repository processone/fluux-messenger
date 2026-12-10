import { act, render, screen, within } from '@testing-library/react'
import { createInstance, type TFunction } from 'i18next'
import { I18nextProvider, useTranslation } from 'react-i18next'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { Message } from '@fluux/sdk'
import { MessageAttachments } from '@/components/MessageAttachments'
import de from './locales/de.json'
import en from './locales/en.json'
import { buildReplyContext, MessageBubble } from '@/components/conversation/MessageBubble'

function TranslatedFixture({ children }: { children: (t: TFunction) => ReactNode }) {
  const { t } = useTranslation()
  return children(t)
}

async function renderInGerman(children: (t: TFunction) => ReactNode) {
  const i18n = createInstance()
  await i18n.init({ lng: 'de', resources: { de: { translation: de }, en: { translation: en } } })
  render(<I18nextProvider i18n={i18n}><TranslatedFixture>{children}</TranslatedFixture></I18nextProvider>)
  return async () => { await act(() => i18n.changeLanguage('en')) }
}

describe('conversation wording in the selected interface language', () => {
  it('localizes file card kinds without changing names, sizes or format names', async () => {
    const switchToEnglish = await renderInGerman(() => <>
      <MessageAttachments attachment={{ url: 'https://upload.example.org/payload', size: 2048 }} />
      <MessageAttachments attachment={{ url: 'https://upload.example.org/release-assets.tar', name: 'release-assets.tar', mediaType: 'application/x-tar' }} />
      <MessageAttachments attachment={{ url: 'https://upload.example.org/release-notes.pdf', name: 'release-notes.pdf', mediaType: 'application/pdf' }} />
    </>)
    const generic = within(screen.getByRole('link', { name: /^Datei/ }))
    const archive = within(screen.getByRole('link', { name: /^release-assets\.tar/ }))
    const pdf = within(screen.getByRole('link', { name: /^release-notes\.pdf/ }))
    expect(generic.getByText('Datei • 2 KB')).toBeVisible()
    expect(archive.getByText('Archiv')).toBeVisible()
    expect(pdf.getByText('PDF')).toBeVisible()

    await switchToEnglish()
    expect(generic.getByText('File • 2 KB')).toBeVisible()
    expect(archive.getByText('release-assets.tar')).toBeVisible()
    expect(archive.getByText('Archive')).toBeVisible()
    expect(pdf.getByText('release-notes.pdf')).toBeVisible()
    expect(pdf.getByText('PDF')).toBeVisible()
  })

  it('localizes a text preview’s kind without changing the displayed file contents', async () => {
    const content = 'Release checklist\n- Review translations'
    const switchToEnglish = await renderInGerman(() => <MessageAttachments isOwnMessage attachment={{
      url: `data:text/plain,${encodeURIComponent(content)}`,
      name: 'checklist.txt',
      mediaType: 'text/plain',
    }} />)
    const card = within(screen.getByRole('link', { name: /^checklist\.txt/ }))
    expect(card.getByText('Textdatei')).toBeVisible()
    expect(await screen.findByText('Release checklist - Review translations')).toBeVisible()

    await switchToEnglish()
    expect(card.getByText('Text')).toBeVisible()
    expect(card.getByText('checklist.txt')).toBeVisible()
    expect(screen.getByText('Release checklist - Review translations')).toBeVisible()
  })

  it('rewords only the reply with neither an original message nor its quoted text', async () => {
    const from = 'emma@example.org'
    const quoted = 'Please keep this note for the release.'
    const message = (id: string, body: string, replyTo: Message['replyTo']): Message => ({
      id, body, replyTo, from, conversationId: from, type: 'chat', isOutgoing: false,
      timestamp: new Date('2026-03-26T09:00:00Z'), stanzaId: undefined, originId: undefined,
    })
    const props = {
      showAvatar: false, isLastOutgoing: false, senderName: 'Emma', senderColor: 'black', avatarIdentifier: from,
      myReactions: [], onReaction: vi.fn(), onReply: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn().mockResolvedValue(undefined),
      getReactorName: (id: string) => id, formatTime: () => '09:00', timeFormat: '24h' as const,
    }
    const missing = message('reply-to-expired-message', 'I can take this one.', { id: 'expired-message' })
    const withQuote = message('reply-to-expired-note', 'I saved it in the checklist.', { id: 'expired-note', to: from, fallbackBody: quoted })
    const switchToEnglish = await renderInGerman(t => {
      const context = (msg: Message) => buildReplyContext(msg, undefined, () => 'Emma', () => 'black', () => ({ avatarIdentifier: from }), t)
      return <>
        <MessageBubble {...props} message={missing} replyContext={context(missing)} />
        <MessageBubble {...props} message={withQuote} replyContext={context(withQuote)} />
      </>
    })
    expect(screen.getByText('Originalnachricht nicht gefunden')).toBeVisible()
    expect(screen.getByText(quoted)).toBeVisible()

    await switchToEnglish()
    expect(screen.getByText('Original message not found')).toBeVisible()
    expect(screen.queryByText('Originalnachricht nicht gefunden')).not.toBeInTheDocument()
    expect(screen.getByText(quoted)).toBeVisible()
  })
})
