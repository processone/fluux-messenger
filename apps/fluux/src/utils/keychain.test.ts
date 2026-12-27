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
  isEarlierErasePending, resetKeychainLaunchStateForTesting, beginCredentialPage,
} from './keychain'
import { LAST_LOGIN_JID, retainPreviousLoginMinimum } from './loginMinimum'
import { installNativeLocalStorage, type StorageChange } from './nativeLocalStorage'
import { storagePair } from '@/test-utils/phoneStorage'

const STORAGE_KEY = 'xmpp-has-saved-credentials'
const UNCONFIRMED_ERASE_KEY = 'xmpp-unconfirmed-credential-erase'
const LATEST_ERASE_KEY = 'xmpp-latest-credential-erase'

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
        id: expect.any(String), after: null, jid: 'user@example.com', password: 'password', server: null,
      })
      warnSpy.mockRestore()
    })

    it('should call invoke with correct parameters when in Tauri', async () => {
      mockInvoke.mockResolvedValue(true)

      await saveCredentials('user@example.com', 'password', 'wss://example.com')

      expect(mockInvoke).toHaveBeenCalledWith('save_credentials', {
        id: expect.any(String),
        after: null,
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
        ['record_credential_erase', { id: expect.any(String), explicit: false, accounts: [], after: null }],
        ['delete_credentials'],
      ])
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('records a full wipe\'s erase as explicit even if no credentials flag is set', async () => {
      mockInvoke.mockResolvedValue(undefined)

      await markCredentialErasePending({ force: true })

      expect(mockInvoke).toHaveBeenCalledExactlyOnceWith('record_credential_erase', { id: expect.any(String), explicit: true, accounts: [], after: null })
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
    // logout's erase leaves without waiting for that answer; the save and the
    // erase name the same earlier erase, so the app refuses the save if it
    // arrives after the erase. The save never counts as remembered.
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

      expect([...commands()].sort()).toEqual(['delete_credentials', 'record_credential_erase', 'save_credentials'])
      expect(argsOf('save_credentials')).toEqual([expect.objectContaining({ after: null })])
      expect(argsOf('record_credential_erase')).toEqual([{ id: expect.any(String), explicit: force, accounts: [], after: null }])

      saved(true)
      await save
      expect(hasSavedCredentials()).toBe(false)
    })

    // FLM-2197 review: a save asked for before a logout reaches the app after
    // the logout's erase, which refuses it. This page asked for that erase
    // itself, so it does not ask the save again.
    it('asks no save again that its own logout overtook', async () => {
      let refuse!: (error: string) => void
      mockInvoke.mockImplementation((command: string) => command === 'save_credentials'
        ? new Promise<boolean>((_, reject) => { refuse = reject })
        : Promise.resolve())

      const save = saveCredentials('user@example.com', 'password', null)
      await markCredentialErasePending()
      const [record] = argsOf('record_credential_erase')
      refuse(`later-erase:${record.id}`)
      await save

      expect(commands().filter((command) => command === 'save_credentials')).toHaveLength(1)
      expect(localStorage.getItem(LATEST_ERASE_KEY)).toBe(record.id)
      expect(hasSavedCredentials()).toBe(false)
    })

    // FLM-2197 review: a page can miss the latest erase: a page before a
    // reload asked for it, or on iPhone a quit lost the page's storage. A
    // save asked for after it is refused once, then asked again naming it.
    it('asks a save again naming an erase this page did not know of', async () => {
      mockInvoke.mockRejectedValueOnce('later-erase:before-reload').mockResolvedValue(true)

      await saveCredentials('bob@example.org', 'bob-secret', null)

      const [first, again] = argsOf('save_credentials')
      expect(first.after).toBeNull()
      expect(again).toEqual({ ...first, id: expect.any(String), after: 'before-reload' })
      expect(again.id).not.toBe(first.id)
      expect(localStorage.getItem(LATEST_ERASE_KEY)).toBe('before-reload')
      expect(hasSavedCredentials()).toBe(true)
    })

    // FLM-2197 review: the same for a logout: its erase, refused for an
    // erase this page did not know of, is recorded following it, under the
    // same id and naming the erase it was asked after, before the erase runs.
    it('records a logout naming an erase this page did not know of', async () => {
      mockInvoke.mockRejectedValueOnce('later-erase:before-reload').mockResolvedValue(undefined)

      await markCredentialErasePending()
      await deleteCredentials({ purpose: 'logout' })

      const [first, again] = argsOf('record_credential_erase')
      expect(commands()).toEqual(['record_credential_erase', 'record_credential_erase', 'delete_credentials'])
      expect(again).toEqual({ ...first, follows: 'before-reload' })
      expect(localStorage.getItem(UNCONFIRMED_ERASE_KEY)).toBeNull()
    })

    // FLM-2197 review: a save waits for the app to confirm an erase an
    // earlier page recorded, and a logout is asked right after it. The save
    // and the logout's erase both name that earlier erase, which the logout's
    // erase replaces and so carries the accounts of.
    it('names the erase an earlier page recorded in a save and a logout asked right after', async () => {
      localStorage.setItem(UNCONFIRMED_ERASE_KEY, JSON.stringify({ id: 'earlier-page', explicit: false, accounts: ['alice@example.com'], after: null }))
      localStorage.setItem(LATEST_ERASE_KEY, 'earlier-page')
      let confirmEarlier!: () => void
      mockInvoke.mockImplementation((command: string, args?: { id?: string }) => {
        if (command === 'record_credential_erase' && args?.id === 'earlier-page') {
          return new Promise<void>(resolve => { confirmEarlier = resolve })
        }
        return Promise.resolve(command === 'save_credentials' ? true : undefined)
      })

      const save = saveCredentials('bob@example.org', 'bob-secret', null)
      const logout = markCredentialErasePending()
      await vi.dynamicImportSettled()
      confirmEarlier()
      await Promise.all([save, logout])
      await deleteCredentials()

      const [saveArgs] = argsOf('save_credentials')
      const [earlier, ownErase] = argsOf('record_credential_erase')
      expect(earlier.id).toBe('earlier-page')
      expect(saveArgs.after).toBe('earlier-page')
      expect(ownErase.after).toBe('earlier-page')
      expect(ownErase.accounts).toContain('alice@example.com')
      expect(hasSavedCredentials()).toBe(false)
    })

    // FLM-2197: account A's save is still running at logout, then B signs in
    // with Remember me. Only B counts as remembered, whichever save answers
    // last, and only B's save names the logout's erase.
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
      expect(a.after).toBeNull()
      expect(b.after).toBe(record.id)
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
        expect(first[1]).toEqual({ id: expect.any(String), explicit: true, accounts: [], after: null })
      } finally { errors.mockRestore() }
    })

    // FLM-2197 review: two logouts with the same accounts are two erases. An
    // answer to the first, arriving late, confirms only the first. The second
    // names the first as the erase before it.
    it('keeps a newer erase unconfirmed when the app confirms an older one late', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const answers: Array<() => void> = []
        mockInvoke.mockImplementation(() => new Promise<void>(resolve => { answers.push(resolve) }))

        const firstLogout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await firstLogout
        void markCredentialErasePending()
        await vi.advanceTimersByTimeAsync(0)
        const [[, first], [, second]] = mockInvoke.mock.calls
        answers[0]()
        await vi.advanceTimersByTimeAsync(0)

        expect(second.id).not.toBe(first.id)
        expect(second.after).toBe(first.id)
        expect(JSON.parse(localStorage.getItem(UNCONFIRMED_ERASE_KEY) ?? 'null')).toEqual(second)
      } finally { errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: the first of two logouts reaches the app after the
    // second, which the app recorded first, and is refused for it. This page
    // asked for the second, so it does not record the first again.
    it('does not record again an erase its own later logout replaced', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        let refuseFirst!: (error: string) => void
        mockInvoke
          .mockImplementationOnce(() => new Promise<void>((_, reject) => { refuseFirst = reject }))
          .mockResolvedValue(undefined)

        const firstLogout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        await firstLogout
        await markCredentialErasePending()
        const [first, second] = argsOf('record_credential_erase')
        refuseFirst(`later-erase:${second.id}`)
        await vi.advanceTimersByTimeAsync(0)

        expect(argsOf('record_credential_erase').map((args) => args.id)).toEqual([first.id, second.id])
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
        mockInvoke.mockImplementation(() => new Promise<void>(() => {}))

        const logout = markCredentialErasePending()
        await vi.dynamicImportSettled()
        await vi.advanceTimersByTimeAsync(2500)
        const recorded = await logout
        const deletion = deleteCredentials({ recorded })
        await vi.advanceTimersByTimeAsync(2500)

        expect(recorded.kept).toBe(outcome === 'stored')
        expect(await deletion).toBe(outcome === 'stored')
        expect(commands()).not.toContain('delete_credentials')
        const [{ id }] = argsOf('record_credential_erase')
        expect(JSON.parse(localStorage.getItem(UNCONFIRMED_ERASE_KEY)!).id).toBe(id)

        native.uninstall()
        resetKeychainLaunchStateForTesting()
        native = launch({ ...disk })
        mockInvoke.mockReset().mockResolvedValue(null)
        await getCredentials()
        expect(argsOf('record_credential_erase').map((args) => args.id)).toEqual(outcome === 'stored' ? [id] : [])
      } finally { native.uninstall(); vi.unstubAllGlobals(); errors.mockRestore(); vi.useRealTimers() }
    })

    // FLM-2197 review: iPhone storage writes in batches, and a failed one
    // loses what the page asked for after its last stored batch. After a
    // restart the page sends the erase record it kept; the app may have
    // recorded an erase the page lost, then saved B.
    describe('erase record kept over a restart', () => {
      interface App { latest: string; recorded: Set<string>; saved: string[] }
      // The coordinator's order (credentials.rs, Coordinator::record): a
      // record it knows, by its id or as the `after` of one it recorded, is
      // answered at once; one naming the latest erase neither as its `after`
      // nor as the erase it `follows` is refused.
      const answer = (app: App) => (command: string, args: { id: string; after: string | null; follows?: string }) => {
        if (command !== 'record_credential_erase' || app.recorded.has(args.id)) return Promise.resolve(undefined)
        if (args.after !== app.latest && args.follows !== app.latest) return Promise.reject(`later-erase:${app.latest}`)
        if (args.after !== null) app.recorded.add(args.after)
        app.recorded.add(args.id)
        app.latest = args.id
        app.saved = []
        return Promise.resolve(undefined)
      }
      const kept = (id: string) => {
        localStorage.setItem(UNCONFIRMED_ERASE_KEY, JSON.stringify({ id, explicit: false, accounts: [], after: 'logout-0' }))
        localStorage.setItem(LATEST_ERASE_KEY, id)
      }

      // The page lost a second logout, which named the kept one and which
      // the app recorded before saving B: the kept one erases nothing.
      it('erases no sign-in saved after a later erase that named it', async () => {
        usePlatform('mobile', 'ios')
        kept('logout-1')
        const app: App = { latest: 'logout-2', recorded: new Set(['logout-0', 'logout-1', 'logout-2']), saved: ['bob@example.org'] }
        mockInvoke.mockImplementation(answer(app))

        await deleteCredentials()

        expect(app.saved).toEqual(['bob@example.org'])
        expect(argsOf('record_credential_erase')).toEqual([{ id: 'logout-1', explicit: false, accounts: [], after: 'logout-0' }])
        expect(localStorage.getItem(UNCONFIRMED_ERASE_KEY)).toBeNull()

        await markCredentialErasePending()
        expect(app.saved).toEqual([])
      })

      // The page lost a logout the app recorded before saving B, then a
      // sign-in with Remember me unticked kept its erase, which quit before
      // reaching the app: that erase removes B.
      it('erases a sign-in saved before an erase the app did not receive', async () => {
        usePlatform('mobile', 'ios')
        kept('unticked-sign-in')
        const app: App = { latest: 'logout-1', recorded: new Set(['logout-0', 'logout-1']), saved: ['bob@example.org'] }
        mockInvoke.mockImplementation(answer(app))

        await deleteCredentials()

        expect(app.saved).toEqual([])
        const record = { id: 'unticked-sign-in', explicit: false, accounts: [], after: 'logout-0' }
        expect(argsOf('record_credential_erase')).toEqual([record, { ...record, follows: 'logout-1' }])
        expect(commands()).toContain('delete_credentials')
        expect(localStorage.getItem(UNCONFIRMED_ERASE_KEY)).toBeNull()
      })

      // FLM-2197 review, your choice "Protect the next password": the app
      // gives each page a number, and an erase removes only what pages up to
      // its own saved. The kept record goes again with the number of the page
      // that asked for it, also when it follows the erase the app named; the
      // save after it carries this page's.
      it('sends the kept record again with the number of the page that asked for it', async () => {
        usePlatform('mobile', 'ios')
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        mockInvoke.mockImplementation((command: string) =>
          command === 'begin_credential_page' ? Promise.resolve(1) : Promise.reject(new Error('unavailable')))
        beginCredentialPage()
        await markCredentialErasePending()
        const [{ id }] = argsOf('record_credential_erase')

        resetKeychainLaunchStateForTesting()
        mockInvoke.mockReset().mockImplementation((command: string, args: { follows?: string }) => {
          if (command === 'begin_credential_page') return Promise.resolve(2)
          if (command === 'record_credential_erase' && args.follows === undefined) return Promise.reject('later-erase:logout-2')
          return Promise.resolve(true)
        })
        beginCredentialPage()
        await saveCredentials('bob@example.org', 'secret', null)

        const record = { id, explicit: false, accounts: [], after: null, page: 1, seq: 1 }
        expect(argsOf('record_credential_erase')).toEqual([record, { ...record, follows: 'logout-2' }])
        expect(argsOf('save_credentials')).toEqual([expect.objectContaining({ after: id, page: 2, seq: 1 })])
        errors.mockRestore()
      })

      // FLM-2197 review: two requests a page asks for without yielding take
      // their places in the order their callers asked, whichever reaches
      // the app first.
      it('numbers a save and an erase in the order their callers asked', async () => {
        usePlatform('mobile', 'ios')
        mockInvoke.mockImplementation((command: string) => Promise.resolve(command === 'begin_credential_page' ? 3 : true))
        beginCredentialPage()
        const save = saveCredentials('alice@example.com', 'secret', null)
        const logout = markCredentialErasePending()
        await Promise.all([save, logout])

        expect(argsOf('save_credentials')).toEqual([expect.objectContaining({ page: 3, seq: 1 })])
        expect(argsOf('record_credential_erase')).toEqual([expect.objectContaining({ page: 3, seq: 2 })])
      })

      // FLM-2197 review: a page the app gave no number keeps its erase
      // record, but that copy is no safe handoff, so logout says the erase
      // may not outlast the page; after a restart the copy goes as page 0,
      // before every numbered page, and leaves what a numbered page saved.
      it('counts a record kept without a number as unkept and sends it again as page 0', async () => {
        usePlatform('mobile', 'ios')
        vi.useFakeTimers()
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
          mockInvoke.mockImplementation((command: string) => command === 'begin_credential_page'
            ? Promise.reject(new Error('Credential changes could not be kept'))
            : new Promise<void>(() => {}))
          beginCredentialPage()
          const logout = markCredentialErasePending()
          await vi.dynamicImportSettled()
          await vi.advanceTimersByTimeAsync(2500)
          expect((await logout).kept).toBe(false)
          const [{ id }] = argsOf('record_credential_erase')
          expect(JSON.parse(disk[UNCONFIRMED_ERASE_KEY]).id).toBe(id)

          native.uninstall()
          resetKeychainLaunchStateForTesting()
          native = launch({ ...disk })
          mockInvoke.mockReset().mockImplementation((command: string) =>
            Promise.resolve(command === 'begin_credential_page' ? 2 : true))
          beginCredentialPage()
          await saveCredentials('bob@example.org', 'secret', null)

          expect(argsOf('record_credential_erase')).toEqual([{ id, explicit: false, accounts: [], after: null, page: 0 }])
          expect(argsOf('save_credentials')).toEqual([expect.objectContaining({ after: id, page: 2, seq: 1 })])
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
