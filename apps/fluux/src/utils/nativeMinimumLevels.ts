import { useSyncExternalStore } from 'react'

const changed = 'fluux:tls-levels-changed'
// null until the native build answers. Pending is not "supported": nothing is listed
// from a guess, and the app renders only after the answer (main.tsx).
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
