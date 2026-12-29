import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AT_BOTTOM_THRESHOLD, type ScrollAnchor } from '@/utils/scrollStateManager'
import type { MessageVirtualizer } from './messageVirtualizer'
import {
  PositioningController,
  type DirectionalHistoryExecutor,
  type DirectionalHistoryFrameResult,
  type ExplicitTargetExecutor,
  type ExplicitTargetFrameResult,
  type LiveEdgeExecutor,
  type LiveEdgeFrameResult,
  type AnchorPreservationExecutor,
  type AnchorPreservationFrameResult,
  type PositionExecutionLease,
  type PositionRequestDraft,
  type ResidentTopExecutor,
  type SavedPositionExecutionLease,
  type SavedPositionExecutor,
  type SavedPositionFrameResult,
  type UnreadMarkerExecutor,
  type UnreadMarkerFrameResult,
} from './positioningController'
import {
  deriveAtLiveEdge,
  deriveEntryPositionFacts,
  deriveGlobalLiveEdgeReachability,
  deriveLiveEdgeNavigationFacts,
  deriveTargetReachability,
  readScrollGeometry,
} from './scrollPositionFacts'
import {
  getScrollShadowSnapshot,
  resetScrollShadowDiagnostics,
  runScrollShadowSafely,
} from './scrollPositionShadow'
import {
  messageFraction,
  pixelOffset,
  type BottomFractionAnchorPosition,
  type DirectionalHistoryRequest,
  type ReachabilityFacts,
  type LiveEdgePosition,
  type SavedPositionRequest,
} from './scrollPositionModel'

const conversationId = 'room@example.test'
const liveEdge: LiveEdgePosition = { kind: 'live-edge', follow: true }

function liveEntryFacts() {
  return deriveEntryPositionFacts({
    syncedLiveEdge: false,
    savedAnchor: null,
    savedOffsetPx: null,
  })
}

function liveReachability() {
  return deriveGlobalLiveEdgeReachability({
    hasRows: true,
    windowAtLiveEdge: true,
  })
}

function inertLiveEdgeExecutor(
  positionFrame: LiveEdgeExecutor['positionFrame'] = () => ({
    kind: 'positioned',
    scrollTop: 1000,
    atLiveEdge: true,
    wrote: true,
    reassert: false,
  }),
): LiveEdgeExecutor {
  return {
    reachability: liveReachability,
    beginLoop: () => null,
    positionFrame,
    complete: () => {},
  }
}

function observeLiveEntry(controller: PositioningController, id = conversationId) {
  return controller.observeEntry({
    event: 'entry',
    conversationId: id,
    entryFacts: liveEntryFacts(),
    reachability: () => liveReachability(),
    actual: { desired: liveEdge, phase: 'positioning' },
  })
}

beforeEach(() => {
  resetScrollShadowDiagnostics()
})

describe('positioning controller shadow mode', () => {
  it('swallows and counts invalid shadow facts without blocking the live path', () => {
    const valid = runScrollShadowSafely({
      event: 'valid-entry-facts',
      conversationId,
      fallback: null,
      observe: () => liveEntryFacts(),
    })
    expect(valid).not.toBeNull()
    expect(getScrollShadowSnapshot().instrumentationErrorCount).toBe(0)

    const invalid = runScrollShadowSafely({
      event: 'invalid-entry-facts',
      conversationId,
      fallback: null,
      observe: () => deriveEntryPositionFacts({
        syncedLiveEdge: false,
        savedAnchor: {
          messageId: 'zero-height-row',
          fraction: Number.NaN,
        },
        savedOffsetPx: null,
      }),
    })

    // Calling the strict fact adapter directly would throw and abort the entry effect.
    expect(invalid).toBeNull()
    expect(getScrollShadowSnapshot()).toMatchObject({
      instrumentationErrorCount: 1,
      instrumentationErrors: [{
        event: 'invalid-entry-facts',
        conversationId,
      }],
    })
  })

  it('mints strictly increasing generations across controllers and conversation switches', () => {
    const firstController = new PositioningController()
    const first = observeLiveEntry(firstController)
    const switched = observeLiveEntry(firstController, 'next-room@example.test')
    const remountedController = new PositioningController()
    const remounted = observeLiveEntry(remountedController)

    // A per-instance counter reset would make the remounted generation equal the first.
    expect(first?.generation).toBeGreaterThan(0)
    expect(switched!.generation).toBeGreaterThan(first!.generation)
    expect(remounted!.generation).toBeGreaterThan(switched!.generation)
    expect(getScrollShadowSnapshot()).toMatchObject({
      generationCount: 3,
      divergenceCount: 0,
    })
  })

  it('derives live-edge truth from current geometry, not a stale at-bottom latch', () => {
    const geometry = readScrollGeometry({
      scrollTop: 100,
      scrollHeight: 1200,
      clientHeight: 500,
    } as HTMLElement)
    const staleIsAtBottomLatch = true

    // Control: using the stale latch would return true; geometry is 600px from the bottom.
    expect(staleIsAtBottomLatch).toBe(true)
    expect(geometry.distanceFromBottom).toBe(600)
    expect(deriveAtLiveEdge(geometry, AT_BOTTOM_THRESHOLD)).toBe(false)
  })

  it('rejects request/fact mismatches instead of converting them to warn-and-stop', () => {
    const controller = new PositioningController()
    const liveDraft: PositionRequestDraft = {
      source: { kind: 'entry', reason: 'live-edge' },
      desired: liveEdge,
    }
    const rejected = controller.observeRequest({
      event: 'bad-live-facts',
      conversationId,
      draft: liveDraft,
      reachability: {
        kind: 'available',
        index: 4,
        mounted: true,
        placement: 'viable',
      },
      actual: { desired: null, phase: 'idle' },
    })

    // A generic resolver would accept this and return unavailable(warn-and-stop).
    expect(rejected).toBeNull()
    expect(controller.snapshot().currentConversationId).toBeNull()
    const anchoredController = new PositioningController()
    const rejectedAnchor = anchoredController.observeRequest({
      event: 'bad-anchor-facts',
      conversationId,
      draft: {
        source: { kind: 'entry', reason: 'saved-position' },
        desired: {
          kind: 'anchor',
          messageId: 'message-20',
          placement: {
            kind: 'bottom-fraction',
            fraction: messageFraction(0.75),
          },
        },
        onUnavailable: { kind: 'live-edge' },
      },
      reachability: liveReachability(),
      actual: { desired: null, phase: 'idle' },
    })
    expect(rejectedAnchor).toBeNull()
    expect(anchoredController.snapshot().currentConversationId).toBeNull()
    expect(getScrollShadowSnapshot()).toMatchObject({
      decisionCount: 2,
      divergenceCount: 0,
    })
  })

  it('preserves synced-live-edge precedence over a saved anchor', () => {
    const trace = { conversationId: 'live', savedAnchor: { messageId: 'previous', fraction: 1 }, savedOffsetPx: 100, firstUnreadMessageId: 'next' }
    const persisted: ScrollAnchor = trace.savedAnchor
    const controller = new PositioningController()
    const request = controller.observeEntry({
      event: 'synced-entry',
      conversationId: trace.conversationId,
      entryFacts: deriveEntryPositionFacts({
        syncedLiveEdge: true,
        savedAnchor: persisted,
        savedOffsetPx: trace.savedOffsetPx,
        firstUnreadMessageId: trace.firstUnreadMessageId,
      }),
      reachability: () => liveReachability(),
      actual: { desired: liveEdge, phase: 'positioning' },
    })

    // A saved-first implementation would select the trace's msg-5 anchor instead.
    expect(request?.source).toEqual({ kind: 'entry', reason: 'synced-live-edge' })
    expect(request?.desired).toEqual(liveEdge)
    expect(getScrollShadowSnapshot().divergenceCount).toBe(0)
  })

  it('allows outgoing send to supersede media preservation', () => {
    const trace = { conversationId: 'media', anchor: { messageId: 'photo', fraction: 0.5, index: 3 } }
    const mediaAnchor: BottomFractionAnchorPosition = {
      kind: 'anchor',
      messageId: trace.anchor.messageId,
      placement: {
        kind: 'bottom-fraction',
        fraction: messageFraction(trace.anchor.fraction),
      },
    }
    const controller = new PositioningController()
    observeLiveEntry(controller, trace.conversationId)
    const mediaDraft: PositionRequestDraft = {
      source: { kind: 'media-preservation', reason: 'remeasure' },
      desired: mediaAnchor,
      onUnavailable: { kind: 'warn-and-stop' },
    }
    controller.observeRequest({
      event: 'media-preservation',
      conversationId: trace.conversationId,
      draft: mediaDraft,
      reachability: {
        kind: 'available',
        index: trace.anchor.index,
        mounted: true,
        placement: 'viable',
      },
      actual: { desired: mediaAnchor, phase: 'positioning' },
    })
    const outgoing = controller.observeRequest({
      event: 'outgoing-after-media',
      conversationId: trace.conversationId,
      draft: {
        source: { kind: 'live-update', reason: 'outgoing-message' },
        desired: liveEdge,
      },
      reachability: liveReachability(),
      actual: { desired: liveEdge, phase: 'positioning' },
    })

    // Wrongly treating every preservation source as blocking would return null.
    expect(outgoing?.source).toEqual({
      kind: 'live-update',
      reason: 'outgoing-message',
    })
    expect(getScrollShadowSnapshot().divergenceCount).toBe(0)
  })

  it('releases outgoing suppression after the first saved-position write, before settle', () => {
    const trace = { conversationId: 'restore', anchor: { messageId: 'saved', fraction: 0.5, index: 4 }, savedOffsetPx: 400 }
    const traceAnchor: BottomFractionAnchorPosition = {
      kind: 'anchor',
      messageId: trace.anchor.messageId,
      placement: {
        kind: 'bottom-fraction',
        fraction: messageFraction(trace.anchor.fraction),
      },
    }
    const controller = new PositioningController()
    const saved = controller.observeEntry({
      event: 'saved-entry',
      conversationId: trace.conversationId,
      entryFacts: deriveEntryPositionFacts({
        syncedLiveEdge: false,
        savedAnchor: trace.anchor,
        savedOffsetPx: trace.savedOffsetPx,
      }),
      reachability: () => ({
        kind: 'available',
        index: trace.anchor.index,
        mounted: true,
        placement: 'viable',
      }),
      actual: { desired: traceAnchor, phase: 'positioning' },
    })
    const dropped = controller.observeRequest({
      event: 'outgoing-before-landing',
      conversationId: trace.conversationId,
      draft: {
        source: { kind: 'live-update', reason: 'outgoing-message' },
        desired: liveEdge,
      },
      reachability: liveReachability(),
      actual: { desired: null, phase: 'idle' },
    })
    controller.markPositionApplied(trace.conversationId, saved!.generation)
    const accepted = controller.observeRequest({
      event: 'outgoing-after-landing',
      conversationId: trace.conversationId,
      draft: {
        source: { kind: 'live-update', reason: 'outgoing-message' },
        desired: liveEdge,
      },
      reachability: liveReachability(),
      actual: { desired: liveEdge, phase: 'positioning' },
    })

    // Waiting for settled instead of position-applied would reject both attempts.
    expect(dropped).toBeNull()
    expect(accepted).not.toBeNull()
    expect(getScrollShadowSnapshot().divergenceCount).toBe(0)
  })

  it('rejects stale deactivation generations', () => {
    const controller = new PositioningController()
    const first = observeLiveEntry(controller, 'first-room@example.test')
    const current = observeLiveEntry(controller, conversationId)

    controller.deactivate('first-room@example.test', first!.generation)
    expect(controller.snapshot().currentConversationId).toBe(conversationId)

    controller.deactivate(conversationId, first!.generation)
    expect(controller.snapshot().currentConversationId).toBe(conversationId)

    controller.deactivate(conversationId, current!.generation)
    expect(controller.snapshot().currentConversationId).toBeNull()
  })
})

