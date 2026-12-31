import { getFloatingViewport } from '@/hooks/floatingViewport'
import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { X, CheckCircle2, AlertCircle, Info } from 'lucide-react'
import { RoomAvatar } from '@/components/RoomAvatar'
import { useToastStore, type ToastType } from '@/stores/toastStore'

const iconMap: Record<ToastType, typeof CheckCircle2> = {
  success: CheckCircle2,
  error: AlertCircle,
  info: Info,
}

const colorMap: Record<ToastType, { border: string; icon: string }> = {
  success: { border: 'border-s-fluux-green', icon: 'text-fluux-green' },
  error: { border: 'border-s-fluux-red', icon: 'text-fluux-error' },
  info: { border: 'border-s-fluux-brand', icon: 'text-fluux-brand' },
}

const GAP_PX = 12

interface StackBox {
  top: number | null
  maxHeight: number | null
}

/**
 * Where the notice stack goes: just under the main pane's header (and the
 * find-in-conversation bar when open), and no taller than the space above the
 * composer, and never below the bottom bar, so notices never cover what is being
 * typed or sit under the navigation bar. The stack scrolls when its notices do not
 * fit. Without a pane header (settings, empty state) the top falls back to a fixed
 * offset, and the height limit is measured from where the stack sits.
 */
function measureStack(find: Element | null, fallbackTop: number): StackBox {
  const usableBottom = getFloatingViewport().height - GAP_PX
  const header = document.querySelector('main header')
  if (!header) return { top: null, maxHeight: Math.max(0, usableBottom - fallbackTop) }
  let bottom = header.getBoundingClientRect().bottom
  if (find) bottom = Math.max(bottom, find.getBoundingClientRect().bottom + 8)
  // Follow the visible area when a mobile keyboard moves the visual viewport.
  const vv = window.visualViewport
  const top = Math.max(bottom + GAP_PX, (vv?.offsetTop ?? 0) + GAP_PX)
  const composer = document.querySelector('main .composer-form')
  const maxHeight = Math.max(0, Math.min(usableBottom, composer ? composer.getBoundingClientRect().top - GAP_PX : usableBottom) - top)
  return { top, maxHeight }
}

export function ToastContainer() {
  const { t } = useTranslation()
  const toasts = useToastStore((s) => s.toasts)
  const removeToast = useToastStore((s) => s.removeToast)

  const stackRef = useRef<HTMLDivElement>(null)
  const hasToasts = toasts.length > 0

  useLayoutEffect(() => {
    const stack = stackRef.current
    if (!hasToasts || !stack) return
    let frame = 0
    let find: Element | null = null
    let lastBox: StackBox = { top: null, maxHeight: null }

    // Apply placement in the same rendering update as a Find wrap, without waiting for a React commit.
    // The stack disables transitions because reduced motion still sets a nonzero duration.
    const place = () => {
      const next = measureStack(find, stack.getBoundingClientRect().top)
      if (next.top !== lastBox.top) stack.style.top = next.top === null ? '' : `${next.top}px`
      if (next.maxHeight !== lastBox.maxHeight) {
        stack.style.maxHeight = next.maxHeight === null ? '' : next.maxHeight === 0 ? '0' : `${next.maxHeight}px`
      }
      lastBox = next
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)

    // The header and visual viewport can move without Find ever changing size.
    const tick = () => {
      const nextFind = document.querySelector('[data-find-on-page-bar]')
      if (nextFind !== find) {
        if (find) observer?.unobserve(find)
        find = nextFind
        if (find) observer?.observe(find, { box: 'border-box' })
      }
      place()
      frame = requestAnimationFrame(tick)
    }
    tick()
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      stack.style.top = ''
      stack.style.maxHeight = ''
    }
  }, [hasToasts])

  // Arrival banners are announced politely; focus never moves.
  const announced = [...toasts].reverse().find((toast) => toast.onClick)?.message ?? ''

  return createPortal(
    <>
    <div aria-live="polite" className="sr-only">{announced}</div>
    {hasToasts && <div
      ref={stackRef}
      className="fixed top-[calc(var(--fluux-edge-top)+4.5rem)] end-4 z-[9999] flex flex-col gap-2 overflow-y-auto overscroll-contain pointer-events-none transition-none"
      data-toast-stack
    >
      {toasts.map((toast) => {
        const Icon = iconMap[toast.type]
        const colors = colorMap[toast.type]
        const hasAction = Boolean(toast.onClick)
        return (
          <div
            key={toast.id}
            role={hasAction ? 'button' : 'status'}
            tabIndex={hasAction ? 0 : undefined}
            onClick={hasAction ? () => { toast.onClick!(); removeToast(toast.id) } : undefined}
            onKeyDown={hasAction ? (e) => { if (e.key === 'Enter' || e.key === ' ') { toast.onClick!(); removeToast(toast.id) } } : undefined}
            className={`pointer-events-auto flex items-center gap-3 px-4 py-3
                        bg-fluux-sidebar border border-fluux-border border-s-4
                        ${colors.border}
                        rounded-lg shadow-lg animate-toast-in
                        max-w-sm min-w-[min(280px,var(--toast-available-width,280px))]
                        ${hasAction ? 'cursor-pointer' : ''}`}
          >
            {toast.roomBanner ? (
              <>
                <RoomAvatar identifier={toast.roomBanner.roomJid} name={toast.roomBanner.roomName}
                  avatarUrl={toast.roomBanner.avatarUrl} size="md" className="shrink-0" />
                <div className="text-sm text-fluux-text flex-1 min-w-0 break-words">
                  <div className="font-semibold truncate">{toast.roomBanner.kind === 'message' ? toast.roomBanner.sender : toast.roomBanner.roomName}</div>
                  <div className="line-clamp-2">
                    {toast.roomBanner.kind === 'message' && <span className="text-fluux-muted">{toast.roomBanner.roomName}: </span>}
                    {toast.roomBanner.body}
                  </div>
                </div>
              </>
            ) : (
              <>
                <Icon className={`size-5 shrink-0 ${colors.icon}`} />
                <span className={`text-sm text-fluux-text flex-1 break-words ${toast.wrap ? 'min-w-0' : 'line-clamp-3'}`}>{toast.message}</span>
              </>
            )}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); removeToast(toast.id) }}
              className="p-0.5 rounded hover:bg-fluux-hover text-fluux-muted hover:text-fluux-text shrink-0"
              aria-label={t('common.dismiss')}
            >
              <X className="size-4" />
            </button>
          </div>
        )
      })}
    </div>}
    </>,
    document.body
  )
}
