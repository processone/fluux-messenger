import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { chatStore, isMessageFromIgnoredUser, isReplyToIgnoredUser, connectionStore, roomStore, rosterStore, checkForMention, isNotificationMessageUnread, shouldNotifyConversation, shouldNotifyRoom, resolveNotifyLevel, resolveNotificationMessage, usePresence, useConnectionStatus, getBareJid, getLocalPart, subscribeSettledReads, isMessageRow, messageRowRef } from '@fluux/sdk'
import type { Conversation, Message, MessageRowRef, Room, RoomMessage } from '@fluux/sdk'
import { messageRowReceipt } from '@/components/conversation/messageRowIdentity'
import { ignoreStore } from '@fluux/sdk/stores'
import { addPluginListener, invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { onAction } from '@tauri-apps/plugin-notification'
import { isMobileTauri } from '@/utils/tauriPlatform'
import { useNotificationEvents } from './useNotificationEvents'
import { useNavigateToTarget } from './useNavigateToTarget'
import {
  useNotificationPermission,
  getNotificationPermissionGranted,
} from './useNotificationPermission'
import { getNotificationAvatarUrl } from '@/utils/notificationAvatar'
import { buildLocalMessageNotification, systemMessageNotificationTitle, communicationMetadata, type LocalMessageNotification } from '@/utils/localMessageNotification'
import { notificationDebug } from '@/utils/notificationDebug'
import { showWebNotification } from '@/utils/webNotification'
import { webTag } from '@/utils/notificationNavigation'
import { routeNotificationTarget } from '@/utils/notificationRouting'
import { pushTapTarget } from '@/utils/pushTapTarget'
import { useArrivalJumpStore } from '@/stores/arrivalJumpStore'
import { announcedByPush } from './useNativePush'
import { dismissNotification } from '@/utils/dismissNotification'
import { postPluginNotification } from '@/utils/postPluginNotification'
import { currentAccountId, postNativeDesktopNotification, postWindowsMessageAlert } from '@/utils/nativeNotification'
import { createNotificationCoalescer } from './notificationCoalescer'
import { requestAttention } from '@/utils/attention'
import { useToastStore, type RoomBanner } from '@/stores/toastStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { iosHaptic } from '@/platform/ios/haptics'
import { platform } from '@/platform'
import { FOREGROUND_DEADLINE_MS, usesWindowsForeground, withForegroundDeadline } from '@/utils/windowsForeground'
import { newWindowsToastTag, queueWindowsMessageToast, subscribeWindowsLiveEdgeReads, type WindowsMessageToastKind, type WindowsToastReadProof } from '@/utils/windowsMessageToastQueue'

/** Duration of the post-reconnect window during which offline-delivery
 *  notifications are coalesced to one per conversation. */
const CATCHUP_WINDOW_MS = 3000

/** How long the in-app banner for a message in another conversation stays up. */
const IN_APP_BANNER_MS = 5000

type NotificationTapTarget = {
  navType?: string
  navTarget?: string
  messageId?: string
  accountId?: string
}

/**
 * Hook to show system notifications for new messages and room mentions.
 * - Requests permission on mount (after login)
 * - Shows notification for messages in non-active conversations
 * - Shows notification for mentions in MUC rooms
 * - Clicking notification focuses the conversation/room and switches view
 * - Desktop: native platform backends route clicks through 'notification-activated'
 * - Android: the notification plugin retains the latest tap until consumed
 * - iOS: the push plugin retains both local and remote taps
 * - Falls back to web Notification API for non-Tauri environments
 */
export function useDesktopNotifications(): void {
  const {
    navigateToConversation,
    navigateToRoom,
    navigateToContactRequests,
    navigateToRoomInvitations,
  } = useNavigateToTarget()
  useNotificationPermission()
  const { presenceStatus } = usePresence()
  const { t, i18n } = useTranslation()

  // Refs for stable access in async callbacks (useNavigateToTarget uses refs internally)
  const navigateToConversationRef = useRef(navigateToConversation)
  const navigateToRoomRef = useRef(navigateToRoom)
  const navigateToContactRequestsRef = useRef(navigateToContactRequests)
  const navigateToRoomInvitationsRef = useRef(navigateToRoomInvitations)
  const presenceStatusRef = useRef(presenceStatus)

  const accountGenerationRef = useRef(0)
  const windowsReadVersionsRef = useRef(new Map<string, number>())
  const windowsPosts = useRef(new Map<string, { key: string; row: MessageRowRef; from: string; receipt: string | undefined }>())
  const { status } = useConnectionStatus()
  const drainAndroidLaunchTap = useRef<(() => void) | null>(null)
  const prevStatusRef = useRef(status)
  const windowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const coalescerRef = useRef(
    createNotificationCoalescer<LocalMessageNotification>(),
  )
  const showNotifRef = useRef<(target: LocalMessageNotification, arrival?: number, stopAfterBanner?: boolean) => Promise<boolean>>(
    () => Promise.resolve(false),
  )
  const hideBannerRef = useRef<() => void>(() => {})

  useEffect(() => {
    const accountGeneration = accountGenerationRef
    let account = currentAccountId()
    const clearAccount = (accountId: string | null) => {
      if (accountId && platform().shell === 'desktop') {
        void invoke('clear_communication_account', { accountId }).catch(() => {})
      }
    }
    const unsubscribe = connectionStore.subscribe?.(state => {
      const next = state.jid ? getBareJid(state.jid) : null
      if (next === account) return
      clearAccount(account)
      accountGeneration.current++
      windowsReadVersionsRef.current.clear()
      windowsPosts.current.clear()
      account = next
      if (windowTimerRef.current) clearTimeout(windowTimerRef.current)
      windowTimerRef.current = null
      coalescerRef.current.drop()
      hideBannerRef.current()
    })
    return () => {
      unsubscribe?.()
      hideBannerRef.current()
      accountGeneration.current++
      clearAccount(account)
    }
  }, [])

  useEffect(() => {
    navigateToConversationRef.current = navigateToConversation
    navigateToRoomRef.current = navigateToRoom
    navigateToContactRequestsRef.current = navigateToContactRequests
    navigateToRoomInvitationsRef.current = navigateToRoomInvitations
  }, [navigateToConversation, navigateToRoom, navigateToContactRequests, navigateToRoomInvitations])

  useEffect(() => {
    presenceStatusRef.current = presenceStatus
  }, [presenceStatus])

  // Handle notification clicks.
  //
  // Desktop: a native Rust backend emits "notification-activated" and stashes
  // a target until this listener is ready. Android keeps the tap in the
  // notification plugin; iOS retains userInfo through the push plugin below.
  // Web routes clicks in sw.ts and is untouched here.
  useEffect(() => {
    if (!platform().notificationsManagedByOS) return

    const route = (payload: unknown) => {
      const p = (payload ?? {}) as NotificationTapTarget
      const currentAccount = connectionStore.getState().jid
      if (
        p.accountId
        && currentAccount
        && getBareJid(currentAccount) !== getBareJid(p.accountId)
      ) {
        console.warn('[Notifications] Ignoring activation for a different account')
        return
      }
      routeNotificationTarget(p.navType, p.navTarget, {
        navigateToConversation: navigateToConversationRef.current,
        navigateToRoom: navigateToRoomRef.current,
        navigateToContactRequests: navigateToContactRequestsRef.current,
        navigateToRoomInvitations: navigateToRoomInvitationsRef.current,
      }, p.messageId)
    }

    const desktop = platform().shell === 'desktop'
    let cancelled = false
    let unlisten: (() => void) | undefined

    // Desktop: Tauri event + cold-start drain. Register the listener, tell the
    // native side it's ready, THEN drain any target stashed before readiness
    // (cold start: the delegate fires before this effect mounts).
    if (desktop) {
      void listen('notification-activated', (e) => route(e.payload)).then((un) => {
        if (cancelled) {
          un()
          return
        }
        unlisten = un
        void invoke('set_notification_listener_ready', { ready: true })
          .then(() => invoke('take_pending_notification_target'))
          .then((target) => {
            if (!cancelled && target) route(target)
          })
          .catch((error) => {
            console.warn('[Notifications] Failed to initialize native click routing:', error)
          })
      })
    } else if (platform().os === 'android') {
      let drain = Promise.resolve()
      const takeTap = (launch: boolean) => {
        const account = currentAccountId()
        const generation = accountGenerationRef.current
        const stillCurrent = () => !cancelled && account !== null && currentAccountId() === account
          && accountGenerationRef.current === generation
        // Serialize reads so a later tap cannot be routed before an earlier reply.
        drain = drain.then(async () => {
          if (!stillCurrent() || (launch && connectionStore.getState().status !== 'online')) return
          const target = await invoke<NotificationTapTarget | null>('plugin:notification|take_pending_tap')
          if (!stillCurrent() || !target) return
          if (launch && target.navType === 'conversation' && target.accountId === account && target.navTarget) {
            const id = target.navTarget
            const chat = chatStore.getState()
            if (!chat.hasConversation(id)) {
              // A notification and its message can survive before the first chat's metadata is saved.
              const [lastMessage] = await chat.loadMessagesFromCache(id, { peek: true, limit: 1 })
              if (!stillCurrent()) return
              if (!chat.hasConversation(id)) {
                const contact = rosterStore.getState().getContact(id)
                if (!lastMessage && !contact) return
                chat.addConversation({ id, name: contact?.name || getLocalPart(id), type: 'chat',
                  unreadCount: 0, lastMessage, historyFloor: lastMessage?.timestamp })
              }
            }
          }
          route(target)
        }).catch((error) => console.warn('[Notifications] Failed to read Android notification tap:', error))
      }
      const enableLaunchDrain = () => {
        if (cancelled) return
        drainAndroidLaunchTap.current = () => takeTap(true)
        drainAndroidLaunchTap.current()
      }
      // Register first so a tap during setup is either signalled or picked up by the launch drain.
      void onAction(() => takeTap(false)).then((listener) => {
        if (cancelled) void listener.unregister()
        else {
          unlisten = () => { void listener.unregister() }
          enableLaunchDrain()
        }
      }).catch((error) => {
        console.warn('[Notifications] Android action listener unavailable:', error)
        enableLaunchDrain()
      })
    }

    // iOS: retain the raw userInfo of both local and remote taps until taken,
    // including a tap that arrives before this hook mounts.
    let unlistenPushTap: (() => void) | undefined
    if (platform().usesNativePush) {
      const takePushTap = () => {
        void invoke<{ payload?: Record<string, unknown> | null }>('plugin:push|take_pending_tap')
          .then(({ payload }) => {
            if (cancelled) return
            // The notification plugin stores local navigation in userInfo, not
            // in its iOS actionPerformed envelope. Local messages already have
            // a messageId; only remote taps need an arrival jump after catch-up.
            if (payload?.__EXTRA__) {
              route(payload.__EXTRA__)
              return
            }
            const target = pushTapTarget(payload, (jid) => roomStore.getState().getRoom(jid) !== undefined)
            if (!target) return
            // The pushed message is fetched after the conversation opens.
            useArrivalJumpStore.getState().request(target.navTarget)
            route(target)
          })
          .catch((error) => console.warn('[Notifications] Failed to read the tapped push notification:', error))
      }
      void addPluginListener('push', 'tap', takePushTap)
        .then((listener) => {
          if (cancelled) void listener.unregister()
          else {
            unlistenPushTap = () => { void listener.unregister() }
            // Register before draining so a tap during setup cannot be missed.
            takePushTap()
          }
        })
        .catch((error) => {
          console.warn('[Notifications] Push tap listener unavailable:', error)
          // A retained tap can still be read if live event registration fails.
          if (!cancelled) takePushTap()
        })
    }

    return () => {
      cancelled = true
      drainAndroidLaunchTap.current = null
      if (desktop) void invoke('set_notification_listener_ready', { ready: false }).catch(() => {})
      unlisten?.()
      unlistenPushTap?.()
    }
  }, [])

  useEffect(() => {
    if (status === 'online') drainAndroidLaunchTap.current?.()
  }, [status])

  const windowsForeground = usesWindowsForeground()
  const readVersionKey = (kind: WindowsMessageToastKind, target: string) => `${kind}:${getBareJid(target)}`
  const resolveTarget = async (target: LocalMessageNotification): Promise<(LocalMessageNotification & { sourceRow: Message | RoomMessage }) | undefined> => {
    const message = await resolveNotificationMessage(target.message)
    if (!message || (!target.message.isRetracted && message.isRetracted)) return undefined
    const windowVisible = !windowsForeground && connectionStore.getState().windowVisible
    if (target.kind === 'chat' && message.type === 'chat') {
      const state = chatStore.getState()
      const entity = state.conversations.get(target.entity.id)
      if (!entity || announcedByPush(message) || !isNotificationMessageUnread(message, entity.readPointer) ||
        !shouldNotifyConversation(message, { isActive: entity.id === state.activeConversationId, windowVisible, unreadCount: entity.unreadCount, readPointer: entity.readPointer })) return undefined
      return { kind: 'chat', entity, message, sourceRow: message }
    }
    if (target.kind === 'room' && message.type === 'groupchat') {
      const state = roomStore.getState()
      const entity = state.rooms.get(target.entity.jid)
      if (!entity?.joined || !isNotificationMessageUnread(message, entity.readPointer)) return undefined
      const ignored = ignoreStore.getState().getIgnoredForRoom(entity.jid)
      if (isMessageFromIgnoredUser(ignored, message, entity.nickToJidCache) ||
        isReplyToIgnoredUser(ignored, message.replyTo, entity.nickToJidCache)) return undefined
      const isMention = message.isMentionAll || checkForMention(message.body, entity.nickname) || /@all\b/i.test(message.body)
      const current = { ...message, isMention }
      if (!shouldNotifyRoom(current, { isActive: entity.jid === state.activeRoomJid, windowVisible }, resolveNotifyLevel(entity)).shouldNotify) return undefined
      return { kind: 'room', entity, message: current, sourceRow: message }
    }
    return undefined
  }

  // Only one in-app banner at a time; a newer message replaces it.
  const bannerRef = useRef<{ toastId: string; navType: string; navTarget: string } | null>(null)
  const arrivalSeqRef = useRef(0)
  const bannerSeqRef = useRef(0)
  const hideBanner = (navType?: string, navTarget?: string) => {
    const banner = bannerRef.current
    if (!banner || (navTarget && (banner.navType !== navType || banner.navTarget !== navTarget))) return
    bannerRef.current = null
    useToastStore.getState().removeToast(banner.toastId)
  }
  const isDnd = () => presenceStatusRef.current === 'dnd'

  // With Fluux in front, its own banner replaces the system one. It is in-app, so it needs
  // neither notification permission nor an avatar file, and an older arrival never replaces a newer one.
  const showInAppBanner = (
    { title, body, navType, navTarget, messageId, isSummary }: NonNullable<ReturnType<typeof buildLocalMessageNotification>>,
    arrival: number,
    accountId: string | null,
    target: LocalMessageNotification,
  ) => {
    if (!useSettingsStore.getState().inAppBannerEnabled || arrival < bannerSeqRef.current) return
    bannerSeqRef.current = arrival
    hideBanner()
    // The WebView draws its own blob or data picture, so the banner needs no prepared file.
    const roomBanner: RoomBanner | undefined = target.kind === 'room'
      ? { roomJid: target.entity.jid, roomName: target.entity.name, avatarUrl: target.entity.avatar, body,
        ...(isSummary ? { kind: 'summary' } : { kind: 'message', sender: target.message.nick }) }
      : undefined
    const toastId = useToastStore.getState().addToast('info', `${title}: ${body}`, IN_APP_BANNER_MS, () => {
      if (currentAccountId() !== accountId) return
      if (navType === 'conversation') navigateToConversationRef.current(navTarget, messageId)
      else navigateToRoomRef.current(navTarget, messageId)
    }, roomBanner)
    bannerRef.current = { toastId, navType, navTarget }
    iosHaptic('selection')
  }

  /** A foreground catch-up burst keeps looking until it finds an eligible banner. */
  const showMessageNotification = async (
    original: LocalMessageNotification, arrival = ++arrivalSeqRef.current, stopAfterBanner = false,
  ): Promise<boolean> => {
    const accountId = currentAccountId()
    const generation = accountGenerationRef.current
    const desktop = platform().notificationsManagedByOS
    const windowsKind = original.kind === 'chat' ? 'conversation' : 'room'
    const windowsAddress = original.kind === 'chat' ? original.entity.id : original.entity.jid
    const key = windowsForeground ? readVersionKey(windowsKind, windowsAddress) : ''
    const readVersion = windowsReadVersionsRef.current.get(key)
    const currentWindowsArrival = () => currentAccountId() === accountId && accountGenerationRef.current === generation &&
      windowsReadVersionsRef.current.get(key) === readVersion && !isDnd()
    let target = await resolveTarget(original)
    if (!target) return false
    if (isDnd() || currentAccountId() !== accountId || accountGenerationRef.current !== generation) return true
    if (windowsForeground) {
      const permission = getNotificationPermissionGranted()
      const avatar = target.kind === 'chat' ? rosterStore.getState().getContact(target.entity.id) : target.entity
      const avatarUrl = permission
        ? await withForegroundDeadline(getNotificationAvatarUrl(avatar?.avatar, avatar?.avatarHash))
        : undefined
      if (!accountId || !currentWindowsArrival()) return false
      const bannerBefore = bannerSeqRef.current
      let fellBack = false
      const showForegroundBanner = async () => {
        const latest = await resolveTarget(original)
        if (!latest || (fellBack && bannerSeqRef.current !== bannerBefore)) return false
        if (!currentWindowsArrival()) return true
        if (latest.kind === 'chat' ? chatStore.getState().activeConversationId === latest.entity.id : roomStore.getState().activeRoomJid === latest.entity.jid) return false
        const current = buildLocalMessageNotification(latest, t, i18n?.language ?? 'en', false)
        if (!current) return false
        showInAppBanner(current, arrival, accountId, latest)
        return true
      }
      const inFront = await new Promise<boolean | undefined | null>(reply => {
        // Catch-up can try a different target while this group's OS operations stay ordered.
        const queueWait = stopAfterBanner ? setTimeout(() => { fellBack = true; reply(null) }, FOREGROUND_DEADLINE_MS) : undefined
        const finish = (result: boolean | undefined | null) => { clearTimeout(queueWait); reply(result) }
        void queueWindowsMessageToast(accountId, windowsKind, windowsAddress, 'post', async () => {
          const latest = await resolveTarget(original)
          if (!latest || !currentWindowsArrival()) { finish(null); return }
          const entity = latest.kind === 'chat' ? chatStore.getState().conversations.get(latest.entity.id)
            : roomStore.getState().rooms.get(latest.entity.jid)
          if (!entity || !isNotificationMessageUnread(latest.message, entity.readPointer)) { finish(null); return }
          const notification = buildLocalMessageNotification(latest, t, i18n?.language ?? 'en', false)
          if (!notification) { finish(null); return }
          const { title, body, navType, navTarget, messageId } = notification
          clearTimeout(queueWait)
          const tag = getNotificationPermissionGranted() ? newWindowsToastTag() : undefined
          if (tag) {
            const posts = windowsPosts.current
            // Eviction only loses eligibility for exact removal; nothing is persisted.
            if (posts.size >= 256) posts.delete(posts.keys().next().value!)
            const row = latest.sourceRow
            posts.set(tag, { key, row: messageRowRef(row), from: row.from, receipt: messageRowReceipt(row) })
          }
          const posting = postWindowsMessageAlert(tag ? {
            title, body, navType, navTarget, messageId, accountId,
            avatarPath: avatarUrl?.startsWith('file://') ? avatarUrl.slice('file://'.length) : null,
          } : null, tag)
          void withForegroundDeadline(posting).then(inFront => {
            if (fellBack && inFront) void showForegroundBanner()
            finish(inFront)
          })
          if (await posting === true && tag) windowsPosts.current.delete(tag)
        }).catch(() => finish(undefined))
      })
      if (inFront === null) return false
      if (inFront) return showForegroundBanner()
      return !stopAfterBanner
    }
    let notification = buildLocalMessageNotification(target, t, i18n?.language ?? 'en', !desktop)
    if (!notification) return false
    requestAttention()
    if (connectionStore.getState().windowVisible) {
      showInAppBanner(notification, arrival, accountId, target)
      return true
    }
    if (!getNotificationPermissionGranted()) {
      notificationDebug.desktopNotification({ title: notification.title, body: '(permission not granted)',
        ...(target.kind === 'chat' ? { conversationId: target.entity.id } : { roomJid: target.entity.jid }) })
      return true
    }
    const avatar = target.kind === 'chat'
      ? rosterStore.getState().getContact(target.entity.id)
      : target.entity
    const avatarUrl = await getNotificationAvatarUrl(avatar?.avatar, avatar?.avatarHash)
    const mobile = desktop && await isMobileTauri()
    // Avatar/platform work may outlive a decrypt repair, edit, read or account change.
    target = await resolveTarget(original)
    if (!target) return false
    if (isDnd() || currentAccountId() !== accountId || accountGenerationRef.current !== generation) return true
    notification = buildLocalMessageNotification(target, t, i18n?.language ?? 'en', !desktop)
    if (!notification) return false
    // Fluux may come to the front during the avatar or platform work, including the waits inside
    // the posting helpers, so each of them asks once more at final submission.
    // Late callbacks revalidate the session and the current target and text before any banner or haptic.
    const frontNow = async () => {
      if (!connectionStore.getState().windowVisible) return false
      const latest = await resolveTarget(original)
      if (isDnd() || currentAccountId() !== accountId || accountGenerationRef.current !== generation) return true
      const current = latest && buildLocalMessageNotification(latest, t, i18n?.language ?? 'en', !desktop)
      if (!connectionStore.getState().windowVisible) return false
      if (current) showInAppBanner(current, arrival, accountId, latest)
      return true
    }
    if (connectionStore.getState().windowVisible) {
      showInAppBanner(notification, arrival, accountId, target)
      return true
    }
    if (!getNotificationPermissionGranted()) return true
    const { title, body, navType, navTarget, messageId, count } = notification
    notificationDebug.desktopNotification({ title, body: '(message preview)',
      ...(target.kind === 'chat' ? { conversationId: navTarget } : { roomJid: navTarget }) })
    if (desktop) {
      if (!mobile) {
        const communication = communicationMetadata(target)
        const systemTitle = systemMessageNotificationTitle(target, title, platform().os)
        await postNativeDesktopNotification({ title: systemTitle, body, navType, navTarget, messageId, accountId,
          avatarPath: avatarUrl?.startsWith('file://') ? avatarUrl.replace(/^file:\/\//, '') : null,
          communication }, async () => {
          const latest = await resolveTarget(original)
          if (!latest || isDnd() || currentAccountId() !== accountId || accountGenerationRef.current !== generation || !getNotificationPermissionGranted()) return false
          if (await frontNow()) return false
          // Keep the prepared count: unread growth remains eligible, not a content edit.
          const current = buildLocalMessageNotification(latest, t, i18n?.language ?? 'en', false, count)
          const latestCommunication = communicationMetadata(latest)
          if (!current || !communication || !latestCommunication || current.body !== body ||
            current.navType !== navType || current.navTarget !== navTarget || current.messageId !== messageId) return false
          // F5/R2: names can refresh and recipients stay as donated; message/sender identity must still match.
          const identity = (metadata: NonNullable<typeof communication>) => Object.fromEntries(
            Object.entries(metadata).filter(([key]) => !['senderName', 'roomName', 'participants', 'participantIds'].includes(key)))
          if (JSON.stringify(identity(latestCommunication)) !== JSON.stringify(identity(communication))) return false
          if (latestCommunication.senderName !== communication.senderName || latestCommunication.roomName !== communication.roomName) {
            return { title: systemMessageNotificationTitle(latest, current.title, platform().os), senderName: latestCommunication.senderName,
              ...(latestCommunication.roomName !== undefined ? { roomName: latestCommunication.roomName } : {}) }
          }
          return true
        }, frontNow)
      } else {
        await postPluginNotification({ title: systemMessageNotificationTitle(target, title, platform().os), body,
          attachments: avatarUrl ? [{ id: 'avatar', url: avatarUrl }] : undefined,
          extra: { navType, navTarget, messageId, accountId } }, messageRowRef(target.message), frontNow)
      }
    } else {
      await showWebNotification(title, { body, icon: avatarUrl || './icon-512.png', tag: webTag(navType, navTarget),
        onClick: () => navType === 'conversation' ? navigateToConversation(navTarget) : navigateToRoom(navTarget),
      }, { from: navTarget, type: navType, count }, frontNow)
    }
    return true
  }

  const showConversationNotification = (conv: Conversation, message: Message) =>
    showMessageNotification({ kind: 'chat', entity: conv, message })

  // While Fluux is in front a room arrival waits for the reconnect window like a chat does.
  const showRoomNotification = (room: Room, message: RoomMessage) => {
    const target: LocalMessageNotification = { kind: 'room', entity: room, message }
    if (coalescerRef.current.isOpen() && connectionStore.getState().windowVisible) {
      coalescerRef.current.add(`room:${room.jid}`, target)
      return
    }
    return showMessageNotification(target)
  }

  // Keep a ref to the latest dispatcher so the window-close timer is never stale.
  useEffect(() => {
    showNotifRef.current = showMessageNotification
    hideBannerRef.current = () => hideBanner()
  })

  // Open a catch-up window on each transition INTO 'online' from a non-online
  // status. This covers every path that carries a real reconnect backlog:
  // fresh connect (login), socket-died/SM-resume, and long-sleep reconnect —
  // all of which transit 'reconnecting' first. It intentionally does NOT cover
  // the verify-pass short-sleep path (connected → verifying → connected), where
  // the connection never dropped: the state machine maps 'verifying' to 'online'
  // (status never leaves 'online'), no online/resumed event fires, and there is
  // no backlog flush — messages arrive live. Coalescing that path would require
  // a wake-triggered window that delays every live notification after each
  // unlock, which is not worth it for a typically-empty trickle. See the design
  // doc's Non-goals.
  // Buffer per-conversation during the window; flush one notification per
  // conversation when it closes. Drop the buffer if the connection leaves
  // 'online' before flushing.
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = status
    const coalescer = coalescerRef.current

    if (status === 'online' && prev !== 'online') {
      coalescer.open()
      if (windowTimerRef.current) clearTimeout(windowTimerRef.current)
      windowTimerRef.current = setTimeout(() => {
        windowTimerRef.current = null
        const entries = coalescer.flush().map(({ value }) => value)
        // In front there is one banner, so only the newest arrival gets one (and its haptic).
        if ((windowsForeground || connectionStore.getState().windowVisible) && entries.length > 1) {
          // Newest first; the first one still eligible gets the banner.
          // Arrival numbers follow message order, so a fallback never outranks a later live banner.
          entries.sort((a, b) => b.message.timestamp.getTime() - a.message.timestamp.getTime())
          const numbered = entries.map(target => ({ target, arrival: 0 })).reverse()
          for (const item of numbered) item.arrival = ++arrivalSeqRef.current
          void (async () => {
            for (const { target, arrival } of numbered.reverse()) {
              if (await showNotifRef.current(target, arrival, windowsForeground)) return
            }
          })()
          return
        }
        for (const target of entries) void showNotifRef.current(target)
      }, CATCHUP_WINDOW_MS)
    }

    if (status !== 'online' && prev === 'online') {
      if (windowTimerRef.current) {
        clearTimeout(windowTimerRef.current)
        windowTimerRef.current = null
      }
      coalescer.drop()
    }
  }, [status, windowsForeground])

  // Drop any pending buffer on unmount.
  useEffect(
    () => () => {
      if (windowTimerRef.current) clearTimeout(windowTimerRef.current)
      coalescerRef.current.drop()
    },
    [],
  )

  // Route conversation notifications through the coalescer while the window is open.
  const handleConversationMessage = async (conv: Conversation, message: Message) => {
    if (announcedByPush(message)) return
    const coalescer = coalescerRef.current
    if (coalescer.isOpen()) {
      coalescer.add(conv.id, { kind: 'chat', entity: conv, message })
      return
    }
    await showConversationNotification(conv, message)
  }

  const dismissAfterRead = (kind: WindowsMessageToastKind, target: string, proof?: WindowsToastReadProof) => {
    if (!usesWindowsForeground()) {
      void dismissNotification(kind, target, { read: true })
      return
    }
    // Leaving a scrolled-up view can reset the badge without advancing the read pointer.
    if (!proof) return
    const accountId = currentAccountId()
    const entity = () => kind === 'conversation' ? chatStore.getState().conversations.get(target) : roomStore.getState().rooms.get(target)
    const read = entity()
    if (!accountId || !read || (read.unreadCount ?? 0) !== 0) return
    const generation = accountGenerationRef.current
    const key = readVersionKey(kind, target)
    const posts = windowsPosts.current
    const resident: readonly (Message | RoomMessage)[] | undefined = proof === 'resident'
      ? ((kind === 'conversation' ? chatStore.getState().messages.get(target) : roomStore.getState().messages.get(target)) ?? [])
      : undefined
    const submitted: string[] = []
    for (const [tag, post] of posts) {
      if (post.key !== key) continue
      if (resident) {
        // Rehydration can replace an object, and an unqualified client ID can be reused.
        const matches = resident.filter(row => post.receipt !== undefined && row.from === post.from &&
          messageRowReceipt(row) === post.receipt && isMessageRow(row, post.row))
        if (matches.length !== 1 || isNotificationMessageUnread(matches[0], read.readPointer)) continue
      }
      submitted.push(tag)
    }
    if (resident && !submitted.length) return
    const readVersion = proof === 'group' ? (windowsReadVersionsRef.current.get(key) ?? 0) + 1 : undefined
    if (readVersion !== undefined) windowsReadVersionsRef.current.set(key, readVersion)
    // Queue when the read is confirmed, even if the badge already reached zero.
    // Checking for zero again after an in-flight post would strand the older, now-read toast.
    void queueWindowsMessageToast(accountId, kind, target, 'clear', async () => {
      if (accountGenerationRef.current !== generation || currentAccountId() !== accountId || !entity() ||
          (readVersion !== undefined && windowsReadVersionsRef.current.get(key) !== readVersion)) return
      const tags = resident ? submitted.filter(tag => posts.has(tag)) : undefined
      if (tags?.length === 0) return
      await invoke('dismiss_notifications', { navType: kind, navTarget: target, accountId, ...(tags && { tags }) })
      for (const tag of submitted) posts.delete(tag)
    }).catch(() => {})
  }

  // Keep the existing banner and buffered-alert behavior for badge resets.
  const handleConversationRead = (conversationId: string, proof?: WindowsToastReadProof) => {
    coalescerRef.current.delete(conversationId)
    hideBanner('conversation', conversationId)
    dismissAfterRead('conversation', conversationId, proof)
  }

  const handleRoomRead = (roomJid: string, proof?: WindowsToastReadProof) => {
    coalescerRef.current.delete(`room:${roomJid}`)
    hideBanner('room', roomJid)
    dismissAfterRead('room', roomJid, proof)
  }

  // Archive settlement covers synced markers, even when the badge was already zero.
  useEffect(() => {
    const onRead = (kind: 'chat' | 'room', conversationId: string, proof: WindowsToastReadProof) => {
      if (kind === 'chat') handleConversationRead(conversationId, proof)
      else handleRoomRead(conversationId, proof)
    }
    const stopSettled = subscribeSettledReads(({ kind, conversationId }) => onRead(kind, conversationId, 'group'))
    const stopLiveEdge = subscribeWindowsLiveEdgeReads(onRead)
    return () => { stopSettled(); stopLiveEdge() }
  }, [])

  // Subscribe to notification events
  useNotificationEvents({
    deferForeground: windowsForeground,
    onConversationMessage: handleConversationMessage,
    onRoomMessage: showRoomNotification,
    onConversationRead: handleConversationRead,
    onRoomRead: handleRoomRead,
  })
}