describe('positioning controller resident-top ownership', () => {
  function residentTopHarness(
    initialReachability: ReachabilityFacts = {
      kind: 'available',
      index: 0,
      mounted: true,
      placement: 'viable',
    },
  ) {
    const callbacks: Array<() => void> = []
    const leases: PositionExecutionLease[] = []
    const start = vi.fn(() => ({ kind: 'started' as const }))
    const finish = vi.fn()
    const recordFrame = vi.fn()
    const complete = vi.fn()
    let scrollTop = 640
    const executor: ResidentTopExecutor = {
      reachability: () => initialReachability,
      beginLoop: (lease) => {
        leases.push(lease)
        return {
          schedule: (callback) => callbacks.push(callback),
          recordFrame,
          finish,
        }
      },
      start,
      positionFrame: () => scrollTop,
      complete,
    }
    return {
      executor,
      callbacks,
      leases,
      start,
      finish,
      recordFrame,
      complete,
      setScrollTop: (value: number) => {
        scrollTop = value
      },
      runFrame: () => {
        const callback = callbacks.shift()
        expect(callback).toBeDefined()
        callback!()
      },
    }
  }

  it('starts one smooth navigation and only observes until resident top settles', () => {
    const harness = residentTopHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginResidentTopNavigation({
      conversationId,
      executor: harness.executor,
    })

    expect(request).not.toBeNull()
    expect(harness.start).toHaveBeenCalledTimes(1)
    expect(controller.snapshot().active?.phase).toEqual({
      kind: 'position-applied',
    })

    for (const scrollTop of [640, 100, 1, 0]) {
      harness.setScrollTop(scrollTop)
      harness.runFrame()
    }

    expect(harness.start).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ desired: { kind: 'resident-top' } }),
      'settled',
    )
    expect(harness.recordFrame).toHaveBeenCalledWith(true)
    expect(harness.recordFrame).toHaveBeenLastCalledWith(false)
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  // FLM-252: Home owns a released fling's leftover movement until it settles or the reader takes over.
  it('reports pending navigation while Home is current', () => {
    const harness = residentTopHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
    controller.beginResidentTopNavigation({ conversationId, executor: harness.executor })
    expect(controller.hasPendingNavigation(conversationId)).toBe(true)
    expect(controller.hasPendingNavigation('another-room')).toBe(false)
    for (const scrollTop of [640, 100, 1, 0]) {
      harness.setScrollTop(scrollTop)
      harness.runFrame()
    }
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)

    controller.beginResidentTopNavigation({ conversationId, executor: harness.executor })
    expect(controller.hasPendingNavigation(conversationId)).toBe(true)
    controller.observeUserInput(conversationId)
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
  })

  it('does not treat follow-live rearming from measured movement as an explicit command', () => {
    const accepted = vi.fn()
    const controller = new PositioningController(undefined, accepted)
    observeLiveEntry(controller)
    controller.observeUserScroll(conversationId, -500, false)
    controller.observeUserScroll(conversationId, 500, true)
    expect(controller.snapshot().active?.request.desired.kind).toBe('live-edge')
    expect(accepted).not.toHaveBeenCalled()
  })

  it('notifies accepted navigation once before execution, excluding rejected commands and entry', () => {
    const accepted = vi.fn()
    const controller = new PositioningController(undefined, accepted)
    const harness = residentTopHarness()
    observeLiveEntry(controller)
    expect(accepted).not.toHaveBeenCalled()
    expect(controller.beginResidentTopNavigation({
      conversationId: 'another-room', executor: harness.executor,
    })).toBeNull()
    expect(accepted).not.toHaveBeenCalled()
    harness.start.mockImplementation(() => {
      expect(accepted).toHaveBeenCalledExactlyOnceWith(conversationId)
      return { kind: 'started' }
    })
    controller.beginResidentTopNavigation({ conversationId, executor: harness.executor })
    harness.setScrollTop(0)
    harness.runFrame()
    harness.runFrame()
    expect(accepted).toHaveBeenCalledExactlyOnceWith(conversationId)
  })

  it('cancels resident-top observation on genuine user input', () => {
    const harness = residentTopHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginResidentTopNavigation({
      conversationId,
      executor: harness.executor,
    })
    const staleFrame = harness.callbacks.shift()!

    controller.observeUserInput(conversationId)
    staleFrame()

    expect(harness.start).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ generation: request!.generation }),
      'user-takeover',
    )
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.leases[0].isCurrent()).toBe(false)
    expect(controller.snapshot().active).toBeNull()
    expect(controller.snapshot().watermark).toBe(request!.generation)
  })

  it('deactivates resident-top before its queued frame can observe the old conversation', () => {
    const harness = residentTopHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginResidentTopNavigation({
      conversationId,
      executor: harness.executor,
    })
    const staleFrame = harness.callbacks.shift()!

    controller.deactivate(conversationId, request!.generation)
    staleFrame()

    expect(harness.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ generation: request!.generation }),
      'superseded',
    )
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.leases[0].isCurrent()).toBe(false)
    expect(controller.snapshot()).toEqual(
      expect.objectContaining({
        currentConversationId: null,
        active: null,
        watermark: request!.generation,
      }),
    )
  })

  it('finishes resident-top as superseded before a queued frame can settle it', () => {
    const harness = residentTopHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginResidentTopNavigation({
      conversationId,
      executor: harness.executor,
    })
    const staleFrame = harness.callbacks.shift()!

    const newer = controller.beginLiveEdgeRequest({
      conversationId,
      source: { kind: 'user-navigation', reason: 'live-edge' },
      executor: inertLiveEdgeExecutor(),
    })
    staleFrame()

    expect(newer!.generation).toBeGreaterThan(request!.generation)
    expect(harness.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ generation: request!.generation }),
      'superseded',
    )
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.leases[0].isCurrent()).toBe(false)
    expect(controller.snapshot().watermark).toBe(newer!.generation)
  })

  it('ends best-effort after 120 observations without restarting the smooth write', () => {
    const harness = residentTopHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginResidentTopNavigation({
      conversationId,
      executor: harness.executor,
    })

    for (let frame = 0; frame < 120; frame += 1) {
      harness.setScrollTop(500)
      harness.runFrame()
    }

    expect(harness.start).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ generation: request!.generation }),
      'best-effort',
    )
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it('does not retain a resident-top owner for an empty window', () => {
    const harness = residentTopHarness({ kind: 'empty-window' })
    const controller = new PositioningController()
    observeLiveEntry(controller)

    const request = controller.beginResidentTopNavigation({
      conversationId,
      executor: harness.executor,
    })

    expect(request).toBeNull()
    expect(harness.start).not.toHaveBeenCalled()
    expect(controller.snapshot().active?.request.desired).toEqual(liveEdge)
  })
})

