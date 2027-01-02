import { iosHaptic } from '@/platform/ios/haptics'
/**
 * Shared MessageBubble component for both 1:1 chats and MUC rooms.
 *
 * Uses composition to handle view-specific rendering while sharing
 * the common bubble structure.
 */
import { useState, useDeferredValue, useMemo, useCallback, useRef, useEffect, useLayoutEffect, useContext, memo, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { format } from 'date-fns'
import { Bookmark, CornerUpRight, AlertCircle, RefreshCw, Shield, ShieldCheck, ShieldX, ShieldAlert, Ear, UserX } from 'lucide-react'
import { formatXMPPError, forwardFallbackRange, forwardQuoteText, forwardedCopyQuoteRange, isReadableSource, withoutForwardFallback, getBareJid, type BaseMessage, type Message, type RoomMessage, type MentionReference, type Contact, type ContactIdentity, type RoomRole, type RoomAffiliation } from '@fluux/sdk'
import { useKeyDecisions } from '@/e2ee/openpgpTrustView'
import { useSettingsStore } from '@/stores/settingsStore'
import { Avatar } from '../Avatar'
import { NickText, NickSentence } from '../NickText'
import { AvatarLightbox } from '../AvatarLightbox'
import { MessageToolbar, type MessageToolbarProps } from './MessageToolbar'
import { RoomToolbarMode } from './RoomToolbarGate'
import { useForwardMessage } from './forwardMessageContext'
import { ForwardedCopyCard } from './ForwardedCopyCard'
import { RoomMessageLinkPreview } from './RoomMessageLinkPreview'
import { MessageBody } from './MessageBody'
import { showsLargeEmoji } from './largeEmoji'
import { renderQuotePreview } from '@/utils/messageStyles'
import { deriveCopyBody } from '@/utils/copyMessageBody'
import { decryptFailureKey, isOmittedDevice, wordMessagePreview } from '@/utils/messagePreviewText'
import { isSpamModerated } from '@/utils/spamModeration'
import { EncryptedPlaceholder } from './EncryptedPlaceholder'
import { UnsupportedEncryptionNotice } from './UnsupportedEncryptionNotice'
import { MessageReactions } from './MessageReactions'
import { MessageReactorsSheet, type ReactorDetails } from './MessageReactorsSheet'
import { isActionMessage, type WhisperThreadPosition } from './messageGrouping'
import { messageRowId, messageWrapIdentity } from './messageRowIdentity'
import { useWrappedCodeBlocksStore } from '@/stores/wrappedCodeBlocksStore'
import { messageRowRef, type MessageRowRef } from '@fluux/sdk'
import { useRequestMessageTarget } from './messageTargetContext'
import { resolveDisplayTrust } from './messageTrust'
import { useOmemoMessageTrust } from '@/e2ee/omemoMessageTrustView'
import { trustVisual } from '@/e2ee/trustVisual'
import { MessageAttachments } from '../MessageAttachments'
import { LinkPreviewCard } from '../LinkPreviewCard'
import { UserInfoPopover } from './UserInfoPopover'
import { CollapsibleContent } from './CollapsibleContent'
import { PollCard } from './PollCard'
import { PollClosedCard } from './PollClosedCard'
import { Tooltip } from '../Tooltip'
import { MessageActionSheet } from './MessageActionSheet'
import { MessageContextMenu, type MessageContextTarget } from './MessageContextMenu'
import { useContextMenu } from '@/hooks/useContextMenu'
import { selectionAtButtonDown, selectionForMenu } from '@/utils/menuSelection'
import { isRenderableImageMime } from '@/utils/thumbnail'
import { computeMessageActions } from './messageActionCapabilities'
import { MessageInteractionContext, useMessageInteractionHeld } from './useMessageInteractionHold'
import { downloadAttachment } from '@/utils/download'
import { roomMessageLinkFor } from '@/utils/roomMessageLink'
import { copyToClipboard } from '@/utils/clipboard'
import { useSavedMessageAction } from './useSavedMessageAction'
import { RoomReplyQuoteLayout } from './RoomReplyQuoteLayout'

type ReplyQuoteCardStyle = CSSProperties & {
  '--fluux-quote-frame-color': string
}

function replyQuoteCardStyle(senderColor: string): ReplyQuoteCardStyle {
  return {
    borderColor: senderColor,
    '--fluux-quote-frame-color': senderColor,
  }
}

// Keep controls mounted after first use. Removing them on mouseleave would
// also remove a focused action, its open panel or a captured pointer.
function DeferredMessageToolbar({ idleAction, ...props }: MessageToolbarProps & { idleAction: ReactNode }) {
  const mode = useContext(RoomToolbarMode)
  const deferred = useDeferredValue(mode === 'deferred', false)
  const active = props.isHovered !== false || props.isSelected || props.interactionHeld
    || props.showReactionPicker || props.showMoreMenu
  const [activated, setActivated] = useState(false)
  if (mode === 'on-demand' && active && !activated) setActivated(true)
  if (mode === 'on-demand' && !activated && !active) return idleAction
  if (mode === 'deferred' && !deferred && !active) return null
  return <MessageToolbar {...props} />
}

export interface MessageBubbleProps {
  // Core message data, a chat or a room row
  message: Message | RoomMessage

  // Display state
  showAvatar: boolean
  isSelected?: boolean
  hasKeyboardSelection?: boolean
  showToolbarForSelection?: boolean
  hideToolbar?: boolean
  isLastOutgoing: boolean
  replyDisabled?: boolean
  /**
   * Whether this row is the LAST in its avatar-group (the next message starts a
   * new group, or this is the last message). Combined with `showAvatar` (group
   * start), it lets the own-message tint render a run of outgoing messages as one
   * continuous surface — rounded at the top of the first and bottom of the last —
   * so the group's lock/trust indicator visually covers every message under it.
   * Defaults to true so a standalone bubble renders a fully-rounded solo surface.
   */
  isGroupEnd?: boolean
  isDarkMode?: boolean

  // Toolbar hover intent (row highlighting is owned by CSS)
  isHovered?: boolean
  onMouseEnter?: () => void
  onMouseLeave?: () => void

  // Sender info
  senderName: string
  senderColor: string
  avatarUrl?: string
  avatarIdentifier: string
  avatarFallbackColor?: string  // Optional color matching nick text for visual consistency
  avatarPresence?: 'online' | 'away' | 'dnd' | 'offline'
  /** JID to show in the click popover */
  senderJid?: string
  /** Contact or identity object for showing info in popover */
  senderContact?: Contact | ContactIdentity
  /** Room role for MUC occupants */
  senderRole?: RoomRole
  /** Room affiliation for MUC occupants */
  senderAffiliation?: RoomAffiliation
  /** Occupant JID for profile-details fetch in anonymous rooms (e.g. room@conf/nick) */
  senderOccupantJid?: string

  /** Whisper counterpart nick (recipient if outgoing, sender if incoming). */
  whisperWith?: string
  /** Position within a whisper thread — drives the bounded "private with X" container. */
  whisperThread?: WhisperThreadPosition | null
  /**
   * Whether the whisper counterpart is currently in the room. When false, the
   * thread's last row shows a "no longer in the room" note and reply is disabled.
   * Undefined = treated as present (e.g. non-whisper messages).
   */
  counterpartPresent?: boolean

  // Nick header extras (for room moderator badge, hats)
  nickExtras?: ReactNode
  /** Read position stays inside the measured item, after content and reactions. */
  readMarkerBadge?: ReactNode

  // Reactions
  myReactions: string[]
  /** Handler for reaction clicks. When undefined, existing reactions remain viewable but cannot be toggled. */
  onReaction?: (emoji: string) => void
  getReactorName: (reactor: string) => string
  getReactorDetails?: (reactor: string) => ReactorDetails

  // Actions
  onReply: () => void
  onEdit: () => void
  onDelete: () => Promise<void>
  onRetry?: () => void
  onMediaLoad?: () => void
  /** A read-only preview (search results): the pointer menu hides Reply, Edit and Delete, which do nothing there. */
  readOnlyActions?: boolean
  disableMutations?: boolean

  // Reply context (view-specific rendering)
  /** Only the live room timeline reserves quote geometry during cache resolution. */
  roomQuotePending?: boolean
  replyContext?: {
    senderName: string
    senderColor: string
    body: string
    messageId: string | MessageRowRef
    avatarUrl?: string
    avatarIdentifier: string
  }

  // Room-specific: mentions for highlighting
  mentions?: MentionReference[]

  // Room-specific: user's nickname for IRC-style mention detection fallback
  nickname?: string

  // Mention lookup and color contracts: see MessageBodyProps.
  knownNicks?: ReadonlySet<string>
  resolveMentionColor?: (nick: string) => string | undefined
  mentionColors?: ReadonlyMap<string, string>

  // XEP-0425: Whether the current user can moderate (retract) this message
  canModerate?: boolean

  // Room-specific: true for IRC gateway channels (Biboumi). IRC has no concept of
  // retractions/corrections, so the edit + delete affordances are hidden. See #228.
  isIrcGateway?: boolean
  /** Whether the containing room archives its public messages. */
  supportsMAM?: boolean

  // Right-click / long-press context menu on nick/avatar (for room occupant actions)
  onNickContextMenu?: (e: React.MouseEvent) => void
  onNickTouchStart?: (e: React.TouchEvent) => void
  onNickTouchEnd?: () => void

  // Poll vote action (enforces single/multi-vote rules via SDK)
  onPollVote?: (emoji: string) => void
  // Poll close action (only for poll creator)
  onClosePoll?: () => Promise<string | null>

  // Callback when reaction picker opens/closes (for hiding other toolbars)
  onReactionPickerChange?: (isOpen: boolean) => void

  // Time formatting function (respects user's 12h/24h preference)
  formatTime: (date: Date) => string

  // Effective time format for layout width calculations ('12h' needs wider column)
  timeFormat: '12h' | '24h'

  // Search term highlighting in message body
  highlightTerms?: string[]

  // Whether this message is the current find-on-page match
  isCurrentMatch?: boolean

  /**
   * Security context of the row that opened this row's avatar group. Set on
   * continuation rows: when this row's displayed trust differs from the
   * header's, the row shows its own trust badge in the avatar gutter.
   */
  groupSecurityContext?: BaseMessage['securityContext']
}

function sameHighlightTerms(prev: string[] = [], next: string[] = []): boolean {
  return prev.length === next.length && prev.every((term, index) => term === next[index])
}

/**
 * Custom comparison for memo - compares data props, ignores callback props.
 * This prevents re-renders when only callback references change.
 */
function arePropsEqual(prev: MessageBubbleProps, next: MessageBubbleProps): boolean {
  // Message identity and content
  if (prev.message.id !== next.message.id) return false
  if (messageRowId(prev.message) !== messageRowId(next.message)) return false
  if (prev.message.body !== next.message.body) return false
  if (JSON.stringify(prev.message.references) !== JSON.stringify(next.message.references)) return false
  if (prev.whisperWith !== next.whisperWith) return false
  if (prev.whisperThread !== next.whisperThread) return false
  if (prev.counterpartPresent !== next.counterpartPresent) return false
  if (prev.message.isEdited !== next.message.isEdited) return false
  if (prev.message.isRetracted !== next.message.isRetracted) return false
  if (prev.message.isOutgoing !== next.message.isOutgoing) return false
  if (prev.message.deliveryError !== next.message.deliveryError) return false
  // Forward captures the row, so a change in whether it can be read must replace the action.
  if (isReadableSource(prev.message) !== isReadableSource(next.message)) return false
  if (isOmittedDevice(prev.message) !== isOmittedDevice(next.message)) return false

  // Reactions - compare stringified since object reference will differ
  const prevReactions = JSON.stringify(prev.message.reactions ?? {})
  const nextReactions = JSON.stringify(next.message.reactions ?? {})
  if (prevReactions !== nextReactions) return false
  for (const reactors of Object.values(next.message.reactions ?? {})) {
    for (const reactor of reactors) {
      if (prev.getReactorName(reactor) !== next.getReactorName(reactor)) return false
      const before = prev.getReactorDetails?.(reactor)
      const after = next.getReactorDetails?.(reactor)
      if (before?.name !== after?.name || before?.avatarIdentifier !== after?.avatarIdentifier || before?.avatarUrl !== after?.avatarUrl) return false
    }
  }

  // Security context — drives the lock/trust indicator. The SDK can mutate
  // this AFTER the message first arrives (e.g. the openpgp plugin upgrades
  // a previously-untrusted message to trusted once the sender's PEP key
  // finishes fetching). Without comparing it here React skips the render
  // and the lock badge stays at its stale value forever. Stringify mirrors
  // the reactions pattern above and is fine for a tiny three-field object.
  const prevSec = JSON.stringify(prev.message.securityContext ?? null)
  const nextSec = JSON.stringify(next.message.securityContext ?? null)
  if (prevSec !== nextSec) return false
  if (JSON.stringify(prev.groupSecurityContext ?? null) !== JSON.stringify(next.groupSecurityContext ?? null)) return false

  // Unsupported-encryption tag — drives the muted lock hint. retryPendingDecrypts()
  // can set this on an already-rendered message (migration of stored OMEMO
  // messages), so it must invalidate the memo like securityContext does.
  const prevUnsup = JSON.stringify(prev.message.unsupportedEncryption ?? null)
  const nextUnsup = JSON.stringify(next.message.unsupportedEncryption ?? null)
  if (prevUnsup !== nextUnsup) return false

  // My reactions array
  if (prev.myReactions.length !== next.myReactions.length) return false
  if (prev.myReactions.some((r, i) => r !== next.myReactions[i])) return false

  // Attachment and link preview (compare by reference - they shouldn't change)
  if (prev.message.attachment !== next.message.attachment) return false
  if (prev.message.linkPreview !== next.message.linkPreview) return false
  if (prev.message.poll !== next.message.poll) return false
  if (prev.message.pollClosed !== next.message.pollClosed) return false

  // Display state
  if (prev.showAvatar !== next.showAvatar) return false
  if (prev.isSelected !== next.isSelected) return false
  if (prev.hasKeyboardSelection !== next.hasKeyboardSelection) return false
  if (prev.showToolbarForSelection !== next.showToolbarForSelection) return false
  if (prev.hideToolbar !== next.hideToolbar) return false
  if (prev.isLastOutgoing !== next.isLastOutgoing) return false
  if (prev.replyDisabled !== next.replyDisabled) return false
  if (prev.isGroupEnd !== next.isGroupEnd) return false
  if (prev.disableMutations !== next.disableMutations) return false
  if (prev.isHovered !== next.isHovered) return false
  if ((prev.onReaction === undefined) !== (next.onReaction === undefined)) return false

  // Sender info
  if (prev.senderName !== next.senderName) return false
  if (prev.senderColor !== next.senderColor) return false
  if (prev.avatarUrl !== next.avatarUrl) return false
  if (prev.avatarIdentifier !== next.avatarIdentifier) return false
  if (prev.avatarFallbackColor !== next.avatarFallbackColor) return false
  if (prev.avatarPresence !== next.avatarPresence) return false
  if (prev.senderJid !== next.senderJid) return false
  if (prev.senderContact !== next.senderContact) return false
  if (prev.senderRole !== next.senderRole) return false
  if (prev.senderAffiliation !== next.senderAffiliation) return false

  if (prev.roomQuotePending !== next.roomQuotePending) return false
  if (next.roomQuotePending !== undefined && (prev.message.replyTo?.id !== next.message.replyTo?.id ||
    prev.message.replyTo?.to !== next.message.replyTo?.to)) return false

  // Reply context - compare by reference (parent should memoize)
  if (prev.replyContext !== next.replyContext) {
    // If references differ, do deep compare
    if (!prev.replyContext || !next.replyContext) return false
    if (prev.replyContext.messageId !== next.replyContext.messageId) return false
    if (prev.replyContext.body !== next.replyContext.body) return false
    if (prev.replyContext.senderName !== next.replyContext.senderName) return false
    if (prev.replyContext.senderColor !== next.replyContext.senderColor) return false
    if (prev.replyContext.avatarUrl !== next.replyContext.avatarUrl) return false
    if (prev.replyContext.avatarIdentifier !== next.replyContext.avatarIdentifier) return false
  }

  // Dark mode (affects mention colors)
  if (prev.isDarkMode !== next.isDarkMode) return false

  // Moderation permission
  if (prev.canModerate !== next.canModerate) return false

  // IRC-gateway flag gates edit/delete affordances
  if (prev.isIrcGateway !== next.isIrcGateway) return false
  if (prev.supportsMAM !== next.supportsMAM) return false

  // Mentions - compare by reference (parent should memoize)
  if (prev.mentions !== next.mentions) return false
  if (prev.nickname !== next.nickname) return false
  if (prev.knownNicks !== next.knownNicks) return false
  if (prev.mentionColors !== next.mentionColors) return false

  // nickExtras - ReactNode, compare by reference (accept some re-renders)
  if (prev.nickExtras !== next.nickExtras) return false
  if (prev.readMarkerBadge !== next.readMarkerBadge) return false

  // Time format affects column width
  if (prev.timeFormat !== next.timeFormat) return false

  // Find-on-page current match
  if (prev.isCurrentMatch !== next.isCurrentMatch) return false

  // Highlighted search terms, compared by value: the search preview builds a new
  // list on every render, and a missing list means the same as an empty one.
  if (!sameHighlightTerms(prev.highlightTerms, next.highlightTerms)) return false

  // Own-message run identity — changes when grouping shifts, so the row can
  // (de)register from the shared-width coordinator.

  // All data props are equal - skip re-render
  // (callback props like onReply, onEdit, etc. are intentionally ignored)
  return true
}

export const MessageBubble = memo(function MessageBubble({
  message,
  showAvatar,
  isSelected,
  hasKeyboardSelection,
  showToolbarForSelection,
  hideToolbar,
  isLastOutgoing,
  replyDisabled,
  isGroupEnd = true,
  isDarkMode,
  isHovered,
  onMouseEnter,
  onMouseLeave,
  senderName,
  senderColor,
  avatarUrl,
  avatarIdentifier,
  avatarFallbackColor,
  avatarPresence,
  senderJid,
  senderContact,
  senderRole,
  senderAffiliation,
  senderOccupantJid,
  whisperWith,
  whisperThread,
  counterpartPresent,
  nickExtras,
  myReactions,
  onReaction,
  getReactorName,
  getReactorDetails,
  onReply,
  onEdit,
  onDelete,
  onRetry,
  onMediaLoad,
  readOnlyActions,
  disableMutations,
  roomQuotePending,
  replyContext,
  mentions,
  nickname,
  knownNicks,
  resolveMentionColor,
  mentionColors,
  canModerate,
  isIrcGateway,
  supportsMAM = false,
  onPollVote,
  onClosePoll,
  onNickContextMenu,
  onNickTouchStart,
  onNickTouchEnd,
  onReactionPickerChange,
  formatTime,
  timeFormat,
  highlightTerms,
  isCurrentMatch,
  readMarkerBadge,
  groupSecurityContext,
}: MessageBubbleProps) {
  const { t } = useTranslation()
  // Route jumps to the list this row is rendered in, so a click inside a search/activity preview
  // positions that preview instead of no-opping or scrolling the live conversation.
  const requestMessageTarget = useRequestMessageTarget()
  const [showReactionPicker, setShowReactionPickerState] = useState(false)
  const [showMoreMenu, setShowMoreMenuState] = useState(false)
  const interaction = useContext(MessageInteractionContext)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const rowId = messageRowId(message)
  // Stable between renders so the memoized body does not re-render; the late fields
  // (archive/origin/occupant ids) only change when backfill supplies them.
  const { id: msgId, type: msgType, from: msgFrom, originId, stanzaId, timestamp } = message
  const { conversationId, roomJid, occupantId, receivedAt } = message as { conversationId?: string; roomJid?: string; occupantId?: string; receivedAt?: Date }
  const wrapIdentity = useMemo(
    () => messageWrapIdentity({ id: msgId, type: msgType, conversationId, roomJid, from: msgFrom, originId, occupantId, stanzaId, timestamp, receivedAt }),
    [msgId, msgType, conversationId, roomJid, msgFrom, originId, occupantId, stanzaId, timestamp, receivedAt],
  )
  // This row's own backfill (same mounted occurrence gaining archive/origin ids) carries its stored
  // wrap choice along; an unmounted row or a look-alike twin never inherits one.
  const previousWrapIdentity = useRef(wrapIdentity)
  useEffect(() => {
    const previous = previousWrapIdentity.current
    previousWrapIdentity.current = wrapIdentity
    if (previous && wrapIdentity) useWrappedCodeBlocksStore.getState().promote(previous, wrapIdentity)
  }, [wrapIdentity])
  const interactionHeld = useMessageInteractionHeld(bubbleRef)
  const openMenusRef = useRef({ more: false, reaction: false, pointer: false })
  const [showAvatarLightbox, setShowAvatarLightbox] = useState(false)
  const [showErrorDetails, setShowErrorDetails] = useState(false)

  // Touch: long-press the message content opens the action menu — the touch
  // counterpart of the hover-only MessageToolbar. Handlers are attached
  // unconditionally (a mouse never fires touch events); native text selection is
  // suppressed on touch via `touch:select-none` so the hold opens the sheet cleanly.
  const [showActionSheet, setShowActionSheet] = useState(false)
  const forwardMessage = useForwardMessage()
  // A forward's quote and link stay until its source is on screen; then the preview replaces them.
  const [sourceShown, setSourceShown] = useState(false)
  const hasForwardFallback = !!forwardFallbackRange(message.references)
  const hideForwardFallback = hasForwardFallback && sourceShown
  // A copy that is shown replaces the quote it came with; a copy that is missing, retracted or
  // still encrypted leaves the quote visible.
  const copyShown = !!message.forwarded && !message.isRetracted && !message.encryptedPayload && !message.unsupportedEncryption
  const hideCopyQuote = copyShown && !!forwardedCopyQuoteRange(message)
  const shown = hideForwardFallback || hideCopyQuote ? withoutForwardFallback(message, mentions, hideCopyQuote) : { body: message.body, mentions }
  const [reactorEmoji, setReactorEmoji] = useState<string | null>(null)
  const [actionAnchor, setActionAnchor] = useState<HTMLElement | null>(null)
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const longPressFired = useRef(false)
  const hasMessageActionsRef = useRef(false)

  // Clear a pending long-press timer if the row unmounts mid-press.
  useEffect(() => () => { if (longPressTimer.current) clearTimeout(longPressTimer.current) }, [])

  // OpenPGP trust color must track the user's key decisions LIVE, not freeze at decrypt
  // time. The plugin bakes `verified`/`tofu` onto the message when it's
  // decrypted; if the user verifies or refuses a key later, that baked value
  // never updates. So derive the displayed trust from the plugin's live
  // decisions about THIS message's signing key (resolveDisplayTrust), so a new
  // or server-substituted key can't inherit another key's verified lock.
  // A contact's decisions change only on an explicit decision (never during
  // sync/typing), and the view keeps the same object until then, so this
  // per-peer subscription is cheap.
  const keyDecisions = useKeyDecisions(message.isOutgoing ? null : getBareJid(message.from))
  const omemoTrust = useOmemoMessageTrust(message.securityContext)
  const omemoHeaderTrust = useOmemoMessageTrust(groupSecurityContext)
  const displayTrust = message.securityContext?.protocolId === 'omemo:2'
    ? omemoTrust : resolveDisplayTrust(message.securityContext, keyDecisions, message.isOutgoing)
  // A continuation row joins its group across trust changes within one protocol
  // (shouldShowAvatar), so resolve both devices before deciding whether the
  // continuation needs its own trust cue.
  const headerDisplayTrust = groupSecurityContext?.protocolId.startsWith('omemo:')
    ? omemoHeaderTrust : resolveDisplayTrust(groupSecurityContext, keyDecisions, message.isOutgoing)
  const showTrustCue = !showAvatar && !isActionMessage(message.body) && !!message.securityContext
    && !!groupSecurityContext
    && (groupSecurityContext.protocolId !== message.securityContext.protocolId || headerDisplayTrust !== displayTrust)

  // Density-aware avatar: reads only `densityMode` (narrow selector) so this row
  // only re-renders on a density change, NOT on message append or composing toggle.
  // Do NOT add densityMode to arePropsEqual or thread it as a prop.
  const densityMode = useSettingsStore((s) => s.densityMode)
  const avatarSize = densityMode === 'compact' ? 'sm' : 'md'
  const avatarColWidth = densityMode === 'compact'
    ? (timeFormat === '12h' ? 'w-10' : 'w-8')
    : (timeFormat === '12h' ? 'w-12' : 'w-10')

  const inThread = !!whisperThread
  const counterpartGone = inThread && counterpartPresent === false

  // Whether reactions are enabled for this message (room has stable occupant identity)
  const reactionsEnabled = onReaction !== undefined

  const actions = computeMessageActions({
    isOutgoing: message.isOutgoing,
    isPrivate: inThread,
    isLastOutgoing,
    counterpartGone,
    isIrcGateway: isIrcGateway ?? false,
    canModerate: canModerate === true,
    reactionsEnabled,
  })

  const messageMenu = useContextMenu()
  const closeMessageMenu = messageMenu.close
  const closeInteractionMenus = useCallback(() => {
    openMenusRef.current = { more: false, reaction: false, pointer: false }
    closeMessageMenu()
    setShowMoreMenuState(false)
    setShowReactionPickerState(false)
    onReactionPickerChange?.(false)
  }, [closeMessageMenu, onReactionPickerChange])
  const reportMenus = useCallback(() => {
    if (rowId) interaction?.setMenuOpen(rowId,
      openMenusRef.current.more || openMenusRef.current.reaction || openMenusRef.current.pointer, closeInteractionMenus,
      bubbleRef.current?.closest<HTMLElement>('[data-message-row-id]') ?? undefined)
  }, [rowId, interaction, closeInteractionMenus])
  const setShowMoreMenu = (isOpen: boolean) => {
    openMenusRef.current.more = isOpen
    reportMenus()
    setShowMoreMenuState(isOpen)
  }
  // The picker remains a list interaction even when its pointer/focus leaves the row's box.
  const setShowReactionPicker = (isOpen: boolean) => {
    openMenusRef.current.reaction = isOpen
    reportMenus()
    setShowReactionPickerState(isOpen)
    onReactionPickerChange?.(isOpen)
  }

  // actions.canReact implies reactionsEnabled (i.e. onReaction !== undefined).
  const handleReaction = actions.canReact ? (emoji: string) => {
    onReaction!(emoji)
    setShowReactionPicker(false)
  } : undefined

  // Filter poll-vote emojis from the reactions display so votes don't appear as reaction pills.
  // Non-poll emojis (e.g. 👍) on poll messages still show normally.
  const pollEmojiSet = useMemo(() => {
    if (!message.poll) return null
    return new Set(message.poll.options.map((o) => o.emoji))
  }, [message.poll])

  const filteredReactions = useMemo(() => {
    const reactions = message.reactions ?? {}
    return Object.fromEntries(
      Object.entries(reactions).filter(([emoji, reactors]) => reactors.length > 0 && !pollEmojiSet?.has(emoji))
    )
  }, [message.reactions, pollEmojiSet])

  const filteredMyReactions = useMemo(() => {
    if (!pollEmojiSet) return myReactions
    return myReactions.filter((emoji) => !pollEmojiSet.has(emoji))
  }, [myReactions, pollEmojiSet])

  // Whisper thread (XEP-0045 §7.5): a same-counterpart private run renders as one
  // bounded "private with X" container; the strip on the first row carries the label.
  const threadStart = whisperThread === 'start' || whisperThread === 'solo'
  const threadEnd = whisperThread === 'end' || whisperThread === 'solo'
  const outerRowClass = inThread
    ? `group flex gap-4 -mx-4 px-4 transition-colors ${threadStart ? 'pt-3' : ''} ${threadEnd ? 'pb-1.5' : ''}`
    : `group flex gap-4 -mx-4 px-4 py-0.5 ${showAvatar ? 'message-group-start' : ''}${isGroupEnd ? ' message-group-end' : ''}`

  // Action capabilities — shared by the hover toolbar (MessageToolbar) and the
  // touch action menu (MessageActionSheet) so the two surfaces stay in lock-step.

  // Forwards the parent's scroll re-pin when media reaches its final size, so the
  // timeline stays glued to the bottom.
  const handleMediaLoad = () => {
    onMediaLoad?.()
  }

  const canEdit = actions.canEdit && !disableMutations
  const canDelete = actions.canDelete && !disableMutations
  const canReply = actions.canReply && !replyDisabled && !readOnlyActions && !message.isRetracted
  const messageLink = roomMessageLinkFor(message, supportsMAM)
  const { isSaved, onToggleSaved, onRemoveSaved } = useSavedMessageAction(message)
  const hasSavedMarker = isSaved && !message.isRetracted
  const hasSavedAction = hasSavedMarker && !readOnlyActions
  const hasPassiveSavedMarker = hasSavedMarker && readOnlyActions
  const savedButtonRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return
    // React detaches the ref before removing the focused control, including remote removals.
    return () => {
      if (document.activeElement === button) {
        button.closest<HTMLElement>('.focus-zone')?.focus({ preventScroll: true })
      }
    }
  }, [])
  const onCopyMessageLink = messageLink ? () => { void copyToClipboard(messageLink) } : undefined
  // A source that cannot be read, such as an undecryptable one, is forwarded as a link only.
  const readable = isReadableSource(message)
  const forwardAttachment = readable && !message.deliveryError ? message.attachment : undefined
  // A room message forwards with its link; a one-to-one message has none, so it needs something to quote.
  const directForward = message.type === 'chat' && !message.deliveryError && !!forwardQuoteText(message, forwardAttachment).trim()
  // A photo or file goes along as the file itself, whether the source is a room or a one-to-one chat.
  const onForward = forwardMessage && (messageLink || directForward) ? () => forwardMessage({
    source: message.type === 'groupchat' ? { ...message, isPrivate: message.isPrivate === true } : message,
    ...(messageLink && { link: messageLink }),
    ...(forwardAttachment && { attachment: forwardAttachment }),
  }) : undefined
  const canCopyBody = !!message.body && !message.isRetracted && !message.encryptedPayload && !message.unsupportedEncryption
  const saveableAttachment = !message.isRetracted && !message.encryptedPayload ? message.attachment : undefined
  const hasViewableReactions = !message.isRetracted && Object.keys(filteredReactions).length > 0
  useEffect(() => {
    if (!hasViewableReactions) setReactorEmoji(null)
  }, [hasViewableReactions])
  useEffect(() => {
    if (message.isRetracted) {
      longPressFired.current = false
      setShowActionSheet(false)
    }
  }, [message.isRetracted])
  const hasMessageActions = !message.isRetracted && (actions.canReact || canReply || canEdit || canDelete || canCopyBody || !!saveableAttachment || hasViewableReactions || !!messageLink || !!onForward || !!onToggleSaved)

  // Long-press (touch) → open the action menu; scrolling (touchmove) or lifting
  // before the threshold cancels it. longPressFired suppresses the click that a
  // tap-and-hold would otherwise dispatch to an inner control on release.
  useLayoutEffect(() => { hasMessageActionsRef.current = hasMessageActions }, [hasMessageActions])
  const handleContentTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    cancelLongPress()
    if (!hasMessageActions || event.touches.length > 1) return
    const anchor = event.currentTarget
    longPressFired.current = false
    longPressTimer.current = setTimeout(() => {
      longPressTimer.current = null
      if (!hasMessageActionsRef.current) return
      longPressFired.current = true
      setActionAnchor(anchor)
      setShowActionSheet(true)
      iosHaptic('contextMenu')
    }, 500)
  }
  const cancelLongPress = (event?: React.TouchEvent) => {
    // Consume release before its click can target an action portaled under the finger.
    if (event?.type === 'touchend' && longPressFired.current) event.preventDefault()
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }
  const swallowPostLongPressClick = (e: React.MouseEvent) => {
    if (longPressFired.current) {
      e.preventDefault()
      e.stopPropagation()
      longPressFired.current = false
    }
  }

  // Pointer menu. Shift + right-click and text fields keep the system menu. A word that only the
  // right-click itself selected is not a selection: the text is read as the button goes down.
  const [menuTarget, setMenuTarget] = useState<MessageContextTarget>({ selection: '', image: false })
  const selectionBeforeClick = useRef<string | null>(null)
  const handleContentMouseDown = (event: React.MouseEvent) => {
    selectionBeforeClick.current = selectionAtButtonDown(event)
  }
  const handleContentContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const el = event.target instanceof Element ? event.target : null
    if (event.shiftKey || event.defaultPrevented || el?.closest('input, textarea, [contenteditable="true"]')) return
    // The same hold can produce a touch-origin contextmenu as well as the touch menu's own timer. The
    // touch menu owns a pending or fired hold; a touch contextmenu with no hold keeps the pointer menu.
    if ((event.nativeEvent as { pointerType?: string }).pointerType === 'touch' && (longPressTimer.current || longPressFired.current)) {
      event.preventDefault()
      return
    }
    // Only a readable message offers its text: a deleted notice or an encrypted placeholder does not.
    const imageAttachment = readable && saveableAttachment && isRenderableImageMime(saveableAttachment.mediaType) ? saveableAttachment : undefined
    const linkUrl = readable ? el?.closest('a[href]')?.getAttribute('href') ?? undefined : undefined
    const image = !!imageAttachment && !!el?.closest('[data-context-image]')
    const before = selectionBeforeClick.current
    selectionBeforeClick.current = null
    const picked = readable ? selectionForMenu(event.currentTarget, before) : { text: '' }
    const selected = picked.text
    const range = picked.range
    if (!hasMessageActions && !selected && !linkUrl && !image) return
    setMenuTarget({ selection: selected, range, linkUrl, image })
    messageMenu.handleContextMenu(event)
  }
  useEffect(() => {
    openMenusRef.current.pointer = messageMenu.isOpen
    reportMenus()
  }, [messageMenu.isOpen, reportMenus])
  // While a right-click menu is open, no message offers its hover actions; see index.css.
  useEffect(() => {
    if (!messageMenu.isOpen) return
    const root = document.documentElement
    root.dataset.messageMenu = 'open'
    return () => { delete root.dataset.messageMenu }
  }, [messageMenu.isOpen])
  // A message that is retracted or turns unreadable takes its open menu with it.
  useEffect(() => { if (!readable) messageMenu.close() }, [readable, messageMenu.close]) // eslint-disable-line react-hooks/exhaustive-deps

  const showSenderHeader = showAvatar && !isActionMessage(message.body)
  const quote = !message.isRetracted && replyContext && (
    <button
      type="button"
      onClick={() => requestMessageTarget(replyContext.messageId)}
      className="reply-quote-card flex items-start gap-1.5 py-1 pe-2 ps-2 mb-1.5 border-s-2 text-start min-w-0 max-w-full bg-fluux-bg-secondary hover:bg-fluux-hover/50 rounded-e transition-colors cursor-pointer select-none"
      // Bulk-copy selection frames the reply card with its sender hue.
      style={replyQuoteCardStyle(replyContext.senderColor)}
    >
      <CornerUpRight
        className="rtl-mirror size-3.5 flex-shrink-0 mt-0.5"
        style={{ color: replyContext.senderColor }}
      />
      <div className="text-sm text-fluux-muted min-w-0 max-w-full flex-1 [overflow-wrap:anywhere]">
        <span
          className="font-medium"
          style={{ color: replyContext.senderColor }}
        ><NickText nick={replyContext.senderName} /></span>
        <div className="reply-quote-preview min-w-0 max-w-full opacity-75 max-h-16 overflow-hidden">{renderQuotePreview(replyContext.body)}</div>
      </div>
    </button>
  )
  return (
    <div
      ref={bubbleRef}
      data-message-id={message.id}
      data-message-from={senderName}
      data-message-time={formatTime(message.timestamp)}
      data-message-date={format(message.timestamp, 'yyyy-MM-dd')}
      data-msg-saved-slot={hasSavedAction ? '' : undefined}
      data-message-body={deriveCopyBody(message, t)}
      data-hover-disabled={hasKeyboardSelection || isSelected || inThread ? '' : undefined}
      className={`relative message-hover-surface ${outerRowClass}`}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {/* Avatar, timestamp (when selected), or spacer - width adapts to time format and density */}
      <div className={`${avatarColWidth} flex-shrink-0 flex flex-col`} data-msg-avatar-column="">
        {/* /me action messages always show timestamp instead of avatar */}
        {isActionMessage(message.body) ? (
          <span className={`block text-center text-[10px] text-fluux-muted font-mono pt-0.5 ${isSelected ? 'opacity-100' : hasKeyboardSelection ? 'opacity-0' : 'opacity-0 group-hover:opacity-100 touch:opacity-100'} transition-opacity`}>
            {formatTime(message.timestamp)}
          </span>
        ) : showAvatar ? (
          <div
            role="button"
            tabIndex={0}
            className="select-none cursor-pointer"
            onClick={(e) => { e.stopPropagation(); setShowAvatarLightbox(true) }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setShowAvatarLightbox(true) } }}
            onContextMenu={onNickContextMenu}
            onTouchStart={onNickTouchStart}
            onTouchEnd={onNickTouchEnd}
            onTouchMove={onNickTouchEnd}
            onTouchCancel={onNickTouchEnd}
          >
            <Avatar
              identifier={avatarIdentifier}
              name={senderName}
              avatarUrl={avatarUrl}
              fallbackColor={avatarFallbackColor}
              size={avatarSize}
              presence={avatarPresence}
              presenceBorderColor="border-fluux-chat"
            />
          </div>
        ) : showTrustCue ? (
          // The trust badge holds the gutter at rest; hovering swaps it for the
          // timestamp every continuation row reveals there. Touch has no hover,
          // so there the badge stays and the gutter timestamp is not shown.
          <div className="relative">
            <span data-msg-trust-cue="" className={`flex justify-center pt-1 leading-none ${isSelected ? 'opacity-0' : hasKeyboardSelection ? 'opacity-100' : 'opacity-100 group-hover:opacity-0 touch:opacity-100'} transition-opacity`}>
              <TrustBadge securityContext={message.securityContext!} displayTrust={displayTrust} />
            </span>
            <span className={`absolute inset-x-0 top-0 block text-center text-[10px] text-fluux-muted font-mono pt-0.5 ${isSelected ? 'opacity-100' : hasKeyboardSelection ? 'opacity-0' : 'opacity-0 group-hover:opacity-100 touch:opacity-0'} transition-opacity`}>
              {formatTime(message.timestamp)}
            </span>
          </div>
        ) : (
          <span className={`block text-center text-[10px] text-fluux-muted font-mono pt-0.5 ${isSelected ? 'opacity-100' : hasKeyboardSelection ? 'opacity-0' : 'opacity-0 group-hover:opacity-100 touch:opacity-100'} transition-opacity`}>
            {formatTime(message.timestamp)}
          </span>
        )}
      </div>

      {/* Floating hover toolbar - hidden when user is composing or message is retracted */}
      {!message.isRetracted && (
        <DeferredMessageToolbar
          // The marker lets a press pin the row before hover intent fires.
          // Virtual cursor activation can open actions without a Tab event.
          idleAction={hasMessageActions && (
            <button
              type="button"
              data-message-actions-trigger
              tabIndex={-1}
              className="sr-only pointer-events-none opacity-0"
              aria-haspopup="dialog"
              aria-label={`${t('chat.moreOptions')} — ${senderName}`}
              onClick={event => {
                event.currentTarget.focus({ preventScroll: true })
                setActionAnchor(bubbleRef.current?.querySelector<HTMLElement>('[data-msg-chrome]') ?? null)
                setShowActionSheet(true)
              }}
            />
          )}
          onReaction={handleReaction}
          onReply={onReply}
          onEdit={onEdit}
          onDelete={onDelete}
          onCopyMessageLink={onCopyMessageLink}
          onToggleSaved={onToggleSaved}
          isSaved={isSaved}
          hasTrailingAction={hasSavedAction}
          onForward={onForward}
          myReactions={reactionsEnabled ? myReactions : []}
          canReply={canReply}
          canEdit={canEdit}
          canDelete={canDelete}
          interactionHeld={interactionHeld}
          isHidden={hideToolbar || false}
          isSelected={isSelected || false}
          hasKeyboardSelection={hasKeyboardSelection || false}
          showToolbarForSelection={showToolbarForSelection || false}
          showReactionPicker={showReactionPicker}
          setShowReactionPicker={setShowReactionPicker}
          showMoreMenu={showMoreMenu}
          setShowMoreMenu={setShowMoreMenu}
          isHovered={isHovered}
          onToolbarMouseEnter={onMouseEnter}
        />
      )}

      {/* Saved and whisper rows have local insets; only ordinary columns calibrate
          the conversation-wide row metrics. */}
      <div className="relative flex-1 min-w-0" data-msg-column="">
      <div
        // Opacity keeps the previous focus target available while the overlay captures and restores focus.
        className={`relative ${showActionSheet ? 'opacity-0' : ''} w-full min-w-0 touch:select-none touch:[-webkit-touch-callout:none] ${inThread ? ` bg-fluux-private-soft border-x border-fluux-private-border px-2.5 py-1 ${threadStart ? 'border-t rounded-t-lg' : ''} ${threadEnd ? 'border-b rounded-b-lg' : ''}` : ''}`}
        data-msg-chrome={showAvatar ? 'header' : 'cont'}
        data-msg-outgoing={message.isOutgoing ? '' : undefined}
        // Whisper borders/padding are not the ordinary row's width or chrome.
        data-msg-whisper={inThread ? '' : undefined}
        // Paint selection on the outer row without changing this content box.
        data-msg-selected={isSelected ? '' : undefined}
        onTouchStart={handleContentTouchStart}
        onTouchEnd={cancelLongPress}
        onTouchCancel={cancelLongPress}
        onTouchMove={cancelLongPress}
        onClickCapture={swallowPostLongPressClick}
        onMouseDown={handleContentMouseDown}
        onContextMenu={handleContentContextMenu}
      >
        {threadStart && (!canReply ? (
          <div className="flex items-center gap-1.5 pb-1 text-xs font-medium text-fluux-private">
            <Ear className="size-3.5 shrink-0" />
            <span className="truncate"><NickSentence i18nKey="rooms.whisperThread" nick={whisperWith} /></span>
          </div>
        ) : (
          // Clicking the header re-enters whisper mode (same flow as the
          // toolbar reply button); read-only threads keep the plain label.
          <button
            type="button"
            onClick={onReply}
            title={t('rooms.sendPrivateMessage')}
            className="flex max-w-full cursor-pointer items-center gap-1.5 -ms-1 mb-0.5 rounded px-1 py-0.5 text-xs font-medium text-fluux-private transition-colors hover:bg-fluux-private-hover"
          >
            <Ear className="size-3.5 shrink-0" />
            <span className="truncate"><NickSentence i18nKey="rooms.whisperThread" nick={whisperWith} /></span>
          </button>
        ))}
        {/* Nick header - hidden for /me action messages (nick is shown inline) */}
        {showSenderHeader && (
          // Row-chrome sampling needs the sender header to tell header rows apart (useRowMetrics).
          <div data-msg-sender className="flex items-center gap-1 pb-1">
            <div className="flex flex-1 min-w-0 items-baseline gap-2 flex-wrap">
              <UserInfoPopover
                contact={senderContact} jid={senderJid} occupantJid={senderOccupantJid} role={senderRole} affiliation={senderAffiliation}
                className={hasPassiveSavedMarker ? 'max-w-full [overflow-wrap:anywhere]' : undefined}
              >
                <span
                  className="font-medium"
                  style={{ color: senderColor }}
                  onContextMenu={onNickContextMenu}
                  // Stop the long-press from bubbling to the content wrapper so a
                  // hold on the nick opens the occupant menu, not the message sheet.
                  onTouchStart={(e) => { e.stopPropagation(); onNickTouchStart?.(e) }}
                  onTouchEnd={onNickTouchEnd}
                  onTouchMove={onNickTouchEnd}
                  onTouchCancel={onNickTouchEnd}
                >
                  <NickText nick={senderName} />
                </span>
              </UserInfoPopover>
              {nickExtras}
              <span className="text-xs text-fluux-muted">
                {formatTime(message.timestamp)}
              </span>
              {message.securityContext && (
                <TrustBadge securityContext={message.securityContext} displayTrust={displayTrust} />
              )}
            </div>
          </div>
        )}

        {roomQuotePending !== undefined && message.type === 'groupchat'
          ? <RoomReplyQuoteLayout message={message} pending={roomQuotePending}>{quote}</RoomReplyQuoteLayout>
          : quote}

        {/* Collapsible wrapper for long messages */}
        <CollapsibleContent messageId={messageRowId(message) ?? message.id} wrapIdentity={wrapIdentity} hasMedia={!!(message.attachment || message.linkPreview)}>
          {/* Encryption placeholders take precedence over body text so the
              sender's plaintext fallback never reaches the UI. encryptedPayload:
              an E2EE stanza we couldn't decrypt. unsupportedEncryption: a
              protocol this installation cannot handle (for example, legacy OMEMO). */}
          {!message.isRetracted && isOmittedDevice(message) ? (
            <div className="text-fluux-muted">
              <div className="font-medium">{t(decryptFailureKey('not-addressed'))}</div>
              <div>{t('chat.encryption.deviceNotIncludedHelp')}</div>
            </div>
          ) : message.encryptedPayload ? (
            <EncryptedPlaceholder reason={message.securityContext?.failureReason} protocolId={message.securityContext?.protocolId} />
          ) : message.unsupportedEncryption ? (
            <UnsupportedEncryptionNotice info={message.unsupportedEncryption} messageType={message.type} />
          ) : (hideForwardFallback && !shown.body) ? null : (
            <>
            {hasForwardFallback && !hideForwardFallback && (
              <div data-forward-quoted-copy className="text-xs text-fluux-muted mb-0.5">{t('chat.forwardQuotedCopy')}</div>
            )}
            <MessageBody
              wrapIdentity={wrapIdentity}
              body={shown.body}
              largeEmoji={showsLargeEmoji(message)}
              isEdited={message.isEdited}
              originalBody={message.originalBody}
              isRetracted={message.isRetracted}
              isModerated={message.isModerated}
              moderatedBy={message.moderatedBy}
              moderationReason={message.moderationReason}
              noStyling={message.noStyling}
              senderName={senderName}
              senderColor={senderColor}
              mentions={shown.mentions}
              nickname={nickname}
              knownNicks={knownNicks}
              resolveMentionColor={resolveMentionColor}
              mentionColors={mentionColors}
              isDarkMode={isDarkMode}
              highlightTerms={highlightTerms}
              isCurrentMatch={isCurrentMatch}
            />
            </>
          )}

          {copyShown && (
            <ForwardedCopyCard message={message} formatTime={formatTime} isDarkMode={isDarkMode} onMediaLoad={handleMediaLoad} isOwnMessage={message.isOutgoing} />
          )}

          {/* A structured copy already shows the source, so no second preview of the same link. */}
          {!(message.forwarded && !message.isRetracted) && <RoomMessageLinkPreview message={message} formatTime={formatTime} isDarkMode={isDarkMode} onSourceShown={hasForwardFallback ? setSourceShown : undefined} />}

          {/* File attachments (image, video, audio, text preview, document card) - hidden for retracted */}
          {/* A forwarded copy draws the file inside its own quote. */}
          {!message.isRetracted && !copyShown && message.attachment && <MessageAttachments attachment={message.attachment} onMediaLoad={handleMediaLoad} isOwnMessage={message.isOutgoing} />}

          {/* Link preview - hidden for retracted */}
          {!message.isRetracted && message.linkPreview && <LinkPreviewCard preview={message.linkPreview} onLoad={handleMediaLoad} isOwnMessage={message.isOutgoing} />}

          {/* Poll display - hidden for retracted */}
          {!message.isRetracted && message.poll && (
            <PollCard
              poll={message.poll}
              reactions={message.reactions ?? {}}
              myReactions={myReactions}
              onVote={onPollVote ?? handleReaction}
              onClosePoll={onClosePoll}
              isClosed={!!message.pollClosedAt}
              getReactorName={getReactorName}
            />
          )}

          {/* Poll closed result display */}
          {!message.isRetracted && message.pollClosed && (
            <PollClosedCard pollClosed={message.pollClosed} closedAt={message.timestamp} />
          )}
        </CollapsibleContent>

        {/* Reactions display — filter out poll-vote emojis so votes don't double-show as reaction pills */}
        {hasViewableReactions && (
          <MessageReactions
            reactions={filteredReactions}
            myReactions={filteredMyReactions}
            onReaction={handleReaction}
            getReactorName={getReactorName}
            onShowReactors={setReactorEmoji}
          />
        )}

        {/* Delivery error indicator */}
        {message.deliveryError && (
          <div className="flex flex-col gap-1 pt-1">
            <div className="flex items-center gap-1.5 text-fluux-error">
              <AlertCircle className="size-3.5 flex-shrink-0" />
              <span className="text-xs font-medium">{message.deliveryError.condition === 'unconfirmed-delivery'
                ? t('chat.deliveryUnconfirmed') : t('chat.deliveryFailed')}</span>
              <span className="text-xs text-fluux-muted">—</span>
              <button
                type="button"
                onClick={() => setShowErrorDetails(!showErrorDetails)}
                className="text-xs text-fluux-muted hover:text-fluux-text cursor-pointer underline"
              >
                {t('chat.viewError')}
              </button>
              {onRetry && (
                <>
                  <span className="text-xs text-fluux-muted">·</span>
                  <button
                    type="button"
                    onClick={onRetry}
                    className="text-xs text-fluux-link hover:text-fluux-link-hover cursor-pointer underline flex items-center gap-1"
                  >
                    <RefreshCw className="size-3" />
                    {t('chat.retry')}
                  </button>
                </>
              )}
            </div>
            {showErrorDetails && (
              <div className="text-xs text-fluux-muted ps-5 py-1 bg-red-500/5 rounded">
                {t('chat.errorDetails', { error: formatXMPPError(message.deliveryError) })}
              </div>
            )}
          </div>
        )}

        {/* Whisper thread footer: counterpart is no longer in the room — reply disabled */}
        {threadEnd && counterpartGone && (
          <div className="flex items-center gap-1.5 pt-1.5 text-xs text-fluux-muted">
            <UserX className="size-3.5 shrink-0" />
            <span className="truncate"><NickSentence i18nKey="rooms.whisperCounterpartGone" nick={whisperWith} /></span>
          </div>
        )}
      </div>
      {readMarkerBadge}
      </div>

      {hasPassiveSavedMarker && (
        <span data-testid="saved-marker" role="img" aria-label={t('saved.marker')} title={t('saved.marker')} className="me-1 mt-0.5 shrink-0 self-start text-fluux-muted pointer-events-none">
          <Bookmark className="size-3 fill-current" />
        </span>
      )}
      {hasSavedAction && (
        <button
          ref={savedButtonRef}
          type="button"
          data-testid="saved-marker"
          aria-label={t('chat.removeFromSaved')}
          title={t('chat.removeFromSaved')}
          className="tap-target size-6 shrink-0 self-start inline-flex items-center justify-center rounded text-fluux-muted hover:text-fluux-text hover:bg-fluux-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-fluux-brand"
          onClick={(event) => { event.stopPropagation(); onRemoveSaved() }}
          onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation() }}
          onKeyUp={(event) => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation() }}
        >
          <Bookmark className="size-3 fill-current" />
        </button>
      )}

      {/* Avatar lightbox overlay */}
      {showAvatarLightbox && (
        <AvatarLightbox
          avatarUrl={avatarUrl}
          identifier={avatarIdentifier}
          name={senderName}
          fallbackColor={avatarFallbackColor}
          onClose={() => setShowAvatarLightbox(false)}
        />
      )}

      {reactorEmoji !== null && hasViewableReactions && (
        <MessageReactorsSheet
          reactions={filteredReactions}
          initialEmoji={reactorEmoji}
          getReactorName={getReactorName}
          getReactorDetails={getReactorDetails}
          onClose={() => setReactorEmoji(null)}
        />
      )}

      {messageMenu.isOpen && <MessageContextMenu
        menu={messageMenu}
        target={menuTarget}
        imageUrl={saveableAttachment?.url}
        onSaveImage={saveableAttachment
          ? () => downloadAttachment(saveableAttachment, { errorMessage: t('common.downloadFailed') })
          : undefined}
        onReaction={handleReaction}
        myReactions={reactionsEnabled ? myReactions : []}
        onShowReactors={hasViewableReactions ? () => setReactorEmoji(Object.keys(filteredReactions)[0]) : undefined}
        body={canCopyBody ? message.body : undefined}
        onReply={onReply}
        onEdit={onEdit}
        onDelete={onDelete}
        onCopyMessageLink={onCopyMessageLink}
        onForward={onForward}
        onToggleSaved={onToggleSaved}
        isSaved={isSaved}
        onSaveAttachment={saveableAttachment
          ? () => downloadAttachment(saveableAttachment, { errorMessage: t('common.downloadFailed') })
          : undefined}
        canReply={canReply && !readOnlyActions}
        canEdit={canEdit && !readOnlyActions}
        canDelete={canDelete && !readOnlyActions}
      />}

      {/* Touch action menu — opened by a long press.
          Mounted only while open so the list never carries one menu per row. */}
      {showActionSheet && !message.isRetracted && (
        <MessageActionSheet
          open
          anchor={actionAnchor}
          onClose={() => {
            longPressFired.current = false
            setShowActionSheet(false)
          }}
          onReaction={handleReaction}
          myReactions={reactionsEnabled ? myReactions : []}
          onShowReactors={hasViewableReactions ? () => setReactorEmoji(Object.keys(filteredReactions)[0]) : undefined}
          body={canCopyBody ? message.body : undefined}
          onReply={onReply}
          onEdit={onEdit}
          onDelete={onDelete}
          onCopyMessageLink={onCopyMessageLink}
          onToggleSaved={onToggleSaved}
          isSaved={isSaved}
          onForward={onForward}
          onSaveAttachment={saveableAttachment
            ? () => downloadAttachment(saveableAttachment, { errorMessage: t('common.downloadFailed') })
            : undefined}
          canReply={canReply}
          canEdit={canEdit}
          canDelete={canDelete}
        />
      )}
    </div>
  )
}, arePropsEqual)

