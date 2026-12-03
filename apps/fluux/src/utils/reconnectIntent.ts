/**
 * Persist explicit intent before disconnect can mount login or reload the webview.
 * Credentials alone cannot distinguish an interrupted connection from a deliberate
 * stop. Cancellation keeps those credentials; logout owns their cleanup separately.
 *
 * Missing intent remains active for existing installations. The stored stop must
 * survive clearSession/clearLocalData: removing it would re-enable auto-connect.
 * Reaching online re-arms reconnect after an explicit sign-in.
 */
export type ReconnectIntent = 'active' | 'logged-out' | 'cancelled'

export const RECONNECT_INTENT_KEY = 'fluux:reconnect-intent'

export function getReconnectIntent(): ReconnectIntent {
  const intent = localStorage.getItem(RECONNECT_INTENT_KEY)
  return intent === 'logged-out' || intent === 'cancelled' ? intent : 'active'
}

/** Must precede logout's asynchronous cleanup and any resulting reload. */
export function markLoggedOut(): void {
  localStorage.setItem(RECONNECT_INTENT_KEY, 'logged-out')
}

/** Must precede cancelReconnect: its disconnected transition can reload login. */
export function markReconnectCancelled(): void {
  localStorage.setItem(RECONNECT_INTENT_KEY, 'cancelled')
}

export function markConnectActive(): void {
  localStorage.setItem(RECONNECT_INTENT_KEY, 'active')
}