describe('positioning controller live-edge ownership', () => {
  function liveEdgeHarness(
    reachability: ReachabilityFacts = liveReachability(),
  ) {
    const callbacks: Array<() => void> = []
    const finish = vi.fn()
    const recordFrame = vi.fn()
    const complete = vi.fn()
    const leases: PositionExecutionLease[] = []
    let frameResult: LiveEdgeFrameResult = {
      kind: 'positioned',
      scrollTop: 1000,
      atLiveEdge: true,
      wrote: false,
      reassert: true,
    }
    const positionFrame = vi.fn(() => frameResult)
    const executor: LiveEdgeExecutor = {
      reachability: () => reachability,
      beginLoop: (lease) => {
        leases.push(lease)
        return {
          schedule: (callback) => callbacks.push(callback),
          recordFrame,
          finish,
        }
      },
      positionFrame,
      complete,
    }
    return {
      callbacks,
      complete,
      executor,
      finish,
      leases,
      positionFrame,
      recordFrame,
      runFrame: () => {
        const callback = callbacks.shift()
        expect(callback).toBeDefined()
        callback!()
      },
      setFrameResult: (result: LiveEdgeFrameResult) => {
        frameResult = result
      },
    }
  }

  it.each([false, true])('settles sampled live-edge movement atLiveEdge=%s', atLiveEdge => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({ conversationId, entryFacts: liveEntryFacts(), executor: harness.executor })
    controller.observeUserScroll(conversationId, 0, false)
    expect(harness.complete).not.toHaveBeenCalled()
    controller.observeUserScroll(conversationId, -500, atLiveEdge)
    expect(harness.complete).toHaveBeenCalledWith(request, 'user-takeover')
    harness.runFrame()
    expect(harness.positionFrame).toHaveBeenCalledOnce()
    expect(controller.snapshot().active).toEqual(atLiveEdge ? { request, phase: { kind: 'settled' } } : null)
    expect(controller.reconcileLiveEdge({ conversationId, executor: harness.executor, rearmEligibleFromGeometry: false })).toBe(atLiveEdge)
  })

  it('corrects the entry gap on the same loop and leaves a later append alone', () => {
    const controller = new PositioningController()
    const entry = liveEdgeHarness()
    const request = controller.beginLiveEdgeEntry({ conversationId, entryFacts: liveEntryFacts(), executor: entry.executor })!
    const layout = { request, following: true, distanceFromBottom: () => 10, onRelease: vi.fn() }
    controller.reconcileAfterLayout({ ...layout, following: false })
    controller.reconcileAfterLayout({ ...layout, distanceFromBottom: () => 0 })
    expect(entry.positionFrame).toHaveBeenCalledOnce()
    controller.reconcileAfterLayout(layout)
    expect(entry.positionFrame).toHaveBeenCalledTimes(2)
    expect(entry.callbacks).toHaveLength(1)
    expect(entry.finish).not.toHaveBeenCalled()

    const append = liveEdgeHarness()
    controller.reconcileLiveEdge({ conversationId, executor: append.executor, rearmEligibleFromGeometry: false })
    controller.reconcileAfterLayout(layout)
    expect(append.positionFrame).toHaveBeenCalledOnce()
    expect(append.callbacks).toHaveLength(1)
    expect(layout.onRelease).not.toHaveBeenCalled()
  })

  it('applies synchronously, then settles after exactly eight stable frames', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })

    expect(request).not.toBeNull()
    expect(harness.positionFrame).toHaveBeenCalledTimes(1)
    expect(controller.snapshot().active?.phase).toEqual({
      kind: 'position-applied',
    })
    for (let frame = 0; frame < 7; frame += 1) harness.runFrame()
    expect(controller.snapshot().active?.phase).toEqual({
      kind: 'position-applied',
    })
    harness.runFrame()

    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
    expect(harness.recordFrame).toHaveBeenCalledTimes(8)
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenCalledWith(request, 'settled')
  })

  it('resets convergence when late measurement growth requires another pin', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })

    for (let frame = 0; frame < 7; frame += 1) harness.runFrame()
    harness.setFrameResult({
      kind: 'positioned',
      scrollTop: 1200,
      atLiveEdge: true,
      wrote: true,
      reassert: true,
    })
    harness.runFrame()
    harness.setFrameResult({
      kind: 'positioned',
      scrollTop: 1200,
      atLiveEdge: true,
      wrote: false,
      reassert: true,
    })
    for (let frame = 0; frame < 7; frame += 1) harness.runFrame()
    expect(controller.snapshot().active?.phase).not.toEqual({
      kind: 'settled',
    })
    harness.runFrame()
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it('finishes best-effort after the exact 60-frame legacy budget', () => {
    const harness = liveEdgeHarness()
    harness.setFrameResult({
      kind: 'positioned',
      scrollTop: 1000,
      atLiveEdge: false,
      wrote: true,
      reassert: true,
    })
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })

    for (let frame = 0; frame < 60; frame += 1) harness.runFrame()
    expect(harness.positionFrame).toHaveBeenCalledTimes(61)
    expect(harness.complete).not.toHaveBeenCalled()
    harness.runFrame()
    expect(harness.positionFrame).toHaveBeenCalledTimes(61)
    expect(harness.complete).toHaveBeenCalledWith(request, 'best-effort')
  })

  // FLM-255: with a scrollbar that takes space, the iOS library cannot end a released fling at
  // return-to-latest's first write and holds every write until the fling ends: 75 frames after the
  // first one in a WebKit replay. The loop's own 60 frames ran out first, and its held write was
  // refused. The fling, not the loop, decides when a held write lands.
  it('lands return-to-latest after a fling that holds its write past its frames', () => {
    const harness = liveEdgeHarness()
    harness.setFrameResult({ kind: 'held' })
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginLiveEdgeNavigation({
      conversationId,
      navigationFacts: { unreadMarkerNeedsVisit: false, unreadMarkerAlign: 'start' },
      executor: harness.executor,
    })
    for (let frame = 0; frame < 75; frame += 1) harness.runFrame()
    expect(harness.complete).not.toHaveBeenCalled()

    harness.setFrameResult({ kind: 'positioned', scrollTop: 9232, atLiveEdge: true, wrote: false, reassert: true })
    while (harness.callbacks.length) harness.runFrame()
    expect(harness.complete).toHaveBeenCalledWith(request, 'settled')
  })

  it('still ends return-to-latest whose write stays held', () => {
    const harness = liveEdgeHarness()
    harness.setFrameResult({ kind: 'held' })
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginLiveEdgeNavigation({
      conversationId,
      navigationFacts: { unreadMarkerNeedsVisit: false, unreadMarkerAlign: 'start' },
      executor: harness.executor,
    })
    for (let frame = 0; frame < 10_000 && harness.callbacks.length; frame += 1) harness.runFrame()
    expect(harness.complete).toHaveBeenCalledWith(request, 'best-effort')
  })

  it('restarts a content stimulus under the same generation and drops the stale frame', () => {
    const first = liveEdgeHarness()
    const second = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: first.executor,
    })!
    const staleFrame = first.callbacks.shift()!

    expect(controller.reconcileLiveEdge({
      conversationId,
      executor: second.executor,
      rearmEligibleFromGeometry: true,
    })).toBe(true)
    expect(controller.snapshot().active?.request.generation).toBe(
      request.generation,
    )
    expect(first.complete).toHaveBeenCalledWith(request, 'restarted')
    expect(first.finish).toHaveBeenCalledOnce()
    expect(second.positionFrame).toHaveBeenCalledTimes(1)

    staleFrame()
    expect(first.positionFrame).toHaveBeenCalledTimes(1)
    expect(second.positionFrame).toHaveBeenCalledTimes(1)
  })

  // FLM-252: return-to-latest owns a released fling's leftover movement until it first settles.
  // Entry, follow-live re-pins and other live-edge requests are maintenance and never do.
  it('reports pending navigation only for return-to-latest before its first settle', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    controller.beginLiveEdgeEntry({ conversationId, entryFacts: liveEntryFacts(), executor: harness.executor })
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)

    const navigationFacts = { unreadMarkerNeedsVisit: false, unreadMarkerAlign: 'start' } as const
    controller.beginLiveEdgeNavigation({ conversationId, navigationFacts, executor: harness.executor })
    expect(controller.hasPendingNavigation(conversationId)).toBe(true)
    expect(controller.hasPendingNavigation('another-room')).toBe(false)
    expect(controller.reconcileLiveEdge({ conversationId, executor: harness.executor, rearmEligibleFromGeometry: true }))
      .toBe(true)
    expect(controller.hasPendingNavigation(conversationId), 'a restart before landing is still the navigation').toBe(true)

    while (harness.callbacks.length) harness.runFrame()
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
    expect(controller.reconcileLiveEdge({ conversationId, executor: harness.executor, rearmEligibleFromGeometry: true }))
      .toBe(true)
    expect(harness.callbacks.length, 'the follow-live re-pin owns the pixels').toBeGreaterThan(0)
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)

    controller.beginLiveEdgeRequest({
      conversationId, source: { kind: 'live-update', reason: 'outgoing-message' }, executor: harness.executor,
    })
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)

    controller.beginLiveEdgeNavigation({ conversationId, navigationFacts, executor: harness.executor })
    expect(controller.hasPendingNavigation(conversationId)).toBe(true)
    controller.observeUserInput(conversationId)
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
  })

  it('does not report follow re-armed by reader movement as pending navigation', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const navigation = controller.beginLiveEdgeNavigation({
      conversationId,
      navigationFacts: { unreadMarkerNeedsVisit: false, unreadMarkerAlign: 'start' },
      executor: harness.executor,
    })!
    controller.observeUserScroll(conversationId, -10, true)
    expect(controller.snapshot().active?.request.source, 'the re-armed follow shares the navigation source')
      .toEqual(navigation.source)
    expect(controller.reconcileLiveEdge({ conversationId, executor: harness.executor, rearmEligibleFromGeometry: true }))
      .toBe(true)
    expect(harness.callbacks.length).toBeGreaterThan(0)
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
  })

  it('cancels immediately for user input and cannot be revived by a queued frame', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })!
    const staleFrame = harness.callbacks.shift()!

    controller.observeUserInput(conversationId)
    expect(controller.snapshot().active?.phase).toEqual({
      kind: 'paused-user-input',
    })
    expect(harness.complete).toHaveBeenCalledWith(request, 'user-takeover')
    expect(harness.finish).toHaveBeenCalledOnce()
    staleFrame()
    expect(harness.positionFrame).toHaveBeenCalledTimes(1)

    controller.observeSettledUserGeometry({
      conversationId,
      generation: controller.snapshot().active?.request.generation ?? null,
      atLiveEdge: false,
    })
    expect(controller.snapshot().active).toBeNull()
  })

  it('finishes the live-edge loop when a later frame becomes unavailable', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })
    harness.setFrameResult({ kind: 'unavailable' })

    harness.runFrame()

    expect(harness.finish).toHaveBeenCalledOnce()
    expect(harness.complete).toHaveBeenCalledWith(request, 'best-effort')
  })

  it('finishes the live-edge loop when its frame executor throws', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })
    harness.positionFrame.mockImplementationOnce(() => {
      throw new Error('frame executor failed')
    })

    harness.runFrame()

    expect(harness.finish).toHaveBeenCalledOnce()
    expect(harness.complete).toHaveBeenCalledWith(request, 'best-effort')
    expect(getScrollShadowSnapshot().instrumentationErrorCount).toBe(1)
  })

  it('finishes the live-edge loop when its conversation deactivates', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })!

    controller.deactivate(conversationId, request.generation)

    expect(harness.finish).toHaveBeenCalledOnce()
    expect(harness.complete).toHaveBeenCalledWith(request, 'superseded')
    expect(controller.snapshot().active).toBeNull()
  })

  it('lets outgoing live edge supersede a controller-owned media anchor', () => {
    const controller = new PositioningController()
    controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: inertLiveEdgeExecutor(),
    })
    const callbacks: Array<() => void> = []
    const mediaComplete = vi.fn()
    const mediaPositionFrame = vi.fn(
      (): AnchorPreservationFrameResult => ({
        kind: 'positioned',
        scrollTop: 500,
        reassert: true,
      }),
    )
    const mediaExecutor: AnchorPreservationExecutor = {
      observeGeometry: () => 0,
      reachability: () => ({
        kind: 'available',
        index: 5,
        mounted: true,
        placement: 'viable',
      }),
      beginLoop: () => ({
        schedule: (callback) => callbacks.push(callback),
        recordFrame: vi.fn(),
        finish: vi.fn(),
      }),
      positionFrame: mediaPositionFrame,
      complete: mediaComplete,
    }
    const mediaRequest = controller.beginMediaPreservation({
      conversationId,
      desired: {
        kind: 'anchor',
        messageId: 'message-5',
        placement: {
          kind: 'bottom-fraction',
          fraction: messageFraction(0.5),
        },
      },
      executor: mediaExecutor,
    })!
    const staleMediaFrame = callbacks.shift()!
    const outgoing = liveEdgeHarness()

    controller.beginLiveEdgeRequest({
      conversationId,
      source: { kind: 'live-update', reason: 'outgoing-message' },
      executor: outgoing.executor,
    })
    expect(mediaComplete).toHaveBeenCalledWith(
      mediaRequest,
      'superseded',
    )
    staleMediaFrame()
    expect(mediaPositionFrame).toHaveBeenCalledTimes(1)
    expect(outgoing.positionFrame).toHaveBeenCalledTimes(1)
  })

  it('runs divider layout preservation through the shared anchor execution machine', () => {
    const controller = new PositioningController()
    controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: inertLiveEdgeExecutor(),
    })
    const positionFrame = vi.fn(
      (): AnchorPreservationFrameResult => ({
        kind: 'positioned',
        scrollTop: 420,
        reassert: false,
      }),
    )
    const complete = vi.fn()
    const executor: AnchorPreservationExecutor = {
      observeGeometry: () => 0,
      reachability: () => ({
        kind: 'available',
        index: 4,
        mounted: true,
        placement: 'viable',
      }),
      beginLoop: vi.fn(() => null),
      positionFrame,
      complete,
    }

    const request = controller.beginLayoutPreservation({
      conversationId,
      desired: {
        kind: 'anchor',
        messageId: 'message-4',
        placement: {
          kind: 'bottom-fraction',
          fraction: messageFraction(0.4),
        },
      },
      reason: 'divider-mutation',
      executor,
    })

    expect(request?.source).toEqual({
      kind: 'layout-preservation',
      reason: 'divider-mutation',
    })
    expect(positionFrame).toHaveBeenCalledOnce()
    expect(complete).toHaveBeenCalledWith(request, 'settled')
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it('re-arms follow-live when an ambient stimulus finds a paused request at the bottom', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })!

    // A wheel down at the resident bottom pauses the request and fires no scroll event, so the
    // only carrier that could lift the pause never arrives.
    controller.observeUserInput(conversationId)
    expect(controller.snapshot().active?.phase).toEqual({
      kind: 'paused-user-input',
    })

    const ambient = liveEdgeHarness()
    expect(controller.reconcileLiveEdge({
      conversationId,
      executor: ambient.executor,
      rearmEligibleFromGeometry: true,
    })).toBe(true)

    const active = controller.snapshot().active
    expect(active?.request.source).toEqual({
      kind: 'ambient-live-edge',
      reason: 'geometry-rearm',
    })
    expect(active?.request.generation).toBeGreaterThan(request.generation)
    expect(active?.phase.kind).not.toBe('paused-user-input')
    expect(ambient.positionFrame).toHaveBeenCalled()
  })

  it.each([
    ['row growth', 'paused-user-input'],
    ['row growth', 'null-active'],
    ['container shrink', 'paused-user-input'],
    ['container shrink', 'null-active'],
  ] as const)(
    'retains %s ownership beyond the plain band from %s',
    (stimulus, deadState) => {
      const harness = liveEdgeHarness()
      const controller = new PositioningController()
      controller.beginLiveEdgeEntry({
        conversationId,
        entryFacts: liveEntryFacts(),
        executor: harness.executor,
      })
      const generation = controller.observeUserInput(conversationId)
      if (deadState === 'null-active') {
        controller.observeSettledUserGeometry({
          conversationId,
          generation,
          atLiveEdge: false,
        })
        expect(controller.snapshot().active).toBeNull()
      } else {
        expect(controller.snapshot().active?.phase).toEqual({
          kind: 'paused-user-input',
        })
      }

      const displacement = 200
      const postChangeDistance = 200
      const callerEligible = stimulus === 'row growth'
        ? postChangeDistance - displacement < AT_BOTTOM_THRESHOLD
        : postChangeDistance <= displacement + AT_BOTTOM_THRESHOLD
      const ambient = liveEdgeHarness()

      expect(controller.reconcileLiveEdge({
        conversationId,
        executor: ambient.executor,
        rearmEligibleFromGeometry: callerEligible,
      })).toBe(true)
      expect(controller.snapshot().active?.request.source).toEqual({
        kind: 'ambient-live-edge',
        reason: 'geometry-rearm',
      })
    },
  )

  it('leaves a reader who moved off the bottom exactly where they are', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    const request = controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })!
    controller.observeUserInput(conversationId)

    // Same paused state, same ambient stimulus — only the caller's geometry verdict differs. A
    // refused stimulus must not create a position the reader did not ask for.
    const ambient = liveEdgeHarness()
    expect(controller.reconcileLiveEdge({
      conversationId,
      executor: ambient.executor,
      rearmEligibleFromGeometry: false,
    })).toBe(false)

    const active = controller.snapshot().active
    expect(active?.request.generation).toBe(request.generation)
    expect(active?.phase).toEqual({ kind: 'paused-user-input' })
    expect(ambient.positionFrame).not.toHaveBeenCalled()
  })

  describe('while the reader holds input', () => {
    const touch = { deltaY: 0, geometry: { top: 1000, height: 2000, client: 1000 } }

    it.each([
      ['paused at the edge', false],
      ['dragging within the bottom threshold', true],
    ])('refuses every ambient re-pin %s', (_label, dragged) => {
      const harness = liveEdgeHarness()
      const controller = new PositioningController()
      const request = controller.beginLiveEdgeEntry({
        conversationId,
        entryFacts: liveEntryFacts(),
        executor: harness.executor,
      })
      controller.holdInput(conversationId)
      controller.observeUserInput(conversationId, touch)
      expect(harness.complete).toHaveBeenCalledWith(request, 'user-takeover')
      if (dragged) controller.observeUserScroll(conversationId, -10, true)

      const ambient = liveEdgeHarness()
      expect(controller.reconcileLiveEdge({
        conversationId,
        executor: ambient.executor,
        rearmEligibleFromGeometry: true,
      })).toBe(false)
      expect(ambient.positionFrame).not.toHaveBeenCalled()
    })

    it('replays one refused re-pin once the input ends', () => {
      const harness = liveEdgeHarness()
      const controller = new PositioningController()
      controller.beginLiveEdgeEntry({
        conversationId,
        entryFacts: liveEntryFacts(),
        executor: harness.executor,
      })
      controller.holdInput(conversationId)
      controller.observeUserInput(conversationId, touch)
      expect(controller.takeDeferredLiveEdge(conversationId)).toBeNull()
      controller.reconcileLiveEdge({
        conversationId,
        executor: liveEdgeHarness().executor,
        rearmEligibleFromGeometry: true,
      })
      expect(controller.takeDeferredLiveEdge(conversationId)).toBeNull()

      controller.observeUserInputEnd(conversationId, true)
      expect(controller.takeDeferredLiveEdge(conversationId)).toEqual({ rearmEligibleFromGeometry: true })
      expect(controller.takeDeferredLiveEdge(conversationId)).toBeNull()
      const ambient = liveEdgeHarness()
      expect(controller.reconcileLiveEdge({
        conversationId,
        executor: ambient.executor,
        rearmEligibleFromGeometry: true,
      })).toBe(true)
      expect(ambient.positionFrame).toHaveBeenCalledOnce()
    })

    it('voids the refused verdict once the reader moves after it', () => {
      const controller = new PositioningController()
      controller.beginLiveEdgeEntry({
        conversationId,
        entryFacts: liveEntryFacts(),
        executor: liveEdgeHarness().executor,
      })
      controller.holdInput(conversationId)
      controller.observeUserInput(conversationId, touch)
      controller.reconcileLiveEdge({
        conversationId,
        executor: liveEdgeHarness().executor,
        rearmEligibleFromGeometry: true,
      })
      controller.observeUserScroll(conversationId, -400, false)
      controller.observeUserInputEnd(conversationId, false)
      expect(controller.takeDeferredLiveEdge(conversationId)).toEqual({ rearmEligibleFromGeometry: false })
    })

    it('lets the hold lapse when the release never arrives', () => {
      vi.useFakeTimers()
      try {
        const controller = new PositioningController()
        controller.beginLiveEdgeEntry({
          conversationId,
          entryFacts: liveEntryFacts(),
          executor: liveEdgeHarness().executor,
        })
        controller.holdInput(conversationId)
      controller.observeUserInput(conversationId, touch)
        vi.advanceTimersByTime(1000)
        controller.observeUserScroll(conversationId, -10, true)
        vi.advanceTimersByTime(1000)
        const held = liveEdgeHarness()
        expect(controller.reconcileLiveEdge({
          conversationId,
          executor: held.executor,
          rearmEligibleFromGeometry: true,
        })).toBe(false)

        vi.advanceTimersByTime(600)
        const lapsed = liveEdgeHarness()
        expect(controller.reconcileLiveEdge({
          conversationId,
          executor: lapsed.executor,
          rearmEligibleFromGeometry: true,
        })).toBe(true)
        expect(lapsed.positionFrame).toHaveBeenCalledOnce()
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not carry the hold into the next visit of the conversation', () => {
      const controller = new PositioningController()
      controller.beginLiveEdgeEntry({
        conversationId,
        entryFacts: liveEntryFacts(),
        executor: liveEdgeHarness().executor,
      })
      controller.holdInput(conversationId)
      controller.observeUserInput(conversationId, touch)
      controller.beginLiveEdgeEntry({
        conversationId: 'other@example.test',
        entryFacts: liveEntryFacts(),
        executor: liveEdgeHarness().executor,
      })
      controller.beginLiveEdgeEntry({
        conversationId,
        entryFacts: liveEntryFacts(),
        executor: liveEdgeHarness().executor,
      })

      const ambient = liveEdgeHarness()
      expect(controller.reconcileLiveEdge({
        conversationId,
        executor: ambient.executor,
        rearmEligibleFromGeometry: true,
      })).toBe(true)
      expect(controller.takeDeferredLiveEdge(conversationId)).toBeNull()
    })
  })

  it('re-arms cancelled follow when geometry returns to the bottom', () => {
    const harness = liveEdgeHarness()
    const controller = new PositioningController()
    controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: harness.executor,
    })
    const generation = controller.observeUserInput(conversationId)
    controller.observeSettledUserGeometry({
      conversationId,
      generation,
      atLiveEdge: false,
    })
    expect(controller.snapshot().active).toBeNull()

    const ambient = liveEdgeHarness()
    expect(controller.reconcileLiveEdge({
      conversationId,
      executor: ambient.executor,
      rearmEligibleFromGeometry: true,
    })).toBe(true)
    expect(controller.snapshot().active?.request.desired).toEqual(liveEdge)
  })

  it('does not convert a settled anchor owner into a follow because geometry sits at the bottom', () => {
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const anchorExecutor: AnchorPreservationExecutor = {
      observeGeometry: () => 0,
      reachability: () => ({
        kind: 'available',
        index: 4,
        mounted: true,
        placement: 'viable',
      }),
      beginLoop: vi.fn(() => null),
      positionFrame: () => ({ kind: 'positioned', scrollTop: 420, reassert: false }),
      complete: vi.fn(),
    }
    controller.beginMediaPreservation({
      conversationId,
      desired: {
        kind: 'anchor',
        messageId: 'message-4',
        placement: { kind: 'bottom-fraction', fraction: messageFraction(0.4) },
      },
      executor: anchorExecutor,
    })
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })

    const ambient = liveEdgeHarness()
    expect(controller.reconcileLiveEdge({
      conversationId,
      executor: ambient.executor,
      rearmEligibleFromGeometry: true,
    })).toBe(false)
    expect(controller.snapshot().active?.request.desired.kind).toBe('anchor')
  })
})

