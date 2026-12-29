import { purgeBadgeDiagnostics } from './badgeDiagnostics'
import {
  chatStore,
  roomStore,
  connectionStore,
  rosterStore,
  eventsStore,
  consoleStore,
  adminStore,
  blockingStore,
  clearSavedLocalData,
  clearPinnedLocalData,
  clearRoomReadMarkersLocalData,
  getBareJid,
  deleteFastToken,
  clearSearchIndex,
  clearUserAgentIdentity,
} from '@fluux/sdk'
import { clearAllAvatarData } from '@fluux/sdk/cache'
import { ignoreStore } from '@fluux/sdk/stores'
import { clearSession, getSession } from '@/utils/sessionStorage'
import { deleteCredentials, markCredentialErasePending, type CredentialErase } from '@/utils/keychain'
import { clearMediaCache } from '@/utils/mediaCache'
import { clearCachedPassphrase, clearAllCachedPassphrases } from '@fluux/openpgp-plugin'
import { endPushSession, type PushRegistrar } from '@/hooks/useNativePush'
import { clearNotifiedEventMemory } from '@/utils/notifiedEventMemory'
import { clearLegacyLoginHistory } from '@/utils/loginMinimum'
import { storageKeys } from '@/utils/nativeLocalStorage'

/** localStorage keys containing user data (not app preferences) */
const USER_DATA_KEYS = [
  'xmpp-last-jid',
  'xmpp-last-server',
  'xmpp-remember-me',
  'xmpp-has-saved-credentials',
]

/**
 * Drop the credential that enables silent auto-reconnection for one account
 * (the XEP-0484 FAST token).
 *
 * Synchronous and reload-safe by design: the logout flow must run this BEFORE
 * the Tauri webview reload triggered by LoginScreen (the WRY event-delivery
 * workaround). That reload resets `useSessionPersistence`'s once-per-startup
 * guard, so without dropping the token first the post-reload auto-connect path
 * would silently re-authenticate the user we just logged out.
 *
 * Unlike `clearLocalData`, this preserves messages, cache, roster, and the
 * `xmpp-last-jid` / `xmpp-last-server` login-form prefill.
 */
export function clearAutoReconnectCredentials(jid: string | null): void {
  if (!jid) return
  deleteFastToken(getBareJid(jid))
}

interface ClearLocalDataOptions {
  /** Logout may have removed the session before cleanup starts. */
  accountJid?: string | null
  /** Live client push module, when clearing data before disconnect. */
  push?: PushRegistrar
  /** Logout records search erasure before disconnect can reload the page. */
  searchPurgePrepared?: boolean
  logoutStillCurrent?: () => boolean
  /** The keychain erase the logout recorded before disconnecting. */
  credentialErase?: CredentialErase
  /**
   * Android logout's erase, started before disconnect. Waited for instead of
   * erasing again, which could remove a sign-in saved since.
   */
  credentialsErase?: Promise<unknown>
  /**
   * When true, clears all local account data.
   * Use for CLI --clear-storage and explicit full wipes only.
   */
  allAccounts?: boolean
}

/**
 * Clear all local user data (localStorage, sessionStorage, IndexedDB).
 * Preserves app preferences (theme, language, time format).
 *
 * Call on disconnect when the user opts to clean local data.
 */
