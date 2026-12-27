/** @vitest-environment jsdom */
import 'fake-indexeddb/auto'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Profiler } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { clearAllMessages, saveMessages } from '@fluux/sdk/cache'
import * as cache from '@fluux/sdk/cache'
import { setSearchClient } from '@fluux/sdk/stores'
import { useSearch, type Message, type RoomMessage, type SearchResult } from '@fluux/sdk'
import { roomMessageFixture } from '@/test-utils/roomMessages'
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

// Each press renders up to 300 static rows, which is slow under the parallel local gate.
const slow = { timeout: 30_000 }
const waitSlow = { timeout: 15_000 }
const rowCount = () => screen.queryAllByText(/^message \d+$/).length

it('stops offering Load earlier at 300 messages and says where the rest are', slow, async () => {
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
    await waitFor(() => expect(rowCount()).toBe(100 + press * 50), waitSlow)
  }

  expect(PREVIEW_MESSAGE_LIMIT).toBe(300)
  expect(rowCount()).toBe(300)
  expect(screen.queryByRole('button', { name: /chat\.loadEarlierMessages/ })).toBeNull()
  expect(screen.getByText('search.previewCapNotice')).toBeInTheDocument()
  // One "before" read opens the preview and one per press; a fifth press must not reach the cache.
  expect(vi.mocked(cache.getMessages).mock.calls.filter(([, , options]) => options && 'before' in options)).toHaveLength(5)

  const gotoButtons = screen.getAllByRole('button', { name: 'search.goToMessage' })
  fireEvent.click(gotoButtons[0].closest('div')!.textContent?.includes('search.previewCapNotice') ? gotoButtons[0] : gotoButtons[1])
  expect(navigation.navigateToConversation).toHaveBeenCalledExactlyOnceWith(conversationId, target.id, { fromList: undefined })
})

const roomJid = 'cap@conference.example.com'
const roomMessages = (count: number): RoomMessage[] => Array.from({ length: count }, (_, index) => roomMessageFixture({
  type: 'groupchat', roomJid, from: `${roomJid}/Peer`, nick: 'Peer', id: `r${index}`, stanzaId: `rs${index}`,
  originId: undefined, occupantId: undefined, body: `message ${index}`, timestamp: new Date(1_000_000 + index * 1000), isOutgoing: false,
}))

async function openRoomPreview(all: RoomMessage[], targetIndex: number) {
  await saveMessages('room', all)
  const target = all[targetIndex]
  const previewResult: SearchResult = { indexId: 'room-target', messageId: target.id, isRoom: true, conversationId: roomJid,
    conversationName: 'Cap room', from: target.from, stanzaId: target.stanzaId, body: target.body,
    timestamp: +target.timestamp, source: 'local', matchSnippet: null }
  const searchState = vi.mocked(useSearch).getMockImplementation()!()
  vi.mocked(useSearch).mockReturnValue({ ...searchState, previewResult, query: '', setPreviewResult: vi.fn() })
  render(<SearchContextView />)
  await screen.findByText(target.body)
}

const roomReads = () => vi.mocked(cache.getMessages).mock.calls
  .filter(([type, , options]) => type === 'room' && options && 'before' in options)
  .map(([, , options]) => (options as { limit?: number }).limit)

it('asks a room cache only for what fits on the last press', slow, async () => {
  // Target 990 of 1,000: 50 before + 10 from the target on = 60 rows, so presses add 50 until 40 are left.
  await openRoomPreview(roomMessages(1000), 990)
  expect(rowCount()).toBe(60)
  for (const expected of [110, 160, 210, 260, 300]) {
    fireEvent.click(screen.getByRole('button', { name: /chat\.loadEarlierMessages/ }))
    await waitFor(() => expect(rowCount()).toBe(expected), waitSlow)
  }
  expect(roomReads()).toEqual([50, 50, 50, 50, 50, 40])
  expect(screen.queryByRole('button', { name: /chat\.loadEarlierMessages/ })).toBeNull()
  expect(screen.getByText('search.previewCapNotice')).toBeInTheDocument()
})

it('ends history below the cap with no notice when a short page exhausts the cache', slow, async () => {
  await openRoomPreview(roomMessages(130), 70)
  expect(rowCount()).toBe(100)
  fireEvent.click(screen.getByRole('button', { name: /chat\.loadEarlierMessages/ }))
  await waitFor(() => expect(rowCount()).toBe(120), waitSlow)
  await waitFor(() => expect(screen.getByText('chat.historyStart')).toBeInTheDocument(), waitSlow)
  expect(screen.queryByRole('button', { name: /chat\.loadEarlierMessages/ })).toBeNull()
  expect(screen.queryByText('search.previewCapNotice')).toBeNull()
})

it('never shows the previous result\'s cap notice under a newly selected result', slow, async () => {
  const all = roomMessages(1000)
  await saveMessages('room', all)
  const resultFor = (index: number, conversationName: string): SearchResult => ({ indexId: `switch-${index}`,
    messageId: all[index].id, isRoom: true, conversationId: roomJid, conversationName, from: all[index].from,
    stanzaId: all[index].stanzaId, body: all[index].body, timestamp: +all[index].timestamp, source: 'local', matchSnippet: null })
  const searchState = vi.mocked(useSearch).getMockImplementation()!()
  const select = (previewResult: SearchResult) =>
    vi.mocked(useSearch).mockReturnValue({ ...searchState, previewResult, query: '', setPreviewResult: vi.fn() })
  // Sampled at every commit: the stale frame is replaced before an assertion after the update could see it.
  const noticeUnderSecondResult: boolean[] = []
  const loadEarlierOverCappedRows: boolean[] = []
  const view = () => (
    <Profiler id="preview" onRender={() => {
      if (!screen.queryByText('Second result')) return
      noticeUnderSecondResult.push(!!screen.queryByText('search.previewCapNotice'))
      if (rowCount() === PREVIEW_MESSAGE_LIMIT) {
        loadEarlierOverCappedRows.push(!!screen.queryByRole('button', { name: /chat\.loadEarlierMessages/ }))
      }
    }}>
      <SearchContextView />
    </Profiler>
  )

  select(resultFor(900, 'First result'))
  const { rerender } = render(view())
  await screen.findByText(all[900].body)
  for (let press = 1; press <= 4; press++) {
    fireEvent.click(screen.getByRole('button', { name: /chat\.loadEarlierMessages/ }))
    await waitFor(() => expect(rowCount()).toBe(100 + press * 50), waitSlow)
  }
  expect(screen.getByText('search.previewCapNotice')).toBeInTheDocument()

  select(resultFor(300, 'Second result'))
  rerender(view())
  await screen.findByText(all[300].body, undefined, waitSlow)
  expect(noticeUnderSecondResult.length).toBeGreaterThan(1)
  expect(noticeUnderSecondResult).not.toContain(true)
  expect(loadEarlierOverCappedRows.length).toBeGreaterThan(0)
  expect(loadEarlierOverCappedRows).not.toContain(true)
})