describe('positioning controller directional-history ownership', () => {
  function directionalHarness(
    overrides: {
      reachability?: ReachabilityFacts
      frameResult?: DirectionalHistoryFrameResult
    } = {},
  ) {
    const callbacks: Array<() => void> = []
    const finish = vi.fn()
    const recordFrame = vi.fn()
    const complete = vi.fn()
    const leases: PositionExecutionLease[] = []
    let frameResult: DirectionalHistoryFrameResult =
      overrides.frameResult ?? {
        kind: 'positioned',
        scrollTop: 400,
        wrote: false,
        reassert: true,
      }
    const positionFrame = vi.fn(() => frameResult)
    const executor: DirectionalHistoryExecutor = {
      reachability: () => overrides.reachability ?? {
        kind: 'available',
        index: 5,
        mounted: false,
        placement: 'viable',
      },
      beginLoop: (lease) => {
        leases.push(lease)
        return {
          schedule: (callback) => callbacks.push(callback),
          recordFrame,
          finish,
        }
      },
      positionFrame,
      complete,
    }
    return {
      callbacks,
      complete,
      executor,
      finish,
      leases,
      positionFrame,
      recordFrame,
      runFrame: () => {
        const callback = callbacks.shift()
        expect(callback).toBeDefined()
        callback!()
      },
      setFrameResult: (result: DirectionalHistoryFrameResult) => {
        frameResult = result
      },
    }
  }

  function beginDirectional(
    controller: PositioningController,
    executor: DirectionalHistoryExecutor,
    messageId = 'top-visible',
  ): DirectionalHistoryRequest {
    return controller.beginDirectionalHistory({
      conversationId,
      desired: {
        kind: 'anchor',
        messageId,
        placement: {
          kind: 'top-offset',
          offsetPx: pixelOffset(-12),
        },
      },
      distanceFromBottom: pixelOffset(640),
      executor,
    })!
  }

  it('owns the pending window shift, then releases outgoing suppression after the pre-paint write', () => {
    const history = directionalHarness()
    const outgoingPositionFrame = vi.fn(
      (): LiveEdgeFrameResult => ({
        kind: 'positioned',
        scrollTop: 1000,
        atLiveEdge: true,
        wrote: true,
        reassert: false,
      }),
    )
    const outgoingExecutor = inertLiveEdgeExecutor(outgoingPositionFrame)
    const controller = new PositioningController()
    controller.beginLiveEdgeEntry({
      conversationId,
      entryFacts: liveEntryFacts(),
      executor: inertLiveEdgeExecutor(),
    })
    const request = beginDirectional(controller, history.executor)

    expect(controller.snapshot().active).toEqual({
      request,
      phase: { kind: 'pending', reason: 'window-shift' },
    })
    expect(controller.beginLiveEdgeRequest({
      conversationId,
      source: { kind: 'live-update', reason: 'outgoing-message' },
      executor: outgoingExecutor,
    })).toBeNull()
    expect(outgoingPositionFrame).not.toHaveBeenCalled()

    expect(controller.reconcileDirectionalHistory({
      conversationId,
      generation: request.generation,
      executor: history.executor,
    })).toBe(true)
    expect(history.positionFrame).toHaveBeenCalledTimes(1)
    expect(history.complete).toHaveBeenCalledWith(request, 'applied')
    expect(controller.snapshot().active?.phase).toEqual({
      kind: 'position-applied',
    })

    expect(controller.beginLiveEdgeRequest({
      conversationId,
      source: { kind: 'live-update', reason: 'outgoing-message' },
      executor: outgoingExecutor,
    })).not.toBeNull()
    expect(history.complete).toHaveBeenLastCalledWith(request, 'superseded')
    expect(outgoingPositionFrame).toHaveBeenCalledTimes(1)
  })

  it('retains the exact sixty-frame late-measurement budget without an early-stable exit', () => {
    const history = directionalHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = beginDirectional(controller, history.executor)
    controller.reconcileDirectionalHistory({
      conversationId,
      generation: request.generation,
      executor: history.executor,
    })

    for (let frame = 0; frame < 60; frame += 1) history.runFrame()
    expect(history.positionFrame).toHaveBeenCalledTimes(61)
    expect(history.recordFrame).toHaveBeenCalledTimes(60)
    expect(history.complete).not.toHaveBeenCalledWith(request, 'best-effort')
    history.runFrame()

    expect(history.positionFrame).toHaveBeenCalledTimes(61)
    expect(history.complete).toHaveBeenLastCalledWith(request, 'best-effort')
    expect(history.finish).toHaveBeenCalledTimes(1)
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it('cancels on genuine user input and rejects the already-queued frame', () => {
    const history = directionalHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = beginDirectional(controller, history.executor)
    controller.reconcileDirectionalHistory({
      conversationId,
      generation: request.generation,
      executor: history.executor,
    })
    const staleFrame = history.callbacks.shift()!

    controller.observeUserInput(conversationId)
    staleFrame()

    expect(history.finish).toHaveBeenCalledTimes(1)
    expect(history.positionFrame).toHaveBeenCalledTimes(1)
    expect(history.complete).toHaveBeenLastCalledWith(
      request,
      'user-takeover',
    )
    expect(controller.snapshot().active).toBeNull()
  })

  it('retains the captured anchor through boundary input while the history load is pending', () => {
    const history = directionalHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = beginDirectional(controller, history.executor)

    controller.observeUserInput(conversationId)

    expect(history.complete).not.toHaveBeenCalled()
    expect(controller.snapshot().active).toEqual({
      request,
      phase: { kind: 'pending', reason: 'window-shift' },
    })
    expect(controller.reconcileDirectionalHistory({
      conversationId,
      generation: request.generation,
      executor: history.executor,
    })).toBe(true)
    expect(history.positionFrame).toHaveBeenCalledTimes(1)
  })

  it('applies the distance-from-bottom fallback once when the anchor was evicted', () => {
    const history = directionalHarness({
      reachability: {
        kind: 'target-absent',
        loadAround: 'unavailable',
      },
      frameResult: {
        kind: 'positioned',
        scrollTop: 120,
        wrote: true,
        reassert: false,
      },
    })
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = beginDirectional(
      controller,
      history.executor,
      'evicted-anchor',
    )

    expect(controller.reconcileDirectionalHistory({
      conversationId,
      generation: request.generation,
      executor: history.executor,
    })).toBe(true)
    expect(history.positionFrame).toHaveBeenCalledTimes(1)
    expect(history.complete.mock.calls).toEqual([
      [request, 'applied'],
      [request, 'settled'],
    ])
    expect(history.callbacks).toHaveLength(0)
  })

  it('supersedes an unresolved load with a newer directional generation', () => {
    const first = directionalHarness()
    const second = directionalHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const firstRequest = beginDirectional(
      controller,
      first.executor,
      'first-anchor',
    )
    const secondRequest = beginDirectional(
      controller,
      second.executor,
      'second-anchor',
    )

    expect(first.complete).toHaveBeenCalledWith(firstRequest, 'superseded')
    expect(controller.reconcileDirectionalHistory({
      conversationId,
      generation: firstRequest.generation,
      executor: first.executor,
    })).toBe(false)
    expect(controller.reconcileDirectionalHistory({
      conversationId,
      generation: secondRequest.generation,
      executor: second.executor,
    })).toBe(true)
    expect(first.positionFrame).not.toHaveBeenCalled()
    expect(second.positionFrame).toHaveBeenCalledTimes(1)
  })

  // FLM-204: at the resident bound an interior arrival shifts the window and spends this restore
  // before the load's own batch lands. That batch may be restored again only while the reader
  // still reads where the restore put them; otherwise it would pull them back to the old anchor.
  describe('holding a settled restore for its in-flight load', () => {
    function settledRestore(controller: PositioningController) {
      const history = directionalHarness()
      observeLiveEntry(controller)
      const request = beginDirectional(controller, history.executor)
      // Boundary input while the batch is pending is not a move: nothing has been written yet.
      controller.observeUserInput(conversationId)
      controller.reconcileDirectionalHistory({
        conversationId,
        generation: request.generation,
        executor: history.executor,
      })
      for (let frame = 0; frame <= 60; frame += 1) history.runFrame()
      expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
      return request
    }

    it('holds through ambient corrections and stops at the reader\'s own input', () => {
      const controller = new PositioningController()
      const request = settledRestore(controller)
      expect(controller.holdsDirectionalReading(conversationId, request.generation)).toBe(true)
      expect(controller.holdsDirectionalReading('other@example.test', request.generation)).toBe(false)

      const media: AnchorPreservationExecutor = {
        observeGeometry: () => {},
        reachability: () => ({ kind: 'available', index: 5, mounted: true, placement: 'viable' }),
        beginLoop: () => ({ schedule: () => {}, recordFrame: () => {}, finish: () => {} }),
        positionFrame: () => ({ kind: 'positioned', scrollTop: 400, reassert: true }),
        complete: () => {},
      }
      expect(controller.beginMediaPreservation({
        conversationId,
        desired: {
          kind: 'anchor',
          messageId: 'media-row',
          placement: { kind: 'bottom-fraction', fraction: messageFraction(0.5) },
        },
        executor: media,
      })).not.toBeNull()
      expect(controller.holdsDirectionalReading(conversationId, request.generation)).toBe(true)

      controller.observeUserInput(conversationId)
      expect(controller.holdsDirectionalReading(conversationId, request.generation)).toBe(false)
    })

    it('stops holding once the reader sends a message', () => {
      const controller = new PositioningController()
      const request = settledRestore(controller)

      expect(controller.beginLiveEdgeRequest({
        conversationId,
        source: { kind: 'live-update', reason: 'outgoing-message' },
        executor: inertLiveEdgeExecutor(),
      })).not.toBeNull()
      expect(controller.holdsDirectionalReading(conversationId, request.generation)).toBe(false)
    })
  })

  // An interaction hold refuses the load's request. Only an accepted pending request can own
  // its shift; otherwise ambient insertion preservation must keep the reading position.
  it('reports a load pending only for its own accepted request, until an interaction hold supersedes it', () => {
    const history = directionalHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = beginDirectional(controller, history.executor)
    expect(controller.isDirectionalHistoryPending(conversationId, request.generation)).toBe(true)
    expect(controller.isDirectionalHistoryPending(conversationId, request.generation + 1)).toBe(false)
    expect(controller.isDirectionalHistoryPending('other@example.test', request.generation)).toBe(false)

    const held: AnchorPreservationExecutor = {
      observeGeometry: () => {},
      reachability: () => ({ kind: 'available', index: 5, mounted: true, placement: 'viable' }),
      beginLoop: () => null,
      positionFrame: () => ({ kind: 'positioned', scrollTop: 400, reassert: false }),
      complete: () => {},
    }
    const hold = controller.beginInteractionHold({
      conversationId,
      desired: {
        kind: 'anchor',
        messageId: 'held-row',
        placement: { kind: 'top-offset', offsetPx: pixelOffset(120) },
      },
      executor: held,
    })
    expect(hold).not.toBeNull()
    expect(controller.isDirectionalHistoryPending(conversationId, request.generation)).toBe(false)

    // While the hold lasts, the controller refuses the next load's request outright.
    expect(controller.beginDirectionalHistory({
      conversationId,
      desired: request.desired,
      distanceFromBottom: pixelOffset(640),
      executor: history.executor,
    })).toBeNull()
    expect(controller.isDirectionalHistoryPending(conversationId)).toBe(false)
  })

  it('drops a pending anchor when a forward load reaches the live edge without shifting', () => {
    const history = directionalHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = beginDirectional(controller, history.executor)

    expect(controller.cancelDirectionalHistoryWithoutShift({
      conversationId,
      generation: request.generation,
    })).toBe(true)
    expect(history.complete).toHaveBeenCalledWith(
      request,
      'no-window-shift',
    )
    expect(controller.isDirectionalHistoryPending(conversationId)).toBe(false)
    expect(controller.snapshot().active).toBeNull()
    expect(controller.reconcileDirectionalHistory({
      conversationId,
      generation: request.generation,
      executor: history.executor,
    })).toBe(false)
    expect(history.positionFrame).not.toHaveBeenCalled()
  })
})

describe('positioning controller saved-position ownership', () => {
  const savedAnchor: ScrollAnchor = {
    messageId: 'saved-message',
    fraction: 0.5,
  }

  function savedFacts(savedOffsetPx = 900) {
    return deriveEntryPositionFacts({
      syncedLiveEdge: false,
      savedAnchor,
      savedOffsetPx,
    })
  }

  function immediateSavedExecutor(
    overrides: Partial<SavedPositionExecutor> &
      Pick<SavedPositionExecutor, 'reachability'>,
  ): SavedPositionExecutor {
    return {
      beginLoop: () => null,
      positionFrame: () => ({
        kind: 'positioned',
        scrollTop: 400,
        reassert: false,
      }),
      complete: () => {},
      ...overrides,
      liveEdge: overrides.liveEdge ?? inertLiveEdgeExecutor(),
    }
  }

  function savedLoopHarness() {
    const callbacks: Array<() => void> = []
    const finish = vi.fn()
    const recordFrame = vi.fn()
    const complete = vi.fn()
    const leases: SavedPositionExecutionLease[] = []
    let frameResult: SavedPositionFrameResult = {
      kind: 'positioned',
      scrollTop: 400,
      reassert: true,
    }
    const positionFrame = vi.fn(() => frameResult)
    const beginLoop = vi.fn((lease: SavedPositionExecutionLease) => {
      leases.push(lease)
      return {
        schedule: (callback: () => void) => callbacks.push(callback),
        recordFrame,
        finish,
      }
    })
    const executor = immediateSavedExecutor({
      reachability: () => ({
        kind: 'available',
        index: 4,
        mounted: true,
        placement: 'viable',
      }),
      beginLoop,
      positionFrame,
      complete,
    })
    return {
      executor,
      callbacks,
      finish,
      recordFrame,
      complete,
      leases,
      positionFrame,
      beginLoop,
      setFrameResult: (result: SavedPositionFrameResult) => {
        frameResult = result
      },
      runFrame: () => {
        const callback = callbacks.shift()
        expect(callback).toBeDefined()
        callback!()
      },
    }
  }

  it('keeps a settled entry settled when a later frame reports the position applied', () => {
    // A saved-position run can be driven a second time — an around-load or a recenter re-enters it
    // with a fresh request — and the first pass may already have settled. Reporting "applied" then
    // would walk the phase backwards, and a phase that goes back from settled is read by the rest
    // of the app as positioning still in progress.
    const harness = savedLoopHarness()
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: harness.executor,
    })
    const lease = harness.leases.at(-1)
    expect(lease).toBeDefined()

    expect(lease!.settle()).toBe(true)
    expect(controller.savedPositionStatus(conversationId)?.phase).toEqual({
      kind: 'settled',
    })

    expect(lease!.markApplied()).toBe(true)
    expect(controller.savedPositionStatus(conversationId)?.phase).toEqual({
      kind: 'settled',
    })
  })

  it('loads an off-window anchor exactly once and resumes when that load settles', async () => {
    let anchorAvailable = false
    let resolveLoad!: () => void
    const loadPromise = new Promise<void>((resolve) => {
      resolveLoad = resolve
    })
    const positionFrame = vi.fn(() => ({
      kind: 'positioned' as const,
      scrollTop: 400,
      reassert: false,
    }))
    const loadAround = vi.fn(() => loadPromise)
    const executor = immediateSavedExecutor({
      reachability: (desired, loadStatus) =>
        desired.kind === 'anchor' && !anchorAvailable
          ? { kind: 'target-absent', loadAround: loadStatus }
          : {
              kind: 'available',
              index: 4,
              mounted: true,
              placement: 'viable',
            },
      loadAround,
      positionFrame,
    })
    const controller = new PositioningController()
    const request = controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor,
    })

    expect(request).not.toBeNull()
    expect(loadAround).toHaveBeenCalledTimes(1)
    expect(positionFrame).not.toHaveBeenCalled()
    expect(controller.isSavedPositionPending(conversationId)).toBe(true)

    controller.refreshSavedPosition({
      conversationId,
      generation: request!.generation,
      executor,
    })
    expect(loadAround).toHaveBeenCalledTimes(1)

    anchorAvailable = true
    resolveLoad()
    await loadPromise
    await Promise.resolve()

    expect(positionFrame).toHaveBeenCalledTimes(1)
    expect(controller.savedPositionStatus(conversationId)?.phase).toEqual({
      kind: 'settled',
    })
  })

  it('drops a late around-load completion after switching conversations', async () => {
    let resolveLoad!: () => void
    const loadPromise = new Promise<void>((resolve) => {
      resolveLoad = resolve
    })
    const positionFrame = vi.fn(() => ({
      kind: 'positioned' as const,
      scrollTop: 400,
      reassert: false,
    }))
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: immediateSavedExecutor({
        reachability: (_desired, loadStatus) => ({
          kind: 'target-absent',
          loadAround: loadStatus,
        }),
        loadAround: () => loadPromise,
        positionFrame,
      }),
    })

    observeLiveEntry(controller, 'next-room@example.test')
    resolveLoad()
    await loadPromise
    await Promise.resolve()

    expect(positionFrame).not.toHaveBeenCalled()
    expect(controller.snapshot().currentConversationId).toBe('next-room@example.test')
    expect(controller.savedPositionStatus(conversationId)).toBeNull()
  })

  it('invalidates an older same-generation reconciliation operation', () => {
    const leases: SavedPositionExecutionLease[] = []
    const executor = immediateSavedExecutor({
      reachability: () => ({
        kind: 'available',
        index: 4,
        mounted: true,
        placement: 'viable',
      }),
      positionFrame: (_request, lease) => {
        leases.push(lease)
        return {
          kind: 'positioned',
          scrollTop: 400,
          reassert: false,
        }
      },
    })
    const controller = new PositioningController()
    const request = controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor,
    })
    controller.refreshSavedPosition({
      conversationId,
      generation: request!.generation,
      executor,
    })

    expect(leases).toHaveLength(2)
    expect(leases[0].generation).toBe(leases[1].generation)
    expect(leases[0].operation).toBeLessThan(leases[1].operation)
    expect(leases[0].isCurrent()).toBe(false)
    expect(leases[1].isCurrent()).toBe(true)
  })

  it('cancels saved reconciliation immediately on genuine user input', () => {
    let lease: SavedPositionExecutionLease | null = null
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: immediateSavedExecutor({
        reachability: () => ({
          kind: 'available',
          index: 4,
          mounted: true,
          placement: 'viable',
        }),
        positionFrame: (_request, currentLease) => {
          lease = currentLease
          return {
            kind: 'positioned',
            scrollTop: 400,
            reassert: false,
          }
        },
      }),
    })

    controller.observeUserInput(conversationId)

    expect(lease).not.toBeNull()
    expect(lease!.isCurrent()).toBe(false)
    expect(controller.savedPositionStatus(conversationId)).toBeNull()
  })

  it('promotes an unavailable anchor to its legacy offset under a new generation', () => {
    let reconciled: SavedPositionRequest | null = null
    const controller = new PositioningController()
    const initial = controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(700),
      executor: immediateSavedExecutor({
        reachability: (desired) =>
          desired.kind === 'anchor'
            ? { kind: 'target-absent', loadAround: 'unavailable' }
            : {
                kind: 'available',
                index: 0,
                mounted: true,
                placement: 'viable',
              },
        positionFrame: (request) => {
          reconciled = request
          return {
            kind: 'positioned',
            scrollTop: 700,
            reassert: false,
          }
        },
      }),
    })

    expect(reconciled).not.toBeNull()
    expect(reconciled!.generation).toBeGreaterThan(initial!.generation)
    expect(reconciled!.source).toEqual({
      kind: 'fallback',
      reason: 'saved-position-unavailable',
    })
    expect(reconciled!.desired).toEqual({
      kind: 'legacy-offset',
      offsetPx: pixelOffset(700),
    })
  })

  it('uses the request fallback when anchor reconciliation itself cannot land', () => {
    const desiredKinds: string[] = []
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(650),
      executor: immediateSavedExecutor({
        reachability: () => ({
          kind: 'available',
          index: 3,
          mounted: true,
          placement: 'viable',
        }),
        positionFrame: (request) => {
          desiredKinds.push(request.desired.kind)
          return request.desired.kind === 'legacy-offset'
            ? {
                kind: 'positioned',
                scrollTop: 650,
                reassert: false,
              }
            : { kind: 'unavailable' }
        },
      }),
    })

    // A generic reconcile-failure fallback would skip the usable legacy offset and go live.
    expect(desiredKinds).toEqual(['anchor', 'legacy-offset'])
    expect(controller.savedPositionStatus(conversationId)?.request.desired).toEqual({
      kind: 'legacy-offset',
      offsetPx: pixelOffset(650),
    })
  })

  it('recenters a slid-up window before applying a saved live-edge fallback', () => {
    let atGlobalLiveEdge = false
    const recenter = vi.fn(() => 'requested' as const)
    const positionFrame = vi.fn(() => ({
      kind: 'positioned' as const,
      scrollTop: 900,
      atLiveEdge: true,
      wrote: true,
      reassert: false,
    }))
    const reachability: SavedPositionExecutor['reachability'] = (desired) => {
        if (desired.kind === 'anchor') {
          return { kind: 'target-absent', loadAround: 'unavailable' }
        }
        return {
          kind: 'global-live-edge',
          state: atGlobalLiveEdge
            ? { kind: 'resident-tail', index: 9, mounted: true }
            : { kind: 'recenter-available' },
        }
      }
    const executor = (version: string): SavedPositionExecutor => immediateSavedExecutor({
      reachability,
      recenterVersion: version,
      recenterLiveEdge: recenter,
      liveEdge: {
        ...inertLiveEdgeExecutor(positionFrame),
        reachability: () => reachability(liveEdge, 'unavailable'),
        recenterVersion: version,
        recenter,
      },
    })
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: deriveEntryPositionFacts({
        syncedLiveEdge: false,
        savedAnchor,
        savedOffsetPx: null,
      }),
      executor: executor('slid:idle:10'),
    })

    expect(recenter).toHaveBeenCalledTimes(1)
    expect(positionFrame).not.toHaveBeenCalled()

    const pending = controller.snapshot().active!
    atGlobalLiveEdge = true
    controller.refreshLiveEdge({
      conversationId,
      executor: executor('live:idle:20').liveEdge,
    })

    expect(positionFrame).toHaveBeenCalledTimes(1)
    expect(controller.snapshot().active?.request.generation).toBe(
      pending.request.generation,
    )
    expect(controller.snapshot().active?.request.desired).toEqual(liveEdge)
  })

  it('aborts pending saved work when the active generation is deactivated', () => {
    let signal: AbortSignal | null = null
    let resolveLoad!: () => void
    const loadPromise = new Promise<void>((resolve) => {
      resolveLoad = resolve
    })
    const positionFrame = vi.fn(() => ({
      kind: 'positioned' as const,
      scrollTop: 400,
      reassert: false,
    }))
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: immediateSavedExecutor({
        reachability: (_desired, loadStatus) => ({
          kind: 'target-absent',
          loadAround: loadStatus,
        }),
        loadAround: (_messageId, currentSignal) => {
          signal = currentSignal
          return loadPromise
        },
        positionFrame,
      }),
    })
    const generation = controller.snapshot().watermark

    controller.deactivate(conversationId, generation)
    resolveLoad()

    expect(signal).not.toBeNull()
    expect(signal!.aborted).toBe(true)
    expect(controller.savedPositionStatus(conversationId)).toBeNull()
    expect(positionFrame).not.toHaveBeenCalled()
  })

  it('applies before the first scheduled frame and settles after eight stable frames', () => {
    const harness = savedLoopHarness()
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: harness.executor,
    })

    // The entry layout effect keeps its pre-paint write; the shared owner schedules only settling.
    expect(harness.positionFrame).toHaveBeenCalledTimes(1)
    expect(harness.beginLoop).toHaveBeenCalledTimes(1)
    expect(harness.callbacks).toHaveLength(1)
    expect(harness.complete).toHaveBeenCalledWith(
      expect.objectContaining({ desired: expect.objectContaining({ kind: 'anchor' }) }),
      'applied',
    )

    // The first scheduled result establishes the controller's landing sample. Eight subsequent
    // stable samples are required, exactly matching the removed hook-local loop.
    for (let frame = 0; frame < 9; frame += 1) harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(10)
    // Nine, not eight: the frame that reaches the threshold is reported like every other, so the
    // loop monitor gets one last overlap sample at the moment this loop ends — which is when a
    // second loop starting is most likely. Every executor now settles that way.
    expect(harness.recordFrame).toHaveBeenCalledTimes(9)
    expect(harness.recordFrame).toHaveBeenNthCalledWith(1, true)
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenLastCalledWith(
      expect.any(Object),
      'settled',
    )
    expect(controller.savedPositionStatus(conversationId)?.phase).toEqual({
      kind: 'settled',
    })
  })

  it('finishes best-effort after exactly ninety non-converging settle frames', () => {
    const harness = savedLoopHarness()
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: harness.executor,
    })

    for (let frame = 0; frame < 90; frame += 1) {
      harness.setFrameResult({
        kind: 'positioned',
        scrollTop: 500 + frame * 20,
        reassert: true,
      })
      harness.runFrame()
    }
    // The next scheduled callback observes the exhausted budget without issuing a 91st settle write.
    harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(91)
    expect(harness.recordFrame).toHaveBeenCalledTimes(90)
    expect(harness.recordFrame).toHaveBeenCalledWith(true)
    expect(harness.complete).toHaveBeenLastCalledWith(
      expect.any(Object),
      'best-effort',
    )
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(controller.savedPositionStatus(conversationId)?.phase).toEqual({
      kind: 'settled',
    })
  })

  it('drops a queued saved-position frame after switching conversations', () => {
    const harness = savedLoopHarness()
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: harness.executor,
    })
    const staleFrame = harness.callbacks.shift()!

    observeLiveEntry(controller, 'next-room@example.test')
    staleFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(1)
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.leases[0].isCurrent()).toBe(false)
    expect(controller.savedPositionStatus(conversationId)).toBeNull()
  })

  it('cancels the shared saved-position loop on genuine user input', () => {
    const harness = savedLoopHarness()
    const controller = new PositioningController()
    controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: harness.executor,
    })
    const staleFrame = harness.callbacks.shift()!

    controller.observeUserInput(conversationId)
    staleFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(1)
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.leases[0].isCurrent()).toBe(false)
    expect(controller.savedPositionStatus(conversationId)).toBeNull()
  })

  it('treats an anchor lost after the initial write as a settled best effort', () => {
    const harness = savedLoopHarness()
    const controller = new PositioningController()
    const request = controller.beginSavedPositionEntry({
      conversationId,
      entryFacts: savedFacts(),
      executor: harness.executor,
    })

    harness.setFrameResult({ kind: 'unavailable' })
    harness.runFrame()

    expect(controller.snapshot().watermark).toBe(request!.generation)
    expect(harness.complete).toHaveBeenLastCalledWith(
      expect.any(Object),
      'best-effort',
    )
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(controller.savedPositionStatus(conversationId)?.phase).toEqual({
      kind: 'settled',
    })
  })
})

