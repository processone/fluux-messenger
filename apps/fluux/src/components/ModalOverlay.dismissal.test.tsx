// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, cleanup, fireEvent, act } from '@testing-library/react'
import { ModalOverlay } from './ModalOverlay'
import { MODAL_EXIT_MS } from '@/hooks/useModalTransition'

beforeEach(() => { vi.useFakeTimers(); document.documentElement.setAttribute('data-motion', 'full') })
afterEach(() => { cleanup(); vi.useRealTimers(); document.documentElement.removeAttribute('data-motion') })

function open() {
  const opener = document.createElement('button')
  document.body.appendChild(opener)
  opener.focus()
  const onClose = vi.fn()
  const view = render(
    <ModalOverlay onClose={onClose} panelProps={{ role: 'dialog', 'aria-modal': true }}>
      <button type="button">inside</button>
    </ModalOverlay>,
  )
  return { opener, onClose, ...view }
}

// The panel fades for MODAL_EXIT_MS on a timer that may fire late. Hand-over of focus and
// of modal ownership must not wait for it.
describe('ModalOverlay dismissal', () => {
  it('returns focus and releases the fading panel when Escape is pressed, before the exit timer', () => {
    const { opener, onClose, container } = open()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.activeElement).toBe(opener)
    expect(container.querySelector('[role="dialog"]')?.hasAttribute('inert')).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(MODAL_EXIT_MS) })
    expect(onClose).toHaveBeenCalledTimes(1)
    opener.remove()
  })

  it('does not pull focus back into the fading panel when the window regains focus', () => {
    const { opener } = open()
    fireEvent.keyDown(document, { key: 'Escape' })
    opener.blur()
    fireEvent(window, new Event('focus'))
    expect(document.activeElement).not.toBe(document.querySelector('[role="dialog"]'))
    expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(false)
    opener.remove()
  })

  it('keeps the fading overlay clickable but lets no press on it take focus', () => {
    const { container } = open()
    const overlay = container.querySelector('[data-modal="true"]')!
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(overlay.hasAttribute('inert')).toBe(false)
    expect(fireEvent.mouseDown(overlay.querySelector('button[aria-hidden="true"]')!)).toBe(false)
  })

  it('stays modal until dismissal starts', () => {
    const { container } = open()
    expect(container.querySelector('[role="dialog"]')?.hasAttribute('inert')).toBe(false)
  })
})
