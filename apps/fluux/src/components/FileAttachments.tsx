import { useState, memo } from 'react'
import { useTranslation } from 'react-i18next'
import { Music, Film, FileText, Archive, File, BookOpen, Loader2, ImageOff, FileX, Image as ImageIcon } from 'lucide-react'
import { Tooltip } from './Tooltip'
import { AttachmentDownloadButton } from './AttachmentDownloadButton'
import { ImageLightbox } from './ImageLightbox'
import { ImageContextMenu } from './ImageContextMenu'
import { formatBytes, useAttachmentUrl, useCachedMediaUrl } from '@/hooks'
import { DeferredMediaPlaceholder } from './DeferredMediaPlaceholder'
import { UnplayableMediaCard } from './UnplayableMediaCard'
import { useDeferredMedia } from '@/hooks/useDeferredMedia'
import { useContextMenu } from '@/hooks/useContextMenu'
import { isPdfMimeType, isDocumentMimeType, isArchiveMimeType, isEbookMimeType, getFileTypeLabel, isRenderableImageMime } from '@/utils/thumbnail'
import { downloadAttachment } from '@/utils/download'
import { isUnsupportedMediaType } from '@/utils/mediaSupport'
import type { FileAttachment } from '@fluux/sdk'
import { saveActionLabelKey, SaveActionIcon } from '@/utils/saveAction'

/**
 * Shared file attachment components used by both ChatView and RoomView
 */

/**
 * Cache of URLs that failed to load. Prevents repeated retry attempts
 * when components are unmounted/remounted (e.g., during scrolling).
 * Uses a Set for O(1) lookup.
 */
const failedUrlCache = new Set<string>()

type MediaLoadFailure = 'unsupported' | 'unavailable'

const mediaFailureCache = new Map<string, MediaLoadFailure>()
const unsupportedMediaErrorCodes = new Set([3, 4])

function classifyMediaLoadFailure(error: MediaError | null): MediaLoadFailure {
  return error && unsupportedMediaErrorCodes.has(error.code) ? 'unsupported' : 'unavailable'
}

interface AttachmentProps {
  attachment: FileAttachment
  /** Called when image/video loads - useful for scroll adjustment */
  onLoad?: () => void
  /** When true (the local user's own message), bypass media-autoload deferral. */
  isOwnMessage?: boolean
}

/**
 * Image attachment preview with clickable link to full image
 * Falls back to main URL when no thumbnail is provided (e.g., from other XMPP clients)
 * Uses direct media URLs for browser/WebView loading.
 */
