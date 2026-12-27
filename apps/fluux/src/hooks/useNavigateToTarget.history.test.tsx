import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { HashRouter, useLocation, useNavigate, useNavigationType } from 'react-router'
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
const harness = () => {
  const h = renderHook(() => ({ nav: useNavigateToTarget(), location: useLocation(), type: useNavigationType(), go: useNavigate() }), { wrapper })
  // Search is a real router entry, so its history key and index exist as they do in the app.
  act(() => { void h.result.current.go('/search') })
  return h
}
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

  it('does not tag a Saved open that finishes after Back and a tap on Rooms reused its history index', async () => {
    const h = harness()
    act(() => { void h.result.current.go('/messages') })
    act(() => { void h.result.current.go('/saved') })
    const source = sourceOf('saved')!
    act(() => { window.history.back() })
    await vi.waitFor(() => expect(h.result.current.location.pathname).toBe('/messages'))
    act(() => { void h.result.current.go('/rooms') })
    expect(idx()).toBe(source.idx)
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

  it('lets system Back from an external open return to the matching list, not to Search', () => {
    const h = harness()
    const before = idx()
    act(() => h.result.current.nav.navigateToConversation('a@example.org'))
    expect(h.result.current.location.pathname).toBe('/messages/a%40example.org')
    expect(h.result.current.location.state).toBeNull()
    // The Search entry became the Chats list, so the entry below the detail is Chats.
    act(() => { window.history.back() })
    return vi.waitFor(() => expect(h.result.current.location.pathname).toBe('/messages')).then(() => expect(idx()).toBe(before))
  })

  it('replaces an external re-open of the same thread instead of stacking it', () => {
    const h = harness()
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org'))
    const at = idx()
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org'))
    expect(idx()).toBe(at)
  })
})
