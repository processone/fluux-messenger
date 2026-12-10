import { getLastSeenInfo, type Contact, type PresenceStatus } from '@fluux/sdk'

// Use simplified type for translation function to avoid complex i18next type issues
 
type TranslateFn = any

// Duration thresholds (in ms)
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY
const MONTH = 30 * DAY
const YEAR = 365 * DAY

/**
 * Format a duration to a translated human-readable string
 */
function formatDuration(ms: number, t: TranslateFn): string {
  if (ms < MINUTE) return t('presence.justNow')
  if (ms < HOUR) return t('presence.minutesAgo', { count: Math.floor(ms / MINUTE) })
  if (ms < DAY) return t('presence.hoursAgo', { count: Math.floor(ms / HOUR) })
  if (ms < 2 * DAY) return t('presence.yesterday')
  if (ms < WEEK) return t('presence.daysAgo', { count: Math.floor(ms / DAY) })
  if (ms < MONTH) return t('presence.weeksAgo', { count: Math.floor(ms / WEEK) })
  if (ms < YEAR) return t('presence.monthsAgo', { count: Math.floor(ms / MONTH) })
  return t('presence.yearsAgo', { count: Math.floor(ms / YEAR) })
}

/**
 * Format idle duration to a translated string
 */
function formatIdleDuration(ms: number, t: TranslateFn): string {
  if (ms < HOUR) return t('presence.idleMinutes', { count: Math.floor(ms / MINUTE) })
  if (ms < DAY) return t('presence.idleHours', { count: Math.floor(ms / HOUR) })
  return t('presence.idleDays', { count: Math.floor(ms / DAY) })
}

/**
 * Get translated presence label
 */
function getPresenceLabel(presence: PresenceStatus, t: TranslateFn): string {
  switch (presence) {
    case 'online': return t('presence.online')
    case 'away': return t('presence.away')
    case 'dnd': return t('presence.dnd')
    case 'offline': return t('presence.offline')
    default: return t('presence.offline')
  }
}

/**
 * Get translated combined status text for a contact
 */
export function getTranslatedStatusText(contact: Contact, t: TranslateFn): string {
  const { isActive, idleDuration, lastSeenDuration } = getLastSeenInfo(contact)

  if (contact.presence === 'offline') {
    return lastSeenDuration === undefined
      ? t('presence.offline')
      : t('presence.lastSeen', { time: formatDuration(lastSeenDuration, t) })
  }

  const presenceLabel = getPresenceLabel(contact.presence, t)
  if (isActive || idleDuration === undefined) return presenceLabel

  return `${presenceLabel} · ${formatIdleDuration(idleDuration, t)}`
}
