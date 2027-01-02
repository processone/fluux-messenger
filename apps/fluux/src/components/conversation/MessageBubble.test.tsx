/** @vitest-environment jsdom */

import { roomMessageFixture } from '@/test-utils/roomMessages'
import { messageRowId, findMessageRowElement, messageTargetRowId } from './messageRowIdentity'
import { MessageTargetProvider } from './messageTargetContext'
import { pickChromeSampleEl, pickWidthSampleEl } from './useRowMetrics'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, within, waitFor } from '@testing-library/react'
import { MessageBubble, buildReplyContext, type MessageBubbleProps } from './MessageBubble'
import { RoomToolbarGate } from './RoomToolbarGate'
import type { E2EEManager } from '@fluux/sdk'
import { setOmemoMessageTrustManager } from '@/e2ee/omemoMessageTrustView'
import type { BaseMessage } from '@fluux/sdk'
import { useExpandedMessagesStore } from '@/stores/expandedMessagesStore'
import { useWrappedCodeBlocksStore } from '@/stores/wrappedCodeBlocksStore'
import { createPluginStorage, InMemoryStorageBackend } from '@fluux/sdk'
import { TrustRecordStore } from '@fluux/openpgp-plugin'
import { setOpenPGPTrustView } from '@/e2ee/openpgpTrustView'
import type { DensityMode } from '@/stores/settingsStore'
import { Profiler, useRef, type ReactNode } from 'react'
import { MessageToolbar, type MessageToolbarProps } from './MessageToolbar'
import { MessageInteractionContext, useMessageInteractionHold } from './useMessageInteractionHold'

const omemoSecurity = vi.hoisted(() => {
  const state = {
    trust: 'tofu' as 'tofu' | 'verified' | 'untrusted',
    listeners: new Set<(peer: string | null) => void>(),
    decisions: new Map<string, 'tofu' | 'verified' | 'untrusted'>(),
    available: true,
  }
  const plugin = {}
  const manager = {
    getPlugin: () => state.available ? plugin : null,
    getAccountJid: () => 'me@example.com',
    getOwnFingerprint: async () => 'own-key',
    getMessageTrust: async (context: { authenticatedDevice: { fingerprint: string } }) => state.decisions.get(context.authenticatedDevice.fingerprint) ?? state.trust,
    onConversationSecurityChanged: (listener: (peer: string | null) => void) => {
      state.listeners.add(listener)
      return () => { state.listeners.delete(listener) }
    },
  }
  return { ...state, manager, state }
})
beforeEach(() => { setOmemoMessageTrustManager(omemoSecurity.manager as unknown as E2EEManager) })
afterEach(() => { setOmemoMessageTrustManager(null); omemoSecurity.state.available = true })

const haptic = vi.hoisted(() => vi.fn())
vi.mock('@/platform/ios/haptics', () => ({ iosHaptic: haptic }))

// Count renders even when an optional component would return null.
const optionalRows = vi.hoisted(() => ({ reactions: vi.fn(), attachments: vi.fn() }))
vi.mock(import('./MessageReactions'), async importOriginal => {
  const { MessageReactions } = await importOriginal()
  const { memo } = await import('react')
  return {
    MessageReactions: memo(function CountedReactions(props: React.ComponentProps<typeof MessageReactions>) {
      optionalRows.reactions()
      return <MessageReactions {...props} />
    }),
  }
})
vi.mock(import('../MessageAttachments'), async importOriginal => {
  const { MessageAttachments } = await importOriginal()
  return {
    MessageAttachments(props: React.ComponentProps<typeof MessageAttachments>) {
      optionalRows.attachments()
      return <MessageAttachments {...props} />
    },
  }
})

// Mock i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // A closed poll's title is a parameter of its sentence, and copy metadata must carry it.
    t: (key: string, options?: Record<string, unknown>) => key === 'preview.pollClosed' ? `${key}:${options?.title}` : key,
    i18n: { language: 'en' },
  }),
}))

// Mock date-fns to have predictable timestamps
vi.mock('date-fns', () => ({
  format: vi.fn(() => '14:30'),
}))

// Mock messageGrouping utilities
vi.mock('./messageGrouping', () => ({
  scrollToMessage: vi.fn(),
  isActionMessage: (body?: string) => body?.startsWith('/me '),
}))

// Stub EncryptedPlaceholder — it depends on several store hooks not mocked here.
// We only need to assert MessageBubble routes to it when encryptedPayload is set.
vi.mock('./EncryptedPlaceholder', () => ({
  EncryptedPlaceholder: () => <div data-testid="encrypted-placeholder" />,
}))

// Avatar mock that exposes the size prop via data-size for density assertions.
// Does NOT render the name as text to avoid duplicates with the nick header.
vi.mock('../Avatar', () => ({
  Avatar: ({ size, name, avatarUrl, identifier }: { name?: string; size?: string; avatarUrl?: string; identifier?: string }) => (
    <div data-testid="avatar" data-size={size ?? 'md'} data-name={name} data-avatar-url={avatarUrl} data-identifier={identifier} />
  ),
}))

// Mutable density so tests can override it without re-importing.
const settings = { densityMode: 'comfortable' as DensityMode }

vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (selector: (s: typeof settings) => unknown) => selector(settings),
}))

// Create a base message for testing
function createTestMessage(overrides: Partial<BaseMessage> = {}): MessageBubbleProps['message'] {
  return {
    stanzaId: undefined, originId: undefined,
    type: 'chat',
    id: 'msg-1',
    from: 'alice@example.com',
    body: 'Hello, world!',
    timestamp: new Date('2024-01-15T14:30:00Z'),
    isOutgoing: false,
    ...overrides,
  } as MessageBubbleProps['message']
}

// Default props for MessageBubble
function createDefaultProps(overrides: Partial<MessageBubbleProps> = {}): MessageBubbleProps {
  return {
    message: createTestMessage(),
    showAvatar: true,
    isLastOutgoing: false,
    senderName: 'Alice',
    senderColor: 'rgb(100, 100, 200)',
    avatarIdentifier: 'alice@example.com',
    myReactions: [],
    onReaction: vi.fn(),
    getReactorName: vi.fn((id) => id),
    onReply: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn().mockResolvedValue(undefined),
    formatTime: () => '14:30',
    timeFormat: '24h',
    ...overrides,
  }
}

