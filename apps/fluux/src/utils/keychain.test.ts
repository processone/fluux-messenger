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
import { hasSavedCredentials, saveCredentials, getCredentials, deleteCredentials, resetKeychainLaunchStateForTesting, SavedCredentialsNotErasedError } from './keychain'
import { savedPasswordKept } from './savedPasswordNotice'

const STORAGE_KEY = 'xmpp-has-saved-credentials'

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

    // FLM-2167 review: Android's Remember me choice gates its saved password;
    // desktop keeps counting it from the flag alone.
    it('on desktop counts a saved password whatever the Remember me choice', () => {
      localStorage.setItem(STORAGE_KEY, 'true')
      localStorage.setItem('xmpp-remember-me', 'false')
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

    // FLM-2167: Android keeps the Remember me password natively too, so it survives process death without FAST.
    it.each(['ios', 'android'] as const)('saves to the native store on %s', async (os) => {
      mockInvoke.mockResolvedValue(undefined)

      usePlatform('mobile', os)
      await saveCredentials('user@example.com', 'password', null)

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', { jid: 'user@example.com', password: 'password', server: null })
    })

    it('should call invoke with correct parameters when in Tauri', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await saveCredentials('user@example.com', 'password', 'wss://example.com')

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
        jid: 'user@example.com',
        password: 'password',
        server: 'wss://example.com',
      })
    })

    it('should set localStorage flag after successful save', async () => {
      mockInvoke.mockResolvedValue(undefined)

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

      mockInvoke.mockResolvedValueOnce(undefined).mockResolvedValueOnce(credentials)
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

      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials')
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

      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials', { force: true })
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    // FLM-2167 review: Android's erase shows no prompt, so logout erases even
    // after the webview lost the flag; desktop still skips (test above).
    it('erases on Android without the saved-credentials flag', async () => {
      usePlatform('mobile', 'android')
      mockInvoke.mockResolvedValue(undefined)

      await deleteCredentials()

      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials')
    })

    // FLM-2167 review: a Remember me save still running when logout erases
    // must not land after the erase, and a sign-in saved after that logout
    // must not be erased by it.
    it('runs Android saves and erases one at a time, in the order asked', async () => {
      usePlatform('mobile', 'android')
      localStorage.setItem('xmpp-remember-me', 'true')
      let releaseFirstSave!: () => void
      mockInvoke.mockImplementation((command: string, args?: { jid?: string }) =>
        command === 'save_credentials' && args?.jid === 'first@example.com'
          ? new Promise<void>((resolve) => { releaseFirstSave = resolve })
          : Promise.resolve())
      const started = () => mockInvoke.mock.calls.map(([command, args]) => args?.jid ? `${command} ${args.jid}` : command)

      const first = saveCredentials('first@example.com', 'first-password', null)
      await vi.waitFor(() => expect(started()).toEqual(['save_credentials first@example.com']))
      const erase = deleteCredentials()
      const second = saveCredentials('second@example.com', 'second-password', null)
      // Lets both calls run as far as they can while the first save is held.
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(started()).toEqual(['save_credentials first@example.com'])

      releaseFirstSave()
      await Promise.all([first, erase, second])

      expect(started()).toEqual(['save_credentials first@example.com', 'delete_credentials', 'save_credentials second@example.com'])
      expect(hasSavedCredentials()).toBe(true)
    })

    // FLM-2167 review: an Android erase that its store did not confirm reaches
    // logout and the login form, which tell the person.
    it('rejects on Android when its store refuses the erase', async () => {
      usePlatform('mobile', 'android')
      localStorage.setItem(STORAGE_KEY, 'true')
      mockInvoke.mockRejectedValue(new Error('Saved sign-in could not be erased (IOException)'))
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(deleteCredentials()).rejects.toBeInstanceOf(SavedCredentialsNotErasedError)
      expect(hasSavedCredentials()).toBe(false)
      errors.mockRestore()
    })

    it('rejects on Android when its store does not answer the erase in time', async () => {
      usePlatform('mobile', 'android')
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockReturnValue(new Promise(() => {}))
        const outcome = deleteCredentials().then(() => 'erased', (error: unknown) => error)
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)

        expect(await outcome).toBeInstanceOf(SavedCredentialsNotErasedError)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2167 review: an unticked Remember me sign-in whose erase gave up
    // waiting behind an earlier save must not have that save make the
    // password usable again.
    it('keeps a save that lands after an Android erase gave up from making the password usable', async () => {
      usePlatform('mobile', 'android')
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        localStorage.setItem('xmpp-remember-me', 'true')
        let releaseSave!: () => void
        mockInvoke.mockImplementation((command: string) => command === 'save_credentials'
          ? new Promise<void>((resolve) => { releaseSave = resolve })
          : new Promise(() => {}))
        const save = saveCredentials('user@example.com', 'secret', null)
        await vi.dynamicImportSettled()
        // The unticked sign-in saves its choice, then erases (LoginScreen).
        localStorage.setItem('xmpp-remember-me', 'false')
        const erase = deleteCredentials().then(() => 'erased', (error: unknown) => error)
        await vi.advanceTimersByTimeAsync(2500)
        expect(await erase).toBeInstanceOf(SavedCredentialsNotErasedError)

        releaseSave()
        await save
        expect(localStorage.getItem(STORAGE_KEY)).toBe('true')
        expect(hasSavedCredentials()).toBe(false)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2167 review: the sign-in form shows an unconfirmed Android erase
    // until a later erase or save replaces the record.
    it('raises the notice for an unconfirmed Android erase until a later save or erase is confirmed', async () => {
      usePlatform('mobile', 'android')
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const refuseErase = () => mockInvoke.mockRejectedValueOnce(new Error('Saved sign-in could not be erased (IOException)'))
      try {
        refuseErase()
        await deleteCredentials().catch(() => {})
        expect(savedPasswordKept.getState()).toBe(true)
        mockInvoke.mockResolvedValueOnce(undefined)
        await saveCredentials('user@example.com', 'secret', null)
        expect(savedPasswordKept.getState()).toBe(false)

        refuseErase()
        await deleteCredentials().catch(() => {})
        expect(savedPasswordKept.getState()).toBe(true)
        mockInvoke.mockResolvedValueOnce(undefined)
        await deleteCredentials()
        expect(savedPasswordKept.getState()).toBe(false)
      } finally { errors.mockRestore() }
    })

    it('withdraws the notice when an Android erase is confirmed after its deadline', async () => {
      usePlatform('mobile', 'android')
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        let confirmErase!: () => void
        mockInvoke.mockReturnValue(new Promise<void>((resolve) => { confirmErase = resolve }))
        const erase = deleteCredentials().catch(() => {})
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await erase
        expect(savedPasswordKept.getState()).toBe(true)

        confirmErase()
        await vi.waitFor(() => expect(savedPasswordKept.getState()).toBe(false))
      } finally { errors.mockRestore(); vi.useRealTimers() }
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
        expect(localStorage.getItem(STORAGE_KEY)).toBe('true')
        answer()
        await deletion
        expect(completed).toBe(true)
        expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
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
      mockInvoke.mockResolvedValue(undefined)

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
