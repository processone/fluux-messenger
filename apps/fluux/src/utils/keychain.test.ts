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
  isEarlierErasePending, resetKeychainLaunchStateForTesting,
} from './keychain'
import { LAST_LOGIN_JID, retainPreviousLoginMinimum } from './loginMinimum'

const STORAGE_KEY = 'xmpp-has-saved-credentials'
const UNCONFIRMED_ERASE_KEY = 'xmpp-unconfirmed-credential-erase'

function commands(): string[] {
  return mockInvoke.mock.calls.map(([command]) => command)
}

function argsOf(command: string) {
  return mockInvoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args)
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
        id: expect.any(String), overtakes: [], jid: 'user@example.com', password: 'password', server: null,
      })
      warnSpy.mockRestore()
    })

    it('should call invoke with correct parameters when in Tauri', async () => {
      mockInvoke.mockResolvedValue(true)

      await saveCredentials('user@example.com', 'password', 'wss://example.com')

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
        id: expect.any(String),
        overtakes: [],
        jid: 'user@example.com',
        password: 'password',
        server: 'wss://example.com',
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

    it('records the erase, then runs it, when in Tauri and credentials were saved', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockResolvedValue(undefined)

      await markCredentialErasePending()
      await deleteCredentials()

      expect(mockInvoke.mock.calls).toEqual([
        ['record_credential_erase', { id: expect.any(String), explicit: false, accounts: [], overtakes: [] }],
        ['delete_credentials'],
      ])
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('records a full wipe\'s erase as explicit even if no credentials flag is set', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await markCredentialErasePending({ force: true })

      await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalledExactlyOnceWith('record_credential_erase', { id: expect.any(String), explicit: true, accounts: [], overtakes: [] }))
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
        answer()
        await deletion
        expect(completed).toBe(true)
      } finally { vi.useRealTimers() }
    })

    // Captain's T3: login, forced wipe/--clear-storage and other platforms retain 2.5 s.
    it.each([
      ['desktop', 'macos', {}],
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

    // FLM-2197 review: logging out while a Remember me save still runs, its
    // password maybe already written and its answer maybe never coming. The
    // app orders saves and erases as their messages arrive, which can be in
    // either order, so the erase record and the erase leave without waiting
    // for that answer, and the record names the save: arriving after it, the
    // save writes nothing. The save never counts as remembered.
    it.each([
      ['desktop', 'macos', true],
      ['desktop', 'windows', false],
      ['desktop', 'linux', false],
      ['mobile', 'ios', false],
    ] as const)('sends a logout\'s erase at once, naming the unanswered save before it, on %s/%s (full wipe: %s)', async (shell, os, force) => {
      usePlatform(shell, os)
      let saved!: (written: boolean) => void
      mockInvoke.mockImplementation((command: string) => command === 'save_credentials'
        ? new Promise<boolean>(resolve => { saved = resolve })
        : Promise.resolve())

      const save = saveCredentials('user@example.com', 'password', null)
      await markCredentialErasePending({ force })
      await deleteCredentials({ purpose: 'logout' })

      expect([...commands()].sort()).toEqual(['delete_credentials', 'record_credential_erase', 'save_credentials'])
      const [saveArgs] = argsOf('save_credentials')
      expect(argsOf('record_credential_erase')).toEqual([{ id: expect.any(String), explicit: force, accounts: [], overtakes: [saveArgs.id] }])

      saved(true)
      await save
      expect(hasSavedCredentials()).toBe(false)
    })

    // FLM-2197 review: a save waits for the app to confirm an erase an
    // earlier page recorded, and a logout is asked right after it, without a
    // pause. The save sends only that earlier record before itself; the
    // logout's record leaves at once, naming both.
    it('keeps a save asked before a logout behind only the erase recorded before it', async () => {
      localStorage.setItem(UNCONFIRMED_ERASE_KEY, JSON.stringify({ id: 'earlier-page', explicit: false, accounts: ['alice@example.com'] }))
      let confirmEarlier!: () => void
      mockInvoke.mockImplementation((command: string, args?: { id?: string }) => {
        if (command === 'record_credential_erase' && args?.id === 'earlier-page') {
          return new Promise<void>(resolve => { confirmEarlier = resolve })
        }
        return Promise.resolve(command === 'save_credentials' ? true : undefined)
      })

      const save = saveCredentials('bob@example.org', 'bob-secret', null)
      void markCredentialErasePending()
      const erase = deleteCredentials()
      await vi.dynamicImportSettled()
      expect(commands()).toEqual(['record_credential_erase', 'record_credential_erase', 'delete_credentials'])
      confirmEarlier()
      await save
      await erase

      const [saveArgs] = argsOf('save_credentials')
      const [earlier, logout] = argsOf('record_credential_erase')
      expect(earlier.id).toBe('earlier-page')
      expect(logout.overtakes).toEqual([saveArgs.id, 'earlier-page'])
      expect(logout.accounts).toContain('alice@example.com')
      expect(saveArgs.overtakes).toEqual([])
      expect(hasSavedCredentials()).toBe(false)
    })

    // FLM-2197: account A's save is still running at logout, then B signs in
    // with Remember me. Only B counts as remembered, whichever save answers last.
    it('remembers only the account saved after a logout', async () => {
      let savedA!: (written: boolean) => void
      mockInvoke.mockImplementation((command: string, args: { jid?: string }) => {
        if (command === 'save_credentials' && args.jid === 'alice@example.com') {
          return new Promise<boolean>(resolve => { savedA = resolve })
        }
        return Promise.resolve(command === 'save_credentials' ? true : undefined)
      })

      const saveA = saveCredentials('alice@example.com', 'alice-secret', null)
      await vi.dynamicImportSettled()
      await markCredentialErasePending()
      const erase = deleteCredentials({ purpose: 'logout' })
      const saveB = saveCredentials('bob@example.org', 'bob-secret', null)
      await Promise.all([erase, saveB])
      savedA(true)
      await saveA

      const [a, b] = argsOf('save_credentials')
      const [record] = argsOf('record_credential_erase')
      expect([a.jid, b.jid]).toEqual(['alice@example.com', 'bob@example.org'])
      expect(record.overtakes).toEqual([a.id])
      expect(b.overtakes).toEqual([a.id])
      expect(commands().indexOf('record_credential_erase')).toBeLessThan(commands().lastIndexOf('save_credentials'))
      expect(hasSavedCredentials()).toBe(true)
    })

    // FLM-2197: an earlier version can leave a password while its webview
    // flag is gone. A keep-data logout and a sign-in with Remember me
    // unticked record their erase, so the keychain is asked.
    it('asks the keychain for an explicit erase with nothing this version saved', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await markCredentialErasePending()
      await deleteCredentials({ purpose: 'logout' })

      expect(mockInvoke.mock.calls.map(([command]) => command)).toEqual(['record_credential_erase', 'delete_credentials'])
    })

    // FLM-2197 review: the login form runs a logout's erase again after a
    // reload, here after the next account's save. That save stays counted.
    it('keeps the next account remembered when a logout\'s erase runs again after its save', async () => {
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))

      await markCredentialErasePending()
      resetKeychainLaunchStateForTesting()
      await saveCredentials('bob@example.org', 'bob-secret', null)
      await deleteCredentials({ purpose: 'logout' })

      expect(hasSavedCredentials()).toBe(true)
    })

    // FLM-2197: Windows lists no items of this app alone, and finds a sign-in
    // only under the exact spelling it was saved with. The erase names each
    // account this device remembers as stored and in canonical form,
    // internationalized addresses included, after a switch.
    it('names the accounts this device remembered at logout, as spelled and canonical', async () => {
      usePlatform('desktop', 'windows')
      mockInvoke.mockResolvedValue(undefined)
      localStorage.setItem(LAST_LOGIN_JID, 'alice@example.com')
      retainPreviousLoginMinimum('alex@bücher.example')
      localStorage.setItem(LAST_LOGIN_JID, 'alex@bücher.example')

      await markCredentialErasePending({ force: true })

      await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalled())
      const [[command, args]] = mockInvoke.mock.calls
      expect(command).toBe('record_credential_erase')
      expect([...args.accounts].sort()).toEqual(['alex@bücher.example', 'alex@xn--bcher-kva.example', 'alice@example.com'])
    })

    it('forgets the saved sign-in once a logout records its erase, even if the erase fails', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Delete failed'))
      // Silence expected console.error
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await markCredentialErasePending()
      await deleteCredentials()

      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    // FLM-2197 review: the app can reject an erase record it could not keep
    // across a restart. The logout goes on, and its erase sends the same
    // record again first, under the same id, so the app records it once;
    // once the app confirms it, it is not sent again.
    it('sends an erase record the app rejected again before the erase', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockRejectedValueOnce(new Error('Credential changes could not be kept')).mockResolvedValue(undefined)

        await markCredentialErasePending({ force: true })
        await deleteCredentials({ purpose: 'logout' })
        await deleteCredentials()

        const [first, again] = mockInvoke.mock.calls
        expect(commands()).toEqual(['record_credential_erase', 'record_credential_erase', 'delete_credentials', 'delete_credentials'])
        expect(again).toEqual(first)
        expect(first[1]).toEqual({ id: expect.any(String), explicit: true, accounts: [], overtakes: [] })
      } finally { errors.mockRestore() }
    })

    // FLM-2197 review: two logouts with the same accounts are two erases. An
    // answer to the first, arriving late, confirms only the first. The second
    // names the first, so the app takes nothing from the first if it reaches
    // the app only after the second.
    it('keeps a newer erase unconfirmed when the app confirms an older one late', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const answers: Array<() => void> = []
        mockInvoke.mockImplementation(() => new Promise<void>(resolve => { answers.push(resolve) }))

        await markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await markCredentialErasePending()
        await vi.advanceTimersByTimeAsync(0)
        const [[, first], [, second]] = mockInvoke.mock.calls
        answers[0]()
        await vi.advanceTimersByTimeAsync(0)

        expect(second.id).not.toBe(first.id)
        expect(second.overtakes).toEqual([first.id])
        expect(JSON.parse(localStorage.getItem(UNCONFIRMED_ERASE_KEY) ?? 'null')).toEqual(second)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: logout's record and its erase share the one keychain
    // deadline the erase had before logout recorded anything.
    it('holds a logout no longer than one keychain deadline across its record and its erase', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(resolve => { setTimeout(resolve, 2000) })
          : new Promise<void>(() => {}))

        let completed = false
        const cleanup = (async () => {
          await markCredentialErasePending()
          await deleteCredentials()
        })().then(() => { completed = true })
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2499)
        expect(commands()).toEqual(['record_credential_erase', 'delete_credentials'])
        expect(completed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await cleanup
        expect(completed).toBe(true)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: an erase record the app holds unanswered does not hold
    // the logout. Until the app confirms it, a save or a read sends it again
    // once its earlier send gave up, and goes no further, a save saying it
    // waits for that erase; a late answer confirms it.
    it('goes on past a held erase record, saving and reading nothing until the app confirms it', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const answers: Array<() => void> = []
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(resolve => { answers.push(resolve) })
          : Promise.resolve(command === 'save_credentials' ? true : null))

        await markCredentialErasePending()

        const save = saveCredentials('bob@example.org', 'bob-secret', null)
        const refused = save.then(() => null, (error: unknown) => error)
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(5000)
        expect(isEarlierErasePending(await refused)).toBe(true)
        const read = getCredentials()
        await vi.advanceTimersByTimeAsync(2500)
        expect(await read).toBeNull()
        expect(commands()).toEqual(['record_credential_erase', 'record_credential_erase', 'record_credential_erase'])
        expect(new Set(mockInvoke.mock.calls.map(([, args]) => args.id)).size).toBe(1)

        answers[0]()
        await vi.advanceTimersByTimeAsync(0)
        await saveCredentials('bob@example.org', 'bob-secret', null)
        expect(mockInvoke.mock.calls.slice(3).map(([command]) => command)).toEqual(['save_credentials'])
        expect(hasSavedCredentials()).toBe(true)
      } finally { errors.mockRestore(); warnings.mockRestore(); vi.useRealTimers() }
    })
  })

  describe('localStorage synchronization', () => {
    it('should stay in sync: save sets flag, logout clears it', async () => {
      mockInvoke.mockResolvedValue(true)

      // Initially no flag
      expect(hasSavedCredentials()).toBe(false)

      // Save sets flag
      await saveCredentials('user@example.com', 'password', null)
      expect(hasSavedCredentials()).toBe(true)

      // Logout clears flag
      await markCredentialErasePending()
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
