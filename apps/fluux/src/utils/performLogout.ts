import { prepareSearchLogout, chatStore, roomStore, connectionStore, getBareJid, getStorageScopeJid } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { clearEncryptionSelections } from '@/e2ee/omemoProtocolPreference'
import { forgetOmemoOptIn } from '@/stores/encryptionSettingsStore'
import { forgetPlaintextOverrides } from '@/stores/conversationPlaintextOverrideStore'
import { useRoomRetryStore } from '@/stores/roomRetryStore'
import { clearSession } from '@/utils/sessionStorage'
import { deleteCredentials, markCredentialErasePending, type CredentialErase } from '@/utils/keychain'
import { clearLocalData, clearAutoReconnectCredentials } from '@/utils/clearLocalData'
import { endPushSession, type PushRegistrar } from '@/hooks/useNativePush'
import { captureLogoutIntent, logoutPreparation, markConnectActive, markLoggedOut } from '@/utils/reconnectIntent'
import { clearQueuedDeepLinks } from '@/utils/deepLinkRouter'
import { clearCachedPassphrase } from '@fluux/openpgp-plugin'
import { platform } from '@/platform'

const LOGOUT_DISCONNECT_TIMEOUT_MS = 2500
const LOGOUT_KEYCHAIN_TIMEOUT_MS = 2500

export interface PerformLogoutDeps {
  /** Disconnect the live client. Resolves once the server round-trip settles. */
  disconnect: (options?: { invalidateFastToken?: boolean }) => Promise<void>
  /** Push module belonging to the account being logged out. */
  push?: PushRegistrar
  /** Capture the account before disconnect and session removal so cleanup stays scoped. */
  jid: string | null
  /** Only supplied after separate consent to withdraw this device and erase its keys. */
  removeOmemoDevice?: XMPPClient
  /** Clear this account's messages and cache. */
  shouldCleanLocalData: boolean
}

export class OmemoLogoutError extends Error {}

export class PartialLogoutCleanupError extends Error {
  constructor(cause: unknown) {
    super('The local message cache was cleared, but search erasure could neither be saved nor applied', { cause })
  }
}

/**
 * Single, idempotent logout operation.
 *
 * The first thing it does — synchronously, before any await, cleanup, or the
 * post-logout webview reload — is record the logout intent. The auto-reconnect
 * engines (`useSessionPersistence`, LoginScreen's keychain auto-connect) refuse
 * to reconnect while that intent is set, so logout sticks even if a credential
 * survives cleanup or a reload races the deletions. The credential deletions
 * below are now defense-in-depth rather than the load-bearing prevention.
 *
 * Socket and keychain waits are bounded so they cannot
 * trap the user in ChatLayout: the reactive `disconnected` status (set by
 * `disconnect()`) routes to LoginScreen regardless of cleanup progress.
 */