export const ImageAttachment = memo(function ImageAttachment({ attachment, onLoad, isOwnMessage }: AttachmentProps) {
  const { t } = useTranslation()
  const isImage = isRenderableImageMime(attachment.mediaType)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [downloadBusy, setDownloadBusy] = useState(false)
  const imageMenu = useContextMenu()

  // Use thumbnail if available, otherwise fall back to main URL. Encryption
  // params track the chosen source: if we picked the thumbnail URL we need
  // the thumbnail's encryption params (they use distinct keys from the main
  // file), not the main file's.
  const hasThumbnail = Boolean(attachment.thumbnail?.uri)
  const originalImageSrc = attachment.thumbnail?.uri || attachment.url
  const originalEncryption = hasThumbnail
    ? attachment.thumbnail?.encryption
    : attachment.encryption

  // Check if this URL previously failed - initialize state from cache
  const [loadError, setLoadError] = useState(() => failedUrlCache.has(originalImageSrc))
  // An unsized image has no box until it decodes; reserveBox holds the default 4:3 box open
  // until then so a lazy or late decode above the reader does not resize the row. Keyed by
  // source so a corrected attachment (new URL, same component) is reserved again.
  const [decodedSrc, setDecodedSrc] = useState<string | null>(null)

  // Media-autoload gating: defer fetch unless policy allows or user tapped
  const { shouldLoad, approve } = useDeferredMedia(originalImageSrc, isOwnMessage)

  // Fetch + decrypt if encrypted (XEP-0454), or proxy through the platform
  // cache for plaintext. Branches internal to the hook; renderer is
  // unaware.
  const { url: proxiedImageSrc, isLoading, error } = useAttachmentUrl(
    originalImageSrc,
    originalEncryption,
    isImage && shouldLoad,
  )

  // When deferred, peek the local cache (network-free). A hit means the bytes
  // were already fetched once under consent, so displaying them leaks nothing.
  const { cachedUrl, isPeeking } = useCachedMediaUrl(
    originalImageSrc,
    originalEncryption,
    isImage && !shouldLoad,
  )

  // Source actually rendered: the consent-gated fetch result, or the cache hit.
  const effectiveSrc = shouldLoad ? proxiedImageSrc : cachedUrl
  // True when shown purely from cache without consent — gates lightbox fetch.
  const displayedFromCacheOnly = !shouldLoad && Boolean(cachedUrl)

  // Early return after hooks
  if (!isImage) {
    return null
  }

  // Prefer XEP-0446 original dimensions, fall back to thumbnail dimensions
  const width = attachment.width ?? attachment.thumbnail?.width
  const height = attachment.height ?? attachment.thumbnail?.height
  const hasKnownDimensions = width !== undefined && height !== undefined
  const reserveBox = !hasKnownDimensions && decodedSrc !== originalImageSrc

  // Calculate aspect ratio to reserve space and prevent layout shift
  // Use 4:3 as default for unknown dimensions (common photo ratio)
  const DEFAULT_ASPECT_RATIO = 4 / 3
  const ratio = hasKnownDimensions ? width / height : DEFAULT_ASPECT_RATIO
  // Keep the original operands in CSS. WebKit lays out a 1280 / 800 image
  // 1/64 px shorter with 1.6 than its placeholder, then truncates the
  // virtualizer's compensating scroll write by a whole pixel on reopen.
  const aspectRatio = hasKnownDimensions ? `${width} / ${height}` : DEFAULT_ASPECT_RATIO

  // For very wide images (aspect ratio > 3), limit max-width to prevent thin strips
  // spanning the full container width. This makes them more compact thumbnails.
  // The wider the aspect ratio, the more we constrain the width.
  const DEFAULT_MAX_WIDTH = 384 // max-w-sm
  const maxWidthPx = hasKnownDimensions && ratio > 3
    // Scale down: 3:1 → 300px, 4:1 → 280px, 5:1 → 260px, 8:1 → 200px
    ? Math.max(200, Math.round(340 - (ratio - 3) * 20))
    : DEFAULT_MAX_WIDTH

  // Show tap-to-load placeholder only when deferred AND nothing is cached.
  if (isImage && !shouldLoad && !cachedUrl && !isPeeking) {
    return (
      <DeferredMediaPlaceholder
        variant="box"
        icon={ImageIcon}
        label={t('chat.loadImage')}
        name={attachment.name}
        sizeLabel={attachment.size ? formatBytes(attachment.size) : undefined}
        aspectRatio={aspectRatio}
        maxWidthPx={maxWidthPx}
        onLoad={approve}
      />
    )
  }

  // Show loading placeholder while fetching (consent path) or peeking the cache.
  if ((shouldLoad && isLoading) || (!shouldLoad && isPeeking)) {
    return (
      // The 8px top padding sits OUTSIDE the aspect-ratio box, exactly as on the shown image
      // below, so the row keeps its height when the image replaces the spinner.
      <div className="pt-2" style={{ maxWidth: `${maxWidthPx}px` }}>
        <div
          className="rounded-lg bg-fluux-hover/60 flex items-center justify-center"
          style={{ aspectRatio, maxHeight: '300px', minHeight: '100px' }}
        >
          <Loader2 className="size-6 text-fluux-muted animate-spin" />
        </div>
      </div>
    )
  }

  // Show error state if fetch failed or image failed to load (404, etc.).
  // Reserve the SAME aspect-ratio box the loading/loaded image uses: an image
  // whose blob URL is invalidated after it was displayed (sleep/wake, WebKit
  // blob reclaim) must not collapse to a compact card, or every row below it
  // shifts — and a burst of such invalidations feeds the message-list
  // ResizeObserver scroll-correction loop on WebKitGTK.
  if (error || !effectiveSrc || loadError) {
    const inner = (
      <div
        className="flex flex-col items-center justify-center gap-2 px-3 rounded-lg bg-fluux-bg/60 border border-fluux-border hover:bg-fluux-hover/60 transition-colors text-fluux-muted"
        style={{ aspectRatio, maxHeight: '300px', minHeight: '100px' }}
      >
        <ImageOff className="size-6 flex-shrink-0" />
        <p className="text-sm font-medium truncate max-w-full">
          {attachment.name || t('chat.imageUnavailable')}
        </p>
        <p className="text-xs">
          {t('chat.imageUnavailable')}
          {attachment.size ? ` • ${formatBytes(attachment.size)}` : ''}
        </p>
        {downloadBusy
          ? <Loader2 className="size-4 animate-spin flex-shrink-0" />
          : <SaveActionIcon className="size-4 opacity-0 group-hover/file:opacity-100 transition-opacity flex-shrink-0" />}
      </div>
    )
    if (attachment.encryption) {
      return (
        <button
          type="button"
          disabled={downloadBusy}
          onClick={async () => {
            setDownloadBusy(true)
            try {
              await downloadAttachment(attachment, { errorMessage: t('common.downloadFailed') })
            } finally {
              setDownloadBusy(false)
            }
          }}
          className="block pt-2 group/file w-full text-start disabled:opacity-70"
          style={{ maxWidth: `${maxWidthPx}px` }}
          aria-label={t(saveActionLabelKey())}
          tabIndex={-1}
        >
          {inner}
        </button>
      )
    }
    return (
      <a
        href={attachment.url}
        target="_blank"
        rel="noopener noreferrer"
        className="block pt-2 group/file"
        style={{ maxWidth: `${maxWidthPx}px` }}
        tabIndex={-1}
      >
        {inner}
      </a>
    )
  }

  return (
    <>
      <button
        type="button"
        data-context-image=""
        onClick={() => {
          if (imageMenu.isOpen || imageMenu.longPressTriggered.current) return
          setLightboxOpen(true)
        }}
        // A long press in the bubble opens the message's menu, which carries the image actions on
        // touch; the image's own menu is for the pointer's context click only.
        onContextMenu={(e) => {
          // Inside a message the bubble's menu carries the image items.
          if (!e.currentTarget.closest('[data-message-id]')) imageMenu.handleContextMenu(e)
        }}
        className={`block ${reserveBox ? 'w-full ' : ''}pt-2 rounded-lg overflow-hidden hover:opacity-90 transition-opacity cursor-pointer text-start`}
        style={{ maxWidth: `${maxWidthPx}px` }}
        tabIndex={-1}
      >
        {/* Until an unsized image decodes, the <img> itself has no box (its alt text lays out
            inline and ignores aspect-ratio) and a button shrink-wraps to nothing, so the button
            takes the full available width and a wrapper holds the default box open. The wrapper
            stays mounted afterwards so the load is never restarted. */}
        <div style={reserveBox ? { aspectRatio, maxHeight: '300px' } : undefined}>
          <img
            src={effectiveSrc}
            alt={attachment.name || 'Image attachment'}
            width={width}
            height={height}
            className="max-w-full rounded-lg object-contain"
            style={{
              aspectRatio,
              maxHeight: '300px',
              ...(reserveBox ? { display: 'block', width: '100%', height: '100%' } : null),
            }}
            loading="lazy"
            // Notify the scroll layer ONLY when the load could shift layout. With known
            // dimensions the aspect-ratio box above was reserved before decode, so the load
            // moves nothing — and poking the scroll layer ran a non-idempotent re-anchor pass
            // that injected a small reading-position drift compounding across conversation
            // re-opens (cached <img>s re-fire onLoad on every re-mount). Unsized images fall
            // back to a default box that the real decode CAN resize, so those still notify.
            onLoad={hasKnownDimensions ? undefined : () => {
              setDecodedSrc(originalImageSrc)
              onLoad?.()
            }}
            onError={() => {
              failedUrlCache.add(originalImageSrc)
              setLoadError(true)
            }}
          />
        </div>
      </button>
      <ImageContextMenu
        originalUrl={attachment.url}
        proxiedUrl={effectiveSrc}
        encryption={attachment.encryption}
        filename={attachment.name}
        menu={imageMenu}
      />
      {lightboxOpen && (
        <ImageLightbox
          src={attachment.url}
          placeholderSrc={effectiveSrc ?? undefined}
          alt={attachment.name || 'Image attachment'}
          downloadUrl={attachment.url}
          encryption={attachment.encryption}
          filename={attachment.name}
          allowFetch={!displayedFromCacheOnly}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </>
  )
})

/**
 * Video attachment with inline player and info bar
 */
export const VideoAttachment = memo(function VideoAttachment({ attachment, isOwnMessage }: AttachmentProps) {
  const { t } = useTranslation()
  const isVideo = attachment.mediaType?.startsWith('video/') ?? false

  const [loadFailure, setLoadFailure] = useState<MediaLoadFailure | null>(
    () => mediaFailureCache.get(attachment.url) ?? null,
  )

  // Media-autoload gating: defer fetch unless policy allows or user tapped
  const { shouldLoad, approve } = useDeferredMedia(attachment.url, isOwnMessage)

  // Resolve URL for video playback (only when it's a video). Both main
  // file and poster/thumbnail go through useAttachmentUrl so the
  // encrypted path is handled transparently.
  const { url: proxiedVideoUrl, isLoading, error, isDirectFallback } = useAttachmentUrl(
    attachment.url,
    attachment.encryption,
    isVideo && shouldLoad,
  )
  const { url: proxiedPosterUrl } = useAttachmentUrl(
    attachment.thumbnail?.uri,
    attachment.thumbnail?.encryption,
    isVideo && shouldLoad && !!attachment.thumbnail?.uri,
  )

  // Early return after hooks
  if (!isVideo) {
    return null
  }

  // Compute stable aspect ratio from XEP-0446 dimensions or thumbnail dimensions.
  // Fall back to 16:9 (most common video ratio) when dimensions are unknown.
  // Applied to all render paths (loading, error, video) to prevent layout shifts
  // that trigger ResizeObserver → scroll correction feedback loops (especially on
  // Linux/KDE with WebKitGTK where video controls cause continuous height changes).
  const width = attachment.width ?? attachment.thumbnail?.width
  const height = attachment.height ?? attachment.thumbnail?.height
  const aspectRatio = (width && height) ? width / height : 16 / 9

  // Shared container style: stable dimensions + layout containment to isolate
  // video control visibility changes from affecting parent layout measurements
  const containerStyle = { aspectRatio, contain: 'layout' as const }

  // Show tap-to-load placeholder when media autoload is deferred
  if (isVideo && !shouldLoad) {
    return (
      <DeferredMediaPlaceholder
        variant="box"
        icon={Film}
        label={t('chat.loadVideo')}
        name={attachment.name}
        sizeLabel={attachment.size ? formatBytes(attachment.size) : undefined}
        aspectRatio={aspectRatio}
        maxWidthPx={448}
        onLoad={approve}
      />
    )
  }

  // Show loading state
  if (isLoading) {
    return (
      <div className="pt-2 max-w-md rounded-lg overflow-hidden bg-black flex items-center justify-center" style={containerStyle}>
        <Loader2 className="size-8 text-fluux-muted animate-spin" />
      </div>
    )
  }

  // Left unwrapped so TypeScript keeps narrowing `proxiedVideoUrl` through it:
  // a `Boolean(...)` call would break the aliased-condition narrowing the
  // `<video src>` below relies on.
  const retrievalFailed = error !== null || !proxiedVideoUrl

  // A direct web URL does not confirm retrieval: CORS can hide a missing file
  // behind the same media error as an unsupported format.
  if (!retrievalFailed && loadFailure === 'unsupported' &&
    (isDirectFallback || isUnsupportedMediaType(attachment.mediaType))) {
    return (
      <UnplayableMediaCard
        attachment={attachment}
        variant="box"
        icon={Film}
        message={t(isDirectFallback ? 'chat.mediaUnavailableOrUnsupported' : 'chat.videoFormatUnsupported')}
        aspectRatio={aspectRatio}
      />
    )
  }

  // Show error/fallback if fetch failed or video failed to load (404, etc.)
  if (retrievalFailed || loadFailure) {
    return (
      <div className="pt-2 max-w-md rounded-lg overflow-hidden bg-fluux-hover/60 border border-fluux-border" style={containerStyle}>
        <div className="flex flex-col items-center justify-center text-fluux-muted text-sm py-8 gap-2">
          <FileX className="size-8" />
          <span>{t('chat.videoUnavailable')}</span>
        </div>
        <div className="flex items-center gap-2 px-3 py-2 bg-fluux-bg/40">
          {attachment.name && (
            <div className="flex items-center gap-2 min-w-0">
            <Film className="size-4 text-fluux-muted flex-shrink-0" />
            <span className="text-sm text-fluux-muted truncate">{attachment.name}</span>
            </div>
          )}
          <Tooltip content={t(saveActionLabelKey())} position="top">
            <AttachmentDownloadButton
              attachment={attachment}
              className="ms-auto p-1 rounded hover:bg-fluux-bg transition-colors flex-shrink-0"
              iconClassName="size-4 text-fluux-muted hover:text-fluux-text"
            />
          </Tooltip>
        </div>
      </div>
    )
  }

  return (
    <div className="pt-2 max-w-md rounded-lg overflow-hidden bg-black">
      {/* Height-locked video region: the box height is fixed by aspect-ratio and
          the <video> is absolutely positioned to fill it, so native controls
          render as an overlay and can never change the box height. On WebKitGTK
          that height oscillation is what drives the message-list ResizeObserver
          scroll-correction feedback loop. */}
      <div className="relative w-full" style={containerStyle}>
        <video
          src={proxiedVideoUrl}
          controls
          preload="metadata"
          poster={proxiedPosterUrl || undefined}
          className="absolute inset-0 h-full w-full object-contain"
          tabIndex={-1}
          // No scroll-notify on metadata load: the box is height-locked (see above), so the load
          // never shifts layout — poking the scroll layer would only run a spurious re-anchor that
          // drifts the reading position (the same creep the ImageAttachment onLoad gate prevents).
          onError={(event) => {
            const failure = classifyMediaLoadFailure(event.currentTarget.error)
            mediaFailureCache.set(attachment.url, failure)
            setLoadFailure(failure)
          }}
        />
      </div>
      {/* Video info bar */}
      {attachment.name && (
        <div className="flex items-center gap-2 px-3 py-2 bg-fluux-bg/60 border-t border-fluux-border">
          <Film className="size-4 text-fluux-muted flex-shrink-0" />
          <span className="text-sm text-fluux-text truncate">{attachment.name}</span>
          {attachment.duration !== undefined && (
            <span className="text-xs text-fluux-muted ms-auto flex-shrink-0">
              {formatDuration(attachment.duration)}
            </span>
          )}
          <Tooltip content={t(saveActionLabelKey())} position="top">
            <AttachmentDownloadButton
              attachment={attachment}
              className="p-1 rounded hover:bg-fluux-bg transition-colors flex-shrink-0"
              iconClassName="size-4 text-fluux-muted hover:text-fluux-text"
            />
          </Tooltip>
        </div>
      )}
    </div>
  )
})

/**
 * Audio attachment with inline player
 */
export function AudioAttachment({ attachment, isOwnMessage }: AttachmentProps) {
  const { t } = useTranslation()
  const isAudio = (attachment.mediaType?.startsWith('audio/') ?? false) && !attachment.thumbnail

  const [loadFailure, setLoadFailure] = useState<MediaLoadFailure | null>(
    () => mediaFailureCache.get(attachment.url) ?? null,
  )

  // Media-autoload gating: defer fetch unless policy allows or user tapped
  const { shouldLoad, approve } = useDeferredMedia(attachment.url, isOwnMessage)

  // Resolve URL for audio playback (only when it's audio). Encrypted
  // audio is transparently fetched + decrypted.
  const { url: proxiedAudioUrl, isLoading, error, isDirectFallback } = useAttachmentUrl(
    attachment.url,
    attachment.encryption,
    isAudio && shouldLoad,
  )

  // Early return after hooks
  if (!isAudio) {
    return null
  }

  // Show tap-to-load placeholder when media autoload is deferred
  if (isAudio && !shouldLoad) {
    return (
      <DeferredMediaPlaceholder
        variant="card"
        icon={Music}
        label={t('chat.loadAudio')}
        name={attachment.name}
        sizeLabel={attachment.size ? formatBytes(attachment.size) : undefined}
        onLoad={approve}
      />
    )
  }

  // Unwrapped for the same narrowing reason as the video path above: `hasError`
  // is what proves `proxiedAudioUrl` non-null for the `<audio src>` below.
  const retrievalFailed = error !== null || !proxiedAudioUrl
  const hasError = retrievalFailed || loadFailure !== null

  // Match the video card: direct web playback cannot confirm retrieval.
  if (!retrievalFailed && loadFailure === 'unsupported' &&
    (isDirectFallback || isUnsupportedMediaType(attachment.mediaType))) {
    return (
      <UnplayableMediaCard
        attachment={attachment}
        variant="card"
        icon={Music}
        message={t(isDirectFallback ? 'chat.mediaUnavailableOrUnsupported' : 'chat.audioFormatUnsupported')}
      />
    )
  }

  return (
    <div className="pt-2 max-w-sm">
      <div className={`flex items-center gap-3 p-3 rounded-t-lg border border-b-0 border-fluux-border ${hasError ? 'bg-fluux-hover/40' : 'bg-fluux-hover/60'}`}>
        <div className={`size-10 rounded-full flex items-center justify-center flex-shrink-0 ${hasError ? 'bg-fluux-muted/30' : 'bg-fluux-brand'}`}>
          {isLoading ? (
            <Loader2 className="size-5 text-fluux-text-on-accent animate-spin" />
          ) : hasError ? (
            <FileX className="size-5 text-fluux-muted" />
          ) : (
            <Music className="size-5 text-fluux-text-on-accent" />
          )}
        </div>
        <div className="flex-1 min-w-0">
          <p className={`text-sm font-medium truncate ${hasError ? 'text-fluux-muted' : 'text-fluux-text'}`}>
            {attachment.name || t('chat.audioFile')}
          </p>
          <p className="text-xs text-fluux-muted">
            {hasError
              ? t('chat.audioUnavailable')
              : attachment.duration !== undefined
                ? formatDuration(attachment.duration)
                : t('chat.audio')}
          </p>
        </div>
        {!hasError && (
          <Tooltip content={t(saveActionLabelKey())} position="top">
            <AttachmentDownloadButton
              attachment={attachment}
              className="p-1 rounded hover:bg-fluux-bg transition-colors flex-shrink-0"
              iconClassName="size-4 text-fluux-muted hover:text-fluux-text"
            />
          </Tooltip>
        )}
      </div>
      {hasError ? (
        <div className="w-full rounded-b-lg bg-fluux-bg/40 border border-t-0 border-fluux-border h-10" />
      ) : (
        <audio
          src={proxiedAudioUrl}
          controls
          preload="metadata"
          className="w-full rounded-b-lg"
          style={{ height: '40px' }}
          tabIndex={-1}
          onError={(event) => {
            const failure = classifyMediaLoadFailure(event.currentTarget.error)
            mediaFailureCache.set(attachment.url, failure)
            setLoadFailure(failure)
          }}
        />
      )}
    </div>
  )
}

/**
 * File attachment card for documents, archives, and other non-media files
 * Shows file type icon with appropriate color, filename, type label, and size
 */
export function FileAttachmentCard({ attachment }: AttachmentProps) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const isEncrypted = Boolean(attachment.encryption)

  const iconWrap = (
    <div className={`size-10 rounded-lg flex items-center justify-center flex-shrink-0 ${
      isPdfMimeType(attachment.mediaType) ? 'bg-red-500/20 text-red-500' :
      isEbookMimeType(attachment.mediaType) ? 'bg-purple-500/20 text-purple-500' :
      isDocumentMimeType(attachment.mediaType) ? 'bg-blue-500/20 text-blue-500' :
      isArchiveMimeType(attachment.mediaType) ? 'bg-yellow-500/20 text-yellow-500' :
      'bg-fluux-muted/20 text-fluux-muted'
    }`}>
      {isPdfMimeType(attachment.mediaType) ? <FileText className="size-5" /> :
       isEbookMimeType(attachment.mediaType) ? <BookOpen className="size-5" /> :
       isDocumentMimeType(attachment.mediaType) ? <FileText className="size-5" /> :
       isArchiveMimeType(attachment.mediaType) ? <Archive className="size-5" /> :
       <File className="size-5" />}
    </div>
  )

  const info = (
    <div className="flex-1 min-w-0">
      <p className="text-sm font-medium text-fluux-text truncate">
        {attachment.name || t('chat.file')}
      </p>
      <p className="text-xs text-fluux-muted">
        {getFileTypeLabel(attachment.mediaType, t)}
        {attachment.size && ` • ${formatBytes(attachment.size)}`}
      </p>
    </div>
  )

  const cardClass =
    'flex items-center gap-3 p-3 mt-2 max-w-sm rounded-lg bg-fluux-bg/60 border border-fluux-border hover:bg-fluux-hover/60 transition-colors group/file'

  // Encrypted: the URL points at ciphertext, so a plain link would save
  // unusable bytes. Decrypt on click and save the plaintext instead.
  if (isEncrypted) {
    return (
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          try {
            await downloadAttachment(attachment, { errorMessage: t('common.downloadFailed') })
          } finally {
            setBusy(false)
          }
        }}
        className={`${cardClass} w-full text-start disabled:opacity-70`}
        aria-label={t(saveActionLabelKey())}
        tabIndex={-1}
      >
        {iconWrap}
        {info}
        {busy
          ? <Loader2 className="size-4 text-fluux-muted animate-spin flex-shrink-0" />
          : <SaveActionIcon className="size-4 text-fluux-muted opacity-0 group-hover/file:opacity-100 transition-opacity flex-shrink-0" />}
      </button>
    )
  }

  // Plaintext: keep the anchor so in-browser preview (target=_blank) still works.
  return (
    <a
      href={attachment.url}
      target="_blank"
      rel="noopener noreferrer"
      className={cardClass}
      tabIndex={-1}
    >
      {iconWrap}
      {info}
      <SaveActionIcon className="size-4 text-fluux-muted opacity-0 group-hover/file:opacity-100 transition-opacity flex-shrink-0" />
    </a>
  )
}

/**
 * Determines if an attachment should be rendered as a file card
 * (non-media, non-text files like PDFs, documents, archives)
 */
export function shouldShowFileCard(attachment: FileAttachment | undefined, canPreviewAsText: boolean): boolean {
  if (!attachment) return false
  if (isRenderableImageMime(attachment.mediaType)) return false
  if (attachment.mediaType?.startsWith('video/')) return false
  if (attachment.mediaType?.startsWith('audio/')) return false
  if (canPreviewAsText) return false
  return true
}

/**
 * Format duration in seconds to mm:ss or hh:mm:ss format.
 */
function formatDuration(seconds: number): string {
  const hrs = Math.floor(seconds / 3600)
  const mins = Math.floor((seconds % 3600) / 60)
  const secs = Math.floor(seconds % 60)

  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`
}
