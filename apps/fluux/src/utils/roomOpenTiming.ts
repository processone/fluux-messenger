import type { DiagnosticEvent } from '@fluux/sdk'
import { SLOW_STAGE_MIN_MS, type createSlowStageLogger } from './slowMomentLogs'

type Stage = Extract<DiagnosticEvent, { kind: 'room-open-stage' }>
type Log = ReturnType<typeof createSlowStageLogger>

export interface RoomOpenDetails {
  cacheMs: number
  otherActivationMs: number
  reactCommitWaitMs: number
  visibleFrameWaitMs: number
  initialRows: number
}

interface Open {
  activation: number
  jid: string
  start: number
  cacheStart?: number
  cacheMs: number
  released?: number
  committed?: number
  renderMs?: number
  observer?: IntersectionObserver
  deadline: number
  log?: Log
  visible?: (activation: number, ms: number, details: RoomOpenDetails) => void
}

let current: Open | undefined

export function stopRoomTiming() {
  if (!current) return
  clearTimeout(current.deadline)
  current.observer?.disconnect()
  document.removeEventListener('visibilitychange', stopRoomTiming)
  current = undefined
}

// Only the activation's own reads count. Background catch-up can read the same
// room concurrently, and a superseded activation can still finish its read.
export function trackRoomStage(event: Stage, jid: string | null, log?: Log, visible?: Open['visible']) {
  const { stage, activation } = event
  if (stage === 'start' || stage === 'cancel') {
    stopRoomTiming()
    if (stage === 'cancel' || !jid || document.hidden || typeof IntersectionObserver === 'undefined') return
    current = { activation, jid, start: performance.now(), cacheMs: 0, log, visible, deadline: window.setTimeout(stopRoomTiming, 15000) }
    document.addEventListener('visibilitychange', stopRoomTiming)
    return
  }
  if (!current || activation !== current.activation) return
  if (stage === 'cache-start') current.cacheStart = performance.now()
  if (stage === 'cache-end' && current.cacheStart !== undefined) {
    current.cacheMs += performance.now() - current.cacheStart
    current.cacheStart = undefined
  }
  if (stage === 'activate') {
    // A cold open could spend the next seconds waiting for the archive.
    if (!jid || jid !== current.jid) return stopRoomTiming()
    current.released = performance.now()
  }
}

// React reports actualDuration only in development and profiling builds.
export function roomTimelineRendered(jid: string, duration: number) {
  if (current?.jid === jid && current.released !== undefined) {
    current.renderMs = (current.renderMs ?? 0) + duration
  }
}

export function roomListCommitted(jid: string, list: HTMLElement | null) {
  const open = current
  if (!open || open.jid !== jid || open.released === undefined || !list) return
  const released = open.released
  // The initial virtualizer commit can contain just an empty spacer.
  const bubbles = list.querySelectorAll('.message-hover-surface')
  if (!bubbles.length) return
  const committed = open.committed ??= performance.now()
  const initialRows = bubbles.length
  // The viewport observer accounts for scrollport clipping without forcing layout.
  // Its timestamp is a visible-frame estimate, not the compositor's presentation time.
  open.observer ??= new IntersectionObserver(entries => {
    if (open !== current || document.hidden || !list.isConnected || list.closest('[inert], [aria-hidden="true"]')) return
    const visible = entries.find(e => e.isIntersecting && e.intersectionRect.width > 0 &&
      e.intersectionRect.height > 0 && list.contains(e.target) &&
      e.target.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false)
    if (!visible) return
    stopRoomTiming()
    const duration = visible.time - open.start
    if (!open.visible && (!open.log || duration < SLOW_STAGE_MIN_MS)) return
    const stages = {
      cache: open.cacheMs,
      otherActivation: Math.max(0, released - open.start - open.cacheMs),
      reactCommitWait: committed - released,
      visibleFrameWait: visible.time - committed,
    }
    open.visible?.(open.activation, duration, {
      cacheMs: stages.cache,
      otherActivationMs: stages.otherActivation,
      reactCommitWaitMs: stages.reactCommitWait,
      visibleFrameWaitMs: stages.visibleFrameWait,
      initialRows,
    })
    if (!open.log || duration < SLOW_STAGE_MIN_MS) return
    const waits = Object.entries(stages)
    const [slowest] = waits.reduce((max, next) => next[1] > max[1] ? next : max)
    const details = waits.map(([name, ms]) => `${name}Ms=${Math.round(ms)}`).join(' ')
    const render = open.renderMs === undefined ? 'na' : Math.round(open.renderMs)
    open.log('roomVisible:room', duration, `slowest=${slowest} ${details} reactRenderMs=${render}`)
  })
  for (const bubble of bubbles) open.observer.observe(bubble)
}
