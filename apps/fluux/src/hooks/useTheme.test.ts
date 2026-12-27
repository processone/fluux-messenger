import { createElement } from 'react'
import { act, cleanup, render, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import { pureTheme } from '@/themes/builtins/pure'
import { DEFAULT_ACCENT_PRESETS } from '@/themes/defaultAccents'
import { ThemeProvider } from '@/providers/ThemeProvider'
import { useTheme } from './useTheme'

const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
// Its PEP sync needs a connected client; these tests read only what the theme hook sends.
vi.mock('@/hooks/useAppearanceSync', () => ({ useAppearanceSync: () => {} }))

const accentProperties = ['--fluux-accent-h', '--fluux-accent-s', '--fluux-accent-l']

function paintedAccent() {
  const style = document.documentElement.style
  return accentProperties.map(name => style.getPropertyValue(name))
}

afterEach(() => {
  cleanup()
  useSettingsStore.setState(useSettingsStore.getInitialState())
  useThemeStore.setState(useThemeStore.getInitialState())
  localStorage.clear()
  for (const attr of ['class', 'style', 'data-theme', 'data-motion', 'data-platform', 'data-cached-panel-shadow', 'data-transparency', 'data-effects']) {
    document.documentElement.removeAttribute(attr)
  }
})

describe('useTheme accent reset', () => {
  // Accent reset regression: clearing the shared store override must repaint the active theme in place.
  it.each(['light', 'dark'] as const)('restores Pure’s %s accent when the override is cleared', mode => {
    useSettingsStore.getState().setThemeMode(mode)
    const theme = useThemeStore.getState()
    theme.setActiveTheme(pureTheme.id)
    const orange = DEFAULT_ACCENT_PRESETS.find(preset => preset.name === 'Orange')!
    const hsl = orange[mode]
    const { result } = renderHook(() => useTheme())

    act(() => theme.setAccentPreset(orange))
    expect(paintedAccent()).toEqual([`${hsl.h}`, `${hsl.s}%`, `${hsl.l}%`])

    act(() => theme.clearAccentPreset())
    expect(paintedAccent()).toEqual(accentProperties.map(name => pureTheme.variables[mode]?.[name]))
    expect(result.current).toMatchObject({ activeThemeId: pureTheme.id, mode })
  })
})

describe('useTheme visual effects', () => {
  const root = document.documentElement

  it('publishes the setting on <html> and follows a live change', () => {
    renderHook(() => useTheme())
    expect(root.dataset.effects).toBe('full')

    act(() => useSettingsStore.getState().setVisualEffects('reduced'))
    expect(root.dataset.effects).toBe('reduced')

    act(() => useSettingsStore.getState().setVisualEffects('full'))
    expect(root.dataset.effects).toBe('full')
  })

  it('makes glass solid while effects are reduced, then restores the transparency choice', () => {
    useSettingsStore.getState().setTransparencyMode('full')
    useSettingsStore.getState().setVisualEffects('reduced')
    renderHook(() => useTheme())
    expect(root.dataset.transparency).toBe('reduced')

    act(() => useSettingsStore.getState().setVisualEffects('full'))
    expect(root.dataset.transparency).toBe('full')
  })
})

// The Android status bar's clock and icons must be light over Fluux's dark theme and dark over its
// light theme, also when the system switches while Fluux is open.
describe('Android status bar theme from ThemeProvider', () => {
  let systemLight = true
  let systemChange: (() => void) | undefined
  let restorePlatform = () => {}
  const originalMatchMedia = window.matchMedia

  function onAndroid() {
    restorePlatform = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    window.matchMedia = ((query: string) => ({
      get matches() { return query === '(prefers-color-scheme: light)' ? systemLight : false },
      media: query,
      addEventListener: (_: string, listener: () => void) => {
        if (query === '(prefers-color-scheme: light)') systemChange = listener
      },
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia
  }

  const statusBarThemes = () => invoke.mock.calls
    .filter(([command]) => command === 'android_status_bar_theme')
    .map(([, args]) => (args as { theme: string }).theme)

  afterEach(() => {
    restorePlatform()
    window.matchMedia = originalMatchMedia
    systemLight = true
    systemChange = undefined
    invoke.mockClear()
  })

  const renderThemeProvider = () => render(createElement(ThemeProvider, null, null))

  it('follows a system switch to dark and back while the theme is on System', async () => {
    onAndroid()
    renderThemeProvider()
    await vi.waitFor(() => expect(statusBarThemes().at(-1)).toBe('light'))

    systemLight = false
    act(() => systemChange?.())
    await vi.waitFor(() => expect(statusBarThemes().at(-1)).toBe('dark'))

    systemLight = true
    act(() => systemChange?.())
    await vi.waitFor(() => expect(statusBarThemes().at(-1)).toBe('light'))
  })

  it('follows Fluux’s own Light or Dark choice over the system theme', async () => {
    onAndroid()
    renderThemeProvider()
    await vi.waitFor(() => expect(statusBarThemes().at(-1)).toBe('light'))

    act(() => useSettingsStore.getState().setThemeMode('dark'))
    await vi.waitFor(() => expect(statusBarThemes().at(-1)).toBe('dark'))

    systemLight = false
    act(() => useSettingsStore.getState().setThemeMode('light'))
    await vi.waitFor(() => expect(statusBarThemes().at(-1)).toBe('light'))
  })

  // Review finding: theme readers such as the chat views must not each send the window a command.
  it('sends nothing from a theme reader other than ThemeProvider', async () => {
    onAndroid()
    renderHook(() => useTheme())
    act(() => useSettingsStore.getState().setThemeMode('dark'))
    systemLight = false
    act(() => useSettingsStore.getState().setThemeMode('system'))
    act(() => systemChange?.())
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(statusBarThemes()).toEqual([])
  })
})
