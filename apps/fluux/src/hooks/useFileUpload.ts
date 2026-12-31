import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  useXMPP,
  encryptFile,
  E2EEPluginError,
  captureStorageScope,
  isE2EEPluginError,
  type E2EEManager,
  type FileAttachment,
  type FileEncryption,
  type ThumbnailInfo,
  type UploadSlot,
} from '@fluux/sdk'
import { useConnectionStore } from '@fluux/sdk/react'
import {
  generateThumbnail,
  generateVideoThumbnail,
  isImageFile,
  isVideoFile,
  isAudioFile,
  getVideoDuration,
  getAudioDuration,
  getImageDimensions,
  getVideoDimensions,
  getEffectiveMimeType,
  type ThumbnailResult,
} from '@/utils/thumbnail'
import { encryptionSendErrorKey } from '@/e2ee/encryptionSendError'
import { assertPlaintextWithoutE2EE, omemoEnabledForAccount, resolveOmemoSendPolicy } from '@/e2ee/encryptionSendPolicy'
import { platform } from '@/platform'
import { uploadFileTauri } from '@/utils/tauriUpload'
import {
  throwIfCancelled,
  untilCancelled,
  UploadCancelledError,
  UploadTimeoutError,
  UPLOAD_IDLE_TIMEOUT_MS,
} from '@/utils/uploadAbort'
import { GCM_TAG_BYTES } from '@/utils/photoReduction'
import { createUploadProgressReporter } from './uploadProgressReporter'

interface UploadState {
  isUploading: boolean
  progress: number  // 0-100
  error: string | null
  errorScope?: { peer: string; storage: ReturnType<typeof captureStorageScope>; manager?: E2EEManager | null }
  /** The file being uploaded, while `isUploading`. */
  file?: File
}

export type { FileAttachment, ThumbnailInfo }

type RequestSlot = (filename: string, size: number, contentType: string) => Promise<UploadSlot>

export interface FileUploadOptions {
  encrypt?: boolean
  directRecipient?: string
  suggestedRetentionSeconds?: number
  /** Covers the main file and thumbnail; undefined means at least one duration is unknown. */
  onRetentionApplied?: (seconds: number | undefined) => void
}

interface SlotUploadOutcome {
  appliedRetentionSeconds?: number
  /** Plain HTTPS URL of the uploaded (cipher)text. */
  getUrl: string
  /** AES-GCM params when the blob was encrypted before upload. */
  encryption?: FileEncryption
}

/**
 * Upload one blob through an XEP-0363 slot, optionally AES-256-GCM-encrypted
 * (XEP-0454). Shared by the main file and its thumbnail.
 *
 * Encrypted uploads never leak the original filename/mimetype to the upload
 * server — the real ones ride inside the encrypted `<file-metadata/>` — and
 * the slot is requested with the CIPHERTEXT size (plaintext + GCM tag) so
 * the server's size limit applies to what actually goes on the wire.
 *
 * Transport is platform-split:
 * - Desktop: the Rust `upload_file` command receives the plaintext bytes as
 *   Tauri's raw IPC body and does encryption + PUT natively. Do NOT use
 *   `@tauri-apps/plugin-http` here — its JS shim turns the body into a
 *   number array and JSON-serializes it, which blocks the main thread ~1s
 *   for a 40MB file (the `[MainThreadStall]` class).
 * - Web: WebCrypto encryption + XHR PUT; the browser streams the body off
 *   the main thread.
 */
