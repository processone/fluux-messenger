import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { RoomRetryNotice } from './RoomRetryNotice'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const long = 'A long private message about the release plan that does not fit on two lines of a narrow window'

describe('RoomRetryNotice', () => {
  // The whole kept text is one step away, by pointer, touch or keyboard, without leaving the room view.
  it('opens the whole kept text in place from its preview', () => {
    render(<RoomRetryNotice retries={[{ id: 'lost-1', body: long }, { id: 'lost-2', body: 'second words' }]}
      onRetry={vi.fn(async () => {})} onDismiss={vi.fn()} blocked={false} />)
    const preview = screen.getByRole('button', { name: long })
    expect(preview).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(preview)
    expect(preview).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'second words' })).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(preview)
    expect(preview).toHaveAttribute('aria-expanded', 'false')
  })

  // Each retry is followed by a fresh room check, so none starts while one is under way.
  it('holds every Retry while one kept text is being sent, and only its Dismiss', () => {
    render(<RoomRetryNotice retries={[{ id: 'lost-1', body: 'first words', sending: true }, { id: 'lost-2', body: 'second words' }]}
      onRetry={vi.fn(async () => {})} onDismiss={vi.fn()} blocked={false} />)
    const retries = screen.getAllByRole('button', { name: 'chat.retry' }) as HTMLButtonElement[]
    const dismisses = screen.getAllByRole('button', { name: 'common.dismiss' }) as HTMLButtonElement[]
    expect(retries.map(button => button.disabled)).toEqual([true, true])
    expect(dismisses.map(button => button.disabled)).toEqual([true, false])
  })
})
