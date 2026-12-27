/**
 * Shared navigation utility for switching to conversations and rooms.
 *
 * Used by:
 * - useDeepLink: when opening xmpp: URIs
 * - useDesktopNotifications, useEventsDesktopNotifications and
 *   useServiceWorkerNavigation: when clicking notifications
 *
 * Uses React Router for navigation instead of callback handlers.
 */
import { roomStore, type MessageRowRef } from '@fluux/sdk'
import { useRef, useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useChatStore, useRoomStore } from '@fluux/sdk/react'
import { dismissNotification } from '@/utils/dismissNotification'
import { isListFirst } from './usePaneMode'
import { originFor, isCompactPhone, parentState, parentIs, historyIndex, type ListSource } from '@/utils/listOrigin'

/**
 * Hook that provides navigation functions for switching to conversations and rooms.
 * Uses React Router for URL-based navigation.
 */
/** The Search or Saved list entry a conversation is opened from (phones), kept in its history entry. */
export type FromList = ListSource
export interface OpenOptions { fromList?: FromList }

export function useNavigateToTarget() {
  const navigate = useNavigate()
  const location = useLocation()
  const locationRef = useRef(location)
  // NOTE: Use direct store subscriptions instead of useChat()/useRoom() hooks.
  // Those hooks subscribe to conversations/rooms which change during MAM loading,
  // causing unnecessary re-renders. We only need the activation actions here.
  // activateConversation/activateRoom hydrate the message cache before setting
  // active, so the navigated-to view never renders empty.
  const activateConversation = useChatStore((s) => s.activateConversation)
  const activateRoom = useRoomStore((s) => s.activateRoom)

  // Use refs to avoid stale closures in async callbacks
  const navigateRef = useRef(navigate)
  const activateConversationRef = useRef(activateConversation)
  const activateRoomRef = useRef(activateRoom)

  useEffect(() => {
    navigateRef.current = navigate
    locationRef.current = location
    activateConversationRef.current = activateConversation
    activateRoomRef.current = activateRoom
  }, [navigate, location, activateConversation, activateRoom])

  // Outside a phone this is a plain push. On a phone every open records its parent, so Back pops
  // to it; no earlier entry is rewritten. From a Search or Saved list the parent is that list (its
  // own room-join continuation replaces the join entry); anything else, such as a notification or
  // deep link, first pushes the matching Chats or Rooms list, so Back lands there, and does nothing
  // when that thread is already on screen with that list directly below it. The same thread opened
  // over a Search or Saved parent gets the list pushed above it, leaving that entry as it was.
  const open = (url: string, fromList?: FromList) => {
    const here = locationRef.current
    const origin = originFor(fromList, here, url)
    if (origin) {
      void navigateRef.current(url, { replace: here.key !== origin.key, state: { back: origin } })
      return
    }
    if (!isCompactPhone()) { void navigateRef.current(url); return }
    const root = url.startsWith('/rooms') ? '/rooms' : '/messages'
    if (here.pathname === url && parentIs(here.state, historyIndex(), root)) return
    if (here.pathname !== root) void navigateRef.current(root, { state: parentState() })
    void navigateRef.current(url, { state: parentState() })
  }

  /**
   * Navigate to a 1:1 conversation.
   * Uses URL-based navigation (/messages/:jid) and sets active conversation.
   * Optionally scrolls to a specific message.
   * On Windows, the notification stays until the read is confirmed.
   */
  const navigateToConversation = (conversationId: string, messageId?: string | MessageRowRef, options?: OpenOptions) => {
    open(`/messages/${encodeURIComponent(conversationId)}`, options?.fromList)
    if (messageId) void activateConversationRef.current(conversationId, messageId)
    else void activateConversationRef.current(conversationId)
    void dismissNotification('conversation', conversationId)
  }

  /**
   * Navigate to a contact's profile.
   * Uses URL-based navigation (/contacts/:jid) and clears active conversation/room.
   */
  const navigateToContact = (jid: string) => {
    void activateConversationRef.current(null)
    void activateRoomRef.current(null)
    void navigateRef.current(`/contacts/${encodeURIComponent(jid)}`)
  }

  /**
   * Navigate to the contact list, where pending contact requests are listed.
   * Clears the active conversation/room so a narrow layout shows the list.
   */
  const navigateToContactRequests = () => {
    void activateConversationRef.current(null)
    void activateRoomRef.current(null)
    void navigateRef.current('/contacts')
  }

  /**
   * Navigate to the rooms view, where pending room invitations head the list.
   * A wide layout keeps the open room beside the list; a narrow one closes it
   * so the list is what shows.
   */
  const navigateToRoomInvitations = () => {
    const openRoom = isListFirst() ? null : roomStore.getState().activeRoomJid
    void activateConversationRef.current(null)
    if (openRoom) {
      void navigateRef.current(`/rooms/${encodeURIComponent(openRoom)}`)
      return
    }
    void activateRoomRef.current(null)
    void navigateRef.current('/rooms')
  }

  /**
   * Navigate to a MUC room.
   * Uses URL-based navigation (/rooms/:jid) and sets active room.
   * Optionally scrolls to a specific message.
   * On Windows, the notification stays until the read is confirmed.
   */
  const navigateToRoom = (roomJid: string, messageId?: string | MessageRowRef, options?: OpenOptions) => {
    open(`/rooms/${encodeURIComponent(roomJid)}`, options?.fromList)
    if (messageId) void activateRoomRef.current(roomJid, messageId)
    else void activateRoomRef.current(roomJid)
    void dismissNotification('room', roomJid)
  }

  return {
    navigateToConversation,
    navigateToContact,
    navigateToContactRequests,
    navigateToRoom,
    navigateToRoomInvitations,
  }
}
