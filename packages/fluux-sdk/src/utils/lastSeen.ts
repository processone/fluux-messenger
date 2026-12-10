import type { Contact } from '../core'

/** How recently a contact was around, as data for the application to word. */
export interface LastSeenInfo {
  /** Online, with no interaction a minute old or older */
  isActive: boolean
  /** Milliseconds since the last interaction, for an online contact that is not active */
  idleDuration?: number
  /** Milliseconds since an offline contact was last seen, when known */
  lastSeenDuration?: number
}

/**
 * Get last seen information for a contact
 */
export function getLastSeenInfo(contact: Contact): LastSeenInfo {
  const now = Date.now()

  if (contact.presence !== 'offline') {
    // No idle info means the device is in use
    if (!contact.lastInteraction) return { isActive: true }
    const idleDuration = now - contact.lastInteraction.getTime()
    return idleDuration < 60_000 ? { isActive: true } : { isActive: false, idleDuration }
  }

  if (!contact.lastSeen) return { isActive: false }
  return { isActive: false, lastSeenDuration: now - contact.lastSeen.getTime() }
}
