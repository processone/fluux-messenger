import { chatStore, getBareJid, isNotificationMessageUnread, roomStore } from '@fluux/sdk'
import { messageRowId } from '@/components/conversation/messageRowIdentity'
import { usesWindowsForeground } from './windowsForeground'

export type WindowsMessageToastKind = 'conversation' | 'room'
type LiveEdgeReadListener = (kind: 'chat' | 'room', id: string) => void
const liveEdgeReadListeners = new Set<LiveEdgeReadListener>()

export function subscribeWindowsLiveEdgeReads(onRead: LiveEdgeReadListener): () => void {
  liveEdgeReadListeners.add(onRead)
  return () => { liveEdgeReadListeners.delete(onRead) }
}

/** Called after the existing foreground-verified row read, never from geometry alone. */
export function reportWindowsLiveEdgeRead(kind: 'chat' | 'room', id: string, rowId: string, atBottom: boolean): void {
  if (!atBottom || !usesWindowsForeground()) return
  const chats = chatStore.getState()
  const rooms = roomStore.getState()
  const state = kind === 'chat' ? chats : rooms
  const activeId = kind === 'chat' ? chats.activeConversationId : rooms.activeRoomJid
  if (activeId !== id || state.activationPending || state.windowAtLiveEdge.get(id) === false) return
  // A cached tail can render at the bottom before this session loads a newer retained toast's row.
  const history = kind === 'chat' ? chats.getMAMQueryState(id) : rooms.getRoomMAMQueryState(id)
  if (!history.isCaughtUpToLive || history.isLoading || history.coverageBottomUnproven) return
  const newest = state.messages.get(id)?.at(-1)
  const entity = kind === 'chat' ? chats.conversations.get(id) : rooms.rooms.get(id)
  if (!entity || (entity.unreadCount ?? 0) !== 0 || !newest || messageRowId(newest) !== rowId ||
      isNotificationMessageUnread(newest, entity.readPointer) ||
      (entity.lastMessage && isNotificationMessageUnread(entity.lastMessage, entity.readPointer))) return
  for (const listener of liveEdgeReadListeners) listener(kind, id)
}

const tails = new Map<string, Promise<unknown>>()

export function queueWindowsMessageToast<T>(
  account: string, kind: WindowsMessageToastKind, target: string, submit: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([account, kind, getBareJid(target)])
  const previous = tails.get(key)
  const next = previous ? previous.then(submit, submit) : Promise.resolve().then(submit)
  tails.set(key, next)
  const release = () => { if (tails.get(key) === next) tails.delete(key) }
  // The UI's foreground deadline may expire before IPC finishes. Only the real
  // completion can release the next operation for this group.
  void next.then(release, release)
  return next
}
