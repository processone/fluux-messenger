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
import { hasSavedCredentials, saveCredentials, getCredentials, deleteCredentials, resetKeychainLaunchStateForTesting } from './keychain'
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
        const erase = deleteCredentials()
        await vi.advanceTimersByTimeAsync(2500)
        await erase

        releaseSave()
        await save
        expect(localStorage.getItem(STORAGE_KEY)).toBe('true')
        expect(hasSavedCredentials()).toBe(false)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2167 review: the sign-in form and the chat view show a saved
    // password Android refused to erase, until a later erase (below) or save
    // replaces the record; a refused erase is logged, not thrown, and clears
    // the flag.
    it('raises the notice for a refused Android erase until a later save replaces the record', async () => {
      usePlatform('mobile', 'android')
      localStorage.setItem(STORAGE_KEY, 'true')
      localStorage.setItem('xmpp-remember-me', 'true')
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockRejectedValueOnce(new Error('Saved sign-in could not be erased (IOException)'))
        await deleteCredentials()
        expect(savedPasswordKept.getState()).toBe(true)
        expect(hasSavedCredentials()).toBe(false)

        mockInvoke.mockResolvedValueOnce(undefined)
        await saveCredentials('user@example.com', 'secret', null)
        expect(savedPasswordKept.getState()).toBe(false)
      } finally { errors.mockRestore() }
    })

    // FLM-2167 review: the notice follows what the store did, in its order,
    // not the deadline logout and sign-in stop waiting at, which an earlier
    // save still running can outlast.
    it('keeps the notice for a refused Android erase when an earlier save finishes after its deadline', async () => {
      usePlatform('mobile', 'android')
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        let releaseSave!: () => void
        mockInvoke.mockImplementation((command: string) => command === 'save_credentials'
          ? new Promise<void>((resolve) => { releaseSave = resolve })
          : Promise.reject(new Error('Saved sign-in could not be erased (IOException)')))
        const save = saveCredentials('user@example.com', 'secret', null)
        await vi.dynamicImportSettled()
        const erase = deleteCredentials()
        await vi.advanceTimersByTimeAsync(2500)
        await erase

        releaseSave()
        await save

        await vi.waitFor(() => expect(savedPasswordKept.getState()).toBe(true))
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    it('removes the notice when an Android erase is confirmed after its deadline', async () => {
      usePlatform('mobile', 'android')
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockRejectedValueOnce(new Error('Saved sign-in could not be erased (IOException)'))
        await deleteCredentials()
        expect(savedPasswordKept.getState()).toBe(true)
        let confirmErase!: () => void
        mockInvoke.mockReturnValueOnce(new Promise<void>((resolve) => { confirmErase = resolve }))
        const erase = deleteCredentials()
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

    // FLM-2197: logging out while a Remember me save still runs must not let
    // that save land after the erase, before or after the save sets the flag.
    it.each([
      ['desktop', 'macos', { purpose: 'logout' }],
      ['desktop', 'windows', { purpose: 'logout' }],
      ['desktop', 'linux', { purpose: 'logout' }],
      ['mobile', 'ios', { purpose: 'logout' }],
      ['desktop', 'macos', { force: true }],
    ] as const)('erases after a save still running on %s/%s with %j', async (shell, os, options) => {
      usePlatform(shell, os)
      let saved!: () => void
      mockInvoke.mockImplementation((command: string) => command === 'save_credentials'
        ? new Promise<void>(resolve => { saved = resolve })
        : Promise.resolve())

      const save = saveCredentials('user@example.com', 'password', null)
      await vi.dynamicImportSettled()
      const deletion = deleteCredentials(options)
      await vi.dynamicImportSettled()
      expect(mockInvoke.mock.calls.map(([command]) => command)).toEqual(['save_credentials'])

      saved()
      await save
      await deletion
      expect(mockInvoke.mock.calls.map(([command]) => command)).toEqual(['save_credentials', 'delete_credentials'])
      expect(hasSavedCredentials()).toBe(false)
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
      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials')

      mockInvoke.mockClear()
      await deleteCredentials()
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    // FLM-2197: waiting for a save must not hold logout past the short bound.
    it('stops waiting for a save at the deadline and still erases', async () => {
      usePlatform('desktop', 'windows')
      vi.useFakeTimers()
      try {
        mockInvoke.mockImplementation((command: string) => command === 'save_credentials'
          ? new Promise<void>(() => {})
          : Promise.resolve())
        void saveCredentials('user@example.com', 'password', null)
        await vi.dynamicImportSettled()
        let completed = false
        const deletion = deleteCredentials().then(() => { completed = true })
        await vi.advanceTimersByTimeAsync(2499)
        expect(mockInvoke).not.toHaveBeenCalledWith('delete_credentials')
        await vi.advanceTimersByTimeAsync(1)
        await vi.dynamicImportSettled()
        await deletion
        expect(completed).toBe(true)
        expect(mockInvoke).toHaveBeenCalledWith('delete_credentials')
      } finally { vi.useRealTimers() }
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
