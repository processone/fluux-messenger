/**
 * useMessageListScroll - Message-list scroll lifecycle orchestration
 *
 * DESIGN PRINCIPLES:
 * 1. Production scroll state lives in REFS, not React state (prevents render loops)
 * 2. PositioningController owns every live-list positioning generation. Directional window-load
 *    eligibility/lifetime lives in a value-only coordinator; browser writes stay imperative in
 *    leased browser adapters
 * 3. Only FAB visibility uses React state (it needs to trigger UI updates)
 * 4. The controller owns generations and migrated-position arbitration, not React state or geometry
 *
 * Entry, follow-live, and reading-position preservation follow
 * docs/2026-07-23-scroll-positioning-contract.md.
 */

import type { MessageRowRef } from '@fluux/sdk'
import { useRef, useEffect, useLayoutEffect, useState, useCallback, type RefObject } from 'react'
import { AT_BOTTOM_THRESHOLD, type ScrollAnchor } from '@/utils/scrollStateManager'
import { platform } from '@/platform'
import { getComposedActiveElement } from '@/hooks/composedFocus'
import type { ControllerFrameLoopRegistration } from './controllerFrameLoop'
import { readUserScrollInput, useScrollContainerBinding } from './useScrollContainerBinding'
import { noteScrollOverlap, noteScrollWrite, noteScrolled } from './scrollGestureTelemetry'
import { useViewportResizeReconciliation } from './useViewportResizeReconciliation'
import { useAmbientAnchorPreservation } from './useAmbientAnchorPreservation'
import { useMediaGrowthPreservation } from './useMediaGrowthPreservation'
import { useDirectionalHistoryLoads } from './useDirectionalHistoryLoads'
import {
  arbitrateEntry,
  shouldSupersedeWithLateSyncedLiveEdge,
} from './entryArbitration'
import {
  decideMarkerClear,
  isMarkerAboveViewport,
  planScrollEvent,
  planDirectionalInput,
} from './scrollEventDecisions'
import { findBottomAnchor, readViewport, readViewportForMovement, readViewportGeometry } from './bottomAnchor'
import { createPinLoopClaim, type PinLoopClaim } from './pinLoopClaim'
import { decideRowGrowth } from './rowGrowthDecision'
import { decideMdsSettle } from './mdsSettleDecision'
import { decideTypingIndicator } from './typingIndicatorDecision'
import { shouldShowScrollToBottomFab } from './fabVisibility'
import type { MessageVirtualizer } from './messageVirtualizer'
import { notifyUserInput } from '@/utils/renderLoopDetector'
import { refreshDatePillsCoveredByFind } from './datePillFocus'
import { ViewportSession, type ViewportGeometry } from './viewportSession'
import { ScrollPersistenceAdapter } from './scrollPersistenceAdapter'
import {
  DirectionalHistoryWindowCoordinator,
  type DirectionalHistoryRequestFacts,
} from './directionalHistoryWindowCoordinator'
import { TARGET_HIGHLIGHT_MS } from './explicitTargetBrowserAdapter'
import { decideOnNewMessage } from './newMessageDecision'
import { createArrivalBaseline } from './arrivalBaseline'
import { useScrollExecutors } from './useScrollExecutors'
import { PositioningController, type UserScrollInput } from './positioningController'
import {
  deriveAtLiveEdge,
  deriveEntryPositionFacts,
  deriveLiveEdgeNavigationFacts,
  deriveReachabilityForDesired,
  readScrollGeometry,
} from './scrollPositionFacts'
import {
  messageFraction,
  pixelOffset,
  type DesiredPosition,
  type ExplicitTargetRequest,
  type ReachabilityFacts,
} from './scrollPositionModel'
import { runScrollShadowSafely } from './scrollPositionShadow'
import { findMessageTargetElement } from './messageTargetElement'
import { findMessageRowElement, findMessageRowByKey, captureMessageRowOccurrence, messageTargetRowId, readMessageRowId } from './messageRowIdentity'
import { VirtualRowGrowthBatcher } from './virtualRowGrowth'
import { layoutEvents, passiveEvents, planCommit, type CommitEvent, type CommitFacts } from './commitPlan'

// ============================================================================
// DEBUG
// ============================================================================

// Off by default. Toggle at runtime from the devtools console without a rebuild:
//   __fluuxScrollDebug(true)   → start logging
//   __fluuxScrollDebug(false)  → stop
// Or persist across reloads with: localStorage.setItem('fluux:scroll-debug', '1')
let DEBUG = (() => {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage?.getItem('fluux:scroll-debug') === '1'
  } catch {
    return false
  }
})()

if (typeof window !== 'undefined') {
  ;(window as Window & { __fluuxScrollDebug?: (on?: boolean) => void }).__fluuxScrollDebug = (
    on = true
  ) => {
    DEBUG = on
    // Shared flag so sibling modules (scrollStateManager) log in the same trace.
    ;(window as Window & { __fluuxScrollDebugOn?: boolean }).__fluuxScrollDebugOn = on
    console.warn(`[Scroll] debug ${on ? 'ENABLED' : 'disabled'}`)
  }
  // SEPARATE toggle for the high-volume per-row `[Estimate]` trace, so the scroll-decision trace
  // above stays readable. Enable only when auditing estimate accuracy.
  ;(window as Window & { __fluuxEstimateDebug?: (on?: boolean) => void }).__fluuxEstimateDebug = (
    on = true
  ) => {
    ;(window as Window & { __fluuxEstimateDebugOn?: boolean }).__fluuxEstimateDebugOn = on
    console.warn(`[Estimate] debug ${on ? 'ENABLED' : 'disabled'}`)
  }
}

function debugLog(action: string, data?: Record<string, unknown>) {
  if (DEBUG) {
    console.warn(`[Scroll] ${action}`, data ?? '')
  }
}

// ============================================================================
// CONSTANTS
// ============================================================================

const LOAD_NEWER_THRESHOLD = 4 // px from the resident-window bottom to auto-load newer (slid-up windows)

/**
 * Freeze a callback's identity while always invoking its latest version.
 *
 * Positioning callbacks close over `messageCount`, `firstMessageId`, and window state through their
 * executors, so their identity changes on every append. That is harmless for a direct call, but two
 * of them are published: `requestMessageTarget` is a context value read by EVERY message row,
 * `requestMessageTarget`/`scrollToBottom` feed the active-list registration, and the top/bottom
 * callbacks feed global keyboard listeners. An unstable identity there re-renders mounted rows or
 * rebinds listeners on each append. Forwarding through a ref keeps behaviour identical (the newest
 * implementation still runs) while the published identity stays constant.
 */
function useStableCallback<Args extends unknown[], Result = void>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(callback)
  latest.current = callback
  return useCallback((...args: Args) => latest.current(...args), [])
}

/** What the positioning controller answers about a directional load's restore request. */
function directionalRequestFacts(
  controllerRef: { readonly current: PositioningController | null | undefined },
  conversationId: string,
): DirectionalHistoryRequestFacts {
  return {
    pending: (generation) =>
      controllerRef.current?.isDirectionalHistoryPending(conversationId, generation) ?? false,
    readingHeld: (generation) =>
      controllerRef.current?.holdsDirectionalReading(conversationId, generation) ?? false,
  }
}

// ============================================================================
// ANCHOR HELPERS (content-stable scroll restoration)
// ============================================================================


// ============================================================================
// TYPES
// ============================================================================

export interface UseMessageListScrollOptions {
  conversationId: string
  messageCount: number
  interiorPlacementVersion?: number
  firstMessageId: string | undefined
  /**
   * Where the row a handle names sits in this render's resident window, or -1 once it left it,
   * resolved alias-aware (`findResidentRowIndex`): a handle taken before an archive id renamed the
   * row still finds it. Ambient insertion handling uses it to tell rows landing above the former
   * first row (a load-older batch, which at the resident bound also evicts the newest rows) from a
   * live-edge arrival that evicted that row.
   */
  residentRowIndex?: (rowId: string) => number
  firstNewMessageId?: string  // Row handle of the first unread message (for new message marker)
  /** Row handle of the furthest read message, including XEP-0490 sync. */
  readPointerId?: string
  syncedAnchor?: { conversationId: string; messageId: string }
  targetMessageId?: string | MessageRowRef | null  // ID of a message to scroll to (e.g., from activity log click)
  onTargetMessageConsumed?: () => void  // Called after scrolling to target message
  clearFirstNewMessageId?: () => void  // Called when user scrolls past the new message marker
  /** Load the next-older history slice. Any returned promise is treated as the load's lifetime:
   *  it bounds how long the directional-history snapshot may claim the next window shift. */
  onScrollToTop?: () => unknown
  /**
   * Hydrate the resident message window with the cache slice CONTAINING a specific message.
   * Called by the restore path when a saved content anchor (or a navigation target) is older than
   * the latest-N slice loaded on activation, so it isn't in the loaded set and the anchor restore
   * can't resolve it. The resulting message-count growth re-runs the restore via the retry effect.
   * Returns a promise that resolves once the slice has merged (or with an empty slice when the
   * anchor isn't in the cache).
   */
  onLoadAround?: (anchorRow: MessageRowRef, signal?: AbortSignal) => Promise<unknown> | void
  isLoadingOlder?: boolean
  /** Sliding window: load the next-newer cache slice when the reader scrolls back down to the
   *  bottom of a slid-up window (mirror of onScrollToTop for the newer direction). Fired only
   *  when windowAtLiveEdge is false. Its returned promise bounds the snapshot the same way. */
  onLoadNewer?: () => unknown
  isLoadingNewer?: boolean
  /** Sliding window: whether the resident window includes the newest message. `false` = slid up,
   *  which enables the load-newer trigger (the resident bottom is NOT the live edge). Absent/true
   *  ⇒ at the live edge — unchanged behavior. */
  windowAtLiveEdge?: boolean
  isHistoryComplete?: boolean
  /** Signature of every IN-PLACE row-height change across the resident window — a reaction, a
   *  link-preview or attachment fastening, a correction, a retraction (see rowGrowthSignature.ts).
   *  Any of them grows/shrinks a row that is already rendered; this drives an instant bottom re-pin
   *  while the reader is sticked to the bottom, so the growth is absorbed above (previous messages
   *  scroll up) instead of shoving the newest message down. */
  rowGrowthSignature: string
  /** Whether the in-flow typing-indicator band below the scrollport is currently shown. Its 0→true
   *  edge shrinks the scrollport and drives the same instant bottom re-pin as a reaction growing a
   *  row, gated on live geometry (see the typing effect) so it never fires for a reader scrolled up
   *  into history — the #918 "fight" was a stale isAtBottomRef latch. */
  hasTypingIndicator?: boolean
  typingBandRef?: RefObject<HTMLElement | null>
  /** Whether the newest message is the local user's own (outgoing). When a NEW such message
   *  appears we scroll to the bottom regardless of position — you always want to see what you
   *  just sent — whereas an incoming message only auto-follows when already near the bottom. */
  lastMessageIsOutgoing?: boolean
  /** Id of the newest message. A send can REPLACE the last row in place (optimistic →
   *  reconciled) without growing messageCount, so "did the bottom change?" must key off this
   *  id, not just the count — otherwise a just-sent message fails to stick to the bottom. */
  lastMessageId?: string
  /** A room handle can name several occurrences; clearance must retain the visible one. */
  lastMessageRowKey?: string
  /** When true, disables all auto-scroll behaviors (conversation switch scroll,
   *  ResizeObserver auto-scroll, new message scroll-to-bottom, target message scroll).
   *  Used by read-only preview views (search context, activity context) that manage
   *  their own scroll positioning. */
  staticMode?: boolean
  /** When present (virtualization flag ON), scroll math uses this interface instead
   *  of reading the DOM directly — so it works for unmounted rows. Absent → unchanged
   *  DOM-based behavior. */
  virtualizer?: MessageVirtualizer
  /**
   * Reports admitted live-edge measurements from `setMeasuredAtBottom`, and revokes old
   * follow-edge evidence with false when an interaction starts. Measurements use a
   * `scrollHeight - scrollTop - clientHeight`
   * comparison against `AT_BOTTOM_THRESHOLD`, taken after the scroll write it describes has
   * landed.
   *
   * The decided transitions — `assumeAtBottom`, `assumeAwayFromBottom`, `assumeEntryPosition` —
   * report nothing. The interaction revocation is deliberately conservative, not a geometry claim.
   * A deliberate scroll-to-bottom and the entry arbitration's branch both move
   * the window before any geometry has been read, and feeding those to the SDK would claim the
   * reader saw something. Evidence stays unknown until it has been measured.
   */
  onLiveEdgeMeasured?: (atEdge: boolean) => void
  onInteractionEnd?: () => void
}

export interface UseMessageListScrollResult {
  onTypingBandLayout: (visible: boolean) => void
  beginInteractionHold: (rowId: string, control?: HTMLElement) => boolean
  activateInteractionQuickReaction: (rowId: string, emoji: string) => void
  releaseInteractionHold: (resume: boolean) => void
  setInteractionMenuOpen: (open: boolean) => void
  interactionMenuOpen: boolean
  observeKeyboardNavigation: (conversationId: string) => void
  /** The list-owned at-bottom flag, read on demand. The flag itself never leaves the hook. */
  isAtBottom: () => boolean
  /** Latest in the last observed viewport, including catch-up owned by the bottom pin. */
  isFollowingLatest: () => boolean
  /** A keyboard selection moves the view: the reader is no longer at the live edge. */
  assumeAwayFromBottomForKeyboard: () => void
  reassertUnreadMarker: () => void
  setScrollContainerRef: (element: HTMLDivElement | null) => void
  contentWrapperRef: React.RefCallback<HTMLDivElement>
  commitVirtualizerLayout: (commit: () => void) => void
  handleScroll: (e: React.UIEvent<HTMLDivElement>) => void
  handleWheel: (e: React.WheelEvent<HTMLDivElement>) => void
  handleLoadEarlier: () => void
  handleMediaLoad: () => void
  /** Correct plain row displacement from layout/resize callbacks before paint. */
  handleRowLayoutChange: () => void
  /** Reconcile a positive, virtualizer-reported row-height delta against live scroll geometry. */
  handleVirtualRowMeasuredGrowth: (conversationId: string, heightDelta: number) => void
  scrollToBottom: () => void
  /** Claims the live edge for a coming height change; the returned commit re-pins unless newer input took over */
  holdLiveEdgePin: () => () => void
  scrollToTop: () => void
  /** Submit a reply/poll/find target to the generation-aware positioning controller. */
  requestMessageTarget: (messageReference: string | MessageRowRef) => void
  showScrollToBottom: boolean
  /** Whether the first-new-message divider is currently scrolled above the viewport. Drives the
   *  jump-to-last-read pill. */
  markerAboveViewport: boolean
  /** Id of the bottom-most message whose top is within the viewport (the row peeking in at the
   *  bottom edge), or null before the first scroll (or during programmatic positioning — see the
   *  handleScroll gate). Ambient layout preservation uses it to keep the reader's anchor stable
   *  across insertions and divider mutations. */
  bottomVisibleMessageId: string | null
  /** Scroll to (and re-assert toward) the first-new-message marker. Used by the jump-to-last-read
   *  pill's click handler; also the routine the conversation-switch entry effect uses. No-op when
   *  there is no current marker. */
  scrollToMarker: () => void
/** When the reader last scrolled this conversation themselves, 0 if never. */
  lastUserInputAt: () => number
}