export async function clearLocalData(options: ClearLocalDataOptions = {}): Promise<void> {
  const accountJid = options.accountJid === undefined ? getSession()?.jid ?? connectionStore.getState().jid : options.accountJid
  const scopedJid = accountJid ? getBareJid(accountJid) : null
  const allAccounts = options.allAccounts ?? false
  const mayClearActiveLogin = () => {
    if (allAccounts) return true
    if (options.logoutStillCurrent && !options.logoutStillCurrent()) return false
    const active = connectionStore.getState().jid ?? getSession()?.jid
    return !active || getBareJid(active) === scopedJid
  }
  // A full wipe records an erase of its own, later than every save before
  // it, while local data still names the accounts. A logout that clears data
  // recorded its erase before disconnecting, and step 5 runs that one.
  const credentialErase = allAccounts ? await markCredentialErasePending({ force: true, sweep: false }) : options.credentialErase
  await endPushSession(options.push)

  console.log(`[Fluux] clearLocalData: starting (${allAccounts ? 'all accounts' : (scopedJid ?? 'current account')})`)

  try {
    // 1. Clear SDK sessionStorage keys
    // - account-scoped on regular logout
    // - all accounts for CLI --clear-storage
    if (allAccounts) {
      clearAllFluuxSessionStorageKeys()
    } else {
      clearScopedFluuxSessionStorageKeys(scopedJid)
    }

    // 2. Reset Zustand stores (clears in-memory state + their localStorage)
    //    chatStore.reset() clears 'xmpp-chat-storage' localStorage + IndexedDB messages
    //    roomStore.reset() clears 'fluux-room-drafts' localStorage
    if (mayClearActiveLogin()) {
      chatStore.getState().reset()
      roomStore.getState().reset()
      connectionStore.getState().reset()
      rosterStore.getState().reset()
      eventsStore.getState().reset()
      consoleStore.getState().reset()
      adminStore.getState().reset()
      blockingStore.getState().reset()
      ignoreStore.getState().reset()
    }
    // Saved messages and their unsent queue are message text kept on this device too.
    clearSavedLocalData(scopedJid, allAccounts)
    clearPinnedLocalData(scopedJid, allAccounts)
    if (await clearRoomReadMarkersLocalData(scopedJid, allAccounts) === false) {
      console.warn('[Fluux] Room read-position data removal could not be coordinated')
    }
    if (!options.searchPurgePrepared) await clearSearchIndex(scopedJid)
    console.log('[Fluux] clearLocalData: stores reset')

    // 3. Clear FAST tokens (XEP-0484) from localStorage
    if (allAccounts) {
      for (const key of storageKeys(localStorage)) {
        if (key.startsWith('fluux:fast-token:')) localStorage.removeItem(key)
      }
      // A keychain keeps the token outside localStorage; this device only
      // remembers one account.
      const lastJid = localStorage.getItem('xmpp-last-jid')
      if (lastJid) deleteFastToken(getBareJid(lastJid))
      if (scopedJid) deleteFastToken(scopedJid)
      // Full wipe: also reset the SASL2 user-agent identity so the next
      // login presents a fresh device to the server. On per-account logout
      // we keep the id (same device, tokens are already scoped by JID).
      clearUserAgentIdentity()
    } else if (scopedJid) {
      const active = connectionStore.getState().jid ?? getSession()?.jid
      if (mayClearActiveLogin() || !active || getBareJid(active) !== scopedJid) deleteFastToken(scopedJid)
    }

    // 4. Clear app-specific localStorage user data keys
    clearLegacyLoginHistory(scopedJid, allAccounts)
    if (mayClearActiveLogin()) USER_DATA_KEYS.forEach((key) => localStorage.removeItem(key))
    if (allAccounts) clearNotifiedEventMemory()
    else if (scopedJid) clearNotifiedEventMemory(scopedJid)

    // 5. Delete saved credentials from the native store (desktop, iOS, Android; no-op on web)
    // Force deletion even if localStorage flags were already cleared above.
    if (mayClearActiveLogin()) await (options.credentialsErase ?? deleteCredentials({ force: true, recorded: credentialErase }))
    console.log('[Fluux] clearLocalData: keychain done')

    // 6. Clear avatar cache only for explicit full wipe.
    //    Avatar cache is currently global; account-scoped deletion is not supported yet.
    //    Note: chatStore.reset() already handles clearing the message cache.
    if (allAccounts) {
      await clearAllAvatarData()
      await clearMediaCache()
      await clearAllCachedPassphrases()
    } else if (scopedJid) {
      await clearCachedPassphrase(scopedJid)
    }
    console.log('[Fluux] clearLocalData: complete')
  } finally {
    if (allAccounts) purgeBadgeDiagnostics()
    // 7. Reset URL to clear any stale conversation/room JID from the hash.
    // After clearing all data, the URL may still contain a JID (e.g., #/messages/user@example.com)
    // that no longer exists in the empty stores, causing a blank screen on re-login.
    if (mayClearActiveLogin()) {
      if (window.location.hash && window.location.hash !== '#/' && window.location.hash !== '#/messages') {
        window.location.hash = '#/messages'
      }
      clearSession(allAccounts ? { allAccounts: true } : undefined)
    }
  }
}

/**
 * Clear scoped SDK sessionStorage keys for one account.
 */
function clearScopedFluuxSessionStorageKeys(jid: string | null): void {
  if (!jid) return

  const keys = [
    `fluux:session:${jid}`,
    `fluux:session-inbound-ack:${jid}`,
    `fluux:roster:${jid}`,
    `fluux:rooms:${jid}`,
    `fluux:server-info:${jid}`,
    `fluux:profile:${jid}`,
  ]

  keys.forEach((key) => sessionStorage.removeItem(key))
}

/**
 * Clear all fluux: prefixed keys from sessionStorage (all accounts).
 */
function clearAllFluuxSessionStorageKeys(): void {
  const keysToRemove: string[] = []
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i)
    if (key?.startsWith('fluux:')) {
      keysToRemove.push(key)
    }
  }
  keysToRemove.forEach((key) => sessionStorage.removeItem(key))
}
