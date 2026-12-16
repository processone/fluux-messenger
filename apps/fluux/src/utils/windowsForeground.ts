import { invoke } from '@tauri-apps/api/core'
import { platform } from '@/platform'

// Foreground evidence must not stall a view or keep an eligible alert waiting.
export const FOREGROUND_DEADLINE_MS = 150
let revision = 0

export function usesWindowsForeground(): boolean {
  const { shell, os } = platform()
  return shell === 'desktop' && os === 'windows'
}

export function invalidateWindowsForeground(): void {
  revision++
}

export async function withForegroundDeadline<T>(result: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      result.catch(() => undefined),
      new Promise<undefined>(resolve => { timer = setTimeout(resolve, FOREGROUND_DEADLINE_MS, undefined) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function checkWindowsForeground(): Promise<boolean> {
  const sampledRevision = revision
  const foreground = await withForegroundDeadline(invoke<boolean>('get_windows_foreground'))
  return foreground === true && revision === sampledRevision
}
