import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ShortcutHelp } from './ShortcutHelp'
import { UpdateModal } from './UpdateModal'
import { AvatarCropModal } from './AvatarCropModal'
import { AvatarLightbox } from './AvatarLightbox'
import { MessageReactorsSheet } from './conversation/MessageReactorsSheet'
import type { UpdateState } from '@/hooks/useAutoUpdate'
import { XmppConsole } from './XmppConsole'
import { consoleStore, connectionStore } from '@fluux/sdk'

vi.unmock('@fluux/sdk/react')
vi.mock('@fluux/sdk', async original => ({
  ...await original<typeof import('@fluux/sdk')>(),
  // This read-only dialog never sends XML or exports a running client's state.
  useXMPP: () => ({ client: null, sendRawXml: vi.fn() }),
}))

const onClose = vi.fn()
const update: UpdateState = {
  available: true, version: '0.19.0', releaseNotes: null, checking: false,
  downloading: false, progress: 0, downloaded: false, error: null,
}
const reactions = { '👍': ['alice@example.com'], '❤️': ['bob@example.com'] }

// Source: the accepted opening-only plan. These tests own the exact static and
// selected-tab opening targets; browser journeys own Tab traversal and dismissal.
describe('meaningful modal opening focus', () => {
  it('opens Keyboard Shortcuts on its heading without making it a Tab stop', () => {
    render(<ShortcutHelp shortcuts={[]} onClose={onClose} />)
    const heading = screen.getByRole('heading', { level: 2 })
    expect(heading).toHaveFocus()
    expect(heading).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('dialog')).toHaveAccessibleName(heading.textContent!)
  })

  it.each(['available', 'downloading', 'ready'] as const)('opens the %s update on its heading', mode => {
    render(<UpdateModal state={{ ...update, downloading: mode === 'downloading', downloaded: mode === 'ready' }} onDismiss={onClose} onDownload={vi.fn()} onRelaunch={vi.fn()} />)
    const heading = screen.getByRole('heading', { level: 2 })
    expect(heading).toHaveFocus()
    expect(heading).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('dialog')).toHaveAccessibleName(heading.textContent!)
  })

  it('does not retarget focus when update progress changes', () => {
    const props = { state: update, onDismiss: onClose, onDownload: vi.fn(), onRelaunch: vi.fn() }
    const { rerender } = render(<UpdateModal {...props} />)
    const heading = screen.getByRole('heading', { level: 2 })
    expect(heading).toHaveFocus()
    const close = screen.getByRole('button', { name: /close/i })
    close.focus()
    rerender(<UpdateModal {...props} state={{ ...update, progress: 42 }} />)
    expect(close).toHaveFocus()
  })

  it('opens the Avatar editor on its heading', () => {
    render(<AvatarCropModal isOpen onClose={onClose} onSave={async () => {}} />)
    const heading = screen.getByRole('heading', { level: 2 })
    expect(heading).toHaveFocus()
    expect(heading).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('dialog')).toHaveAccessibleName(heading.textContent!)
  })

  it.each([undefined, '/demo/avatar-emma.webp'])('opens avatar preview %s on a named image', avatarUrl => {
    render(<AvatarLightbox identifier="alice@example.com" name="Alice" avatarUrl={avatarUrl} onClose={onClose} />)
    const preview = screen.getByRole('img', { name: 'Alice' })
    expect(preview).toHaveFocus()
    expect(preview).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Alice')
  })

  it('names the preview from the identifier when no display name exists', () => {
    render(<AvatarLightbox identifier="alice@example.com" onClose={onClose} />)
    expect(screen.getByRole('img', { name: 'alice@example.com' })).toHaveFocus()
  })

  it('opens Reactions on the selected tab, not the first tab', () => {
    const props = { reactions, initialEmoji: '❤️', getReactorName: (id: string) => id, onClose }
    const { rerender } = render(<MessageReactorsSheet {...props} />)
    expect(screen.getByRole('tab', { name: '❤️ 1' })).toHaveFocus()
    const close = screen.getByRole('button', { name: /close/i })
    close.focus()
    rerender(<MessageReactorsSheet {...props} reactions={{ ...reactions, '👍': ['alice@example.com', 'carol@example.com'] }} />)
    expect(close).toHaveFocus()
    fireEvent.click(screen.getByRole('tab', { name: '👍 2' }))
    expect(screen.getByRole('tab', { name: '👍 2' })).toHaveAttribute('aria-selected', 'true')
    expect(close).toHaveFocus()
  })

  it('opens Server Information on its heading', () => {
    consoleStore.getState().setOpen(true)
    connectionStore.getState().setServerInfo({ domain: 'fluux.chat', identities: [{ category: 'server', type: 'im', name: 'ejabberd' }], features: ['urn:xmpp:mam:2'] })
    const { unmount, rerender } = render(<XmppConsole />)
    try {
      const opener = screen.getByRole('button', { name: 'console.serverInfo' })
      opener.focus()
      fireEvent.click(opener)
      const heading = screen.getByRole('heading', { name: 'console.serverInformation' })
      expect(heading).toHaveFocus()
      expect(heading).toHaveAttribute('tabindex', '-1')
      expect(screen.getByRole('dialog')).toHaveAccessibleName(heading.textContent!)
      const close = screen.getAllByRole('button', { name: /close/i })[0]
      close.focus()
      rerender(<XmppConsole />)
      expect(close).toHaveFocus()
    } finally {
      unmount()
      consoleStore.getState().setOpen(false)
      connectionStore.getState().setServerInfo(null)
    }
  })

  it('uses the heading when Reactions has no tabs', () => {
    render(<MessageReactorsSheet reactions={{}} initialEmoji="❤️" getReactorName={id => id} onClose={onClose} />)
    const heading = screen.getByRole('heading', { level: 2 })
    expect(heading).toHaveFocus()
    expect(heading).toHaveAttribute('tabindex', '-1')
  })
})
