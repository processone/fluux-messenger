import { useEffect, useRef } from 'react'
import { useSettingsStore, type ThemeMode } from '@/stores/settingsStore'
import { resolveAccentPreset, useThemeStore } from '@/stores/themeStore'
import type { AccentPreset } from '@/themes/types'
import { resolveTransparency } from '@/themes/transparency'
import { guardedFocusRing, paintedFocusSurfaces, type FocusRgba } from '@/themes/focusRing'
import { platform } from '@/platform'
import { setIosAppearance } from '@/platform/ios/appearance'
import { syncKeyboardBackdrop } from '@/platform/ios/keyboardBackdrop'
import { measureSystemBodySize, rootFontSize } from '@/utils/systemTextSize'


/**
 * Returns '#000000' or '#ffffff' depending on which provides better WCAG contrast
 * against the given HSL background color.
 *
 * Uses the sRGB relative luminance formula. Threshold 0.36 ensures the chosen
 * text color always achieves at least WCAG AA contrast (4.5:1).
 */
function contrastColorForHsl(h: number, s: number, l: number): '#ffffff' | '#000000' {
  // HSL → linear sRGB → relative luminance
  const sNorm = s / 100
  const lNorm = l / 100
  const a = sNorm * Math.min(lNorm, 1 - lNorm)
  const f = (n: number) => {
    const k = (n + h / 30) % 12
    const c = lNorm - a * Math.max(Math.min(k - 3, 9 - k, 1), -1)
    // sRGB linearization
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const luminance = 0.2126 * f(0) + 0.7152 * f(8) + 0.0722 * f(4)
  // Pick whichever of black/white yields the higher WCAG contrast on this fill.
  // (A fixed luminance threshold mispicks mid-luminance accents — e.g. a frost
  // blue where black actually beats white — leaving on-accent text below AA.)
  const contrastWhite = 1.05 / (luminance + 0.05)
  const contrastBlack = (luminance + 0.05) / 0.05
  return contrastBlack > contrastWhite ? '#000000' : '#ffffff'
}

/**
 * Resolves the effective accent HSL from: accent preset > theme variables > the
 * *resolved* accent painted by CSS (index.css :root/.light, or an active theme's
 * already-applied variables). Reading the resolved CSS value — rather than a fixed
 * fallback — keeps the on-accent contrast pick locked to the real fill, so it can't
 * drift from index.css. Numeric fallbacks mirror index.css for the (test/headless)
 * case where computed values are unavailable.
 */
function getEffectiveAccentHsl(
  accentPreset: AccentPreset | null,
  resolved: 'light' | 'dark',
  themeVars: Record<string, string> | undefined
): { h: number; s: number; l: number } {
  if (accentPreset) {
    return resolved === 'light' ? accentPreset.light : accentPreset.dark
  }
  // themeVars are already applied to :root at call time, so computed style reflects
  // them along with the index.css defaults and the resolved mode class.
  const computed = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: number) => {
    const raw = themeVars?.[name] ?? computed.getPropertyValue(name)
    const value = parseFloat(raw)
    return Number.isFinite(value) ? value : fallback
  }
  const h = read('--fluux-accent-h', 231)
  const s = read('--fluux-accent-s', 100)
  const l = read('--fluux-accent-l', resolved === 'light' ? 60 : 64)
  return { h, s, l }
}

/** Theme colors for status bar — using bg-secondary for visual continuity */
const FALLBACK_THEME_COLORS = {
  dark: '#1a1b1e',
  light: '#d8dadf',
} as const

/**
 * Resolves the actual mode (light/dark) based on setting and system preference.
 */
function resolveMode(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'system') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  }
  return mode
}

/**
 * Updates the theme-color meta tag for Android status bar / PWA title bar.
 */
function updateThemeColorMeta(resolved: 'light' | 'dark') {
  const color = FALLBACK_THEME_COLORS[resolved]
  document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
    meta.setAttribute('content', color)
  })
}

/**
 * Apply a theme's CSS variable overrides to document.documentElement.
 * For the default 'fluux' theme, clears any inline overrides so :root defaults apply.
 */
function applyThemeVariables(variables: Record<string, string> | undefined, previousVarsRef: React.MutableRefObject<string[]>) {
  const root = document.documentElement

  // Clear previously applied theme variables
  for (const name of previousVarsRef.current) {
    root.style.removeProperty(name)
  }
  previousVarsRef.current = []

  // Apply new theme variables (if any)
  if (variables && Object.keys(variables).length > 0) {
    for (const [name, value] of Object.entries(variables)) {
      root.style.setProperty(name, value)
      previousVarsRef.current.push(name)
    }
  }
}

