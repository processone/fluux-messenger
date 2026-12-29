import { describe, expect, it } from 'vitest'
import {
  PositioningController,
  type AnchorPreservationExecutor,
  type AnchorPreservationFrameResult,
  type DirectionalHistoryExecutor,
  type DirectionalHistoryFrameResult,
  type ExplicitTargetExecutor,
  type ExplicitTargetFrameResult,
  type LiveEdgeExecutor,
  type LiveEdgeFrameResult,
  type PositionExecutionLease,
  type PositionFrameLoop,
  type ResidentTopExecutor,
  type SavedPositionExecutor,
  type SavedPositionFrameResult,
  type UnreadMarkerExecutor,
  type UnreadMarkerFrameResult,
} from './positioningController'
import { deriveEntryPositionFacts } from './scrollPositionFacts'
import { messageFraction, pixelOffset, type ReachabilityFacts } from './scrollPositionModel'
import { resetScrollShadowDiagnostics } from './scrollPositionShadow'

const room = 'room@example.test'

type Reachability = ReachabilityFacts
type Script<T> = T[]

const mounted: Reachability = { kind: 'available', index: 4, mounted: true, placement: 'viable' }
const absent = (loadAround: 'available' | 'loading' | 'exhausted' | 'unavailable'): Reachability =>
  ({ kind: 'target-absent', loadAround })
const liveTail: Reachability = {
  kind: 'global-live-edge',
  state: { kind: 'resident-tail', index: 9, mounted: true },
}
const liveRecenter: Reachability = { kind: 'global-live-edge', state: { kind: 'recenter-available' } }

function next<T>(script: Script<T>, cursor: { i: number }): T {
  const value = script[Math.min(cursor.i, script.length - 1)]
  cursor.i += 1
  return value
}

class Trace {
  readonly lines: string[] = []
  readonly callbacks: Array<() => void> = []
  readonly leases: PositionExecutionLease[] = []
  readonly controller = new PositioningController(
    (owned) => this.note(`onMessageTargetOwnership ${owned}`),
    (id) => this.note(`onUserNavigation ${id}`),
    (id) => this.note(`onUserTakeover ${id}`),
    () => this.note('onInteractionEnd'),
  )
  private readonly generations = new Map<number, number>()

  constructor(readonly title: string) {
    this.lines.push(`## ${title}`)
  }

  private ordinal(generation: number): number {
    if (!this.generations.has(generation)) this.generations.set(generation, this.generations.size + 1)
    return this.generations.get(generation)!
  }

  /** The controller's state, with generations renumbered so a global counter cannot leak in. */
  state(): string {
    const active = this.controller.snapshot().active
    if (!active) return 'idle'
    const { phase, request } = active
    const detail = phase.kind === 'pending'
      ? `:${phase.reason}`
      : phase.kind === 'loading-around'
        ? `:${phase.messageId}`
        : phase.kind === 'mounting'
          ? `:${phase.index}`
          : phase.kind === 'unavailable'
            ? `:${phase.policy.kind}`
            : ''
    const source = request.source
    const reason = 'reason' in source ? `/${source.reason}` : ''
    return `${phase.kind}${detail} ${request.desired.kind} ${source.kind}${reason} g${this.ordinal(request.generation)}`
  }

  note(text: string): void {
    this.lines.push(`${text} | ${this.controller ? this.state() : 'init'}`)
  }

  loop(name: string, options: { failSchedule?: boolean; nullLoop?: boolean } = {}) {
    return (lease: PositionExecutionLease): PositionFrameLoop | null => {
      this.leases.push(lease)
      this.note(`${name}.beginLoop budget=${lease.frameBudget} current=${lease.isCurrent()}`)
      if (options.nullLoop) return null
      return {
        schedule: (callback) => {
          this.note(`${name}.loop.schedule`)
          if (options.failSchedule) throw new Error('rAF unavailable')
          this.callbacks.push(callback)
        },
        recordFrame: (wrote) => this.note(`${name}.loop.record wrote=${wrote}`),
        finish: () => this.note(`${name}.loop.finish`),
      }
    }
  }

