/**
 * @vitest-environment jsdom
 *
 * Pinned to jsdom: this file checks inline color/gradient styles whose serialization
 * differs between DOM environments (jsdom normalizes #hex to rgb(); happy-dom, the
 * default env, keeps the literal). These assertions/snapshots only hold under jsdom.
 */
import { flushPersistentStorage, roomStore as liveRoomStore } from '@fluux/sdk/stores'
import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Asserts the non-virtualized message list (still shipping until the old path is removed);
// the virtualized render is covered by MessageList.virtualized.test.tsx + unit tests.
vi.mock('@/utils/featureFlags', () => ({ isFeatureEnabled: () => false }))
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { RoomView } from './RoomView'
import { setRoomOmemo } from '@/e2ee/roomOmemoPolicy'
import { useRoomRetryStore, roomRetriesShown } from '@/stores/roomRetryStore'
import { setPlatformForTesting } from '@/platform'
import { DRAFT_SAVE_DELAY_MS } from '@/constants/ui'
import { useConversationDraft } from '@/hooks/useConversationDraft'
import { useMessageHoverState } from '@/hooks/useMessageHoverState'
import { occupantsCoverRoom } from '@/hooks'
import type { RoomMessage, Room, RoomOccupant, Contact, FileAttachment } from '@fluux/sdk'

const mockUploadFile = vi.fn()
let mockAccount: string | null = null
const mockLinkPreview = vi.fn().mockResolvedValue(undefined)
const mockClient = {
  rooms: { resolveOmemoRecipients: async () => ({ status: 'ready', jids: [mockAccount, 'alice@example.com'], isCurrent: () => true }) },
  e2ee: {
    getAccountJid: () => mockAccount,
    resolveOmemoRoomDevices: async () => ({
      status: 'ready', account: mockAccount, roomJid: mockActiveRoom?.jid, isCurrent: () => true,
      devices: [{ jid: 'alice@example.com', deviceId: 7, version: 'legacy', trust: 'verified' }], excluded: [],
    }),
    onConversationSecurityChanged: () => () => {},
  },
  subscribe: () => () => {},
}
vi.mock('@/stores/encryptionSettingsStore', () => ({ useEncryptionSettingsStore: () => true }))
let mockRetentionSupported = false
let mockSendText = 'test message'
const { RoomJoinError } = vi.hoisted(() => {
  // Mirrors the SDK's own condition-to-reason resolution. Kept local because
  // these suites mock the SDK barrel wholesale rather than importing it.
  const REASONS: Record<string, string> = {
    conflict: 'nickname-taken',
    'registration-required': 'members-only',
    forbidden: 'banned',
    'service-unavailable': 'room-full',
    'not-acceptable': 'registered-nickname-required',
    'item-not-found': 'room-not-found',
    timeout: 'timed-out',
  }

  class RoomJoinError extends Error {
    readonly reason: string
    constructor(
      public roomJid: string,
      public condition: string,
      public errorType?: string,
      public text?: string,
      options?: { passwordSent?: boolean },
    ) {
      super(text || `Room join failed: ${condition}`)
      this.name = 'RoomJoinError'
      this.reason =
        condition === 'not-authorized'
          ? options?.passwordSent ? 'wrong-password' : 'password-required'
          : REASONS[condition] ?? 'unknown'
    }
  }
  return { RoomJoinError }
})

// Helper to create test room messages
const createRoomMessage = (overrides: Partial<RoomMessage> = {}): RoomMessage => ({
  stanzaId: undefined, originId: undefined, occupantId: undefined,
  type: 'groupchat',
  id: `msg-${Math.random().toString(36).slice(2)}`,
  roomJid: 'room@conference.example.com',
  from: 'room@conference.example.com/alice',
  nick: 'Alice',
  body: 'Hello everyone!',
  timestamp: new Date('2024-01-15T10:00:00Z'),
  isOutgoing: false,
  ...overrides,
})

// Helper to create test room
const createRoom = (overrides: Partial<Room> & { occupantsList?: RoomOccupant[] } = {}): Room => {
  const { occupantsList = [], ...rest } = overrides
  // Convert occupants array to Map keyed by nick
  const occupantsMap = new Map<string, RoomOccupant>()
  const occupantIdToNick = new Map<string, string>()
  occupantsList.forEach(occ => occupantsMap.set(occ.nick, occ))
  occupantsList.forEach(occ => {
    if (occ.occupantId) occupantIdToNick.set(occ.occupantId, occ.nick)
  })

  return {
    jid: 'room@conference.example.com',
    name: 'Test Room',
    joined: true,
    nickname: 'Me', // Our nick in the room
    occupants: occupantsMap,
    ...(occupantIdToNick.size > 0 && { occupantIdToNick }),
    typingUsers: new Set<string>(),
    unreadCount: 0,
    mentionsCount: 0,
    isBookmarked: false,
    ...rest,
  }
}

// Helper to create test occupant
const createOccupant = (overrides: Partial<RoomOccupant> = {}): RoomOccupant => ({
  nick: 'Alice',
  jid: 'alice@example.com',
  affiliation: 'member',
  role: 'participant',
  // show: undefined means online (PresenceShow is 'chat'|'away'|'xa'|'dnd')
  ...overrides,
})

// Mock state
let mockActiveRoom: Room | null = null
let mockActiveMessages: RoomMessage[] = []
let mockTypingUsers: string[] = []
let mockContacts: Contact[] = []
let mockIgnoredUsers: Record<string, { identifier: string; displayName: string; jid?: string }[]> = {}
let mockActiveHistoryState: { isLoading: boolean; isHistoryComplete: boolean } | undefined

// Mock functions
const mockSendWhisper = vi.fn().mockResolvedValue('whisper-id')
const mockSendMessage = vi.fn()
const mockSendReaction = vi.fn().mockResolvedValue(undefined)
const mockHaptic = vi.fn()
vi.mock('@/platform/ios/haptics', () => ({ iosHaptic: (...args: unknown[]) => mockHaptic(...args) }))
const mockSendCorrection = vi.fn()
const mockRetractMessage = vi.fn()
const mockSendChatState = vi.fn()
const mockSetRoomNotifyLevel = vi.fn()
const mockJoinRoom = vi.fn()
const mockJoinResult = vi.fn()
const mockSetRoomAvatar = vi.fn()
const mockClearRoomAvatar = vi.fn()
const mockClearFirstNewMessageId = vi.fn()
const mockClearAnimation = vi.fn()
const mockFetchOlderHistory = vi.fn()

// Mock SDK hooks and pure functions
vi.mock('@fluux/sdk', async (importOriginal) => ({
  // The list resolves row handles through the SDK's own lookup; keep the real one.
  findMessageRowIndex: (await importOriginal<typeof import('@fluux/sdk')>()).findMessageRowIndex,
  // Saving a message uses the SDK's own identity and builder; keep the real ones.
  buildSavedMessage: (await importOriginal<typeof import('@fluux/sdk')>()).buildSavedMessage,
  // The header's Saved count reads the real saved store.
  useSavedCountInConversation: (await importOriginal<typeof import('@fluux/sdk')>()).useSavedCountInConversation,
  canSaveMessage: (await importOriginal<typeof import('@fluux/sdk')>()).canSaveMessage,
  findSavedEntry: (await importOriginal<typeof import('@fluux/sdk')>()).findSavedEntry,
  savedStore: (await importOriginal<typeof import('@fluux/sdk')>()).savedStore,
  // On desktop the message list subscribes to live arrivals; keep the real chat store.
  chatStore: (await importOriginal<typeof import('@fluux/sdk')>()).chatStore,
  findRoomMessageLink: (await importOriginal<typeof import('@fluux/sdk')>()).findRoomMessageLink,
  getResource: (await importOriginal<typeof import('@fluux/sdk')>()).getResource,
  findMentionRanges: (await importOriginal<typeof import('@fluux/sdk')>()).findMentionRanges,
  findIrcPrefixRange: (await importOriginal<typeof import('@fluux/sdk')>()).findIrcPrefixRange,
  resolveNotifyLevel: (await importOriginal<typeof import('@fluux/sdk')>()).resolveNotifyLevel,
  savedNotifyLevel: (await importOriginal<typeof import('@fluux/sdk')>()).savedNotifyLevel,
  forwardedCopyQuoteRange: (await importOriginal<typeof import('@fluux/sdk')>()).forwardedCopyQuoteRange,
  // How a row reads a forward back, and whether a quoted message was encrypted.
  editableForward: (await importOriginal<typeof import('@fluux/sdk')>()).editableForward,
  forwardFallbackRange: (await importOriginal<typeof import('@fluux/sdk')>()).forwardFallbackRange,
  forwardQuoteText: (await importOriginal<typeof import('@fluux/sdk')>()).forwardQuoteText,
  isReadableSource: (await importOriginal<typeof import('@fluux/sdk')>()).isReadableSource,
  withoutForwardFallback: (await importOriginal<typeof import('@fluux/sdk')>()).withoutForwardFallback,
  isEncryptedSource: (await importOriginal<typeof import('@fluux/sdk')>()).isEncryptedSource,
  // A refused retry is named by the real send-error mapping.
  E2EEEncryptionRequiredError: (await importOriginal<typeof import('@fluux/sdk')>()).E2EEEncryptionRequiredError,
  isE2EEPluginError: (await importOriginal<typeof import('@fluux/sdk')>()).isE2EEPluginError,
  messageRowRef: (message: RoomMessage) => ({
    id: message.id,
    ...(message.occupantId ? { occupantId: message.occupantId } : {}),
    ...(message.stanzaId ? { stanzaId: message.stanzaId, unconfirmed: false } : {}),
  }),
  useReferencedMessage: () => undefined,
  useRoomMessageSnapshots: (_roomJid: string, messages: RoomMessage[]) => messages,
  RoomJoinError,
  // Viewport-evidence generation plumbing. A fixed
  // scope + generation is enough for these render tests — none of them
  // exercise the SDK's real activation path, so the generation never moves.
  getStorageScopeJid: () => mockAccount,
  useXMPPContext: () => ({ client: mockClient }),
  currentViewportGeneration: () => 1,
  reportViewport: vi.fn(),
  useRoomActive: () => ({
    activeRoom: mockActiveRoom,
    activeMessages: mockActiveMessages,
    activeHistoryState: mockActiveHistoryState,
    fetchOlderHistory: mockActiveHistoryState ? mockFetchOlderHistory : undefined,
    activeTypingUsers: mockTypingUsers,
    sendMessage: mockSendMessage,
    sendWhisper: mockSendWhisper,
    sendReaction: mockSendReaction,
    sendCorrection: mockSendCorrection,
    retractMessage: mockRetractMessage,
    sendChatState: mockSendChatState,
    setRoomNotifyLevel: mockSetRoomNotifyLevel,
    activeAnimation: null,
    sendEasterEgg: vi.fn(),
    clearAnimation: mockClearAnimation,
    clearFirstNewMessageId: mockClearFirstNewMessageId,
    resyncDividerToReadPointer: vi.fn(),
    firstNewMessageRow: undefined,
    readPointerId: undefined,
    joinRoom: mockJoinRoom,
    joinResult: mockJoinResult,
  }),
  // Focused room action hooks (RoomView sources its poll / moderation /
  // management slices from these instead of the useRoomActive spread).
  usePolls: () => ({ sendPoll: vi.fn(), votePoll: vi.fn(), closePoll: vi.fn() }),
  useRoomModeration: () => ({ moderateMessage: vi.fn(), setAffiliation: vi.fn(), setRole: vi.fn() }),
  useRoomManagement: () => ({
    setRoomNotifyLevel: mockSetRoomNotifyLevel,
    setRoomAvatar: mockSetRoomAvatar,
    clearRoomAvatar: mockClearRoomAvatar,
    submitRoomConfig: vi.fn(),
    setSubject: vi.fn(),
    destroyRoom: vi.fn(),
  }),
  // Focused room subscriptions used by the memoized RoomMessageInput composer.
  useRoomEntity: () => mockActiveRoom ? { name: mockActiveRoom.name, nickname: mockActiveRoom.nickname } : undefined,
  useRoomOccupants: () => mockActiveRoom?.occupants ?? new Map(),
  useRoomOccupantCount: () => mockActiveRoom?.occupants?.size ?? 0,
  useRoster: () => ({
    contacts: mockContacts,
  }),
  // RoomView reads contact avatars via useContactIdentities (presence-immune); map the
  // test contacts to identity entries so avatar assertions still hold.
  useContactIdentities: () => {
    const map = new Map<string, { jid: string; name: string; avatar?: string }>()
    for (const c of mockContacts) map.set(c.jid, { jid: c.jid, name: c.name, avatar: c.avatar })
    return map
  },
  useConnection: () => ({
    jid: 'me@example.com/resource',
    ownAvatar: null,
    ownNickname: 'Me',
    presenceShow: 'online',
    isConnected: true,
  }),
  useRoom: () => ({
    setAffiliation: vi.fn(),
    setRole: vi.fn(),
  }),
  useRoomActions: () => ({
    getRoomInfo: vi.fn().mockResolvedValue(null),
    acknowledgeNonAnonymousRoom: vi.fn(),
    isNonAnonymousRoomAcknowledged: () => false,
    // The join prompt joins through useRoomPasswordPrompt (issue #1126), which
    // sources its actions here rather than from the useRoomActive spread.
    joinRoom: mockJoinRoom,
    joinResult: mockJoinResult,
  }),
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
  // Pure functions used by RoomView
  getBareJid: (jid: string) => jid.split('/')[0],
  archiveReference: (message: { id: string; stanzaId?: string }) => message.stanzaId || message.id,
  getUniqueOccupantCount: (occupants: Iterable<{ jid?: string }>) => {
    const bareJids = new Set<string>()
    let noJidCount = 0
    for (const occ of occupants) {
      if (occ.jid) {
        bareJids.add(occ.jid.split('/')[0])
      } else {
        noJidCount++
      }
    }
    return bareJids.size + noJidCount
  },
  generateConsistentColorHexSync: () => '#4a90d9',
  splitNickForDisplay: (nick: string) => ({ leading: '', core: nick, trailing: '', hasHiddenChars: false }),
  getBestPresenceShow: () => 'online',
  getPresenceFromShow: () => 'online',
  createMessageLookup: (messages: RoomMessage[]) => {
    const map = new Map<string, RoomMessage>()
    messages.forEach(m => {
      map.set(m.id, m)
      if (m.stanzaId) map.set(m.stanzaId, m)
    })
    return map
  },
  isMessageFromIgnoredUser: (await importOriginal<typeof import('@fluux/sdk')>()).isMessageFromIgnoredUser,
  isReplyToIgnoredUser: (await importOriginal<typeof import('@fluux/sdk')>()).isReplyToIgnoredUser,
  filterIgnoredReactions: (await importOriginal<typeof import('@fluux/sdk')>()).filterIgnoredReactions,
  canKick: () => false,
  canBan: () => false,
  canModerate: () => false,
  getRoomModerationId: () => undefined,
  getAvailableAffiliations: () => [],
  getAvailableRoles: () => [],
  // Pure functions used by child components (MessageBubble, PollBanner, PollCard)
  getMessagePreview: (msg: { body?: string }) => ({ type: 'text', text: msg?.body || '' }),
  formatXMPPError: () => 'Error',
  hasVotedOnPoll: () => false,
  isPollExpired: () => false,
  tallyPollResults: () => [],
  getTotalVoters: () => 0,
  getMyReactions: () => [],
  // Store mocks needed by child components
  connectionStore: {
    getState: () => ({ status: 'online', jid: 'me@example.com', windowVisible: true }),
    subscribe: vi.fn(() => vi.fn()),
  },
  roomStore: {
    getState: () => ({
      rooms: new Map(),
      activeRoomJid: null,
      dismissPoll: vi.fn(),
      getVotedPollIds: () => new Set(),
      getDismissedPollIds: () => new Set(),
      // Read non-reactively by RoomMessageInput (messageNicks, whisper backstop, drafts).
      getRoom: () => mockActiveRoom ?? undefined,
      getDraft: () => '',
      setDraft: vi.fn(),
      clearDraft: vi.fn(),
      clearFirstNewMessageId: vi.fn(),
    }),
    subscribe: vi.fn(() => vi.fn()),
  },
  ignoreStore: {
    getState: () => ({
      ignoredUsers: {},
      addIgnored: vi.fn(),
      removeIgnored: vi.fn(),
      isIgnored: () => false,
      getIgnoredForRoom: () => [],
    }),
    subscribe: vi.fn(() => vi.fn()),
  },
}))