/**
 * Apply accent color override to document.documentElement.
 * Uses the dark or light HSL values depending on the resolved mode.
 */
function applyAccentOverride(accent: AccentPreset | null, resolved: 'light' | 'dark', previousAccentVarsRef: React.MutableRefObject<string[]>) {
  const root = document.documentElement

  // Clear previously applied accent overrides
  for (const name of previousAccentVarsRef.current) {
    root.style.removeProperty(name)
  }
  previousAccentVarsRef.current = []

  if (!accent) return

  const hsl = resolved === 'light' ? accent.light : accent.dark
  const onAccent = contrastColorForHsl(hsl.h, hsl.s, hsl.l)
  const vars: [string, string][] = [
    ['--fluux-accent-h', `${hsl.h}`],
    ['--fluux-accent-s', `${hsl.s}%`],
    ['--fluux-accent-l', `${hsl.l}%`],
    ['--fluux-text-on-accent', onAccent],
  ]
  // A luminous dark fill (black text) reads as text at its own color, so undo
  // any theme-level text lift. A deep dark fill (white text, e.g. Aurora's
  // Periwinkle) keeps the theme's lift: it is too deep to read as text.
  if (resolved === 'light' || onAccent === '#000000') {
    vars.push(['--fluux-text-accent', 'var(--fluux-bg-accent)'])
  }
  for (const [name, value] of vars) {
    root.style.setProperty(name, value)
    previousAccentVarsRef.current.push(name)
  }
}

/**
 * emoji-mart (the web-component emoji picker) reads its colors as RGB *triples*
 * — `rgb(var(--rgb-background))` etc. Fluux tokens are hex/hsl and themes only
 * ship RGB triples for the named status colors, so we derive the few triples the
 * picker needs from the *resolved* theme tokens at apply-time. This keeps the
 * picker on the active theme's elevated surface (and works for custom/plugin
 * themes) without every theme having to declare emoji-mart vars. The structural
 * look (border/shadow/radius) is handled in index.css via the --fluux-* tokens.
 */
const EMOJI_PICKER_COLOR_MAP: ReadonlyArray<readonly [emojiVar: string, sourceVar: string]> = [
  ['--rgb-background', '--fluux-bg-float'], // picker surface (lifted, matches .fluux-popover)
  ['--rgb-input', '--fluux-input-bg'],      // search field
  ['--rgb-color', '--fluux-text-normal'],   // text
  ['--rgb-accent', '--fluux-bg-accent'],    // accent (selected category, focus ring)
]

function applyEmojiPickerColors() {
  const root = document.documentElement
  // Resolve each source token to an "r, g, b" triple via the browser's own color
  // parser (handles hex/hsl/rgb uniformly), then expose it under emoji-mart's
  // public --rgb-* hook. One hidden probe is reused for all reads. These are
  // always overwritten on every theme/mode change, so no cleanup is needed.
  const probe = document.createElement('span')
  probe.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden;pointer-events:none'
  document.body.appendChild(probe)
  try {
    for (const [emojiVar, sourceVar] of EMOJI_PICKER_COLOR_MAP) {
      probe.style.color = `var(${sourceVar})`
      const m = getComputedStyle(probe).color.match(/(\d+)[,\s]+(\d+)[,\s]+(\d+)/)
      if (m) root.style.setProperty(emojiVar, `${m[1]}, ${m[2]}, ${m[3]}`)
    }
  } finally {
    probe.remove()
  }
}

/** Read resolved CSS colours through the browser, including custom/plugin tokens. */
function applyFocusRing(accent: { h: number; s: number; l: number }, resolved: 'light' | 'dark') {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return
  const probe = document.createElement('span')
  probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;forced-color-adjust:none'
  document.body.appendChild(probe)
  try {
    const read = (color: string): FocusRgba => {
      probe.style.color = color
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = getComputedStyle(probe).color
      context.fillRect(0, 0, 1, 1)
      const data = context.getImageData(0, 0, 1, 1).data
      return [data[0], data[1], data[2], data[3] / 255]
    }
    const [r, g, b] = read('Canvas')
    const surfaces = paintedFocusSurfaces(token => read(`var(${token})`), [r, g, b])
    const ring = guardedFocusRing(accent, resolved, surfaces)
    document.documentElement.style.setProperty('--fluux-focus-ring', `rgb(${ring.join(', ')})`)
  } finally {
    probe.remove()
  }
}

