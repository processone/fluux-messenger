/** @vitest-environment jsdom */
// Intent: FLM-1027 plan, part cap-both-previews. The search result preview is a
// non-virtualized list, so it stops growing at PREVIEW_MESSAGE_LIMIT messages.
import 'fake-indexeddb/auto'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { clearAllMessages, saveMessages } from '@fluux/sdk/cache'
import * as cache from '@fluux/sdk/cache'
import { setSearchClient } from '@fluux/sdk/stores'
import { useSearch, type Message, type SearchResult } from '@fluux/sdk'
import { PREVIEW_MESSAGE_LIMIT } from '@/utils/previewMessageLimit'
import { SearchContextView } from './SearchContextView'

vi.mock('@fluux/sdk/cache', async importOriginal => {
  const actual = await importOriginal<typeof import('@fluux/sdk/cache')>()
  return { ...actual, getMessages: vi.fn(actual.getMessages) }
})
const navigation = vi.hoisted(() => ({ navigateToRoom: vi.fn(), navigateToConversation: vi.fn() }))
vi.mock('@/hooks/useNavigateToTarget', () => ({ useNavigateToTarget: () => navigation }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))

const conversationId = 'alice@example.com'
const messages: Message[] = Array.from({ length: 1000 }, (_, index) => ({
  type: 'chat', conversationId, from: conversationId, id: `m${index}`, stanzaId: `s${index}`, originId: undefined,
  body: `message ${index}`, timestamp: new Date(1_000_000 + index * 1000), isOutgoing: false,
}))

beforeEach(async () => {
  await clearAllMessages()
  setSearchClient(null)
  vi.mocked(cache.getMessages).mockClear()
  navigation.navigateToConversation.mockClear()
})

const rowCount = () => screen.queryAllByText(/^message \d+$/).length

it('stops offering Load earlier at 300 messages and says where the rest are', async () => {
  await saveMessages('chat', messages)
  const target = messages[900]
  const previewResult: SearchResult = { indexId: 'target', messageId: target.id, isRoom: false, conversationId,
    conversationName: 'Alice', from: target.from, stanzaId: target.stanzaId, body: target.body,
    timestamp: +target.timestamp, source: 'local', matchSnippet: null }
  const searchState = vi.mocked(useSearch).getMockImplementation()!()
  vi.mocked(useSearch).mockReturnValue({ ...searchState, previewResult, query: '', setPreviewResult: vi.fn() })

  render(<SearchContextView />)
  await screen.findByText(target.body)
  expect(rowCount()).toBe(100)
  expect(screen.queryByText('search.previewCapNotice')).toBeNull()

  for (let press = 1; press <= 4; press++) {
    fireEvent.click(screen.getByRole('button', { name: /chat\.loadEarlierMessages/ }))
    await waitFor(() => expect(rowCount()).toBe(100 + press * 50))
  }

  expect(PREVIEW_MESSAGE_LIMIT).toBe(300)
  expect(rowCount()).toBe(300)
  expect(screen.queryByRole('button', { name: /chat\.loadEarlierMessages/ })).toBeNull()
  expect(screen.getByText('search.previewCapNotice')).toBeInTheDocument()
  // One "before" read opens the preview and one per press; a fifth press must not reach the cache.
  expect(vi.mocked(cache.getMessages).mock.calls.filter(([, , options]) => options && 'before' in options)).toHaveLength(5)

  const gotoButtons = screen.getAllByRole('button', { name: 'search.goToMessage' })
  fireEvent.click(gotoButtons[0].closest('div')!.textContent?.includes('search.previewCapNotice') ? gotoButtons[0] : gotoButtons[1])
  expect(navigation.navigateToConversation).toHaveBeenCalledExactlyOnceWith(conversationId, target.id)
})
