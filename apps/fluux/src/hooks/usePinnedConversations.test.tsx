import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { pinnedStore } from '@fluux/sdk'

const env = { shell: 'web' as 'web' | 'desktop', desktop: true, hover: true }

vi.mock('@/platform', () => ({ platform: () => ({ shell: env.shell }) }))
vi.mock('./useIsDesktop', () => ({ useIsDesktop: () => env.desktop }))
vi.mock('./useHasHover', () => ({ useHasHover: () => env.hover }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))
vi.mock('@fluux/sdk/react', async () => {
  const { useStore } = await import('zustand')
  const sdk = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
  return {
    usePinnedStore: (sel: (s: ReturnType<typeof sdk.pinnedStore.getState>) => unknown) =>
      useStore(sdk.pinnedStore, sel),
  }
})

import { usePinAction, useAppBarShown } from './usePinnedConversations'

// Intent: pin and unpin entries show only where the bar shows (desktop shell, or web at desktop width with a mouse).
describe('usePinAction', () => {
  beforeEach(() => {
    env.shell = 'web'; env.desktop = true; env.hover = true
    pinnedStore.setState({ pins: [] })
  })

  it('offers "Pin to top bar" and then "Unpin from top bar" once toggled', () => {
    const { result } = renderHook(() => usePinAction('a@x.org', 'chat'))
    expect(result.current?.label).toBe('pins.pinToTopBar')
    act(() => result.current!.toggle())
    expect(pinnedStore.getState().pins.map(p => [p.jid, p.kind])).toEqual([['a@x.org', 'chat']])
    expect(result.current?.label).toBe('pins.unpinFromTopBar')
    act(() => result.current!.toggle())
    expect(pinnedStore.getState().pins).toEqual([])
  })

  it('is absent on a narrow web window', () => {
    env.desktop = false
    const { result } = renderHook(() => usePinAction('a@x.org', 'chat'))
    expect(result.current).toBeNull()
  })

  it('is absent on web without a mouse (touch)', () => {
    env.hover = false
    const { result } = renderHook(() => usePinAction('a@x.org', 'room'))
    expect(result.current).toBeNull()
  })

  it('is present in the desktop shell even when the window is narrow or touch-like', () => {
    env.shell = 'desktop'; env.desktop = false; env.hover = false
    const { result } = renderHook(() => useAppBarShown())
    expect(result.current).toBe(true)
  })
})
