import { isSpamModerated } from '@/utils/spamModeration'
import React, { useState, useRef, useLayoutEffect, useMemo, memo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { useContextMenu, useListKeyboardNav, useRouteSync } from '@/hooks'
import { detectRenderLoop, trackSelectorChange } from '@/utils/renderLoopDetector'
import {
  useRoomActions,
  roomStore,
  pinnedStore,
  roomActivityTone,
} from '@fluux/sdk'
import { useChatStore, useRoomStore, useIgnoreStore, usePinnedStore } from '@fluux/sdk/react'
import { formatLocalizedPreview } from '@/utils/messagePreviewText'
import { shouldReplaceOnSelect } from '@/utils/navigationHistory'
import { visibleRoomTypingNicks } from '@/utils/roomTyping'
import { roomTooltip } from '@/utils/roomTooltip'
import { formatUnreadCount } from '@/utils/formatUnreadCount'
import { AvatarUnreadBadge } from './AvatarUnreadBadge'
import { RoomAvatar } from '../RoomAvatar'
import { EditBookmarkModal } from '../EditBookmarkModal'
import { SidebarTooltip as Tooltip } from './SidebarTooltip'
import { TypingIndicator } from '../conversation/TypingIndicator'
import { useSidebarZone } from './types'
import { RoomInvitationsBanner } from './RoomInvitationsBanner'
import { formatConversationTime } from '@/utils/dateFormat'
import { useDayChange } from '@/hooks/useDayChange'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { getRoomJoinErrorMessage } from '@/utils/roomJoinError'
import { useRoomPasswordPrompt } from '@/hooks/useRoomPasswordPrompt'
import { CreateRoomModal } from '../CreateRoomModal'
import {
  Hash,
  LogIn,
  LogOut,
  Pencil,
  BookmarkX,
  ToggleLeft,
  ToggleRight,
  Zap,
  Loader2,
  Plus,
  Pin,
  PinOff,
} from 'lucide-react'
import { usePinAction } from '@/hooks/usePinnedConversations'
import { ListEmpty } from '../ui/ListEmpty'
import { SidebarMenuPortal, getKeyboardMenuPosition } from './SidebarMenuPortal'
import { useIosSidebarTouchRelease } from './useIosSidebarTouchRelease'
import { SidebarPinMarker } from './SidebarPinMarker'
import { roomSidebarOrder } from '@/utils/sidebarPinOrder'

// Stable empty reference for the ignore selector — avoids a new array identity
// per render (which would defeat the per-row memo / trip a render loop).
const EMPTY_IGNORED_ARRAY: import('@fluux/sdk/stores').IgnoredUser[] = []

export function RoomsList() {
  detectRenderLoop('RoomsList')
  const { t } = useTranslation()

  // Subscribe ONLY to the sidebar-ordered, section-encoded list of room JIDs.
  // This re-renders the list only on membership / order / section changes — NOT on
  // per-room message, unread, or last-message-preview churn (which is the storm a
  // multi-room join produces). Each RoomItem subscribes to its own room by JID, so
  // a message to one room re-renders just that row. drafts/typing are likewise per-row.
  const sidebarEntries = useRoomStore(useShallow((s) => s.roomSidebarJids()))
  const pins = usePinnedStore(useShallow((s) => s.pins.filter((pin) => pin.kind === 'room')))
  const { ids: flatJids, pinned, quick, joined, bookmarked } = useMemo(() => roomSidebarOrder(sidebarEntries, pins), [sidebarEntries, pins])
  const activeRoomJid = useRoomStore((s) => s.activeRoomJid)
  const { leaveRoom, setBookmark, removeBookmark, setActiveRoom } = useRoomActions()
  const { joinRoomWithPassword, passwordDialog } = useRoomPasswordPrompt()
  const setActiveConversation = useChatStore((s) => s.setActiveConversation)
  const addToast = useToastStore((s) => s.addToast)
  const { navigateToRooms } = useRouteSync()
  const [editingRoomJid, setEditingRoomJid] = useState<string | null>(null)
  const [showCreateRoom, setShowCreateRoom] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const zoneRef = useSidebarZone()

  // Diagnostic: track the subscription value per render (dev-only).
  trackSelectorChange('RoomsList', 'sidebarEntries', sidebarEntries)
  trackSelectorChange('RoomsList', 'activeRoomJid', activeRoomJid)

  const jidToIndex = new Map(flatJids.map((jid, i) => [jid, i]))

  // Mount-scoped handlers keep row props stable. Publish the latest actions
  // after commit, so an abandoned render cannot change a visible row's actions.
  const latestRef = useRef({ setActiveConversation, setActiveRoom, joinRoomWithPassword, leaveRoom, removeBookmark, setBookmark, navigateToRooms, setEditingRoomJid, addToast, t })
  useLayoutEffect(() => { latestRef.current = { setActiveConversation, setActiveRoom, joinRoomWithPassword, leaveRoom, removeBookmark, setBookmark, navigateToRooms, setEditingRoomJid, addToast, t } }, [setActiveConversation, setActiveRoom, joinRoomWithPassword, leaveRoom, removeBookmark, setBookmark, navigateToRooms, setEditingRoomJid, addToast, t])

  const [handlers] = useState(() => ({
    onSelect: (roomJid: string) => {
      const L = latestRef.current
      // Standard back stack: switching rooms pushes; re-selecting dedups.
      const current = roomStore.getState().activeRoomJid
      void L.setActiveConversation(null)
      void roomStore.getState().activateRoom(roomJid)
      L.navigateToRooms(roomJid, { replace: shouldReplaceOnSelect(roomJid, current) })
    },
    onActivate: async (roomJid: string) => {
      const L = latestRef.current
      const room = roomStore.getState().getRoom(roomJid)
      const current = roomStore.getState().activeRoomJid
      if (room?.joined) {
        void L.setActiveConversation(null)
        void roomStore.getState().activateRoom(roomJid)
      } else {
        const nickname = room?.nickname ?? ''
        try {
          // Prompts for the room password when the server asks for one.
          const joined = await L.joinRoomWithPassword(roomJid, nickname)
          if (!joined) return
        } catch (err) {
          // Do not activate/navigate into a room we failed to join.
          L.addToast('error', getRoomJoinErrorMessage(L.t, err))
          return
        }
        void L.setActiveConversation(null)
        void roomStore.getState().activateRoom(roomJid)
      }
      L.navigateToRooms(roomJid, { replace: shouldReplaceOnSelect(roomJid, current) })
    },
    onJoin: (roomJid: string) => {
      const L = latestRef.current
      const room = roomStore.getState().getRoom(roomJid)
      const nickname = room?.nickname ?? ''
      void (async () => {
        try {
          await L.joinRoomWithPassword(roomJid, nickname)
        } catch (err) {
          L.addToast('error', getRoomJoinErrorMessage(L.t, err))
        }
      })()
    },
    onLeave: (roomJid: string) => {
      const L = latestRef.current
      if (roomStore.getState().activeRoomJid === roomJid) void L.setActiveRoom(null)
      void L.leaveRoom(roomJid)
    },
    onEditBookmark: (roomJid: string) => latestRef.current.setEditingRoomJid(roomJid),
    // The menu closes on click, so a failed bookmark write is reported in a toast;
    // the room keeps showing its unchanged bookmark state.
    onRemoveBookmark: (roomJid: string) => {
      latestRef.current.removeBookmark(roomJid).then(
        // A pin leaves with the bookmark; a refused removal keeps both.
        () => pinnedStore.getState().unpin(roomJid),
        () => {
          const L = latestRef.current
          L.addToast('error', L.t('rooms.failedToRemoveBookmark'))
        },
      )
    },
    onToggleAutojoin: (roomJid: string) => {
      const room = roomStore.getState().getRoom(roomJid)
      if (!room) return
      latestRef.current.setBookmark(roomJid, {
        name: room.name,
        nick: room.nickname,
        autojoin: !room.autojoin,
      }).catch(() => {
        const L = latestRef.current
        L.addToast('error', L.t('rooms.failedToSaveBookmark'))
      })
    },
  }))

  // Keyboard navigation over the flat JID list. Enter selects the highlighted room.
  const { selectedIndex, isKeyboardNav, getItemProps, getItemAttribute, getContainerProps } = useListKeyboardNav({
    items: flatJids,
    onSelect: handlers.onSelect,
    listRef,
    getItemId: (jid) => jid,
    itemAttribute: 'data-room-jid',
    zoneRef,
    enableBounce: true,
    activeItemId: activeRoomJid,
    focusRows: true,
  })

  if (sidebarEntries.length === 0) {
    return (
      <>
        <div className="px-2 pt-2 empty:hidden">
          <RoomInvitationsBanner />
        </div>
        <ListEmpty
          icon={Hash}
          title={t('rooms.noRooms')}
          description={t('rooms.noRoomsHint')}
          action={{ label: t('rooms.createRoom'), icon: Plus, onClick: () => setShowCreateRoom(true) }}
        />
        {showCreateRoom && <CreateRoomModal onClose={() => setShowCreateRoom(false)} />}
      </>
    )
  }

  const editingRoom = editingRoomJid ? roomStore.getState().getRoom(editingRoomJid) : null

  const renderRoom = (jid: string, isQuickChat: boolean) => {
    const flatIndex = jidToIndex.get(jid) ?? -1
    return (
      <RoomItem
        key={jid}
        roomJid={jid}
        isActive={jid === activeRoomJid}
        isSelected={flatIndex === selectedIndex}
        isKeyboardNav={isKeyboardNav}
        isQuickChat={isQuickChat}
        onSelect={handlers.onSelect}
        onActivate={handlers.onActivate}
        onJoin={handlers.onJoin}
        onLeave={handlers.onLeave}
        onEditBookmark={handlers.onEditBookmark}
        onRemoveBookmark={handlers.onRemoveBookmark}
        onToggleAutojoin={handlers.onToggleAutojoin}
        {...getItemAttribute(flatIndex)}
        {...getItemProps(flatIndex)}
      />
    )
  }

  return (
    <div ref={listRef} className="px-2 py-2" {...getContainerProps()}>
      <RoomInvitationsBanner />
      <div className="flex flex-col gap-0.5">
        {/* One key scope keeps the row and its interactions intact when it moves across headings. */}
        {[
          ...pinned.map(({ jid, section }) => renderRoom(jid, section === 'quick')),
          quick.length > 0 && (
            <h3 key="quick" className={`text-xs font-semibold text-fluux-muted uppercase px-2 mb-1.5 flex items-center gap-1 ${pinned.length > 0 ? 'mt-2' : ''}`}>
              <Zap className="size-3 text-amber-500" />
              {t('rooms.quickChatSection')} — {quick.length}
            </h3>
          ),
          ...quick.map((jid) => renderRoom(jid, true)),
          joined.length > 0 && (
            <h3 key="joined" className={`text-xs font-semibold text-fluux-muted uppercase px-2 mb-1.5 ${quick.length > 0 ? 'mt-3.5' : pinned.length > 0 ? 'mt-2' : ''}`}>
              {t('rooms.joined')} — {joined.length}
            </h3>
          ),
          ...joined.map((jid) => renderRoom(jid, false)),
          bookmarked.length > 0 && (
            <h3 key="bookmarked" className="text-xs font-semibold text-fluux-muted uppercase px-2 mb-1.5 mt-3.5">
              {t('rooms.bookmarked')} — {bookmarked.length}
            </h3>
          ),
          ...bookmarked.map((jid) => renderRoom(jid, false)),
        ]}
      </div>

      {/* Edit Bookmark Modal */}
      {editingRoom && (
        <EditBookmarkModal
          room={editingRoom}
          onSave={async (options) => {
            await setBookmark(editingRoom.jid, options)
            setEditingRoomJid(null)
          }}
          onClose={() => setEditingRoomJid(null)}
        />
      )}

      {/* Create Room Modal */}
      {showCreateRoom && (
        <CreateRoomModal onClose={() => setShowCreateRoom(false)} />
      )}

      {/* Room password prompt (shown when a join is refused with 401) */}
      {passwordDialog}
    </div>
  )
}

interface RoomItemProps {
  roomJid: string
  isActive: boolean
  isSelected?: boolean
  isKeyboardNav?: boolean
  onSelect: (roomJid: string) => void
  onActivate: (roomJid: string) => void
  onJoin: (roomJid: string) => void
  onLeave: (roomJid: string) => void
  onEditBookmark: (roomJid: string) => void
  onRemoveBookmark: (roomJid: string) => void
  onToggleAutojoin: (roomJid: string) => void
  onMouseEnter?: (e: React.MouseEvent) => void
  onMouseMove?: (e: React.MouseEvent) => void
  isQuickChat?: boolean
  'data-room-jid'?: string
  'data-selected'?: boolean
}

export const RoomItem = memo(function RoomItem({
  roomJid,
  isActive,
  isSelected,
  isKeyboardNav,
  onSelect,
  onActivate,
  onJoin,
  onLeave,
  onEditBookmark,
  onRemoveBookmark,
  onToggleAutojoin,
  onMouseEnter,
  onMouseMove,
  isQuickChat = false,
  'data-selected': _dataSelected, // Consumed but not used in DOM
  ...rest
}: RoomItemProps) {
  const { t, i18n } = useTranslation()
  // Re-render when the local day rolls over: this row's timestamp label is relative
  // ("Yesterday" / a time-of-day for today), and the row is memoized, so nothing
  // else would re-evaluate it after midnight.
  useDayChange()
  const menu = useContextMenu()
  const guardTouchRelease = useIosSidebarTouchRelease()
  const currentLang = i18n.language.split('-')[0]
  const timeFormat = useSettingsStore((s) => s.timeFormat)
  const densityMode = useSettingsStore((s) => s.densityMode)
  // Per-row subscriptions: this row re-renders only when ITS room (messages,
  // unread, last message, presence) or draft changes — not when any other room
  // updates during a multi-room join / MAM sync.
  const room = useRoomStore((s) => s.getRoom(roomJid))
  const draft = useRoomStore((s) => s.drafts.get(roomJid))
  const ignoredForRoom = useIgnoreStore((s) => s.ignoredUsers[roomJid] ?? EMPTY_IGNORED_ARRAY)
  const pin = usePinAction(roomJid, 'room')

  if (!room) return null

  const avatarBox = densityMode === 'compact' ? 'size-8' : 'size-10'

  // Get last message for preview (uses pre-computed lastMessage from metadata for better performance)
  const lastMessage = room.lastMessage && !isSpamModerated(room.lastMessage) ? room.lastMessage : null

  // Sidebar typing is intentionally quiet: only surface it on a joined room the
  // user is caught up on (zero unread) and is not currently viewing — the moment
  // a settled conversation is about to get a new message. Busy rooms keep their
  // unread badge and paint no typing (the two never fight for the same pixels).
  // A pending draft wins over typing: your own unsent text is the stronger
  // personal signal, so we never hide it behind someone else's composing.
  const typingNicks =
    room.joined && room.unreadCount === 0 && !isActive && !draft
      ? visibleRoomTypingNicks(room, ignoredForRoom)
      : []
  const showTyping = typingNicks.length > 0

  const handleClick = () => {
    if (menu.isOpen || menu.longPressTriggered.current) return
    // Don't allow click during joining - room is not ready yet
    if (room.isJoining) return
    onSelect(roomJid)
  }

  const handleDoubleClick = () => {
    if (menu.isOpen) return
    // Don't allow double-click during joining
    if (room.isJoining) return
    onActivate(roomJid)
  }

  const finishHold = (event: React.TouchEvent) => {
    guardTouchRelease(event)
    menu.handleTouchEnd(event)
  }

  const tooltipContent = roomTooltip(room, t)

  return (
    <>
      <Tooltip content={tooltipContent} position="right" className="w-full">
        <div
          {...rest}
          onClick={handleClick}
          onDoubleClick={handleDoubleClick}
          tabIndex={-1}
          onContextMenu={menu.handleContextMenu}
          onKeyDown={(event) => {
            const position = getKeyboardMenuPosition(event)
            if (position) menu.openAt(position, event.currentTarget, true)
          }}
          onTouchStart={(event) => {
            guardTouchRelease(event)
            menu.handleTouchStart(event)
          }}
          onTouchEnd={finishHold}
          onTouchMove={finishHold}
          onTouchCancel={finishHold}
          onMouseEnter={onMouseEnter}
          onMouseMove={onMouseMove}
          className={`w-full relative px-2 sidebar-row touch-menu-row ${isSelected && isKeyboardNav ? 'keyboard-focus-row' : ''} rounded border flex items-center
                   transition-colors cursor-pointer group
                   ${room.isJoining
                     ? isSelected
                       ? 'bg-fluux-hover text-fluux-text border-transparent opacity-70'
                       : isKeyboardNav
                         ? 'text-fluux-muted border-transparent opacity-70'
                         : 'text-fluux-muted border-transparent hover:bg-fluux-hover hover:text-fluux-text opacity-70'
                     : room.joined
                       ? isActive
                         ? "bg-fluux-sidebar-item-active text-fluux-text border-transparent before:content-[''] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:rounded-r-full before:bg-fluux-sidebar-item-active-accent"
                         : isSelected
                           ? 'bg-fluux-hover text-fluux-text border-transparent'
                           : isKeyboardNav
                             ? 'text-fluux-muted border-transparent'
                             : 'text-fluux-muted border-transparent hover:bg-fluux-hover hover:text-fluux-text'
                       : isActive
                         ? "bg-fluux-sidebar-item-active text-fluux-text border-transparent opacity-80 before:content-[''] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:rounded-r-full before:bg-fluux-sidebar-item-active-accent"
                         : isSelected
                           ? 'bg-fluux-hover text-fluux-text border-transparent opacity-80'
                           : isKeyboardNav
                             ? 'text-fluux-muted border-transparent opacity-60'
                             : 'text-fluux-muted border-transparent hover:bg-fluux-hover hover:text-fluux-text opacity-60 hover:opacity-100'
                   }`}
      >
        {/* Room avatar or icon */}
        <div className="relative flex-shrink-0">
          {isQuickChat && !room.avatar ? (
            <Zap className={`${avatarBox} p-1.5 bg-amber-500/20 rounded-xl text-amber-500`} />
          ) : (
            <RoomAvatar
              identifier={room.jid}
              name={room.name}
              avatarUrl={room.avatar}
              size={densityMode === 'compact' ? 'sm' : 'md'}
            />
          )}
          {room.joined && !room.isJoining && (
            <AvatarUnreadBadge
              count={room.unreadCount}
              tone={roomActivityTone(room) === 'accent' ? 'accent' : 'neutral'}
              label={t('rooms.unreadMessages', {
                count: room.unreadCount,
                displayCount: formatUnreadCount(room.unreadCount),
              })}
            />
          )}
          {/* Joining spinner */}
          {room.isJoining && (
            <div className="absolute -bottom-0.5 -end-0.5 size-3.5 rounded-full border-2 border-fluux-sidebar bg-fluux-sidebar flex items-center justify-center">
              <Loader2 className="size-2.5 text-fluux-brand animate-spin" />
            </div>
          )}
        </div>
        <div className="sidebar-row-content flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <p dir="auto" className={`truncate ${room.unreadCount > 0 ? 'font-semibold text-fluux-text' : 'font-medium'}`}>{room.name}</p>
            {room.mentionsCount > 0 && (
              <span role="img" aria-label={t('rooms.mentionsCount', { count: room.mentionsCount })} className="min-w-5 h-5 px-1.5 bg-fluux-badge-strong text-white text-xs font-bold rounded-full flex-shrink-0 flex items-center justify-center">
                @{room.mentionsCount}
              </span>
            )}
            {pin?.pinned && <SidebarPinMarker />}
          </div>
          <div className="flex items-center justify-end gap-2">
            <div className="flex-1 min-w-0">
              {showTyping ? (
                <TypingIndicator variant="compact" typingUsers={typingNicks} />
              ) : (
                <p dir="auto" className={`truncate text-xs opacity-75 ${draft ? 'italic' : ''}`}>
                  {draft ? (
                    <>{t('conversations.draft')}: {draft}</>
                  ) : room.isJoining ? (
                    <span className="italic">{t('rooms.joining')}</span>
                  ) : lastMessage ? (
                    <span className={lastMessage.isRetracted ? 'italic' : ''}>
                      {lastMessage.isOutgoing ? `${t('chat.me')}: ` : `${lastMessage.nick}: `}
                      {formatLocalizedPreview(lastMessage, t)}
                    </span>
                  ) : room.joined ? (
                    room.subject ? (
                      <span className="text-fluux-muted">{room.subject}</span>
                    ) : (
                      <span className="text-fluux-muted italic">{t('rooms.noMessages')}</span>
                    )
                  ) : (
                    <>
                      {room.nickname && t('rooms.asNickname', { nickname: room.nickname })}
                      {room.autojoin && ` • ${t('rooms.autoJoin')}`}
                    </>
                  )}
                </p>
              )}
            </div>
            {lastMessage && (
              <span className="sidebar-row-time text-xs text-fluux-muted flex-shrink-0 whitespace-nowrap">
                {formatConversationTime(lastMessage.timestamp, t, currentLang, timeFormat)}
              </span>
            )}
          </div>
        </div>
        </div>
      </Tooltip>

      {/* Context Menu */}
      {menu.isOpen && (
        <SidebarMenuPortal menuRef={menu.menuRef} position={menu.position} keyboardAnchor={menu.keyboardAnchor} className="min-w-48">
          {/* Join (only for non-joined rooms) */}
          {!room.joined && (
            <button
              type="button"
              onClick={() => { menu.close(); onJoin(roomJid) }}
              className="focus-ring-inset w-full px-3 py-2 touch:py-3 flex items-center gap-3 text-start text-fluux-text hover:bg-fluux-brand hover:text-fluux-text-on-accent transition-colors"
            >
              <LogIn className="size-4" />
              <span>{t('rooms.joinRoom')}</span>
            </button>
          )}

          {pin && (
            <button
              type="button"
              onClick={() => { menu.close(); pin.toggle() }}
              className="focus-ring-inset w-full px-3 py-2 touch:py-3 flex items-center gap-3 text-start text-fluux-text hover:bg-fluux-brand hover:text-fluux-text-on-accent transition-colors"
            >
              {pin.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
              <span>{pin.label}</span>
            </button>
          )}

          {/* Edit bookmark (only for bookmarked rooms) */}
          {room.isBookmarked && (
            <button
              type="button"
              onClick={() => { menu.close(); onEditBookmark(roomJid) }}
              className="focus-ring-inset w-full px-3 py-2 touch:py-3 flex items-center gap-3 text-start text-fluux-text hover:bg-fluux-brand hover:text-fluux-text-on-accent transition-colors"
            >
              <Pencil className="size-4" />
              <span>{t('rooms.editBookmark')}</span>
            </button>
          )}

          {/* Toggle autojoin (only for bookmarked rooms) */}
          {room.isBookmarked && (
            <button
              type="button"
              onClick={() => { menu.close(); onToggleAutojoin(roomJid) }}
              className="focus-ring-inset w-full px-3 py-2 touch:py-3 flex items-center gap-3 text-start text-fluux-text hover:bg-fluux-brand hover:text-fluux-text-on-accent transition-colors"
            >
              {room.autojoin ? (
                <>
                  <ToggleRight className="size-4 text-fluux-green" />
                  <span>{t('rooms.autojoinOn')}</span>
                </>
              ) : (
                <>
                  <ToggleLeft className="size-4" />
                  <span>{t('rooms.autojoinOff')}</span>
                </>
              )}
            </button>
          )}

          {/* Divider before destructive actions */}
          {(room.joined || room.isBookmarked) && (
            <div className="my-1 border-t border-fluux-hover" />
          )}

          {/* Leave room (only for joined rooms) */}
          {room.joined && (
            <button
              type="button"
              onClick={() => { menu.close(); onLeave(roomJid) }}
              className="focus-ring-inset w-full px-3 py-2 touch:py-3 flex items-center gap-3 text-start text-fluux-error hover:bg-fluux-red hover:text-white transition-colors"
            >
              <LogOut className="size-4" />
              <span>{t('rooms.leaveRoom')}</span>
            </button>
          )}

          {/* Remove bookmark (only for bookmarked rooms) */}
          {room.isBookmarked && (
            <button
              type="button"
              onClick={() => { menu.close(); onRemoveBookmark(roomJid) }}
              className="focus-ring-inset w-full px-3 py-2 touch:py-3 flex items-center gap-3 text-start text-fluux-error hover:bg-fluux-red hover:text-white transition-colors"
            >
              <BookmarkX className="size-4" />
              <span>{t('rooms.removeBookmark')}</span>
            </button>
          )}
        </SidebarMenuPortal>
      )}
    </>
  )
})
