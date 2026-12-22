import { observeRoomTiming } from './observeRoomTiming'
import { setSlowStageSink } from '@fluux/sdk'
import { setSlowGestureListener } from '@/components/conversation/scrollGestureTelemetry'
import { isSlowMomentSamplingEnabled } from '@/components/conversation/slowMomentSwitch'
import { SLOW_STAGE_MIN_MS, createSlowStageLogger, startLongFrameLog } from './slowMomentLogs'

/** Desktop release builds: forward slow SDK stages and long animation frames to the log file. */
export function startSlowMomentLogs(): void {
  if (!isSlowMomentSamplingEnabled()) return
  const log = createSlowStageLogger((line) => console.warn(line), () => performance.now())
  setSlowStageSink(log, SLOW_STAGE_MIN_MS)
  observeRoomTiming({ log })
  const longFrames = startLongFrameLog()
  if (longFrames) setSlowGestureListener(longFrames.gesture)
}
