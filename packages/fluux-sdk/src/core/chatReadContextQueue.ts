import { settleOnAbort } from '../utils/deadline'
import type { ApplyChatReadContext, ChatReadContextControls, ChatReadContextResult } from './sideEffectHost'

const SPECULATIVE_LIMIT = 2
const SPECULATIVE_DEADLINE_MS = 5_000

type Target = { id: string; marker: string }
type Waiter = { current: () => boolean; signal: AbortSignal; trace?: ChatReadContextControls['trace'] }
type Stop = 'ready' | 'unavailable' | 'invalidated' | 'deadline'
type Ports = {
  current: () => boolean
  marker: (id: string) => string | undefined
  ownsMarker: (target: Target) => boolean
  candidates: () => Iterable<string>
  needsContext: (target: Target) => Promise<boolean>
  canSpeculate: () => boolean
  eligible: (id: string) => boolean
  opening: (id: string) => boolean
  load: (target: Target, current: () => boolean, signal: AbortSignal, controls: ChatReadContextControls) => Promise<ChatReadContextResult>
  observe: (event: { source: 'prefetch' | 'open'; stage: 'start' | 'joined' | Stop }) => void
}
type Work = {
  target: Target
  abort: AbortController
  adopt?: Waiter
  released: boolean
  next?: () => void
  timer?: ReturnType<typeof setTimeout>
  result: Promise<ApplyChatReadContext | void>
  complete: boolean
}

