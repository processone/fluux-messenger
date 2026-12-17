import { trackRoomStage } from './roomOpenTiming'
import { roomStore, subscribeDiagnostics, setSlowStageSink } from '@fluux/sdk'
import { setSlowGestureListener } from '@/components/conversation/scrollGestureTelemetry'
import { isSlowMomentSamplingEnabled } from '@/components/conversation/slowMomentSwitch'
import { SLOW_STAGE_MIN_MS, createSlowStageLogger, startLongFrameLog } from './slowMomentLogs'

/** Desktop release builds: forward slow SDK stages and long animation frames to the log file. */
export function startSlowMomentLogs(): void {
  if (!isSlowMomentSamplingEnabled()) return
  const log = createSlowStageLogger((line) => console.warn(line), () => performance.now())
  setSlowStageSink(log, SLOW_STAGE_MIN_MS)
  subscribeDiagnostics(event => {
    if (event.kind !== 'room-open-stage') return
    const state = roomStore.getState()
    const jid = state.activationTarget
    const empty = event.stage === 'activate' && (!jid || !state.messages.get(jid)?.length)
    trackRoomStage(event, empty ? null : jid, log)
  }, { kinds: ['room-open-stage'] })
  const longFrames = startLongFrameLog()
  if (longFrames) setSlowGestureListener(longFrames.gesture)
}
