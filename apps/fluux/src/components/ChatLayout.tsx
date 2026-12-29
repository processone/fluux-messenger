import { setAndroidPushQuiet } from '@/platform/android/push'
import { ShareInbox } from './ShareInbox'
import { type ReactNode, lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { detectRenderLoop } from '@/utils/renderLoopDetector'
import { navDebugLog } from '@/utils/scrollDebug'
import { selectedDirectChatId, selectedRoomJid } from '@/utils/conversationNavigation'
import { shouldReplaceOnSelect } from '@/utils/navigationHistory'
import { Sidebar, type SidebarView } from './Sidebar'
import { ChatView } from './ChatView'
import { ChatHeader } from './ChatHeader'
import { RoomView } from './RoomView'
import { ConfirmDialog } from './ConfirmDialog'
import { ChangelogModal } from './ChangelogModal'
import { canResumeDraftRequest, type DraftResumeTarget, type RegisterDraftResume } from '@/hooks/useDraftResumeTarget'
import { MemberList } from './MemberList'

// Lazy-loaded views (not on critical path — preloaded after initial render)
import { RegionErrorBoundary } from './RegionErrorBoundary'
const ContactProfileView = lazy(() => import('./ContactProfileView').then(m => ({ default: m.ContactProfileView })))
const SettingsView = lazy(() => import('./SettingsView').then(m => ({ default: m.SettingsView })))
const AdminView = lazy(() => import('./AdminView').then(m => ({ default: m.AdminView })))
const XmppConsole = lazy(() => import('./XmppConsole').then(m => ({ default: m.XmppConsole })))
const SearchContextView = lazy(() => import('./SearchContextView').then(m => ({ default: m.SearchContextView })))
const SavedPane = lazy(() => import('./SavedPane').then(m => ({ default: m.SavedPane })))
const StrangerRequestPreviewView = lazy(() => import('./StrangerRequestPreviewView').then(m => ({ default: m.StrangerRequestPreviewView })))
import { ShortcutHelp } from './ShortcutHelp'
import { CommandPalette } from './CommandPalette'
import { AppBar } from './AppBar'
import { platform } from '@/platform'
import { ToastContainer } from './ToastContainer'
import { CreateRoomModal } from './CreateRoomModal'
import { BrowseRoomsModal } from './BrowseRoomsModal'
import { BrandMark } from './brand/BrandMark'
import {
  // Vanilla stores for imperative .getState() access
  chatStore, roomStore, pinnedStore, consoleStore, adminStore, rosterStore, searchStore,
  useContactIdentities, useRosterActions, useEvents, useBlocking, getBareJid, getLocalPart, getDomain,
  useChatActions, useConnectionStatus, usePresence, useRoomActions, useXMPPContext, getStorageScopeJid,
  type Contact, type Conversation, type AdminCategory
} from '@fluux/sdk'
import { getActiveMessageListController } from './conversation/activeMessageListController'
import { useMessageRequestPreviewStore } from '@/stores/messageRequestPreviewStore'
// React hook wrappers for reactive subscriptions
import { useCacheMigration, useChatStore, useRoomStore, useRosterStore, useConnectionStore, useConsoleStore, useAdminStore, useSearchStore } from '@fluux/sdk/react'
import { toggleConversationPin, useAppBarShown } from '@/hooks/usePinnedConversations'
import { useNotificationBadge } from '@/hooks/useNotificationBadge'
import { useDesktopNotifications } from '@/hooks/useDesktopNotifications'
import { useWebPush } from '@/hooks/useWebPush'
import { useNativePush } from '@/hooks/useNativePush'
import { usePushSenderNames } from '@/hooks/usePushSenderNames'
import { usePushQuietRooms } from '@/hooks/usePushQuietRooms'
import { useServiceWorkerNavigation } from '@/hooks/useServiceWorkerNavigation'
import { useSoundNotification } from '@/hooks/useSoundNotification'
import { useEventsSoundNotification } from '@/hooks/useEventsSoundNotification'
import { useEventsDesktopNotifications } from '@/hooks/useEventsDesktopNotifications'
import { useSDKErrorToasts } from '@/hooks/useSDKErrorToasts'
import { useSavedScopeStore, useSavedSelectionStore } from '@/stores/savedScopeStore'
import { useSavedRefusalToast } from '@/hooks/useSavedRefusalToast'
import { useSavedPasswordToast } from '@/hooks/useSavedPasswordToast'
import { useSavedOpener } from '@/hooks/useSavedOpener'
import { useReactionNotifications } from '@/hooks/useReactionNotifications'
import { reportStartupShell } from '@/utils/startupRecovery'
import { useEasterEggNotifications } from '@/hooks/useEasterEggNotifications'
import { useBottomNav } from '@/components/sidebar-components/BottomNav'
import { useLocation, useNavigate, useNavigationType } from 'react-router'
import { canPopToParent, historyIndex, isCompactPhone, noteSavedScope, savedScopeFor } from '@/utils/listOrigin'
import { useFocusZones, useViewNavigation, usePaneMode, getPaneMode, occupantsCoverRoom, isMobileWeb, useWindowVisibility, useRouteSync, useDayBoundaryWatcher, type FocusZoneRefs } from '@/hooks'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'
import { resolveEncryptionSubPage } from './settings-components/encryptionPages'
import { useIosPaneNavigation } from '@/hooks/useIosPaneNavigation'
import { useDeepLink } from '@/hooks/useDeepLink'
import { saveViewState, getSavedViewState, type ViewStateData } from '@/utils/sessionStorage'
import { useModalStore } from '@/stores/modalStore'
import { useContactSecurityRequestStore } from '@/stores/contactSecurityRequestStore'
import { Server, ShieldOff, MessageCircle, Hash, Users, Search, Settings, Plus, ArrowLeft, Loader2, type LucideIcon } from 'lucide-react'

/**
 * ChatLayout wrapper. The actual layout logic is in ChatLayoutContent; modal state
 * now lives in the global modalStore, so no context provider is needed.
 */
export function ChatLayout() {
  useEffect(() => { void reportStartupShell() }, [])
  return <ChatLayoutContent />
}

function AndroidPushQuietSync() {
  const { lastUserPreference } = usePresence()
  const { jid } = useConnectionStatus()
  useEffect(() => { setAndroidPushQuiet(jid, lastUserPreference === 'dnd') }, [jid, lastUserPreference])
  return null
}

/**
 * Isolated component for global side-effect hooks that don't produce UI.
 *
 * These hooks subscribe to frequently-changing state (message counts, unread badges,
 * notification events). By isolating them here, their re-renders don't cascade to
 * the ChatLayout tree. Re-rendering a null component is essentially free.
 *
 * They must not be hosted in ChatLayoutContent: useNotificationBadge subscribes
 * to per-message state, which drives 100+ re-renders/sec of that tree during MAM
 * loading.
 */
function GlobalEffects() {
  const { client } = useXMPPContext()
  const rosterAccount = useRosterStore((s) => s.isLoaded ? s.accountJid : null)
  useEffect(() => {
    if (platform().os === 'android' && rosterAccount) void chatStore.getState().restoreMissingRosterChats()
  }, [rosterAccount])

  // Update dock/favicon badge with unread count
  useNotificationBadge()

  // Play sound for new messages
  useSoundNotification()

  // Play sound for new events (subscription requests)
  useEventsSoundNotification()

  // Show desktop notifications for new events
  useEventsDesktopNotifications()

  // Show desktop notifications for new messages
  useDesktopNotifications()

  // Register for web push notifications (browser only, skipped in Tauri)
  useWebPush()
  usePushQuietRooms()

  // Register for APNs push through the push app server (iOS only)
  useNativePush()
  usePushSenderNames(client)

  // Route to the conversation when a web-push notification is clicked while the
  // app is already running (service worker posts a navigate message).
  useServiceWorkerNavigation()

  // Track window visibility for new message markers
  useWindowVisibility()

  // Roll relative date labels ("Today" / "Yesterday") over at local midnight, for a
  // window that stays focused across the boundary and never fires a focus event.
  useDayBoundaryWatcher()

  // Surface SDK error events as toast notifications
  useSDKErrorToasts()
  useSavedRefusalToast()
  useSavedPasswordToast()

  // Notify received reactions via toast (inactive conversation) or in-flow mention (active, off-screen)
  useReactionNotifications()

  // Notify received easter eggs via toast (inactive conversation); active playback handled by the store binding
  useEasterEggNotifications()

  // Handle XMPP URI deep links (xmpp:user@example.com?message)
  useDeepLink()

  return platform().hasAndroidPushBridge ? <AndroidPushQuietSync /> : null
}

function HistoryLoadingStatus() {
  const { t, i18n } = useTranslation()
  const migration = useCacheMigration()
  const label = t(migration ? 'chat.updatingLocalHistory' : 'chat.loadingMessages')
  const percent = migration?.percent
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center text-fluux-muted">
      <Loader2 className="size-8 animate-spin text-fluux-brand" aria-hidden="true" />
      <p role="status">{label}</p>
      {percent != null && (
        <div className="w-64 max-w-full space-y-2">
          <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
            className="h-1.5 overflow-hidden rounded-full bg-fluux-bg">
            <div className="h-full bg-fluux-brand transition-[width] motion-reduce:transition-none" style={{ width: `${percent}%` }} />
          </div>
          <p className="text-sm tabular-nums" aria-hidden="true">
            {new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'percent' }).format(percent / 100)}
          </p>
        </div>
      )}
    </div>
  )
}

// A browser can leave the editor focused until a later frame after inert
// changes. Release it during the commit, without disturbing sidebar focus.
function releaseThreadFocus(pane: HTMLDivElement | null) {
  const active = document.activeElement
  if (active instanceof HTMLElement && pane?.contains(active)) active.blur()
}

// Keep inert off the shadowed content panel during thread switches. The
// boundary stays mounted so retaining a thread cannot reset its scroll state.
function ThreadPane({ retained, children }: { retained: boolean; children: ReactNode }) {
  return (
    <div
      className="flex flex-1 flex-col min-h-0 min-w-0"
      inert={retained || undefined}
      ref={retained ? releaseThreadFocus : undefined}
    >
      {children}
    </div>
  )
}

