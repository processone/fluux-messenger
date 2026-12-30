// @vitest-environment happy-dom
import { StrictMode, Suspense } from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { XMPPClient } from '../core/XMPPClient'
import { savedStore } from '../stores/savedStore'
import { XMPPProvider } from './XMPPProvider'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function trackBindings() {
  const active = new Set<() => void>()
  const subscribe = savedStore.subscribe.bind(savedStore)
  vi.spyOn(savedStore, 'subscribe').mockImplementation(listener => {
    const stop = subscribe(listener)
    active.add(stop)
    return () => {
      active.delete(stop)
      stop()
    }
  })
  return active
}

it('only binds a provider that commits, even when the first render suspends', () => {
  const active = trackBindings()
  const pending = new Promise<never>(() => {})
  function Loading(): never { throw pending }
  const tree = (loading: boolean) => (
    <StrictMode>
      <Suspense fallback="Loading">
        <XMPPProvider>{loading ? <Loading /> : 'Ready'}</XMPPProvider>
      </Suspense>
    </StrictMode>
  )
  const view = render(tree(true))
  expect(screen.getByText('Loading')).toBeDefined()
  expect(active.size).toBe(0)
  view.rerender(tree(false))
  expect(screen.getByText('Ready')).toBeDefined()
  expect(active.size).toBe(1)
  view.unmount()
  expect(active.size).toBe(0)
})

it('binds a standalone client immediately and releases it on destroy', () => {
  const active = trackBindings()
  const client = new XMPPClient()
  try {
    expect(active.size).toBe(1)
  } finally {
    client.destroy()
  }
  expect(active.size).toBe(0)
})
