import { act, fireEvent, render, screen } from '@testing-library/react'
import { Hash } from 'lucide-react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { Tooltip } from '../Tooltip'
import { IconRailNavLink } from './IconRailNavLink'
import { MessagesHeaderActions } from './MessagesHeaderActions'

let restorePlatform: () => void

beforeEach(() => {
  vi.stubGlobal('innerWidth', 1024)
  vi.useFakeTimers()
})

afterEach(() => {
  restorePlatform()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// Native mobile sidebar request: neither focus nor compatibility mouse events should open a hint.
it('keeps wide native mobile sidebar actions usable without their tooltips', async () => {
  restorePlatform = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
  const navigate = vi.fn()
  const newMessage = vi.fn()
  render(
    <MemoryRouter>
      <IconRailNavLink icon={Hash} label="Rooms" view="rooms" pathPrefix="/rooms" onNavigate={navigate} />
      <MessagesHeaderActions showArchived={false} onToggleArchived={() => {}} onNewMessage={newMessage} />
      <Tooltip content="Close dialog"><button type="button">Close</button></Tooltip>
    </MemoryRouter>,
  )

  const rooms = screen.getByRole('button', { name: 'Rooms' })
  fireEvent.mouseOver(rooms)
  fireEvent.click(rooms)
  await act(() => vi.advanceTimersByTimeAsync(500))
  expect(navigate).toHaveBeenCalledWith('rooms')
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

  const create = screen.getByRole('button', { name: 'New message' })
  act(() => create.focus())
  fireEvent.click(create)
  await act(() => vi.advanceTimersByTimeAsync(700))
  expect(newMessage).toHaveBeenCalledOnce()
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

  act(() => screen.getByRole('button', { name: 'Close' }).focus())
  await act(() => vi.advanceTimersByTimeAsync(700))
  expect(screen.getByRole('tooltip')).toHaveTextContent('Close dialog')
})

// The native mobile sidebar request leaves the desktop app's existing hint intact.
it('still shows the rail tooltip on desktop hover', async () => {
  restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
  render(
    <MemoryRouter>
      <IconRailNavLink icon={Hash} label="Rooms" view="rooms" pathPrefix="/rooms" onNavigate={() => {}} />
    </MemoryRouter>,
  )

  fireEvent.mouseOver(screen.getByRole('button', { name: 'Rooms' }))
  await act(() => vi.advanceTimersByTimeAsync(500))
  expect(screen.getByRole('tooltip')).toHaveTextContent('Rooms')
})
