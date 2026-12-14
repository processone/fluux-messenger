import type { Element } from '@xmpp/client'
import { getBareJid } from '../jid'

export function ownAvatarKeyForSender(sender: string, accountJid: string | null): string | undefined {
  const key = getBareJid(accountJid ?? '')
  // Match the server's normalized address without changing the existing cache key.
  if (key && key.toLowerCase() === getBareJid(sender).toLowerCase()) return key
  return undefined
}

export function isExplicitlyEmptyAvatarMetadata(metadata: Element | undefined): boolean {
  return metadata?.children.every(child => typeof child === 'string' && child.trim() === '') ?? false
}