describe('positioning controller unread-marker ownership', () => {
  function unreadFacts() {
    return deriveEntryPositionFacts({
      syncedLiveEdge: false,
      savedAnchor: null,
      savedOffsetPx: null,
      firstUnreadMessageId: 'first-unread',
      unreadMarkerAlign: 'start',
    })
  }

  function unreadHarness(
    initialReachability: ReturnType<UnreadMarkerExecutor['reachability']> = {
      kind: 'target-absent',
      loadAround: 'unavailable',
    },
  ) {
    const callbacks: Array<() => void> = []
    let frameResult: UnreadMarkerFrameResult = { kind: 'waiting' }
    let scrollTop = 0
    let contentHeight = 5_000
    let pendingFling = false
    const finish = vi.fn()
    const complete = vi.fn()
    const recordFrame = vi.fn()
    const leases: PositionExecutionLease[] = []
    const positionFrame = vi.fn(() => frameResult)
    const applyLiveEdge = vi.fn(() => ({
      kind: 'positioned' as const,
      scrollTop: 1000,
      atLiveEdge: true,
      wrote: true,
      reassert: false,
    }))
    const executor: UnreadMarkerExecutor = {
      liveEdge: inertLiveEdgeExecutor(applyLiveEdge),
      reachability: () => initialReachability,
      beginLoop: (lease) => {
        leases.push(lease)
        return {
          schedule: (callback) => callbacks.push(callback),
          recordFrame,
          finish,
        }
      },
      readGeometry: () => ({ scrollTop, contentHeight, pendingFling }),
      positionFrame,
      complete,
    }
    return {
      executor,
      callbacks,
      finish,
      complete,
      recordFrame,
      leases,
      positionFrame,
      applyLiveEdge,
      setFrameResult: (result: UnreadMarkerFrameResult) => {
        frameResult = result
        if (result.kind === 'positioned') scrollTop = result.scrollTop
      },
      setScrollTop: (value: number) => {
        scrollTop = value
      },
      setContentHeight: (value: number) => {
        contentHeight = value
      },
      setPendingFling: (value: boolean) => {
        pendingFling = value
      },
      runFrame: () => {
        const callback = callbacks.shift()
        expect(callback).toBeDefined()
        callback!()
      },
    }
  }

  it('reasserts calibrated geometry without adding a second frame loop', () => {
    const controller = new PositioningController()
    const harness = unreadHarness()
    controller.beginUnreadMarkerEntry({ conversationId, entryFacts: unreadFacts(), executor: harness.executor })
    harness.setFrameResult({ kind: 'positioned', scrollTop: 4000, atLiveEdge: false })
    harness.runFrame()
    harness.setContentHeight(3600)
    harness.setFrameResult({ kind: 'positioned', scrollTop: 2400, atLiveEdge: false })
    harness.setScrollTop(3100)
    controller.reassertUnreadMarker(conversationId)
    expect(harness.positionFrame).toHaveBeenCalledTimes(2)
    expect(harness.callbacks).toHaveLength(1)
    controller.reassertUnreadMarker('another-room')
    expect(harness.positionFrame).toHaveBeenCalledTimes(2)
    controller.observeUserInput(conversationId)
    controller.reassertUnreadMarker(conversationId)
    harness.runFrame()
    expect(harness.positionFrame).toHaveBeenCalledTimes(2)
    expect(controller.snapshot().active).toBeNull()
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(true)
    expect(harness.finish).toHaveBeenCalledOnce()
  })

  it.each(['pending', 'settled', 'cancelled'] as const)(
    'holds marker intent against ambient rearm after %s landing', state => {
      const controller = new PositioningController()
      const harness = unreadHarness()
      controller.beginUnreadMarkerEntry({ conversationId, entryFacts: unreadFacts(), executor: harness.executor })
      if (state === 'settled') {
        harness.setFrameResult({ kind: 'positioned', scrollTop: 800, atLiveEdge: false })
        for (let frame = 0; frame < 9; frame += 1) harness.runFrame()
      } else if (state === 'cancelled') {
        controller.observeUserInput(conversationId)
      }

      expect(controller.hasUnreadMarkerHold(conversationId)).toBe(true)
      expect(controller.reconcileLiveEdge({
        conversationId, executor: harness.executor.liveEdge, rearmEligibleFromGeometry: true,
      })).toBe(false)
      expect(harness.applyLiveEdge).not.toHaveBeenCalled()
      expect(controller.hasUnreadMarkerHold(conversationId)).toBe(true)
    },
  )

  it('releases marker intent only when explicit input finishes at the bottom', () => {
    const controller = new PositioningController()
    const harness = unreadHarness()
    controller.beginUnreadMarkerEntry({ conversationId, entryFacts: unreadFacts(), executor: harness.executor })
    const generation = controller.observeUserInput(conversationId)
    controller.observeSettledUserGeometry({ conversationId, generation, atLiveEdge: false })
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(true)
    expect(controller.reconcileLiveEdge({
      conversationId, executor: harness.executor.liveEdge, rearmEligibleFromGeometry: true,
    })).toBe(false)

    controller.observeUserScroll(conversationId, -0.25, true)
    controller.observeSettledUserGeometry({ conversationId, generation, atLiveEdge: true })
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(true)
    expect(controller.reconcileLiveEdge({
      conversationId, executor: harness.executor.liveEdge, rearmEligibleFromGeometry: true,
    })).toBe(false)
    controller.observeUserInputEnd(conversationId, false)
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(true)
    controller.observeUserInputEnd('another-room', true)
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(true)
    controller.observeUserInputEnd(conversationId, true)
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(false)
    expect(controller.reconcileLiveEdge({
      conversationId, executor: harness.executor.liveEdge, rearmEligibleFromGeometry: true,
    })).toBe(true)
    expect(harness.applyLiveEdge).toHaveBeenCalledOnce()
  })

  it.each([
    { kind: 'live-update', reason: 'outgoing-message' },
    { kind: 'user-navigation', reason: 'live-edge' },
    { kind: 'late-mds-supersession', reason: 'divider-cleared' },
  ] as const)('releases marker intent for explicit $kind/$reason requests', source => {
    const controller = new PositioningController()
    const harness = unreadHarness()
    controller.beginUnreadMarkerEntry({ conversationId, entryFacts: unreadFacts(), executor: harness.executor })
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(true)

    expect(controller.beginLiveEdgeRequest({
      conversationId, source, executor: harness.executor.liveEdge,
    })).not.toBeNull()
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(false)
    expect(harness.applyLiveEdge).toHaveBeenCalledOnce()
  })

  it.each([conversationId, 'next-room@example.test'])('resets marker intent for a new saved entry in %s', id => {
    const controller = new PositioningController()
    const harness = unreadHarness()
    controller.beginUnreadMarkerEntry({ conversationId, entryFacts: unreadFacts(), executor: harness.executor })
    controller.observeEntry({
      conversationId: id,
      event: 'entry',
      entryFacts: deriveEntryPositionFacts({ syncedLiveEdge: false, savedAnchor: null, savedOffsetPx: 400 }),
      reachability: () => ({ kind: 'available', index: 0, mounted: true, placement: 'viable' }),
      actual: { desired: { kind: 'legacy-offset', offsetPx: pixelOffset(400) }, phase: 'positioning' },
    })
    expect(controller.snapshot().currentConversationId).toBe(id)
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(false)
    expect(controller.hasUnreadMarkerHold(id)).toBe(false)
  })

  it('keeps an absent marker pending during local hydration, then converges it', () => {
    const harness = unreadHarness()
    const controller = new PositioningController()
    const request = controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: unreadFacts(),
      executor: harness.executor,
    })

    expect(request).not.toBeNull()
    expect(controller.snapshot().active?.phase).toEqual({
      kind: 'pending',
      reason: 'target-not-indexed',
    })
    harness.runFrame()
    expect(harness.positionFrame).toHaveBeenCalledTimes(1)
    expect(harness.callbacks).toHaveLength(1)

    harness.setFrameResult({
      kind: 'positioned',
      scrollTop: 800,
      atLiveEdge: false,
    })
    for (let frame = 0; frame < 9; frame += 1) harness.runFrame()

    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.applyLiveEdge).not.toHaveBeenCalled()
  })

  it('promotes a marker that never hydrates to live edge under a new generation', () => {
    const harness = unreadHarness()
    const controller = new PositioningController()
    const request = controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: unreadFacts(),
      executor: harness.executor,
    })

    for (let frame = 0; frame <= 120; frame += 1) harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(120)
    expect(harness.applyLiveEdge).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId,
        source: {
          kind: 'fallback',
          reason: 'unread-marker-unavailable',
        },
      }),
      expect.objectContaining({ conversationId }),
    )
    expect(controller.snapshot().active?.request).toMatchObject({
      generation: expect.any(Number),
      source: {
        kind: 'fallback',
        reason: 'unread-marker-unavailable',
      },
      desired: { kind: 'live-edge', follow: true },
    })
    expect(controller.snapshot().watermark).toBeGreaterThan(request!.generation)
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(false)
  })

  it('drops a queued marker frame after switching conversations', () => {
    const harness = unreadHarness()
    const controller = new PositioningController()
    controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: unreadFacts(),
      executor: harness.executor,
    })
    const staleFrame = harness.callbacks.shift()!

    observeLiveEntry(controller, 'next-room@example.test')
    staleFrame()

    expect(harness.positionFrame).not.toHaveBeenCalled()
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(controller.snapshot().currentConversationId).toBe('next-room@example.test')
  })

  it('cancels unread reconciliation immediately on genuine user input', () => {
    const harness = unreadHarness()
    const controller = new PositioningController()
    controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: unreadFacts(),
      executor: harness.executor,
    })
    const staleFrame = harness.callbacks.shift()!

    controller.observeUserInput(conversationId)
    staleFrame()

    expect(harness.positionFrame).not.toHaveBeenCalled()
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.leases[0].isCurrent()).toBe(false)
  })

  it('treats geometry takeover as cancellation rather than a settled marker', () => {
    const harness = unreadHarness({
      kind: 'available',
      index: 12,
      mounted: true,
      placement: 'viable',
    })
    harness.setFrameResult({
      kind: 'positioned',
      scrollTop: 800,
      atLiveEdge: false,
    })
    const controller = new PositioningController()
    controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: unreadFacts(),
      executor: harness.executor,
    })

    harness.runFrame()
    harness.setScrollTop(1200)
    harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(1)
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId }),
      'user-takeover',
    )
    expect(controller.snapshot().active).toBeNull()
    expect(controller.snapshot().lateMdsEligibleFor).toBeNull()
  })

  it('re-asserts the marker over a clamp that comes with a content-height change', () => {
    const harness = unreadHarness({
      kind: 'available',
      index: 12,
      mounted: true,
      placement: 'viable',
    })
    harness.setFrameResult({
      kind: 'positioned',
      scrollTop: 25_148,
      atLiveEdge: false,
    })
    harness.setContentHeight(27_406)
    const controller = new PositioningController()
    controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: unreadFacts(),
      executor: harness.executor,
    })

    harness.runFrame()
    // The first measurement recalibrates every estimate: the content shrinks and the browser
    // clamps scrollTop to the new bottom, thousands of pixels from the landing.
    harness.setContentHeight(22_748)
    harness.setScrollTop(22_168)
    harness.setFrameResult({
      kind: 'positioned',
      scrollTop: 20_962,
      atLiveEdge: false,
    })
    for (let frame = 0; frame < 9; frame += 1) harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(10)
    expect(harness.complete).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId }),
      'settled',
    )
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it.each([
    { atLiveEdge: false, completion: 'stable' },
    { atLiveEdge: true, completion: 'stable' },
    { atLiveEdge: false, completion: 'budget' },
    { atLiveEdge: true, completion: 'budget' },
  ])('uses the final marker landing at $completion completion (at edge: $atLiveEdge)', ({ atLiveEdge, completion }) => {
    const harness = unreadHarness({ kind: 'available', index: 40, mounted: false, placement: 'viable' })
    const controller = new PositioningController()
    controller.beginUnreadMarkerEntry({ conversationId, entryFacts: unreadFacts(), executor: harness.executor })
    harness.setContentHeight(6000)
    harness.setFrameResult({ kind: 'positioned', scrollTop: 5500, atLiveEdge: true })
    harness.runFrame()
    harness.setContentHeight(9000)
    for (let frame = 0; frame < (completion === 'stable' ? 9 : 120); frame += 1) {
      harness.setFrameResult({
        kind: 'positioned', scrollTop: 7000 + (completion === 'stable' ? 0 : frame % 2 * 20), atLiveEdge,
      })
      harness.runFrame()
    }

    expect(harness.complete).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId }),
      atLiveEdge ? 'unread-marker-resolved-at-live-edge' : 'settled',
    )
    expect(harness.applyLiveEdge).toHaveBeenCalledTimes(atLiveEdge ? 1 : 0)
    expect(controller.hasUnreadMarkerHold(conversationId)).toBe(!atLiveEdge)
    if (!atLiveEdge) expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it('supersedes entry with pill navigation before the first frame and writes once per frame', () => {
    const entry = unreadHarness()
    const pill = unreadHarness({
      kind: 'available',
      index: 12,
      mounted: false,
      placement: 'viable',
    })
    pill.setFrameResult({
      kind: 'positioned',
      scrollTop: 900,
      atLiveEdge: false,
    })
    const controller = new PositioningController()
    controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: unreadFacts(),
      executor: entry.executor,
    })
    const staleEntryFrame = entry.callbacks.shift()!
    controller.beginUnreadMarkerNavigation({
      conversationId,
      navigationFacts: {
        firstUnreadMessageId: 'first-unread',
        unreadMarkerNeedsVisit: true,
        unreadMarkerAlign: 'start',
      },
      executor: pill.executor,
    })

    staleEntryFrame()
    pill.runFrame()

    expect(entry.positionFrame).not.toHaveBeenCalled()
    expect(entry.finish).toHaveBeenCalledTimes(1)
    expect(pill.positionFrame).toHaveBeenCalledTimes(1)
    expect(pill.callbacks).toHaveLength(1)
  })

  // Return-to-latest's divider visit owns a released fling's leftover movement like the
  // return-to-latest it stands for, through its handover to the live edge until that first settles.
  // The divider placed on entering a conversation, and its handover, are not the reader's navigation.
  it.each(['entry', 'return-to-latest'] as const)('reports pending navigation only for the reader\'s divider visit (%s)', visit => {
    const harness = unreadHarness({ kind: 'available', index: 12, mounted: false, placement: 'viable' })
    const executor: UnreadMarkerExecutor = {
      ...harness.executor,
      liveEdge: {
        ...harness.executor.liveEdge,
        beginLoop: () => ({ schedule: callback => harness.callbacks.push(callback), recordFrame: () => {}, finish: () => {} }),
        positionFrame: () => ({ kind: 'positioned', scrollTop: 1000, atLiveEdge: true, wrote: false, reassert: true }),
      },
    }
    const controller = new PositioningController()
    if (visit === 'entry') {
      controller.beginUnreadMarkerEntry({ conversationId, entryFacts: unreadFacts(), executor })
    } else {
      observeLiveEntry(controller)
      controller.beginUnreadMarkerNavigation({
        conversationId,
        navigationFacts: { firstUnreadMessageId: 'first-unread', unreadMarkerNeedsVisit: true, unreadMarkerAlign: 'start' },
        executor,
      })
    }
    const navigation = visit === 'return-to-latest'
    expect(controller.hasPendingNavigation(conversationId)).toBe(navigation)
    expect(controller.hasPendingNavigation('another-room')).toBe(false)

    harness.setFrameResult({ kind: 'unavailable' })
    harness.runFrame()
    expect(controller.snapshot().active?.request.source).toEqual({ kind: 'fallback', reason: 'unread-marker-unavailable' })
    expect(harness.callbacks.length, 'the live-edge handover owns the pixels').toBeGreaterThan(0)
    expect(controller.hasPendingNavigation(conversationId)).toBe(navigation)

    while (harness.callbacks.length) harness.runFrame()
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
  })

  const beginDividerVisit = (
    controller: PositioningController,
    harness: ReturnType<typeof unreadHarness>,
    visit: 'entry' | 'return-to-latest',
  ) => {
    if (visit === 'entry') {
      controller.beginUnreadMarkerEntry({ conversationId, entryFacts: unreadFacts(), executor: harness.executor })
      return
    }
    observeLiveEntry(controller)
    controller.beginUnreadMarkerNavigation({
      conversationId,
      navigationFacts: { firstUnreadMessageId: 'first-unread', unreadMarkerNeedsVisit: true, unreadMarkerAlign: 'start' },
      executor: harness.executor,
    })
  }

  // A fling released before the press can start moving the list after the visit's first landing,
  // and holds the visit's next write. Past the takeover distance, that movement is the reader's own
  // divider visit's, as the viewport observer reads it; the divider placed on entering a
  // conversation still yields to it.
  it.each(['entry', 'return-to-latest'] as const)('keeps the held divider visit through a pending fling (%s)', visit => {
    const harness = unreadHarness({ kind: 'available', index: 12, mounted: false, placement: 'viable' })
    const controller = new PositioningController()
    beginDividerVisit(controller, harness, visit)
    harness.setFrameResult({ kind: 'positioned', scrollTop: 4439, atLiveEdge: false })
    harness.runFrame()
    harness.setPendingFling(true)
    harness.setFrameResult({ kind: 'held' })
    harness.setScrollTop(4089)
    harness.runFrame()

    const keeps = visit === 'return-to-latest'
    expect(harness.positionFrame).toHaveBeenCalledTimes(keeps ? 2 : 1)
    if (keeps) expect(harness.complete).not.toHaveBeenCalled()
    else expect(harness.complete).toHaveBeenCalledWith(expect.objectContaining({ conversationId }), 'user-takeover')
  })

  // The fling, not the visit, decides when a held write lands. A fast iOS flick decelerates for
  // about two and a half seconds, past the visit's own frames at 60 Hz; the visit still lands.
  it('lands the divider visit after a fling that outlasts its frames', () => {
    const harness = unreadHarness({ kind: 'available', index: 12, mounted: false, placement: 'viable' })
    const controller = new PositioningController()
    beginDividerVisit(controller, harness, 'return-to-latest')
    harness.setPendingFling(true)
    harness.setFrameResult({ kind: 'held' })
    for (let frame = 0; frame < 150; frame += 1) harness.runFrame()
    expect(harness.complete).not.toHaveBeenCalled()

    harness.setPendingFling(false)
    harness.setFrameResult({ kind: 'positioned', scrollTop: 5717, atLiveEdge: false })
    while (harness.callbacks.length) harness.runFrame()
    expect(harness.complete).toHaveBeenCalledWith(expect.objectContaining({ conversationId }), 'settled')
    expect(harness.applyLiveEdge).not.toHaveBeenCalled()
  })

  it('still ends a divider visit whose write stays held', () => {
    const harness = unreadHarness({ kind: 'available', index: 12, mounted: false, placement: 'viable' })
    const controller = new PositioningController()
    beginDividerVisit(controller, harness, 'return-to-latest')
    harness.setPendingFling(true)
    harness.setFrameResult({ kind: 'held' })
    for (let frame = 0; frame < 10_000 && harness.callbacks.length; frame += 1) harness.runFrame()
    expect(harness.complete).toHaveBeenCalledWith(expect.objectContaining({ conversationId }), 'unread-marker-unavailable')
  })

  it('promotes an executor-declared near-top target without issuing another marker frame', () => {
    const harness = unreadHarness({
      kind: 'available',
      index: 1,
      mounted: true,
      // Preflight geometry is only a hint. The final near-top decision belongs to the owned frame
      // reconciler after row measurement, so this must not synchronously promote the fallback.
      placement: 'use-unavailable-policy',
    })
    harness.setFrameResult({ kind: 'unavailable' })
    const controller = new PositioningController()
    controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: unreadFacts(),
      executor: harness.executor,
    })

    expect(harness.callbacks).toHaveLength(1)
    expect(harness.applyLiveEdge).not.toHaveBeenCalled()
    harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(1)
    expect(harness.callbacks).toHaveLength(0)
    expect(harness.applyLiveEdge).toHaveBeenCalledWith(
      expect.objectContaining({
        source: {
          kind: 'fallback',
          reason: 'unread-marker-unavailable',
        },
      }),
      expect.any(Object),
    )
  })
})