// Mock React store hooks (from @fluux/sdk/react)
vi.mock('@fluux/sdk/react', () => ({
  usePinnedStore: (select: (s: { pins: unknown[] }) => unknown) => select({ pins: [] }),
  useSavedStore: (selector: (state: { entries: Record<string, never> }) => unknown) => selector({ entries: {} }),
  useEventsStore: (selector: (state: { voiceRequests: never[]; voiceRequestStatuses: Record<string, never> }) => unknown) =>
    selector({ voiceRequests: [], voiceRequestStatuses: {} }),
  useConnectionStore: (selector: (state: { ownAvatar: null; status: string; httpUploadService: { supportsRetention: boolean } }) => unknown) => {
    return selector({
      ownAvatar: null,
      status: 'online',
      httpUploadService: { supportsRetention: mockRetentionSupported },
    })
  },
  useIgnoreStore: (selector?: (state: Record<string, unknown>) => unknown) => {
    const state = {
      ignoredUsers: mockIgnoredUsers,
      addIgnored: vi.fn(),
      removeIgnored: vi.fn(),
      isIgnored: () => false,
      getIgnoredForRoom: () => [],
    }
    return selector ? selector(state) : state
  },
  useContactTime: () => null, useLastActivity: vi.fn(),
  useRoomStore: (selector?: (state: Record<string, unknown>) => unknown) => {
    const state = {
      getVotedPollIds: () => new Set(),
      getDismissedPollIds: () => new Set(),
    }
    return selector ? selector(state) : state
  },
}))

let mockDropOptions: { onFileDrop: (file: File) => void; onFileDropRejected?: () => void }
// Mock app hooks
vi.mock('@/hooks', () => ({
  occupantsCoverRoom: vi.fn(() => false),
  useClickOutside: () => {},
  useAnchoredMenu: () => ({
    triggerRef: { current: null },
    menuRef: { current: null },
    position: { x: 0, y: 0 },
  }),
  useMentionAutocomplete: () => ({
    state: {
      isActive: false,
      query: '',
      triggerIndex: -1,
      selectedIndex: 0,
      matches: [],
    },
    selectMatch: vi.fn(() => ({ newText: '', newCursorPosition: 0, reference: null })),
    moveSelection: vi.fn(),
    dismiss: vi.fn(),
  }),
  useWindowDrag: () => ({ dragRegionProps: {} }),
  useFileUpload: () => ({
    uploadFile: mockUploadFile,
    isUploading: false,
    progress: 0,
    isSupported: true,
  }),
  useLinkPreview: () => ({
    processMessageForLinkPreview: mockLinkPreview,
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
  // The thread's reset effect depends on clearSelection's identity.
  useMessageSelection: (() => {
    const stable = {
      selectedMessageId: null,
      setSelectedMessageId: vi.fn(),
      hasKeyboardSelection: false,
      showToolbarForSelection: false,
      handleKeyDown: vi.fn(),
      clearSelection: vi.fn(),
      shouldIgnoreMouseEvent: vi.fn(() => false),
      handleMouseEnterMessage: vi.fn(),
      handleMouseMove: vi.fn(),
      handleMouseLeave: vi.fn(),
      lastMousePosRef: { current: null },
      keyboardCooldownRef: { current: 0 },
    }
    return () => stable
  })(),
  useMessageHoverState: (...args: Parameters<typeof useMessageHoverState>) => useMessageHoverState(...args),
  useTauriFileDrop: () => ({
    isDragging: false,
    isTauri: false,
    resetDragging: vi.fn(),
  }),
  useDragAndDrop: (options: typeof mockDropOptions) => {
    mockDropOptions = options
    return ({
    isDragging: false,
    dragHandlers: {
      onDragEnter: vi.fn(),
      onDragLeave: vi.fn(),
      onDragOver: vi.fn(),
      onDrop: vi.fn(),
    },
    })
  },
  useMessageCopyFormatter: () => {},
  useConversationDraft: (...args: Parameters<typeof useConversationDraft>) => useConversationDraft(...args),
  useContextMenu: () => ({
    isOpen: false,
    position: { x: 0, y: 0 },
    menuRef: { current: null },
    longPressTriggered: { current: false },
    close: vi.fn(),
    handleContextMenu: vi.fn(),
    handleTouchStart: vi.fn(),
    handleTouchEnd: vi.fn(),
  }),
  // Used by the memoized RoomMessageInput composer for the whisper gate.
  // Mirrors the real hook: false when not whispering, otherwise nick presence.
  useWhisperCounterpartPresent: (_roomJid: string, target: { nick: string } | null | undefined) =>
    !!target && !!mockActiveRoom?.occupants?.has(target.nick),
  // Composer gates typing notifications on "room small enough?" — mirrors the real
  // hook: occupant count strictly below the threshold.
  useRoomOccupantCountBelow: (_roomJid: string, threshold: number) =>
    (mockActiveRoom?.occupants?.size ?? 0) < threshold,
}))

vi.mock('@/hooks/useRoomJoinWarning', () => ({
  useRoomJoinWarning: () => ({ confirmJoin: () => Promise.resolve(true), warningDialog: null }),
}))

vi.mock('@/hooks/useHasHover', () => ({
  useHasHover: () => true,
  hasHover: () => true,
}))

// Mock utils
vi.mock('@/utils/presence', () => ({
  getTranslatedShowText: () => 'Online',
}))

vi.mock('@/utils/dateFormat', () => ({
  formatDateHeader: () => 'Today',
  formatTime: () => '10:00',
  getEffectiveTimeFormat: () => '24h',
}))

vi.mock('@/utils/messageUtils', () => ({
  findLastEditableMessage: (messages: RoomMessage[]) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].isOutgoing && !messages[i].isRetracted) {
        return messages[i]
      }
    }
    return null
  },
  findLastEditableMessageId: (messages: RoomMessage[]) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].isOutgoing && !messages[i].isRetracted) {
        return messages[i].id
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
        'rooms.backToRooms': 'Back to rooms',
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
vi.mock('lucide-react', () => ({
  LockKeyhole: () => null,
  LockKeyholeOpen: () => null,
  ShieldAlert: () => null,
  Ear: () => <span>Ear</span>,
  Hash: () => <span data-testid="icon-hash">Hash</span>,
  ArrowLeft: () => <span data-testid="icon-back">Back</span>,
  Users: () => <span data-testid="icon-users">Users</span>,
  SmilePlus: () => <span data-testid="icon-emoji">Emoji</span>,
  Pencil: () => <span data-testid="icon-edit">Edit</span>,
  Forward: () => <span data-testid="icon-forward">Forward</span>,
  MoreHorizontal: () => <span data-testid="icon-more">More</span>,
  Reply: () => <span data-testid="icon-reply">Reply</span>,
  CornerUpRight: () => <span aria-hidden="true" />,
  Copy: () => <span data-testid="icon-copy">Copy</span>,
  X: () => <span data-testid="icon-x">X</span>,
  ChevronRight: () => <span data-testid="icon-chevron-right">ChevronRight</span>,
  ChevronLeft: () => <span data-testid="icon-chevron-left">ChevronLeft</span>,
  MoreVertical: () => <span data-testid="icon-more-vertical">MoreVertical</span>,
  Shield: () => <span data-testid="icon-shield">Shield</span>,
  Crown: () => <span data-testid="icon-crown">Crown</span>,
  UserCheck: () => <span data-testid="icon-user-check">UserCheck</span>,
  Bell: () => <span data-testid="icon-bell">Bell</span>,
  BellOff: () => <span data-testid="icon-bell-off">BellOff</span>,
  BellRing: () => <span data-testid="icon-bell-ring">BellRing</span>,
  AtSign: () => <span data-testid="icon-at-sign">AtSign</span>,
  Check: () => <span data-testid="icon-check">Check</span>,
  ChevronDown: () => <span data-testid="icon-chevron-down">ChevronDown</span>,
  Upload: () => <span data-testid="icon-upload">Upload</span>,
  Trash2: () => <span data-testid="icon-trash">Trash</span>,
  Settings: () => <span data-testid="icon-settings">Settings</span>,
  UserPlus: () => <span data-testid="icon-user-plus">UserPlus</span>,
  UserMinus: () => <span data-testid="icon-user-minus">UserMinus</span>,
  Image: () => <span data-testid="icon-image">Image</span>,
  Type: () => <span data-testid="icon-type">Type</span>,
  Loader2: () => <span data-testid="icon-loader">Loader</span>,
  LogIn: () => <span data-testid="icon-login">LogIn</span>,
  AlertCircle: () => <span data-testid="icon-alert">Alert</span>,
  Clock: () => <span data-testid="icon-clock">Clock</span>,
  ChevronUp: () => <span data-testid="icon-chevron-up">ChevronUp</span>,
  // Room settings section icons (RoomHeader > RoomConfigModal > roomConfigSections)
  Info: () => <span>Info</span>,
  Lock: () => <span>Lock</span>,
  MessageSquare: () => <span>MessageSquare</span>,
  CalendarDays: () => <span>Calendar</span>,
  Archive: () => <span>Archive</span>,
  AlertTriangle: () => <span>AlertTriangle</span>,
  Award: () => <span>Award</span>,
  // The header menu's pin entry, which shows at the desktop width the test setup gives with the hover mock above
  Pin: () => <span>Pin</span>,
  PinOff: () => <span>PinOff</span>,
}))

// Create hoisted mock for MessageComposer (React 19: ref is a regular prop)
const { MockMessageComposer } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react')
  return {
    MockMessageComposer: function MockMessageComposer(
      { placeholder, onSend, sendDisabled, ref, pendingAttachment, onRemovePendingAttachment, value, onValueChange, onEditLastMessage, editingMessage }: {
        value?: string
        onValueChange?: (value: string) => void
        /** The real composer calls it on ArrowUp in an empty field. */
        onEditLastMessage?: () => void
        editingMessage?: { id: string } | null
        placeholder: string
        sendDisabled?: boolean
        onSend: (text: string) => void
        ref: React.Ref<unknown>
        pendingAttachment?: { file: File } | null
        onRemovePendingAttachment?: () => void
      },
    ) {
      const inputRef = React.useRef(null)
      React.useImperativeHandle(ref, () => ({
        focus: () => inputRef.current?.focus(),
        getText: () => inputRef.current?.value ?? '',
        setText: (text: string) => onValueChange?.(text),
        placeCaret: (_text: string, position: number) => inputRef.current?.setSelectionRange(position, position),
      }))
      return React.createElement('div', { 'data-testid': 'message-composer', 'data-editing': editingMessage?.id },
        onEditLastMessage && React.createElement('button', { type: 'button', onClick: onEditLastMessage }, 'Edit last message'),
        pendingAttachment && React.createElement('div', { 'data-testid': 'pending-attachment' },
          pendingAttachment.file.name,
          React.createElement('button', { type: 'button', onClick: onRemovePendingAttachment }, 'Remove attachment'),
        ),
        React.createElement('textarea', {
          'data-testid': 'message-input',
          ref: inputRef,
          placeholder,
          value,
          onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => onValueChange?.(event.target.value),
        }),
        React.createElement('button', {
          type: 'button',
          'data-testid': 'send-button',
          'aria-disabled': sendDisabled,
          onClick: () => onSend(mockSendText),
        }, 'Send')
      )
    },
  }
})

