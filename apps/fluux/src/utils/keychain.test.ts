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
import { installNativeLocalStorage, type StorageChange } from './nativeLocalStorage'
import { storagePair } from '@/test-utils/phoneStorage'

const STORAGE_KEY = 'xmpp-has-saved-credentials'
const UNCONFIRMED_ERASE_KEY = 'xmpp-unconfirmed-credential-erase'
const LAST_PAGE_KEY = 'xmpp-credential-page'
// The app's answer to begin_credential_page once it read every saved sign-in.
const PROVEN_PAGE = { page: 1_798_000_000_000, proven: true }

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
        page: expect.any(Number), seq: 1, jid: 'user@example.com', password: 'password', server: null,
      })
      warnSpy.mockRestore()
    })

    it('should call invoke with correct parameters when in Tauri', async () => {
      mockInvoke.mockResolvedValue(true)

      await saveCredentials('user@example.com', 'password', 'wss://example.com')

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
        page: expect.any(Number),
        seq: 1,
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

      mockInvoke.mockResolvedValueOnce(PROVEN_PAGE).mockResolvedValueOnce(true).mockResolvedValueOnce(credentials)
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
        ['begin_credential_page', { accounts: [] }],
        ['record_credential_erase', { explicit: false, accounts: [], page: expect.any(Number), seq: 1, proven: false }],
        ['delete_credentials'],
      ])
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('records a full wipe\'s erase as explicit even if no credentials flag is set', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await markCredentialErasePending({ force: true })

      expect(argsOf('record_credential_erase')).toEqual([{ explicit: true, accounts: [], page: expect.any(Number), seq: 1, proven: false }])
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
    // logout's erase leaves without waiting for that answer, at a later place
    // on the same page, so the app erases the save, or saves nothing if the
    // save arrives after the erase. The save never counts as remembered.
    it.each([
      ['desktop', 'macos', true],
      ['desktop', 'windows', false],
      ['desktop', 'linux', false],
      ['mobile', 'ios', false],
    ] as const)('sends a logout\'s erase without waiting for an unanswered save before it, on %s/%s (full wipe: %s)', async (shell, os, force) => {
      usePlatform(shell, os)
      let saved!: (written: boolean) => void
      mockInvoke.mockImplementation((command: string) => command === 'save_credentials'
        ? new Promise<boolean>(resolve => { saved = resolve })
        : Promise.resolve())

      const save = saveCredentials('user@example.com', 'password', null)
      await markCredentialErasePending({ force })
      await deleteCredentials({ purpose: 'logout' })

      expect([...commands()].sort()).toEqual(['begin_credential_page', 'delete_credentials', 'record_credential_erase', 'save_credentials'])
      const [saveArgs] = argsOf('save_credentials')
      expect(saveArgs).toEqual(expect.objectContaining({ seq: 1 }))
      expect(argsOf('record_credential_erase')).toEqual([{ explicit: force, accounts: [], page: saveArgs.page, seq: 2, proven: false }])

      saved(true)
      await save
      expect(hasSavedCredentials()).toBe(false)
    })

    // FLM-2197 review: a save waits for the app to confirm an erase an
    // earlier page kept, and a logout is asked right after it. The kept record
    // goes again at its own place, before the save's and the logout's on this
    // page; the logout's erase replaces it and so carries its accounts.
    it('sends an erase an earlier page kept before a save and a logout asked right after', async () => {
      const earlier = { explicit: false, accounts: ['alice@example.com'], page: 5, seq: 3, proven: true }
      localStorage.setItem(UNCONFIRMED_ERASE_KEY, JSON.stringify(earlier))
      let confirmEarlier!: () => void
      mockInvoke.mockImplementation((command: string, args?: { page?: number }) => {
        if (command === 'record_credential_erase' && args?.page === 5) {
          return new Promise<void>(resolve => { confirmEarlier = resolve })
        }
        return Promise.resolve(command === 'save_credentials' ? true : undefined)
      })

      const save = saveCredentials('bob@example.org', 'bob-secret', null)
      const logout = markCredentialErasePending()
      await vi.dynamicImportSettled()
      expect(commands()).toEqual(['record_credential_erase', 'begin_credential_page', 'record_credential_erase'])
      confirmEarlier()
      await Promise.all([save, logout])
      await deleteCredentials()

      const [saveArgs] = argsOf('save_credentials')
      const [sentAgain, ownErase] = argsOf('record_credential_erase')
      expect(sentAgain).toEqual(earlier)
      expect(saveArgs).toEqual(expect.objectContaining({ page: ownErase.page, seq: 1 }))
      expect(ownErase).toEqual(expect.objectContaining({ seq: 2, accounts: ['alice@example.com'] }))
      expect(hasSavedCredentials()).toBe(false)
    })

    // FLM-2197 review: a kept record whose place cannot be read still marks
    // an erase, but nothing tells which saves it erases, so it cannot be sent
    // without erasing bob, remembered after it. It stays: nothing is saved,
    // read or erased, until a logout replaces it with a record of its own
    // place that carries its accounts and its full wipe, and erases.
    it('keeps a kept erase whose place is unreadable until a logout replaces it', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      localStorage.setItem(STORAGE_KEY, 'true')
      localStorage.setItem(UNCONFIRMED_ERASE_KEY, JSON.stringify({ explicit: true, accounts: ['alice@example.com'], page: -1 }))
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))

      expect(await getCredentials()).toBeNull()
      await expect(saveCredentials('bob@example.org', 'bob-secret', null)).rejects.toThrow('earlier-erase-pending:')
      expect(await deleteCredentials()).toBe(false)
      expect(commands()).toEqual([])

      const recorded = await markCredentialErasePending()
      expect(await deleteCredentials({ recorded })).toBe(true)
      expect(commands()).toEqual(['begin_credential_page', 'record_credential_erase', 'delete_credentials'])
      expect(argsOf('record_credential_erase')).toEqual([
        { explicit: true, accounts: ['alice@example.com'], page: expect.any(Number), seq: 2, proven: false },
      ])
      expect(localStorage.getItem(UNCONFIRMED_ERASE_KEY)).toBeNull()
      errors.mockRestore()
      warnings.mockRestore()
    })

    // FLM-2197: account A's save is still running at logout, then B signs in
    // with Remember me. Only B counts as remembered, whichever save answers
    // last, and only B's save takes a place after the logout's erase.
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
      expect([a.page, b.page]).toEqual([record.page, record.page])
      expect([a.seq, record.seq, b.seq]).toEqual([1, 2, 3])
      expect(hasSavedCredentials()).toBe(true)
    })

    // FLM-2197: an earlier version can leave a password while its webview
    // flag is gone. A keep-data logout and a sign-in with Remember me
    // unticked record their erase, so the keychain is asked.
    it('asks the keychain for an explicit erase with nothing this version saved', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await markCredentialErasePending()
      await deleteCredentials({ purpose: 'logout' })

      expect(commands()).toEqual(['begin_credential_page', 'record_credential_erase', 'delete_credentials'])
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
    // only under the exact spelling it was saved with. The erase, and the
    // request for the page number that orders it, name each account this
    // device remembers as stored and in canonical form, internationalized
    // addresses included, after a switch.
    it('names the accounts this device remembered at logout, as spelled and canonical', async () => {
      usePlatform('desktop', 'windows')
      mockInvoke.mockResolvedValue(undefined)
      localStorage.setItem(LAST_LOGIN_JID, 'alice@example.com')
      retainPreviousLoginMinimum('alex@bücher.example')
      localStorage.setItem(LAST_LOGIN_JID, 'alex@bücher.example')

      await markCredentialErasePending({ force: true })

      expect(commands()).toEqual(['begin_credential_page', 'record_credential_erase'])
      for (const [, args] of mockInvoke.mock.calls) {
        expect([...args.accounts].sort()).toEqual(['alex@bücher.example', 'alex@xn--bcher-kva.example', 'alice@example.com'])
      }
    })

    it('forgets the saved sign-in once a logout records its erase, even if the erase fails', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockResolvedValueOnce(PROVEN_PAGE).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Delete failed'))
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
    // record again first, at the same place, so the app records it once;
    // once the app confirms it, it is not sent again.
    it('sends an erase record the app rejected again before the erase', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockResolvedValueOnce(PROVEN_PAGE)
          .mockRejectedValueOnce(new Error('Credential changes could not be kept'))
          .mockResolvedValue(undefined)

        await markCredentialErasePending({ force: true })
        await deleteCredentials({ purpose: 'logout' })
        await deleteCredentials()

        const [, first, again] = mockInvoke.mock.calls
        expect(commands()).toEqual([
          'begin_credential_page', 'record_credential_erase', 'record_credential_erase', 'delete_credentials', 'delete_credentials',
        ])
        expect(again).toEqual(first)
        expect(first[1]).toEqual({ explicit: true, accounts: [], page: PROVEN_PAGE.page, seq: 1, proven: true })
      } finally { errors.mockRestore() }
    })

    // FLM-2197 review: two logouts with the same accounts are two erases. An
    // answer to the first, arriving late, confirms only the first, which
    // took the earlier place.
    it('keeps a newer erase unconfirmed when the app confirms an older one late', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const answers: Array<() => void> = []
        mockInvoke.mockImplementation((command: string) => command === 'begin_credential_page'
          ? Promise.resolve(PROVEN_PAGE)
          : new Promise<void>(resolve => { answers.push(resolve) }))

        const firstLogout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await firstLogout
        void markCredentialErasePending()
        await vi.advanceTimersByTimeAsync(0)
        const [first, second] = argsOf('record_credential_erase')
        answers[0]()
        await vi.advanceTimersByTimeAsync(0)

        expect(second).toEqual({ ...first, seq: first.seq + 1 })
        expect(JSON.parse(localStorage.getItem(UNCONFIRMED_ERASE_KEY) ?? 'null')).toEqual(second)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: logout's record and its erase share the one keychain
    // deadline the erase had before logout recorded anything, also when the
    // login form, which disconnect opens, erases between them.
    it('holds a logout no longer than one keychain deadline across its record and its erase', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockImplementation((command: string) => {
          if (command === 'begin_credential_page') return Promise.resolve(PROVEN_PAGE)
          return command === 'record_credential_erase'
            ? new Promise<void>(resolve => { setTimeout(resolve, 2000) })
            : new Promise<void>(() => {})
        })

        let completed = false
        const cleanup = (async () => {
          const recorded = await markCredentialErasePending()
          void deleteCredentials()
          await deleteCredentials({ recorded })
        })().then(() => { completed = true })
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2499)
        expect(commands()).toEqual(['begin_credential_page', 'record_credential_erase', 'delete_credentials', 'delete_credentials'])
        expect(completed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await cleanup
        expect(completed).toBe(true)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: the app holds back this page's number while the date
    // is set back ten seconds. The logout's record and its erase still share
    // the one keychain deadline, measured on a clock the date does not move.
    it('holds a logout no longer than one keychain deadline when the date is set back during it', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockImplementation((command: string) => command === 'begin_credential_page' || command === 'delete_credentials'
          ? new Promise<never>(() => {})
          : Promise.resolve())

        let completed = false
        const cleanup = (async () => {
          const recorded = await markCredentialErasePending()
          await deleteCredentials({ recorded })
        })().then(() => { completed = true })
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(1000)
        vi.setSystemTime(Date.now() - 10_000)
        await vi.advanceTimersByTimeAsync(1499)
        expect(completed).toBe(false)
        // The deadline's last steps wait on the app's module, and fake timers
        // run a zero delay set during a tick one millisecond later.
        for (let step = 0; step < 3; step += 1) {
          await vi.advanceTimersByTimeAsync(1)
          await vi.dynamicImportSettled()
        }
        expect(completed).toBe(true)
        await cleanup
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: an erase record the app holds unanswered holds the
    // logout no longer than one keychain deadline. Until the app confirms
    // it, a save or a read sends it again and goes no further, a save saying
    // it waits for that erase; a late answer confirms it.
    it('goes on past a held erase record after one deadline, saving and reading nothing until the app confirms it', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const answers: Array<() => void> = []
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(resolve => { answers.push(resolve) })
          : Promise.resolve(command === 'save_credentials' ? true : null))

        const logout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await logout

        const save = saveCredentials('bob@example.org', 'bob-secret', null)
        const refused = save.then(() => null, (error: unknown) => error)
        await vi.advanceTimersByTimeAsync(2500)
        expect(isEarlierErasePending(await refused)).toBe(true)
        const read = getCredentials()
        await vi.advanceTimersByTimeAsync(2500)
        expect(await read).toBeNull()
        expect(commands()).toEqual(['begin_credential_page', 'record_credential_erase', 'record_credential_erase', 'record_credential_erase'])
        expect(new Set(argsOf('record_credential_erase').map((args) => JSON.stringify(args))).size).toBe(1)

        answers[0]()
        await vi.advanceTimersByTimeAsync(0)
        await saveCredentials('bob@example.org', 'bob-secret', null)
        expect(commands().slice(4)).toEqual(['save_credentials'])
        expect(hasSavedCredentials()).toBe(true)
      } finally { errors.mockRestore(); warnings.mockRestore(); vi.useRealTimers() }
    })
  })

  // FLM-2197 review: on iPhone a logout goes on once either the app or native
  // storage keeps its erase, so a restart still runs it; with neither, its
  // record and its erase go on after one deadline saying so, run no erase the
  // app has no record of, and keep the record for this page to send again.
  describe('iPhone erase handoff', () => {
    it.each(['stored', 'failed', 'held'] as const)('with native storage %s and no answer from the app', async (outcome) => {
      usePlatform('mobile', 'ios')
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const disk: Record<string, string> = {}
      const apply = async (change: StorageChange) => {
        if (outcome === 'held') return new Promise<void>(() => {})
        if (outcome === 'failed') throw new Error('disk full')
        for (const key of change.remove) delete disk[key]
        Object.assign(disk, change.set)
      }
      const launch = (initial: Record<string, string>) => {
        const [storage] = storagePair()
        vi.stubGlobal('localStorage', storage)
        return installNativeLocalStorage(storage, initial, { load: async () => ({ ...disk }), apply })
      }
      let native = launch({})
      try {
        mockInvoke.mockImplementation((command: string) => command === 'begin_credential_page'
          ? Promise.resolve(PROVEN_PAGE)
          : new Promise<void>(() => {}))

        const logout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        const recorded = await logout
        const deletion = deleteCredentials({ recorded })
        await vi.advanceTimersByTimeAsync(2500)

        expect(recorded.kept).toBe(outcome === 'stored')
        expect(await deletion).toBe(outcome === 'stored')
        expect(commands()).not.toContain('delete_credentials')
        const [record] = argsOf('record_credential_erase')
        expect(JSON.parse(localStorage.getItem(UNCONFIRMED_ERASE_KEY)!)).toEqual(record)

        native.uninstall()
        resetKeychainLaunchStateForTesting()
        native = launch({ ...disk })
        mockInvoke.mockReset().mockResolvedValue(null)
        await getCredentials()
        expect(argsOf('record_credential_erase')).toEqual(outcome === 'stored' ? [record] : [])
      } finally { native.uninstall(); vi.unstubAllGlobals(); errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: a page keeps its erase record until the app confirms
    // it, and the app orders every save and erase by the place it carries.
    describe('places of saves and erases', () => {
      // Your choice "Protect the next password": the app gives each page a
      // number, and an erase removes only what was asked for before it. A
      // record kept over a restart goes again with the place its page gave
      // it; the save after it carries this page's.
      it('sends the kept record again with the place of the page that asked for it', async () => {
        usePlatform('mobile', 'ios')
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        mockInvoke.mockImplementation((command: string) => command === 'begin_credential_page'
          ? Promise.resolve({ page: 1, proven: true })
          : Promise.reject(new Error('unavailable')))
        await markCredentialErasePending()

        resetKeychainLaunchStateForTesting()
        mockInvoke.mockReset().mockImplementation((command: string) =>
          Promise.resolve(command === 'begin_credential_page' ? { page: 2, proven: true } : true))
        await saveCredentials('bob@example.org', 'secret', null)

        expect(argsOf('record_credential_erase')).toEqual([{ explicit: false, accounts: [], page: 1, seq: 1, proven: true }])
        expect(argsOf('save_credentials')).toEqual([expect.objectContaining({ page: 2, seq: 1 })])
        errors.mockRestore()
      })

      // Two requests a page asks for without yielding take their places in
      // the order their callers asked, whichever reaches the app first.
      it('numbers a save and an erase in the order their callers asked', async () => {
        usePlatform('mobile', 'ios')
        mockInvoke.mockImplementation((command: string) =>
          Promise.resolve(command === 'begin_credential_page' ? { page: 3, proven: true } : true))
        const save = saveCredentials('alice@example.com', 'secret', null)
        const logout = markCredentialErasePending()
        await Promise.all([save, logout])

        expect(argsOf('save_credentials')).toEqual([expect.objectContaining({ page: 3, seq: 1 })])
        expect(argsOf('record_credential_erase')).toEqual([expect.objectContaining({ page: 3, seq: 2 })])
      })

      // FLM-2197 review: when the app holds back or refuses a page's number,
      // logout still ends within one keychain deadline, numbered by the clock
      // as the app numbers it itself; a number arriving later changes nothing
      // on that page. On iPhone, the copy native storage keeps then carries
      // that place across a restart, and the next page numbers itself after
      // it even when the app answers a lower number.
      it.each(['held', 'refused'] as const)('numbers a page by the clock when the app %s its number', async (outcome) => {
        usePlatform('mobile', 'ios')
        vi.useFakeTimers()
        vi.setSystemTime(50_000)
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        const disk: Record<string, string> = {}
        const launch = (initial: Record<string, string>) => {
          const [storage] = storagePair()
          vi.stubGlobal('localStorage', storage)
          return installNativeLocalStorage(storage, initial, {
            load: async () => ({ ...disk }),
            apply: async (change: StorageChange) => {
              for (const key of change.remove) delete disk[key]
              Object.assign(disk, change.set)
            },
          })
        }
        let native = launch({})
        try {
          localStorage.setItem(LAST_PAGE_KEY, '40000')
          let giveNumber!: (page: { page: number, proven: boolean }) => void
          mockInvoke.mockImplementation((command: string) => {
            if (command !== 'begin_credential_page') return new Promise<void>(() => {})
            return outcome === 'held'
              ? new Promise<{ page: number, proven: boolean }>(resolve => { giveNumber = resolve })
              : Promise.reject(new Error('Credential changes could not be kept'))
          })
          let ended = false
          const logout = markCredentialErasePending().then((erase) => { ended = true; return erase })
          await vi.dynamicImportSettled()
          await vi.advanceTimersByTimeAsync(2500)
          expect(ended).toBe(true)
          expect((await logout).kept).toBe(true)
          if (outcome === 'held') giveNumber({ page: 90_000, proven: true })
          void markCredentialErasePending()
          await vi.advanceTimersByTimeAsync(0)
          // The clock when the page stopped waiting for its number.
          const page = outcome === 'held' ? 52_500 : 50_000
          const [first, second] = argsOf('record_credential_erase')
          expect([first, second]).toEqual([
            { explicit: false, accounts: [], page, seq: 1, proven: false },
            { explicit: false, accounts: [], page, seq: 2, proven: false },
          ])

          native.uninstall()
          resetKeychainLaunchStateForTesting()
          native = launch({ ...disk })
          mockInvoke.mockReset().mockImplementation((command: string) =>
            Promise.resolve(command === 'begin_credential_page' ? { page: 30_000, proven: true } : true))
          await saveCredentials('bob@example.org', 'secret', null)

          expect(argsOf('record_credential_erase')).toEqual([second])
          expect(argsOf('save_credentials')).toEqual([expect.objectContaining({ page: page + 1, seq: 1 })])
        } finally { native.uninstall(); vi.unstubAllGlobals(); errors.mockRestore(); vi.useRealTimers() }
      })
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