describe('positioning controller explicit-target ownership', () => {
  function targetHarness(options: {
    reachability?: (
      loadStatus: Parameters<ExplicitTargetExecutor['reachability']>[1],
    ) => ReachabilityFacts
    loadAround?: ExplicitTargetExecutor['loadAround']
    observeMovement?: (delta: number) => void
  } = {}) {
    const callbacks: Array<() => void> = []
    const finish = vi.fn()
    const recordFrame = vi.fn()
    const complete = vi.fn()
    const leases: PositionExecutionLease[] = []
    let frameResult: ExplicitTargetFrameResult = { kind: 'waiting' }
    let scrollTop = 0
    const positionFrame = vi.fn(() => frameResult)
    const beginLoop = vi.fn((lease: PositionExecutionLease) => {
      leases.push(lease)
      return {
        schedule: (callback: () => void) => callbacks.push(callback),
        recordFrame,
        finish,
      }
    })
    const executor: ExplicitTargetExecutor = {
      reachability: (_desired, loadStatus) =>
        options.reachability?.(loadStatus) ?? {
          kind: 'available',
          index: 12,
          mounted: true,
          placement: 'viable',
        },
      loadAround: options.loadAround,
      beginLoop,
      observeGeometry: () => options.observeMovement?.(
        frameResult.kind === 'positioned' ? scrollTop - frameResult.scrollTop : 0,
      ),
      positionFrame,
      complete,
    }
    return {
      executor,
      callbacks,
      finish,
      recordFrame,
      complete,
      leases,
      positionFrame,
      beginLoop,
      setFrameResult: (result: ExplicitTargetFrameResult) => {
        frameResult = result
        if (result.kind === 'positioned') scrollTop = result.scrollTop
      },
      setScrollTop: (value: number) => {
        scrollTop = value
      },
      runFrame: () => {
        const callback = callbacks.shift()
        expect(callback).toBeDefined()
        callback!()
      },
    }
  }

  // FLM-186's old-fling attribution must never exempt settled-target visibility maintenance.
  it('reports pending navigation only for the initial current message-jump execution', () => {
    const harness = targetHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
    harness.setFrameResult({ kind: 'positioned', scrollTop: 400, wrote: true })
    controller.beginExplicitTarget({ conversationId, messageId: 'target-a', executor: harness.executor })
    expect(controller.hasPendingNavigation(conversationId)).toBe(true)
    expect(controller.hasPendingNavigation('another-room')).toBe(false)

    while (harness.callbacks.length) harness.runFrame()
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
    expect(controller.reconcileMessageTargetAfterResize({ conversationId, executor: harness.executor })).toBe(true)
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
    controller.observeUserInput(conversationId)
    expect(controller.hasPendingNavigation(conversationId)).toBe(false)
  })

  it('reconciles a settled message target after resize without acquiring follow-live', () => {
    const harness = targetHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginExplicitTarget({
      conversationId, messageId: 'target-a', executor: harness.executor,
    })!
    expect(controller.reconcileMessageTargetAfterResize({
      conversationId, executor: harness.executor,
    }), 'resize must not restart navigation that is still positioning').toBe(false)
    harness.setFrameResult({ kind: 'positioned', scrollTop: 400, wrote: true })
    while (harness.callbacks.length) harness.runFrame()
    expect(controller.snapshot().active?.phase.kind).toBe('settled')
    expect(harness.complete).toHaveBeenCalledOnce()
    harness.positionFrame.mockClear()

    expect(controller.reconcileMessageTargetAfterResize({
      conversationId: 'another-room', executor: harness.executor,
    })).toBe(false)
    const loadAround = vi.fn()
    const absentTarget = targetHarness({
      reachability: () => ({ kind: 'target-absent', loadAround: 'available' }),
      loadAround,
    })
    expect(controller.reconcileMessageTargetAfterResize({
      conversationId, executor: absentTarget.executor,
    }), 'resize must not reload a target outside the resident window').toBe(false)
    expect(loadAround).not.toHaveBeenCalled()

    expect(controller.reconcileMessageTargetAfterResize({
      conversationId, executor: harness.executor,
    })).toBe(true)
    harness.setFrameResult({ kind: 'positioned', scrollTop: 443, wrote: true })
    while (harness.callbacks.length) harness.runFrame()
    expect(harness.positionFrame).toHaveBeenCalled()
    expect(controller.snapshot().active).toEqual({ request, phase: { kind: 'settled' } })
    expect(harness.complete, 'resize must not repeat navigation completion or highlighting').toHaveBeenCalledOnce()
    expect(controller.reconcileLiveEdge({
      conversationId, executor: inertLiveEdgeExecutor(), rearmEligibleFromGeometry: true,
    }), 'a later append must not replace the fixed message target').toBe(false)

    controller.observeUserInput(conversationId)
    harness.positionFrame.mockClear()
    expect(controller.reconcileMessageTargetAfterResize({
      conversationId, executor: harness.executor,
    }), 'user takeover must prevent a stale target from moving the reader').toBe(false)
    expect(harness.positionFrame).not.toHaveBeenCalled()
  })

  it('loads an absent target once and re-drives it when the load completes', async () => {
    let available = false
    let resolveLoad!: () => void
    const loadPromise = new Promise<void>((resolve) => {
      resolveLoad = resolve
    })
    const loadAround = vi.fn(() => loadPromise)
    const harness = targetHarness({
      reachability: (loadStatus) =>
        available
          ? {
              kind: 'available',
              index: 12,
              mounted: false,
              placement: 'viable',
            }
          : { kind: 'target-absent', loadAround: loadStatus },
      loadAround,
    })
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginExplicitTarget({
      conversationId,
      messageId: 'target-a',
      executor: harness.executor,
    })
    const refreshed = controller.beginExplicitTarget({
      conversationId,
      messageId: 'target-a',
      executor: harness.executor,
    })

    expect(refreshed?.generation).toBe(request?.generation)
    expect(loadAround).toHaveBeenCalledTimes(1)
    expect(harness.beginLoop).not.toHaveBeenCalled()

    available = true
    resolveLoad()
    await loadPromise
    await Promise.resolve()

    expect(harness.beginLoop).toHaveBeenCalledTimes(1)
    expect(harness.callbacks).toHaveLength(1)
  })

  it('keeps an exhausted wait target pending without repeating its around load', async () => {
    const loadAround = vi.fn().mockResolvedValue(undefined)
    const harness = targetHarness({
      reachability: (loadStatus) => ({
        kind: 'target-absent',
        loadAround: loadStatus,
      }),
      loadAround,
    })
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const request = controller.beginExplicitTarget({
      conversationId,
      messageId: 'missing-target',
      executor: harness.executor,
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(controller.snapshot().active).toMatchObject({
      request: { generation: request!.generation },
      phase: { kind: 'pending', reason: 'target-not-indexed' },
    })
    controller.refreshExplicitTarget({
      conversationId,
      generation: request!.generation,
      executor: harness.executor,
    })
    expect(loadAround).toHaveBeenCalledTimes(1)
    expect(harness.complete).not.toHaveBeenCalled()
  })

  it('settles after four stable frames and records every actual write', () => {
    const harness = targetHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    controller.beginExplicitTarget({
      conversationId,
      messageId: 'stable-target',
      executor: harness.executor,
    })

    for (const scrollTop of [100, 115, 116, 117, 118]) {
      harness.setFrameResult({
        kind: 'positioned',
        scrollTop,
        wrote: true,
      })
      harness.runFrame()
    }

    expect(harness.positionFrame).toHaveBeenCalledTimes(5)
    expect(harness.recordFrame).toHaveBeenCalledTimes(5)
    expect(harness.recordFrame).toHaveBeenCalledWith(true)
    expect(harness.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        desired: expect.objectContaining({ messageId: 'stable-target' }),
      }),
      'settled',
      true,
    )
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it('completes best-effort after exactly thirty non-converging writes', () => {
    const harness = targetHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    controller.beginExplicitTarget({
      conversationId,
      messageId: 'moving-target',
      executor: harness.executor,
    })

    for (let frame = 0; frame < 30; frame += 1) {
      harness.setFrameResult({
        kind: 'positioned',
        scrollTop: frame * 20,
        wrote: true,
      })
      harness.runFrame()
    }
    expect(harness.complete).not.toHaveBeenCalled()
    harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(30)
    expect(harness.recordFrame).toHaveBeenCalledTimes(30)
    expect(harness.complete).toHaveBeenCalledWith(
      expect.any(Object),
      'best-effort',
      true,
    )
  })

  // FLM-255: with a scrollbar that takes space, the iOS library holds a jump's write until the
  // released fling ends: 70 frames after the jump's first frame in a WebKit replay. The jump read
  // the fling's slowing position as its own landing and settled there, or ran out of its 30 frames,
  // and its held write was refused. A held frame lands nothing and does not spend the jump's frames.
  it('lands a message jump after a fling that holds its write past its frames', () => {
    const harness = targetHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    harness.setFrameResult({ kind: 'held' })
    controller.beginExplicitTarget({ conversationId, messageId: 'target-a', executor: harness.executor })
    for (let frame = 0; frame < 71; frame += 1) harness.runFrame()
    expect(harness.complete).not.toHaveBeenCalled()

    harness.setFrameResult({ kind: 'positioned', scrollTop: 1825, wrote: true })
    while (harness.callbacks.length) harness.runFrame()
    expect(harness.complete).toHaveBeenCalledWith(expect.any(Object), 'settled', true)
  })

  it('still ends a message jump whose write stays held', () => {
    const harness = targetHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    harness.setFrameResult({ kind: 'held' })
    controller.beginExplicitTarget({ conversationId, messageId: 'target-a', executor: harness.executor })
    for (let frame = 0; frame < 10_000 && harness.callbacks.length; frame += 1) harness.runFrame()
    expect(harness.complete).toHaveBeenCalledWith(expect.any(Object), 'best-effort', true)
  })

  it('reports user takeover and invalidates the queued target frame', () => {
    const harness = targetHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    controller.beginExplicitTarget({
      conversationId,
      messageId: 'cancelled-target',
      executor: harness.executor,
    })
    const staleFrame = harness.callbacks.shift()!

    controller.observeUserInput(conversationId)
    staleFrame()

    expect(harness.positionFrame).not.toHaveBeenCalled()
    expect(harness.finish).toHaveBeenCalledTimes(1)
    expect(harness.leases[0].isCurrent()).toBe(false)
    expect(harness.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        desired: expect.objectContaining({ messageId: 'cancelled-target' }),
      }),
      'user-takeover',
      false,
    )
  })

  it('treats a 301px geometry drift as user takeover', () => {
    const controller = new PositioningController()
    const harness = targetHarness({
      observeMovement: delta => controller.observeUserScroll(conversationId, delta),
    })
    harness.setFrameResult({
      kind: 'positioned',
      scrollTop: 100,
      wrote: true,
    })
    observeLiveEntry(controller)
    controller.beginExplicitTarget({
      conversationId,
      messageId: 'dragged-away-target',
      executor: harness.executor,
    })
    harness.runFrame()
    harness.setScrollTop(401)
    harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenCalledWith(
      expect.any(Object),
      'user-takeover',
      true,
    )
    expect(controller.snapshot().active).toBeNull()
  })

  it('silently supersedes target A with B and drops A queued work', () => {
    const targetA = targetHarness()
    const targetB = targetHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    controller.beginExplicitTarget({
      conversationId,
      messageId: 'target-a',
      executor: targetA.executor,
    })
    const staleFrame = targetA.callbacks.shift()!
    const targetBRequest = controller.beginExplicitTarget({
      conversationId,
      messageId: 'target-b',
      executor: targetB.executor,
    })

    staleFrame()

    expect(targetA.finish).toHaveBeenCalledTimes(1)
    expect(targetA.positionFrame).not.toHaveBeenCalled()
    expect(targetA.complete).not.toHaveBeenCalled()
    expect(targetB.callbacks).toHaveLength(1)
    expect(controller.snapshot().active?.request).toBe(targetBRequest)
  })

  it('drops an around-load completion after switching rooms without completing the target', async () => {
    let resolveLoad!: () => void
    const loadPromise = new Promise<void>((resolve) => {
      resolveLoad = resolve
    })
    const harness = targetHarness({
      reachability: (loadStatus) => ({
        kind: 'target-absent',
        loadAround: loadStatus,
      }),
      loadAround: () => loadPromise,
    })
    const controller = new PositioningController()
    observeLiveEntry(controller)
    controller.beginExplicitTarget({
      conversationId,
      messageId: 'old-room-target',
      executor: harness.executor,
    })

    observeLiveEntry(controller, 'next-room@example.test')
    resolveLoad()
    await loadPromise
    await Promise.resolve()

    expect(harness.beginLoop).not.toHaveBeenCalled()
    expect(harness.complete).not.toHaveBeenCalled()
    expect(controller.snapshot().currentConversationId).toBe(
      'next-room@example.test',
    )
  })

  it('lets a target supersede unread entry without completing the marker or target', () => {
    const markerCallbacks: Array<() => void> = []
    const markerFinish = vi.fn()
    const markerExecutor: UnreadMarkerExecutor = {
      liveEdge: inertLiveEdgeExecutor(),
      reachability: () => ({
        kind: 'available',
        index: 3,
        mounted: true,
        placement: 'viable',
      }),
      beginLoop: () => ({
        schedule: (callback) => markerCallbacks.push(callback),
        recordFrame: vi.fn(),
        finish: markerFinish,
      }),
      readGeometry: () => ({ scrollTop: 0, contentHeight: 0 }),
      positionFrame: () => ({ kind: 'waiting' }),
    }
    const target = targetHarness()
    const controller = new PositioningController()
    controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: deriveEntryPositionFacts({
        syncedLiveEdge: false,
        savedAnchor: null,
        savedOffsetPx: null,
        firstUnreadMessageId: 'first-unread',
        unreadMarkerAlign: 'start',
      }),
      executor: markerExecutor,
    })
    const staleMarkerFrame = markerCallbacks.shift()!

    controller.beginExplicitTarget({
      conversationId,
      messageId: 'explicit-target',
      executor: target.executor,
    })
    staleMarkerFrame()

    expect(markerFinish).toHaveBeenCalledTimes(1)
    expect(target.complete).not.toHaveBeenCalled()
    expect(target.callbacks).toHaveLength(1)
  })

  it('lets a newer unread entry silently cancel an explicit target', () => {
    const target = targetHarness()
    const markerFinish = vi.fn()
    const markerExecutor: UnreadMarkerExecutor = {
      liveEdge: inertLiveEdgeExecutor(),
      reachability: () => ({
        kind: 'available',
        index: 3,
        mounted: true,
        placement: 'viable',
      }),
      beginLoop: () => ({
        schedule: vi.fn(),
        recordFrame: vi.fn(),
        finish: markerFinish,
      }),
      readGeometry: () => ({ scrollTop: 0, contentHeight: 0 }),
      positionFrame: () => ({ kind: 'waiting' }),
    }
    const controller = new PositioningController()
    observeLiveEntry(controller)
    controller.beginExplicitTarget({
      conversationId,
      messageId: 'superseded-target',
      executor: target.executor,
    })
    const staleTargetFrame = target.callbacks.shift()!

    controller.beginUnreadMarkerEntry({
      conversationId,
      entryFacts: deriveEntryPositionFacts({
        syncedLiveEdge: false,
        savedAnchor: null,
        savedOffsetPx: null,
        firstUnreadMessageId: 'first-unread',
        unreadMarkerAlign: 'start',
      }),
      executor: markerExecutor,
    })
    staleTargetFrame()

    expect(target.finish).toHaveBeenCalledTimes(1)
    expect(target.positionFrame).not.toHaveBeenCalled()
    expect(target.complete).not.toHaveBeenCalled()
    expect(markerFinish).not.toHaveBeenCalled()
  })
})

