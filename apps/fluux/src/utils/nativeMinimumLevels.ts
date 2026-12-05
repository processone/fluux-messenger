import { useSyncExternalStore } from 'react'
import { platform } from '@/platform'

const changed = 'fluux:tls-levels-changed'
// Desktop shows every level until its native provider answers; a mobile build
// shows none until its native build says its floors are qualified.
let reported: number[] | null = null

export function availableMinimumLevels(): number[] {
  if (reported) return reported
  return platform().shell === 'desktop' ? [1, 2, 3] : []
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
