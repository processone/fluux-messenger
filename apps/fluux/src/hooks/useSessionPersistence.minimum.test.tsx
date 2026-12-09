import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { ConnectionError, XMPPProvider } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import { setPlatformForTesting } from '@/platform'
import { readConnectionMinimum, saveConnectionMinimum } from '@/utils/connectionMinimum'
import { getSession, saveSession } from '@/utils/sessionStorage'
import { useSessionPersistence } from './useSessionPersistence'

vi.unmock('@fluux/sdk')
vi.unmock('@fluux/sdk/react')
let restore: () => void
let client: XMPPClient
const policyRead = vi.fn(readConnectionMinimum)
const account = { jid: 'alex@xmpp.fixture.test', password: 'fixture-password', server: 'tls://127.0.0.1:5223' }
function Startup() {
  const { startupPending } = useSessionPersistence()
  return <output>{startupPending ? 'pending' : 'done'}</output>
}
beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  sessionStorage.clear()
  restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  client = new XMPPClient({ getMinimumConnectionLevel: policyRead })
  saveConnectionMinimum(account.jid, 3)
  saveSession(account.jid, account.password, account.server)
})
afterEach(async () => { cleanup(); await client.disconnect(); restore() })

// A policy refusal says nothing about credential validity: session restore
// must preserve its existing saved credentials for a later compliant route.
it('keeps saved session credentials when restore cannot enforce its minimum', async () => {
  render(<XMPPProvider client={client}><Startup /></XMPPProvider>)
  await screen.findByText('done')
  await waitFor(() => expect(policyRead).toHaveBeenCalled())
  expect(getSession()).toEqual(expect.objectContaining(account))
  expect(readConnectionMinimum(account.jid)).toBe(3)
})

it('keeps saved credentials for a structured policy error without recognizable wording', async () => {
  policyRead.mockImplementationOnce(() => { throw new ConnectionError('Connexion refusée', 'connection-policy') })
  render(<XMPPProvider client={client}><Startup /></XMPPProvider>)
  await screen.findByText('done')
  await waitFor(() => expect(policyRead).toHaveBeenCalled())
  expect(getSession()).toEqual(expect.objectContaining(account))
})
