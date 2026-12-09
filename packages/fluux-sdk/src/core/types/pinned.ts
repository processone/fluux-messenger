/** One pinned conversation shortcut: a one-to-one chat or a room, by bare JID. */
export interface PinnedConversation {
  jid: string
  kind: 'chat' | 'room'
}
