import type { RoomMessage } from '../core/types/room'
import { latestRoomActivationSlice, roomStore, type RoomState } from '../stores/roomStore'
import { rowRefOfPointer } from '../stores/shared/readPointer'
import { MAM_CACHE_LOAD_LIMIT } from '../utils/mamCatchUpUtils'
import { findMessageRowIndex } from '../utils/messageIdentity'
import { subscribeDiagnostics } from './channel'

// Compare complete plain row data, ignoring only IndexedDB's top-level index
// fields and absent vs undefined optionals. Unknown object types fail closed.
function equalData(a: unknown, b: unknown, row = false): boolean {
  if (a === b) return true
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, i) => equalData(value, b[i]))
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' ||
    Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (row && (key === 'cacheKey' || key === 'identityKeys' || key === 'ids')) continue
    if (!equalData(left[key], right[key])) return false
  }
  return true
}

function windowState(state: RoomState, jid: string) {
  const meta = state.roomMeta.get(jid)
  const room = state.rooms.get(jid)
  return {
    tail: state.messages.get(jid)?.slice(-MAM_CACHE_LOAD_LIMIT) ?? [],
    pointer: meta?.readPointer ?? room?.readPointer,
    pending: !!(meta?.pendingRemoteDisplayedStanzaId ?? room?.pendingRemoteDisplayedStanzaId),
    jumping: state.targetMessageId !== null,
    gap: !!state.roomGaps.get(jid)?.length,
    parked: state.windowAtLiveEdge.get(jid) === false,
    retracting: !!state.pendingRetractions.get(jid)?.length,
  }
}

type WindowState = ReturnType<typeof windowState>

function mismatch(tail: RoomMessage[], latest: RoomMessage[]) {
  if (!tail.length) return 'emptyMemory'
  if (!latest.length) return 'emptyCache'
  if (tail.length !== latest.length) return 'differentLength'
  if (!tail.every((message, i) => equalData(message, latest[i], true))) return 'differentRows'
}

function blocker(before: WindowState, after: WindowState) {
  if (before.jumping || after.jumping) return 'jump'
  if (before.parked || after.parked) return 'parked'
  if (before.gap || after.gap) return 'gap'
  if (before.pending || after.pending) return 'remoteMarker'
  if (before.retracting || after.retracting) return 'pendingRetraction'
  if (!equalData(before.pointer, after.pointer)) return 'pointerChanged'
  const anchor = rowRefOfPointer(before.pointer)
  if (before.pointer?.order.role === 'floor' || (anchor && findMessageRowIndex(before.tail, anchor) < 0)) {
    return 'unresolvedPointer'
  }
  if (mismatch(after.tail, before.tail)) return 'windowChanged'
}

function counters() {
  return {
    completed: 0, resident: 0, matching: 0, around: 0, candidates: 0, latestWaitMs: 0,
    reasons: {} as Record<string, number>, total: 0, waits: [] as number[],
  }
}

/**
 * Observe completed room opens, including fast ones. A candidate is a retrospective
 * estimate only. A matching cache page cannot certify archive coverage or freshness.
 * No extra reads, store writes, or per-room results. Stop to detach the observer.
 */
export function startRoomActivationProfile() {
  let stats = counters()
  let current: {
    token: number
    before: WindowState
    alreadyActive: boolean
    start?: number
    wait?: number
    around: boolean
  } | undefined

  const unsubscribe = subscribeDiagnostics(event => {
    if (event.kind !== 'room-open-stage') return
    const { activation, stage } = event
    const state = roomStore.getState()
    if (stage === 'start' || stage === 'cancel') {
      const jid = state.activationTarget
      current = stage === 'start' && jid ? {
        token: activation, before: windowState(state, jid),
        alreadyActive: state.activeRoomJid === jid, around: false,
      } : undefined
      return
    }
    if (!current || activation !== current.token) return
    if (stage === 'cache-start') {
      if (current.start === undefined) current.start = performance.now()
      else current.around = true
      return
    }
    if (current.start === undefined) return
    if (stage === 'cache-end') {
      current.wait ??= performance.now() - current.start
      return
    }
    const open = current
    current = undefined
    const jid = state.pendingActivation?.roomJid
    if (!jid) return
    const latest = latestRoomActivationSlice(jid)
    if (!latest || open.wait === undefined || state.activeRoomJid !== jid) return
    const difference = mismatch(open.before.tail, latest)
    const reason = open.alreadyActive ? 'alreadyActive' : open.around ? 'around' :
      difference ?? blocker(open.before, windowState(state, jid))
    stats.completed++
    stats.latestWaitMs += open.wait
    if (open.before.tail.length) stats.resident++
    if (!difference) stats.matching++
    if (open.around) stats.around++
    if (reason) {
      stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1
    } else {
      stats.waits[stats.candidates % 512] = open.wait
      stats.candidates++
      stats.total += open.wait
    }
  }, { kinds: ['room-open-stage'] })

  return {
    stop() { unsubscribe(); current = undefined },
    reset() { current = undefined; stats = counters() },
    snapshot() {
      const { waits, total, reasons, ...counts } = stats
      const sorted = [...waits].sort((a, b) => a - b)
      const percentile = (q: number) => sorted[Math.ceil(sorted.length * q) - 1] ?? null
      return {
        ...counts, reasons: { ...reasons },
        candidatePercent: counts.completed ? 100 * counts.candidates / counts.completed : null,
        potentialMs: {
          total, perOpen: counts.completed ? total / counts.completed : null,
          p50: percentile(0.5), p95: percentile(0.95), samples: sorted.length,
        },
      }
    },
  }
}
