import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { consoleStore } from '@fluux/sdk'
import { XmppConsole } from './XmppConsole'

vi.mock('@fluux/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@fluux/sdk')>(),
  useXMPP: () => ({ client: null, sendRawXml: vi.fn() }),
}))

vi.mock('@tanstack/react-virtual', async importOriginal => {
  const actual = await importOriginal<typeof import('@tanstack/react-virtual')>()
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) => actual.useVirtualizer({
      ...options,
      // Happy DOM has no layout; give the real virtualizer a visible viewport.
      observeElementRect: (_virtualizer, report) => report({ width: 1200, height: 240 }),
    }),
  }
})

afterEach(() => {
  cleanup()
  consoleStore.getState().reset()
})

// Roadmap: copy one complete stanza, including XML that uses the raw row preview.
it('copies a complete packet when the console falls back to a one-line preview', async () => {
  const xml = '<features xmlns="http://etherx.jabber.org/streams">\n<bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/>\n</features>'
  const console = consoleStore.getState()
  console.setOpen(true)
  console.addPacket('incoming', xml)
  await navigator.clipboard.writeText('Previous clipboard text')

  render(<XmppConsole />)
  fireEvent.click(screen.getByRole('button', { name: 'other', exact: true }))
  fireEvent.click(await screen.findByRole('button', { name: 'console.copyStanza' }))

  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(xml))
})