  /** Runs scheduled frames until none is pending, up to a cap, tracing each one. */
  drain(limit = 400): void {
    for (let n = 1; n <= limit; n += 1) {
      const callback = this.callbacks.shift()
      if (!callback) return
      this.note(`frame ${n}`)
      callback()
    }
    this.lines.push(`drain stopped at cap ${limit}, ${this.callbacks.length} frame(s) pending`)
  }

  /**
   * Runs frames to the end without tracing each one, for runs that last hundreds of frames. The
   * count of frames and the calls they made still reach the trace, and so does the ending.
   */
  drainQuiet(limit = 2000): void {
    const before = this.lines.length
    let frames = 0
    while (frames < limit) {
      const callback = this.callbacks.shift()
      if (!callback) break
      frames += 1
      callback()
    }
    const calls = this.lines.slice(before)
    const count = (needle: string) => calls.filter((line) => line.includes(needle)).length
    this.lines.length = before
    this.lines.push(
      `quiet drain: ${frames} frames, ${count('positionFrame')} position calls, ${count('loop.record')} records, ${count('loop.schedule')} schedules`,
      ...calls.filter((line) => /complete|loop\.finish|onUser|onMessage/.test(line)),
    )
  }

  /** Runs one scheduled frame, tracing it. */
  step(): void {
    const callback = this.callbacks.shift()
    this.note(callback ? 'frame' : 'no frame pending')
    callback?.()
  }

  async settleMicrotasks(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    this.note('microtasks flushed')
  }
}

const liveFrame = (wrote: boolean, reassert: boolean, scrollTop = 1000, atLiveEdge = true): LiveEdgeFrameResult =>
  ({ kind: 'positioned', scrollTop, atLiveEdge, wrote, reassert })

function liveExecutor(
  t: Trace,
  frames: Script<LiveEdgeFrameResult | 'throw'>,
  options: {
    reachability?: Script<Reachability>
    loop?: { failSchedule?: boolean; nullLoop?: boolean }
    recenter?: Script<'requested' | 'waiting' | 'unavailable'>
    recenterVersion?: () => string | undefined
  } = {},
): LiveEdgeExecutor {
  const frameCursor = { i: 0 }
  const reachCursor = { i: 0 }
  const recenterCursor = { i: 0 }
  return {
    reachability: () => {
      const facts = next(options.reachability ?? [liveTail], reachCursor)
      t.note(`live.reachability ${facts.kind}`)
      return facts
    },
    get recenterVersion() { return options.recenterVersion?.() },
    recenter: options.recenter
      ? () => {
          const result = next(options.recenter!, recenterCursor)
          t.note(`live.recenter -> ${result}`)
          return result
        }
      : undefined,
    beginLoop: t.loop('live', options.loop),
    positionFrame: (_request, lease) => {
      const result = next(frames, frameCursor)
      t.note(`live.positionFrame current=${lease.isCurrent()} -> ${result === 'throw' ? 'throw' : JSON.stringify(result)}`)
      if (result === 'throw') throw new Error('adapter failed')
      return result
    },
    complete: (_request, outcome) => t.note(`live.complete ${outcome}`),
  }
}

const savedFacts = deriveEntryPositionFacts({
  syncedLiveEdge: false,
  savedAnchor: { messageId: 'saved-message', fraction: 0.5 },
  savedOffsetPx: 900,
})
const unreadFacts = deriveEntryPositionFacts({
  syncedLiveEdge: false,
  savedAnchor: null,
  savedOffsetPx: null,
  firstUnreadMessageId: 'first-unread',
  unreadMarkerAlign: 'start',
})
const anchorDesired = {
  kind: 'anchor' as const,
  messageId: 'message-5',
  placement: { kind: 'bottom-fraction' as const, fraction: messageFraction(0.5) },
}
const historyDesired = {
  kind: 'anchor' as const,
  messageId: 'top-visible',
  placement: { kind: 'top-offset' as const, offsetPx: pixelOffset(-12) },
}

