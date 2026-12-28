import { sameMessageRow, type MessageRowRef } from '../../utils/messageIdentity'

type Target = string | MessageRowRef | null

// A repeated jump to the same row shares the running scroll. A bare client
// ID, however, must not consume a more specific reference with that ID.
export function sameJumpTarget(rendered: Target, current: Target): boolean {
  if (rendered === null || current === null) return false
  return rendered === current || sameMessageRow(
    typeof rendered === 'string' ? { id: rendered } : rendered,
    typeof current === 'string' ? { id: current } : current,
  )
}