interface LiveValues {
  conversationId: string
  messageCount: number
  lastMessageId: string | undefined
  windowAtLiveEdge: boolean
  window: { messageCount: number; firstMessageId: string | undefined; windowAtLiveEdge: boolean | undefined }
  virtualizer: MessageVirtualizer | undefined
  onLoadAround: UseMessageListScrollOptions['onLoadAround']
  targetMessageId: string | null | undefined
  onTargetMessageConsumed: (() => void) | undefined
  isLoadingOlder: boolean | undefined
  onLiveEdgeMeasured: ((atEdge: boolean) => void) | undefined
  onInteractionEnd: (() => void) | undefined
  shadowReachability: (desired: DesiredPosition) => ReachabilityFacts
  writeObserver: Parameters<NonNullable<MessageVirtualizer['setScrollWriteObserver']>>[0]
  reconcileLiveEdge: (trigger: string, rearmEligibleFromGeometry: boolean) => boolean
  flushMeasuredRowGrowth: (conversationId: string, heightDelta: number) => void
}

interface Engine {
  session: ViewportSession
  persistence: ScrollPersistenceAdapter
  directional: DirectionalHistoryWindowCoordinator
  arrival: ReturnType<typeof createArrivalBaseline>
  pinClaim: PinLoopClaim
  rowGrowthBatcher: VirtualRowGrowthBatcher
  overflowAnchors: WeakMap<HTMLDivElement, string>
}

interface Flow {
  readingWidthAnchor: { conversationId: string; width: number; anchor: ScrollAnchor | null } | null
  interactionSpace: { conversationId: string; scroller: HTMLElement; padding: string } | null
  prevConversation: string | null
  hasInitialized: boolean
  pendingSyncedLiveEdge: { conversationId: string; savedReadPositionId: string | undefined } | null
  previousReadPosition: string | undefined
  unmountToken: object | null
  storeTargetRequest: ExplicitTargetRequest | null
  userHasScrolledSinceMarker: boolean
  /** The previous commit's facts, null before the first commit and after a StrictMode replay. */
  previousFacts: CommitFacts | null
  /** Passive events the layout effect planned for the commit that is settling. */
  passiveEvents: CommitEvent[]
}

// ============================================================================
// HOOK
// ============================================================================