function savedExecutor(
  t: Trace,
  frames: Script<SavedPositionFrameResult | 'throw'>,
  options: {
    reachability?: Script<Reachability>
    loop?: { failSchedule?: boolean; nullLoop?: boolean }
    loadAround?: (() => unknown) | null
    live?: LiveEdgeExecutor
    recenter?: Script<'requested' | 'waiting' | 'unavailable'>
    recenterVersion?: () => string | undefined
  } = {},
): SavedPositionExecutor {
  const frameCursor = { i: 0 }
  const reachCursor = { i: 0 }
  const recenterCursor = { i: 0 }
  return {
    reachability: (desired, loadAround) => {
      const facts = next(options.reachability ?? [mounted], reachCursor)
      t.note(`saved.reachability ${desired.kind} loadAround=${loadAround} -> ${facts.kind}`)
      return facts
    },
    loadAround: options.loadAround === null
      ? undefined
      : (id) => {
          t.note(`saved.loadAround ${id}`)
          return options.loadAround?.()
        },
    get recenterVersion() { return options.recenterVersion?.() },
    recenterLiveEdge: options.recenter
      ? () => {
          const result = next(options.recenter!, recenterCursor)
          t.note(`saved.recenterLiveEdge -> ${result}`)
          return result
        }
      : undefined,
    liveEdge: options.live ?? liveExecutor(t, [liveFrame(true, false)]),
    beginLoop: t.loop('saved', options.loop),
    positionFrame: (request, lease) => {
      const result = next(frames, frameCursor)
      t.note(`saved.positionFrame ${request.desired.kind} current=${lease.isCurrent()} -> ${result === 'throw' ? 'throw' : JSON.stringify(result)}`)
      if (result === 'throw') throw new Error('adapter failed')
      return result
    },
    complete: (_request, outcome) => t.note(`saved.complete ${outcome}`),
  }
}

function unreadExecutor(
  t: Trace,
  frames: Script<UnreadMarkerFrameResult | 'throw'>,
  options: {
    reachability?: Script<Reachability>
    loop?: { failSchedule?: boolean; nullLoop?: boolean }
    geometry?: Script<{ scrollTop: number; contentHeight: number; pendingFling?: boolean } | null> | 'follow'
    live?: LiveEdgeExecutor
    noComplete?: boolean
    follow?: () => number
  } = {},
): UnreadMarkerExecutor {
  const frameCursor = { i: 0 }
  const reachCursor = { i: 0 }
  const geometryCursor = { i: 0 }
  let lastTop = 400
  return {
    reachability: (desired) => {
      const facts = next(options.reachability ?? [mounted], reachCursor)
      t.note(`unread.reachability ${desired.kind} -> ${facts.kind}`)
      return facts
    },
    liveEdge: options.live ?? liveExecutor(t, [liveFrame(true, false)]),
    beginLoop: t.loop('unread', options.loop),
    readGeometry: () => {
      const geometry = options.geometry && options.geometry !== 'follow'
        ? next(options.geometry, geometryCursor)
        : { scrollTop: options.follow ? options.follow() : lastTop, contentHeight: 5000 }
      t.note(`unread.readGeometry -> ${JSON.stringify(geometry)}`)
      return geometry
    },
    positionFrame: (_request, lease) => {
      const result = next(frames, frameCursor)
      t.note(`unread.positionFrame current=${lease.isCurrent()} -> ${result === 'throw' ? 'throw' : JSON.stringify(result)}`)
      if (result === 'throw') throw new Error('adapter failed')
      if (result.kind === 'positioned') lastTop = result.scrollTop
      return result
    },
    complete: options.noComplete
      ? undefined
      : (_request, outcome) => t.note(`unread.complete ${outcome}`),
  }
}

