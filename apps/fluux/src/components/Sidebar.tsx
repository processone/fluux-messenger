import { AndroidPushInvalidationError } from '@/platform/android/push'
import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, type RefObject } from 'react'
import { RegionErrorBoundary } from './RegionErrorBoundary'
import { useTranslation } from 'react-i18next'
import { useToastStore } from '@/stores/toastStore'
import { detectRenderLoop, trackSelectorChange } from '@/utils/renderLoopDetector'
import { useLocation, useNavigationType } from 'react-router'
import { hasEligibleRoomMention } from '@/utils/roomMention'
import { noteListScroll, listRestoreTop, restoreScroll, noteOpener, takeOpener, type ListName } from '@/utils/listOrigin'
import { useWindowDrag, useRouteSync, useFollowUnarchivedActive } from '@/hooks'
import { useHingePosture } from '@/hooks/useHingePosture'
import { usePaneMode, RAIL_WIDTH_PX, LIST_WIDTH_REM } from '@/hooks/usePaneMode'
import type { SavedOpener } from '@/hooks/useSavedOpener'
import { useModalStore } from '@/stores/modalStore'
import { useUpdateAffordance } from '@/stores/appUpdateStore'
import {
  useXMPP,
  useRoomActions,
  type Contact,
  type AdminCategory,
} from '@fluux/sdk'
import { useConnectionStore, useChatStore, useRoomStore, useEventsStore, useAdminStore } from '@fluux/sdk/react'
import { AdminDashboard } from './AdminDashboard'
import { BrowseRoomsModal } from './BrowseRoomsModal'
import { JoinRoomModal } from './JoinRoomModal'
import { SidebarTooltip as Tooltip } from './sidebar-components/SidebarTooltip'
import { ConnectionStepSlot } from './ConnectionStep'
import { AddContactModal } from './AddContactModal'
import { CreateRoomModal } from './CreateRoomModal'
import { CreateQuickChatModal } from './CreateQuickChatModal'
import { NewMessageModal } from './NewMessageModal'
import { SettingsSidebar, type SettingsCategory, DEFAULT_SETTINGS_CATEGORY } from './settings-components'
import {
  MessageCircle,
  Hash,
  Settings,
  Users,
  Server,
  Search,
  Bookmark,
  CircleArrowUp,
  ChevronLeft,
} from 'lucide-react'
import { OmemoLogoutError, PartialLogoutCleanupError, performLogout } from '@/utils/performLogout'

// Import extracted sidebar components
import {
  type SidebarView,
  SidebarZoneContext,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_WIDTH_KEY,
  IconRailNavLink,
  IconRailButton,
  BottomNav,
  MoreList,
  useBottomNav,
  ConversationList,
  ArchiveList,
  ContactList,
  RoomsList,
  SearchView,
  SavedView,
  AccountMenu,
  MessagesHeaderActions,
  ContactsHeaderActions,
  RoomsHeaderActions,
} from './sidebar-components'

// Re-export SidebarView for external use
export type { SidebarView }

interface SidebarProps {
  mobileRailOnly?: boolean
  /** An iOS edge swipe is revealing this Search or Saved entry under the conversation. */
  previewList?: { list: ListName; key: string }
  /**
   * Slide-over layout only: the list is shown over the conversation (`modal`, dimming it and
   * holding focus) or docked beside the main pane because no conversation is open. `onChange` opens and closes it.
   */
  slideOver?: { shown: boolean; modal: boolean; onChange: (open: boolean) => void }
  onSelectContact?: (contact: Contact) => void
  onStartChat?: (contact: Contact) => void
  onStartChatWithJid?: (jid: string) => void
  onManageUser?: (jid: string) => void
  adminCategory?: AdminCategory | null
  onAdminCategoryChange?: (category: AdminCategory | null) => void
  // Focus zone ref for Tab cycling
  sidebarListRef?: RefObject<HTMLDivElement | null>
  // Focus zone ref for the account row (fourth Tab stop)
  accountRef?: RefObject<HTMLElement | null>
  // Active contact JID for highlighting in directory view
  activeContactJid?: string | null
  // Handler for view changes - ensures all state cleanup happens in one place
  onViewChange: (view: SidebarView, targetJid?: string, options?: { listRoot?: boolean }) => void
  /** Phone only: Back from Contacts, Settings or Admin to the More list. */
  onMoreBack?: () => void
  /** Opens saved messages. Owned above the sidebar and the Saved pane, so a pending room join outlives both. */
  savedOpener: SavedOpener
}

