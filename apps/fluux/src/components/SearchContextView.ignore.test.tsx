/**
 * The search preview hides people ignored in a room (docs/ROADMAP_2026.md,
 * Polish: filter muted users from search results).
 *
 * The muted occupant is ignored the way the members panel records it: by the
 * XEP-0421 occupant id, with the real JID beside it. A reply is judged by who wrote
 * the message it quotes when that message is known. Older history without an
 * occupant id and reactions, which name only a nick, stay visible unless the
 * ignore list names that nick (the reviewed choice "use verified authors; keep
 * items from unknown authors visible").
 */
import 'fake-indexeddb/auto'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearAllMessages, saveMessages } from '@fluux/sdk/cache'
import { connectionStore, findQuotedAuthors, ignoreStore, roomStore, searchStore, setSearchClient } from '@fluux/sdk/stores'
import { useSearch, type RoomMessage } from '@fluux/sdk'
import { roomMessageFixture } from '@/test-utils/roomMessages'
import { messageRowId } from './conversation/messageRowIdentity'
import { SearchContextMessageList, SearchContextView } from './SearchContextView'

vi.unmock('@fluux/sdk/stores')
vi.unmock('@fluux/sdk/react')
vi.mock('./conversation', async importOriginal => {
  const actual = await importOriginal<typeof import('./conversation')>()
  return {
    ...actual,
    MessageList: ({ timeline: { messages }, renderMessage }: { timeline: { messages: RoomMessage[] }; renderMessage: (message: RoomMessage, index: number, group: RoomMessage[], marker: boolean, onMediaLoad: () => void) => ReactNode }) =>
      <div>{messages.map((message, index) => <article key={messageRowId(message)} data-testid={`row-${message.id}`}>
        {renderMessage(message, index, messages, false, () => {})}
      </article>)}</div>,
  }
})
vi.mock('./conversation/UserInfoPopover', () => ({ UserInfoPopover: ({ children }: { children: ReactNode }) => children }))
vi.mock('@/hooks/useNavigateToTarget', () => ({ useNavigateToTarget: () => ({ navigateToRoom: vi.fn(), navigateToConversation: vi.fn() }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))

const room = 'team@conference.example.test'
const emmaOccupantId = 'kH8vS3hf2lQ0aZ'
const emmaJid = 'emma@example.test'

function message(id: string, nick: string, body: string, minute: number, extra: Partial<RoomMessage> = {}): RoomMessage {
  return roomMessageFixture({
    type: 'groupchat', id, stanzaId: `archive-${id}`, originId: id, roomJid: room, from: `${room}/${nick}`, nick,
    occupantId: undefined, body, timestamp: new Date(Date.UTC(2026, 11, 21, 9, minute)), isOutgoing: false, ...extra,
  })
}

const emmaHistory = message('emma-history', 'Emma', 'Standup notes are in the shared doc', 2)
const emmaLive = message('emma-live', 'Emma', 'Standup moves to 3pm today', 10, { occupantId: emmaOccupantId })
const oliviaReply = message('olivia-reply', 'Olivia', 'Fine by me for standup', 12, {
  occupantId: 'Pq7rT2mXw9LcBe',
  replyTo: { id: emmaLive.stanzaId!, to: `${room}/Emma`, fallbackBody: emmaLive.body },
})
const oliviaPlain = message('olivia-plain', 'Olivia', 'I missed the standup yesterday', 14, {
  occupantId: 'Pq7rT2mXw9LcBe', reactions: { '👍': ['James', 'Emma'] },
})

const props: Omit<ComponentProps<typeof SearchContextMessageList>, 'messages'> = {
  conversationId: 'preview', messageConversationId: room, isRoom: true,
  highlightedMessage: oliviaPlain, onHighlightedClick: vi.fn(), contactsByJid: new Map(),
}

const thumbsUpCount = () => within(screen.getByTestId('row-olivia-plain')).getByText('👍').nextElementSibling?.textContent

/** A room that discloses no JID, which Emma, muted there by occupant id, has left. */
function joinWithEmmaGone() {
  roomStore.getState().reset()
  roomStore.getState().addRoom({ jid: room, name: 'Team', joined: true, nickname: 'Me', isBookmarked: true, unreadCount: 0,
    mentionsCount: 0, typingUsers: new Set(), occupants: new Map() })
  ignoreStore.getState().addIgnored(room, { identifier: emmaOccupantId, displayName: 'Emma' })
}

describe('search preview with an occupant ignored in the room', () => {
  beforeEach(async () => {
    await clearAllMessages()
    ignoreStore.getState().reset()
    roomStore.getState().reset()
    roomStore.getState().addRoom({ jid: room, name: 'Team', joined: true, nickname: 'Me', isBookmarked: true, unreadCount: 0,
      mentionsCount: 0, typingUsers: new Set(), occupants: new Map() })
    roomStore.getState().addOccupant(room, { nick: 'Emma', jid: `${emmaJid}/phone`, occupantId: emmaOccupantId, affiliation: 'member', role: 'participant' })
    roomStore.getState().addOccupant(room, { nick: 'Olivia', jid: 'olivia@example.test/laptop', occupantId: 'Pq7rT2mXw9LcBe', affiliation: 'member', role: 'participant' })
  })

  it('leaves out their messages and replies quoting them, keeps what only names their nick, and brings everything back when unmuted', async () => {
    ignoreStore.getState().addIgnored(room, { identifier: emmaOccupantId, displayName: 'Emma', jid: emmaJid })
    const rows = [emmaHistory, emmaLive, oliviaReply, oliviaPlain]
    render(<SearchContextMessageList {...props} hideIgnored messages={rows} quotedAuthors={await findQuotedAuthors(room, rows)} />)

    expect(screen.getByTestId('row-emma-history')).toHaveTextContent('Standup notes are in the shared doc')
    expect(screen.queryByTestId('row-emma-live')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-olivia-reply')).not.toBeInTheDocument()
    expect(screen.getByTestId('row-olivia-plain')).toHaveTextContent('I missed the standup yesterday')
    expect(thumbsUpCount()).toBe('2')

    act(() => ignoreStore.getState().removeIgnored(room, emmaOccupantId))

    expect(screen.getByTestId('row-emma-history')).toHaveTextContent('Standup notes are in the shared doc')
    expect(screen.getByTestId('row-emma-live')).toHaveTextContent('Standup moves to 3pm today')
    expect(screen.getByTestId('row-olivia-reply')).toHaveTextContent('Fine by me for standup')
    expect(thumbsUpCount()).toBe('2')
  })

  it('hides a reply by who wrote the message it quotes after they left a room that discloses no JID, keeping their nick-only history and reactions', async () => {
    joinWithEmmaGone()
    const rows = [emmaHistory, emmaLive, oliviaReply, oliviaPlain]

    render(<SearchContextMessageList {...props} hideIgnored messages={rows} quotedAuthors={await findQuotedAuthors(room, rows)} />)

    expect(screen.getByTestId('row-emma-history')).toHaveTextContent('Standup notes are in the shared doc')
    expect(screen.queryByTestId('row-emma-live')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-olivia-reply')).not.toBeInTheDocument()
    expect(thumbsUpCount()).toBe('2')
  })

  it('keeps older history, a reply quoting it and a reaction under a nick they took later, in a room that shows JIDs', async () => {
    roomStore.getState().addOccupant(room, { nick: 'Sam', jid: 'sam@example.test/desk', occupantId: 'Rt5yU8iOp2AsDf', affiliation: 'member', role: 'participant' })
    roomStore.getState().removeOccupant(room, 'Sam')
    roomStore.getState().removeOccupant(room, 'Emma')
    roomStore.getState().addOccupant(room, { nick: 'Sam', jid: `${emmaJid}/phone`, occupantId: emmaOccupantId, affiliation: 'member', role: 'participant' })
    ignoreStore.getState().addIgnored(room, { identifier: emmaOccupantId, displayName: 'Emma', jid: emmaJid })
    const samOld = message('sam-old', 'Sam', 'Standup notes template is pinned', 1)
    const replyOld = message('olivia-template', 'Olivia', 'The standup template helps', 3, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: samOld.stanzaId!, to: `${room}/Sam` },
    })
    const reactedBySam = { ...oliviaPlain, reactions: { '👍': ['James', 'Sam'] } }
    const rows = [samOld, replyOld, emmaLive, oliviaReply, reactedBySam]

    render(<SearchContextMessageList {...props} hideIgnored messages={rows} quotedAuthors={await findQuotedAuthors(room, rows)} />)

    expect(screen.getByTestId('row-sam-old')).toHaveTextContent('Standup notes template is pinned')
    expect(screen.getByTestId('row-olivia-template')).toHaveTextContent('The standup template helps')
    expect(thumbsUpCount()).toBe('2')
    expect(screen.queryByTestId('row-emma-live')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-olivia-reply')).not.toBeInTheDocument()
  })

  it('leaves out messages and reactions of someone ignored by nick in a room that shows neither occupant ids nor JIDs', () => {
    roomStore.getState().reset()
    roomStore.getState().addRoom({ jid: room, name: 'Team', joined: true, nickname: 'Me', isBookmarked: true, unreadCount: 0,
      mentionsCount: 0, typingUsers: new Set(), occupants: new Map() })
    ignoreStore.getState().addIgnored(room, { identifier: 'Emma', displayName: 'Emma' })
    const oliviaNickOnly = { ...oliviaPlain, occupantId: undefined }

    render(<SearchContextMessageList {...props} hideIgnored messages={[emmaHistory, oliviaNickOnly]} />)

    expect(screen.queryByTestId('row-emma-history')).not.toBeInTheDocument()
    expect(screen.getByTestId('row-olivia-plain')).toHaveTextContent('I missed the standup yesterday')
    expect(thumbsUpCount()).toBe('1')
  })

  it('judges replies naming the same reused message id by the address each one names', async () => {
    joinWithEmmaGone()
    const emmaCounter = message('msg-42', 'Emma', 'Standup slides are uploaded', 3, { stanzaId: 'archive-emma-42', occupantId: emmaOccupantId })
    const jamesCounter = message('msg-42', 'James', 'Standup room is booked', 4, { stanzaId: 'archive-james-42', occupantId: 'Jm4wE1aRt7YuIo' })
    const toEmma = message('reply-emma', 'Olivia', 'Thanks for the slides', 5, { replyTo: { id: 'msg-42', to: `${room}/Emma` } })
    const toJames = message('reply-james', 'Olivia', 'Thanks for booking', 6, { replyTo: { id: 'msg-42', to: `${room}/James` } })
    const rows = [emmaCounter, jamesCounter, toEmma, toJames, oliviaPlain]

    render(<SearchContextMessageList {...props} hideIgnored messages={rows} quotedAuthors={await findQuotedAuthors(room, rows)} />)

    expect(screen.queryByTestId('row-reply-emma')).not.toBeInTheDocument()
    expect(screen.getByTestId('row-reply-james')).toHaveTextContent('Thanks for booking')
    expect(screen.getByTestId('row-msg-42')).toHaveTextContent('Standup room is booked')
  })

  it('hides a reply whose quoted message lies outside the rows it opened with', async () => {
    joinWithEmmaGone()
    const quoted = message('emma-quoted', 'Emma', 'Retro moves to Thursday', 0, { occupantId: emmaOccupantId })
    const between = Array.from({ length: 50 }, (_, index) => message(`olivia-${index}`, 'Olivia', `Agenda item ${index}`, 1 + index))
    const reply = message('olivia-reply-late', 'Olivia', 'Thursday works', 51, {
      replyTo: { id: quoted.stanzaId!, to: `${room}/Emma`, fallbackBody: quoted.body },
    })
    const target = message('olivia-target', 'Olivia', 'Retro notes are up', 52)
    await saveMessages('room', [quoted, ...between, reply, target])
    const search = vi.mocked(useSearch).getMockImplementation()!()
    vi.mocked(useSearch).mockReturnValue({ ...search, query: '', setPreviewResult: vi.fn(), previewResult: {
      indexId: target.id, messageId: target.id, isRoom: true, conversationId: room, conversationName: 'Team',
      from: target.from, stanzaId: target.stanzaId, body: target.body, timestamp: +target.timestamp, source: 'local', matchSnippet: null,
    } })

    render(<SearchContextView />)

    await waitFor(() => expect(screen.getByTestId('row-olivia-target')).toBeInTheDocument())
    expect(screen.queryByTestId('row-emma-quoted')).not.toBeInTheDocument()
    expect(screen.getByTestId('row-olivia-1')).toHaveTextContent('Agenda item 1')
    expect(screen.queryByTestId('row-olivia-reply-late')).not.toBeInTheDocument()
  })

  it('hides a reply beside the previewed match once an archive page shows what it quotes, keeping that match open, over a cached copy naming only a nick', async () => {
    joinWithEmmaGone()
    const quoted = message('emma-board', 'Emma', 'Retro board is ready', 0, { occupantId: emmaOccupantId })
    const reply = message('olivia-board-reply', 'Olivia', 'Nice retro board', 2, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: quoted.stanzaId!, to: `${room}/Emma`, fallbackBody: quoted.body },
    })
    const target = message('olivia-board-target', 'Olivia', 'Retro starts at four', 3, { occupantId: 'Pq7rT2mXw9LcBe' })
    await saveMessages('room', [{ ...quoted, occupantId: undefined }, reply, target])
    const previewResult = {
      indexId: target.id, messageId: target.id, isRoom: true, conversationId: room, conversationName: 'Team', from: target.from,
      stanzaId: target.stanzaId, body: target.body, timestamp: +target.timestamp, source: 'local' as const, matchSnippet: null,
    }
    const search = vi.mocked(useSearch).getMockImplementation()!()
    const showSearch = (isSearchingMAM: boolean) =>
      vi.mocked(useSearch).mockReturnValue({ ...search, query: 'retro', setPreviewResult: vi.fn(), previewResult, isSearchingMAM })
    showSearch(false)
    const { rerender } = render(<SearchContextView />)
    await waitFor(() => expect(screen.getByTestId('row-olivia-board-reply')).toHaveTextContent('Nice retro board'))
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [{ ...quoted, isDelayed: true }], complete: true, page: {} }) } } as unknown as Parameters<typeof setSearchClient>[0])
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.setState({ query: 'retro', searchScope: room })

    try {
      showSearch(true)
      rerender(<SearchContextView />)
      searchStore.getState().searchMAM()
      await waitFor(() => expect(searchStore.getState().isSearchingMAM).toBe(false))
      showSearch(false)
      rerender(<SearchContextView />)

      await waitFor(() => expect(screen.queryByTestId('row-olivia-board-reply')).not.toBeInTheDocument())
      expect(screen.getByTestId('row-olivia-board-target')).toHaveTextContent('Retro starts at four')
    } finally {
      searchStore.getState().clearSearch()
      setSearchClient(null)
    }
  })

  it('hides a reply beside the previewed match once an archive page shows the message it names is theirs, over a cached message of someone else carrying that id as its own', async () => {
    joinWithEmmaGone()
    const quoted = message('emma-plan', 'Emma', 'Retro plan is ready', 0, { occupantId: emmaOccupantId })
    // Another occupant once used the nick Emma; their client chose the archive id of Emma's message as its own id.
    const otherEmma = message('other-emma', 'Emma', 'Board colors are picked', 1, {
      occupantId: 'Rt5yU8iOp1AsDf', id: quoted.stanzaId!, originId: quoted.stanzaId!,
    })
    const reply = message('olivia-plan-reply', 'Olivia', 'Nice retro plan', 2, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: quoted.stanzaId!, to: `${room}/Emma`, fallbackBody: quoted.body },
    })
    const target = message('olivia-plan-target', 'Olivia', 'Retro starts at four', 3, { occupantId: 'Pq7rT2mXw9LcBe' })
    await saveMessages('room', [otherEmma, reply, target])
    const previewResult = {
      indexId: target.id, messageId: target.id, isRoom: true, conversationId: room, conversationName: 'Team', from: target.from,
      stanzaId: target.stanzaId, body: target.body, timestamp: +target.timestamp, source: 'local' as const, matchSnippet: null,
    }
    const search = vi.mocked(useSearch).getMockImplementation()!()
    const showSearch = (isSearchingMAM: boolean) =>
      vi.mocked(useSearch).mockReturnValue({ ...search, query: 'retro', setPreviewResult: vi.fn(), previewResult, isSearchingMAM })
    showSearch(false)
    const { rerender } = render(<SearchContextView />)
    await waitFor(() => expect(screen.getByTestId('row-olivia-plan-reply')).toHaveTextContent('Nice retro plan'))
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [{ ...quoted, isDelayed: true }], complete: true, page: {} }) } } as unknown as Parameters<typeof setSearchClient>[0])
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.setState({ query: 'retro', searchScope: room })

    try {
      showSearch(true)
      rerender(<SearchContextView />)
      searchStore.getState().searchMAM()
      await waitFor(() => expect(searchStore.getState().isSearchingMAM).toBe(false))
      showSearch(false)
      rerender(<SearchContextView />)

      await waitFor(() => expect(screen.queryByTestId('row-olivia-plan-reply')).not.toBeInTheDocument())
      expect(screen.getByTestId('row-olivia-plan-target')).toHaveTextContent('Retro starts at four')
    } finally {
      searchStore.getState().clearSearch()
      setSearchClient(null)
    }
  })

  it('keeps every row in Saved, which does not ask to hide ignored people', () => {
    ignoreStore.getState().addIgnored(room, { identifier: emmaOccupantId, displayName: 'Emma', jid: emmaJid })

    render(<SearchContextMessageList {...props} highlightedMessage={emmaLive} messages={[emmaLive, oliviaPlain]} />)

    expect(screen.getByTestId('row-emma-live')).toHaveTextContent('Standup moves to 3pm today')
    expect(thumbsUpCount()).toBe('2')
  })
})