function targetExecutor(
  t: Trace,
  frames: Script<ExplicitTargetFrameResult | 'throw'>,
  options: {
    reachability?: Script<Reachability>
    loop?: { failSchedule?: boolean; nullLoop?: boolean }
    loadAround?: (() => unknown) | null
  } = {},
): ExplicitTargetExecutor {
  const frameCursor = { i: 0 }
  const reachCursor = { i: 0 }
  return {
    reachability: (desired, loadAround) => {
      const facts = next(options.reachability ?? [mounted], reachCursor)
      t.note(`target.reachability ${desired.kind} loadAround=${loadAround} -> ${facts.kind}`)
      return facts
    },
    loadAround: options.loadAround === null
      ? undefined
      : (id) => {
          t.note(`target.loadAround ${id}`)
          return options.loadAround?.()
        },
    beginLoop: t.loop('target', options.loop),
    observeGeometry: (resetInput) => t.note(`target.observeGeometry reset=${resetInput}`),
    positionFrame: (_request, lease, placement) => {
      const result = next(frames, frameCursor)
      t.note(`target.positionFrame placement=${placement} current=${lease.isCurrent()} -> ${result === 'throw' ? 'throw' : JSON.stringify(result)}`)
      if (result === 'throw') throw new Error('adapter failed')
      return result
    },
    complete: (_request, outcome, applied) => t.note(`target.complete ${outcome} applied=${applied}`),
  }
}

function residentTopExecutor(
  t: Trace,
  frames: Script<number | null | 'throw'>,
  options: {
    reachability?: Script<Reachability>
    loop?: { failSchedule?: boolean; nullLoop?: boolean }
    start?: 'started' | 'unavailable'
  } = {},
): ResidentTopExecutor {
  const frameCursor = { i: 0 }
  const reachCursor = { i: 0 }
  return {
    reachability: () => {
      const facts = next(options.reachability ?? [mounted], reachCursor)
      t.note(`top.reachability -> ${facts.kind}`)
      return facts
    },
    beginLoop: t.loop('top', options.loop),
    start: (_request, lease) => {
      t.note(`top.start current=${lease.isCurrent()} -> ${options.start ?? 'started'}`)
      return { kind: options.start ?? 'started' }
    },
    positionFrame: (lease) => {
      const result = next(frames, frameCursor)
      t.note(`top.positionFrame current=${lease.isCurrent()} -> ${result}`)
      if (result === 'throw') throw new Error('adapter failed')
      return result
    },
    complete: (_request, outcome) => t.note(`top.complete ${outcome}`),
  }
}

function anchorExecutor(
  t: Trace,
  frames: Script<AnchorPreservationFrameResult | 'throw'>,
  options: {
    reachability?: Script<Reachability>
    loop?: { failSchedule?: boolean; nullLoop?: boolean }
    name?: string
  } = {},
): AnchorPreservationExecutor {
  const frameCursor = { i: 0 }
  const reachCursor = { i: 0 }
  const name = options.name ?? 'anchor'
  return {
    observeGeometry: () => t.note(`${name}.observeGeometry`),
    reachability: () => {
      const facts = next(options.reachability ?? [mounted], reachCursor)
      t.note(`${name}.reachability -> ${facts.kind}`)
      return facts
    },
    beginLoop: t.loop(name, options.loop),
    positionFrame: (_request, lease) => {
      const result = next(frames, frameCursor)
      t.note(`${name}.positionFrame current=${lease.isCurrent()} -> ${result === 'throw' ? 'throw' : JSON.stringify(result)}`)
      if (result === 'throw') throw new Error('adapter failed')
      return result
    },
    complete: (_request, outcome) => t.note(`${name}.complete ${outcome}`),
  }
}