vi.mock('./OccupantPanel', () => ({
  OccupantPanel: ({ onWhisper, onClose, fullScreen }: { onWhisper?: (nick: string) => void; onClose: () => void; fullScreen?: boolean }) => (
    <div data-testid="occupant-panel" data-full-screen={!!fullScreen}>
      {onWhisper && <button type="button" onClick={() => onWhisper('Alice')}>Whisper to Alice</button>}
      <button type="button" onClick={onClose}>Close members</button>
    </div>
  ),
}))

// Mock sub-components
vi.mock('./easter-eggs/EasterEggAnimation', () => ({
  EasterEggAnimation: () => null,
}))

vi.mock('./MessageComposer', () => ({
  MessageComposer: MockMessageComposer,
  MESSAGE_INPUT_BASE_CLASSES: '',
  MESSAGE_INPUT_OVERLAY_CLASSES: '',
}))

vi.mock('./AvatarCropModal', () => ({
  AvatarCropModal: () => null,
}))

vi.mock('./InviteToRoomModal', () => ({
  InviteToRoomModal: () => null,
}))

vi.mock('./LinkPreviewCard', () => ({
  LinkPreviewCard: () => <div data-testid="link-preview">Link Preview</div>,
}))

vi.mock('./MessageAttachments', () => ({
  MessageAttachments: () => <div data-testid="message-attachments">Attachments</div>,
}))

vi.mock('./Avatar', () => ({
  Avatar: ({ name, avatarUrl }: { name: string; avatarUrl?: string }) => <div data-testid="avatar" data-name={name} data-avatar-url={avatarUrl} />,
  getConsistentTextColor: () => '#000000',
}))

