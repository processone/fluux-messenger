import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ImageAttachment, VideoAttachment, AudioAttachment, FileAttachmentCard } from './FileAttachments'
import { MessageAttachments } from './MessageAttachments'
import { MediaAutoloadProvider } from '@/contexts'
import { __resetApprovedMediaUrlsForTest } from '@/utils/mediaAutoload'
import { resetMediaSupportCache } from '@/utils/mediaSupport'
import type { FileAttachment } from '@fluux/sdk'

const MEDIA_ERR_NETWORK = 2
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4

function fireMediaError(element: HTMLMediaElement, code: number) {
  Object.defineProperty(element, 'error', {
    configurable: true,
    value: { code },
  })
  fireEvent.error(element)
}

// Spy created via vi.hoisted so it exists when the hoisted vi.mock factory runs.
const { useAttachmentUrlSpy, useCachedMediaUrlSpy, downloadAttachmentSpy } = vi.hoisted(() => ({
  useAttachmentUrlSpy: vi.fn(),
  useCachedMediaUrlSpy: vi.fn(),
  downloadAttachmentSpy: vi.fn(),
}))

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

// The component was refactored from `useProxiedUrl` to `useAttachmentUrl`
// (which branches internally to the decrypting path when `encryption` is
// present). These tests exercise only the plaintext renderer path, so one
// mock covers both — either hook resolves to the same stub state.
// useAttachmentUrlSpy records args for deferral tests; the spy's mockReturnValue
// controls the return for both legacy and deferral test suites.
vi.mock('@/hooks', () => ({
  useAttachmentUrl: (url: string | undefined, enc: unknown, enabled: boolean) => {
    return useAttachmentUrlSpy(url, enc, enabled)
  },
  useProxiedUrl: (url: string | undefined, enc: unknown, enabled: boolean) => {
    return useAttachmentUrlSpy(url, enc, enabled)
  },
  useCachedMediaUrl: (url: string | undefined, enc: unknown, enabled: boolean) =>
    useCachedMediaUrlSpy(url, enc, enabled),
  formatBytes: (bytes: number) => `${bytes} B`,
}))

// Isolate ImageAttachment from heavy children rendered on the success path.
vi.mock('./ImageLightbox', () => ({ ImageLightbox: () => null }))
vi.mock('./ImageContextMenu', () => ({ ImageContextMenu: () => null }))

vi.mock('@/utils/download', () => ({
  downloadAttachment: downloadAttachmentSpy,
}))

import { setPlatformForTesting } from '@/platform'

// One seam for the platform, shared with the app code under test.
let restorePlatform: (() => void) | undefined
function usePlatform(shell: 'desktop' | 'web', os: 'macos' | 'windows' | 'linux' = 'macos') {
  restorePlatform?.()
  restorePlatform = setPlatformForTesting({ shell, os })
}

