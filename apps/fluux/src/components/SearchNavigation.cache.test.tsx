/** @vitest-environment jsdom */
import 'fake-indexeddb/auto'
import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { clearAllMessages, getMessages, getMessagesAround, saveMessages } from '@fluux/sdk/cache'
import { chatStore, roomStore, searchStore } from '@fluux/sdk/stores'
import { useChatStore, useRoomStore } from '@fluux/sdk/react'
import { messageRowRef, rebuildSearchIndex, useSearch, type Message, type RoomMessage, type SearchResult } from '@fluux/sdk'
import { roomMessageFixture } from '@/test-utils/roomMessages'
import { useNavigateToTarget } from '@/hooks/useNavigateToTarget'
import { scrollStateManager } from '@/utils/scrollStateManager'
import { SearchContextView } from './SearchContextView'
import { MessageList } from './conversation/MessageList'
import { _resetDBForTesting as reopenMessageCache } from '../../../../packages/fluux-sdk/src/utils/messageCache'
import { messageRowId } from './conversation/messageRowIdentity'

vi.unmock('@fluux/sdk/react')
vi.mock('./conversation/UserInfoPopover', () => ({ UserInfoPopover: ({ children }: { children: ReactNode }) => children }))
vi.mock('@/utils/dismissNotification', () => ({ dismissNotification: vi.fn() }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))

const originalScrollIntoView = Element.prototype.scrollIntoView
const ROOM = 'navigation@conference.example.com'
const EMPTY: RoomMessage[] = []
const loadAround = vi.fn((ref: Parameters<ReturnType<typeof roomStore.getState>['loadMessagesAroundFromCache']>[1], signal?: AbortSignal) =>
  roomStore.getState().loadMessagesAroundFromCache(ROOM, ref, { before: 1, after: 1 }, signal))
function LiveList({ literal }: { literal?: string }) {
  const messages = useRoomStore(state => state.messages.get(ROOM) ?? EMPTY)
  const targetMessageId = useRoomStore(state => state.targetMessageId)
  const { navigateToRoom } = useNavigateToTarget()
  return <div data-testid="live-list">
    <button type="button" onClick={() => navigateToRoom(ROOM, literal)}>Open literal</button>
    <MessageList conversationId={ROOM} timeline={{ messages, history: { onLoadAround: loadAround } }}
      target={{ id: targetMessageId, onConsumed: () => roomStore.getState().setTargetMessageId(null) }}
      renderMessage={message => <span>{message.body}</span>} />
  </div>
}
function row(id: string, time: number, body: string): RoomMessage {
  return roomMessageFixture({ type: 'groupchat', roomJid: ROOM, from: ROOM + '/Peer', nick: 'Peer',
    id, originId: undefined, occupantId: 'peer', stanzaId: 'archive-' + id, body, timestamp: new Date(time), isOutgoing: false })
}
beforeEach(async () => {
  Element.prototype.scrollIntoView = vi.fn()
  await clearAllMessages()
  roomStore.getState().reset()
  roomStore.getState().addRoom({ jid: ROOM, name: 'Navigation', nickname: 'Me', joined: true, isBookmarked: true,
    occupants: new Map(), unreadCount: 0, mentionsCount: 0, typingUsers: new Set() })
  roomStore.getState().setActiveRoom(ROOM)
  scrollStateManager.reset()
  localStorage.setItem('fluux:flags:enableMessageVirtualization', 'false')
  loadAround.mockClear()
})
afterEach(() => { cleanup(); Element.prototype.scrollIntoView = originalScrollIntoView; localStorage.clear(); roomStore.getState().reset() })

it('loads an evicted search result through navigation and highlights its confirmed occurrence', async () => {
  const target = row('shared', 2000, 'Confirmed target')
  const uncertain = { ...target,  timestamp: new Date(1000), body: 'Uncertain collision' }
  const latest = Array.from({ length: 120 }, (_, i) => row('tail-' + i, 3000 + i, 'Recent ' + i))
  await saveMessages('room', [uncertain, target, ...latest])
  roomStore.setState({ messages: new Map([[ROOM, latest]]) })
  const previewResult: SearchResult = { indexId: 'target', messageId: target.id, isRoom: true, conversationId: ROOM,
    conversationName: 'Navigation', from: target.from, stanzaId: target.stanzaId, occupantId: target.occupantId,
     body: target.body, timestamp: +target.timestamp, source: 'local', matchSnippet: null }
  vi.mocked(useSearch).mockReturnValue({ ...vi.mocked(useSearch).getMockImplementation()!(), previewResult, query: 'unmatched', setPreviewResult: vi.fn() })
  render(<MemoryRouter><SearchContextView /><LiveList /></MemoryRouter>)
  await screen.findByText(target.body)
  const live = screen.getByTestId('live-list')
  expect(live.textContent).not.toContain(target.body)
  fireEvent.click(screen.getByText('search.goToMessage'))
  await waitFor(() => expect(live.textContent).toContain(target.body))
  expect(loadAround).toHaveBeenCalledWith(messageRowRef(target), expect.any(AbortSignal))
  await waitFor(() => {
    const highlighted = live.querySelector<HTMLElement>('.message-highlight')
    expect(highlighted?.dataset.messageRowId).toBe(messageRowId(target))
  })
})