async function uploadBlobViaSlot(
  blob: Blob,
  filename: string,
  mimeType: string,
  encrypt: boolean,
  requestSlot: RequestSlot,
  onProgress: (percent: number) => void,
  signal: AbortSignal,
  beforeTransfer?: () => Promise<() => void>,
): Promise<SlotUploadOutcome> {
  const uploadFilename = encrypt ? `${crypto.randomUUID()}.bin` : filename
  const uploadMimeType = encrypt ? 'application/octet-stream' : mimeType
  const uploadSize = encrypt ? blob.size + GCM_TAG_BYTES : blob.size

  // Reading the file's preview can outlast a Cancel, and a slot request tells the server about the file.
  throwIfCancelled(signal)
  const validateSlot = await beforeTransfer?.()
  throwIfCancelled(signal)
  validateSlot?.()
  const slot = await requestSlot(uploadFilename, uploadSize, uploadMimeType)
  // A slot that arrives after Cancel must not start a transfer.
  throwIfCancelled(signal)

  if (platform().nativeUploads) {
    const bytes = await blob.arrayBuffer()
    throwIfCancelled(signal)
    const encryption = await uploadFileTauri({
      bytes,
      putUrl: slot.putUrl,
      contentType: uploadMimeType,
      headers: slot.headers,
      encrypt,
      beforeTransfer,
      onProgress,
      signal,
    })
    return { getUrl: slot.getUrl, encryption, appliedRetentionSeconds: slot.appliedRetentionSeconds }
  }

  let uploadBlob = blob
  let encryption: FileEncryption | undefined
  if (encrypt) {
    // Each call generates a fresh key + IV; reuse would be catastrophic
    // for GCM.
    const enc = await encryptFile(new Uint8Array(await blob.arrayBuffer()))
    encryption = { cipher: 'aes-256-gcm', key: enc.key, iv: enc.iv }
    uploadBlob = new Blob([enc.ciphertext as BlobPart], { type: uploadMimeType })
  }
  const validateUpload = await beforeTransfer?.()
  throwIfCancelled(signal)
  validateUpload?.()
  await uploadWithXHR(
    slot.putUrl,
    new File([uploadBlob], uploadFilename, { type: uploadMimeType }),
    uploadMimeType,
    slot.headers,
    onProgress,
    signal,
  )
  return { getUrl: slot.getUrl, encryption, appliedRetentionSeconds: slot.appliedRetentionSeconds }
}

/**
 * Hook for uploading files via XEP-0363 HTTP File Upload.
 * Returns upload state and functions for file upload.
 */
