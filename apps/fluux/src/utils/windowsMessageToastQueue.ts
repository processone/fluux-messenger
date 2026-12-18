import { chatStore, connectionStore, getBareJid, isNotificationMessageUnread, roomStore } from '@fluux/sdk'
import { messageRowId } from '@/components/conversation/messageRowIdentity'
import { checkWindowsForeground, usesWindowsForeground } from './windowsForeground'

export type WindowsMessageToastKind = 'conversation' | 'room'
type Kind = 'chat' | 'room'
export type WindowsToastReadProof = 'group' | 'resident'
type LiveEdgeReadListener = (kind: Kind, id: string, proof: WindowsToastReadProof) => void
const liveEdgeReadListeners = new Set<LiveEdgeReadListener>()
const deferredReads = new Map<Kind, { id: string; rowId: string; stillAtReadEdge: () => boolean; jid: string | null }>()

function historyCoversTail(kind: Kind, id: string): boolean {
  // A cached tail can render at the bottom before this session loads a newer retained toast's row.
  const history = kind === 'chat' ? chatStore.getState().getMAMQueryState(id) : roomStore.getState().getRoomMAMQueryState(id)
  return history.isCaughtUpToLive && !history.isLoading && !history.coverageBottomUnproven
}

function retryCoveredRead(kind: Kind): void {
  const pending = deferredReads.get(kind)
  if (!pending || !historyCoversTail(kind, pending.id)) return
  deferredReads.delete(kind)
  void checkWindowsForeground().then(inFront => {
    if (!inFront || !liveEdgeReadListeners.size || connectionStore.getState().jid !== pending.jid) return
    reportWindowsLiveEdgeRead(kind, pending.id, pending.rowId, pending.stillAtReadEdge)
  })
}

export function subscribeWindowsLiveEdgeReads(onRead: LiveEdgeReadListener): () => void {
  if (!usesWindowsForeground()) return () => {}
  liveEdgeReadListeners.add(onRead)
  const stopChat = chatStore.subscribe((state, previous) => {
    if (state.mamQueryStates !== previous.mamQueryStates) retryCoveredRead('chat')
  })
  const stopRoom = roomStore.subscribe((state, previous) => {
    if (state.mamQueryStates !== previous.mamQueryStates) retryCoveredRead('room')
  })
  return () => {
    stopChat()
    stopRoom()
    liveEdgeReadListeners.delete(onRead)
    if (!liveEdgeReadListeners.size) deferredReads.clear()
  }
}

/** Called after the existing foreground-verified row read, never from geometry alone. */
export function reportWindowsLiveEdgeRead(kind: Kind, id: string, rowId: string, stillAtReadEdge: () => boolean): void {
  if (!usesWindowsForeground() || !liveEdgeReadListeners.size || !stillAtReadEdge()) return
  const chats = chatStore.getState()
  const rooms = roomStore.getState()
  const state = kind === 'chat' ? chats : rooms
  const activeId = kind === 'chat' ? chats.activeConversationId : rooms.activeRoomJid
  if (activeId !== id || state.activationPending || state.windowAtLiveEdge.get(id) === false) return
  const newest = state.messages.get(id)?.at(-1)
  const entity = kind === 'chat' ? chats.conversations.get(id) : rooms.rooms.get(id)
  if (!entity || (entity.unreadCount ?? 0) !== 0 || !newest || messageRowId(newest) !== rowId ||
      isNotificationMessageUnread(newest, entity.readPointer) ||
      (entity.lastMessage && isNotificationMessageUnread(entity.lastMessage, entity.readPointer))) return
  if (!historyCoversTail(kind, id)) {
    deferredReads.set(kind, { id, rowId, stillAtReadEdge, jid: connectionStore.getState().jid })
    for (const listener of liveEdgeReadListeners) listener(kind, id, 'resident')
    return
  }
  deferredReads.delete(kind)
  for (const listener of liveEdgeReadListeners) listener(kind, id, 'group')
}

export function newWindowsToastTag(): string {
  // Twelve random bytes fit the sixteen-character WinRT tag limit without padding.
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12))))
    .replaceAll('+', '-').replaceAll('/', '_')
}

type Group = { posts: Set<Promise<unknown>>; clear?: Promise<unknown> }
const groups = new Map<string, Group>()

export function queueWindowsMessageToast<T>(
  account: string, kind: WindowsMessageToastKind, target: string, operation: 'post' | 'clear', submit: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([account, kind, getBareJid(target)])
  const group: Group = groups.get(key) ?? { posts: new Set() }
  groups.set(key, group)
  // Distinct tags let posts proceed without waiting on each other's foreground replies.
  // A clear is the barrier: only raw IPC completion protects either side from reordering.
  const before = group.clear ? [group.clear] : []
  if (operation === 'clear') before.push(...group.posts)
  const next = Promise.allSettled(before).then(submit)
  if (operation === 'clear') group.clear = next
  else group.posts.add(next)
  const release = () => {
    group.posts.delete(next)
    if (group.clear === next) group.clear = undefined
    if (!group.posts.size && !group.clear) groups.delete(key)
  }
  void next.then(release, release)
  return next
}
