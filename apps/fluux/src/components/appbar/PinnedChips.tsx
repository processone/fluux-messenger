import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ArrowRight, PinOff } from 'lucide-react'
import { chatStore, getLocalPart, pinnedStore, roomActivityTone, roomStore, rosterStore, type PinnedConversation } from '@fluux/sdk'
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
const CURRENT_PIN_STYLE = 'app-bar-pin-current bg-fluux-brand/10'

type PinView = 'messages' | 'rooms'

/** What the chip row itself draws; each face reads its own avatar and signals. */
interface PinEntry extends PinnedConversation {
  name: string
  open: boolean
}

/*
 * Every selector below returns only what is drawn, so that a message, presence or room update
 * which changes nothing here renders nothing.
 */

type Subscribable = { subscribe: (listener: () => void) => () => void }
function subscribeToAll(stores: Subscribable[], onChange: () => void): () => void {
  const unsubscribes = stores.map((store) => store.subscribe(onChange))
  return () => unsubscribes.forEach((unsubscribe) => unsubscribe())
}
// The stores are read on subscribe, so importing this module needs none of them.
const subscribeConversationStores = (onChange: () => void) => subscribeToAll([chatStore, roomStore], onChange)
// Only names read the roster, so presence batches never rescan the folded pins.
const subscribeNameStores = (onChange: () => void) => subscribeToAll([chatStore, roomStore, rosterStore], onChange)

/**
 * One drawn value that depends on several stores. Separate subscriptions would render for a
 * change in one input that another already covers.
 */
function usePinStores<T extends string | boolean>(subscribe: (onChange: () => void) => () => void, read: () => T): T {
  return useSyncExternalStore(subscribe, read)
}

/** The inputs to sizing: each pin's name, from the stores the sidebar reads. */
function usePinNames(pins: PinnedConversation[]): string[] {
  // One string, because a snapshot has to be equal from one read to the next; XML text cannot hold the separator.
  const names = usePinStores(subscribeNameStores, () => pins.map((p) => (
    (p.kind === 'room'
      ? roomStore.getState().rooms.get(p.jid)?.name
      : rosterStore.getState().contacts.get(p.jid)?.name || chatStore.getState().conversations.get(p.jid)?.name)
    || getLocalPart(p.jid)
  )).join('\u0000'))
  return names.split('\u0000')
}

/** The open pin among those given, so that switching between any other conversations changes nothing. */
function useOpenPin(drawn: PinnedConversation[]): (pin: PinnedConversation) => boolean {
  const chat = useChatStore((s) => drawn.some((p) => p.kind === 'chat' && p.jid === s.activeConversationId) ? s.activeConversationId : null)
  const room = useRoomStore((s) => drawn.some((p) => p.kind === 'room' && p.jid === s.activeRoomJid) ? s.activeRoomJid : null)
  return (pin) => (pin.kind === 'room' ? room : chat) === pin.jid
}

/** The two cues of the +N button: whether any folded pin has a red count, and whether one is open. */
function useFoldedCues(folded: PinnedConversation[]) {
  const attention = usePinStores(subscribeConversationStores, () => folded.some((p) => {
    if (p.kind === 'chat') return (chatStore.getState().conversations.get(p.jid)?.unreadCount ?? 0) > 0
    const room = roomStore.getState().rooms.get(p.jid)
    return !!room && roomActivityTone(room) === 'accent'
  }))
  const open = usePinStores(subscribeConversationStores, () => folded.some((p) => (
    p.kind === 'room' ? roomStore.getState().activeRoomJid === p.jid : chatStore.getState().activeConversationId === p.jid
  )))
  return { attention, open }
}

interface PinFaceProps {
  pin: PinEntry
  showName: boolean
  presenceBorderColor?: string
}

function PinFace(props: PinFaceProps) {
  return props.pin.kind === 'room' ? <RoomPinFace {...props} /> : <ChatPinFace {...props} />
}

