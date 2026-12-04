import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react'
import { useRestoreFocus } from '@/hooks/useRestoreFocus'
import { useModalTransition } from '@/hooks/useModalTransition'
import { useFocusTrap } from '@/hooks/useFocusTrap'
import { useModalViewport } from '@/hooks/useModalViewport'
import { useCloseOnEscape } from '@/hooks/useCloseOnEscape'

/** A panel keyboard handler that also receives the transition-aware `close`. */
type PanelKeyDown = (
  e: React.KeyboardEvent<HTMLDivElement>,
  api: { close: () => void },
) => void

/** Children may be a plain node or a render function receiving `close` (the
 *  transition-aware dismiss), for headers/buttons that need to animate out. */
type OverlayChildren = ReactNode | ((api: { close: () => void }) => ReactNode)

interface ModalOverlayProps {
  /** Dismiss the modal. Backdrop click and Escape route through the exit
   *  transition, then invoke this. */
  onClose: () => void
  /** Cancel in-flight work before the dismiss animation starts. */
  onDismissRequest?: () => void
  /** Vertical placement: 'center' (default) or 'top' (drops in from ~15vh,
   *  used by the command palette). */
  align?: 'center' | 'top'
  /** Tailwind width class for the panel, e.g. 'max-w-sm' (default). */
  width?: string
  /** Extra classes on the glass panel (max-height, flex layout, overflow…). */
  panelClassName?: string
  /** Override the panel enter animation (e.g. the command palette's drop). */
  panelInClass?: string
  /** Focus target restored when the OS window refocuses; defaults to the panel.
   *  See useRestoreFocus for the rationale. */
  focusRef?: RefObject<HTMLElement | null>
  /** Replaces opener restoration, including when a foreground modal loses its opener in this panel. */
  restoreFocus?: (opener: HTMLElement | null) => void
  /** Where focus lands when the modal opens (ignored when `focusRef` is set):
   *  - `'auto'` (default): the first focusable child, so form modals focus their
   *    input. Read-only modals whose first focusable is a content control (a
   *    link, a Show more toggle) would draw an unsolicited focus ring here.
   *  - `'panel'`: the panel container itself, so no control is ringed on open.
   *    Tab still moves into the content. Use for display-only modals. */
  initialFocus?: 'auto' | 'panel'
  /** Extra attributes for the panel element (role, aria-modal, …). onKeyDown is
   *  owned by `onPanelKeyDown` — pass that instead. */
  panelProps?: Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'onKeyDown' | 'ref'>
  /** Panel-level key handler. Receives the transition-aware `close` so a caller
   *  that owns Escape (and must stopPropagation it) can dismiss with animation.
   *  Pair with `closeOnEscape={false}` to avoid a double handler. */
  onPanelKeyDown?: PanelKeyDown
  /** Document-level Escape-to-close (default true). Set false when the caller
   *  handles Escape itself via `onPanelKeyDown`. */
  closeOnEscape?: boolean
  /** What Escape does instead of closing, for a dialog whose Escape steps back
   *  (e.g. from a sub-step to its chooser). Escape still reaches it only when this
   *  modal is on top, and it is handled even while `dismissable` is false, so a
   *  busy dialog keeps Escape from reaching the conversation behind it. */
  onEscape?: () => void
  /** Whether backdrop-click and Escape may dismiss the modal (default true).
   *  Pass `false` while a blocking operation runs (e.g. a key deletion in
   *  flight) so the user can't dismiss mid-flow. */
  dismissable?: boolean
  children: OverlayChildren
}

const ALIGN_CLASS = {
  center: 'items-center',
  top: 'items-start pt-[calc((100vh-var(--fluux-window-titlebar-height))*0.15)]',
} as const

/**
 * The single source of truth for the app's frosted-glass modal chrome:
 *
 * - the `.modal-scrim` backdrop (frost + scrim), rendered as a SIBLING layer so
 *   the panel escapes its backdrop root,
 * - the click-to-dismiss layer,
 * - the `.fluux-glass` panel (translucent surface + blur + overlay shadow +
 *   hairline border),
 *
 * plus the shared enter/exit transition, focus restoration across OS window
 * refocus, and Escape-to-close. EVERY modal must render through this component
 * so the glass treatment can never drift per-call-site again — `modalGlass.test`
 * asserts the `.modal-scrim`/`.fluux-glass` literals live nowhere else.
 *
 * Compose the modal's header/body/footer as children. {@link ModalShell} layers
 * the standard titled header (with a close button) on top of this; bespoke
 * dialogs (verify-peer, key-picker, …) pass their own content directly.
 */