export function useFileUpload(visiblePeer?: string | null) {
  const { t } = useTranslation()
  // Get client from context for methods (avoiding useConnection's 12+ subscriptions)
  const { client } = useXMPP()
  // Use focused selector for httpUploadService (only re-render when it changes)
  const httpUploadService = useConnectionStore((s) => s.httpUploadService)
  // Get requestUploadSlot from client. Memoized on `client` (stable React
  // context value) so it doesn't churn the `uploadFile` callback below.
  const requestUploadSlot = useCallback(
    (filename: string, size: number, contentType: string) => {
      return client.server.requestUploadSlot(filename, size, contentType)
    },
    [client],
  )
  const [state, setState] = useState<UploadState>({
    isUploading: false,
    progress: 0,
    error: null,
  })

  const running = useRef(new Set<AbortController>())
  const latestUpload = useRef(0)

  /** Stop the running upload; its `uploadFile` call resolves null without an error. */
  const cancelUpload = useCallback(() => {
    for (const controller of running.current) controller.abort()
  }, [])

  // `setState` from useState is stable, so no deps are needed here.
  const clearError = useCallback(() => {
    setState(s => ({ ...s, error: null, errorScope: undefined }))
  }, [])

  /**
   * Upload a file with optional thumbnail and duration extraction.
   * - Images: generates and uploads thumbnail
   * - Videos: generates thumbnail and extracts duration
   * - Audio: extracts duration
   *
   * When `encrypt` is true the file bytes (and thumbnail bytes, if any)
   * are AES-256-GCM-encrypted before HTTP Upload. The returned
   * `FileAttachment.url` is the HTTPS URL of the ciphertext, and
   * `encryption` carries the per-file key/IV — the SDK's Chat module then
   * embeds an `aesgcm://` URI inside the E2EE `<payload/>` so the XMPP
   * server never sees the key.
   *
   * Returns FileAttachment with URL, thumbnail info, duration, and
   * optional encryption metadata, or null on failure.
   */
  const uploadFile = useCallback(async (file: File, options?: FileUploadOptions): Promise<FileAttachment | null> => {
    const uploadId = ++latestUpload.current
    const publish = (next: React.SetStateAction<UploadState>) => {
      if (uploadId === latestUpload.current) setState(next)
    }
    const requestSlot: RequestSlot = options?.suggestedRetentionSeconds === undefined ? requestUploadSlot
      : (filename, size, contentType) => client.server.requestUploadSlot(filename, size, contentType, { suggestedRetentionSeconds: options.suggestedRetentionSeconds })
    if (!httpUploadService) {
      publish({ isUploading: false, progress: 0, error: t('upload.notSupported') })
      return null
    }

    // Check file size
    if (httpUploadService.maxFileSize && file.size > httpUploadService.maxFileSize) {
      const maxMB = Math.round(httpUploadService.maxFileSize / 1024 / 1024)
      publish({ isUploading: false, progress: 0, error: t('upload.fileTooLarge', { max: maxMB }) })
      return null
    }

    publish({ isUploading: true, progress: 0, error: null, file })
    const controller = new AbortController()
    const { signal } = controller
    running.current.add(controller)

    const manager = client.e2ee
    const direct = options?.directRecipient && platform().shell === 'desktop'
      ? { kind: 'direct' as const, peer: options.directRecipient } : null
    const storage = captureStorageScope()
    const account = storage.jid
    let securityRevision = 0
    const unsubscribe = direct && manager?.onAttachmentEligibilityInvalidated((peer) => {
      if (peer === null || peer.toLowerCase() === direct.peer.toLowerCase()) securityRevision++
    })
    const checkAccount = () => {
      if (client.e2ee !== manager || !storage.isCurrent() || (manager && manager.getAccountJid() !== account)) {
        throw new E2EEPluginError('transient', 'strategy-unavailable', 'The upload account changed')
      }
    }
    const readProtection = async (target: NonNullable<typeof direct>) => {
      checkAccount()
      if (!manager) {
        if (account) assertPlaintextWithoutE2EE(account, target.peer)
        return false
      }
      const selected = await manager.selectStrategy(target)
      if (!selected) await manager.assertPlaintextPermitted(target)
      checkAccount()
      return selected !== null
    }

    const changed = () => new E2EEPluginError('transient', 'strategy-unavailable', 'Upload protection changed')

    const transfer = async () => {
      let shouldEncrypt = options?.encrypt === true
      let explicitPlaintext = false
      let eligibilityRevision = securityRevision
      let checkRoutes: (() => void) | undefined
      if (direct) {
        checkAccount()
        // Clear bytes need the account's persisted policy even if the manager is not ready.
        if (!shouldEncrypt) await resolveOmemoSendPolicy(account)
        checkAccount()
        throwIfCancelled(signal)
        eligibilityRevision = securityRevision
        if (manager) {
          const eligibility = await manager.checkAttachmentEligibility(direct, check => { checkRoutes = check }).catch((error: unknown) => {
            if (isE2EEPluginError(error)) throw error
            throw new E2EEPluginError('transient', 'strategy-unavailable', 'Attachment eligibility is unavailable', error)
          })
          checkAccount()
          throwIfCancelled(signal)
          explicitPlaintext = eligibility.status === 'not-encrypted' && eligibility.reason === 'forced-plaintext'
          if (!explicitPlaintext && eligibilityRevision !== securityRevision) throw changed()
          switch (eligibility.status) {
            case 'unsupported':
              throw new E2EEPluginError('permanent', eligibility.code, 'The selected route cannot deliver an attachment')
            case 'unresolved':
              throw new E2EEPluginError('transient', eligibility.code ?? 'strategy-unavailable', 'Attachment eligibility is unavailable')
            case 'not-encrypted':
              if (shouldEncrypt) throw changed()
              await manager.assertPlaintextPermitted(direct)
              break
            case 'supported':
              shouldEncrypt = true
              break
          }
        } else {
          if (shouldEncrypt) throw changed()
          if (account) assertPlaintextWithoutE2EE(account, direct.peer)
        }
        checkAccount()
        throwIfCancelled(signal)
      }

      // A stale preflight must not start another slot or PUT. The final send
      // still checks the live routes if a transfer has already finished.
      const beforeTransfer = direct ? async () => {
        const checkEligibility = () => {
          checkAccount()
          if (explicitPlaintext ? !manager?.isForcedPlaintext(direct) : eligibilityRevision !== securityRevision) throw changed()
          checkRoutes?.()
        }
        checkEligibility()
        if (shouldEncrypt || explicitPlaintext) return checkEligibility
        const optedIn = omemoEnabledForAccount(account)
        const forced = manager?.isForcedPlaintext(direct)
        if ((manager || optedIn) && await readProtection(direct)) throw changed()
        return () => {
          checkEligibility()
          if (optedIn !== omemoEnabledForAccount(account) || forced !== manager?.isForcedPlaintext(direct)) throw changed()
        }
      } : undefined
      let thumbnailResult: ThumbnailResult | null = null
      let duration: number | undefined
      let width: number | undefined
      let height: number | undefined

      if (isImageFile(file)) {
        // Extract thumbnail and original dimensions in parallel
        const [thumbResult, dimensions] = await Promise.all([
          generateThumbnail(file),
          getImageDimensions(file),
        ])
        thumbnailResult = thumbResult
        if (dimensions) {
          width = dimensions.width
          height = dimensions.height
        }
      } else if (isVideoFile(file)) {
        // Generate video thumbnail, extract duration and dimensions in parallel
        const [thumbResult, videoDuration, dimensions] = await Promise.all([
          generateVideoThumbnail(file),
          getVideoDuration(file),
          getVideoDimensions(file),
        ])
        thumbnailResult = thumbResult
        if (videoDuration !== null) {
          duration = videoDuration
        }
        if (dimensions) {
          width = dimensions.width
          height = dimensions.height
        }
      } else if (isAudioFile(file)) {
        // Extract audio duration
        const audioDuration = await getAudioDuration(file)
        if (audioDuration !== null) {
          duration = audioDuration
        }
      }

      // Combine main-file + optional-thumbnail progress into one size-weighted
      // percent. The reporter only fires when the rounded percent changes, so a
      // fast upload can't re-render the conversation pane once per progress
      // event (same render-storm class as issue #994).
      const thumbnailSize = thumbnailResult?.blob.size || 0
      const progressReporter = createUploadProgressReporter(
        file.size,
        thumbnailSize,
        overall => {
          if (!signal.aborted) publish(s => ({ ...s, progress: overall }))
        },
      )

      const effectiveMimeType = getEffectiveMimeType(file)
      const main = await uploadBlobViaSlot(
        file,
        file.name,
        effectiveMimeType,
        shouldEncrypt,
        requestSlot,
        (progress) => progressReporter.setMain(progress),
        signal,
        beforeTransfer,
      )

      // Upload thumbnail if generated. Encrypted attachments get an
      // encrypted thumbnail too — a plaintext thumbnail would leak a
      // preview of the very file we just protected.
      let appliedRetentionSeconds = main.appliedRetentionSeconds
      let thumbnailInfo: ThumbnailInfo | undefined
      if (thumbnailResult) {
        const thumbFilename = `thumb_${file.name.replace(/\.[^.]+$/, '')}.jpg`
        const thumb = await uploadBlobViaSlot(
          thumbnailResult.blob,
          thumbFilename,
          thumbnailResult.mediaType,
          shouldEncrypt,
          requestSlot,
          (progress) => progressReporter.setThumbnail(progress),
          signal,
          beforeTransfer,
        )

        appliedRetentionSeconds = appliedRetentionSeconds !== undefined && thumb.appliedRetentionSeconds !== undefined
          ? Math.max(appliedRetentionSeconds, thumb.appliedRetentionSeconds) : undefined

        // Store plain HTTPS URL locally; encryption params ride in a
        // separate field. Chat.ts converts to `aesgcm://` only when
        // building the outgoing stanza's OOB thumbnail attribute.
        thumbnailInfo = {
          uri: thumb.getUrl,
          mediaType: thumbnailResult.mediaType,
          width: thumbnailResult.width,
          height: thumbnailResult.height,
          ...(thumb.encryption && { encryption: thumb.encryption }),
        }
      }

      return { main, thumbnailInfo, appliedRetentionSeconds, effectiveMimeType, width, height, duration }
    }

    try {
      const { main, thumbnailInfo, appliedRetentionSeconds, effectiveMimeType, width, height, duration } =
        await untilCancelled(transfer(), signal)

      options?.onRetentionApplied?.(appliedRetentionSeconds)
      publish({ isUploading: false, progress: 100, error: null })

      // `url` is always the plain HTTPS URL of the (cipher)text on the
      // upload server. Encryption params ride in `encryption`. Chat.ts
      // converts this to an `aesgcm://` URI only at stanza-assembly time,
      // where the URI goes inside the encrypted payload. Keeping the
      // local form separate means UI code can fetch the URL directly and
      // renderers reason about encryption as an explicit field.
      return {
        url: main.getUrl,
        name: file.name,
        size: file.size,
        mediaType: effectiveMimeType,
        width,
        height,
        thumbnail: thumbnailInfo,
        duration,
        ...(main.encryption && { encryption: main.encryption }),
      }
    } catch (err) {
      const encryptionError = encryptionSendErrorKey(err)
      let message: string | null = encryptionError ? t(encryptionError) : err instanceof Error ? err.message : t('upload.failed')
      if (err instanceof UploadTimeoutError) message = t('upload.timedOut')
      if (err instanceof UploadCancelledError) message = null
      publish({ isUploading: false, progress: 0, error: message,
        errorScope: direct ? { peer: direct.peer, storage, manager } : undefined,
      })
      return null
    } finally {
      if (unsubscribe) unsubscribe()
      running.current.delete(controller)
    }
  }, [httpUploadService, t, requestUploadSlot, client])

  const { errorScope, ...visibleState } = state
  const matchesErrorScope = !errorScope || (errorScope.storage.isCurrent() && errorScope.manager === client.e2ee &&
    (visiblePeer === undefined || errorScope.peer === visiblePeer))
  return {
    ...visibleState,
    error: matchesErrorScope ? state.error : null,
    uploadFile,
    cancelUpload,
    clearError,
    isSupported: !!httpUploadService,
    maxFileSize: httpUploadService?.maxFileSize,
  }
}