describe('MessageBubble', () => {
  it('only mounts reactions and attachments while the row has content for them', () => {
    const props = createDefaultProps()
    const attachment = { url: 'https://example.org/report.pdf', name: 'report.pdf', mediaType: 'application/pdf', size: 1024 }
    optionalRows.reactions.mockClear()
    optionalRows.attachments.mockClear()
    const view = render(<MessageBubble {...props} />)
    const update = (changes: Partial<BaseMessage>) =>
      view.rerender(<MessageBubble {...props} message={createTestMessage(changes)} />)
    update({ reactions: { '👍': [] } })
    expect(optionalRows.reactions).not.toHaveBeenCalled()
    expect(optionalRows.attachments).not.toHaveBeenCalled()

    const populated = { reactions: { '👍': ['bob'] }, attachment }
    update(populated)
    expect(optionalRows.reactions).toHaveBeenCalled()
    expect(optionalRows.attachments).toHaveBeenCalled()
    expect(view.container.querySelector('[data-reaction-emoji]')).toBeInTheDocument()
    expect(screen.getByText('report.pdf')).toBeInTheDocument()

    optionalRows.reactions.mockClear()
    optionalRows.attachments.mockClear()
    update({})
    expect(view.container.querySelector('[data-reaction-emoji]')).toBeNull()
    expect(screen.queryByText('report.pdf')).toBeNull()
    update({ ...populated, isRetracted: true })
    expect(optionalRows.reactions).not.toHaveBeenCalled()
    expect(optionalRows.attachments).not.toHaveBeenCalled()
  })

  it('refreshes the message-link action when room archive support is discovered', () => {
    const roomJid = 'team@conference.example.org'
    const message = roomMessageFixture({ ...createTestMessage(), type: 'groupchat', roomJid,
      from: `${roomJid}/Alice`, nick: 'Alice', occupantId: 'alice', stanzaId: '1731490000123456' })
    const props = createDefaultProps({ message, supportsMAM: false })
    const view = render(<MessageBubble {...props} />)
    // Without archive support only Save is offered; the link action appears once it is discovered.
    fireEvent.click(screen.getByLabelText('chat.moreOptions'))
    expect(screen.queryByText('chat.copyMessageLink')).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('chat.moreOptions'))
    view.rerender(<MessageBubble {...props} supportsMAM />)
    const more = screen.getByLabelText('chat.moreOptions')
    expect(more).not.toBeDisabled()
    fireEvent.click(more)
    expect(screen.getByText('chat.copyMessageLink')).toBeInTheDocument()
    expect(screen.queryByText('chat.deleteMessage')).not.toBeInTheDocument()
  })

  it('FLM-229 refreshes action identity when a message receives its archive id', () => {
    const original = createTestMessage()
    const targets: BaseMessage[] = []
    const props = createDefaultProps({ message: original, onReaction: () => { targets.push(original) } })
    const view = render(<MessageBubble {...props} />)
    const stamped = { ...original, stanzaId: 's1' }
    view.rerender(<MessageBubble {...props} message={stamped} onReaction={() => { targets.push(stamped) }} />)
    fireEvent.click(screen.getAllByLabelText('chat.reactWith')[0])
    expect(targets).toEqual([stamped])
  })

  it('FLM-402 highlights the whole find query as it is typed and clears when find closes', () => {
    const message = createTestMessage({ body: 'Here is the final poster for the launch night' })
    const props = createDefaultProps({ message })
    const view = render(<MessageBubble {...props} highlightTerms={['po']} />)
    const marks = () => Array.from(view.container.querySelectorAll('mark'), (mark) => mark.textContent)
    expect(marks()).toEqual(['po'])
    view.rerender(<MessageBubble {...props} highlightTerms={['poster']} />)
    expect(marks()).toEqual(['poster'])
    view.rerender(<MessageBubble {...props} highlightTerms={[]} />)
    expect(marks()).toEqual([])
  })

  it('expands only the selected chat twin', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(700)
    useExpandedMessagesStore.getState().clear()
    try {
      const first = createTestMessage({ id: 'X', stanzaId: 's1', body: 'first long twin' })
      const second = createTestMessage({ id: 'X', stanzaId: 's2', body: 'second long twin' })
      render(<><MessageBubble {...createDefaultProps({ message: first })} /><MessageBubble {...createDefaultProps({ message: second })} /></>)
      const firstRow = screen.getByText('first long twin').closest('[data-message-id]') as HTMLElement
      const secondRow = screen.getByText('second long twin').closest('[data-message-id]') as HTMLElement
      fireEvent.click(within(secondRow).getByRole('button', { name: 'chat.showMore' }))
      expect(within(secondRow).getByRole('button', { name: 'chat.showLess' })).toBeInTheDocument()
      expect(within(firstRow).getByRole('button', { name: 'chat.showMore' })).toBeInTheDocument()
      expect(useExpandedMessagesStore.getState().isExpanded(messageRowId(second)!)).toBe(true)
      expect(useExpandedMessagesStore.getState().isExpanded(messageRowId(first)!)).toBe(false)
    } finally {
      height.mockRestore()
      useExpandedMessagesStore.getState().clear()
    }
  })

  describe('Touch actions', () => {
    // Issue #61 preserves retraction eligibility across every Reply surface.
    it.each(['chat', 'groupchat'] as const)('closes an open %s touch sheet when its target retracts', type => {
      vi.useFakeTimers()
      try {
        const props = createDefaultProps({ message: createTestMessage({ type }) })
        const view = render(<MessageBubble {...props} />)
        fireEvent.touchStart(screen.getByText('Hello, world!').closest('[data-msg-chrome]')!)
        act(() => vi.advanceTimersByTime(500))
        expect(screen.getByRole('dialog', { name: 'chat.moreOptions' })).toBeInTheDocument()
        view.rerender(<MessageBubble {...props} message={{ ...props.message, isRetracted: true, body: '' }} />)
        expect(screen.queryByRole('dialog', { name: 'chat.moreOptions' })).not.toBeInTheDocument()
        expect(props.onReply).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('updates Reply eligibility on every surface when the composer is occupied', () => {
      vi.useFakeTimers()
      try {
        const props = createDefaultProps()
        const view = render(<MessageBubble {...props} />)
        expect(screen.getByRole('button', { name: 'chat.reply' })).toBeInTheDocument()
        view.rerender(<MessageBubble {...props} replyDisabled />)
        expect(screen.queryByRole('button', { name: 'chat.reply' })).not.toBeInTheDocument()
        fireEvent.contextMenu(screen.getByText('Hello, world!'))
        const menu = screen.getByRole('menu', { name: 'chat.moreOptions' })
        expect(menu).toBeInTheDocument()
        expect(within(menu).queryByRole('button', { name: 'chat.reply' })).not.toBeInTheDocument()
        fireEvent.keyDown(menu, { key: 'Escape' })
        expect(screen.queryByRole('menu', { name: 'chat.moreOptions' })).not.toBeInTheDocument()
        fireEvent.touchStart(screen.getByText('Hello, world!').closest('[data-msg-chrome]')!)
        act(() => vi.advanceTimersByTime(500))
        const sheet = screen.getByRole('dialog', { name: 'chat.moreOptions' })
        expect(sheet).toBeInTheDocument()
        expect(within(sheet).queryByRole('button', { name: 'chat.reply' })).not.toBeInTheDocument()
        expect(props.onReply).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([
      { isOutgoing: false, showAvatar: true },
      { isOutgoing: true, showAvatar: true },
      { isOutgoing: true, showAvatar: false },
    ])('opens actions on long press without occupying message space for %j', ({ isOutgoing, showAvatar }) => {
      vi.useFakeTimers()
      try {
        const props = createDefaultProps({ message: createTestMessage({ isOutgoing }), showAvatar })
        render(<MessageBubble {...props} />)
        const chrome = screen.getByText('Hello, world!').closest('[data-msg-chrome]')!
        const row = chrome.closest('[data-message-id]')!
        expect(row.querySelector('button[aria-haspopup="dialog"]')).toBeNull()
        haptic.mockClear()
        fireEvent.touchStart(chrome)
        act(() => vi.advanceTimersByTime(499))
        expect(haptic).not.toHaveBeenCalled()
        act(() => vi.advanceTimersByTime(1))
        expect(haptic).toHaveBeenCalledExactlyOnceWith('contextMenu')
        const sheet = screen.getByRole('dialog', { name: 'chat.moreOptions' })
        expect(within(sheet).queryByRole('button', { name: 'chat.reactions' })).toBeNull()
        expect(chrome).toHaveClass('opacity-0')
        expect(sheet.querySelector('[data-message-preview]')).toHaveTextContent('Hello, world!')
        fireEvent.click(within(sheet).getByRole('button', { name: 'chat.reply' }))
        expect(props.onReply).toHaveBeenCalledOnce()
        expect(chrome).not.toHaveClass('opacity-0')
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not confirm a hold after its message is retracted', () => {
      vi.useFakeTimers()
      try {
        haptic.mockClear()
        const props = createDefaultProps()
        const view = render(<MessageBubble {...props} />)
        fireEvent.touchStart(screen.getByText('Hello, world!').closest('[data-msg-chrome]')!)
        act(() => vi.advanceTimersByTime(200))
        view.rerender(<MessageBubble {...props} message={{ ...props.message, isRetracted: true }} />)
        act(() => vi.advanceTimersByTime(300))
        expect(haptic).not.toHaveBeenCalled()
        expect(screen.queryByRole('dialog', { name: 'chat.moreOptions' })).not.toBeInTheDocument()
      } finally { vi.useRealTimers() }
    })

    it('does not open the actions after iOS cancels the touch', () => {
      vi.useFakeTimers()
      try {
        render(<MessageBubble {...createDefaultProps()} />)
        const chrome = screen.getByText('Hello, world!').closest('[data-msg-chrome]')!
        fireEvent.touchStart(chrome)
        haptic.mockClear()
        fireEvent.touchCancel(chrome)
        act(() => vi.advanceTimersByTime(500))
        expect(screen.queryByRole('dialog', { name: 'chat.moreOptions' })).not.toBeInTheDocument()
        expect(haptic).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('Reactor sheet', () => {
    it('does not open a sheet from a hold whose overflow emoji disappeared', () => {
      vi.useFakeTimers()
      try {
        const emojis = ['👍', '❤️', '😂', '🎉', '🔥', '👀', '👏', '🚀', '✅', '💯', '😎']
        const reactions = Object.fromEntries(emojis.map(emoji => [emoji, ['Bob']]))
        const props = createDefaultProps({ message: createTestMessage({ reactions }) })
        const { rerender } = render(<MessageBubble {...props} />)
        const overflow = screen.getByText('+2')
        fireEvent.touchStart(overflow)
        act(() => vi.advanceTimersByTime(200))
        const updated = Object.fromEntries(Object.entries(reactions).filter(([emoji]) => emoji !== '💯'))
        rerender(<MessageBubble {...props} message={{ ...props.message, reactions: updated }} />)
        expect(screen.getByText('+1')).toBe(overflow)
        act(() => vi.advanceTimersByTime(500))
        expect(screen.queryByRole('dialog', { name: 'chat.reactions' })).toBeNull()
        fireEvent.touchEnd(overflow)
        fireEvent.click(overflow)
        expect(screen.queryByRole('dialog', { name: 'chat.reactions' })).toBeNull()
        fireEvent.touchStart(overflow)
        act(() => vi.advanceTimersByTime(500))
        const sheet = screen.getByRole('dialog', { name: 'chat.reactions' })
        expect(within(sheet).getByRole('tab', { name: '😎 1' })).toHaveAttribute('aria-selected', 'true')
        expect(props.onReaction).not.toHaveBeenCalled()
      } finally { vi.useRealTimers() }
    })

    it.each(['removed', 'empty', 'retracted', 'poll-filtered'] as const)('does not reopen after reactions become %s and return', (change) => {
      vi.useFakeTimers()
      try {
        const message = createTestMessage({ reactions: { '👍': ['Bob'] } })
        const props = createDefaultProps({ message })
        const { rerender } = render(<MessageBubble {...props} />)
        fireEvent.touchStart(screen.getByRole('button', { name: '👍1' }))
        act(() => vi.advanceTimersByTime(500))
        expect(screen.getByRole('dialog', { name: 'chat.reactions' })).toBeInTheDocument()
        const hiddenMessage: MessageBubbleProps['message'] = change === 'removed' ? { ...message, reactions: {} }
          : change === 'empty' ? { ...message, reactions: { '👍': [] } }
          : change === 'retracted' ? { ...message, isRetracted: true }
          : { ...message, poll: { title: 'Vote', options: [{ emoji: '👍', label: 'Yes' }], settings: { allowMultiple: false, hideResultsBeforeVote: false } } }
        rerender(<MessageBubble {...props} message={hiddenMessage} />)
        expect(screen.queryByRole('dialog', { name: 'chat.reactions' })).toBeNull()
        rerender(<MessageBubble {...props} message={{ ...message, reactions: { '👍': ['Alice'] } }} />)
        expect(screen.queryByRole('dialog', { name: 'chat.reactions' })).toBeNull()
        fireEvent.touchStart(screen.getByRole('button', { name: '👍1' }))
        act(() => vi.advanceTimersByTime(500))
        expect(screen.getByRole('dialog', { name: 'chat.reactions' })).toHaveTextContent('Alice')
      } finally { vi.useRealTimers() }
    })

    it.each([true, false].flatMap(isOutgoing => ['name', 'avatarIdentifier', 'avatarUrl'].map(field => ({ isOutgoing, field }))))('refreshes reactor $field before opening an outgoing=$isOutgoing row', ({ isOutgoing, field }) => {
      vi.useFakeTimers()
      try {
        const before = { name: 'Reactor', avatarIdentifier: 'reactor-id', avatarUrl: '/old.png' }
        const after = { ...before, [field]: field === 'name' ? 'Renamed' : field === 'avatarIdentifier' ? 'new-id' : '/new.png' }
        const props = createDefaultProps({ message: createTestMessage({ isOutgoing, reactions: { '👍': ['reactor@example.test'] } }),
          getReactorDetails: () => before })
        const { rerender } = render(<MessageBubble {...props} />)
        rerender(<MessageBubble {...props} getReactorDetails={() => after} />)
        fireEvent.touchStart(screen.getByRole('button', { name: '👍1' }))
        act(() => vi.advanceTimersByTime(500))
        const sheet = screen.getByRole('dialog', { name: 'chat.reactions' })
        expect(sheet).toHaveTextContent(after.name)
        expect(within(sheet).getByTestId('avatar')).toHaveAttribute('data-avatar-url', after.avatarUrl)
        expect(within(sheet).getByTestId('avatar')).toHaveAttribute('data-identifier', after.avatarIdentifier)
      } finally { vi.useRealTimers() }
    })

    it('ignores unrelated callbacks and value-equal reactor resolvers', () => {
      const formatTime = vi.fn(() => '14:30')
      const props = createDefaultProps({ formatTime, message: createTestMessage({ reactions: { '👍': ['Bob'] } }),
        getReactorDetails: () => ({ name: 'Bob', avatarIdentifier: 'bob', avatarUrl: '/bob.png' }) })
      const { rerender } = render(<MessageBubble {...props} />)
      formatTime.mockClear()
      rerender(<MessageBubble {...props} onReply={vi.fn()} onDelete={vi.fn()} getReactorName={(id) => id}
        getReactorDetails={() => ({ name: 'Bob', avatarIdentifier: 'bob', avatarUrl: '/bob.png' })} />)
      expect(formatTime).not.toHaveBeenCalled()
      rerender(<MessageBubble {...props} getReactorName={() => 'Robert'} />)
      expect(formatTime).toHaveBeenCalled()
    })

    it('opens the held emoji tab without toggling or opening bubble actions', () => {
      vi.useFakeTimers()
      try {
        const props = createDefaultProps({
          message: createTestMessage({ reactions: { '👍': ['room@example.test/Alice'], '❤️': ['room@example.test/Bob'] } }),
          getReactorName: (id) => id.split('/').pop()!,
        })
        render(<MessageBubble {...props} />)
        const chip = screen.getByRole('button', { name: '❤️1' })
        fireEvent.touchStart(chip)
        act(() => vi.advanceTimersByTime(500))
        fireEvent.touchEnd(chip)
        fireEvent.click(chip)
        const sheet = screen.getByRole('dialog', { name: 'chat.reactions' })
        expect(within(sheet).getByRole('tab', { name: '❤️ 1' })).toHaveAttribute('aria-selected', 'true')
        expect(within(sheet).getByText('Bob')).toBeInTheDocument()
        expect(within(sheet).queryByText('room@example.test/Bob')).toBeNull()
        expect(props.onReaction).not.toHaveBeenCalled()
        expect(screen.queryByRole('dialog', { name: 'chat.moreOptions' })).toBeNull()
        fireEvent.click(within(sheet).getByRole('tab', { name: '👍 1' }))
        expect(within(sheet).getByText('Alice')).toBeInTheDocument()
      } finally { vi.useRealTimers() }
    })
    it('opens the same sheet from the message action menu', () => {
      vi.useFakeTimers()
      try {
        const props = createDefaultProps({ message: createTestMessage({ reactions: { '👍': ['Bob'] } }) })
        render(<MessageBubble {...props} />)
        fireEvent.touchStart(screen.getByText('Hello, world!').closest('[data-msg-chrome]')!)
        act(() => vi.advanceTimersByTime(500))
        fireEvent.click(screen.getByRole('button', { name: 'chat.reactions' }))
        expect(screen.getByRole('dialog', { name: 'chat.reactions' })).toHaveTextContent('Bob')
        expect(screen.queryByRole('dialog', { name: 'chat.moreOptions' })).toBeNull()
      } finally { vi.useRealTimers() }
    })
  })

  describe('Basic Rendering', () => {
    it('renders message body', () => {
      const props = createDefaultProps()
      render(<MessageBubble {...props} />)

      expect(screen.getByText('Hello, world!')).toBeInTheDocument()
    })

    it('renders sender name when showAvatar is true', () => {
      const props = createDefaultProps({ showAvatar: true })
      render(<MessageBubble {...props} />)

      expect(screen.getByText('Alice')).toBeInTheDocument()
    })

    it('does not render sender name when showAvatar is false', () => {
      const props = createDefaultProps({ showAvatar: false })
      render(<MessageBubble {...props} />)

      expect(screen.queryByText('Alice')).not.toBeInTheDocument()
    })

    it('renders timestamp', () => {
      const props = createDefaultProps()
      render(<MessageBubble {...props} />)

      // Timestamp appears in multiple places (data attribute and header)
      expect(screen.getAllByText('14:30').length).toBeGreaterThan(0)
    })

    it('applies sender color to name', () => {
      const props = createDefaultProps({
        senderColor: 'rgb(255, 0, 0)',
      })
      render(<MessageBubble {...props} />)

      const nameElement = screen.getByText('Alice')
      expect(nameElement).toHaveStyle({ color: 'rgb(255, 0, 0)' })
    })
  })

  describe('Action Messages (/me)', () => {
    it('renders /me action messages differently', () => {
      const props = createDefaultProps({
        message: createTestMessage({ body: '/me waves hello' }),
      })
      render(<MessageBubble {...props} />)

      // For /me messages, the name is hidden from header (shown inline in body)
      // The timestamp is shown instead of avatar
      expect(screen.getAllByText('14:30').length).toBeGreaterThan(0)
    })
  })

  describe('Retracted Messages', () => {
    it('hides toolbar for retracted messages', () => {
      const props = createDefaultProps({
        message: createTestMessage({ isRetracted: true }),
      })
      const { container } = render(<MessageBubble {...props} />)

      // The toolbar should not be in the DOM for retracted messages
      expect(container.querySelector('[data-testid="message-toolbar"]')).not.toBeInTheDocument()
    })
  })

  describe('Selection States', () => {
    it('applies selection styling when isSelected is true', () => {
      const props = createDefaultProps({ isSelected: true })
      const { container } = render(<MessageBubble {...props} />)

      // Check that the content div has selection styling
      const contentDiv = container.querySelector('.bg-fluux-hover')
      expect(contentDiv).toBeInTheDocument()
    })

    it('does not render the row again for unchanged parent props', () => {
      const formatTime = vi.fn(() => '14:30')
      const props = createDefaultProps({ formatTime, isHovered: false })
      const { rerender } = render(<MessageBubble {...props} />)
      formatTime.mockClear()
      rerender(<MessageBubble {...props} />)
      expect(formatTime).not.toHaveBeenCalled()
    })

    it.each([
      { isHovered: false, isSelected: false, expected: 0 },
      { isHovered: true, isSelected: false, expected: 1 },
      { isHovered: false, isSelected: true, expected: 1 },
    ])('mounts only active toolbars in the first commit ($isHovered, $isSelected)', ({ isHovered, isSelected, expected }) => {
      const props = createDefaultProps({ isHovered, isSelected, showToolbarForSelection: isSelected })
      const counts: number[] = []
      const view = render(
        <Profiler id="bubble" onRender={() => counts.push(document.querySelectorAll('[data-message-toolbar]').length)}>
          <MessageBubble {...props} />
        </Profiler>
      )
      expect(counts[0]).toBe(expected)
      // Idle controls must still become reachable without any pointer event.
      expect(view.container.querySelector('[data-message-toolbar] button')).toBeInTheDocument()
    })

    describe('room entry', () => {
      beforeEach(() => { vi.useFakeTimers() })
      afterEach(() => { vi.useRealTimers() })

      const entry = (room: string, populated = true) => (
        <RoomToolbarGate key={room} hasMessages={populated}>
          {populated && <>
            <MessageBubble {...createDefaultProps({ isHovered: false })} />
            <MessageBubble {...createDefaultProps({ isHovered: true })} />
            <MessageBubble {...createDefaultProps({ isHovered: false, isSelected: true, showToolbarForSelection: true })} />
          </>}
        </RoomToolbarGate>
      )
      const frame = () => act(() => { vi.advanceTimersToNextFrame() })
      const controls = () => document.querySelectorAll('[data-message-toolbar]')

      it('keeps idle toolbars lightweight after paint and resets keyboard mode on room change', () => {
        const view = render(entry('one', false))
        frame()
        frame()
        view.rerender(entry('one'))
        expect(controls()).toHaveLength(2)
        frame()
        frame()
        expect(controls()).toHaveLength(2)
        fireEvent.keyDown(document, { key: 'Tab' })
        expect(controls()).toHaveLength(3)
        view.rerender(entry('two'))
        frame()
        expect(controls()).toHaveLength(2)
        frame()
        expect(controls()).toHaveLength(2)
      })

      it('offers the message actions dialog without hover or a Tab key event', () => {
        const props = createDefaultProps({ isHovered: false, message: createTestMessage({ type: 'groupchat' }) })
        render(<RoomToolbarGate hasMessages><MessageBubble {...props} /></RoomToolbarGate>)
        const trigger = screen.getByRole('button', { name: 'chat.moreOptions — Alice' })
        expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
        expect(trigger).toHaveAttribute('data-message-actions-trigger')
        fireEvent.click(trigger)
        const dialog = screen.getByRole('dialog', { name: 'chat.moreOptions' })
        fireEvent.click(within(dialog).getByText('chat.reply'))
        expect(props.onReply).toHaveBeenCalledOnce()
      })

      it('retains the same controls after hover leaves the row', () => {
        const props = createDefaultProps({ isHovered: false })
        const row = (hover: boolean) => <RoomToolbarGate hasMessages><MessageBubble {...props} isHovered={hover} /></RoomToolbarGate>
        const view = render(row(false))
        view.rerender(row(true))
        const action = screen.getByRole('button', { name: 'chat.reply' })
        view.rerender(row(false))
        expect(screen.getByRole('button', { name: 'chat.reply' })).toBe(action)
      })

      it('keeps a touch started before paint without mounting the hover toolbar', () => {
        const props = createDefaultProps({ isHovered: false, message: createTestMessage({ type: 'groupchat' }) })
        render(<RoomToolbarGate hasMessages><MessageBubble {...props} /></RoomToolbarGate>)
        expect(controls()).toHaveLength(0)
        const target = screen.getByText('Hello, world!').closest('[data-msg-chrome]')!
        fireEvent.touchStart(target)
        frame()
        frame()
        expect(controls()).toHaveLength(0)
        act(() => { vi.advanceTimersByTime(500) })
        fireEvent.touchEnd(target)
        expect(screen.getByRole('dialog', { name: 'chat.moreOptions' })).toBeInTheDocument()
      })

      it('does not restore actions for a message retracted before paint', () => {
        const props = createDefaultProps({ isHovered: false, message: createTestMessage({ type: 'groupchat' }) })
        const view = render(<RoomToolbarGate hasMessages><MessageBubble {...props} /></RoomToolbarGate>)
        frame()
        view.rerender(
          <RoomToolbarGate hasMessages>
            <MessageBubble {...props} message={{ ...props.message, isRetracted: true, body: '' }} />
          </RoomToolbarGate>
        )
        frame()
        expect(controls()).toHaveLength(0)
        expect(view.container.querySelector('[data-message-actions-trigger]')).toBeNull()
      })

      it.each([false, true])('exposes idle buttons before native Tab navigation (shift=%s)', shiftKey => {
        render(entry('one'))
        expect(controls()).toHaveLength(2)
        let count = 0
        document.addEventListener('keydown', () => { count = controls().length }, { once: true })
        fireEvent.keyDown(document, { key: 'Tab', shiftKey })
        expect(count).toBe(3)
      })
    })

    it('keeps visual hover independent of the toolbar intent state', () => {
      const props = createDefaultProps({ isHovered: false })
      const { container, rerender } = render(<MessageBubble {...props} />)
      const row = container.firstChild as HTMLElement
      expect(row).toHaveClass('message-hover-surface')
      expect(row).not.toHaveAttribute('data-hover-disabled')
      const classes = row.className
      rerender(<MessageBubble {...props} isHovered />)
      expect(row.className).toBe(classes)
      expect(row.querySelector('[data-message-toolbar]')).toHaveClass('opacity-100')
      rerender(<MessageBubble {...props} />)
      expect(row.querySelector('[data-message-toolbar]')).toHaveClass('opacity-0')
    })

    it('updates the memoized row when keyboard selection changes', () => {
      const props = createDefaultProps({ isHovered: true })
      const { container, rerender } = render(<MessageBubble {...props} />)
      const row = container.firstChild as HTMLElement
      rerender(<MessageBubble {...props} hasKeyboardSelection />)
      expect(row).toHaveAttribute('data-hover-disabled')
      rerender(<MessageBubble {...props} hasKeyboardSelection isSelected />)
      expect(row.querySelector('[data-msg-chrome]')).toHaveAttribute('data-msg-selected')
      rerender(<MessageBubble {...props} />)
      expect(row).not.toHaveAttribute('data-hover-disabled')
    })
  })

  describe('Row chrome sampling', () => {
    // Intent: FLM-276. Whisper cards have 22px of horizontal inset and 8px of
    // vertical padding in the native room reproduction; neither is ordinary row geometry.
    it.each((['start', 'middle', 'end', 'solo'] as const).flatMap(whisperThread =>
      [true, false].flatMap(showAvatar => [true, false].map(isOutgoing => ({ whisperThread, showAvatar, isOutgoing }))),
    ))('does not calibrate ordinary rows from $whisperThread whispers (header=$showAvatar, own=$isOutgoing)', ({ whisperThread, showAvatar, isOutgoing }) => {
      const { container } = render(<MessageBubble {...createDefaultProps({
        whisperThread, showAvatar, whisperWith: 'Olivia', message: createTestMessage({ isOutgoing }),
      })} />)
      expect(container.querySelector('[data-msg-text]')).not.toBeNull()
      expect(pickWidthSampleEl(container)).toBeNull()
      expect(pickChromeSampleEl(container, showAvatar ? 'header' : 'cont')).toBeNull()
    })

    const replyContext = {
      senderName: 'Bob', senderColor: 'rgb(0, 255, 0)', body: 'Original message',
      messageId: 'original-msg-1', avatarIdentifier: 'bob@example.com',
    }

    it.each([
      ['a plain header row', {}, 'header'],
      ['a plain continuation row', { showAvatar: false }, 'cont'],
    ] as const)('samples chrome from %s', (_kind, overrides, shape) => {
      const { container } = render(<MessageBubble {...createDefaultProps(overrides)} />)
      expect(pickChromeSampleEl(container, shape)).toBe(container.querySelector('[data-msg-chrome]'))
    })

    it.each([
      ['a reply quote card', { replyContext }],
      ['reactions', { message: createTestMessage({ reactions: { '👍': ['bob@example.com'] } }) }],
      ['a /me action without the sender header', { message: createTestMessage({ body: '/me waves' }) }],
    ])('does not sample chrome from a header row with %s', (_kind, overrides) => {
      const { container } = render(<MessageBubble {...createDefaultProps(overrides)} />)
      expect(container.querySelector('[data-msg-chrome="header"] [data-msg-text]')).not.toBeNull()
      expect(pickChromeSampleEl(container, 'header')).toBeNull()
    })
  })

  describe('Reply Context', () => {
    it('renders reply context when provided', () => {
      const props = createDefaultProps({
        replyContext: {
          senderName: 'Bob',
          senderColor: 'rgb(0, 255, 0)',
          body: 'Original message',
          messageId: 'original-msg-1',
          avatarIdentifier: 'bob@example.com',
        },
      })
      render(<MessageBubble {...props} />)

      expect(screen.getByText('Bob')).toBeInTheDocument()
      expect(screen.getByText('Original message')).toBeInTheDocument()
    })

    it('does not render an avatar in the reply context (avatar-less design)', () => {
      const props = createDefaultProps({
        replyContext: {
          senderName: 'Bob',
          senderColor: 'rgb(0, 255, 0)',
          body: 'Original message',
          messageId: 'original-msg-1',
          avatarIdentifier: 'bob@example.com',
          avatarUrl: 'https://example.com/bob-avatar.jpg',
        },
      })
      render(<MessageBubble {...props} />)

      // The reply chip is avatar-less even when an avatar URL is available;
      // identity is carried by the colored edge + nick text.
      expect(screen.queryByRole('img', { name: 'Bob' })).not.toBeInTheDocument()
      expect(screen.getByText('Bob')).toBeInTheDocument()
      expect(screen.getByText('Original message')).toBeInTheDocument()
    })

    it('does not render avatar in reply context when avatarUrl is undefined', () => {
      const props = createDefaultProps({
        replyContext: {
          senderName: 'Bob',
          senderColor: 'rgb(0, 255, 0)',
          body: 'Original message',
          messageId: 'original-msg-1',
          avatarIdentifier: 'bob@example.com',
          // avatarUrl is intentionally omitted - should not render avatar
        },
      })
      render(<MessageBubble {...props} />)

      // When avatarUrl is not provided, no avatar img should be rendered in reply context
      const avatarImg = screen.queryByRole('img', { name: 'Bob' })
      expect(avatarImg).not.toBeInTheDocument()
    })

    // The reply chip is avatar-less: identity is carried by the colored edge and
    // the nick text, both following replyContext.senderColor (the contact color),
    // so the reply matches the sender's color in the thread.
    it('uses replyContext.senderColor for the quote edge and name', () => {
      const props = createDefaultProps({
        replyContext: {
          senderName: 'Bob',
          senderColor: 'rgb(0, 255, 0)',
          body: 'Original message',
          messageId: 'original-msg-1',
          avatarIdentifier: 'bob@example.com',
        },
      })
      render(<MessageBubble {...props} />)

      const quote = screen.getByText('Original message').closest('button')!
      expect(quote).toHaveStyle({ borderColor: 'rgb(0, 255, 0)' })
      expect(quote.style.getPropertyValue('--fluux-quote-frame-color')).toBe('rgb(0, 255, 0)')
      expect(within(quote).getByText('Bob')).toHaveStyle({ color: 'rgb(0, 255, 0)' })
      // the leading reply arrow also follows the sender hue
      expect(quote.querySelector('svg')).toHaveStyle({ color: 'rgb(0, 255, 0)' })
    })

    it('re-renders the quote when only replyContext.senderColor changes', () => {
      // Contact colors can arrive after the first render (roster load) — a
      // senderColor-only change must invalidate the memo or the quote keeps
      // the stale nick-hash color forever.
      const base = {
        senderName: 'Bob',
        senderColor: 'rgb(0, 255, 0)',
        body: 'Original message',
        messageId: 'original-msg-1',
        avatarIdentifier: 'bob@example.com',
      }
      const props = createDefaultProps({ replyContext: base })
      const { rerender } = render(<MessageBubble {...props} />)

      rerender(<MessageBubble {...props} replyContext={{ ...base, senderColor: 'rgb(255, 0, 255)' }} />)

      const quote = screen.getByText('Original message').closest('button')!
      expect(quote).toHaveStyle({ borderColor: 'rgb(255, 0, 255)' })
      expect(within(quote).getByText('Bob')).toHaveStyle({ color: 'rgb(255, 0, 255)' })
    })

    it('does not render reply context for retracted messages', () => {
      const props = createDefaultProps({
        message: createTestMessage({ isRetracted: true }),
        replyContext: {
          senderName: 'Bob',
          avatarIdentifier: 'bob@example.com',
          senderColor: 'rgb(0, 255, 0)',
          body: 'Original message',
          messageId: 'original-msg-1',
        },
      })
      render(<MessageBubble {...props} />)

      expect(screen.queryByText('Original message')).not.toBeInTheDocument()
    })
  })

  describe('Nick Extras (Room badges)', () => {
    it('renders nick extras when provided', () => {
      const props = createDefaultProps({
        nickExtras: <span data-testid="moderator-badge">Mod</span>,
      })
      render(<MessageBubble {...props} />)

      expect(screen.getByTestId('moderator-badge')).toBeInTheDocument()
    })
  })

  describe('Reactions', () => {
    it('calls onReaction when reaction is toggled', async () => {
      const onReaction = vi.fn()
      const props = createDefaultProps({
        myReactions: [],
        onReaction,
      })
      render(<MessageBubble {...props} />)

      fireEvent.click(screen.getAllByLabelText('chat.reactWith')[0])
      expect(onReaction).toHaveBeenCalledExactlyOnceWith('👍')
    })
  })

  describe('Moderation (XEP-0425)', () => {
    it('shows delete button for non-outgoing messages when canModerate is true', () => {
      const props = createDefaultProps({
        message: createTestMessage({ isOutgoing: false }),
        canModerate: true,
      })
      render(<MessageBubble {...props} />)
      fireEvent.contextMenu(screen.getByText('Hello, world!'))
      const menu = screen.getByRole('menu', { name: 'chat.moreOptions' })
      expect(within(menu).getByRole('button', { name: 'chat.deleteMessage' })).toBeInTheDocument()
    })

    it('does not show delete button for non-outgoing messages without canModerate', () => {
      const props = createDefaultProps({
        message: createTestMessage({ isOutgoing: false }),
        canModerate: false,
      })
      render(<MessageBubble {...props} />)
      fireEvent.contextMenu(screen.getByText('Hello, world!'))
      const menu = screen.getByRole('menu', { name: 'chat.moreOptions' })
      expect(within(menu).getByRole('button', { name: 'chat.copyMessage' })).toBeInTheDocument()
      expect(within(menu).queryByRole('button', { name: 'chat.deleteMessage' })).not.toBeInTheDocument()
    })
  })

  describe.each(['chat', 'groupchat'] as const)('live OMEMO trust in %s', (type) => {
    afterEach(() => { omemoSecurity.state.trust = 'tofu'; omemoSecurity.state.decisions.clear(); omemoSecurity.listeners.clear() })

    it('updates an earlier message when its authenticated device is verified or refused', async () => {
      const peer = 'alice@example.com'
      const message = createTestMessage({
        type, from: type === 'chat' ? peer : 'room@example.com/Alice',
        securityContext: { protocolId: 'omemo:2', trust: 'tofu',
          authenticatedDevice: { jid: peer, deviceId: '1', fingerprint: 'key-1' } },
      })
      const { container } = render(<MessageBubble {...createDefaultProps({ message })} />)
      const trust = (value: string) => container.querySelector(`[aria-label="Encrypted with omemo:2, trust ${value}"]`)
      await waitFor(() => expect(trust('tofu')).not.toBeNull())
      act(() => {
        omemoSecurity.state.trust = 'verified'
        omemoSecurity.listeners.forEach(listener => listener(peer))
      })
      await waitFor(() => expect(trust('verified')).not.toBeNull())
      let answer!: (value: 'untrusted') => void
      const pending = new Promise<'untrusted'>(resolve => { answer = resolve })
      const lookup = vi.spyOn(omemoSecurity.manager, 'getMessageTrust').mockReturnValueOnce(pending)
      act(() => { omemoSecurity.listeners.forEach(listener => listener(peer)) })
      expect(trust('verified')).not.toBeNull()
      expect(trust('untrusted')).toBeNull()
      await act(async () => { answer('untrusted'); await pending })
      await waitFor(() => expect(trust('untrusted')).not.toBeNull())
      lookup.mockRestore()
    })
  })

  it('keeps the stored trusted shield until a refusal lookup answers', async () => {
    let answer!: (trust: 'untrusted') => void
    const pending = new Promise<'untrusted'>(resolve => { answer = resolve })
    const lookup = vi.spyOn(omemoSecurity.manager, 'getMessageTrust').mockReturnValue(pending)
    const peer = 'alice@example.com'
    const message = createTestMessage({ securityContext: { protocolId: 'omemo:2', trust: 'tofu',
      authenticatedDevice: { jid: peer, deviceId: '1', fingerprint: 'key-1' } } })
    const { container } = render(<MessageBubble {...createDefaultProps({ message })} />)
    const trust = (value: string) => container.querySelector(`[aria-label="Encrypted with omemo:2, trust ${value}"]`)
    expect(trust('tofu')).not.toBeNull()
    expect(trust('untrusted')).toBeNull()
    await act(async () => { answer('untrusted'); await pending })
    await waitFor(() => expect(trust('untrusted')).not.toBeNull())
    lookup.mockRestore()
  })

  it('keeps the stored trusted shield when no manager is available', () => {
    setOmemoMessageTrustManager(null)
    const message = createTestMessage({ securityContext: { protocolId: 'omemo:2', trust: 'verified',
      authenticatedDevice: { jid: 'alice@example.com', deviceId: '1', fingerprint: 'key-1' } } })
    const { container } = render(<MessageBubble {...createDefaultProps({ message })} />)
    expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust tofu"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust untrusted"]')).toBeNull()
  })

  it('does not query an unavailable OMEMO plugin', () => {
    omemoSecurity.state.available = false
    const lookup = vi.spyOn(omemoSecurity.manager, 'getMessageTrust')
    const message = createTestMessage({ securityContext: { protocolId: 'omemo:2', trust: 'verified',
      authenticatedDevice: { jid: 'alice@example.com', deviceId: '1', fingerprint: 'key-1' } } })
    const { container } = render(<MessageBubble {...createDefaultProps({ message })} />)
    expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust tofu"]')).not.toBeNull()
    expect(lookup).not.toHaveBeenCalled()
    lookup.mockRestore()
  })

  it('falls back without warning when the OMEMO plugin is turned off', async () => {
    omemoSecurity.state.trust = 'verified'
    const message = createTestMessage({ securityContext: { protocolId: 'omemo:2', trust: 'verified',
      authenticatedDevice: { jid: 'alice@example.com', deviceId: '1', fingerprint: 'key-1' } } })
    const { container } = render(<MessageBubble {...createDefaultProps({ message })} />)
    await waitFor(() => expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust verified"]')).not.toBeNull())
    const lookup = vi.spyOn(omemoSecurity.manager, 'getMessageTrust')
    act(() => {
      omemoSecurity.state.available = false
      omemoSecurity.listeners.forEach(listener => listener(null))
    })
    expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust tofu"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust untrusted"]')).toBeNull()
    expect(lookup).not.toHaveBeenCalled()
    lookup.mockRestore()
    omemoSecurity.state.trust = 'tofu'
  })

  it('shares one lookup across rows and their group headers', async () => {
    const context = { protocolId: 'omemo:2', trust: 'tofu' as const,
      authenticatedDevice: { jid: 'alice@example.com', deviceId: '1', fingerprint: 'key-1' } }
    const lookup = vi.spyOn(omemoSecurity.manager, 'getMessageTrust')
    const props = createDefaultProps({ message: createTestMessage({ securityContext: context }), groupSecurityContext: context })
    render(<><MessageBubble {...props} /><MessageBubble {...props} /></>)
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1))
    act(() => { omemoSecurity.listeners.forEach(listener => listener('alice@example.com')) })
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2))
    lookup.mockRestore()
  })

  it('keeps the open message menu when sender device identity arrives', () => {
    const context = { protocolId: 'omemo:2', trust: 'tofu' as const }
    const props = createDefaultProps({ message: createTestMessage({ securityContext: context }) })
    const { rerender } = render(<MessageBubble {...props} />)
    fireEvent.contextMenu(screen.getByText('Hello, world!'))
    expect(screen.getByRole('menu', { name: 'chat.moreOptions' })).toBeInTheDocument()
    rerender(<MessageBubble {...props} message={createTestMessage({ securityContext: { ...context,
      authenticatedDevice: { jid: 'alice@example.com', deviceId: '1', fingerprint: 'key-1' } } })} />)
    expect(screen.getByRole('menu', { name: 'chat.moreOptions' })).toBeInTheDocument()
  })

  it('does not restore a stale verified result after a refusal', async () => {
    let resolveOld!: (trust: 'verified') => void
    const old = new Promise<'verified'>(resolve => { resolveOld = resolve })
    const lookup = vi.spyOn(omemoSecurity.manager, 'getMessageTrust')
      .mockResolvedValueOnce('tofu').mockImplementationOnce(() => old).mockResolvedValue('untrusted')
    const peer = 'alice@example.com'
    const message = createTestMessage({ securityContext: { protocolId: 'omemo:2', trust: 'tofu',
      authenticatedDevice: { jid: peer, deviceId: '1', fingerprint: 'key-1' } } })
    const { container } = render(<MessageBubble {...createDefaultProps({ message })} />)
    const trust = (value: string) => container.querySelector(`[aria-label="Encrypted with omemo:2, trust ${value}"]`)
    await waitFor(() => expect(trust('tofu')).not.toBeNull())
    act(() => { omemoSecurity.listeners.forEach(listener => listener(peer)) })
    act(() => { omemoSecurity.listeners.forEach(listener => listener(peer)) })
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(3))
    await act(async () => { resolveOld('verified'); await old })
    expect(trust('verified')).toBeNull()
    expect(trust('untrusted')).not.toBeNull()
    lookup.mockRestore()
  })

  it('updates the continuation cue only for its authenticated OMEMO device', async () => {
    const peer = 'alice@example.com'
    const context = (fingerprint: string) => ({ protocolId: 'omemo:2', trust: 'tofu' as const,
      authenticatedDevice: { jid: peer, deviceId: fingerprint, fingerprint } })
    const { container } = render(<MessageBubble {...createDefaultProps({
      message: createTestMessage({ securityContext: context('key-2') }),
      showAvatar: false, groupSecurityContext: context('key-1'),
    })} />)
    await waitFor(() => expect(container.querySelector('[data-msg-trust-cue]')).toBeNull())
    act(() => {
      omemoSecurity.state.decisions.set('key-2', 'verified')
      omemoSecurity.listeners.forEach(listener => listener(peer))
    })
    await waitFor(() => expect(container.querySelector('[data-msg-trust-cue] [aria-label="Encrypted with omemo:2, trust verified"]')).not.toBeNull())
    omemoSecurity.state.decisions.clear()
  })

  it('follows decisions about an outgoing message from another own device', async () => {
    const peer = 'me@example.com'
    const message = createTestMessage({ type: 'groupchat', isOutgoing: true,
      securityContext: { protocolId: 'omemo:2', trust: 'tofu',
        authenticatedDevice: { jid: peer, deviceId: 'other', fingerprint: 'other-key' } } })
    const { container } = render(<MessageBubble {...createDefaultProps({ message })} />)
    await waitFor(() => expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust tofu"]')).not.toBeNull())
    act(() => {
      omemoSecurity.state.decisions.set('other-key', 'verified')
      omemoSecurity.listeners.forEach(listener => listener(peer))
    })
    await waitFor(() => expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust verified"]')).not.toBeNull())
    omemoSecurity.state.decisions.clear()
  })

  it('keeps the local room sender device at its original trust', async () => {
    omemoSecurity.state.trust = 'untrusted'
    const message = createTestMessage({ type: 'groupchat', isOutgoing: true,
      securityContext: { protocolId: 'omemo:2', trust: 'verified',
        authenticatedDevice: { jid: 'me@example.com', deviceId: 'local', fingerprint: 'own-key' } } })
    const { container } = render(<MessageBubble {...createDefaultProps({ message })} />)
    await waitFor(() => expect(container.querySelector('[aria-label="Encrypted with omemo:2, trust verified"]')).not.toBeNull())
    omemoSecurity.state.trust = 'tofu'
  })

  describe('Security Context', () => {
    // Regression: the memo comparator used to ignore `securityContext`,
    // so a trust upgrade (the openpgp plugin promoting an `untrusted`
    // message to `trusted` once the sender's PEP key arrives) would be
    // skipped and the lock badge would stay yellow forever.
    it('re-renders the lock badge when the security context trust is upgraded', () => {
      const props = createDefaultProps({
        message: createTestMessage({
          securityContext: { protocolId: 'openpgp', trust: 'untrusted' },
        }),
      })
      const { rerender, container } = render(<MessageBubble {...props} />)

      const stale = container.querySelector(
        '[aria-label="Encrypted with openpgp, trust untrusted"]',
      )
      expect(stale).not.toBeNull()

      // Same message id / body / everything else — only the trust changes.
      // Without the fix React.memo would skip this re-render entirely.
      rerender(
        <MessageBubble
          {...props}
          message={createTestMessage({
            securityContext: { protocolId: 'openpgp', trust: 'tofu' },
          })}
        />,
      )

      expect(
        container.querySelector('[aria-label="Encrypted with openpgp, trust tofu"]'),
      ).not.toBeNull()
      expect(
        container.querySelector('[aria-label="Encrypted with openpgp, trust untrusted"]'),
      ).toBeNull()
    })

    describe('continuation trust cue', () => {
      const cue = (container: HTMLElement) => container.querySelector('[data-msg-trust-cue]')

      it('shows no gutter cue when the row matches its group header', () => {
        const ctx = { protocolId: 'openpgp', trust: 'tofu' as const }
        const props = createDefaultProps({
          message: createTestMessage({ securityContext: ctx }),
          showAvatar: false,
          groupSecurityContext: ctx,
        })
        const { container } = render(<MessageBubble {...props} />)
        expect(cue(container)).toBeNull()
      })

      it('shows the row trust in the gutter when it differs from its group header', () => {
        const props = createDefaultProps({
          message: createTestMessage({ securityContext: { protocolId: 'openpgp', trust: 'untrusted' } }),
          showAvatar: false,
          groupSecurityContext: { protocolId: 'openpgp', trust: 'tofu' },
        })
        const { container } = render(<MessageBubble {...props} />)
        const gutterCue = cue(container)
        expect(gutterCue).not.toBeNull()
        expect(gutterCue!.querySelector('[aria-label="Encrypted with openpgp, trust untrusted"]')).not.toBeNull()
      })

      it('shows no gutter cue on a header row', () => {
        const props = createDefaultProps({
          message: createTestMessage({ securityContext: { protocolId: 'openpgp', trust: 'untrusted' } }),
          showAvatar: true,
          groupSecurityContext: { protocolId: 'openpgp', trust: 'tofu' },
        })
        const { container } = render(<MessageBubble {...props} />)
        expect(cue(container)).toBeNull()
      })
    })

    describe('live key decisions', () => {
      // The plugin keeps the user's decision about each key in its trust
      // records; the bubble reads them through the plugin's trust view.
      let records: TrustRecordStore
      beforeEach(async () => {
        records = new TrustRecordStore()
        await records.attach(createPluginStorage(new InMemoryStorageBackend(), 'e2ee/openpgp'))
        setOpenPGPTrustView({
          getTrustState: () => ({ status: 'sealed' }),
          getOwnKeyConflict: () => null,
          getKeyDecisions: (peer) => records.decisionsView(peer),
          subscribeTrustView: (listener) => records.subscribe((change) => listener(change.peers)),
        }, { onConversationSecurityChanged: () => () => {} })
      })
      afterEach(() => setOpenPGPTrustView(null))

      it('upgrades a tofu lock to verified once the signing key is verified out-of-band', () => {
        // Frozen-color regression: verifying a key must recolor the already-
        // decrypted `tofu` messages it signed to `verified` live — the stored
        // securityContext.trust does NOT change, so the bubble must derive the
        // displayed trust from the live decisions.
        const peer = 'verifytest@example.com'
        const fingerprint = 'AAAA1111BBBB2222CCCC3333DDDD4444EEEE5555'
        const props = createDefaultProps({
          message: createTestMessage({
            from: peer,
            // The message carries its signing fingerprint; the live upgrade keys
            // on that key's decision, not on the contact having any verified key.
            securityContext: { protocolId: 'openpgp', trust: 'tofu', fingerprint },
          }),
        })
        const { container } = render(<MessageBubble {...props} />)
        expect(
          container.querySelector('[aria-label="Encrypted with openpgp, trust tofu"]'),
        ).not.toBeNull()

        // User confirms the key out-of-band — a decision only, no
        // prop/securityContext change on the message.
        act(() => {
          records.setDecision(peer, fingerprint, 'verified')
        })

        expect(
          container.querySelector('[aria-label="Encrypted with openpgp, trust verified"]'),
        ).not.toBeNull()
        expect(
          container.querySelector('[aria-label="Encrypted with openpgp, trust tofu"]'),
        ).toBeNull()
      })

      it('raises a gutter cue when verifying one key splits a group whose stored trust is identical', () => {
        const peer = 'splitkeys@example.com'
        const headerKey = '1111AAAA1111AAAA1111AAAA1111AAAA1111AAAA'
        const rowKey = '2222BBBB2222BBBB2222BBBB2222BBBB2222BBBB'
        const props = createDefaultProps({
          message: createTestMessage({ from: peer, securityContext: { protocolId: 'openpgp', trust: 'tofu', fingerprint: rowKey } }),
          showAvatar: false,
          groupSecurityContext: { protocolId: 'openpgp', trust: 'tofu', fingerprint: headerKey },
        })
        const { container } = render(<MessageBubble {...props} />)
        expect(container.querySelector('[data-msg-trust-cue]')).toBeNull()

        act(() => {
          records.setDecision(peer, rowKey, 'verified')
        })

        expect(
          container.querySelector('[data-msg-trust-cue] [aria-label="Encrypted with openpgp, trust verified"]'),
        ).not.toBeNull()
      })

      it('downgrades a verified lock back to tofu when verification is removed', () => {
        const peer = 'verifytest2@example.com'
        const fingerprint = 'FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000'
        records.setDecision(peer, fingerprint, 'verified')
        const props = createDefaultProps({
          message: createTestMessage({
            from: peer,
            securityContext: { protocolId: 'openpgp', trust: 'verified', fingerprint },
          }),
        })
        const { container } = render(<MessageBubble {...props} />)
        expect(
          container.querySelector('[aria-label="Encrypted with openpgp, trust verified"]'),
        ).not.toBeNull()

        act(() => {
          records.setDecision(peer, fingerprint, 'tofu')
        })

        expect(
          container.querySelector('[aria-label="Encrypted with openpgp, trust tofu"]'),
        ).not.toBeNull()
      })
    })

    it('re-renders the tooltip when only the security notes change', () => {
      // The tooltip is built from `notes`, so a notes-only mutation must
      // invalidate the memo too — otherwise users see stale "sender key
      // not cached" text after the cache populated.
      const props = createDefaultProps({
        message: createTestMessage({
          securityContext: {
            protocolId: 'openpgp',
            trust: 'untrusted',
            notes: ['Sender key not cached — signature not checked'],
          },
        }),
      })
      const { rerender, container } = render(<MessageBubble {...props} />)

      // The Tooltip wraps the lock span in an inline-flex div trigger
      const lockSpan = container.querySelector('[aria-label^="Encrypted with openpgp"]')
      const trigger = lockSpan?.parentElement
      expect(trigger).not.toBeNull()

      // Click to reveal the tooltip (triggerMode="click")
      fireEvent.click(trigger!)

      expect(screen.getByRole('tooltip').textContent).toContain('chat.encryption.tooltip.note.senderKeyMissing')

      rerender(
        <MessageBubble
          {...props}
          message={createTestMessage({
            securityContext: {
              protocolId: 'openpgp',
              trust: 'untrusted',
              notes: ['Signature did not verify'],
            },
          })}
        />,
      )

      expect(screen.getByRole('tooltip').textContent).toContain('chat.encryption.tooltip.note.signatureFailed')
      expect(screen.getByRole('tooltip').textContent).not.toContain('chat.encryption.tooltip.note.senderKeyMissing')
    })

    it('does not re-render when securityContext is referentially different but value-equal', () => {
      // The SDK can hand us a fresh securityContext object on every store
      // update even when the trust hasn't actually changed. The stringify
      // comparison must treat those as equal so we don't churn the DOM.
      // We assert this indirectly by mutating a callback ref alongside —
      // a callback-only change must not re-render (existing memo
      // guarantee), and adding a value-equal securityContext must not
      // break that.
      const onReply = vi.fn()
      const props = createDefaultProps({
        message: createTestMessage({
          securityContext: { protocolId: 'openpgp', trust: 'tofu' },
        }),
        onReply,
      })
      const { rerender, container } = render(<MessageBubble {...props} />)
      const firstNode = container.querySelector(
        '[aria-label="Encrypted with openpgp, trust tofu"]',
      )

      rerender(
        <MessageBubble
          {...props}
          message={createTestMessage({
            // New object reference, identical contents.
            securityContext: { protocolId: 'openpgp', trust: 'tofu' },
          })}
          onReply={vi.fn()}
        />,
      )

      const secondNode = container.querySelector(
        '[aria-label="Encrypted with openpgp, trust tofu"]',
      )
      // Same DOM node retained → memo correctly skipped the render.
      expect(secondNode).toBe(firstNode)
    })
  })

  describe('Encrypted payload (deferred/failed decrypt)', () => {
    it('renders EncryptedPlaceholder instead of the body when encryptedPayload is set', () => {
      const props = createDefaultProps({
        message: createTestMessage({
          body: 'this fallback hint text must NOT be shown',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">cipher</openpgp>',
        }),
      })
      render(<MessageBubble {...props} />)

      // The placeholder takes over the body region…
      expect(screen.getByTestId('encrypted-placeholder')).toBeInTheDocument()
      // …and the raw body text is NOT rendered.
      expect(screen.queryByText(/this fallback hint text must NOT be shown/)).not.toBeInTheDocument()
    })
  })

  describe('Unsupported encryption', () => {
    it('replaces the sender fallback body with a localized notice', () => {
      const props = createDefaultProps({
        message: createTestMessage({
          body: "I sent you an OMEMO encrypted message but your client doesn't support it.",
          unsupportedEncryption: { namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' },
        }),
      })
      render(<MessageBubble {...props} />)

      // The sender's arbitrary plaintext fallback must NOT reach the UI…
      expect(
        screen.queryByText(/I sent you an OMEMO encrypted message/),
      ).not.toBeInTheDocument()

      // …it is replaced by the localized unsupported-encryption notice.
      // (t() returns the key in tests, so the method interpolation isn't visible.)
      expect(screen.getByText('chat.encryption.unsupportedMessage')).toBeInTheDocument()
    })
  })

  describe('Data Attributes', () => {
    it('sets correct data attributes on the message bubble', () => {
      const props = createDefaultProps({
        message: createTestMessage({
          id: 'test-msg-123',
          body: 'Test message content',
        }),
        senderName: 'TestUser',
      })
      const { container } = render(<MessageBubble {...props} />)

      const messageDiv = container.firstChild as HTMLElement
      expect(messageDiv.getAttribute('data-message-id')).toBe('test-msg-123')
      expect(messageDiv.getAttribute('data-message-from')).toBe('TestUser')
      expect(messageDiv.getAttribute('data-message-body')).toBe('Test message content')
    })

    it('refreshes poll content and copy metadata when the poll changes', () => {
      const poll = {
        title: 'Lunch where?',
        options: [
          { emoji: '1️⃣', label: 'Sushi' },
          { emoji: '2️⃣', label: 'Pizza' },
        ],
        settings: { allowMultiple: false, hideResultsBeforeVote: false },
      }
      const votes = { '1️⃣': ['bob'] }
      const props = createDefaultProps({
        message: createTestMessage({ body: '', poll, reactions: votes }),
      })
      optionalRows.reactions.mockClear()
      const { container, rerender } = render(<MessageBubble {...props} />)
      expect(optionalRows.reactions).not.toHaveBeenCalled()

      const messageDiv = container.firstChild as HTMLElement
      expect(messageDiv.getAttribute('data-message-body')).toBe('📊 Lunch where?')

      rerender(
        <MessageBubble
          {...props}
          message={createTestMessage({
            body: '',
            poll: { ...poll, title: 'Dinner where?' },
            reactions: { ...votes, '👍': ['alice'] },
          })}
        />,
      )

      expect(container.querySelectorAll('[data-reaction-emoji]')).toHaveLength(1)
      expect(container.querySelector('[data-reaction-emoji]')).toHaveAttribute('data-reaction-emoji', '👍')
      expect(messageDiv.getAttribute('data-message-body')).toBe('📊 Dinner where?')
      expect(screen.getByText('Dinner where?')).toBeInTheDocument()
      expect(screen.queryByText('Lunch where?')).not.toBeInTheDocument()
    })

    it('removes rejected poll-close content and copy metadata', () => {
      const props = createDefaultProps({
        message: createTestMessage({
          body: '',
          pollClosed: { title: 'Lunch where?', pollMessageId: 'poll-1', results: [] },
        }),
      })
      const { container, rerender } = render(<MessageBubble {...props} />)

      const messageDiv = container.firstChild as HTMLElement
      expect(messageDiv.getAttribute('data-message-body')).toBe('📊 preview.pollClosed:Lunch where?')

      rerender(
        <MessageBubble
          {...props}
          message={createTestMessage({ body: '', pollClosed: undefined })}
        />,
      )

      expect(messageDiv.getAttribute('data-message-body')).toBe('')
      expect(screen.queryByText('Lunch where?')).not.toBeInTheDocument()
    })
  })

  describe('Whisper threads (MUC private messages)', () => {
    // A whisper can only be continued via "reply" (it re-enters whisper mode
    // upstream), so unlike public messages the reply button must also be
    // available on the LAST message of the conversation.
    function whisperProps(overrides: Partial<MessageBubbleProps> = {}): MessageBubbleProps {
      return createDefaultProps({
        whisperThread: 'solo',
        whisperWith: 'Adrien',
        counterpartPresent: true,
        ...overrides,
      })
    }

    it('renders an incoming whisper attachment as a downloadable file', () => {
      render(<MessageBubble {...whisperProps({
        message: createTestMessage({ type: 'groupchat', body: '', isPrivate: true, attachment: { url: 'https://upload.example.test/private.pdf', name: 'private.pdf', mediaType: 'application/pdf', size: 1024 } } as Partial<BaseMessage>),
      })} />)
      expect(screen.getByText('private.pdf')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /private.pdf/ })).toHaveAttribute('href', 'https://upload.example.test/private.pdf')
      expect(screen.getByText('rooms.whisperThread')).toBeInTheDocument()
    })

    it('shows the reply button on the last message when it is a whisper', () => {
      render(<MessageBubble {...whisperProps()} />)

      expect(screen.getByRole('button', { name: 'chat.reply' })).toBeInTheDocument()
    })

    // Issue #61: row position must not suppress Reply in direct chats or rooms;
    // this owns toolbar availability and callback wiring, not send serialization.
    it.each([
      ['chat', false], ['chat', true],
      ['groupchat', false], ['groupchat', true],
    ] as const)('offers Reply for %s outgoing=%s', (type, isOutgoing) => {
      const onReply = vi.fn()
      render(<MessageBubble {...createDefaultProps({
        message: createTestMessage({ type, isOutgoing }),
        isLastOutgoing: isOutgoing,
        onReply,
      })} />)

      fireEvent.click(screen.getByRole('button', { name: 'chat.reply' }))
      expect(onReply).toHaveBeenCalledTimes(1)
      if (isOutgoing) expect(screen.getByRole('button', { name: 'chat.editMessage' })).toBeInTheDocument()
      else expect(screen.queryByRole('button', { name: 'chat.editMessage' })).not.toBeInTheDocument()
    })

    it('hides the reply button on a whisper when the counterpart left the room', () => {
      render(<MessageBubble {...whisperProps({ counterpartPresent: false })} />)

      expect(screen.queryByRole('button', { name: 'chat.reply' })).not.toBeInTheDocument()
    })

    it('re-enters whisper mode when the thread header is clicked', () => {
      const onReply = vi.fn()
      render(<MessageBubble {...whisperProps({ onReply })} />)

      const header = screen.getByText('rooms.whisperThread').closest('button')
      expect(header).not.toBeNull()
      fireEvent.click(header!)

      expect(onReply).toHaveBeenCalledTimes(1)
    })

    // Issue #61's eligibility guards apply to the private-thread header as well as Reply buttons.
    it.each([
      ['composer or membership blocks Reply', { replyDisabled: true }],
      ['read-only preview', { readOnlyActions: true }],
      ['retracted target', { message: createTestMessage({ isRetracted: true, body: '' }) }],
    ] as const)('renders the private-thread header as a plain label for %s', (_state, overrides) => {
      const props = whisperProps(overrides)
      render(<MessageBubble {...props} />)
      const label = screen.getByText('rooms.whisperThread')
      expect(label).toBeInTheDocument()
      expect(label.closest('button')).toBeNull()
      expect(props.onReply).not.toHaveBeenCalled()
    })

    it('renders the thread header as plain text when the counterpart left the room', () => {
      render(<MessageBubble {...whisperProps({ counterpartPresent: false })} />)

      expect(screen.getByText('rooms.whisperThread')).toBeInTheDocument()
      expect(screen.getByText('rooms.whisperThread').closest('button')).toBeNull()
    })

    // Action gating (XEP-0045 §7.5 parity): edit/delete/react are wired through
    // computeMessageActions. These guard the wiring so a future refactor can't
    // re-expose a private-message action (or leak moderation onto a whisper).
    it('shows edit, delete, and react on an own whisper while the counterpart is present', () => {
      render(<MessageBubble {...whisperProps({
        message: createTestMessage({ isOutgoing: true }),
        isLastOutgoing: true,
      })} />)

      expect(screen.getByRole('button', { name: 'chat.editMessage' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'chat.moreReactions' })).toBeInTheDocument()
      // Delete lives behind the more-options button, enabled only when delete is allowed.
      expect(within(document.querySelector('[data-message-toolbar]')!).getByRole('button', { name: 'chat.moreOptions' })).toBeEnabled()
    })

    it('shows react but hides edit and delete on an incoming whisper', () => {
      render(<MessageBubble {...whisperProps({
        message: createTestMessage({ isOutgoing: false, isPrivate: true } as Partial<BaseMessage>),
      })} />)

      expect(screen.getByRole('button', { name: 'chat.moreReactions' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'chat.editMessage' })).not.toBeInTheDocument()
      // No moderation-delete on a whisper: more-options is present but disabled.
      expect(within(document.querySelector('[data-message-toolbar]')!).getByRole('button', { name: 'chat.moreOptions' })).toBeDisabled()
    })

    it('disables edit, delete, and react on a whisper once the counterpart has left', () => {
      render(<MessageBubble {...whisperProps({
        message: createTestMessage({ isOutgoing: true }),
        isLastOutgoing: true,
        counterpartPresent: false,
      })} />)

      expect(screen.queryByRole('button', { name: 'chat.editMessage' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'chat.moreReactions' })).not.toBeInTheDocument()
      expect(within(document.querySelector('[data-message-toolbar]')!).getByRole('button', { name: 'chat.moreOptions' })).toBeDisabled()
    })
  })
})

describe('buildReplyContext', () => {
  // The referenced message is resolved by the caller (reactively, via
  // useReferencedMessage) and passed in directly — buildReplyContext no longer
  // performs the lookup itself, so it can never freeze inside a memoized row.
  it('clicks the resolved room quotation into its exact archive row', () => {
    const first = roomMessageFixture({ ...createTestMessage(), type: 'groupchat' as const,
      roomJid: 'room@example.com', from: 'room@example.com/Peer', nick: 'Peer',
      id: 'shared', occupantId: 'peer', stanzaId: 'first', body: 'First row' })
    const second = roomMessageFixture({ ...first, stanzaId: 'second', body: 'Second row' })
    const reply = createTestMessage({ type: 'groupchat', id: 'reply', body: 'Reply body', replyTo: { id: second.stanzaId } })
    const context = buildReplyContext(reply, second, () => 'Peer', () => 'black', () => ({ avatarIdentifier: 'peer' }), (key) => key)
    let reached: HTMLElement | null = null
    const { container } = render(<MessageTargetProvider value={ref => { reached = findMessageRowElement(container, messageTargetRowId(ref)) }}>
      <div data-message-id={first.id} data-message-row-id={messageRowId(first)} data-testid="first-row" />
      <div data-message-id={second.id} data-message-row-id={messageRowId(second)} data-testid="second-row" />
      <MessageBubble {...createDefaultProps({ message: reply, replyContext: context })} />
    </MessageTargetProvider>)
    fireEvent.click(screen.getByText(second.body))
    expect(reached).toBe(screen.getByTestId('second-row'))
    expect(reached).not.toBe(screen.getByTestId('first-row'))
  })

  it('returns undefined when message has no replyTo', () => {
    const message = createTestMessage()

    const result = buildReplyContext(
      message,
      undefined,
      () => 'Unknown',
      () => 'rgb(0, 0, 0)',
      () => ({ avatarUrl: undefined, avatarIdentifier: 'unknown' }),
      (key) => key
    )

    expect(result).toBeUndefined()
  })

  it('builds reply context from the resolved original message', () => {
    const originalMessage = createTestMessage({
      id: 'original-1',
      body: 'Original body',
      from: 'bob@example.com',
    })
    const replyMessage = createTestMessage({
      id: 'reply-1',
      replyTo: { id: 'original-1', to: 'bob@example.com' },
    })

    const result = buildReplyContext(
      replyMessage,
      originalMessage,
      (msg) => msg ? 'Bob' : 'Unknown',
      () => 'rgb(100, 100, 100)',
      (msg) => ({ avatarUrl: msg ? 'http://example.com/bob.jpg' : undefined, avatarIdentifier: 'bob@example.com' }),
      (key) => key
    )

    expect(result).toEqual({
      senderName: 'Bob',
      senderColor: 'rgb(100, 100, 100)',
      body: 'Original body',
      messageId: 'original-1',
      avatarUrl: 'http://example.com/bob.jpg',
      avatarIdentifier: 'bob@example.com',
    })
  })

  it.each(['Spam', '  sPaM  '])('removes a reply preview when its resident original is moderated as %s', async moderationReason => {
    const original = createTestMessage({ type: 'groupchat', id: 'spam', body: 'Resident spam body' })
    const reply = createTestMessage({
      type: 'groupchat', id: 'reply', body: 'Reply that remains visible',
      replyTo: { id: original.id, to: original.from, fallbackBody: 'Fallback spam body' },
    })
    const context = (target: BaseMessage) => buildReplyContext(
      reply, target, () => 'Spammer', () => 'rgb(0, 0, 0)', () => ({ avatarIdentifier: 'spammer' }),
      (key) => key,
    )
    const props = createDefaultProps({ message: reply })
    const { rerender } = render(<MessageBubble {...props} replyContext={context(original)} />)
    expect(await screen.findByText(original.body)).toBeInTheDocument()

    const tombstone = { ...original, isRetracted: true, isModerated: true, moderationReason }
    rerender(<MessageBubble {...props} replyContext={context(tombstone)} />)

    expect(screen.queryByText(original.body)).not.toBeInTheDocument()
    expect(screen.queryByText(reply.replyTo!.fallbackBody!)).not.toBeInTheDocument()
    expect(screen.queryByText('Spammer')).not.toBeInTheDocument()
    expect(screen.getByText(reply.body)).toBeInTheDocument()
    expect(context(tombstone)).toBeUndefined()
    expect(tombstone).toMatchObject({ id: 'spam', body: 'Resident spam body', isRetracted: true, isModerated: true })
  })

  it.each([
    { isRetracted: true, isModerated: true, moderationReason: 'Off topic' },
    { isRetracted: true, moderationReason: 'Spam' },
    { isModerated: true, moderationReason: 'Spam' },
  ])('retains reply context for messages outside the Spam policy: %j', moderation => {
    const original = createTestMessage({ id: 'original', ...moderation })
    const reply = createTestMessage({ replyTo: { id: original.id } })
    expect(buildReplyContext(reply, original, () => 'Alice', () => 'black', () => ({ avatarIdentifier: 'alice' }), (key) => key))
      .toMatchObject({ messageId: original.id })
  })

  it('uses fallback when the original message is not resolved (e.g. not yet loaded)', () => {
    const replyMessage = createTestMessage({
      id: 'reply-1',
      replyTo: {
        id: 'missing-1',
        to: 'charlie@example.com',
        fallbackBody: 'Fallback text',
      },
    })

    const result = buildReplyContext(
      replyMessage,
      undefined,
      (msg, fallbackId) => msg ? 'Found' : (fallbackId ? 'Charlie' : 'Unknown'),
      () => 'rgb(50, 50, 50)',
      (_msg, fallbackId) => ({ avatarUrl: undefined, avatarIdentifier: fallbackId || 'unknown' }),
      (key) => key
    )

    expect(result).toEqual({
      senderName: 'Charlie',
      senderColor: 'rgb(50, 50, 50)',
      body: 'Fallback text',
      messageId: 'missing-1',
      avatarUrl: undefined,
      avatarIdentifier: 'charlie@example.com',
    })
  })

  it('uses the original message id (not the referenced stanza-id) for scroll targeting', () => {
    // When a reply references a message by its stanza-id (from MAM) but the DOM
    // keys rows by the client-generated message.id, the reply chip must scroll to
    // originalMessage.id. Resolution across id/stanza-id now happens upstream
    // (useReferencedMessage); buildReplyContext just prefers the resolved id.
    const originalMessage = createTestMessage({
      id: 'client-uuid-123',           // The client-generated ID used in DOM
      stanzaId: 'mam-stanza-id-456',   // The server-assigned stanza-id from MAM
      body: 'Original body',
      from: 'bob@example.com',
    })
    const replyMessage = createTestMessage({
      id: 'reply-1',
      // Reply references the message by stanza-id (common when original came from MAM)
      replyTo: { id: 'mam-stanza-id-456', to: 'bob@example.com' },
    })

    const result = buildReplyContext(
      replyMessage,
      originalMessage,
      (msg) => msg ? 'Bob' : 'Unknown',
      () => 'rgb(100, 100, 100)',
      () => ({ avatarUrl: 'http://example.com/bob.jpg', avatarIdentifier: 'bob@example.com' }),
      (key) => key
    )

    // The messageId should be the client-generated ID (used in DOM),
    // not the stanza-id that was in replyTo.id
    expect(result).toEqual({
      senderName: 'Bob',
      senderColor: 'rgb(100, 100, 100)',
      body: 'Original body',
      messageId: 'client-uuid-123',  // NOT 'mam-stanza-id-456'
      avatarUrl: 'http://example.com/bob.jpg',
      avatarIdentifier: 'bob@example.com',
    })
  })
})

describe('Own messages', () => {
  it('distinguishes lost acknowledgements from refusals and clears retry on archive confirmation', () => {
    const props = createDefaultProps({ onRetry: vi.fn() })
    const row = (condition?: string) => <MessageBubble {...props} message={createTestMessage({
      isOutgoing: true, deliveryError: condition ? { condition, type: 'wait' } : undefined,
      stanzaId: condition ? undefined : 'archive-id',
    })} />
    const { rerender } = render(row('unconfirmed-delivery'))
    expect(screen.getByText('chat.deliveryUnconfirmed')).toBeTruthy()
    expect(screen.queryByText('chat.deliveryFailed')).toBeNull()
    expect(screen.getByRole('button', { name: 'chat.retry' })).toBeTruthy()
    rerender(row())
    expect(screen.queryByText('chat.deliveryUnconfirmed')).toBeNull()
    expect(screen.queryByText('chat.retry')).toBeNull()
    rerender(row('service-unavailable'))
    expect(screen.getByText('chat.deliveryFailed')).toBeTruthy()
  })

  // Own and incoming rows share one flat layout: the own name colour carries the
  // distinction, with no tinted surface or hug-width content box.
  it('lays out an outgoing row like an incoming one', () => {
    const own = render(<MessageBubble {...createDefaultProps({ message: createTestMessage({ isOutgoing: true }) })} />)
    const ownChrome = own.container.querySelector('[data-msg-chrome]')!
    const incoming = render(<MessageBubble {...createDefaultProps({ message: createTestMessage({ id: 'msg-2', isOutgoing: false }) })} />)
    const incomingChrome = incoming.container.querySelector('[data-msg-chrome]')!
    expect(ownChrome.className).toBe(incomingChrome.className)
    expect(ownChrome).toHaveClass('w-full')
    expect(ownChrome.hasAttribute('data-msg-own')).toBe(false)
  })
})

describe('Hover toolbar anchoring', () => {
  // Row padding cannot own the toolbar's vertical anchor, and the content box is
  // not the row: both edges belong to the full message row.
  it('anchors the toolbar to the full message row outside the content column', () => {
    const props = createDefaultProps({ message: createTestMessage({ isOutgoing: true }) })
    const { container } = render(<MessageBubble {...props} />)

    const toolbar = container.querySelector('[data-message-toolbar]')!
    const row = toolbar.parentElement!
    expect(row).toBe(container.firstChild)
    expect(row).toHaveClass('relative')
    expect(toolbar.closest('[data-msg-chrome]')).toBeNull()
  })
})

describe('Density spacing', () => {
  it('marks group-start rows with the density spacing class', () => {
    const groupStartProps = createDefaultProps({ showAvatar: true })
    const { container: groupStartContainer } = render(<MessageBubble {...groupStartProps} />)
    const outerRow = groupStartContainer.firstChild as HTMLElement
    expect(outerRow.className).toContain('message-group-start')

    const continuationProps = createDefaultProps({ showAvatar: false })
    const { container: continuationContainer } = render(<MessageBubble {...continuationProps} />)
    const continuationRow = continuationContainer.firstChild as HTMLElement
    expect(continuationRow.className).not.toContain('message-group-start')
  })
})

describe('Density avatar size', () => {
  beforeEach(() => {
    settings.densityMode = 'comfortable'
  })

  it('renders a compact (sm) message avatar when density is compact', () => {
    settings.densityMode = 'compact'
    render(<MessageBubble {...createDefaultProps({ showAvatar: true })} />)
    const avatar = screen.getByTestId('avatar')
    expect(avatar.getAttribute('data-size')).toBe('sm')
  })

  it('keeps the md avatar in comfortable density', () => {
    settings.densityMode = 'comfortable'
    render(<MessageBubble {...createDefaultProps({ showAvatar: true })} />)
    const avatar = screen.getByTestId('avatar')
    expect(avatar.getAttribute('data-size')).toBe('md')
  })

  it('narrows the avatar column to w-8 in compact density with 24h time format', () => {
    settings.densityMode = 'compact'
    const { container } = render(<MessageBubble {...createDefaultProps({ showAvatar: true, timeFormat: '24h' })} />)
    const col = container.querySelector('.flex-shrink-0') as HTMLElement
    expect(col.className).toContain('w-8')
  })

  it('narrows the avatar column to w-10 in compact density with 12h time format', () => {
    settings.densityMode = 'compact'
    const { container } = render(<MessageBubble {...createDefaultProps({ showAvatar: true, timeFormat: '12h' })} />)
    const col = container.querySelector('.flex-shrink-0') as HTMLElement
    expect(col.className).toContain('w-10')
  })

  it('uses w-10 column in comfortable density with 24h time format', () => {
    settings.densityMode = 'comfortable'
    const { container } = render(<MessageBubble {...createDefaultProps({ showAvatar: true, timeFormat: '24h' })} />)
    const col = container.querySelector('.flex-shrink-0') as HTMLElement
    expect(col.className).toContain('w-10')
  })

  it('uses w-12 column in comfortable density with 12h time format', () => {
    settings.densityMode = 'comfortable'
    const { container } = render(<MessageBubble {...createDefaultProps({ showAvatar: true, timeFormat: '12h' })} />)
    const col = container.querySelector('.flex-shrink-0') as HTMLElement
    expect(col.className).toContain('w-12')
  })
})

// FLM-245 F4/F8: measure actual memoized bubbles/toolbar consumers, not a modeled subscription.
it('FLM-245 updates only old/new held rows and preserves the toolbar handler identities', () => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query.includes('hover: hover'), media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  })))
  const toolbar = MessageToolbar as unknown as { type: (props: MessageToolbarProps) => ReactNode }
  const renders = vi.spyOn(toolbar, 'type')
  const props = ['a', 'b', 'c'].map(id => createDefaultProps({ message: createTestMessage({ id: `held-${id}`, body: `Message ${id}` }) }))
  function Rows() {
    const scrollRef = useRef<HTMLDivElement>(null)
    const interaction = useMessageInteractionHold({ scrollRef, conversationId: 'alice@example.com', enabled: true, begin: () => true, release: () => {} })
    return <MessageInteractionContext.Provider value={interaction.context}>
      <div ref={scrollRef} data-held={interaction.heldMessageId ?? ''}>
        {props.map(p => <div key={p.message.id} data-testid={p.message.id} data-message-row-id={messageRowId(p.message)!}><MessageBubble {...p} /></div>)}
      </div>
    </MessageInteractionContext.Provider>
  }
  try {
    render(<Rows />)
    const initial = props.map(p => renders.mock.calls.find(([value]) => value.myReactions === p.myReactions)![0])
    renders.mockClear()
    fireEvent.mouseMove(document.body, { clientX: 0, clientY: 0 })
    fireEvent.mouseDown(screen.getByTestId('held-a'), { button: 0, buttons: 1, clientX: 100, clientY: 200 })
    expect(screen.getByTestId('held-a').parentElement).toHaveAttribute('data-held', 'held-a')
    const count = (p: MessageBubbleProps) => renders.mock.calls.filter(([value]) => value.myReactions === p.myReactions).length
    const firstCounts = props.map(count)
    expect(firstCounts).toEqual([1, 0, 0])
    const current = renders.mock.calls.at(-1)![0]
    expect(current.onReply).toBe(initial[0].onReply)
    expect(current.onEdit).toBe(initial[0].onEdit)
    expect(current.onDelete).toBe(initial[0].onDelete)
    renders.mockClear()
    fireEvent.mouseUp(screen.getByTestId('held-a'), { button: 0, buttons: 0 })
    fireEvent.mouseDown(screen.getByTestId('held-b'), { button: 0, buttons: 1, clientX: 120, clientY: 250 })
    const secondCounts = props.map(count)
    expect(secondCounts).toEqual([1, 1, 0])
    console.info('FLM-245 actual row renders', JSON.stringify({ firstCounts, secondCounts }))
  } finally { renders.mockRestore(); vi.unstubAllGlobals() }
})

