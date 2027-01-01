import { chatStore, roomStore } from '@fluux/sdk'
import type { DraftOperations } from './useConversationDraft'

// The owners are the stores the composers use, so `addDraftText` reaches an open editor.
export const chatDraftOperations: DraftOperations = {
  owner: chatStore,
  getDraft: (id) => chatStore.getState().getDraft(id),
  setDraft: (id, text) => chatStore.getState().setDraft(id, text),
  clearDraft: (id) => chatStore.getState().clearDraft(id),
}
export const roomDraftOperations: DraftOperations = {
  owner: roomStore,
  getDraft: (id) => roomStore.getState().getDraft(id),
  setDraft: (id, text) => roomStore.getState().setDraft(id, text),
  clearDraft: (id) => roomStore.getState().clearDraft(id),
}