describe('RoomView', () => {
  beforeEach(() => {
    // RoomMessageInput uses the real stores entry point, and cases reuse the same room JID.
    const { drafts, clearDraft } = liveRoomStore.getState()
    for (const jid of drafts.keys()) clearDraft(jid)

    // Reset mock state
    mockActiveRoom = null
    mockActiveMessages = []
    mockTypingUsers = []
    mockContacts = []
    mockIgnoredUsers = {}
    mockActiveHistoryState = undefined

    // Reset mock functions
    vi.clearAllMocks()
    mockUploadFile.mockReset()
    mockRetentionSupported = false
    mockSendText = 'test message'
    mockJoinResult.mockResolvedValue(undefined)
  })

  it('requires room encryption for protected text without fetching the URL', async () => {
    mockAccount = 'me@example.com'
    mockActiveRoom = createRoom({ omemoEligible: true })
    mockSendText = 'https://example.org/private'
    mockSendMessage.mockResolvedValue('protected-id')
    setRoomOmemo(mockAccount, mockActiveRoom.jid, true)
    const restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    const { unmount } = render(<RoomView />)
    try {
      await screen.findByText('settings.encryption.omemoDevices.protocol.legacy')
      await waitFor(() => expect(screen.getByTestId('send-button').getAttribute('aria-disabled')).toBe('false'))
      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })
      expect(mockSendMessage).toHaveBeenCalledExactlyOnceWith(mockActiveRoom.jid, mockSendText, { requireOmemoRoom: true })
      expect(mockLinkPreview).not.toHaveBeenCalled()
    } finally {
      restorePlatform()
      unmount()
      setRoomOmemo(mockAccount, mockActiveRoom.jid, false)
      mockAccount = null
    }
  })

  // Text an interruption left unconfirmed goes out again only through the send that requires room
  // encryption, never from the draft, and stays when that send is refused.
  it('retries kept protected text only encrypted and keeps it when the room is no longer protected', async () => {
    const { useToastStore } = await import('@/stores/toastStore')
    const { E2EEEncryptionRequiredError } = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
    useToastStore.setState({ toasts: [] })
    mockAccount = 'me@example.com'
    mockActiveRoom = createRoom({ omemoEligible: true })
    useRoomRetryStore.getState().add(mockAccount, mockActiveRoom.jid, { id: 'lost-1', body: 'private words' })
    mockSendMessage.mockRejectedValueOnce(new E2EEEncryptionRequiredError({ kind: 'muc', room: mockActiveRoom.jid, participants: [] }))
    const restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    const { unmount } = render(<RoomView />)
    try {
      expect(screen.getByText('private words')).toBeTruthy()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.retry' })) })
      expect(mockSendMessage).toHaveBeenCalledExactlyOnceWith(mockActiveRoom.jid, 'private words', { requireOmemoRoom: true })
      expect(useToastStore.getState().toasts.map(toast => toast.message)).toContain('chat.encryption.sendBlockedEncryptionRequired')
      expect(screen.getByText('private words')).toBeTruthy()
      expect(liveRoomStore.getState().getDraft(mockActiveRoom.jid)).toBe('')

      mockSendMessage.mockResolvedValueOnce('retried-id')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.retry' })) })
      expect(mockSendMessage).toHaveBeenLastCalledWith(mockActiveRoom.jid, 'private words', { requireOmemoRoom: true })
      expect(screen.queryByText('private words')).toBeNull()
      expect(useRoomRetryStore.getState().retries).toEqual({})
    } finally {
      restorePlatform()
      unmount()
      useRoomRetryStore.setState({ retries: {} })
      mockAccount = null
    }
  })

  // A retry takes the same room check as any protected send, so a paused room holds the text.
  it('holds kept protected text while the room check pauses sending', async () => {
    mockAccount = 'me@example.com'
    mockActiveRoom = createRoom({ omemoEligible: true })
    useRoomRetryStore.getState().add(mockAccount, mockActiveRoom.jid, { id: 'lost-1', body: 'private words' })
    setRoomOmemo(mockAccount, mockActiveRoom.jid, true)
    const ready = mockClient.e2ee.resolveOmemoRoomDevices
    const mixed = vi.fn(async () => ({
      ...await ready(),
      devices: [{ jid: 'alice@example.com', deviceId: 7, version: 'legacy', trust: 'verified' },
        { jid: 'alice@example.com', deviceId: 8, version: 'omemo2', trust: 'verified' }],
    }))
    mockClient.e2ee.resolveOmemoRoomDevices = mixed
    const restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    const { unmount } = render(<RoomView />)
    try {
      await waitFor(() => expect(mixed).toHaveBeenCalled())
      await act(async () => {})
      const retry = screen.getByRole('button', { name: 'chat.retry' }) as HTMLButtonElement
      expect(retry.disabled).toBe(true)
      await act(async () => { fireEvent.click(retry) })
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(screen.getByText('private words')).toBeTruthy()
    } finally {
      restorePlatform()
      unmount()
      mockClient.e2ee.resolveOmemoRoomDevices = ready
      setRoomOmemo(mockAccount, mockActiveRoom.jid, false)
      useRoomRetryStore.setState({ retries: {} })
      mockAccount = null
    }
  })

  // A retry under way outlasts the room view that began it, so reopening the room cannot send the
  // text a second time, and a refused retry still leaves the text for a later try.
  it('sends kept text once across leaving and reopening the room, and keeps it when refused', async () => {
    const { E2EEEncryptionRequiredError } = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
    mockAccount = 'me@example.com'
    mockActiveRoom = createRoom({ omemoEligible: true })
    useRoomRetryStore.getState().add(mockAccount, mockActiveRoom.jid, { id: 'lost-1', body: 'private words' })
    let refuse: (err: unknown) => void = () => {}
    mockSendMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject }))
    const restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    const first = render(<RoomView />)
    let second: ReturnType<typeof render> | undefined
    try {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.retry' })) })
      first.unmount()
      second = render(<RoomView />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.retry' })) })
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      await act(async () => { refuse(new E2EEEncryptionRequiredError({ kind: 'muc', room: mockActiveRoom!.jid, participants: [] })) })
      expect(screen.getByText('private words')).toBeTruthy()
      expect((screen.getByRole('button', { name: 'chat.retry' }) as HTMLButtonElement).disabled).toBe(false)
    } finally {
      restorePlatform()
      second?.unmount()
      useRoomRetryStore.setState({ retries: {} })
      mockAccount = null
    }
  })

  // A toast reports newly kept text only while the notice is out of sight: at compact width the
  // member list covers the room, which stays mounted.
  it('reports its notice of kept text on screen only while the member list leaves the room uncovered', () => {
    mockAccount = 'me@example.com'
    mockActiveRoom = createRoom({ omemoEligible: true, occupantsList: [createOccupant({ nick: 'Alice' })] })
    useRoomRetryStore.getState().add(mockAccount, mockActiveRoom.jid, { id: 'lost-1', body: 'private words' })
    const { rerender, unmount } = render(<RoomView showOccupants covered />)
    try {
      expect(roomRetriesShown(mockAccount, mockActiveRoom.jid)).toBe(false)
      rerender(<RoomView showOccupants covered={false} />)
      expect(screen.getAllByText('private words')).toHaveLength(1)
      expect(roomRetriesShown(mockAccount, mockActiveRoom.jid)).toBe(true)
    } finally {
      unmount()
      useRoomRetryStore.setState({ retries: {} })
      mockAccount = null
    }
  })

  // Like a public reply, a retry goes to the whole room, so the whisper composer does not offer it.
  // While the notice can show kept text, it alone reports newly kept text.
  it('offers kept room text, and reports its notice on screen, only while not whispering', () => {
    mockAccount = 'me@example.com'
    mockActiveRoom = createRoom({ omemoEligible: true, occupantsList: [createOccupant({ nick: 'Alice' })] })
    useRoomRetryStore.getState().add(mockAccount, mockActiveRoom.jid, { id: 'lost-1', body: 'private words' })
    const { unmount } = render(<RoomView showOccupants />)
    let mounted = true
    try {
      expect(roomRetriesShown(mockAccount, mockActiveRoom.jid)).toBe(true)
      fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
      expect(screen.queryByText('private words')).toBeNull()
      expect(screen.queryByRole('button', { name: 'chat.retry' })).toBeNull()
      expect(roomRetriesShown(mockAccount, mockActiveRoom.jid)).toBe(false)
      fireEvent.keyDown(screen.getByTestId('message-input'), { key: 'Escape' })
      expect(screen.getByText('private words')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'chat.retry' })).toBeTruthy()
      expect(roomRetriesShown(mockAccount, mockActiveRoom.jid)).toBe(true)
      unmount()
      mounted = false
      expect(roomRetriesShown(mockAccount, mockActiveRoom.jid)).toBe(false)
    } finally {
      if (mounted) unmount()
      useRoomRetryStore.setState({ retries: {} })
      mockAccount = null
    }
  })

  // Private room OMEMO is documented for desktops only, although phones register OMEMO for one-to-one chats.
  it.each([
    { shell: 'desktop', os: 'macos', offered: true },
    { shell: 'mobile', os: 'ios', offered: false },
    { shell: 'web', os: 'macos', offered: false },
  ] as const)('shows room protection on $shell: $offered', async ({ offered, ...host }) => {
    mockAccount = 'me@example.com'
    mockActiveRoom = createRoom({ omemoEligible: true })
    const restorePlatform = setPlatformForTesting(host)
    const { unmount } = render(<RoomView />)
    try {
      expect(!!screen.queryByRole('button', { name: /OMEMO/ })).toBe(offered)
    } finally {
      restorePlatform()
      unmount()
      mockAccount = null
    }
  })

  // Regression: the room send-highlight timer must not survive RoomView teardown.
  it.each([1, 2])('cancels the pending send-highlight timer on unmount after %i sends', async sends => {
    vi.useFakeTimers()
    const scheduled = vi.spyOn(globalThis, 'setTimeout')
    const cancelled = vi.spyOn(globalThis, 'clearTimeout')
    mockActiveRoom = createRoom()
    mockSendMessage.mockResolvedValue('sent-message')
    const { unmount } = render(<RoomView />)
    try {
      const handles: ReturnType<typeof setTimeout>[] = []
      for (let i = 0; i < sends; i++) {
        scheduled.mockClear()
        await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })
        expect(mockSendMessage).toHaveBeenCalledWith(mockActiveRoom.jid, mockSendText, expect.any(Object))
        const timerIndex = scheduled.mock.calls.findIndex(([, delay]) => delay === 400)
        expect(timerIndex).toBeGreaterThanOrEqual(0)
        const handle = scheduled.mock.results[timerIndex].value as ReturnType<typeof setTimeout>
        expect(cancelled).not.toHaveBeenCalledWith(handle)
        if (handles.length) expect(cancelled).toHaveBeenCalledWith(handles.at(-1))
        handles.push(handle)
      }
      unmount()
      expect(cancelled).toHaveBeenCalledWith(handles.at(-1))
      act(() => { vi.advanceTimersByTime(400) })
    } finally {
      unmount()
      scheduled.mockRestore()
      cancelled.mockRestore()
      vi.useRealTimers()
    }
  })

  it('confirms a reaction only after the send is accepted', async () => {
    mockActiveRoom = createRoom({ supportsReactions: true })
    mockActiveMessages = [createRoomMessage({ body: 'Accepted reaction', reactions: { '🔥': ['Alice'] } })]
    let accept!: () => void
    mockSendReaction.mockReturnValueOnce(new Promise<void>(resolve => { accept = resolve }))
    render(<RoomView />)
    const row = screen.getByText('Accepted reaction').closest('[data-message-id]') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: /🔥/ }))
    expect(mockSendReaction).toHaveBeenCalledOnce()
    expect(mockHaptic).not.toHaveBeenCalled()
    accept()
    await waitFor(() => expect(mockHaptic).toHaveBeenCalledWith('selection'))
  })

  describe('Empty state', () => {
    it('should render nothing when no active room', () => {
      mockActiveRoom = null

      const { container } = render(<RoomView />)

      // Should render empty or minimal content
      expect(container.textContent).toBe('')
    })
  })

  it('closes bulk moderation on Escape without replacing the room composer', async () => {
    const room = createRoom({
      supportsModeration: true,
      occupantsList: [createOccupant({ nick: 'Me', role: 'moderator', affiliation: 'member' })],
    })
    mockActiveRoom = room
    render(<RoomView />)
    const composer = screen.getByTestId('message-input')
    const draft = 'Unsent draft'
    // A quick dismissal can pass before the debounce has written a draft to the store.
    vi.useFakeTimers()
    try {
      fireEvent.change(composer, { target: { value: draft } })
      act(() => vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS))
    } finally {
      // Close the storage write window while its timer is still on the same clock.
      flushPersistentStorage()
      vi.useRealTimers()
    }
    fireEvent.click(screen.getByLabelText('rooms.roomActions'))
    fireEvent.click(within(screen.getByRole('menu')).getByText('rooms.manageRoom'))
    fireEvent.click(screen.getByText('rooms.bulkModeration'))
    expect(screen.getByRole('dialog', { name: 'rooms.bulkModeration' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('message-input')).toBe(composer)
    expect(composer).toHaveValue(draft)
    expect(liveRoomStore.getState().getDraft(room.jid)).toBe(draft)
  })

  describe('Non-joined room', () => {
    it('should show join prompt when room is not joined', () => {
      mockActiveRoom = createRoom({ joined: false })

      render(<RoomView />)

      // Should show join button
      expect(screen.getByText(/rooms.joinToParticipate/)).toBeInTheDocument()
    })

    // FLM-361: joining keeps cached history and replaces only the composer.
    // Keep the same occupants reference: joining may end without an occupant update.
    it.each([false, true])('hides join instructions while joining, then restores retry (cached: %s)', (cached) => {
      mockActiveRoom = createRoom({ joined: false, isJoining: false })
      mockActiveMessages = cached ? [createRoomMessage()] : []
      const { rerender } = render(<RoomView />)
      expect(screen.getByText('rooms.joinToParticipate')).toBeInTheDocument()
      expect(screen.getByText(cached ? 'rooms.cachedHistoryWarning' : 'rooms.notJoinedNoHistory')).toBeInTheDocument()

      mockActiveRoom = { ...mockActiveRoom, isJoining: true }
      rerender(<RoomView />)
      const joiningStatus = screen.getByText('rooms.joining').closest('[role="status"]')!
      expect(joiningStatus).toHaveAttribute('aria-live', 'polite')
      expect(joiningStatus.closest('[data-conversation-tail]')).not.toBeNull()
      if (cached) expect(screen.getByText(mockActiveMessages[0].body)).toBeInTheDocument()
      else expect(screen.getByText('rooms.noHistoryYet')).toBeInTheDocument()
      expect(screen.queryByText('rooms.joinToLoadHistory')).not.toBeInTheDocument()
      expect(screen.queryByText('rooms.joinToParticipate')).not.toBeInTheDocument()
      expect(screen.queryByText('rooms.cachedHistoryWarning')).not.toBeInTheDocument()
      expect(screen.queryByText('rooms.notJoinedNoHistory')).not.toBeInTheDocument()
      expect(screen.queryByTestId('message-input')).not.toBeInTheDocument()
      expect(mockJoinRoom).not.toHaveBeenCalled()

      mockActiveRoom = { ...mockActiveRoom, isJoining: false }
      rerender(<RoomView />)
      expect(screen.queryByText('rooms.joining')).not.toBeInTheDocument()
      expect(screen.getByText('rooms.joinToParticipate')).toBeInTheDocument()
      expect(screen.getByText(cached ? 'rooms.cachedHistoryWarning' : 'rooms.notJoinedNoHistory')).toBeInTheDocument()

      mockActiveRoom = { ...mockActiveRoom, isJoining: true }
      rerender(<RoomView />)
      expect(screen.queryByText('rooms.joinToParticipate')).not.toBeInTheDocument()
      mockActiveRoom = { ...mockActiveRoom, joined: true, isJoining: false }
      rerender(<RoomView />)
      expect(screen.queryByText('rooms.joinToParticipate')).not.toBeInTheDocument()
      expect(screen.queryByText('rooms.joining')).not.toBeInTheDocument()
      expect(screen.getByTestId('message-input')).toBeInTheDocument()
    })

    it('FLM-361: confirmed membership takes precedence over a stale joining flag', () => {
      // A defensive presentation case, not an SDK success transition: setRoomJoined
      // atomically clears isJoining. The retry journey above covers that real transition.
      mockActiveRoom = createRoom({ joined: true, isJoining: true })
      mockActiveMessages = [createRoomMessage()]
      render(<RoomView />)
      expect(screen.getByTestId('message-input')).toBeInTheDocument()
      expect(screen.getByText(mockActiveMessages[0].body)).toBeInTheDocument()
      expect(screen.queryByText('rooms.joining')).not.toBeInTheDocument()
      expect(screen.queryByText('rooms.joinToParticipate')).not.toBeInTheDocument()
      expect(screen.queryByText('rooms.cachedHistoryWarning')).not.toBeInTheDocument()
    })

    it('toasts a localized message when the join fails', async () => {
      const { useToastStore } = await import('@/stores/toastStore')
      useToastStore.setState({ toasts: [] })
      mockActiveRoom = createRoom({ joined: false })
      mockJoinRoom.mockResolvedValue(undefined)
      mockJoinResult.mockRejectedValue(
        new RoomJoinError('room@conference.example.com', 'registration-required'),
      )

      render(<RoomView />)
      fireEvent.click(screen.getByText(/rooms.joinToParticipate/))

      await waitFor(() => {
        const toasts = useToastStore.getState().toasts
        expect(toasts.some((t) => t.type === 'error' && t.message === 'rooms.membersOnly')).toBe(true)
      })
    })

    // Issue #1126: a password-protected room used to dead-end here — the join
    // failed and the user had nowhere to type the password.
    it('asks for the room password when the server refuses the join', async () => {
      const { useToastStore } = await import('@/stores/toastStore')
      useToastStore.setState({ toasts: [] })
      mockActiveRoom = createRoom({ joined: false })
      mockJoinRoom.mockResolvedValue(undefined)
      mockJoinResult
        .mockRejectedValueOnce(new RoomJoinError('room@conference.example.com', 'not-authorized'))
        .mockResolvedValue(undefined)

      render(<RoomView />)
      fireEvent.click(screen.getByText(/rooms.joinToParticipate/))

      const input = await screen.findByLabelText('rooms.roomPassword')
      fireEvent.change(input, { target: { value: ' s3cret ' } })
      fireEvent.submit(input)

      await waitFor(() => {
        // Retried with the typed password, untrimmed (passwords are opaque).
        expect(mockJoinRoom).toHaveBeenLastCalledWith(
          'room@conference.example.com',
          expect.any(String),
          { password: ' s3cret ' },
        )
      })
      expect(useToastStore.getState().toasts).toHaveLength(0)
    })
  })

  // Issue #61 preserves audience and composer eligibility when exposing newest-row Reply.
  it('requires an explicit private-mode exit before replying to a public message', async () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice' })] })
    mockActiveMessages = [createRoomMessage({ id: 'public-target', body: 'Public review question' })]
    render(<RoomView showOccupants />)
    const row = screen.getByText('Public review question').closest('[data-message-id]') as HTMLElement
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(await within(row).findByTestId('icon-reply')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
    const editor = screen.getByTestId('message-input')
    fireEvent.change(editor, { target: { value: 'Private review notes' } })
    act(() => mockDropOptions.onFileDrop(new File(['review notes'], 'notes.txt')))
    expect(within(row).queryByTestId('icon-reply')).toBeNull()
    expect(editor).toHaveValue('Private review notes')
    expect(screen.getByTestId('pending-attachment')).toHaveTextContent('notes.txt')
    expect(editor).toHaveAttribute('placeholder', 'rooms.whisperPlaceholder')
    expect(mockSendMessage).not.toHaveBeenCalled()
    expect(mockSendWhisper).not.toHaveBeenCalled()
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(screen.getByTestId('message-input')).toHaveAttribute('placeholder', 'chat.messageRoom')
    expect(screen.getByTestId('message-input')).toHaveValue('')
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(within(row).getByTestId('icon-reply')).toBeInTheDocument()
  })

  it('keeps the room edit draft until editing finishes instead of staging a reply', async () => {
    mockActiveRoom = createRoom()
    mockActiveMessages = [createRoomMessage({ id: 'edit-target', body: 'Original review note', isOutgoing: true })]
    render(<RoomView />)
    const row = screen.getByText('Original review note').closest('[data-message-id]') as HTMLElement
    fireEvent.keyDown(document, { key: 'Tab' })
    fireEvent.click((await within(row).findByTestId('icon-edit')).closest('button')!)
    const editor = screen.getByTestId('message-input')
    fireEvent.change(editor, { target: { value: 'Unfinished correction' } })
    expect(within(row).queryByTestId('icon-reply')).toBeNull()
    expect(editor).toHaveValue('Unfinished correction')
    expect(mockSendMessage).not.toHaveBeenCalled()
    expect(mockSendCorrection).not.toHaveBeenCalled()
  })

  // A room correction goes out in cleartext, so a message sent encrypted keeps its text as sent.
  it('offers neither the Edit action nor edit-last for a room message sent encrypted', async () => {
    mockActiveRoom = createRoom()
    mockActiveMessages = [createRoomMessage({
      id: 'sealed-target', body: 'Sealed review note', isOutgoing: true, securityContext: { protocolId: 'omemo:2', trust: 'tofu' },
    })]
    const activeMessages = vi.spyOn(liveRoomStore.getState(), 'activeMessages').mockImplementation(() => mockActiveMessages)
    try {
      render(<RoomView />)
      const row = screen.getByText('Sealed review note').closest('[data-message-id]') as HTMLElement
      fireEvent.keyDown(document, { key: 'Tab' })
      await waitFor(() => expect(row.querySelector('[data-message-toolbar]')).toBeInTheDocument())
      expect(within(row).queryByTestId('icon-edit')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Edit last message' }))
      expect(screen.getByTestId('message-composer')).not.toHaveAttribute('data-editing')
      expect(mockSendCorrection).not.toHaveBeenCalled()
    } finally {
      activeMessages.mockRestore()
    }
  })

  it('opens edit-last on a room message sent in cleartext', () => {
    mockActiveRoom = createRoom()
    mockActiveMessages = [createRoomMessage({ id: 'plain-target', body: 'Plain review note', isOutgoing: true })]
    const activeMessages = vi.spyOn(liveRoomStore.getState(), 'activeMessages').mockImplementation(() => mockActiveMessages)
    try {
      render(<RoomView />)
      fireEvent.click(screen.getByRole('button', { name: 'Edit last message' }))
      expect(screen.getByTestId('message-composer')).toHaveAttribute('data-editing', 'plain-target')
    } finally {
      activeMessages.mockRestore()
    }
  })

  it.each([false, true])('does not offer Reply on cached room history while joining=%s', async isJoining => {
    mockActiveRoom = createRoom({ joined: false, isJoining })
    mockActiveMessages = [createRoomMessage({ id: 'cached-target', body: 'Cached review question' })]
    render(<RoomView />)
    const row = screen.getByText('Cached review question').closest('[data-message-id]') as HTMLElement
    fireEvent.keyDown(document, { key: 'Tab' })
    await waitFor(() => expect(row.querySelector('[data-message-toolbar]')).toBeInTheDocument())
    expect(within(row).queryByTestId('icon-reply')).toBeNull()
    expect(screen.queryByTestId('message-input')).not.toBeInTheDocument()
  })

  it('composes mobile members outside the covered room and returns to a focused whisper composer', () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice' })] })
    vi.mocked(occupantsCoverRoom).mockReturnValueOnce(true)
    function MobileRoom() {
      const [open, setOpen] = React.useState(true)
      return <RoomView showOccupants={open} onShowOccupantsChange={setOpen} covered={open}
        renderMobileOccupants={open ? (panel) => <div data-testid="mobile-pane">{panel}</div> : undefined}
        onCloseMobileOccupants={() => setOpen(false)} />
    }
    render(<MobileRoom />)
    const pane = screen.getByTestId('mobile-pane')
    expect(pane.closest('[inert], [aria-hidden="true"]')).toBeNull()
    expect(screen.getByTestId('occupant-panel')).toHaveAttribute('data-full-screen', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
    expect(screen.queryByTestId('mobile-pane')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-input')).toHaveAttribute('placeholder', 'rooms.whisperPlaceholder')
    expect(screen.getByTestId('message-input')).toHaveFocus()
    expect(screen.getByTestId('message-input').closest('[inert]')).toBeNull()
  })

  it('confirms before uploading a whisper file and keeps the send private', async () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice' })] })
    mockUploadFile.mockResolvedValue({ url: 'https://upload.example.com/private.pdf', name: 'private.pdf' })
    render(<RoomView showOccupants />)
    fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
    act(() => mockDropOptions.onFileDrop(new File(['x'], 'private.pdf')))
    const getRoom = vi.spyOn(liveRoomStore.getState(), 'getRoom').mockImplementation(() => mockActiveRoom ?? undefined)
    fireEvent.click(screen.getByTestId('send-button'))
    expect(await screen.findByText('rooms.whisperAttachmentWarning')).toBeInTheDocument()
    expect(mockUploadFile).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'rooms.sendPrivateMessage' })) })
    expect(mockUploadFile).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({ suggestedRetentionSeconds: 86400 }))
    expect(mockSendWhisper).toHaveBeenCalledWith(mockActiveRoom.jid, 'Alice', 'test message', { attachment: { url: 'https://upload.example.com/private.pdf', name: 'private.pdf' } })
    expect(mockSendMessage).not.toHaveBeenCalled()
    getRoom.mockRestore()
  })

  it('cancels a whisper attachment without uploading', async () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice' })] })
    render(<RoomView showOccupants />)
    fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
    act(() => mockDropOptions.onFileDrop(new File(['x'], 'private.pdf')))
    const getRoom = vi.spyOn(liveRoomStore.getState(), 'getRoom').mockImplementation(() => mockActiveRoom ?? undefined)
    fireEvent.click(screen.getByTestId('send-button'))
    await screen.findByText('rooms.whisperAttachmentWarning')
    await act(async () => { fireEvent.click(within(screen.getByText('rooms.whisperAttachmentTitle').parentElement!).getByRole('button', { name: 'common.cancel' })) })
    await waitFor(() => expect(screen.queryByText('rooms.whisperAttachmentTitle')).not.toBeInTheDocument())
    expect(mockUploadFile).not.toHaveBeenCalled()
    expect(mockSendWhisper).not.toHaveBeenCalled()
    getRoom.mockRestore()
  })

  it.each([true, false])('sends a file-only whisper and reports applied retention only for advertised support (%s)', async advertised => {
    const { useToastStore } = await import('@/stores/toastStore')
    useToastStore.setState({ toasts: [] })
    mockRetentionSupported = advertised
    mockSendText = ''
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice' })] })
    mockUploadFile.mockImplementation(async (_file, options) => {
      options.onRetentionApplied(3600)
      return { url: 'https://upload.example.com/private.pdf' }
    })
    render(<RoomView showOccupants />)
    fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
    act(() => mockDropOptions.onFileDrop(new File(['x'], 'private.pdf')))
    const getRoom = vi.spyOn(liveRoomStore.getState(), 'getRoom').mockImplementation(() => mockActiveRoom ?? undefined)
    fireEvent.click(screen.getByTestId('send-button'))
    await screen.findByText('rooms.whisperAttachmentWarning')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'rooms.sendPrivateMessage' })) })
    expect(mockSendWhisper).toHaveBeenCalledWith(mockActiveRoom.jid, 'Alice', 'https://upload.example.com/private.pdf', { attachment: { url: 'https://upload.example.com/private.pdf' } })
    expect(useToastStore.getState().toasts.at(-1)?.message).toBe(advertised ? 'rooms.whisperAttachmentRetention' : 'rooms.whisperAttachmentWarning')
    getRoom.mockRestore()
  })

  it.each(['text', 'confirmation', 'upload'])('follows the captured occupant after nickname recycling during %s', async phase => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice', occupantId: 'alice-1' })] })
    let finish!: (attachment: { url: string }) => void
    mockUploadFile.mockReturnValue(new Promise(resolve => { finish = resolve }))
    render(<RoomView showOccupants />)
    fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
    if (phase !== 'text') act(() => mockDropOptions.onFileDrop(new File(['x'], 'private.pdf')))
    const getRoom = vi.spyOn(liveRoomStore.getState(), 'getRoom').mockImplementation(() => mockActiveRoom ?? undefined)
    const rename = () => {
      mockActiveRoom = createRoom({ occupantsList: [
        createOccupant({ nick: 'Alice', occupantId: 'alice-2' }),
        createOccupant({ nick: 'Alice2', occupantId: 'alice-1' }),
      ] })
    }
    if (phase === 'text') rename()
    fireEvent.click(screen.getByTestId('send-button'))
    if (phase !== 'text') {
      await screen.findByText('rooms.whisperAttachmentWarning')
      if (phase === 'confirmation') rename()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'rooms.sendPrivateMessage' })) })
      expect(mockUploadFile).toHaveBeenCalledOnce()
      if (phase === 'upload') rename()
      await act(async () => { finish({ url: 'https://upload.example.com/private.pdf' }) })
      expect(mockSendWhisper).toHaveBeenCalledWith(mockActiveRoom!.jid, 'Alice2', 'test message',
        { attachment: { url: 'https://upload.example.com/private.pdf' } })
    } else {
      await waitFor(() => expect(mockSendWhisper).toHaveBeenCalledWith(mockActiveRoom!.jid, 'Alice2', 'test message'))
    }
    expect(mockSendMessage).not.toHaveBeenCalled()
    getRoom.mockRestore()
  })

  it('does not send an uploaded file to a recycled occupant nickname', async () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice', occupantId: 'alice-1' })] })
    let finish!: (attachment: { url: string }) => void
    mockUploadFile.mockReturnValue(new Promise(resolve => { finish = resolve }))
    render(<RoomView showOccupants />)
    fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
    act(() => mockDropOptions.onFileDrop(new File(['x'], 'private.pdf')))
    const getRoom = vi.spyOn(liveRoomStore.getState(), 'getRoom').mockImplementation(() => mockActiveRoom ?? undefined)
    fireEvent.click(screen.getByTestId('send-button'))
    await screen.findByText('rooms.whisperAttachmentWarning')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'rooms.sendPrivateMessage' })) })
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice', occupantId: 'alice-2' })] })
    await act(async () => { finish({ url: 'https://upload.example.com/private.pdf' }) })
    expect(mockSendWhisper).not.toHaveBeenCalled()
    expect(mockSendMessage).not.toHaveBeenCalled()
    getRoom.mockRestore()
  })

  it('keeps the desktop member panel open when entering whisper mode', () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant({ nick: 'Alice' })] })
    const close = vi.fn()
    render(<RoomView showOccupants onShowOccupantsChange={close} />)
    expect(screen.getByTestId('occupant-panel')).toHaveAttribute('data-full-screen', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Whisper to Alice' }))
    expect(screen.getByTestId('message-input')).toHaveAttribute('placeholder', 'rooms.whisperPlaceholder')
    expect(screen.getByTestId('occupant-panel')).toBeInTheDocument()
    expect(close).not.toHaveBeenCalled()
  })

  describe('With active room', () => {
    beforeEach(() => {
      mockActiveRoom = createRoom({
        joined: false,
        occupantsList: [createOccupant()],
      })
    })

    it('should render room header with room name', () => {
      render(<RoomView />)

      expect(screen.getByText('Test Room')).toBeInTheDocument()
    })

    it('renders the composer in a joined room', () => {
      mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
      render(<RoomView />)
      expect(screen.getByRole('textbox')).toBeVisible()
    })

    it('should show back button when onBack is provided', () => {
      const onBack = vi.fn()
      render(<RoomView onBack={onBack} />)

      const backButton = screen.getByLabelText(/Back to/)
      expect(backButton).toBeInTheDocument()
    })

    it('should show occupant count in header', () => {
      mockActiveRoom = createRoom({
        joined: false,
        occupantsList: [
          createOccupant({ nick: 'Alice', jid: 'alice@example.com' }),
          createOccupant({ nick: 'Bob', jid: 'bob@example.com' }),
        ],
      })

      render(<RoomView />)

      // Should show "2 members" or similar
      expect(screen.getByText(/2/)).toBeInTheDocument()
    })
  })

  it('renders a collapsed room-message fade while toolbar hover intent is inactive', async () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
    mockActiveMessages = [createRoomMessage({
      id: 'room-hover-fade',
      body: 'A long room message\n'.repeat(50),
    })]
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(600)
    try {
      const { container } = render(<RoomView />)
      const row = container.querySelector('[data-message-id="room-hover-fade"][data-message-body]')!
      expect(row).toHaveClass('message-hover-surface')
      expect(row).not.toHaveAttribute('data-hover-disabled')
      expect(row.querySelector('[data-message-toolbar]')).toBeNull()
      expect(row.querySelector('.max-h-\\[500px\\]')).toBeInTheDocument()
      expect(row.querySelector('.pointer-events-none[style]')).toBeInTheDocument()
      expect(row.querySelector('[data-message-actions-trigger]')).toBeInTheDocument()
    } finally {
      height.mockRestore()
    }
  })

  describe('Message rendering', () => {
    beforeEach(() => {
      mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
    })

    it('renders each message with its sender nickname', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', body: 'Hello everyone!' }),
        createRoomMessage({ id: 'msg-2', nick: 'Bob', body: 'Hi Alice!', from: 'room@conference.example.com/Bob' }),
      ]

      render(<RoomView />)

      const aliceRow = screen.getByText('Hello everyone!').closest<HTMLElement>('[data-message-body]')!
      const bobRow = screen.getByText('Hi Alice!').closest<HTMLElement>('[data-message-body]')!
      expect(within(aliceRow).getByText('Alice')).toBeVisible()
      expect(within(bobRow).getByText('Bob')).toBeVisible()
    })

    it('shows the full occupant nickname when a reply’s original message is unavailable', () => {
      const room = createRoom()
      mockActiveRoom = room
      mockActiveMessages = [createRoomMessage({
        id: 'bob-reply',
        roomJid: room.jid,
        nick: 'Bob',
        from: `${room.jid}/Bob`,
        body: 'Thanks, that covers the morning.',
        replyTo: {
          id: 'alice-plan',
          to: `${room.jid}/Alice/Work`,
          fallbackBody: 'I can take the morning shift.',
        },
      })]

      render(<RoomView />)

      const quote = screen.getByRole('button', { name: /I can take the morning shift\./ })
      expect(quote).toHaveAccessibleName('Alice/Work I can take the morning shift.')
    })

    it('renders /me as an action with the sender in the body', () => {
      mockActiveMessages = [createRoomMessage({ id: 'msg-1', body: '/me waves hello' })]

      render(<RoomView />)

      expect(screen.getByText('waves hello')).toHaveTextContent('Alice waves hello')
      expect(screen.queryByText('/me waves hello')).not.toBeInTheDocument()
    })

    it('labels only the corrected message', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', body: 'The meeting moved to Friday.', isEdited: true }),
        createRoomMessage({ id: 'msg-2', body: 'I can make it.' }),
      ]

      render(<RoomView />)

      expect(screen.getByText('The meeting moved to Friday.').closest('[data-msg-text]')).toHaveTextContent('chat.edited')
      expect(screen.getByText('I can make it.').closest('[data-msg-text]')).not.toHaveTextContent('chat.edited')
    })

    it('replaces a retracted message with the deletion placeholder', () => {
      mockActiveMessages = [createRoomMessage({
        id: 'msg-1',
        body: 'Original message',
        isRetracted: true,
        retractedAt: new Date('2024-01-15T10:01:00Z'),
      })]

      render(<RoomView />)

      expect(screen.getByText('chat.messageDeleted').closest('[data-message-body]')).toHaveAttribute('data-message-id', 'msg-1')
      expect(screen.queryByText('Original message')).not.toBeInTheDocument()
    })
  })

  describe('Typing indicator', () => {
    beforeEach(() => {
      mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
      mockActiveMessages = [createRoomMessage({ id: 'msg-1', body: 'Hello!' })]
    })

    it('shows the nickname of the person typing', () => {
      mockTypingUsers = ['Alice']
      render(<RoomView />)

      expect(screen.getByText('Alice is typing...')).toBeVisible()
    })

    it('keeps the typing pill hidden when idle, including after typing stops', () => {
      const { container, rerender } = render(<RoomView />)
      expect(container.querySelector('[data-typing-pill]')).not.toBeInTheDocument()

      mockTypingUsers = ['Alice']
      rerender(<RoomView />)
      expect(container.querySelector('[data-typing-pill]')).toBeInTheDocument()

      mockTypingUsers = []
      rerender(<RoomView />)
      expect(container.querySelector('[data-typing-pill]')).not.toBeInTheDocument()
    })
  })

  it('highlights a mention within the rendered message', () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
    mockActiveMessages = [createRoomMessage({
      id: 'msg-1',
      body: 'Hey @Me, can you check this?',
      mentions: [{ type: 'mention', begin: 4, end: 7, uri: 'xmpp:room@conference.example.com/Me' }],
    })]

    render(<RoomView />)

    const mention = screen.getByText('@Me')
    expect(mention).toHaveAttribute('data-mention', 'Me')
    expect(mention.closest('[data-msg-text]')).toHaveTextContent('Hey @Me, can you check this?')
  })

  it('shows room reactor nicknames including our own nick in the sheet', () => {
    vi.useFakeTimers()
    try {
      mockActiveRoom = createRoom({ supportsReactions: true, occupantsList: [createOccupant()] })
      mockActiveMessages = [createRoomMessage({ id: 'reactor-fixture', nick: 'Bob', occupantId: 'occ-bob', body: 'Reaction fixture', reactions: { '🔥': ['Alice', 'Me'] } })]
      render(<RoomView />)
      const chip = screen.getByText('🔥').closest('button')!
      fireEvent.touchStart(chip)
      act(() => vi.advanceTimersByTime(500))
      const sheet = screen.getByRole('dialog', { name: 'chat.reactions' })
      expect(within(sheet).getByText('Alice')).toBeInTheDocument()
      expect(within(sheet).getByText('Me')).toBeInTheDocument()
      expect(within(sheet).queryByText('room@conference.example.com/Alice')).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('preserves complete reactor nicknames and avatars', () => {
    vi.useFakeTimers()
    try {
      mockActiveRoom = createRoom({ supportsReactions: true, occupantsList: [
        createOccupant({ nick: 'Alice/Work', jid: undefined, avatar: '/alice-work.png' }),
        createOccupant({ nick: 'Alice@Work', jid: undefined, avatar: '/alice-at-work.png' }),
        createOccupant({ nick: 'Work', avatar: '/wrong.png' }),
      ] })
      const nicks = ['Alice/Work', 'Alice@Work']
      mockActiveMessages = [createRoomMessage({ id: 'reactor-nicks', nick: 'Bob', body: 'Nickname fixture', reactions: {
        '🔥': nicks,
      } })]
      render(<RoomView />)
      fireEvent.touchStart(screen.getByText('🔥').closest('button')!)
      act(() => vi.advanceTimersByTime(500))
      const sheet = screen.getByRole('dialog', { name: 'chat.reactions' })
      const avatars = within(sheet).getAllByTestId('avatar')
      for (const [index, nick] of nicks.entries()) {
        expect(within(sheet).getByText(nick)).toBeInTheDocument()
        expect(avatars[index]).toHaveAttribute('data-name', nick)
        expect(avatars[index]).toHaveAttribute('data-avatar-url', index === 0 ? '/alice-work.png' : '/alice-at-work.png')
      }
      expect(within(sheet).queryByText('Work')).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('displays the reactions and counts on the message they belong to', () => {
    mockActiveRoom = createRoom({ supportsReactions: true, occupantsList: [createOccupant()] })
    mockActiveMessages = [createRoomMessage({
      id: 'msg-1',
      body: 'Great news!',
      reactions: { '👍': ['Alice', 'Me'], '❤️': ['Bob'] },
    })]

    render(<RoomView />)

    const row = within(screen.getByText('Great news!').closest<HTMLElement>('[data-message-body]')!)
    expect(row.getByRole('button', { name: /^👍\s*2$/ })).toBeVisible()
    expect(row.getByRole('button', { name: /^❤️\s*1$/ })).toBeVisible()
  })

  it('offers edit on the hovered own message but not on an incoming message', async () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
    mockActiveMessages = [
      createRoomMessage({ id: 'msg-1', body: 'From Alice' }),
      createRoomMessage({ id: 'msg-2', body: 'My message', isOutgoing: true, nick: 'Me', from: 'room@conference.example.com/Me' }),
    ]

    render(<RoomView />)

    const incoming = screen.getByText('From Alice').closest<HTMLElement>('[data-message-body]')!
    const outgoing = screen.getByText('My message').closest<HTMLElement>('[data-message-body]')!
    fireEvent.mouseEnter(incoming)
    await waitFor(() => expect(incoming.querySelector('[data-message-toolbar]')).toHaveClass('opacity-100'))
    expect(within(incoming).queryByRole('button', { name: 'chat.editMessage' })).not.toBeInTheDocument()

    fireEvent.mouseLeave(incoming)
    fireEvent.mouseEnter(outgoing)
    await waitFor(() => expect(outgoing.querySelector('[data-message-toolbar]')).toHaveClass('opacity-100'))
    expect(within(outgoing).getByRole('button', { name: 'chat.editMessage' })).toBeEnabled()
  })

  describe('Snapshots', () => {
    it('should match snapshot for empty room', () => {
      mockActiveRoom = null

      const { container } = render(<RoomView />)
      expect(container).toMatchSnapshot()
    })

    // FLM-168: a room not being retrieved must preserve its name and subtitle.
    it('keeps the non-joined room header without a retrieval signal', () => {
      mockActiveRoom = createRoom({ joined: false })

      const { container } = render(<RoomView />)
      const header = container.querySelector('header')!
      expect(within(header).getByText(mockActiveRoom!.name)).toBeInTheDocument()
      expect(within(header).getByText(mockActiveRoom!.jid)).toBeInTheDocument()
      expect(screen.queryByTestId('update-text')).toBeNull()
      expect(screen.queryByTestId('update-icon')).toBeNull()
    })
  })

  it('renders the incoming and outgoing history in timeline order', () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
    mockActiveMessages = [
      createRoomMessage({ id: 'msg-1', body: 'The room is ready.' }),
      createRoomMessage({
        id: 'msg-2',
        nick: 'Me',
        from: 'room@conference.example.com/Me',
        body: 'Thanks for setting it up!',
        isOutgoing: true,
        timestamp: new Date('2024-01-15T10:01:00Z'),
      }),
    ]

    const { container } = render(<RoomView />)
    const bodies = Array.from(container.querySelectorAll('[data-message-list] [data-msg-text]'), body => body.textContent)
    expect(bodies).toEqual(['The room is ready.', 'Thanks for setting it up!'])
  })

  it('places the typing pill outside room history, before the composer', () => {
    mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
    mockTypingUsers = ['Alice']
    mockActiveMessages = [createRoomMessage({ id: 'msg-1', body: 'Hello!' })]

    const { container } = render(<RoomView />)

    const pill = container.querySelector('[data-typing-pill]')!
    const message = screen.getByText('Hello!')
    const composer = screen.getByRole('textbox')
    expect(pill).toBeInTheDocument()
    expect(pill.closest('[data-message-list]')).toBeNull()
    expect(message.compareDocumentPosition(pill)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(pill.compareDocumentPosition(composer)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  describe('Upload-on-send privacy protection', () => {
    /**
     * These tests verify the critical privacy protection behavior for room messages:
     * Files are only uploaded to the server when the user explicitly clicks Send,
     * NOT when they drag-and-drop a file into the window.
     *
     * This prevents accidental data leakage if someone drags a file over
     * the window by mistake.
     */

    beforeEach(() => {
      mockActiveRoom = createRoom({ occupantsList: [createOccupant()] })
      window.HTMLElement.prototype.scrollTo = vi.fn()
    })

    // FLM-16: restore the empty suite's upload-on-send privacy contract.
    const createPrivateFile = () => new File(['Confidential meeting notes'], 'meeting-notes.txt', { type: 'text/plain' })

    it('stages a dropped file without uploading or sending it', () => {
      const file = createPrivateFile()
      render(<RoomView />)

      act(() => mockDropOptions.onFileDrop(file))

      expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)
      expect(mockUploadFile).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(mockSendWhisper).not.toHaveBeenCalled()
    })

    it('removes a staged file without uploading it on the next send', async () => {
      render(<RoomView />)
      act(() => mockDropOptions.onFileDrop(createPrivateFile()))

      fireEvent.click(screen.getByRole('button', { name: 'Remove attachment' }))
      expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
      expect(mockUploadFile).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()

      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })

      expect(mockSendMessage).toHaveBeenCalledExactlyOnceWith('room@conference.example.com', 'test message', { replyTo: undefined, references: undefined, attachment: undefined })
      expect(mockUploadFile).not.toHaveBeenCalled()
    })

    it('uploads only on Send and waits for the attachment before sending', async () => {
      const file = createPrivateFile()
      const attachment: FileAttachment = { url: 'https://upload.example.com/meeting-notes.txt', name: file.name, mediaType: file.type, size: file.size }
      let finishUpload!: (attachment: FileAttachment) => void
      mockUploadFile.mockReturnValueOnce(new Promise<FileAttachment>(resolve => { finishUpload = resolve }))
      render(<RoomView />)
      act(() => mockDropOptions.onFileDrop(file))
      expect(mockUploadFile).not.toHaveBeenCalled()

      fireEvent.click(screen.getByTestId('send-button'))

      expect(mockUploadFile).toHaveBeenCalledExactlyOnceWith(file)
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)

      await act(async () => { finishUpload(attachment) })

      expect(mockSendMessage).toHaveBeenCalledExactlyOnceWith('room@conference.example.com', 'test message', { replyTo: undefined, references: undefined, attachment })
      expect(mockSendWhisper).not.toHaveBeenCalled()
      expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    })

    it('keeps a failed upload staged without sending or retrying automatically', async () => {
      const file = createPrivateFile()
      mockUploadFile.mockResolvedValueOnce(null)
      render(<RoomView />)
      act(() => mockDropOptions.onFileDrop(file))

      await act(async () => { fireEvent.click(screen.getByTestId('send-button')) })

      expect(mockUploadFile).toHaveBeenCalledExactlyOnceWith(file)
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(mockSendWhisper).not.toHaveBeenCalled()
      expect(screen.getByTestId('pending-attachment')).toHaveTextContent(file.name)
    })
  })

  describe('Loading state', () => {
    it('FLM-361: shows a neutral empty history and joining footer before membership', () => {
      mockActiveRoom = createRoom({
        isJoining: true,
        joined: false,
      })
      mockActiveMessages = []

      render(<RoomView />)

      // Should show joining message
      expect(screen.getByText('rooms.joining')).toBeInTheDocument()
      expect(screen.getByText('rooms.noHistoryYet')).toBeInTheDocument()
      expect(screen.queryByText('chat.noMessages')).not.toBeInTheDocument()
      // The footer spinner is decorative; the status owns the announcement.
      expect(screen.getByTestId('icon-loader')).toBeInTheDocument()
    })

    it('should show empty state immediately when room is joined but no messages (SDK loads in background)', () => {
      // With the headless SDK architecture, we never show a loading spinner for cache
      // The SDK auto-loads cache in the background, UI just renders what's in the store
      mockActiveRoom = createRoom({
        isJoining: false,
        joined: true,
      })
      mockActiveMessages = []

      render(<RoomView />)

      // Should show empty state, not loading spinner
      expect(screen.queryByText('chat.loadingMessages')).not.toBeInTheDocument()
      expect(screen.getByText('chat.noMessages')).toBeInTheDocument()
    })

    it('should show messages when room is joined and has messages', () => {
      mockActiveRoom = createRoom({
        isJoining: false,
        joined: true,
        occupantsList: [createOccupant()],
      })
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', body: 'Hello everyone!' }),
      ]

      render(<RoomView />)

      // Should not show loading
      expect(screen.queryByText('rooms.joining')).not.toBeInTheDocument()
      expect(screen.queryByText('chat.loadingMessages')).not.toBeInTheDocument()
      // Should show message
      expect(screen.getByText('Hello everyone!')).toBeInTheDocument()
    })
  })

  describe('Ignored user message filtering', () => {
    const ROOM_JID = 'room@conference.example.com'

    beforeEach(() => {
      mockActiveRoom = createRoom({
        jid: ROOM_JID,
        isJoining: false,
        joined: true,
        occupantsList: [
          createOccupant({ nick: 'Alice' }),
          createOccupant({ nick: 'Bob' }),
        ],
      })
    })

    it('hides the complete Spam row while retaining ordinary deletion rows and internal history', () => {
      const spam = createRoomMessage({ id: 'spam', nick: 'Alice', body: 'Hidden spam row', isRetracted: true, isModerated: true, moderationReason: '  sPaM  ' })
      mockActiveMessages = [
        spam,
        createRoomMessage({ id: 'ordinary', nick: 'Bob', body: 'Ordinary deletion', isRetracted: true, isModerated: true, moderationReason: 'Off topic' }),
        createRoomMessage({ id: 'self', nick: 'Bob', body: 'Self deletion', isRetracted: true, moderationReason: 'Spam' }),
        createRoomMessage({ id: 'not-exact', nick: 'Bob', body: 'Other reason', isRetracted: true, isModerated: true, moderationReason: 'Not Spam' }),
      ]
      render(<RoomView />)
      expect(document.querySelector('[data-message-row-id="spam"]')).toBeNull()
      expect(document.querySelector('[data-message-row-id="ordinary"]')).not.toBeNull()
      expect(document.querySelector('[data-message-row-id="self"]')).not.toBeNull()
      expect(document.querySelector('[data-message-row-id="not-exact"]')).not.toBeNull()
      expect(mockActiveMessages).toHaveLength(4)
      expect(mockActiveMessages[0]).toBe(spam)
    })

    it('keeps manual history loading accessible after all loaded rows become Spam', () => {
      const message = createRoomMessage({ id: 'spam', body: 'Spam before moderation' })
      mockActiveMessages = [message]
      mockActiveHistoryState = { isLoading: false, isHistoryComplete: false }
      const { rerender } = render(<RoomView />)
      expect(screen.getByText(message.body)).toBeInTheDocument()

      const spam = { ...message, isRetracted: true, isModerated: true, moderationReason: 'Spam' }
      mockActiveMessages = [spam]
      rerender(<RoomView />)

      expect(screen.queryByText(message.body)).not.toBeInTheDocument()
      expect(document.querySelector('[data-message-row-id="spam"]')).toBeNull()
      const loadEarlier = screen.getByRole('button', { name: 'chat.loadEarlierMessages' })
      expect(loadEarlier).toBeEnabled()
      expect(loadEarlier.tabIndex).toBe(0)
      loadEarlier.focus()
      expect(loadEarlier).toHaveFocus()
      expect(mockFetchOlderHistory).not.toHaveBeenCalled()

      fireEvent.click(loadEarlier)
      expect(mockFetchOlderHistory).toHaveBeenCalledTimes(1)
      mockActiveHistoryState = { isLoading: true, isHistoryComplete: false }
      rerender(<RoomView />)
      expect(screen.getByRole('button', { name: 'chat.loadEarlierMessages' })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: 'chat.loadEarlierMessages' }))
      expect(mockFetchOlderHistory).toHaveBeenCalledTimes(1)

      mockActiveMessages = [
        { ...spam, id: 'older-spam', timestamp: new Date('2024-01-14T10:00:00Z') },
        spam,
      ]
      mockActiveHistoryState = { isLoading: false, isHistoryComplete: false }
      rerender(<RoomView />)
      expect(screen.getByRole('button', { name: 'chat.loadEarlierMessages' })).toBeEnabled()
      expect(mockFetchOlderHistory).toHaveBeenCalledTimes(1)
      expect(mockActiveMessages).toEqual([expect.objectContaining({ id: 'older-spam' }), spam])

      fireEvent.click(screen.getByRole('button', { name: 'chat.loadEarlierMessages' }))
      expect(mockFetchOlderHistory).toHaveBeenCalledTimes(2)
      mockActiveHistoryState = { isLoading: false, isHistoryComplete: true }
      rerender(<RoomView />)
      expect(screen.queryByRole('button', { name: 'chat.loadEarlierMessages' })).not.toBeInTheDocument()
    })

    it.each([
      { joined: true, supportsMAM: false },
      { joined: false, supportsMAM: true },
    ])('does not offer empty-window history loading for room %j', roomState => {
      mockActiveRoom = createRoom(roomState)
      mockActiveMessages = [createRoomMessage({
        isRetracted: true, isModerated: true, moderationReason: 'Spam',
      })]
      mockActiveHistoryState = { isLoading: false, isHistoryComplete: false }
      render(<RoomView />)

      expect(screen.queryByRole('button', { name: 'chat.loadEarlierMessages' })).not.toBeInTheDocument()
      expect(mockFetchOlderHistory).not.toHaveBeenCalled()
    })

    it('should filter out messages from user ignored by occupantId', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Alice', body: 'Alice says hi', occupantId: 'occ-alice' }),
        createRoomMessage({ id: 'msg-2', nick: 'Bob', body: 'Bob says hello', occupantId: 'occ-bob' }),
      ]
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'occ-alice', displayName: 'Alice' }],
      }

      render(<RoomView />)

      expect(screen.queryByText('Alice says hi')).not.toBeInTheDocument()
      expect(screen.getByText('Bob says hello')).toBeInTheDocument()
    })

    it('should filter out messages from user ignored by nick', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Alice', body: 'Alice message' }),
        createRoomMessage({ id: 'msg-2', nick: 'Bob', body: 'Bob message' }),
      ]
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'Alice', displayName: 'Alice' }],
      }

      render(<RoomView />)

      expect(screen.queryByText('Alice message')).not.toBeInTheDocument()
      expect(screen.getByText('Bob message')).toBeInTheDocument()
    })

    it('hides a reply quoting an ignored nickname containing a slash', () => {
      const nick = 'Alice/Work'
      const quoted = createRoomMessage({ id: 'alice-plan', nick, from: `${ROOM_JID}/${nick}`, body: 'I can take the morning shift.' })
      const reply = createRoomMessage({
        id: 'bob-reply',
        nick: 'Bob',
        from: `${ROOM_JID}/Bob`,
        body: 'Thanks, that covers the morning.',
        replyTo: { id: quoted.id, to: quoted.from, fallbackBody: quoted.body },
      })
      const unrelated = createRoomMessage({ id: 'bob-reminder', nick: 'Bob', from: reply.from, body: 'The office closes at six.' })
      mockActiveMessages = [quoted, reply, unrelated]

      const { container, rerender } = render(<RoomView />)
      const replyRow = () => container.querySelector(`[data-message-row-id="${reply.id}"]`)
      expect(replyRow()).toHaveTextContent(reply.body)

      mockIgnoredUsers = { [ROOM_JID]: [{ identifier: nick, displayName: nick }] }
      rerender(<RoomView />)

      expect(replyRow()).not.toBeInTheDocument()
      expect(container.querySelector(`[data-message-row-id="${unrelated.id}"]`)).toHaveTextContent(unrelated.body)
    })

    it('should filter out messages from user ignored by JID via nickToJidCache', () => {
      const nickToJidCache = new Map([['Alice', 'alice@example.com']])
      mockActiveRoom = createRoom({
        jid: ROOM_JID,
        isJoining: false,
        joined: true,
        nickToJidCache,
        occupantsList: [
          createOccupant({ nick: 'Alice' }),
          createOccupant({ nick: 'Bob' }),
        ],
      })
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Alice', body: 'Message from Alice' }),
        createRoomMessage({ id: 'msg-2', nick: 'Bob', body: 'Message from Bob' }),
      ]
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'alice@example.com', displayName: 'Alice', jid: 'alice@example.com' }],
      }

      render(<RoomView />)

      expect(screen.queryByText('Message from Alice')).not.toBeInTheDocument()
      expect(screen.getByText('Message from Bob')).toBeInTheDocument()
    })

    it('should show all messages when no users are ignored', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Alice', body: 'Hello from Alice' }),
        createRoomMessage({ id: 'msg-2', nick: 'Bob', body: 'Hello from Bob' }),
      ]
      mockIgnoredUsers = {}

      render(<RoomView />)

      expect(screen.getByText('Hello from Alice')).toBeInTheDocument()
      expect(screen.getByText('Hello from Bob')).toBeInTheDocument()
    })

    it('should filter multiple ignored users', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Alice', body: 'Alice text', occupantId: 'occ-alice' }),
        createRoomMessage({ id: 'msg-2', nick: 'Bob', body: 'Bob text', occupantId: 'occ-bob' }),
        createRoomMessage({ id: 'msg-3', nick: 'Charlie', body: 'Charlie text', occupantId: 'occ-charlie' }),
      ]
      mockIgnoredUsers = {
        [ROOM_JID]: [
          { identifier: 'occ-alice', displayName: 'Alice' },
          { identifier: 'occ-charlie', displayName: 'Charlie' },
        ],
      }

      render(<RoomView />)

      expect(screen.queryByText('Alice text')).not.toBeInTheDocument()
      expect(screen.getByText('Bob text')).toBeInTheDocument()
      expect(screen.queryByText('Charlie text')).not.toBeInTheDocument()
    })

    it('should hide a reaction left by an ignored user on a visible message', () => {
      // Bob (not ignored) posts a message that Mallory (ignored) and Bob both
      // react to. Mallory's emoji must not leak through even though the target
      // message stays visible.
      mockActiveMessages = [
        createRoomMessage({
          id: 'msg-1',
          nick: 'Bob',
          body: 'Bob says hello',
          occupantId: 'occ-bob',
          // Emojis are chosen outside TOOLBAR_REACTIONS so the quick-react
          // picker buttons don't collide with the rendered reaction pills.
          reactions: { '🔥': ['Mallory'], '🎉': ['Bob'] },
        }),
      ]
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'Mallory', displayName: 'Mallory' }],
      }

      render(<RoomView />)

      expect(screen.getByText('Bob says hello')).toBeInTheDocument()
      // Bob's reaction survives, Mallory's is stripped.
      expect(screen.getByText('🎉')).toBeInTheDocument()
      expect(screen.queryByText('🔥')).not.toBeInTheDocument()
    })

    it('should keep reactions from ignored users when no one is ignored', () => {
      mockActiveMessages = [
        createRoomMessage({
          id: 'msg-1',
          nick: 'Bob',
          body: 'Bob says hello',
          reactions: { '🔥': ['Mallory'] },
        }),
      ]
      mockIgnoredUsers = {}

      render(<RoomView />)

      expect(screen.getByText('🔥')).toBeInTheDocument()
    })

    it('should prioritize occupantId match over nick match', () => {
      // User has occupantId "occ-alice" but nick "Alice"
      // Ignore list targets occupantId — should filter
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Alice', body: 'Filtered message', occupantId: 'occ-alice' }),
      ]
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'occ-alice', displayName: 'Alice' }],
      }

      render(<RoomView />)

      expect(screen.queryByText('Filtered message')).not.toBeInTheDocument()
    })

    it('should filter messages via jid field when identifier is occupantId (cross-matching)', () => {
      // Scenario: user ignored by occupantId, but message doesn't have occupantId
      // (e.g., old MAM messages). The stored jid field should match via nickToJidCache.
      const nickToJidCache = new Map([['Alice', 'alice@example.com']])
      mockActiveRoom = createRoom({
        jid: ROOM_JID,
        isJoining: false,
        joined: true,
        nickToJidCache,
        occupantsList: [
          createOccupant({ nick: 'Alice' }),
          createOccupant({ nick: 'Bob' }),
        ],
      })
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Alice', body: 'Old message without occupantId' }),
        createRoomMessage({ id: 'msg-2', nick: 'Bob', body: 'Bob message' }),
      ]
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'occ-alice', displayName: 'Alice', jid: 'alice@example.com' }],
      }

      render(<RoomView />)

      expect(screen.queryByText('Old message without occupantId')).not.toBeInTheDocument()
      expect(screen.getByText('Bob message')).toBeInTheDocument()
    })

    it('should not filter messages from a different room', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Alice', body: 'Visible message', occupantId: 'occ-alice' }),
      ]
      // Ignored in a different room, not the active room
      mockIgnoredUsers = {
        'other-room@conference.example.com': [{ identifier: 'occ-alice', displayName: 'Alice' }],
      }

      render(<RoomView />)

      expect(screen.getByText('Visible message')).toBeInTheDocument()
    })

    it('should hide typing indicator for user ignored by nick', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Bob', body: 'Bob text' }),
      ]
      mockTypingUsers = ['Alice', 'Bob']
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'Alice', displayName: 'Alice' }],
      }

      render(<RoomView />)

      // Alice is ignored — only Bob should appear in typing indicator
      expect(screen.queryByText(/Alice/)).not.toBeInTheDocument()
    })

    it('should hide typing indicator for user ignored by JID via nickToJidCache', () => {
      const nickToJidCache = new Map([['Alice', 'alice@example.com']])
      mockActiveRoom = createRoom({
        jid: ROOM_JID,
        isJoining: false,
        joined: true,
        nickToJidCache,
        occupantsList: [
          createOccupant({ nick: 'Alice' }),
          createOccupant({ nick: 'Bob' }),
        ],
      })
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Bob', body: 'Bob text' }),
      ]
      mockTypingUsers = ['Alice']
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'alice@example.com', displayName: 'Alice', jid: 'alice@example.com' }],
      }

      render(<RoomView />)

      // Alice is ignored via JID — typing indicator should not appear
      expect(screen.queryByText(/is typing/)).not.toBeInTheDocument()
    })

    it('should show typing indicator for non-ignored users when some are ignored', () => {
      mockActiveMessages = [
        createRoomMessage({ id: 'msg-1', nick: 'Bob', body: 'Bob text' }),
      ]
      mockTypingUsers = ['Alice', 'Bob']
      mockIgnoredUsers = {
        [ROOM_JID]: [{ identifier: 'Alice', displayName: 'Alice' }],
      }

      render(<RoomView />)

      // Bob should still show as typing (Alice is filtered out)
      expect(screen.getByText(/is typing/)).toBeInTheDocument()
      // The typing text should mention Bob, not Alice
      expect(screen.getByText(/Bob.*is typing/)).toBeInTheDocument()
    })
  })

  describe('Display name resolution', () => {
    beforeEach(() => {
      mockIgnoredUsers = {}
    })

    it('should resolve to occupant nick via occupant-id when message nick differs', () => {
      // Scenario: message has nick "jsautret" but occupant-id matches occupant "Jérôme"
      mockActiveRoom = createRoom({
        occupantsList: [
          createOccupant({ nick: 'Me', jid: 'me@example.com', role: 'participant' }),
          createOccupant({ nick: 'Jérôme', jid: 'jsautret@process-one.net', occupantId: 'occ-jerome', affiliation: 'admin', role: 'moderator' }),
        ],
        // nickToJidCache maps the MUC nick "jsautret" to the real bare JID
        nickToJidCache: new Map([['jsautret', 'jsautret@process-one.net']]),
      })
      mockContacts = [
        { jid: 'jsautret@process-one.net', name: 'Jérôme', presence: 'online' } as Contact,
      ]
      mockActiveMessages = [
        createRoomMessage({
          id: 'msg-1',
          nick: 'jsautret', // JID local part instead of MUC nick
          from: 'room@conference.example.com/jsautret',
          body: 'Hello',
          occupantId: 'occ-jerome',
        }),
      ]

      render(<RoomView />)

      // Should display "Jérôme" (occupant nick via occupant-id), not "jsautret"
      // Multiple elements expected (sender name + avatar identifier), so use getAllByText
      expect(screen.getAllByText('Jérôme').length).toBeGreaterThan(0)
      expect(screen.queryByText('jsautret')).not.toBeInTheDocument()
    })

    it('should resolve sender name via occupant-id when nick has changed', () => {
      // Scenario: message has old nick but occupant-id matches a current occupant
      mockActiveRoom = createRoom({
        occupantsList: [
          createOccupant({ nick: 'Me', jid: 'me@example.com', role: 'participant' }),
          createOccupant({ nick: 'NewNick', jid: 'user@example.com', occupantId: 'occ-123', role: 'participant' }),
        ],
      })
      mockContacts = []
      mockActiveMessages = [
        createRoomMessage({
          id: 'msg-1',
          nick: 'OldNick', // Nick was different when message was sent
          from: 'room@conference.example.com/OldNick',
          body: 'Message with old nick',
          occupantId: 'occ-123', // Same occupant-id as current "NewNick"
        }),
      ]

      render(<RoomView />)

      // Should display "NewNick" (resolved via occupant-id), not "OldNick"
      expect(screen.getAllByText('NewNick').length).toBeGreaterThan(0)
      expect(screen.queryByText('OldNick')).not.toBeInTheDocument()
    })

    it('should fall back to message nick when no resolution is available', () => {
      // Scenario: unknown sender, no occupant match, no contact
      mockActiveRoom = createRoom({
        occupantsList: [
          createOccupant({ nick: 'Me', jid: 'me@example.com', role: 'participant' }),
        ],
      })
      mockContacts = []
      mockActiveMessages = [
        createRoomMessage({
          id: 'msg-1',
          nick: 'UnknownSender',
          from: 'room@conference.example.com/UnknownSender',
          body: 'Message from unknown',
        }),
      ]

      render(<RoomView />)

      // Should fall back to message nick
      expect(screen.getAllByText('UnknownSender').length).toBeGreaterThan(0)
    })

    it('should prefer occupant-id matched nick over contact name', () => {
      // When both occupant-id match and contact name are available, prefer the MUC nick
      mockActiveRoom = createRoom({
        occupantsList: [
          createOccupant({ nick: 'Me', jid: 'me@example.com', role: 'participant' }),
          createOccupant({ nick: 'RoomNick', jid: 'user@example.com', occupantId: 'occ-456', role: 'participant' }),
        ],
        nickToJidCache: new Map([['oldnick', 'user@example.com']]),
      })
      mockContacts = [
        { jid: 'user@example.com', name: 'Full Name', presence: 'online' } as Contact,
      ]
      mockActiveMessages = [
        createRoomMessage({
          id: 'msg-1',
          nick: 'oldnick',
          from: 'room@conference.example.com/oldnick',
          body: 'Hello from old nick',
          occupantId: 'occ-456',
        }),
      ]

      render(<RoomView />)

      // Should display occupant nick "RoomNick", not roster name "Full Name"
      expect(screen.getAllByText('RoomNick').length).toBeGreaterThan(0)
      expect(screen.queryByText('Full Name')).not.toBeInTheDocument()
    })

    it('should NOT override MUC nick with contact name when nick matches occupant', () => {
      // Normal case: nick matches an occupant — should show the MUC nick, not the roster name
      mockActiveRoom = createRoom({
        occupantsList: [
          createOccupant({ nick: 'Me', jid: 'me@example.com', role: 'participant' }),
          createOccupant({ nick: 'alice', jid: 'alice@example.com', role: 'participant' }),
        ],
      })
      mockContacts = [
        { jid: 'alice@example.com', name: 'Alice Smith', presence: 'online' } as Contact,
      ]
      mockActiveMessages = [
        createRoomMessage({
          id: 'msg-1',
          nick: 'alice', // Matches occupant nick exactly
          from: 'room@conference.example.com/alice',
          body: 'Normal message',
        }),
      ]

      render(<RoomView />)

      // Should display MUC nick "alice", NOT roster name "Alice Smith"
      expect(screen.getAllByText('alice').length).toBeGreaterThan(0)
      expect(screen.queryByText('Alice Smith')).not.toBeInTheDocument()
    })
  })
})
