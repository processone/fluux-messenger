import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { HashRouter, useLocation, useNavigationType } from 'react-router'
import type { ReactNode } from 'react'
import { useNavigateToTarget } from './useNavigateToTarget'
import { sourceOf } from '@/utils/listOrigin'

const pane = vi.hoisted(() => ({ mode: 'one' as 'one' | 'two' }))
vi.mock('./usePaneMode', () => ({ getPaneMode: () => pane.mode, isListFirst: () => false }))
vi.mock('@/platform', () => ({ platform: () => ({ shell: 'mobile' }) }))
vi.mock('@/utils/dismissNotification', () => ({ dismissNotification: vi.fn() }))
vi.mock('@fluux/sdk/react', () => ({
  useChatStore: () => vi.fn().mockResolvedValue(undefined),
  useRoomStore: () => vi.fn().mockResolvedValue(undefined),
}))

const wrapper = ({ children }: { children: ReactNode }) => <HashRouter>{children}</HashRouter>
const harness = () => renderHook(() => ({ nav: useNavigateToTarget(), location: useLocation(), type: useNavigationType() }), { wrapper })
const idx = () => (window.history.state as { idx: number }).idx

// FLM-757: on a phone, Back from a chat opened out of Search or Saved pops to that list entry; no
// other entry, and no other layout, inherits that origin.
describe('history of conversations opened from a list', () => {
  beforeEach(() => { pane.mode = 'one'; window.location.hash = '#/search' })
  afterEach(() => { window.location.hash = '' })

  it('tags the entry opened from the list and records the list entry below it', () => {
    const h = harness()
    const source = sourceOf('search')
    act(() => h.result.current.nav.navigateToConversation('a@example.org', undefined, { fromList: source }))
    expect(h.result.current.location.pathname).toBe('/messages/a%40example.org')
    expect(h.result.current.location.state).toEqual({ fromList: source })
    expect(source!.idx).toBe(idx() - 1)
  })

  it('does not tag a notification or deep link for the thread already open from a list', () => {
    const h = harness()
    act(() => h.result.current.nav.navigateToConversation('a@example.org', undefined, { fromList: sourceOf('search') }))
    act(() => h.result.current.nav.navigateToConversation('a@example.org'))
    expect(h.result.current.location.state).toBeNull()
  })

  it('does not tag an open that finishes after the user left the list', () => {
    const h = harness()
    const source = sourceOf('saved')
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org'))
    act(() => h.result.current.nav.navigateToConversation('a@example.org', undefined, { fromList: source }))
    expect(h.result.current.location.state).toBeNull()
  })

  it('replaces the join entry when a room open continues, keeping the same origin', () => {
    const h = harness()
    const source = sourceOf('saved')
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org', undefined, { fromList: source }))
    const joinIdx = idx()
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org', undefined, { fromList: source }))
    expect(idx()).toBe(joinIdx)
    expect(h.result.current.location.state).toEqual({ fromList: source })
  })

  it('records nothing outside the phone layout', () => {
    pane.mode = 'two'
    const h = harness()
    expect(sourceOf('search')).toBeUndefined()
    act(() => h.result.current.nav.navigateToConversation('a@example.org', undefined, { fromList: sourceOf('search') }))
    expect(h.result.current.location.state).toBeNull()
  })
})
