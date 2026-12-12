import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { setPlatformForTesting, type PlatformOS, type PlatformShell } from '@/platform'
import { useIosSidebarTouchRelease } from './useIosSidebarTouchRelease'

function SidebarRows() {
  const guard = useIosSidebarTouchRelease()
  const events = { onTouchStart: guard, onTouchMove: guard, onTouchEnd: guard, onTouchCancel: guard }
  return (
    <>
      <button type="button" {...events}>Emma Wilson</button>
      <button type="button" {...events}>James Chen</button>
    </>
  )
}

let restorePlatform = () => {}
afterEach(() => {
  cleanup()
  restorePlatform()
})

function rows(shell: PlatformShell = 'mobile', os: PlatformOS = 'ios') {
  restorePlatform = setPlatformForTesting({ shell, os })
  render(<SidebarRows />)
  return {
    emma: screen.getByRole('button', { name: 'Emma Wilson' }),
    james: screen.getByRole('button', { name: 'James Chen' }),
  }
}

// The simulator's interrupted hold starts in Emma's row and travels 43 CSS px.
const touch = { identifier: -2027015529, clientX: 254, clientY: 198 }
const moved = { ...touch, clientX: touch.clientX + 43 }
const other = { ...touch, identifier: touch.identifier + 1 }
const start = (row: HTMLElement) => fireEvent.touchStart(row, { touches: [touch], changedTouches: [touch] })
const move = (row: HTMLElement) => fireEvent.touchMove(row, { touches: [moved], changedTouches: [moved] })
const end = (row: HTMLElement, changed = moved) => fireEvent.touchEnd(row, { touches: [], changedTouches: [changed] })

describe('Native iOS sidebar interrupted-hold regression', () => {
  it('cancels the tracked release, not movement or a release on another row or touch', () => {
    const { emma, james } = rows()
    start(emma)
    expect(move(emma)).toBe(true)
    expect(end(james)).toBe(true)
    expect(end(emma, { ...other, clientX: moved.clientX })).toBe(true)
    // Crossing the tolerance still counts if the finger returns before lift.
    expect(end(emma, touch)).toBe(false)
  })

  it.each(['emma', 'james'] as const)('keeps the first finger when another starts on %s', secondRow => {
    const nodes = rows()
    start(nodes.emma)
    move(nodes.emma)
    fireEvent.touchStart(nodes[secondRow], { touches: [moved, other], changedTouches: [other] })
    expect(fireEvent.touchEnd(nodes[secondRow], { touches: [moved], changedTouches: [other] })).toBe(true)
    expect(end(nodes.emma, touch)).toBe(false)
  })

  it('clears only on a touchcancel for the tracked row and identifier', () => {
    const { emma, james } = rows()
    start(emma)
    move(emma)
    expect(fireEvent.touchCancel(james, { changedTouches: [moved] })).toBe(true)
    expect(fireEvent.touchCancel(emma, { changedTouches: [other] })).toBe(true)
    expect(end(emma)).toBe(false)

    start(emma)
    move(emma)
    expect(fireEvent.touchCancel(emma, { changedTouches: [moved] })).toBe(true)
    // A terminal replay must not reuse a gesture that has already been canceled.
    expect(end(emma)).toBe(true)
  })

  it('leaves the next touch with slight drift alone', () => {
    const { emma } = rows()
    start(emma)
    move(emma)
    expect(end(emma)).toBe(false)
    start(emma)
    expect(end(emma, { ...touch, clientX: touch.clientX + 6 })).toBe(true)
  })

  it.each([['mobile', 'android'], ['web', 'other'], ['desktop', 'macos']] as const)(
    'does not cancel touch releases on %s/%s', (shell, os) => {
      const { emma } = rows(shell, os)
      start(emma)
      move(emma)
      expect(end(emma)).toBe(true)
    },
  )
})