/** Lock badge for an encrypted message, coloured and shaped by its displayed trust. */
function TrustBadge({ securityContext, displayTrust }: {
  securityContext: NonNullable<BaseMessage['securityContext']>
  displayTrust: NonNullable<BaseMessage['securityContext']>['trust'] | undefined
}) {
  const { t } = useTranslation()
  return (
    <Tooltip content={formatSecurityTooltip(t, { ...securityContext, trust: displayTrust ?? securityContext.trust })} position="top" triggerMode="click">
      <span
        className={`flex items-center ${trustVisual(
          displayTrust === 'verified'
            ? 'verified'
            : displayTrust === 'rejected'
            ? 'rejected'
            : displayTrust === 'untrusted'
            ? 'decryptFailed'
            : 'trusted'
        ).colorClass}`}
        aria-label={`Encrypted with ${securityContext.protocolId}, trust ${displayTrust}`}
      >
        {displayTrust === 'verified'
          ? <ShieldCheck className="size-3" />
          : displayTrust === 'rejected'
          ? <ShieldX className="size-3" />
          : displayTrust === 'untrusted'
          ? <ShieldAlert className="size-3" />
          : <Shield className="size-3" />}
      </span>
    </Tooltip>
  )
}

/**
 * Translation keys of the notes the SDK and the encryption plugins write. Messages are saved with
 * the English text, so these must keep matching it.
 */
