import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import type { ConnectionSecurity } from '@fluux/sdk'
import en from '@/i18n/locales/en.json'
import { setPlatformForTesting, type PlatformOS, type PlatformShell } from '@/platform'
import { ConnectionSecurityRow } from './ConnectionSecurityRow'

const state = vi.hoisted(() => ({
  status: 'online', isConnected: true, connectionMethod: 'proxy' as 'proxy' | 'websocket',
  connectionSecurity: null as ConnectionSecurity | null,
}))
vi.mock('@fluux/sdk', () => ({ useConnection: () => state }))
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } })
const view = () => <I18nextProvider i18n={i18n}><ConnectionSecurityRow /></I18nextProvider>
const measured: ConnectionSecurity = {
  status: 'level3', route: 'direct-tls', identity: 'verified',
  version: { id: 0x0304, name: 'TLSv1_3' }, group: { id: 0x11ec, name: 'X25519MLKEM768' },
  suite: { id: 0x1302, name: 'TLS13_AES_256_GCM_SHA384' }, obsolete: [],
}

let restorePlatform = () => {}
function host(shell: PlatformShell, os: PlatformOS) {
  restorePlatform()
  restorePlatform = setPlatformForTesting({ shell, os })
}
beforeEach(() => {
  host('desktop', 'macos')
  Object.assign(state, { status: 'online', isConnected: true, connectionMethod: 'proxy', connectionSecurity: measured })
})
afterEach(() => restorePlatform())