describe('FileAttachments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    usePlatform('web')
    __resetApprovedMediaUrlsForTest()
    // Default: return successful proxied URL
    useAttachmentUrlSpy.mockReturnValue({
      url: 'blob:http://localhost/image123',
      isLoading: false,
      error: null,
      isDirectFallback: false,
    })
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: false })
  })

  describe('ImageAttachment', () => {
    const imageAttachment: FileAttachment = {
      url: 'https://example.com/image.jpg',
      mediaType: 'image/jpeg',
      name: 'test-image.jpg',
    }

    it('should render image when loaded successfully', () => {
      render(<ImageAttachment attachment={imageAttachment} />)

      const img = screen.getByRole('img')
      expect(img).toBeInTheDocument()
      expect(img).toHaveAttribute('src', 'blob:http://localhost/image123')
    })

    it('should show loading state', () => {
      useAttachmentUrlSpy.mockReturnValue({
        url: null,
        isLoading: true,
        error: null,
      })

      render(<ImageAttachment attachment={imageAttachment} />)

      // Loading spinner should be visible (Loader2 component)
      expect(screen.queryByRole('img')).not.toBeInTheDocument()
    })

    it('should show unavailable message when proxy fetch fails', () => {
      useAttachmentUrlSpy.mockReturnValue({
        url: null,
        isLoading: false,
        error: new Error('Failed to fetch'),
      })

      render(<ImageAttachment attachment={imageAttachment} />)

      expect(screen.getByText('chat.imageUnavailable')).toBeInTheDocument()
    })

    it('should show unavailable message when image fails to load (onError)', () => {
      render(<ImageAttachment attachment={imageAttachment} />)

      const img = screen.getByRole('img')
      fireEvent.error(img)

      expect(screen.getByText('chat.imageUnavailable')).toBeInTheDocument()
    })

    it('should not render for non-image attachments', () => {
      const pdfAttachment: FileAttachment = {
        url: 'https://example.com/doc.pdf',
        mediaType: 'application/pdf',
        name: 'document.pdf',
      }

      const { container } = render(<ImageAttachment attachment={pdfAttachment} />)
      expect(container.firstChild).toBeNull()
    })

    it('reserves the default box again when a corrected attachment replaces a decoded unsized image', () => {
      // Review FLM-429 R1: decode state belongs to one image source, not to the component.
      // Own URLs: the failed-URL cache is shared across tests.
      const unsized = { ...imageAttachment, url: 'https://example.com/decode-me.jpg' }
      const { container, rerender } = render(<ImageAttachment attachment={unsized} />)
      const reserved = () => container.querySelector('button.w-full')
      expect(reserved()).toBeTruthy()

      fireEvent.load(screen.getByRole('img'))
      expect(reserved()).toBeNull()

      rerender(<ImageAttachment attachment={{ ...unsized, url: 'https://example.com/fixed.jpg' }} />)
      expect(reserved()).toBeTruthy()
    })

    it('reserves the aspect-ratio box in the error state to avoid a layout shift', () => {
      // When an image fails to load — or its blob URL is invalidated AFTER it was
      // displayed (sleep/wake, WebKit blob reclaim) — the error fallback must keep
      // the same reserved box the loading/loaded image used. Collapsing to a
      // compact card shifts every row below it; a burst of such invalidations
      // feeds the message-list ResizeObserver scroll-correction loop on WebKitGTK.
      useAttachmentUrlSpy.mockReturnValue({
        url: null,
        isLoading: false,
        error: new Error('Failed to fetch'),
      })

      const { container } = render(<ImageAttachment attachment={imageAttachment} />)

      const reserved = container.querySelector('[style*="aspect-ratio"]')
      expect(reserved).toBeTruthy()
    })
  })

  describe('VideoAttachment', () => {
    const videoAttachment: FileAttachment = {
      url: 'https://example.com/video.mp4',
      mediaType: 'video/mp4',
      name: 'test-video.mp4',
    }

    it('should render video when loaded successfully', () => {
      render(<VideoAttachment attachment={videoAttachment} />)

      const video = document.querySelector('video')
      expect(video).toBeInTheDocument()
      expect(video).toHaveAttribute('src', 'blob:http://localhost/image123')
      expect(document.querySelector('source')).not.toBeInTheDocument()
    })

    it('should show loading state', () => {
      useAttachmentUrlSpy.mockReturnValue({
        url: null,
        isLoading: true,
        error: null,
      })

      render(<VideoAttachment attachment={videoAttachment} />)

      expect(document.querySelector('video')).not.toBeInTheDocument()
    })

    it('should show unavailable message when proxy fetch fails', () => {
      useAttachmentUrlSpy.mockReturnValue({
        url: null,
        isLoading: false,
        error: new Error('Failed to fetch'),
      })

      render(<VideoAttachment attachment={videoAttachment} />)

      expect(screen.getByText('chat.videoUnavailable')).toBeInTheDocument()
      expect(screen.getByLabelText('common.download')).toHaveAttribute('href', videoAttachment.url)
    })

    it('should show unavailable message when video fails to load (onError)', () => {
      render(<VideoAttachment attachment={videoAttachment} />)

      const video = document.querySelector('video')
      expect(video).not.toBeNull()
      fireEvent.error(video!)

      expect(screen.getByText('chat.videoUnavailable')).toBeInTheDocument()
    })

    describe('when the engine cannot decode the container', () => {
      const mkvAttachment: FileAttachment = {
        url: 'https://example.com/screencast.mkv',
        mediaType: 'video/x-matroska',
        name: 'screencast.mkv',
        size: 4096,
      }

      beforeEach(() => {
        resetMediaSupportCache()
        // A real engine: MP4 decodes, Matroska does not. jsdom answers '' for
        // everything, which the probe deliberately treats as no information.
        vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation(
          (type: string) => (type === 'video/mp4' ? 'maybe' : '') as CanPlayTypeResult,
        )
      })

      afterEach(() => {
        vi.restoreAllMocks()
        resetMediaSupportCache()
      })

      it('should offer a download instead of claiming the file is gone', () => {
        render(<VideoAttachment attachment={mkvAttachment} />)

        const video = document.querySelector('video')
        expect(video).not.toBeNull()
        fireMediaError(video!, MEDIA_ERR_SRC_NOT_SUPPORTED)

        expect(screen.getByText('chat.videoFormatUnsupported')).toBeInTheDocument()
        expect(screen.queryByText('chat.videoUnavailable')).not.toBeInTheDocument()
        expect(screen.getByLabelText('common.download')).toHaveAttribute('href', mkvAttachment.url)
        expect(screen.getByText('screencast.mkv')).toBeInTheDocument()
      })

      it.each([[3, 'video/x-matroska'], [MEDIA_ERR_SRC_NOT_SUPPORTED, 'video/x-matroska'], [MEDIA_ERR_SRC_NOT_SUPPORTED, 'video/mp4']])('should cover both causes after a direct fallback (code %s, %s)', (code, mediaType) => {
        const attachment = { ...mkvAttachment, mediaType, url: `https://example.com/fallback-video-${code}-${mediaType}` }
        useAttachmentUrlSpy.mockReturnValue({
          url: attachment.url,
          isLoading: false,
          error: null,
          isDirectFallback: true,
        })

        render(<VideoAttachment attachment={attachment} />)
        fireMediaError(document.querySelector('video')!, code)

        expect(screen.getByText('chat.mediaUnavailableOrUnsupported')).toBeInTheDocument()
        expect(screen.queryByText('chat.videoFormatUnsupported')).not.toBeInTheDocument()
        expect(screen.queryByText('chat.videoUnavailable')).not.toBeInTheDocument()
        expect(screen.getByLabelText('common.download')).toHaveAttribute('href', attachment.url)
      })

      it('should still call an unsupported container unavailable when the fetch fails', () => {
        const error = new Error('Fetch failed: 404 Not Found')
        error.name = 'MediaRetrievalError'
        useAttachmentUrlSpy.mockReturnValue({
          url: null,
          isLoading: false,
          error,
          isDirectFallback: false,
        })

        render(<VideoAttachment attachment={mkvAttachment} />)

        expect(screen.getByText('chat.videoUnavailable')).toBeInTheDocument()
        expect(screen.queryByText('chat.videoFormatUnsupported')).not.toBeInTheDocument()
        expect(screen.queryByText('chat.mediaUnavailableOrUnsupported')).not.toBeInTheDocument()
      })

      it('should call a direct unsupported-format URL unavailable on a network error', () => {
        const missingAttachment = {
          ...mkvAttachment,
          url: 'https://example.com/missing-screencast.mkv',
        }
        render(<VideoAttachment attachment={missingAttachment} />)

        fireMediaError(document.querySelector('video')!, MEDIA_ERR_NETWORK)

        expect(screen.getByText('chat.videoUnavailable')).toBeInTheDocument()
        expect(screen.queryByText('chat.videoFormatUnsupported')).not.toBeInTheDocument()
      })

      it('should reserve the media shape so the row height does not shift', () => {
        // Own URL: the module-level failed-URL cache would otherwise skip the
        // <video> entirely on a second render of the same source.
        const { container } = render(
          <VideoAttachment
            attachment={{ ...mkvAttachment, url: 'https://example.com/sized.mkv', width: 1280, height: 720 }}
          />,
        )

        fireMediaError(container.querySelector('video')!, MEDIA_ERR_SRC_NOT_SUPPORTED)

        expect(container.querySelector('[style*="aspect-ratio"]')).toBeTruthy()
      })
    })

    it('should not render for non-video attachments', () => {
      const imageAttachment: FileAttachment = {
        url: 'https://example.com/image.jpg',
        mediaType: 'image/jpeg',
        name: 'image.jpg',
      }

      const { container } = render(<VideoAttachment attachment={imageAttachment} />)
      expect(container.firstChild).toBeNull()
    })

    it('should preserve Prosody-style file_share URL in fallback download link', () => {
      const prosodyVideoAttachment: FileAttachment = {
        url: 'https://upload.example.com:5281/file_share/019c54ed-91f2-7434-b717-6fdd8296c5b3/uuid=51B2BBEE-EAA7-4738-BEB6-F32AC33B16A2&code=001&library=1&type=3&mode=2&loc=true&cap=true.mov',
        mediaType: 'video/quicktime',
        name: 'uuid=51B2BBEE-EAA7-4738-BEB6-F32AC33B16A2&code=001&library=1&type=3&mode=2&loc=true&cap=true.mov',
      }

      useAttachmentUrlSpy.mockReturnValue({
        url: null,
        isLoading: false,
        error: new Error('Failed to fetch'),
      })

      render(<VideoAttachment attachment={prosodyVideoAttachment} />)

      expect(screen.getByLabelText('common.download')).toHaveAttribute('href', prosodyVideoAttachment.url)
    })
  })

  describe('AudioAttachment', () => {
    const audioAttachment: FileAttachment = {
      url: 'https://example.com/audio.mp3',
      mediaType: 'audio/mpeg',
      name: 'test-audio.mp3',
    }

    it('should render audio player when loaded successfully', () => {
      render(<AudioAttachment attachment={audioAttachment} />)

      const audio = document.querySelector('audio')
      expect(audio).toBeInTheDocument()
    })

    it('should show unavailable message when proxy fetch fails', () => {
      useAttachmentUrlSpy.mockReturnValue({
        url: null,
        isLoading: false,
        error: new Error('Failed to fetch'),
      })

      render(<AudioAttachment attachment={audioAttachment} />)

      expect(screen.getByText('chat.audioUnavailable')).toBeInTheDocument()
    })

    it('should show unavailable message when audio fails to load (onError)', () => {
      render(<AudioAttachment attachment={audioAttachment} />)

      const audio = document.querySelector('audio')
      expect(audio).not.toBeNull()
      fireEvent.error(audio!)

      expect(screen.getByText('chat.audioUnavailable')).toBeInTheDocument()
    })

    describe('when the engine cannot decode the container', () => {
      const wmaAttachment: FileAttachment = {
        url: 'https://example.com/voice-note.wma',
        mediaType: 'audio/x-ms-wma',
        name: 'voice-note.wma',
        size: 2048,
      }

      beforeEach(() => {
        resetMediaSupportCache()
        vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation(
          (type: string) => (type === 'audio/mpeg' ? 'probably' : '') as CanPlayTypeResult,
        )
      })

      afterEach(() => {
        vi.restoreAllMocks()
        resetMediaSupportCache()
      })

      it('should offer a download instead of claiming the file is gone', () => {
        render(<AudioAttachment attachment={wmaAttachment} />)

        fireMediaError(document.querySelector('audio')!, MEDIA_ERR_SRC_NOT_SUPPORTED)

        expect(screen.getByText('chat.audioFormatUnsupported')).toBeInTheDocument()
        expect(screen.queryByText('chat.audioUnavailable')).not.toBeInTheDocument()
        expect(screen.getByLabelText('common.download')).toHaveAttribute('href', wmaAttachment.url)
        expect(screen.getByText('voice-note.wma')).toBeInTheDocument()
      })

      it.each([[3, 'audio/x-ms-wma'], [MEDIA_ERR_SRC_NOT_SUPPORTED, 'audio/x-ms-wma'], [MEDIA_ERR_SRC_NOT_SUPPORTED, 'audio/mpeg']])('should cover both causes after a direct fallback (code %s, %s)', (code, mediaType) => {
        const attachment = { ...wmaAttachment, mediaType, url: `https://example.com/fallback-audio-${code}-${mediaType}` }
        useAttachmentUrlSpy.mockReturnValue({
          url: attachment.url,
          isLoading: false,
          error: null,
          isDirectFallback: true,
        })

        render(<AudioAttachment attachment={attachment} />)
        fireMediaError(document.querySelector('audio')!, code)

        expect(screen.getByText('chat.mediaUnavailableOrUnsupported')).toBeInTheDocument()
        expect(screen.queryByText('chat.audioFormatUnsupported')).not.toBeInTheDocument()
        expect(screen.queryByText('chat.audioUnavailable')).not.toBeInTheDocument()
        expect(screen.getByLabelText('common.download')).toHaveAttribute('href', attachment.url)
      })

      it('should still call an unsupported container unavailable when the fetch fails', () => {
        const error = new Error('Fetch failed: 404 Not Found')
        error.name = 'MediaRetrievalError'
        useAttachmentUrlSpy.mockReturnValue({
          url: null,
          isLoading: false,
          error,
          isDirectFallback: false,
        })

        render(<AudioAttachment attachment={wmaAttachment} />)

        expect(screen.getByText('chat.audioUnavailable')).toBeInTheDocument()
        expect(screen.queryByText('chat.audioFormatUnsupported')).not.toBeInTheDocument()
        expect(screen.queryByText('chat.mediaUnavailableOrUnsupported')).not.toBeInTheDocument()
      })

      it('should call a direct unsupported-format URL unavailable on a network error', () => {
        const missingAttachment = {
          ...wmaAttachment,
          url: 'https://example.com/missing-voice-note.wma',
        }
        render(<AudioAttachment attachment={missingAttachment} />)

        fireMediaError(document.querySelector('audio')!, MEDIA_ERR_NETWORK)

        expect(screen.getByText('chat.audioUnavailable')).toBeInTheDocument()
        expect(screen.queryByText('chat.audioFormatUnsupported')).not.toBeInTheDocument()
      })
    })

    it('should not render for non-audio attachments', () => {
      const imageAttachment: FileAttachment = {
        url: 'https://example.com/image.jpg',
        mediaType: 'image/jpeg',
        name: 'image.jpg',
      }

      const { container } = render(<AudioAttachment attachment={imageAttachment} />)
      expect(container.firstChild).toBeNull()
    })

    it('should not render for audio with thumbnail (treated as voice message)', () => {
      const voiceMessage: FileAttachment = {
        url: 'https://example.com/voice.ogg',
        mediaType: 'audio/ogg',
        name: 'voice.ogg',
        thumbnail: {
          uri: 'https://example.com/waveform.png',
          mediaType: 'image/png',
          width: 200,
          height: 50,
        },
      }

      const { container } = render(<AudioAttachment attachment={voiceMessage} />)
      expect(container.firstChild).toBeNull()
    })
  })
})

