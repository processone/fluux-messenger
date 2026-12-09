import { describe, it, expect, beforeEach, vi, onTestFinished } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { AdvancedSettings } from './AdvancedSettings'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { setPlatformForTesting } from '@/platform'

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

  it('makes tool locations available on demand without hiding the mode control', () => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    onTestFinished(restore)
    render(<AdvancedSettings />)
    const help = screen.getByRole('button', { name: 'settings.advanced.toolLocations' })
    expect(help).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(help)
    expect(screen.getByText('settings.advanced.consoleLocation')).toBeVisible()
    expect(screen.getByText('settings.advanced.serverLocation')).toBeVisible()
    expect(screen.getByText('settings.advanced.minimumLocation')).toBeVisible()
    expect(screen.getByRole('switch', { name: 'login.advancedMode' })).toBeVisible()
    fireEvent.click(help)
    expect(screen.getByText('settings.advanced.consoleLocation')).not.toBeVisible()
  })

  // FLM-1128: the web build offers no minimum, so it has no location to point to.
  it.each([['desktop', true], ['web', false]] as const)('lists the minimum connection level location on %s: %s', (shell, listed) => {
    const restore = setPlatformForTesting(shell === 'web' ? { shell } : { shell, os: 'linux' })
    try {
      render(<AdvancedSettings />)
      fireEvent.click(screen.getByRole('button', { name: 'settings.advanced.toolLocations' }))
      expect(screen.queryByText('settings.advanced.minimumLocation') !== null).toBe(listed)
    } finally { restore() }
  })
})
