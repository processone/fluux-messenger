import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import { pureTheme } from '@/themes/builtins/pure'
import { DEFAULT_ACCENT_PRESETS } from '@/themes/defaultAccents'
import { useTheme } from './useTheme'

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
