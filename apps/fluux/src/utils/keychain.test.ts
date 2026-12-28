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
        page: expect.any(String), seq: 1, jid: 'user@example.com', password: 'password', server: null,
      })
      warnSpy.mockRestore()
    })

    it('should call invoke with correct parameters when in Tauri', async () => {
      mockInvoke.mockResolvedValue(true)

      await saveCredentials('user@example.com', 'password', 'wss://example.com')

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
        page: expect.any(String),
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

    // FLM-2197 review: the app orders a page's saves and erases by the page
    // and the place each request takes on it. A reload starts over at the
    // first place, so it must not reuse the id of the page it replaced, whose
    // erase would then drop the reloaded page's first saves.
    it('draws a new page id at each load, so the app orders a reloaded page\'s requests on their own', async () => {
      mockInvoke.mockResolvedValue(true)
      // Two loads of the module, as two page loads. Neither is reset for
      // tests, which would draw an id of its own.
      for (let load = 0; load < 2; load++) {
        vi.resetModules()
        const loadedPlatform = await import('@/platform')
        const restoreLoaded = loadedPlatform.setPlatformForTesting({ shell: 'desktop', os: 'macos' })
        try {
          const loaded = await import('./keychain')
          await loaded.saveCredentials('user@example.com', 'password', null)
        } finally { restoreLoaded() }
      }

      const [before, after] = argsOf('save_credentials')
      expect([before.seq, after.seq]).toEqual([1, 1])
      expect(after.page).not.toEqual(before.page)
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

      const recorded = await markCredentialErasePending()
      expect(await deleteCredentials({ recorded })).toBe(true)

      expect(mockInvoke.mock.calls).toEqual([
        ['record_credential_erase', { explicit: false, accounts: [], page: expect.any(String), seq: 1 }],
        ['delete_credentials'],
      ])
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('records a full wipe\'s erase as explicit even if no credentials flag is set', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await markCredentialErasePending({ force: true })

      expect(argsOf('record_credential_erase')).toEqual([{ explicit: true, accounts: [], page: expect.any(String), seq: 1 }])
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
      const recorded = await markCredentialErasePending({ force })
      await deleteCredentials({ purpose: 'logout', recorded })

      expect([...commands()].sort()).toEqual(['delete_credentials', 'record_credential_erase', 'save_credentials'])
      const [saveArgs] = argsOf('save_credentials')
      expect(saveArgs).toEqual(expect.objectContaining({ seq: 1 }))
      expect(argsOf('record_credential_erase')).toEqual([{ explicit: force, accounts: [], page: saveArgs.page, seq: 2 }])

      saved(true)
      await save
      expect(hasSavedCredentials()).toBe(false)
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
      const recorded = await markCredentialErasePending()
      const erase = deleteCredentials({ purpose: 'logout', recorded })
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

      const recorded = await markCredentialErasePending()
      await deleteCredentials({ purpose: 'logout', recorded })

      expect(commands()).toEqual(['record_credential_erase', 'delete_credentials'])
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

      expect(commands()).toEqual(['record_credential_erase'])
      const [record] = argsOf('record_credential_erase')
      expect([...record.accounts].sort()).toEqual(['alex@bücher.example', 'alex@xn--bcher-kva.example', 'alice@example.com'])
    })

    it('forgets the saved sign-in once a logout records its erase, even if the erase fails', async () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Delete failed'))
      // Silence expected console.error
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const recorded = await markCredentialErasePending()
      expect(await deleteCredentials({ recorded })).toBe(false)

      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    // FLM-2197 review: without its record the app has no erase to run, so
    // the erase reports that it is not done instead of asking the app for one,
    // and a password it was to remove may remain.
    it.each(['rejects', 'holds'] as const)('answers that an erase is not done, and runs none, when the app %s its record', async (answer) => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockImplementation((command: string) => {
          if (command !== 'record_credential_erase') return Promise.resolve()
          return answer === 'rejects'
            ? Promise.reject(new Error('Keychain task panicked'))
            : new Promise<void>(() => {})
        })

        const recording = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        const recorded = await recording

        expect(recorded.kept).toBe(false)
        expect(await deleteCredentials({ purpose: 'logout', recorded })).toBe(false)
        expect(commands()).toEqual(['record_credential_erase'])
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: the app starts an erase when its record arrives, even
    // after the deadline the logout waited. The sign-in form's later erase
    // then reports the erase done.
    it('counts an erase done once the app answers its record after the deadline', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        let answer!: () => void
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(resolve => { answer = resolve })
          : Promise.resolve())

        const recording = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        expect((await recording).kept).toBe(false)
        answer()
        await vi.advanceTimersByTimeAsync(0)

        expect(await deleteCredentials({ purpose: 'logout' })).toBe(true)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: two logouts with the same accounts are two erases. An
    // answer to the first, arriving late, says nothing of the second.
    it('keeps a newer erase not done when the app answers an older record late', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const answers: Array<() => void> = []
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(resolve => { answers.push(resolve) })
          : Promise.resolve())

        const first = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await first
        void markCredentialErasePending()
        await vi.advanceTimersByTimeAsync(0)
        answers[0]()
        await vi.advanceTimersByTimeAsync(0)

        const [older, newer] = argsOf('record_credential_erase')
        expect(newer).toEqual({ ...older, seq: older.seq + 1 })
        expect(await deleteCredentials()).toBe(false)
        answers[1]()
        await vi.advanceTimersByTimeAsync(0)
        expect(await deleteCredentials()).toBe(true)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: a save asked for after an erase must reach the app
    // after that erase's record, or the record would erase it. It waits for
    // the record's answer no longer than the keychain deadline, then fails
    // saying an earlier erase is pending, without reaching the keychain; once
    // the app answers, a save goes through.
    it('waits for an earlier erase record before saving, and refuses the save after one deadline', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        let answer!: () => void
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(resolve => { answer = resolve })
          : Promise.resolve(command === 'save_credentials' ? true : undefined))

        const logout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await logout

        const refused = saveCredentials('bob@example.org', 'bob-secret', null).then(() => null, (error: unknown) => error)
        await vi.advanceTimersByTimeAsync(2499)
        expect(commands()).toEqual(['record_credential_erase'])
        await vi.advanceTimersByTimeAsync(1)
        expect(isEarlierErasePending(await refused)).toBe(true)
        expect(commands()).toEqual(['record_credential_erase'])

        answer()
        await vi.advanceTimersByTimeAsync(0)
        await saveCredentials('bob@example.org', 'bob-secret', null)
        expect(commands()).toEqual(['record_credential_erase', 'save_credentials'])
        expect(hasSavedCredentials()).toBe(true)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: logout's record and its erase share the one keychain
    // deadline the erase had before logout recorded anything, also when the
    // login form, which disconnect opens, erases between them.
    it('holds a logout no longer than one keychain deadline across its record and its erase', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(resolve => { setTimeout(resolve, 2000) })
          : new Promise<void>(() => {}))

        let completed = false
        const cleanup = (async () => {
          const recorded = await markCredentialErasePending()
          void deleteCredentials()
          await deleteCredentials({ recorded })
        })().then(() => { completed = true })
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2499)
        expect(commands()).toEqual(['record_credential_erase', 'delete_credentials', 'delete_credentials'])
        expect(completed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await cleanup
        expect(completed).toBe(true)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: the date is set back ten seconds while the app takes
    // its time to answer the record. The logout's record and its erase still
    // share the one keychain deadline, measured on a clock the date does not
    // move.
    it('holds a logout no longer than one keychain deadline when the date is set back during it', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(resolve => { setTimeout(resolve, 2000) })
          : new Promise<never>(() => {}))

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
      const recorded = await markCredentialErasePending()
      await deleteCredentials({ recorded })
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
