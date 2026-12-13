import { describe, it, expect, beforeEach, vi } from 'vitest'
import { hasFastToken, getBareJid, connectionStore } from '@fluux/sdk'
import { ignoreStore } from '@fluux/sdk/stores'
import { clearAutoReconnectCredentials, clearLocalData } from './clearLocalData'
import { readConnectionMinimum, saveConnectionMinimum } from './connectionMinimum'
import { LAST_LOGIN_JID, loginMinimum, retainPreviousLoginMinimum } from './loginMinimum'

// Exercise real store reset ordering rather than the test setup's connection facade.
vi.unmock('@fluux/sdk')
vi.unmock('@fluux/sdk/stores')

const FAST_TOKEN_PREFIX = 'fluux:fast-token:'

function seedFastToken(bareJid: string): void {
  const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  localStorage.setItem(
    `${FAST_TOKEN_PREFIX}${bareJid}`,
    JSON.stringify({ mechanism: 'HT-SHA-256-NONE', token: 'tok', expiry })
  )
}

describe('clearAutoReconnectCredentials', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('removes the FAST token so post-logout auto-reconnect cannot re-authenticate', () => {
    const jid = 'user@example.com'
    seedFastToken(getBareJid(jid))
    expect(hasFastToken(jid)).toBe(true)

    clearAutoReconnectCredentials(`${jid}/resource`)

    expect(hasFastToken(jid)).toBe(false)
  })

  it('is a no-op when jid is null', () => {
    expect(() => clearAutoReconnectCredentials(null)).not.toThrow()
  })
})

describe('clearLocalData push cleanup', () => {
  it('disables and unregisters before resetting an online account', async () => {
    connectionStore.getState().setStatus('online')
    connectionStore.getState().setJid('fixture@example.com')
    const registration = { jid: 'push.example.test', node: 'fixture-node' }
    localStorage.setItem('fluux-push-registration', JSON.stringify(registration))
    localStorage.setItem('fluux-push-device-id', 'fixture-installation')
    localStorage.setItem('fluux-push-token', 'fixture-token')
    const statusAtRequests: string[] = []
    const push = {
      registerDevice: vi.fn(), enable: vi.fn(),
      disable: vi.fn(async () => { statusAtRequests.push(connectionStore.getState().status) }),
      unregisterDevice: vi.fn(async () => { statusAtRequests.push(connectionStore.getState().status) }),
    }
    await clearLocalData({ push })
    expect(push.disable).toHaveBeenCalledWith(registration, expect.any(Number))
    expect(push.unregisterDevice).toHaveBeenCalledWith({ appServer: registration.jid, deviceId: 'fixture-installation', token: 'fixture-token' }, expect.any(Number))
    expect(statusAtRequests).toEqual(['online', 'online'])
    expect(localStorage.getItem('fluux-push-registration')).toBeNull()
    expect(localStorage.getItem('fluux-push-token')).toBeNull()
  })
})

describe('clearLocalData ignore list', () => {
  it('clears the ignore list of the account being wiped', async () => {
    ignoreStore.getState().addIgnored('room@conference.example.com', { identifier: 'occ-1', displayName: 'Spammer' })

    await clearLocalData()

    expect(ignoreStore.getState().ignoredUsers).toEqual({})
  })
})

// FLM-1553 preserves saved floors, not login history explicitly erased by the user.
it('forgets only the affected history on account cleanup and all history on a full wipe', async () => {
  const first = 'alex@xmpp.fixture.test'
  const second = 'bea@xmpp.fixture.test'
  const third = 'cleo@xmpp.fixture.test'
  localStorage.clear()
  saveConnectionMinimum(third, 2)
  localStorage.setItem(LAST_LOGIN_JID, first)
  retainPreviousLoginMinimum(second)
  localStorage.setItem(LAST_LOGIN_JID, second)
  retainPreviousLoginMinimum(third)
  localStorage.setItem(LAST_LOGIN_JID, third)
  expect(loginMinimum(first)).toBe(0)
  expect(loginMinimum(second)).toBe(0)

  await clearLocalData({ accountJid: `${first}/phone` })
  expect(loginMinimum(first)).toBeNull()
  expect(loginMinimum(second)).toBe(0)
  expect(readConnectionMinimum(third)).toBe(2)

  await clearLocalData({ allAccounts: true })
  expect(loginMinimum(second)).toBeNull()
  expect(readConnectionMinimum(third)).toBe(2)
})

// Source: account erasure must keep working if room-consent coordination is unavailable.
describe('clearLocalData room coordination failure', () => {
  it('continues deleting reconnect tokens when room storage cannot coordinate', async () => {
    const database = globalThis.indexedDB
    vi.stubGlobal('indexedDB', undefined)
    const jid = 'fixture@example.com'
    seedFastToken(jid)
    expect(hasFastToken(jid)).toBe(true)
    try {
      await expect(clearLocalData({ allAccounts: true })).resolves.toBeUndefined()
      expect(hasFastToken(jid)).toBe(false)
    } finally { vi.stubGlobal('indexedDB', database) }
  })
})
