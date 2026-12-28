import { platform } from '@/platform'

type Theme = 'light' | 'dark'

let appTheme: Theme | undefined
let darkBackdrops = 0

// Tauri runs each async command as its own task, so two overlapping calls can reach the native
// side in either order. One command stays in flight; a theme set meanwhile is sent after it, and
// only the latest one.
let pending: Theme | undefined
let draining: Promise<void> | null = null

async function drain(): Promise<void> {
  while (pending) {
    const theme = pending
    pending = undefined
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('android_status_bar_theme', { theme })
    } catch {
      // The status bar keeps its current appearance until the next theme change, or a viewer
      // opening or closing, sends again.
    }
  }
  // Cleared in the same step as the last check, so a theme set from now on starts a new drain.
  draining = null
}

function send(): void {
  pending = darkBackdrops > 0 ? 'dark' : appTheme
  if (pending) draining ??= drain()
}

/** Matches the Android status bar's clock and icons to the theme Fluux shows. */
export function setAndroidStatusBarTheme(theme: Theme): void {
  if (!platform().syncsStatusBarAppearance) return
  appTheme = theme
  send()
}

/**
 * Keeps the Android status bar's clock and icons light while a dark full-screen backdrop covers
 * it, whatever Fluux's theme. The returned release restores the theme's icons once no such
 * backdrop remains.
 */
export function holdDarkStatusBar(): () => void {
  if (!platform().syncsStatusBarAppearance) return () => {}
  darkBackdrops += 1
  send()
  return () => {
    darkBackdrops -= 1
    send()
  }
}