// ── Deferral gating tests ────────────────────────────────────────────────────

const deferralImageAttachment = { url: 'https://x/a.jpg', name: 'a.jpg', mediaType: 'image/jpeg', size: 1234, width: 800, height: 600 }

describe('ImageAttachment deferral', () => {
  beforeEach(() => {
    useAttachmentUrlSpy.mockClear()
    __resetApprovedMediaUrlsForTest()
    // Deferral tests control return based on `enabled` arg in the mock factory above.
    // Override spy to return based on enabled flag.
    useAttachmentUrlSpy.mockImplementation((_url: string | undefined, _enc: unknown, enabled: boolean) => ({
      url: enabled ? 'blob:loaded' : null,
      isLoading: false,
      error: null,
    }))
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: false })
  })

  it('defers (placeholder, no fetch) when autoLoad is false', () => {
    render(
      <MediaAutoloadProvider autoLoad={false}>
        <ImageAttachment attachment={deferralImageAttachment} />
      </MediaAutoloadProvider>,
    )
    expect(screen.getByText('chat.loadImage')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(useAttachmentUrlSpy).toHaveBeenLastCalledWith('https://x/a.jpg', undefined, false)
  })

  it('loads inline after the user taps', () => {
    render(
      <MediaAutoloadProvider autoLoad={false}>
        <ImageAttachment attachment={deferralImageAttachment} />
      </MediaAutoloadProvider>,
    )
    fireEvent.click(screen.getByText('chat.loadImage'))
    expect(useAttachmentUrlSpy).toHaveBeenLastCalledWith('https://x/a.jpg', undefined, true)
    expect(screen.getByRole('img')).toBeInTheDocument()
  })

  it('auto-loads when autoLoad is true (default, no provider)', () => {
    render(<ImageAttachment attachment={deferralImageAttachment} />)
    expect(screen.queryByText('chat.loadImage')).not.toBeInTheDocument()
    expect(screen.getByRole('img')).toBeInTheDocument()
  })
})

