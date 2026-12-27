import { platform } from '@/platform'

// Tauri runs each async command as its own task, so two overlapping calls can reach the native
// side in either order. One command stays in flight; a theme set meanwhile is sent after it, and
// only the latest one.
let pending: 'light' | 'dark' | undefined
let draining: Promise<void> | null = null

async function drain(): Promise<void> {
  while (pending) {
    const theme = pending
    pending = undefined
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('android_status_bar_theme', { theme })
    } catch {
      // The status bar keeps its current appearance until the next theme change sends again.
    }
  }
  // Cleared in the same step as the last check, so a theme set from now on starts a new drain.
  draining = null
}

/** Matches the Android status bar's clock and icons to the theme Fluux shows. */
export function setAndroidStatusBarTheme(theme: 'light' | 'dark'): void {
  if (!platform().syncsStatusBarAppearance) return
  pending = theme
  draining ??= drain()
}
