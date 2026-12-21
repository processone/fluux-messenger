import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { E2EEPluginError } from '@fluux/sdk'
import { setStorageScopeJid } from '../../../../packages/fluux-sdk/src/utils/storageScope'
import { setPlatformForTesting } from '@/platform'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { prepareAccountEncryption } from '@/e2ee/sealedAccountIdentity'
import { useFileUpload, formatBytes, type FileAttachment } from './useFileUpload'

const mockRequestUploadSlot = vi.fn()
let account = 'sasha@example.org'
const mockClient = { server: { requestUploadSlot: mockRequestUploadSlot }, e2ee: {
  getAccountJid: () => account, selectStrategy: vi.fn(), assertPlaintextPermitted: vi.fn(),
  checkAttachmentEligibility: vi.fn<import('@fluux/sdk').E2EEManager['checkAttachmentEligibility']>(),
  onAttachmentEligibilityInvalidated: vi.fn((_listener: (peer: string | null) => void) => () => {}),
  isForcedPlaintext: vi.fn(() => false),
} }
let mockHttpUploadService: { jid: string; maxFileSize?: number } | null = null

vi.mock('@fluux/sdk', async (original) => ({
  ...await original<typeof import('@fluux/sdk')>(),
  useXMPP: () => ({ client: mockClient }),
}))

const { nativeUpload, listenUpload } = vi.hoisted(() => ({ nativeUpload: vi.fn(), listenUpload: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: nativeUpload }))
vi.mock('@tauri-apps/api/event', () => ({ listen: listenUpload }))

vi.mock('@fluux/sdk/react', () => ({
  useConnectionStore: (selector: (state: { httpUploadService: typeof mockHttpUploadService }) => typeof mockHttpUploadService) => {
    return selector({ httpUploadService: mockHttpUploadService })
  },
  useContactTime: () => null, useLastActivity: vi.fn(),
}))

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === 'upload.notSupported') return 'File upload is not supported by this server'
      if (key === 'upload.fileTooLarge') return `File is too large (max ${params?.max}MB)`
      if (key === 'upload.failed') return 'Upload failed'
      return key
    },
  }),
}))

// Mock thumbnail utilities
const mockGenerateThumbnail = vi.fn()
const mockGenerateVideoThumbnail = vi.fn()
const mockIsImageFile = vi.fn()
const mockIsVideoFile = vi.fn()
const mockIsAudioFile = vi.fn()
const mockGetVideoDuration = vi.fn()
const mockGetAudioDuration = vi.fn()
const mockGetImageDimensions = vi.fn()
const mockGetVideoDimensions = vi.fn()
const mockGetEffectiveMimeType = vi.fn()

vi.mock('../utils/thumbnail', () => ({
  generateThumbnail: (...args: unknown[]) => mockGenerateThumbnail(...args),
  generateVideoThumbnail: (...args: unknown[]) => mockGenerateVideoThumbnail(...args),
  isImageFile: (...args: unknown[]) => mockIsImageFile(...args),
  isVideoFile: (...args: unknown[]) => mockIsVideoFile(...args),
  isAudioFile: (...args: unknown[]) => mockIsAudioFile(...args),
  getVideoDuration: (...args: unknown[]) => mockGetVideoDuration(...args),
  getAudioDuration: (...args: unknown[]) => mockGetAudioDuration(...args),
  getImageDimensions: (...args: unknown[]) => mockGetImageDimensions(...args),
  getVideoDimensions: (...args: unknown[]) => mockGetVideoDimensions(...args),
  getEffectiveMimeType: (...args: unknown[]) => mockGetEffectiveMimeType(...args),
}))

// Mock XMLHttpRequest to succeed immediately, or to hold the request without a reply
let mockXhrStatus = 200
let mockXhrShouldFail = false
let mockXhrHeld = false
let heldXhr: { upload: { onprogress: ((e: ProgressEvent) => void) | null }; abort: ReturnType<typeof vi.fn> } | null = null

vi.stubGlobal('XMLHttpRequest', function(this: {
  status: number
  upload: { onprogress: ((e: ProgressEvent) => void) | null }
  onload: (() => void) | null
  onerror: (() => void) | null
  abort: ReturnType<typeof vi.fn>
  open: ReturnType<typeof vi.fn>
  setRequestHeader: ReturnType<typeof vi.fn>
  send: ReturnType<typeof vi.fn>
}) {
  this.status = mockXhrStatus
  this.upload = { onprogress: null }
  this.onload = null
  this.onerror = null
  this.abort = vi.fn()
  this.open = vi.fn()
  this.setRequestHeader = vi.fn()
  this.send = vi.fn(() => {
    if (mockXhrHeld) {
      heldXhr = { upload: this.upload, abort: this.abort }
      return
    }
    // Simulate immediate completion
    setTimeout(() => {
      if (mockXhrShouldFail) {
        this.onerror?.()
      } else {
        this.status = mockXhrStatus
        this.onload?.()
      }
    }, 0)
  })
})

