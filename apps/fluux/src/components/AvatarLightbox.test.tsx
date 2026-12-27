import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { setPlatformForTesting } from '@/platform'
import { setAndroidStatusBarTheme } from '@/platform/android/statusBar'
import { AvatarLightbox } from './AvatarLightbox'

const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))
vi.mock('./Avatar', () => ({ Avatar: () => null }))

// Review finding: the dark backdrop covers the Android status bar, so its clock and icons must stay light over the light theme.
describe('AvatarLightbox Android status bar', () => {
  it('keeps light status bar icons while open and restores the theme’s icons on close', async () => {
    const restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    try {
      const lastTheme = () => (invoke.mock.lastCall?.[1] as { theme: string } | undefined)?.theme
      setAndroidStatusBarTheme('light')
      await vi.waitFor(() => expect(lastTheme()).toBe('light'))
      const { unmount } = render(<AvatarLightbox identifier="user@x" onClose={() => {}} />)
      await vi.waitFor(() => expect(lastTheme()).toBe('dark'))
      unmount()
      await vi.waitFor(() => expect(lastTheme()).toBe('light'))
    } finally {
      restore()
    }
  })
})

describe('AvatarLightbox Escape handling', () => {
  it('closes on Escape', () => {
    const onClose = vi.fn()
    render(<AvatarLightbox identifier="user@x" onClose={onClose} />)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('consumes Escape so it never reaches the window-level shortcut handler', () => {
    // Same regression guard as ImageLightbox: closing the avatar view with Escape
    // must not also fire the window-level conversation shortcut (scroll-to-bottom).
    const onClose = vi.fn()
    const windowKeydown = vi.fn()
    window.addEventListener('keydown', windowKeydown)
    try {
      render(<AvatarLightbox identifier="user@x" onClose={onClose} />)
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(windowKeydown).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', windowKeydown)
    }
  })
})