export function Sidebar({ onMoreBack, savedOpener, mobileRailOnly = false, previewList, slideOver, onSelectContact, onStartChat, onStartChatWithJid, onManageUser, adminCategory, onAdminCategoryChange, sidebarListRef, accountRef, activeContactJid, onViewChange }: SidebarProps) {
  detectRenderLoop('Sidebar')
  const { t } = useTranslation()
  // Get current view from URL
  const { sidebarView: routedView, settingsCategory, navigateToSettings, navigateToContacts } = useRouteSync()
  const sidebarView: SidebarView = previewList?.list ?? routedView
  const openConversation = useCallback((jid: string) => onViewChange('messages', jid), [onViewChange])
  // Use focused selectors instead of useConnection() to avoid re-renders when unrelated values change
  // (e.g., ownResources updates shouldn't re-render the entire sidebar)
  const jid = useConnectionStore((s) => s.jid)
  // Get methods from client (not from store)
  const { client } = useXMPP()
  const { markAllRoomsRead } = useRoomActions()
  const disconnect = (options?: { invalidateFastToken?: boolean }) =>
    client.disconnect(options)
  const isAdmin = useAdminStore((s) => s.isAdmin)
  // Use targeted store selectors instead of useChat()/useRoom() to avoid render loops.
  // Those hooks subscribe to many store properties (conversations array, messages, etc.)
  // which create new references during the post-connection initialization burst.
  const totalUnread = useChatStore((s) => {
    let sum = 0
    for (const meta of s.conversationMeta.values()) sum += meta.unreadCount
    return sum
  })
  const pendingRequestCount = useEventsStore((s) => s.subscriptionRequests.length)
  const roomTabTone = useRoomStore((s) => s.roomTabIndicator())
  const roomMention = useRoomStore((s) => hasEligibleRoomMention(s.roomEntities, s.roomMeta))

  // Diagnostic: track every selector value per render. Dev-only (guarded inside
  // trackSelectorChange). Helps pinpoint unstable selectors causing render loops.
  trackSelectorChange('Sidebar', 'jid', jid)
  trackSelectorChange('Sidebar', 'isAdmin', isAdmin)
  trackSelectorChange('Sidebar', 'totalUnread', totalUnread)
  trackSelectorChange('Sidebar', 'roomTabTone', roomTabTone)
  const { dragRegionProps } = useWindowDrag()

  // Per-modal subscriptions: the Sidebar owns these three modals and re-renders
  // only when one of THEM toggles, not when ChatLayout's modals (command palette,
  // shortcut help) open/close. Actions are stable store methods.
  const showQuickChat = useModalStore((s) => s.quickChat)
  const showAddContact = useModalStore((s) => s.addContact)
  const addContactJid = useModalStore((s) => s.addContactJid)
  const showNewMessage = useModalStore((s) => s.newMessage)
  const modalOpen = useModalStore((s) => s.open)
  const modalClose = useModalStore((s) => s.close)

  // Cross-platform "an update is available" affordance (web PWA reload / desktop
  // update modal). Hidden unless an update is actually ready.
  const { visible: updateAvailable, activate: activateUpdate } = useUpdateAffordance()

  // Archive toggle state — reset when leaving messages view
  const [showArchived, setShowArchived] = useState(false)
  useEffect(() => {
    if (sidebarView !== 'messages') setShowArchived(false)
  }, [sidebarView])

  // When the conversation you're viewing gets unarchived (by writing in it or
  // receiving a message), return to the active list so it stays in context
  // instead of vanishing from the filtered archive list.
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const isActiveArchived = useChatStore(
    (s) => s.activeConversationId != null && s.archivedConversations.has(s.activeConversationId),
  )
  const showActiveList = useCallback(() => setShowArchived(false), [])
  useFollowUnarchivedActive({ activeConversationId, isActiveArchived, showArchived, onShowActive: showActiveList })

  // Local UI state (not shared)
  const [showCreateRoom, setShowCreateRoom] = useState(false)
  const [showBrowseRooms, setShowBrowseRooms] = useState(false)
  const [showJoinRoom, setShowJoinRoom] = useState(false)
  const [isCatchingUpRooms, setIsCatchingUpRooms] = useState(false)

  // Sidebar resize state
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = localStorage.getItem(SIDEBAR_WIDTH_KEY)
    return saved ? parseInt(saved, 10) : SIDEBAR_DEFAULT_WIDTH
  })
  const [isResizing, setIsResizing] = useState(false)
  const [isResizeHover, setIsResizeHover] = useState(false)
  const paneMode = usePaneMode()
  const isDesktop = paneMode === 'two'
  const bottomNav = useBottomNav()
  // Pages opened from More have More as their parent: they show Back instead of the bar.
  const moreChild = bottomNav && (sidebarView === 'contacts' || sidebarView === 'settings' || sidebarView === 'admin')
  const slide = paneMode === 'slide-over'
  const slideShown = slide && !!slideOver?.shown
  const slideModal = slide && !!slideOver?.modal
  const sidebarRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const location = useLocation()
  // While an edge swipe reveals a Search or Saved list, it is shown at the position it was left.
  const routedNavigationType = useNavigationType()
  const navigationType = previewList ? 'POP' : routedNavigationType
  const entryKey = previewList?.key ?? location.key
  // Back from a More page returns focus to the row that opened it from this More visit; a new visit
  // has a new history key, so an earlier visit's opener never applies.
  // Only the return from the page that row opened restores it, and it applies once: coming back
  // from another page that stood above More, such as Saved, leaves focus alone.
  const cameFromBack = useRef<string | undefined>(undefined)
  useEffect(() => {
    const from = cameFromBack.current
    if (sidebarView !== 'more' || navigationType !== 'POP' || previewList || from !== entryKey) return
    const row = takeOpener(entryKey)
    if (!row) return
    const target = sidebarRef.current?.querySelector<HTMLElement>(`button[data-more-row="${row}"], [data-more-row="${row}"] button`)
    target?.focus()
    // The account row's own sheet and tooltip settle after the route change; on iOS that left focus on
    // the shell: the page itself or ChatLayout's focusable .chrome-shell container. It is applied again
    // once the frame has painted only if focus is still there, so a control the person or another sheet
    // focused in the meantime keeps it.
    if (row !== 'account') return
    const frame = requestAnimationFrame(() => {
      const held = document.activeElement
      const onShell = !held || held === document.body || held === document.documentElement || held.classList.contains('chrome-shell')
      if (target?.isConnected && onShell) target.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [sidebarView, entryKey, navigationType, previewList])
  const backKey = (location.state as { back?: { key?: string } } | null)?.back?.key
  useEffect(() => { cameFromBack.current = backKey }, [location.key, backKey])
  // Back from a chat that opened out of Search or Saved restores that list's scroll position.
  useLayoutEffect(() => {
    // Saved lists inside this scroller; Search's results scroll inside SearchView itself.
    const top = sidebarView === 'saved' ? listRestoreTop('saved', entryKey, navigationType) : null
    if (top !== null && scrollRef.current) return restoreScroll(scrollRef.current, top)
  }, [sidebarView])

  // A half-open foldable iPhone in landscape splits the window at the hinge: the rail and the
  // list end there, and the width follows the hinge rather than the saved width (.hinge-aside).
  const hinge = useHingePosture()
  const hingeColumns = isDesktop && hinge.x !== null

  // Handle resize drag
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    setIsResizing(true)
  }

  useEffect(() => {
    if (!isResizing) return

    const handleMouseMove = (e: MouseEvent) => {
      const newWidth = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, e.clientX))
      setSidebarWidth(newWidth)
    }

    const handleMouseUp = () => {
      setIsResizing(false)
      localStorage.setItem(SIDEBAR_WIDTH_KEY, sidebarWidth.toString())
    }

    // Set cursor globally during resize
    document.body.style.cursor = 'ew-resize'
    document.body.style.userSelect = 'none'

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)

    return () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [isResizing, sidebarWidth])

  // Save width when it changes (debounced by mouseup)
  useEffect(() => {
    if (!isResizing) {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, sidebarWidth.toString())
    }
  }, [sidebarWidth, isResizing])

  // In the slide-over layout a rail button also opens the list over the conversation, or closes it
  // when its own list is already open.
  const railNavigate = (view: SidebarView) => {
    // A docked list already stands beside the main pane; opening it would put it over the next conversation.
    if (slide && !(slideShown && !slideModal)) slideOver?.onChange(!(slideModal && view === sidebarView))
    onViewChange(view)
  }

  // The open slide-over list holds focus: Tab cycles through the rail and the list, and Escape
  // closes it. Capture phase, so the layout's own Escape handling never also acts.
  const onSlideChange = slideOver?.onChange
  const openSettingsCategory = (category: SettingsCategory) => {
    if (category === 'about' && slideShown) onSlideChange?.(false)
    navigateToSettings(category)
  }
  useEffect(() => {
    if (!slideModal) return
    const aside = sidebarRef.current
    if (!aside) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const list = aside.querySelector<HTMLElement>('.focus-zone')
    list?.focus({ preventScroll: true })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' && event.key !== 'Tab') return
      if (document.querySelector('[data-modal="true"], [role="dialog"], [role="menu"]')) return
      const active = document.activeElement
      if (event.key === 'Escape') {
        if (document.querySelector('[data-sidebar-row-menu]')) return
        event.preventDefault()
        event.stopPropagation()
        onSlideChange?.(false)
        return
      }
      // A pointer-opened row menu has no focus trap and must not undo the slide-over's.
      if (active?.closest('[data-sidebar-row-menu="keyboard"]')) return
      const stops = [...aside.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex="0"]')]
        .filter((el) => !el.hasAttribute('disabled') && el.checkVisibility?.({ visibilityProperty: true }) !== false)
      if (stops.length === 0) return
      const first = stops[0]
      const last = stops[stops.length - 1]
      if (!aside.contains(active)) {
        event.preventDefault()
        first.focus()
      } else if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      if (opener?.isConnected && !aside.contains(opener)) opener.focus({ preventScroll: true })
    }
  }, [slideModal, onSlideChange])

  // A tap on a row closes the list, also when the row is already the open one. Any other way the
  // main pane's content changes is closed by the layout.
  const closeSlideOnChoice = (event: React.MouseEvent) => {
    if (!slideModal) return
    if ((event.target as HTMLElement).closest('.sidebar-scroll .sidebar-row')) onSlideChange?.(false)
  }

  // Double-click to reset to default width
  const handleDoubleClick = () => {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    localStorage.setItem(SIDEBAR_WIDTH_KEY, SIDEBAR_DEFAULT_WIDTH.toString())
  }

  // totalUnread is computed directly via useChatStore selector above

  const accountMenu = (
    <AccountMenu
      zoneRef={accountRef}
      onOpenProfile={() => { if (sidebarView === 'more') noteOpener(entryKey, 'account'); navigateToSettings('profile') }}
      onOpenAbout={() => { if (sidebarView === 'more') noteOpener(entryKey, 'account'); openSettingsCategory('about') }}
      onLogout={(shouldCleanLocalData, removeDevice) =>
        performLogout({
          disconnect, push: client.push, jid, shouldCleanLocalData,
          removeOmemoDevice: removeDevice ? client : undefined,
        }).catch(error => {
          if (error instanceof OmemoLogoutError) {
            useToastStore.getState().addToast('error', t('menu.omemoLogoutFailed'), 0)
            return
          }
          if (error instanceof AndroidPushInvalidationError) {
            useToastStore.getState().addToast('error', t('settings.androidPush.logoutBlocked'), 0)
            return
          }
          console.warn('[Fluux] Logout could not confirm local data erasure:', error)
          useToastStore.getState().addToast('error', error instanceof PartialLogoutCleanupError
            ? t('menu.partialLogoutCleanup', { defaultValue: 'Cached messages cleared. Search index remains. Retry with Clear local data.' })
            : `${t('menu.cleanLocalData')}: ${t('contacts.error')}`)
        })
      }
    />
  )

  return (
    <aside
      ref={sidebarRef}
      className={`relative bg-fluux-sidebar chrome-sidebar flex ${bottomNav ? 'flex-col ' : ''}select-none flex-shrink-0${hingeColumns ? ' hinge-aside' : ''}${slideModal ? ' z-40' : ''}`}
      style={{ width: hingeColumns ? undefined : slide ? (slideShown && !slideModal ? `calc(${RAIL_WIDTH_PX}px + ${LIST_WIDTH_REM}rem)` : RAIL_WIDTH_PX) : isDesktop ? sidebarWidth : mobileRailOnly ? 'auto' : '100%' }}
      data-slide-over={slide ? (slideShown ? 'open' : 'closed') : undefined}
    >
      {/* Icon Rail — top clearance is now provided by the desktop AppBar
          (which hosts the macOS traffic lights), so the rail just needs a small
          top padding rather than the old traffic-light gap. */}
      <div className={`icon-rail edge-top flex-col items-center pt-3 pb-safe-3 gap-2 ${bottomNav ? 'hidden' : 'flex'}`}>
        {/* Fluux logo - enable with VITE_SHOW_LOGO=true */}
        {import.meta.env.VITE_SHOW_LOGO === 'true' && (
          <img
            src="/logo.png"
            alt="Fluux"
            className="size-7 mb-2 opacity-80"
            draggable={false}
          />
        )}
        <IconRailNavLink
          icon={MessageCircle}
          label={t('sidebar.messages')}
          view="messages"
          pathPrefix="/messages"
          onNavigate={railNavigate}
          showBadge={totalUnread > 0}
          tone="strong"
        />
        <IconRailNavLink
          icon={Hash}
          label={t('sidebar.rooms')}
          view="rooms"
          pathPrefix="/rooms"
          onNavigate={railNavigate}
          showBadge={roomTabTone !== 'none'}
          // A room mention/highlight ('accent' from the SDK) is the loud tier, so
          // it shows red — same as DMs and contact requests. Plain unread stays grey.
          tone={roomTabTone === 'accent' ? 'strong' : 'neutral'}
        />
        {/* Search */}
        <IconRailNavLink
          icon={Search}
          label={t('sidebar.search')}
          view="search"
          pathPrefix="/search"
          onNavigate={railNavigate}
        />
        {/* Saved messages */}
        <IconRailNavLink
          icon={Bookmark}
          label={t('sidebar.saved')}
          view="saved"
          pathPrefix="/saved"
          onNavigate={railNavigate}
        />
        <div className="flex-1" />
        {/* Update available — user-triggered (web reload / desktop update modal) */}
        {updateAvailable && (
          <IconRailButton
            icon={CircleArrowUp}
            label={t('sidebar.updateAvailable')}
            active={false}
            accent
            onClick={activateUpdate}
          />
        )}
        {/* Contacts - relocated to bottom cluster; badge shows pending subscription requests */}
        <IconRailNavLink
          icon={Users}
          label={t('sidebar.contacts')}
          view="contacts"
          pathPrefix="/contacts"
          onNavigate={railNavigate}
          showBadge={pendingRequestCount > 0}
          tone="strong"
          badgeLabel={pendingRequestCount > 0 ? `${t('sidebar.contacts')} (${pendingRequestCount})` : undefined}
        />
        {/* Admin - only visible for server administrators */}
        {isAdmin && (
          <IconRailNavLink
            icon={Server}
            label={t('sidebar.admin')}
            view="admin"
            pathPrefix="/admin"
            onNavigate={railNavigate}
          />
        )}
        {/* Settings - now a regular view like others */}
        <IconRailNavLink
          icon={Settings}
          label={t('sidebar.settings')}
          view="settings"
          pathPrefix="/settings"
          onNavigate={railNavigate}
        />
      </div>

      {/* Main Content */}
      <div
        data-testid="sidebar-list-column"
        className={`${slide ? (slideModal ? 'flex absolute inset-y-0 z-40 bg-fluux-sidebar border-e border-fluux-bg shadow-xl' : slideShown ? 'flex' : 'hidden') : mobileRailOnly ? 'hidden multi-pane:flex' : 'flex'} edge-top flex-1 flex-col min-w-0${bottomNav ? ' min-h-0' : ''}`}
        style={slide ? (slideModal ? { insetInlineStart: RAIL_WIDTH_PX, width: `${LIST_WIDTH_REM}rem` } : { width: `${LIST_WIDTH_REM}rem` }) : undefined}
        onClick={closeSlideOnChoice}
      >
        {/* Header - with drag region for window movement */}
        <div data-testid="sidebar-header" className="pane-header px-4 flex items-center border-b border-fluux-bg shadow-sm" {...dragRegionProps}>
          {moreChild && (
            <button
              type="button"
              data-testid="more-back"
              data-zone-free=""
              aria-label={t('common.back')}
              onClick={onMoreBack}
              className="focus-ring -ms-2 me-1 flex size-12 flex-shrink-0 items-center justify-center rounded-lg text-fluux-muted hover:bg-fluux-hover"
            >
              <ChevronLeft className="size-5 rtl:rotate-180" aria-hidden="true" />
            </button>
          )}
          <div className="flex-1 min-w-0 type-pane-title text-fluux-text">
            <ConnectionStepSlot narrowOnly>
              <h1 className="truncate">{sidebarView === 'messages' ? (showArchived ? t('messages.archivedTitle') : t('sidebar.messages'))
                : sidebarView === 'rooms' ? t('sidebar.rooms')
                : sidebarView === 'contacts' ? t('sidebar.contacts')
                : sidebarView === 'admin' ? t('sidebar.admin')
                : sidebarView === 'settings' ? t('sidebar.settings')
                : sidebarView === 'saved' ? t('saved.title')
                : sidebarView === 'more' ? t('sidebar.more')
                : t('sidebar.search')}</h1>
            </ConnectionStepSlot>
          </div>
          {sidebarView === 'messages' && (
            <MessagesHeaderActions
              showArchived={showArchived}
              onToggleArchived={() => setShowArchived((v) => !v)}
              onNewMessage={() => modalOpen('newMessage')}
            />
          )}
          {sidebarView === 'rooms' && (
            <RoomsHeaderActions
              onQuickChat={() => modalOpen('quickChat')}
              onPermanentRoom={() => setShowCreateRoom(true)}
              onJoinRoom={() => setShowJoinRoom(true)}
              onBrowseRooms={() => setShowBrowseRooms(true)}
              onCatchUpAll={() => {
                if (isCatchingUpRooms) return
                setIsCatchingUpRooms(true)
                void client.rooms.resync().finally(() => setIsCatchingUpRooms(false))
              }}
              isCatchingUp={isCatchingUpRooms}
              onMarkAllRead={markAllRoomsRead}
            />
          )}
          {sidebarView === 'contacts' && (
            <ContactsHeaderActions
              onAddContact={() => modalOpen('addContact')}
              onOpenBlocked={() => navigateToSettings('blocked')}
            />
          )}
        </div>

        {/* Content — outer div carries focus ring, inner div scrolls */}
        <div
          ref={sidebarListRef}
          tabIndex={0}
          className="focus-zone flex-1 min-h-0 p-0.5"
        >
          <div ref={scrollRef} onScroll={(e) => { if (sidebarView === 'saved') noteListScroll('saved', entryKey, e.currentTarget.scrollTop) }} className={`sidebar-scroll h-full overflow-y-auto rounded-sm py-0.5 px-0.5${moreChild ? ' sidebar-more-child pb-safe-2' : ''}`}>
            <SidebarZoneContext.Provider value={sidebarListRef}>
              <div key={sidebarView} className={sidebarView === 'contacts' ? 'h-full' : 'h-full multi-pane:h-auto'} style={{ animation: 'sidebar-view-enter var(--fluux-duration-fast) var(--fluux-ease-standard)' }}>
              <RegionErrorBoundary region="sidebar-list">
              {sidebarView === 'messages' ? (
                showArchived ? <ArchiveList onSelect={openConversation} /> : <ConversationList onSelect={openConversation} />
              ) : sidebarView === 'contacts' ? (
                <ContactList onStartChat={onStartChat} onSelectContact={onSelectContact} onManageUser={onManageUser} activeContactJid={activeContactJid} />
              ) : sidebarView === 'rooms' ? (
                <RoomsList />
              ) : sidebarView === 'admin' ? (
                <AdminDashboard
                  activeCategory={adminCategory ?? null}
                  onCategoryChange={onAdminCategoryChange ?? (() => {})}
                />
              ) : sidebarView === 'search' ? (
                <SearchView restore={previewList?.list === 'search' ? { key: previewList.key } : undefined} />
              ) : sidebarView === 'more' ? (
                <MoreList onNavigate={(view) => { noteOpener(entryKey, view); onViewChange(view) }} isAdmin={isAdmin} pendingRequests={pendingRequestCount} account={accountMenu} />
              ) : sidebarView === 'saved' ? (
                <SavedView problems={savedOpener.problems} onOpen={savedOpener.open} />
              ) : sidebarView === 'settings' ? (
                <SettingsSidebar
                  activeCategory={(settingsCategory as SettingsCategory) || DEFAULT_SETTINGS_CATEGORY}
                  onCategoryChange={openSettingsCategory}
                />
              ) : null}
              </RegionErrorBoundary>
              </div>
            </SidebarZoneContext.Provider>
          </div>
        </div>

        {(!bottomNav || sidebarView !== 'more') && (
        <>
        {/* User panel: one account row; the menu holds presence, status, profile and the general items */}
        <div className={`sidebar-account-footer px-2 pt-2 pb-safe-2 bg-fluux-sidebar border-t border-fluux-bg${bottomNav ? ' hidden' : ''}`}>
          {accountMenu}
        </div>
        </>
        )}
      </div>

      {bottomNav && !moreChild && (
        <BottomNav
          current={sidebarView}
          onNavigate={(view) => { onViewChange(view, undefined, { listRoot: true }) }}
          unreadChats={totalUnread > 0}
          roomTone={roomTabTone}
          roomMention={roomMention}
          pendingRequests={pendingRequestCount}
        />
      )}

      {/* Resize Handle - desktop only, and never on a hinge */}
      {!hingeColumns && <Tooltip content={t('sidebar.resizeHint')} position="right" delay={800}>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-hidden="true"
          onMouseDown={handleMouseDown}
          onDoubleClick={handleDoubleClick}
          onMouseEnter={() => setIsResizeHover(true)}
          onMouseLeave={() => setIsResizeHover(false)}
          style={{ cursor: 'ew-resize' }}
          className={`hidden two-pane:block absolute top-0 end-0 w-1 h-full z-50 transition-colors
                      ${isResizing ? 'bg-fluux-brand/40' : isResizeHover ? 'bg-fluux-brand/20' : ''}`}
        />
      </Tooltip>}

      {/* Add Contact Modal */}
      {showAddContact && (
        <AddContactModal onClose={() => modalClose('addContact')} initialJid={addContactJid} />
      )}

      {/* New Message Modal */}
      {showNewMessage && (
        <NewMessageModal
          onClose={() => modalClose('newMessage')}
          onPick={(jid) => onStartChatWithJid?.(jid)}
          onAddContact={() => { modalClose('newMessage'); modalOpen('addContact') }}
          onManageContacts={() => navigateToContacts()}
        />
      )}

      {/* Create Room Modal */}
      {showCreateRoom && (
        <CreateRoomModal onClose={() => setShowCreateRoom(false)} />
      )}

      {/* Quick Chat Modal */}
      {showQuickChat && (
        <CreateQuickChatModal onClose={() => modalClose('quickChat')} />
      )}

      {/* Join Room Modal */}
      {showJoinRoom && (
        <JoinRoomModal onClose={() => setShowJoinRoom(false)} />
      )}

      {/* Browse Rooms Modal */}
      {showBrowseRooms && (
        <BrowseRoomsModal onClose={() => setShowBrowseRooms(false)} />
      )}
    </aside>
  )
}
