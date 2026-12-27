import { describe, expect, it } from 'vitest'
import { isOpeningDestination, selectedDirectChatId, selectedRoomJid } from './conversationNavigation'

describe('conversation navigation', () => {
  const pending = { activationPending: true, activationTarget: 'next' }

  it('selects the pending destination while the previous list remains active', () => {
    expect(selectedDirectChatId({ ...pending, activeConversationId: 'old' })).toBe('next')
    expect(selectedRoomJid({ ...pending, activeRoomJid: 'old' })).toBe('next')
    expect(isOpeningDestination(pending, 'next')).toBe(true)
    expect(isOpeningDestination(pending, 'old')).toBe(false)
    expect(isOpeningDestination(pending, undefined)).toBe(false)
  })

  it('ignores a retained target after completion or deselection', () => {
    const settled = { ...pending, activationPending: false }
    expect(selectedDirectChatId({ ...settled, activeConversationId: 'active' })).toBe('active')
    expect(selectedRoomJid({ ...settled, activeRoomJid: null })).toBeNull()
    expect(isOpeningDestination(settled, 'next')).toBe(false)
  })
})
