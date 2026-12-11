import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { setPlatformForTesting, type PlatformOS, type PlatformShell } from '@/platform'
import { useIosSidebarTouchRelease } from './useIosSidebarTouchRelease'

function SidebarRows() {
  const guard = useIosSidebarTouchRelease()
  const events = { onTouchStart: guard, onTouchMove: guard, onTouchEnd: guard, onTouchCancel: guard }
  return (
    <>
      <button {...events}>Emma Wilson</button>
      <button {...events}>James Chen</button>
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
const start = (row: HTMLElement) => fireEvent.touchStart(row, { touches: [touch], changedTouches: [touch] })
const move = (row: HTMLElement) => fireEvent.touchMove(row, { touches: [moved], changedTouches: [moved] })
const end = (row: HTMLElement, changed = moved) => fireEvent.touchEnd(row, { touches: [], changedTouches: [changed] })

describe('Native iOS sidebar interrupted-hold regression', () => {
  it('cancels the tracked release, not movement or a release on another row or touch', () => {
    const { emma, james } = rows()
    start(emma)
    expect(move(emma)).toBe(true)
    expect(end(james)).toBe(true)
    expect(end(emma, { ...moved, identifier: touch.identifier + 1 })).toBe(true)
    // Crossing the tolerance still counts if the finger returns before lift.
    expect(end(emma, touch)).toBe(false)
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