describe('ImageAttachment cached-while-deferred', () => {
  const attachment = { url: 'https://x/a.jpg', name: 'a.jpg', mediaType: 'image/jpeg', size: 1234, width: 800, height: 600 }

  beforeEach(() => {
    vi.clearAllMocks()
    __resetApprovedMediaUrlsForTest()
    // Deferred: the consent-gated fetch path returns nothing.
    useAttachmentUrlSpy.mockImplementation((_u: string | undefined, _e: unknown, enabled: boolean) => ({
      url: enabled ? 'blob:fetched' : null,
      isLoading: false,
      error: null,
    }))
  })

  it('renders the image from cache without entering the fetch path', () => {
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: 'blob:cached', isPeeking: false })
    render(
      <MediaAutoloadProvider autoLoad={false}>
        <ImageAttachment attachment={attachment} />
      </MediaAutoloadProvider>,
    )
    const img = screen.getByRole('img')
    expect(img).toHaveAttribute('src', 'blob:cached')
    expect(screen.queryByText('chat.loadImage')).not.toBeInTheDocument()
    // Fetch path must be disabled while displaying from cache.
    expect(useAttachmentUrlSpy).toHaveBeenLastCalledWith('https://x/a.jpg', undefined, false)
  })

  it('shows the placeholder on a cache miss', () => {
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: false })
    render(
      <MediaAutoloadProvider autoLoad={false}>
        <ImageAttachment attachment={attachment} />
      </MediaAutoloadProvider>,
    )
    expect(screen.getByText('chat.loadImage')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('shows neither image nor placeholder while peeking', () => {
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: true })
    render(
      <MediaAutoloadProvider autoLoad={false}>
        <ImageAttachment attachment={attachment} />
      </MediaAutoloadProvider>,
    )
    expect(screen.queryByText('chat.loadImage')).not.toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('peek is disabled (not called with enabled) once the user consents', () => {
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: false })
    render(<ImageAttachment attachment={attachment} />) // no provider → autoLoad true
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:fetched')
    // Peek must be disabled when the fetch path is active.
    expect(useCachedMediaUrlSpy).toHaveBeenLastCalledWith('https://x/a.jpg', undefined, false)
  })
})