// One deadline per uninterrupted wait. A second selection must neither
// extend the old thread's lifetime nor bring it back over a loading pane.
function useRetainedThread(switching: boolean) {
  const [expired, setExpired] = useState(false)
  if (!switching && expired) setExpired(false)
  useLayoutEffect(() => {
    if (!switching) return
    const timer = window.setTimeout(() => setExpired(true), 150)
    return () => window.clearTimeout(timer)
  }, [switching])
  return switching && !expired
}

function OpeningRoomName({ jid }: { jid: string }) {
  const name = useRoomStore(state => state.roomEntities.get(jid)?.name)
  return <h2 className="truncate font-semibold" dir="auto">{name || jid}</h2>
}

/** Lightweight skeleton fallback for lazy-loaded views to prevent layout shift */
function ViewLoadingFallback({ onBack, roomJid }: { onBack?: () => void; roomJid?: string | null }) {
  const { t } = useTranslation()
  return (
    <div className="h-full flex flex-col bg-fluux-chat" data-testid="view-loading-fallback">
      <div className="h-12 px-4 flex items-center border-b border-fluux-bg">
        {onBack && (
          <button type="button" onClick={onBack} aria-label={t('common.back')}
            className="size-11 flex items-center justify-center rounded-lg text-fluux-muted hover:text-fluux-text hover:bg-fluux-hover">
            <ArrowLeft className="size-5 rtl-mirror" aria-hidden="true" />
          </button>
        )}
        {roomJid && <OpeningRoomName jid={roomJid} />}
      </div>
      {onBack ? <HistoryLoadingStatus /> : <div className="flex-1" />}
    </div>
  )
}

function OpeningChatPane({ id, onBack }: { id: string; onBack: () => void }) {
  const selected = useChatStore(state => state.conversationEntities.get(id))
  const contact = useContactIdentities().get(id)
  return (
    <div className="h-full flex flex-col bg-fluux-chat" data-opening-chat={id}>
      <ChatHeader name={selected?.name ?? contact?.name ?? getLocalPart(id)} type={selected?.type ?? 'chat'} jid={id} contact={contact} onBack={onBack} opening />
      <HistoryLoadingStatus />
    </div>
  )
}

/**
 * Keep quick-switcher and shortcut-help subscriptions out of the layout body:
 * opening them must not re-render the sidebar column.
 * See docs/2026-06-24-render-perf-phase0-baseline.md.
 */
function ModalHost({
  shortcuts,
  onSidebarViewChange,
  onResumeDraft,
  onOpenSettings,
  onToggleConsole,
  onToggleShortcutHelp,
  onCreateQuickChat,
  onAddContact,
  onStartConversation,
}: {
  shortcuts: ReturnType<typeof useKeyboardShortcuts>
  onResumeDraft: (view: 'messages' | 'rooms', jid: string) => void
  onSidebarViewChange: (view: SidebarView, targetJid?: string) => void
  onOpenSettings: () => void
  onToggleConsole: () => void
  onToggleShortcutHelp: () => void
  onCreateQuickChat: () => void
  onAddContact: () => void
  onStartConversation: (jid: string) => void
}) {
  const showChangelog = useModalStore((s) => s.changelog)
  const showShortcutHelp = useModalStore((s) => s.shortcutHelp)
  const showCommandPalette = useModalStore((s) => s.commandPalette)
  const modalClose = useModalStore((s) => s.close)
  return (
    <>
      {showChangelog && <ChangelogModal onClose={() => modalClose('changelog')} />}
      {showShortcutHelp && (
        <ShortcutHelp shortcuts={shortcuts} onClose={() => modalClose('shortcutHelp')} />
      )}
      <CommandPalette
        isOpen={showCommandPalette}
        onClose={() => modalClose('commandPalette')}
        onSidebarViewChange={onSidebarViewChange}
        onResumeDraft={onResumeDraft}
        onOpenSettings={onOpenSettings}
        onToggleConsole={onToggleConsole}
        onToggleShortcutHelp={onToggleShortcutHelp}
        onCreateQuickChat={onCreateQuickChat}
        onAddContact={onAddContact}
        onStartConversation={onStartConversation}
      />
    </>
  )
}

