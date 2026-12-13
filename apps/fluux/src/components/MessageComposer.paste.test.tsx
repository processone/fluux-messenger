import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { setPlatformForTesting } from '@/platform'
import * as nativeClipboard from '@/utils/nativeClipboard'
import { useToastStore } from '@/stores/toastStore'
import finderText from './__fixtures__/finder-paste.txt?raw'
import { MessageComposer } from './MessageComposer'

// A trusted macOS Finder paste exposed this text fixture as a File with types
// ['Files'], while the native clipboard also offered Finder's document icon.
function finderClipboard() {
  const file = new File([finderText], 'finder-paste.txt', { type: 'text/plain' })
  return {
    files: [file],
    items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
    types: ['Files'],
  }
}

describe('Safari share-sheet link paste', () => {
  // Safari’s share-sheet Copy exposed only this URI-list item in an iOS WKWebView paste.
  const url = 'http://127.0.0.1:49170/index.html'
  const type = 'text/uri-list'
  const clipboardData = {
    files: [],
    items: [{ kind: 'string', type }],
    types: [type],
    getData: (format: string) => format === type ? url : '',
  }

  it.each([
    { os: 'ios', allowsDefault: true },
    { os: 'android', allowsDefault: false },
  ] as const)('preserves the $os editor’s handling of a URI-only clipboard', async ({ os, allowsDefault }) => {
    const restorePlatform = setPlatformForTesting({ shell: 'mobile', os })
    const onFileSelect = vi.fn()
    try {
      render(<MessageComposer placeholder="Message" onSend={vi.fn()} onFileSelect={onFileSelect} />)
      await act(async () => {
        expect(fireEvent.paste(screen.getByPlaceholderText('Message'), { clipboardData })).toBe(allowsDefault)
      })
      expect(onFileSelect).not.toHaveBeenCalled()
    } finally {
      restorePlatform()
    }
  })

  it('selects one PNG and does not insert its accompanying URI on iOS', async () => {
    const restorePlatform = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    const onFileSelect = vi.fn()
    try {
      // WKWebView exposed this copied logo as image.png alongside the URI-list item.
      const png = new Uint8Array(readFileSync(resolve(__dirname, '../../../../assets/readme/fluux-logo.png')))
      const file = new File([png], 'image.png', { type: 'image/png' })
      render(<MessageComposer placeholder="Message" onSend={vi.fn()} onFileSelect={onFileSelect} />)
      await act(async () => {
        expect(fireEvent.paste(screen.getByPlaceholderText('Message'), {
          clipboardData: {
            ...clipboardData,
            files: [file],
            items: [...clipboardData.items, { kind: 'file', type: file.type, getAsFile: () => file }],
            types: ['Files', type],
          },
        })).toBe(false)
      })
      expect(onFileSelect).toHaveBeenCalledExactlyOnceWith(file)
    } finally {
      restorePlatform()
    }
  })
})

describe('Finder file paste', () => {
  it('selects the original text File before reading the native document icon', async () => {
    const readImage = vi.spyOn(nativeClipboard, 'readClipboardImage').mockResolvedValue(null)
    const onFileSelect = vi.fn()
    const clipboardData = finderClipboard()
    render(<MessageComposer placeholder="Message" onSend={vi.fn()} onFileSelect={onFileSelect} />)

    try {
      await act(async () => {
        expect(fireEvent.paste(screen.getByPlaceholderText('Message'), { clipboardData })).toBe(false)
      })
      expect(onFileSelect).toHaveBeenCalledExactlyOnceWith(clipboardData.files[0])
      expect(readImage).not.toHaveBeenCalled()
    } finally {
      readImage.mockRestore()
    }
  })

  it('still refuses the original file when attachments are disabled', async () => {
    const readImage = vi.spyOn(nativeClipboard, 'readClipboardImage').mockResolvedValue(null)
    const onFileSelect = vi.fn()
    const reason = 'Files cannot be sent in private room messages.'
    useToastStore.setState({ toasts: [] })
    render(<MessageComposer placeholder="Message" onSend={vi.fn()} onFileSelect={onFileSelect}
      attachmentDisabledReason={reason} />)

    try {
      await act(async () => {
        expect(fireEvent.paste(screen.getByPlaceholderText('Message'), {
          clipboardData: finderClipboard(),
        })).toBe(false)
      })
      expect(onFileSelect).not.toHaveBeenCalled()
      expect(readImage).not.toHaveBeenCalled()
      expect(useToastStore.getState().toasts.at(-1)?.message).toBe(reason)
    } finally {
      readImage.mockRestore()
    }
  })
})
