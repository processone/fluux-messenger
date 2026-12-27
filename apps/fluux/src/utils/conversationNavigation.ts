interface Activation {
  activationPending: boolean
  activationTarget: string | null
}

// The outgoing list can still be mounted while the URL and sidebar already
// point to the next destination. Once loading finishes the active ID wins.
export function selectedDirectChatId(state: Activation & { activeConversationId: string | null }) {
  return state.activationPending ? state.activationTarget : state.activeConversationId
}

export function selectedRoomJid(state: Activation & { activeRoomJid: string | null }) {
  return state.activationPending ? state.activationTarget : state.activeRoomJid
}

// Only plain item selections can reuse an in-flight open. Message links must
// always reach the SDK, even when they point to the same conversation.
export function isOpeningDestination(state: Activation, jid?: string) {
  return !!jid && state.activationPending && state.activationTarget === jid
}
