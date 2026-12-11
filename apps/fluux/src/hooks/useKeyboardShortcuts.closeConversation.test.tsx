import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { setPlatformForTesting } from '@/platform'
import { useKeyboardShortcuts } from './useKeyboardShortcuts'

const nothing = () => {}
const options = {
  onToggleShortcutHelp: nothing,
  onToggleConsole: nothing,
  onOpenSettings: nothing,
  onCreateQuickChat: nothing,
  onOpenCommandPalette: nothing,
  onOpenPresenceMenu: nothing,
  sidebarView: 'messages' as const,
  onSidebarViewChange: nothing,
  navigateToMessages: nothing,
  navigateToRooms: nothing,
}

function press(modifiers: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { key: 'w', cancelable: true, ...modifiers })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

// FLM-1465: this command belongs only to native desktop and only to its exact platform chord.
describe('Close conversation key dispatch', () => {
  let restore = nothing
  afterEach(() => restore())

  it.each([
    ['macos', { metaKey: true }, { ctrlKey: true }],
    ['windows', { ctrlKey: true }, { metaKey: true }],
    ['linux', { ctrlKey: true }, { metaKey: true }],
  ] as const)('accepts one fresh exact chord on %s', (os, exact, wrong) => {
    restore = setPlatformForTesting({ shell: 'desktop', os })
    const onCloseConversation = vi.fn()
    renderHook(() => useKeyboardShortcuts({ ...options, onCloseConversation }))

    for (const modifiers of [{}, wrong, { ...exact, ...wrong }, { ...exact, shiftKey: true },
      { ...exact, altKey: true }, { ...exact, repeat: true }, { ...exact, isComposing: true }]) {
      expect(press(modifiers)).toBe(false)
    }
    expect(onCloseConversation).not.toHaveBeenCalled()
    expect(press(exact)).toBe(true)
    expect(onCloseConversation).toHaveBeenCalledOnce()
  })

  it.each([
    { shell: 'web', os: 'macos' },
    { shell: 'web', os: 'windows' },
    { shell: 'mobile', os: 'ios' },
    { shell: 'mobile', os: 'android' },
  ] as const)('leaves both chords untouched on $shell/$os', host => {
    restore = setPlatformForTesting(host)
    const onCloseConversation = vi.fn()
    renderHook(() => useKeyboardShortcuts({ ...options, onCloseConversation }))

    expect(press({ metaKey: true })).toBe(false)
    expect(press({ ctrlKey: true })).toBe(false)
    expect(onCloseConversation).not.toHaveBeenCalled()
  })
})
