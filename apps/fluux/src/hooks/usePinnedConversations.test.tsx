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

import { toggleConversationPin, usePinAction, useAppBarShown } from './usePinnedConversations'

// FLM-1426: chat and room pin actions work independently of the app bar and use the same account list.
describe('usePinAction', () => {
  beforeEach(() => {
    env.shell = 'web'; env.desktop = true; env.hover = true
    pinnedStore.setState({ pins: [] })
  })

  it('pins a chat by its bare address on narrow web and unpins it from the same action', () => {
    env.desktop = false
    const { result } = renderHook(() => usePinAction('emma@fluux.chat/phone', 'chat'))
    expect(result.current?.label).toBe('pins.pinChat')
    act(() => result.current!.toggle())
    expect(pinnedStore.getState().pins.map(p => [p.jid, p.kind])).toEqual([['emma@fluux.chat', 'chat']])
    expect(result.current?.label).toBe('pins.unpinChat')
    act(() => result.current!.toggle())
    expect(pinnedStore.getState().pins).toEqual([])
  })

  it('pins a room independently of the hover gate and leaves a different kind alone', () => {
    env.hover = false
    const room = 'design@conference.fluux.chat'
    const { result } = renderHook(() => usePinAction(room, 'room'))
    expect(result.current?.label).toBe('pins.pinRoom')
    act(() => result.current!.toggle())
    expect(result.current?.label).toBe('pins.unpinRoom')
    const { result: chat } = renderHook(() => usePinAction(room, 'chat'))
    expect(chat.current).toBeNull()
    expect(pinnedStore.getState().pins).toEqual([{ jid: room, kind: 'room' }])
  })

  it('keeps XMPP service chats pinnable from both the menu and the shared shortcut action', () => {
    const service = 'conference.fluux.chat'
    const { result } = renderHook(() => usePinAction(service, 'chat'))
    expect(result.current?.label).toBe('pins.pinChat')
    act(() => result.current!.toggle())
    expect(pinnedStore.getState().pins).toEqual([{ jid: service, kind: 'chat' }])
    act(() => toggleConversationPin(service, 'chat'))
    expect(pinnedStore.getState().pins).toEqual([])
  })

  it('offers no action without a valid conversation address', () => {
    expect(renderHook(() => usePinAction('', 'chat')).result.current).toBeNull()
  })

  it('is present in the desktop shell even when the window is narrow or touch-like', () => {
    env.shell = 'desktop'; env.desktop = false; env.hover = false
    const { result } = renderHook(() => useAppBarShown())
    expect(result.current).toBe(true)
  })
})
