import { describe, it, expect, beforeEach, vi } from 'vitest'
import { hasFastToken, getBareJid, connectionStore } from '@fluux/sdk'
import { ignoreStore } from '@fluux/sdk/stores'
import { clearAutoReconnectCredentials, clearLocalData } from './clearLocalData'
import { readConnectionMinimum, saveConnectionMinimum } from './connectionMinimum'
import { LAST_LOGIN_JID, loginMinimum, retainPreviousLoginMinimum } from './loginMinimum'
import { setPlatformForTesting } from '@/platform'
import { deleteCredentials, markCredentialErasePending, resetKeychainLaunchStateForTesting, saveCredentials } from '@/utils/keychain'

const mockInvoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke: mockInvoke }))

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

// FLM-2197: Windows lists no items of this app alone, so a full wipe erases
// the sign-ins of the accounts the device remembered before the wipe removed
// the local data naming them.
it('erases the saved sign-ins of the accounts a full wipe forgets', async () => {
  localStorage.clear()
  const restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
  mockInvoke.mockResolvedValue(undefined)
  localStorage.setItem(LAST_LOGIN_JID, 'alex@xmpp.fixture.test')
  retainPreviousLoginMinimum('bea@xmpp.fixture.test')
  localStorage.setItem(LAST_LOGIN_JID, 'bea@xmpp.fixture.test')
  try {
    await clearLocalData({ allAccounts: true })
  } finally { restorePlatform() }

  expect(localStorage.getItem(LAST_LOGIN_JID)).toBeNull()
  expect(loginMinimum('alex@xmpp.fixture.test')).toBeNull()
  const commands = mockInvoke.mock.calls.map(([command]) => command)
  expect(commands.indexOf('record_credential_erase')).toBeLessThan(commands.indexOf('delete_credentials'))
  const [[, args]] = mockInvoke.mock.calls.filter(([command]) => command === 'record_credential_erase')
  expect([...args.accounts].sort()).toEqual(['alex@xmpp.fixture.test', 'bea@xmpp.fixture.test'])
})

// FLM-2197: the --clear-storage wipe is an erase of its own. An earlier
// logout's erase still pending must not spare a password saved after it.
it('erases a password saved after a logout whose erase is still pending', async () => {
  localStorage.clear()
  resetKeychainLaunchStateForTesting()
  mockInvoke.mockReset()
  const restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
  mockInvoke.mockResolvedValue(true)
  try {
    await markCredentialErasePending()
    await saveCredentials('bea@xmpp.fixture.test', 'fixture-password', null)
    await clearLocalData({ allAccounts: true })
  } finally { restorePlatform() }

  const credentialCalls = mockInvoke.mock.calls
    .filter(([command]) => command.includes('credential'))
    .map(([command, args]) => [command, args?.explicit ?? args?.jid ?? null])
  expect(credentialCalls).toEqual([
    ['begin_credential_page', null],
    ['record_credential_erase', false],
    ['save_credentials', 'bea@xmpp.fixture.test'],
    ['record_credential_erase', true],
    ['delete_credentials', null],
  ])
})

// FLM-2197 review: a full wipe goes on within its deadline when the app
// keeps no record of its erase. The record, naming the accounts the wipe
// forgets, stays for the next attempt, which erases their sign-ins.
it('keeps a full wipe\'s erase and its accounts for another attempt when the app kept no record', async () => {
  localStorage.clear()
  resetKeychainLaunchStateForTesting()
  mockInvoke.mockReset()
  const restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
  mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
    ? Promise.reject('Credential changes could not be kept: no file for them')
    : Promise.resolve(undefined))
  localStorage.setItem(LAST_LOGIN_JID, 'bea@xmpp.fixture.test')
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await clearLocalData({ allAccounts: true })
    expect(localStorage.getItem(LAST_LOGIN_JID)).toBeNull()
    expect(mockInvoke.mock.calls.map(([command]) => command)).not.toContain('delete_credentials')

    mockInvoke.mockReset().mockResolvedValue(undefined)
    expect(await deleteCredentials()).toBe(true)
  } finally { errors.mockRestore(); restorePlatform() }

  expect(mockInvoke.mock.calls.map(([command, args]) => [command, args?.accounts ?? null])).toEqual([
    ['record_credential_erase', ['bea@xmpp.fixture.test']],
    ['delete_credentials', null],
  ])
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
