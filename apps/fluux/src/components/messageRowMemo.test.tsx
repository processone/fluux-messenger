/**
 * @vitest-environment jsdom
 *
 * Render-count regression guard for the message-row memo fix.
 *
 * Bug (both views): every existing message row re-rendered on every new message
 * because the row's `memo` was broken by unstable per-row props — a fresh
 * `messagesById` Map, inline `onReactionPickerChange`/`onMouseEnter` closures in
 * `renderMessage`, a recombined `room` object, an unmemoized `contactsByJid`, a
 * fresh `closedPollIds` Set, and unstable reply/nick callbacks. react-scan
 * measured ChatMessageBubble at 2720 and RoomMessageBubbleWrapper at 4984 renders
 * for a 40-message flood (≈ Σ list-length).
 *
 * Guard: when the list re-renders with a NEW `messages` array (same items, as
 * happens on every append), the existing rows must NOT re-render — their `memo`
 * must bail because every per-row prop is referentially stable. We count renders
 * of the inner MessageBubble, keyed by message id.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Row-render-count guard for the non-virtualized full-mount path (still shipping until
// the old path is removed). Force the flag OFF so all rows mount and the counts are
// comparable; virtualization mounts only the window, a separate concern.
vi.mock('@/utils/featureFlags', () => ({ isFeatureEnabled: () => false }))
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

// Count inner MessageBubble renders by message id. Both ChatMessageBubble and
// RoomMessageBubbleWrapper render <MessageBubble message={message} .../>, so the
// id is available on the mock's props.
const bubbleRenders: Record<string, number> = {}
interface CapturedBubbleProps {
  message: { id: string; occupantId?: string; stanzaId?: string }
  isSelected?: boolean
  isLastOutgoing?: boolean
  hideToolbar?: boolean
  isHovered?: boolean
  isCurrentMatch?: boolean
  onReaction?: (emoji: string) => void
  onPollVote?: (emoji: string) => void
  onClosePoll?: () => void
  onDelete?: () => Promise<void>
}
const bubblePropsByOccupant = new Map<string, CapturedBubbleProps>()
const bubblePropsByArchive = new Map<string, CapturedBubbleProps>()
vi.mock('./conversation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./conversation')>()
  return {
    ...actual,
    MessageBubble: (props: CapturedBubbleProps) => {
      const { message } = props
      bubbleRenders[message.id] = (bubbleRenders[message.id] ?? 0) + 1
      bubblePropsByOccupant.set(`${message.id}:${message.occupantId ?? ''}`, props)
      if (message.stanzaId) bubblePropsByArchive.set(message.stanzaId, props)
      return null
    },
  }
})

import { useRenderCostProbe } from '@/hooks/useRenderCostProbe'
vi.mock('@/hooks/useRenderCostProbe', { spy: true })

import { ChatMessageList } from './ChatView'
import { RoomMessageList } from './RoomView'
import { AmbiguousMessageTargetError, type Message, type PollData, type RoomMessage, type Room } from '@fluux/sdk'
import { useToastStore } from '@/stores/toastStore'
import { messageRowId } from './conversation/messageRowIdentity'

beforeEach(() => {
  for (const k of Object.keys(bubbleRenders)) delete bubbleRenders[k]
  bubblePropsByOccupant.clear()
  bubblePropsByArchive.clear()
})

function chatMessages(n: number): Message[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `c${i}`,
    from: 'alice@example.com',
    body: `message ${i}`,
    timestamp: new Date(2024, 0, 1, 12, i),
    isOutgoing: false,
    type: 'chat',
  })) as unknown as Message[]
}

function roomMessages(n: number): RoomMessage[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `r${i}`,
    stanzaId: `s${i}`,
    from: 'team@conf.example.com/Alice',
    nick: 'Alice',
    body: `message ${i}`,
    timestamp: new Date(2024, 0, 1, 12, i),
    isOutgoing: false,
    type: 'groupchat',
  })) as unknown as RoomMessage[]
}

const stubRoom = {
  jid: 'team@conf.example.com',
  name: 'team',
  nickname: 'Me',
  joined: true,
  isJoining: false,
  supportsReactions: true,
  occupants: new Map(),
  nickToJidCache: new Map(),
  nickToAvatarCache: new Map(),
} as unknown as Room

// Stable props shared across both renders — only the `messages` array reference
// changes, exactly like a real message append.
const CHAT_PROPS = {
  contactsByJid: new Map(),
  typingUsers: [] as string[],
  listHandleRef: { current: null },
  conversationId: 'alice@example.com',
  conversationType: 'chat' as const,
  sendReaction: vi.fn(),
  myBareJid: 'me@example.com',
  ownAvatar: null,
  ownNickname: null,
  onReply: vi.fn(),
  onEdit: vi.fn(),
  lastOutgoingMessageId: null,
  isComposing: false,
  activeReactionPickerMessageId: null,
  onReactionPickerChange: vi.fn(),
  retractMessage: vi.fn(),
  retryMessage: vi.fn(),
  selectedMessageId: null,
  hasKeyboardSelection: false,
  showToolbarForSelection: false,
  firstNewMessageRow: undefined,
  targetMessageId: null,
  clearTargetMessageId: vi.fn(),
  clearFirstNewMessageId: vi.fn(),
  onMessageSeen: vi.fn(),
  isDarkMode: false,
  onScrollToTop: vi.fn(),
  isLoadingOlder: false,
  isHistoryComplete: false,
  isInitialLoading: false,
  highlightTerms: undefined,
  currentMatchId: undefined,
  lastSentMessageId: null,
}

const ROOM_PROPS = {
  listHandleRef: { current: null },
  room: stubRoom,
  contactsByJid: new Map(),
  ownAvatar: null,
  sendReaction: vi.fn(),
  votePoll: vi.fn(),
  closePoll: vi.fn(),
  onReply: vi.fn(),
  onEdit: vi.fn(),
  lastOutgoingMessageId: null,
  typingUsers: [] as string[],
  isComposing: false,
  activeReactionPickerMessageId: null,
  onReactionPickerChange: vi.fn(),
  retractMessage: vi.fn(),
  moderateMessage: vi.fn(),
  selectedMessageId: null,
  hasKeyboardSelection: false,
  showToolbarForSelection: false,
  firstNewMessageRow: undefined,
  targetMessageId: null,
  clearTargetMessageId: vi.fn(),
  clearFirstNewMessageId: vi.fn(),
  onMessageSeen: vi.fn(),
  membershipPhase: 'joined' as const,
  isDarkMode: false,
  onMediaLoad: vi.fn(),
  onScrollToTop: vi.fn(),
  isLoadingOlder: false,
  isHistoryComplete: false,
  onNickContextMenu: vi.fn(),
  onNickTouchStart: vi.fn(),
  onNickTouchEnd: vi.fn(),
  setAffiliation: vi.fn(),
  highlightTerms: undefined,
  currentMatchId: undefined,
  lastSentMessageId: null,
  gaps: undefined,
  onCatchUpHistory: vi.fn(),
  isCatchingUp: false,
}

describe('message-row memo bailout (render-perf regression guard)', () => {
  it('keeps selection and closed-poll state on the exact archive row when an author reuses a client ID', () => {
    const first = { ...roomMessages(1)[0], id: 'shared', occupantId: 'peer', stanzaId: 'first', isOutgoing: true,
      poll: { title: 'Choose', options: [{ emoji: '1️⃣', label: 'One' }], settings: { allowMultiple: false, hideResultsBeforeVote: false } } }
    const second = { ...first, stanzaId: 'second' }
    const closed = { ...roomMessages(1)[0], id: 'closed', occupantId: 'peer', stanzaId: 'closed',
      pollClosed: { title: 'Choose', pollMessageId: second.stanzaId, results: [] } }
    render(<RoomMessageList {...ROOM_PROPS} messages={[first, second, closed]}
      selectedMessageId={messageRowId(second)!} hasKeyboardSelection />)
    expect(bubblePropsByArchive.get('first')?.isSelected).toBe(false)
    expect(bubblePropsByArchive.get('second')?.isSelected).toBe(true)
    expect(bubblePropsByArchive.get('first')?.onClosePoll).toBeTypeOf('function')
    expect(bubblePropsByArchive.get('second')?.onClosePoll).toBeUndefined()
  })

  it('keeps occupant-conflicting room interaction state row-local', () => {
    const poll: PollData = {
      title: 'Choose',
      options: [{ emoji: '1️⃣', label: 'One' }, { emoji: '2️⃣', label: 'Two' }],
      settings: { allowMultiple: false, hideResultsBeforeVote: false },
    }
    const messages = [
      { ...roomMessages(1)[0], id: 'shared', occupantId: 'occupant-a', poll, isOutgoing: true },
      { ...roomMessages(1)[0], id: 'shared', occupantId: 'occupant-b', poll, isOutgoing: true },
      {
        ...roomMessages(1)[0],
        id: 'closed',
        occupantId: 'occupant-b',
        pollClosed: { title: 'Choose', pollMessageId: 'shared', results: [] },
      },
    ]
    const secondRowId = messageRowId(messages[1])!

    render(<RoomMessageList
      messages={messages}
      {...ROOM_PROPS}
      selectedMessageId={secondRowId}
      lastOutgoingMessageId={secondRowId}
      activeReactionPickerMessageId={secondRowId}
      currentMatchId={secondRowId}
    />)

    const first = bubblePropsByOccupant.get('shared:occupant-a')!
    const second = bubblePropsByOccupant.get('shared:occupant-b')!
    expect(first).toMatchObject({
      isSelected: false,
      isLastOutgoing: false,
      hideToolbar: true,
      isCurrentMatch: false,
    })
    expect(second).toMatchObject({
      isSelected: true,
      isLastOutgoing: true,
      hideToolbar: false,
      isCurrentMatch: true,
    })
    expect(first.onClosePoll).toBeTypeOf('function')
    expect(second.onClosePoll).toBeUndefined()
  })

  it('acts on the selected room row for reactions, polls, and retraction', async () => {
    const poll: PollData = {
      title: 'Choose',
      options: [{ emoji: '1️⃣', label: 'One' }, { emoji: '2️⃣', label: 'Two' }],
      settings: { allowMultiple: false, hideResultsBeforeVote: false },
    }
    const message = {
      ...roomMessages(1)[0],
      id: 'client-id',
      stanzaId: 'archive-id',
      originId: 'origin-id',
      occupantId: 'occupant-a',
      poll,
      isOutgoing: true,
    }
    const sendReaction = vi.fn().mockResolvedValue(undefined)
    const votePoll = vi.fn().mockResolvedValue(undefined)
    const closePoll = vi.fn().mockResolvedValue('closed-id')
    const retractMessage = vi.fn().mockResolvedValue(undefined)
    render(<RoomMessageList
      messages={[message]}
      {...ROOM_PROPS}
      sendReaction={sendReaction}
      votePoll={votePoll}
      closePoll={closePoll}
      retractMessage={retractMessage}
    />)
    const bubble = bubblePropsByOccupant.get('client-id:occupant-a')!

    const selected = expect.objectContaining({ id: 'client-id', stanzaId: 'archive-id', originId: 'origin-id', occupantId: 'occupant-a', from: message.from })
    bubble.onReaction?.('👍')
    expect(sendReaction).toHaveBeenCalledWith(stubRoom.jid, selected, ['👍'])
    bubble.onReaction?.('1️⃣')
    expect(votePoll).toHaveBeenCalledWith(stubRoom.jid, selected, '1️⃣', [], poll)
    bubble.onPollVote?.('2️⃣')
    expect(votePoll).toHaveBeenLastCalledWith(stubRoom.jid, selected, '2️⃣', [], poll, false)
    bubble.onClosePoll?.()
    expect(closePoll).toHaveBeenCalledWith(stubRoom.jid, 'archive-id')

    await act(async () => { await bubble.onDelete?.() })
    const confirm = screen.getAllByText('chat.deleteMessage').find(element => element.tagName === 'BUTTON')
    fireEvent.click(confirm!)
    expect(retractMessage).toHaveBeenCalledWith(stubRoom.jid, selected)
  })

  it.each([
    ['cannot be told apart', 'indistinguishable', 'rooms.ambiguousMessageTarget'],
    ['could not be checked against saved history', 'unchecked', 'rooms.messageTargetUnchecked'],
  ] as const)('tells the person when a room row %s, instead of acting on another', async (_case, reason, notice) => {
    useToastStore.setState({ toasts: [] })
    const message = { ...roomMessages(1)[0], id: 'client-id', occupantId: 'occupant-a' }
    const sendReaction = vi.fn().mockRejectedValue(new AmbiguousMessageTargetError(stubRoom.jid, 'client-id', reason))
    render(<RoomMessageList messages={[message]} {...ROOM_PROPS} sendReaction={sendReaction} />)

    bubblePropsByOccupant.get('client-id:occupant-a')!.onReaction?.('👍')

    await waitFor(() => expect(useToastStore.getState().toasts.map(toast => [toast.type, toast.message, toast.wrap]))
      .toEqual([['info', notice, true]]))
  })

  it('tells the person when a room message has no archive ID yet, instead of deleting it by another ID', async () => {
    useToastStore.setState({ toasts: [] })
    const message = { ...roomMessages(1)[0], id: 'client-id', occupantId: 'occupant-a', isOutgoing: true }
    const retractMessage = vi.fn().mockRejectedValue(new AmbiguousMessageTargetError(stubRoom.jid, 'client-id', 'unarchived'))
    render(<RoomMessageList messages={[message]} {...ROOM_PROPS} retractMessage={retractMessage} />)

    await act(async () => { await bubblePropsByOccupant.get('client-id:occupant-a')!.onDelete?.() })
    fireEvent.click(screen.getAllByText('chat.deleteMessage').find(element => element.tagName === 'BUTTON')!)

    await waitFor(() => expect(useToastStore.getState().toasts.map(toast => [toast.type, toast.message, toast.wrap]))
      .toEqual([['info', 'rooms.messageTargetUnarchived', true]]))
  })

  it('ChatMessageList: appending a message does not re-render existing rows', () => {
    const msgs = chatMessages(5)
    const { rerender } = render(<ChatMessageList messages={msgs} {...CHAT_PROPS} />)
    const initial = { ...bubbleRenders }
    expect(Object.keys(initial).sort()).toEqual(['c0', 'c1', 'c2', 'c3', 'c4'])

    // New array reference (same items) — the exact shape of a message append.
    rerender(<ChatMessageList messages={[...msgs]} {...CHAT_PROPS} />)
    for (const id of Object.keys(initial)) {
      expect(bubbleRenders[id]).toBe(initial[id])
    }
  })

  it('ChatMessageList: starting to type (isComposing toggling) does not re-render existing rows', () => {
    // `isComposing` flips true on the first keystroke and false ~1.5s after the
    // last. It used to be threaded into every row's `hideToolbar`, so each
    // typing burst re-rendered (and relayouted) the whole list. Hiding hover
    // toolbars while composing is now a container CSS concern, so the rows must
    // NOT re-render when composing state changes.
    const msgs = chatMessages(5)
    const { rerender } = render(<ChatMessageList messages={msgs} {...CHAT_PROPS} />)
    const initial = { ...bubbleRenders }
    expect(Object.keys(initial).sort()).toEqual(['c0', 'c1', 'c2', 'c3', 'c4'])

    // Same messages array — only composing state changed.
    rerender(<ChatMessageList messages={msgs} {...{ ...CHAT_PROPS, isComposing: true }} />)
    for (const id of Object.keys(initial)) {
      expect(bubbleRenders[id]).toBe(initial[id])
    }
  })

  it('shows, updates and hides typing names without rendering the room timeline', () => {
    const messages = roomMessages(3)
    const list = (typingUsers: string[]) =>
      <RoomMessageList {...ROOM_PROPS} messages={messages} typingUsers={typingUsers} />
    const view = render(list([]))
    const pill = () => view.container.querySelector('[data-typing-pill]')
    const listRenders = () => vi.mocked(useRenderCostProbe).mock.calls.filter(([name]) => name === 'MessageList').length
    expect(pill()).toBeNull()
    const initialRenders = listRenders()
    expect(initialRenders).toBeGreaterThan(0)
    view.rerender(list(['Alice']))
    expect(pill()).toHaveTextContent('Alice')
    expect(listRenders()).toBe(initialRenders)
    view.rerender(list(['Alice', 'Bob']))
    expect(pill()).toHaveTextContent(/Alice.*Bob/)
    view.rerender(list(['Bob']))
    expect(pill()).toHaveTextContent('Bob')
    expect(pill()).not.toHaveTextContent('Alice')
    expect(listRenders()).toBe(initialRenders)
    view.rerender(list([]))
    expect(pill()).toBeNull()
    expect(listRenders()).toBe(initialRenders)
  })

  it('RoomMessageList: appending a message does not re-render existing rows', () => {
    const msgs = roomMessages(5)
    const { rerender } = render(<RoomMessageList messages={msgs} {...ROOM_PROPS} />)
    const initial = { ...bubbleRenders }
    expect(Object.keys(initial).sort()).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])

    rerender(<RoomMessageList messages={[...msgs]} {...ROOM_PROPS} />)
    for (const id of Object.keys(initial)) {
      expect(bubbleRenders[id]).toBe(initial[id])
    }
  })

  it('RoomMessageList: starting to type (isComposing toggling) does not re-render existing rows', () => {
    // Same decoupling as the 1:1 path: composing state hides hover toolbars via
    // a container CSS class, not a per-row prop, so a typing burst must not
    // re-render (and relayout) the whole room message list.
    const msgs = roomMessages(5)
    const { rerender } = render(<RoomMessageList messages={msgs} {...ROOM_PROPS} />)
    const initial = { ...bubbleRenders }
    expect(Object.keys(initial).sort()).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])

    rerender(<RoomMessageList messages={msgs} {...{ ...ROOM_PROPS, isComposing: true }} />)
    for (const id of Object.keys(initial)) {
      expect(bubbleRenders[id]).toBe(initial[id])
    }
  })
})
