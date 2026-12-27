import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { HashRouter, useLocation } from 'react-router'
import type { ReactNode } from 'react'
import { useRouteSync } from './useRouteSync'
import { canPopToParent, historyIndex } from '@/utils/listOrigin'

const pane = vi.hoisted(() => ({ mode: 'one' as 'one' | 'two' }))
vi.mock('./usePaneMode', () => ({ getPaneMode: () => pane.mode, isListFirst: () => false }))
vi.mock('@/platform', () => ({ platform: () => ({ shell: 'mobile' }) }))

const wrapper = ({ children }: { children: ReactNode }) => <HashRouter>{children}</HashRouter>
const harness = () => renderHook(() => ({ route: useRouteSync(), location: useLocation() }), { wrapper })

// FLM-757: pages opened from More, and details opened from a section list, record that screen as
// their parent, so Back pops to it with no second More or list in history.
describe('Back through pages opened from More', () => {
  beforeEach(() => { pane.mode = 'one'; window.location.hash = '#/messages' })
  afterEach(() => { window.location.hash = '' })

  it('pops More, Settings, a category and Profile one entry at a time, never stacking a list twice', async () => {
    const h = harness()
    act(() => h.result.current.route.navigateToMore({ replace: true }))
    const moreIdx = historyIndex()
    act(() => h.result.current.route.navigateToSettings())
    act(() => h.result.current.route.navigateToSettings('encryption'))
    act(() => h.result.current.route.navigateToSettings('encryption', { subPage: 'omemo' }))
    expect(historyIndex()).toBe(moreIdx + 3)
    for (const expected of ['/settings/encryption', '/settings', '/more']) {
      expect(canPopToParent(h.result.current.location.state, historyIndex())).toBe(true)
      act(() => { window.history.back() })
      await vi.waitFor(() => expect(h.result.current.location.pathname).toBe(expected))
    }
    expect(historyIndex()).toBe(moreIdx)
  })

  it('records no parent when the page is entered by replace, so Back falls back to its list', () => {
    const h = harness()
    act(() => h.result.current.route.navigateToSettings('profile', { replace: true }))
    expect(canPopToParent(h.result.current.location.state, historyIndex())).toBe(false)
  })

  it('records nothing outside the phone layout', () => {
    pane.mode = 'two'
    const h = harness()
    act(() => h.result.current.route.navigateToSettings('profile'))
    expect(h.result.current.location.state).toBeNull()
  })
})