describe('useFileUpload', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequestUploadSlot.mockReset()
    nativeUpload.mockReset()
    listenUpload.mockReset()
    mockClient.e2ee.selectStrategy.mockReset().mockResolvedValue(null)
    mockClient.e2ee.assertPlaintextPermitted.mockReset().mockResolvedValue(undefined)
    mockClient.e2ee.checkAttachmentEligibility.mockReset().mockResolvedValue({ status: 'not-encrypted', reason: 'no-strategy' })
    mockClient.e2ee.onAttachmentEligibilityInvalidated.mockReset().mockImplementation(() => () => {})
    mockClient.e2ee.isForcedPlaintext.mockReset().mockReturnValue(false)
    mockHttpUploadService = {
      jid: 'upload.example.com',
      maxFileSize: 52428800, // 50 MB
    }
    mockXhrStatus = 200
    mockXhrShouldFail = false
    mockXhrHeld = false
    heldXhr = null
    // Default: not a media file (no thumbnail/duration/dimensions generation)
    mockIsImageFile.mockReturnValue(false)
    mockIsVideoFile.mockReturnValue(false)
    mockIsAudioFile.mockReturnValue(false)
    mockGenerateThumbnail.mockResolvedValue(null)
    mockGenerateVideoThumbnail.mockResolvedValue(null)
    mockGetVideoDuration.mockResolvedValue(null)
    mockGetAudioDuration.mockResolvedValue(null)
    mockGetImageDimensions.mockResolvedValue(null)
    mockGetVideoDimensions.mockResolvedValue(null)
    // Default: return the file's type or application/octet-stream
    mockGetEffectiveMimeType.mockImplementation((file: File) => file.type || 'application/octet-stream')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('initial state', () => {
    it('should return initial state with upload not in progress', () => {
      const { result } = renderHook(() => useFileUpload())

      expect(result.current.isUploading).toBe(false)
      expect(result.current.progress).toBe(0)
      expect(result.current.error).toBeNull()
    })

    it('should indicate upload is supported when service is available', () => {
      const { result } = renderHook(() => useFileUpload())

      expect(result.current.isSupported).toBe(true)
      expect(result.current.maxFileSize).toBe(52428800)
    })

    it('should indicate upload is not supported when service is unavailable', () => {
      mockHttpUploadService = null

      const { result } = renderHook(() => useFileUpload())

      expect(result.current.isSupported).toBe(false)
      expect(result.current.maxFileSize).toBeUndefined()
    })
  })

  describe('uploadFile', () => {
    it('should set error when upload service is not available', async () => {
      mockHttpUploadService = null

      const { result } = renderHook(() => useFileUpload())

      const file = new File(['test'], 'test.txt', { type: 'text/plain' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).toBeNull()
      expect(result.current.error).toBe('File upload is not supported by this server')
      expect(result.current.isUploading).toBe(false)
    })

    it('should set error when file exceeds max size', async () => {
      mockHttpUploadService = {
        jid: 'upload.example.com',
        maxFileSize: 1000, // 1 KB limit
      }

      const { result } = renderHook(() => useFileUpload())

      // Create a file larger than the limit
      const largeContent = 'x'.repeat(2000)
      const file = new File([largeContent], 'large.txt', { type: 'text/plain' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).toBeNull()
      expect(result.current.error).toContain('File is too large')
      expect(result.current.isUploading).toBe(false)
    })

    it('shows the legacy explanation before creating a preview or contacting the upload service', async () => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      setStorageScopeJid(account)
      mockClient.e2ee.checkAttachmentEligibility.mockResolvedValueOnce({ status: 'unsupported', code: 'omemo-legacy-text-only' })
      mockIsImageFile.mockReturnValue(true)
      mockRequestUploadSlot.mockResolvedValue({ putUrl: 'https://upload.example.org/put/1', getUrl: 'https://upload.example.org/get/1', headers: {} })
      nativeUpload.mockResolvedValue({ key: btoa('k'.repeat(32)), iv: btoa('i'.repeat(12)) })
      listenUpload.mockResolvedValue(() => {})
      const { result } = renderHook(useFileUpload)
      const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><path d="M0 0h16v16H0z"/></svg>')
      const file = Object.assign(new File([bytes], 'meeting-whiteboard.svg', { type: 'image/svg+xml' }), { arrayBuffer: async () => bytes.buffer })
      try {
        await act(async () => {
          await result.current.uploadFile(file, { encrypt: true, directRecipient: 'camille@example.org' })
        })
        expect.soft(mockRequestUploadSlot).not.toHaveBeenCalled()
        expect.soft(nativeUpload).not.toHaveBeenCalled()
        expect.soft(mockGenerateThumbnail).not.toHaveBeenCalled()
        expect(result.current.error).toBe('chat.encryption.omemoLegacyTextOnly')
      } finally {
        setStorageScopeJid(null)
        restore()
      }
    })

    const directRecipient = 'camille@example.org'
    const agendaBytes = new TextEncoder().encode('Agenda for Friday')
    const agenda = () => Object.assign(new File([agendaBytes], 'agenda.txt', { type: 'text/plain' }), {
      arrayBuffer: async () => agendaBytes.buffer,
    })

    it.each(['unresolved', 'failed'] as const)('does not request a slot if attachment discovery is %s', async lookup => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      setStorageScopeJid(account)
      if (lookup === 'unresolved') {
        mockClient.e2ee.checkAttachmentEligibility.mockResolvedValueOnce({ status: 'unresolved' })
      } else {
        mockClient.e2ee.checkAttachmentEligibility.mockRejectedValueOnce(new Error('Recipient list request failed'))
      }
      try {
        const { result } = renderHook(useFileUpload)
        await act(async () => {
          expect(await result.current.uploadFile(agenda(), { directRecipient, encrypt: true })).toBeNull()
        })
        expect(result.current.error).toBe('contacts.encryption.unavailableNowTitle')
        expect(mockRequestUploadSlot).not.toHaveBeenCalled()
        expect(nativeUpload).not.toHaveBeenCalled()
      } finally {
        setStorageScopeJid(null)
        restore()
      }
    })

    it('discards a supported result that arrives after switching accounts', async () => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      const previous = account
      setStorageScopeJid(account)
      let finish!: (value: { status: 'supported' }) => void
      const discovery = new Promise<{ status: 'supported' }>(resolve => { finish = resolve })
      mockClient.e2ee.checkAttachmentEligibility.mockReturnValueOnce(discovery)
      try {
        const { result } = renderHook(useFileUpload)
        await act(async () => {
          const upload = result.current.uploadFile(agenda(), { directRecipient, encrypt: true })
          expect(mockClient.e2ee.checkAttachmentEligibility).toHaveBeenCalledWith({ kind: 'direct', peer: directRecipient }, expect.any(Function))
          account = 'jordan@example.org'
          setStorageScopeJid(account)
          finish({ status: 'supported' })
          expect(await upload).toBeNull()
        })
        expect(result.current.error).toBeNull()
        expect(mockRequestUploadSlot).not.toHaveBeenCalled()
        expect(nativeUpload).not.toHaveBeenCalled()
      } finally {
        account = previous
        setStorageScopeJid(null)
        restore()
      }
    })

    it('shows a deferred refusal only for the recipient named when Send was pressed', async () => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      setStorageScopeJid(account)
      let finish!: (value: { status: 'unsupported'; code: string }) => void
      mockClient.e2ee.checkAttachmentEligibility.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      try {
        const { result, rerender } = renderHook((peer: string) => useFileUpload(peer), { initialProps: directRecipient })
        let pending!: ReturnType<typeof result.current.uploadFile>
        act(() => { pending = result.current.uploadFile(agenda(), { directRecipient, encrypt: true }) })
        rerender('jordan@example.org')
        await act(async () => {
          finish({ status: 'unsupported', code: 'omemo-legacy-text-only' })
          expect(await pending).toBeNull()
        })
        expect(result.current.error).toBeNull()
        rerender(directRecipient)
        expect(result.current.error).toBe('chat.encryption.omemoLegacyTextOnly')
      } finally {
        setStorageScopeJid(null)
        restore()
      }
    })

    it.each(['protected', 'explicit plaintext'] as const)('uses the %s route without changing the user’s choice', async route => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      setStorageScopeJid(account)
      const forced = route === 'explicit plaintext'
      mockClient.e2ee.isForcedPlaintext.mockReturnValue(forced)
      mockClient.e2ee.checkAttachmentEligibility.mockResolvedValueOnce(forced
        ? { status: 'not-encrypted', reason: 'forced-plaintext' }
        : { status: 'supported' })
      let flag: string | null = null
      nativeUpload.mockImplementation(async (command, args, options) => {
        if (command === 'e2ee_store_account_key') return args.account
        if (command === 'upload_file') flag = atob(options.headers['x-encrypt'])
        return { key: btoa('k'.repeat(32)), iv: btoa('i'.repeat(12)) }
      })
      listenUpload.mockImplementationOnce(async () => {
        if (forced) mockClient.e2ee.onAttachmentEligibilityInvalidated.mock.calls[0][0](directRecipient)
        return () => {}
      })
      mockRequestUploadSlot.mockResolvedValue({ putUrl: 'https://upload.example.org/put/1', getUrl: 'https://upload.example.org/get/1', headers: {} })
      try {
        const { result } = renderHook(useFileUpload)
        await act(async () => {
          const attachment = await result.current.uploadFile(agenda(), { directRecipient })
          expect(attachment).toMatchObject({ name: 'agenda.txt' })
          expect(attachment?.encryption?.cipher).toBe(forced ? undefined : 'aes-256-gcm')
        })
        expect(flag).toBe(forced ? '0' : '1')
      } finally {
        setStorageScopeJid(null)
        restore()
      }
    })

    it('stops the thumbnail after a device notification during the main transfer', async () => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      setStorageScopeJid(account)
      const file = agenda()
      mockIsImageFile.mockReturnValue(true)
      mockGenerateThumbnail.mockResolvedValue({ blob: file, mediaType: 'image/jpeg', width: 16, height: 16 })
      mockClient.e2ee.checkAttachmentEligibility.mockResolvedValueOnce({ status: 'supported' })
      mockRequestUploadSlot.mockResolvedValue({ putUrl: 'https://upload.example.org/put/1', getUrl: 'https://upload.example.org/get/1', headers: {} })
      listenUpload.mockResolvedValue(() => {})
      nativeUpload.mockImplementationOnce(async () => {
        mockClient.e2ee.onAttachmentEligibilityInvalidated.mock.calls[0][0](directRecipient)
        return { key: btoa('k'.repeat(32)), iv: btoa('i'.repeat(12)) }
      })
      try {
        const { result } = renderHook(useFileUpload)
        await act(async () => {
          expect(await result.current.uploadFile(file, { directRecipient, encrypt: true })).toBeNull()
        })
        expect(result.current.error).toBe('contacts.encryption.unavailableNowTitle')
        expect(mockRequestUploadSlot).toHaveBeenCalledOnce()
        expect(nativeUpload).toHaveBeenCalledOnce()
      } finally {
        setStorageScopeJid(null)
        restore()
      }
    })

    it('does not request a clear slot after an equivalent sign-in while OMEMO protection is unresolved (FLM-1201 part 3)', async () => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      setStorageScopeJid(account)
      nativeUpload.mockImplementation(async (_command, { account: jid }) => jid === 'Sasha@example.org' ? 'sasha@example.org' : jid)
      await prepareAccountEncryption(account)
      nativeUpload.mockClear()
      useEncryptionSettingsStore.getState().setOmemoEnabled(true)
      useEncryptionSettingsStore.setState({ omemoEnabled: false })
      account = 'Sasha@example.org'
      setStorageScopeJid(account)
      nativeUpload.mockImplementation(async (_command, { account: jid }) => jid === 'Sasha@example.org' ? 'sasha@example.org' : jid)
      await prepareAccountEncryption(account)
      nativeUpload.mockClear()
      mockClient.e2ee.selectStrategy.mockResolvedValue(null)
      mockClient.e2ee.assertPlaintextPermitted.mockRejectedValue(new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO is not ready'))
      try {
        const { result } = renderHook(() => useFileUpload())
        await act(async () => {
          expect(await result.current.uploadFile(new File(['minutes'], 'meeting.txt', { type: 'text/plain' }), {
            directRecipient: 'camille@example.org',
          })).toBeNull()
        })
        expect(result.current.error).toBe('chat.encryption.omemoNotReady')
        expect(mockRequestUploadSlot).not.toHaveBeenCalled()
        expect(nativeUpload).not.toHaveBeenCalled()
      } finally {
        useEncryptionSettingsStore.getState().setOmemoEnabled(false)
        account = 'sasha@example.org'
        setStorageScopeJid(null)
        restore()
      }
    })

    it('stops a clear PUT when protection changes during native listener registration (FLM-1201 part 3)', async () => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      setStorageScopeJid(account)
      nativeUpload.mockImplementation(async (_command, { account: jid }) => jid === 'Sasha@example.org' ? 'sasha@example.org' : jid)
      await prepareAccountEncryption(account)
      nativeUpload.mockClear()
      useEncryptionSettingsStore.getState().setOmemoEnabled(true)
      useEncryptionSettingsStore.setState({ omemoEnabled: false })
      mockClient.e2ee.selectStrategy.mockResolvedValue(null)
      mockClient.e2ee.assertPlaintextPermitted.mockResolvedValue(undefined)
      mockRequestUploadSlot.mockResolvedValueOnce({ putUrl: 'https://upload.example.org/put/1', getUrl: 'https://upload.example.org/get/1', headers: {} })
      const unlisten = vi.fn()
      listenUpload.mockImplementationOnce(async () => {
        mockClient.e2ee.selectStrategy.mockResolvedValue({ descriptor: { id: 'omemo:2' } })
        return unlisten
      })
      try {
        const { result } = renderHook(() => useFileUpload())
        const bytes = new TextEncoder().encode('minutes')
        const file = Object.assign(new File([bytes], 'meeting.txt', { type: 'text/plain' }), { arrayBuffer: async () => bytes.buffer })
        await act(async () => {
          expect(await result.current.uploadFile(file, { directRecipient: 'camille@example.org' })).toBeNull()
        })
        expect(result.current.error).toBe('contacts.encryption.unavailableNowTitle')
        expect(mockRequestUploadSlot).toHaveBeenCalledOnce()
        expect(listenUpload).toHaveBeenCalledOnce()
        expect(nativeUpload).not.toHaveBeenCalled()
        expect(unlisten).toHaveBeenCalledOnce()
      } finally {
        useEncryptionSettingsStore.getState().setOmemoEnabled(false)
        account = 'sasha@example.org'
        setStorageScopeJid(null)
        restore()
      }
    })

    it('retries unresolved direct upload policy without blocking already encrypted bytes (FLM-1201 part 3)', async () => {
      const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
      account = 'jordan@example.org'
      setStorageScopeJid(account)
      let failedLookups = 0
      nativeUpload.mockImplementation(async (command, args, options) => {
        if (command === 'e2ee_store_account_key') {
          if (failedLookups++ < 2) throw new Error('Account identity lookup unavailable')
          return args.account
        }
        if (command === 'upload_file' && atob(options.headers['x-encrypt']) === '1') {
          return { key: btoa('k'.repeat(32)), iv: btoa('i'.repeat(12)) }
        }
        return {}
      })
      listenUpload.mockResolvedValue(() => {})
      mockClient.e2ee.checkAttachmentEligibility.mockResolvedValueOnce({ status: 'supported' })
      mockRequestUploadSlot.mockResolvedValue({ putUrl: 'https://upload.example.org/put/1', getUrl: 'https://upload.example.org/get/1', headers: {} })
      try {
        await prepareAccountEncryption(account)
        const { result } = renderHook(() => useFileUpload())
        const bytes = new TextEncoder().encode('Agenda for Friday')
        const file = Object.assign(new File([bytes], 'agenda.txt', { type: 'text/plain' }), { arrayBuffer: async () => bytes.buffer })
        const directRecipient = 'camille@example.org'
        const encryptionFlags = () => nativeUpload.mock.calls.flatMap(([command, , options]) =>
          command === 'upload_file' ? [atob(options.headers['x-encrypt'])] : [])
        await act(async () => {
          expect(await result.current.uploadFile(file, { directRecipient, encrypt: true })).toMatchObject({ encryption: { cipher: 'aes-256-gcm' } })
        })
        expect(encryptionFlags()).toEqual(['1'])
        await act(async () => {
          expect(await result.current.uploadFile(file, { directRecipient })).toBeNull()
        })
        expect(result.current.error).toBe('chat.encryption.omemoNotReady')
        expect(encryptionFlags()).toEqual(['1'])
        await act(async () => {
          expect(await result.current.uploadFile(file, { directRecipient })).toMatchObject({ name: 'agenda.txt' })
        })
        expect(encryptionFlags()).toEqual(['1', '0'])
      } finally {
        account = 'sasha@example.org'
        setStorageScopeJid(null)
        restore()
      }
    })

    it('should request upload slot and return FileAttachment on success', async () => {
      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/files/test.txt',
      })

      const { result } = renderHook(() => useFileUpload())

      const file = new File(['test content'], 'test.txt', { type: 'text/plain' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).not.toBeNull()
      expect(uploadResult!.url).toBe('https://upload.example.com/files/test.txt')
      expect(uploadResult!.name).toBe('test.txt')
      expect(uploadResult!.mediaType).toBe('text/plain')
      expect(result.current.isUploading).toBe(false)
      expect(result.current.error).toBeNull()
    })

    it('requests retention for both file and thumbnail and reports the longer applied duration', async () => {
      mockIsImageFile.mockReturnValue(true)
      mockGenerateThumbnail.mockResolvedValue({ blob: new Blob(['thumb']), width: 10, height: 10, mediaType: 'image/jpeg' })
      mockRequestUploadSlot
        .mockResolvedValueOnce({ putUrl: 'https://upload.example.com/put/main', getUrl: 'https://upload.example.com/main', appliedRetentionSeconds: 3600 })
        .mockResolvedValueOnce({ putUrl: 'https://upload.example.com/put/thumb', getUrl: 'https://upload.example.com/thumb', appliedRetentionSeconds: 7200 })
      const { result } = renderHook(() => useFileUpload())
      const onRetentionApplied = vi.fn()
      await act(async () => {
        await result.current.uploadFile(new File(['image'], 'image.png', { type: 'image/png' }), { suggestedRetentionSeconds: 86400, onRetentionApplied })
      })
      expect(mockRequestUploadSlot.mock.calls.every(call => call[3]?.suggestedRetentionSeconds === 86400)).toBe(true)
      expect(onRetentionApplied).toHaveBeenCalledWith(7200)
    })

    it('reports unknown retention if the thumbnail slot omits it', async () => {
      mockIsImageFile.mockReturnValue(true)
      mockGenerateThumbnail.mockResolvedValue({ blob: new Blob(['thumb']), width: 10, height: 10, mediaType: 'image/jpeg' })
      mockRequestUploadSlot
        .mockResolvedValueOnce({ putUrl: 'https://upload.example.com/put/main', getUrl: 'https://upload.example.com/main', appliedRetentionSeconds: 3600 })
        .mockResolvedValueOnce({ putUrl: 'https://upload.example.com/put/thumb', getUrl: 'https://upload.example.com/thumb' })
      const { result } = renderHook(() => useFileUpload())
      const onRetentionApplied = vi.fn()
      await act(async () => { await result.current.uploadFile(new File(['image'], 'image.png', { type: 'image/png' }), { suggestedRetentionSeconds: 86400, onRetentionApplied }) })
      expect(onRetentionApplied).toHaveBeenCalledWith(undefined)
    })

    it('should pass correct parameters to requestUploadSlot', async () => {
      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/get/abc123',
      })

      const { result } = renderHook(() => useFileUpload())

      const file = new File(['test content'], 'document.pdf', { type: 'application/pdf' })

      await act(async () => {
        await result.current.uploadFile(file)
      })

      expect(mockRequestUploadSlot).toHaveBeenCalledWith(
        'document.pdf',
        12, // 'test content'.length
        'application/pdf'
      )
    })

    it('should use application/octet-stream for files without type', async () => {
      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/get/abc123',
      })

      const { result } = renderHook(() => useFileUpload())

      // Create file without type
      const file = new File(['data'], 'unknown.bin')

      await act(async () => {
        await result.current.uploadFile(file)
      })

      expect(mockRequestUploadSlot).toHaveBeenCalledWith(
        'unknown.bin',
        4,
        'application/octet-stream'
      )
    })

    it('should handle slot request error', async () => {
      mockRequestUploadSlot.mockRejectedValue(new Error('Service unavailable'))

      const { result } = renderHook(() => useFileUpload())

      const file = new File(['test'], 'test.txt', { type: 'text/plain' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).toBeNull()
      expect(result.current.error).toBe('Service unavailable')
      expect(result.current.isUploading).toBe(false)
      expect(result.current.progress).toBe(0)
    })

    it('should handle XHR network error', async () => {
      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/get/abc123',
      })
      mockXhrShouldFail = true

      const { result } = renderHook(() => useFileUpload())

      const file = new File(['test'], 'test.txt', { type: 'text/plain' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).toBeNull()
      expect(result.current.error).toBe('Network error during upload')
      expect(result.current.isUploading).toBe(false)
    })

    it('should handle XHR HTTP error', async () => {
      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/get/abc123',
      })
      mockXhrStatus = 403

      const { result } = renderHook(() => useFileUpload())

      const file = new File(['test'], 'test.txt', { type: 'text/plain' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).toBeNull()
      expect(result.current.error).toBe('Upload failed: 403')
      expect(result.current.isUploading).toBe(false)
    })

    // Intent: a held upload ends on its own, and one that keeps moving is not cut.
    it('should time out only after 60 s without progress', async () => {
      vi.useFakeTimers()
      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/get/abc123',
      })
      mockXhrHeld = true
      const { result } = renderHook(() => useFileUpload())
      const file = new File(['test'], 'test.txt', { type: 'text/plain' })

      let uploadResult: Promise<FileAttachment | null>
      await act(async () => {
        uploadResult = result.current.uploadFile(file)
        await vi.advanceTimersByTimeAsync(50_000)
        heldXhr!.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 } as ProgressEvent)
        await vi.advanceTimersByTimeAsync(59_999)
      })
      expect(result.current.isUploading).toBe(true)

      await act(async () => { await vi.advanceTimersByTimeAsync(1) })

      await expect(uploadResult!).resolves.toBeNull()
      expect(result.current.isUploading).toBe(false)
      expect(result.current.error).toBe('upload.timedOut')
      expect(heldXhr!.abort).toHaveBeenCalled()
    })

    // Intent: Cancel stops the request and is not reported as a failure.
    it('should abort a held upload on cancel, without an error', async () => {
      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/get/abc123',
      })
      mockXhrHeld = true
      const { result } = renderHook(() => useFileUpload())
      const file = new File(['test'], 'test.txt', { type: 'text/plain' })

      let uploadResult: Promise<FileAttachment | null>
      await act(async () => { uploadResult = result.current.uploadFile(file) })
      expect(result.current.file).toBe(file)

      await act(async () => { result.current.cancelUpload() })

      await expect(uploadResult!).resolves.toBeNull()
      expect(heldXhr!.abort).toHaveBeenCalled()
      expect(result.current.isUploading).toBe(false)
      expect(result.current.error).toBeNull()
    })

    // Intent: Cancel does not wait for the slot, and a late slot starts no transfer.
    it('should not send anything when cancelled while the slot is pending', async () => {
      let grant: (slot: unknown) => void
      mockRequestUploadSlot.mockReturnValue(new Promise(resolve => { grant = resolve }))
      mockXhrHeld = true
      const { result } = renderHook(() => useFileUpload())

      let uploadResult: Promise<FileAttachment | null>
      await act(async () => { uploadResult = result.current.uploadFile(new File(['test'], 'test.txt', { type: 'text/plain' })) })
      await act(async () => { result.current.cancelUpload() })
      await expect(uploadResult!).resolves.toBeNull()

      await act(async () => {
        grant({ putUrl: 'https://upload.example.com/put/late', getUrl: 'https://upload.example.com/get/late' })
      })
      expect(heldXhr).toBeNull()
    })

    // Intent: after Cancel the upload service is not told about the file.
    it('should request no slot when cancelled while the preview is being read', async () => {
      let finishThumbnail: (result: null) => void
      mockIsImageFile.mockReturnValue(true)
      mockGenerateThumbnail.mockReturnValue(new Promise(resolve => { finishThumbnail = resolve }))
      const { result } = renderHook(() => useFileUpload())

      let uploadResult: Promise<FileAttachment | null>
      await act(async () => { uploadResult = result.current.uploadFile(new File(['jpeg'], 'holiday.jpg', { type: 'image/jpeg' })) })
      await act(async () => { result.current.cancelUpload() })
      await expect(uploadResult!).resolves.toBeNull()

      await act(async () => { finishThumbnail(null) })
      expect(mockRequestUploadSlot).not.toHaveBeenCalled()
    })

    it('should allow upload without max file size limit', async () => {
      mockHttpUploadService = {
        jid: 'upload.example.com',
        // No maxFileSize - unlimited
      }

      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/get/abc123',
      })

      const { result } = renderHook(() => useFileUpload())

      // Large file should be allowed when no limit
      const largeContent = 'x'.repeat(100000)
      const file = new File([largeContent], 'large.bin', { type: 'application/octet-stream' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).not.toBeNull()
      expect(uploadResult!.url).toBe('https://upload.example.com/get/abc123')
      expect(result.current.error).toBeNull()
    })
  })

  describe('clearError', () => {
    it('should clear error state', async () => {
      mockHttpUploadService = null

      const { result } = renderHook(() => useFileUpload())

      // Trigger an error
      const file = new File(['test'], 'test.txt', { type: 'text/plain' })
      await act(async () => {
        await result.current.uploadFile(file)
      })

      expect(result.current.error).not.toBeNull()

      // Clear the error
      act(() => {
        result.current.clearError()
      })

      expect(result.current.error).toBeNull()
    })
  })

  describe('thumbnail generation', () => {
    it('should check if file is an image', async () => {
      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/files/test.txt',
      })

      const { result } = renderHook(() => useFileUpload())
      const file = new File(['test'], 'test.txt', { type: 'text/plain' })

      await act(async () => {
        await result.current.uploadFile(file)
      })

      expect(mockIsImageFile).toHaveBeenCalledWith(file)
    })

    it('should generate thumbnail for image files', async () => {
      mockIsImageFile.mockReturnValue(true)
      mockGenerateThumbnail.mockResolvedValue({
        blob: new Blob(['thumbnail'], { type: 'image/jpeg' }),
        width: 256,
        height: 192,
        mediaType: 'image/jpeg',
      })

      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/files/photo.jpg',
      })

      const { result } = renderHook(() => useFileUpload())
      const file = new File(['image data'], 'photo.jpg', { type: 'image/jpeg' })

      await act(async () => {
        await result.current.uploadFile(file)
      })

      expect(mockGenerateThumbnail).toHaveBeenCalledWith(file)
    })

    it('should not generate thumbnail for non-image files', async () => {
      mockIsImageFile.mockReturnValue(false)

      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/abc123',
        getUrl: 'https://upload.example.com/files/doc.pdf',
      })

      const { result } = renderHook(() => useFileUpload())
      const file = new File(['pdf data'], 'doc.pdf', { type: 'application/pdf' })

      await act(async () => {
        await result.current.uploadFile(file)
      })

      expect(mockGenerateThumbnail).not.toHaveBeenCalled()
    })

    it('should upload thumbnail and include it in result', async () => {
      mockIsImageFile.mockReturnValue(true)
      mockGenerateThumbnail.mockResolvedValue({
        blob: new Blob(['thumbnail'], { type: 'image/jpeg' }),
        width: 256,
        height: 192,
        mediaType: 'image/jpeg',
      })

      // First call for main file, second for thumbnail
      mockRequestUploadSlot
        .mockResolvedValueOnce({
          putUrl: 'https://upload.example.com/put/main',
          getUrl: 'https://upload.example.com/files/photo.jpg',
        })
        .mockResolvedValueOnce({
          putUrl: 'https://upload.example.com/put/thumb',
          getUrl: 'https://upload.example.com/thumbs/thumb_photo.jpg',
        })

      const { result } = renderHook(() => useFileUpload())
      const file = new File(['image data'], 'photo.jpg', { type: 'image/jpeg' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).not.toBeNull()
      expect(uploadResult!.url).toBe('https://upload.example.com/files/photo.jpg')
      expect(uploadResult!.thumbnail).toEqual({
        uri: 'https://upload.example.com/thumbs/thumb_photo.jpg',
        mediaType: 'image/jpeg',
        width: 256,
        height: 192,
      })
    })

    it('should request slot for thumbnail with correct parameters', async () => {
      mockIsImageFile.mockReturnValue(true)
      const thumbnailBlob = new Blob(['thumbnail-data'], { type: 'image/jpeg' })
      mockGenerateThumbnail.mockResolvedValue({
        blob: thumbnailBlob,
        width: 200,
        height: 150,
        mediaType: 'image/jpeg',
      })

      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/file',
        getUrl: 'https://upload.example.com/files/image.png',
      })

      const { result } = renderHook(() => useFileUpload())
      const file = new File(['image data'], 'image.png', { type: 'image/png' })

      await act(async () => {
        await result.current.uploadFile(file)
      })

      // Second call should be for thumbnail
      expect(mockRequestUploadSlot).toHaveBeenCalledTimes(2)
      expect(mockRequestUploadSlot).toHaveBeenNthCalledWith(
        2,
        'thumb_image.jpg', // Thumbnail filename
        thumbnailBlob.size,
        'image/jpeg'
      )
    })

    it('should succeed even if thumbnail generation fails', async () => {
      mockIsImageFile.mockReturnValue(true)
      mockGenerateThumbnail.mockResolvedValue(null) // Thumbnail generation failed

      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/main',
        getUrl: 'https://upload.example.com/files/photo.jpg',
      })

      const { result } = renderHook(() => useFileUpload())
      const file = new File(['image data'], 'photo.jpg', { type: 'image/jpeg' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      // Upload should still succeed, just without thumbnail
      expect(uploadResult).not.toBeNull()
      expect(uploadResult!.url).toBe('https://upload.example.com/files/photo.jpg')
      expect(uploadResult!.thumbnail).toBeUndefined()
      expect(mockRequestUploadSlot).toHaveBeenCalledTimes(1) // Only main file
    })

    it('should not include thumbnail if result has no thumbnail field', async () => {
      mockIsImageFile.mockReturnValue(false)

      mockRequestUploadSlot.mockResolvedValue({
        putUrl: 'https://upload.example.com/put/file',
        getUrl: 'https://upload.example.com/files/doc.pdf',
      })

      const { result } = renderHook(() => useFileUpload())
      const file = new File(['pdf'], 'doc.pdf', { type: 'application/pdf' })

      let uploadResult: FileAttachment | null = null
      await act(async () => {
        uploadResult = await result.current.uploadFile(file)
      })

      expect(uploadResult).not.toBeNull()
      expect(uploadResult!.thumbnail).toBeUndefined()
    })
  })
})

describe('formatBytes', () => {
  it('should format 0 bytes', () => {
    expect(formatBytes(0)).toBe('0 B')
  })

  it('should format bytes', () => {
    expect(formatBytes(500)).toBe('500 B')
  })

  it('should format kilobytes', () => {
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
  })

  it('should format megabytes', () => {
    expect(formatBytes(1048576)).toBe('1 MB')
    expect(formatBytes(52428800)).toBe('50 MB')
  })

  it('should format gigabytes', () => {
    expect(formatBytes(1073741824)).toBe('1 GB')
  })
})
