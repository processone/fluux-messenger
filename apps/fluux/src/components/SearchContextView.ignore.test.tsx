/**
 * The search preview hides people ignored in a room, as the room view does
 * (docs/ROADMAP_2026.md, Polish: filter muted users from search results).
 *
 * The muted occupant is ignored the way the members panel records it: by the
 * XEP-0421 occupant id, with the real JID beside it. Older history carries no
 * occupant id and matches through the nick-to-JID cache occupant presence fills.
 */
import 'fake-indexeddb/auto'
import { act, render, screen, within } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ignoreStore, roomStore } from '@fluux/sdk/stores'
import type { RoomMessage } from '@fluux/sdk'
import { roomMessageFixture } from '@/test-utils/roomMessages'
import { messageRowId } from './conversation/messageRowIdentity'
import { SearchContextMessageList } from './SearchContextView'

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

describe('search preview with an occupant ignored in the room', () => {
  beforeEach(() => {
    ignoreStore.getState().reset()
    roomStore.getState().reset()
    roomStore.getState().addRoom({ jid: room, name: 'Team', joined: true, nickname: 'Me', isBookmarked: true, unreadCount: 0,
      mentionsCount: 0, typingUsers: new Set(), occupants: new Map() })
    roomStore.getState().addOccupant(room, { nick: 'Emma', jid: `${emmaJid}/phone`, occupantId: emmaOccupantId, affiliation: 'member', role: 'participant' })
    roomStore.getState().addOccupant(room, { nick: 'Olivia', jid: 'olivia@example.test/laptop', occupantId: 'Pq7rT2mXw9LcBe', affiliation: 'member', role: 'participant' })
  })

  it('leaves out their messages, replies quoting them and their reactions, and brings them back when unmuted', () => {
    ignoreStore.getState().addIgnored(room, { identifier: emmaOccupantId, displayName: 'Emma', jid: emmaJid })
    render(<SearchContextMessageList {...props} hideIgnored messages={[emmaHistory, emmaLive, oliviaReply, oliviaPlain]} />)

    expect(screen.queryByTestId('row-emma-history')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-emma-live')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-olivia-reply')).not.toBeInTheDocument()
    expect(screen.getByTestId('row-olivia-plain')).toHaveTextContent('I missed the standup yesterday')
    expect(thumbsUpCount()).toBe('1')

    act(() => ignoreStore.getState().removeIgnored(room, emmaOccupantId))

    expect(screen.getByTestId('row-emma-history')).toHaveTextContent('Standup notes are in the shared doc')
    expect(screen.getByTestId('row-emma-live')).toHaveTextContent('Standup moves to 3pm today')
    expect(screen.getByTestId('row-olivia-reply')).toHaveTextContent('Fine by me for standup')
    expect(thumbsUpCount()).toBe('2')
  })

  it('leaves out nick-only replies and reactions of an occupant muted where no JID is disclosed', () => {
    roomStore.getState().reset()
    roomStore.getState().addRoom({ jid: room, name: 'Team', joined: true, nickname: 'Me', isBookmarked: true, unreadCount: 0,
      mentionsCount: 0, typingUsers: new Set(), occupants: new Map() })
    roomStore.getState().addOccupant(room, { nick: 'Emma', occupantId: emmaOccupantId, affiliation: 'member', role: 'participant' })
    ignoreStore.getState().addIgnored(room, { identifier: emmaOccupantId, displayName: 'Emma' })

    render(<SearchContextMessageList {...props} hideIgnored messages={[emmaHistory, oliviaReply, oliviaPlain]} />)

    expect(screen.queryByTestId('row-emma-history')).not.toBeInTheDocument()
    expect(screen.queryByTestId('row-olivia-reply')).not.toBeInTheDocument()
    expect(thumbsUpCount()).toBe('1')
  })

  it('keeps every row in Saved, which does not ask to hide ignored people', () => {
    ignoreStore.getState().addIgnored(room, { identifier: emmaOccupantId, displayName: 'Emma', jid: emmaJid })

    render(<SearchContextMessageList {...props} highlightedMessage={emmaLive} messages={[emmaLive, oliviaPlain]} />)

    expect(screen.getByTestId('row-emma-live')).toHaveTextContent('Standup moves to 3pm today')
    expect(thumbsUpCount()).toBe('2')
  })
})