it.each(['occupant-row:["wire","peer"]', 'archive-row:["wire","peer","archive"]', 'client-row:"wire"'])(
  'navigates a literal opaque ID in the DOM and cache: %s', async literal => {
    const target = row(literal, 1000, 'Literal target')
    const decoy = row('wire', 2000, 'Decoded decoy')
    const latest = Array.from({ length: 120 }, (_, i) => row('tail-' + i, 3000 + i, 'Recent ' + i))
    await saveMessages('room', [target, decoy, ...latest])
    roomStore.setState({ messages: new Map([[ROOM, [decoy, ...latest]]]) })
    render(<MemoryRouter><LiveList literal={literal} /></MemoryRouter>)
    fireEvent.click(screen.getByText('Open literal'))
    const live = screen.getByTestId('live-list')
    await waitFor(() => expect(live.textContent).toContain(target.body))
    expect(loadAround).toHaveBeenCalledWith({ id: literal }, expect.any(AbortSignal))
    await waitFor(() => expect(live.querySelector<HTMLElement>('.message-highlight')?.dataset.messageId).toBe(literal))
  },
)

// FLM-1236: the explicit jump must load an absent qualified row, not consume its mounted alias.
it('loads an off-window chat Search hit instead of jumping to a mounted stanza alias', async () => {
  const conversationId = 'travel@example.com'
  const target: Message = { type: 'chat', conversationId, from: conversationId, id: 'rail-directions',
    stanzaId: 'desk-37', originId: undefined, ownArchiveId: 'platform-directions', ownArchiveBy: 'romeo@montague.example',
    body: 'Use the platform entrance', timestamp: new Date(2_000), isOutgoing: false }
  const alias: Message = { ...target, id: 'car-park-directions', stanzaId: target.id, ownArchiveId: 'car-park-directions',
    body: 'Use the car park entrance', timestamp: new Date(5_000) }
  const latest = Array.from({ length: 100 }, (_, i): Message => ({ ...target, id: `travel-update-${i}`,
    stanzaId: `peer-stamp-${i}`, ownArchiveId: `archive-travel-${i}`, body: `Travel update ${i + 1}`,
    timestamp: new Date(3_000 + i) }))
  expect(await saveMessages('chat', [target, ...latest, alias])).toBe(true)
  const store = chatStore.getState()
  store.addConversation({ id: conversationId, name: 'Travel', type: 'chat', unreadCount: 0 })
  store.setActiveConversation(conversationId)
  chatStore.setState({ messages: new Map([[conversationId, [alias]]]) })
  const loadChatAround = vi.fn((ref: ReturnType<typeof messageRowRef>, signal?: AbortSignal) =>
    chatStore.getState().loadMessagesAroundFromCache(conversationId, ref, { before: 0, after: 1 }, signal))
  function LiveChat() {
    const messages = useChatStore(state => state.messages.get(conversationId)!)
    const targetMessageId = useChatStore(state => state.targetMessageId)
    return <div data-testid="live-chat">
      <MessageList conversationId={conversationId} timeline={{ messages, history: { onLoadAround: loadChatAround } }}
        target={{ id: targetMessageId, onConsumed: () => chatStore.getState().setTargetMessageId(null) }}
        renderMessage={message => <span>{message.body}</span>} />
    </div>
  }
  const previewResult: SearchResult = { indexId: target.ownArchiveId!, messageId: target.id, isRoom: false,
    conversationId, conversationName: 'Travel', from: target.from, stanzaId: target.stanzaId,
    ownArchiveBy: target.ownArchiveBy, ownArchiveId: target.ownArchiveId,
    body: target.body, timestamp: +target.timestamp, source: 'local', matchSnippet: null }
  vi.mocked(useSearch).mockReturnValue({ ...vi.mocked(useSearch).getMockImplementation()!(), previewResult,
    query: 'platform', setPreviewResult: vi.fn() })
  const shown = render(<MemoryRouter><SearchContextView /><LiveChat /></MemoryRouter>)
  try {
    await screen.findByText('search.goToMessage')
    const live = screen.getByTestId('live-chat')
    expect(live.textContent).toContain(alias.body)
    expect(live.textContent).not.toContain(target.body)
    fireEvent.click(screen.getByText('search.goToMessage'))
    await waitFor(() => expect(loadChatAround).toHaveBeenCalledWith(expect.objectContaining({
      id: target.id, ownArchiveId: target.ownArchiveId, ownArchiveBy: target.ownArchiveBy,
    }), expect.any(AbortSignal)))
    await waitFor(() => expect(live.querySelector('.message-highlight')?.textContent).toContain(target.body))
    expect(chatStore.getState().targetMessageId).toBeNull()
  } finally {
    shown.unmount()
    chatStore.getState().reset()
  }
})