function historyExecutor(
  t: Trace,
  frames: Script<DirectionalHistoryFrameResult | 'throw'>,
  options: {
    reachability?: Script<Reachability>
    loop?: { failSchedule?: boolean; nullLoop?: boolean }
  } = {},
): DirectionalHistoryExecutor {
  const frameCursor = { i: 0 }
  const reachCursor = { i: 0 }
  return {
    reachability: () => {
      const facts = next(options.reachability ?? [mounted], reachCursor)
      t.note(`history.reachability -> ${facts.kind}`)
      return facts
    },
    beginLoop: t.loop('history', options.loop),
    positionFrame: (_request, lease) => {
      const result = next(frames, frameCursor)
      t.note(`history.positionFrame current=${lease.isCurrent()} -> ${result === 'throw' ? 'throw' : JSON.stringify(result)}`)
      if (result === 'throw') throw new Error('adapter failed')
      return result
    },
    complete: (_request, outcome) => t.note(`history.complete ${outcome}`),
  }
}

const anchored = (reassert: boolean, scrollTop = 500): AnchorPreservationFrameResult =>
  ({ kind: 'positioned', scrollTop, reassert })
const historyFrame = (wrote: boolean, reassert: boolean, scrollTop = 500): DirectionalHistoryFrameResult =>
  ({ kind: 'positioned', scrollTop, wrote, reassert })
const savedFrame = (reassert: boolean, scrollTop = 400): SavedPositionFrameResult =>
  ({ kind: 'positioned', scrollTop, reassert })
const targetFrame = (wrote: boolean, scrollTop = 400): ExplicitTargetFrameResult =>
  ({ kind: 'positioned', scrollTop, wrote })
const unreadFrame = (scrollTop = 400, atLiveEdge = false): UnreadMarkerFrameResult =>
  ({ kind: 'positioned', scrollTop, atLiveEdge })

/** The conversation's entry, as the hook observes it before any request: names the current room. */
function enterLive(t: Trace): void {
  t.controller.observeEntry({
    event: 'entry',
    conversationId: room,
    entryFacts: deriveEntryPositionFacts({ syncedLiveEdge: false, savedAnchor: null, savedOffsetPx: null }),
    reachability: () => liveTail,
    actual: { desired: { kind: 'live-edge', follow: true }, phase: 'positioning' },
  })
  // The reader has been at the live edge for a while: a settled position, written without a trace.
  t.controller.beginLiveEdgeRequest({
    conversationId: room,
    source: { kind: 'ambient-live-edge', reason: 'geometry-rearm' },
    executor: {
      reachability: () => liveTail,
      beginLoop: () => null,
      positionFrame: () => liveFrame(true, false),
      complete: () => {},
    },
  })
  t.note('entered conversation')
}

type Scenario = [name: string, run: (t: Trace) => void | Promise<void>]