describe('MessageAttachments own-message threading', () => {
  beforeEach(() => {
    __resetApprovedMediaUrlsForTest()
    useAttachmentUrlSpy.mockImplementation((_u: string | undefined, _e: unknown, enabled: boolean) => ({
      url: enabled ? 'blob:loaded' : null,
      isLoading: false,
      error: null,
    }))
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: false })
  })

  it('loads an own-message image inline even when autoLoad is false', () => {
    render(
      <MediaAutoloadProvider autoLoad={false}>
        <MessageAttachments attachment={deferralImageAttachment} isOwnMessage />
      </MediaAutoloadProvider>,
    )
    expect(screen.getByRole('img')).toBeInTheDocument()
    expect(screen.queryByText('chat.loadImage')).not.toBeInTheDocument()
  })

  it('defers a non-own image when autoLoad is false', () => {
    render(
      <MediaAutoloadProvider autoLoad={false}>
        <MessageAttachments attachment={deferralImageAttachment} />
      </MediaAutoloadProvider>,
    )
    expect(screen.getByText('chat.loadImage')).toBeInTheDocument()
  })
})

// ── onMediaLoad notify gating ────────────────────────────────────────────────
//
// The scroll layer is poked (onLoad → onMediaLoad → handleMediaLoad) on EVERY
// image load, including re-mounts of cached images on conversation re-entry. When
// the image already has known dimensions, ImageAttachment reserves the exact
// aspect-ratio box BEFORE the image decodes, so the load shifts NOTHING — yet the
// scroll layer still ran a re-anchor pass, and that non-idempotent pass injected a
// small reading-position drift that compounded across re-opens (the reported
// "conversation drifts older every visit" bug). A load into an already-reserved box
// must NOT notify the scroll layer; only a genuinely-unsized image (whose decode
// can change the reserved box) should.
describe('ImageAttachment sizing and onMediaLoad notify gating', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetApprovedMediaUrlsForTest()
    useAttachmentUrlSpy.mockReturnValue({
      url: 'blob:http://localhost/image123',
      isLoading: false,
      error: null,
    })
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: false })
  })

  it.each([
    [600, 900, 384],
    [800, 800, 384],
    [1920, 1080, 384],
    [1200, 400, 384],
    [2000, 400, 512],
    [821, 86, 640],
    [4000, 100, 640],
    [160, 20, 160],
  ])('limits a %i × %i preview to %i px from loading through decode', (width, height, limit) => {
    const attachment = { url: 'https://x/a.png', mediaType: 'image/png', width, height }
    useAttachmentUrlSpy.mockReturnValueOnce({ url: null, isLoading: true, error: null })
    const { container, rerender } = render(<ImageAttachment attachment={attachment} />)
    const placeholder = container.querySelector<HTMLElement>('[style*="aspect-ratio"]')!
    expect(placeholder.parentElement?.style.maxWidth).toBe(`${limit}px`)
    if (width > 3 * height) expect(placeholder.style.minHeight).toBe('0px')

    rerender(<ImageAttachment attachment={{ ...attachment }} />)
    const image = screen.getByRole('img')
    expect(image.closest('button')?.style.maxWidth).toBe(`${limit}px`)
    expect(image.style.maxHeight).toBe('300px')
    expect(image.style.aspectRatio).toBe(`${width} / ${height}`)
    expect(image.classList.contains('max-w-full')).toBe(true)
  })

  it('keeps the default 4:3 ratio exact before and after an unsized image decodes', () => {
    const attachment = { url: 'https://x/unsized.jpg', mediaType: 'image/jpeg' }
    useAttachmentUrlSpy.mockReturnValueOnce({ url: null, isLoading: true, error: null })
    const { container, rerender } = render(<ImageAttachment attachment={attachment} />)
    const placeholder = container.querySelector<HTMLElement>('[style*="aspect-ratio"]')
    expect(placeholder?.style.aspectRatio).toBe('4 / 3')
    rerender(<ImageAttachment attachment={{ ...attachment }} />)
    const image = screen.getByRole('img')
    expect(image.parentElement?.style.aspectRatio).toBe('4 / 3')
    fireEvent.load(image)
    expect(image.style.aspectRatio).toBe('4 / 3')
  })

  it('keeps the original ratio in CSS from the loading placeholder through decode', () => {
    const attachment = { url: 'https://x/a.jpg', mediaType: 'image/jpeg', name: 'a.jpg', width: 1280, height: 800 }
    useAttachmentUrlSpy.mockReturnValueOnce({ url: null, isLoading: true, error: null })
    const { container, rerender } = render(<ImageAttachment attachment={attachment} />)
    const placeholder = container.querySelector<HTMLElement>('[style*="aspect-ratio"]')
    expect(placeholder?.style.aspectRatio).toBe('1280 / 800')
    rerender(<ImageAttachment attachment={{ ...attachment }} />)
    expect(screen.getByRole('img').style.aspectRatio).toBe('1280 / 800')
  })

  it('does NOT notify onLoad when XEP-0446 dimensions are known (box reserved, no shift)', () => {
    const onLoad = vi.fn()
    const sized: FileAttachment = {
      url: 'https://x/a.jpg', mediaType: 'image/jpeg', name: 'a.jpg', width: 800, height: 600,
    }
    render(<ImageAttachment attachment={sized} onLoad={onLoad} />)
    fireEvent.load(screen.getByRole('img'))
    expect(onLoad).not.toHaveBeenCalled()
  })

  it('notifies onLoad when dimensions are unknown (decode can shift the default box)', () => {
    const onLoad = vi.fn()
    const unsized: FileAttachment = {
      url: 'https://x/b.jpg', mediaType: 'image/jpeg', name: 'b.jpg',
    }
    render(<ImageAttachment attachment={unsized} onLoad={onLoad} />)
    fireEvent.load(screen.getByRole('img'))
    expect(onLoad).toHaveBeenCalledTimes(1)
  })

  it('treats thumbnail dimensions as known (also reserved, no shift)', () => {
    const onLoad = vi.fn()
    const thumbSized: FileAttachment = {
      url: 'https://x/c.jpg', mediaType: 'image/jpeg', name: 'c.jpg',
      thumbnail: { uri: 'https://x/c-thumb.jpg', mediaType: 'image/jpeg', width: 320, height: 240 },
    }
    render(<ImageAttachment attachment={thumbSized} onLoad={onLoad} />)
    fireEvent.load(screen.getByRole('img'))
    expect(onLoad).not.toHaveBeenCalled()
  })
})

