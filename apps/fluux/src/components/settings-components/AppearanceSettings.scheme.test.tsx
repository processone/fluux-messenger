import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import { pureTheme } from '@/themes/builtins/pure'
import { DEFAULT_ACCENT_PRESETS } from '@/themes/defaultAccents'
import { AppearanceSettings } from './AppearanceSettings'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState())
  useThemeStore.setState(useThemeStore.getInitialState())
  localStorage.clear()
})

// FLM-1975: changing the OS scheme while Appearance is open must refresh both pickers.
it('updates the visible theme swatches and accent dots in both directions in System mode', () => {
  let scheme: 'dark' | 'light' = 'dark'
  const queries = new Map<string, MediaQueryList>()
  const originalMatchMedia = window.matchMedia.bind(window)
  vi.spyOn(window, 'matchMedia').mockImplementation(query => {
    const preference = /^\(prefers-color-scheme: (dark|light)\)$/.exec(query)?.[1]
    if (!preference) return originalMatchMedia(query)
    let list = queries.get(query)
    if (!list) {
      list = Object.defineProperties(new EventTarget(), {
        matches: { get: () => scheme === preference },
        media: { value: query },
      }) as MediaQueryList
      queries.set(query, list)
    }
    return list
  })
  function changeSystemScheme(next: typeof scheme) {
    act(() => {
      scheme = next
      for (const list of queries.values()) {
        list.dispatchEvent(new MediaQueryListEvent('change', { matches: list.matches, media: list.media }))
      }
    })
  }

  render(<AppearanceSettings />)
  const pure = screen.getByRole('button', { name: 'Pure' })
  fireEvent.click(pure)
  const system = screen.getByRole('button', { name: 'settings.system' })
  fireEvent.click(system)

  const orange = DEFAULT_ACCENT_PRESETS.find(preset => preset.name === 'Orange')!
  function expectPalette(mode: typeof scheme) {
    expect(system).toBeVisible()
    expect(system).toHaveAttribute('aria-pressed', 'true')
    const swatches = pure.querySelectorAll<HTMLElement>('[style]')
    const expected = pureTheme.swatches?.[mode]
    if (!expected?.length) throw new Error(`Pure has no ${mode} swatches`)
    expect(swatches).toHaveLength(expected.length)
    for (const [index, color] of expected.entries()) {
      expect(swatches[index]).toHaveStyle({ backgroundColor: color })
    }
    const { h, s, l } = orange[mode]
    expect(screen.getByTitle(orange.name)).toHaveStyle({ backgroundColor: `hsl(${h}, ${s}%, ${l}%)` })
  }

  expectPalette('dark')
  changeSystemScheme('light')
  expectPalette('light')
  changeSystemScheme('dark')
  expectPalette('dark')
})
