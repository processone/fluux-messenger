import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ArrowRight, PinOff } from 'lucide-react'
import { getLocalPart, pinnedStore, roomActivityTone, type PinnedConversation, type PresenceStatus } from '@fluux/sdk'
import { useChatStore, useConnectionStore, usePinnedStore, useRoomStore, useRosterStore } from '@fluux/sdk/react'
import { Avatar } from '../Avatar'
import { RoomAvatar } from '../RoomAvatar'
import { AvatarUnreadBadge } from '../sidebar-components/AvatarUnreadBadge'
import { MenuButton } from '../sidebar-components/SidebarListMenu'
import { SidebarMenuPortal } from '../sidebar-components/SidebarMenuPortal'
import { Tooltip } from '../Tooltip'
import { useContextMenu } from '@/hooks/useContextMenu'
import { getPinnedConversationShortcut } from '@/hooks/useKeyboardShortcuts'
import { platform } from '@/platform'
import { estimateChipWidth, visiblePinCount } from '@/utils/pinnedBar'
import { formatUnreadCount } from '@/utils/formatUnreadCount'

/** Pixels the pointer must travel before a press on a chip becomes a drag. */
const DRAG_THRESHOLD_PX = 4
/** How far below or above the chip row a drag may be released and still count as dropped on the bar. */
const DROP_SLACK_PX = 8

type PinView = 'messages' | 'rooms'

interface PinDisplay extends PinnedConversation {
  name: string
  avatar?: string
  presence?: PresenceStatus
  forceOffline?: boolean
  unread: number
  /** Red count: chat messages, and room mentions or the room's own attention tier. */
  attention: boolean
  /** Grey dot: room activity that does not call for attention. */
  quiet: boolean
  open: boolean
}

/** Keep pin signals in sync with the sidebar even when their rows are not mounted. */
function usePinDisplays(pins: PinnedConversation[]): PinDisplay[] {
  const conversations = useChatStore((s) => s.conversations)
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const rooms = useRoomStore((s) => s.rooms)
  const activeRoomJid = useRoomStore((s) => s.activeRoomJid)
  const contacts = useRosterStore((s) => s.contacts)
  const forceOffline = useConnectionStore((s) => s.status !== 'online')
  return pins.map((pin) => {
    if (pin.kind === 'chat') {
      const conversation = conversations.get(pin.jid)
      const contact = contacts.get(pin.jid)
      const unread = conversation?.unreadCount ?? 0
      return {
        ...pin,
        name: contact?.name || conversation?.name || getLocalPart(pin.jid),
        avatar: contact?.avatar,
        presence: contact?.presence,
        forceOffline,
        unread,
        attention: unread > 0,
        quiet: false,
        open: activeConversationId === pin.jid,
      }
    }
    const room = rooms.get(pin.jid)
    const tone = room ? roomActivityTone(room) : 'none'
    return {
      ...pin,
      name: room?.name || getLocalPart(pin.jid),
      avatar: room?.avatar,
      unread: room?.unreadCount ?? 0,
      attention: tone === 'accent',
      quiet: tone === 'neutral',
      open: activeRoomJid === pin.jid,
    }
  })
}

function PinFace({ pin, showName, presenceBorderColor }: { pin: PinDisplay; showName: boolean; presenceBorderColor?: string }) {
  const { t } = useTranslation()
  return (
    <>
      <span className="relative flex-shrink-0">
        {pin.kind === 'room'
          ? <RoomAvatar identifier={pin.jid} name={pin.name} avatarUrl={pin.avatar} size="xs" />
          : <Avatar
              identifier={pin.jid}
              name={pin.name}
              avatarUrl={pin.avatar}
              size="xs"
              presence={pin.presence}
              presenceBorderColor={presenceBorderColor}
              forceOffline={pin.forceOffline}
            />}
        {pin.attention && (
          <AvatarUnreadBadge
            count={pin.unread}
            label={t('rooms.unreadMessages', { count: pin.unread, displayCount: formatUnreadCount(pin.unread) })}
          />
        )}
        {pin.quiet && <span aria-hidden="true" data-pin-activity className="absolute -top-0.5 -end-0.5 size-2 rounded-full bg-fluux-gray" />}
      </span>
      {showName && <span dir="auto" className="truncate max-w-28 text-xs">{pin.name}</span>}
    </>
  )
}

interface PinnedChipsProps {
  /** Width the chips and the +N button may use. */
  availableWidth: number
  onOpen: (view: PinView, jid: string) => void
}

/**
 * The pinned conversation shortcuts of the app bar (docs/APP_BAR.md): a chip
 * for each pin that fits, then a +N menu for the rest.
 */
