import type { JoinHistoryOrder } from '../core/types/roomHistoryOrder'

type ReplayCopy = { timestamp: Date | number; joinHistoryOrder?: JoinHistoryOrder }

/** A proved predecessor can move this row after it; a singleton only fills missing evidence. */
export function mergeJoinHistoryOrder(timestamp: Date | number, a: ReplayCopy, b: ReplayCopy): JoinHistoryOrder | undefined {
  const first = +a.timestamp === +timestamp ? a.joinHistoryOrder : undefined
  const second = +b.timestamp === +timestamp ? b.joinHistoryOrder : undefined
  if (!first || !second) return first ?? second
  if (first[2] !== second[2]) return first[2] ? first : second
  if (first[2]) return second[1] > first[1] ? second : first
  return second[1] < first[1] ? second : first
}