/** Snippet <style> element data attribute */
const SNIPPET_ATTR = 'data-fluux-snippet'

/**
 * Inject/remove snippet <style> elements in <head>.
 */
function syncSnippets(snippets: { id: string; enabled: boolean; css: string }[]) {
  const head = document.head

  // Remove all existing snippet styles
  head.querySelectorAll(`style[${SNIPPET_ATTR}]`).forEach((el) => el.remove())

  // Inject enabled snippets
  for (const snippet of snippets) {
    if (!snippet.enabled) continue
    const style = document.createElement('style')
    style.setAttribute(SNIPPET_ATTR, snippet.id)
    style.textContent = snippet.css
    head.appendChild(style)
  }
}

/**
 * Main theme hook — applies the active theme's CSS variables, manages
 * dark/light mode classes, injects CSS snippets, and syncs with Tauri.
 *
 * This is the single source of truth for visual theming.
 *
 * Returns:
 * - mode: The current mode setting ('light' | 'dark' | 'system')
 * - setMode: Function to change the mode
 * - resolvedMode: The actual applied mode ('light' | 'dark')
 * - isDark: Convenience boolean for dark mode checks
 * - activeThemeId: ID of the currently active theme
 */
export function useTheme() {
  const mode = useSettingsStore((s) => s.themeMode)
  const setMode = useSettingsStore((s) => s.setThemeMode)
  const fontSize = useSettingsStore((s) => s.fontSize)
  const motionPreference = useSettingsStore((s) => s.motionPreference)
  const transparencyMode = useSettingsStore((s) => s.transparencyMode)
  const visualEffects = useSettingsStore((s) => s.visualEffects)

  const activeThemeId = useThemeStore((s) => s.activeThemeId)
  const getActiveTheme = useThemeStore((s) => s.getActiveTheme)
  const storedAccent = useThemeStore((s) => s.accentPreset)
  // Stable references: the active theme's own list or the shared default list.
  const accentPresets = useThemeStore((s) => s.getAccentPresets())
  // Paint the preset's current values, not the snapshot stored when it was picked.
  const accentPreset = resolveAccentPreset(storedAccent, accentPresets)
  const snippets = useThemeStore((s) => s.snippets)

  // Track which CSS variables we've set inline so we can clean them up on theme change
  const previousVarsRef = useRef<string[]>([])
  const previousAccentVarsRef = useRef<string[]>([])

  // Apply mode class + theme variables
  useEffect(() => {
    const root = document.documentElement
    const resolved = resolveMode(mode)

    // 1. Apply mode class
    root.classList.remove('light', 'dark')
    if (resolved === 'light') {
      root.classList.add('light')
    }

    // 2. Apply theme variable overrides
    const theme = getActiveTheme()
    // Expose the active theme id so CSS can scope per-theme rules — notably the
    // aurora-quartet derivation, which harmonizes non-Aurora themes with their
    // own accent while Aurora keeps its explicit teal→violet signature.
    root.dataset.theme = theme?.id || 'fluux'
    const modeVars = theme?.variables?.[resolved]
    applyThemeVariables(modeVars, previousVarsRef)

    // 3. Apply accent color override (after theme variables)
    applyAccentOverride(accentPreset, resolved, previousAccentVarsRef)

    // 3b. Ensure --fluux-text-on-accent is set even without a preset
    if (!accentPreset) {
      const effectiveHsl = getEffectiveAccentHsl(null, resolved, modeVars)
      root.style.setProperty('--fluux-text-on-accent', contrastColorForHsl(effectiveHsl.h, effectiveHsl.s, effectiveHsl.l))
    }

    // Guard the shared keyboard indicator after theme and accent overrides.
    applyFocusRing(getEffectiveAccentHsl(accentPreset, resolved, modeVars), resolved)

    // 3c. Derive emoji-picker RGB triples from the now-resolved theme tokens
    applyEmojiPickerColors()

    // 4. Sync status bar color
    updateThemeColorMeta(resolved)

    // 5. Sync Tauri native title bar
    if (platform().syncsNativeTitleBarTheme) {
      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => {
          const tauriTheme = mode === 'system' ? null : resolved
          void getCurrentWindow().setTheme(tauriTheme).catch(() => {})
        })
        .catch(() => {})
    }

    // 6. Sync native iOS views drawn over the app
    setIosAppearance(mode === 'system' ? null : resolved)

    syncKeyboardBackdrop()
  }, [mode, activeThemeId, getActiveTheme, accentPreset])

  // Listen for system preference changes when in 'system' mode
  useEffect(() => {
    if (mode !== 'system') return

    const mediaQuery = window.matchMedia('(prefers-color-scheme: light)')
    const handler = () => {
      const resolved = resolveMode(mode)
      const root = document.documentElement
      root.classList.remove('light', 'dark')
      if (resolved === 'light') root.classList.add('light')

      // Re-apply theme variables for the new mode
      const theme = getActiveTheme()
      const modeVars = theme?.variables?.[resolved]
      applyThemeVariables(modeVars, previousVarsRef)

      // Re-apply accent override for the new mode
      applyAccentOverride(accentPreset, resolved, previousAccentVarsRef)

      // Re-compute text-on-accent for the new mode
      if (!accentPreset) {
        const effectiveHsl = getEffectiveAccentHsl(null, resolved, modeVars)
        document.documentElement.style.setProperty('--fluux-text-on-accent', contrastColorForHsl(effectiveHsl.h, effectiveHsl.s, effectiveHsl.l))
      }

      applyFocusRing(getEffectiveAccentHsl(accentPreset, resolved, modeVars), resolved)
      applyEmojiPickerColors()

      updateThemeColorMeta(resolved)
      syncKeyboardBackdrop()
    }

    mediaQuery.addEventListener('change', handler)
    return () => mediaQuery.removeEventListener('change', handler)
  }, [mode, activeThemeId, getActiveTheme, accentPreset])

  // Apply font size. Where text follows the OS size, it is measured again when
  // the app returns to the foreground, as the user may have changed it in the
  // OS settings meanwhile.
  useEffect(() => {
    const apply = () => {
      const systemBodyPx = platform().followsSystemTextSize ? measureSystemBodySize() : null
      document.documentElement.style.fontSize = rootFontSize(fontSize, systemBodyPx)
    }
    apply()
    if (!platform().followsSystemTextSize) return
    const onVisibility = () => {
      if (!document.hidden) apply()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [fontSize])

  // Apply motion preference. Sets data-motion="full"|"reduced" on <html>; CSS
  // gates animations/transitions on data-motion="reduced". In 'system' mode we
  // resolve from the OS prefers-reduced-motion and follow live changes.
  useEffect(() => {
    const root = document.documentElement
    const resolveMotion = (): 'full' | 'reduced' => {
      if (motionPreference === 'reduced') return 'reduced'
      if (motionPreference === 'full') return 'full'
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduced' : 'full'
    }
    const apply = () => { root.dataset.motion = resolveMotion() }
    apply()
    if (motionPreference !== 'system') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [motionPreference])

  // CSS uses solid modal surfaces on Windows and Linux: translucency can
  // leave conversation text competing with the dialog when blur is unreliable.
  useEffect(() => {
    document.documentElement.dataset.platform = platform().os
  }, [])

  // Sets data-effects="full"|"reduced" on <html>. The "Reduced visual effects"
  // section of index.css is the one place that turns the costly rendering off.
  useEffect(() => {
    document.documentElement.dataset.effects = visualEffects
  }, [visualEffects])

  // Apply transparency preference. Sets data-transparency="full"|"reduced" on <html>;
  // CSS frosts .fluux-glass by default and the [data-transparency="reduced"] rule
  // reverts to a solid surface. 'system' resolves from prefers-reduced-transparency.
  // The active theme and reduced visual effects can also force 'reduced'
  // (reduced-wins) via resolveTransparency,
  // which is why getActiveTheme() is consulted here.
  useEffect(() => {
    const themeWantsReduced = getActiveTheme()?.transparency === 'reduced'
    const resolve = () =>
      resolveTransparency({
        themeWantsReduced,
        effectsReduced: visualEffects === 'reduced',
        transparencyMode,
        systemReducedMatches: window.matchMedia('(prefers-reduced-transparency: reduce)').matches,
      })
    document.documentElement.setAttribute('data-transparency', resolve())
    if (transparencyMode !== 'system') return
    const mq = window.matchMedia('(prefers-reduced-transparency: reduce)')
    const on = () => document.documentElement.setAttribute('data-transparency', resolve())
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [transparencyMode, visualEffects, activeThemeId, getActiveTheme])

  // Sync CSS snippets
  useEffect(() => {
    syncSnippets(snippets)
  }, [snippets])

  const resolved = resolveMode(mode)
  return {
    mode,
    setMode,
    resolvedMode: resolved,
    isDark: resolved === 'dark',
    activeThemeId,
  }
}
