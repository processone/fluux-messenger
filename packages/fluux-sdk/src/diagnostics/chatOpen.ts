/** Fixed vocabulary only. Raw archive cursors must never cross the diagnostics channel. */
export interface ChatOpenDetail {
  phase: 'lookup' | 'anchor' | 'iq' | 'parse-decrypt' | 'modifications' | 'reconcile' | 'save' | 'finish' | 'marker'
  query?: 'before' | 'after' | 'oldest' | 'forward'
  cursor?: number
  pointer?: number
  gapAfterPointer?: boolean
  max?: number
  rows?: number
  reused?: boolean
  result?: 'found' | 'absent' | 'wrong-chat' | 'correction' | 'reaction' | 'retraction' | 'link-preview' | 'unavailable' | 'boundary' | 'cooldown'
    | 'saved' | 'save-failed' | 'error' | 'missing-fin' | 'item-not-found'
    | 'pending' | 'resolved' | 'cleared' | 'replaced'
}

export type ChatOpenTrace = (detail: ChatOpenDetail) => void

// Bounded, process-local labels. Never recycle a number when an entry ages out.
const labels = new Map<string, number>()
let sequence = 0
export function cursorLabel(cursor: string): number {
  const known = labels.get(cursor)
  if (known !== undefined) return known
  if (labels.size >= 512) {
    const oldest = labels.keys().next()
    if (!oldest.done) labels.delete(oldest.value)
  }
  labels.set(cursor, ++sequence)
  return sequence
}