// Source: review FLM-404 R6/R3 — a wrap choice follows its own row through archive backfill and is
// never handed to a look-alike twin that mounts while the original is unmounted.
describe('MessageBubble wrap choice and archive backfill', () => {
  const codeBody = '```\nlong line of code\n```'
  const twinBase = { id: 'dup', type: 'chat' as const, conversationId: 'alice@example.com', body: codeBody }

  beforeEach(() => useWrappedCodeBlocksStore.getState().clear())

  it('keeps the choice when the mounted row gains an archive id, and does not give it to a twin', () => {
    const original = createTestMessage(twinBase)
    const { container, rerender, unmount } = render(<MessageBubble {...createDefaultProps({ message: original })} />)
    fireEvent.click(screen.getByTitle('chat.wrapLines'))
    expect(container.querySelector('pre')?.className).toContain('whitespace-pre-wrap')
    // backfill supplies the archive id to the same mounted row: the choice follows
    rerender(<MessageBubble {...createDefaultProps({ message: { ...original, stanzaId: 'archive-A' } })} />)
    expect(container.querySelector('pre')?.className).toContain('whitespace-pre-wrap')
    unmount()
    // the original is virtualized out; an archive-only twin mounts first and must not inherit it
    const twin = render(<MessageBubble {...createDefaultProps({ message: createTestMessage({ ...twinBase, stanzaId: 'archive-B' }) })} />)
    expect(twin.container.querySelector('pre')?.className).not.toContain('whitespace-pre-wrap')
    twin.unmount()
    // the enriched original returns and still has its choice
    const back = render(<MessageBubble {...createDefaultProps({ message: { ...original, stanzaId: 'archive-A' } })} />)
    expect(back.container.querySelector('pre')?.className).toContain('whitespace-pre-wrap')
  })
})