// Video sits in an always-reserved, height-locked box (aspect-ratio container with the
// <video> absolutely positioned to fill it), so its metadata load can NEVER shift layout —
// it must not poke the scroll layer (which would run a spurious, drift-inducing re-anchor).
describe('VideoAttachment onMediaLoad notify gating', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetApprovedMediaUrlsForTest()
    useAttachmentUrlSpy.mockReturnValue({
      url: 'blob:http://localhost/video123',
      isLoading: false,
      error: null,
    })
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: false })
  })

  it('does NOT notify onLoad when video metadata loads (height-locked box never shifts)', () => {
    const onLoad = vi.fn()
    const video: FileAttachment = {
      url: 'https://x/v.mp4', mediaType: 'video/mp4', name: 'v.mp4', width: 1920, height: 1080,
    }
    render(<VideoAttachment attachment={video} onLoad={onLoad} />)
    const el = document.querySelector('video')
    expect(el).not.toBeNull()
    fireEvent.loadedMetadata(el!)
    expect(onLoad).not.toHaveBeenCalled()
  })
})

describe('FileAttachmentCard download', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    downloadAttachmentSpy.mockResolvedValue(undefined)
  })

  const encryption = { cipher: 'aes-256-gcm' as const, key: new Uint8Array(32), iv: new Uint8Array(12) }

  it('plaintext file → renders a link to the raw URL (in-browser preview preserved)', () => {
    const pdf: FileAttachment = {
      url: 'https://x/doc.pdf', mediaType: 'application/pdf', name: 'doc.pdf',
    }
    render(<FileAttachmentCard attachment={pdf} />)
    const link = screen.getByRole('link')
    expect(link).toHaveAttribute('href', 'https://x/doc.pdf')
    expect(downloadAttachmentSpy).not.toHaveBeenCalled()
  })

  it('encrypted file → clicking the card decrypts and downloads (no ciphertext link)', () => {
    const pdf: FileAttachment = {
      url: 'https://x/cipher.bin', mediaType: 'application/pdf', name: 'secret.pdf', encryption,
    }
    render(<FileAttachmentCard attachment={pdf} />)
    // Encrypted card is a button, not an anchor — never links to ciphertext.
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(downloadAttachmentSpy).toHaveBeenCalledTimes(1)
    expect(downloadAttachmentSpy.mock.calls[0][0]).toMatchObject({
      url: 'https://x/cipher.bin', name: 'secret.pdf', encryption,
    })
  })

  it('encrypted → works for a non-PDF type too (type-agnostic)', () => {
    const zip: FileAttachment = {
      url: 'https://x/cipher.bin', mediaType: 'application/zip', name: 'bundle.zip', encryption,
    }
    render(<FileAttachmentCard attachment={zip} />)
    fireEvent.click(screen.getByRole('button'))
    expect(downloadAttachmentSpy).toHaveBeenCalledTimes(1)
  })
})