export async function performLogout({ disconnect, push, jid, shouldCleanLocalData, removeOmemoDevice }: PerformLogoutDeps): Promise<void> {
  if (logoutPreparation.getState()) return
  // 1. Record logout intent FIRST — see module docstring. Must precede any await.
  markLoggedOut()
  const sameIntent = captureLogoutIntent()
  const scope = jid ? getBareJid(jid) : null
  const logoutStillCurrent = () => {
    const active = connectionStore.getState().jid
    return sameIntent() && (!active || getBareJid(active) === scope)
  }
  // Navigation links still waiting for this account must not replay for the next one.
  clearQueuedDeepLinks()
  let preferenceFailure: Error | undefined
  let disconnecting: Promise<void>
  let erase: CredentialErase | undefined
  let forgetting: Promise<boolean> | undefined
  const host = platform()
  const androidPush = host.hasAndroidPushBridge
  const androidStore = host.shell === 'mobile' && host.os === 'android'
  // A terminal drop before disconnect opens the login form, whose reload on
  // desktop would end this page before it hands its keychain erase to the app.
  const holdLogin = shouldCleanLocalData || (host.nativeKeychain && !androidStore)
  if (holdLogin) logoutPreparation.setState(true, true)
  try {
    // Android can refuse logout if native revocation cannot be confirmed.
    // Resolve that refusal before committing an irreversible local wipe.
    if (androidPush) {
      await endPushSession(push)
      if (!logoutStillCurrent()) return
    }
    if (removeOmemoDevice) {
      try {
        if (!shouldCleanLocalData || !scope || host.shell !== 'desktop') throw new Error('Invalid OMEMO logout')
        const { eraseOmemoForLogout } = await import('@/e2ee/registerOmemo')
        await eraseOmemoForLogout(removeOmemoDevice, scope, logoutStillCurrent)
      } catch (cause) {
        if (logoutStillCurrent() && connectionStore.getState().status === 'online') markConnectActive()
        throw new OmemoLogoutError('Could not complete OMEMO device removal', { cause })
      }
      if (!logoutStillCurrent()) return
    }
    if (shouldCleanLocalData) {
      let cacheCleared = false
      try {
        await prepareSearchLogout(scope, () => {
          cacheCleared = true
          if (!logoutStillCurrent() || getStorageScopeJid() !== scope) return
          const chat = chatStore.getState()
          const rooms = roomStore.getState()
          for (const id of chat.conversationCoverage.keys()) chat.clearConversationCoverage(id)
          for (const id of rooms.roomCoverage.keys()) rooms.clearRoomCoverage(id)
        })
      } catch (error) {
        // A terminal drop has already ended the connection. Do not reopen it
        // through the keychain when releasing the deferred login screen.
        const { status } = connectionStore.getState()
        if (logoutStillCurrent() && status !== 'error' && status !== 'disconnected') markConnectActive()
        if (cacheCleared) throw new PartialLogoutCleanupError(error)
        throw error
      }
    }
    if (!logoutStillCurrent()) return
    if (!androidPush) await endPushSession(push)
    if (!logoutStillCurrent()) return
    if (jid) void clearCachedPassphrase(getBareJid(jid))
    // Android erases its saved sign-in here, before disconnect opens the
    // sign-in form: a sign-in made there saves after this erase in the store's
    // queue, so it can neither cancel this erase nor be removed by it. Waited
    // for below only while this logout is still current.
    if (androidStore) {
      forgetting = deleteCredentials()
    } else {
      // Disconnect opens the login form, whose reload on desktop can end this
      // page before the keychain erase below; the app starts the erase
      // recorded here itself, and the form runs it again if it failed.
      erase = await markCredentialErasePending({ force: shouldCleanLocalData })
      if (!logoutStillCurrent()) return
    }
    // Disconnect removes the local FAST token synchronously. An automatic
    // reload must wait for that handoff, but not for the server round-trip.
    disconnecting = disconnect({ invalidateFastToken: true })
    // Protected text kept for a retry does not outlive the session it was written in.
    if (scope) useRoomRetryStore.getState().forgetAccount(scope)
    // Keep room protection in force until the client has stopped accepting sends.
    if (removeOmemoDevice && scope && logoutStillCurrent()) {
      try {
        clearEncryptionSelections(scope)
        forgetPlaintextOverrides(scope)
        forgetOmemoOptIn(scope)
      } catch (cause) {
        // Still clear the session and login credentials if local storage is unavailable.
        preferenceFailure = new OmemoLogoutError('Could not clear encryption preferences', { cause })
      }
    }
  } finally {
    if (holdLogin) logoutPreparation.setState(false, true)
  }

  const disconnectSettled = await Promise.race([
    disconnecting
      .then(() => 'done' as const)
      .catch(() => 'error' as const),
    new Promise<'timeout'>((resolve) => {
      setTimeout(() => resolve('timeout'), LOGOUT_DISCONNECT_TIMEOUT_MS)
    }),
  ])
  if (disconnectSettled === 'timeout') {
    console.warn(
      `[Fluux] Logout: disconnect timed out after ${LOGOUT_DISCONNECT_TIMEOUT_MS}ms, continuing cleanup`
    )
  } else if (disconnectSettled === 'error') {
    console.warn('[Fluux] Logout: disconnect failed; continuing credential cleanup')
  }

  // 3. Clear persisted session immediately so the UI can leave ChatLayout even
  //    if OS keychain or storage cleanup stalls on this platform.
  if (!logoutStillCurrent()) return
  clearSession()

  if (shouldCleanLocalData) {
    await clearLocalData({
      accountJid: jid, searchPurgePrepared: true, logoutStillCurrent, credentialErase: erase, credentialsErase: forgetting,
    })
    if (preferenceFailure) throw preferenceFailure
    return
  }

  // 4. Keep-data path: drop the FAST token synchronously (defense-in-depth
  //    alongside the intent flag) and reset connection store state so the next
  //    login starts fresh. (App's route to LoginScreen is driven by the
  //    'disconnected' status from disconnect() above, not by this reset.)
  clearAutoReconnectCredentials(jid)
  connectionStore.getState().reset()

  if (host.shell === 'desktop' && host.os === 'macos') {
    // Only explicit macOS logout uses the longer authorization deadline.
    await deleteCredentials({ purpose: 'logout', recorded: erase }).catch(() => {})
  } else if (forgetting) {
    // Android bounds its own wait for the erase it started above.
    await forgetting
  } else {
    // Preserve the previous outer bound on other platforms, including import/IPC stalls.
    const settled = await Promise.race([
      deleteCredentials({ recorded: erase }).then(() => 'done' as const).catch(() => 'error' as const),
      new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), LOGOUT_KEYCHAIN_TIMEOUT_MS) }),
    ])
    if (settled === 'timeout') console.warn(`[Fluux] Logout: keychain cleanup timed out after ${LOGOUT_KEYCHAIN_TIMEOUT_MS}ms`)
  }
}
