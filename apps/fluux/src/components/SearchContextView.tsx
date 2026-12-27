import { searchResultMessageIdentity } from '@/utils/searchResultIdentity'
import { isSpamModerated } from '@/utils/spamModeration'
/**
 * SearchContextView - Read-only message context view for search results.
 *
 * When a search result is clicked, this component renders in the main content
 * area showing the conversation's messages centered on the matched message.
 * The message list is read-only (no composer, no toolbar actions).
 *
 * The user can navigate to the real conversation via:
 * - A "Go to message" button in the bottom banner
 * - The "Go to message" button of the notice shown once the preview reaches
 *   its message limit (earlier messages are only in the conversation)
 * - Clicking the highlighted message itself
 */
import { useState, useEffect, useCallback, useMemo, memo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  chatArchivePair,
  sameChatMessage,
  useSearch,
  useRoomMessageSnapshots,
  useReferencedMessage,
  createMessageLookup,
  getBareJid,
  getLocalPart,
  getResource,
  getMyReactions,
  roomScope,
  sameLogicalMessage,
  roomStanzaIdsMergeable,
  isMessageRow,
  messageRowRef,
  useContactIdentities,
  hideIgnoredRoomMessages,
  type Message,
  type RoomMessage,
  type BaseMessage,
  type ContactIdentity,
} from '@fluux/sdk'
import { getMessages } from '@fluux/sdk/cache'
import { findQuotedAuthors, getSearchClient, improvesQuotedAuthor, type IgnoredUser, type QuotedAuthor } from '@fluux/sdk/stores'
import { useConnectionStore, useIgnoreStore, useRoomStore } from '@fluux/sdk/react'
import { MessageBubble, MessageList, shouldShowAvatar, buildReplyContext } from './conversation'
import { messageRowId, messageRowKey } from './conversation/messageRowIdentity'
import type { StaticRows } from './conversation/messageListBoundary'
import { resolveRoomAvatar } from './conversation/roomSenderResolution'
import { PREVIEW_MESSAGE_LIMIT } from '@/utils/previewMessageLimit'
import { captureListOrigin } from '@/utils/listOrigin'
import { useNavigateToTarget } from '@/hooks/useNavigateToTarget'
import { useWindowDrag, useTimeFormat, useMode } from '@/hooks'
import { auroraSenderColor, nickColorSeed } from '@/utils/senderColor'
import { ArrowLeft, ExternalLink, Search } from 'lucide-react'

/** Number of messages to load on each side of the target */
const CONTEXT_BATCH_SIZE = 50

/** One empty list for every room nobody is ignored in: the ignore store selector compares by identity. */
const NO_IGNORED_USERS: IgnoredUser[] = []
const NO_QUOTED_AUTHORS: ReadonlyMap<string, QuotedAuthor> = new Map()

/**
 * `known` with each author in `found` that names who wrote a quoted message on better
 * evidence. Authors are never dropped: a lookup that finds less now must not show a
 * reply already known to quote someone ignored.
 */
function withBetterQuotedAuthors(known: ReadonlyMap<string, QuotedAuthor>, found: ReadonlyMap<string, QuotedAuthor>): ReadonlyMap<string, QuotedAuthor> {
  const better = [...found].filter(([key, author]) => improvesQuotedAuthor(known.get(key), author))
  return better.length > 0 ? new Map([...known, ...better]) : known
}

function roomRows(messages: (Message | RoomMessage)[]): RoomMessage[] {
  return messages.filter((message): message is RoomMessage => message.type === 'groupchat')
}

export function chatSearchContextRowId(message: Parameters<typeof messageRowRef>[0] & { from: string }): string {
  const archive = chatArchivePair(message)
  if (archive) return JSON.stringify([message.from, 'account-archive', archive.by, archive.id])
  return JSON.stringify([message.from, message.stanzaId ? 'stanza' : message.originId ? 'origin' : 'client',
    message.stanzaId || message.originId || message.id])
}

