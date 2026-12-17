/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from 'vitest'
import { createSlowStageLogger } from './slowMomentLogs'
import { roomListCommitted, roomTimelineRendered, trackRoomStage } from './roomOpenTiming'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function setup() {
  vi.useFakeTimers()
  const lines: string[] = []
  const log = createSlowStageLogger(line => lines.push(line), () => performance.now())
  const callbacks: IntersectionObserverCallback[] = []
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: IntersectionObserverCallback) { callbacks.push(cb) }
    observe() {}
    disconnect() {}
  })
  const list = document.createElement('div')
  list.innerHTML = '<div class="message-hover-surface"></div>'
  document.body.replaceChildren(list)
  const stage = (stage: Parameters<typeof trackRoomStage>[0]['stage'], activation = 1) =>
    trackRoomStage({ kind: 'room-open-stage', stage, activation }, 'private@example.org', log)
  const visible = (index = 0) => callbacks[index]([{
    target: list.firstElementChild, isIntersecting: true, time: performance.now(),
    intersectionRect: { width: 10, height: 10 },
  } as IntersectionObserverEntry], {} as IntersectionObserver)
  return { stage, visible, lines, commit: () => roomListCommitted('private@example.org', list) }
}

it('sums only activation reads and separates commit, render and visibility', () => {
  const { stage, commit, visible, lines } = setup()
  stage('start')
  for (const ms of [25, 30]) {
    stage('cache-start')
    vi.advanceTimersByTime(ms)
    stage('cache-end')
  }
  stage('activate')
  vi.advanceTimersByTime(35)
  commit()
  roomTimelineRendered('private@example.org', 21)
  expect(lines).toEqual([])
  vi.advanceTimersByTime(15)
  visible()
  expect(lines).toEqual(['[SlowStage] stage=roomVisible:room durationMs=105 slowest=cache cacheMs=55 otherActivationMs=0 reactCommitWaitMs=35 visibleFrameWaitMs=15 reactRenderMs=21'])
})

it('ignores stale callbacks, fast opens and cancelled switches', () => {
  const { stage, commit, visible, lines } = setup()
  stage('start')
  stage('activate')
  commit()
  vi.advanceTimersByTime(150)
  stage('start', 2)
  visible()
  stage('activate', 2)
  commit()
  visible(1)
  stage('start', 3)
  stage('activate', 3)
  commit()
  stage('cancel', 4)
  vi.advanceTimersByTime(150)
  visible(2)
  expect(lines).toEqual([])
})

it.each(['reactCommitWait', 'visibleFrameWait', 'otherActivation'])('names %s when profiling is unavailable', slowest => {
  const { stage, commit, visible, lines } = setup()
  stage('start')
  if (slowest === 'otherActivation') vi.advanceTimersByTime(110)
  stage('activate')
  if (slowest === 'reactCommitWait') vi.advanceTimersByTime(110)
  commit()
  if (slowest === 'visibleFrameWait') vi.advanceTimersByTime(110)
  visible()
  expect(lines[0]).toContain(`slowest=${slowest} `)
  expect(lines[0]).toContain('reactRenderMs=na')
})

it('drops hidden, timed-out and cold opens even if an observer fires later', () => {
  const { stage, commit, visible, lines } = setup()
  stage('start')
  stage('activate')
  commit()
  document.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(180)
  visible()
  stage('start', 2)
  stage('activate', 2)
  commit()
  vi.advanceTimersByTime(15001)
  visible(1)
  stage('start', 3)
  trackRoomStage({ kind: 'room-open-stage', stage: 'activate', activation: 3 }, null, vi.fn())
  commit()
  expect(vi.getTimerCount()).toBe(0)
  expect(lines).toEqual([])
})

it('does not charge a late cache completion from another activation to this one', () => {
  const { stage, commit, visible, lines } = setup()
  stage('start', 2)
  stage('cache-start', 2)
  vi.advanceTimersByTime(20)
  stage('cache-end', 1)
  vi.advanceTimersByTime(100)
  stage('cache-end', 2)
  stage('activate', 2)
  commit()
  visible()
  expect(lines[0]).toContain('slowest=cache cacheMs=120')
})