export function useMessageListScroll({
  conversationId,
  messageCount,
  interiorPlacementVersion = 0,
  firstMessageId,
  residentRowIndex,
  firstNewMessageId,
  readPointerId,
  syncedAnchor,
  clearFirstNewMessageId,
  targetMessageId: targetMessageReference,
  onTargetMessageConsumed,
  onScrollToTop,
  onLoadAround,
  isLoadingOlder,
  onLoadNewer,
  isLoadingNewer,
  windowAtLiveEdge,
  isHistoryComplete,
  rowGrowthSignature,
  hasTypingIndicator,
  typingBandRef,
  lastMessageIsOutgoing = false,
  lastMessageId,
  lastMessageRowKey,
  staticMode = false,
  virtualizer,
  onLiveEdgeMeasured,
  onInteractionEnd,
}: UseMessageListScrollOptions): UseMessageListScrollResult {
  const targetMessageId = targetMessageReference == null ? targetMessageReference : messageTargetRowId(targetMessageReference)

  // ==========================================================================
  // STATE HOLDERS - All scroll state lives here, NOT in React state
  // ==========================================================================
  //
  // Four ref-shaped handles are passed to the extracted hooks and keep their own refs (scroller,
  // at-bottom latch, re-assert loop, controller). Everything else sits in three holders, each with
  // one reason to exist:
  //  - `live`: the newest props and callbacks, assigned in the render body so a callback running
  //    outside the render that made it (a frame, a microtask, the controller) never reads a stale one.
  //  - `engine`: the objects created once for the life of the list (viewport memory, persistence,
  //    directional window, arrival baseline, pin claim, growth batcher).
  //  - `flow`: the scalars the commit events hand to one another (entry bookkeeping, pending synced
  //    read, store target request, previous commit's facts).
  const liveRef = useRef<LiveValues | null>(null)
  const live = (liveRef.current ??= {
    conversationId,
    messageCount,
    lastMessageId,
    windowAtLiveEdge: windowAtLiveEdge !== false,
    window: { messageCount, firstMessageId, windowAtLiveEdge },
    virtualizer,
    onLoadAround,
    targetMessageId,
    onTargetMessageConsumed,
    isLoadingOlder,
    onLiveEdgeMeasured,
    onInteractionEnd,
    shadowReachability: () => ({ kind: 'empty-window' }),
    writeObserver: undefined,
    reconcileLiveEdge: () => false,
    flushMeasuredRowGrowth: () => {},
  })
  // Synchronous with the render, before any effect: a layout effect must see THIS render's
  // virtualizer (updated indexById after a prepend), not latestRef's, which updates after paint.
  live.conversationId = conversationId
  live.messageCount = messageCount
  live.lastMessageId = lastMessageId
  live.windowAtLiveEdge = windowAtLiveEdge !== false
  // The resident window as it is NOW, for reachability probes that run outside the render that
  // created them: an executor stored by the controller and consulted a frame later must not describe
  // the window it was born in.
  live.window = { messageCount, firstMessageId, windowAtLiveEdge }
  live.virtualizer = virtualizer
  live.onLoadAround = onLoadAround
  live.targetMessageId = targetMessageId
  live.onTargetMessageConsumed = onTargetMessageConsumed
  live.isLoadingOlder = isLoadingOlder
  live.onLiveEdgeMeasured = onLiveEdgeMeasured
  live.onInteractionEnd = onInteractionEnd

  const engineRef = useRef<Engine | null>(null)
  const engine = (engineRef.current ??= {
    session: new ViewportSession(conversationId, platform().scrollInputAlwaysObserved),
    persistence: new ScrollPersistenceAdapter(),
    directional: new DirectionalHistoryWindowCoordinator(),
    // What an arrival is measured against; see the module for why it is not "the previous commit".
    arrival: createArrivalBaseline(lastMessageId, windowAtLiveEdge !== false),
    // Whether a pin-bottom re-assert loop is in flight. The row-growth re-pin defers to an active loop
    // (it re-checks scrollHeight every frame and picks the change up itself) instead of restarting it
    // - the restart's synchronous forced layout + repaint is the WebKitGTK hot path. The leased frame
    // lifecycle releases this claim on every terminal path. See pinLoopClaim.ts.
    pinClaim: createPinLoopClaim(),
    rowGrowthBatcher: new VirtualRowGrowthBatcher((measuredConversationId, measuredGrowth) => {
      live.flushMeasuredRowGrowth(measuredConversationId, measuredGrowth)
    }),
    overflowAnchors: new WeakMap<HTMLDivElement, string>(),
  })

  const flowRef = useRef<Flow | null>(null)
  const flow = (flowRef.current ??= {
    // The reading point a column-width change preserves. It must describe the rows as they are on
    // screen right before the rewrap, so it is refreshed by every same-width layout change: scroll
    // events, and the measurement flush for rows that resize under the viewport without scrolling.
    readingWidthAnchor: null,
    interactionSpace: null,
    prevConversation: null,
    hasInitialized: false,
    pendingSyncedLiveEdge: null,
    previousReadPosition: readPointerId,
    // React StrictMode replays layout-effect cleanup/setup without unmounting the DOM. Controller
    // deactivation waits one microtask and is cancelled if setup replays; a real unmount still aborts.
    unmountToken: null,
    storeTargetRequest: null,
    userHasScrolledSinceMarker: false,
    previousFacts: null,
    passiveEvents: [],
  })

  // ==========================================================================
  // REFS - All scroll state lives here, NOT in React state
  // ==========================================================================

  // The content wrapper, its ResizeObserver, the correction frame and their diagnostic monitors are
  // owned by useScrollContainerBinding; only the scroller itself is read across this hook.
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  // In-flight controller-owned scroll re-assert loop (rAF id + idempotent terminal cleanup). Starting any loop
  // supersedes whatever is in flight so bottom, message, restore, media, and history targets cannot
  // fight over scrollTop. Single-flight: latest accepted generation wins with a fresh budget.
  // Owned here rather than in useScrollExecutors because the scroll handler reads it to tell a
  // controller-owned scroll from genuine user input.
  const reassertLoopRef = useRef<ControllerFrameLoopRegistration | null>(null)
  // Whether a pin-bottom re-assert loop is in flight. The row-growth re-pin defers to an active loop
  // (it re-checks scrollHeight every frame and picks the change up itself) instead of restarting it
  // — the restart's synchronous forced layout + repaint is the WebKitGTK hot path. The leased frame
  // lifecycle releases this claim on every terminal path; its deadline remains browser/scheduler
  // defense in depth. See pinLoopClaim.ts.
  const pinBottomClaim = () => engine.pinClaim
  // The reading point a column-width change preserves. It must describe the rows as they are on
  // screen right before the rewrap, so it is refreshed by every same-width layout change: scroll
  // events, and the measurement flush for rows that resize under the viewport without scrolling.
  // A capture at a different width carries rewrapped geometry, not the pre-resize reading point.
  const rememberReadingWidthAnchor = (id: string, scroller: HTMLElement, anchor: ScrollAnchor | null) => {
    const captured = flow.readingWidthAnchor
    if (captured && captured.conversationId === id && captured.width !== scroller.clientWidth) return
    flow.readingWidthAnchor = { conversationId: id, width: scroller.clientWidth, anchor }
  }

  // Track scroll position - always create internal ref to follow rules of hooks
  // A static preview starts away from the bottom (it never auto-follows); a live list starts at it.
  const isAtBottomRef = useRef(!staticMode)

  // Latest `onLiveEdgeMeasured` callback, read imperatively
  // by `setMeasuredAtBottom` below (never closed over directly, so a caller passing a
  // fresh inline function each render still reaches the CURRENT one).
  const restoreInteractionSpace = useCallback(() => {
    const saved = flow.interactionSpace
    if (saved) {
      const top = saved.scroller.scrollTop
      saved.scroller.style.paddingBottom = saved.padding
      // Removing reserved range can clamp scrollTop; that is our layout write, not user input.
      if (saved.scroller.isConnected && saved.scroller.scrollTop !== top) {
        const session = engine.session
        session?.recordProgrammaticWrite(saved.conversationId, Date.now(),
          readViewportGeometry(saved.scroller, session.observedRowIdFor(saved.conversationId)))
      }
    }
    flow.interactionSpace = null
  }, [])

  // Where the window sits relative to the live edge is written two ways, and they must not be
  // confused. `setMeasuredAtBottom` carries a REAL geometry read — the caller has just compared
  // `scrollHeight - scrollTop - clientHeight` (or the virtualizer's equivalent distance) against
  // `AT_BOTTOM_THRESHOLD`. Readings admitted under the positioning contract feed the SDK's
  // viewport-evidence channel and read pointer. That pointer only moves forward, so evidence
  // taken from anything other than a measurement cannot be taken back.
  //
  // `assumeAtBottom` / `assumeAwayFromBottom` carry a DECISION instead: entry arbitration, a
  // deliberate scroll-to-bottom, a jump aiming elsewhere. They move the same state and report
  // nothing.
  const setMeasuredAtBottom = useCallback((atEdge: boolean) => {
    if (atEdge && positioningControllerRef.current?.hasInteractionHold()) atEdge = false
    if (atEdge && positioningControllerRef.current?.hasUnreadMarkerHold(live.conversationId)) {
      isAtBottomRef.current = false
      return
    }
    isAtBottomRef.current = atEdge
    engine.session.recordMeasuredLiveEdge(
      live.conversationId,
      atEdge,
    )
    live.onLiveEdgeMeasured?.(atEdge)
  }, [isAtBottomRef])

  /**
   * The rows changed, but nobody sent anything: entering a conversation, or a saved position
   * reloading the rows under the reader. Measure the next arrival from here, so the change this
   * commit carries is not mistaken for a message landing at the bottom.
   */
  const rebaseArrivalBaseline = useCallback(() => {
    engine.arrival.rebase({
      count: live.messageCount,
      lastMessageId: live.lastMessageId,
      windowAtLiveEdge: live.windowAtLiveEdge,
    })
  }, [])

  /**
   * Older history landed ABOVE the reader. The count grew and the bottom row did not move, so
   * only the count is re-based — widening this to the bottom row would swallow a message that
   * genuinely arrived while the prepend was landing.
   */
  const rebaseArrivalCountAfterPrepend = useCallback(() => {
    engine.arrival.rebaseCountOnly(live.messageCount)
  }, [])

  const assumeAtBottom = useCallback(() => { isAtBottomRef.current = true }, [isAtBottomRef])
  const assumeAwayFromBottom = useCallback(() => { isAtBottomRef.current = false }, [isAtBottomRef])
  /** Entry decides both ways from one arbitration; the branch, not a measurement, is the source. */
  const assumeEntryPosition = useCallback((atBottom: boolean) => { isAtBottomRef.current = atBottom }, [isAtBottomRef])

  // Virtualizer ref updated synchronously in the render body (before any effects).
  // This ensures useLayoutEffect sees the CURRENT render's virtualizer (with updated
  // indexById after prepend), not the stale one from latestRef (which is updated in
  // useEffect = after paint, too late for the prepend restore useLayoutEffect).
  // Saved-position entry runs in a layout effect, before latestRef's passive update. Keep the
  // loader synchronous with the render so a conversation switch cannot invoke the room we left.
  // Explicit-target completion may run after the render that submitted it. Keep the current target
  // and callback synchronous so a stale generation can never clear a newer search/activity target.

  // Latest MAM-loading state (forward catch-up on entry, or backward "load older" pagination) for
  // the active conversation, read imperatively inside the live-edge executor —
  // see the repaint-suppression note in LiveEdgeBrowserAdapter. Updated synchronously in the render
  // body (same pattern as virtualizerRef) so it is never stale when the pin loop reads it mid-run.

  // Track conversation
  // What an arrival is measured against; see the module for why it is not "the previous commit".
  const rememberReadPosition = () => {
    flow.previousReadPosition = readPointerId
  }
  // React StrictMode replays layout-effect cleanup/setup without unmounting the DOM. Defer controller
  // deactivation by one microtask and cancel it if setup replays, while real unmount still aborts.
  // Generation-aware semantic controller. All live-conversation positioning slices, including
  // directional history, are authoritative. Pixel writes stay in leased imperative executors;
  // directional-history, saved-position, unread-marker, and explicit-target mechanics live behind
  // their browser adapters. The module-private generation allocator survives StrictMode remounts.
  const setMessageTargetOwnership = (owned: boolean) => {
    engine.session.consumeLayoutAdjustment(live.conversationId)
    const scroller = scrollerRef.current
    if (scroller && !latestRef.current.staticMode) scroller.style.overflowAnchor = 'none'
    live.virtualizer?.setAutomaticScrollAdjustmentEnabled?.(!owned)
    const desired = positioningControllerRef.current?.snapshot().active?.request.desired
    const targetId = owned && (desired?.kind === 'message' || desired?.kind === 'anchor') ? desired.messageId : null
    const target = scroller && targetId ? findMessageTargetElement(scroller, targetId) : null
    live.virtualizer?.retainMessage?.((target ? readMessageRowId(target) : targetId) ?? null)
  }
  const positioningControllerRef = useRef<PositioningController | null | undefined>(undefined)
  if (positioningControllerRef.current === undefined) {
    positioningControllerRef.current = runScrollShadowSafely({
      event: 'controller-create',
      conversationId,
      fallback: null,
      observe: () => new PositioningController(
        setMessageTargetOwnership,
        id => { cancelMediaBatch(); observeViewportGeometry(id, undefined, true) },
        id => {
          if (live.conversationId === id) live.virtualizer?.cancelPendingScroll?.()
        },
        () => {
          live.onInteractionEnd?.()
          restoreInteractionSpace()
        },
      ),
    })
  }
  const rebaseViewportAfterResize = (
    id: string,
    scroller: HTMLElement,
    previous: ViewportGeometry | null | undefined,
    geometry: ViewportGeometry,
    userDelta: number,
  ) => {
    const session = engine.session
    if (!session || !previous || previous.client === geometry.client || userDelta !== 0) return
    const top = Math.max(0, Math.min(
      geometry.top + session.layoutAdjustmentFor(id), geometry.height - geometry.client,
    ))
    const anchor = findBottomAnchor(scroller, geometry.client + top - geometry.top)
    session.rebaseViewport(id, { ...readViewportGeometry(scroller, anchor?.messageId), top }, anchor)
    rebaseMediaBatchAnchor(anchor)
    if (anchor && positioningControllerRef.current?.rebaseMediaPreservation(id, {
      kind: 'anchor',
      messageId: anchor.messageId,
      placement: { kind: 'bottom-fraction', fraction: messageFraction(anchor.fraction) },
    })) live.virtualizer?.cancelPendingScroll?.()
  }
  // Accepting a new message jump, return-to-latest or Home retires the old input, but its released
  // fling can still move the DOM before the held write runs, or while the navigation first loads
  // newer messages, the slice around its target or visits the unread divider. Attribute only that
  // known tail to the current navigation; a new contact, input packet, settled target, follow-live
  // re-pin, or missing gesture state retains the reader veto.
  const navigationOwnsFling = (id: string): boolean => {
    return positioningControllerRef.current?.hasPendingNavigation(id) === true &&
      live.virtualizer?.hasPendingFling?.() === true
  }
  const observeViewportGeometry = (id: string, input?: UserScrollInput, resetInput = false) => {
    const scroller = scrollerRef.current
    const session = engine.session
    if (!scroller || !session) return null
    const previous = session.snapshotFor(id)?.geometry
    const { geometry, bottomAnchor } = readViewportForMovement(
      scroller, session.observedRowIdFor(id), session.observedTopFor(id),
    )
    const ownsFling = !input && navigationOwnsFling(id)
    const movement = session.observeGeometry(id, geometry, {
      now: Date.now(),
      controllerOwnsPixels: reassertLoopRef.current !== null,
      interactionHeld: positioningControllerRef.current?.hasInteractionHold(),
      input,
      resetInput,
      navigationOwnsFling: ownsFling,
    })
    if (DEBUG) debugLog('VIEWPORT observation', {
      generation: positioningControllerRef.current?.snapshot().active?.request.generation,
      previous, geometry, movement, controllerOwnsPixels: reassertLoopRef.current !== null,
      navigationOwnsFling: ownsFling,
    })
    if (movement?.userDelta) {
      session.recordViewport(id, geometry, bottomAnchor)
      if (!resetInput) observeUserMovement(id, movement.userDelta, scroller)
    }
    rebaseViewportAfterResize(id, scroller, previous, geometry, movement?.userDelta ?? 0)
    observeMediaBatchScroll(movement?.userDelta ?? 0)
    return movement
  }
  // The resident window as it is NOW, for reachability probes that run outside the render that
  // created them. Executors capture their scroller and virtualizer through refs already; these
  // three scalars were the only render-time captures left, so an executor stored by the controller
  // and consulted a frame later still described the window it was born in. Assigned during render
  // (like shadowReachabilityRef below) so a probe never has to wait for an effect to catch up.
  live.shadowReachability = (desired) => {
    return runScrollShadowSafely({
      event: 'reachability',
      conversationId,
      fallback: { kind: 'empty-window' },
      observe: () => {
        const loadAround = onLoadAround ? 'available' : 'unavailable'
        return deriveReachabilityForDesired({
          desired,
          hasRows: messageCount > 0,
          windowAtLiveEdge: windowAtLiveEdge !== false,
          virtualizer: live.virtualizer,
          scroller: scrollerRef.current,
          loadAround,
          canRecenter: true,
        })
      },
    })
  }
  // Media load batching (for images, videos, link previews)
  // When multiple media elements load in quick succession, we batch them and apply
  // a single scroll correction at the end to avoid jitter.

  // Divider movement and mid-array insertion are ambient layout mutations, not navigation commands.
  // Their pre-mutation anchors and tracking live in useAmbientAnchorPreservation.

  // Track whether user has scrolled at least once since the marker was set.
  // Prevents the marker from being cleared immediately on initial load/scroll-to-marker.

  // ==========================================================================
  // REACT STATE - Only for things that need to trigger UI updates
  // ==========================================================================

  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [interactionMenuOpen, setInteractionMenuOpen] = useState(false)
  // Whether the first-new-message divider currently sits ABOVE the viewport (scrolled past it, or
  // it hasn't scrolled into view yet). Drives the jump-to-last-read pill. Recomputed in the same
  // scroll-handler cadence as showScrollToBottom — no separate listener.
  const [markerAboveViewport, setMarkerAboveViewport] = useState(false)
  // Id of the bottom-most message whose top is within the viewport (the row peeking in at the bottom
  // edge). Drives the scroll-to-bottom FAB badge so it counts DOWN as new messages scroll into view.
  // Reuses the anchor recorded by the viewport session on every scroll; updated at the same
  // throttled cadence via the prev-dedup setter, so it only re-renders when the bottom-most row
  // changes.
  const [bottomVisibleMessageId, setBottomVisibleMessageId] = useState<string | null>(null)

  // ==========================================================================
  // HELPERS
  // ==========================================================================

  const getDistanceFromBottom = (el: HTMLElement) =>
    el.scrollHeight - el.scrollTop - el.clientHeight

  const distanceBelowMessages = (scroller: HTMLElement) => getDistanceFromBottom(scroller) -
    (flow.interactionSpace ? parseFloat(scroller.style.paddingBottom) || 0 : 0)

  const refreshScrollToBottomFab = useStableCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const show = shouldShowScrollToBottomFab(distanceBelowMessages(scroller), AT_BOTTOM_THRESHOLD, pinBottomClaim().isHeld(), positioningControllerRef.current?.hasInteractionHold())
    setShowScrollToBottom(prev => prev !== show ? show : prev)
  })


  const rememberCurrentScrollSnapshot = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    engine.session.recordViewport(
      live.conversationId,
      {
        top: scroller.scrollTop,
        height: scroller.scrollHeight,
        client: scroller.clientHeight,
      },
      findBottomAnchor(scroller),
    )
  }, [])

  const rememberBottomIntent = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return

    const bottomTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    const bottomAnchor = findBottomAnchor(scroller)
    engine.session.recordViewport(
      conversationId,
      {
        top: bottomTop,
        height: scroller.scrollHeight,
        client: scroller.clientHeight,
      },
      bottomAnchor,
    )
    assumeAtBottom()
    setShowScrollToBottom(false)
    setMarkerAboveViewport(false)
    // At the bottom the newest message is visible → 0 new below the fold (anchor is the last row).
    setBottomVisibleMessageId(bottomAnchor?.messageId ?? null)
    engine.persistence.clearSavedPosition(conversationId)
  }, [assumeAtBottom, conversationId])

  // ==========================================================================
  // CALLBACK REFS: scroll container + content wrapper
  // ==========================================================================
  //
  // The dedicated binding owns ref identity, attach-order handling, native input listeners, and
  // the non-virtualized content observer. Its module comment documents those local invariants.

  const latestRef = useRef({ staticMode, isAtBottomRef, conversationId, virtualizer, onLoadAround })
  const publishCommitted = () => {
    latestRef.current = { staticMode, isAtBottomRef, conversationId, virtualizer, onLoadAround }
  }

  // Executor construction is delegated to useScrollExecutors. Its factory identities intentionally
  // churn with the live window so dependent effects below re-run when the window moves.
  const {
    createLiveEdgeExecutor,
    emergencyLiveEdgeWrite,
    createAnchorPreservationExecutor,
    buildDirectionalHistoryExecutor,
    buildSavedPositionExecutor,
    buildUnreadMarkerExecutor,
    buildExplicitTargetExecutor,
    createResidentTopExecutor,
    emergencyResidentTopWrite,
    // Not construction: an availability probe and the one-frame settlement scheduler, both of which
    // the directional load flow drives directly.
    getDirectionalHistoryBrowser,
    observeDirectionalHistoryScroll,
    resetLiveEdgeRepaintDebt,
    disposeDirectionalHistoryBrowser,
  } = useScrollExecutors({
    ports: {
      getScroller: () => scrollerRef.current,
      getVirtualizer: () => live.virtualizer,
      getActiveConversationId: () => live.conversationId,
      getLiveWindow: () => live.window,
      getPassiveContext: () => ({
        conversationId: latestRef.current.conversationId,
        virtualizer: latestRef.current.virtualizer,
      }),
      isLoadingOlder: () => live.isLoadingOlder,
      getLoadAround: () => live.onLoadAround,
      getStoreTargetMessageId: () => live.targetMessageId,
      consumeStoreTarget: () => live.onTargetMessageConsumed?.(),
      observeGeometry: (id, resetInput) => {
        if (resetInput) cancelMediaBatch()
        return observeViewportGeometry(id, undefined, resetInput)?.userDelta ?? 0
      },
      recordProgrammaticWrite: (id, at) => {
        const scroller = scrollerRef.current
        if (scroller) {
          const session = engine.session
          const request = positioningControllerRef.current?.snapshot().active?.request
          const navigation = request?.conversationId === id && request.source.kind === 'user-navigation'
          const { geometry, bottomAnchor } = readViewport(scroller, navigation ? undefined : session?.observedRowIdFor(id))
          session?.recordProgrammaticWrite(id, at, geometry)
          if (navigation) session?.recordViewport(id, geometry, bottomAnchor)
        }
      },
      refreshScrollToBottomFab,
      getDirectionalWindow: () => engine.directional,
      rebaseArrivalCountAfterPrepend,
      pinBottomClaim,
      reassertLoopRegistry: reassertLoopRef,
      log: debugLog,
    },
    conversationId,
    messageCount,
    firstMessageId,
    lastMessageId,
    windowAtLiveEdge,
    isLoadingNewer,
    onLoadNewer,
    isAtBottomRef,
    setMeasuredAtBottom,
    rememberBottomIntent,
    rememberCurrentScrollSnapshot,
  })

  const reconcileInteractionHold = useCallback((controlBounds?: { topPx: number; bottomPx: number }) => {
    const controller = positioningControllerRef.current
    if (!controller?.hasInteractionHold()) return false
    return controller.reconcileInteractionHold({
      conversationId,
      typingBandHeight: typingBandRef?.current?.getBoundingClientRect().height,
      controlBounds,
      executor: createAnchorPreservationExecutor('interaction-anchor'),
    })
  }, [conversationId, typingBandRef, createAnchorPreservationExecutor])

  const reconcileLiveEdge = useCallback((
    trigger: string,
    rearmEligibleFromGeometry: boolean,
  ): boolean => {
    const controller = positioningControllerRef.current
    if (!controller) return false
    if (reconcileInteractionHold()) return true
    return controller.reconcileLiveEdge({
      conversationId,
      executor: createLiveEdgeExecutor(trigger),
      rearmEligibleFromGeometry,
    })
  }, [conversationId, createLiveEdgeExecutor, reconcileInteractionHold])
  live.reconcileLiveEdge = reconcileLiveEdge

  const reconcileMessageTargetAfterResize = useCallback(() => {
    const controller = positioningControllerRef.current
    if (reconcileInteractionHold()) return true
    const desired = controller?.snapshot().active?.request.desired
    if (!controller || desired?.kind !== 'message') return false
    return controller.reconcileMessageTargetAfterResize({
      conversationId,
      executor: buildExplicitTargetExecutor(desired.messageId, false),
    })
  }, [conversationId, buildExplicitTargetExecutor, reconcileInteractionHold])


  live.flushMeasuredRowGrowth = (measuredConversationId, measuredGrowth) => {
    const liveScroller = scrollerRef.current
    if (
      !liveScroller ||
      latestRef.current.staticMode ||
      !live.virtualizer ||
      live.conversationId !== measuredConversationId
    ) return

    // Rows that resize below the scroll offset move the content under the viewport without a
    // scroll event, e.g. rows mounted with sizes cached at another column width.
    rememberReadingWidthAnchor(measuredConversationId, liveScroller, findBottomAnchor(liveScroller))

    if (reconcileMessageTargetAfterResize()) return

    const distanceFromBottom = getDistanceFromBottom(liveScroller)
    const previousGeometry =
      engine.session.snapshotFor(measuredConversationId)?.geometry ?? null
    const uncompensatedGrowth = previousGeometry
      ? Math.min(
          measuredGrowth,
          Math.max(
            0,
            distanceFromBottom -
              (previousGeometry.height - previousGeometry.top - previousGeometry.client),
          ),
        )
      : null
    const active = positioningControllerRef.current?.snapshot().active
    const decision = decideRowGrowth({
      distanceFromBottom,
      heightDelta: uncompensatedGrowth,
      atBottomThreshold: AT_BOTTOM_THRESHOLD,
      pinClaimHeld: pinBottomClaim().isHeld(),
      navigationInFlight: Boolean(
        active &&
        active.request.conversationId === live.conversationId &&
        active.request.desired.kind !== 'live-edge' &&
        active.phase.kind !== 'settled',
      ),
    })
    if (DEBUG) debugLog('ROW GROWTH decision', {
      decision, generation: active?.request.generation, pinClaimHeld: pinBottomClaim().isHeld(),
      distanceFromBottom: getDistanceFromBottom(liveScroller), heightDelta: uncompensatedGrowth,
    })
    if (decision === 'pin') live.reconcileLiveEdge('row-growth', true)
  }

  const handleVirtualRowMeasuredGrowth = useCallback((
    measuredConversationId: string,
    heightDelta: number,
  ) => {
    // Deliberately no scroller check here. React drives the virtualizer's measure callback from
    // inside a commit, and the scroll container's ref is detached (set to null) and reattached
    // across that commit, so `scrollerRef.current` is null at this point even though the element
    // is mounted. Reading pixels is not this callback's job anyway: the batched flush one frame
    // later re-reads the scroller, once it is attached again, and owns the decision.
    if (
      staticMode ||
      !live.virtualizer ||
      live.conversationId !== measuredConversationId ||
      heightDelta === 0
    ) return
    engine.rowGrowthBatcher.enqueue(measuredConversationId, heightDelta)
  }, [staticMode])


  // Ambient layout preservation for divider movement and mid-array insertion. It owns the
  // pre-mutation anchors and their tracking; every branch decision is a pure function in
  // ambientAnchorDecisions.
  const { refreshInsertionAnchorIfStable } = useAmbientAnchorPreservation({
    ports: {
      getScroller: () => scrollerRef.current,
      getSessionBottomAnchor: (id) =>
        engine.session.snapshotFor(id)?.bottomAnchor,
      recordBottomAnchor: (id, anchor) =>
        engine.session.recordBottomAnchor(id, anchor),
      recordRestingAnchor: (id, anchor) => {
        // Media preservation is about to put the reader back where they were.
        if (!isMediaBatchActive()) engine.session.recordRestingAnchor(id, anchor)
      },
      isDirectionalLoadLanding: (id, window) =>
        engine.directional.isPendingWindowShift(
          id,
          window,
          directionalRequestFacts(positioningControllerRef, id),
        ) ?? false,
      residentRowIndex: (id) => residentRowIndex?.(id) ?? -1,
      beginLayoutPreservation: (input) => {
        if (!reconcileMessageTargetAfterResize()) positioningControllerRef.current?.beginLayoutPreservation(input)
      },
    },
    conversationId,
    firstNewMessageId,
    showScrollToBottom,
    bottomVisibleMessageId,
    messageCount,
    firstMessageId,
    lastMessageId,
    interiorPlacementVersion,
    createAnchorPreservationExecutor,
  })

  const requestMessageTargetImpl = useCallback((target: string | MessageRowRef) => {
    const messageReference = messageTargetRowId(target)
    if (staticMode) {
      // Search/activity previews mount their own non-virtualized list beside the live conversation.
      // They own no positioning controller and must never drive one, but their reply/poll rows are
      // still clickable — so resolve inside THIS scroller only. Never the document: a preview must
      // not steal (or be stolen by) another list's copy of the same message id. Every row is in the
      // DOM here (staticMode forces the non-virtualized path), so one measured write is enough and
      // no generation, frame loop, or around-load is involved.
      const scroller = scrollerRef.current
      if (!scroller) return
      const element = findMessageTargetElement(scroller, messageReference)
      if (!element) return
      element.scrollIntoView({ block: 'center' })
      noteScrollWrite('navigation')
      element.classList.add('message-highlight')
      setTimeout(() => element.classList.remove('message-highlight'), TARGET_HIGHLIGHT_MS)
      return
    }
    assumeAwayFromBottom()
    positioningControllerRef.current?.beginExplicitTarget({
      conversationId,
      messageId: messageReference,
      executor: buildExplicitTargetExecutor(messageReference, false),
    })
  }, [
    assumeAwayFromBottom,
    conversationId,
    buildExplicitTargetExecutor,
    staticMode,
  ])
  // Published to every message row through MessageTargetProvider and to the active-list registry,
  // so its identity must not track messageCount/window state (see useStableCallback).
  const requestMessageTarget = useStableCallback(requestMessageTargetImpl)

  // ==========================================================================
  // SCROLL ACTIONS
  // ==========================================================================

  const scrollToBottomImpl = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return

    // FAB / scroll-to-bottom is deliberate user input. Record it for the marker/resize heuristics;
    // observeUserInput separately cancels any controller-owned history loop.
    engine.session.recordUserInput(conversationId, Date.now())

    // Two-step behavior: scroll to the new message marker only when it exists AND
    // is still further down than the current viewport (not yet visible). Otherwise —
    // including when the marker is already on screen or scrolled above — go straight
    // to the bottom. This is a live position check rather than a one-shot latch, so a
    // single click always makes progress toward the bottom: no wasted click when the
    // user is already sitting at the marker (e.g. right after opening a conversation,
    // where the init effect auto-scrolls to the marker).
    const virt = latestRef.current.virtualizer
    let markerOffsetPx: number | null = null
    let markerResolvable = false
    if (firstNewMessageId) {
      // Two-step: scroll to the marker first, then bottom on a second click.
      // Virtualized: use getIndexForMessageId (works for unmounted rows) + scrollToIndex.
      // Non-virtualized: DOM querySelector + offsetTop (all rows are always mounted).
      if (virt) {
        const markerIdx = virt.getIndexForMessageId(firstNewMessageId)
        if (markerIdx !== null) {
          markerResolvable = true
          markerOffsetPx = virt.getOffsetForMessageId(firstNewMessageId)
        }
      } else {
        const messageElement = findMessageRowElement(scroller, firstNewMessageId)
        if (messageElement) {
          markerResolvable = true
          markerOffsetPx = messageElement.offsetTop
        }
      }
    }

    const viewportBottom = scroller.scrollTop + scroller.clientHeight
    const markerNeedsVisit =
      markerResolvable &&
      (virt
        ? markerOffsetPx === null || markerOffsetPx > viewportBottom
        : markerOffsetPx !== null && markerOffsetPx > viewportBottom)
    const navigationFacts = deriveLiveEdgeNavigationFacts({
      firstUnreadMessageId: markerResolvable ? firstNewMessageId : undefined,
      markerOffsetPx,
      geometry: readScrollGeometry(scroller),
      virtualized: !!virt,
    })
    if (markerNeedsVisit) {
      const request = positioningControllerRef.current?.beginUnreadMarkerNavigation({
        conversationId,
        navigationFacts,
        executor: buildUnreadMarkerExecutor(),
      })
      if (request) {
        return
      }
    }

    const request = positioningControllerRef.current?.beginLiveEdgeNavigation({
      conversationId,
      navigationFacts,
      executor: createLiveEdgeExecutor('fab', true),
    })
    if (!request) emergencyLiveEdgeWrite(true)
  }, [
    conversationId,
    createLiveEdgeExecutor,
    buildUnreadMarkerExecutor,
    emergencyLiveEdgeWrite,
    firstNewMessageId,
  ])
  // Also published to the active-list registry (ChatLayout's Escape handler reaches it there), so it
  // is stabilised for the same reason as requestMessageTarget: an unstable identity re-registers the
  // list — and re-binds the ⌘/Ctrl+↓ listener — on every append.
  const scrollToBottom = useStableCallback(scrollToBottomImpl)

  /**
   * Take the live edge for a change that is about to make a row taller. The returned commit
   * re-pins only while nothing newer has taken control: the same conversation is open, the
   * positioning controller still holds the request it held now, and the reader has given no
   * wheel, touch or key input since. Newer input always wins.
   */
  const holdLiveEdgePin = useStableCallback(() => {
    const requestGeneration = () => positioningControllerRef.current?.snapshot().active?.request.generation ?? null
    const intentAt = () => engine.session.lastUserIntentAt(conversationId) ?? 0
    const id = conversationId
    const generation = requestGeneration()
    const intent = intentAt()
    return () => {
      if (live.conversationId !== id || requestGeneration() !== generation || intentAt() !== intent) return
      scrollToBottomImpl()
    }
  })

  const scrollToTopImpl = useCallback(() => {
    engine.directional.suppressAutomaticLoads(Date.now())
    if (staticMode) {
      // Search/stranger previews intentionally own neither a controller conversation nor live-list
      // persistence. Preserve their isolated one-shot Home behavior inside this scroller; routing
      // it into the live-list controller would reject the request after preventDefault().
      scrollerRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
      noteScrollWrite('navigation')
      return
    }
    // `triggerLoadOlder` intentionally lets explicit user travel back to the boundary bypass its
    // cooldown via this latch. Home is a positioning command, not that travel gesture: it starts
    // away from the top, so leaving the latch armed would make the smooth arrival immediately
    // prepend history and supersede the resident-top request. A later genuine move away from the
    // top re-arms the latch in handleScroll.
    engine.session.clearTravel(conversationId, 'top')
    const request = positioningControllerRef.current?.beginResidentTopNavigation({
      conversationId,
      executor: createResidentTopExecutor(),
    })
    if (!request) emergencyResidentTopWrite()
  }, [
    conversationId,
    createResidentTopExecutor,
    emergencyResidentTopWrite,
    staticMode,
  ])
  // Published to MessageList's keyboard listeners. Keep the shell stable while the executor factory
  // tracks row/window facts so normal appends do not churn global keydown subscriptions.
  const scrollToTop = useStableCallback(scrollToTopImpl)

  // ==========================================================================
  // LOAD OLDER MESSAGES
  // ==========================================================================

  const {
    triggerLoadOlder,
    triggerLoadNewer,
    handleLoadEarlier,
    applyReleaseDecision: applyDirectionalReleaseDecision,
    restartRestore: restartDirectionalRestore,
  } = useDirectionalHistoryLoads({
    ports: {
      getBrowser: getDirectionalHistoryBrowser,
      getCoordinator: () => engine.directional,
      getActiveConversationId: () => live.conversationId,
      getLiveWindow: () => live.window,
      hasTravelledAway: (id, edge) =>
        engine.session.hasTravelledAway(id, edge) ?? false,
      clearTravel: (id, edge) =>
        engine.session.clearTravel(id, edge),
      buildExecutor: buildDirectionalHistoryExecutor,
      beginDirectionalHistory: (input) => {
        noteScrollOverlap('history')
        return positioningControllerRef.current?.beginDirectionalHistory(input)
      },
      cancelWithoutShift: (input) =>
        positioningControllerRef.current?.cancelDirectionalHistoryWithoutShift(input),
      log: debugLog,
    },
    conversationId,
    firstMessageId,
    messageCount,
    interiorPlacementVersion,
    windowAtLiveEdge,
    isLoadingOlder,
    isLoadingNewer,
    isHistoryComplete,
    onScrollToTop,
    onLoadNewer,
  })

  // ==========================================================================
  // MEDIA LOAD HANDLER (images, videos, link previews)
  // ==========================================================================

  const {
    handleMediaLoad: handleMediaLoadImpl,
    isBatchActive: isMediaBatchActive,
    observeScroll: observeMediaBatchScroll,
    cancelBatch: cancelMediaBatch,
    rebaseAnchor: rebaseMediaBatchAnchor,
  } = useMediaGrowthPreservation({
    ports: {
      getScroller: () => scrollerRef.current,
      observeViewportGeometry: () => observeNativeGeometry(conversationId),
      getSessionBottomAnchor: id => engine.session.snapshotFor(id)?.bottomAnchor ?? null,
      getCurrentBottomAnchor: () => {
        const scroller = scrollerRef.current
        return scroller ? findBottomAnchor(scroller) : null
      },
      getPendingLayoutAdjustment: id => engine.session.layoutAdjustmentFor(id) ?? 0,
      isAtBottom: () => isAtBottomRef.current,
      reconcileLiveEdge: (trigger, rearmEligibleFromGeometry) => {
        live.reconcileLiveEdge(trigger, rearmEligibleFromGeometry)
      },
      beginMediaPreservation: (input) => {
        if (!reconcileMessageTargetAfterResize()) positioningControllerRef.current?.beginMediaPreservation(input)
      },
      log: debugLog,
    },
    conversationId,
    createAnchorPreservationExecutor,
  })

  const findInteractionTail = (scroller: HTMLElement) => lastMessageRowKey ? findMessageRowByKey(scroller, lastMessageRowKey) :
    lastMessageId ? findMessageRowElement(scroller, lastMessageId) : null

  const beginInteractionHold = (rowId: string, control?: HTMLElement): boolean => {
    const scroller = scrollerRef.current
    const row = scroller && findMessageRowElement(scroller, rowId)
    const bubble = row?.querySelector<HTMLElement>('[data-message-body]') ?? row
    const controller = positioningControllerRef.current
    if (staticMode || !scroller || !row || !bubble || !controller) return false
    const current = controller.snapshot().active?.request.desired
    const viewportRect = scroller.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    const bubbleRect = bubble.getBoundingClientRect()
    const activeRoot = document.activeElement
    const focusedControl = row.contains(activeRoot) ? getComposedActiveElement() : null
    const activeControl = control && control !== activeRoot ? control : focusedControl ?? control ??
      row.querySelector<HTMLElement>('[data-message-toolbar]')
    const controlRect = (activeControl ?? bubble).getBoundingClientRect()
    if (controller.hasInteractionHold() && current?.kind === 'anchor' && current.messageId === rowId && current.placement.kind === 'top-offset') {
      return reconcileInteractionHold({
        topPx: current.placement.offsetPx + controlRect.top - bubbleRect.top,
        bottomPx: current.placement.offsetPx + controlRect.bottom - bubbleRect.top,
      })
    }
    observeViewportGeometry(conversationId, undefined, true)
    if (!flow.interactionSpace) flow.interactionSpace = { conversationId, scroller, padding: scroller.style.paddingBottom }
    const tail = findInteractionTail(scroller)
    const tailRect = tail?.getBoundingClientRect()
    const wasAtLatest = windowAtLiveEdge !== false && getDistanceFromBottom(scroller) <= 1
    const bandHeight = typingBandRef?.current?.getBoundingClientRect().height ?? 0
    // Acquisition clears the bottom ref, so transfers must read the unchanged live geometry.
    // Include the same one-pixel endpoint as the interaction FAB: fractional WebKit layout can
    // leave a pinned view there. A long row may extend above the scrollport while its bottom fits.
    const keepTailVisible = windowAtLiveEdge !== false && getDistanceFromBottom(scroller) <= 1 &&
      row === tail && rowRect.bottom > viewportRect.top && rowRect.bottom <= viewportRect.bottom
    const request = controller.beginInteractionHold({
      conversationId,
      desired: {
        kind: 'anchor', messageId: rowId,
        placement: {
          kind: 'top-offset', offsetPx: pixelOffset(bubble.getBoundingClientRect().top - viewportRect.top),
          ...(keepTailVisible ? { rowHeightPx: pixelOffset(rowRect.height) } : {}),
          typingClearance: {
            bandHeightPx: bandHeight, currentBandHeightPx: bandHeight,
            controlTopPx: controlRect.top - viewportRect.top,
            controlBottomPx: controlRect.bottom - viewportRect.top,
            ...(wasAtLatest && lastMessageRowKey && tail && tailRect && tailRect.height <= viewportRect.height && tailRect.bottom <= viewportRect.bottom + 1
              ? { tailRowKey: lastMessageRowKey, tailOccurrence: captureMessageRowOccurrence(tail) } : {}),
          },
        },
      },
      executor: createAnchorPreservationExecutor('interaction-anchor'),
    })
    if (!request) {
      if (!controller.hasInteractionHold()) restoreInteractionSpace()
      return false
    }
    cancelMediaBatch()
    flow.pendingSyncedLiveEdge = null
    assumeAwayFromBottom()
    // Revoke the old follow-edge evidence before another arrival can use it. Visibility-based
    // read reporting continues normally; a held viewport cannot pre-read posts below it.
    live.onLiveEdgeMeasured?.(false)
    return true
  }

  const activateInteractionQuickReaction = (rowId: string, emoji: string) => {
    const controller = positioningControllerRef.current
    const desired = controller?.snapshot().active?.request.desired
    if (!controller?.hasInteractionHold() || desired?.kind !== 'anchor' || desired.messageId !== rowId ||
      desired.placement.kind !== 'top-offset' || desired.placement.rowHeightPx !== undefined) return
    const scroller = scrollerRef.current
    if (!scroller || windowAtLiveEdge === false || Math.abs(distanceBelowMessages(scroller)) > 1) return
    const row = findMessageRowElement(scroller, rowId)
    if (!row || row === findInteractionTail(scroller) || row.querySelector('[data-msg-reactions]')) return
    const bottom = row.getBoundingClientRect().bottom
    const viewport = scroller.getBoundingClientRect()
    if (bottom <= viewport.top || bottom > viewport.bottom) return
    controller.reconcileInteractionHold({
      conversationId, reaction: { emoji }, executor: createAnchorPreservationExecutor('interaction-anchor'),
    })
  }

  const commitInteractionQuickReaction = () => {
    if (flow.interactionSpace?.conversationId !== conversationId) return false
    const controller = positioningControllerRef.current
    const desired = controller?.snapshot().active?.request.desired
    if (!controller?.hasInteractionHold() || desired?.kind !== 'anchor' || desired.placement.kind !== 'top-offset') return false
    const { quickReaction, offsetPx } = desired.placement
    const scroller = scrollerRef.current
    if (!scroller || quickReaction === undefined) return false
    const row = findMessageRowElement(scroller, desired.messageId)
    const bubble = row?.querySelector('[data-message-body]') ?? row
    const strip = row?.querySelector('[data-msg-reactions]')
    if (!bubble || !strip || !Array.from(strip.querySelectorAll<HTMLElement>('[data-reaction-emoji]'))
      .some(chip => chip.dataset.reactionEmoji === quickReaction)) return false
    const anchorDelta = bubble.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offsetPx
    // Fold in only the overflow created in this layout. A later arrival must not spend any
    // unused strip height or move the held toolbar a second time.
    const growthPx = Math.min(strip.getBoundingClientRect().height, Math.max(0, distanceBelowMessages(scroller) - anchorDelta))
    return controller.reconcileInteractionHold({
      conversationId, reaction: { growthPx }, executor: createAnchorPreservationExecutor('interaction-anchor'),
    })
  }

  const releaseInteractionHold = useStableCallback((resume: boolean) => {
    // Compositor movement may precede its scroll callback and pointer departure. Consume it before
    // saved following can replace the interaction's stricter native-reading policy.
    if (positioningControllerRef.current?.hasInteractionHold()) observeNativeGeometry(conversationId)
    positioningControllerRef.current?.releaseInteractionHold({
      conversationId, resume, liveEdge: createLiveEdgeExecutor('interaction-release'),
    })
    refreshScrollToBottomFab()
  })


  const observeUserMovement = (id: string, delta: number, scroller: HTMLElement) => {
    if (delta === 0) return
    const atLiveEdge = deriveAtLiveEdge(readScrollGeometry(scroller), positioningControllerRef.current?.hasInteractionPosition() ? 1 : AT_BOTTOM_THRESHOLD)
    positioningControllerRef.current?.observeUserScroll(id, delta, atLiveEdge)
    setMeasuredAtBottom(atLiveEdge)
  }

  const observeNativeGeometry = (id: string) => { observeViewportGeometry(id) }

  const commitVirtualizerLayout = useStableCallback((commit: () => void) => {
    const id = live.conversationId
    if (latestRef.current.staticMode) {
      commit()
      return
    }
    observeViewportGeometry(id)
    const controller = positioningControllerRef.current
    const active = controller?.snapshot().active?.request
    const scroller = scrollerRef.current
    commit()
    observeViewportGeometry(id)
    if (controller?.hasInteractionHold()) {
      if (!commitInteractionQuickReaction()) reconcileMessageTargetAfterResize()
    } else if (active?.conversationId === id && scroller && scrollerRef.current === scroller) {
      controller?.reconcileAfterLayout({
        request: active,
        following: isAtBottomRef.current,
        distanceFromBottom: () => getDistanceFromBottom(scroller),
        onRelease: () => live.reconcileLiveEdge('interaction-release', false),
      })
    }
  })

  const reconcileReadingWidth = () => {
    const id = live.conversationId
    if (latestRef.current.staticMode) return false
    if (positioningControllerRef.current?.ownsMessageTarget()) return reconcileMessageTargetAfterResize()
    const captured = flow.readingWidthAnchor
    const anchor = captured?.conversationId === id ? captured.anchor : null
    const controller = positioningControllerRef.current
    if (!anchor || !controller) return false
    return controller.beginLayoutPreservation({
      conversationId: id,
      desired: {
        kind: 'anchor',
        messageId: anchor.messageId,
        placement: { kind: 'bottom-fraction', fraction: messageFraction(anchor.fraction) },
      },
      reason: 'width-change',
      executor: createAnchorPreservationExecutor('width-anchor'),
    }) !== null
  }

  const reconcileContentLayout = () => {
    const id = live.conversationId
    if (latestRef.current.staticMode) return false
    const scroller = scrollerRef.current
    const session = engine.session
    if (!scroller || !session) return false
    observeViewportGeometry(id)
    const adjustment = session.consumeLayoutAdjustment(id)
    if (positioningControllerRef.current?.ownsMessageTarget()) return reconcileMessageTargetAfterResize()
    if (live.virtualizer || adjustment === 0) return false
    return positioningControllerRef.current?.preserveReadingLayout(id, () => {
      const before = scroller.scrollTop
      scroller.scrollTop = before + adjustment
      const geometry = readViewportGeometry(scroller, session.observedRowIdFor(id))
      // A correction the browser clamped away is not one.
      if (geometry.top !== before) noteScrollWrite('measurement')
      session.recordProgrammaticWrite(id, Date.now(), geometry)
      return geometry.height - geometry.top - geometry.client < 1
    }) ?? false
  }
  const handleRowLayoutChange = useStableCallback(() => {
    if (latestRef.current.staticMode || live.virtualizer) return
    try {
      const wasAtBottom = isAtBottomRef.current
      if (reconcileContentLayout()) return
      const scroller = scrollerRef.current
      if (wasAtBottom && scroller && getDistanceFromBottom(scroller) > 1) {
        live.reconcileLiveEdge('row-layout', wasAtBottom)
      }
    } finally {
      refreshDatePillsCoveredByFind(scrollerRef.current)
    }
  })
  live.writeObserver = write => {
    const id = live.conversationId
    const scroller = scrollerRef.current
    const session = engine.session
    if (!scroller || !session || latestRef.current.staticMode) return
    if (write.phase === 'before-measure') {
      observeViewportGeometry(id)
    } else if (write.phase === 'before') {
      const active = positioningControllerRef.current?.snapshot().active
      const movement = observeViewportGeometry(id)
      if (active && positioningControllerRef.current?.snapshot().active !== active) return false
      if (write.source === 'reconcile' && movement?.userDelta) return false
    } else {
      const geometry = readViewportGeometry(scroller, session.observedRowIdFor(id))
      session.recordProgrammaticWrite(id, Date.now(), geometry)
      positioningControllerRef.current?.observeInteractionLayout(id, geometry.height - geometry.top - geometry.client < 1)
    }
  }
  useLayoutEffect(() => {
    const instance = live.virtualizer
    instance?.setScrollWriteObserver?.(write => live.writeObserver?.(write))
    return () => instance?.setScrollWriteObserver?.(undefined)
  }, [virtualizer?.setScrollWriteObserver])

  const applyDirectionalInput = (id: string, input: UserScrollInput) => {
    const { top, height, client } = input.geometry
    const plan = planDirectionalInput({
      scrollTop: top,
      distanceFromBottom: height - top - client,
      deltaY: input.deltaY,
      staticMode,
      loadNewerThreshold: LOAD_NEWER_THRESHOLD,
    })
    if (plan.markTravelAwayFromTop) engine.session.markTravelAway(id, 'top')
    if (plan.markTravelAwayFromBottom) engine.session.markTravelAway(id, 'bottom')
    if (plan.loadOlder) triggerLoadOlder()
    if (plan.loadNewer) triggerLoadNewer()
  }

  const observeUserInput = (id: string, input: UserScrollInput, hold = false) => {
    const movement = observeViewportGeometry(id, input)
    const controller = positioningControllerRef.current
    if (hold) controller?.holdInput(id)
    if (input.deltaY < 0 && controller?.ownsMessageTarget()) cancelMediaBatch()
    controller?.observeUserInput(id, input, movement?.userDelta ?? 0)
    // A touch/scrollbar gesture at an edge may not move scrollTop or emit a scroll event.
    // Wheel pagination runs in the React handler so native + React delivery starts only one load.
    if (input.source === 'gesture') applyDirectionalInput(id, input)
  }

  const observeUserInputEnd = (id: string, geometry: ViewportGeometry, directionalInput: boolean) => {
    observeNativeGeometry(id)
    engine.session.endUserInput(id)
    // Native observation can consume newer pixels than the binding's input-end sample.
    const scroller = scrollerRef.current
    const current = scroller ? readViewportGeometry(scroller) : geometry
    const interactionPosition = positioningControllerRef.current?.hasInteractionPosition() ?? false
    const atLiveEdge = current.height - current.top - current.client <
      (interactionPosition ? 1 : AT_BOTTOM_THRESHOLD)
    if (positioningControllerRef.current?.observeUserInputEnd(id, directionalInput && atLiveEdge)) {
      reconcileMessageTargetAfterResize()
    }
    setMeasuredAtBottom(atLiveEdge)
    const deferred = positioningControllerRef.current?.takeDeferredLiveEdge(id)
    if (deferred) {
      live.reconcileLiveEdge('input-release', interactionPosition
        ? atLiveEdge
        : deferred.rearmEligibleFromGeometry || atLiveEdge)
    }
  }

  const observeKeyboardNavigation = useStableCallback((id: string) => {
    const scroller = scrollerRef.current
    if (!scroller || id !== live.conversationId || latestRef.current.staticMode) return
    observeUserInputEnd(id, readViewportGeometry(scroller), true)
  })

  const reassertUnreadMarker = useStableCallback(() => {
    positioningControllerRef.current?.reassertUnreadMarker(live.conversationId)
  })

  const {
    setScrollContainerRef,
    setContentRef,
    teardownContentObserver,
    detachUserInputListeners,
    resetPendingInput,
  } = useScrollContainerBinding({
    setScroller: (el) => {
      const previous = scrollerRef.current
      scrollerRef.current = el
      if (el) {
        if (!engine.overflowAnchors.has(el)) {
          engine.overflowAnchors.set(el, el.style.overflowAnchor)
        }
        setMessageTargetOwnership(positioningControllerRef.current?.ownsPositionTarget() ?? false)
      }
      if (previous && previous !== el) {
        queueMicrotask(() => {
          if (scrollerRef.current === previous) return
          previous.style.overflowAnchor = engine.overflowAnchors.get(previous) ?? ''
          engine.overflowAnchors.delete(previous)
        })
      }
    },
    getScroller: () => scrollerRef.current,
    getVirtualizer: () => latestRef.current.virtualizer,
    isStaticMode: () => latestRef.current.staticMode,
    isAtBottom: () => latestRef.current.isAtBottomRef.current,
    getActiveConversationId: () => live.conversationId,
    getLoggedConversationId: () => latestRef.current.conversationId,
    isDirectionalHistoryPending: (id) =>
      positioningControllerRef.current?.isDirectionalHistoryPending(id) ?? false,
    getResidentMessageCount: () => live.messageCount,
    isMediaLoadBatchActive: isMediaBatchActive,
    reconcileMessageTargetAfterResize,
    reconcileContentLayout,
    reconcileLiveEdge: (trigger, rearmEligibleFromGeometry) => {
      live.reconcileLiveEdge(trigger, rearmEligibleFromGeometry)
    },
    recordUserInput: (id, at) =>
      engine.session.recordUserInput(id, at),
    observeUserInput: (id, input) => observeUserInput(id, input, true),
    observeUserInputEnd,
    log: debugLog,
  })

  useViewportResizeReconciliation({
    ports: {
      getScroller: () => scrollerRef.current,
      observeViewportGeometry: () => { observeNativeGeometry(live.conversationId) },
      isAtBottom: () => isAtBottomRef.current,
      reconcileLiveEdge: (trigger, rearmEligibleFromGeometry) => {
        const captured = flow.readingWidthAnchor
        const scroller = scrollerRef.current
        if (trigger === 'width-change' && captured && scroller) captured.width = scroller.clientWidth
        return live.reconcileLiveEdge(trigger, rearmEligibleFromGeometry)
      },
      reconcileMessageTargetAfterResize,
      reconcileInteractionHold: () => positioningControllerRef.current?.hasInteractionHold() ? reconcileMessageTargetAfterResize() : false,
      reconcileContentLayout: reconcileReadingWidth,
    },
    conversationId,
    staticMode,
  })

  // The implementation must close over the current conversation and executors, so its identity
  // legitimately changes on appends/window updates. Message rows must not observe that churn: a
  // changed onMediaLoad prop bypasses their memo bailout and re-renders the whole mounted window.
  // Publish a stable shell that always invokes the latest implementation, matching the
  // requestMessageTarget/scrollToBottom contract.
  const handleMediaLoad = useStableCallback(() => {
    if (positioningControllerRef.current?.hasInteractionHold()) {
      reconcileMessageTargetAfterResize()
      return
    }
    handleMediaLoadImpl()
  })

  // ==========================================================================
  // SCROLL EVENT HANDLER
  // ==========================================================================

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    // Arm the render-loop interaction grace: a fast scroll legitimately re-windows the
    // virtualized MessageList ~once per frame, which would otherwise trip the loop
    // *warning*. The rolling window expires shortly after scrolling stops, so a genuine
    // post-scroll loop is still reported; the hard throw threshold is unaffected.
    notifyUserInput()
    // A load in flight restores its anchor where the reader last saw it, which on an iPhone keeps
    // moving through the bounce past the top until the batch lands.
    observeDirectionalHistoryScroll()

    const el = e.currentTarget
    const { geometry, bottomAnchor } = readViewport(el, engine.session.observedRowIdFor(conversationId))
    const { top: scrollTop, height: scrollHeight, client: clientHeight } = geometry
    noteScrolled(scrollTop, e.timeStamp)
    const distFromBottom = scrollHeight - scrollTop - clientHeight
    const now = Date.now()

    // Loop ownership gates persistence and presentation; the viewport session attributes movement
    // independently so input can take over while a loop is active.
    const programmaticScroll = reassertLoopRef.current !== null

    // Capture the bottom-most-visible anchor on every scroll event so it reflects
    // the latest position — at switch time the DOM is already
    // the new conversation, so this must be captured live during scroll.
    rememberReadingWidthAnchor(conversationId, el, bottomAnchor)
    const previousGeometry = engine.session.snapshotFor(conversationId)?.geometry
    const ownsFling = navigationOwnsFling(conversationId)
    const viewportObservation = engine.session.observeScroll({
      conversationId,
      geometry,
      bottomAnchor,
      controllerOwnsPixels: programmaticScroll,
      navigationOwnsFling: ownsFling,
      interactionHeld: positioningControllerRef.current?.hasInteractionHold(),
      now,
    })
    if (DEBUG) debugLog('SCROLL observation', {
      generation: positioningControllerRef.current?.snapshot().active?.request.generation,
      previousGeometry, geometry, viewportObservation, controllerOwnsPixels: programmaticScroll,
      navigationOwnsFling: ownsFling,
    })
    rebaseViewportAfterResize(conversationId, el, previousGeometry, geometry, viewportObservation?.userDelta ?? 0)
    const genuineUserScroll = viewportObservation?.genuineUserScroll ?? false
    observeUserMovement(conversationId, viewportObservation?.userDelta ?? 0, el)
    // Keep the pre-mutation insertion anchor current on the same measurement the session already
    // took. The owner applies the resident-array-unchanged gate itself.
    refreshInsertionAnchorIfStable(el, bottomAnchor)
    const plan = planScrollEvent({
      scrollTop,
      distanceFromBottom: distFromBottom,
      controllerOwnsPixels: programmaticScroll,
      growthDrivenDuringControllerScroll:
        viewportObservation?.growthDrivenDuringControllerScroll ?? false,
      genuineUserScroll,
      userScrollGeometry: viewportObservation?.userScrollGeometry ?? null,
      staticMode,
      atBottomThreshold: AT_BOTTOM_THRESHOLD,
      loadNewerThreshold: LOAD_NEWER_THRESHOLD,
    })

    if (plan.recordMeasuredAtBottom) setMeasuredAtBottom(plan.atBottom)

    observeMediaBatchScroll(viewportObservation?.userDelta ?? 0)

    // FAB visibility (only React state in scroll handler). Suppressed while the pin-bottom loop owns
    // scrollTop: on WebKit a tall bottom row's post-paint growth fires 'scroll' events reporting a
    // transiently large distFromBottom before the loop re-pins, which would otherwise flash the FAB
    // on open-at-bottom (intermittent race). The loop settles AT the bottom, so the FAB stays hidden.
    const shouldShowFab = shouldShowScrollToBottomFab(distanceBelowMessages(el), AT_BOTTOM_THRESHOLD, pinBottomClaim().isHeld(), positioningControllerRef.current?.hasInteractionHold())
    setShowScrollToBottom(prev => prev !== shouldShowFab ? shouldShowFab : prev)

    if (firstNewMessageId) {
      const v = latestRef.current.virtualizer
      let markerOffset: number | null
      if (v) {
        markerOffset = v.getOffsetForMessageId(firstNewMessageId)
      } else {
        const markerEl = findMessageRowElement(el, firstNewMessageId)
        markerOffset = markerEl ? markerEl.offsetTop : null
      }
      const shouldShowMarkerPill = isMarkerAboveViewport(markerOffset, scrollTop)
      setMarkerAboveViewport(prev => prev !== shouldShowMarkerPill ? shouldShowMarkerPill : prev)
    } else {
      setMarkerAboveViewport(prev => prev ? false : prev)
    }

    if (plan.trackBottomVisibleMessage) {
      const bottomId = bottomAnchor?.messageId ?? null
      setBottomVisibleMessageId(prev => (prev !== bottomId ? bottomId : prev))
    }

    const markerAction = decideMarkerClear({
      hasMarker: Boolean(firstNewMessageId),
      canClear: Boolean(clearFirstNewMessageId),
      controllerOwnsPixels: programmaticScroll,
      genuineUserScroll,
      armed: flow.userHasScrolledSinceMarker,
      distanceFromBottom: distFromBottom,
      atBottomThreshold: AT_BOTTOM_THRESHOLD,
      lastUserIntentAt:
        engine.session.lastUserIntentAt(conversationId) ?? 0,
      now,
    })
    if (markerAction === 'arm') {
      flow.userHasScrolledSinceMarker = true
      debugLog('MARKER CLEAR armed (first scroll)', { firstNewMessageId, distFromBottom })
    } else if (markerAction === 'clear') {
      debugLog('MARKER CLEAR (reached bottom)', { firstNewMessageId, distFromBottom })
      clearFirstNewMessageId?.()
    }

    // Persist only through the adapter. It consumes the snapshot recorded above and owns the
    // genuine-input, active-controller, conversation, and throttle gates.
    engine.persistence.persistViewport({
      conversationId,
      snapshot:
        engine.session.snapshotFor(conversationId) ?? null,
      readPositionId: readPointerId,
      controllerOwnsPixels: programmaticScroll,
      now,
    })

    if (plan.markTravelAwayFromTop) {
      engine.session.markTravelAway(conversationId, 'top')
    }
    if (plan.markTravelAwayFromBottom) {
      engine.session.markTravelAway(conversationId, 'bottom')
    }
    if (plan.loadOlder) triggerLoadOlder()
    if (plan.loadNewer) triggerLoadNewer()
  }

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    // A wheel cancels any older controller generation before a new directional request is captured
    // below; later wheel input cancels that new request.
    engine.session.recordUserInput(conversationId, Date.now())
    // Genuine user scroll → open the viewport session's save gate. Mirrors the
    // native wheel listener; kept here so it fires even when wheel arrives via the React handler.
    const input = readUserScrollInput(e.currentTarget, e.deltaY)
    observeUserInput(conversationId, input)
    applyDirectionalInput(conversationId, input)
  }

  // Mount marker (diagnostic). Fires once when the message view is freshly created — i.e. after a
  // navigation that UNMOUNTED it (Settings, DM↔Room, back-to-list). Pairs with 'UNMOUNT
  // leaveConversation (save)' so the trace shows the full tear-down → rebuild cycle around a screen
  // change. A DM↔DM switch does NOT mount fresh (no marker here), only the conversation-switch
  // effect fires — that absence is itself the signal for which navigation path ran.
  const logMount = () => {
    debugLog('MOUNT', { conversationId, messageCount, virtualized: !!live.virtualizer, staticMode })
  }

  // ==========================================================================
  // EFFECT: Conversation switch
  // ==========================================================================

  const enterConversation = () => {
    const scroller = scrollerRef.current
    if (!scroller) return
    if (flow.prevConversation === conversationId) return
    const previousShadowModel = runScrollShadowSafely({
      event: 'deactivate-snapshot',
      conversationId: flow.prevConversation ?? conversationId,
      fallback: null,
      observe: () => positioningControllerRef.current?.snapshot() ?? null,
    })
    const previousShadowGeneration =
      previousShadowModel?.currentConversationId === flow.prevConversation
        ? previousShadowModel.watermark
        : null

    debugLog('CONVERSATION SWITCH', {
      from: flow.prevConversation,
      to: conversationId,
      messageCount,
    })

    const previousViewport = flow.prevConversation
      ? engine.session.snapshotFor(flow.prevConversation)
      : null

    // LEAVING old conversation - save position, but ONLY if the user genuinely scrolled it this
    // visit. Otherwise keep its existing saved anchor untouched (markAsLeft): the live scroll data
    // may have drifted from media/measurement after the restore, and persisting it would make the
    // position creep older on the next open.
    if (flow.prevConversation) {
      engine.persistence.leaveConversation(
        flow.prevConversation,
        previousViewport ?? null,
        flow.previousReadPosition,
      )
    }
    if (
      flow.prevConversation &&
      previousShadowGeneration !== null
    ) {
      positioningControllerRef.current?.deactivate(
        flow.prevConversation,
        previousShadowGeneration,
      )
    }

    // ENTERING new conversation - reset state
    flow.hasInitialized = false
    flow.userHasScrolledSinceMarker = false
    resetPendingInput()
    engine.session.enterConversation(conversationId)
    engine.directional.enterConversation(
      conversationId,
      windowAtLiveEdge,
    )
    flow.pendingSyncedLiveEdge = null
    setShowScrollToBottom(false)
    setMarkerAboveViewport(false)
    // No scroll observed in the new conversation yet → badge falls back to the full new count until
    // the first scroll re-derives the bottom-most-visible row.
    setBottomVisibleMessageId(null)

    // Clear any pending media load batch
    cancelMediaBatch()
    // Drop any repaint-burst debt from the room we're leaving so it can't flush into the new one.
    // The executor hook performs this without constructing an adapter for a list that never pinned.
    resetLiveEdgeRepaintDebt()

    // In static mode (read-only previews), skip all scroll positioning.
    // The parent component handles its own scroll-to-target.
    if (staticMode) {
      assumeAwayFromBottom()
      debugLog('CONVERSATION SWITCH: static mode, skipping scroll')
    } else {
      // Diagnostic only: is this the FIRST open of this conversation this session? The persistence
      // adapter captures it before entry flips the manager's `initialized` flag. The "synced marker only on
      // first open" concern is handled at the SOURCE — the SDK gates the XEP-0490 entry fold to the
      // first activation per session (chatStore/roomStore), so the divider here already reflects the
      // intended read position. Gating the scroll branch on first-open was the wrong layer: it could
      // not distinguish a stale/synced marker from a genuine "new message arrived while away" marker
      // and suppressed the latter on re-entry. See
      // docs/superpowers/specs/2026-06-29-mds-sync-marker-first-open-design.md.
      const persistenceEntry =
        engine.persistence.enterConversation(
          conversationId,
          messageCount,
        )
      const firstOpenThisSession =
        persistenceEntry?.firstOpenThisSession ?? true
      const action = persistenceEntry?.action ?? 'scroll-to-bottom'
      const savedPos = persistenceEntry?.savedOffsetPx ?? null
      const savedAnchor = persistenceEntry?.savedAnchor ?? null
      const savedReadPositionId =
        persistenceEntry?.savedReadPositionId
      const arbitration = arbitrateEntry({
        conversationId,
        syncedAnchor,
        persistedAction: action,
        savedReadPositionId,
        firstUnreadMessageId: firstNewMessageId,
        readPointerId,
        lastMessageId,
        targetMessageId,
      })
      const syncedLiveEdge = arbitration.syncedLiveEdgeSupersedes
      flow.pendingSyncedLiveEdge = arbitration.armPendingSyncedLiveEdge
        ? { conversationId, savedReadPositionId }
        : null
      if (arbitration.clearSavedPosition) {
        engine.persistence.clearSavedPosition(conversationId)
        debugLog('MDS LIVE EDGE: synced read supersedes saved position on entry', {
          conversationId,
          savedReadPositionId,
          readPointerId,
        })
      }

      debugLog('CONVERSATION ACTION', {
        action,
        branch: arbitration.branch,
        savedPos,
        firstOpenThisSession,
        scrollHeight: scroller.scrollHeight,
      })
      const syncedAnchorId = arbitration.branch === 'synced-anchor' ? syncedAnchor?.messageId : undefined
      const entryFacts = runScrollShadowSafely({
        event: 'entry-facts',
        conversationId,
        fallback: null,
        observe: () => deriveEntryPositionFacts({
          syncedLiveEdge,
          syncedAnchorId,
          savedAnchor: syncedAnchorId ? null : savedAnchor,
          savedOffsetPx: syncedAnchorId ? null : savedPos,
          firstUnreadMessageId: firstNewMessageId,
          unreadMarkerAlign: live.virtualizer ? 'start' : 'top-third',
        }),
      })
      // Observation validators must never strand production positioning. If a transient saved
      // anchor is malformed (for example a zero-height row produced NaN), retain a finite legacy
      // offset when possible and otherwise let the controller choose its live-edge fallback.
      const entryExecutionFacts = entryFacts ?? runScrollShadowSafely({
        event: 'entry-fallback-facts',
        conversationId,
        fallback: null,
        observe: () => deriveEntryPositionFacts({
          syncedLiveEdge,
          syncedAnchorId,
          savedAnchor: null,
          savedOffsetPx: !syncedAnchorId && savedPos !== null && Number.isFinite(savedPos) ? savedPos : null,
          firstUnreadMessageId: firstNewMessageId,
          unreadMarkerAlign: live.virtualizer ? 'start' : 'top-third',
        }),
      })

      if (arbitration.branch === 'saved-position' || arbitration.branch === 'synced-anchor') {
        assumeAwayFromBottom()
        const request = entryExecutionFacts
          ? positioningControllerRef.current?.beginSavedPositionEntry({
              conversationId,
              entryFacts: entryExecutionFacts,
              executor: buildSavedPositionExecutor(),
            })
          : null
        if (!request) {
          // Controller construction/instrumentation failure must degrade safely instead of leaving
          // entry half-positioned. This is the only saved-position write outside the controller and
          // exists solely as its failure boundary.
          assumeAtBottom()
          emergencyLiveEdgeWrite()
        }
      } else if (arbitration.branch === 'unread-marker') {
        // Has unread messages — position the first-unread marker ~1/3 down from the top so the
        // user reads forward from where they left off. Mark NOT at bottom up front (mirrors the
        // targetMessageId branch) so the content-growth ResizeObserver doesn't auto-pin to the
        // bottom while we're still aiming for the marker.
        debugLog('CONVERSATION SWITCH: has unread, will scroll to marker', { firstNewMessageId })
        assumeAwayFromBottom()

        const request = entryExecutionFacts
          ? positioningControllerRef.current?.beginUnreadMarkerEntry({
            conversationId,
            entryFacts: entryExecutionFacts,
            executor: buildUnreadMarkerExecutor(),
          })
          : null
        if (!request) {
          // Keep instrumentation/controller failures from stranding entry above an unresolved
          // divider. Normal marker unavailability is promoted by the controller itself.
          assumeAtBottom()
          emergencyLiveEdgeWrite()
        }
      } else if (arbitration.branch === 'defer-to-target') {
        // Has a target message to scroll to — skip scroll-to-bottom.
        // The targetMessageId effect will handle scrolling.
        // Mark as NOT at bottom so the ResizeObserver doesn't auto-scroll
        // to bottom when content grows (messages loading from IndexedDB).
        assumeAwayFromBottom()
        debugLog('CONVERSATION SWITCH: has targetMessageId, deferring to target scroll', { targetMessageId })
        if (entryExecutionFacts) {
          positioningControllerRef.current?.observeEntry({
            event: 'entry-before-explicit-target',
            conversationId,
            entryFacts: entryExecutionFacts,
            reachability: (desired) => live.shadowReachability(desired),
            actual: {
              desired: { kind: 'live-edge', follow: true },
              phase: 'positioning',
            },
          })
        }
      } else {
        // No unread messages - scroll to bottom
        // We use both immediate and deferred scroll because:
        // 1. Immediate: Works when content is already rendered (useLayoutEffect runs after DOM mutations)
        // 2. Deferred: Catches edge cases where React's reconciliation hasn't finished
        //    (e.g., navigating via Option+U or notification click from a different view)
        //
        // Note: Async content loading (MAM) is handled by the separate "new message" effect
        // which triggers when messageCount changes.
        assumeEntryPosition(arbitration.entersAtBottom)
        const request = entryFacts
          ? positioningControllerRef.current?.beginLiveEdgeEntry({
            conversationId,
            entryFacts,
            executor: createLiveEdgeExecutor('switch'),
          })
          : null
        if (!request) emergencyLiveEdgeWrite()
      }
    }

    // The entered conversation's rows are not an arrival: without this the new-message effect
    // would read the switch itself as a fresh send and override the marker/restore positioning.
    flow.hasInitialized = true
    flow.prevConversation = conversationId
    rebaseArrivalBaseline()
    flow.previousReadPosition = readPointerId

  }

  // Zero-unread twin of the divider-clear settle below. The old local position may be restored
  // before MAM resolves the other device's pointer to the newest downloaded row; with no divider,
  // observing that pointer transition is the only signal that the restore became obsolete.
  const lateSyncedRead = () => {
    const pending = flow.pendingSyncedLiveEdge
    if (
      !shouldSupersedeWithLateSyncedLiveEdge({
        armedForConversation: pending?.conversationId,
        conversationId,
        syncedAnchor,
        staticMode,
        hasGenuineInput:
          engine.session.hasGenuineInput(conversationId) ?? false,
        firstUnreadMessageId: firstNewMessageId,
        readPointerId,
        lastMessageId,
        armedSavedReadPositionId: pending?.savedReadPositionId,
      })
    ) {
      return
    }

    flow.pendingSyncedLiveEdge = null
    engine.persistence.clearSavedPosition(conversationId)
    assumeAtBottom()
    debugLog('MDS LIVE EDGE: late synced read supersedes restored position', {
      conversationId,
      savedReadPositionId: pending?.savedReadPositionId,
      readPointerId,
    })
    const request = positioningControllerRef.current?.beginLiveEdgeRequest({
      conversationId,
      source: {
        kind: 'late-mds-supersession',
        reason: 'read-pointer-at-live-edge',
      },
      executor: createLiveEdgeExecutor('mds-live-edge'),
    })
    if (!request) emergencyLiveEdgeWrite()
  }

  // Divider-clear settle window: entry may already have positioned the view against a divider
  // when another path removes it. Before the reader moves, settle to the live edge so the list
  // does not remain parked at a landmark that no longer exists.
  //
  // Tightly gated so it never fights the user or a genuine unread marker:
  //  - only a live divider CLEAR (a defined marker -> undefined) on the SAME conversation
  //    already open (a real conversation switch is owned by the effect above; we detect it
  //    via our OWN previous-conversation ref, since that effect updates prevConversationRef
  //    before this one runs),
  //  - only while the settle window is open (the user hasn't scrolled since entry),
  //  - never in static/preview mode.
  // The newer live-edge generation supersedes the stale marker execution.
  const settleDivider = (prev: { sameConversation: boolean; previousDivider: string | undefined }) => {
    const decision = decideMdsSettle({
      staticMode,
      sameConversation: prev.sameConversation,
      previousDivider: prev.previousDivider,
      currentDivider: firstNewMessageId,
      hasGenuineInput: positioningControllerRef.current?.hasInteractionPosition() ||
        (engine.session.hasGenuineInput(conversationId) ?? false),
    })
    if (decision === 'skip') return
    debugLog('MDS SETTLE: divider cleared before reader input → settle to bottom', {
      conversationId,
      prevMarker: prev.previousDivider,
    })
    assumeAtBottom()
    const request = positioningControllerRef.current?.beginLiveEdgeRequest({
      conversationId,
      source: {
        kind: 'late-mds-supersession',
        reason: 'divider-cleared',
      },
      executor: createLiveEdgeExecutor('mds-settle'),
    })
    if (!request) emergencyLiveEdgeWrite()
  }

  // Refresh controller-owned saved positioning when cache/MAM rows or the active window change.
  // Async around-load completion also drives itself, covering an empty slice that changes no props.
  const refreshSavedPosition = () => {
    const controller = positioningControllerRef.current
    const status = controller?.savedPositionStatus(conversationId)
    if (!controller || !status) return
    if (
      status.phase.kind === 'position-applied' ||
      status.phase.kind === 'settled'
    ) {
      return
    }
    if (controller.refreshSavedPosition({
      conversationId,
      generation: status.request.generation,
      executor: buildSavedPositionExecutor(),
    })) {
      rebaseArrivalBaseline()
    }
  }

  // Pending live-edge entry/recenter work resumes when cache rows or the sliding window changes.
  // Settled follow-live requests are not restarted here; content stimuli call reconcileLiveEdge.
  const refreshLiveEdge = () => {
    positioningControllerRef.current?.refreshLiveEdge({
      conversationId,
      executor: createLiveEdgeExecutor('refresh'),
    })
  }

  // Cleanup: leave through the persistence adapter only when the message list actually unmounts.
  // The conversation-switch effect above intentionally has broad deps (message count, target,
  // marker) so it sees the current entry state, but a cleanup attached there would also run on
  // same-conversation updates and mark the underlying singleton store "left" while the room is
  // still mounted.
  useLayoutEffect(() => {
    flow.unmountToken = null
    return () => {
      // A replayed setup (StrictMode) plans the commit again as a first commit, as every effect did.
      flow.previousFacts = null
      const activeConversationId = flow.prevConversation
      const controller = positioningControllerRef.current
      if (controller && activeConversationId) {
        const token = {}
        flow.unmountToken = token
        queueMicrotask(() => {
          if (flow.unmountToken !== token) return
          const controllerSnapshot = controller.snapshot()
          if (controllerSnapshot.currentConversationId === activeConversationId) {
            controller.deactivate(
              activeConversationId,
              controllerSnapshot.watermark,
            )
          }
        })
      }
      if (flow.prevConversation) {
        const outgoingConversationId = flow.prevConversation
        const viewportSnapshot = engine.session.snapshotFor(
          outgoingConversationId,
        )
        // Same gate as the conversation-switch leave: only persist the live scroll data when the
        // user genuinely scrolled this visit; otherwise keep the existing saved anchor (markAsLeft)
        // so a media/measurement-induced post-restore drift can't be saved (see the ref).
        if (viewportSnapshot?.geometry && viewportSnapshot.hasGenuineInput) {
          const { top, height, client } = viewportSnapshot.geometry
          // UNMOUNT save: this is the leave path for navigations that DESTROY the message view —
          // opening Settings, switching DM↔Room, going back to the list. (DM↔DM keeps the view
          // mounted and saves via the conversation-switch effect instead.) If `top`/anchor here are
          // stale or already at-bottom, the next entry restores wrong / jumps to bottom — so this
          // shows exactly what was persisted at the moment the screen was torn down.
          debugLog('UNMOUNT leaveConversation (save)', {
            conversationId: outgoingConversationId,
            top, height, client,
            distFromBottom: height - top - client,
            anchorMessageId: viewportSnapshot.bottomAnchor?.messageId,
            anchorFraction: viewportSnapshot.bottomAnchor?.fraction,
          })
        } else {
          // No scroll data, or the user never scrolled this visit → don't overwrite the saved
          // position; just mark the conversation left so a return is detected as a switch.
          debugLog('UNMOUNT markAsLeft (no user scroll / no scroll data)', {
            conversationId: outgoingConversationId,
          })
        }
        engine.persistence.leaveConversation(
          outgoingConversationId,
          viewportSnapshot ?? null,
          flow.previousReadPosition,
        )
      }
      detachUserInputListeners()
    }
  }, [detachUserInputListeners])

  // Store-driven search/activity/reaction targets use the same controller execution as reply,
  // poll, and find-on-page requests. Re-renders refresh the executor for the existing generation;
  // load-around completion also re-drives it without relying on messageCount changing.
  const syncStoreTarget = () => {
    const previous = flow.storeTargetRequest
    if (!targetMessageId || staticMode) {
      if (previous) {
        positioningControllerRef.current?.cancelExplicitTarget(
          previous.conversationId,
          previous.generation,
        )
        flow.storeTargetRequest = null
      }
      return
    }

    assumeAwayFromBottom()
    const executor = buildExplicitTargetExecutor(targetMessageId, true)
    if (
      previous &&
      previous.conversationId === conversationId &&
      previous.desired.messageId === targetMessageId &&
      positioningControllerRef.current?.refreshExplicitTarget({
        conversationId,
        generation: previous.generation,
        executor,
      })
    ) {
      return
    }

    const request = positioningControllerRef.current?.beginExplicitTarget({
      conversationId,
      messageId: targetMessageId,
      executor,
    }) ?? null
    flow.storeTargetRequest = request
  }

  // ==========================================================================
  // EFFECT: Cleanup on unmount
  // ==========================================================================
  //
  // Clear the media load debounce timer to prevent memory leaks and
  // attempted DOM access after the component unmounts.

  useEffect(() => {
    return () => {
      engine.rowGrowthBatcher.dispose()
      cancelMediaBatch()
      teardownContentObserver()
      disposeDirectionalHistoryBrowser()
    }
  }, [engine, cancelMediaBatch, disposeDirectionalHistoryBrowser, teardownContentObserver])

  // ==========================================================================
  // EFFECT: Returned to the live edge → drop any stale directional-load anchor.
  // ==========================================================================
  // Feed the value-only window transition to the coordinator. This passive effect still runs after
  // the layout restore, so a newer load that shifts and reaches the tail in one commit reconciles
  // first; a no-shift tail load releases only its own generation.
  const releaseDirectionalWindow = () => {
    applyDirectionalReleaseDecision(
      engine.directional.observeLiveEdge(
        conversationId,
        windowAtLiveEdge,
      ) ?? { kind: 'none' },
    )
  }

  // EFFECT: Prepend complete (older messages loaded)
  // ==========================================================================
  //
  // This runs in useLayoutEffect so it happens BEFORE the browser paints.
  // We restore the user's visual position using element-based positioning,
  // falling back to distance-from-bottom math if the anchor element isn't found.

  const restoreDirectionalWindow = () => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const decision = engine.directional.observeWindow({
      conversationId,
      firstMessageId: firstMessageId ?? '',
      interiorPlacementVersion,
      request: directionalRequestFacts(positioningControllerRef, conversationId),
    }) ?? { kind: 'none' as const }
    if (decision.kind === 'none') return
    const saved = decision.snapshot

    // A directional load (older OR newer) landed iff the FIRST message id changed. Sliding window:
    // a load-older OR load-newer at the resident cap prepends/appends a batch AND evicts the
    // opposite end, so messageCount stays CONSTANT — the old `countIncreased` gate then waited
    // forever and the view jumped. firstId is the reliable signal: load-older makes it older;
    // load-newer evicts the oldest so it becomes newer. The anchor-based restore below is
    // direction-agnostic (it repositions the top-visible anchor, which survives either eviction —
    // the evicted rows are at the far, off-screen end). Under the cap, load-older still changes
    // firstId AND grows the count, so this is unchanged for the common case.
    //
    // The one shift that keeps the first id is a delayed arrival placed between resident rows under
    // the cap. It still moves every row below it, and the load's pending request makes the
    // controller refuse ambient insertion preservation, so the load restores its anchor for it now
    // and again when its batch lands (FLM-210). The coordinator reads it from the store's interior
    // placement version. A load whose request the controller refused, under an interaction hold for one,
    // holds nothing: the coordinator drops it and ambient insertion preservation keeps the shift.
    if (decision.kind === 'waiting') {
      debugLog('PREPEND WAITING', {
        messageCount,
        oldMessageCount: saved.oldMessageCount,
        firstMessageId,
        oldFirstId: saved.oldFirstId,
        interiorPlacementVersion,
        loadSettled: Boolean(saved.loadSettled),
        firstIdChanged: false,
      })
      return
    }

    if (decision.kind === 'dropped') {
      debugLog(
        saved.restored
          ? 'DIRECTIONAL HISTORY DROPPED (reader moved on before the load settled)'
          : 'DIRECTIONAL HISTORY DROPPED (no pending request: ambient handling holds the reader)',
        {
          oldFirstId: saved.oldFirstId,
          firstMessageId,
        },
      )
      return
    }

    // An interior arrival shifts the window before the load's own batch lands and spends the first
    // restore on it: at the resident bound by evicting the oldest row (FLM-204), under it by its
    // interior placement (FLM-210). The batch then lands as a second shift while the load is still
    // in flight: hold the same anchor across it with a fresh request, in this same pre-paint pass.
    let generation: number | null
    if (decision.kind === 'restart') {
      generation = restartDirectionalRestore(saved)
      debugLog('DIRECTIONAL HISTORY RESTART (window shifted again before the load settled)', {
        oldFirstId: saved.oldFirstId,
        firstMessageId,
        interiorPlacementVersion,
        generation,
      })
      if (generation === null) return
    } else {
      generation = decision.generation
    }

    // The controller performs the first write synchronously in this layout effect, preserving the
    // pre-paint landing. Its leased executor retains kinetic cancellation, anchor/fallback geometry,
    // clamp recovery, and the full late-measurement frame budget.
    positioningControllerRef.current?.reconcileDirectionalHistory({
      conversationId,
      generation,
      executor: buildDirectionalHistoryExecutor(saved),
    })

  }

  // ==========================================================================
  // EFFECT: New message arrives
  // ==========================================================================

  // The virtualizer queues a render when this write changes its window. Flush it in the layout
  // phase: a passive-effect write leaves work pending across synchronous backlog store updates,
  // which React counts as one nested update chain even when the messages keep advancing.
  const arrival = () => {
    const scroller = scrollerRef.current
    if (!scroller || !flow.hasInitialized || staticMode) return

    const atBottom = isAtBottomRef.current
    const baseline = engine.arrival.read()
    const decision = decideOnNewMessage({
      messageCount,
      baselineMessageCount: baseline.count,
      lastMessageId,
      baselineLastMessageId: baseline.lastMessageId,
      lastMessageIsOutgoing,
      atBottom,
      savedPositionPending: !!positioningControllerRef.current?.isSavedPositionPending(conversationId),
      directionalHistoryPending:
        !!positioningControllerRef.current?.isDirectionalHistoryPending(conversationId),
      windowAtLiveEdge: windowAtLiveEdge !== false,
      baselineWindowAtLiveEdge: baseline.windowAtLiveEdge,
    })

    const followOwnSend = () =>
      positioningControllerRef.current?.beginLiveEdgeRequest({
        conversationId,
        source: { kind: 'live-update', reason: 'outgoing-message' },
        executor: createLiveEdgeExecutor('new-message'),
      })

    const trace = {
      decision,
      messageCount,
      baselineCount: baseline.count,
      lastMessageId,
      baselineLastMessageId: baseline.lastMessageId,
      outgoing: lastMessageIsOutgoing,
      isAtBottom: atBottom,
      windowAtLiveEdge: windowAtLiveEdge !== false,
      baselineWindowAtLiveEdge: baseline.windowAtLiveEdge,
    }

    switch (decision) {
      case 'outgoing-during-restore':
        followOwnSend()
        assumeAwayFromBottom()
        debugLog('NEW MSG SKIP (restore pending)', trace)
        break
      case 'restore-pending':
        assumeAwayFromBottom()
        debugLog('NEW MSG SKIP (restore pending)', trace)
        break
      case 'outgoing-during-prepend':
        followOwnSend()
        debugLog('NEW MSG SKIP (prepend in progress)', trace)
        break
      case 'prepend-pending':
        debugLog('NEW MSG SKIP (prepend in progress)', trace)
        break
      case 'follow-outgoing': {
        assumeAtBottom()
        if (!followOwnSend()) emergencyLiveEdgeWrite()
        debugLog('NEW MSG SCROLL TO BOTTOM', {
          ...trace,
          scrollTopBefore: scroller.scrollTop,
          distFromBottomBefore: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        })
        break
      }
      case 'follow-incoming':
        reconcileLiveEdge('new-message', atBottom)
        debugLog('NEW MSG SCROLL TO BOTTOM', {
          ...trace,
          scrollTopBefore: scroller.scrollTop,
          distFromBottomBefore: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        })
        break
      case 'hold-incoming':
        debugLog('NEW MSG NO SCROLL (incoming, not at bottom)', trace)
        break
      case 'window-slid':
        // The load that slid the window holds the reading position; following the bottom row it
        // brought would pin the reader to the bottom of a window slid back into history.
        debugLog('NEW MSG NO SCROLL (window slid)', trace)
        break
      case 'no-bottom-row':
        // Logged rather than silent: this is the blind spot behind "I sent a message and it did
        // not scroll", where the row's props had not propagated by the time this effect fired.
        // A trace that says nothing cannot tell that apart from a decision.
        debugLog('NEW MSG (no bottom-row change)', trace)
        break
    }

    rebaseArrivalBaseline()
  }

  // ==========================================================================
  // EFFECT: Clean settle pin once a MAM catch-up completes
  // ==========================================================================

  // writePin above suppresses the forced repaint while isLoadingOlder is true (see pinBottomRun's
  // shouldForceRepaint doc) — a catch-up pages in merges every ~50-300ms, each moving scrollTop, and
  // WebKit isn't painting those intermediate positions anyway without the forced toggle. But once the
  // LAST merge lands, something has to force the final repaint or the view is stuck showing a stale
  // frame at the (geometrically correct) suppressed position. This fires exactly once on the
  // isLoadingOlder true -> false transition, while the reader is following the bottom, mirroring the
  // "new message" effect above but keyed on load completion rather than message-count growth (needed
  // because the last MAM page can land with no further count change once the switch effect's own
  // initial cache load already brought it in).
  const olderLoadFinished = () => {
    // The plan only emits this on a true -> false change outside static mode.
    if (isAtBottomRef.current) {
      reconcileLiveEdge('mam-catchup-complete', isAtBottomRef.current)
    }
  }

  // ==========================================================================
  // EFFECT: Reset marker scroll tracking when firstNewMessageId changes
  // ==========================================================================

  const rearmMarkerClear = () => {
    flow.userHasScrolledSinceMarker = false
  }

  // ==========================================================================
  // EFFECT: A resident row grew in place — keep the bottom glued (only when sticked)
  // ==========================================================================

  // A reaction, a link-preview or attachment fastening, a correction or a retraction grows (or
  // shrinks) a message row that is ALREADY rendered — without changing the message count or the
  // last-message id, so the new-message effect never sees it. The OGP fastening is the slowest of
  // them: it lands seconds after the send, once the metadata fetch and the round-trip complete.
  // While the reader is sticked to the bottom we keep the newest message glued to the bottom edge
  // and let the growth be absorbed ABOVE (previous messages scroll up) — rather than letting the row
  // growth shove the newest message down. This runs for a change on ANY resident row, not just the
  // last one: a row grown in the middle of the viewport would otherwise push everything below it
  // (including the newest message) down.
  //
  // We route through the controller-owned live-edge convergence that new messages and the typing
  // band use rather than a one-shot scrollToIndex, because the row's
  // ResizeObserver reports the grown height a frame or two AFTER the chip mounts — a single
  // synchronous pin would land on the pre-growth height and still let the bottom dip. The loop polls
  // scrollHeight per frame and re-pins instantly (no smooth easing, so nothing visibly animates),
  // converging in a handful of frames. It's pure imperative scroll work — no React re-render.
  //
  // Two safeguards keep it from ever fighting a scroll: (1) it's gated on geometry, not the
  // latchable isAtBottomRef — a reader scrolled up into history is never re-pinned (a stale-true
  // latch is what made a typing toggle "fight" the scroll in #918); (2) it fires only on an actual
  // row-height change WITHIN the same conversation, so a conversation switch / restore is never
  // disturbed.
  //
  // The gate must read the geometry from BEFORE the growth, which is why it subtracts the height
  // delta rather than measuring distance-from-bottom directly. By the time this layout effect runs
  // the row has already grown, and that growth lands in the distance: a ~260px preview card reads as
  // "260px from the bottom", i.e. further than the threshold, so a naive live-geometry gate refuses
  // to re-pin the very case it exists for. Worse, the post-commit geometry is not even self
  // consistent under virtualization — the grown row is absolutely positioned and overflows the
  // @tanstack spacer, so the row can hang below the fold while scrollHeight (still the pre-growth
  // spacer) reports a comfortable distance. Both engines reproduce this; see the fastening tests in
  // e2e/scroll-live-edge.ts. The viewport session is refreshed on every scroll event and by
  // every bottom pin, so it is the last geometry the reader actually saw.
  //
  // A signature change is consumed EXACTLY ONCE — nothing re-runs this effect for the same
  // signature — so every skip is final. That includes the skip taken while a pin loop already claims
  // the bottom, which is a bet that the running loop absorbs the growth itself. The claim
  // self-expires, so it can never latch permanently and suppress growths forever; but expiry does
  // not replay a growth already consumed. See the accepted-gap contract on rowGrowthDecision.
  // The plan emits this only for a changed signature in the same conversation (a switch rebaselines
  // and never re-pins; an unchanged signature is an unrelated render).
  const rowGrowth = () => {
    const scroller = scrollerRef.current
    if (!scroller || staticMode) return
    if (!virtualizer && commitInteractionQuickReaction()) return
    if (reconcileMessageTargetAfterResize()) return

    // Measure against the last geometry the reader actually saw, and keep the SIGN. A mounted list
    // is always at least a viewport tall, so a smaller baseline is a stale or not-yet-measured
    // snapshot — report null rather than a number, so the decision treats it as "unknown" instead of
    // trusting it. Trusting a bogus baseline would inflate the delta and make a scrolled-up reader
    // look as if they had been at the bottom, which is the harmful direction.
    const baseline =
      engine.session.snapshotFor(conversationId)?.geometry?.height ?? 0
    const active = positioningControllerRef.current?.snapshot().active
    const decision = decideRowGrowth({
      distanceFromBottom: getDistanceFromBottom(scroller),
      heightDelta:
        baseline >= scroller.clientHeight ? scroller.scrollHeight - baseline : null,
      atBottomThreshold: AT_BOTTOM_THRESHOLD,
      pinClaimHeld: pinBottomClaim().isHeld(),
      navigationInFlight: Boolean(
        active &&
        active.request.conversationId === live.conversationId &&
        active.request.desired.kind !== 'live-edge' &&
        active.phase.kind !== 'settled',
      ),
    })
    if (DEBUG) debugLog('ROW GROWTH signature decision', {
      decision, generation: active?.request.generation, pinClaimHeld: pinBottomClaim().isHeld(),
      distanceFromBottom: getDistanceFromBottom(scroller), baseline, height: scroller.scrollHeight,
    })
    if (decision === 'pin') live.reconcileLiveEdge('row-growth', true)
  }

  // ==========================================================================
  // EFFECT: Typing indicator appears — re-pin under the band it takes from the scrollport
  // ==========================================================================

  // The typing indicator is a band BELOW the scrollport (see MessageList), so showing it shrinks the
  // scroller by the band's height and leaves a reader who was sticked to the bottom that many pixels
  // short of it. The scroller's own ResizeObserver would also catch this, but only a frame later
  // (its correction is rAF-deferred, see the container-resize effect); re-pinning here, in the same
  // commit that mounts the band, avoids that frame of visible drift. Routed through the shared
  // controller-owned live-edge loop (the same convergence new messages use) so the virtualized path
  // re-windows rather than taking a raw scrollTop write. Two safeguards: a live-geometry gate (not
  // the latchable isAtBottomRef) and a same-conversation check. Only the false→true edge re-pins;
  // typing stopping GROWS the scroller back, which the browser clamps scrollTop for on its own.
  const typingIndicator = ({ sameConversation, hadTypingIndicator }: { sameConversation: boolean; hadTypingIndicator: boolean }, hasTypingIndicator: boolean) => {
    if (typingBandRef && positioningControllerRef.current?.hasInteractionHold()) return
    const scroller = scrollerRef.current
    const decision = decideTypingIndicator({
      staticMode,
      sameConversation,
      hasTypingIndicator,
      hadTypingIndicator,
      // No scroller is no geometry: report a distance nothing can be at the bottom of, so the
      // decision skips for the same reason a scrolled-up reader does.
      distanceFromBottom: scroller ? getDistanceFromBottom(scroller) : Number.POSITIVE_INFINITY,
      atBottomThreshold: AT_BOTTOM_THRESHOLD,
    })
    if (decision === 'skip') return

    reconcileLiveEdge('typing', decision === 'pin')
  }

  // ==========================================================================
  // EFFECT: Keyboard shortcuts
  // ==========================================================================

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Window shortcuts bypass the browser's inert subtree event targeting.
      if (scrollerRef.current?.closest('[inert]')) return
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return

      const mod = navigator.platform.includes('Mac') ? e.metaKey : e.ctrlKey

      if (e.key === 'End' || (mod && e.key === 'ArrowDown')) {
        e.preventDefault()
        scrollToBottom()
      }
      if (e.key === 'Home' || (mod && e.key === 'ArrowUp')) {
        e.preventDefault()
        scrollToTop()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [scrollToBottom, scrollToTop])

  // Public jump-to-last-read entry point: issue the controller-owned unread request conversation
  // entry uses, except that a landing inside the at-bottom band settles at the divider instead of
  // handing over to the live edge. No-op without a live marker.
  const scrollToMarker = useCallback(() => {
    if (!firstNewMessageId) return
    engine.session.recordUserInput(conversationId, Date.now())
    positioningControllerRef.current?.beginUnreadMarkerNavigation({
      conversationId,
      navigationFacts: {
        firstUnreadMessageId: firstNewMessageId,
        unreadMarkerNeedsVisit: true,
        unreadMarkerAlign: live.virtualizer ? 'start' : 'top-third',
      },
      executor: buildUnreadMarkerExecutor({ stayAtDivider: true }),
    })
  }, [firstNewMessageId, conversationId, buildUnreadMarkerExecutor])

  const lastUserInputAt = useCallback(
    () => engine.session.lastUserIntentAt(conversationId) ?? 0,
    [conversationId],
  )

  // Reconcile each committed layout, including arrivals that intentionally skip live-follow.
  const refreshInteractionHold = useStableCallback(() => {
    if (!staticMode && reconcileInteractionHold()) refreshScrollToBottomFab()
  })

  // ==========================================================================
  // COMMIT EVENTS - one pure plan, run in plan order
  // ==========================================================================
  //
  // Every value the old per-concern effects listed as dependencies goes into one facts object;
  // `planCommit` returns the ordered events the commit owes (commitPlan.ts, with its rule table in
  // docs/2026-07-23-scroll-positioning-contract.md). The layout effect runs the layout events before
  // paint and keeps the passive ones for the passive effect, which runs after the paint, as before.
  const getFacts = (hasTypingIndicator: boolean): CommitFacts => ({
    conversationId,
    messageCount,
    firstMessageId,
    lastMessageId,
    interiorPlacementVersion,
    windowAtLiveEdge,
    isLoadingOlder,
    isLoadingNewer,
    firstNewMessageId,
    readPointerId,
    syncedAnchor,
    targetMessageId,
    staticMode,
    lastMessageIsOutgoing,
    hasTypingIndicator,
    rowGrowthSignature,
    callbacks: {
      rebaseArrivalBaseline,
      assumeAtBottom,
      assumeAwayFromBottom,
      assumeEntryPosition,
      cancelMediaBatch,
      resetLiveEdgeRepaintDebt,
      resetPendingInput,
      createLiveEdgeExecutor,
      buildSavedPositionExecutor,
      buildUnreadMarkerExecutor,
      buildExplicitTargetExecutor,
      buildDirectionalHistoryExecutor,
      restartDirectionalRestore,
      applyDirectionalReleaseDecision,
      emergencyLiveEdgeWrite,
      reconcileLiveEdge,
      reconcileMessageTargetAfterResize,
    },
  })

  const runLayoutEvent = (event: CommitEvent, current: CommitFacts) => {
    switch (event.kind) {
      case 'enter-conversation': return enterConversation()
      case 'late-synced-read': return lateSyncedRead()
      case 'settle-divider': return settleDivider(event)
      case 'refresh-saved-position': return refreshSavedPosition()
      case 'refresh-live-edge': return refreshLiveEdge()
      case 'restore-directional-window': return restoreDirectionalWindow()
      case 'arrival': return arrival()
      case 'row-growth': return rowGrowth()
      case 'typing-indicator': return typingIndicator(event, current.hasTypingIndicator)
      case 'refresh-interaction-hold': return refreshInteractionHold()
    }
  }

  const runPassiveEvent = (event: CommitEvent) => {
    switch (event.kind) {
      case 'remember-read-position': return rememberReadPosition()
      case 'publish-committed': return publishCommitted()
      case 'log-mount': return logMount()
      case 'store-target': return syncStoreTarget()
      case 'release-directional-window': return releaseDirectionalWindow()
      case 'older-load-finished': return olderLoadFinished()
      case 'rearm-marker-clear': return rearmMarkerClear()
    }
  }

  // Child layout effects run before ours. On a shared commit, cleanup has removed
  // the listener, so the band only records visibility and the normal plan owns
  // ordering. On a band-only commit, run just the layout delta before paint.
  const bandVisible = useRef(false)
  const commitBand = useRef<((visible: boolean) => void) | null>(null)
  const onTypingBandLayout = useCallback((visible: boolean) => {
    bandVisible.current = visible
    commitBand.current?.(visible)
  }, [])

  useLayoutEffect(() => {
    const current = getFacts(hasTypingIndicator ?? bandVisible.current)
    const events = planCommit(flow.previousFacts, current)
    flow.previousFacts = current
    flow.passiveEvents = passiveEvents(events)
    for (const event of layoutEvents(events)) runLayoutEvent(event, current)
    commitBand.current = visible => {
      const previous = flow.previousFacts
      if (!previous) return
      // Changing names can wrap the pill without changing visibility. Keep a
      // pressed action and its captured tail clear on the first painted frame.
      if (previous.hasTypingIndicator === visible) return refreshInteractionHold()
      const next = { ...previous, hasTypingIndicator: visible }
      flow.previousFacts = next
      for (const event of layoutEvents(planCommit(previous, next))) runLayoutEvent(event, next)
    }
    return () => { commitBand.current = null }
  })

  useEffect(() => {
    const events = flow.passiveEvents
    flow.passiveEvents = []
    for (const event of events) runPassiveEvent(event)
  })

  // ==========================================================================
  // RETURN
  // ==========================================================================

  return {
    onTypingBandLayout,
    beginInteractionHold,
    activateInteractionQuickReaction,
    releaseInteractionHold,
    setInteractionMenuOpen,
    interactionMenuOpen,
    observeKeyboardNavigation,
    isAtBottom: () => isAtBottomRef.current,
    isFollowingLatest: () => {
      const geometry = engine.session.snapshotFor(conversationId)?.geometry
      return windowAtLiveEdge !== false && (pinBottomClaim().isHeld() ||
        (!!geometry && geometry.height >= geometry.client && geometry.height - geometry.client - geometry.top <= 1))
    },
    assumeAwayFromBottomForKeyboard: assumeAwayFromBottom,
    reassertUnreadMarker,
    setScrollContainerRef,
    contentWrapperRef: setContentRef,
    commitVirtualizerLayout,
    handleScroll,
    handleWheel,
    handleLoadEarlier,
    handleMediaLoad,
    handleRowLayoutChange,
    handleVirtualRowMeasuredGrowth,
    scrollToBottom,
    holdLiveEdgePin,
    scrollToTop,
    requestMessageTarget,
    showScrollToBottom,
    markerAboveViewport,
    bottomVisibleMessageId,
    scrollToMarker,
    lastUserInputAt,
  }
}
