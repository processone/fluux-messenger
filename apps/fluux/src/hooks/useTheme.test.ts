import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTheme } from './useTheme'

afterEach(() => {
  cleanup()
  useSettingsStore.setState(useSettingsStore.getInitialState())
  localStorage.clear()
  for (const attr of ['class', 'style', 'data-theme', 'data-motion', 'data-platform', 'data-transparency', 'data-effects']) {
    document.documentElement.removeAttribute(attr)
  }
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