export function ModalOverlay({
  onClose,
  onDismissRequest,
  align = 'center',
  width = 'max-w-sm',
  panelClassName,
  panelInClass,
  focusRef,
  restoreFocus,
  initialFocus = 'auto',
  panelProps,
  onPanelKeyDown,
  closeOnEscape = true,
  onEscape,
  dismissable = true,
  children,
}: ModalOverlayProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  /** The overlay root — used to tell whether this modal is the topmost one. */
  const rootRef = useRef<HTMLDivElement>(null)
  useModalViewport(rootRef, panelRef)
  const { panelClass, scrimClass, requestClose } = useModalTransition(
    panelInClass ? { panelInClass } : undefined,
  )
  // Set in the same step that returns focus to the opener: the fading panel then no
  // longer takes focus or screen-reader attention from the app.
  const [released, setReleased] = useState(false)
  // Trap Tab inside the panel; restore the opener by default, or let the custom callback decide.
  // `focusRef` wins; otherwise `initialFocus='panel'` lands on the container so a
  // display-only modal never rings a content control on open.
  const returnFocus = useFocusTrap(panelRef, {
    initialFocusRef: focusRef ?? (initialFocus === 'panel' ? panelRef : undefined),
    restoreFocus,
  })
  // The transition-aware dismiss. Always closes when invoked (e.g. an explicit
  // Cancel / X button via the children render-prop) — `dismissable` gates only
  // the implicit backdrop-click and Escape affordances below, not this.
  // Focus returns now, not when the exit timer unmounts the panel: that timer can
  // fire seconds late. Escape stays registered so a second press during the fade is
  // still consumed here instead of reaching the conversation's own Escape handling.
  const close = useCallback(() => {
    onDismissRequest?.()
    if (returnFocus()) setReleased(true)
    requestClose(onClose)
  }, [requestClose, onClose, onDismissRequest, returnFocus])
  // Keep keyboard focus inside the modal across OS window blur/refocus, until the
  // dismissal hands focus back to the opener.
  useRestoreFocus(panelRef, focusRef, !released)

  useCloseOnEscape(onEscape ?? close, closeOnEscape && (dismissable || !!onEscape), rootRef)

  // Once focus is back on the opener, a repeated Escape would reach its handlers and
  // the app's shortcuts behind the fading panel, including for a panel that handles
  // Escape itself. Capture on window runs before all of those.
  useLayoutEffect(() => {
    if (!released) return
    const swallow = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const modals = document.querySelectorAll('[data-modal="true"]')
      if (modals[modals.length - 1] !== rootRef.current) return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', swallow, true)
    return () => window.removeEventListener('keydown', swallow, true)
  }, [released])

  return (
    <div
      ref={rootRef}
      data-modal="true"
      // The overlay keeps swallowing clicks until it unmounts, or one on the opener
      // would be lost to the close still in progress; none may take focus back.
      onMouseDown={released ? (e) => e.preventDefault() : undefined}
      className={`fixed-below-titlebar flex ${ALIGN_CLASS[align]} justify-center z-50`}
    >
      {/* The scrim is a SIBLING of the panel, never its ancestor. An element
          with backdrop-filter forms a Backdrop Root, and a panel nested inside
          one has its own backdrop-filter silently discarded — the frost simply
          never paints. Keeping layout on the wrapper and frost on this layer is
          what lets the panel's blur sample the real app. The scrim also owns the
          fade now, so its transient opacity < 1 cannot form a backdrop root over
          the panel either. Guarded by ModalOverlay.backdroproot.test.tsx. */}
      <div aria-hidden="true" className={`absolute inset-0 modal-scrim ${scrimClass}`}>
        <div className="modal-scrim-aurora" />
      </div>
      <button
        type="button"
        aria-hidden="true"
        tabIndex={-1}
        disabled={!dismissable}
        onClick={close}
        className="absolute inset-0 cursor-default"
      />
      <div
        ref={panelRef}
        {...panelProps}
        inert={released || undefined}
        onKeyDown={onPanelKeyDown ? (e) => onPanelKeyDown(e, { close }) : undefined}
        // `no-focus-ring` opts the panel out of the global `.user-interacted
        // *:focus` outline. The panel is a tabindex=-1 focus TARGET, not an
        // interactive control: `initialFocus='panel'` and useRestoreFocus (after
        // an OS window blur→refocus) both land focus here, and a 2px ring around
        // the whole dialog communicates nothing — the scrim and the elevated
        // glass surface already say where you are. Children keep their rings:
        // the selector excludes only the element carrying the class.
        className={`relative z-10 fluux-glass no-focus-ring rounded-lg w-full ${width} mx-4 ${panelClass} ${panelClassName ?? ''}`}
      >
        {typeof children === 'function' ? children({ close }) : children}
      </div>
    </div>
  )
}
