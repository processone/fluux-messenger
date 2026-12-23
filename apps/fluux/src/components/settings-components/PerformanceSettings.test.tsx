import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { PerformanceSettings } from './PerformanceSettings'
import { useSettingsStore } from '@/stores/settingsStore'
import { setPlatformForTesting, type PlatformOS } from '@/platform'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

let restorePlatform: (() => void) | undefined
afterEach(() => {
  restorePlatform?.()
  restorePlatform = undefined
  useSettingsStore.setState(useSettingsStore.getInitialState())
})

describe('PerformanceSettings', () => {
  it('turns visual effects off and back on from one named switch', () => {
    render(<PerformanceSettings />)
    const toggle = screen.getByRole('switch', { name: 'settings.visualEffectsSection' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(useSettingsStore.getState().visualEffects).toBe('reduced')

    fireEvent.click(toggle)
    expect(useSettingsStore.getState().visualEffects).toBe('full')
  })

  it.each<[PlatformOS, boolean]>([['linux', true], ['macos', false], ['windows', false]])(
    'explains the default on %s: %s', (os, shown) => {
      restorePlatform = setPlatformForTesting({ shell: 'desktop', os })
      render(<PerformanceSettings />)
      expect(screen.queryByText('settings.performance.softwareRenderingNote') !== null).toBe(shown)
    })
})