const SECURITY_NOTE_KEYS = new Map([
  ['Could not decrypt', 'notDecrypted'],
  ['Could not decrypt (malformed)', 'malformed'],
  ['Could not decrypt (not-addressed)', 'notAddressed'],
  ['Could not decrypt (session needs repair)', 'sessionRepair'],
  ['Signature did not verify', 'signatureFailed'],
  ['Signature did not verify against sender key', 'signatureFailedForKey'],
  ['signcrypt signature did not verify against available sender key', 'signcryptSignatureFailed'],
  ['Sender key not cached — signature not checked', 'senderKeyMissing'],
  ['Signature verified but signer is not in the eligible key set', 'signerNotAccepted'],
  ['Re-verification failed', 'recheckFailed'],
  ['signcrypt message contains no signature', 'signcryptSignatureMissing'],
])

/**
 * Build the tooltip that activating the per-message lock indicator opens.
 * It starts with protocol + trust; plugin-supplied `notes` follow, so the
 * user can tell apart e.g. "signature did not verify" (alarming) from
 * "sender key not cached — signature not checked" (benign, resolves after
 * the peer is probed). The parts are joined by newlines, which the tooltip
 * shows as spaces. A note without a translation, such as a raw error
 * message, is shown as it is.
 */
export function formatSecurityTooltip(
  t: (key: string, opts?: Record<string, unknown>) => string,
  ctx: NonNullable<BaseMessage['securityContext']>,
): string {
  const header = t('chat.encryption.tooltip.header')
  const protocol = t(`chat.encryption.tooltip.protocol.${ctx.protocolId}`, {
    // Protocol ids such as `omemo:2` contain i18next's namespace separator.
    nsSeparator: false,
    defaultValue: ctx.protocolId,
  })
  const trust = t(`chat.encryption.tooltip.trust.${ctx.trust}`)
  const head = `${header} · ${protocol} · ${trust}`
  if (!ctx.notes || ctx.notes.length === 0) return head
  const notes = ctx.notes.map((note) => {
    // A rejected OpenPGP message carries the plugin's own error, which starts with its name.
    const [, source, detail] = /^((?:SequoiaPgpPlugin|WebOpenPGPPlugin): )(signcrypt .+)$/.exec(note) ?? ['', '', note]
    const key = SECURITY_NOTE_KEYS.get(detail)
    return key ? source + t(`chat.encryption.tooltip.note.${key}`) : note
  })
  return [head, ...notes].join('\n')
}

