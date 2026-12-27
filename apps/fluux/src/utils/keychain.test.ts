import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { setPlatformForTesting } from '@/platform'

// One seam for the platform: `usePlatform` swaps the capability record, and the
// derivation decides what that host can do.
let restorePlatform: (() => void) | undefined
function usePlatform(shell: 'desktop' | 'web' | 'mobile', os: 'macos' | 'windows' | 'linux' | 'ios' | 'android' = 'macos') {
  restorePlatform?.()
  restorePlatform = setPlatformForTesting({ shell, os })
}

// Mock the Tauri invoke function
const mockInvoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

// Import after mocking
import {
  hasSavedCredentials, saveCredentials, getCredentials, deleteCredentials, markCredentialErasePending,
  resetKeychainLaunchStateForTesting,
} from './keychain'
import { LAST_LOGIN_JID, retainPreviousLoginMinimum } from './loginMinimum'

const STORAGE_KEY = 'xmpp-has-saved-credentials'
const ERASE_PENDING_KEY = 'xmpp-credential-erase-pending'

function pendingErase(): { mode: string } | null {
  return JSON.parse(localStorage.getItem(ERASE_PENDING_KEY) ?? 'null')
}

describe('keychain utilities', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetKeychainLaunchStateForTesting()
    usePlatform('desktop')
  })

  afterEach(() => {
    restorePlatform?.()
    localStorage.clear()
  })

  describe('hasSavedCredentials', () => {
    it('should return false when localStorage flag is not set', () => {
      expect(hasSavedCredentials()).toBe(false)
    })

    it('should return false when localStorage flag is not "true"', () => {
      localStorage.setItem(STORAGE_KEY, 'false')
      expect(hasSavedCredentials()).toBe(false)
    })

    it('should return true when localStorage flag is "true"', () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      expect(hasSavedCredentials()).toBe(true)
    })
  })

  describe('saveCredentials', () => {
    it('should not call invoke when not in Tauri', async () => {
      usePlatform('web')
      // Silence expected console.warn
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      await saveCredentials('user@example.com', 'password', 'wss://example.com')

      expect(mockInvoke).not.toHaveBeenCalled()
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith('Keychain storage is only available in the native apps')
      warnSpy.mockRestore()
    })

    it('saves to the iOS keychain but not on Android, which has none yet', async () => {
      mockInvoke.mockResolvedValue(true)
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      usePlatform('mobile', 'android')
      await saveCredentials('user@example.com', 'password', null)
      expect(mockInvoke).not.toHaveBeenCalled()

      usePlatform('mobile', 'ios')
      await saveCredentials('user@example.com', 'password', null)
      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
        jid: 'user@example.com', password: 'password', server: null, requestedAt: expect.any(Number),
      })
      warnSpy.mockRestore()
    })

    it('should call invoke with correct parameters when in Tauri', async () => {
      mockInvoke.mockResolvedValue(true)

      await saveCredentials('user@example.com', 'password', 'wss://example.com')

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
        jid: 'user@example.com',
        password: 'password',
        server: 'wss://example.com',
        requestedAt: expect.any(Number),
      })
    })

    it('should set localStorage flag after successful save', async () => {
      mockInvoke.mockResolvedValue(true)

      await saveCredentials('user@example.com', 'password', null)

      expect(localStorage.getItem(STORAGE_KEY)).toBe('true')
    })

    it('should not set localStorage flag if invoke fails', async () => {
      mockInvoke.mockRejectedValue(new Error('Keychain error'))

      await expect(saveCredentials('user@example.com', 'password', null)).rejects.toThrow()
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })
  })

  describe('getCredentials', () => {
    it('should return null when not in Tauri', async () => {
      usePlatform('web')

      const result = await getCredentials()

      expect(result).toBeNull()
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it('should return credentials when found', async () => {
      const credentials = { jid: 'user@example.com', password: 'password', server: 'wss://example.com' }
      mockInvoke.mockResolvedValue(credentials)

      const result = await getCredentials()

      expect(result).toEqual(credentials)
      expect(mockInvoke).toHaveBeenCalledWith('get_credentials')
    })

    it('should clear localStorage flag when credentials not found', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockResolvedValue(null)

      const result = await getCredentials()

      expect(result).toBeNull()
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('should clear localStorage flag on error', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockRejectedValue(new Error('Keychain access denied'))
      // Silence expected console.error
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const result = await getCredentials()

      expect(result).toBeNull()
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    // #1224: what the Linux credential commands answer when the keyring is
    // locked (unlock prompt dismissed) or when no Secret Service is running.
    const LOCKED_KEYRING = 'keychain-unavailable: Keychain locked or inaccessible during read last_user: '
      + "Couldn't access platform secure storage: Secret Service: unlock prompt was dismissed"
    const MISSING_KEYRING = 'keychain-unavailable: Keychain platform error during read last_user: '
      + 'Platform secure storage failure: DBus error: The name org.freedesktop.secrets was not provided by any .service files'

    it.each([['locked', LOCKED_KEYRING], ['missing', MISSING_KEYRING]])(
      'keeps the saved-credentials hint when the keyring is %s, for a later launch',
      async (_state, nativeError) => {
        localStorage.setItem(STORAGE_KEY, 'true')
        mockInvoke.mockRejectedValue(nativeError)
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

        expect(await getCredentials()).toBeNull()
        expect(hasSavedCredentials()).toBe(true)
        warnSpy.mockRestore()
      },
    )

    it('asks a locked keyring once per launch, and again after a save reaches it', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      const credentials = { jid: 'user@example.com', password: 'password', server: null }
      mockInvoke.mockRejectedValueOnce(LOCKED_KEYRING)
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      expect(await getCredentials()).toBeNull()
      expect(await getCredentials()).toBeNull()
      expect(mockInvoke).toHaveBeenCalledTimes(1)

      mockInvoke.mockResolvedValueOnce(true).mockResolvedValueOnce(credentials)
      await saveCredentials('user@example.com', 'password', null)
      expect(await getCredentials()).toEqual(credentials)
      expect(mockInvoke).toHaveBeenLastCalledWith('get_credentials')
      warnSpy.mockRestore()
    })

    it('should keep localStorage flag when credentials found', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      const credentials = { jid: 'user@example.com', password: 'password', server: null }
      mockInvoke.mockResolvedValue(credentials)

      await getCredentials()

      expect(localStorage.getItem(STORAGE_KEY)).toBe('true')
    })
  })

  describe('deleteCredentials', () => {
    it('should clear localStorage flag on skip path', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      usePlatform('web')

      await deleteCredentials()

      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('should call invoke when in Tauri and credentials were saved', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockResolvedValue(undefined)

      await deleteCredentials()

      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials', { requestedAt: expect.any(Number), accounts: [] })
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('should skip invoke when no credentials were saved', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await deleteCredentials()

      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it('should call invoke when forced even if no credentials flag is set', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await deleteCredentials({ force: true })

      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials', { force: true, requestedAt: expect.any(Number), accounts: [] })
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    // FLM-79 S2: a user can answer a native authorization dialog after 2.5 s.
    it('waits for authorization before completing keychain deletion', async () => {
      vi.useFakeTimers()
      try {
        localStorage.setItem(STORAGE_KEY, 'true')
        let answer!: () => void
        mockInvoke.mockImplementationOnce(() => new Promise<void>(resolve => { answer = resolve }))
        let completed = false
        const deletion = deleteCredentials({ purpose: 'logout' }).then(() => { completed = true })
        await vi.advanceTimersByTimeAsync(6000)
        expect(completed).toBe(false)
        expect(pendingErase()).toMatchObject({ mode: 'logout' })
        answer()
        await deletion
        expect(completed).toBe(true)
        expect(localStorage.getItem(ERASE_PENDING_KEY)).toBeNull()
      } finally { vi.useRealTimers() }
    })

    // Captain's T3: login, forced wipe/--clear-storage and other platforms retain 2.5 s.
    it.each([
      ['desktop', 'macos', {}],
      ['desktop', 'macos', { force: true }],
      ['desktop', 'windows', { purpose: 'logout' }],
      ['desktop', 'linux', { purpose: 'logout' }],
      ['mobile', 'ios', { purpose: 'logout' }],
    ] as const)('keeps the short deletion bound for %s/%s with %j', async (shell, os, options) => {
      usePlatform(shell, os)
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        localStorage.setItem(STORAGE_KEY, 'true')
        mockInvoke.mockImplementationOnce(() => new Promise<void>(() => {}))
        let completed = false
        const deletion = deleteCredentials(options).then(() => { completed = true })
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2499)
        expect(completed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await deletion
        expect(completed).toBe(true)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197: logging out while a Remember me save still runs. The erase
    // reaches the keychain at once and carries a later request time than the
    // save, so the native side drops or erases that save whichever lands
    // first; the save never counts as remembered.
    it.each([
      ['desktop', 'macos', { purpose: 'logout' }],
      ['desktop', 'windows', { purpose: 'logout' }],
      ['desktop', 'linux', { purpose: 'logout' }],
      ['mobile', 'ios', { purpose: 'logout' }],
      ['desktop', 'macos', { force: true }],
    ] as const)('erases at once during a save still running on %s/%s with %j', async (shell, os, options) => {
      usePlatform(shell, os)
      let saved!: (written: boolean) => void
      mockInvoke.mockImplementation((command: string) => command === 'save_credentials'
        ? new Promise<boolean>(resolve => { saved = resolve })
        : Promise.resolve())

      const save = saveCredentials('user@example.com', 'password', null)
      await vi.dynamicImportSettled()
      await deleteCredentials(options)
      const [[, saveArgs], [, eraseArgs]] = mockInvoke.mock.calls
      expect(mockInvoke.mock.calls.map(([command]) => command)).toEqual(['save_credentials', 'delete_credentials'])
      expect(eraseArgs.requestedAt).toBeGreaterThan(saveArgs.requestedAt)

      saved(true)
      await save
      expect(hasSavedCredentials()).toBe(false)
    })

    // FLM-2197: account A's save is still running at logout, then B signs in
    // with Remember me. The three requests keep the order they were asked in,
    // and only B counts as remembered.
    it('orders a save, a logout and the next account\'s save as they were asked', async () => {
      let savedA!: (written: boolean) => void
      mockInvoke.mockImplementation((command: string, args: { jid?: string }) => {
        if (command === 'save_credentials' && args.jid === 'alice@example.com') {
          return new Promise<boolean>(resolve => { savedA = resolve })
        }
        return Promise.resolve(command === 'save_credentials' ? true : undefined)
      })

      const saveA = saveCredentials('alice@example.com', 'alice-secret', null)
      await vi.dynamicImportSettled()
      await deleteCredentials({ purpose: 'logout' })
      await saveCredentials('bob@example.org', 'bob-secret', null)
      savedA(false)
      await saveA

      const times = mockInvoke.mock.calls.map(([command, args]) => [command, args.jid ?? null, args.requestedAt])
      expect(times.map(([command, jid]) => [command, jid])).toEqual([
        ['save_credentials', 'alice@example.com'],
        ['delete_credentials', null],
        ['save_credentials', 'bob@example.org'],
      ])
      expect(times[1][2]).toBeGreaterThan(times[0][2] as number)
      expect(times[2][2]).toBeGreaterThan(times[1][2] as number)
      expect(hasSavedCredentials()).toBe(true)
    })

    // FLM-2197: a reload ends the page that started a save, or the save fails
    // after writing part of the sign-in; the next erase still runs.
    it.each([
      ['a reload ended its page', () => new Promise<void>(() => {}), true],
      ['it failed', () => Promise.reject(new Error('Keychain platform error during save')), false],
    ] as const)('erases a save the flag never counted because %s', async (_case, outcome, reload) => {
      mockInvoke.mockImplementation((command: string) => command === 'save_credentials' ? outcome() : Promise.resolve())

      const save = saveCredentials('user@example.com', 'password', null).catch(() => {})
      await vi.dynamicImportSettled()
      if (reload) resetKeychainLaunchStateForTesting()
      else await save
      expect(hasSavedCredentials()).toBe(false)
      mockInvoke.mockClear()

      await deleteCredentials()
      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials', { requestedAt: expect.any(Number), accounts: [] })

      mockInvoke.mockClear()
      await deleteCredentials()
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    // FLM-2197: an erase the keychain refuses, or answers after the deadline,
    // stays owed: the next erase reaches the keychain again, while the login
    // form no longer reads the password.
    it.each([
      ['refused', () => Promise.reject(new Error('Keychain access denied'))],
      ['still running at the deadline', () => new Promise<void>(() => {})],
    ] as const)('asks the keychain again after an erase %s', async (_case, outcome) => {
      usePlatform('desktop', 'windows')
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        localStorage.setItem(STORAGE_KEY, 'true')
        mockInvoke.mockImplementationOnce(outcome)
        const first = deleteCredentials()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await first
        expect(hasSavedCredentials()).toBe(false)
        expect(pendingErase()).toMatchObject({ mode: 'logout' })

        resetKeychainLaunchStateForTesting()
        mockInvoke.mockClear()
        mockInvoke.mockResolvedValueOnce(undefined)
        await deleteCredentials()
        expect(mockInvoke).toHaveBeenCalledWith('delete_credentials', { requestedAt: expect.any(Number), accounts: [] })
        expect(localStorage.getItem(ERASE_PENDING_KEY)).toBeNull()

        mockInvoke.mockClear()
        await deleteCredentials()
        expect(mockInvoke).not.toHaveBeenCalled()
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197: a clear-data logout asks for the explicit erase. On desktop,
    // the login form's reload can end the page before it runs; the form's own
    // erase after the reload keeps the explicit mode, with nothing saved left
    // for the form to read.
    it('keeps a clear-data logout\'s explicit erase across a reload', async () => {
      mockInvoke.mockResolvedValue(undefined)

      markCredentialErasePending({ force: true })
      resetKeychainLaunchStateForTesting()
      expect(hasSavedCredentials()).toBe(false)
      await deleteCredentials({ purpose: 'logout' })

      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials', { force: true, requestedAt: expect.any(Number), accounts: [] })
      mockInvoke.mockClear()
      await deleteCredentials({ purpose: 'logout' })
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    // FLM-2197: an earlier version can leave a password while its webview
    // flag is gone. A keep-data logout and a sign-in with Remember me
    // unticked commit their erase first, so the keychain is asked; the
    // login form's own erase without either still spares the keychain.
    it('asks the keychain for an explicit erase with nothing this version saved', async () => {
      mockInvoke.mockResolvedValue(undefined)

      markCredentialErasePending()
      await deleteCredentials({ purpose: 'logout' })
      expect(mockInvoke).toHaveBeenCalledExactlyOnceWith('delete_credentials', { requestedAt: expect.any(Number), accounts: [] })

      mockInvoke.mockClear()
      await deleteCredentials({ purpose: 'logout' })
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    // FLM-2197: a logout's erase asked again after the next account's save
    // (the login form finishing it after a reload) keeps the logout's order,
    // so the native side spares that save and it stays remembered.
    it('keeps a logout\'s order when its erase is asked again after the next save', async () => {
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))

      markCredentialErasePending()
      await saveCredentials('bob@example.org', 'bob-secret', null)
      await deleteCredentials({ purpose: 'logout' })

      const [[, save], [, erase]] = mockInvoke.mock.calls
      expect(erase.requestedAt).toBeLessThan(save.requestedAt)
      expect(hasSavedCredentials()).toBe(true)
    })

    // FLM-2197: the clock set back across reloads. The native side outlives
    // a desktop page reload and orders changes by request time: an erase
    // asked earlier than a save would leave it, and a save asked earlier
    // than an erase would be dropped.
    it('asks later than before a reload whose clock was set back', async () => {
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 27, 12))
      try {
        await saveCredentials('alice@example.com', 'alice-secret', null)
        resetKeychainLaunchStateForTesting()
        now.mockReturnValue(Date.UTC(2026, 11, 27, 11))
        markCredentialErasePending()
        await deleteCredentials({ purpose: 'logout' })
        resetKeychainLaunchStateForTesting()
        now.mockReturnValue(Date.UTC(2026, 11, 27, 10))
        await saveCredentials('bob@example.org', 'bob-secret', null)
      } finally { now.mockRestore() }

      const asked = mockInvoke.mock.calls.map(([command, args]) => [command, args.requestedAt])
      expect(asked.map(([command]) => command)).toEqual(['save_credentials', 'delete_credentials', 'save_credentials'])
      expect(asked[1][1]).toBeGreaterThan(asked[0][1])
      expect(asked[2][1]).toBeGreaterThan(asked[1][1])
    })

    // FLM-2197: Windows lists no items of this app alone, so the erase names
    // the accounts this device remembers. A clear-data logout removes that
    // local data before its erase runs; the logout keeps the accounts.
    it('names the accounts this device remembered at logout', async () => {
      usePlatform('desktop', 'windows')
      mockInvoke.mockResolvedValue(undefined)
      localStorage.setItem(LAST_LOGIN_JID, 'alice@example.com')
      retainPreviousLoginMinimum('Bob@Example.org/laptop')
      localStorage.setItem(LAST_LOGIN_JID, 'Bob@Example.org')

      markCredentialErasePending({ force: true })
      for (const key of Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)) {
        if (key !== ERASE_PENDING_KEY) localStorage.removeItem(key)
      }
      expect(localStorage.length).toBe(1)
      resetKeychainLaunchStateForTesting()
      await deleteCredentials({ force: true })

      const [[command, args]] = mockInvoke.mock.calls
      expect(command).toBe('delete_credentials')
      expect([...args.accounts].sort()).toEqual(['alice@example.com', 'bob@example.org'])
    })

    it('should clear localStorage flag if keychain delete fails', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockRejectedValue(new Error('Delete failed'))
      // Silence expected console.error
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await deleteCredentials()

      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })
  })

  describe('localStorage synchronization', () => {
    it('should stay in sync: save sets flag, delete clears it', async () => {
      mockInvoke.mockResolvedValue(true)

      // Initially no flag
      expect(hasSavedCredentials()).toBe(false)

      // Save sets flag
      await saveCredentials('user@example.com', 'password', null)
      expect(hasSavedCredentials()).toBe(true)

      // Delete clears flag
      await deleteCredentials()
      expect(hasSavedCredentials()).toBe(false)
    })

    it('should recover from stale flag when credentials not in keychain', async () => {
      // Simulate stale state: flag says credentials exist but keychain is empty
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockResolvedValue(null)

      expect(hasSavedCredentials()).toBe(true)

      // getCredentials should clear the stale flag
      const result = await getCredentials()
      expect(result).toBeNull()
      expect(hasSavedCredentials()).toBe(false)
    })
  })
})