/**
 * Upload file with XMLHttpRequest for progress tracking (web only).
 */
async function uploadWithXHR(
  url: string,
  file: File,
  contentType: string,
  headers?: Record<string, string>,
  onProgress?: (progress: number) => void,
  signal?: AbortSignal
): Promise<void> {
  throwIfCancelled(signal)
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let idle: ReturnType<typeof setTimeout> | undefined

    const settle = (error?: Error) => {
      clearTimeout(idle)
      signal?.removeEventListener('abort', cancel)
      if (error) reject(error)
      else resolve()
    }
    const cancel = () => {
      settle(new UploadCancelledError())
      xhr.abort()
    }
    const restartIdleTimer = () => {
      clearTimeout(idle)
      idle = setTimeout(() => {
        settle(new UploadTimeoutError())
        xhr.abort()
      }, UPLOAD_IDLE_TIMEOUT_MS)
    }

    // The body is sent: the wait for the reply gets the same allowance.
    xhr.upload.onload = restartIdleTimer
    xhr.upload.onprogress = (e) => {
      restartIdleTimer()
      if (e.lengthComputable) {
        onProgress?.(Math.round((e.loaded / e.total) * 100))
      }
    }

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        settle()
      } else {
        settle(new Error(`Upload failed: ${xhr.status}`))
      }
    }

    xhr.onerror = () => {
      settle(new Error('Network error during upload'))
    }

    xhr.open('PUT', url)

    // Set headers from upload slot
    if (headers) {
      Object.entries(headers).forEach(([key, value]) => {
        xhr.setRequestHeader(key, value)
      })
    }

    // Set content type
    xhr.setRequestHeader('Content-Type', contentType)

    signal?.addEventListener('abort', cancel, { once: true })
    restartIdleTimer()
    xhr.send(file)
  })
}

/**
 * Format bytes to human readable string.
 */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`
}