/** Joins the messages before and after a target into one list in time order, dropping the same message seen twice (cache and archive, or an edit). */
export function mergeContextMessages(
  before: (Message | RoomMessage)[],
  after: (Message | RoomMessage)[],
  conversationJid: string,
  isRoom: boolean,
): (Message | RoomMessage)[] {
  const scope = roomScope(conversationJid)
  const merged: (Message | RoomMessage)[] = []
  for (const msg of [...before, ...after]) {
    if (!merged.some(existing => isRoom
      ? existing.type === 'groupchat' && msg.type === 'groupchat' && roomStanzaIdsMergeable(existing, msg) && sameLogicalMessage(scope, existing, msg)
      : sameChatMessage(existing, msg))) {
      merged.push(msg)
    }
  }
  return merged.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
}

export function SearchContextView({ onBack }: { onBack?: () => void }) {
  const { t } = useTranslation()
  const { query, previewResult, setPreviewResult, isSearchingMAM } = useSearch()
  const { navigateToConversation, navigateToRoom } = useNavigateToTarget()
  const { dragRegionProps } = useWindowDrag()
  const { resolvedMode } = useMode()
  const isDarkMode = resolvedMode === 'dark'

  // Extract search terms for highlighting in message bodies
  const highlightTerms = query
    ? query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2)
    : []

  // Connection state for own messages
  const jid = useConnectionStore((s) => s.jid)
  const ownAvatar = useConnectionStore((s) => s.ownAvatar)
  const ownNickname = useConnectionStore((s) => s.ownNickname)
  const myBareJid = jid ? getBareJid(jid) : undefined

  // Contact identities for sender resolution
  const contactsByJid = useContactIdentities()

  // Message state (loaded from IndexedDB cache, not from stores)
  const [messages, setMessages] = useState<(Message | RoomMessage)[]>([])
  const [quotedAuthors, setQuotedAuthors] = useState(NO_QUOTED_AUTHORS)
  const [isLoading, setIsLoading] = useState(true)
  const [isLoadingOlder, setIsLoadingOlder] = useState(false)
  const [isHistoryComplete, setIsHistoryComplete] = useState(false)
  // The first render after switching results still holds the previous result's messages and flags.
  const [loadedResult, setLoadedResult] = useState<typeof previewResult>(null)

  const highlightedMessage = useMemo(() => {
    if (!previewResult) return null
    const identity = searchResultMessageIdentity(previewResult)
    if (previewResult.isRoom) return identity
    const candidates = messages.filter(message => message.type === 'chat' &&
      message.conversationId === previewResult.conversationId && message.from === identity.from)
    const archive = chatArchivePair(identity)
    if (archive) return candidates.find(message => message.ownArchiveId === archive.id && message.ownArchiveBy === archive.by) ?? identity
    const compatible = candidates.filter(message => sameChatMessage(message, identity))
    const authoritative = compatible.filter(message =>
      identity.stanzaId && message.stanzaId === identity.stanzaId || identity.originId && message.originId === identity.originId)
    const matches = authoritative.length ? authoritative : compatible
    return (matches.length === 1 ? matches[0] : matches.find(message => +message.timestamp === previewResult.timestamp)) ?? identity
  }, [messages, previewResult])
  const previewRowId = highlightedMessage
    ? previewResult?.isRoom ? messageRowId(highlightedMessage) : chatSearchContextRowId(highlightedMessage)
    : undefined

  // Load messages centered on the target
  useEffect(() => {
    if (!previewResult) {
      setMessages([])
      setIsLoading(false)
      return
    }

    let cancelled = false
    setIsLoading(true)
    setIsHistoryComplete(false)

    const targetDate = new Date(previewResult.timestamp)

    const loadMessages = async () => {
      try {
        let before: (Message | RoomMessage)[]
        let after: (Message | RoomMessage)[]

        if (previewResult.isRoom) {
          before = await getMessages('room', previewResult.conversationId, {
            before: targetDate,
            limit: CONTEXT_BATCH_SIZE,
          })
          after = await getMessages('room', previewResult.conversationId, {
            after: new Date(targetDate.getTime() - 1),
            limit: CONTEXT_BATCH_SIZE,
          })
        } else {
          before = await getMessages('chat', previewResult.conversationId, {
            before: targetDate,
            limit: CONTEXT_BATCH_SIZE,
          })
          after = await getMessages('chat', previewResult.conversationId, {
            after: new Date(targetDate.getTime() - 1),
            limit: CONTEXT_BATCH_SIZE,
          })
        }

        // If local cache has insufficient context for a MAM result, fetch from server
        const totalLocal = before.length + after.length
        if (previewResult.source === 'mam' && totalLocal < 5) {
          const client = getSearchClient()
          if (client) {
            try {
              const mamContext = await client.messages.fetchContextAround(
                previewResult.conversationId,
                targetDate.toISOString(),
                CONTEXT_BATCH_SIZE
              )
              // Use MAM results as the context
              before = mamContext.messages as (Message | RoomMessage)[]
              after = []

              // Trigger background catch-up to fill the gap (non-blocking)
              void client.messages.catchUpTo(
                previewResult.conversationId,
                targetDate.toISOString(),
              )
            } catch {
              // MAM fetch failed — use whatever local context we have
            }
          }
        }

        const merged = mergeContextMessages(before, after, previewResult.conversationId, previewResult.isRoom)
        // Resolved before the rows show, so a reply quoting someone ignored never appears first.
        const quoted = previewResult.isRoom ? await findQuotedAuthors(previewResult.conversationId, roomRows(merged)) : NO_QUOTED_AUTHORS

        if (!cancelled) {
          setMessages(merged)
          setQuotedAuthors(quoted)
          setIsHistoryComplete(before.length < CONTEXT_BATCH_SIZE)
        }
      } catch (err) {
        console.warn('Failed to load search context messages:', err)
        if (!cancelled) setMessages([])
      } finally {
        if (!cancelled) {
          setIsLoading(false)
          setLoadedResult(previewResult)
        }
      }
    }

    void loadMessages()
    return () => { cancelled = true }
  }, [previewResult])

  // An archive page can bring the message a reply in view quotes.
  useEffect(() => {
    if (isSearchingMAM || !previewResult?.isRoom || loadedResult !== previewResult) return
    let cancelled = false
    void findQuotedAuthors(previewResult.conversationId, roomRows(messages)).then((quoted) => {
      if (!cancelled) setQuotedAuthors((prev) => withBetterQuotedAuthors(prev, quoted))
    })
    return () => { cancelled = true }
  }, [isSearchingMAM, previewResult, loadedResult, messages])


  // Load older messages on scroll to top
  const handleScrollToTop = useCallback(async () => {
    if (!previewResult || isLoadingOlder || isHistoryComplete || messages.length === 0) return
    const limit = Math.min(CONTEXT_BATCH_SIZE, PREVIEW_MESSAGE_LIMIT - messages.length)
    if (limit <= 0) return

    setIsLoadingOlder(true)
    try {
      const oldestTimestamp = messages[0].timestamp
      let older: (Message | RoomMessage)[]

      if (previewResult.isRoom) {
        older = await getMessages('room', previewResult.conversationId, {
          before: oldestTimestamp,
          limit,
        })
      } else {
        older = await getMessages('chat', previewResult.conversationId, {
          before: oldestTimestamp,
          limit,
        })
      }

      if (older.length < limit) {
        setIsHistoryComplete(true)
      }

      if (older.length > 0) {
        const quoted = previewResult.isRoom ? await findQuotedAuthors(previewResult.conversationId, roomRows(older)) : NO_QUOTED_AUTHORS
        if (quoted.size > 0) setQuotedAuthors((prev) => withBetterQuotedAuthors(prev, quoted))
        setMessages((prev) => [...older, ...prev])
      }
    } catch (err) {
      console.warn('Failed to load older messages:', err)
    } finally {
      setIsLoadingOlder(false)
    }
  }, [previewResult, isLoadingOlder, isHistoryComplete, messages])

  // Navigate to the real conversation
  const handleGoToMessage = useCallback(() => {
    if (!previewResult || !highlightedMessage) return
    captureListOrigin('search', previewResult.conversationId)
    setPreviewResult(null)
    if (previewResult.isRoom) {
      navigateToRoom(previewResult.conversationId, messageRowRef(searchResultMessageIdentity(previewResult)))
    } else {
      navigateToConversation(previewResult.conversationId, chatArchivePair(highlightedMessage) ? messageRowRef(highlightedMessage) : highlightedMessage.id)
    }
  }, [previewResult, highlightedMessage, setPreviewResult, navigateToConversation, navigateToRoom])

  // Handle click on the highlighted message
  const handleHighlightedMessageClick = useCallback(() => {
    handleGoToMessage()
  }, [handleGoToMessage])

  // Handle back / close
  const handleBack = useCallback(() => {
    setPreviewResult(null)
    onBack?.()
  }, [setPreviewResult, onBack])

  if (!previewResult || !highlightedMessage) return null

  const isAtMessageLimit = !isLoading && loadedResult === previewResult && messages.length >= PREVIEW_MESSAGE_LIMIT && !isHistoryComplete

  // Resolve conversation name
  const conversationName = previewResult.conversationName

  return (
    <div className="flex flex-col h-full bg-fluux-surface/50">
      {/* Header */}
      <header className="pane-header px-4 flex items-center border-b border-fluux-bg shadow-sm gap-3" {...dragRegionProps}>
        {/* Back button - mobile */}
        {onBack && (
          <button
            type="button"
            onClick={handleBack}
            className="p-1 -ms-1 rounded hover:bg-fluux-hover multi-pane:hidden tap-target"
            aria-label={t('common.back', 'Back')}
          >
            <ArrowLeft className="size-5 text-fluux-muted rtl-mirror" />
          </button>
        )}

        {/* Search icon */}
        <div className="size-9 bg-fluux-bg rounded-full flex items-center justify-center flex-shrink-0">
          <Search className="size-5 text-fluux-muted" />
        </div>

        {/* Conversation info */}
        <div className="flex-1 min-w-0">
          <div className="type-view-title text-fluux-text truncate !leading-tight">
            {conversationName}
          </div>
          <div className="text-xs text-fluux-muted">
            {t('search.contextView')}
          </div>
        </div>

      </header>

      {/* Message list (read-only) */}
      {isAtMessageLimit && (
        <div className="px-4 py-2 border-b border-fluux-hover flex items-center justify-between gap-3 text-xs text-fluux-muted">
          <span>{t('search.previewCapNotice', { limit: PREVIEW_MESSAGE_LIMIT })}</span>
          <button
            type="button"
            onClick={handleGoToMessage}
            className="px-2 py-1 font-medium rounded-md bg-fluux-brand/10 text-fluux-brand-on-tint hover:bg-fluux-brand/20 transition-colors flex-shrink-0"
          >
            {t('search.goToMessage')}
          </button>
        </div>
      )}
      <div className="flex-1 flex flex-col min-h-0 p-1">
        <SearchContextMessageList
          messages={messages}
          conversationId={`search-preview:${previewResult.conversationId}`}
          messageConversationId={previewResult.conversationId}
          isRoom={previewResult.isRoom}
          highlightedMessage={highlightedMessage}
          onHighlightedClick={handleHighlightedMessageClick}
          contactsByJid={contactsByJid}
          myBareJid={myBareJid}
          ownAvatar={ownAvatar}
          ownNickname={ownNickname}
          isDarkMode={isDarkMode}
          highlightTerms={highlightTerms}
          landOn={{ rowId: previewRowId, key: previewResult, holding: isLoading }}
          onScrollToTop={messages.length >= PREVIEW_MESSAGE_LIMIT ? undefined : handleScrollToTop}
          isLoadingOlder={isLoadingOlder}
          isHistoryComplete={isHistoryComplete}
          isLoading={isLoading}
          hideIgnored
          quotedAuthors={quotedAuthors}
        />
      </div>

      {/* Bottom banner — search preview indicator with Go to message action */}
      <div className="preview-footer px-3 pt-3 pb-safe-3 border-t border-fluux-hover flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-fluux-muted">
          <Search className="size-4" />
          <span className="text-sm">{t('search.previewBanner')}</span>
        </div>
        <button
          type="button"
          onClick={handleGoToMessage}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md
                     bg-fluux-brand/10 text-fluux-brand-on-tint hover:bg-fluux-brand/20 transition-colors flex-shrink-0"
        >
          <ExternalLink className="size-3.5" />
          {t('search.goToMessage')}
        </button>
      </div>
    </div>
  )
}