function ChatLayoutContent() {
  // Above the Saved list and the Saved pane: opening an unjoined room switches the layout and unmounts the
  // pane, and the pending join and a failure shown on a row must outlive it.
  const savedOpener = useSavedOpener()
  // Detect render loops before they freeze the UI
  detectRenderLoop('ChatLayout')

  // Preload lazy-loaded view chunks after initial paint so they're cached before navigation
  useEffect(() => {
    const timer = setTimeout(() => {
      void import('./SettingsView')
      void import('./AdminView')
      void import('./ContactProfileView')
      void import('./XmppConsole')
    }, 2000)
    return () => clearTimeout(timer)
  }, [])

  // Modal management from context
  // Only stable action subscriptions here — ChatLayout reads no modal
  // OPEN state reactively (ModalHost renders the modals; Escape reads the store
  // directly), so a modal toggle does not re-render ChatLayout or its children.
  const modalOpen = useModalStore((s) => s.open)
  const modalToggle = useModalStore((s) => s.toggle)

  // NOTE: Subscribe directly to stores instead of using useChat()/useRoom() hooks.
  // Those hooks subscribe to activeMessages which changes frequently during MAM loading,
  // causing unnecessary re-renders of ChatLayout (which only needs IDs and setters).
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const setActiveConversation = useChatStore((s) => s.setActiveConversation)
  // Hydrating activation: loads the message cache before setting active, so the
  // view never renders empty and the unread marker sees historical context.
  // Use these (not the raw setters) whenever activating with a non-null id.
  const activateConversation = useChatStore((s) => s.activateConversation)
  const addConversation = useChatStore((s) => s.addConversation)
  const activeRoomJid = useRoomStore((s) => s.activeRoomJid)
  const setActiveRoom = useRoomStore((s) => s.setActiveRoom)
  const activateRoom = useRoomStore((s) => s.activateRoom)
  // True while a hydrating activation is in flight (cache read before the active
  // id lands). During this gap the store's active id is still null, so without it
  // the main pane would flash the empty-state hero on every content-tab switch.
  // Kept per store, never ORed: each flag only describes the tab that owns it
  // (see activationHoldsMainPane below).
  const openingChatId = useChatStore((s) => s.activationPending ? s.activationTarget : null)
  const chatActivationPending = useChatStore((s) => s.activationPending)
  const roomActivationPending = useRoomStore((s) => s.activationPending)
  const searchPreviewResult = useSearchStore((s) => s.previewResult)
  const paneMode = usePaneMode()
  const bottomNav = useBottomNav()
  const isSmallViewport = paneMode === 'one'
  // Slide-over layout: the list slides over the conversation, opened from the rail.
  const [slideListOpen, setSlideListOpen] = useState(false)
  useEffect(() => {
    if (paneMode !== 'slide-over') setSlideListOpen(false)
  }, [paneMode])
  // Read-only message-request preview (transient; set by the Message-requests banner).
  const previewJid = useMessageRequestPreviewStore((s) => s.previewJid)
  const setPreviewJid = useMessageRequestPreviewStore((s) => s.setPreviewJid)
  const { acceptStranger, ignoreStranger } = useEvents()
  const { blockJid } = useBlocking()

  // NOTE: Don't use useRoster() hook here - it subscribes to ALL contacts and triggers
  // re-renders when ANY contact's presence changes. Use useRosterActions() for actions
  // without state subscription, and focused selectors for specific contact state.
  const { addContact, removeContact, renameContact, fetchContactNickname, fetchProfileDetails } = useRosterActions()
  // NOTE: Don't use useConnection() hook - it subscribes to MANY state values (jid, error,
  // reconnectAttempt, ownAvatar, etc.) and re-renders when ANY changes. We only need status.
  const status = useConnectionStore((s) => s.status)
  // NOTE: Don't use useConsole() hook - it subscribes to `entries` which changes with every
  // XMPP packet, causing render loops. We only need isOpen and toggle.
  const consoleOpen = useConsoleStore((s) => s.isOpen)
  const toggleConsole = () => {
    consoleStore.getState().toggle()
  }
  // NOTE: Don't use useAdmin() hook - it subscribes to many values. Use focused selectors.
  const adminSession = useAdminStore((s) => s.currentSession)
  const adminCategory = useAdminStore((s) => s.activeCategory)
  const adminIsAdmin = useAdminStore((s) => s.isAdmin)
  const clearAdminSession = () => {
    adminStore.getState().setCurrentSession(null)
    adminStore.getState().setTargetJid(null)
  }
  const setAdminCategory = (category: AdminCategory | null) => {
    adminStore.getState().setActiveCategory(category)
  }
  const navigateToUserAdmin = (userJid: string): string | null => {
    const store = adminStore.getState()
    const domain = getDomain(userJid)
    if (!domain) return null
    const adminVhosts = store.vhosts
    if (adminVhosts.length > 0 && !adminVhosts.includes(domain)) return null
    store.setSelectedVhost(domain)
    store.setPendingSelectedUserJid(userJid)
    store.setActiveCategory('users')
    return domain
  }

  const { t } = useTranslation()

  // Selected contact JID from directory (for profile view)
  // Store only the JID, derive contact from store so presence updates in real-time
  // Use focused selector that only re-renders when THIS specific contact changes
  const [selectedContactJid, setSelectedContactJid] = useState<string | null>(null)
  const selectedRosterContact = useRosterStore((s) =>
    selectedContactJid ? s.contacts.get(selectedContactJid) ?? null : null
  )

  // Create-room modal state (mirroring RoomsList)
  const [showCreateRoom, setShowCreateRoom] = useState(false)
  const [showBrowseRooms, setShowBrowseRooms] = useState(false)

  // Room occupants panel state (persisted across view switches)
  const [showRoomOccupants, setShowRoomOccupants] = useState(false)

  // Get URL-derived state for store sync and settings detection
  const { sidebarView: urlSidebarView, settingsCategory, settingsSubPage, activeJid } = useRouteSync()
  const routerNavigate = useNavigate()
  const routerLocation = useLocation()
  const navigationType = useNavigationType()

  // Derive selectedContact from React state (selectedContactJid) with URL fallback (activeJid).
  // On mobile, React state and URL can briefly desync during navigation, causing the layout
  // to flash between profile and contact list. Using the URL as a fallback prevents this blink.
  const effectiveContactJid = selectedContactJid ?? (urlSidebarView === 'contacts' && activeJid ? activeJid : null)
  // For non-roster users (e.g. room occupants), create a minimal Contact object
  const selectedContact = selectedRosterContact ?? (effectiveContactJid ? {
    jid: effectiveContactJid,
    name: getLocalPart(effectiveContactJid),
    presence: 'offline' as const,
    subscription: 'none' as const,
  } : null)
  const isSelectedContactInRoster = !!selectedRosterContact

  // Use consolidated navigation hook for per-tab memory and modal management
  const {
    sidebarView,
    navigateToView,
    // Direct navigation functions for session restore
    navigateToMessages,
    navigateToRooms,
    navigateToContacts,
    navigateToAdmin,
    navigateToSettings,
    navigateToSearch,
    navigateToSaved,
    navigateToMore,
  } = useViewNavigation(selectedContact)

  // ── Scroll-debug: SCREEN navigation trace ────────────────────────────────
  // Logs which main-panel view is mounted and the active conversation/room id on every change,
  // tagged `[Nav]` and gated on the shared `fluux:scroll-debug` flag (enable from devtools with
  // `__fluuxScrollDebug(true)`). The `[Scroll]`/`[ScrollStateManager]` traces inside the message
  // list only see a `conversationId` prop change OR a mount/unmount in isolation — they cannot tell
  // whether the trigger was a DM↔DM switch (ChatView stays mounted), a trip through Settings (full
  // unmount + remount), or a DM↔Room swap (ChatView↔RoomView). This makes that boundary visible so
  // a wrong scroll-restore can be attributed to the navigation that caused it. Diagnostic only.
  const activeMainView =
    sidebarView === 'settings' ? 'settings'
    : activeRoomJid ? 'room'
    : activeConversationId ? 'chat'
    : selectedContact ? 'contact'
    : 'other'
  const prevNavRef = useRef<{ view: string; conv: string | null; room: string | null } | null>(null)
  useEffect(() => {
    const next = { view: activeMainView, conv: activeConversationId ?? null, room: activeRoomJid ?? null }
    const prev = prevNavRef.current
    if (prev && prev.view === next.view && prev.conv === next.conv && prev.room === next.room) return
    navDebugLog('TRANSITION', {
      from: prev ? `${prev.view}(${prev.conv ?? prev.room ?? '-'})` : '(initial)',
      to: `${next.view}(${next.conv ?? next.room ?? '-'})`,
      sidebarView,
      // True when the active message view is UNMOUNTING (settings/contact/empty) vs staying mounted
      // — the harder-to-restore path that round-trips scroll state through the in-memory manager.
      mainViewUnmounted: next.view !== 'chat' && next.view !== 'room',
    })
    prevNavRef.current = next
  }, [activeMainView, activeConversationId, activeRoomJid, sidebarView])


  // Ref for main container to enable focus for keyboard shortcuts
  const containerRef = useRef<HTMLDivElement>(null)
  const mobileMainRef = useRef<HTMLElement>(null)
  const occupantPaneRef = useRef<HTMLDivElement>(null)
  const methodPaneRef = useRef<HTMLDivElement>(null)

  // Focus zone refs for Tab cycling - create refs at top level (stable across renders)
  const sidebarListRef = useRef<HTMLDivElement>(null)
  const mainContentRef = useRef<HTMLElement>(null)
  const composerRef = useRef<HTMLElement>(null)
  const accountRef = useRef<HTMLElement>(null)

  // Refs object - stable across renders since refs don't change
  const focusZoneRefs: FocusZoneRefs = {
    sidebarList: sidebarListRef,
    mainContent: mainContentRef,
    composer: composerRef,
    account: accountRef,
  }

  // Settings has its own controls in the normal tab order, not chat focus zones.
  useFocusZones(focusZoneRefs, sidebarView !== 'settings')

  // Ref for find-on-page handle in the active ChatView/RoomView
  const findOnPageRef = useRef<import('@/hooks/useFindOnPage').FindOnPageHandle | null>(null)

  // Track if view state was restored from session storage
  const viewRestoredRef = useRef(false)

  // Restore view state on mount (before connection is established)
  // Uses router navigation to restore view
  useEffect(() => {
    if (viewRestoredRef.current) return
    viewRestoredRef.current = true

    const savedViewState = getSavedViewState()
    if (savedViewState) {
      // Restore active conversation/room
      // IMPORTANT: Always set both values (even if null) to override any stale
      // zustand-persisted values. Session storage represents the actual UI state.
      void activateConversation(savedViewState.activeConversationId)
      void activateRoom(savedViewState.activeRoomJid)

      // Restore selected contact JID directly (no need for pending resolution)
      if (savedViewState.selectedContactJid) {
        setSelectedContactJid(savedViewState.selectedContactJid)
      }

      // Restore room occupants panel state
      if (savedViewState.showRoomOccupants !== undefined) {
        setShowRoomOccupants(savedViewState.showRoomOccupants)
      }

      // Navigate to the saved sidebar view (including settings). Restoring is
      // programmatic reconstruction of prior state, not a user navigation, so
      // replace the current entry rather than pushing a duplicate.
      switch (savedViewState.sidebarView) {
        case 'messages':
          navigateToMessages(savedViewState.activeConversationId ?? undefined, { replace: true })
          break
        case 'rooms':
          navigateToRooms(savedViewState.activeRoomJid ?? undefined, { replace: true })
          break
        case 'contacts':
          navigateToContacts(savedViewState.selectedContactJid ?? undefined, { replace: true })
          break
        case 'admin':
          navigateToAdmin(undefined, { replace: true })
          break
        case 'settings':
          // Reopen the saved Settings page, not the default one.
          navigateToSettings(savedViewState.settingsCategory ?? undefined, {
            replace: true,
            subPage: savedViewState.settingsSubPage ?? undefined,
          })
          break
      }
    }
  }, [activateConversation, activateRoom, navigateToMessages, navigateToRooms, navigateToContacts, navigateToAdmin, navigateToSettings])

  // Save view state when it changes (only when online)
  useEffect(() => {
    if (status !== 'online') return

    // More exists only as a phone list, so a restored session opens Chats instead.
    const viewState: ViewStateData = {
      sidebarView: sidebarView === 'more' ? 'messages' : sidebarView,
      activeConversationId: activeConversationId ?? null,
      activeRoomJid: activeRoomJid ?? null,
      selectedContactJid: selectedContactJid,
      showRoomOccupants,
      settingsCategory,
      settingsSubPage,
    }
    saveViewState(viewState)
  }, [status, sidebarView, activeConversationId, activeRoomJid, selectedContactJid, showRoomOccupants, settingsCategory, settingsSubPage])

  // Clear selected contact when conversation or room becomes active
  useEffect(() => {
    if (activeConversationId || activeRoomJid) {
      setSelectedContactJid(null)
    }
  }, [activeConversationId, activeRoomJid])

  // Sync URL-derived state → store state when URL changes (handles browser back/forward/popstate).
  // When Android edge swipe triggers history.back(), React Router re-renders with the new URL,
  // but Zustand store state is stale. This effect closes the loop.
  // Skip the initial render — on mount, the store is the source of truth (e.g., session restore
  // sets store state before the URL catches up). Only react to subsequent URL changes.
  const prevUrlStateRef = useRef<{ activeJid: string | null; sidebarView: SidebarView } | null>(null)
  useEffect(() => {
    const prev = prevUrlStateRef.current
    prevUrlStateRef.current = { activeJid, sidebarView }
    if (prev === null) return
    // Only sync when the URL actually changed. The effect also re-runs when
    // store-side deps (selectedContactJid) change, but navigate() is
    // transition-deferred in React Router v7: a handler that updates stores and
    // navigates commits the store changes first, while the URL still points at
    // the previous route. Syncing against that stale URL re-activates the
    // entity the handler just cleared (e.g. profile click bouncing back to the
    // conversation).
    if (prev.activeJid === activeJid && prev.sidebarView === sidebarView) return
    // Navigation can leave a hydration before its active id exists. Cancel the
    // pending owner as well as the visible selection, so a late cache read
    // cannot reopen a conversation after the user has left its tab.
    if (sidebarView !== 'messages' && chatStore.getState().activationPending) void activateConversation(null)
    if (sidebarView !== 'rooms' && roomStore.getState().activationPending) void activateRoom(null)
    // Leaving the directory view clears the contact profile — without this,
    // browser back from /contacts/:jid keeps showing ContactProfileView while
    // the URL and sidebar already say otherwise (mirror of the directory branch)
    if (sidebarView !== 'contacts' && selectedContactJid !== null) {
      setSelectedContactJid(null)
    }
    if (sidebarView === 'messages') {
      if (selectedDirectChatId(chatStore.getState()) !== activeJid) {
        void activateConversation(activeJid)
      }
    } else if (sidebarView === 'rooms') {
      if (selectedRoomJid(roomStore.getState()) !== activeJid) {
        void activateRoom(activeJid)
      }
    } else if (sidebarView === 'contacts') {
      if (activeJid !== selectedContactJid) {
        setSelectedContactJid(activeJid)
      }
    }
  }, [activeJid, sidebarView, activateConversation, activateRoom, selectedContactJid])

  // Auto-select first conversation on initial connection if none selected
  // This handles the case when app launches fresh (no session restore)
  // Also triggers when conversations load from MAM after connection
  // NOTE: Skip auto-selection on mobile web - users should see the sidebar first
  const hasAutoSelectedRef = useRef(false)
  // IMPORTANT: Only subscribe to conversation COUNT, not the entire Map.
  // Subscribing to conversations directly causes re-renders whenever ANY conversation
  // is updated (e.g., lastMessage updates during MAM loading), leading to render loops.
  const conversationCount = useChatStore((s) => s.conversations?.size ?? 0)

  useEffect(() => {
    // Only run once when we're online, on messages view, with conversations available
    if (status !== 'online' || hasAutoSelectedRef.current) return
    if (sidebarView !== 'messages') return
    // The URL already names a conversation (deep link, session restore, or a
    // reaction-toast click): let the URL→store sync activate it. activateConversation
    // is async — activeConversationId is still null on this commit — so without this
    // guard auto-select would hijack the URL to the first conversation.
    if (activeJid) return
    // Only check the value owned by this tab — cross-tab clearing is handled by
    // useViewNavigation. A stale activeRoomJid/selectedContactJid from another tab
    // shouldn't block Messages auto-select.
    if (activeConversationId) return
    if (conversationCount === 0) return

    // Skip auto-selection on mobile web - let user choose from sidebar
    if (isMobileWeb() || getPaneMode() === 'slide-over') {
      hasAutoSelectedRef.current = true // Mark as handled to prevent future attempts
      return
    }

    // Get conversations from store
    const chatState = chatStore.getState()
    const convs = chatState.conversations
    if (!convs || typeof convs.values !== 'function') return

    // Find first non-archived conversation (sorted by most recent)
    const sorted = Array.from(convs.values())
      .filter(c => !chatState.isArchived?.(c.id))
      .sort((a, b) => {
        const aTimestamp = a.lastMessage?.timestamp
        const bTimestamp = b.lastMessage?.timestamp
        const aTime = aTimestamp instanceof Date ? aTimestamp.getTime() : (aTimestamp ? new Date(aTimestamp).getTime() : 0)
        const bTime = bTimestamp instanceof Date ? bTimestamp.getTime() : (bTimestamp ? new Date(bTimestamp).getTime() : 0)
        return bTime - aTime
      })

    const firstConversation = sorted[0]
    if (firstConversation) {
      hasAutoSelectedRef.current = true
      void activateConversation(firstConversation.id)
      // Auto-select is programmatic, not a user navigation: replace so it
      // doesn't leave a back-able "empty list" entry behind the conversation.
      navigateToMessages(firstConversation.id, { replace: true })
    }
  }, [status, sidebarView, activeJid, activeConversationId, conversationCount, activateConversation, navigateToMessages])

  // Auto-select first joined room on initial connection if none selected.
  // Mirrors the messages auto-select above. Required because navigateToView('rooms')
  // can fire before joinedRooms is populated, leaving activeRoomJid null with no retry.
  const hasAutoSelectedRoomRef = useRef(false)
  // Subscribe to a stable count rather than the rooms Map to avoid re-renders during
  // background sync (presence updates, MAM, etc.).
  const roomCount = useRoomStore((s) => s.rooms?.size ?? 0)

  useEffect(() => {
    if (status !== 'online' || hasAutoSelectedRoomRef.current) return
    if (sidebarView !== 'rooms') return
    // The URL already names a room (deep link, session restore, or a reaction-toast
    // click): let the URL→store sync activate it. activateRoom is async — activeRoomJid
    // is still null on this commit — so without this guard auto-select would hijack the
    // URL to the first joined room, landing on the wrong room.
    if (activeJid) return
    if (activeRoomJid) return
    if (roomCount === 0) return

    if (isMobileWeb() || getPaneMode() === 'slide-over') {
      hasAutoSelectedRoomRef.current = true
      return
    }

    const roomState = roomStore.getState()
    const allRooms = typeof roomState.allRooms === 'function' ? roomState.allRooms() : []
    const joined = allRooms.filter(r => r.joined || r.isJoining)
    const firstRoom = joined[0]
    if (firstRoom) {
      hasAutoSelectedRoomRef.current = true
      void activateRoom(firstRoom.jid)
      // Programmatic auto-select: replace so it leaves no phantom back entry
      // (mirrors the messages auto-select above).
      navigateToRooms(firstRoom.jid, { replace: true })
    }
  }, [status, sidebarView, activeJid, activeRoomJid, roomCount, activateRoom, navigateToRooms])

  useEffect(() => {
    // An open modal keeps focus: from the shell, the next Tab would reach the page behind it.
    const focusContainer = () => {
      if (!document.querySelector('[data-modal="true"]')) containerRef.current?.focus()
    }

    // Focus container on mount (handles case where keychain dialog steals focus)
    // Use setTimeout to ensure the element is mounted and any dialogs have closed
    const focusTimer = setTimeout(focusContainer, 100)

    const handleVisibilityChange = () => {
      // WKWebView can preserve field focus across Home; taking it back here dismisses the iOS keyboard.
      if (document.visibilityState === 'visible' && !containerRef.current?.contains(document.activeElement)) {
        focusContainer()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      clearTimeout(focusTimer)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [])

  // Handle selecting a contact from the directory
  const handleSelectContact = (contact: Contact) => {
    // Clear active conversation/room to show the contact profile
    setActiveConversation(null)
    setActiveRoom(null)
    // Standard back stack: opening a different contact pushes; re-opening dedups.
    const replace = shouldReplaceOnSelect(contact.jid, selectedContactJid)
    setSelectedContactJid(contact.jid)
    navigateToContacts(contact.jid, { replace })
    clearAdminSession()
    setAdminCategory(null)
  }

  // On mobile, show main content area only when there's actual content to display
  // For admin: 'users', 'rooms', and 'stats' categories have main view content
  // ('stats' renders the ServerOverview dashboard); 'announcements' just expands
  // to show commands in the sidebar
  // Gate on the admin route: after backing out of admin (popstate), the admin
  // store may still hold a stale category. Without this guard that stale value
  // would keep the mobile layout in "content" mode and hide the sidebar on the
  // page we backed into.
  const adminHasMainContent = sidebarView === 'admin' && (adminSession || adminCategory === 'users' || adminCategory === 'rooms' || adminCategory === 'stats')
  // Settings: only show content when a category is explicitly selected (on mobile, let user choose from sidebar first)
  const settingsHasContent = sidebarView === 'settings' && !!settingsCategory
  // A hydrating activation counts as main-pane content: the active id lands only
  // once the cache read resolves, so without this the mobile single-pane swap
  // waits on IndexedDB and the tap on a conversation/room row looks dead. The same
  // flag drives the neutral surface in the render cascade below, so the pane that
  // opens is the one that holds it.
  // Scoped to the tab that OWNS the pending store: a chat read in flight says
  // nothing about the rooms list, and counting it anywhere else would blank a
  // sidebar the user just asked for (Rooms/Contacts/Search), or hand the screen
  // to a category-less Settings/Admin view they never selected.
  // Matching a store flag against sidebarView relies on the shared synchronous
  // router policy; see config/routerTransitions for the ordering contract.
  const roomLanding = useRoomStore(selectedRoomJid)
  // Reopening the same room keeps its thread interactive while the cache read finishes.
  const roomActivationHoldsMainPane = sidebarView === 'rooms' && roomActivationPending &&
    (!activeRoomJid || roomLanding !== activeRoomJid)
  const activationHoldsMainPane =
    (sidebarView === 'messages' && chatActivationPending) || roomActivationHoldsMainPane
  const switchingChat = sidebarView === 'messages' && !!openingChatId && !!activeConversationId &&
    openingChatId !== activeConversationId && !activeRoomJid
  const switchingRoom = roomActivationHoldsMainPane && !!roomLanding && !!activeRoomJid
  const retainingThread = useRetainedThread(!previewJid && (switchingChat || switchingRoom))
  const hasActiveContent = !!(activeConversationId || activeRoomJid || selectedContact || adminHasMainContent || settingsHasContent || searchPreviewResult || previewJid || activationHoldsMainPane)

  // Toggle shortcut help overlay
  const toggleShortcutHelp = () => {
    modalToggle('shortcutHelp')
  }

  // Toggle command palette (Cmd-K opens and closes)
  const toggleCommandPalette = () => {
    modalToggle('commandPalette')
  }

  // Handle sidebar view changes - delegates to useViewNavigation hook
  // Per-tab memory and side effects now handled by the hook
  const handleSidebarViewChange = (newView: SidebarView, targetJid?: string, options?: { listRoot?: boolean }) => {
    // Clear selected contact when switching views
    setSelectedContactJid(null)

    // Navigate using the hook (handles per-tab memory and mark-as-read)
    navigateToView(newView, targetJid, options)

    // When switching to a non-admin view, close the admin panel
    if (newView !== 'admin') {
      clearAdminSession()
      setAdminCategory(null)
    }
  }

  // AppBar and memoized sidebar rows need the latest committed navigation actions without changing callback identity.
  const sidebarNavigation = useRef({ handleSidebarViewChange, navigateToView })
  useLayoutEffect(() => { sidebarNavigation.current = { handleSidebarViewChange, navigateToView } })
  const openPinned = useCallback((view: 'messages' | 'rooms', jid: string) => {
    sidebarNavigation.current.handleSidebarViewChange(view, jid)
  }, [])
  const selectInSidebar = useCallback((view: SidebarView, jid?: string, options?: { listRoot?: boolean }) => {
    // A row selection must leave the Admin category intact for Forward navigation.
    if (view === 'messages' && jid) sidebarNavigation.current.navigateToView('messages', jid)
    else sidebarNavigation.current.handleSidebarViewChange(view, jid, options)
  }, [])
  const openPinnedByIndex = (index: number) => {
    const pin = pinnedStore.getState().pins[index]
    if (pin) openPinned(pin.kind === 'room' ? 'rooms' : 'messages', pin.jid)
  }

  // Handle creating quick chat from keyboard shortcut
  const handleCreateQuickChat = () => {
    navigateToRooms()
    modalOpen('quickChat')
  }

  // Handle adding contact from command palette
  const handleAddContact = () => {
    navigateToContacts()
    modalOpen('addContact')
  }

  // Global keyboard shortcuts with escape hierarchy
  // Handle toggling presence menu from keyboard shortcut
  const handleTogglePresenceMenu = () => {
    modalToggle('presenceMenu')
  }

  // Handle fully quitting desktop app (Linux/Windows)
  const handleQuitApp = () => {
    const platform = navigator.platform.toLowerCase()
    const isWindowsOrLinux = platform.includes('win') || platform.includes('linux')
    if (!isWindowsOrLinux) return

    const requestQuit = async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        await invoke('exit_app')
      } catch {
        // Not in Tauri environment, ignore
      }
    }

    void requestQuit()
  }

  // The app Back button and the iOS swipe pop when the entry below is the parent this entry recorded
  // at its push; otherwise the caller replaces with its list. Android system Back bypasses this and
  // walks the WebView history, which agrees because every phone push records and prepares its parent.
  const popToParent = () => {
    if (!canPopToParent(routerLocation.state, historyIndex())) return false
    void routerNavigate(-1)
    return true
  }

  // Handler for closing contact profile (used by keyboard shortcuts and back button)
  const handleContactBack = () => {
    setSelectedContactJid(null)
    if (popToParent()) return
    navigateToContacts(undefined, { replace: true })
  }

  // Handle mobile back from the admin overview (the top of the admin stack).
  // Leave admin entirely and return to the home screen. Navigating back to
  // /admin here would be re-trapped by the "admin home" layout effect below,
  // which re-selects the stats overview whenever we sit on /admin with no
  // category — so the user could never step out of the dashboard.
  const handleAdminBack = () => {
    clearAdminSession()
    setAdminCategory(null)
    if (bottomNav) handleMoreBack()
    else navigateToMessages(undefined, { replace: true })
  }

  const handleMoreBack = () => {
    setSelectedContactJid(null)
    if (popToParent()) return
    navigateToMore({ replace: true })
  }

  // Handle mobile back from settings view - go back to settings sidebar (no category selected)
  const handleSettingsBack = () => {
    if (popToParent()) return
    navigateToSettings(undefined, { replace: true })
  }
  // An encryption method screen sits one level deeper: back goes to the Encryption overview.
  const handleEncryptionMethodBack = () => {
    if (popToParent()) return
    navigateToSettings('encryption', { replace: true })
  }

  const { markReadToNewest: markChatRead } = useChatActions()
  const { markReadToNewest: markRoomRead } = useRoomActions()

  // Spec §3 step 3 (lowest Escape priority): nothing else consumed Escape — mark the
  // active conversation/room read and jump to the present (same action as the
  // ⌘/Ctrl+↓ shortcut and the scroll-to-bottom FAB, reached via the active list
  // registry so ChatLayout doesn't need to thread a ref through ChatView/RoomView).
  //
  // activeRoomJid/activeConversationId persist across other views (tab memory), so
  // they alone don't mean RoomView/ChatView is on screen — mirror the same guards
  // the render switch below uses (sidebarView === 'settings' / previewJid take
  // priority over the active room/conversation) so Escape doesn't mark a
  // backgrounded conversation read while Settings or a stranger-request preview
  // is what's actually displayed.
  const isConversationViewDisplayed = sidebarView !== 'settings' && !previewJid && !activationHoldsMainPane
  // Alt+P pins or unpins the conversation on screen: the room, else the chat, when a conversation view is displayed.
  const appBarShown = useAppBarShown()
  const togglePinOfDisplayedConversation = () => {
    // Reselecting the visible room can start another cache read. Its pin
    // still targets the displayed room, unlike a switch to a different JID.
    const refreshingDisplayedRoom = sidebarView === 'rooms' && !previewJid &&
      !!activeRoomJid && roomLanding === activeRoomJid
    if (!isConversationViewDisplayed && !refreshingDisplayedRoom) return
    if (activeRoomJid) toggleConversationPin(activeRoomJid, 'room')
    else if (activeConversationId) toggleConversationPin(activeConversationId, 'chat')
  }
  const onConversationEscape = useCallback((): boolean => {
    if (!isConversationViewDisplayed) return false
    if (activeRoomJid) {
      markRoomRead(activeRoomJid)
    } else if (activeConversationId) {
      markChatRead(activeConversationId)
    } else {
      return false // no conversation displayed — let Escape fall through
    }
    getActiveMessageListController()?.scrollToBottom()
    // Even when already read/at bottom: a no-op Escape must not bubble into
    // surprise behavior (e.g. blurring the composer).
    return true
  }, [isConversationViewDisplayed, activeRoomJid, activeConversationId, markRoomRead, markChatRead])

  // A popped conversation stays active until the router lands on its parent. Clearing it first would
  // end the iOS swipe preview and show the route's own list for a frame before the source list.
  // A landed route that names a conversation or room activates it itself, so that selection is kept.
  const clearAfterPop = useRef<'chat' | 'room' | null>(null)
  useEffect(() => {
    const pending = clearAfterPop.current
    if (!pending) return
    clearAfterPop.current = null
    const names = pending === 'chat' ? '/messages/' : '/rooms/'
    if (routerLocation.pathname.startsWith(names)) return
    if (pending === 'chat') void activateConversation(null)
    else void activateRoom(null)
  }, [routerLocation.key, routerLocation.pathname, activateConversation, activateRoom])

  const handleChatBack = () => {
    hasAutoSelectedRef.current = true
    if (popToParent()) { clearAfterPop.current = 'chat'; return }
    void activateConversation(null)
    navigateToMessages(undefined, { replace: true })
  }

  const handleRoomBack = () => {
    hasAutoSelectedRoomRef.current = true
    if (popToParent()) { clearAfterPop.current = 'room'; return }
    void activateRoom(null)
    navigateToRooms(undefined, { replace: true })
  }

  // More exists only on a phone; widening shows Chats instead.
  useEffect(() => {
    if (sidebarView === 'more' && !bottomNav) navigateToMessages(undefined, { replace: true })
  }, [sidebarView, bottomNav, navigateToMessages])

  const focusListAfterClose = useRef<'messages' | 'rooms' | null>(null)
  const closeConversation = () => {
    if (previewJid || (sidebarView !== 'messages' && sidebarView !== 'rooms')) return
    if (document.activeElement?.closest('[data-xmpp-console]')) return
    const pane = mobileMainRef.current
    if (pane?.querySelector('[data-block-conversation-close]')) return

    const selected = sidebarView === 'messages'
      ? activeConversationId || chatActivationPending || activeJid
      : activeRoomJid || roomActivationPending || activeJid
    if (!selected) return

    if (pane?.contains(document.activeElement)) focusListAfterClose.current = sidebarView
    if (sidebarView === 'messages') handleChatBack()
    else handleRoomBack()
  }

  useLayoutEffect(() => {
    const view = focusListAfterClose.current
    if (!view) return
    if (view === sidebarView && (hasActiveContent || activeJid)) return
    focusListAfterClose.current = null
    // In a narrow window the list is hidden until the detail unmounts.
    if (view === sidebarView && document.activeElement === document.body) {
      sidebarListRef.current?.focus({ preventScroll: true })
    }
  }, [sidebarView, hasActiveContent, activeJid])

  const shortcuts = useKeyboardShortcuts({
    onToggleShortcutHelp: toggleShortcutHelp,
    // The web app leaves Ctrl+1-9 to the browser's tabs.
    onOpenPinned: platform().shell === 'desktop' ? openPinnedByIndex : undefined,
    onTogglePin: appBarShown ? togglePinOfDisplayedConversation : undefined,
    onCloseConversation: closeConversation,
    onToggleConsole: toggleConsole,
    onOpenSettings: () => handleSidebarViewChange('settings'),
    onQuitApp: handleQuitApp,
    onCreateQuickChat: handleCreateQuickChat,
    onOpenCommandPalette: toggleCommandPalette,
    onOpenPresenceMenu: handleTogglePresenceMenu,
    sidebarView,
    onSidebarViewChange: handleSidebarViewChange,
    // Explicit keyboard opens leave unread messages and Admin history intact.
    onOpenConversation: (view, jid) => navigateToView(view, jid, { preserveUnread: true }),
    onFindOnPage: () => {
      if (activationHoldsMainPane) return
      const handle = findOnPageRef.current
      if (handle?.isOpen) {
        handle.close()
      } else {
        handle?.open()
      }
    },
    onFindNext: () => { if (!activationHoldsMainPane) findOnPageRef.current?.goToNext() },
    onFindPrev: () => { if (!activationHoldsMainPane) findOnPageRef.current?.goToPrev() },
    // Modals (command palette, shortcut help, presence menu, quick chat) are handled
    // inside handleEscape via the modalStore — only the non-modal escape targets are
    // passed here, so ChatLayout doesn't subscribe to modal state for Escape.
    escapeHierarchy: {
      isConsoleOpen: consoleOpen,
      onCloseConsole: toggleConsole,
      isContactProfileOpen: selectedContact !== null,
      onCloseContactProfile: handleContactBack,
      onConversationEscape,
    },
  })

  // Identity of what the main pane shows: a crash there clears once the user moves elsewhere.
  const mainViewKey = [
    sidebarView, settingsCategory, previewJid, activeRoomJid, activeConversationId,
    selectedContact?.jid, adminCategory, searchPreviewResult ? 'search' : null,
  ].join('|')
  // The slide-over list closes when what the main pane shows changes within a view (a row, a
  // dialog's new chat, a notification, another search result), but stays open when the rail only
  // switches the view. A rail switch restores the remembered conversation or room asynchronously,
  // so a pending activation counts as its target already landing.
  const chatLanding = useChatStore(selectedDirectChatId)
  const slideKey = [
    settingsCategory, previewJid, roomLanding, chatLanding, selectedContact?.jid, adminCategory, searchPreviewResult?.indexId,
  ].join('|')
  const slideSeen = useRef({ view: sidebarView, key: slideKey })
  useEffect(() => {
    const seen = slideSeen.current
    slideSeen.current = { view: sidebarView, key: slideKey }
    if (seen.view === sidebarView && seen.key !== slideKey) setSlideListOpen(false)
  }, [sidebarView, slideKey])
  // A list docked beside an empty main pane is not the modal list the rail opened.
  useEffect(() => {
    if (!hasActiveContent) setSlideListOpen(false)
  }, [hasActiveContent])
  const mainViewBack = sidebarView === 'settings' ? handleSettingsBack
    : previewJid ? () => setPreviewJid(null)
    : activeRoomJid ? handleRoomBack
    : (activeConversationId || openingChatId) ? handleChatBack
    : selectedContact ? handleContactBack
    : sidebarView === 'admin' ? handleAdminBack
    : searchPreviewResult ? () => searchStore.getState().setPreviewResult(null)
    : undefined

  // An encryption method screen covers the Encryption overview, which stays mounted underneath so
  // the edge swipe reveals it instead of the settings list. Derived from the route alone, never the
  // window width, so a resize cannot change which pane owns back mid-gesture.
  const mobileEncryptionMethod = sidebarView === 'settings' && settingsCategory === 'encryption'
    && resolveEncryptionSubPage(settingsSubPage) !== null
  const methodPane = useIosPaneNavigation(
    methodPaneRef,
    mobileEncryptionMethod,
    handleEncryptionMethodBack,
    settingsSubPage,
    { shown: mobileEncryptionMethod, animated: true },
  )

  const mainPane = useIosPaneNavigation(
    mobileMainRef,
    (sidebarView === 'messages' && !!(activeConversationId || openingChatId)) ||
      (sidebarView === 'rooms' && !!activeRoomJid && !showRoomOccupants) ||
      (settingsHasContent && !mobileEncryptionMethod),
    sidebarView === 'settings' ? handleSettingsBack : sidebarView === 'rooms' ? handleRoomBack : handleChatBack,
    sidebarView === 'settings' ? settingsCategory : sidebarView === 'messages' ? openingChatId ?? activeConversationId : activeRoomJid || activeConversationId,
    {
      shown: hasActiveContent,
      animated: (sidebarView === 'messages' && (!!activeConversationId || chatActivationPending)) ||
        (sidebarView === 'rooms' && (!!activeRoomJid || roomActivationPending)) ||
        settingsHasContent,
    },
    () => {
      // With the phone keyboard docked, the first app Back or iOS swipe only dismisses it. Android's
      // system Back dismisses it natively and never reaches this.
      if ((sidebarView === 'messages' || sidebarView === 'rooms') && !previewJid && platform().shell === 'mobile'
        && document.documentElement.dataset.keyboardDocked === 'true') {
        ;(document.activeElement as HTMLElement | null)?.blur()
        return true
      }
      // A pending chat can change its pane during an exit animation.
      if (sidebarView !== 'messages' || previewJid || !chatStore.getState().activationPending) return false
      handleChatBack()
      return true
    },
  )
  const previewBack = mainPane.preview
  // An edge swipe off a conversation opened from Search or Saved reveals that list, not Chats or Rooms.
  const backIntent = (routerLocation.state as { back?: { key: string; list?: 'search' | 'saved' } } | null)?.back
  const previewBackList = backIntent?.list && canPopToParent(routerLocation.state, historyIndex()) ? { list: backIntent.list, key: backIntent.key } : undefined
  // The list shows over the conversation while chosen; with no conversation open it stays docked.
  const slideListModal = paneMode === 'slide-over' && hasActiveContent && slideListOpen
  const slideListShown = paneMode === 'slide-over' && (slideListModal || !hasActiveContent)
  // On a small screen the member list covers the room, which stays mounted underneath so the
  // same edge swipe reveals it.
  const mobileOccupants = !!activeRoomJid && showRoomOccupants && occupantsCoverRoom()
  const occupantsPane = useIosPaneNavigation(
    occupantPaneRef,
    mobileOccupants,
    () => setShowRoomOccupants(false),
    activeRoomJid,
    { shown: mobileOccupants, animated: true },
  )
  const previewOccupantsBack = occupantsPane.preview

  const handleSearchInConversation = (conversationId: string) => {
    searchStore.getState().setSearchScope(conversationId)
    navigateToSearch()
  }

  const draftResumeDescriptionId = useId()
  const draftResumeTarget = useRef<DraftResumeTarget | null>(null)
  const [pendingDraftResume, setPendingDraftResume] = useState<{
    target: DraftResumeTarget; view: 'messages' | 'rooms'; jid: string;
    fromView: SidebarView; fromJid: string | null
  } | null>(null)
  const focusAfterDraftResume = useRef<{ target: DraftResumeTarget; view: SidebarView; jid: string | null } | null>(null)
  const registerDraftResume: RegisterDraftResume = useCallback(target => {
    draftResumeTarget.current = target
    setPendingDraftResume(current => current && current.target !== target ? null : current)
    return () => {
      if (draftResumeTarget.current === target) {
        draftResumeTarget.current = null
        setPendingDraftResume(current => current?.target === target ? null : current)
      }
    }
  }, [])
  const handleResumeDraft = (view: 'messages' | 'rooms', jid: string) => {
    const target = draftResumeTarget.current
    if (target && target.id === jid && target.kind === (view === 'messages' ? 'chat' : 'room')) {
      if (canResumeDraftRequest(target, target)) setPendingDraftResume({ target, view, jid, fromView: urlSidebarView, fromJid: activeJid })
      return
    }
    handleSidebarViewChange(view, jid)
  }
  const cancelDraftResume = () => {
    if (pendingDraftResume) focusAfterDraftResume.current = { target: pendingDraftResume.target, view: pendingDraftResume.fromView, jid: pendingDraftResume.fromJid }
    setPendingDraftResume(null)
  }
  const confirmDraftResume = () => {
    const request = pendingDraftResume
    setPendingDraftResume(null)
    if (!request || !canResumeDraftRequest(request.target, draftResumeTarget.current)) return
    if (!request.target.resume()) return
    focusAfterDraftResume.current = { target: request.target, view: request.view, jid: request.jid }
    handleSidebarViewChange(request.view, request.jid)
  }
  useEffect(() => {
    if (pendingDraftResume || !focusAfterDraftResume.current) return
    const wanted = focusAfterDraftResume.current
    focusAfterDraftResume.current = null
    if (document.querySelector('[data-modal="true"]')) return
    const active = wanted.target.kind === 'chat' ? chatStore.getState().activeConversationId : roomStore.getState().activeRoomJid
    if (wanted.target.account === getStorageScopeJid() && active === wanted.target.id && urlSidebarView === wanted.view && activeJid === wanted.jid) composerRef.current?.focus()
  }, [pendingDraftResume, urlSidebarView, activeJid])

  // Open the Saved tab narrowed to one conversation. The main pane keeps that conversation open.
  const handleShowSavedInConversation = (conversationId: string) => {
    useSavedScopeStore.getState().setScope(conversationId)
    navigateToSaved()
  }
  // The narrowing and the message shown in the central pane end with the Saved tab.
  useEffect(() => {
    if (sidebarView === 'saved') return
    // A message opened from Saved shows that entry's own narrowing while Back can pop to it, so the
    // swipe preview and the list Back lands on show the same messages.
    useSavedScopeStore.getState().setScope(previewBackList?.list === 'saved' ? savedScopeFor(previewBackList.key) ?? null : null)
    useSavedSelectionStore.getState().select(null)
  }, [sidebarView, previewBackList?.list, previewBackList?.key])
  // On a phone each Saved entry keeps its own narrowing, and every return to it by history restores
  // that one, even when the same entry is reached again. Wide layouts keep one list and no record.
  const savedScope = useSavedScopeStore((s) => s.conversationJid)
  const inSaved = useRef(false)
  useEffect(() => {
    if (sidebarView !== 'saved' || !isCompactPhone()) { inSaved.current = false; return }
    const key = routerLocation.key
    if (!inSaved.current) {
      inSaved.current = true
      const recorded = navigationType === 'POP' ? savedScopeFor(key) : undefined
      if (recorded !== undefined && recorded !== savedScope) { useSavedScopeStore.getState().setScope(recorded); return }
    }
    noteSavedScope(key, savedScope)
  }, [sidebarView, routerLocation.key, savedScope, navigationType])

  // Handle starting a conversation from contact profile or double-click
  const handleStartConversation = (contact: Contact) => {
    const chatState = chatStore.getState()

    // Check if conversation is archived - open in messages view (archive toggle handles display)
    if (chatState.isArchived(contact.jid)) {
      handleSidebarViewChange('messages')
      void activateConversation(contact.jid)
      setActiveRoom(null)
      navigateToMessages(contact.jid, { replace: true })
      return
    }

    if (chatState.hasConversation(contact.jid)) {
      // Conversation exists - update name in case contact was renamed
      chatState.updateConversationName(contact.jid, contact.name)
    } else {
      // Create new conversation
      const conversation: Conversation = {
        id: contact.jid,
        name: contact.name,
        type: 'chat',
        unreadCount: 0,
      }
      addConversation(conversation)
    }
    // Navigate first, THEN set conversation - otherwise handleSidebarViewChange
    // will overwrite our selection with the "last conversation" restore logic
    handleSidebarViewChange('messages')
    void activateConversation(contact.jid)
    setActiveRoom(null)
    // Update URL to reflect the selected conversation (replace since tab switch already pushed/replaced)
    navigateToMessages(contact.jid, { replace: true })
    // selectedContact will be cleared by useEffect
  }

  // Handle starting a chat from a JID (e.g., from occupant panel context menu)
  const handleStartChatWithJid = (jid: string) => {
    const chatState = chatStore.getState()
    if (chatState.isArchived(jid)) {
      handleSidebarViewChange('messages')
      void activateConversation(jid)
      setActiveRoom(null)
      navigateToMessages(jid, { replace: true })
      return
    }
    if (!chatState.hasConversation(jid)) {
      const conversation: Conversation = {
        id: jid,
        name: jid,
        type: 'chat',
        unreadCount: 0,
      }
      addConversation(conversation)
    }
    handleSidebarViewChange('messages')
    void activateConversation(jid)
    setActiveRoom(null)
    navigateToMessages(jid, { replace: true })
  }

  // Message-request preview actions (read-only stranger thread in the main pane).
  const handleAcceptStrangerRequest = async () => {
    const jid = previewJid
    if (!jid) return
    setPreviewJid(null)
    await acceptStranger(jid)
    const bareJid = getBareJid(jid)
    handleSidebarViewChange('messages')
    void activateConversation(bareJid)
    setActiveRoom(null)
    navigateToMessages(bareJid, { replace: true })
  }
  const handleIgnoreStrangerRequest = () => {
    if (!previewJid) return
    const jid = previewJid
    setPreviewJid(null)
    ignoreStranger(jid)
  }
  const handleBlockStrangerRequest = async () => {
    if (!previewJid) return
    const jid = previewJid
    setPreviewJid(null)
    ignoreStranger(jid)
    await blockJid(jid)
  }

  // Close the message-request preview whenever the user navigates to a
  // conversation/room/contact or changes the sidebar view.
  useEffect(() => {
    setPreviewJid(null)
  }, [activeConversationId, activeRoomJid, selectedContactJid, sidebarView, setPreviewJid])

  // Handle showing user profile from occupant panel context menu
  const handleShowProfileFromRoom = (jid: string) => {
    setActiveConversation(null)
    setActiveRoom(null)
    // Navigate first (which clears selectedContactJid), then set JID
    handleSidebarViewChange('contacts')
    setSelectedContactJid(jid)
    navigateToContacts(jid, { replace: true })
  }

  // A request to review a contact's keys from outside the contact's own chat (the Forward dialog)
  // has no profile handler of its own: open that contact's profile, which shows Security details.
  const requestedSecurityJid = useContactSecurityRequestStore((s) => s.jid)
  const showProfileRef = useRef(handleShowProfileFromRoom)
  useEffect(() => { showProfileRef.current = handleShowProfileFromRoom })
  useEffect(() => {
    if (requestedSecurityJid && requestedSecurityJid !== selectedContactJid) showProfileRef.current(requestedSecurityJid)
  }, [requestedSecurityJid, selectedContactJid])

  // Handle adding a contact (subscription request)
  const handleAddContactFromProfile = async (jid: string) => {
    await addContact(jid)
  }

  // Handle removing a contact
  const handleRemoveContact = async (jid: string) => {
    await removeContact(jid)
    setSelectedContactJid(null)
  }

  // Handle renaming a contact
  const handleRenameContact = async (jid: string, name: string) => {
    await renameContact(jid, name)
    // selectedContact now derives from store, so it updates automatically
  }

  // Handle fetching contact nickname (PEP XEP-0172)
  const handleFetchContactNickname = async (jid: string) => {
    return fetchContactNickname(jid)
  }

  const handleFetchProfileDetails = async (jid: string) => {
    return fetchProfileDetails(jid)
  }

  // Handle admin category change from sidebar
  const handleAdminCategoryChange = (category: AdminCategory | null) => {
    // Clear any active admin session when changing category
    if (category) {
      clearAdminSession()
    }
    setAdminCategory(category)
  }

  // Admin "home": default to the server overview (stats) when entering the
  // admin panel with nothing selected. Runs before paint to avoid a flash of
  // the empty placeholder. Non-admins still see the access-denied state.
  useLayoutEffect(() => {
    if (sidebarView !== 'admin') return
    if (!adminIsAdmin || adminCategory || adminSession) return
    adminStore.getState().setActiveCategory('stats')
  }, [sidebarView, adminIsAdmin, adminCategory, adminSession])

  // Handle managing a user from roster context menu
  const handleManageUser = (jid: string) => {
    // Set up navigation to admin user management for this user
    const domain = navigateToUserAdmin(jid)
    if (domain) {
      // Clear any active admin session before navigating
      clearAdminSession()
      // Switch to admin view - navigateToView handles per-tab memory
      navigateToView('admin')
    }
  }

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className="chrome-shell flex flex-col h-full bg-fluux-bg text-fluux-text no-focus-ring"
    >
      {/* Global side-effect hooks isolated from ChatLayout re-renders */}
      <GlobalEffects />
      <ShareInbox />

      {/* Desktop window app bar — hosts macOS traffic lights + nav/search/settings.
          On the desktop app it always renders (even in a narrow window); on the
          web it renders null on mobile, where the single-pane layout owns nav. */}
      <AppBar onOpenPinned={openPinned} />

      {/* Main content area */}
      <div className={`chrome-frame flex flex-1 min-h-0 ${previewBack ? 'relative overflow-hidden' : ''}`}>
        {/* Left Sidebar - Conversations */}
        {/* Hidden on mobile when conversation or room is active, full width on mobile */}
        <div className={`${previewBack ? 'absolute inset-0 flex w-full' : adminHasMainContent && !bottomNav ? 'flex w-auto' : hasActiveContent ? 'hidden multi-pane:flex w-full' : 'flex w-full'} multi-pane:w-auto`} inert={previewBack || undefined} aria-hidden={previewBack || undefined} data-testid="sidebar-pane">
          <RegionErrorBoundary region="sidebar" variant="panel" resetKey={sidebarView}>
          <Sidebar
            mobileRailOnly={!!adminHasMainContent}
            previewList={previewBack && previewBackList ? previewBackList : undefined}
            slideOver={{ shown: slideListShown, modal: slideListModal, onChange: setSlideListOpen }}
            onSelectContact={handleSelectContact}
            onStartChat={handleStartConversation}
            onStartChatWithJid={handleStartChatWithJid}
            onManageUser={handleManageUser}
            adminCategory={adminCategory}
            onAdminCategoryChange={handleAdminCategoryChange}
            sidebarListRef={focusZoneRefs.sidebarList}
            accountRef={accountRef}
            activeContactJid={selectedContact?.jid}
            onViewChange={selectInSidebar}
            savedOpener={savedOpener}
            onMoreBack={handleMoreBack}
          />
          </RegionErrorBoundary>
        </div>

        {/* Slide-over layout: the dimmed conversation behind the open list; a tap on it closes the list */}
        {slideListModal && (
          <div
            data-testid="slide-over-backdrop"
            aria-hidden="true"
            className="fixed inset-x-0 top-0 app-drawer-bottom z-30 bg-black/40"
            onClick={() => setSlideListOpen(false)}
          />
        )}

        {/* Main Content Area */}
        {/* Hidden on mobile when no conversation/room selected */}
        <main ref={mobileMainRef} inert={slideListModal || undefined} className={`${hasActiveContent ? 'flex' : 'hidden multi-pane:flex'} ${previewBack ? 'relative z-10 shadow-[-8px_0_24px_rgba(0,0,0,0.18)]' : mobileOccupants ? 'relative' : ''} content-panel edge-top flex-1 flex-col bg-fluux-chat min-w-0 min-h-0`}>
          <RegionErrorBoundary region="main" resetKey={mainViewKey} onBack={mainViewBack}>
          {sidebarView === 'settings' ? (
            // One stable tree for every settings screen, so crossing the breakpoint or opening a
            // method screen never remounts the foreground view (its dialogs and busy state live
            // there). The pane stays outside Suspense so its swipe listeners attach on first mount.
            <div className="relative h-full">
              {mobileEncryptionMethod && (
                <div className="h-full" inert aria-hidden>
                  <Suspense fallback={<ViewLoadingFallback />}>
                    <SettingsView showOverview />
                  </Suspense>
                </div>
              )}
              <div
                ref={methodPaneRef}
                className={mobileEncryptionMethod
                  ? `absolute inset-0 z-10 bg-fluux-chat ${methodPane.preview ? 'shadow-[-8px_0_24px_rgba(0,0,0,0.18)]' : ''}`
                  : 'h-full'}
              >
                <Suspense fallback={<ViewLoadingFallback />}>
                  <SettingsView
                    onBack={() => mainPane.back(handleSettingsBack)}
                    onSubPageBack={() => methodPane.back(handleEncryptionMethodBack)}
                  />
                </Suspense>
              </div>
            </div>
          ) : previewJid ? (
            <Suspense fallback={<ViewLoadingFallback />}>
              <StrangerRequestPreviewView
                strangerJid={previewJid}
                onAccept={handleAcceptStrangerRequest}
                onIgnore={handleIgnoreStrangerRequest}
                onBlock={handleBlockStrangerRequest}
                onBack={() => setPreviewJid(null)}
              />
            </Suspense>
          ) : switchingRoom && !retainingThread ? (
            <ViewLoadingFallback roomJid={roomLanding} onBack={handleRoomBack} />
          ) : sidebarView === 'messages' && openingChatId && !retainingThread ? (
            <OpeningChatPane id={openingChatId} onBack={() => mainPane.back(handleChatBack)} />
          ) : activeRoomJid ? (
            <ThreadPane retained={retainingThread}>
              <RoomView
                onRegisterDraftResume={registerDraftResume}
                onBack={() => mainPane.back(handleRoomBack)}
                mainContentRef={focusZoneRefs.mainContent}
                composerRef={focusZoneRefs.composer}
                showOccupants={showRoomOccupants}
                onShowOccupantsChange={setShowRoomOccupants}
                onStartChat={handleStartChatWithJid}
                onShowProfile={handleShowProfileFromRoom}
                findOnPageRef={findOnPageRef}
                onSearchInConversation={handleSearchInConversation}
                onShowSavedInConversation={handleShowSavedInConversation}
                covered={mobileOccupants && !previewOccupantsBack}
                onCloseMobileOccupants={() => occupantsPane.back(() => setShowRoomOccupants(false))}
                renderMobileOccupants={mobileOccupants ? (panel) => (
                  <div ref={occupantPaneRef} className={`edge-top absolute inset-0 z-10 flex flex-col bg-fluux-chat ${previewOccupantsBack ? 'shadow-[-8px_0_24px_rgba(0,0,0,0.18)]' : ''}`}>
                    {panel}
                  </div>
                ) : undefined}
              />
            </ThreadPane>
          ) : activeConversationId ? (
            <ThreadPane retained={retainingThread}>
              <ChatView key={activeConversationId} onRegisterDraftResume={registerDraftResume} onBack={() => mainPane.back(handleChatBack)} onSwitchToMessages={(conversationId) => { if (!(isCompactPhone() && routerLocation.pathname === `/messages/${encodeURIComponent(conversationId)}`)) navigateToMessages(conversationId) }} mainContentRef={focusZoneRefs.mainContent} composerRef={focusZoneRefs.composer} findOnPageRef={findOnPageRef} onSearchInConversation={handleSearchInConversation} onShowSavedInConversation={handleShowSavedInConversation} onShowProfile={handleShowProfileFromRoom} />
            </ThreadPane>
          ) : selectedContact ? (
            <Suspense fallback={<ViewLoadingFallback />}>
              <ContactProfileView
                contact={selectedContact}
                isInRoster={isSelectedContactInRoster}
                onStartConversation={() => handleStartConversation(selectedContact)}
                onAddContact={() => handleAddContactFromProfile(selectedContact.jid)}
                onRemoveContact={() => handleRemoveContact(selectedContact.jid)}
                onRenameContact={(name) => handleRenameContact(selectedContact.jid, name)}
                onFetchNickname={handleFetchContactNickname}
                onFetchProfileDetails={handleFetchProfileDetails}
                onBack={handleContactBack}
              />
            </Suspense>
          ) : (sidebarView === 'admin' && (adminSession || adminCategory)) ? (
            <Suspense fallback={<ViewLoadingFallback />}>
              <AdminView activeCategory={adminCategory} onBack={handleAdminBack} />
            </Suspense>
          ) : sidebarView === 'admin' ? (
            <AdminEmptyState />
          ) : searchPreviewResult ? (
            <Suspense fallback={<ViewLoadingFallback />}>
              <SearchContextView onBack={() => searchStore.getState().setPreviewResult(null)} />
            </Suspense>
          ) : sidebarView === 'saved' && !isSmallViewport ? (
            // A wide window shows the selected saved message in its conversation. A small screen
            // shows the list alone, where a tap opens the conversation.
            <Suspense fallback={<ViewLoadingFallback />}>
              <SavedPane onOpen={savedOpener.open} />
            </Suspense>
          ) : activationHoldsMainPane ? (
            <ViewLoadingFallback roomJid={sidebarView === 'rooms' ? roomLanding : null} onBack={sidebarView === 'rooms' ? handleRoomBack : handleChatBack} />
          ) : (
            <EmptyState
              sidebarView={sidebarView}
              primaryAction={
                sidebarView === 'messages'
                  ? { label: t('emptyState.messages.action'), onClick: () => handleSidebarViewChange('contacts') }
                  : sidebarView === 'rooms'
                  ? { label: t('emptyState.rooms.action'), onClick: () => setShowCreateRoom(true) }
                  : undefined
              }
              onBrowseRooms={() => setShowBrowseRooms(true)}
            />
          )}
          </RegionErrorBoundary>
        </main>

        {/* Right Sidebar - Members (only for group chats) */}
        <MemberList />
      </div>

      {/* Create room modal (lifted from RoomsList for empty-state action) */}
      {showCreateRoom && <CreateRoomModal onClose={() => setShowCreateRoom(false)} />}
      {showBrowseRooms && <BrowseRoomsModal onClose={() => setShowBrowseRooms(false)} />}

      {/* XMPP Console Panel */}
      <Suspense fallback={null}>
        <XmppConsole />
      </Suspense>

      {/* ModalHost owns open-state
          subscription, so a toggle re-renders only the host, not the sidebar column. */}
      <ModalHost
        shortcuts={shortcuts}
        onSidebarViewChange={handleSidebarViewChange}
        onResumeDraft={handleResumeDraft}
        onOpenSettings={() => navigateToSettings()}
        onToggleConsole={toggleConsole}
        onToggleShortcutHelp={toggleShortcutHelp}
        onCreateQuickChat={handleCreateQuickChat}
        onAddContact={handleAddContact}
        onStartConversation={(jid) => {
          const contact = rosterStore.getState().contacts.get(jid)
          if (contact) handleStartConversation(contact)
        }}
      />

      {pendingDraftResume && (
        <ConfirmDialog
          title={t('commandPalette.confirmResumeTitle')}
          message={t(pendingDraftResume.target.mode === 'whisper' ? pendingDraftResume.target.hasAttachment ? 'commandPalette.confirmResumeWhisperFile' : 'commandPalette.confirmResumeWhisper' : 'commandPalette.confirmResumeEdit')}
          confirmLabel={t('commandPalette.confirmResumeAction')}
          descriptionId={draftResumeDescriptionId}
          panelProps={{ role: 'alertdialog', 'aria-modal': true, 'aria-label': t('commandPalette.confirmResumeTitle'), 'aria-describedby': draftResumeDescriptionId }}
          onPanelKeyDown={(event) => {
            if (event.key !== 'Escape') event.stopPropagation()
          }}
          onConfirm={confirmDraftResume}
          onCancel={cancelDraftResume}
        />
      )}

      {/* Toast Notifications */}
      <ToastContainer />
    </div>
  )
}