// The approved Profile reporting design owns the visible text and facts, not algorithm classification.
describe('live connection row', () => {
  it('shows the received level outside Advanced Mode and opens measured facts separately from a minimum', () => {
    render(view())
    const row = screen.getByRole('button', { name: /Connection Level 3/ })
    expect(within(row).getByText('TCP/TLS')).toBeVisible()
    fireEvent.click(row)
    const dialog = screen.getByRole('dialog', { name: 'Connection security' })
    expect(within(dialog).getByText('TLSv1_3 (0x0304)')).toBeVisible()
    expect(within(dialog).getByText('X25519MLKEM768 (0x11EC)')).toBeVisible()
    expect(within(dialog).getByText('TLS13_AES_256_GCM_SHA384 (0x1302)')).toBeVisible()
    expect(within(dialog).getByText('Verified')).toBeVisible()
    expect(within(dialog).getByText('The live connection level is separate from any chosen minimum.')).toBeVisible()
    expect(within(dialog).getByText('Level 3 covers key exchange, not post-quantum server authentication.')).toBeVisible()
    expect(within(dialog).queryByRole('combobox')).toBeNull()
  })

  it.each([
    ['level0', 'Level 0 · Encrypted with obsolete algorithm'],
    ['level1', 'Level 1 · Classical TLS 1.2'],
    ['level2', 'Level 2 · Classical TLS 1.3'],
    ['unknown', 'Encrypted · level unknown'],
    ['outside-defined-levels', 'Encrypted · outside defined levels'],
    ['plaintext', 'Not encrypted'],
    ['identity-unverified', 'Server identity not verified'],
  ] as const)('displays the typed %s result without ranking algorithms in the interface', (status, label) => {
    state.connectionSecurity = { ...measured, status }
    render(view())
    expect(screen.getByText(label)).toBeVisible()
  })

  it('keeps a positive obsolete observation in details while identity bypass is the primary warning', () => {
    state.connectionSecurity = { ...measured, status: 'identity-unverified', identity: 'bypassed', obsolete: [{ kind: 'group', id: 0x6399, reason: 'retired-draft' }] }
    render(view())
    fireEvent.click(screen.getByRole('button', { name: /Server identity not verified/ }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Bypassed')).toBeVisible()
    expect(within(dialog).getByText('Retired key exchange draft; not necessarily broken · 0x6399')).toBeVisible()
    expect(within(dialog).queryByText(/Level 3/)).toBeNull()
  })

  it('clears visible live facts through checking and disconnected even if a stale report exists', () => {
    const { rerender } = render(view())
    fireEvent.click(screen.getByRole('button', { name: /Connection Level 3/ }))
    state.isConnected = false
    state.status = 'reconnecting'
    rerender(view())
    expect(screen.getAllByText('Checking connection')).toHaveLength(2)
    expect(screen.queryByText('X25519MLKEM768 (0x11EC)')).toBeNull()
    expect(screen.queryByText('Level 3 · Hybrid post-quantum TLS 1.3')).toBeNull()
    state.status = 'disconnected'
    rerender(view())
    expect(screen.getAllByText('Not connected')).toHaveLength(2)
  })

  it('reports that no reading is available without showing detail rows or claiming encryption', () => {
    state.connectionSecurity = null
    render(view())
    const row = screen.getByRole('button', { name: /^Connection/ })
    expect(row).toHaveTextContent('Not available')
    expect(row).not.toHaveTextContent('Encrypted')
    fireEvent.click(row)
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('status')).toHaveTextContent('Not available')
    expect(dialog.queryAllByRole('term')).toHaveLength(0)
  })

  // Online XMPP can outlive its upstream socket while loopback closure is pending.
  it('shows a known upstream close immediately even while XMPP remains online', () => {
    const { rerender } = render(view())
    fireEvent.click(screen.getByRole('button', { name: /Connection Level 3/ }))
    state.connectionSecurity = { status: 'disconnected' }
    rerender(view())
    expect(screen.getAllByText('Not connected')).toHaveLength(2)
    expect(screen.queryByText(/Encrypted/)).toBeNull()
    expect(screen.queryByText('X25519MLKEM768 (0x11EC)')).toBeNull()
  })

  // Profile should hide each unavailable detail, as requested for the iPhone dialog.
  it('keeps the transport and browser-managed identity when all algorithms are unavailable', () => {
    host('mobile', 'ios')
    state.connectionMethod = 'websocket'
    state.connectionSecurity = { status: 'unknown', route: 'websocket', identity: 'browser', version: null, group: null, suite: null, obsolete: [] }
    render(view())
    fireEvent.click(screen.getByRole('button', { name: /Encrypted · level unknown/ }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByRole('term').map(term => term.textContent)).toEqual(['Transport', 'Server identity'])
    expect(dialog.getByText('Browser-managed WebSocket')).toBeVisible()
    expect(dialog.getByText('Managed by the browser')).toBeVisible()
    expect(dialog.queryByText(/Classical TLS/)).toBeNull()
  })

  it.each([
    ['version', ['Transport', 'Cipher suite', 'Key exchange group', 'Server identity']],
    ['suite', ['Transport', 'TLS version', 'Key exchange group', 'Server identity']],
    ['group', ['Transport', 'TLS version', 'Cipher suite', 'Server identity']],
  ] as const)('omits only the missing %s in a partial reading', (field, terms) => {
    state.connectionSecurity = { ...measured, status: 'unknown', [field]: null }
    render(view())
    fireEvent.click(screen.getByRole('button', { name: /Encrypted · level unknown/ }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByRole('term').map(term => term.textContent)).toEqual(terms)
  })

  it('omits unknown server identity without hiding the plaintext transport', () => {
    state.connectionMethod = 'websocket'
    state.connectionSecurity = { status: 'plaintext', route: 'websocket', identity: 'unknown', version: null, group: null, suite: null, obsolete: [] }
    render(view())
    fireEvent.click(screen.getByRole('button', { name: /Not encrypted/ }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByRole('term').map(term => term.textContent)).toEqual(['Transport'])
    expect(dialog.getByText('Browser-managed WebSocket')).toBeVisible()
  })
})

describe('connection row by platform', () => {
  const browserWss: ConnectionSecurity = { status: 'unknown', route: 'websocket', identity: 'browser', version: null, group: null, suite: null, obsolete: [] }
  const browserWs: ConnectionSecurity = { status: 'plaintext', route: 'websocket', identity: 'unknown', version: null, group: null, suite: null, obsolete: [] }

  it('says Encrypted on the web over secure WebSocket, with no level and no details to open', () => {
    host('web', 'macos')
    Object.assign(state, { connectionMethod: 'websocket', connectionSecurity: browserWss })
    render(view())
    expect(screen.getByText('Connection')).toBeVisible()
    expect(screen.getByText('WebSocket')).toBeVisible()
    expect(screen.getByText('Encrypted')).toBeVisible()
    expect(screen.queryByText('Encrypted · level unknown')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    fireEvent.click(screen.getByText('Connection'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([
    ['Not encrypted', { connectionSecurity: browserWs }],
    ['Checking connection', { status: 'reconnecting', isConnected: false, connectionSecurity: browserWss }],
  ] as const)('says %s on the web beside the transport, with no details to open', (notice, reading) => {
    host('web', 'macos')
    Object.assign(state, { connectionMethod: 'websocket', ...reading })
    render(view())
    expect(screen.getByText(notice)).toBeVisible()
    expect(screen.getByText('WebSocket')).toBeVisible()
    expect(screen.queryByRole('button')).toBeNull()
    fireEvent.click(screen.getByText('Connection'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows nothing on the web once disconnected', () => {
    host('web', 'macos')
    Object.assign(state, { status: 'disconnected', isConnected: false, connectionMethod: null, connectionSecurity: null })
    const { container } = render(view())
    expect(container).toBeEmptyDOMElement()
  })

  it.each([['desktop', 'linux'], ['desktop', 'windows'], ['mobile', 'ios'], ['mobile', 'android']] as const)('keeps the level and its details on %s %s', (shell, os) => {
    host(shell, os)
    render(view())
    fireEvent.click(screen.getByRole('button', { name: /Connection Level 3/ }))
    expect(within(screen.getByRole('dialog', { name: 'Connection security' })).getByText('X25519MLKEM768 (0x11EC)')).toBeVisible()
  })
})
