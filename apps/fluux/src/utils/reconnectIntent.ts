import { createStore } from 'zustand/vanilla'
import { platform } from '@/platform'

/**
 * Logout must survive process restarts and credential-cleanup races. Cancellation
 * only stops automatic startup in this desktop webview, including its reload;
 * it must not suppress other tabs, a fresh launch, or an explicitly started retry.
 */
export type ReconnectIntent = 'active' | 'logged-out'

export const RECONNECT_INTENT_KEY = 'fluux:reconnect-intent'
const CANCELLED_STARTUP_KEY = 'fluux:startup-reconnect-cancelled'
let loginGeneration = 0

export const logoutPreparation = createStore(() => false)

export function captureLogoutIntent(): () => boolean {
  const generation = loginGeneration
  return () => generation === loginGeneration && getReconnectIntent() === 'logged-out'
}

export function getReconnectIntent(): ReconnectIntent {
  return localStorage.getItem(RECONNECT_INTENT_KEY) === 'logged-out' ? 'logged-out' : 'active'
}

export function isStartupReconnectAllowed(): boolean {
  return getReconnectIntent() === 'active' &&
    !(platform().shell === 'desktop' && sessionStorage.getItem(CANCELLED_STARTUP_KEY) === '1')
}

/** Must precede logout's asynchronous cleanup and any resulting reload. */
export function markLoggedOut(): void {
  loginGeneration++
  localStorage.setItem(RECONNECT_INTENT_KEY, 'logged-out')
}

/** Must precede cancelReconnect: its disconnected transition can reload login. */
export function markReconnectCancelled(): void {
  if (platform().shell === 'desktop') sessionStorage.setItem(CANCELLED_STARTUP_KEY, '1')
}

/** Explicit submission restores the saved-password fallback before Online. */
export function clearStartupReconnectCancellation(): void {
  sessionStorage.removeItem(CANCELLED_STARTUP_KEY)
}

export function markConnectActive(): void {
  loginGeneration++
  clearStartupReconnectCancellation()
  localStorage.setItem(RECONNECT_INTENT_KEY, 'active')
}
