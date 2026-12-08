import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MessageComposer } from './MessageComposer'

describe('MessageComposer upload ring (#2195)', () => {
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

describe('MessageComposer cancel upload', () => {
  const file = new File(['jpeg'], 'holiday.jpg', { type: 'image/jpeg' })
  const composer = (staged: File | null, cancel: () => void) => (
    <MessageComposer placeholder="Message" onSend={vi.fn()}
      pendingAttachment={staged ? { file: staged } : null} onRemovePendingAttachment={vi.fn()}
      uploadState={{ isUploading: true, progress: 40, file, error: null, clearError: vi.fn(), cancel }} />
  )

  // Intent: while the staged file uploads, its remove button cannot stop it, so Cancel upload takes its place.
  it('replaces the remove button of the uploading file', () => {
    const cancel = vi.fn()
    render(composer(file, cancel))
    expect(screen.queryByRole('button', { name: 'chat.removeAttachment' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'upload.cancelUpload' }))
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  // Intent: switching conversation drops the preview while the upload runs; Cancel stays reachable.
  it('stays reachable when the uploading file is no longer staged', () => {
    const other = new File(['pdf'], 'notes.pdf', { type: 'application/pdf' })
    const view = render(composer(null, vi.fn()))
    expect(screen.getByText('upload.uploadingFile')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'upload.cancelUpload' })).toBeInTheDocument()

    view.rerender(composer(other, vi.fn()))
    expect(screen.getByRole('button', { name: 'chat.removeAttachment' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'upload.cancelUpload' })).toBeInTheDocument()
  })
})