function ChatPinFace({ pin, showName, presenceBorderColor }: PinFaceProps) {
  const avatar = useRosterStore((s) => s.contacts.get(pin.jid)?.avatar)
  const presence = useRosterStore((s) => s.contacts.get(pin.jid)?.presence)
  // Only a presence pill shows that the app is offline, so a contact without one ignores the connection.
  const forceOffline = useConnectionStore((s) => presence !== undefined && s.status !== 'online')
  const unread = useChatStore((s) => s.conversations.get(pin.jid)?.unreadCount ?? 0)
  return (
    <PinFaceLayout name={pin.name} showName={showName} unread={unread} attention={unread > 0}>
      <Avatar
        identifier={pin.jid}
        name={pin.name}
        avatarUrl={avatar}
        size="xs"
        presence={presence}
        presenceBorderColor={presenceBorderColor}
        forceOffline={forceOffline}
      />
    </PinFaceLayout>
  )
}

function RoomPinFace({ pin, showName }: PinFaceProps) {
  const avatar = useRoomStore((s) => s.rooms.get(pin.jid)?.avatar)
  const tone = useRoomStore((s) => {
    const room = s.rooms.get(pin.jid)
    return room ? roomActivityTone(room) : 'none'
  })
  // Only the red badge shows a number; the grey activity dot does not.
  const unread = useRoomStore((s) => {
    const room = s.rooms.get(pin.jid)
    return room && roomActivityTone(room) === 'accent' ? room.unreadCount : 0
  })
  return (
    <PinFaceLayout name={pin.name} showName={showName} unread={unread} attention={tone === 'accent'} quiet={tone === 'neutral'}>
      <RoomAvatar identifier={pin.jid} name={pin.name} avatarUrl={avatar} size="xs" />
    </PinFaceLayout>
  )
}

interface PinFaceLayoutProps {
  children: ReactNode
  name: string
  showName: boolean
  unread: number
  /** Red count: chat messages, and room mentions or the room's own attention tier. */
  attention: boolean
  /** Grey dot: room activity that does not call for attention. */
  quiet?: boolean
}

function PinFaceLayout({ children, name, showName, unread, attention, quiet }: PinFaceLayoutProps) {
  const { t } = useTranslation()
  return (
    <>
      <span className="relative flex-shrink-0">
        {children}
        {attention && (
          <AvatarUnreadBadge
            count={unread}
            label={t('rooms.unreadMessages', { count: unread, displayCount: formatUnreadCount(unread) })}
          />
        )}
        {quiet && <span aria-hidden="true" data-pin-activity className="absolute -top-0.5 -end-0.5 size-2 rounded-full bg-fluux-gray" />}
      </span>
      {showName && <span dir="auto" className="truncate max-w-28 text-xs">{name}</span>}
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
  const names = usePinNames(pins)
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
  const estimatedCount = visiblePinCount(names.map((name) => estimateChipWidth(name)), availableWidth)
  const visibleCount = Math.max(0, estimatedCount - extraFold)
  const layoutKey = `${availableWidth}|${names.join('\u0000')}`
  useLayoutEffect(() => { setExtraFold(0) }, [layoutKey])
  // Measured when the row's size changes, not on every render.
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
  // A folded pin's own open state is drawn only in the open +N menu; closed, the button's cue covers them all.
  const isOpen = useOpenPin(moreMenu.isOpen ? pins : pins.slice(0, visibleCount))
  const folded = useFoldedCues(pins.slice(visibleCount))
  const entries: PinEntry[] = pins.map((pin, i) => ({ ...pin, name: names[i], open: isOpen(pin) }))
  const visible = entries.slice(0, visibleCount)
  const hidden = entries.slice(visibleCount)
  if (entries.length === 0) return null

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
                pin.open ? CURRENT_PIN_STYLE : 'hover:bg-fluux-bg/60'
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
          className={`relative flex items-center justify-center h-7 min-w-8 px-1.5 rounded-md text-xs font-medium transition-colors ${
            folded.open ? `${CURRENT_PIN_STYLE} text-fluux-text`
              : moreMenu.isOpen ? 'bg-fluux-hover text-fluux-text'
                : 'text-fluux-muted hover:bg-fluux-bg/60 hover:text-fluux-text'
          }`}
        >
          +{hidden.length}
          {folded.attention && <span aria-hidden="true" data-pin-more-dot className="absolute top-0.5 end-0.5 size-2 rounded-full bg-fluux-badge-strong" />}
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
