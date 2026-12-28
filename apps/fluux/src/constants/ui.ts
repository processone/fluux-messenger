/**
 * UI Constants
 *
 * Shared UI-related constants used across components.
 */

import type { PresenceStatus } from '@fluux/sdk'

/** Maximum rows per searchable suggestion group; filter before applying this limit. */
export const MAX_SUGGESTIONS = 50

export const REPORT_ISSUE_URL = 'https://github.com/processone/fluux-messenger/issues'

/** Public, unauthenticated pages Google Play and the in-app link share; GitHub renders the repository's Markdown policy. */
export const PRIVACY_POLICY_URL = 'https://github.com/processone/fluux-messenger/blob/main/docs/PRIVACY.md'
export const PRIVACY_POLICY_URL_FR = 'https://github.com/processone/fluux-messenger/blob/main/docs/PRIVACY.fr.md'

export const DRAFT_SAVE_DELAY_MS = 300

/**
 * Shared colour and shape classes for presence indicators.
 */
export const PRESENCE_COLORS: Record<PresenceStatus, string> = {
  online: 'bg-fluux-green',
  away: 'bg-fluux-presence-away presence-away',
  dnd: 'presence-dnd',
  offline: 'bg-fluux-gray',
}

/**
 * Presence indicator color used when the app itself is offline.
 * Distinct from contact-level offline gray.
 */
export const APP_OFFLINE_PRESENCE_COLOR = 'bg-slate-500'
