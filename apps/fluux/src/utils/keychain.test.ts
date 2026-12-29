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
  isEarlierErasePending, keepEraseOutcomeAcrossReload, resetKeychainLaunchStateForTesting,
} from './keychain'
import { LAST_LOGIN_JID, retainPreviousLoginMinimum } from './loginMinimum'
import { savedPasswordKept } from './savedPasswordNotice'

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
    // FLM-2197: the iOS app orders a save by its page and place; Android orders its own.
    it.each([
      ['ios', true, { page: expect.any(String), seq: 1, earlier: [] }],
      ['android', undefined, {}],
    ] as const)('saves to the native store on %s', async (os, answer, order) => {
      mockInvoke.mockResolvedValue(answer)

      usePlatform('mobile', os)
      await saveCredentials('user@example.com', 'password', null)

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', { ...order, jid: 'user@example.com', password: 'password', server: null })
    })

    it('should call invoke with correct parameters when in Tauri', async () => {
      mockInvoke.mockResolvedValue(true)

      await saveCredentials('user@example.com', 'password', 'wss://example.com')

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
        page: expect.any(String),
        seq: 1,
        earlier: [],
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
        ['record_credential_erase', { explicit: false, accounts: [], page: expect.any(String), seq: 1, earlier: [], sweep: true }],
        ['delete_credentials'],
      ])
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('records a full wipe\'s erase as explicit even if no credentials flag is set', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await markCredentialErasePending({ force: true })

      expect(argsOf('record_credential_erase')).toEqual([{ explicit: true, accounts: [], page: expect.any(String), seq: 1, earlier: [], sweep: true }])
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    // FLM-2167 review: Android's erase shows no prompt, so logout erases even
    // after the webview lost the flag.
    it('erases on Android without the saved-credentials flag', async () => {
      usePlatform('mobile', 'android')
      mockInvoke.mockResolvedValue(undefined)

      await deleteCredentials()

      expect(mockInvoke).toHaveBeenCalledWith('delete_credentials')
    })

    // FLM-2197: Android orders its erases among its saves itself, and its app
    // has no erase record, so an unticked sign-in's or a full wipe's erase
    // still runs there.
    it('records nothing on Android and still erases there', async () => {
      usePlatform('mobile', 'android')
      mockInvoke.mockResolvedValue(undefined)

      const recorded = await markCredentialErasePending({ force: true })
      await deleteCredentials({ force: true, recorded })

      expect(commands()).toEqual(['delete_credentials'])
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
      expect(argsOf('record_credential_erase')).toEqual([{ explicit: force, accounts: [], page: saveArgs.page, seq: 2, earlier: [], sweep: true }])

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

    // FLM-2197 review: only a record the app answered releases a later save.
    // One it rejected leaves the earlier password where a listing keychain
    // still holds it, so Remember me saves nothing until an erase is recorded.
    it('refuses a save after an erase record the app rejected, and saves once a later one is recorded', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? Promise.reject(new Error('Keychain task panicked'))
          : Promise.resolve(command === 'save_credentials' ? true : undefined))
        expect((await markCredentialErasePending()).kept).toBe(false)

        const refused = await saveCredentials('bob@example.org', 'bob-secret', null).then(() => null, (error: unknown) => error)
        expect(isEarlierErasePending(refused)).toBe(true)
        expect(commands()).toEqual(['record_credential_erase'])

        mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))
        expect((await markCredentialErasePending()).kept).toBe(true)
        await saveCredentials('bob@example.org', 'bob-secret', null)
        expect(commands()).toEqual(['record_credential_erase', 'record_credential_erase', 'save_credentials'])
        expect(hasSavedCredentials()).toBe(true)
      } finally { errors.mockRestore() }
    })

    // FLM-2197 review: logout's record can go unanswered before the desktop
    // sign-in form reloads the page. The reloaded page's erase finds no
    // record in the app, which answers it as done, so the page says the erase
    // is not done and saves nothing until a later erase is recorded. A
    // logout the app recorded stays quiet after the reload.
    it.each([
      ['rejects', false],
      ['never answers', false],
      ['records', true],
    ] as const)('after a reload, reports a logout erase the app %s: done %s', async (answer, done) => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockInvoke.mockImplementation((command: string) => {
          if (command !== 'record_credential_erase') return Promise.resolve()
          if (answer === 'rejects') return Promise.reject(new Error('Keychain task panicked'))
          return answer === 'records' ? Promise.resolve() : new Promise<void>(() => {})
        })
        const logout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        expect((await logout).kept).toBe(done)

        // The reload: a fresh module in the same window, whose app has no
        // erase recorded and answers its delete as done.
        vi.resetModules()
        const loadedPlatform = await import('@/platform')
        const restoreLoaded = loadedPlatform.setPlatformForTesting({ shell: 'desktop', os: 'linux' })
        try {
          const reloaded = await import('./keychain')
          mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))
          expect(await reloaded.deleteCredentials({ purpose: 'logout' })).toBe(done)
          const save = await reloaded.saveCredentials('bob@example.org', 'bob-secret', null).then(() => null, (error: unknown) => error)
          expect(isEarlierErasePending(save)).toBe(!done)
        } finally { restoreLoaded() }
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: a page's requests name the pages its window loaded
    // before it, so the app refuses one of theirs that first reaches it
    // after this page's.
    it('names the pages its window loaded before in its saves and erase records', async () => {
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))
      for (let load = 0; load < 2; load++) {
        vi.resetModules()
        const loadedPlatform = await import('@/platform')
        const restoreLoaded = loadedPlatform.setPlatformForTesting({ shell: 'desktop', os: 'windows' })
        try {
          const loaded = await import('./keychain')
          await loaded.saveCredentials('user@example.com', 'password', null)
          await loaded.markCredentialErasePending()
        } finally { restoreLoaded() }
      }

      const [firstSave, secondSave] = argsOf('save_credentials')
      const [firstRecord, secondRecord] = argsOf('record_credential_erase')
      expect([firstSave.earlier, firstRecord.earlier]).toEqual([[], []])
      expect([secondSave.earlier, secondRecord.earlier]).toEqual([[firstSave.page], [firstSave.page]])
    })

    // FLM-2207 review: in a window whose sessionStorage keeps what pages
    // write, a reloaded page stays quiet and saves after saves, and after an
    // erase the app recorded.
    it('keeps a reloaded page quiet after saves and a recorded erase', async () => {
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))
      const done: boolean[] = []
      for (const erase of [false, true, false]) {
        vi.resetModules()
        const loadedPlatform = await import('@/platform')
        const restoreLoaded = loadedPlatform.setPlatformForTesting({ shell: 'desktop', os: 'linux' })
        try {
          const loaded = await import('./keychain')
          done.push(await loaded.deleteCredentials({ purpose: 'logout' }))
          await loaded.saveCredentials('user@example.com', 'password', null)
          if (erase) expect((await loaded.markCredentialErasePending()).kept).toBe(true)
          // As the sign-in form does before its reload on desktop.
          loaded.keepEraseOutcomeAcrossReload()
        } finally { restoreLoaded() }
      }

      expect(done).toEqual([true, true, true])
      expect(argsOf('save_credentials')).toHaveLength(3)
    })

    // FLM-2207 review: a page that cannot add itself to its window's page
    // list in sessionStorage sends no save or erase record, since no later
    // page could name it, and reports its erase not done. The page a reload
    // loads once sessionStorage takes writes again reports it too.
    it('sends no save or erase record from a page whose window cannot keep it', async () => {
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))
      vi.resetModules()
      const earlierPlatform = await import('@/platform')
      const restoreEarlier = earlierPlatform.setPlatformForTesting({ shell: 'desktop', os: 'linux' })
      try {
        await (await import('./keychain')).saveCredentials('user@example.com', 'password', null)
      } finally { restoreEarlier() }
      mockInvoke.mockClear()
      const refusing = vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
        throw new DOMException('Storage full', 'QuotaExceededError')
      })
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await expect(saveCredentials('user@example.com', 'password', null)).rejects.toThrow('cannot keep the order')
        expect((await markCredentialErasePending()).kept).toBe(false)
        expect(await deleteCredentials({ purpose: 'logout' })).toBe(false)

        expect(commands()).toEqual(['delete_credentials'])
        expect(hasSavedCredentials()).toBe(false)
      } finally { refusing.mockRestore(); warnings.mockRestore(); errors.mockRestore() }

      vi.resetModules()
      const loadedPlatform = await import('@/platform')
      const restoreLoaded = loadedPlatform.setPlatformForTesting({ shell: 'desktop', os: 'linux' })
      try {
        expect(await (await import('./keychain')).deleteCredentials({ purpose: 'logout' })).toBe(false)
      } finally { restoreLoaded() }
    })

    // FLM-2207 review: the first page of a launch, which restored a saved
    // sign-in and saved nothing, first adds itself to its window's list at
    // logout, which a full sessionStorage refuses, so no erase record goes.
    // The sign-in form's reload carries that outcome: the page it loads, and
    // one a later reload loads, report the erase not done and save no
    // password until an erase of their own is recorded.
    it('carries an unrecorded first-page logout erase through the sign-in form reload', async () => {
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const refusing = vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
        throw new DOMException('Storage full', 'QuotaExceededError')
      })
      try {
        expect((await markCredentialErasePending()).kept).toBe(false)
        keepEraseOutcomeAcrossReload()
      } finally { refusing.mockRestore() }
      expect(commands()).toEqual([])

      const reload = async () => {
        vi.resetModules()
        const loadedPlatform = await import('@/platform')
        return { restore: loadedPlatform.setPlatformForTesting({ shell: 'desktop', os: 'linux' }), keychain: await import('./keychain') }
      }
      try {
        const formPage = await reload()
        try {
          expect(await formPage.keychain.deleteCredentials({ purpose: 'logout' })).toBe(false)
        } finally { formPage.restore() }

        const laterPage = await reload()
        try {
          expect(await laterPage.keychain.deleteCredentials({ purpose: 'logout' })).toBe(false)
          const refused = await laterPage.keychain.saveCredentials('bob@example.org', 'bob-secret', null).then(() => null, (error: unknown) => error)
          expect(laterPage.keychain.isEarlierErasePending(refused)).toBe(true)
          expect(argsOf('save_credentials')).toEqual([])
          expect((await laterPage.keychain.markCredentialErasePending()).kept).toBe(true)
          expect(await laterPage.keychain.deleteCredentials()).toBe(true)
          await laterPage.keychain.saveCredentials('bob@example.org', 'bob-secret', null)
        } finally { laterPage.restore() }
        expect(argsOf('save_credentials')).toHaveLength(1)
      } finally { warnings.mockRestore(); errors.mockRestore() }
    })

    // FLM-2207 review: a page that sessionStorage once refused to add to its
    // window's list tries again at its next request, so once writes work
    // again, an explicit logout or unticked sign-in on the same page records
    // its erase and runs it, without a reload or a restart.
    it('records an erase on the same page once sessionStorage takes writes again', async () => {
      mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'save_credentials' ? true : undefined))
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const refusing = vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
        throw new DOMException('Storage full', 'QuotaExceededError')
      })
      try {
        expect(await deleteCredentials({ purpose: 'logout' })).toBe(true)
        expect((await markCredentialErasePending()).kept).toBe(false)
        expect(await deleteCredentials()).toBe(false)
      } finally { refusing.mockRestore() }
      try {
        expect((await markCredentialErasePending()).kept).toBe(true)
        expect(await deleteCredentials()).toBe(true)
        await saveCredentials('bob@example.org', 'bob-secret', null)

        expect(commands()).toEqual(['delete_credentials', 'delete_credentials', 'record_credential_erase', 'delete_credentials', 'save_credentials'])
      } finally { warnings.mockRestore(); errors.mockRestore() }
    })

    // FLM-2207 review: a sessionStorage that refuses writes after the page
    // added itself still lets the page remove its settled mark before an
    // erase record, so the page a reload loads, once sessionStorage takes
    // writes again, reports an erase the app never answered as not done and
    // saves nothing.
    it('reports an unanswered erase after a reload when sessionStorage refused writes at logout', async () => {
      vi.useFakeTimers()
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      let refusing: { mockRestore(): void } | undefined
      try {
        mockInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
          ? new Promise<void>(() => {})
          : Promise.resolve(command === 'save_credentials' ? true : undefined))
        await saveCredentials('user@example.com', 'password', null)
        refusing = vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
          throw new DOMException('Storage full', 'QuotaExceededError')
        })
        const logout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        expect((await logout).kept).toBe(false)
        refusing.mockRestore()

        vi.resetModules()
        const loadedPlatform = await import('@/platform')
        const restoreLoaded = loadedPlatform.setPlatformForTesting({ shell: 'desktop', os: 'linux' })
        try {
          const reloaded = await import('./keychain')
          expect(await reloaded.deleteCredentials({ purpose: 'logout' })).toBe(false)
          const save = await reloaded.saveCredentials('bob@example.org', 'bob-secret', null).then(() => null, (error: unknown) => error)
          expect(save).toBeInstanceOf(Error)
        } finally { restoreLoaded() }
        expect(argsOf('save_credentials')).toHaveLength(1)
      } finally { refusing?.mockRestore(); warnings.mockRestore(); errors.mockRestore(); vi.useRealTimers() }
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
