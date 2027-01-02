import { chatStore, getStorageScopeJid } from '@fluux/sdk'
import type { Message } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { platform } from '@/platform'
import { wouldSendPlaintext } from './encryptionSendPolicy'
import { isOmemoNamespace } from './omemoAvailability'

const RECENT_MESSAGES = 50

/** Conversations the user agreed to write to unencrypted, until the app reloads. */
const accepted = new Set<string>()
const acceptedKey = (account: string | null, peer: string) => JSON.stringify([account, peer])

export function acceptOmemoPlaintext(account: string | null, peer: string): void {
  accepted.add(acceptedKey(account, peer))
}

const isUnreadableOmemo = (message: Pick<Message, 'unsupportedEncryption'> | undefined): boolean =>
  !!message?.unsupportedEncryption && isOmemoNamespace(message.unsupportedEncryption.namespace)

/**
 * Whether to ask before sending: the chat holds OMEMO messages this device cannot read, and the
 * new message would go out unencrypted. Desktop has its own guard, which blocks such a send.
 * Answers at once for an open chat without such messages, so an ordinary send is not delayed.
 */
export function needsOmemoPlaintextWarning(manager: XMPPClient['e2ee'], peer: string): false | Promise<boolean> {
  if (platform().shell === 'desktop' || accepted.has(acceptedKey(getStorageScopeJid(), peer))) return false
  const { activeConversationId, conversations, messages, loadMessagesFromCache } = chatStore.getState()
  const conversation = conversations.get(peer)
  const resident = messages.get(peer) ?? []
  if (isUnreadableOmemo(conversation?.lastMessage) || resident.some(isUnreadableOmemo)) {
    return wouldSendPlaintext(manager, peer)
  }
  if (!conversation || (activeConversationId === peer && resident.length > 0)) return false
  // A chat that is not open may hold none of its history in memory, or only what just arrived.
  return loadMessagesFromCache(peer, { limit: RECENT_MESSAGES, peek: true })
    .then((cached) => cached.some(isUnreadableOmemo) && wouldSendPlaintext(manager, peer))
}
