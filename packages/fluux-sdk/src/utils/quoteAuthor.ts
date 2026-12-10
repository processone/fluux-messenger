import { getBareJid, getLocalPart, getResource } from '../core/jid'
import type { BaseMessage } from '../core/types'

/**
 * The name a reply or forward quotes a message under. The quote is sent, so it holds only what the
 * author published, never a name from your contact list: a room message's nickname, and in a
 * one-to-one chat the address of the other person, or for your own message your published nickname
 * (XEP-0172), else the local part of your address.
 */
export function quoteAuthor(
  message: Pick<BaseMessage, 'type' | 'from' | 'isOutgoing'>,
  ownNickname: string | null | undefined,
): string {
  if (message.type === 'groupchat') return getResource(message.from) || getBareJid(message.from)
  if (!message.isOutgoing) return getBareJid(message.from)
  return ownNickname || getLocalPart(message.from)
}
