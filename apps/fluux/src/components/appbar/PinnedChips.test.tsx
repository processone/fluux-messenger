/**
 * Pinned chips in the app bar (docs/APP_BAR.md): what each chip shows, what a click and the
 * menus do, how pins fold into +N, and how the order changes. Intent: the approved plan for
 * pinned conversation shortcuts in the top bar.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Profiler } from 'react'
import { useStore } from 'zustand'
import { render, screen, fireEvent, within, act } from '@testing-library/react'
import { chatStore, connectionStore, roomStore, rosterStore, pinnedStore } from '@fluux/sdk'

// The shared setup stubs the SDK; this suite needs its real stores.
vi.mock('@fluux/sdk', async (importOriginal) => await importOriginal<typeof import('@fluux/sdk')>())
vi.mock('@fluux/sdk/react', async () => {
  const sdk = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
  return {
    usePinnedStore: (sel: (s: never) => unknown) => useStore(sdk.pinnedStore, sel as never),
    useChatStore: (sel: (s: never) => unknown) => useStore(sdk.chatStore, sel as never),
    useConnectionStore: (sel: (s: never) => unknown) => useStore(sdk.connectionStore, sel as never),
    useRoomStore: (sel: (s: never) => unknown) => useStore(sdk.roomStore, sel as never),
    useRosterStore: (sel: (s: never) => unknown) => useStore(sdk.rosterStore, sel as never),
  }
})
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { displayCount?: string }) => (o?.displayCount ? `${k}:${o.displayCount}` : k), i18n: { language: 'en' } }),
}))
const faceRenders = vi.hoisted(() => [] as string[])
vi.mock('../Avatar', () => ({
  Avatar: ({ identifier, name, avatarUrl, presence, forceOffline }: { identifier: string; name?: string; avatarUrl?: string; presence?: string; forceOffline?: boolean }) => {
    faceRenders.push(identifier)
    return <span data-testid="avatar" data-src={avatarUrl} data-presence={presence} data-app-offline={forceOffline}>{name}</span>
  },
}))
vi.mock('../RoomAvatar', () => ({
  RoomAvatar: ({ identifier, name, avatarUrl }: { identifier: string; name?: string; avatarUrl?: string }) => {
    faceRenders.push(identifier)
    return <span data-testid="room-avatar" data-src={avatarUrl}>{name}</span>
  },
}))

import { PinnedChips } from './PinnedChips'
import { setPlatformForTesting } from '@/platform'
import { estimateChipWidth, MORE_BUTTON_WIDTH } from '@/utils/pinnedBar'

const alice = { jid: 'alice@example.com', kind: 'chat' as const }
const team = { jid: 'team@conference.example.com', kind: 'room' as const }
const bob = { jid: 'bob@example.com', kind: 'chat' as const }
const cara = { jid: 'cara@example.com', kind: 'chat' as const }

function conversation(jid: string, unreadCount = 0) {
  return { id: jid, name: jid.split('@')[0], type: 'chat', unreadCount }
}
function room(jid: string, extra: Record<string, unknown> = {}) {
  return { jid, name: 'Team Chat', joined: true, unreadCount: 0, mentionsCount: 0, ...extra }
}
function contact(jid: string, name: string) {
  return { jid, name, presence: 'online' }
}

const open = vi.fn()
const WIDE = 5000

function setPins(...pins: Array<typeof alice | typeof team>) {
  pinnedStore.setState({ pins })
}
function chips() {
  return screen.getAllByRole('button').filter((b) => b.hasAttribute('data-pin-jid')).map((b) => b.getAttribute('data-pin-jid'))
}

beforeEach(() => {
  open.mockClear()
  localStorage.clear()
  pinnedStore.getState().reset()
  chatStore.setState({ conversations: new Map(), activeConversationId: null })
  roomStore.setState({ rooms: new Map(), activeRoomJid: null })
  rosterStore.setState({ contacts: new Map() })
  connectionStore.getState().setStatus('disconnected')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('PinnedChips', () => {
  it('shows each pin in the person\'s order with the roster name for a chat and the room name for a room', () => {
    chatStore.setState({ conversations: new Map([[alice.jid, conversation(alice.jid)]]) as never })
    rosterStore.setState({ contacts: new Map([[alice.jid, contact(alice.jid, 'Alice Liddell')]]) as never })
    roomStore.setState({ rooms: new Map([[team.jid, room(team.jid)]]) as never })
    setPins(team, alice)
    render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
    expect(chips()).toEqual([team.jid, alice.jid])
    expect(screen.getByRole('button', { name: /Team Chat/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Alice Liddell/ })).toBeInTheDocument()
  })

  it('opens a chat in the Messages view and a room in the Rooms view', () => {
    setPins(alice, team)
    render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
    fireEvent.click(document.querySelector(`[data-pin-jid="${team.jid}"]`)!)
    expect(open).toHaveBeenLastCalledWith('rooms', team.jid)
    fireEvent.click(document.querySelector(`[data-pin-jid="${alice.jid}"]`)!)
    expect(open).toHaveBeenLastCalledWith('messages', alice.jid)
  })

  it('still shows a pin whose chat is not in the lists, and keeps it pinned', () => {
    setPins(alice)
    render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
    expect(screen.getByRole('button', { name: /alice/ })).toBeInTheDocument()
    expect(pinnedStore.getState().pins).toEqual([alice])
  })

  it('highlights only the open conversation\'s chip', () => {
    setPins(alice, team)
    chatStore.setState({ activeConversationId: alice.jid })
    render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
    expect(document.querySelector(`[data-pin-jid="${alice.jid}"]`)).toHaveAttribute('aria-current', 'true')
    expect(document.querySelector(`[data-pin-jid="${team.jid}"]`)).not.toHaveAttribute('aria-current')
    act(() => { chatStore.setState({ activeConversationId: null }); roomStore.setState({ activeRoomJid: team.jid }) })
    expect(document.querySelector(`[data-pin-jid="${team.jid}"]`)).toHaveAttribute('aria-current', 'true')
  })

  // Intent: the requested shortcut hint describes only an existing numbered binding.
  it('shows a key on the ninth desktop pin but keeps the tenth tooltip name-only', async () => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
    try {
      const earlierPins = ['akiko', 'ben', 'diego', 'eleni', 'farah', 'ines', 'samir', 'zoe']
        .map((name) => ({ jid: `${name}@example.com`, kind: 'chat' as const }))
      setPins(...earlierPins, alice, team)
      roomStore.setState({ rooms: new Map([[team.jid, room(team.jid)]]) as never })
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)

      const ninth = screen.getByRole('button', { name: /alice/ })
      fireEvent.mouseEnter(ninth)
      const tooltip = await screen.findByRole('tooltip')
      expect(within(tooltip).getByText('Ctrl+9', { selector: 'kbd' })).toBeVisible()
      fireEvent.mouseLeave(ninth)

      const tenth = screen.getByRole('button', { name: /Team Chat/ })
      fireEvent.mouseEnter(tenth)
      expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Team Chat$/)
      expect(tenth).not.toHaveAttribute('aria-keyshortcuts')
    } finally {
      restore()
    }
  })

  // Intent: dismissing the focused pin hint must not also invoke conversation Escape.
  it('lets Escape through only when the focused pin has no visible tooltip', async () => {
    setPins(alice)
    render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
    const chip = screen.getByRole('button', { name: /alice/ })
    const outerKeyDown = vi.fn()
    window.addEventListener('keydown', outerKeyDown)
    try {
      act(() => chip.focus())
      expect(await screen.findByRole('tooltip')).toBeVisible()

      fireEvent.keyDown(chip, { key: 'Escape' })
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      expect(chip).toHaveFocus()
      expect(outerKeyDown).not.toHaveBeenCalled()

      fireEvent.keyDown(chip, { key: 'Escape' })
      expect(outerKeyDown).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', outerKeyDown)
    }
  })

  describe('unread signals', () => {
    it('shows a red count on a chat with unread messages, and clears it on reading', () => {
      chatStore.setState({ conversations: new Map([[alice.jid, conversation(alice.jid, 3)]]) as never })
      setPins(alice)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      expect(screen.getByRole('img', { name: 'rooms.unreadMessages:3' })).toHaveTextContent('3')
      act(() => { chatStore.setState({ conversations: new Map([[alice.jid, conversation(alice.jid, 0)]]) as never }) })
      expect(screen.queryByRole('img', { name: /unreadMessages/ })).toBeNull()
    })

    it('shows a red count for a room that needs attention and a grey dot for other room activity', () => {
      roomStore.setState({ rooms: new Map([
        [team.jid, room(team.jid, { unreadCount: 4, mentionsCount: 1 })],
        ['quiet@conference.example.com', room('quiet@conference.example.com', { unreadCount: 2 })],
      ]) as never })
      setPins(team, { jid: 'quiet@conference.example.com', kind: 'room' })
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const teamChip = document.querySelector(`[data-pin-jid="${team.jid}"]`) as HTMLElement
      const quietChip = document.querySelector('[data-pin-jid="quiet@conference.example.com"]') as HTMLElement
      expect(within(teamChip).getByRole('img')).toHaveTextContent('4')
      expect(within(quietChip).queryByRole('img')).toBeNull()
      expect(quietChip.querySelector('[data-pin-activity]')).not.toBeNull()
    })

    it('shows no signal for a muted room', () => {
      roomStore.setState({ rooms: new Map([[team.jid, room(team.jid, { unreadCount: 4, mentionsCount: 2, muted: true })]]) as never })
      setPins(team)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const chip = document.querySelector(`[data-pin-jid="${team.jid}"]`) as HTMLElement
      expect(within(chip).queryByRole('img')).toBeNull()
      expect(chip.querySelector('[data-pin-activity]')).toBeNull()
    })
  })

  describe('folding into +N', () => {
    const three = () => {
      chatStore.setState({ conversations: new Map([
        [alice.jid, conversation(alice.jid)], [bob.jid, conversation(bob.jid, 2)], [cara.jid, conversation(cara.jid)],
      ]) as never })
      setPins(alice, bob, cara)
    }
    // Room for two chips and the +N button, not three chips.
    const widthForTwo = () => 2 * estimateChipWidth('alice') + 4 + 4 + MORE_BUTTON_WIDTH + 2

    it('shows every chip and no +N while they fit', () => {
      three()
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      expect(chips()).toEqual([alice.jid, bob.jid, cara.jid])
      expect(document.querySelector('[data-pin-more]')).toBeNull()
    })

    it('folds the trailing pins into a +N button and lists them in its menu', () => {
      three()
      render(<PinnedChips availableWidth={widthForTwo()} onOpen={open} />)
      expect(chips().slice(0, 2)).toEqual([alice.jid, bob.jid])
      const more = document.querySelector('[data-pin-more]') as HTMLElement
      expect(more).toHaveTextContent('+1')
      fireEvent.click(more)
      const item = document.body.querySelector(`[role="presentation"] [data-pin-jid="${cara.jid}"], .fluux-popover [data-pin-jid="${cara.jid}"]`) as HTMLElement
      fireEvent.click(item)
      expect(open).toHaveBeenCalledWith('messages', cara.jid)
    })

    // Intent: the +N button works from the keyboard after a mouse click closed its menu (Enter sends a click without a mousedown).
    it('opens again from the keyboard after a click closed the menu', () => {
      three()
      render(<PinnedChips availableWidth={widthForTwo()} onOpen={open} />)
      const more = document.querySelector('[data-pin-more]') as HTMLElement
      const isOpen = () => more.getAttribute('aria-expanded') === 'true'
      fireEvent.mouseDown(more); fireEvent.click(more)
      expect(isOpen()).toBe(true)
      fireEvent.mouseDown(more); fireEvent.click(more)
      expect(isOpen()).toBe(false)
      fireEvent.click(more)
      expect(isOpen()).toBe(true)
    })

    it('puts a red dot on +N only when a hidden pin has a red count', () => {
      three()
      const { rerender } = render(<PinnedChips availableWidth={widthForTwo()} onOpen={open} />)
      expect(document.querySelector('[data-pin-more-dot]')).toBeNull()
      setPins(alice, cara, bob)
      rerender(<PinnedChips availableWidth={widthForTwo()} onOpen={open} />)
      expect(document.querySelector('[data-pin-more-dot]')).not.toBeNull()
    })

    it('highlights +N when the open conversation is hidden', () => {
      three()
      chatStore.setState({ activeConversationId: cara.jid })
      render(<PinnedChips availableWidth={widthForTwo()} onOpen={open} />)
      expect(document.querySelector('[data-pin-more]')?.className).toContain('bg-fluux-hover')
    })

    it('folds everything into +N when no chip fits', () => {
      three()
      render(<PinnedChips availableWidth={MORE_BUTTON_WIDTH + 1} onOpen={open} />)
      expect(chips()).toEqual([])
      expect(document.querySelector('[data-pin-more]')).toHaveTextContent('+3')
    })
  })

  describe('chip menu', () => {
    const rightClick = (jid: string) => fireEvent.contextMenu(document.querySelector(`[data-pin-jid="${jid}"]`)!, { clientX: 20, clientY: 30 })

    it('offers Unpin, Move left and Move right, with the move that has nowhere to go disabled', () => {
      setPins(alice, bob)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      rightClick(alice.jid)
      expect(screen.getByRole('button', { name: 'pins.unpin' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'pins.moveLeft' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'pins.moveRight' })).toBeEnabled()
    })

    it('moves a pin right and left', () => {
      setPins(alice, bob, cara)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      rightClick(alice.jid)
      fireEvent.click(screen.getByRole('button', { name: 'pins.moveRight' }))
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([bob.jid, alice.jid, cara.jid])
      rightClick(cara.jid)
      fireEvent.click(screen.getByRole('button', { name: 'pins.moveLeft' }))
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([bob.jid, cara.jid, alice.jid])
    })

    // Intent: left and right are what the person sees, so a right-to-left layout swaps them.
    describe('in a right-to-left layout', () => {
      beforeEach(() => {
        const real = window.getComputedStyle.bind(window)
        vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) =>
          el.getAttribute('role') === 'group' ? ({ direction: 'rtl' } as CSSStyleDeclaration) : real(el, pseudo))
      })

      it('moves a pin toward the end of the list on Move left', () => {
        setPins(alice, bob, cara)
        render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
        rightClick(alice.jid)
        expect(screen.getByRole('button', { name: 'pins.moveRight' })).toBeDisabled()
        fireEvent.click(screen.getByRole('button', { name: 'pins.moveLeft' }))
        expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([bob.jid, alice.jid, cara.jid])
      })
    })

    it('unpins only the chip it was opened on', () => {
      setPins(alice, bob)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      rightClick(bob.jid)
      fireEvent.click(screen.getByRole('button', { name: 'pins.unpin' }))
      expect(pinnedStore.getState().pins).toEqual([alice])
    })

    it('opens from the keyboard with Shift+F10', () => {
      setPins(alice, bob)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const chip = document.querySelector(`[data-pin-jid="${bob.jid}"]`) as HTMLElement
      chip.focus()
      fireEvent.keyDown(chip, { key: 'F10', shiftKey: true })
      expect(screen.getByRole('button', { name: 'pins.moveLeft' })).toBeEnabled()
    })

    it('does not open on F10 alone', () => {
      setPins(alice)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      fireEvent.keyDown(document.querySelector(`[data-pin-jid="${alice.jid}"]`)!, { key: 'F10' })
      expect(screen.queryByRole('button', { name: 'pins.unpin' })).toBeNull()
    })
  })

  describe('dragging', () => {
    // Three chips 100 px wide laid side by side, at 0-100, 100-200 and 200-300.
    const layout = () => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = ['alice@example.com', 'bob@example.com', 'cara@example.com'].indexOf(this.getAttribute('data-pin-jid') ?? '')
      if (this.getAttribute('role') === 'group') return { left: 0, right: 300, top: 0, bottom: 28, width: 300, height: 28, x: 0, y: 0, toJSON: () => ({}) }
      const left = index < 0 ? 0 : index * 100
      return { left, right: left + 100, top: 0, bottom: 28, width: 100, height: 28, x: left, y: 0, toJSON: () => ({}) }
    })
    const drag = (jid: string, from: number, to: number) => {
      const chip = document.querySelector(`[data-pin-jid="${jid}"]`)!
      fireEvent.pointerDown(chip, { button: 0, clientX: from, pointerId: 1 })
      fireEvent.pointerMove(chip, { clientX: to, pointerId: 1 })
      fireEvent.pointerUp(chip, { clientX: to, pointerId: 1 })
      return chip
    }

    it('drops a chip into the slot under the pointer and does not open it', () => {
      layout()
      setPins(alice, bob, cara)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const chip = drag(alice.jid, 50, 260)
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([bob.jid, cara.jid, alice.jid])
      fireEvent.click(chip)
      expect(open).not.toHaveBeenCalled()
    })

    it('moves a chip toward the start', () => {
      layout()
      setPins(alice, bob, cara)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      drag(cara.jid, 250, 20)
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([cara.jid, alice.jid, bob.jid])
    })

    it('treats a press that barely moves as a click', () => {
      layout()
      setPins(alice, bob)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const chip = drag(alice.jid, 50, 52)
      fireEvent.click(chip)
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([alice.jid, bob.jid])
      expect(open).toHaveBeenCalledWith('messages', alice.jid)
    })

    // Intent: in a right-to-left layout the chips run right to left, so dragging toward the left edge moves a chip later.
    it('moves a chip later when dragged toward the left edge in a right-to-left layout', () => {
      const real = window.getComputedStyle.bind(window)
        vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) =>
          el.getAttribute('role') === 'group' ? ({ direction: 'rtl' } as CSSStyleDeclaration) : real(el, pseudo))
      layout()
      setPins(alice, bob, cara)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      drag(alice.jid, 50, 20)
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([bob.jid, cara.jid, alice.jid])
    })

    // Intent: a drag released over the conversation, away from the bar, is abandoned.
    it('changes nothing when the chip is released below the bar', () => {
      layout()
      setPins(alice, bob, cara)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const chip = document.querySelector(`[data-pin-jid="${alice.jid}"]`)!
      fireEvent.pointerDown(chip, { button: 0, clientX: 50, clientY: 10, pointerId: 1 })
      fireEvent.pointerMove(chip, { clientX: 260, clientY: 200, pointerId: 1 })
      fireEvent.pointerUp(chip, { clientX: 260, clientY: 200, pointerId: 1 })
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([alice.jid, bob.jid, cara.jid])
    })

    it('changes nothing when the chip is released beyond the end of the chip row', () => {
      layout()
      setPins(alice, bob, cara)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const chip = document.querySelector(`[data-pin-jid="${alice.jid}"]`)!
      fireEvent.pointerDown(chip, { button: 0, clientX: 50, clientY: 10, pointerId: 1 })
      fireEvent.pointerMove(chip, { clientX: 900, clientY: 10, pointerId: 1 })
      fireEvent.pointerUp(chip, { clientX: 900, clientY: 10, pointerId: 1 })
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([alice.jid, bob.jid, cara.jid])
    })

    // Intent: a cancelled drag does not swallow the next click.
    it('opens a chip on the click after a cancelled drag', () => {
      layout()
      setPins(alice, bob)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const chip = document.querySelector(`[data-pin-jid="${alice.jid}"]`)!
      fireEvent.pointerDown(chip, { button: 0, clientX: 50, pointerId: 1 })
      fireEvent.pointerMove(chip, { clientX: 180, pointerId: 1 })
      fireEvent.pointerCancel(chip, { pointerId: 1 })
      fireEvent.pointerDown(chip, { button: 0, clientX: 50, pointerId: 2 })
      fireEvent.pointerUp(chip, { clientX: 50, pointerId: 2 })
      fireEvent.click(chip)
      expect(open).toHaveBeenCalledWith('messages', alice.jid)
    })

    it('changes nothing when the drag is cancelled', () => {
      layout()
      setPins(alice, bob)
      render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
      const chip = document.querySelector(`[data-pin-jid="${alice.jid}"]`)!
      fireEvent.pointerDown(chip, { button: 0, clientX: 50, pointerId: 1 })
      fireEvent.pointerMove(chip, { clientX: 180, pointerId: 1 })
      fireEvent.pointerCancel(chip, { pointerId: 1 })
      expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([alice.jid, bob.jid])
    })
  })

  // Intent: the captain asked whether the pinned tab area could create React performance issues;
  // the approved fix is that only a change to something a tab shows renders the strip.
  describe('rendering only what changed', () => {
    const other = 'other@example.com'
    const otherRoom = 'other@conference.example.com'
    const quietRoom = room(team.jid, { unreadCount: 2, occupants: new Map() })

    beforeEach(() => {
      connectionStore.getState().setStatus('online')
      rosterStore.getState().setContacts([contact(alice.jid, 'Alice Liddell'), contact(other, 'Other')] as never)
      chatStore.setState({ conversations: new Map([alice.jid, bob.jid, other].map((jid) => [jid, conversation(jid)])) as never })
      roomStore.setState({ rooms: new Map([[team.jid, quietRoom], [otherRoom, room(otherRoom)]]) as never })
    })

    function mount(availableWidth = WIDE) {
      let commits = 0
      render(
        <Profiler id="strip" onRender={() => { commits++ }}>
          <PinnedChips availableWidth={availableWidth} onOpen={open} />
        </Profiler>,
      )
      /** The number of commits inside the strip that this change caused. */
      return (change: () => void) => {
        const before = commits
        act(change)
        return commits - before
      }
    }
    const patchChat = (jid: string, patch: Record<string, unknown>) => {
      const conversations = new Map(chatStore.getState().conversations)
      conversations.set(jid, { ...conversations.get(jid)!, ...patch })
      chatStore.setState({ conversations })
    }
    const preview = { id: 'm1', body: 'See you there', timestamp: new Date('2026-01-01T10:00:00Z') }

    it('commits nothing for updates that leave every tab looking the same', () => {
      setPins(alice, bob, team)
      const commitsFor = mount()
      const commits = {
        'unpinned contact presence': commitsFor(() => rosterStore.getState().updatePresence(`${other}/phone`, 'away', 5)),
        'pinned contact status text': commitsFor(() => rosterStore.getState().updatePresence(`${alice.jid}/phone`, null, 5, 'At lunch')),
        'contact list refresh': commitsFor(() => rosterStore.getState().setContacts([...rosterStore.getState().contacts.values()])),
        'unpinned chat unread': commitsFor(() => patchChat(other, { unreadCount: 3, lastMessage: preview })),
        'pinned chat preview': commitsFor(() => patchChat(alice.jid, { lastMessage: preview })),
        'unpinned chat opened': commitsFor(() => chatStore.setState({ activeConversationId: other })),
        'unpinned room mention': commitsFor(() => roomStore.getState().updateRoom(otherRoom, { unreadCount: 1, mentionsCount: 1 })),
        'pinned room subject': commitsFor(() => roomStore.getState().updateRoom(team.jid, { subject: 'Release day' })),
        'quiet room count': commitsFor(() => roomStore.getState().updateRoom(team.jid, { unreadCount: 3 })),
        'unpinned room opened': commitsFor(() => roomStore.setState({ activeRoomJid: otherRoom })),
      }
      expect(commits).toEqual(Object.fromEntries(Object.keys(commits).map((change) => [change, 0])))
    })

    it('does not tell room pins, or a chat pin without a presence pill, about the connection', () => {
      setPins(bob, team)
      const commitsFor = mount()
      expect(commitsFor(() => connectionStore.getState().setStatus('reconnecting'))).toBe(0)
      expect(commitsFor(() => connectionStore.getState().setStatus('verifying'))).toBe(0)
      expect(commitsFor(() => connectionStore.getState().setStatus('disconnected'))).toBe(0)
      expect(commitsFor(() => connectionStore.getState().setStatus('online'))).toBe(0)
    })

    it('shows the app going offline on a contact pin once, not on every later connection step', () => {
      setPins(alice)
      const commitsFor = mount()
      expect(commitsFor(() => connectionStore.getState().setStatus('reconnecting'))).toBeGreaterThan(0)
      expect(screen.getByTestId('avatar')).toHaveAttribute('data-app-offline', 'true')
      expect(commitsFor(() => connectionStore.getState().setStatus('verifying'))).toBe(0)
      expect(commitsFor(() => connectionStore.getState().setStatus('disconnected'))).toBe(0)
    })

    it('still follows every value a tab shows', () => {
      setPins(alice, team)
      mount()
      const chat = () => document.querySelector(`[data-pin-jid="${alice.jid}"]`) as HTMLElement
      const roomChip = () => document.querySelector(`[data-pin-jid="${team.jid}"]`) as HTMLElement
      const face = () => within(chat()).getByTestId('avatar')

      act(() => rosterStore.getState().updatePresence(`${alice.jid}/phone`, 'away', 5))
      expect(face()).toHaveAttribute('data-presence', 'away')
      act(() => rosterStore.getState().updateAvatar(alice.jid, 'blob:alice'))
      expect(face()).toHaveAttribute('data-src', 'blob:alice')
      act(() => rosterStore.getState().updateContact(alice.jid, { name: 'Alice L.' }))
      expect(chat()).toHaveTextContent('Alice L.')
      act(() => patchChat(alice.jid, { unreadCount: 2 }))
      expect(within(chat()).getByRole('img')).toHaveTextContent('2')
      act(() => chatStore.setState({ activeConversationId: alice.jid }))
      expect(chat()).toHaveAttribute('aria-current', 'true')

      expect(roomChip().querySelector('[data-pin-activity]')).not.toBeNull()
      act(() => roomStore.getState().updateRoom(team.jid, { mentionsCount: 1 }))
      expect(within(roomChip()).getByRole('img')).toHaveTextContent('2')
      expect(roomChip().querySelector('[data-pin-activity]')).toBeNull()
      act(() => roomStore.getState().updateRoom(team.jid, { unreadCount: 5 }))
      expect(within(roomChip()).getByRole('img')).toHaveTextContent('5')
      act(() => roomStore.getState().updateRoom(team.jid, { name: 'Release Team', avatar: 'blob:team' }))
      expect(roomChip()).toHaveTextContent('Release Team')
      expect(within(roomChip()).getByTestId('room-avatar')).toHaveAttribute('data-src', 'blob:team')
    })

    it('renders only the face of the tab whose unread count changed', () => {
      setPins(alice, bob, team)
      mount()
      faceRenders.length = 0
      act(() => patchChat(alice.jid, { unreadCount: 1 }))
      expect(faceRenders).toEqual([alice.jid])
    })

    it('marks +N for a folded pin, and ignores what only its closed menu row would show', () => {
      setPins(bob, alice, team)
      const commitsFor = mount(MORE_BUTTON_WIDTH + 1)
      const more = document.querySelector('[data-pin-more]') as HTMLElement

      expect(commitsFor(() => rosterStore.getState().updatePresence(`${alice.jid}/phone`, 'away', 5))).toBe(0)
      expect(commitsFor(() => connectionStore.getState().setStatus('reconnecting'))).toBe(0)
      expect(commitsFor(() => patchChat(alice.jid, { unreadCount: 2 }))).toBeGreaterThan(0)
      expect(more.querySelector('[data-pin-more-dot]')).not.toBeNull()
      expect(commitsFor(() => patchChat(alice.jid, { unreadCount: 3 }))).toBe(0)
      act(() => patchChat(alice.jid, { unreadCount: 0 }))
      expect(more.querySelector('[data-pin-more-dot]')).toBeNull()
      act(() => roomStore.getState().updateRoom(team.jid, { mentionsCount: 1 }))
      expect(more.querySelector('[data-pin-more-dot]')).not.toBeNull()
      act(() => chatStore.setState({ activeConversationId: bob.jid }))
      expect(more.className.split(' ')).toContain('bg-fluux-hover')
    })
  })

  // Intent: as above, for the +N button, which draws one dot and one highlight for all the folded pins.
  describe('rendering the +N button only when its cues change', () => {
    const rooms = ['design@conference.example.com', 'ops@conference.example.com']
    const folded = [alice, bob, ...rooms.map((jid) => ({ jid, kind: 'room' as const }))]
    let commits = 0

    const commitsFor = (change: () => void) => {
      const before = commits
      act(change)
      return commits - before
    }
    const unread = (jid: string, unreadCount: number) => () => chatStore.setState({
      conversations: new Map(chatStore.getState().conversations).set(jid, conversation(jid, unreadCount) as never),
    })
    const mention = (jid: string, mentionsCount: number) => () =>
      roomStore.getState().updateRoom(jid, { unreadCount: mentionsCount, mentionsCount })
    const openChat = (jid: string | null) => () => chatStore.setState({ activeConversationId: jid })
    const openRoom = (jid: string | null) => () => roomStore.setState({ activeRoomJid: jid })
    const more = () => document.querySelector('[data-pin-more]') as HTMLElement
    const dot = () => more().querySelector('[data-pin-more-dot]')
    const lit = () => more().className.split(' ').includes('bg-fluux-hover')

    beforeEach(() => {
      commits = 0
      chatStore.setState({ conversations: new Map([alice.jid, bob.jid].map((jid) => [jid, conversation(jid)])) as never })
      roomStore.setState({ rooms: new Map(rooms.map((jid) => [jid, room(jid, { occupants: new Map() })])) as never })
      setPins(...folded)
      render(
        <Profiler id="strip" onRender={() => { commits++ }}>
          <PinnedChips availableWidth={MORE_BUTTON_WIDTH + 1} onOpen={open} />
        </Profiler>,
      )
    })

    it('stays quiet while the dot another folded pin lit stays', () => {
      expect(commitsFor(mention(rooms[0], 1))).toBeGreaterThan(0)
      expect(commitsFor(unread(alice.jid, 1))).toBe(0)
      expect(commitsFor(mention(rooms[0], 0))).toBe(0)
      expect(dot()).not.toBeNull()
      expect(commitsFor(mention(rooms[1], 1))).toBe(0)
      expect(commitsFor(unread(alice.jid, 0))).toBe(0)
      expect(commitsFor(mention(rooms[1], 0))).toBeGreaterThan(0)
      expect(dot()).toBeNull()
    })

    it('stays quiet while the open conversation moves between folded pins', () => {
      expect(commitsFor(openChat(alice.jid))).toBeGreaterThan(0)
      expect(commitsFor(openChat(bob.jid))).toBe(0)
      expect(commitsFor(() => { openRoom(rooms[0])(); openChat(null)() })).toBe(0)
      expect(commitsFor(openRoom(rooms[1]))).toBe(0)
      expect(lit()).toBe(true)
      expect(commitsFor(openRoom(null))).toBeGreaterThan(0)
      expect(lit()).toBe(false)
    })

    it('moves the highlight between the rows of the open menu', () => {
      openChat(alice.jid)()
      fireEvent.click(more())
      const row = (jid: string) => document.querySelector(`[data-pin-jid="${jid}"]`) as HTMLElement
      const highlighted = (jid: string) => row(jid).className.split(' ').includes('bg-fluux-hover')
      expect(highlighted(alice.jid)).toBe(true)
      act(openChat(bob.jid))
      expect([highlighted(alice.jid), highlighted(bob.jid)]).toEqual([false, true])
      act(() => { openChat(null)(); openRoom(rooms[0])() })
      expect([highlighted(bob.jid), highlighted(rooms[0])]).toEqual([false, true])
      act(openRoom(rooms[1]))
      expect([highlighted(rooms[0]), highlighted(rooms[1])]).toEqual([false, true])
    })

    it('commits nothing when a record arrives with the name the address already gave', () => {
      act(() => { chatStore.setState({ conversations: new Map() }); roomStore.setState({ rooms: new Map() }) })
      expect(commitsFor(unread(alice.jid, 0))).toBe(0)
      expect(commitsFor(() => roomStore.setState({ rooms: new Map([[rooms[0], room(rooms[0], { name: 'design' })]]) as never }))).toBe(0)
    })
  })

  it('renders nothing without pins', () => {
    const { container } = render(<PinnedChips availableWidth={WIDE} onOpen={open} />)
    expect(container).toBeEmptyDOMElement()
  })
})
