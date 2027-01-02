import type { ReactElement } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import type { ContactIdentity, Room, RoomMessage, RoomOccupant } from '@fluux/sdk'
import { CreateQuickChatModal } from './CreateQuickChatModal'
import { CreateRoomModal } from './CreateRoomModal'
import { InviteToRoomModal } from './InviteToRoomModal'
import { PollCreator } from './PollCreator'
import { RoomHatsModal } from './RoomHatsModal'
import { RoomMessageList } from './RoomView'

vi.mock('@/utils/featureFlags', () => ({ isFeatureEnabled: () => false }))
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, _fallback?: unknown, options?: { number?: number }) =>
      options?.number === undefined ? key : `${key} ${options.number}`,
    i18n: { language: 'en' },
  }),
}))
vi.mock('@fluux/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fluux/sdk')>()),
  useRoster: () => ({ contacts: [] }),
  useXMPP: () => ({ client: {} }),
  useConnection: () => ({ jid: 'me@example.com', ownNickname: 'Me' }),
  useRoomActions: () => ({}),
  useRoomModeration: () => ({ listHats: async () => [] }),
}))

const noop = () => {}
const occupant = (nick: string, role: RoomOccupant['role']): [string, RoomOccupant] =>
  [nick, { nick, role, affiliation: 'member' }]
const room = {
  jid: 'team@conference.example.com', name: 'Team', nickname: 'Me', joined: true,
  occupants: new Map([occupant('Me', 'moderator'), occupant('Bob', 'participant')]),
  nickToAvatarCache: new Map(), nickToJidCache: new Map(),
} as unknown as Room

describe('room form labels', () => {
  it.each<{ form: string; element: ReactElement; fields: [label: string, placeholder: string][] }>([
    {
      form: 'poll', element: <PollCreator onClose={noop} onCreatePoll={async () => {}} />,
      fields: [
        ['poll.title', 'poll.titlePlaceholder'],
        ['poll.description common.optional', 'poll.descriptionPlaceholder'],
      ],
    },
    {
      form: 'create room', element: <CreateRoomModal onClose={noop} />,
      fields: [
        ['rooms.roomAddress*', 'my-room'],
        ['rooms.roomName*', 'rooms.roomNamePlaceholder'],
        ['rooms.roomDescription', 'rooms.roomDescriptionPlaceholder'],
        ['rooms.nickname*', 'rooms.nicknamePlaceholder'],
      ],
    },
    {
      form: 'quick chat', element: <CreateQuickChatModal onClose={noop} />,
      fields: [['rooms.inviteContacts (common.optional)', 'contacts.searchContacts']],
    },
    {
      form: 'invite', element: <InviteToRoomModal isOpen onClose={noop} room={room} />,
      fields: [
        ['rooms.selectContacts', 'rooms.searchContactsToInvite'],
        ['rooms.inviteReason', 'rooms.inviteReasonPlaceholder'],
      ],
    },
    {
      form: 'hats', element: <RoomHatsModal room={room} onClose={noop} />,
      fields: [
        ['rooms.hatTitle', 'rooms.hatTitlePlaceholder'],
        ['rooms.hatUri', 'rooms.hatUriPlaceholder'],
      ],
    },
  ])('names each text field of the $form form by its visible label', ({ element, fields }) => {
    render(element)
    for (const [label, placeholder] of fields) {
      expect(screen.getByLabelText(label)).toHaveAttribute('placeholder', placeholder)
    }
  })

  it('names the poll deadline and groups the poll options under their caption', () => {
    render(<PollCreator onClose={noop} onCreatePoll={async () => {}} />)
    expect(screen.getByLabelText('poll.deadline common.optional')).toHaveAttribute('type', 'datetime-local')
    const options = within(screen.getByRole('group', { name: 'poll.options' })).getAllByRole('textbox')
    expect(options.map(option => option.getAttribute('aria-label')))
      .toEqual(['poll.optionPlaceholder 1', 'poll.optionPlaceholder 2'])
  })

  it('marks the required Create Room fields without reading the asterisk in their names', () => {
    render(<CreateRoomModal onClose={noop} />)
    for (const name of ['rooms.roomAddress', 'rooms.roomName', 'rooms.nickname']) {
      expect(screen.getByRole('textbox', { name })).toBeRequired()
    }
  })

  it('names the hat color slider by its visible label', () => {
    render(<RoomHatsModal room={room} onClose={noop} />)
    expect(screen.getByLabelText('rooms.hatHue')).toHaveAttribute('type', 'range')
  })

  it('names the moderation reason by its visible label', async () => {
    const message = {
      type: 'groupchat', id: 'message-1', stanzaId: 'stanza-1', roomJid: room.jid, from: `${room.jid}/Bob`,
      nick: 'Bob', body: 'Buy now', timestamp: new Date(1000), isOutgoing: false,
    } as RoomMessage
    render(
      <RoomMessageList
        listHandleRef={{ current: null }} contactsByJid={new Map<string, ContactIdentity>()}
        room={{ ...room, supportsModeration: true }} messages={[message]}
        sendReaction={vi.fn()} votePoll={vi.fn()} closePoll={vi.fn()} onReply={vi.fn()} onEdit={vi.fn()}
        lastOutgoingMessageId={null} typingUsers={[]} activeReactionPickerMessageId={null}
        onReactionPickerChange={vi.fn()} retractMessage={vi.fn()} moderateMessage={vi.fn()} selectedMessageId={null}
        hasKeyboardSelection={false} showToolbarForSelection={false} clearFirstNewMessageId={vi.fn()}
        setAffiliation={vi.fn()} membershipPhase="joined"
      />,
    )
    fireEvent.contextMenu(screen.getByText('Buy now'), { clientX: 120, clientY: 80 })
    fireEvent.click(await screen.findByText('chat.deleteMessage'))
    expect(await screen.findByLabelText('chat.moderateReason'))
      .toHaveAttribute('placeholder', 'chat.moderateReasonPlaceholder')
  })
})
