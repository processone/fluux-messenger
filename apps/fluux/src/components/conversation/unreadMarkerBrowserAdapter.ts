import { noteScrollWrite } from './scrollGestureTelemetry'
import type { MessageVirtualizer } from './messageVirtualizer'
import type {
  PositionExecutionLease,
  PositionFrameLoop,
  UnreadMarkerExecutor,
} from './positioningController'
import type { UnreadMarkerRequest } from './scrollPositionModel'
import { deriveReachabilityForDesired } from './scrollPositionFacts'
import { findMessageRowElement } from './messageRowIdentity'
import { BOTTOM_PIN_TOLERANCE } from './liveEdgeBrowserAdapter'
import { AT_BOTTOM_THRESHOLD } from '@/utils/scrollStateManager'

export interface UnreadMarkerWindowFacts {
  hasRows: boolean
  windowAtLiveEdge: boolean
}

export interface UnreadMarkerPassiveContext {
  conversationId: string
  virtualizer: MessageVirtualizer | undefined
}

export interface UnreadMarkerBrowserAdapterOptions {
  getScroller: () => HTMLElement | null
  getVirtualizer: () => MessageVirtualizer | undefined
  getWindowFacts: () => UnreadMarkerWindowFacts
  getPassiveContext: () => UnreadMarkerPassiveContext
  beginLoop: (lease: PositionExecutionLease) => PositionFrameLoop | null
  setMeasuredAtBottom: (atLiveEdge: boolean) => void
  recordProgrammaticWrite: (conversationId: string) => void
  /** Re-reads live geometry for presentation that otherwise follows scroll events only. */
  refreshScrollPresentation?: () => void
  log?: (action: string, data?: Record<string, unknown>) => void
  /**
   * Set for Jump to last read, which returns the reader to the divider. A landing then resolves at
   * the live edge, handing the visit over to a bottom pin, only within the pin's own tolerance of
   * the bottom, where the landing already is the latest message; elsewhere in the at-bottom band the
   * pin would scroll the divider away, so the visit settles at the divider. Without it, any landing
   * inside the band goes on to the latest message, as entry and the first Scroll to bottom press
   * need: the band hides the Scroll to bottom button, so settling short of the bottom would leave
   * no press to finish on.
   */
  stayAtDivider?: boolean
}

export class UnreadMarkerBrowserAdapter {
  constructor(private readonly options: UnreadMarkerBrowserAdapterOptions) {}

  createExecutor(
    liveEdge: UnreadMarkerExecutor['liveEdge'],
  ): UnreadMarkerExecutor {
    return {
      liveEdge,
      reachability: (desired) => {
        const facts = this.options.getWindowFacts()
        return deriveReachabilityForDesired({
          desired,
          hasRows: facts.hasRows,
          windowAtLiveEdge: facts.windowAtLiveEdge,
          virtualizer: this.options.getVirtualizer(),
          scroller: this.options.getScroller(),
          loadAround: 'unavailable',
          canRecenter: false,
        })
      },
      beginLoop: (lease) => this.options.beginLoop(lease),
      readGeometry: () => {
        const scroller = this.options.getScroller()
        return scroller
          ? {
              scrollTop: scroller.scrollTop,
              contentHeight: scroller.scrollHeight,
              pendingFling: this.options.getVirtualizer()?.hasPendingFling?.() === true,
            }
          : null
      },
      positionFrame: (request, lease) => this.positionFrame(request, lease),
      complete: (request, outcome) => {
        this.options.refreshScrollPresentation?.()
        const scroller = this.options.getScroller()
        this.options.log?.('UNREAD MARKER: controller loop finished', {
          conversationId: request.conversationId,
          generation: request.generation,
          markerId: request.desired.messageId,
          outcome,
          scrollTop: scroller?.scrollTop ?? null,
          distanceFromBottom: scroller
            ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
            : null,
        })
      },
    }
  }

  private positionFrame(
    request: UnreadMarkerRequest,
    lease: PositionExecutionLease,
  ): ReturnType<UnreadMarkerExecutor['positionFrame']> {
    if (!lease.isCurrent()) return { kind: 'unavailable' }
    const scroller = this.options.getScroller()
    if (!scroller) return { kind: 'unavailable' }

    // Entry waits until the passive latest-value handoff has installed the new conversation's
    // virtualizer. The synchronous render ref can still describe a transient pre-paint window.
    const passive = this.options.getPassiveContext()
    if (passive.conversationId !== request.conversationId) {
      return { kind: 'waiting' }
    }

    const virtualizer = passive.virtualizer
    const markerId = request.desired.messageId
    const markerIndex = virtualizer
      ? virtualizer.getIndexForMessageId(markerId)
      : null
    let offset: number | null = null
    if (virtualizer) {
      if (markerIndex === null) {
        // An empty virtualizer is still hydrating. Once it has rows, an unindexed divider names a
        // message outside the resident slice and must transfer to the live-edge fallback.
        return virtualizer.itemCount === 0
          ? { kind: 'waiting' }
          : { kind: 'unavailable' }
      }
      offset = virtualizer.getOffsetForMessageId(markerId)
    } else {
      const element = findMessageRowElement(scroller, markerId)
      if (element) offset = element.offsetTop
    }
    if (offset === null) return { kind: 'waiting' }

    // Avoid scrollTop=0, which is the explicit load-older threshold. An unread divider near the
    // resident start retains the established live-edge fallback instead.
    if (offset <= scroller.clientHeight / 3) {
      return { kind: 'unavailable' }
    }
    if (!lease.isCurrent()) return { kind: 'unavailable' }

    // A released iOS fling holds the virtualizer's write until it ends, and the list keeps moving
    // with the fling meanwhile.
    let held = false
    if (virtualizer && markerIndex !== null) {
      const write = virtualizer.scrollToIndex(markerIndex, { align: 'start', owner: lease.owner })
      held = write.outcome().status === 'queued'
    } else {
      const top = request.desired.align === 'top-third'
        ? Math.max(0, offset - scroller.clientHeight / 3)
        : offset
      scroller.scrollTop = top
      noteScrollWrite('navigation')
    }

    const scrollTop = scroller.scrollTop
    const distanceFromBottom =
      scroller.scrollHeight - scrollTop - scroller.clientHeight
    this.options.setMeasuredAtBottom(distanceFromBottom < AT_BOTTOM_THRESHOLD)
    // The pin tolerance is a cutoff on this measured landing, not a bound on how far the pin moves
    // the list once layout changes.
    const atLiveEdge = this.options.stayAtDivider
      ? distanceFromBottom <= BOTTOM_PIN_TOLERANCE
      : distanceFromBottom < AT_BOTTOM_THRESHOLD
    this.options.recordProgrammaticWrite(request.conversationId)
    // A landing whose content grows below an unmoved scrollTop delivers no scroll event.
    this.options.refreshScrollPresentation?.()
    this.options.log?.('UNREAD MARKER: controller positioned frame', {
      conversationId: request.conversationId,
      generation: request.generation,
      markerId,
      markerIndex,
      offset,
      scrollTop,
      distanceFromBottom,
      atLiveEdge,
      held,
    })
    return held ? { kind: 'held' } : { kind: 'positioned', scrollTop, atLiveEdge }
  }
}