// FLM-1236: reopening the cache and jumping on either search hit must keep both archive occurrences.
it('renders both reopened chat rows and opens each Search hit in its own cache window', async () => {
  const conversationId = 'travel@example.com'
  const first: Message = { type: 'chat', conversationId, from: conversationId, id: 'rail-directions',
    stanzaId: 'desk-37', originId: undefined, ownArchiveId: 'platform-directions', ownArchiveBy: 'romeo@montague.example',
    body: 'Use the platform entrance', timestamp: new Date(2_000), isOutgoing: false }
  const second: Message = { ...first, ownArchiveId: 'north-directions', body: 'Use the north entrance', timestamp: new Date(7_000) }
  expect(await saveMessages('chat', [first, second])).toBe(true)
  reopenMessageCache()
  await rebuildSearchIndex()
  searchStore.getState().search('entrance')
  await waitFor(() => expect(searchStore.getState().results.map(hit => hit.body).sort()).toEqual([second.body, first.body]))
  const hits = searchStore.getState().results
  expect(hits).toEqual(expect.arrayContaining([first, second].map(row => expect.objectContaining({
    body: row.body, ownArchiveId: row.ownArchiveId, ownArchiveBy: row.ownArchiveBy,
  }))))
  const reopened = await getMessages('chat', conversationId, { limit: 10 })
  const { container, unmount } = render(<MessageList conversationId={conversationId} timeline={{ messages: reopened }}
    renderMessage={message => <span>{message.body}</span>} />)
  expect([...container.querySelectorAll('.message-row')].map(row => row.textContent)).toEqual([first.body, second.body])
  unmount()

  const preview = vi.fn()
  function ChatAndPreview({ hit }: { hit: SearchResult }) {
    vi.mocked(useSearch).mockReturnValue({ ...vi.mocked(useSearch).getMockImplementation()!(), previewResult: hit,
      query: 'entrance', setPreviewResult: preview })
    return <MemoryRouter><SearchContextView /></MemoryRouter>
  }
  const shown = render(<ChatAndPreview hit={hits[0]} />)
  try {
    for (const hit of hits) {
      shown.rerender(<ChatAndPreview hit={hit} />)
      await waitFor(() => {
        const highlighted = shown.container.querySelectorAll('.message-row.message-highlight-persistent')
        expect(highlighted).toHaveLength(1)
        expect(highlighted[0].textContent).toContain(hit.body)
      })
      fireEvent.click(screen.getByText('search.goToMessage'))
      const ref = await waitFor(() => {
        const { activeConversationId, activationPending, targetMessageId } = chatStore.getState()
        expect(activeConversationId).toBe(conversationId)
        expect(activationPending).toBe(false)
        assert(targetMessageId && typeof targetMessageId === 'object')
        expect(targetMessageId).toMatchObject({
          id: hit.messageId, ownArchiveId: hit.ownArchiveId, ownArchiveBy: hit.ownArchiveBy,
        })
        return targetMessageId
      })
      const [row] = await getMessagesAround('chat', conversationId, ref, { before: 0, after: 0 })
      expect(row?.body).toBe(hit.body)
    }

    // Search can read the previous index entries before the deletion reaches the index.
    expect(await saveMessages('chat', [{ ...first, body: '', isRetracted: true, retractedAt: new Date(8_000) }])).toBe(true)
    reopenMessageCache()
    const afterDeletion = await getMessages('chat', conversationId, { limit: 10 })
    const deleted = afterDeletion.filter(message => message.isRetracted)
    expect(deleted).toMatchObject([{ ownArchiveId: first.ownArchiveId, body: '' }])
    act(() => chatStore.setState({ messages: new Map([[conversationId, deleted]]) }))
    searchStore.getState().search('entrance')
    await waitFor(() => expect(searchStore.getState().results.map(hit => hit.body)).toEqual([second.body]))
  } finally {
    chatStore.getState().reset()
    searchStore.getState().clearSearch()
  }
})
