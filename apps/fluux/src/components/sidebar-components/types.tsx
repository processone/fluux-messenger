import { createContext, useContext, type RefObject, type ReactNode } from 'react'
import type { Contact } from '@fluux/sdk'
import { useLastActivity } from '@fluux/sdk/react'
import { getTranslatedStatusText } from '@/utils/statusText'
import { getTranslatedShowText } from '@/utils/presence'

export type SidebarView = 'messages' | 'rooms' | 'contacts' | 'admin' | 'settings' | 'search' | 'saved' | 'more'

// Context to share sidebarListRef with child components for focus zone scoping
export const SidebarZoneContext = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined)

export function useSidebarZone() {
  return useContext(SidebarZoneContext)
}

/**
 * Generate rich tooltip content for contact's connected devices.
 * Returns a ReactNode with proper formatting for the Tooltip component.
 */
export function ContactDevicesTooltip({
  contact,
  t,
  forceOffline = false,
}: {
  contact: Contact
  t: (key: string) => string
  forceOffline?: boolean
}): ReactNode {
  const hasDevices = contact.resources && contact.resources.size > 0

  return (
    <div className="space-y-1">
      <div className="font-medium">{contact.name}</div>
      <div className="text-fluux-muted text-xs">{contact.jid}</div>
      {hasDevices && (
        <div className="pt-1 border-t border-fluux-border mt-1 space-y-0.5">
          {Array.from(contact.resources!.entries()).map(([resource, presence]) => {
            const clientName = presence.client || resource || t('contacts.unknown')
            const status = getTranslatedShowText(presence.show, t, forceOffline)
            return (
              <div key={resource} className="text-xs whitespace-nowrap">
                <span className="text-fluux-text">{clientName}:</span>{' '}
                <span className="text-fluux-muted">{status}</span>
              </div>
            )
          })}
        </div>
      )}
      {!hasDevices && (
        <div className="text-xs text-fluux-muted">
          {forceOffline ? t('presence.offline') : getTranslatedStatusText(contact, t)}
        </div>
      )}
    </div>
  )
}

/**
 * Tooltip content wrapper that lazily queries Last Activity (XEP-0012)
 * for offline roster contacts. Only mounts when the tooltip becomes visible
 * (Tooltip renders content in a conditional portal), so the query is
 * naturally deferred until hover.
 */
export function ContactTooltipContent({
  contact,
  t,
  forceOffline = false,
}: {
  contact: Contact
  t: (key: string) => string
  forceOffline?: boolean
}): ReactNode {
  useLastActivity(
    !forceOffline && contact.presence === 'offline' ? contact.jid : null
  )

  return <ContactDevicesTooltip contact={contact} t={t} forceOffline={forceOffline} />
}

// Sidebar sizing constants
export const SIDEBAR_MIN_WIDTH = 200
export const SIDEBAR_MAX_WIDTH = 400
export const SIDEBAR_DEFAULT_WIDTH = 288 // 18rem = 288px (matches md:w-72)
export const SIDEBAR_WIDTH_KEY = 'sidebar-width'

/**
 * Shared class for sidebar header icon buttons and OverflowMenu triggers.
 * Layout + hover background only — callers append the text color (muted, or
 * brand when a toggle is active) so there is no conflicting `text-*` class.
 */
export const SIDEBAR_HEADER_ICON_BTN =
  'p-2 rounded-lg hover:bg-fluux-hover transition-colors min-w-[44px] min-h-[44px] flex items-center justify-center'

// URL paths for each sidebar view
export const VIEW_PATHS: Record<SidebarView, string> = {
  messages: '/messages',
  rooms: '/rooms',
  contacts: '/contacts',
  admin: '/admin',
  settings: '/settings/appearance', // Default to appearance category
  search: '/search',
  saved: '/saved',
  more: '/more',
}