/**
 * Anchor preservation was the only executor without an ownership block of its own. What existed
 * lived inside the live-edge block, testing how the two interact: that an outgoing live edge
 * supersedes a controller-owned media anchor, and that divider layout preservation runs through the
 * same execution machine. Its own lifecycle — what settles it, what ends it best-effort, what a
 * queued frame may still do once it has lost the position — was covered only at the adapter layer.
 */
describe('positioning controller anchor-preservation ownership', () => {
  function anchorHarness(
    frameResult: () => AnchorPreservationFrameResult = () => ({
      kind: 'positioned',
      scrollTop: 500,
      reassert: true,
    }),
  ) {
    const callbacks: Array<() => void> = []
    const finish = vi.fn()
    const recordFrame = vi.fn()
    const complete = vi.fn()
    const positionFrame = vi.fn(frameResult)
    const executor: AnchorPreservationExecutor = {
      observeGeometry: () => 0,
      reachability: () => ({
        kind: 'available',
        index: 5,
        mounted: true,
        placement: 'viable',
      }),
      beginLoop: () => ({
        schedule: (callback) => callbacks.push(callback),
        recordFrame,
        finish,
      }),
      positionFrame,
      complete,
    }
    return {
      executor,
      callbacks,
      finish,
      recordFrame,
      complete,
      positionFrame,
      runFrame: () => {
        const callback = callbacks.shift()
        expect(callback, 'a frame must be queued').toBeDefined()
        callback!()
      },
    }
  }

  const mediaAnchor = {
    kind: 'anchor' as const,
    messageId: 'media-row',
    placement: { kind: 'bottom-fraction' as const, fraction: messageFraction(0.5) },
  }

  function beginMedia(controller: PositioningController, harness: ReturnType<typeof anchorHarness>) {
    observeLiveEntry(controller)
    const request = controller.beginMediaPreservation({
      conversationId,
      desired: mediaAnchor,
      executor: harness.executor,
    })
    expect(request, 'media preservation must be accepted').not.toBeNull()
    return request!
  }

  it('cancels the preservation lease before writing a sampled user movement', () => {
    const harness = anchorHarness()
    const observedFrames = vi.spyOn(harness.executor, 'positionFrame')
    const controller = new PositioningController()
    const request = beginMedia(controller, harness)
    const lease = observedFrames.mock.calls[0][1]
    harness.executor.observeGeometry = () => controller.observeUserScroll(conversationId, -50)
    harness.runFrame()
    expect(lease.isCurrent()).toBe(false)
    expect(observedFrames).toHaveBeenCalledTimes(1)
    expect(harness.complete).toHaveBeenCalledExactlyOnceWith(request, 'user-takeover')
    expect(harness.finish).toHaveBeenCalledOnce()
    expect(controller.snapshot().active).toBeNull()
  })

  it('settles as soon as a frame stops asking to re-assert', () => {
    // Preservation is not a fixed frame budget: the executor decides it has converged, and the
    // controller must take that answer rather than keep re-asserting to the cap.
    let reassert = true
    const harness = anchorHarness(() => ({ kind: 'positioned', scrollTop: 500, reassert }))
    const controller = new PositioningController()
    beginMedia(controller, harness)

    reassert = false
    harness.runFrame()

    expect(harness.complete).toHaveBeenCalledWith(expect.anything(), 'settled')
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it('settles once the measured position holds still, and stops reporting writes', () => {
    // Eight frames inside the 8px drift window mean the row has stopped moving. Every frame after
    // the first reports no write, which is what tells the re-assert monitor the loop is quiet.
    const harness = anchorHarness()
    const controller = new PositioningController()
    beginMedia(controller, harness)

    // ANCHOR_PRESERVATION_STABLE_FRAMES
    for (let i = 0; i < 8 + 1; i++) harness.runFrame()

    expect(harness.recordFrame).toHaveBeenCalledWith(true)
    expect(harness.recordFrame).toHaveBeenLastCalledWith(false)
    expect(harness.complete).toHaveBeenCalledWith(expect.anything(), 'settled')
    expect(controller.snapshot().active?.phase).toEqual({ kind: 'settled' })
  })

  it('counts a frame exactly on the drift bound as still, and one past it as movement', () => {
    // ANCHOR_PRESERVATION_DRIFT_PX is 8, and the window is inclusive: a row settling by exactly 8px
    // per frame has stopped moving for positioning purposes. Nothing else pins that boundary, so a
    // stricter comparison would pass every other test here while never letting a slow settle finish.
    const stepBy = (px: number) => {
      let scrollTop = 0
      const harness = anchorHarness(() => ({
        kind: 'positioned',
        scrollTop: (scrollTop += px),
        reassert: true,
      }))
      const controller = new PositioningController()
      beginMedia(controller, harness)
      for (let i = 0; i < 8 + 1; i++) harness.runFrame()
      return harness
    }

    expect(stepBy(8).complete).toHaveBeenCalledWith(expect.anything(), 'settled')
    expect(stepBy(9).complete).not.toHaveBeenCalled()
  })

  it('ends best-effort when the anchor stops being reachable', () => {
    let available = true
    const harness = anchorHarness(() =>
      available
        ? { kind: 'positioned', scrollTop: 500, reassert: true }
        : { kind: 'unavailable' },
    )
    const controller = new PositioningController()
    beginMedia(controller, harness)

    available = false
    harness.runFrame()

    expect(harness.complete).toHaveBeenCalledWith(expect.anything(), 'best-effort')
  })

  it('gives up best-effort at the frame cap rather than re-asserting forever', () => {
    // A row that never stops moving — a still-decoding image — must not hold the position for good.
    let scrollTop = 0
    const harness = anchorHarness(() => ({
      kind: 'positioned',
      scrollTop: (scrollTop += 100),
      reassert: true,
    }))
    const controller = new PositioningController()
    beginMedia(controller, harness)

    // ANCHOR_PRESERVATION_REASSERT_FRAMES
    for (let i = 0; i < 90 + 1; i++) harness.runFrame()

    expect(harness.complete).toHaveBeenCalledWith(expect.anything(), 'best-effort')
    // It stopped rather than merely reported: nothing is queued, and the budget covered the
    // initial write plus its re-assert frames, not one frame more.
    expect(harness.callbacks).toHaveLength(0)
    expect(harness.positionFrame).toHaveBeenCalledTimes(90 + 1)
  })

  it('cancels on genuine user input and rejects the frame already queued', () => {
    const harness = anchorHarness()
    const controller = new PositioningController()
    const request = beginMedia(controller, harness)
    const framesBefore = harness.positionFrame.mock.calls.length

    controller.observeUserInput(conversationId)
    harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(framesBefore)
    expect(controller.snapshot().active?.request.generation).not.toBe(request.generation)
  })

  it('rejects a queued frame once the conversation is deactivated', () => {
    const harness = anchorHarness()
    const controller = new PositioningController()
    const request = beginMedia(controller, harness)
    const framesBefore = harness.positionFrame.mock.calls.length

    controller.deactivate(conversationId, request.generation)
    harness.runFrame()

    expect(harness.positionFrame).toHaveBeenCalledTimes(framesBefore)
    expect(controller.snapshot().active).toBeNull()
  })

  it('refuses layout preservation while another request is still positioning', () => {
    // Divider movement is ambient: it may hold a settled reading point, but it must never take the
    // position from a request the reader is still waiting to reach.
    const harness = anchorHarness()
    const controller = new PositioningController()
    observeLiveEntry(controller)
    const target = controller.beginExplicitTarget({
      conversationId,
      messageId: 'still-arriving',
      executor: {
        reachability: () => ({ kind: 'target-absent', loadAround: 'loading' }),
        beginLoop: () => null,
        observeGeometry: () => 0,
        positionFrame: () => ({ kind: 'waiting' }),
        complete: vi.fn(),
      },
    })
    expect(target, 'the explicit target must own the position first').not.toBeNull()

    const refused = controller.beginLayoutPreservation({
      conversationId,
      reason: 'divider-mutation',
      desired: mediaAnchor,
      executor: harness.executor,
    })

    expect(refused).toBeNull()
    expect(controller.snapshot().active?.request.generation).toBe(target!.generation)
  })
})

describe('position fact adapters', () => {
  it('derives mounted state from the current virtual window', () => {
    const virtualizer = {
      itemCount: 100,
      getIndexForMessageId: () => 42,
      getVirtualItems: () => [{ index: 42, start: 1000, size: 64, key: 'message-42' }],
    } as unknown as MessageVirtualizer
    const mounted = deriveTargetReachability({
      messageId: 'message-42',
      hasRows: true,
      virtualizer,
      loadAround: 'available',
    })
    virtualizer.getVirtualItems = () => []
    const unmounted = deriveTargetReachability({
      messageId: 'message-42',
      hasRows: true,
      virtualizer,
      loadAround: 'available',
    })

    // Remembering a previous mount would return the same result for both current windows.
    expect(mounted).toMatchObject({ kind: 'available', mounted: true })
    expect(unmounted).toMatchObject({ kind: 'available', mounted: false })
  })

  it('derives FAB marker-first behavior from its current offset', () => {
    const geometry = readScrollGeometry({
      scrollTop: 500,
      scrollHeight: 3000,
      clientHeight: 600,
    } as HTMLElement)
    const below = deriveLiveEdgeNavigationFacts({
      firstUnreadMessageId: 'message-50',
      markerOffsetPx: 1400,
      geometry,
      virtualized: true,
    })
    const visible = deriveLiveEdgeNavigationFacts({
      firstUnreadMessageId: 'message-50',
      markerOffsetPx: 900,
      geometry,
      virtualized: true,
    })

    expect(below.unreadMarkerNeedsVisit).toBe(true)
    expect(visible.unreadMarkerNeedsVisit).toBe(false)
  })
})
