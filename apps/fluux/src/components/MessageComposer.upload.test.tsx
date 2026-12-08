// Intent: requested change, show a ring that fills with the percentage while a file uploads.
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MessageComposer } from './MessageComposer'

describe('MessageComposer upload ring', () => {
  it('fills with the upload percentage', () => {
    const composer = (progress: number) => (
      <MessageComposer placeholder="Message" onSend={vi.fn()}
        uploadState={{ isUploading: true, progress, error: null, clearError: vi.fn() }} />
    )
    const view = render(composer(0))
    expect(screen.getByTestId('upload-ring')).toBeInTheDocument()
    expect(screen.queryByTestId('upload-ring-fill')).not.toBeInTheDocument()

    view.rerender(composer(35))
    expect(screen.getByTestId('upload-ring-fill')).toHaveAttribute('stroke-dasharray', '35 100')

    view.rerender(composer(100))
    expect(screen.getByTestId('upload-ring-fill')).not.toHaveAttribute('stroke-dasharray')
  })
})
