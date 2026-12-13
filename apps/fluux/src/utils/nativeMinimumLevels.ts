import { useSyncExternalStore } from 'react'
import { connectionMinimumForDisplay, subscribeConnectionMinimum, subscribeMinimumSaveStart } from './connectionMinimum'

const changed = 'fluux:tls-levels-changed'
// null until the native build answers. Pending is not "supported": nothing is listed
// from a guess, a numbered saved floor fails closed meanwhile, and the controls stay usable.
let reported: number[] | null = null
let discoveryStarted = false
let discoveryFailed = false

export function availableMinimumLevels(): number[] {
  return reported ?? []
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(changed, onChange)
  return () => window.removeEventListener(changed, onChange)
}

const snapshot = () => availableMinimumLevels().join(',')

/** Numbered levels the running native build can both offer and enforce. */
export function useAvailableMinimumLevels(): number[] {
  const key = useSyncExternalStore(subscribe, snapshot)
  return key ? key.split(',').map(Number) : []
}

export async function loadNativeMinimumLevels(): Promise<void> {
  discoveryStarted = true
  discoveryFailed = false
  window.dispatchEvent(new Event(changed))
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const levels = await invoke<number[]>('get_xmpp_minimum_levels')
    reported = levels.filter(level => Number.isInteger(level) && level >= 1 && level <= 3)
  } catch {
    reported = null
    discoveryFailed = true
  }
  window.dispatchEvent(new Event(changed))
}

/** How long the first render waits for the native answer before showing the shell without it. */
export const NATIVE_LEVELS_WAIT_MS = 3000

/**
 * Resolves with the answer, or once `waitMs` has passed without one. A slow or unanswered
 * query must not keep the whole app, window controls and No minimum recovery included, from
 * rendering; the late answer still updates the controls through the change event.
 */
export function waitForNativeLevels(answer: Promise<void>, waitMs = NATIVE_LEVELS_WAIT_MS): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, waitMs)
    void answer.finally(() => { clearTimeout(timer); resolve() })
  })
}

/**
 * Settles when the native build has answered, however late, or early when `jid`'s floor is being
 * changed or the waiting attempt is `retired`. No answer is not "unsupported", so a slow reply
 * neither refuses the saved floor nor spends a one-shot sign-in, and another account's save
 * leaves this wait in place. An early settle is not an answer: the attempt then finds itself
 * outdated.
 */
export function whenNativeLevelsKnown(jid: string, retired?: AbortSignal): Promise<void> {
  if (reported !== null || discoveryFailed || retired?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => {
      window.removeEventListener(changed, settled)
      retired?.removeEventListener('abort', done)
      stopSaving()
      stopSaved()
      resolve()
    }
    const settled = () => { if (reported !== null || discoveryFailed) done() }
    window.addEventListener(changed, settled)
    retired?.addEventListener('abort', done)
    const stopSaving = subscribeMinimumSaveStart(jid, done)
    const before = connectionMinimumForDisplay(jid)
    const stopSaved = subscribeConnectionMinimum(() => {
      if (connectionMinimumForDisplay(jid) !== before) done()
    })
  })
}

/** True while an attempt is still waiting for a capability result. */
export function useNativeLevelsPending(): boolean {
  return useSyncExternalStore(subscribe, () => reported === null && !discoveryFailed)
}

export function useNativeLevelDiscoveryFailed(): boolean {
  return useSyncExternalStore(subscribe, () => discoveryFailed)
}

/** A failed query is still unconfirmed; only a successful reply can establish lack of support. */
export function nativeLevelDiscoveryUnconfirmed(): boolean {
  return discoveryStarted && reported === null
}

export function useNativeLevelDiscoveryUnconfirmed(): boolean {
  return useSyncExternalStore(subscribe, nativeLevelDiscoveryUnconfirmed)
}

/** Test-only: tests that share this module start before the native build has answered. */
export function resetNativeMinimumLevelsForTesting(): void { reported = null; discoveryStarted = false; discoveryFailed = false }
