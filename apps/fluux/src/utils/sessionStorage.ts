import { connectionStore, getBareJid } from '@fluux/sdk'

const SESSION_KEY = 'xmpp-session'
const VIEW_STATE_KEY = 'xmpp-view-state'
const ACTIVE_SESSION_JID_KEY = 'xmpp-active-session-jid'

// Nothing reads or writes these any more. A tab that stays open across an update can still
// hold them, so every wipe removes them too.
const RETIRED_SESSION_KEYS = ['xmpp-roster', 'xmpp-server-info', 'xmpp-profile', 'xmpp-own-resources']

const SCOPED_SESSION_KEYS = [
  SESSION_KEY,
  VIEW_STATE_KEY,
  ...RETIRED_SESSION_KEYS,
]

function normalizeSessionJid(jid: string | null | undefined): string | null {
  if (!jid) return null
  const bareJid = getBareJid(jid).trim()
  return bareJid.length > 0 ? bareJid : null
}

function setActiveSessionJid(jid: string | null | undefined): string | null {
  const normalized = normalizeSessionJid(jid)
  if (normalized) {
    sessionStorage.setItem(ACTIVE_SESSION_JID_KEY, normalized)
    return normalized
  }
  sessionStorage.removeItem(ACTIVE_SESSION_JID_KEY)
  return null
}

function resolveSessionScopeJid(jid?: string | null): string | null {
  const explicit = normalizeSessionJid(jid)
  if (explicit) return explicit

  const connectedJid = normalizeSessionJid(connectionStore.getState().jid)
  if (connectedJid) return connectedJid

  return normalizeSessionJid(sessionStorage.getItem(ACTIVE_SESSION_JID_KEY))
}

function getScopedSessionKey(baseKey: string, jid?: string | null): string {
  const scopeJid = resolveSessionScopeJid(jid)
  return scopeJid ? `${baseKey}:${scopeJid}` : baseKey
}

function setScopedSessionItem(baseKey: string, value: string, jid?: string | null): void {
  sessionStorage.setItem(getScopedSessionKey(baseKey, jid), value)
}

function getScopedSessionItem(baseKey: string, jid?: string | null): string | null {
  const scopedKey = getScopedSessionKey(baseKey, jid)
  const scopedValue = sessionStorage.getItem(scopedKey)
  if (scopedValue !== null) return scopedValue

  const hasExplicitJid = normalizeSessionJid(jid) !== null
  if (hasExplicitJid || scopedKey !== baseKey) {
    return null
  }

  // Legacy fallback: read old unscoped keys only when no account scope is known.
  return sessionStorage.getItem(baseKey)
}

function clearScopedSessionItems(jid?: string | null): void {
  const scopeJid = resolveSessionScopeJid(jid)

  SCOPED_SESSION_KEYS.forEach((baseKey) => {
    if (scopeJid) {
      sessionStorage.removeItem(`${baseKey}:${scopeJid}`)
    } else {
      sessionStorage.removeItem(baseKey)
    }
    sessionStorage.removeItem(baseKey)
  })
}

function clearAllScopedSessionItems(): void {
  const keysToRemove: string[] = []
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i)
    if (!key) continue
    if (key === ACTIVE_SESSION_JID_KEY) {
      keysToRemove.push(key)
      continue
    }
    if (SCOPED_SESSION_KEYS.some((baseKey) => key === baseKey || key.startsWith(`${baseKey}:`))) {
      keysToRemove.push(key)
    }
  }
  keysToRemove.forEach((key) => sessionStorage.removeItem(key))
}

export interface SessionData {
  jid: string
  password: string
  server: string
  // Note: SM state is now managed by SDK's storage adapter
}

/**
 * View state for restoring UI on page reload.
 */
export interface ViewStateData {
  sidebarView: 'messages' | 'rooms' | 'contacts' | 'admin' | 'settings' | 'search' | 'saved'
  activeConversationId: string | null
  activeRoomJid: string | null
  selectedContactJid: string | null
  showRoomOccupants?: boolean  // Whether members sidebar is expanded in room view
  settingsCategory?: string | null  // Open Settings page (e.g. 'encryption'); absent in older saves
  settingsSubPage?: string | null  // Screen inside that page (e.g. 'omemo'); absent in older saves
}

/**
 * Saves session credentials to sessionStorage.
 * Called after successful login.
 */
export function saveSession(jid: string, password: string, server: string): void {
  const data: SessionData = { jid, password, server }
  const scopeJid = setActiveSessionJid(jid)
  setScopedSessionItem(SESSION_KEY, JSON.stringify(data), scopeJid)
}

/**
 * Puts a password the server has just accepted into this tab's saved session,
 * so a reload signs in with it instead of the old one. Does nothing when the
 * tab holds no session for that account.
 */
export function updateSessionPassword(jid: string, password: string): void {
  const stored = getScopedSessionItem(SESSION_KEY, jid)
  if (!stored) return
  try {
    const session = JSON.parse(stored) as SessionData
    if (normalizeSessionJid(session.jid) !== normalizeSessionJid(jid)) return
    setScopedSessionItem(SESSION_KEY, JSON.stringify({ ...session, password }), jid)
  } catch {
    // An unreadable session is left as it is: the reload falls back to the sign-in form.
  }
}

// Note: SM state persistence is now handled by SDK's storage adapter.
// The SDK automatically persists SM state on enable/resume and loads it on connect.

/**
 * Clears session credentials from sessionStorage.
 * Called on manual disconnect.
 */
interface ClearSessionOptions {
  allAccounts?: boolean
}

export function clearSession(options: ClearSessionOptions = {}): void {
  if (options.allAccounts) {
    clearAllScopedSessionItems()
    return
  }

  clearScopedSessionItems()
  setActiveSessionJid(null)
  // Note: Presence is now managed by XState machine with its own persistence
  // in XMPPProvider (key: 'fluux:presence-machine')
}

/**
 * Saves view state to sessionStorage.
 * Called when view state changes to restore UI on page reload.
 */
export function saveViewState(viewState: ViewStateData, jid?: string | null): void {
  setScopedSessionItem(VIEW_STATE_KEY, JSON.stringify(viewState), jid)
}

/**
 * Gets stored view state.
 * Normalizes legacy/removed view names to valid current views on read,
 * so stale sessionStorage values never surface a removed view type.
 */
export function getSavedViewState(jid?: string | null): ViewStateData | null {
  try {
    const stored = getScopedSessionItem(VIEW_STATE_KEY, jid)
    if (!stored) return null
    const parsed = JSON.parse(stored) as { sidebarView: string } & Omit<ViewStateData, 'sidebarView'>
    // Normalize removed view names to 'messages' (forward compat)
    if (parsed.sidebarView === 'archive' || parsed.sidebarView === 'events') {
      parsed.sidebarView = 'messages'
    }
    // Normalize the old 'directory' view key to its current name 'contacts'
    if (parsed.sidebarView === 'directory') {
      parsed.sidebarView = 'contacts'
    }
    return parsed as ViewStateData
  } catch {
    return null
  }
}

/**
 * Gets stored session credentials.
 */
export function getSession(jid?: string | null): SessionData | null {
  try {
    const stored = getScopedSessionItem(SESSION_KEY, jid)
    if (!stored) return null
    const parsed = JSON.parse(stored) as SessionData
    setActiveSessionJid(parsed.jid)
    return parsed
  } catch {
    return null
  }
}