describe('encrypted media download controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    usePlatform('web')
    downloadAttachmentSpy.mockResolvedValue(undefined)
    useAttachmentUrlSpy.mockReturnValue({ url: 'blob:play', isLoading: false, error: null })
    useCachedMediaUrlSpy.mockReturnValue({ cachedUrl: null, isPeeking: false })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetMediaSupportCache()
  })

  const encryption = { cipher: 'aes-256-gcm' as const, key: new Uint8Array(32), iv: new Uint8Array(12) }

  it('encrypted video info-bar download → button, decrypts (no ciphertext href)', () => {
    const video: FileAttachment = {
      url: 'https://x/cipher.bin', mediaType: 'video/mp4', name: 'clip.mp4', encryption,
    }
    render(<VideoAttachment attachment={video} />)
    const control = screen.getByLabelText('common.download')
    expect(control).not.toHaveAttribute('href')
    fireEvent.click(control)
    expect(downloadAttachmentSpy).toHaveBeenCalledTimes(1)
  })

  it('plaintext video info-bar download → still a link to the raw URL', () => {
    const video: FileAttachment = {
      url: 'https://x/clip.mp4', mediaType: 'video/mp4', name: 'clip.mp4',
    }
    render(<VideoAttachment attachment={video} />)
    expect(screen.getByLabelText('common.download')).toHaveAttribute('href', 'https://x/clip.mp4')
    expect(downloadAttachmentSpy).not.toHaveBeenCalled()
  })

  it('Tauri plaintext unsupported-media download → uses the native save path', () => {
    usePlatform('desktop')
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation(
      (type: string) => (type === 'video/mp4' ? 'maybe' : '') as CanPlayTypeResult,
    )
    resetMediaSupportCache()
    const video: FileAttachment = {
      url: 'https://x/clip.mkv', mediaType: 'video/x-matroska', name: 'clip.mkv',
    }

    render(<VideoAttachment attachment={video} />)
    fireMediaError(document.querySelector('video')!, MEDIA_ERR_SRC_NOT_SUPPORTED)

    const control = screen.getByLabelText('common.download')
    expect(control).not.toHaveAttribute('href')
    fireEvent.click(control)
    expect(downloadAttachmentSpy).toHaveBeenCalledWith(
      video,
      { errorMessage: 'common.downloadFailed' },
    )
  })

  it('encrypted audio info-bar download → button, decrypts', () => {
    const audio: FileAttachment = {
      url: 'https://x/cipher.bin', mediaType: 'audio/mpeg', name: 'voice.mp3', encryption,
    }
    render(<AudioAttachment attachment={audio} />)
    fireEvent.click(screen.getByLabelText('common.download'))
    expect(downloadAttachmentSpy).toHaveBeenCalledTimes(1)
  })

  it('encrypted image error-fallback → button, decrypts (no ciphertext link)', () => {
    const image: FileAttachment = {
      url: 'https://x/cipher.bin', mediaType: 'image/jpeg', name: 'secret.jpg', encryption,
    }
    useAttachmentUrlSpy.mockReturnValue({ url: null, isLoading: false, error: new Error('Failed to fetch') })

    render(<ImageAttachment attachment={image} />)

    // Encrypted error-fallback is a button, not an anchor — never links to ciphertext.
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    const control = screen.getByRole('button')
    fireEvent.click(control)
    expect(downloadAttachmentSpy).toHaveBeenCalledTimes(1)
  })
})
