import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { AdvancedSettings } from './AdvancedSettings'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { loadNativeMinimumLevels } from '@/utils/nativeMinimumLevels'

const native = vi.hoisted(() => ({ levels: [] as number[] }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => native.levels }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

beforeEach(() => {
  useAdvancedModeStore.getState().setAdvancedMode(false)
})

describe('AdvancedSettings', () => {
  it.each([false, true])('shows the current advanced mode state (%s) on a stable named switch', enabled => {
    useAdvancedModeStore.getState().setAdvancedMode(enabled)
    render(<AdvancedSettings />)
    expect(screen.getByRole('switch', { name: 'login.advancedMode' }))
      .toHaveAttribute('aria-checked', String(enabled))
  })

  it('keeps the switch reachable through an enable and disable cycle and persists each choice', () => {
    render(<AdvancedSettings />)
    const toggle = screen.getByRole('switch', { name: 'login.advancedMode' })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(useAdvancedModeStore.getState().advancedMode).toBe(true)
    expect(localStorage.getItem('fluux-advanced-mode')).toBe('true')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(localStorage.getItem('fluux-advanced-mode')).toBe('false')
  })

  it('makes tool locations available on demand without hiding the mode control', async () => {
    native.levels = [1, 2, 3]
    await loadNativeMinimumLevels()
    render(<AdvancedSettings />)
    const help = screen.getByRole('button', { name: 'settings.advanced.toolLocations' })
    expect(help).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(help)
    expect(screen.getByText('settings.advanced.consoleSettingsLocation')).toBeVisible()
    expect(screen.getByText('settings.advanced.serverLocation')).toBeVisible()
    expect(screen.getByText('settings.advanced.minimumLocation')).toBeVisible()
    expect(screen.getByRole('switch', { name: 'login.advancedMode' })).toBeVisible()
    fireEvent.click(help)
    expect(screen.getByText('settings.advanced.consoleSettingsLocation')).not.toBeVisible()
  })

  // FLM-1128: only a build that lists a level shows the selector, so only it has a location to point to;
  // the web and phones list none.
  it.each([
    ['a desktop build listing levels', [1, 2, 3], true],
    ['the web or a phone, which list no level', [], false],
  ])('lists the minimum connection level location on %s', async (_build, levels, listed) => {
    native.levels = levels
    await loadNativeMinimumLevels()
    render(<AdvancedSettings />)
    fireEvent.click(screen.getByRole('button', { name: 'settings.advanced.toolLocations' }))
    expect(screen.queryByText('settings.advanced.minimumLocation') !== null).toBe(listed)
  })
})
