/**
 * Full-screen lightbox overlay for viewing avatars at a larger size.
 * Triggered by clicking on a message avatar in chat/room views.
 */
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Avatar } from './Avatar'
import { useCloseOnEscape } from '@/hooks/useCloseOnEscape'
import { useFocusTrap } from '@/hooks/useFocusTrap'
import { holdDarkStatusBar } from '@/platform/android/statusBar'

interface AvatarLightboxProps {
  /** Avatar image URL (if available) */
  avatarUrl?: string
  /** Identifier for consistent color fallback */
  identifier: string
  /** Display name */
  name?: string
  /** Custom fallback color for letter avatar */
  fallbackColor?: string
  /** Close handler */
  onClose: () => void
}

export function AvatarLightbox({ avatarUrl, identifier, name, fallbackColor, onClose }: AvatarLightboxProps) {
  const { t } = useTranslation()

  const overlayRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  useFocusTrap(overlayRef, { initialFocusRef: previewRef })
  useCloseOnEscape(onClose, true, overlayRef)
  // The dark backdrop covers the Android status bar, so its clock and icons stay light.
  useEffect(() => holdDarkStatusBar(), [])

  return createPortal(
    <div
      ref={overlayRef}
      data-modal="true"
      role="dialog"
      aria-modal="true"
      aria-label={name || identifier}
      className="viewer-safe-sides fixed-below-titlebar bg-black/70 flex flex-col items-center justify-center z-50"
    >
      {/* Click-outside-to-close backdrop (Escape also closes; see effect above) */}
      <button
        type="button"
        aria-hidden="true"
        tabIndex={-1}
        onClick={onClose}
        className="absolute inset-0 cursor-default"
      />
      {/* Close button */}
      <button
        type="button"
        onClick={onClose}
        aria-label={t('common.close')}
        className="viewer-top-controls absolute top-4 end-4 z-10 p-2 text-white/70 hover:text-white rounded-full hover:bg-white/10 transition-colors"
      >
        <X className="size-6" />
      </button>

      <div ref={previewRef} role="img" aria-label={name || identifier} tabIndex={-1} className="no-focus-ring relative z-10 max-w-full">
        {avatarUrl ? (
          <img
            src={avatarUrl}
            alt=""
            className="relative z-10 size-48 rounded-full object-cover shadow-2xl"
            draggable={false}
          />
        ) : (
          <div className="relative z-10">
            <Avatar
              identifier={identifier}
              name={name}
              size="xl"
              fallbackColor={fallbackColor}
            />
          </div>
        )}
      </div>

      {/* Name label */}
      {name && (
        <div className="relative z-10 mt-3 max-w-full break-words text-white text-lg font-medium">
          {name}
        </div>
      )}
    </div>,
    document.body
  )
}