function EmptyState({ sidebarView, primaryAction, onBrowseRooms }: {
  sidebarView: SidebarView
  primaryAction?: { label: string; onClick: () => void }
  /** Offered beside the primary action on the first-run welcome. */
  onBrowseRooms?: () => void
}) {
  const { t } = useTranslation()
  // An account with no conversation at all, archived ones included, is new: greet it instead of
  // pointing at a sidebar that has nothing to select.
  const isFirstRun = useChatStore((s) => s.conversations.size === 0) && sidebarView === 'messages'

  if (isFirstRun) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-fluux-muted px-6 text-center" data-testid="empty-state" data-first-run="">
        <BrandMark size={64} className="mb-6" />
        <h2 className="text-2xl font-semibold font-display text-fluux-text mb-2">{t('emptyState.welcome.title')}</h2>
        <p className="max-w-sm">{t('emptyState.welcome.description')}</p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          {primaryAction && (
            <button
              type="button"
              onClick={primaryAction.onClick}
              className="inline-flex items-center gap-2 px-4 py-2 bg-fluux-brand hover:bg-fluux-brand-hover text-fluux-text-on-accent text-sm font-medium rounded-lg transition-colors"
            >
              <Plus className="size-4" />
              {primaryAction.label}
            </button>
          )}
          {onBrowseRooms && (
            <button
              type="button"
              onClick={onBrowseRooms}
              className="inline-flex items-center gap-2 px-4 py-2 border border-fluux-border hover:bg-fluux-hover text-fluux-text text-sm font-medium rounded-lg transition-colors"
            >
              <Hash className="size-4" />
              {t('rooms.browseRooms')}
            </button>
          )}
        </div>
      </div>
    )
  }

  // Icon matches the icon-rail glyph for each view, using the same lucide set
  // as the rest of the app (no hand-rolled Material SVG paths).
  const getEmptyStateContent = (): { Icon: LucideIcon; title: string; description: string; hint?: string } => {
    switch (sidebarView) {
      case 'messages':
        return {
          Icon: MessageCircle,
          title: t('emptyState.messages.title'),
          description: t('emptyState.messages.description'),
        }
      case 'rooms':
        return {
          Icon: Hash,
          title: t('emptyState.rooms.title'),
          description: t('emptyState.rooms.description'),
        }
      case 'contacts':
        return {
          Icon: Users,
          title: t('emptyState.directory.title'),
          description: t('emptyState.directory.description'),
          hint: t('emptyState.directory.hint'),
        }
      case 'admin':
        return {
          Icon: Server,
          title: t('emptyState.admin.title'),
          description: t('emptyState.admin.description'),
        }
      case 'search':
        return {
          Icon: Search,
          title: t('emptyState.search.title'),
          description: t('emptyState.search.description'),
        }
      case 'settings':
        // Settings view always has content, this shouldn't be reached
        return {
          Icon: Settings,
          title: t('settings.title'),
          description: '',
        }
      default:
        return {
          Icon: MessageCircle,
          title: t('emptyState.messages.title'),
          description: t('emptyState.messages.description'),
        }
    }
  }

  const { Icon, title, description, hint } = getEmptyStateContent()

  return (
    <div className="flex-1 flex flex-col items-center justify-center text-fluux-muted px-6 text-center" data-testid="empty-state">
      <div className="size-24 rounded-full bg-fluux-brand/10 border border-fluux-brand/30 flex items-center justify-center mb-5">
        <Icon className="size-11 text-fluux-brand" />
      </div>
      <h2 className="text-2xl font-semibold font-display text-fluux-text mb-2">{title}</h2>
      <p className="max-w-sm">{description}</p>
      {hint && <p className="max-w-sm mt-2 text-sm opacity-80">{hint}</p>}
      {primaryAction && (
        <button
          type="button"
          onClick={primaryAction.onClick}
          className="mt-5 inline-flex items-center gap-2 px-4 py-2 bg-fluux-brand hover:bg-fluux-brand-hover text-fluux-text-on-accent text-sm font-medium rounded-lg transition-colors"
        >
          <Plus className="size-4" />
          {primaryAction.label}
        </button>
      )}
    </div>
  )
}