/** One queue belongs to one account and connection phase. Activation owns only its waiter. */
export function createChatReadContextQueue(ports: Ports) {
  const work = new Map<string, Work>()
  const scanned = new Map<string, string>()
  const keyOf = ({ id, marker }: Target) => JSON.stringify([id, marker])
  let starting = false
  let enabled = false
  let stopped = false
  let speculativeStarts = 0
  let speculative: Work | undefined
  let scheduled = false
  let rescan = false

  const valid = (target: Target) => !stopped && ports.current() && ports.ownsMarker(target)
  const stillWanted = (job: Work) => valid(job.target) && (job.adopt?.current() ?? (ports.eligible(job.target.id) || ports.opening(job.target.id)))
  const timeout = () => new DOMException('Speculative archive deadline', 'TimeoutError')
  const stop = (job: Work, reason?: unknown) => {
    clearTimeout(job.timer)
    job.abort.abort(reason)
    job.next?.()
    if (work.get(keyOf(job.target)) === job) work.delete(keyOf(job.target))
  }

  function start(target: Target, adopt?: Waiter): Work {
    const source = adopt ? 'open' : 'prefetch'
    const job: Work = { target, abort: new AbortController(), adopt, released: !!adopt, complete: false, result: Promise.resolve() }
    const key = keyOf(target)
    work.set(key, job)
    if (!adopt) {
      speculative = job
      speculativeStarts++
      job.timer = setTimeout(() => stop(job, timeout()), SPECULATIVE_DEADLINE_MS)
    }
    ports.observe({ source, stage: 'start' })
    const started = Promise.resolve().then(() => {
      if (!stillWanted(job) || job.abort.signal.aborted) return
      return ports.load(target, () => stillWanted(job), job.abort.signal, {
        // A click can adopt an in-flight prefetch. Only trace work while it waits.
        trace: detail => job.adopt?.trace?.(detail),
        async nextPage() {
          if (!job.released && !job.abort.signal.aborted) await new Promise<void>(resolve => { job.next = resolve })
          job.next = undefined
          return job.released && !job.abort.signal.aborted && stillWanted(job)
        },
      })
    })
    // Logical cancellation need not wait for a server that has not answered. The transport's
    // scoped guards still reject the old answer if it arrives after the slot is released.
    let failed = false
    job.result = settleOnAbort(started, job.abort.signal).catch(() => { failed = true }).then(async result => {
      job.complete = !failed && result !== 'unavailable' && !job.abort.signal.aborted && stillWanted(job)
      ports.observe({ source, stage: job.complete ? 'ready' : job.abort.signal.reason?.name === 'TimeoutError'
        ? 'deadline' : (failed || result === 'unavailable') && stillWanted(job) ? 'unavailable' : 'invalidated' })
      if (!job.complete || typeof result !== 'function') return
      // An inactive chat may settle its sidebar read state, but an opening owns its landing.
      const inactive = () => !job.adopt && !job.abort.signal.aborted && valid(target) && ports.eligible(target.id)
      if (inactive()) {
        try { await result(inactive) } catch { job.complete = false }
      }
      return job.complete ? result : undefined
    }).finally(() => {
      clearTimeout(job.timer)
      if (!job.complete && work.get(key) === job) work.delete(key)
      schedule()
    })
    const releaseSlot = () => {
      if (speculative === job) {
        speculative = undefined
        schedule()
      }
    }
    void started.then(releaseSlot, releaseSlot)
    return job
  }

  function schedule(preferred?: string) {
    if (!enabled || stopped || scheduled || speculative || speculativeStarts >= SPECULATIVE_LIMIT || !ports.current() || !ports.canSpeculate()) return
    if (starting) { rescan = true; return }
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (starting || speculative || stopped || !ports.current() || !ports.canSpeculate()) return
      starting = true
      void (async () => {
        const candidates = preferred ? new Set([preferred, ...ports.candidates()]) : ports.candidates()
        for (const id of candidates) {
          const marker = ports.marker(id)
          if (!marker || !ports.eligible(id)) continue
          const target = { id, marker }
          const key = keyOf(target)
          if (scanned.get(id) === marker || work.has(key)) continue
          scanned.set(id, marker)
          if (await ports.needsContext(target).catch(() => false) && valid(target) && ports.eligible(id) && !work.has(key)) {
            start(target)
            break
          }
        }
      })().finally(() => {
        starting = false
        if (rescan) {
          rescan = false
          schedule()
        }
      })
    })
  }

  return {
    ready() { enabled = true; schedule() },
    reconsider(preferred?: string, scan = true) {
      for (const job of work.values()) {
        if (!valid(job.target) || (!job.complete && !stillWanted(job))) stop(job)
      }
      if (scan) schedule(preferred)
    },
    reserve(target: Target, waiter: Waiter) {
      const job = work.get(keyOf(target))
      if (!job || job.adopt || !valid(target) || waiter.signal.aborted || !waiter.current()) return
      job.adopt = waiter
      clearTimeout(job.timer)
      const abort = () => { if (job.adopt === waiter) stop(job, waiter.signal.reason) }
      waiter.signal.addEventListener('abort', abort, { once: true })
      void job.result.then(() => waiter.signal.removeEventListener('abort', abort))
    },
    async open(target: Target, waiter: Waiter) {
      if (!valid(target) || waiter.signal.aborted || !waiter.current()) return
      const key = keyOf(target)
      let job = work.get(key)
      if (job && !job.abort.signal.aborted) {
        job.adopt = waiter
        job.released = true
        clearTimeout(job.timer)
        job.next?.()
        ports.observe({ source: 'open', stage: 'joined' })
      } else job = start(target, waiter)
      const joined = job
      const abort = () => { if (joined.adopt === waiter) stop(joined, waiter.signal.reason) }
      waiter.signal.addEventListener('abort', abort, { once: true })
      try {
        const apply = await settleOnAbort(joined.result, waiter.signal)
        const current = () => joined.adopt === waiter && !waiter.signal.aborted && stillWanted(joined)
        if (current()) await apply?.(current)
      } finally {
        waiter.signal.removeEventListener('abort', abort)
        if (joined.adopt === waiter && work.get(key) === joined) work.delete(key)
      }
    },
    stop() {
      stopped = true
      for (const job of work.values()) stop(job)
    },
  }
}