// ============================================================================
// SearchContextMessageList — read-only message list
// ============================================================================

export const SearchContextMessageList = memo(function SearchContextMessageList({
  messages,
  conversationId,
  messageConversationId,
  isRoom,
  highlightedMessage,
  onHighlightedClick,
  contactsByJid,
  myBareJid,
  ownAvatar,
  ownNickname,
  isDarkMode,
  highlightTerms,
  landOn,
  onScrollToTop,
  isLoadingOlder,
  isHistoryComplete,
  isLoading,
  hideIgnored = false,
  quotedAuthors = NO_QUOTED_AUTHORS,
}: {
  messages: (Message | RoomMessage)[]
  conversationId: string
  messageConversationId: string
  isRoom: boolean
  highlightedMessage: Parameters<typeof messageRowRef>[0] & { from: string; originId?: string; type?: 'chat' | 'groupchat' }
  onHighlightedClick: () => void
  contactsByJid: Map<string, ContactIdentity>
  myBareJid?: string
  ownAvatar?: string | null
  ownNickname?: string | null
  isDarkMode?: boolean
  highlightTerms?: string[]
  /** The row the preview lands on and highlights; a new `key` restarts the landing. */
  landOn?: StaticRows<Message | RoomMessage>['landOn']
  onScrollToTop?: () => void
  isLoadingOlder?: boolean
  isHistoryComplete?: boolean
  isLoading?: boolean
  /** Leave out what the room's ignore list hides from search. Saved items keep the message the user saved. */
  hideIgnored?: boolean
  /** Who wrote the messages that replies quote, as `findQuotedAuthors` resolves them, so a reply quoting someone ignored is hidden as well. */
  quotedAuthors?: ReadonlyMap<string, QuotedAuthor>
}) {
  const { t } = useTranslation()
  const { formatTime, effectiveTimeFormat } = useTimeFormat()
  const roomJid = isRoom
    ? messages.find((message): message is RoomMessage => message.type === 'groupchat')?.roomJid
    : undefined
  const room = useRoomStore((state) => roomJid ? state.rooms.get(roomJid) : undefined)
  const ignoredForRoom = useIgnoreStore((state) => hideIgnored && roomJid ? state.ignoredUsers[roomJid] ?? NO_IGNORED_USERS : NO_IGNORED_USERS)

  const roomSnapshots = useMemo(() => messages.filter((message): message is RoomMessage =>
    isRoom && message.type === 'groupchat'), [isRoom, messages])
  const resolvedRoomMessages = useRoomMessageSnapshots(roomJid, roomSnapshots)
  const occupantIdToJidCache = room?.occupantIdToJidCache
  const displayMessages = useMemo<(Message | RoomMessage)[]>(() => isRoom
    ? hideIgnoredRoomMessages(resolvedRoomMessages.filter(message => !isSpamModerated(message)), ignoredForRoom,
      occupantIdToJidCache, quotedAuthors)
    : messages.filter(message => !isSpamModerated(message)), [isRoom, resolvedRoomMessages, messages, ignoredForRoom, occupantIdToJidCache, quotedAuthors])

  // Build message lookup for reply context
  const messagesById = useMemo(() => isRoom ? undefined : createMessageLookup(messages), [isRoom, messages])

  // No-op handlers for read-only mode
  const noop = () => {}
  const noopAsync = async () => {}

  // Render function for messages
  const renderMessage = (msg: Message | RoomMessage, idx: number, groupMessages: (Message | RoomMessage)[], _showNewMarker: boolean, onMediaLoad: () => void) => {
    const isHighlighted = isRoom
      ? highlightedMessage.stanzaId
        ? isMessageRow(msg, messageRowRef(highlightedMessage))
        : sameLogicalMessage(roomScope(messageConversationId), msg, highlightedMessage)
      : chatSearchContextRowId(msg) === chatSearchContextRowId(highlightedMessage)

    // Resolve sender info
    let senderName: string
    let senderColor: string
    let avatarUrl: string | undefined
    let avatarIdentifier: string
    let senderJid: string | undefined

    if (isRoom && msg.type === 'groupchat') {
      const roomMsg = msg as RoomMessage
      const avatar = room
        ? resolveRoomAvatar(
            { nick: roomMsg.nick, occupantId: roomMsg.occupantId, isOwn: roomMsg.isOutgoing },
            room,
            contactsByJid,
            ownAvatar,
          )
        : undefined
      const contact = avatar?.senderBareJid
        ? contactsByJid.get(avatar.senderBareJid)
        : undefined
      senderName = avatar?.matchedNick || contact?.name || roomMsg.nick
      avatarIdentifier = avatar?.avatarIdentifier
        || roomMsg.occupantId
        || `${roomMsg.roomJid}/${roomMsg.nick}`
      avatarUrl = roomMsg.isOutgoing ? (ownAvatar || undefined) : avatar?.avatarUrl
      senderColor = auroraSenderColor(
        nickColorSeed({
          occupantId: roomMsg.occupantId,
          bareJid: avatar?.senderBareJid,
          nick: roomMsg.nick,
        }),
        isDarkMode ?? true,
      )
      senderJid = avatar?.senderBareJid

      // Check if it's own message
      if (roomMsg.isOutgoing) {
        senderName = ownNickname || roomMsg.nick
        senderColor = 'var(--fluux-text-self)'
      }
    } else {
      const senderBareJid = getBareJid(msg.from)
      const contact = contactsByJid.get(senderBareJid)
      senderName = msg.isOutgoing
        ? (ownNickname || getLocalPart(msg.from))
        : (contact?.name || getLocalPart(msg.from))
      senderColor = msg.isOutgoing
        ? 'var(--fluux-text-self)'
        : auroraSenderColor(senderBareJid, isDarkMode ?? true)
      avatarUrl = msg.isOutgoing ? (ownAvatar || undefined) : contact?.avatar
      avatarIdentifier = senderBareJid
      senderJid = senderBareJid
    }

    const renderWithTarget = (replyTarget: BaseMessage | null | undefined) => {
      const replyContext = buildReplyContext(
        msg,
        replyTarget,
        (originalMsg, fallbackId) => {
          if (originalMsg?.isOutgoing) return ownNickname || getLocalPart(originalMsg.from)
          if (isRoom && originalMsg?.type === 'groupchat') return (originalMsg as RoomMessage).nick
          if (originalMsg) return contactsByJid.get(getBareJid(originalMsg.from))?.name || getLocalPart(originalMsg.from)
          if (!fallbackId) return t('contacts.unknown')
          return (isRoom ? getResource(fallbackId) : undefined) || getLocalPart(fallbackId)
        },
        (originalMsg, fallbackId, dark) => {
          if (originalMsg?.isOutgoing) return 'var(--fluux-text-self)'
          const senderId = (originalMsg ? getBareJid(originalMsg.from) : undefined) || (fallbackId ? getBareJid(fallbackId) : undefined)
          if (!senderId) return 'var(--fluux-brand)'
          return auroraSenderColor(senderId, dark ?? true)
        },
        (originalMsg, fallbackId) => {
          if (isRoom && room && originalMsg?.type === 'groupchat') {
            const roomMessage = originalMsg as RoomMessage
            const avatar = resolveRoomAvatar(
              {
                nick: roomMessage.nick,
                occupantId: roomMessage.occupantId,
                isOwn: roomMessage.isOutgoing,
              },
              room,
              contactsByJid,
              ownAvatar,
            )
            return {
              avatarUrl: avatar.avatarUrl,
              avatarIdentifier: avatar.avatarIdentifier,
            }
          }
          const senderId = (originalMsg ? getBareJid(originalMsg.from) : undefined) || (fallbackId ? getBareJid(fallbackId) : undefined)
          if (senderId === myBareJid) {
            return { avatarUrl: ownAvatar || undefined, avatarIdentifier: senderId || 'unknown' }
          }
          const contact = senderId ? contactsByJid.get(senderId) : undefined
          return { avatarUrl: contact?.avatar, avatarIdentifier: senderId || 'unknown' }
        },
        t,
        isDarkMode
      )

      // Get my current reactions (room messages use nicks, 1:1 use bare JIDs)
      const myReactions = getMyReactions(msg.reactions, ownNickname ?? undefined, myBareJid, isRoom && msg.type === 'groupchat')

      const getReactorName = (reactor: string) => {
        if (isRoom && msg.type === 'groupchat') return reactor
        const bareJid = getBareJid(reactor)
        if (bareJid === myBareJid) return t('chat.you')
        return contactsByJid.get(bareJid)?.name || getLocalPart(reactor)
      }

      return (
        <div
          key={messageRowKey(msg)}
          onClick={isHighlighted ? onHighlightedClick : undefined}
          className={isHighlighted ? 'cursor-pointer' : undefined}
        >
          <MessageBubble
            message={msg}
            showAvatar={shouldShowAvatar(groupMessages, idx)}
            isGroupEnd={idx === groupMessages.length - 1 || shouldShowAvatar(groupMessages, idx + 1)}
            isLastOutgoing={false}
            hideToolbar
            senderName={senderName}
            senderColor={senderColor}
            avatarUrl={avatarUrl}
            avatarIdentifier={avatarIdentifier || msg.from}
            senderJid={senderJid}
            myReactions={myReactions}
            getReactorName={getReactorName}
            getReactorDetails={(reactor) => {
              if (isRoom && msg.type === 'groupchat') {
                const avatar = room ? resolveRoomAvatar({ nick: reactor, isOwn: reactor === room.nickname }, room, contactsByJid, ownAvatar) : undefined
                return { name: reactor, avatarIdentifier: avatar?.avatarIdentifier ?? reactor, avatarUrl: avatar?.avatarUrl }
              }
              const bareJid = getBareJid(reactor)
              return { name: getReactorName(reactor), avatarIdentifier: bareJid, avatarUrl: bareJid === myBareJid ? ownAvatar || undefined : contactsByJid.get(bareJid)?.avatar }
            }}
            onReply={noop}
            onEdit={noop}
            onDelete={noopAsync}
            onMediaLoad={onMediaLoad}
            readOnlyActions
            isDarkMode={isDarkMode}
            replyContext={replyContext}
            formatTime={formatTime}
            timeFormat={effectiveTimeFormat}
            highlightTerms={highlightTerms}
          />
        </div>
      )
    }
    return msg.type === 'groupchat' && isRoom
      ? <SearchContextReplyTarget message={msg} messages={resolvedRoomMessages}>{renderWithTarget}</SearchContextReplyTarget>
      : renderWithTarget(msg.replyTo ? messagesById?.get(msg.replyTo.id) : undefined)
  }

  return (
    <MessageList
      // Remount per previewed message so shared scroll-hook refs don't bleed between previews.
      // Keyed on the preview identity (conversation + anchor message), not conversationId alone,
      // since different results within one conversation must each get a fresh view. (staticMode
      // here disables virtualization, so there is no virtualizer cache to leak.)
      key={`${conversationId}:${isRoom ? messageRowId(highlightedMessage) : chatSearchContextRowId(highlightedMessage)}`}
      conversationId={conversationId}
      timeline={{
        messages: displayMessages,
        history: { onLoadOlder: onScrollToTop, isLoadingOlder, isComplete: isHistoryComplete },
      }}
      staticRows={{ getId: isRoom ? undefined : chatSearchContextRowId, landOn }}
      renderMessage={renderMessage}
      loading={isLoading ? (
        <div className="flex-1 flex items-center justify-center text-fluux-muted">
          <div className="flex items-center gap-2">
            <Search className="size-5 animate-pulse" />
            <span>{t('search.loadingContext')}</span>
          </div>
        </div>
      ) : undefined}
    />
  )
})


function SearchContextReplyTarget({ message, messages, children }: {
  message: RoomMessage
  messages: readonly RoomMessage[]
  children: (target: RoomMessage | null | undefined) => React.ReactNode
}) {
  const target = useReferencedMessage({ type: 'groupchat', roomJid: message.roomJid,
    id: message.replyTo?.id, from: message.replyTo?.to, cache: true, messages })
  return children(target)
}