/**
 * Admin empty state with header - shown when admin tab is selected but no category is chosen.
 * Has the same header structure as AdminView for consistency.
 * Shows a "no access" message if user is not an admin.
 */
function AdminEmptyState() {
  const { t } = useTranslation()
  const isAdmin = useAdminStore((s) => s.isAdmin)

  return (
    <div className="flex-1 flex flex-col bg-fluux-sidebar">
      {/* Header - no close button on root admin screen */}
      <div className="flex items-center px-4 py-3 border-b border-fluux-bg">
        <div className="flex items-center gap-2">
          <Server className="size-5 text-fluux-muted" />
          <h2 className="type-view-title text-fluux-text">{t('admin.title')}</h2>
        </div>
      </div>

      {/* Content - show access denied or select command prompt */}
      <div className="flex-1 flex flex-col items-center justify-center text-fluux-muted p-4">
        {isAdmin ? (
          <>
            <div className="size-20 rounded-full bg-fluux-brand/10 border border-fluux-brand/30 flex items-center justify-center mb-4">
              <Server className="size-9 text-fluux-brand" />
            </div>
            <p>{t('admin.selectCommand')}</p>
          </>
        ) : (
          <>
            <div className="size-20 rounded-full bg-fluux-brand/10 border border-fluux-brand/30 flex items-center justify-center mb-4">
              <ShieldOff className="size-9 text-fluux-brand" />
            </div>
            <p className="font-medium text-fluux-text mb-1">{t('admin.noAccess.title')}</p>
            <p className="text-center max-w-md">{t('admin.noAccess.description')}</p>
          </>
        )}
      </div>
    </div>
  )
}