export const PinnedChips = memo(function PinnedChips({ availableWidth, onOpen }: PinnedChipsProps) {
  const { t } = useTranslation()
  const pins = usePinnedStore((s) => s.pins)
  const displays = usePinDisplays(pins)
  const [drag, setDrag] = useState<{ jid: string; dx: number } | null>(null)
  const dragRef = useRef<{ jid: string; startX: number; pointerId: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const chipRefs = useRef(new Map<string, HTMLElement>())
  const rowRef = useRef<HTMLDivElement>(null)
  const chipMenu = useContextMenu()
  const [menuJid, setMenuJid] = useState<string | null>(null)
  const moreMenu = useContextMenu()
  const moreWasOpen = useRef(false)

  // The estimate can run short of what the browser lays out; each measured overflow folds one more chip.
  const [extraFold, setExtraFold] = useState(0)
  const estimatedCount = visiblePinCount(displays.map((p) => estimateChipWidth(p.name)), availableWidth)
  const visibleCount = Math.max(0, estimatedCount - extraFold)
  const layoutKey = `${availableWidth}|${displays.map((p) => p.name).join('\u0000')}`
  useLayoutEffect(() => { setExtraFold(0) }, [layoutKey])
  // Measured when the row's size changes, not on every render: chips re-render on each message and presence update.
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null)
  const attachRow = useCallback((el: HTMLDivElement | null) => { rowRef.current = el; setRowEl(el) }, [])
  useEffect(() => {
    if (!rowEl || typeof ResizeObserver === 'undefined' || !Number.isFinite(availableWidth)) return
    const check = () => {
      if (rowEl.getBoundingClientRect().width > availableWidth + 0.5 && visibleCount > 0) setExtraFold((n) => n + 1)
    }
    const observer = new ResizeObserver(check)
    observer.observe(rowEl)
    return () => observer.disconnect()
  }, [rowEl, availableWidth, visibleCount])
  const visible = displays.slice(0, visibleCount)
  const hidden = displays.slice(visibleCount)
  if (displays.length === 0) return null

  const view = (pin: PinnedConversation): PinView => (pin.kind === 'room' ? 'rooms' : 'messages')
  const isRtl = () => !!rowRef.current && getComputedStyle(rowRef.current).direction === 'rtl'

  const endDrag = (event: ReactPointerEvent<HTMLElement>, commit: boolean) => {
    const state = dragRef.current
    dragRef.current = null
    setDrag(null)
    if (!state) return
    if (event.currentTarget.hasPointerCapture?.(state.pointerId)) event.currentTarget.releasePointerCapture(state.pointerId)
    if (!state.moved) return
    suppressClick.current = true
    if (!commit) return
    // Released away from the bar, over the conversation: the drag is abandoned.
    const bounds = rowRef.current?.getBoundingClientRect()
    if (bounds && (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top - DROP_SLACK_PX || event.clientY > bounds.bottom + DROP_SLACK_PX)) return
    // The target is the slot under the pointer: the number of other chips lying before it, in reading order.
    const rtl = isRtl()
    const others = visible.filter((p) => p.jid !== state.jid)
    const before = others.filter((p) => {
      const rect = chipRefs.current.get(p.jid)?.getBoundingClientRect()
      if (!rect) return false
      const center = rect.left + rect.width / 2
      return rtl ? center > event.clientX : center < event.clientX
    }).length
    pinnedStore.getState().moveTo(state.jid, before)
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>, jid: string) => {
    if (event.button !== 0) return
    // A cancelled drag never sees its click; do not let it swallow this one.
    suppressClick.current = false
    dragRef.current = { jid, startX: event.clientX, pointerId: event.pointerId, moved: false }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const state = dragRef.current
    if (!state) return
    const dx = event.clientX - state.startX
    if (!state.moved && Math.abs(dx) < DRAG_THRESHOLD_PX) return
    state.moved = true
    setDrag({ jid: state.jid, dx })
  }

  const openChipMenu = (event: React.MouseEvent<HTMLElement>, jid: string) => {
    setMenuJid(jid)
    chipMenu.handleContextMenu(event)
  }
  // Shift+F10 and the Menu key open the same menu as a right-click, below the chip.
  const onChipKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom }))
  }

  const menuIndex = visible.findIndex((p) => p.jid === menuJid)
  // "Left" and "right" are what the person sees, so they swap in a right-to-left layout.
  const shiftLeft: -1 | 1 = isRtl() ? 1 : -1
  const movePin = (direction: -1 | 1) => {
    if (menuJid) pinnedStore.getState().move(menuJid, direction)
  }
  const canMove = (direction: -1 | 1) => {
    const target = menuIndex + direction
    return menuIndex >= 0 && target >= 0 && target < visible.length
  }

  const hiddenAttention = hidden.some((p) => p.attention)
  const hiddenOpen = hidden.some((p) => p.open)
  const hasPinShortcuts = platform().shell === 'desktop'

  return (
    <div ref={attachRow} role="group" aria-label={t('pins.group')} data-testid="pinned-chips" className="flex items-center gap-1 min-w-0 flex-shrink-0">
      {visible.map((pin, index) => {
        const dragging = drag?.jid === pin.jid
        const shortcut = hasPinShortcuts ? getPinnedConversationShortcut(index) : undefined
        return (
          <Tooltip
            key={pin.jid}
            position="bottom"
            anchorLayoutKey={`${layoutKey}|${index}`}
            dismissOnEscape
            disabled={drag !== null || chipMenu.isOpen || moreMenu.isOpen}
            content={
              <span className="flex items-baseline gap-2">
                <bdi className="min-w-0 [overflow-wrap:anywhere]">{pin.name}</bdi>
                {shortcut && <kbd dir="ltr" className="shrink-0 whitespace-nowrap font-sans text-xs text-fluux-muted">{shortcut.label}</kbd>}
              </span>
            }
          >
            <button
              ref={(el) => { if (el) chipRefs.current.set(pin.jid, el); else chipRefs.current.delete(pin.jid) }}
              type="button"
              data-pin-jid={pin.jid}
              aria-current={pin.open ? 'true' : undefined}
              aria-keyshortcuts={shortcut?.ariaKeyShortcuts}
              onClick={() => {
                if (suppressClick.current) { suppressClick.current = false; return }
                onOpen(view(pin), pin.jid)
              }}
              onContextMenu={(e) => openChipMenu(e, pin.jid)}
              onKeyDown={onChipKeyDown}
              onPointerDown={(e) => onPointerDown(e, pin.jid)}
              onPointerMove={onPointerMove}
              onPointerUp={(e) => endDrag(e, true)}
              onPointerCancel={(e) => endDrag(e, false)}
              style={dragging ? { transform: `translateX(${drag.dx}px)`, zIndex: 20 } : undefined}
              className={`flex items-center gap-1.5 h-7 px-1.5 rounded-md text-fluux-text transition-colors touch-none ${
                pin.open ? 'bg-fluux-hover' : 'hover:bg-fluux-bg/60'
              } ${dragging ? 'opacity-80 shadow-md' : ''}`}
            >
              <PinFace pin={pin} showName />
            </button>
          </Tooltip>
        )
      })}

      {hidden.length > 0 && (
        <button
          type="button"
          data-pin-more
          aria-haspopup="menu"
          aria-expanded={moreMenu.isOpen}
          aria-label={t('pins.more', { count: hidden.length })}
          title={t('pins.more', { count: hidden.length })}
          onMouseDown={() => { moreWasOpen.current = moreMenu.isOpen }}
          onContextMenu={moreMenu.handleContextMenu}
          onClick={(event) => {
            const wasOpen = moreWasOpen.current
            moreWasOpen.current = false
            if (wasOpen) return
            const rect = event.currentTarget.getBoundingClientRect()
            event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom + 4 }))
          }}
          className={`relative flex items-center justify-center h-7 min-w-8 px-1.5 rounded-md text-xs font-medium text-fluux-muted transition-colors ${
            hiddenOpen || moreMenu.isOpen ? 'bg-fluux-hover text-fluux-text' : 'hover:bg-fluux-bg/60 hover:text-fluux-text'
          }`}
        >
          +{hidden.length}
          {hiddenAttention && <span aria-hidden="true" data-pin-more-dot className="absolute top-0.5 end-0.5 size-2 rounded-full bg-fluux-badge-strong" />}
        </button>
      )}

      {chipMenu.isOpen && menuIndex >= 0 && (
        <SidebarMenuPortal menuRef={chipMenu.menuRef} position={chipMenu.position} className="min-w-44">
          <MenuButton onClick={() => { chipMenu.close(); pinnedStore.getState().unpin(menuJid!) }} icon={<PinOff className="size-4" />} label={t('pins.unpin')} />
          <MenuButton disabled={!canMove(shiftLeft)} onClick={() => { chipMenu.close(); movePin(shiftLeft) }} icon={<ArrowLeft className="size-4" />} label={t('pins.moveLeft')} />
          <MenuButton disabled={!canMove((-shiftLeft as -1 | 1))} onClick={() => { chipMenu.close(); movePin((-shiftLeft as -1 | 1)) }} icon={<ArrowRight className="size-4" />} label={t('pins.moveRight')} />
        </SidebarMenuPortal>
      )}

      {moreMenu.isOpen && (
        <SidebarMenuPortal menuRef={moreMenu.menuRef} position={moreMenu.position} className="min-w-52 max-w-72">
          {hidden.map((pin) => (
            <button
              key={pin.jid}
              type="button"
              data-pin-jid={pin.jid}
              onClick={() => { moreMenu.close(); onOpen(view(pin), pin.jid) }}
              className={`focus-ring-inset w-full px-3 py-2 flex items-center gap-3 text-start text-fluux-text hover:bg-fluux-brand hover:text-fluux-text-on-accent transition-colors ${pin.open ? 'bg-fluux-hover' : ''}`}
            >
              <PinFace pin={pin} showName presenceBorderColor="border-fluux-float" />
            </button>
          ))}
        </SidebarMenuPortal>
      )}
    </div>
  )
})
