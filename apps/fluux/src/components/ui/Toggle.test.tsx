import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Toggle } from './Toggle'

describe('Toggle', () => {
  it('exposes role=switch + aria-checked and toggles on click', () => {
    const onChange = vi.fn()
    render(<Toggle checked={false} onChange={onChange} aria-label="Sounds" />)
    const sw = screen.getByRole('switch', { name: 'Sounds' })
    expect(sw).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(sw)
    expect(onChange).toHaveBeenCalledWith(true)
  })
  it('does not fire onChange when disabled', () => {
    const onChange = vi.fn()
    render(<Toggle checked={false} onChange={onChange} disabled aria-label="Sounds" />)
    fireEvent.click(screen.getByRole('switch'))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows cursor-wait (not cursor-not-allowed) while loading, even when also disabled', () => {
    // The async-pending affordance: a toggle mid-operation reads as "busy",
    // not "blocked". EncryptionSettings drives both at once (disabled covers
    // isToggling AND the PEP gate), so cursor-wait must win over the
    // disabled cursor-not-allowed.
    const onChange = vi.fn()
    render(<Toggle checked onChange={onChange} disabled loading aria-label="Sounds" />)
    const sw = screen.getByRole('switch', { name: 'Sounds' })
    expect(sw.className).toContain('cursor-wait')
    expect(sw.className).not.toContain('cursor-not-allowed')
  })

  it('does not fire onChange while loading', () => {
    const onChange = vi.fn()
    render(<Toggle checked={false} onChange={onChange} loading aria-label="Sounds" />)
    fireEvent.click(screen.getByRole('switch'))
    expect(onChange).not.toHaveBeenCalled()
  })
  it('can keep a busy keyboard switch focusable without accepting activation', () => {
    const onChange = vi.fn()
    const view = render(<Toggle checked={false} onChange={onChange} preserveFocusWhileLoading aria-label="Sounds" />)
    const toggle = screen.getByRole('switch', { name: 'Sounds' })
    toggle.focus()
    view.rerender(<Toggle checked={false} onChange={onChange} loading preserveFocusWhileLoading aria-label="Sounds" />)
    expect(toggle).not.toBeDisabled()
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    expect(toggle).toHaveFocus()
    fireEvent.click(toggle)
    expect(onChange).not.toHaveBeenCalled()
    view.rerender(<Toggle checked={false} onChange={onChange} preserveFocusWhileLoading aria-label="Sounds" />)
    expect(toggle).toHaveFocus()
    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('draws the off state as an outline and thumb in the muted tone, and the on state as a fill', () => {
    const view = render(<Toggle checked={false} onChange={vi.fn()} aria-label="Sounds" />)
    const track = screen.getByRole('switch')
    const thumb = track.querySelector('span')!
    expect(track).toHaveClass('ring-fluux-muted', 'ring-inset')
    expect(thumb).toHaveClass('bg-fluux-muted')

    view.rerender(<Toggle checked onChange={vi.fn()} aria-label="Sounds" />)
    expect(track).toHaveClass('bg-fluux-brand')
    expect(track).not.toHaveClass('ring-fluux-muted')
    expect(thumb).toHaveClass('bg-white')
  })
})