const scenarios: Scenario[] = [
  ['saved position: anchor outside the window loads around once, then positions', async (t) => {
    const executor = savedExecutor(t, [savedFrame(false)], {
      // Entry preflight reads the first fact, the drive the second (which starts the load), the
      // redrive after the load the third.
      reachability: [absent('available'), absent('available'), mounted],
      loadAround: () => Promise.resolve(),
    })
    const request = t.controller.beginSavedPositionEntry({ conversationId: room, entryFacts: savedFacts, executor })
    t.note(`pending=${t.controller.isSavedPositionPending(room)}`)
    await t.settleMicrotasks()
    t.note(`refresh -> ${t.controller.refreshSavedPosition({
      conversationId: room, generation: request!.generation, executor,
    })}`)
    t.drain()
  }],
  ['saved position: load around returns nothing and is exhausted', (t) => {
    t.controller.beginSavedPositionEntry({
      conversationId: room,
      entryFacts: savedFacts,
      executor: savedExecutor(t, [savedFrame(false)], {
        reachability: [absent('available'), absent('available'), absent('exhausted')],
        loadAround: () => null,
      }),
    })
    t.drain()
  }],
  ['saved position: load around fails, anchor stays absent, falls back', async (t) => {
    const executor = savedExecutor(t, [savedFrame(false)], {
      reachability: [absent('available'), absent('available'), absent('exhausted')],
      loadAround: () => Promise.reject(new Error('network')),
    })
    const request = t.controller.beginSavedPositionEntry({ conversationId: room, entryFacts: savedFacts, executor })
    await t.settleMicrotasks()
    t.note(`request=${request ? 'accepted' : 'null'}`)
    t.drain()
  }],
  ['saved position: live-edge fallback needs a recenter, which is requested', (t) => {
    let version = 'v1'
    const live = liveExecutor(t, [liveFrame(true, false)], { reachability: [liveRecenter, liveRecenter, liveTail], recenter: ['requested'], recenterVersion: () => version })
    t.controller.beginSavedPositionEntry({
      conversationId: room,
      entryFacts: savedFacts,
      executor: savedExecutor(t, [{ kind: 'unavailable' }], { live }),
    })
    version = 'v2'
    t.drain()
  }],
  ['message target: no load around, target not indexed, waits', (t) => {
    const executor = targetExecutor(t, [targetFrame(true, 400)], {
      // Preflight, the drive that finds the target not indexed, then the refresh that finds it.
      reachability: [absent('unavailable'), absent('unavailable'), mounted],
      loadAround: null,
    })
    const request = t.controller.beginExplicitTarget({ conversationId: room, messageId: 'target-a', executor })
    t.note(`request=${request ? 'accepted' : 'null'}`)
    t.note(`refresh -> ${t.controller.refreshExplicitTarget({ conversationId: room, generation: request!.generation, executor })}`)
    t.drain()
  }],
  ['message target: outside the window loads around, then positions', async (t) => {
    const executor = targetExecutor(t, [targetFrame(true, 400)], {
      // Preflight, then the drive that starts the load, then the redrive after it.
      reachability: [absent('available'), absent('available'), mounted],
      loadAround: () => Promise.resolve(),
    })
    const request = t.controller.beginExplicitTarget({ conversationId: room, messageId: 'target-a', executor })
    await t.settleMicrotasks()
    t.note(`refresh -> ${t.controller.refreshExplicitTarget({ conversationId: room, generation: request!.generation, executor })}`)
    t.drain()
  }],
  ['message target: load around returns nothing, target not indexed', (t) => {
    t.controller.beginExplicitTarget({
      conversationId: room,
      messageId: 'target-a',
      executor: targetExecutor(t, [targetFrame(true)], {
        reachability: [absent('available'), absent('available'), absent('exhausted')],
        loadAround: () => null,
      }),
    })
    t.drain()
  }],
]

