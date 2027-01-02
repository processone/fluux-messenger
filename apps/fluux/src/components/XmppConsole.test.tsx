import i18n from 'i18next'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { consoleStore } from '@fluux/sdk'
import { useToastStore } from '@/stores/toastStore'
import { ToastContainer } from './ToastContainer'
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
  const { toasts, removeToast } = useToastStore.getState()
  toasts.forEach(({ id }) => removeToast(id))
  vi.restoreAllMocks()
})

it('copies a complete packet when the console falls back to a one-line preview', async () => {
  const xml = '<features xmlns="http://etherx.jabber.org/streams">\n<bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/>\n</features>'
  const console = consoleStore.getState()
  console.setOpen(true)
  console.addPacket('incoming', xml)
  await navigator.clipboard.writeText('Previous clipboard text')

  render(<XmppConsole />)
  fireEvent.click(screen.getByRole('button', { name: 'other' }))
  fireEvent.click(await screen.findByRole('button', { name: 'console.copyStanza' }))

  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(xml))
})

it('takes Copy stanza from the selected packet even after navigating from its disclosure', async () => {
  const { setOpen, addPacket } = consoleStore.getState()
  setOpen(true)
  addPacket('incoming', '<message from="emma@fluux.chat/phone"><body>Design office hours</body></message>')
  addPacket('outgoing', '<iq to="conference.fluux.chat" id="disco-42" type="get"><query xmlns="http://jabber.org/protocol/disco#info"/></iq>')
  const { container } = render(<XmppConsole />)
  const firstPacket = await screen.findByRole('button', { name: /emma/ })
  const [firstCopy, secondCopy] = screen.getAllByRole('button', { name: 'console.copyStanza' })
  const log = container.querySelector<HTMLElement>('.xmpp-console-log')!

  log.focus()
  fireEvent.keyDown(log, { key: 'ArrowDown' })
  expect(fireEvent.keyDown(log, { key: 'Tab' })).toBe(false)
  expect(firstCopy).toHaveFocus()
  fireEvent.keyDown(firstCopy, { key: 'Tab', shiftKey: true })
  expect(firstPacket).toHaveFocus()
  expect(fireEvent.keyDown(firstPacket, { key: 'Tab', shiftKey: true })).toBe(true)

  fireEvent.keyDown(firstPacket, { key: 'ArrowDown' })
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
  expect(secondCopy).toHaveFocus()
})

it('keeps log navigation from handling keys on a focused Copy stanza button', async () => {
  const { setOpen, addPacket } = consoleStore.getState()
  setOpen(true)
  addPacket('incoming', '<message from="emma@fluux.chat/phone"><body>Design office hours</body></message>')
  addPacket('outgoing', '<iq to="conference.fluux.chat" id="disco-42" type="get"><query xmlns="http://jabber.org/protocol/disco#info"/></iq>')

  render(<XmppConsole />)
  fireEvent.click(await screen.findByRole('button', { name: /emma/ }))
  const [copy] = await screen.findAllByRole('button', { name: 'console.copyStanza' })
  copy.focus()
  fireEvent.keyDown(copy, { key: 'ArrowDown' })
  expect(screen.queryByRole('button', { name: 'console.goToLive' })).not.toBeInTheDocument()
  expect(fireEvent.keyDown(copy, { key: 'Enter' })).toBe(true)
})

it.each([
  { direction: 'incoming', fallback: 'returns false' },
  { direction: 'outgoing', fallback: 'throws' },
] as const)('reports a refused $direction copy and removes the fallback textarea when it $fallback', async ({ direction, fallback }) => {
  const xml = '<message type="chat"><body>Design office hours</body></message>'
  const { setOpen, addPacket } = consoleStore.getState()
  setOpen(true)
  addPacket(direction, xml)
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new DOMException('Clipboard denied', 'NotAllowedError'))
  const descriptor = Object.getOwnPropertyDescriptor(document, 'execCommand')
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: () => {
      if (fallback === 'throws') throw new DOMException('Clipboard denied', 'NotAllowedError')
      return false
    },
  })

  try {
    render(<><XmppConsole /><ToastContainer /></>)
    fireEvent.click(await screen.findByRole('button', { name: 'console.copyStanza' }))

    expect(await screen.findByRole('status')).toHaveTextContent('errorBoundary.copyFailed')
    expect(Array.from(document.querySelectorAll('textarea'), input => input.value)).not.toContain(xml)
  } finally {
    if (descriptor) Object.defineProperty(document, 'execCommand', descriptor)
    else Reflect.deleteProperty(document, 'execCommand')
  }
})

it('names the filtered entries in the filter tooltips through the translations', async () => {
  i18n.addResourceBundle('fr', 'translation', { console: {
    hideType: 'Masquer {{type}}', entryTypeEvents: 'les événements', entryTypePackets: 'les paquets {{type}}',
  } }, true)
  await i18n.changeLanguage('fr')
  vi.useFakeTimers()
  try {
    consoleStore.getState().setOpen(true)
    render(<XmppConsole />)
    const tooltipOf = (name: string) => {
      fireEvent.mouseEnter(screen.getByRole('button', { name }).parentElement!)
      act(() => { vi.advanceTimersByTime(1000) })
      return screen.getAllByRole('tooltip').map((tooltip) => tooltip.textContent)
    }
    expect(tooltipOf('iq')).toContain('Masquer les paquets iq')
    expect(tooltipOf('event')).toContain('Masquer les événements')
  } finally {
    vi.useRealTimers()
    await i18n.changeLanguage('en')
  }
})
