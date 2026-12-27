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

// FLM-757: on a phone every open records its parent in its history entry, so Back (app, iOS swipe
// or Android) pops to it and no earlier entry is rewritten; other layouts keep a plain push.
describe('history of conversations opened on a phone', () => {
  beforeEach(() => { pane.mode = 'one'; window.location.hash = '#/search' })
  afterEach(() => { window.location.hash = '' })

  it('records the list entry as the parent of a conversation opened from it', () => {
    const h = harness()
    const source = sourceOf('search')!
    act(() => h.result.current.nav.navigateToConversation('a@example.org', undefined, { fromList: source }))
    expect(h.result.current.location.pathname).toBe('/messages/a%40example.org')
    expect(h.result.current.location.state).toEqual({ back: source })
    expect(source.idx).toBe(idx() - 1)
  })

  it('puts the Chats list below a notification, keeping the Search entry underneath it', async () => {
    const h = harness()
    const searchIdx = idx()
    act(() => h.result.current.nav.navigateToConversation('a@example.org'))
    expect(idx()).toBe(searchIdx + 2)
    expect((h.result.current.location.state as { back: { idx: number } }).back.idx).toBe(searchIdx + 1)
    act(() => { window.history.back() })
    await vi.waitFor(() => expect(h.result.current.location.pathname).toBe('/messages'))
    act(() => { window.history.back() })
    await vi.waitFor(() => expect(h.result.current.location.pathname).toBe('/search'))
  })

  it('does nothing for a notification about the thread already on screen', () => {
    const h = harness()
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org'))
    const at = idx()
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org'))
    expect(idx()).toBe(at)
  })

  it('pushes the Chats list above a thread opened from Search when a notification names that same thread', async () => {
    const h = harness()
    const searchIdx = idx()
    act(() => h.result.current.nav.navigateToConversation('a@example.org', undefined, { fromList: sourceOf('search')! }))
    expect(idx()).toBe(searchIdx + 1)
    act(() => h.result.current.nav.navigateToConversation('a@example.org'))
    expect(idx()).toBe(searchIdx + 3)
    expect(h.result.current.location.pathname).toBe('/messages/a%40example.org')
    act(() => { window.history.back() })
    await vi.waitFor(() => expect(h.result.current.location.pathname).toBe('/messages'))
    act(() => { window.history.back() })
    await vi.waitFor(() => expect(h.result.current.location.pathname).toBe('/messages/a%40example.org'))
    act(() => { window.history.back() })
    await vi.waitFor(() => expect(h.result.current.location.pathname).toBe('/search'))
  })

  it('does not record a Saved source for an open that finishes after Back and a tap on Rooms reused its index', async () => {
    const h = harness()
    act(() => { void h.result.current.go('/messages') })
    act(() => { void h.result.current.go('/saved') })
    const source = sourceOf('saved')!
    act(() => { window.history.back() })
    await vi.waitFor(() => expect(h.result.current.location.pathname).toBe('/messages'))
    act(() => { void h.result.current.go('/rooms') })
    expect(idx()).toBe(source.idx)
    act(() => h.result.current.nav.navigateToConversation('a@example.org', undefined, { fromList: source }))
    expect((h.result.current.location.state as { back: { list?: string } }).back.list).toBeUndefined()
  })

  it('replaces the join entry when a room open continues, keeping the same parent', () => {
    const h = harness()
    const source = sourceOf('saved')!
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org', undefined, { fromList: source }))
    const joinIdx = idx()
    act(() => h.result.current.nav.navigateToRoom('r@conference.example.org', undefined, { fromList: source }))
    expect(idx()).toBe(joinIdx)
    expect(h.result.current.location.state).toEqual({ back: source })
  })

  it('is a plain push outside the phone layout', () => {
    pane.mode = 'two'
    const h = harness()
    const before = idx()
    act(() => h.result.current.nav.navigateToConversation('a@example.org', undefined, { fromList: sourceOf('search') }))
    expect(idx()).toBe(before + 1)
    expect(h.result.current.location.state).toBeNull()
  })
})
