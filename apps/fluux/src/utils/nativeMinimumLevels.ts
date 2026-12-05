import { useSyncExternalStore } from 'react'

const changed = 'fluux:tls-levels-changed'
// null until the native build answers. Pending is not "supported": nothing is listed
// from a guess, a numbered saved floor fails closed meanwhile, and the controls stay usable.
let reported: number[] | null = null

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
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const levels = await invoke<number[]>('get_xmpp_minimum_levels')
    reported = levels.filter(level => Number.isInteger(level) && level >= 1 && level <= 3)
  } catch {
    // An unanswered query must not advertise enforcement.
    reported = []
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
 * Settles when the native build has answered, however late. A numbered attempt waits for the
 * answer instead of guessing: no answer is not "unsupported", so a slow reply neither refuses the
 * saved floor nor spends a one-shot sign-in, and a disconnect still ends the wait.
 */
export function whenNativeLevelsKnown(): Promise<void> {
  if (reported !== null) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => { window.removeEventListener(changed, done); resolve() }
    window.addEventListener(changed, done)
  })
}

/** True until the native build answers; the sign-in controls stay usable meanwhile. */
export function useNativeLevelsPending(): boolean {
  return useSyncExternalStore(subscribe, () => reported === null)
}
