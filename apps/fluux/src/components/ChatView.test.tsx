/**
 * @vitest-environment jsdom
 *
 * Pinned to jsdom: this file checks inline color/gradient styles whose serialization
 * differs between DOM environments (jsdom normalizes #hex to rgb(); happy-dom, the
 * default env, keeps the literal). These assertions/snapshots only hold under jsdom.
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Asserts the non-virtualized message list (still shipping until the old path is removed);
// the virtualized render is covered by MessageList.virtualized.test.tsx + unit tests.
vi.mock('@/utils/featureFlags', () => ({ isFeatureEnabled: () => false }))
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { useConversationFileDropStore } from '@/stores/conversationFileDropStore'
import { useContactSecurityRequestStore } from '@/stores/contactSecurityRequestStore'
import { useToastStore } from '@/stores/toastStore'
import type { ConversationEncryptionState } from '@/hooks/useConversationEncryptionState'
import { ChatView } from './ChatView'
import { messageRowId } from './conversation/messageRowIdentity'
import { E2EEPluginError, type Message, type Contact, type Conversation, type FileAttachment, type PeerIdentityGroup } from '@fluux/sdk'
import type { MessageListProps } from './conversation/MessageList'

// Observe the real list boundary without replacing its rendering or row identity.
const mockListProps = vi.fn<(props: MessageListProps<Message>) => void>()
vi.mock('./conversation/MessageList', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./conversation/MessageList')>()
  return { ...actual, MessageList: (props: MessageListProps<Message>) => {
    mockListProps(props)
    return <actual.MessageList {...props} />
  } }
})

vi.mock('./EmojiPicker', () => ({ EmojiPicker: () => <div data-testid="emoji-picker" /> }))

// Helper to create test messages
const createMessage = (overrides: Partial<Message> = {}): Message => ({
  stanzaId: undefined, originId: undefined,
  type: 'chat',
  id: `msg-${Math.random().toString(36).slice(2)}`,
  conversationId: 'alice@example.com',
  from: 'alice@example.com',
  body: 'Hello there!',
  timestamp: new Date('2024-01-15T10:00:00Z'),
  isOutgoing: false,
  ...overrides,
})

// Helper to create test contact
const createContact = (overrides: Partial<Contact> = {}): Contact => ({
  jid: 'alice@example.com',
  name: 'Alice Smith',
  presence: 'online',
  subscription: 'both',
  ...overrides,
})

// Mock state
let mockActiveConversation: Conversation | null = null
let mockScope: string | null = null
let mockActiveMessages: Message[] = []
let mockTypingUsers: string[] = []
let mockContacts: Contact[] = []
const mockClearSelection = vi.fn()
let mockSupportsMAM = true
let mockActiveMAMState: { hasQueried: boolean; isLoading: boolean; isComplete?: boolean } = { hasQueried: true, isLoading: false }

// Mock functions
let mockHoveredMessageId: string | null = null
const mockMessageHover = vi.fn()
const mockMessageMouseMove = vi.fn()
const mockSendMessage = vi.fn()
let mockSentText = 'test message'
const mockUploadFile = vi.fn()
let mockDropOptions: { onFileDrop: (file: File) => void }
const mockSendReaction = vi.fn().mockResolvedValue(undefined)
const mockHaptic = vi.fn()
vi.mock('@/platform/ios/haptics', () => ({ iosHaptic: (...args: unknown[]) => mockHaptic(...args) }))
const mockSendCorrection = vi.fn()
const mockRetractMessage = vi.fn()
const mockFetchHistory = vi.fn()
const mockClearFirstNewMessageId = vi.fn()
const mockAdvanceReadPointer = vi.fn()
const mockClient = { e2ee: null }
const mockClearAnimation = vi.fn()
const mockProcessMessageForLinkPreview = vi.fn().mockResolvedValue(undefined)

// Mutable encryption state — set per test
let mockEncryptionState: ConversationEncryptionState | { kind: string; protocolId?: string; displayName?: string; fingerprint?: string; trust?: string; listError?: { retry: () => void } } = { kind: 'disabled' }

// Mock SDK hooks
vi.mock('@fluux/sdk', async (importOriginal) => ({
  // FLM-256: draft recovery keys by stable store identity, not per-render action wrappers.
  chatStore: { subscribe: () => () => {}, getState: () => ({ activeConversationId: mockActiveConversation?.id ?? null, conversations: new Map(), messages: new Map() }) },
  // The list resolves row handles through the SDK's own lookup; keep the real one.
  E2EEPluginError: (await importOriginal<typeof import('@fluux/sdk')>()).E2EEPluginError,
  E2EEEncryptionRequiredError: (await importOriginal<typeof import('@fluux/sdk')>()).E2EEEncryptionRequiredError,
  isE2EEPluginError: (await importOriginal<typeof import('@fluux/sdk')>()).isE2EEPluginError,
  findMessageRowIndex: (await importOriginal<typeof import('@fluux/sdk')>()).findMessageRowIndex,
  connectionSelectors: (await importOriginal<typeof import('@fluux/sdk')>()).connectionSelectors,
  // Saving a message uses the SDK's own identity and builder; keep the real ones.
  buildSavedMessage: (await importOriginal<typeof import('@fluux/sdk')>()).buildSavedMessage,
  // The header's Saved count reads the real saved store.
  useSavedCountInConversation: (await importOriginal<typeof import('@fluux/sdk')>()).useSavedCountInConversation,
  canSaveMessage: (await importOriginal<typeof import('@fluux/sdk')>()).canSaveMessage,
  findSavedEntry: (await importOriginal<typeof import('@fluux/sdk')>()).findSavedEntry,
  savedStore: (await importOriginal<typeof import('@fluux/sdk')>()).savedStore,
  findRoomMessageLink: (await importOriginal<typeof import('@fluux/sdk')>()).findRoomMessageLink,
  forwardedCopyQuoteRange: (await importOriginal<typeof import('@fluux/sdk')>()).forwardedCopyQuoteRange,
  // How a row reads a forward back, and whether a quoted message was encrypted.
  editableForward: (await importOriginal<typeof import('@fluux/sdk')>()).editableForward,
  forwardFallbackRange: (await importOriginal<typeof import('@fluux/sdk')>()).forwardFallbackRange,
  forwardQuoteText: (await importOriginal<typeof import('@fluux/sdk')>()).forwardQuoteText,
  isReadableSource: (await importOriginal<typeof import('@fluux/sdk')>()).isReadableSource,
  withoutForwardFallback: (await importOriginal<typeof import('@fluux/sdk')>()).withoutForwardFallback,
  isEncryptedSource: (await importOriginal<typeof import('@fluux/sdk')>()).isEncryptedSource,
  chatArchivePair: (await importOriginal<typeof import('@fluux/sdk')>()).chatArchivePair,
  messageRowRef: (await importOriginal<typeof import('@fluux/sdk')>()).messageRowRef,
  getBareJid: (jid: string) => jid.split('/')[0],
  getLocalPart: (jid: string) => jid.split('@')[0],
  useReferencedMessage: () => undefined,
  // Contact actions of the header's menu; these render tests never open it.
  useRosterActions: () => ({ addContact: vi.fn(), removeContact: vi.fn(), renameContact: vi.fn() }),
  useBlocking: () => ({ blockJid: vi.fn(), unblockJid: vi.fn() }),
  // Viewport-evidence generation plumbing. A fixed
  // scope + generation is enough for these render tests — none of them
  // exercise the SDK's real activation path, so the generation never moves.
  getStorageScopeJid: () => mockScope,
  currentViewportGeneration: () => 1,
  reportViewport: vi.fn(),
  useChat: () => ({
    activeConversation: mockActiveConversation,
    activeMessages: mockActiveMessages,
    activeTypingUsers: mockTypingUsers,
    sendMessage: mockSendMessage,
    sendReaction: mockSendReaction,
    sendCorrection: mockSendCorrection,
    retractMessage: mockRetractMessage,
    activeAnimation: null,
    sendEasterEgg: vi.fn(),
    clearAnimation: mockClearAnimation,
    clearFirstNewMessageId: mockClearFirstNewMessageId,
    supportsMAM: mockSupportsMAM,
    activeHistoryState: mockActiveMAMState,
    fetchHistory: mockFetchHistory,
    fetchOlderHistory: vi.fn(),
    // Draft management
    getDraft: vi.fn(() => ''),
    setDraft: vi.fn(),
    clearDraft: vi.fn(),
    // Chat state
    sendChatState: vi.fn(),
    // Archive
    isArchived: vi.fn(() => false),
    unarchiveConversation: vi.fn(),
  }),
  useChatActive: () => ({
    activeConversation: mockActiveConversation,
    activeConversationId: mockActiveConversation?.id ?? null,
    activeMessages: mockActiveMessages,
    activeTypingUsers: mockTypingUsers,
    sendMessage: mockSendMessage,
    sendReaction: mockSendReaction,
    sendCorrection: mockSendCorrection,
    retractMessage: mockRetractMessage,
    activeAnimation: null,
    sendEasterEgg: vi.fn(),
    clearAnimation: mockClearAnimation,
    clearFirstNewMessageId: mockClearFirstNewMessageId,
    resyncDividerToReadPointer: vi.fn(),
    advanceReadPointer: mockAdvanceReadPointer,
    firstNewMessageRow: undefined,
    readPointerId: undefined,
    supportsMAM: mockSupportsMAM,
    activeHistoryState: mockActiveMAMState,
    fetchHistory: mockFetchHistory,
    fetchOlderHistory: vi.fn(),
    getDraft: vi.fn(() => ''),
    setDraft: vi.fn(),
    clearDraft: vi.fn(),
    sendChatState: vi.fn(),
    isArchived: vi.fn(() => false),
    unarchiveConversation: vi.fn(),
    setActiveConversation: vi.fn(),
    addConversation: vi.fn(),
    deleteConversation: vi.fn(),
    markAsRead: vi.fn(),
    archiveConversation: vi.fn(),
  }),
  useRoster: () => ({
    contacts: mockContacts,
  }),
  useContactIdentities: () => {
    const map = new Map()
    mockContacts.forEach((c: Contact) => map.set(c.jid, { jid: c.jid, name: c.name, avatar: c.avatar, colorLight: c.colorLight, colorDark: c.colorDark }))
    return map
  },
  useConnection: () => ({
    jid: 'me@example.com/resource',
    ownAvatar: null,
    ownNickname: 'Me',
    isConnected: true,
  }),
  usePresence: () => ({
    presenceStatus: 'online',
    statusMessage: null,
    isAutoAway: false,
    setPresence: vi.fn(),
  }),
  createMessageLookup: (messages: Message[]) => {
    const map = new Map<string, Message>()
    messages.forEach(m => {
      map.set(m.id, m)
      if (m.stanzaId) map.set(m.stanzaId, m)
    })
    return map
  },
  getMyReactions: () => [],
  useXMPP: () => ({
    client: { profile: { fetchProfileDetails: vi.fn().mockResolvedValue(null) } },
    sendRawXml: vi.fn(),
    onStanza: vi.fn(() => vi.fn()),
    on: vi.fn(() => vi.fn()),
    setPresence: vi.fn(),
    xml: vi.fn(),
    isConnected: () => false,
    getJid: () => null,
  }),
  // Consumed by useConversationEncryptionState. Returning a client
  // without an e2ee manager puts the hook into the `disabled` branch,
  // so the EncryptionChip renders nothing and these tests stay
  // unaffected by E2EE UX changes.
  useXMPPContext: () => ({
    client: mockClient,
  }),
  // Used by auroraSenderColor (imported by ChatMessageBubble)
  generateConsistentColorHexSync: () => '#4a90d9',
  splitNickForDisplay: (nick: string) => ({ leading: '', core: nick, trailing: '', hasHiddenChars: false }),
}))

// Mock React store hooks (from @fluux/sdk/react)
vi.mock('@fluux/sdk/react', () => ({
  usePinnedStore: (select: (s: { pins: unknown[] }) => unknown) => select({ pins: [] }),
  useSavedStore: (selector: (state: { entries: Record<string, never> }) => unknown) => selector({ entries: {} }),
  useChatStore: (selector: (state: {
    activeConversationId: null
    interiorPlacementVersions: Map<string, number>
  }) => unknown) => selector({
    activeConversationId: null,
    interiorPlacementVersions: new Map(),
  }),
  useConnectionStore: (selector: (state: { jid: string; ownAvatar: null; ownNickname: string; status: string; serverInfo: null }) => unknown) => {
    return selector({
      jid: 'me@example.com/resource',
      ownAvatar: null,
      ownNickname: 'Me',
      status: 'online',
      serverInfo: null,
    })
  },
  useRosterStore: (selector: (state: { contacts: Map<string, Contact> }) => unknown) => {
    const contactsMap = new Map<string, Contact>()
    mockContacts.forEach((c: Contact) => contactsMap.set(c.jid, c))
    return selector({ contacts: contactsMap })
  },
  useBlockingStore: (selector: (state: { blockedJids: Set<string> }) => unknown) => selector({ blockedJids: new Set() }),
  useContactTime: () => null, useLastActivity: vi.fn(),
}))

// Mock app hooks
vi.mock('@/hooks', () => ({
  useClickOutside: () => {},
  useAnchoredMenu: () => ({
    triggerRef: { current: null },
    menuRef: { current: null },
    position: { x: 0, y: 0 },
  }),
  useWindowDrag: () => ({ dragRegionProps: {} }),
  useFileUpload: () => ({
    uploadFile: mockUploadFile,
    isUploading: false,
    progress: 0,
    isSupported: true,
  }),
  useLinkPreview: () => ({
    processMessageForLinkPreview: mockProcessMessageForLinkPreview,
  }),
  useTypeToFocus: () => {},
  useMessageCopy: () => ({ handleCopy: vi.fn() }),
  useMessageRangeSelection: vi.fn(() => ({
    copySelectedIds: new Set<string>(),
    selectionCount: 0,
    isSelecting: false,
    selectAll: vi.fn(),
    extendTo: vi.fn(),
    clearSelection: vi.fn(),
    copySelected: vi.fn(),
  })),
  useMode: () => ({ resolvedMode: 'dark', isDark: true }),
  useTimeFormat: () => ({ formatTime: () => '14:30', timeFormat: '24h', effectiveTimeFormat: '24h' }),
  useMessageSelection: () => ({
    selectedMessageId: null,
    setSelectedMessageId: vi.fn(),
    hasKeyboardSelection: false,
    showToolbarForSelection: false,
    handleKeyDown: vi.fn(),
    clearSelection: mockClearSelection,
    shouldIgnoreMouseEvent: vi.fn(() => false),
    handleMouseEnterMessage: vi.fn(),
    handleMouseMove: mockMessageMouseMove,
    lastMousePosRef: { current: null },
    keyboardCooldownRef: { current: 0 },
  }),
  useMessageHoverState: () => ({
    hoveredMessageId: mockHoveredMessageId,
    handleMessageHover: mockMessageHover,
    handleMessageLeave: vi.fn(),
  }),
  useTauriFileDrop: () => ({
    isDragging: false,
    isTauri: false,
    resetDragging: vi.fn(),
  }),
  useDragAndDrop: (options: typeof mockDropOptions) => {
    mockDropOptions = options
    return {
      isDragging: false,
      dragHandlers: {
        onDragEnter: vi.fn(),
        onDragLeave: vi.fn(),
        onDragOver: vi.fn(),
        onDrop: vi.fn(),
      },
    }
  },
  useMessageCopyFormatter: () => {},
  useConversationDraft: () => {
    const [text, setText] = React.useState('')
    return [text, setText]
  },
}))

// Mock utils
vi.mock('@/utils/statusText', () => ({
  getTranslatedStatusText: () => 'Online',
}))

vi.mock('@/utils/presence', () => ({
  getTranslatedShowText: () => 'Online',
}))

vi.mock('@/utils/dateFormat', () => ({
  formatDateHeader: () => 'Today',
}))

vi.mock('@/utils/messageStyles', () => ({
  renderStyledMessage: (body: string) => body,
}))

vi.mock('@/utils/messageUtils', () => ({
  findLastEditableMessage: (messages: Message[]) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].isOutgoing && !messages[i].retractedAt) {
        return messages[i]
      }
    }
    return null
  },
}))

// Mock i18next with basic interpolation support
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      // Map of translation keys to their English values
      const translations: Record<string, string> = {
        'chat.typing.one': '{{name}} is typing...',
        'chat.typing.two': '{{name1}} and {{name2}} are typing...',
        'chat.typing.three': '{{name1}}, {{name2}}, and {{name3}} are typing...',
        'chat.typing.many': '{{name1}}, {{name2}}, and {{count}} others are typing...',
        'chat.loadingMessages': 'Loading messages...',
        'conversations.backToConversations': 'Back to conversations',
      }
      let result = translations[key] || opts?.defaultValue as string || key
      // Simple interpolation
      if (opts) {
        Object.entries(opts).forEach(([k, v]) => {
          if (k !== 'defaultValue') {
            result = result.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v))
          }
        })
      }
      return result
    },
    i18n: { language: 'en' },
  }),
}))

// Mock date-fns
vi.mock('date-fns', () => ({
  format: () => '10:00',
}))

// Mock lucide-react icons
vi.mock('lucide-react', async (importOriginal) => {
  const { Pin, PinOff, X } = await importOriginal<typeof import('lucide-react')>()
  return {
    Pin,
    PinOff,
    X,
    Hash: () => <span data-testid="icon-hash">Hash</span>,
    ArrowLeft: () => <span data-testid="icon-back">Back</span>,
    SmilePlus: () => <span data-testid="icon-emoji">Emoji</span>,
    Pencil: () => <span data-testid="icon-edit">Edit</span>,
    Forward: () => <span data-testid="icon-forward">Forward</span>,
    MoreHorizontal: () => <span data-testid="icon-more">More</span>,
    Reply: () => <span data-testid="icon-reply">Reply</span>,
    Copy: () => <span data-testid="icon-copy">Copy</span>,
    Upload: () => <span data-testid="icon-upload">Upload</span>,
    Trash2: () => <span data-testid="icon-trash">Trash</span>,
    Loader2: () => <span data-testid="icon-loader">Loading</span>,
    ChevronUp: () => <span data-testid="icon-chevron-up">Up</span>,
    ChevronDown: () => <span data-testid="icon-chevron-down">Down</span>,
    ChevronRight: () => <span data-testid="icon-chevron-right" aria-hidden="true">Right</span>,
    Lock: () => <span data-testid="icon-lock">Lock</span>,
    Shield: () => <span data-testid="icon-shield">Shield</span>,
    ShieldCheck: () => <span data-testid="icon-shield-check">ShieldCheck</span>,
    ShieldAlert: () => <span data-testid="icon-shield-alert">ShieldAlert</span>,
    ShieldOff: () => <span data-testid="icon-shield-off">ShieldOff</span>,
    ShieldX: () => <span data-testid="icon-shield-x">ShieldX</span>,
    AlertTriangle: () => <span data-testid="icon-alert-triangle">AlertTriangle</span>,
    CalendarDays: () => <span data-testid="icon-calendar">Calendar</span>,
    Archive: () => <span data-testid="icon-archive">Archive</span>,
    ArchiveRestore: () => <span data-testid="icon-archive-restore">Unarchive</span>,
    User: () => <span data-testid="icon-user">User</span>,
    UserPlus: () => <span data-testid="icon-user-plus">UserPlus</span>,
    Ban: () => <span data-testid="icon-ban">Ban</span>,
    MoreVertical: () => <span data-testid="icon-more-vertical">More</span>,
    MessageCircle: () => <span data-testid="icon-message-circle">MessageCircle</span>,
  }
})

// Create hoisted mock for MessageComposer (React 19: ref is a regular prop)
const { MockMessageComposer, mockComposerCallbacks } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react')
  const mockComposerCallbacks = vi.fn()
  return {
    mockComposerCallbacks,
    MockMessageComposer: function MockMessageComposer(
      { placeholder, onSend, editingMessage, pendingAttachment, onRemovePendingAttachment, onEncryptionClick, onComposingChange, onCancelEdit, replyingTo, replyQuoteHidden, encryptionStatusInHeader }: {
        encryptionStatusInHeader?: boolean
        onCancelEdit?: () => void
        replyingTo?: { body: string } | null
        replyQuoteHidden?: boolean
        onEncryptionClick?: () => void
        onComposingChange?: (active: boolean) => void
        placeholder: string
        onSend: (text: string) => void
        editingMessage?: { id: string; rowId?: string } | null
        pendingAttachment?: { file: File } | null
        onRemovePendingAttachment?: () => void
      },
    ) {
      mockComposerCallbacks({ onEncryptionClick, onComposingChange, onCancelEdit, replyingTo, encryptionStatusInHeader })
      return React.createElement('div', { 'data-testid': 'message-composer', 'data-edit-id': editingMessage?.id, 'data-edit-row-id': editingMessage?.rowId },
        replyQuoteHidden && React.createElement('span', null, 'chat.replyQuoteHiddenEncrypted'),
        pendingAttachment && React.createElement('div', { 'data-testid': 'pending-attachment' },
          pendingAttachment.file.name,
          React.createElement('button', { type: 'button', onClick: onRemovePendingAttachment }, 'Remove attachment'),
        ),
        React.createElement('textarea', {
          'data-testid': 'message-input',
          placeholder,
          onChange: () => {},
        }),
        React.createElement('button', {
          type: 'button',
          'data-testid': 'send-button',
          onClick: () => onSend(mockSentText),
        }, 'Send')
      )
    },
  }
})

// Mock sub-components
vi.mock('./easter-eggs/EasterEggAnimation', () => ({
  EasterEggAnimation: () => null,
}))

vi.mock('./MessageComposer', () => ({
  MessageComposer: MockMessageComposer,
}))

vi.mock('./LinkPreviewCard', () => ({
  LinkPreviewCard: () => <div data-testid="link-preview">Link Preview</div>,
}))

vi.mock('./MessageAttachments', () => ({
  MessageAttachments: () => <div data-testid="message-attachments">Attachments</div>,
}))

vi.mock('./Avatar', () => ({
  Avatar: ({ name }: { name: string }) => <div data-testid="avatar">{name}</div>,
  getConsistentTextColor: () => '#000000',
}))

vi.mock('@/hooks/useConversationEncryptionState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useConversationEncryptionState')>()),
  useConversationEncryptionState: () => mockEncryptionState,
}))

describe('ChatView', () => {
  beforeEach(() => {
    // Reset mock state
    mockActiveConversation = null
    mockHoveredMessageId = null
    mockActiveMessages = []
    mockTypingUsers = []
    mockContacts = []
    mockSupportsMAM = true
    mockActiveMAMState = { hasQueried: true, isLoading: false }
    mockEncryptionState = { kind: 'disabled' }

    // Reset mock functions
    vi.clearAllMocks()
    mockUploadFile.mockReset()
  })

  // The header shows the checking status of a direct chat; the composer must not show it a second time.
  it('shows the encryption check once, in the header', () => {
    mockActiveConversation = { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }
    mockEncryptionState = { kind: 'checking' }
    render(<ChatView />)
    expect(screen.getAllByRole('status', { name: 'chat.encryption.checking' })).toHaveLength(1)
    expect(mockComposerCallbacks.mock.calls.at(-1)![0].encryptionStatusInHeader).toBe(true)
  })

  // Source: the callback-stabilization audit. This owns callback identities and
  // current-conversation routing; browser proof owns the list render count.
  it('retains list and encryption callbacks through ten composing flips and refreshes the conversation', async () => {
    mockActiveConversation = { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }
    mockActiveMessages = [createMessage({ id: 'message', stanzaId: 'archive-one' })]
    mockEncryptionState = { kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', fingerprint: 'AAAA', trust: 'tofu', canVerify: true }
    const { container, rerender } = render(<ChatView />)
    const listProps = () => mockListProps.mock.calls.at(-1)![0]
    const composerCallbacks = () => mockComposerCallbacks.mock.calls.at(-1)![0] as {
      onEncryptionClick?: () => void
      onComposingChange: (active: boolean) => void
    }
    const initial = listProps()
    const initialEncryptionClick = composerCallbacks().onEncryptionClick
    expect(initialEncryptionClick).toBeTypeOf('function')
    for (let flip = 0; flip < 10; flip++) {
      const composing = flip % 2 === 0
      act(() => composerCallbacks().onComposingChange(composing))
      expect(container.querySelector('.composer-active') !== null).toBe(composing)
      expect(listProps().readMarkers?.onClear).toBe(initial.readMarkers?.onClear)
      expect(listProps().readMarkers?.onSeen).toBe(initial.readMarkers?.onSeen)
      expect(composerCallbacks().onEncryptionClick).toBe(initialEncryptionClick)
    }
    const rowId = messageRowId(mockActiveMessages[0])!
    act(() => {
      listProps().readMarkers?.onClear?.()
      listProps().readMarkers?.onSeen?.(rowId)
    })
    expect(mockClearFirstNewMessageId).toHaveBeenLastCalledWith('alice@example.com')
    expect(mockAdvanceReadPointer).toHaveBeenLastCalledWith('alice@example.com', expect.objectContaining({ id: 'message', stanzaId: 'archive-one' }))

    await act(async () => composerCallbacks().onEncryptionClick?.())
    expect(screen.getByText('AAAA')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))

    mockActiveConversation = { id: 'bob@example.com', name: 'Bob', type: 'chat', unreadCount: 0 }
    mockEncryptionState = { kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', fingerprint: 'BBBB', trust: 'tofu', canVerify: true }
    rerender(<ChatView />)
    expect(listProps().readMarkers?.onClear).not.toBe(initial.readMarkers?.onClear)
    expect(listProps().readMarkers?.onSeen).not.toBe(initial.readMarkers?.onSeen)
    expect(composerCallbacks().onEncryptionClick).not.toBe(initialEncryptionClick)
    act(() => {
      listProps().readMarkers?.onClear?.()
      listProps().readMarkers?.onSeen?.(rowId)
    })
    expect(mockClearFirstNewMessageId).toHaveBeenLastCalledWith('bob@example.com')
    expect(mockAdvanceReadPointer).toHaveBeenLastCalledWith('bob@example.com', expect.objectContaining({ id: 'message', stanzaId: 'archive-one' }))
    await act(async () => composerCallbacks().onEncryptionClick?.())
    expect(screen.getByText('BBBB')).toBeInTheDocument()
    expect(screen.queryByText('AAAA')).not.toBeInTheDocument()

    mockEncryptionState = { kind: 'disabled' }
    rerender(<ChatView />)
    expect(composerCallbacks().onEncryptionClick).toBeUndefined()
  })

  describe('OMEMO verification from the chat shield', () => {
    const device = {
      id: '88394539', fingerprint: '7c92e1a3cbbe04ac8340a82dc0dcf21105d951d2e596fce43f986325795d4a1b',
      trust: 'tofu' as const, usedForEncryption: true, allowedDecisions: ['verified' as const],
    }
    const chat = { id: 'alice@example.com', name: 'Alice', type: 'chat' as const, unreadCount: 0 }
    const encryption = (inUse: boolean): ConversationEncryptionState => ({
      kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO', fingerprint: device.fingerprint,
      trust: 'tofu', identityId: device.id, canVerify: true,
      groups: [{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse, identities: [device] }],
    })
    const openShield = () => fireEvent.click(screen.getByRole('button', { name: 'chat.verifyPeer.chipAriaLabel' }))

    it('dismisses the device comparison when leaving the chat and does not reopen it on return', () => {
      mockActiveConversation = chat
      mockEncryptionState = encryption(true)
      const { rerender } = render(<ChatView />)
      openShield()
      fireEvent.click(screen.getByRole('button', { name: /chat\.verifyPeer\.omemoTitle$/ }))
      expect(screen.getByRole('heading', { name: 'chat.verifyPeer.omemoTitle' })).toBeVisible()

      mockActiveConversation = { ...chat, id: 'bob@example.com', name: 'Bob' }
      mockEncryptionState = { kind: 'disabled' }
      rerender(<ChatView />)
      expect(screen.queryByRole('heading', { name: 'chat.verifyPeer.omemoTitle' })).not.toBeInTheDocument()

      mockActiveConversation = chat
      mockEncryptionState = encryption(true)
      rerender(<ChatView />)
      expect(screen.queryByRole('heading', { name: 'chat.verifyPeer.omemoTitle' })).not.toBeInTheDocument()
    })

    it('does not offer chat verification if the latest group is not in use', () => {
      mockActiveConversation = chat
      mockEncryptionState = encryption(false)
      render(<ChatView />)
      openShield()
      expect(screen.getByRole('button', { name: /chat\.encryption\.disableEncryption$/ })).toBeVisible()
      expect(screen.queryByRole('button', { name: /chat\.verifyPeer\.omemoTitle$/ })).not.toBeInTheDocument()
    })
  })

  it('confirms a reaction only after the send is accepted', async () => {
    mockActiveConversation = { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }
    mockActiveMessages = [createMessage({ body: 'Accepted reaction', reactions: { '🔥': ['alice@example.com'] } })]
    let accept!: () => void
    mockSendReaction.mockReturnValueOnce(new Promise<void>(resolve => { accept = resolve }))
    render(<ChatView />)
    const row = screen.getByText('Accepted reaction').closest('[data-message-id]') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: /🔥/ }))
    expect(mockSendReaction).toHaveBeenCalledOnce()
    expect(mockHaptic).not.toHaveBeenCalled()
    accept()
    await waitFor(() => expect(mockHaptic).toHaveBeenCalledWith('selection'))
  })

  it('shows why a protected reaction was not sent (FLM-1201 part 3)', async () => {
    useToastStore.setState({ toasts: [] })
    mockActiveConversation = { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }
    mockActiveMessages = [createMessage({ body: 'Protected reaction', reactions: { '🔥': ['alice@example.com'] } })]
    mockSendReaction.mockRejectedValueOnce(new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO is not ready'))
    render(<ChatView />)
    const row = screen.getByText('Protected reaction').closest('[data-message-id]') as HTMLElement
    const reaction = within(row).getByRole('button', { name: /🔥/ })
    fireEvent.click(reaction)
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: 'chat.encryption.omemoNotReady' }),
    ]))
    expect(mockHaptic).not.toHaveBeenCalled()
    expect(within(row).getByRole('button', { name: /🔥/ })).toHaveTextContent('1')
  })

  describe('Empty state', () => {
    it('should render nothing when no active conversation', () => {
      mockActiveConversation = null

      const { container } = render(<ChatView />)

      // Should render empty or minimal content
      expect(container.textContent).toBe('')
    })
  })

  describe('With active conversation', () => {
    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
    })

    it('should render conversation header with contact name', () => {
      render(<ChatView />)

      // Contact name appears in header - use getAllByText since it may appear multiple places
      const aliceElements = screen.getAllByText('Alice Smith')
      expect(aliceElements.length).toBeGreaterThan(0)
    })

    it('should render message composer', () => {
      render(<ChatView />)

      expect(screen.getByTestId('message-composer')).toBeInTheDocument()
    })

    it('should show back button when onBack is provided', () => {
      const onBack = vi.fn()
      render(<ChatView onBack={onBack} />)

      const backButton = screen.getByLabelText('Back to conversations')
      expect(backButton).toBeInTheDocument()
    })
  })

  describe('Message rendering', () => {
    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
    })

    it('should render messages', () => {
      mockActiveMessages = [
        createMessage({ id: 'msg-1', body: 'Hello from Alice', isOutgoing: false }),
        createMessage({ id: 'msg-2', body: 'Hi Alice!', isOutgoing: true, from: 'me@example.com' }),
      ]

      render(<ChatView />)

      expect(screen.getByText('Hello from Alice')).toBeInTheDocument()
      expect(screen.getByText('Hi Alice!')).toBeInTheDocument()
    })

    it('should render /me action messages differently', () => {
      mockActiveMessages = [
        createMessage({ id: 'msg-1', body: '/me waves hello' }),
      ]

      render(<ChatView />)

      // Action message should show the action text
      expect(screen.getByText(/waves hello/)).toBeInTheDocument()
    })

    it('should show edit indicator for edited messages', () => {
      mockActiveMessages = [
        createMessage({ id: 'msg-1', body: 'Edited message', isEdited: true }),
      ]

      render(<ChatView />)

      expect(screen.getByText(/chat.edited/)).toBeInTheDocument()
    })

    it('should show retracted message placeholder', () => {
      mockActiveMessages = [
        createMessage({
          id: 'msg-1',
          body: 'Original message',
          isRetracted: true,
          retractedAt: new Date()
        }),
      ]

      render(<ChatView />)

      expect(screen.getByText(/chat.messageDeleted/)).toBeInTheDocument()
    })
  })

  describe('Typing indicator', () => {
    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
    })

    it('should show typing indicator when contact is typing', () => {
      mockTypingUsers = ['alice@example.com']
      // Need messages for the typing indicator to appear in the message area
      mockActiveMessages = [
        createMessage({ id: 'msg-1', body: 'Hello!' }),
      ]

      render(<ChatView />)

      // TypingIndicator builds text like "Alice Smith is typing..."
      expect(screen.getByText(/is typing/)).toBeInTheDocument()
    })

    it('should not show typing indicator when no one is typing', () => {
      mockTypingUsers = []

      render(<ChatView />)

      expect(screen.queryByText(/is typing/)).not.toBeInTheDocument()
    })
  })

  describe('Reply flow', () => {
    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
      mockActiveMessages = [
        createMessage({ id: 'msg-1', body: 'Hello there!' }),
        createMessage({ id: 'msg-2', body: 'Another message' }),
      ]
    })

    it('should show reply button on message hover', async () => {
      render(<ChatView />)

      // Issue #61: each rendered row owns its Reply action, including the newest.
      for (const text of ['Hello there!', 'Another message']) {
        const row = screen.getByText(text).closest('[data-message-id]') as HTMLElement
        fireEvent.mouseEnter(row)
        await waitFor(() => expect(within(row).getByTestId('icon-reply')).toBeInTheDocument())
      }
    })

    it('does not warn that an encrypted reply quote will be removed while sending is blocked (FLM-1201 part 5)', () => {
      mockEncryptionState = { kind: 'listUnavailable', retry: vi.fn() }
      mockActiveMessages = [createMessage({
        id: 'maria-notes-12', body: 'The library opens again on Tuesday.',
        securityContext: { protocolId: 'omemo:2', trust: 'verified' },
      })]
      render(<ChatView />)
      const row = screen.getByText('The library opens again on Tuesday.').closest('[data-message-id]') as HTMLElement
      fireEvent.click(within(row).getByTestId('icon-reply').closest('button')!)

      expect(mockComposerCallbacks.mock.calls.at(-1)![0].replyingTo.body).toBe('The library opens again on Tuesday.')
      expect(screen.queryByText('chat.replyQuoteHiddenEncrypted')).not.toBeInTheDocument()
    })

    // The reply's quote is sent to the contact, so the SDK writes its name from the message itself;
    // the private name you gave them in your contact list is never handed to it.
    it('replies with the message itself, never with your contact-list name', async () => {
      render(<ChatView />)
      const row = screen.getByText('Hello there!').closest('[data-message-id]') as HTMLElement
      fireEvent.click(within(row).getByTestId('icon-reply').closest('button')!)

      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })

      expect(mockSendMessage).toHaveBeenCalledOnce()
      const [to, body, options] = mockSendMessage.mock.calls[0]
      expect([to, body]).toEqual(['alice@example.com', 'test message'])
      expect(options.replyTo).toEqual({ message: expect.objectContaining({ id: 'msg-1', from: 'alice@example.com', body: 'Hello there!' }) })
      expect(JSON.stringify(mockSendMessage.mock.calls)).not.toContain('Alice Smith')
    })
  })

  describe('Edit flow', () => {
    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
    })

    it('should show edit button only on own messages', async () => {
      mockActiveMessages = [
        createMessage({ id: 'msg-1', body: 'From contact', isOutgoing: false }),
        createMessage({ id: 'msg-2', body: 'My message', isOutgoing: true, from: 'me@example.com' }),
      ]

      render(<ChatView />)

      // Hover on own message
      const ownMessage = screen.getByText('My message')
      const ownMessageContainer = ownMessage.closest('[data-message-id]')

      if (ownMessageContainer) {
        fireEvent.mouseEnter(ownMessageContainer)

        await waitFor(() => {
          expect(screen.getByTestId('icon-edit')).toBeInTheDocument()
        })
      }
    })
  })

  describe('Reactions', () => {
    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
    })

    it('should display reactions on messages', () => {
      mockActiveMessages = [
        createMessage({
          id: 'msg-1',
          body: 'Great news!',
          reactions: { '👍': ['alice@example.com'], '❤️': ['bob@example.com'] },
        }),
      ]

      render(<ChatView />)

      // Reactions may appear multiple times (toolbar + message), use getAllByText
      expect(screen.getAllByText('👍').length).toBeGreaterThan(0)
      expect(screen.getAllByText('❤️').length).toBeGreaterThan(0)
    })

    it('should show reaction picker on emoji button click', async () => {
      mockActiveMessages = [
        createMessage({ id: 'msg-1', body: 'Hello!' }),
      ]

      render(<ChatView />)

      const messageText = screen.getByText('Hello!')
      const messageContainer = messageText.closest('[data-message-id]')

      if (messageContainer) {
        fireEvent.mouseEnter(messageContainer)

        await waitFor(() => {
          const emojiButton = screen.getByTestId('icon-emoji')
          expect(emojiButton).toBeInTheDocument()
        })
      }
    })
  })

  it.each(['stanza', 'origin'] as const)('reacts to the selected %s twin from its rendered row', identity => {
    mockActiveConversation = { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }
    const first = createMessage({ id: 'X', stanzaId: identity === 'stanza' ? 's1' : undefined, originId: 'o1', body: 'first twin' })
    const second = createMessage({ id: 'X', stanzaId: identity === 'stanza' ? 's2' : undefined, originId: 'o2', body: 'second twin', reactions: { '🍌': ['alice@example.com'] } })
    mockActiveMessages = [first, second]
    render(<ChatView />)
    const row = screen.getByText('second twin').closest('[data-message-id]') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: /🍌/ }))
    expect(mockSendReaction).toHaveBeenCalledWith('alice@example.com', second, ['🍌'], 'chat')
  })

  it.each(['stanza', 'origin'] as const)('owns edit, reply, hover and picker state by the rendered %s twin', identity => {
    mockActiveConversation = { id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 }
    const first = createMessage({ id: 'X', stanzaId: identity === 'stanza' ? 's1' : undefined, originId: 'o1', body: 'first twin', isOutgoing: true })
    const second = createMessage({ id: 'X', stanzaId: identity === 'stanza' ? 's2' : undefined, originId: 'o2', body: 'second twin', isOutgoing: true })
    mockActiveMessages = [first]
    const { rerender } = render(<ChatView />)
    fireEvent.click(screen.getByTestId('icon-edit').closest('button')!)
    expect(screen.getByTestId('message-composer')).toHaveAttribute('data-edit-row-id', messageRowId(first))
    expect(screen.getByTestId('message-composer')).toHaveAttribute('data-edit-id', 'X')
    mockActiveMessages = [first, second]
    mockHoveredMessageId = messageRowId(second)!
    rerender(<ChatView />)
    const firstRow = screen.getByText('first twin').closest('[data-message-id]') as HTMLElement
    const secondRow = screen.getByText('second twin').closest('[data-message-id]') as HTMLElement
    expect(within(firstRow).queryByTestId('icon-edit')).toBeNull()
    expect(within(secondRow).getByTestId('icon-edit')).toBeInTheDocument()
    expect(within(firstRow).queryByTestId('icon-reply')).toBeNull()
    expect(within(secondRow).queryByTestId('icon-reply')).toBeNull()
    expect(firstRow.querySelector('[data-message-toolbar]')).toHaveClass('opacity-0')
    expect(secondRow.querySelector('[data-message-toolbar]')).toHaveClass('opacity-100')
    fireEvent.mouseEnter(firstRow)
    expect(mockMessageHover).toHaveBeenLastCalledWith(messageRowId(first))
    fireEvent.mouseMove(screen.getByText('second twin'))
    expect(mockMessageMouseMove).toHaveBeenLastCalledWith(expect.anything(), messageRowId(second))
    fireEvent.click(within(secondRow).getByTestId('icon-edit').closest('button')!)
    expect(screen.getByTestId('message-composer')).toHaveAttribute('data-edit-row-id', messageRowId(second))
    fireEvent.click(within(firstRow).getByTestId('icon-emoji').closest('button')!)
    expect(firstRow.querySelector('[data-message-toolbar]')).toHaveClass('opacity-100')
    expect(secondRow.querySelector('[data-message-toolbar]')).toHaveClass('opacity-0')
    act(() => mockComposerCallbacks.mock.calls.at(-1)![0].onCancelEdit())
    fireEvent.click(within(secondRow).getByTestId('icon-reply').closest('button')!)
    expect(mockComposerCallbacks.mock.calls.at(-1)![0].replyingTo.body).toBe('second twin')
    expect(screen.getByTestId('message-composer')).not.toHaveAttribute('data-edit-id')
  })

  describe('Snapshots', () => {
    it('should match snapshot for empty conversation', () => {
      mockActiveConversation = null

      const { container } = render(<ChatView />)
      expect(container).toMatchSnapshot()
    })

    // FLM-168: ordinary displayed messages must not claim retrieval is running.
    it('keeps the ready header and messages without a retrieval signal', () => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
      mockActiveMessages = [
        createMessage({
          id: 'msg-1',
          body: 'Hello there!',
          timestamp: new Date('2024-01-15T10:00:00Z'),
        }),
        createMessage({
          id: 'msg-2',
          body: 'Hi! How are you?',
          isOutgoing: true,
          from: 'me@example.com',
          timestamp: new Date('2024-01-15T10:01:00Z'),
        }),
      ]

      const { container } = render(<ChatView />)
      expect(within(container.querySelector('header')!).getByRole('heading', { name: mockActiveConversation.name })).toBeInTheDocument()
      for (const message of mockActiveMessages) expect(screen.getByText(message.body)).toBeInTheDocument()
      expect(screen.queryByTestId('update-text')).toBeNull()
      expect(screen.queryByTestId('update-icon')).toBeNull()
    })

    // FLM-168: normal typing is not a message retrieval episode.
    it('keeps the ready header while a contact is typing', () => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
      mockTypingUsers = ['alice@example.com']

      const { container } = render(<ChatView />)
      expect(within(container.querySelector('header')!).getByRole('heading', { name: mockActiveConversation.name })).toBeInTheDocument()
      expect(screen.queryByTestId('update-text')).toBeNull()
      expect(screen.queryByTestId('update-icon')).toBeNull()
    })
  })

  describe('Upload-on-send privacy protection', () => {
    /**
     * These tests verify the critical privacy protection behavior:
     * Files are only uploaded to the server when the user explicitly clicks Send,
     * NOT when they drag-and-drop a file into the window.
     *
     * This prevents accidental data leakage if someone drags a file over
     * the window by mistake.
     */

    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
      window.HTMLElement.prototype.scrollTo = vi.fn()
    })

    // FLM-16: restore the empty suite's upload-on-send privacy contract.
    const createPrivateFile = () => new File(['Confidential meeting notes'], 'meeting-notes.txt', { type: 'text/plain' })

    it('stages a dropped file without uploading or sending it', () => {
      const file = createPrivateFile()
      render(<ChatView />)

      act(() => mockDropOptions.onFileDrop(file))

      expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)
      expect(mockUploadFile).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()
    })

    describe('file dropped on its sidebar row', () => {
      beforeEach(() => useConversationFileDropStore.setState({ pending: null }))

      it('stages a file offered to the open conversation without uploading or sending it', () => {
        const file = createPrivateFile()
        render(<ChatView />)

        act(() => useConversationFileDropStore.getState().offer('alice@example.com', file))

        expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)
        expect(useConversationFileDropStore.getState().pending).toBeNull()
        expect(mockUploadFile).not.toHaveBeenCalled()
        expect(mockSendMessage).not.toHaveBeenCalled()
      })

      it('stages a file offered before the conversation opened, after the switch cleared the composer', () => {
        const file = createPrivateFile()
        mockActiveConversation = { id: 'bob@example.com', name: 'Bob', type: 'chat', unreadCount: 0 }
        const { rerender } = render(<ChatView />)
        useConversationFileDropStore.getState().offer('alice@example.com', file)
        expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()

        mockActiveConversation = { id: 'alice@example.com', name: 'Alice Smith', type: 'chat', unreadCount: 0 }
        rerender(<ChatView />)

        expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)
        expect(mockUploadFile).not.toHaveBeenCalled()
        expect(mockSendMessage).not.toHaveBeenCalled()
      })

      it('discards a file dropped under another account', () => {
        render(<ChatView />)
        mockScope = 'first@example.com'
        useConversationFileDropStore.getState().offer('alice@example.com', createPrivateFile())
        mockScope = 'second@example.com'

        act(() => useConversationFileDropStore.setState({ pending: { ...useConversationFileDropStore.getState().pending! } }))

        expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
        expect(useConversationFileDropStore.getState().pending).toBeNull()
        mockScope = null
      })

      it('leaves a file offered to another conversation alone', () => {
        render(<ChatView />)

        act(() => useConversationFileDropStore.getState().offer('bob@example.com', createPrivateFile()))

        expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
        expect(useConversationFileDropStore.getState().pending?.conversationId).toBe('bob@example.com')
      })
    })

    it('removes a staged file without uploading it on the next send', async () => {
      render(<ChatView />)
      act(() => mockDropOptions.onFileDrop(createPrivateFile()))

      fireEvent.click(screen.getByRole('button', { name: 'Remove attachment' }))
      expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
      expect(mockUploadFile).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()

      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })

      expect(mockSendMessage).toHaveBeenCalledExactlyOnceWith('alice@example.com', 'test message', { replyTo: undefined, attachment: undefined, onSent: expect.any(Function) })
      expect(mockUploadFile).not.toHaveBeenCalled()
    })

    it('uploads only on Send and waits for the attachment before sending', async () => {
      const file = createPrivateFile()
      const attachment: FileAttachment = { url: 'https://upload.example.com/meeting-notes.txt', name: file.name, mediaType: file.type, size: file.size }
      let finishUpload!: (attachment: FileAttachment) => void
      mockUploadFile.mockReturnValueOnce(new Promise<FileAttachment>(resolve => { finishUpload = resolve }))
      render(<ChatView />)
      act(() => mockDropOptions.onFileDrop(file))
      expect(mockUploadFile).not.toHaveBeenCalled()

      fireEvent.click(screen.getByTestId('send-button'))

      expect(mockUploadFile).toHaveBeenCalledExactlyOnceWith(file, { encrypt: false, directRecipient: 'alice@example.com' })
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)

      await act(async () => { finishUpload(attachment) })

      expect(mockSendMessage).toHaveBeenCalledExactlyOnceWith('alice@example.com', 'test message', { replyTo: undefined, attachment, onSent: expect.any(Function) })
      expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    })

    it('keeps a failed upload staged without sending or retrying automatically', async () => {
      const file = createPrivateFile()
      mockUploadFile.mockResolvedValueOnce(null)
      render(<ChatView />)
      act(() => mockDropOptions.onFileDrop(file))

      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })

      expect(mockUploadFile).toHaveBeenCalledExactlyOnceWith(file, { encrypt: false, directRecipient: 'alice@example.com' })
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)
    })
  })

  it('only announces a protocol change after the conversation confirms it (FLM-1201 part 3)', () => {
    mockActiveConversation = { id: 'camille@example.com', name: 'Camille', type: 'chat', unreadCount: 0 }
    window.HTMLElement.prototype.scrollTo = vi.fn()
    mockEncryptionState = { kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', trust: 'verified' }
    const view = render(<ChatView />)
    mockEncryptionState = { kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO', trust: 'unknown', listError: { retry: vi.fn() } }
    view.rerender(<ChatView />)
    expect(screen.queryByText('chat.encryption.protocolChanged')).toBeNull()
    mockEncryptionState = { kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO', trust: 'verified' }
    view.rerender(<ChatView />)
    expect(screen.getByText('chat.encryption.protocolChanged')).toBeInTheDocument()
  })

  describe('Attachments when the contact\'s keys could not be listed', () => {
    const createPrivateFile = () => new File(['Confidential meeting notes'], 'meeting-notes.txt', { type: 'text/plain' })

    beforeEach(() => {
      mockActiveConversation = { id: 'alice@example.com', name: 'Alice Smith', type: 'chat', unreadCount: 0 }
      mockContacts = [createContact()]
      window.HTMLElement.prototype.scrollTo = vi.fn()
    })

    it('still encrypts the upload of an encrypted conversation and never uploads the file in plaintext', async () => {
      const file = createPrivateFile()
      const attachment: FileAttachment = { url: 'https://upload.example.com/x', name: file.name, mediaType: file.type, size: file.size }
      mockUploadFile.mockResolvedValueOnce(attachment)
      mockEncryptionState = { kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', trust: 'tofu', listError: { retry: vi.fn() } }
      render(<ChatView />)
      act(() => mockDropOptions.onFileDrop(file))

      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })

      expect(mockUploadFile).toHaveBeenCalledExactlyOnceWith(file, { encrypt: true, directRecipient: 'alice@example.com' })
    })

    it('uploads and sends nothing while the own key is locked', async () => {
      const file = createPrivateFile()
      mockEncryptionState = { kind: 'keyLocked', listError: { retry: vi.fn() } }
      render(<ChatView />)
      act(() => mockDropOptions.onFileDrop(file))

      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })

      expect(mockUploadFile).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()
    })
  })

  // Issue #1452: while every key of a contact waits for a decision or was refused, the SDK
  // refuses to encrypt; the app must not upload the staged file unencrypted first.
  describe('Attachments when the contact\'s keys are held', () => {
    const createPrivateFile = () => new File(['Confidential meeting notes'], 'meeting-notes.txt', { type: 'text/plain' })

    beforeEach(() => {
      mockActiveConversation = { id: 'alice@example.com', name: 'Alice Smith', type: 'chat', unreadCount: 0 }
      mockContacts = [createContact()]
      window.HTMLElement.prototype.scrollTo = vi.fn()
    })

    const downgradedGroup = { protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [{
      id: '1', fingerprint: 'FP', trust: 'verified', usedForEncryption: false, notUsedReason: 'protocol-downgrade', allowedDecisions: ['accept-downgrade', 'untrusted'],
    }] } satisfies PeerIdentityGroup

    // FLM-311: keys that wait for the trust data of an earlier version are
    // refused with their own reason, not as a changed key.
    it.each([
      ['every key waits for a decision', { kind: 'unsupported', needsDecision: true } as const, 'contacts.encryption.needsDecisionDescription'],
      [
        'every key waits for the trust data of an earlier version',
        { kind: 'unsupported', needsDecision: true, waiting: 1, pending: 1 } as const,
        'chat.encryption.sendBlockedTrustPending',
      ],
      [
        'the only device stopped offering OMEMO 2',
        { kind: 'unsupported', needsDecision: true, waiting: 1, groups: [downgradedGroup] } as const,
        'chat.encryption.omemoDowngraded',
      ],
      [
        'every key was refused',
        { kind: 'rejected', reasons: [{ id: 'A', code: 'distrusted', detail: '' }], distrusted: true } as const,
        'chat.encryption.sendBlockedKeysDistrusted',
      ],
      [
        'the selected device list cannot be read (FLM-1201 part 5)',
        { kind: 'listUnavailable', retry: vi.fn() } as const,
        'contacts.encryption.listErrorDescription',
      ],
      [
        'P3 reports registration churn',
        { kind: 'listUnavailable', reason: 'strategy-unavailable', retry: vi.fn() } as const,
        'contacts.encryption.unavailableNowTitle',
      ],
    ])('uploads and sends nothing when %s', async (_case, state, toast) => {
      const file = createPrivateFile()
      mockEncryptionState = state
      useToastStore.setState({ toasts: [] })
      render(<ChatView />)
      act(() => mockDropOptions.onFileDrop(file))

      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })

      expect(mockUploadFile).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([toast])
    })
  })

  describe('Held-keys notice', () => {
    beforeEach(() => {
      mockActiveConversation = { id: 'alice@example.com', name: 'Alice Smith', type: 'chat', unreadCount: 0 }
      mockContacts = [createContact()]
      useContactSecurityRequestStore.setState({ jid: null })
    })

    it.each([
      { kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO', trust: 'tofu', waiting: 1 } as const,
      { kind: 'unsupported', needsDecision: true, waiting: 1 } as const,
    ])('explains a device that stopped offering OMEMO 2 instead of a new key ($kind)', state => {
      mockEncryptionState = { ...state, groups: [{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [
        { id: '1', fingerprint: 'FP', trust: 'verified', usedForEncryption: false, notUsedReason: 'protocol-downgrade', allowedDecisions: ['accept-downgrade'] },
      ] }] }
      render(<ChatView onShowProfile={vi.fn()} />)
      expect(screen.getByRole('alert')).toHaveTextContent('chat.encryption.heldKeys.downgraded')
    })

    it.each(['omemo:2', 'openpgp'])('shows the reason for blocked %s when no key can receive messages', protocolId => {
      const held = { id: '2', fingerprint: 'FP', trust: 'unknown' as const, usedForEncryption: false,
        notUsedReason: 'awaiting-decision' as const, allowedDecisions: [] }
      mockEncryptionState = {
        kind: 'unsupported', protocolId, needsDecision: true, waiting: 1,
        groups: [
          { protocolId: 'other', displayName: 'Other', inUse: false, identities: [{ ...held, decisionReason: 'new-key' }] },
          { protocolId, displayName: protocolId === 'openpgp' ? 'OpenPGP' : 'OMEMO', inUse: false, identities: [{ ...held, decisionReason: 'returning-device' }] },
        ],
      }
      render(<ChatView onShowProfile={vi.fn()} />)
      const notice = screen.getByRole('alert')
      expect(notice).toHaveTextContent('contacts.encryption.notUsedReason.returning-device')
      expect(notice).toHaveTextContent('contacts.encryption.needsDecisionDescription')
      expect(notice).not.toHaveTextContent('notUsedReason.new-key')
    })

    it.each(['returning-device', 'changed-key', 'new-key'] as const)('explains %s without assuming prior verification', decisionReason => {
      mockEncryptionState = {
        kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO', trust: 'tofu', waiting: 1,
        groups: [{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [
          { id: '2', fingerprint: 'FP', trust: 'unknown', usedForEncryption: false,
            notUsedReason: 'awaiting-decision', decisionReason, allowedDecisions: ['verified'] },
        ] }],
      }
      render(<ChatView onShowProfile={vi.fn()} />)
      const notice = screen.getByRole('alert')
      expect(notice).toHaveTextContent(`contacts.encryption.notUsedReason.${decisionReason}`)
      expect(notice).not.toHaveTextContent('heldKeys.partial')
    })

    it('explains a verified contact\'s new key and opens their Security details to review it', () => {
      mockEncryptionState = { kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', trust: 'verified', waiting: 1 }
      const onShowProfile = vi.fn()
      render(<ChatView onShowProfile={onShowProfile} />)

      const notice = screen.getByRole('alert')
      expect(notice).toHaveTextContent('chat.encryption.heldKeys.partial')
      fireEvent.click(within(notice).getByRole('button', { name: /chat\.encryption\.heldKeys\.review/ }))

      expect(onShowProfile).toHaveBeenCalledWith('alice@example.com')
      expect(useContactSecurityRequestStore.getState().jid).toBe('alice@example.com')
    })

    it('opens the contact\'s Security details from the header when every key waits for a decision', () => {
      mockEncryptionState = { kind: 'unsupported', needsDecision: true, waiting: 1 }
      const onShowProfile = vi.fn()
      render(<ChatView onShowProfile={onShowProfile} />)

      fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'contacts.encryption.needsDecisionTitle' }))

      expect(onShowProfile).toHaveBeenCalledWith('alice@example.com')
      expect(useContactSecurityRequestStore.getState().jid).toBe('alice@example.com')
    })
  })

  describe('Link previews in direct messages', () => {
    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
      mockSentText = 'see https://example.org/page'
    })

    afterEach(() => { mockSentText = 'test message' })

    beforeEach(() => {
      // jsdom doesn't implement scrollTo — stub it so the post-send scroll doesn't throw
      window.HTMLElement.prototype.scrollTo = vi.fn()
    })

    // The store fixture has no sent row, as when the send landed outside the resident window.
    const sendReporting = (outcome: { encrypted: boolean } | null) => {
      mockSendMessage.mockImplementationOnce(async (_to: string, _body: string, options?: { onSent?: (o: { encrypted: boolean }) => void }) => {
        if (outcome) options?.onSent?.(outcome)
        return 'sent-1'
      })
    }

    async function sendAndSettle() {
      render(<ChatView />)
      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })
      expect(mockSendMessage).toHaveBeenCalledOnce()
    }

    it('requests a preview for the sent message when the SDK reports a clear send', async () => {
      mockEncryptionState = { kind: 'disabled' }
      sendReporting({ encrypted: false })
      await sendAndSettle()

      expect(mockProcessMessageForLinkPreview).toHaveBeenCalledExactlyOnceWith('sent-1', 'see https://example.org/page', 'alice@example.com', 'chat')
    })

    it.each([
      ['an encrypted send while the composer is still unresolved', { kind: 'disabled' }, { encrypted: true }],
      ['an encrypted send with an encrypted composer', { kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', fingerprint: 'abc123', trust: 'tofu' }, { encrypted: true }],
      ['no report of how it was sent', { kind: 'disabled' }, null],
    ] as const)('suppresses the preview for %s', async (_name, state, outcome) => {
      mockEncryptionState = state as typeof mockEncryptionState
      sendReporting(outcome)
      await sendAndSettle()

      expect(mockProcessMessageForLinkPreview).not.toHaveBeenCalled()
    })

    it('follows the SDK report, not a stale encrypted composer, for a clear send', async () => {
      mockEncryptionState = { kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', fingerprint: 'abc123', trust: 'tofu' }
      sendReporting({ encrypted: false })
      await sendAndSettle()

      expect(mockProcessMessageForLinkPreview).toHaveBeenCalledExactlyOnceWith('sent-1', 'see https://example.org/page', 'alice@example.com', 'chat')
    })
  })

  describe('Loading state', () => {
    beforeEach(() => {
      mockActiveConversation = {
        id: 'alice@example.com',
        name: 'Alice Smith',
        type: 'chat',
        unreadCount: 0,
      }
      mockContacts = [createContact()]
    })

    it('should show empty state immediately (SDK loads in background)', () => {
      // With the headless SDK architecture, we never show a loading spinner for initial load
      // The SDK auto-loads cache + MAM in the background, UI just renders what's in the store
      mockSupportsMAM = true
      mockActiveMAMState = { hasQueried: false, isLoading: false }
      mockActiveMessages = []

      render(<ChatView />)

      // Should show empty state, not loading spinner
      expect(screen.queryByText('Loading messages...')).not.toBeInTheDocument()
      expect(screen.getByText('chat.noMessages')).toBeInTheDocument()
    })

    it('should show messages when MAM has queried', () => {
      mockSupportsMAM = true
      mockActiveMAMState = { hasQueried: true, isLoading: false }
      mockActiveMessages = [
        createMessage({ id: 'msg-1', body: 'Hello there!' }),
      ]

      render(<ChatView />)

      // Should not show loading
      expect(screen.queryByText('Loading messages...')).not.toBeInTheDocument()
      // Should show message
      expect(screen.getByText('Hello there!')).toBeInTheDocument()
    })

    it('should show empty state when MAM has queried but no messages', () => {
      mockSupportsMAM = true
      mockActiveMAMState = { hasQueried: true, isLoading: false }
      mockActiveMessages = []

      render(<ChatView />)

      // Should not show loading
      expect(screen.queryByText('Loading messages...')).not.toBeInTheDocument()
      // Should show empty state
      expect(screen.getByText('chat.noMessages')).toBeInTheDocument()
    })

    it('should not show loading when MAM is not supported', () => {
      mockSupportsMAM = false
      mockActiveMAMState = { hasQueried: false, isLoading: false }
      mockActiveMessages = []

      render(<ChatView />)

      // Should not show loading (MAM not supported)
      expect(screen.queryByText('Loading messages...')).not.toBeInTheDocument()
    })
  })
})