describe('positioning controller transitions', () => {
  it('live edge: one write, no reassert', () => {
    resetScrollShadowDiagnostics()
    const t = new Trace('live edge')
    enterLive(t)
    t.controller.beginLiveEdgeRequest({
      conversationId: room,
      source: { kind: 'ambient-live-edge', reason: 'geometry-rearm' },
      executor: liveExecutor(t, [liveFrame(true, false)]),
    })
    t.drain()
    expect(t.state()).toContain('settled live-edge ambient-live-edge/geometry-rearm')
  })

  it('saved position: one write that needs no reassert', () => {
    resetScrollShadowDiagnostics()
    const t = new Trace('saved position')
    enterLive(t)
    t.controller.beginSavedPositionEntry({
      conversationId: room, entryFacts: savedFacts, executor: savedExecutor(t, [savedFrame(false)]),
    })
    t.drain()
    t.note(`pending=${t.controller.isSavedPositionPending(room)}`)
    expect(t.state()).toContain('settled anchor entry/saved-position')
  })

  it('unread marker: lands and holds for eight frames, then settles', () => {
    resetScrollShadowDiagnostics()
    const t = new Trace('unread marker')
    enterLive(t)
    t.controller.beginUnreadMarkerEntry({
      conversationId: room, entryFacts: unreadFacts, executor: unreadExecutor(t, [unreadFrame(400)]),
    })
    t.drain()
    expect(t.state()).toContain('settled message entry/unread-marker')
  })

  it('message target: positions and settles after four steady frames', () => {
    resetScrollShadowDiagnostics()
    const t = new Trace('message target')
    enterLive(t)
    t.controller.beginExplicitTarget({
      conversationId: room, messageId: 'target-a', executor: targetExecutor(t, [targetFrame(true, 400)]),
    })
    t.note(`ownsTarget=${t.controller.ownsMessageTarget()} pending=${t.controller.hasPendingNavigation(room)}`)
    t.drain()
    t.note(`ownsTarget=${t.controller.ownsMessageTarget()} pending=${t.controller.hasPendingNavigation(room)}`)
    expect(t.state()).toContain('settled message user-navigation/message-target')
  })

  it('resident top: reaches the top and settles after two frames', () => {
    resetScrollShadowDiagnostics()
    const t = new Trace('resident top')
    enterLive(t)
    t.controller.beginResidentTopNavigation({ conversationId: room, executor: residentTopExecutor(t, [900, 300, 0, 0]) })
    t.note(`pendingNavigation=${t.controller.hasPendingNavigation(room)}`)
    t.drain()
    t.note(`pendingNavigation=${t.controller.hasPendingNavigation(room)}`)
    expect(t.state()).toContain('settled resident-top user-navigation/resident-top')
  })

  it('media preservation: one write, no reassert', () => {
    resetScrollShadowDiagnostics()
    const t = new Trace('media preservation')
    enterLive(t)
    t.controller.beginMediaPreservation({
      conversationId: room, desired: anchorDesired, executor: anchorExecutor(t, [anchored(false)], { name: 'media' }),
    })
    t.drain()
    expect(t.state()).toContain('settled anchor media-preservation/remeasure')
  })

  it('directional history: captured, then one write on the shifted window', () => {
    resetScrollShadowDiagnostics()
    const t = new Trace('directional history')
    enterLive(t)
    const request = t.controller.beginDirectionalHistory({
      conversationId: room,
      desired: historyDesired,
      distanceFromBottom: pixelOffset(640),
      executor: historyExecutor(t, [historyFrame(true, false)]),
    })
    t.note(`pending=${t.controller.isDirectionalHistoryPending(room, request!.generation)} holds=${t.controller.holdsDirectionalReading(room, request!.generation)}`)
    t.note(`reconcile -> ${t.controller.reconcileDirectionalHistory({
      conversationId: room, generation: request!.generation, executor: historyExecutor(t, [historyFrame(true, false)]),
    })}`)
    t.note(`pending=${t.controller.isDirectionalHistoryPending(room)}`)
    t.drain()
    expect(t.state()).toContain('settled anchor history-preservation/window-shift')
  })

  it('exercises the loads and recenters its scenarios are named for', async () => {
    const expectations: Array<[string, string[]]> = [
      ['saved position: anchor outside the window loads around once, then positions', ['saved.loadAround', 'saved.reachability anchor loadAround=exhausted -> available', 'saved.complete applied']],
      ['saved position: load around returns nothing and is exhausted', ['saved.loadAround', 'loadAround=exhausted']],
      ['saved position: load around fails, anchor stays absent, falls back', ['saved.loadAround', 'loadAround=exhausted']],
      ['saved position: live-edge fallback needs a recenter, which is requested', ['live.recenter -> requested']],
      ['message target: no load around, target not indexed, waits', ['target.reachability message loadAround=unavailable -> target-absent', 'pending:target-not-indexed']],
      ['message target: outside the window loads around, then positions', ['target.loadAround', 'target.reachability message loadAround=exhausted -> available']],
      ['message target: load around returns nothing, target not indexed', ['target.loadAround', 'loadAround=exhausted']],
    ]
    for (const [name, needles] of expectations) {
      const scenario = scenarios.find(([title]) => title === name)
      expect(scenario, name).toBeDefined()
      resetScrollShadowDiagnostics()
      const t = new Trace(name)
      enterLive(t)
      await scenario![1](t)
      const text = t.lines.join('\n')
      for (const needle of needles) expect(text, `${name}: ${needle}`).toContain(needle)
    }
  })
})