/**
 * Build the reply-context view model for a message's quoted reply.
 *
 * The referenced ("original") message is resolved by the caller — reactively,
 * via `useReferencedMessage` — and passed in directly. buildReplyContext does
 * NOT look it up itself: a render-time lookup inside a memoized row freezes on
 * the XEP-0428 fallback when the target only loads later. When `originalMessage`
 * is undefined the reply's `fallbackBody` is shown instead.
 *
 * @param message - The message that has a replyTo
 * @param originalMessage - The resolved referenced message, or undefined if not (yet) available
 * @param getSenderName - Function to get display name from sender ID
 * @param getSenderColor - Function to get color from sender ID
 * @param getAvatarInfo - Function to get avatar URL and identifier from sender
 * @returns ReplyContext or undefined if no reply
 */
export function buildReplyContext<T extends BaseMessage>(
  message: T,
  originalMessage: T | null | undefined,
  getSenderName: (msg: T | undefined, fallbackId: string | undefined) => string,
  getSenderColor: (msg: T | undefined, fallbackId: string | undefined, isDarkMode?: boolean) => string,
  getAvatarInfo: (msg: T | undefined, fallbackId: string | undefined) => { avatarUrl?: string; avatarIdentifier: string },
  t: Parameters<typeof wordMessagePreview>[1],
  isDarkMode?: boolean
): MessageBubbleProps['replyContext'] {
  if (!message.replyTo || originalMessage === null || (originalMessage && isSpamModerated(originalMessage))) return undefined

  const fallbackId = message.replyTo.to
  const senderName = getSenderName(originalMessage, fallbackId)
  const senderColor = getSenderColor(originalMessage, fallbackId, isDarkMode)
  // The same wording as list previews (attachments, styling, etc.), keeping a leading quote of a non-reply
  const body = (originalMessage?.isRetracted && message.replyTo.fallbackBody)
    || (originalMessage ? wordMessagePreview(originalMessage, t) : message.replyTo.fallbackBody)
    || t('chat.originalMessageNotFound')
  const { avatarUrl, avatarIdentifier } = getAvatarInfo(originalMessage, fallbackId)

  const messageId = (originalMessage?.type === 'groupchat' ? messageRowRef(originalMessage) : originalMessage?.id)
    ?? message.replyTo.id

  return {
    senderName,
    senderColor,
    body,
    messageId,
    avatarUrl,
    avatarIdentifier,
  }
}
